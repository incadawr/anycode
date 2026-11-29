import { createEngineBrowserBridge } from "../browser-bridge.js";
import { spawn as spawnChild } from "node:child_process";
import { prepareBuiltinSnapshot } from "../../skills/builtin-snapshot.js";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { makeTrustedScratchDir } from "../../../shared/test-scratch.js";
import type { BinaryTrustConsent } from "../../../shared/codex-binary-trust.js";
import {
  materializeMcpForwardFile,
} from "./mcp-forward-file.js";
import {
  CLAUDE_AGENT_BRIDGE_PROMPT,
  CLAUDE_GUI_SURFACE_PROMPT,
  ClaudeClient,
  ClaudeClientError,
  buildClaudeChildEnv,
  buildClaudeSpawnArgs,
  checkClaudeBinaryTrustOnDisk,
  parseClaudeContextWindowOverride,
  redactHomePaths,
} from "./claude-client.js";
import { EngineVersionError } from "./protocol.js";
import * as orchestrationPolicy from "./orchestration-policy.js";
import { ENV_CLAUDE_CONTEXT_WINDOW, ENV_CLAUDE_PROXY_URL, LOOPBACK_NO_PROXY, encodeEngineProxyCarrier } from "../../../shared/engines.js";

// Executables the real trust gate DOES stat — see test-scratch.ts's module doc
// on why os.tmpdir() cannot serve this (its ancestor chain is world-writable
// on Linux, so a naive tmpdir fixture would be refused for the wrong reason).
const scratchDir = makeTrustedScratchDir("claude-client");

const childPath = fileURLToPath(new URL("./test-child.mjs", import.meta.url));
const fixturesDir = fileURLToPath(new URL("./contract/fixtures/", import.meta.url));

function fixture(name: string): string {
  return join(fixturesDir, name);
}

/**
 * The trust gate, stubbed for every test whose subject is the TRANSPORT (same
 * rationale as codex/app-server-client.test.ts's `TRUSTED`): the binary these
 * tests spawn is the test runner's own `node`, whose on-disk permissions are a
 * property of the machine, not of anything under test.
 */
const TRUSTED = (): null => null;

const pidFiles: string[] = [];
afterAll(() => {
  for (const path of pidFiles) {
    try {
      rmSync(path, { force: true });
    } catch {
      // best-effort cleanup only
    }
  }
  const unseal = (path: string) => {
    if (!statSync(path).isDirectory()) return;
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) unseal(join(path, name));
  };
  unseal(scratchDir);
  rmSync(scratchDir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!existsSync(path)) throw new Error(`timed out waiting for ${path}`);
}

function makeClient(args: string[], overrides: Partial<ConstructorParameters<typeof ClaudeClient>[0]> = {}): ClaudeClient {
  return new ClaudeClient({
    binaryPath: process.execPath,
    binaryArgs: [childPath, ...args],
    cwd: process.cwd(),
    sourceEnv: { HOME: "/home/test", PATH: process.env.PATH },
    profileDir: "/home/test/.anycode/claude/profile-default",
    binaryTrust: TRUSTED,
    ...overrides,
  });
}

async function drain<T>(iterable: AsyncIterable<T>, count: number): Promise<T[]> {
  const out: T[] = [];
  const iterator = iterable[Symbol.asyncIterator]();
  for (let i = 0; i < count; i++) {
    const result = await iterator.next();
    if (result.done) throw new Error("notification stream closed unexpectedly");
    out.push(result.value);
  }
  return out;
}

describe("ClaudeClient", () => {
  it("completes the initialize handshake against a live-captured signed-in fixture, never awaiting system/init", async () => {
    const client = makeClient([`--fixture=${fixture("w0-13-authprobe-signedin.jsonl")}`]);
    try {
      await client.start();
      const result = await client.initialize();
      // Custody (contract §5): email/organization must never survive past this call.
      expect(result.account).not.toHaveProperty("email");
      expect(result.account).not.toHaveProperty("organization");
      expect(result.account.subscriptionType).toBe("Claude Max");
      expect(result.models.length).toBeGreaterThan(0);
      expect(result.commands.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("carries a turn through to a terminal result frame", async () => {
    const client = makeClient([`--fixture=${fixture("w0-01-persistence.jsonl")}`]);
    try {
      await client.start();
      await client.initialize();
      client.sendUserMessage("Reply with exactly: TURN-ONE-OK");
      const iterator = client.notifications()[Symbol.asyncIterator]();
      let result: unknown;
      for (;;) {
        const next = await iterator.next();
        if (next.done) throw new Error("notification stream closed before a result frame arrived");
        const message = next.value as { type: string };
        if (message.type === "result") {
          result = message;
          break;
        }
      }
      expect((result as { subtype: string }).subtype).toBe("success");
      expect((result as { is_error: boolean }).is_error).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("routes a control_response success and a control_response error to the matching pending control request", async () => {
    const client = makeClient([`--fixture=${fixture("w0-16-setmodel.jsonl")}`]);
    try {
      await client.start();
      await client.initialize();
      await client.getContextUsage();
      await expect(client.controlRequest("set_model", { model: "fable" })).resolves.toBeUndefined();
      await client.getContextUsage();
      await expect(client.controlRequest("set_model", { model: "no-such-model-xyz" })).rejects.toThrow(ClaudeClientError);
    } finally {
      await client.close();
    }
  });

  it("drops the pending inbound can_use_tool handler when the CLI cancels it during an interrupt race, without answering it", async () => {
    let heldResponder: { success: (r?: unknown) => void; error: (m?: string) => void } | undefined;
    let cancelSignal: AbortSignal | undefined;
    let sawCanUseTool = false;
    const canUseToolSeen = new Promise<void>((resolve) => {
      const check = (): void => {
        if (heldResponder) {
          sawCanUseTool = true;
          resolve();
        } else {
          setImmediate(check);
        }
      };
      check();
    });

    const client = makeClient([`--fixture=${fixture("w0-03-interrupt-pending.jsonl")}`], {
      onControlRequest: (request, respond) => {
        if (request.subtype === "can_use_tool") {
          // A real approval bridge parked on a user decision. It settles ONLY
          // when the request's cancellation signal fires — so this promise is
          // simultaneously the "slow handler" the pairing rule must tolerate
          // AND the proof that a withdrawal actually releases the handler
          // rather than merely suppressing its late write. If cancellation is
          // not propagated, this never resolves.
          heldResponder = respond;
          cancelSignal = request.signal;
          return new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        respond.error();
        return undefined;
      },
    });
    try {
      await client.start();
      await client.initialize();
      client.sendUserMessage("trigger a tool call");
      await canUseToolSeen;
      expect(sawCanUseTool).toBe(true);

      const interrupted = client.interrupt();
      await expect(interrupted).resolves.toEqual({ stillQueued: [] });

      // The withdrawal must SETTLE the handler, not just silence it: a bridge
      // parked on a user decision has nothing else to release it, and a leaked
      // handler holds the approval modal open and refuses every later approval
      // in the session.
      expect(cancelSignal?.aborted).toBe(true);

      // Pairing rule (contract §2.2): the CLI's control_cancel_request already
      // withdrew this request. A slow handler settling AFTER that must be a
      // safe no-op, never a stray write to a child that never asked again.
      expect(() => heldResponder?.error("too late")).not.toThrow();

      const iterator = client.notifications()[Symbol.asyncIterator]();
      let result: unknown;
      for (;;) {
        const next = await iterator.next();
        if (next.done) throw new Error("notification stream closed before a result frame arrived");
        const message = next.value as { type: string };
        if (message.type === "result") {
          result = message;
          break;
        }
      }
      expect((result as { subtype: string }).subtype).toBe("error_during_execution");
    } finally {
      await client.close();
    }
  });

  it("fails closed on a malformed or oversized NDJSON line", async () => {
    for (const args of [["--malformed"], ["--oversize"]]) {
      const client = makeClient(args, { maxLineBytes: 1_024 });
      try {
        await client.start();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(client.controlRequest("initialize", {})).rejects.toBeInstanceOf(ClaudeClientError);
      } finally {
        await client.close();
      }
    }
  });

  // Regression pin for the Linux-CI failure that blocked v0.0.23. `teardown`
  // waited on `child.once("close")` without first asking whether the child had
  // ALREADY exited — and `close` fires once, so a listener added afterwards
  // never hears it. Every stage then burned its full timeout: measured at
  // 8007ms (6000 stdin-EOF + 1000 SIGTERM + 1000 SIGKILL) against a child that
  // had been gone for half a second. On macOS the `close` event happened to
  // still be pending when teardown registered, so the whole suite stayed green
  // for months; on Linux it had already fired, and the neighbouring test above
  // died on the 5s default timeout during its very first close().
  //
  // The 500ms settle is not a timing assumption about the FIX — it is how the
  // precondition (child already dead) is established: the --malformed fixture
  // writes one line and exits, nothing keeps its event loop alive. Without the
  // guard this test takes >8s; with it, milliseconds. The 2s bound sits in the
  // wide gap between the two rather than near either.
  it("close() returns promptly when the child is already gone, instead of waiting out the escalation ladder", async () => {
    const client = makeClient(["--malformed"]);
    await client.start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const startedAt = Date.now();
    await client.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, 30_000);

  it("reaps a stubborn detached process group on close (orphan real-PoC)", async () => {
    const pidFile = join(scratchDir, `stubborn-${Date.now()}.pid`);
    pidFiles.push(pidFile);
    const client = makeClient(["--stubborn-group", `--pid-file=${pidFile}`]);
    await client.start();
    await waitForFile(pidFile);
    const grandchildPid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(grandchildPid)).toBe(true);

    await client.close();
    // The reap can trail the exit by a signal-delivery beat; poll with a
    // deadline sized for a loaded CI run instead of a bare 1.5 s window.
    const end = Date.now() + 15_000;
    while (alive(grandchildPid) && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive(grandchildPid)).toBe(false);
  }, 30_000);

  it("rejects an unsupported (pre-floor) Claude version at preflight", async () => {
    const client = makeClient(["--version", "--bad-version"]);
    await expect(client.start()).rejects.toThrow(EngineVersionError);
  });

  // ── framing hazards that need precise chunk control (mocked spawn, no real subprocess) ──

  interface FakeStream extends EventEmitter {
    write(chunk: unknown): boolean;
    end(): void;
    pause(): void;
    resume(): void;
  }

  function makeFakeStream(): FakeStream {
    const stream = new EventEmitter() as FakeStream;
    stream.write = () => true;
    stream.end = () => {};
    stream.pause = () => {};
    stream.resume = () => {};
    return stream;
  }

  function makeFramingClient(): { client: ClaudeClient; emit: (chunk: Buffer) => void; stdinWrites: unknown[] } {
    let mainStdout: FakeStream | undefined;
    let callIndex = 0;
    const stdinWrites: unknown[] = [];
    const client = new ClaudeClient({
      binaryPath: "/fake/claude",
      cwd: process.cwd(),
      sourceEnv: { HOME: "/home/test", PATH: process.env.PATH },
      profileDir: "/home/test/.anycode/claude/profile-default",
      binaryTrust: TRUSTED,
      spawnImpl: (_command, args) => {
        callIndex++;
        const child = new EventEmitter() as unknown as {
          pid: number;
          stdin: FakeStream;
          stdout: FakeStream;
          stderr: FakeStream;
          kill: () => boolean;
        } & EventEmitter;
        child.pid = 1_000 + callIndex;
        child.stdin = makeFakeStream();
        child.stdout = makeFakeStream();
        child.stderr = makeFakeStream();
        // Every stdin write is captured, line by line — used by the
        // S3 `initialize(extra)` test to assert on the exact
        // outbound control_request body, not just on the inbound replay
        // (the fixture-driven tests above never inspect what WE sent).
        if (!args.includes("--version")) {
          child.stdin.write = (chunk: unknown) => {
            stdinWrites.push(JSON.parse(String(chunk)));
            return true;
          };
        }
        // Simulates a clean, immediate exit on stdin EOF/kill — these framing
        // tests are not exercising teardown timing, so the fake child must
        // resolve `close()`'s `exitedWithin` race immediately rather than
        // burning the real CLAUDE_TEARDOWN_* wall-clock budgets.
        const emitClose = (): void => queueMicrotask(() => child.emit("close", 0, null));
        child.stdin.end = emitClose;
        child.kill = () => {
          emitClose();
          return true;
        };
        if (args.includes("--version")) {
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from("2.1.212 (Claude Code)\n"));
            child.emit("close", 0, null);
          });
        } else {
          mainStdout = child.stdout;
          queueMicrotask(() => child.emit("spawn"));
        }
        return child as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ClaudeClient>[0]["spawnImpl"]>>;
      },
    });
    return {
      client,
      emit: (chunk: Buffer) => mainStdout!.emit("data", chunk),
      stdinWrites,
    };
  }

  it("parses two NDJSON messages delivered in a single stdout chunk", async () => {
    const { client, emit } = makeFramingClient();
    try {
      await client.start();
      const line1 = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 0, duration_ms: 0, duration_api_ms: 0, total_cost_usd: 0, result: "first" })}\n`;
      const line2 = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 0, duration_ms: 0, duration_api_ms: 0, total_cost_usd: 0, result: "second" })}\n`;
      emit(Buffer.from(line1 + line2, "utf8"));
      const [first, second] = await drain(client.notifications(), 2);
      expect((first as { result: string }).result).toBe("first");
      expect((second as { result: string }).result).toBe("second");
    } finally {
      await client.close();
    }
  });

  it("reassembles a line split mid multi-byte UTF-8 character across two chunks", async () => {
    const { client, emit } = makeFramingClient();
    try {
      await client.start();
      const text = "héllo 🎉"; // "héllo 🎉" — 2-byte é, 4-byte emoji
      const line = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 0, duration_ms: 0, duration_api_ms: 0, total_cost_usd: 0, result: text })}\n`;
      const bytes = Buffer.from(line, "utf8");
      const emojiStart = bytes.indexOf(Buffer.from("🎉", "utf8"));
      const splitAt = emojiStart + 2; // inside the emoji's 4-byte sequence
      emit(bytes.subarray(0, splitAt));
      emit(bytes.subarray(splitAt));
      const [message] = await drain(client.notifications(), 1);
      expect((message as { result: string }).result).toBe(text);
    } finally {
      await client.close();
    }
  });

  // blocker (probes.md, "A blocker not in the plan"): the live
  // CLI emits this exact top-level frame every ~30s during a long tool call.
  // Before dispatch() recognized it, it fell through to the unrecognized-type
  // branch and terminalized the whole session on the FIRST heartbeat.
  it("survives a `tool_progress` heartbeat frame mid-turn instead of terminalizing the session", async () => {
    const { client, emit } = makeFramingClient();
    try {
      await client.start();
      const heartbeat = `${JSON.stringify({
        type: "tool_progress",
        tool_use_id: "toolu_01ABCDEF-heartbeat-0",
        tool_name: "mcp__anycode__agent",
        parent_tool_use_id: "toolu_01PARENT",
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: "s-1",
        uuid: "u-1",
      })}\n`;
      const result = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_ms: 0, duration_api_ms: 0, total_cost_usd: 0, result: "after-heartbeat" })}\n`;
      emit(Buffer.from(heartbeat, "utf8"));
      // The session is still alive: the very next frame is delivered normally,
      // not lost behind a terminal close() of the notification queue.
      emit(Buffer.from(result, "utf8"));
      const [message] = await drain(client.notifications(), 1);
      expect((message as { type: string; result: string }).type).toBe("result");
      expect((message as { result: string }).result).toBe("after-heartbeat");
    } finally {
      await client.close();
    }
  });

  // S3: `ClaudeMcpBridge.announceOn` merges `sdkMcpServers` onto this
  // call's body (probes.md P0) without `initialize()` knowing anything about
  // MCP. Argv is untouched by this slice — only the control_request BODY
  // changes — so these are framing-level tests, not argv pins.
  it("initialize(extra) merges caller-supplied fields into the outbound control_request body (S3)", async () => {
    const { client, stdinWrites, emit } = makeFramingClient();
    try {
      await client.start();
      const pending = client.initialize({ sdkMcpServers: ["anycode"] });
      const sent = stdinWrites.at(-1) as { type: string; request_id: string; request: Record<string, unknown> };
      expect(sent.type).toBe("control_request");
      expect(sent.request).toEqual({ subtype: "initialize", sdkMcpServers: ["anycode"] });

      emit(
        Buffer.from(
          `${JSON.stringify({
            type: "control_response",
            response: { subtype: "success", request_id: sent.request_id, response: { commands: [], models: [], account: {} } },
          })}\n`,
          "utf8",
        ),
      );
      await pending;
    } finally {
      await client.close();
    }
  });

  it("initialize() with no argument still sends the empty body byte-for-byte", async () => {
    const { client, stdinWrites, emit } = makeFramingClient();
    try {
      await client.start();
      const pending = client.initialize();
      const sent = stdinWrites.at(-1) as { type: string; request_id: string; request: Record<string, unknown> };
      expect(sent.request).toEqual({ subtype: "initialize" });

      emit(
        Buffer.from(
          `${JSON.stringify({
            type: "control_response",
            response: { subtype: "success", request_id: sent.request_id, response: { commands: [], models: [], account: {} } },
          })}\n`,
          "utf8",
        ),
      );
      await pending;
    } finally {
      await client.close();
    }
  });
});

describe("buildClaudeSpawnArgs — reasoning-effort flag", () => {
  it("includes --effort <level> immediately after --model when an effort is chosen", () => {
    const args = buildClaudeSpawnArgs({ model: "sonnet", effort: "high", sessionId: "s-1" });
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    // Sits right after --model, mirroring how the two travel together as a pair.
    expect(args.indexOf("--effort")).toBe(args.indexOf("--model") + 2);
  });

  it("omits --effort entirely when unset — the CLI's own default must never be fabricated as \"medium\"", () => {
    const args = buildClaudeSpawnArgs({ model: "sonnet", sessionId: "s-1" });
    expect(args).not.toContain("--effort");
  });

  it("omits --effort when there is no model either (bare fresh spawn)", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args).not.toContain("--effort");
  });
});

describe("buildClaudeSpawnArgs — GUI-surface system-prompt append", () => {
  it("a fresh spawn's argv carries --append-system-prompt paired with CLAUDE_GUI_SURFACE_PROMPT", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args).toContain("--append-system-prompt");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(CLAUDE_GUI_SURFACE_PROMPT);
  });

  it("a RESUME spawn's argv carries the SAME pair — no native truth exists to clobber, unlike --permission-mode", () => {
    const args = buildClaudeSpawnArgs({ resume: "persisted-ref-123" });
    expect(args).toContain("--resume");
    expect(args).toContain("--append-system-prompt");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(CLAUDE_GUI_SURFACE_PROMPT);
  });

  it("the static block still carries every previously-pinned flag alongside the new pair (argv enumeration, updated)", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool",
      "stdio",
      "--disable-slash-commands",
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
      "--append-system-prompt",
      CLAUDE_GUI_SURFACE_PROMPT,
      "--session-id",
      "s-1",
    ]);
  });

  it("CLAUDE_GUI_SURFACE_PROMPT names the desktop-GUI surface, not just the presence of a flag", () => {
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/desktop GUI/);
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/not a terminal/i);
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/chat panel/);
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/stdout\/stderr/);
    // Ownership-boundary clause (§"Links"): the CLI's own subagent
    // registry/skills/slash-commands support no conclusions about AnyCode.
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/Task tool/);
    expect(CLAUDE_GUI_SURFACE_PROMPT).toMatch(/not AnyCode features/);
    expect(CLAUDE_GUI_SURFACE_PROMPT).not.toContain("anycode-app plugin");
    expect(buildClaudeSpawnArgs({ pluginDir: "/sealed" }).join(" ")).toContain("anycode-app plugin");
    expect(buildClaudeSpawnArgs({}).join(" ")).not.toContain("anycode-app plugin");
  });

  /**
   * cross-review M2: the always-on block must not NAME a tool
   * that exists only when the profile catalog is non-empty. The bridge (and
   * with it `mcp__anycode__agent`) is announced per-boot
   * (`ClaudeEngineCreateOptions.mcpBridge`'s own switch doc); on a machine
   * with no `*.md` agent profiles the tool does not exist in the session, so
   * the static prompt naming it unconditionally would teach the model a
   * phantom capability (a hard tool-use error when believed). The delegation
   * sentence rides the argv conditionally instead (see
   * `appendSystemPrompt`'s tests below).
   */
  it("the always-on block never names mcp__anycode__agent — that sentence is catalog-conditional, not surface truth (M2)", () => {
    expect(CLAUDE_GUI_SURFACE_PROMPT).not.toContain("mcp__anycode__agent");
    expect(CLAUDE_GUI_SURFACE_PROMPT).not.toContain("detach: true");
  });

  it("buildClaudeSpawnArgs with no agentBridgePrompt appends exactly the always-on block (bridge-less sessions never learn the tool's name)", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    const prompt = args[args.indexOf("--append-system-prompt") + 1]!;
    expect(prompt).toBe(CLAUDE_GUI_SURFACE_PROMPT);
    expect(prompt).not.toContain("mcp__anycode__agent");
    // Exactly one --append-system-prompt pair: no conditional second append.
    expect(args.filter((arg) => arg === "--append-system-prompt")).toHaveLength(1);
  });

  it("buildClaudeSpawnArgs appends the agent-bridge sentence AFTER the always-on block when the door is announced (M2)", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", agentBridgePrompt: CLAUDE_AGENT_BRIDGE_PROMPT });
    const at = args.lastIndexOf("--append-system-prompt");
    expect(at).toBeGreaterThan(0);
    expect(args[at + 1]).toBe(`${CLAUDE_GUI_SURFACE_PROMPT}\n\n${CLAUDE_AGENT_BRIDGE_PROMPT}`);
    // Still exactly ONE flag pair — one argv flag, two logical blocks.
    expect(args.filter((arg) => arg === "--append-system-prompt")).toHaveLength(1);
    expect(args[at + 1]).toContain("mcp__anycode__agent");
  });
});

describe("buildClaudeSpawnArgs — slash passthrough", () => {
  it("DEFAULT (no option) keeps --disable-slash-commands — doctor/login/subagent children stay isolated, argv byte-identical", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args).toContain("--disable-slash-commands");
  });

  it("enableSlashPassthrough: true OMITS the flag, keeping every other always-on flag", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", enableSlashPassthrough: true });
    expect(args).not.toContain("--disable-slash-commands");
    for (const flag of [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool",
      "stdio",
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
      "--append-system-prompt",
    ]) {
      expect(args).toContain(flag);
    }
  });

  it("the passthrough variant's full argv is the default argv minus exactly the one flag (enumeration)", () => {
    const withFlag = buildClaudeSpawnArgs({ sessionId: "s-1" });
    const withoutFlag = buildClaudeSpawnArgs({ sessionId: "s-1", enableSlashPassthrough: true });
    expect(withoutFlag.length).toBe(withFlag.length - 1);
    const flagIndex = withFlag.indexOf("--disable-slash-commands");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(withoutFlag).toEqual([...withFlag.slice(0, flagIndex), ...withFlag.slice(flagIndex + 1)]);
  });
});

// xfix D1: an untrusted folder's .claude/settings.json hooks must
// never reach Claude Code's own settings loader. `--setting-sources` decides
// which settings files the CLI reads; `project` and `local` both live in the
// workspace, so the untrusted spawn admits `user` only. Verified against the
// pinned 2.1.296 binary: `--help` documents "Comma-separated list of setting
// sources to load (user, project, local)"; `--setting-sources user` parses
// cleanly while an unknown value is refused ("Invalid setting source: ...").
describe("buildClaudeSpawnArgs — workspace-trust setting sources (xfix D1)", () => {
  it("DEFAULT (no option / trusted) keeps project,local — the argv stays byte-identical to pre-xfix", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("project,local");
  });

  it("projectTrusted: false narrows --setting-sources to user", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", projectTrusted: false });
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    expect(args).not.toContain("project,local");
  });

  it("projectTrusted: true keeps project,local", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", projectTrusted: true });
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("project,local");
  });

  it("the gate changes exactly one argv token — resume spawns too", () => {
    const trusted = buildClaudeSpawnArgs({ resume: "ref-1" });
    const untrusted = buildClaudeSpawnArgs({ resume: "ref-1", projectTrusted: false });
    const at = trusted.indexOf("project,local");
    expect(at).toBeGreaterThan(-1);
    expect(untrusted).toEqual([...trusted.slice(0, at), "user", ...trusted.slice(at + 1)]);
  });
});

describe("buildClaudeChildEnv", () => {
  it("never forwards ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / CLAUDECODE, and sets CLAUDE_CONFIG_DIR to an explicit override", () => {
    const env = buildClaudeChildEnv(
      {
        HOME: "/home/test",
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sentinel",
        ANTHROPIC_AUTH_TOKEN: "sentinel",
        CLAUDECODE: "1",
      },
      "/home/test/.anycode/claude/profile-default",
      "darwin",
    );
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBe("/home/test/.anycode/claude/profile-default");
  });

  it("ambient default (owner pivot): no profileDir override -> no CLAUDE_CONFIG_DIR key at all, so the CLI resolves its own ambient ~/.claude", () => {
    const env = buildClaudeChildEnv({ HOME: "/home/test", PATH: "/usr/bin" }, undefined, "darwin");
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
  });

  // slice C durable (precedent): the ALLOWLIST projection
  // excludes any name it does not enumerate — AnyCode's own provider
  // credential and the vision-fallback recognizer's OWN, separately-resolved
  // credential are both structurally excluded exactly like any other unnamed
  // secret, never a name-by-name blocklist that could miss one.
  it("never forwards ANYCODE_API_KEY or ANYCODE_RECOGNIZER_API_KEY", () => {
    const env = buildClaudeChildEnv(
      {
        HOME: "/home/test",
        PATH: "/usr/bin",
        ANYCODE_API_KEY: "must-not-pass",
        ANYCODE_RECOGNIZER_API_KEY: "must-not-pass",
      },
      undefined,
      "darwin",
    );
    expect(env.ANYCODE_API_KEY).toBeUndefined();
    expect(env.ANYCODE_RECOGNIZER_API_KEY).toBeUndefined();
  });
});

// part A (A-4): the session-identity pair passes through the
// engine allowlist when present; the ambient ANYCODE_* namespace stays closed.
describe("buildClaudeChildEnv — session tool env (A-4)", () => {
  it("A-4: passes ANYCODE_SESSION_ID and ANYCODE_SESSION_WORKSPACE through when present", () => {
    const env = buildClaudeChildEnv(
      {
        HOME: "/home/test",
        PATH: "/usr/bin",
        ANYCODE_SESSION_ID: "sess-claude",
        ANYCODE_SESSION_WORKSPACE: "/work/repo",
      },
      undefined,
      "darwin",
    );
    expect(env.ANYCODE_SESSION_ID).toBe("sess-claude");
    expect(env.ANYCODE_SESSION_WORKSPACE).toBe("/work/repo");
  });

  it("A-4: absent from the source -> absent from the child env", () => {
    const env = buildClaudeChildEnv({ HOME: "/home/test", PATH: "/usr/bin" }, undefined, "darwin");
    expect("ANYCODE_SESSION_ID" in env).toBe(false);
    expect("ANYCODE_SESSION_WORKSPACE" in env).toBe(false);
  });

  it("A-4: still blocks ANYCODE_API_KEY and does not newly forward the launch ANYCODE_WORKSPACE", () => {
    const env = buildClaudeChildEnv(
      {
        HOME: "/home/test",
        PATH: "/usr/bin",
        ANYCODE_API_KEY: "must-not-pass",
        ANYCODE_WORKSPACE: "/launch/dir",
        ANYCODE_SESSION_ID: "sess-claude",
      },
      undefined,
      "darwin",
    );
    expect(env.ANYCODE_API_KEY).toBeUndefined();
    expect(env.ANYCODE_WORKSPACE).toBeUndefined();
    expect(env.ANYCODE_SESSION_ID).toBe("sess-claude");
  });
});

describe("buildClaudeChildEnv — context-window carrier", () => {
  it("translates the ANYCODE_CLAUDE_CONTEXT_WINDOW carrier into the CLI's auto-compact window override", () => {
    const env = buildClaudeChildEnv(
      { HOME: "/home/test", PATH: "/usr/bin", [ENV_CLAUDE_CONTEXT_WINDOW]: "260000" },
      undefined,
      "darwin",
    );
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("260000");
    // the carrier itself never reaches the child under its private name
    expect(env.ANYCODE_CLAUDE_CONTEXT_WINDOW).toBeUndefined();
  });

  it("absent carrier -> no override key at all (without-the-setting behavior is byte-identical)", () => {
    const env = buildClaudeChildEnv({ HOME: "/home/test", PATH: "/usr/bin" }, undefined, "darwin");
    expect("CLAUDE_CODE_AUTO_COMPACT_WINDOW" in env).toBe(false);
  });

  it("fail-soft: garbage, blank, and out-of-range carriers emit nothing", () => {
    for (const raw of ["", "   ", "abc", "99999", "1000001", "260000.5"]) {
      const env = buildClaudeChildEnv({ HOME: "/home/test", PATH: "/usr/bin", [ENV_CLAUDE_CONTEXT_WINDOW]: raw }, undefined, "darwin");
      expect(`CLAUDE_CODE_AUTO_COMPACT_WINDOW` in env).toBe(false);
    }
  });

  it("range bounds: 100000 and 1000000 pass, everything just outside fails (parseClaudeContextWindowOverride)", () => {
    expect(parseClaudeContextWindowOverride("100000")).toBe(100_000);
    expect(parseClaudeContextWindowOverride("1000000")).toBe(1_000_000);
    expect(parseClaudeContextWindowOverride(undefined)).toBeUndefined();
    expect(parseClaudeContextWindowOverride("")).toBeUndefined();
    expect(parseClaudeContextWindowOverride("260000")).toBe(260_000);
  });
});

describe("buildClaudeChildEnv — engine proxy carrier", () => {
  /** Carries `user:pass@` userinfo on purpose — the authenticated-proxy case the field exists for. */
  const ENGINE_PROXY = "http://user:pass@claude-proxy.example.com:3128";
  /**
   * The carrier as MAIN emits it (design review B-02): the url plus the exact
   * value the exemption pair must be replaced with. Main decides that licence —
   * it is the only side that can still see the boot snapshot and tell a
   * shell-exported NO_PROXY from a passthrough one.
   */
  const ENGINE_CARRIER = encodeEngineProxyCarrier({
    kind: "proxy",
    url: ENGINE_PROXY,
    noProxy: LOOPBACK_NO_PROXY,
  }) as string;
  /** What a connection-level proxy looks like once `applyConnectionProxy` put it in the host fork's env. */
  const CONNECTION_PROXY = "http://connection-proxy.internal:8080";
  const CONNECTION_SOURCE: NodeJS.ProcessEnv = {
    HOME: "/home/test",
    PATH: "/usr/bin",
    HTTPS_PROXY: CONNECTION_PROXY,
    HTTP_PROXY: CONNECTION_PROXY,
    https_proxy: CONNECTION_PROXY,
    http_proxy: CONNECTION_PROXY,
    NO_PROXY: "localhost,127.0.0.1,[::1],::1",
    no_proxy: "localhost,127.0.0.1,[::1],::1",
  };

  // Byte-identity, asserted over the WHOLE child env rather than selected keys:
  // the guarantee is that an unconfigured engine proxy changes nothing at all.
  it("without a carrier the child env is byte-identical to the build", () => {
    const env = buildClaudeChildEnv(CONNECTION_SOURCE, undefined, "linux");
    expect(env).toEqual({
      HOME: "/home/test",
      PATH: "/usr/bin",
      HTTPS_PROXY: CONNECTION_PROXY,
      HTTP_PROXY: CONNECTION_PROXY,
      https_proxy: CONNECTION_PROXY,
      http_proxy: CONNECTION_PROXY,
      NO_PROXY: "localhost,127.0.0.1,[::1],::1",
      no_proxy: "localhost,127.0.0.1,[::1],::1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_ENTRYPOINT: "anycode",
    });
  });

  // The ladder's middle rung: engine beats connection. Safe to clobber because
  // main withholds the carrier entirely when the SHELL owns the proxy family.
  it("a carrier overwrites the connection proxy the passthrough list copied in", () => {
    const env = buildClaudeChildEnv(
      { ...CONNECTION_SOURCE, [ENV_CLAUDE_PROXY_URL]: ENGINE_CARRIER },
      undefined,
      "linux",
    );
    expect(env.HTTPS_PROXY).toBe(ENGINE_PROXY);
    expect(env.HTTP_PROXY).toBe(ENGINE_PROXY);
    expect(env.https_proxy).toBe(ENGINE_PROXY);
    expect(env.http_proxy).toBe(ENGINE_PROXY);
    // The connection's own exemptions came through the passthrough list and
    // survive untouched — family-atomic, so neither case is rewritten.
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,[::1],::1");
    expect(env.no_proxy).toBe("localhost,127.0.0.1,[::1],::1");
  });

  it("a carrier with no inherited proxy writes the family plus both loopback exemptions", () => {
    const env = buildClaudeChildEnv(
      { HOME: "/home/test", PATH: "/usr/bin", [ENV_CLAUDE_PROXY_URL]: ENGINE_CARRIER },
      undefined,
      "linux",
    );
    expect(env).toEqual({
      HOME: "/home/test",
      PATH: "/usr/bin",
      HTTPS_PROXY: ENGINE_PROXY,
      HTTP_PROXY: ENGINE_PROXY,
      https_proxy: ENGINE_PROXY,
      http_proxy: ENGINE_PROXY,
      NO_PROXY: LOOPBACK_NO_PROXY,
      no_proxy: LOOPBACK_NO_PROXY,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_ENTRYPOINT: "anycode",
    });
  });

  it("never forwards the carrier itself — the allowlist does not name it", () => {
    const env = buildClaudeChildEnv(
      { HOME: "/home/test", PATH: "/usr/bin", [ENV_CLAUDE_PROXY_URL]: ENGINE_CARRIER },
      undefined,
      "linux",
    );
    expect(ENV_CLAUDE_PROXY_URL in env).toBe(false);
  });

  // Both carriers ride EVERY fork (subagents), so reading the wrong one would
  // route claude children through the codex proxy.
  it("ignores the codex carrier", () => {
    const env = buildClaudeChildEnv(
      { ...CONNECTION_SOURCE, ANYCODE_CODEX_PROXY_URL: ENGINE_PROXY },
      undefined,
      "linux",
    );
    expect(env.HTTPS_PROXY).toBe(CONNECTION_PROXY);
  });

  // engines WERE the deliberate exception to the
  // child-env proxy scrub. A later change reversed that exemption: a credentialed
  // proxy never reaches the engine CLI — the host swaps it for its
  // credential-free loopback relay URL (fail-closed without one). The exemption
  // is now relay-only.
  describe("rework: credentialed family swapped for the relay URL", () => {
    // rework: the relay URL carries the token as USERINFO
    // (`http://anycode:<token>@127.0.0.1:<port>`), and the swap is PER VALUE
    // (blocker B2 — each credentialed upstream gets ITS OWN relay).
    const RELAY = "http://anycode:AbCdEf1234567890_-XyZ@127.0.0.1:47557";
    const CREDENTIALED_SOURCE: NodeJS.ProcessEnv = {
      HOME: "/home/test",
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://u:s3cret@p:1",
      HTTP_PROXY: "http://u:s3cret@p:1",
      https_proxy: "http://u:s3cret@p:1",
      http_proxy: "http://u:s3cret@p:1",
    };
    /** Registry stub answering BOTH the HTTPS- and the HTTP-family upstream. */
    const relayForBoth = (upstreamUrl: string): string | undefined =>
      upstreamUrl === "http://u:s3cret@p:1" ? RELAY : undefined;

    it("with the relay up, all four family vars become the relay URL and no credential survives", async () => {
      const relayModule = await import("@anycode/core/proxy-relay");
      const spy = vi.spyOn(relayModule, "proxyRelayLookup").mockReturnValue(relayForBoth);
      try {
        const env = buildClaudeChildEnv(CREDENTIALED_SOURCE, undefined, "linux");
        expect(env.HTTPS_PROXY).toBe(RELAY);
        expect(env.HTTP_PROXY).toBe(RELAY);
        expect(env.https_proxy).toBe(RELAY);
        expect(env.http_proxy).toBe(RELAY);
        expect(JSON.stringify(env)).not.toContain("s3cret");
        // The relay URL's own `anycode:<token>@` userinfo is the one @ permitted.
        expect(env.HTTPS_PROXY).toContain("anycode:");
      } finally {
        spy.mockRestore();
      }
    });

    it("B2: distinct HTTP vs HTTPS upstreams swap to their OWN relays", async () => {
      const relayModule = await import("@anycode/core/proxy-relay");
      const RELAY_HTTPS = "http://anycode:tok-https@127.0.0.1:47557";
      const RELAY_HTTP = "http://anycode:tok-http@127.0.0.1:47558";
      const spy = vi.spyOn(relayModule, "proxyRelayLookup").mockReturnValue(
        (upstreamUrl: string) =>
          upstreamUrl === "http://u:s3cret@https-up:1" ? RELAY_HTTPS
          : upstreamUrl === "http://u:s3cret@http-up:2" ? RELAY_HTTP
          : undefined,
      );
      try {
        const env = buildClaudeChildEnv(
          {
            HOME: "/home/test",
            PATH: "/usr/bin",
            HTTPS_PROXY: "http://u:s3cret@https-up:1",
            HTTP_PROXY: "http://u:s3cret@http-up:2",
          },
          undefined,
          "linux",
        );
        // Per-name truth (the builder swaps WHAT IS THERE — the 4074 contract):
        // each protocol's UPPER var carries ITS OWN relay; the absent lowercase
        // spellings stay absent (the allowlist never copied them in).
        expect(env.HTTPS_PROXY).toBe(RELAY_HTTPS);
        expect(env.HTTP_PROXY).toBe(RELAY_HTTP);
        expect(env.https_proxy).toBeUndefined();
        expect(env.http_proxy).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it("fail-closed without a relay: the credentialed family is deleted", async () => {
      const relayModule = await import("@anycode/core/proxy-relay");
      const spy = vi.spyOn(relayModule, "proxyRelayLookup").mockReturnValue(() => undefined);
      try {
        const env = buildClaudeChildEnv(CREDENTIALED_SOURCE, undefined, "linux");
        expect(env.HTTPS_PROXY).toBeUndefined();
        expect(env.HTTP_PROXY).toBeUndefined();
        expect(env.https_proxy).toBeUndefined();
        expect(env.http_proxy).toBeUndefined();
        expect(JSON.stringify(env)).not.toContain("@");
      } finally {
        spy.mockRestore();
      }
    });

    it("a credentialed ALL_PROXY/all_proxy is dropped, a clean one passes (review)", () => {
      const SRC: NodeJS.ProcessEnv = { HOME: "/home/test", PATH: "/usr/bin", ALL_PROXY: "socks5://u:s3cret@p:1080", all_proxy: "socks5://p:1080" };
      const env = buildClaudeChildEnv(SRC, undefined, "linux");
      expect(env.ALL_PROXY).toBeUndefined();
      expect(env.all_proxy).toBe("socks5://p:1080");
      expect(JSON.stringify(env)).not.toContain("s3cret");
    });

    it("a credential-less passthrough (no @) is untouched, verbatim", () => {
      const env = buildClaudeChildEnv(CONNECTION_SOURCE, undefined, "linux");
      expect(env.HTTPS_PROXY).toBe(CONNECTION_PROXY);
      expect(env.HTTP_PROXY).toBe(CONNECTION_PROXY);
      expect(env.https_proxy).toBe(CONNECTION_PROXY);
      expect(env.http_proxy).toBe(CONNECTION_PROXY);
    });

    it("the engine carrier still wins over the swapped relay URL (order: swap-then-override)", async () => {
      const relayModule = await import("@anycode/core/proxy-relay");
      const spy = vi.spyOn(relayModule, "proxyRelayUrl").mockReturnValue(RELAY);
      try {
        // Source carries a credentialed passthrough AND the carrier carries a
        // (differently) credentialed engine-scoped proxy: the swap runs first,
        // then the carrier override stamps its own url on top. Main's
        // `relayCredentialedCarrier` (§2.4) de-credentialises the
        // CARRIER before it ever reaches the host fork.
        const env = buildClaudeChildEnv(
          {
            ...CREDENTIALED_SOURCE,
            [ENV_CLAUDE_PROXY_URL]: encodeEngineProxyCarrier({ kind: "proxy", url: "http://u:engpass@h:2" }) as string,
          },
          undefined,
          "linux",
        );
        expect(env.HTTPS_PROXY).toBe("http://u:engpass@h:2");
        expect(env.HTTP_PROXY).toBe("http://u:engpass@h:2");
        expect(env.https_proxy).toBe("http://u:engpass@h:2");
        expect(env.http_proxy).toBe("http://u:engpass@h:2");
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("a carrier's credentialed url still lands in all four family vars (host builder does not rewrite carriers)", () => {
    const carrier = encodeEngineProxyCarrier({ kind: "proxy", url: "http://u:engpass@p:2" }) as string;
    const env = buildClaudeChildEnv(
      { HOME: "/home/test", PATH: "/usr/bin", [ENV_CLAUDE_PROXY_URL]: carrier },
      undefined,
      "linux",
    );
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const) {
      expect(env[name]).toBe("http://u:engpass@p:2");
    }
  });

  it("sanitizing the source first does not change the outcome: the builder still receives the credentialed carrier (boundary)", async () => {
    const { sanitizeChildEnv } = await import("@anycode/core/child-env");
    const source: NodeJS.ProcessEnv = {
      HOME: "/home/test",
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://u:s3cret@p:1",
      https_proxy: "http://u:s3cret@p:1",
      [ENV_CLAUDE_PROXY_URL]: encodeEngineProxyCarrier({ kind: "proxy", url: "http://u:s3cret@p:2" }) as string,
    };
    // Even if a non-engine consumer sanitized this env, the engine child-env
    // builder is what runs for the CLI — and it still sees the credentialed
    // URL in the carrier (here: from the unsanitized source, as in production).
    const sanitized = sanitizeChildEnv(source);
    expect(sanitized.HTTPS_PROXY).toBeUndefined();
    expect(sanitized[ENV_CLAUDE_PROXY_URL]).toBeUndefined();
    const env = buildClaudeChildEnv(source, undefined, "linux");
    expect(env.HTTPS_PROXY).toBe("http://u:s3cret@p:2");
  });
});

describe("redactHomePaths (custody C2)", () => {
  it("rewrites BOTH the literal and dash-slug home-path encodings", () => {
    const homeDir = "/Users/testuser";
    const input = {
      memoryFiles: [
        { path: "/Users/testuser/.claude/CLAUDE.md", type: "Project", tokens: 0 },
        { path: "~/.claude/projects/-Users-testuser-projects-app/memory/MEMORY.md", type: "AutoMem", tokens: 500 },
      ],
    };
    const redacted = redactHomePaths(input, homeDir) as typeof input;
    expect(redacted.memoryFiles[0]!.path).toBe("[HOME]/.claude/CLAUDE.md");
    expect(redacted.memoryFiles[1]!.path).toBe("~/.claude/projects/[HOME-SLUG]-projects-app/memory/MEMORY.md");
    expect(JSON.stringify(redacted)).not.toContain("testuser");
  });

  it("regresses the isolated get_context_usage state: no AutoMem entry, 0 tokens for the global CLAUDE.md", async () => {
    const client = makeClient([`--fixture=${fixture("w0-17-custody-B-isolated.jsonl")}`]);
    try {
      await client.start();
      await client.initialize();
      const usage = await client.getContextUsage();
      const memoryFiles = usage.memoryFiles as Array<{ path: string; type: string; tokens: number }>;
      expect(memoryFiles).toHaveLength(1);
      expect(memoryFiles[0]!.type).toBe("Project");
      expect(memoryFiles[0]!.tokens).toBe(0);
      expect(memoryFiles.some((entry) => entry.path.includes("MEMORY.md"))).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe("checkClaudeBinaryTrustOnDisk — consent threading — BH2", () => {
  // POSIX-only mirror of app-server-client.test.ts's BH1 — no mode bits to
  // stage on win32 (the gate returns null there unconditionally).
  it.skipIf(process.platform === "win32")(
    "refused bare; a matching consent built from the REAL stat lifts it; touch drifts mtimeMs and it refuses again",
    () => {
      const binary = join(scratchDir, "bh2-consent-binary");
      writeFileSync(binary, "#!/bin/sh\nexit 0\n");
      chmodSync(binary, 0o777);

      const bare = checkClaudeBinaryTrustOnDisk(binary);
      expect(bare).toMatch(/world-writable/);

      const resolved = realpathSync(binary);
      const stat = statSync(resolved);
      const consent: BinaryTrustConsent = {
        path: resolved,
        fingerprint: { mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size, mtimeMs: stat.mtimeMs },
        grantedAt: "2026-08-15T00:00:00.000Z",
      };
      const withConsent = checkClaudeBinaryTrustOnDisk(binary, process.platform, [consent]);
      expect(withConsent).toBeNull();

      // Explicit far-future mtime — same fixture-arming rationale as BH1:
      // an unmistakably different timestamp, not a same-tick `touch` that
      // could tie on a coarse-granularity filesystem.
      const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
      utimesSync(resolved, future, future);
      const afterTouch = checkClaudeBinaryTrustOnDisk(binary, process.platform, [consent]);
      expect(afterTouch).toMatch(/world-writable/);
    },
  );
});

// the session child's turn budget maps to the CLI's native
// --max-turns flag — present only when a budget was set.
describe("buildClaudeSpawnArgs — max-turns flag", () => {
  it("includes --max-turns <decimal> when a budget is set", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", maxTurns: 25 });
    expect(args).toContain("--max-turns");
    expect(args[args.indexOf("--max-turns") + 1]).toBe("25");
  });

  it("omits --max-turns entirely when no budget is set", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(args).not.toContain("--max-turns");
  });
});

describe("ClaudeClient.start session argv", () => {
  interface FakeStream extends EventEmitter {
    write(chunk: unknown): boolean;
    end(): void;
    pause(): void;
    resume(): void;
  }
  function makeFakeStream(): FakeStream {
    const stream = new EventEmitter() as FakeStream;
    stream.write = () => true;
    stream.end = () => {};
    stream.pause = () => {};
    stream.resume = () => {};
    return stream;
  }
  function spawnCapturingClient(options: Partial<ConstructorParameters<typeof ClaudeClient>[0]>): { client: ClaudeClient; args: () => string[] } {
    let captured: string[] = [];
    const client = new ClaudeClient({
      binaryPath: "/fake/claude",
      cwd: process.cwd(),
      sourceEnv: { HOME: "/home/test", PATH: process.env.PATH },
      profileDir: "/home/test/.anycode/claude/profile-default",
      binaryTrust: TRUSTED,
      ...options,
      spawnImpl: (_command, args) => {
        if (args.includes("--version")) {
          const versionChild = new EventEmitter() as unknown as { stdout: FakeStream } & EventEmitter;
          versionChild.stdout = makeFakeStream();
          queueMicrotask(() => {
            versionChild.stdout.emit("data", Buffer.from("2.1.212 (Claude Code)\n"));
            versionChild.emit("close", 0, null);
          });
          return versionChild as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ClaudeClient>[0]["spawnImpl"]>>;
        }
        captured = [...args];
        const child = new EventEmitter() as unknown as { pid: number; stdin: FakeStream; stdout: FakeStream; stderr: FakeStream; kill: () => boolean } & EventEmitter;
        child.pid = 4242;
        child.stdin = makeFakeStream();
        child.stdout = makeFakeStream();
        child.stderr = makeFakeStream();
        const emitClose = (): void => queueMicrotask(() => child.emit("close", 0, null));
        child.stdin.end = emitClose;
        child.kill = () => { emitClose(); return true; };
        queueMicrotask(() => child.emit("spawn"));
        return child as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ClaudeClient>[0]["spawnImpl"]>>;
      },
    });
    return { client, args: () => captured };
  }

  it("the client's spawn argv carries --max-turns when the option is set", async () => {
    const rig = spawnCapturingClient({ sessionId: "s-9", maxTurns: 11 });
    try {
      await rig.client.start();
      expect(rig.args()).toContain("--max-turns");
      expect(rig.args()[rig.args().indexOf("--max-turns") + 1]).toBe("11");
    } finally {
      await rig.client.close();
    }
  });

  it("the client's spawn argv has no --max-turns without the option", async () => {
    const rig = spawnCapturingClient({ sessionId: "s-10" });
    try {
      await rig.client.start();
      expect(rig.args()).not.toContain("--max-turns");
    } finally {
      await rig.client.close();
    }
  });

  it("reads only the model from the child config dir, with the child home as the fallback", async () => {
    const cwd = mkdtempSync(join(scratchDir, "settings-cwd-"));
    const home = join(cwd, "home");
    const ambient = join(home, ".claude");
    const profile = join(cwd, "profile");
    mkdirSync(ambient, { recursive: true });
    mkdirSync(profile);
    writeFileSync(join(ambient, "settings.json"), '{"model":"sonnet"}');
    writeFileSync(join(profile, "settings.json"), '{"model":"opusplan[1m]","hooks":{"sentinel":[]},"permissions":{"allow":["Read"]},"env":{"SECRET":"sentinel"}}');
    const sourceEnv = { HOME: home, USERPROFILE: home };

    for (const [profileDir, model] of [[undefined, "sonnet"], [profile, "opusplan[1m]"], ["profile", "opusplan[1m]"]] as const) {
      const { client, args } = spawnCapturingClient({ cwd, sourceEnv, profileDir, sessionId: "fresh", projectTrusted: true });
      try {
        await client.start();
        expect(args().slice(args().indexOf("--setting-sources"), args().indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "project,local"]);
        expect(args().filter(arg => arg === "--settings")).toHaveLength(1);
        expect(JSON.parse(args()[args().indexOf("--settings") + 1]!)).toEqual({ model });
        expect(args()).not.toContain("--model");
      } finally {
        await client.close();
      }
    }
  }, 5_000);

  it.each([
    ["shared settings in the working directory", "settings.json"],
    ["local settings in the working directory", "settings.local.json"],
    ["local settings at the repository root", "repo"],
    ["local settings at the main checkout root", "worktree"],
  ])("keeps Claude's model precedence for %s", async (_case, file) => {
    if (process.platform === "win32" && (file === "repo" || file === "worktree")) return;
    const root = mkdtempSync(join(scratchDir, "settings-precedence-"));
    const repo = join(root, "repo");
    const profileDir = join(root, "profile");
    const checkout = file === "worktree" ? join(root, "linked") : repo;
    const cwd = join(checkout, "package");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(profileDir);
    writeFileSync(join(profileDir, "settings.json"), '{"model":"opusplan"}');
    mkdirSync(join(repo, ".git"), { recursive: true });
    if (file === "worktree") {
      const gitDir = join(repo, ".git", "worktrees", "linked");
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(join(checkout, ".git"), `gitdir: ${gitDir}\n`);
      writeFileSync(join(gitDir, "commondir"), "../..\n");
      writeFileSync(join(gitDir, "gitdir"), `${join(checkout, ".git")}\n`);
    }
    const rootLocal = file === "repo" || file === "worktree";
    const settingsDir = join(rootLocal ? repo : cwd, ".claude");
    mkdirSync(settingsDir);
    const settingsPath = join(settingsDir, rootLocal ? "settings.local.json" : file);
    if (rootLocal) writeFileSync(join(settingsDir, "settings.json"), '{"model":"haiku"}');
    for (const model of ["sonnet", "invalid id"]) {
      writeFileSync(settingsPath, JSON.stringify({ model }));
      const { client, args } = spawnCapturingClient({ cwd, profileDir, sourceEnv: { HOME: root, USERPROFILE: root } });
      try {
        await client.start();
        expect(args().includes("--settings")).toBe(model === "invalid id");
        expect(args()[args().indexOf("--setting-sources") + 1]).toBe("project,local");
      } finally {
        await client.close();
      }
    }
  }, 5_000);

  it("starts normally if the settings file is missing, unreadable, malformed or has an invalid model", async () => {
    const profileDir = mkdtempSync(join(scratchDir, "settings-invalid-"));
    const path = join(profileDir, "settings.json");
    for (const invalid of [undefined, "directory", '{"model":', '{"model":123}', '{"model":"bad id"}', '{"model":"sonnet\\n"}', JSON.stringify({ model: "a".repeat(201) })]) {
      if (invalid === "directory") mkdirSync(path);
      else if (invalid !== undefined) writeFileSync(path, invalid);
      const { client, args } = spawnCapturingClient({ profileDir, sessionId: "fresh" });
      try {
        await client.start();
        expect(args()).not.toContain("--settings");
      } finally {
        await client.close();
        rmSync(path, { recursive: true, force: true });
      }
    }
    writeFileSync(path, '{"model":"haiku"}');
    const { client, args } = spawnCapturingClient({ profileDir, sessionId: "fresh" });
    try {
      await client.start();
      expect(args()[args().indexOf("--settings") + 1]).toBe('{"model":"haiku"}');
    } finally {
      await client.close();
    }
  }, 5_000);

  it("forwards the model on a fresh default launch while skipping explicit, untrusted, resume and orchestration launches", async () => {
    const profileDir = mkdtempSync(join(scratchDir, "settings-guards-"));
    writeFileSync(join(profileDir, "settings.json"), '{"model":"opusplan"}');
    const overlaySettings = '{"disableAllHooks":true}';
    const overlay = vi.spyOn(orchestrationPolicy, "claudeOrchestrationSpawnOptions").mockReturnValue({
      permissionModeFlag: "manual", enableSlashPassthrough: false, settingSources: "",
      mcpConfig: '{"mcpServers":{}}', tools: "Read,Glob,Grep", settings: overlaySettings, appendPrompt: "orchestration",
    });
    try {
      const cases: Array<{ options: Partial<ConstructorParameters<typeof ClaudeClient>[0]>; settings: string[] }> = [
        { options: { sessionId: "fresh" }, settings: ['{"model":"opusplan"}'] },
        { options: { sessionId: "untrusted", projectTrusted: false }, settings: [] },
        { options: { resume: "previous" }, settings: [] },
        { options: { sessionId: "explicit", model: "haiku" }, settings: [] },
        { options: { sessionId: "orchestration", orchestrationSpawn: { version: "test", permissionMode: "default" } }, settings: [overlaySettings] },
      ];
      for (const { options, settings } of cases) {
        const { client, args } = spawnCapturingClient({ profileDir, ...options });
        try {
          await client.start();
          expect(args().flatMap((arg, index, argv) => arg === "--settings" ? [argv[index + 1]] : [])).toEqual(settings);
          if (options.model) expect(args()[args().indexOf("--model") + 1]).toBe(options.model);
          if (options.resume) expect(args()).not.toContain("--permission-mode");
        } finally {
          await client.close();
        }
      }
    } finally {
      overlay.mockRestore();
    }
  }, 5_000);
});

// ── / --mcp-config argv adjacency + file custody ──

describe("buildClaudeSpawnArgs — mcpConfigPath", () => {
  it("places --mcp-config,path IMMEDIATELY BEFORE --strict-mcp-config on fresh spawns", () => {
    const args = buildClaudeSpawnArgs({ sessionId: "s-1", mcpConfigPath: "/tmp/anycode-claude-mcp-1-2.json" });
    const strict = args.indexOf("--strict-mcp-config");
    expect(strict).toBeGreaterThan(0);
    expect(args[strict - 2]).toBe("--mcp-config");
    expect(args[strict - 1]).toBe("/tmp/anycode-claude-mcp-1-2.json");
  });

  it("keeps the adjacency on resume spawns too", () => {
    const args = buildClaudeSpawnArgs({ resume: "ref-1", mcpConfigPath: "/tmp/x.json" });
    const strict = args.indexOf("--strict-mcp-config");
    expect(args[strict - 2]).toBe("--mcp-config");
    expect(args[strict - 1]).toBe("/tmp/x.json");
  });

  it("preserves the argv byte-for-byte when the option is absent", () => {
    const withPath = buildClaudeSpawnArgs({ sessionId: "s-1" });
    expect(withPath).not.toContain("--mcp-config");
    expect(withPath.indexOf("--strict-mcp-config")).toBeGreaterThan(0);
  });
});

describe("ClaudeClient — MCP forward file custody", () => {
  function materialize(dir: string): string {
    return materializeMcpForwardFile(JSON.stringify({ mcpServers: { a: { command: "x", args: [], env: {} } } }), { tmpDir: dir, pid: process.pid }).path;
  }

  it("keeps the file present after start, removes it on close (idempotent)", async () => {
    const dir = join(scratchDir, `custody-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = materialize(dir);
    const client = makeClient([`--fixture=${fixture("w0-13-authprobe-signedin.jsonl")}`], { mcpConfigPath: path });
    try {
      await client.start();
      expect(existsSync(path)).toBe(true); // retained while the client owns it
      await client.initialize();
      expect(existsSync(path)).toBe(true);
    } finally {
      await client.close();
    }
    expect(existsSync(path)).toBe(false);
    await client.close(); // idempotent cleanup
    expect(existsSync(path)).toBe(false);
  }, 20_000);

  it("removes the file when start fails at preflight (no child ever existed)", async () => {
    const dir = join(scratchDir, `preflight-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = materialize(dir);
    // --bad-version makes the --version preflight exit 0 with an unsupported
    // version string -> EngineVersionError BEFORE any transport child exists.
    const client = new ClaudeClient({
      binaryPath: process.execPath,
      binaryArgs: [childPath, "--bad-version"],
      cwd: process.cwd(),
      sourceEnv: { HOME: "/home/test", PATH: process.env.PATH },
      binaryTrust: TRUSTED,
      mcpConfigPath: path,
    });
    await expect(client.start()).rejects.toThrow(EngineVersionError);
    expect(existsSync(path)).toBe(false);
  });

  it("removes the file when close() is called before start()", async () => {
    const dir = join(scratchDir, `closepre-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = materialize(dir);
    const client = makeClient([], { mcpConfigPath: path });
    await client.close();
    expect(existsSync(path)).toBe(false);
  });

  it("removes the file when the child exits unexpectedly", async () => {
    const dir = join(scratchDir, `crash-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = materialize(dir);
    const client = makeClient(["--exit=0"], { mcpConfigPath: path });
    await client.start();
    expect(existsSync(path)).toBe(true);
    // Wait for the terminal error caused by the unexpected child close.
    const deadline = Date.now() + 5_000;
    while (existsSync(path) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(existsSync(path)).toBe(false);
  }, 10_000);
});


describe("app builtin launch", () => {
  it.each([false, true])("preserves argv and a single plugin directory, resume=%s", resume => {
    const base = { model: "test", effort: "high", mcpConfigPath: "/mcp.json", projectTrusted: false,
      enableSlashPassthrough: true, ...(resume ? { resume: "saved" } : { sessionId: "fresh" }) };
    const old = buildClaudeSpawnArgs(base);
    const args = buildClaudeSpawnArgs({ ...base, pluginDir: "/sealed" });
    const index = args.indexOf("--plugin-dir");
    expect(index).toBeGreaterThan(-1);
    expect(args.filter(a => a === "--plugin-dir")).toHaveLength(1);
    expect(args.splice(index, 2)).toEqual(["--plugin-dir", "/sealed"]);
    const promptIndex = args.indexOf("--append-system-prompt") + 1;
    expect(args[promptIndex]).toContain("anycode-app plugin");
    args[promptIndex] = args[promptIndex]!.split("\n\n")[0]!;
    expect(args).toEqual(old);
    expect(buildClaudeSpawnArgs({})).not.toContain("--plugin-dir");
    expect(buildClaudeSpawnArgs({ pluginDir: "/sealed" })).toContain("--disable-slash-commands");
  });
  it.each([false, true])("binds before initialize and retains on disposal/failed boot=%s", async fail => {
    const root = join(scratchDir, `snapshot-${fail}`); mkdirSync(root, { recursive: true });
    mkdirSync(join(root, "skills/anycode-setup"), { recursive: true });
    const skill = join(root, "skills/anycode-setup/SKILL.md"); writeFileSync(skill, "sealed builtin"); chmodSync(skill, 0o400);
    let bound = false;
    const lease = { root, bindChild: vi.fn(() => { bound = true; }), abortNeverSpawned: vi.fn(), reclaim: vi.fn() };
    const prepare = vi.fn(async () => lease);
    const client = makeClient(["--builtin-test", ...(fail ? ["--hang-init"] : [])], {
      // Successful initialize includes real Node startup; only the hang case needs a short deadline.
      prepareBuiltinSkills: prepare, initTimeoutMs: fail ? 100 : 1000,
    });
    await client.start(); expect(bound).toBe(true);
    expect(lease.bindChild).toHaveBeenCalledWith(expect.anything(), process.platform !== "win32");
    if (fail) await expect(client.initialize()).rejects.toThrow();
    else expect((await client.initialize()).commands).toContain("sealed builtin");
    expect(prepare).toHaveBeenCalledTimes(1);
    await client.close(); expect(lease.abortNeverSpawned).not.toHaveBeenCalled();
    expect(existsSync(skill)).toBe(true);
  });
  it("fails soft with a bounded reason and no directory", async () => {
    const notice = vi.fn();
    const client = makeClient(["--builtin-test"], { prepareBuiltinSkills: async () => { throw new Error("unsafe-anchor"); }, onBuiltinSkillNotice: notice });
    await client.start(); await client.initialize(); await client.close();
    expect(notice).toHaveBeenCalledWith("unsafe-anchor");
  });
});

it("opens a sealed snapshot and applies disabled changes only to the next process", async () => {
  const home = join(scratchDir, "builtin-home"); mkdirSync(home, { mode: 0o700 });
  let disabled = false;
  const roots: string[] = [];
  const prepare = vi.fn(async () => {
    const lease = prepareBuiltinSnapshot({ hostProfileHome: home, workspace: scratchDir + "-workspace", engine: "claude",
      browser: createEngineBrowserBridge({ preview: {} as never, broker: { requestPermission: vi.fn() }, fullAccess: () => false, cwd: scratchDir }),
      disabled: disabled ? ["using-browser-preview"] : [] });
    roots.push(lease.root);
    // Intentionally retain for inspection after disposal; the real lease still binds.
    return { ...lease, bindChild: (child: import("node:child_process").ChildProcess) => lease.bindChild(child, false) };
  });
  for (const resume of [undefined, "saved"]) {
    const client = makeClient(["--builtin-test"], { prepareBuiltinSkills: prepare, resume });
    try {
      await client.start();
      const root = roots.at(-1)!;
      expect(statSync(join(root, "skills/anycode-setup/SKILL.md")).mode & 0o777).toBe(0o400);
      const before = readFileSync(join(root, "skills/anycode-setup/SKILL.md"), "utf8");
      expect(existsSync(join(root, "skills/using-browser-preview"))).toBe(!disabled);
      disabled = true;
      expect((await client.initialize()).commands).toContain(before);
      expect(prepare).toHaveBeenCalledTimes(roots.length);
      expect(readFileSync(join(root, "skills/anycode-setup/SKILL.md"), "utf8")).toBe(before);
    } finally { await client.close(); }
  }
  expect(roots[0]).not.toBe(roots[1]);
  expect(existsSync(join(roots[1]!, "skills/using-browser-preview"))).toBe(false);
});

it("releases a real snapshot when spawn returns no PID", async () => {
  const home = join(scratchDir, "never-spawned-home"); mkdirSync(home, { mode: 0o700 });
  const lease = prepareBuiltinSnapshot({ hostProfileHome: home, workspace: scratchDir + "-workspace", engine: "claude" });
  const abort = vi.spyOn(lease, "abortNeverSpawned");
  const client = makeClient(["--builtin-test"], {
    prepareBuiltinSkills: async () => lease,
    spawnImpl: (command, args, options) => spawnChild((args.includes("--version") || args.includes("--help")) ? command : join(home, "missing-cli"), [...args], options),
  });
  await expect(client.start()).rejects.toThrow();
  expect(abort).toHaveBeenCalled(); expect(existsSync(lease.root)).toBe(false);
  await client.close();
});

it("disables the adapter when the executable lacks the plugin flag", async () => {
  const prepare = vi.fn(); const notice = vi.fn();
  const client = makeClient(["--builtin-test", "--no-plugin-help"], { prepareBuiltinSkills: prepare, onBuiltinSkillNotice: notice });
  try {
    await client.start(); expect((await client.initialize()).commands).toEqual(["no plugin"]);
    expect(prepare).not.toHaveBeenCalled(); expect(notice).toHaveBeenCalledWith("unsupported-plugin-dir");
  } finally { await client.close(); }
});

it.each(["close", "trust"])("aborts the lease when %s changes during preparation", async fault => {
  const lease = { root: "/sealed", bindChild: vi.fn(), abortNeverSpawned: vi.fn(), reclaim: vi.fn() };
  let trusted = true;
  const spawnImpl = vi.fn((command: string, args: readonly string[], options: import("node:child_process").SpawnOptions) => {
    if (!args.includes("--help") && !args.includes("--version")) throw new Error("unexpected main spawn");
    return spawnChild(command, [...args], options);
  });
  const client = makeClient(["--builtin-test"], { spawnImpl,
    binaryTrust: () => trusted ? null : "revoked",
    prepareBuiltinSkills: async () => {
      if (fault === "close") await client.close(); else trusted = false;
      return lease;
    },
  });
  await expect(client.start()).rejects.toThrow(fault === "close" ? "closed" : "revoked");
  expect(spawnImpl.mock.calls.every(([, args]) => args?.includes("--help") || args?.includes("--version"))).toBe(true);
  expect(lease.abortNeverSpawned).toHaveBeenCalledOnce();
  expect(lease.bindChild).not.toHaveBeenCalled();
  await client.close();
});

it.each([false, true])("binds the lease with actual detached=%s", async detached => {
  const lease = { root: "/sealed", bindChild: vi.fn(), abortNeverSpawned: vi.fn(), reclaim: vi.fn() };
  const client = makeClient(["--builtin-test"], { prepareBuiltinSkills: async () => lease });
  const seams = client as unknown as { spawnOptions(group: boolean): import("node:child_process").SpawnOptions };
  const original = seams.spawnOptions.bind(client);
  vi.spyOn(seams, "spawnOptions").mockImplementation(group => ({ ...original(group), detached }));
  try {
    await client.start();
    expect(lease.bindChild).toHaveBeenCalledExactlyOnceWith(expect.anything(), detached);
  } finally { await client.close(); }
});
