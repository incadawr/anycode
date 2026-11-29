/**
 * Bounded "claude doctor" one-shot probe (SLICE-CC A3, cut §1.2 mirror of
 * main/codex-doctor.ts): trust-gate -> `--version` preflight (floor gate
 * `>=2.1.212`, R5-proved zero structural drift 212->214) -> auth-probe -> report.
 *
 * Auth-probe uses a no-turn control handshake:
 * a single `control_request{subtype:"initialize"}` over stream-json NDJSON,
 * with `CLAUDE_CONFIG_DIR=<profile>`, NO user turn EVER sent, EOF immediately
 * after the `control_response` (~300-800ms live). Sending a "cheap prompt"
 * turn instead is a documented $0.16 antipattern (W0 probe #13,
 * `w0-13-authprobe-cheap.jsonl`) — this file must never construct a
 * `type:"user"` message.
 *
 * OWN MINIMAL NDJSON/control-protocol CLIENT, deliberately not shared with the
 * future host/engines/claude/claude-client.ts (CC-B): a host->main import is
 * architecturally forbidden (mirrors main/codex-doctor.ts's own header,
 * itself mirroring shared/codex-timeouts.ts's reasoning).
 *
 * CUSTODY (cut §0.2 invariant 2): the `initialize` response's `account` object
 * (email/organization/subscriptionType — live, un-gated by `--setting-sources`,
 * W0 probe #2) is read only to compute readiness and an opaque catalog key
 * and is then discarded — `ClaudeDoctorReport`
 * (shared/claude-doctor.ts) never carries it, and this file never logs it.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { proxyValueCarriesCredential } from "@anycode/core/child-env";
import { StringDecoder } from "node:string_decoder";
import { loadClaudeCatalogSalt, claudeCliIdentity, claudeCatalogKey, projectClaudeModels } from "./claude-model-cache.js";
import { randomUUID } from "node:crypto";
import { ENV_CLAUDE_PROXY_URL, applyEngineProxyOverride } from "../shared/engines.js";
import { classifyClaudeBinaryPathTrust, type ClaudeBinaryTrustGateOutcome } from "./claude-binary.js";
import { augmentPathForGui } from "./codex-doctor.js";
import type { ClaudeDoctorReport } from "../shared/claude-doctor.js";
import type { BinaryTrustConsent } from "../shared/codex-binary-trust.js";
import { resolveClaudeConfigDir } from "../shared/claude-config-dir.js";
import { claudeModelSettingsArgs, readClaudeSettingsModel } from "../shared/claude-settings-model.js";

// ── version floor gate (cut §0.2 invariant 4 / §0.3-9: a floor, never an
// exact pin — R5 measured zero structural drift on initialize/get_usage/
// get_context_usage between 2.1.212 and 2.1.214) ──

const CLAUDE_MIN_VERSION = { major: 2, minor: 1, patch: 212 } as const;

interface ParsedClaudeVersion {
  major: number;
  minor: number;
  patch: number;
}

/** `claude --version` prints "<major>.<minor>.<patch> (Claude Code)" (verified live on the system binary, 2.1.214) — tolerant to a trailing-suffix drift, strict on the leading semver. */
export function parseClaudeVersion(output: string): ParsedClaudeVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(output.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersion(a: ParsedClaudeVersion, b: ParsedClaudeVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Floor only — no ceiling. */
export function meetsClaudeVersionFloor(version: ParsedClaudeVersion): boolean {
  return compareVersion(version, CLAUDE_MIN_VERSION) >= 0;
}

// ── doctor-scoped timeouts (local, NOT shared/claude-timeouts.ts — that
// module is CC-B's, for the long-lived engine client's teardown recipe; this
// bounded one-shot probe owns its own small, conservative constants) ──

const VERSION_PREFLIGHT_TIMEOUT_MS = 3_000;
/** Live ack lands in ~300-800ms (w0-13-authprobe-signedin.jsonl); generous bound. */
const INIT_HANDSHAKE_TIMEOUT_MS = 5_000;
/** No tool ever runs during a handshake-only probe, so there is no background-bash drain to wait out (unlike CC-B's long-lived engine teardown). */
const TEARDOWN_STDIN_EOF_WAIT_MS = 1_000;
const TEARDOWN_SIGTERM_WAIT_MS = 1_000;
const TEARDOWN_SIGKILL_WAIT_MS = 1_000;

const MAX_LINE_BYTES = 5 * 1024 * 1024;

/**
 * Spawn argv proven live by W0 probes #2/#7/#13 (fixtures
 * `w0-13-authprobe-signed{in,out}.jsonl`, `w0-07-verify1-configdir-probe.jsonl`):
 * `--permission-prompt-tool stdio` is required for the control channel to be
 * live at all (probe #2 — without it headless `-p` silently auto-denies and
 * never routes anything to us, though the `initialize` handshake itself is
 * independent of the permission bridge); `--setting-sources project,local
 * --strict-mcp-config` is the isolation baseline every W0 capture used.
 * `--permission-mode default` is the EXACT flag value the harness passed for
 * these captures — the doctor never exercises permission mode (no tool call
 * ever happens on a handshake-only run), so this reproduces the proven
 * invocation byte-for-byte rather than substituting an untested value.
 */
const AUTH_PROBE_ARGS: readonly string[] = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--replay-user-messages",
  "--setting-sources",
  "project,local",
  "--strict-mcp-config",
  "--permission-prompt-tool",
  "stdio",
  "--permission-mode",
  "default",
];

/**
 * Explicit child env allowlist (mirrors main/codex-doctor.ts's
 * `buildDoctorChildEnv`, duplicated for the same host->main-independence
 * reason — see this file's header). Never spreads the doctor's own
 * `process.env` wholesale: no ambient ANYCODE_/ANTHROPIC secret leaks into
 * the spawned Claude child this way. Hygiene vars mirror the CC-B spawn
 * recipe (cut §1.3) since they cost nothing and are harmless on a
 * handshake-only probe; `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` (silently
 * override the subscription) and the ambient `CLAUDECODE` (breaks a nested
 * claude-under-claude-code launch — our own dev run inherits it) are excluded
 * by the allowlist, never forwarded.
 */
export function buildClaudeDoctorChildEnv(
  source: NodeJS.ProcessEnv,
  profileDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
  relayUrl?: string,
): NodeJS.ProcessEnv {
  const posixKeys = [
    "HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  ];
  const winKeys = [
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATH", "PATHEXT",
    "SystemRoot", "SYSTEMROOT", "ComSpec", "USERNAME", "PROGRAMDATA",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of platform === "win32" ? winKeys : posixKeys) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  // rework: a credentialed proxy never reaches the doctor CLI —
  // `relayUrl` is the relay of THIS source env's own credentialed upstream
  // (main's `doctorRelayUrl` resolves it per value — blocker B2), so the swap
  // never substitutes a relay fronting a different proxy. Fail-closed without
  // a relay. Unlike the codex doctor this builder's allowlist names NO proxy
  // var (the pinned asymmetry), so the swap reads the SOURCE: only a
  // CREDENTIALED value crosses, and only as the relay URL — a credential-less
  // shell proxy keeps not reaching this child at all. The engine carrier
  // below still wins for an engine-scoped profile; `direct` still clears
  // everything.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const) {
    const value = source[name];
    if (typeof value === "string" && proxyValueCarriesCredential(value)) {
      if (relayUrl !== undefined) env[name] = relayUrl;
      else delete env[name];
    }
  }
  // Same GUI-launch PATH fix as the Codex doctor: the npm `claude` shim is a
  // node-shebang script too, so a Finder-launched probe hits the identical
  // exit-127 without the well-known prefixes appended.
  env.PATH = augmentPathForGui(env.PATH, platform);
  // Ambient by default (owner pivot): omitting `profileDir` sets no
  // `CLAUDE_CONFIG_DIR` key at all, so the probe diagnoses the SAME
  // `~/.claude` the user's own terminal is signed into. An explicit
  // `profileDir` keeps the isolated-profile capability available.
  const resolvedConfigDir = resolveClaudeConfigDir(profileDir);
  if (resolvedConfigDir !== undefined) env.CLAUDE_CONFIG_DIR = resolvedConfigDir;
  env.DISABLE_AUTOUPDATER = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.DISABLE_TELEMETRY = "1";
  env.DISABLE_ERROR_REPORTING = "1";
  env.CLAUDE_CODE_ENTRYPOINT = "anycode";
  // the engine-level proxy, if main stamped its carrier into `source`.
  // This probe makes no network call of its own, so the override is here for the
  // mirror claim in this function's header — the session child's builder applies
  // the same call, and a builder that declares itself a mirror has to stay one.
  //
  // Note what this does NOT change: the allowlist above still names no proxy
  // var, so a SHELL-exported proxy leaks into this child exactly as little as it
  // did before (i.e. not at all). That asymmetry with the codex doctor is
  // pre-existing and deliberately left alone here — only a carrier triggers this
  // override, and main emits no carrier when the shell owns the family.
  applyEngineProxyOverride(env, source, ENV_CLAUDE_PROXY_URL);
  return env;
}

// ── result projection (custody-cleared: never retains account/email) ──

/**
 * `true` when the `initialize` response's `account` reflects a signed-in
 * profile (W0 probe #13 discriminator: `account.tokenSource !== "none"`,
 * equivalently `account.subscriptionType !== undefined`). Reads ONLY
 * `tokenSource`/`subscriptionType` — never retains `email`/`organization`.
 */
function isClaudeSignedIn(account: unknown): boolean {
  if (typeof account !== "object" || account === null) return false;
  const tokenSource = (account as { tokenSource?: unknown }).tokenSource;
  const subscriptionType = (account as { subscriptionType?: unknown }).subscriptionType;
  if (typeof tokenSource === "string") return tokenSource !== "none";
  return subscriptionType !== undefined;
}

// ── bounded process-group helpers (mirror main/codex-doctor.ts's) ──

function raceExitOrTimeout(exited: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** `kill(-pgid, 0)` is a pure existence probe: an empty group raises ESRCH, the success case. */
function sweepGroup(pid: number | undefined): void {
  if (pid === undefined || process.platform === "win32") return;
  try {
    process.kill(-pid, 0);
  } catch {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // raced us to exit
  }
}

function signalGroupOrChild(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // group already gone; narrow fallback below
    }
  }
  try {
    child.kill(signal);
  } catch {
    // best effort only
  }
}

/**
 * Words that make a KEY secret-shaped. Keys are split on camelCase and on
 * punctuation first, so `accessToken`, `ANTHROPIC_API_KEY`, `client-secret` and
 * `apikey` all resolve to words a human would call secret.
 */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter((word) => word !== "");
}

/** True when a key NAME announces a credential, regardless of the value's shape. */
function looksSecretKey(key: string): boolean {
  return keyWords(key).some((word) =>
    word.includes("token") ||
    word.includes("secret") ||
    word.includes("password") ||
    word.includes("passwd") ||
    word.includes("credential") ||
    word.includes("cookie") ||
    word.includes("session") ||
    word === "auth" ||
    word === "authorization" ||
    word.endsWith("auth") ||
    // `monkey`/`keyword`-style collisions over-redact, which is the safe side.
    word.endsWith("key"),
  );
}

/**
 * A secret-named key followed by `=` or `:` and a value. The key may be quoted
 * (`{"accessToken":"…"}`, `'client_secret': '…'`) and the value may be a quoted
 * JSON string, a quoted single-token string, a `Bearer`/`Basic`/`Token`-prefixed
 * credential, or a bare run. The WHOLE pair is replaced: a diagnostic that
 * names `ANTHROPIC_API_KEY` next to a value is as telling as the value.
 * Group 1 is the `key:` / `key=` prefix, group 2 the value.
 */
const SECRET_ASSIGNMENT =
  /((?:"|')?[A-Za-z_][A-Za-z0-9_.-]{0,40}(?:"|')?\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:(?:Bearer|Basic|Token)\s+)?[^\s,;}\]]+)/g;

/** The key NAME inside a matched `key:` / `key=` prefix. */
function assignmentKey(prefix: string): string {
  return prefix.replace(/[=:]\s*$/, "").replace(/^["']/, "");
}

/**
 * Credential-shaped spans in text that came from OUTSIDE this process (a
 * wrapper script's stderr). The doctor's own env is an allowlist, but nothing
 * stops a broken wrapper from echoing its environment into its last line — and
 * that line ends up in `ClaudeDoctorReport.error`, which crosses IPC into
 * Settings.
 *
 * Redaction is structural, not a handful of vendor shapes: (1) any
 * `key=value` / `"key": value` pair whose KEY reads secret, whatever the value
 * looks like; (2) well-known token prefixes, bearer credentials and JWTs, for
 * values that appear on their own; (3) e-mail addresses (account data the
 * report must never carry); (4) long opaque runs with no known prefix. The
 * masked text is what gets bounded afterwards, so a truncated fragment cannot
 * survive either.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // Provider-style keys: sk-…, sk-ant-…, rk-…, pk-…
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{6,}/g,
  // GitHub, Slack, AWS, Google API keys
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  // Bearer credentials and JWTs
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // Account data: any e-mail address, quoted or bare.
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  // A long, opaque, unquoted run: a token no prefix announced. Paths are not
  // matched (`/` and `.` break the run), so a module path stays readable.
  /\b[A-Za-z0-9+_-]{32,}={0,2}\b/g,
];

/** Replaces credential-shaped spans with `<redacted>`. Exported for the plain-text gate. */
export function maskCredentials(text: string): string {
  const masked = text.replace(SECRET_ASSIGNMENT, (match: string, prefix: string, value: string) => {
    if (looksSecretKey(assignmentKey(prefix))) {
      return "<redacted>";
    }
    // An ORDINARY key must not shield a secret in its value: `info:
    // {"accessToken":"…"}` is one pair on the surface and another inside, and
    // the value is shorter, so this recursion terminates.
    const inner = maskCredentials(value);
    return inner === value ? match : `${prefix}${inner}`;
  });
  return CREDENTIAL_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "<redacted>"), masked);
}

interface PreflightResult {
  version?: string;
  error?: string;
}

/**
 * `--version` preflight: its own short-lived process GROUP, reaped on every
 * settle path (mirrors main/codex-doctor.ts's `preflightVersion`) — a wrapper
 * script that forks a grandchild and hangs must not strand it.
 */
function preflightVersion(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  spawnImpl: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
  timeoutMs: number,
  cancellation?: DoctorCancellation,
): Promise<PreflightResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let disarm: () => void = () => {};
    const child = spawnImpl(binaryPath, ["--version"], {
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const settle = (result: PreflightResult): void => {
      if (settled) return;
      settled = true;
      disarm();
      clearTimeout(timer);
      // The group dies before this promise resolves, on EVERY path including
      // cancellation — that is the property the outer watchdog now depends on.
      signalGroupOrChild(child, "SIGKILL");
      resolve(result);
    };
    disarm = cancellation?.arm(() => settle({ error: "claude doctor aborted" })) ?? (() => {});
    const timer = setTimeout(() => {
      settle({ error: `Claude version check timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      // Bounded: the report crosses IPC; a chatty wrapper must not carry the
      // whole log into the Settings pane.
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.once("error", (error) => settle({ error: `Claude version check failed: ${maskCredentials(error.message)}` }));
    child.once("close", (code) => {
      if (code !== 0) {
        // The exit code alone gives the user nothing to act on (an isolated
        // HOME, a broken wrapper script and a missing dynamic library all
        // look the same). Carry the CLI's own last words as the cause —
        // scrubbed of anything credential-shaped first, then bounded.
        const cause = maskCredentials(stderr)
          .replace(/\u001b\[[0-9;]*m/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(-240);
        settle({ error: `Claude version check exited with code ${code ?? "null"}${cause ? `: ${cause}` : ""}` });
        return;
      }
      settle({ version: stdout });
    });
  });
}

type HandshakeResult = { ok: true; account: unknown; models?: unknown } | { ok: false; error: string };

/**
 * The auth-probe itself: spawn -> ONE `control_request{subtype:"initialize"}`
 * -> wait for the matching `control_response` -> bounded teardown, EOF right
 * after (never a user turn — W0 probe #13's proven $0 recipe). The child's
 * process GROUP is torn down before this function resolves, on every path.
 */
async function runInitializeHandshake(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  spawnImpl: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
  timeoutMs: number,
  cancellation?: DoctorCancellation,
  configuredModel?: string,
): Promise<HandshakeResult> {
  const child = spawnImpl(binaryPath, [...AUTH_PROBE_ARGS, ...claudeModelSettingsArgs(configuredModel)], {
    env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });

  const requestId = randomUUID();
  const decoder = new StringDecoder("utf8");
  let lineBuffer = "";

  const result = await new Promise<HandshakeResult>((resolve) => {
    let settled = false;
    let disarm: () => void = () => {};
    const settle = (value: HandshakeResult): void => {
      if (settled) return;
      settled = true;
      disarm();
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      settle({ ok: false, error: `Claude auth-probe timed out after ${timeoutMs}ms waiting for control_response` });
    }, timeoutMs);
    // Cancellation settles this promise early, but the bounded teardown below
    // it still runs to completion before the function returns — the child is
    // never left behind for an app exit to orphan.
    disarm = cancellation?.arm(() => settle({ ok: false, error: "claude doctor aborted" })) ?? (() => {});

    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuffer += decoder.write(chunk);
      for (;;) {
        const newline = lineBuffer.indexOf("\n");
        if (newline < 0) break;
        const line = lineBuffer.slice(0, newline).replace(/\r$/, "");
        lineBuffer = lineBuffer.slice(newline + 1);
        if (line === "") continue;
        if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
          settle({ ok: false, error: `Claude process emitted a line exceeding ${MAX_LINE_BYTES} bytes` });
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // tolerant: skip a malformed line rather than failing the whole probe
        }
        if (typeof message !== "object" || message === null) continue;
        const envelope = message as {
          type?: unknown;
          response?: { subtype?: unknown; request_id?: unknown; response?: unknown; error?: unknown };
        };
        if (envelope.type === "control_response" && envelope.response?.request_id === requestId) {
          if (envelope.response.subtype === "success") {
            const account = (envelope.response.response as { account?: unknown } | undefined)?.account;
            settle({ ok: true, account, models: (envelope.response.response as { models?: unknown } | undefined)?.models });
          } else {
            const errorText = typeof envelope.response.error === "string" ? envelope.response.error : "unknown control error";
            settle({ ok: false, error: `Claude control-protocol initialize failed: ${errorText}` });
          }
          return;
        }
        // Any other message is ignored — this probe answers exactly one
        // question over the control channel and never sends a user turn
        // regardless of what else the CLI happens to emit.
      }
    });
    child.stdout?.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.once("error", (error) => settle({ ok: false, error: `Claude auth-probe spawn error: ${error.message}` }));
    child.once("close", () => {
      settle({ ok: false, error: "Claude process exited before completing the initialize handshake" });
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`,
      );
    } catch (error) {
      settle({
        ok: false,
        error: `Claude auth-probe failed to write initialize request: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  });

  // Bounded, EOF-first teardown (cut §1.2 test-hazard (a)): EOF right after
  // the control_response — no session file is ever created because no turn
  // ever ran.
  const pid = child.pid;
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    child.stdin?.end();
  } catch {
    // may have already exited
  }
  if (!(await raceExitOrTimeout(exited, TEARDOWN_STDIN_EOF_WAIT_MS))) {
    signalGroupOrChild(child, "SIGTERM");
    if (!(await raceExitOrTimeout(exited, TEARDOWN_SIGTERM_WAIT_MS))) {
      signalGroupOrChild(child, "SIGKILL");
      await raceExitOrTimeout(exited, TEARDOWN_SIGKILL_WAIT_MS);
    }
  }
  sweepGroup(pid);

  return result;
}

/**
 * Relays the outer watchdog/abort INTO whichever phase is currently running.
 *
 * Racing the phase chain to a return instead (`Promise.race([steps, aborted])`)
 * is what this replaces, and it was unsound: the race resolves while the phase
 * is still holding a live, detached `claude` child, so the caller believes the
 * doctor settled and an immediate app exit abandons the teardown promise —
 * leaving the process group orphaned. Cancelling through this instead lets the
 * active phase settle EARLY but still through its own bounded EOF/TERM/KILL
 * chain, so `runClaudeDoctor` never returns while a child is alive.
 */
class DoctorCancellation {
  private active: (() => void) | null = null;
  private tripped = false;

  get cancelled(): boolean {
    return this.tripped;
  }

  /**
   * Registers the running phase's early-settle. Returns its disarm, which the
   * phase MUST call once it settles for any reason. An already-tripped
   * cancellation settles the phase immediately.
   */
  arm(cancel: () => void): () => void {
    if (this.tripped) {
      cancel();
      return () => {};
    }
    this.active = cancel;
    return () => {
      if (this.active === cancel) this.active = null;
    };
  }

  trip(): void {
    if (this.tripped) return;
    this.tripped = true;
    const cancel = this.active;
    this.active = null;
    cancel?.();
  }
}

export interface RunClaudeDoctorOptions {
  /** Overall watchdog; defaults to the sum of every phase below plus headroom. */
  timeoutMs?: number;
  /** Source env the child's allowlisted env is built from (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** DI seam for tests (fake/adversarial children). */
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Aborts the run (app quit): the in-flight phase gives up; its own bounded teardown still runs before it settles. */
  signal?: AbortSignal;
  /** DI seam for the spawn-time trust gate; production re-reads the real filesystem (`classifyClaudeBinaryPathTrust`). */
  trust?: (binaryPath: string) => ClaudeBinaryTrustGateOutcome;
  /**
   * Isolated-profile override (owner pivot: OPTIONAL). Omitted (the product
   * default) means the probe sets no `CLAUDE_CONFIG_DIR` at all and diagnoses
   * the ambient `~/.claude`. Callers that need isolation — an env-gated live
   * test proving the `signed_out` discriminator against a fresh temp dir —
   * pass an explicit path here instead.
   */
  profileDir?: string;
  /** App settings directory, never the CLI auth directory. */
  catalogCacheDir?: string;
  versionTimeoutMs?: number;
  initTimeoutMs?: number;
  /** Live per-path binary-trust consents, fed to the default `trust` closure; ignored when `trust` is explicitly injected. Absent/default `[]` keeps today's wall byte-for-byte. */
  consents?: readonly BinaryTrustConsent[];
  /**
   * MAIN's own credential-free relay URL. A credentialed proxy in
   * the source env is swapped for it in the child env (fail-closed drop when
   * absent) — the doctor CLI never sees `user:pass@`.
   */
  relayUrl?: string;
}

/**
 * Runs one bounded doctor pass against `binaryPath`, diagnosing
 * `options.profileDir`. Never throws — every failure mode (timeout, spawn
 * error, malformed wire, unsupported version, signed-out) resolves to a
 * `ClaudeDoctorReport`. The spawned child (if any) is ALWAYS torn down
 * (bounded) before this function returns.
 */
export async function runClaudeDoctor(binaryPath: string, options: RunClaudeDoctorOptions): Promise<ClaudeDoctorReport> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const platform = options.platform ?? process.platform;
  const trust = options.trust ?? ((path: string) => classifyClaudeBinaryPathTrust(path, undefined, platform, undefined, options.consents ?? []));
  const versionTimeoutMs = options.versionTimeoutMs ?? VERSION_PREFLIGHT_TIMEOUT_MS;
  const initTimeoutMs = options.initTimeoutMs ?? INIT_HANDSHAKE_TIMEOUT_MS;
  const watchdogMs =
    options.timeoutMs ??
    versionTimeoutMs + initTimeoutMs + TEARDOWN_STDIN_EOF_WAIT_MS + TEARDOWN_SIGTERM_WAIT_MS + TEARDOWN_SIGKILL_WAIT_MS + 2_000;
  const childEnv = buildClaudeDoctorChildEnv(options.env ?? process.env, options.profileDir, platform, options.relayUrl);
  const cancellation = new DoctorCancellation();
  const quitRequested = (): boolean => options.signal?.aborted === true || cancellation.cancelled;

  const steps = async (): Promise<ClaudeDoctorReport> => {
    if (quitRequested()) {
      return { status: "error", error: "claude doctor aborted" };
    }
    const untrusted = trust(binaryPath);
    if (untrusted !== null) {
      return {
        status: "error",
        error: untrusted.reason,
        ...(untrusted.kind === "refused" && untrusted.consentable
          ? { trustRefusal: { binaryPath: untrusted.resolvedPath, reason: untrusted.reason, staleConsent: untrusted.staleConsent } }
          : {}),
      };
    }
    const preflight = await preflightVersion(binaryPath, childEnv, spawnImpl, versionTimeoutMs, cancellation);
    if (preflight.error !== undefined) {
      return { status: "error", error: preflight.error };
    }
    const parsed = parseClaudeVersion(preflight.version ?? "");
    if (parsed === null) {
      return { status: "error", error: `Unrecognized Claude version output: ${(preflight.version ?? "").trim() || "(empty)"}` };
    }
    const version = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    if (!meetsClaudeVersionFloor(parsed)) {
      return { status: "update_required", version };
    }

    if (quitRequested()) {
      return { status: "error", error: "claude doctor aborted" };
    }
    const configuredModel = readClaudeSettingsModel(childEnv);
    // Re-validated immediately before this spawn (TOCTOU narrowing, mirrors
    // main/codex-doctor.ts) — the preflight's own trust check is now stale by
    // a whole `--version` round trip.
    const untrustedAtSpawn = trust(binaryPath);
    if (untrustedAtSpawn !== null) {
      return {
        status: "error",
        error: untrustedAtSpawn.reason,
        ...(untrustedAtSpawn.kind === "refused" && untrustedAtSpawn.consentable
          ? { trustRefusal: { binaryPath: untrustedAtSpawn.resolvedPath, reason: untrustedAtSpawn.reason, staleConsent: untrustedAtSpawn.staleConsent } }
          : {}),
      };
    }

    const cliIdentity = claudeCliIdentity(binaryPath);
    const handshake = await runInitializeHandshake(binaryPath, childEnv, spawnImpl, initTimeoutMs, cancellation, configuredModel);
    if (!handshake.ok) {
      return { status: "error", version, error: handshake.error };
    }
    const status = isClaudeSignedIn(handshake.account) ? "ready" : "signed_out";
    const catalogIdentity = cliIdentity === claudeCliIdentity(binaryPath)
      ? claudeCatalogKey(handshake.account, cliIdentity, version, options.catalogCacheDir ? loadClaudeCatalogSalt(options.catalogCacheDir) : undefined) : undefined;
    const models = Array.isArray(handshake.models) ? projectClaudeModels(handshake.models, maskCredentials) : undefined;
    const resolved = configuredModel === undefined ? [] : models?.filter(model => model.resolvedId === configuredModel) ?? [];
    const configuredChoice = models?.find(model => model.id === configuredModel)
      ?? resolved.find(model => model.id !== "default" && !model.id.endsWith("[1m]"))
      ?? resolved.find(model => model.id !== "default") ?? resolved[0];
    return { status, version, ...(status === "ready" && catalogIdentity ? {
      catalogIdentity,
      ...(models !== undefined ? { models } : {}),
      ...(configuredChoice !== undefined ? { configuredModel: configuredChoice.id } : {}),
    } : {}) };
  };

  // The watchdog and the abort signal both CANCEL rather than race: whichever
  // fires trips the active phase, and we then AWAIT the phase chain so its
  // bounded teardown (EOF -> SIGTERM -> SIGKILL -> group sweep) has completed
  // before this function returns. Returning early instead would hand the caller
  // a settled doctor while a detached `claude` child was still alive, and an
  // immediate app exit would abandon the teardown promise and orphan the group.
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    cancellation.trip();
  }, watchdogMs);
  const onAbort = (): void => cancellation.trip();
  const signal = options.signal;
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted === true) cancellation.trip();

  try {
    const report = await steps();
    if (!cancellation.cancelled) return report;
    return {
      status: "error",
      error: watchdogFired ? `claude doctor exceeded its ${watchdogMs}ms watchdog` : "claude doctor aborted",
    };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener("abort", onAbort);
  }
}
