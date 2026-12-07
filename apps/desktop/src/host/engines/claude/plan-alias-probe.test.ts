import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { beginEngineBootstrap } from "../bootstrap.js";
import { getEnginePlugin } from "../registry.js";
import * as overlayPolicy from "./orchestration-policy.js";
import { resolveClaudeSettingSources, type ClaudeClientOptions } from "./claude-client.js";
import { startClaudePlanAliasProbe } from "./plan-alias-probe.js";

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

interface FakeChildScript {
  /** What `initialize` answers; a function receives the probe's own argv. */
  models?: unknown[] | ((args: readonly string[]) => unknown[]);
  /** Set-model refusal, e.g. an organization's `availableModels` policy. */
  setModelError?: string;
  holdVersion?: boolean;
  holdExit?: Promise<void>;
  /** The child dies before answering `initialize`. */
  crash?: boolean;
  /** The child never answers `initialize` at all. */
  silent?: boolean;
  /** `spawn` itself throws, as for a binary that is not there. */
  spawnError?: boolean;
}

function fakeProbeSpawn(script: FakeChildScript = {}): {
  spawnImpl: NonNullable<ClaudeClientOptions["spawnImpl"]>;
  spawns: () => string[][];
  sessionSpawns: () => string[][];
  controls: () => Array<{ subtype: string; model?: unknown }>;
  userMessages: () => unknown[];
  closedChildren: () => number;
} {
  const spawns: string[][] = [];
  const controls: Array<{ subtype: string; model?: unknown }> = [];
  const userMessages: unknown[] = [];
  let closedChildren = 0;
  let callIndex = 0;
  const spawnImpl = (_command: string, args: readonly string[]): unknown => {
    if (script.spawnError === true) throw new Error("spawn ENOENT");
    callIndex++;
    spawns.push([...args]);
    const child = new EventEmitter() as unknown as {
      pid: number; exitCode: number | null; signalCode: string | null;
      stdin: FakeStream; stdout: FakeStream; stderr: FakeStream; kill: () => boolean;
    } & EventEmitter;
    child.pid = 1_000_000_000 + callIndex;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = makeFakeStream();
    child.stdout = makeFakeStream();
    child.stderr = makeFakeStream();
    const exit = (code: number) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      closedChildren++;
      child.emit("close", code, null);
    };
    child.stdin.end = () => {
      void Promise.resolve(script.holdExit).then(() => exit(0));
    };
    child.kill = () => {
      queueMicrotask(() => exit(1));
      return true;
    };
    if (args.includes("--version")) {
      if (!script.holdVersion) queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("2.1.337 (Claude Code)\n"));
        exit(0);
      });
      return child;
    }
    let buffer = "";
    child.stdin.write = (chunk: unknown) => {
      buffer += String(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        const message = JSON.parse(line) as {
          type: string;
          request_id?: string;
          request?: { subtype: string; model?: unknown };
        };
        if (message.type === "user") userMessages.push(message);
        if (message.type !== "control_request" || message.request === undefined) continue;
        controls.push({ subtype: message.request.subtype, model: message.request.model });
        if (message.request.subtype === "initialize") {
          queueMicrotask(() => {
            if (script.silent === true) return;
            if (script.crash === true) { exit(1); return; }
            const models = typeof script.models === "function" ? script.models(args) : (script.models ?? []);
            child.stdout.emit("data", Buffer.from(`${JSON.stringify({
              type: "control_response",
              response: { subtype: "success", request_id: message.request_id, response: { commands: [], models, account: { tokenSource: "oauth" } } },
            })}\n`));
          });
          continue;
        }
        const error = message.request.subtype === "set_model" ? script.setModelError : undefined;
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({
            type: "control_response",
            response: { request_id: message.request_id, ...(error === undefined ? { subtype: "success", response: {} } : { subtype: "error", error }) },
          })}\n`));
        });
      }
      return true;
    };
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  return {
    // The fake child only has to satisfy the client's shape at runtime.
    spawnImpl: spawnImpl as unknown as NonNullable<ClaudeClientOptions["spawnImpl"]>,
    spawns: () => [...spawns],
    sessionSpawns: () => spawns.filter(args => !args.includes("--version") && !args.includes("--help")),
    controls: () => [...controls],
    userMessages: () => [...userMessages],
    closedChildren: () => closedChildren,
  };
}

const PROBE_OPTIONS = {
  binaryPath: "/fake/claude",
  cwd: "/workspace/project",
  profileDir: "/home/test/.anycode/claude/profile-default",
  sourceEnv: { HOME: "/home/test", PATH: "/usr/bin" } as NodeJS.ProcessEnv,
  // The probe child goes through the same trust gate a session does; the fake
  // binary is trusted by the test, as it is for every engine test.
  binaryTrust: () => null,
};

const ALIAS_ENTRY = {
  value: "opusplan",
  resolvedModel: "claude-sonnet-4-6",
  displayName: "Opus Plan Mode",
  description: "Opus for planning, Sonnet for execution",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
};

describe("Claude plan alias probe", () => {
  it("returns the CLI description and uses a control-only, hook-free spawn", async () => {
    const fake = fakeProbeSpawn({ models: [ALIAS_ENTRY] });
    const probe = startClaudePlanAliasProbe("opusplan", { ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, projectTrusted: false });
    expect(await probe.answer).toEqual({ alias: "opusplan", entry: ALIAS_ENTRY });
    const [argv] = fake.sessionSpawns();
    expect(argv).toContain("--no-session-persistence");
    expect(argv![argv!.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
    expect(argv![argv!.indexOf("--model") + 1]).toBe("opusplan");
    expect(argv![argv!.indexOf("--setting-sources") + 1]).toBe(resolveClaudeSettingSources(false));
    for (const flag of ["--session-id", "--resume", "--mcp-config", "--plugin-dir"]) expect(argv).not.toContain(flag);
    expect(fake.userMessages()).toEqual([]);
    expect(fake.controls().map(control => control.subtype)).toEqual(["initialize", "set_model"]);
    await probe.close();
    expect(fake.closedChildren()).toBe(2);
  });

  it("preserves the orchestration overlay's sources, tools, and settings", async () => {
    const overlay = vi.spyOn(overlayPolicy, "claudeOrchestrationSpawnOptions").mockReturnValue({
      permissionModeFlag: "manual", enableSlashPassthrough: false, settingSources: "",
      mcpConfig: '{"mcpServers":{}}', tools: "Read,Glob,Grep",
      settings: '{"disableAllHooks":true}', appendPrompt: "",
    });
    try {
      const fake = fakeProbeSpawn({ models: [ALIAS_ENTRY] });
      const probe = startClaudePlanAliasProbe("opusplan", {
        ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, orchestrationSpawn: { version: "2.1.337", permissionMode: "default" },
      });
      expect(await probe.answer).toEqual({ alias: "opusplan", entry: ALIAS_ENTRY });
      const argv = fake.sessionSpawns()[0]!;
      expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
      expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
      expect(argv[argv.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
      expect(argv).toContain("--no-session-persistence");
      await probe.close();
    } finally {
      overlay.mockRestore();
    }
  });

  it("keeps the acceptance after two initialize replies omit the alias", async () => {
    const fake = fakeProbeSpawn({ models: [{ value: "sonnet", resolvedModel: "claude-sonnet-5-5" }] });
    const probe = startClaudePlanAliasProbe("opusplan[1m]", { ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl });
    expect(await probe.answer).toEqual({ alias: "opusplan[1m]" });
    expect(fake.controls().map(control => control.subtype)).toEqual(["initialize", "set_model", "initialize"]);
    await probe.close();
  });

  it("checks policy on each probe even with identical launch options", async () => {
    const script: FakeChildScript = { models: [ALIAS_ENTRY] };
    const fake = fakeProbeSpawn(script);
    const options = { ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl };
    const first = startClaudePlanAliasProbe("opusplan", options);
    expect(await first.answer).toEqual({ alias: "opusplan", entry: ALIAS_ENTRY });
    await first.close();
    script.setModelError = "Model is restricted by your organization's settings.";
    const second = startClaudePlanAliasProbe("opusplan", options);
    expect(await second.answer).toBeUndefined();
    await second.close();
    expect(fake.sessionSpawns()).toHaveLength(2);
  });

  it.each([{ crash: true }, { spawnError: true }, { silent: true }])("settles a failed probe: %o", async script => {
    const fake = fakeProbeSpawn(script);
    const probe = startClaudePlanAliasProbe("opusplan", { ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, timeoutMs: 30 });
    expect(await probe.answer).toBeUndefined();
    await probe.close();
  });

  it("returns before a child held after EOF exits and unregisters both owned processes", async () => {
    const report = vi.fn();
    let release!: () => void;
    const fake = fakeProbeSpawn({ models: [ALIAS_ENTRY], holdExit: new Promise<void>(resolve => { release = resolve; }) });
    const probe = startClaudePlanAliasProbe("opusplan", {
      ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, processOwnership: { hostPid: 42, generation: 1, report },
    });
    try {
      expect(await probe.answer).toEqual({ alias: "opusplan", entry: ALIAS_ENTRY });
      expect(fake.closedChildren()).toBe(1);
    } finally {
      release();
      await probe.close();
    }
    expect(fake.closedChildren()).toBe(2);
    if (process.platform !== "win32") {
      expect(report.mock.calls.map(([message]) => [message.pgid, message.auxiliary, message.exited])).toEqual([
        [1_000_000_001, true, undefined], [1_000_000_001, true, true],
        [1_000_000_002, true, undefined], [1_000_000_002, true, true],
      ]);
    }
  });

  it("counts a stalled preflight against the probe deadline", async () => {
    const fake = fakeProbeSpawn({ holdVersion: true });
    const probe = startClaudePlanAliasProbe("opusplan", { ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, timeoutMs: 30 });
    expect(await probe.answer).toBeUndefined();
    await probe.close();
    expect(fake.spawns()).toEqual([["--version"]]);
    expect(fake.closedChildren()).toBe(1);
  });

  it("cancels an owned preflight on bootstrap disposal without retrying or spawning a transport", async () => {
    const bootstrap = await beginEngineBootstrap(getEnginePlugin("claude")!);
    const report = vi.fn();
    const fake = fakeProbeSpawn({ holdVersion: true });
    const probe = startClaudePlanAliasProbe("opusplan", {
      ...PROBE_OPTIONS, spawnImpl: fake.spawnImpl, bootstrap, processOwnership: { hostPid: 42, generation: 1, report },
    });
    await bootstrap.dispose();
    expect(await probe.answer).toBeUndefined();
    expect(fake.spawns()).toEqual([["--version"]]);
    expect(fake.closedChildren()).toBe(1);
    if (process.platform !== "win32") {
      expect(report.mock.calls.map(([message]) => [message.pgid, message.exited])).toEqual([
        [1_000_000_001, undefined], [1_000_000_001, true],
      ]);
    }
  });
});
