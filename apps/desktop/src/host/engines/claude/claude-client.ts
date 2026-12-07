/**
 * Isolated `claude` CLI transport (SLICE-CC B2/B3, cut §1.3): spawn, NDJSON
 * framing, `initialize` handshake, bidirectional control-protocol routing,
 * bounded teardown, process-group ownership. Deliberately transport-only — no
 * event-to-AgentEvent translation, no approval UI, no resume (CC-C/CC-D).
 *
 * Structurally mirrors host/engines/codex/app-server-client.ts (line-buffer,
 * backpressure, teardown, ownership, per-spawn trust re-check) but speaks an
 * entirely different wire: NDJSON control-envelopes instead of JSON-RPC, with
 * TWO independent correlation channels instead of one id space — our own
 * control_request/control_response pending map, and an id-less turn-message
 * notification queue (contract §1/§2).
 */

import { claudeOrchestrationSpawnOptions } from "./orchestration-policy.js";
import { randomUUID } from "node:crypto";
import type { BuiltinSnapshotLease } from "../../skills/builtin-snapshot.js";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { proxyRelayLookup } from "@anycode/core/proxy-relay";
import { proxyValueCarriesCredential } from "@anycode/core/child-env";
import type { EngineBootstrap } from "../bootstrap.js";
import type { EngineProcessRegistrationMessage } from "../../../shared/engines.js";
import { CLAUDE_CONTEXT_WINDOW_MAX, CLAUDE_CONTEXT_WINDOW_MIN, ENGINE_PROCESS_REGISTRATION_TYPE, ENV_CLAUDE_CONTEXT_WINDOW, ENV_CLAUDE_PROXY_URL, applyEngineProxyOverride } from "../../../shared/engines.js";
import { SESSION_TOOL_ENV_KEYS } from "../../../shared/session-env.js";
import { checkConsentedBinaryTrust, type BinaryTrustConsent, type CodexPathStat } from "../../../shared/codex-binary-trust.js";
import { resolveClaudeConfigDir } from "../../../shared/claude-config-dir.js";
import { claudeModelSettingsArgs, hasClaudeProjectModel, readClaudeSettingsModel } from "../../../shared/claude-settings-model.js";
import {
  CLAUDE_CONTROL_REQUEST_TIMEOUT_MS,
  CLAUDE_INIT_HANDSHAKE_TIMEOUT_MS,
  CLAUDE_TEARDOWN_SIGKILL_WAIT_MS,
  CLAUDE_TEARDOWN_SIGTERM_WAIT_MS,
  CLAUDE_TEARDOWN_STDIN_EOF_WAIT_MS,
  CLAUDE_VERSION_PREFLIGHT_TIMEOUT_MS,
} from "../../../shared/claude-timeouts.js";
import {
  EngineVersionError,
  GATED_CAPABILITY,
  buildControlRequest,
  hasGatedCapability,
  isClaudeStreamMessageType,
  isClaudeSystemInitMessage,
  isClaudeTransportOnlyType,
  isSupportedClaudeVersion,
  parseClaudeVersion,
  unhandledControlError,
  type ClaudeControlCancelRequestEnvelope,
  type ClaudeControlRequestEnvelope,
  type ClaudeControlResponseEnvelope,
  type ClaudeStreamMessage,
  type PermissionModeFlag,
} from "./protocol.js";

export const CLAUDE_MAX_LINE_BYTES = 10 * 1024 * 1024;
export const CLAUDE_NOTIFICATION_HIGH_WATER = 512;
export const CLAUDE_NOTIFICATION_LOW_WATER = 128;
const STDERR_TAIL_BYTES = 128 * 1024;

export class ClaudeClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeClientError";
  }
}

// ── spawn argv (cut §1.3) ──

export interface ClaudeSpawnArgsOptions {
  pluginDir?: string;
  orchestrationSpawn?: import("./orchestration-policy.js").ClaudeOrchestrationSpawnSnapshot;
  /** A control-only model query with hooks and session persistence disabled. */
  modelProbe?: boolean;
  /**
   * Omitted entirely (no `--permission-mode` in argv) when undefined. That is
   * the RESUME posture: a resumed native session carries its own surviving
   * `permissionMode` (probe #4), and passing ours would overwrite it before
   * the first `system/init` can report it (hazard (b)).
   */
  permissionModeFlag?: PermissionModeFlag;
  model?: string;
  configuredModel?: string;
  /**
   * Initial reasoning-effort level. Omitted entirely when undefined
   * — the CLI's own default effort applies, exactly like an omitted `--model`
   * defers to the account default. Unlike `model`, this rides EVERY spawn,
   * resume included: `system/init` never reports an effort back (no wire
   * field exists for it, contract §1), so there is no native truth a resend
   * could clobber — we are the only record of what was chosen.
   */
  effort?: string;
  sessionId?: string;
  resume?: string;
  /**
   * turn budget for a session child — mapped to the CLI's native
   * `--max-turns <n>` flag. Omitted entirely when undefined (the CLI's own
   * default). VERIFIED against the installed 2.1.296 binary (read-only
   * evidence, no API turn): the option is yargs-registered as
   * `--max-turns <turns>` "Maximum number of agentic turns in non-interactive
   * mode. This will early exit the conversation after the specified number of
   * turns" with hideHelp() — so it is absent from `-p --help`; hidden ≠
   * unregistered. The binary's own embedded
   * SDK harness spawns itself with `["-p","--output-format","stream-json",
   * "--verbose","--max-turns",String(n),...]`, i.e. the flag is exercised in
   * EXACTLY our spawn mode; and a non-authenticated parser probe
   * (`claude --max-turns 5 --version`) parses cleanly while `abc`/missing
   * values produce `error: option '--max-turns <turns>' argument ... is
   * invalid. must be a number` — registered and actively validated. How a
   * capped run terminalizes depends on the frame (event-translator.ts
   * resultOutcome): with `terminal_reason:"max_turns"` it is a bounded-out
   * `loop_end:"max_turns"`; a SUBTYPE-ONLY `error_max_turns` result (no
   * terminal_reason) falls to the subtype fallback and stays an honest named
   * ERROR terminal (cut §1.4: terminal_reason is canonical, subtype is only
   * the fallback). `num_turns` reaches the child-runner outcome as `turns`
   * (engine-children.ts).
   */
  maxTurns?: number;
  /**
   * absolute path of the private 0600 `--mcp-config` document
   * materialized by the host boot (mcp-forward-boot.ts). Omitted entirely
   * when undefined — the argv is byte-identical to the spawn.
   */
  mcpConfigPath?: string;
  /**
   * when true the engine spawn omits `--disable-slash-commands` so
   * host-built `/compact` user frames are interpreted. NEVER set for subagent
   * children (engine-children.ts builds its own argv).
   */
  enableSlashPassthrough?: boolean;
  /**
   * cross-review M2: `CLAUDE_AGENT_BRIDGE_PROMPT`, supplied
   * ONLY on a boot whose agent bridge is announced (a non-empty profile
   * catalog, non-child boot — the same switch that supplies `mcpBridge`).
   * When present it is appended to `--append-system-prompt`'s value as a
   * second paragraph; when absent the argv is byte-identical to the
   * pre-4056 spawn (a bridge-less session must never be taught the
   * `mcp__anycode__agent` tool's name).
   */
  agentBridgePrompt?: string;
  /**
   * xfix D1: when `false`, the spawn's `--setting-sources`
   * narrows from `project,local` to `user`, so Claude Code's OWN project
   * settings (`.claude/settings.json` / `.claude/settings.local.json` hooks
   * and MCP servers — both files live in the untrusted workspace this process
   * is spawned with as cwd) are never read. `user` alone is verified against
   * the pinned 2.1.296 binary: `--help` documents "(user, project, local)"
   * and the parser refuses unknown values. Absent or `true` keeps the
   * historical `project,local` byte-for-byte.
   */
  projectTrusted?: boolean;
}

/**
 * the append-system-prompt seam. The stock `claude` system prompt
 * describes its own output as rendered in a terminal — false under AnyCode,
 * where stdout is captured by the Electron host and rendered as markdown in
 * the desktop chat panel. This corrects the surface claim (and the ownership
 * boundary around the CLI's own subagent registry/skills/slash-commands)
 * without replacing the stock prompt outright. Static and prompt-cacheable;
 * no native truth exists for it (`system/init` never reports it back), so
 * there is nothing for a resend to clobber — same rationale as `effort` below.
 *
 * cross-review M2: the delegation sentence ("To delegate to an
 * AnyCode agent profile, call the mcp__anycode__agent tool…") is deliberately
 * NOT here. The bridge behind that tool is announced per-boot — only when the
 * host's profile catalog is non-empty (`ClaudeEngineCreateOptions.mcpBridge`'s
 * own switch doc) — so a static block naming it unconditionally would teach
 * the model a tool that does not exist in a bridge-less session (a hard
 * tool-use error when believed). The sentence lives in
 * `CLAUDE_AGENT_BRIDGE_PROMPT` below and rides the argv only when the door is
 * actually announced (`agentBridgePrompt`).
 */
const CLAUDE_APP_PLUGIN_PROMPT = "The anycode-app plugin separately supplies app builtins; same-name filesystem skills do not replace those app definitions.";
export const CLAUDE_GUI_SURFACE_PROMPT =
  "IMPORTANT SURFACE CORRECTION: this session runs inside AnyCode, a desktop GUI application — not a terminal. Anything above that describes output as rendered in a terminal does not apply here: your replies render as markdown in AnyCode's chat panel; ANSI escape codes, terminal colors, cursor control, and TTY affordances do not work. The user cannot see the raw stdout/stderr of your tool calls — never refer them to \"the output above\"; restate important results in your reply. Ownership boundary: the subagent registry behind the Task tool, the native skills catalog, and slash commands are Claude Code CLI features, not AnyCode features; their contents support no conclusions about AnyCode's own code, configuration, or agent profiles. The Task tool's own registry is not AnyCode's.";

/**
 * cross-review M2: the catalog-conditional half of the append —
 * appended (as a second paragraph) ONLY on a boot whose agent bridge is
 * announced (`host/index.ts` supplies it exactly when `mcpBridge` exists,
 * i.e. the profile catalog is non-empty and this is not a child boot). Kept
 * a separate constant so the always-on block above stays byte-identical for
 * bridge-less sessions and the condition remains testable at the argv seam.
 */
export const CLAUDE_AGENT_BRIDGE_PROMPT =
  "To delegate to an AnyCode agent profile, call the mcp__anycode__agent tool; for long tasks pass detach: true and end the turn — the agent's report arrives as your next message. Use mcp__anycode__agent_status to inspect background children.";

/**
 * The exact argv contract §1.3 pins, including the flags W0 proved are
 * mandatory-but-hidden: `--permission-prompt-tool stdio` (without it headless
 * `-p` silently auto-denies every tool permission — probe #2) and
 * `--disable-slash-commands` (without it the CLI's own built-in slash-command
 * and skill catalog leaks into `system/init`/`initialize.commands[]` — probe
 * #6; the flag is now CONDITIONAL — engine session spawns pass
 * `enableSlashPassthrough` so host-built allowlisted `/compact` user frames
 * are interpreted, with the UI-side closed allowlist as the compensating
 * control, while doctor/login/subagent-children keep it for isolation).
 * when the host materialized a private forward document, an
 * optional `--mcp-config <path>` pair rides IMMEDIATELY BEFORE
 * `--strict-mcp-config`, so only our configured servers (plus the in-band
 * anycode bridge, announced via `sdkMcpServers`) apply; absent, the argv is
 * unchanged (the finding "strict-mcp-config alone yields
 * `mcp_servers: []`" now carries our document instead of nothing).
 * `--append-system-prompt
 * <CLAUDE_GUI_SURFACE_PROMPT>` is mandatory-always-on for the same
 * reason as `effort`: no native truth exists for it, so it rides EVERY spawn,
 * unconditionally, including `--resume` — there is nothing a resumed native
 * session could have of its own to protect from being overwritten.
 * cross-review M2: `options.agentBridgePrompt` (the
 * catalog-conditional delegation sentence) is appended as a second paragraph
 * of the SAME single flag value — never a second flag — and only when the
 * caller supplied it, which is exactly when the bridge is announced.
 */
export function resolveClaudeSettingSources(projectTrusted?: boolean): string {
  return projectTrusted === false ? "user" : "project,local";
}

export function buildClaudeSpawnArgs(options: ClaudeSpawnArgsOptions): string[] {
  const overlay = options.orchestrationSpawn === undefined ? undefined : claudeOrchestrationSpawnOptions(options.orchestrationSpawn);
  if (overlay) options = { ...options, permissionModeFlag: overlay.permissionModeFlag, enableSlashPassthrough: false, mcpConfigPath: undefined,
    agentBridgePrompt: overlay.appendPrompt };
  const args = [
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
    ...(options.enableSlashPassthrough === true ? [] : ["--disable-slash-commands"]),
    "--setting-sources",
    // xfix D1: an untrusted workspace's .claude/settings.json
    // hooks must never reach the CLI's own settings loader. `project` and
    // `local` are both workspace files, so the untrusted spawn admits `user`
    // only (value verified against the pinned 2.1.296 binary — see
    // ClaudeSpawnArgsOptions.projectTrusted).
    overlay ? overlay.settingSources : resolveClaudeSettingSources(options.projectTrusted),
    ...(overlay
      ? ["--tools", overlay.tools, "--settings", overlay.settings, "--mcp-config", overlay.mcpConfig]
      : options.modelProbe
        ? ["--settings", '{"disableAllHooks":true}']
        : claudeModelSettingsArgs(options.configuredModel)),
    ...(options.modelProbe ? ["--no-session-persistence"] : []),
    ...(options.mcpConfigPath !== undefined ? ["--mcp-config", options.mcpConfigPath] : []),
    "--strict-mcp-config",
    "--append-system-prompt",
    [CLAUDE_GUI_SURFACE_PROMPT,
      ...(options.pluginDir !== undefined && overlay === undefined ? [CLAUDE_APP_PLUGIN_PROMPT] : []),
      ...(options.agentBridgePrompt !== undefined ? [options.agentBridgePrompt] : []),
    ].join("\n\n"),
  ];
  if (!overlay && options.pluginDir !== undefined) args.push("--plugin-dir", options.pluginDir);
  if (options.permissionModeFlag !== undefined) args.push("--permission-mode", options.permissionModeFlag);
  if (options.model !== undefined) args.push("--model", options.model);
  if (options.effort !== undefined) args.push("--effort", options.effort);
  if (options.maxTurns !== undefined) args.push("--max-turns", String(options.maxTurns));
  if (options.sessionId !== undefined) args.push("--session-id", options.sessionId);
  else if (options.resume !== undefined) args.push("--resume", options.resume);
  return args;
}

/**
 * The fail-soft parse behind `buildClaudeChildEnv`'s context-window override.
 * `env` values are untrusted strings (a hand-edited carrier, an old fork);
 * anything but a whole number inside the CLI's accepted range (bounds live in
 * shared/engines.ts) means "no override" — the CLI's own default — never a
 * partial or bogus limit.
 */
export function parseClaudeContextWindowOverride(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < CLAUDE_CONTEXT_WINDOW_MIN || value > CLAUDE_CONTEXT_WINDOW_MAX) return undefined;
  return value;
}

/**
 * Explicit child env custody: `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`
 * (silently override the subscription) and `CLAUDECODE` (breaks a nested
 * claude-under-claude-code launch) are never forwarded — the allowlist simply
 * never names them.
 *
 * `CLAUDE_CONFIG_DIR` goes through `resolveClaudeConfigDir` (owner pivot):
 * ambient is the product default, so an omitted `profileDir` sets NO
 * `CLAUDE_CONFIG_DIR` key at all and the CLI resolves its own `~/.claude`
 * exactly like a terminal invocation would. An explicit `profileDir` keeps
 * the isolated-profile capability available (used by the env-gated live
 * tests, which must never fall back to ambient).
 */
export function buildClaudeChildEnv(source: NodeJS.ProcessEnv, profileDir: string | undefined, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const posix = [
    "HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  ];
  const win = [
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATH", "PATHEXT",
    "SystemRoot", "SYSTEMROOT", "ComSpec", "USERNAME", "PROGRAMDATA",
  ];
  const passThrough = [
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy",
    "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    // part A: the session-identity pair, when main/host stamped it.
    ...SESSION_TOOL_ENV_KEYS,
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...(platform === "win32" ? win : posix), ...passThrough]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  // rework: a credentialed proxy never reaches the engine CLI —
  // each value is swapped for the relay of THAT value (blocker B2: the host
  // fork can hold several credentialed upstreams at once, and a relay
  // fronting a different one would silently re-route the child). Fail-closed
  // without a relay. The engine carrier below still wins for an
  // engine-scoped profile; `direct` still clears everything.
  const relayFor = proxyRelayLookup();
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const) {
    if (proxyValueCarriesCredential(env[name] ?? "")) {
      const relay = relayFor?.(env[name]!);
      if (relay !== undefined) env[name] = relay;
      else delete env[name];
    }
  }
  // ALL_PROXY/all_proxy ride the same passthrough list; the relay only fronts
  // the HTTP(S)_PROXY upstream, so a credentialed one is dropped — the DoD is
  // "no upstream password in an engine tab's env" (review).
  for (const name of ["ALL_PROXY", "all_proxy"] as const) {
    if (proxyValueCarriesCredential(env[name] ?? "")) delete env[name];
  }
  // `settings.claude.proxyUrl`, carried in from main under a private
  // name and turned into the real proxy family here. It OVERWRITES whatever the
  // passthrough list just copied in — that value can only be the connection's
  // proxy, since main withholds the carrier entirely when the shell owns the
  // family, which is precisely the `shell > engine > connection` ladder. Same
  // call runs for a subagent child (host/engine-children.ts funnels through this
  // builder), so a claude subagent of a CORE tab proxies by claude's setting.
  // The carrier itself is never forwarded: the allowlist above does not name it.
  applyEngineProxyOverride(env, source, ENV_CLAUDE_PROXY_URL);
  const resolvedConfigDir = resolveClaudeConfigDir(profileDir);
  if (resolvedConfigDir !== undefined) env.CLAUDE_CONFIG_DIR = resolvedConfigDir;
  // `settings.claude.contextWindowTokens`, carried in from main under a
  // private name and turned into the CLI's own auto-compact window override
  // here. The CLI clamps the value to the running model's window, so this
  // caps BOTH the context meter (`get_context_usage.maxTokens` — the
  // budgetTokens the renderer shows) and the CLI's auto-compact threshold.
  // Absent/garbage emits nothing: the CLI keeps its own default, exactly the
  // without-the-setting behavior. Never forwarded under the carrier name.
  const contextWindow = parseClaudeContextWindowOverride(source[ENV_CLAUDE_CONTEXT_WINDOW]);
  if (contextWindow !== undefined) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(contextWindow);
  env.DISABLE_AUTOUPDATER = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.DISABLE_TELEMETRY = "1";
  env.DISABLE_ERROR_REPORTING = "1";
  env.CLAUDE_CODE_ENTRYPOINT = "anycode";
  return env;
}

// ── custody: memoryFiles[].path redaction (contract §5, C2) ──
// `get_context_usage.memoryFiles[]` carries the REAL home path as a 0-token
// placeholder even under full CLAUDE_CONFIG_DIR isolation (BY DESIGN CLI, R-W0-6)
// — in two encodings: literal (`/Users/<user>`) and a dash-slug (`-Users-<user>`,
// how Claude Code names per-project state dirs). A redactor catching only one
// form silently passes the other (exactly how R-W0-8 evaded its own scan).

function dashSlug(homeDir: string): string {
  return homeDir.replace(/\//g, "-");
}

/** Rewrites both home-path encodings to `[HOME]`/`[HOME-SLUG]`, in string values AND object keys, recursively. */
export function redactHomePaths<T>(value: T, homeDir: string): T {
  if (homeDir.trim() === "") return value;
  const slug = dashSlug(homeDir);
  const rewrite = (input: string): string => input.split(homeDir).join("[HOME]").split(slug).join("[HOME-SLUG]");
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return rewrite(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        out[rewrite(key)] = walk(val);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

// ── binary trust (spawn-time TOCTOU gate) ──
// Duplicated from host/engines/codex/app-server-client.ts's own duplicate of
// main/claude-binary.ts's reader (same rationale, third occurrence): a
// host->main import is architecturally forbidden, so each layer re-implements
// the filesystem read over the SAME engine-agnostic shared/codex-binary-trust.ts
// policy ("the policy is engine-agnostic; renaming = a forbidden
// refactor of a shared file").

function toPathStat(
  path: string,
  stat: { isFile(): boolean; isDirectory(): boolean; mode: number; uid: number; gid: number; size?: number; mtimeMs?: number },
): CodexPathStat {
  return {
    path,
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function ancestorDirectories(resolvedFile: string, originalPath: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const walk = (start: string): void => {
    let current = start;
    for (;;) {
      if (!seen.has(current)) {
        seen.add(current);
        ordered.push(current);
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  walk(dirname(resolvedFile));
  if (resolvedFile !== originalPath) walk(dirname(originalPath));
  return ordered;
}

export function checkClaudeBinaryTrustOnDisk(
  binaryPath: string,
  platform: NodeJS.Platform = process.platform,
  consents: readonly BinaryTrustConsent[] = [],
): string | null {
  if (platform === "win32") return null;
  try {
    const resolved = realpathSync(binaryPath);
    const directories = ancestorDirectories(resolved, binaryPath).map((dir) => toPathStat(dir, statSync(dir)));
    return checkConsentedBinaryTrust(
      {
        file: toPathStat(resolved, statSync(resolved)),
        directories,
        uid: process.getuid?.() ?? -1,
        egid: process.getegid?.() ?? -1,
        platform,
      },
      consents,
    );
  } catch {
    return "Claude binary path does not exist";
  }
}

// ── client ──

type PendingControlRequest = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

export interface ControlRequestResponder {
  success(response?: unknown): void;
  error(message?: string): void;
}

export interface InboundControlRequest {
  requestId: string;
  subtype: string;
  request: Record<string, unknown>;
  /**
   * Aborted when the CLI WITHDRAWS this request via `control_cancel_request`
   * (contract §2.2 pairing rule — it does this by itself on interrupt,
   * `w0-03-interrupt-pending.jsonl`).
   *
   * Suppressing the late response is not enough on its own: an approval
   * handler parked on a user decision would stay parked, holding the modal
   * open and its own serialization latch shut, until something unrelated
   * settled it. A handler MUST use this to unwind whatever it is waiting on.
   */
  signal: AbortSignal;
}

export interface ClaudeClientOptions {
  pluginDir?: string;
  /** Root-only; evaluated once per new process, including resume. */
  prepareBuiltinSkills?: () => Promise<BuiltinSnapshotLease | undefined>;
  onBuiltinSkillNotice?: (reason: string) => void;
  onBuiltinSkillReady?: (stage: "prepared" | "CLI-reported", generation: string) => void;
  orchestrationSpawn?: ClaudeSpawnArgsOptions["orchestrationSpawn"];
  modelProbe?: boolean;
  onTerminal?: () => void;
  binaryPath: string;
  cwd: string;
  sourceEnv: NodeJS.ProcessEnv;
  /** Isolated-profile override (owner pivot: OPTIONAL, ambient `~/.claude` is the default when omitted). */
  profileDir?: string;
  /** CLI flag value (`manual` for the wire's `default`); defaults to `manual`. */
  permissionModeFlag?: PermissionModeFlag;
  model?: string;
  /** Explicit engine selection normally validated and applied after initialize. */
  requestedModel?: string;
  /** Skip the user model when restoring the orchestration base. */
  useConfiguredModel?: boolean;
  /** See `ClaudeSpawnArgsOptions.effort` — rides every spawn, fresh or resume. */
  effort?: string;
  /** See `ClaudeSpawnArgsOptions.maxTurns` — the native --max-turns cap for a session child. */
  maxTurns?: number;
  sessionId?: string;
  resume?: string;
  /** See `ClaudeSpawnArgsOptions.mcpConfigPath` — the CLIENT owns this file's lifetime until close. */
  mcpConfigPath?: string;
  /** See `ClaudeSpawnArgsOptions.enableSlashPassthrough` — engine sessions only, never subagent children. */
  enableSlashPassthrough?: boolean;
  /** See `ClaudeSpawnArgsOptions.agentBridgePrompt` (M2) — rides the spawn argv only when the bridge is announced. */
  agentBridgePrompt?: string;
  /** See `ClaudeSpawnArgsOptions.projectTrusted` (xfix D1) — narrows --setting-sources on the untrusted spawn. */
  projectTrusted?: boolean;
  binaryArgs?: readonly string[];
  bootstrap?: EngineBootstrap;
  /**
   * Handler for CLI->host control_request subtypes (`can_use_tool`,
   * `hook_callback`, `mcp_message`). Absent (or a handler that never settles)
   * means fail-closed: the cut's CC-B scope is transport-only, no approvals UI
   * ("the router answers with a fail-closed stub") — CC-C wires a real handler.
   */
  onControlRequest?: (request: InboundControlRequest, respond: ControlRequestResponder) => void | Promise<void>;
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  binaryTrust?: (binaryPath: string) => string | null;
  versionTimeoutMs?: number;
  initTimeoutMs?: number;
  controlRequestTimeoutMs?: number;
  maxLineBytes?: number;
  notificationHighWater?: number;
  notificationLowWater?: number;
  processOwnership?: {
    hostPid: number;
    generation: number;
    report(message: EngineProcessRegistrationMessage): void;
  };
}

export interface ClaudeAccountInfo {
  tokenSource?: string;
  subscriptionType?: string;
  apiProvider?: string;
}

export interface ClaudeInitializeResult {
  commands: unknown[];
  models: unknown[];
  /** Custody-redacted at this parse layer (cut §0.2 invariant 2) — email/organization are NEVER retained past this call. */
  account: ClaudeAccountInfo;
}

class NotificationQueue implements AsyncIterable<ClaudeStreamMessage> {
  private readonly values: ClaudeStreamMessage[] = [];
  private waiter: ((result: IteratorResult<ClaudeStreamMessage>) => void) | undefined;
  private closed = false;

  constructor(
    private readonly onHighWater: () => void,
    private readonly onLowWater: () => void,
    private readonly highWater: number,
    private readonly lowWater: number,
  ) {}

  push(value: ClaudeStreamMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value, done: false });
      return;
    }
    this.values.push(value);
    if (this.values.length > this.highWater) this.onHighWater();
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeStreamMessage> {
    return {
      next: (): Promise<IteratorResult<ClaudeStreamMessage>> => {
        const value = this.values.shift();
        if (value !== undefined) {
          if (this.values.length < this.lowWater) this.onLowWater();
          return Promise.resolve({ value, done: false });
        }
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

export class ClaudeClient {
  private readonly spawnImpl: NonNullable<ClaudeClientOptions["spawnImpl"]>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly decoder = new StringDecoder("utf8");
  /** Our own outbound control_request(s), keyed by the request_id WE generated. */
  private readonly pending = new Map<string, PendingControlRequest>();
  /** CLI-initiated inbound control_request(s) awaiting our answer, keyed by the CLI's request_id (contract §2.2 pairing rule). */
  private readonly pendingInbound = new Map<string, { settled: boolean; cancel: AbortController }>();
  private readonly maxLineBytes: number;
  private readonly initTimeoutMs: number;
  private readonly controlRequestTimeoutMs: number;
  private readonly queue: NotificationQueue;
  private readonly observers = new Set<(notification: ClaudeStreamMessage) => void>();
  private child: ChildProcess | null = null;
  private lineBuffer = "";
  private stderr = "";
  private closing = false;
  private cancelPreflight?: () => void;
  private closePromise: Promise<void> | null = null;
  private terminalError: Error | null = null;
  private stdoutPaused = false;
  private sawFirstSystemInit = false;
  /**
   * the private --mcp-config file this client owns from
   * construction. Undefined when no forwarding happened. Cleaned on every
   * terminal path (close before a child exists, start/preflight/spawn
   * failure, unexpected child close/error, ordinary close) — idempotent, and
   * the bootstrap-adopted disposer stays the single-slot `close()` seam.
   */
  private readonly ownedMcpConfigPath: string | undefined;
  private mcpConfigCleaned = false;

  constructor(private readonly options: ClaudeClientOptions) {
    this.spawnImpl = options.spawnImpl ?? ((command, args, opts) => spawn(command, args, opts));
    this.env = buildClaudeChildEnv(options.sourceEnv, options.profileDir, process.platform);
    this.homeDir = options.sourceEnv.HOME ?? options.sourceEnv.USERPROFILE ?? "";
    this.maxLineBytes = options.maxLineBytes ?? CLAUDE_MAX_LINE_BYTES;
    this.initTimeoutMs = options.initTimeoutMs ?? CLAUDE_INIT_HANDSHAKE_TIMEOUT_MS;
    this.controlRequestTimeoutMs = options.controlRequestTimeoutMs ?? CLAUDE_CONTROL_REQUEST_TIMEOUT_MS;
    const highWater = options.notificationHighWater ?? CLAUDE_NOTIFICATION_HIGH_WATER;
    const lowWater = options.notificationLowWater ?? CLAUDE_NOTIFICATION_LOW_WATER;
    if (lowWater >= highWater) throw new ClaudeClientError("notification low-water must be below high-water");
    this.ownedMcpConfigPath = options.mcpConfigPath;
    this.queue = new NotificationQueue(
      () => this.pauseStdout(),
      () => this.resumeStdout(),
      highWater,
      lowWater,
    );
  }

  get terminalFailure(): Error | null { return this.terminalError; }

  get hasPendingRequests(): boolean { return this.pending.size > 0 || this.pendingInbound.size > 0; }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get stderrTail(): string {
    return this.stderr;
  }

  notifications(): AsyncIterable<ClaudeStreamMessage> {
    return this.queue;
  }

  /** Synchronous tap on the turn-message stream, in wire order — diagnostic-only, never breaks the transport. */
  observeNotifications(observe: (notification: ClaudeStreamMessage) => void): () => void {
    this.observers.add(observe);
    return () => {
      this.observers.delete(observe);
    };
  }

  get hasBuiltinPlugin(): boolean { return this.builtinPlugin; }
  private builtinPlugin = false;
  private builtinGeneration: string | undefined;
  private settingsModel: string | undefined;
  get configuredModel(): string | undefined { return this.settingsModel; }

  /** Preflight + spawn only. Caller sends `initialize` after the bootstrap owns disposal. */
  async start(): Promise<void> {
    if (this.closing) throw new ClaudeClientError("claude client closed");
    if (this.child !== null) throw new ClaudeClientError("claude client already started");
    if (!isAbsolute(this.options.binaryPath)) {
      throw new EngineVersionError("Claude binary path must be absolute");
    }
    let lease: BuiltinSnapshotLease | undefined;
    try {
      await this.preflightVersion();
      if (this.closing) throw new ClaudeClientError("claude client closed");
      // Re-validated HERE, immediately before THIS spawn — the preflight's own
      // trust check is stale by a whole `--version` round trip (TOCTOU).
      this.assertTrusted();
      let pluginDir = this.options.orchestrationSpawn ? undefined : this.options.pluginDir;
      if (!this.options.orchestrationSpawn && this.options.prepareBuiltinSkills) {
        try {
          // Help only: no model frame. Unsupported flags disable this adapter.
          if (!await this.supportsPluginDirectory()) throw new Error("unsupported-plugin-dir");
          lease = await this.options.prepareBuiltinSkills();
          pluginDir = lease?.root;
        } catch (error) {
          const reason = error instanceof Error && /^(unsupported-plugin-dir|unsafe-anchor|snapshot-io|quota|unsupported|invalid-config|unsafe-file|too-large|too-deep|io-error|timeout|worker-error)$/.test(error.message)
            ? error.message : "preparation-failed";
          this.options.onBuiltinSkillNotice?.(reason);
          pluginDir = undefined;
        }
      }
      if (this.closing) throw new ClaudeClientError("claude client closed");
      let model = this.options.model;
      this.settingsModel = undefined;
      if (this.options.useConfiguredModel !== false && model === undefined &&
          this.options.resume === undefined && this.options.projectTrusted !== false && !this.options.orchestrationSpawn) {
        const configured = readClaudeSettingsModel(this.env, this.options.cwd);
        if (configured !== undefined && this.options.requestedModel === configured) {
          // The CLI may advertise this alias only when it is the active model.
          this.settingsModel = configured;
          model = configured;
        } else if (configured !== undefined && this.options.requestedModel === undefined &&
                   !hasClaudeProjectModel(this.options.cwd, this.env)) {
          this.settingsModel = configured;
        }
      }
      this.assertTrusted();
      const args = buildClaudeSpawnArgs({
        pluginDir,
        orchestrationSpawn: this.options.orchestrationSpawn,
        modelProbe: this.options.modelProbe,
        // An explicit flag always wins. Without one, a FRESH spawn falls back to
        // the fail-closed `manual` (= wire `default`, the Ask preset), while a
        // RESUME sends no `--permission-mode` at all so the native session's own
        // surviving posture stands (hazard (b)).
        ...(this.options.permissionModeFlag !== undefined
          ? { permissionModeFlag: this.options.permissionModeFlag }
          : this.options.resume !== undefined
            ? {}
            : { permissionModeFlag: "manual" as const }),
        model,
        configuredModel: model === undefined ? this.settingsModel : undefined,
        effort: this.options.effort,
        maxTurns: this.options.maxTurns,
        sessionId: this.options.sessionId,
        resume: this.options.resume,
        ...(this.options.mcpConfigPath !== undefined ? { mcpConfigPath: this.options.mcpConfigPath } : {}),
        enableSlashPassthrough: this.options.enableSlashPassthrough === true,
        ...(this.options.agentBridgePrompt !== undefined ? { agentBridgePrompt: this.options.agentBridgePrompt } : {}),
        // xfix D1: narrow --setting-sources when the host's
        // workspace trust gate is closed. Spread conditionally so an absent
        // option keeps the historical argv byte-for-byte.
        ...(this.options.projectTrusted !== undefined ? { projectTrusted: this.options.projectTrusted } : {}),
      });
      this.builtinPlugin = pluginDir !== undefined;
      const spawnOptions = this.spawnOptions(true);
      const child = this.spawnImpl(this.options.binaryPath, [...(this.options.binaryArgs ?? []), ...args], spawnOptions);
      this.child = child;
      if (child.pid === undefined) lease?.abortNeverSpawned();
      else lease?.bindChild(child, spawnOptions.detached === true);
      this.reportOwnedProcess(child);
      child.once("close", () => this.reportOwnedProcess(child, true));
      this.options.bootstrap?.adopt(() => this.close());
      this.bindChild(child);
      await this.awaitSpawn(child);
      if (this.builtinPlugin) {
        this.builtinGeneration = randomUUID();
        this.options.onBuiltinSkillReady?.("prepared", this.builtinGeneration);
      }
    } catch (error) {
      lease?.abortNeverSpawned();
      // a failed start still owned the file — release it (and any
      // child a late failure adopted) before propagating. The guard keeps
      // connect's own failure path from double-terminating a child that was
      // never adopted; close() itself is idempotent.
      if (this.child !== null) {
        await this.close();
      } else {
        this.cleanupOwnedMcpConfig();
      }
      throw error;
    }
  }

  /** removes the owned --mcp-config file exactly once. */
  private cleanupOwnedMcpConfig(): void {
    if (this.mcpConfigCleaned || this.ownedMcpConfigPath === undefined) return;
    this.mcpConfigCleaned = true;
    try {
      unlinkSync(this.ownedMcpConfigPath);
    } catch {
      // already gone (sweep raced us) — idempotent
    }
  }

  /**
   * The `initialize` handshake (contract §1.3): send `control_request
   * {subtype:"initialize"}`, wait ONLY for the matching `control_response`.
   * `system/init` is NEVER awaited here — it is turn-scoped, emitted only
   * after the first user message (probe #1) — handshake-only runs contain
   * zero `system` frames at all.
   *
   * `extra` (S3, probes.md P0) merges in caller-supplied fields —
   * `{sdkMcpServers:["anycode"]}` from `ClaudeMcpBridge.announceOn`, in
   * production — WITHOUT this method knowing anything about MCP itself; an
   * omitted `extra` reproduces the empty body byte-for-byte.
   * The CLI drives its own MCP handshake as `mcp_message` control_requests
   * INSIDE this call, before it answers ours (P0 correction #1) — nothing
   * here waits for or depends on that; the door just has to already be
   * routed (`ClaudeApprovalBridge`'s `bridge` option) by the time this is
   * called.
   */
  async initialize(extra?: Record<string, unknown>): Promise<ClaudeInitializeResult> {
    const raw = await this.controlRequest<Record<string, unknown>>("initialize", { ...extra }, { timeoutMs: this.initTimeoutMs });
    const account = (raw.account ?? {}) as Record<string, unknown>;
    if (this.builtinGeneration && Array.isArray(raw.commands) && raw.commands.some(command => {
      const name = typeof command === "string" ? command : (command as { name?: unknown } | null)?.name;
      return typeof name === "string" && name.startsWith("anycode-app:");
    })) this.options.onBuiltinSkillReady?.("CLI-reported", this.builtinGeneration);
    return {
      commands: Array.isArray(raw.commands) ? raw.commands : [],
      models: Array.isArray(raw.models) ? raw.models : [],
      account: {
        tokenSource: typeof account.tokenSource === "string" ? account.tokenSource : undefined,
        subscriptionType: typeof account.subscriptionType === "string" ? account.subscriptionType : undefined,
        apiProvider: typeof account.apiProvider === "string" ? account.apiProvider : undefined,
      },
    };
  }

  /** `get_context_usage`, custody-redacted (contract §5, C2) before it ever leaves this method. */
  async getContextUsage(): Promise<Record<string, unknown>> {
    const raw = await this.controlRequest<Record<string, unknown>>("get_context_usage", {});
    return redactHomePaths(raw, this.homeDir);
  }

  async interrupt(): Promise<{ stillQueued: string[] }> {
    const response = await this.controlRequest<{ still_queued?: string[] }>("interrupt", {});
    return { stillQueued: response.still_queued ?? [] };
  }

  /** Generic outbound control request (contract §2.1): `set_model`, `set_permission_mode`, `apply_flag_settings`, `get_usage`, or any future subtype. */
  controlRequest<T>(subtype: string, request?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.child === null) return Promise.reject(new ClaudeClientError("claude client is not started"));
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs ?? this.controlRequestTimeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ClaudeClientError(`claude control request timed out: ${subtype}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.write(buildControlRequest(requestId, subtype, request));
      } catch (error) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new ClaudeClientError(String(error)));
      }
    });
  }

  /** A turn-scoped user message (no id — flows into the notification stream like any other turn frame). */
  sendUserMessage(content: string | unknown[]): void {
    this.write({ type: "user", message: { role: "user", content } });
  }

  /**
   * Bounded teardown of the POSIX group we created (Windows: direct-child
   * only), the exact three-stage recipe in shared/claude-timeouts.ts: stdin
   * EOF -> SIGTERM -> SIGKILL, each stage exiting early the moment the child
   * actually closes. Idempotent AND awaitable.
   */
  close(): Promise<void> {
    if (this.child === null) {
      this.closing = true;
      this.cancelPreflight?.();
      this.failTerminal(new ClaudeClientError("claude client closed"));
      // a close before any child existed still owned the file.
      this.cleanupOwnedMcpConfig();
      return Promise.resolve();
    }
    this.closePromise ??= this.teardown(this.child);
    return this.closePromise;
  }

  private async teardown(child: ChildProcess): Promise<void> {
    this.closing = true;
    for (const inbound of this.pendingInbound.values()) inbound.cancel.abort();
    this.pendingInbound.clear();
    // the file dies with the child, whichever teardown stage runs.
    this.cleanupOwnedMcpConfig();
    // `close` is emitted exactly ONCE, and a listener registered after it has
    // already fired never receives it. A child that died before close() was
    // called — the CLI crashing on startup, or a fixture that writes one line
    // and exits — would therefore leave every stage below waiting out its full
    // timeout for an event that cannot arrive: 6s + 1s + 1s of nothing.
    // Measured at 8007ms before this guard. Node exposes the already-exited
    // state on the handle itself, so ask it instead of waiting for news.
    const closed = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
    });
    try {
      try {
        child.stdin?.end();
      } catch {
        // direct child may have already exited.
      }
      if (await this.exitedWithin(closed, CLAUDE_TEARDOWN_STDIN_EOF_WAIT_MS)) return;
      this.signalOwnedProcess(child, "SIGTERM");
      if (await this.exitedWithin(closed, CLAUDE_TEARDOWN_SIGTERM_WAIT_MS)) return;
      this.signalOwnedProcess(child, "SIGKILL");
      await this.exitedWithin(closed, CLAUDE_TEARDOWN_SIGKILL_WAIT_MS);
    } finally {
      // A grandchild that ignores SIGTERM outlives a parent that honours it;
      // the group is swept once more, unconditionally, regardless of which
      // stage above returned.
      this.sweepOwnedGroup(child);
      this.failTerminal(new ClaudeClientError("claude client closed"));
    }
  }

  private sweepOwnedGroup(child: ChildProcess): void {
    const pid = child.pid;
    if (process.platform === "win32" || pid === undefined) return;
    try {
      process.kill(-pid, 0);
    } catch {
      return; // empty group — nothing survived.
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Raced us to exit; either way the group is gone.
    }
  }

  private exitedWithin(closed: Promise<void>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void closed.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private assertTrusted(): void {
    const untrusted = (this.options.binaryTrust ?? checkClaudeBinaryTrustOnDisk)(this.options.binaryPath);
    if (untrusted !== null) {
      throw new EngineVersionError(untrusted);
    }
  }

  private spawnOptions(dedicatedProcessGroup = false): SpawnOptions {
    return {
      cwd: this.options.cwd,
      env: this.env,
      shell: false,
      windowsHide: true,
      detached: dedicatedProcessGroup && process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    };
  }

  /**
   * The version preflight owns its own process GROUP, reaped on EVERY settle
   * path (mirrors app-server-client.ts's `preflightVersion` — a wrapper script
   * that forks a grandchild and hangs must not strand it).
   */
  private async preflightVersion(): Promise<void> {
    try {
      await this.preflightVersionOnce();
    } catch (error) {
      if (this.closing || !(error instanceof EngineVersionError) || !error.message.startsWith("Claude version preflight timed out after ")) throw error;
      await this.preflightVersionOnce();
    }
  }

  private supportsPluginDirectory(): Promise<boolean> {
    const child = this.spawnImpl(this.options.binaryPath, [...(this.options.binaryArgs ?? []), "--help"], this.spawnOptions(true));
    this.reportOwnedProcess(child);
    child.once("close", () => this.reportOwnedProcess(child, true));
    return new Promise(resolve => {
      let output = "", settled = false;
      const finish = (supported: boolean) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.signalOwnedProcess(child, "SIGKILL"); resolve(supported);
      };
      const timer = setTimeout(() => finish(false), 5000);
      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => finish(false));
      child.stderr?.on("error", () => finish(false));
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8"); if (output.length > 256 * 1024) finish(false);
      });
      child.stderr?.resume();
      child.once("error", () => finish(false));
      child.once("close", code => finish(code === 0 && output.includes("--plugin-dir")));
      child.stdin?.end();
    });
  }

  private async preflightVersionOnce(): Promise<void> {
    this.assertTrusted();
    const child = this.spawnImpl(this.options.binaryPath, [...(this.options.binaryArgs ?? []), "--version"], this.spawnOptions(true));
    this.reportOwnedProcess(child);
    child.once("close", () => this.reportOwnedProcess(child, true));
    const timeoutMs = this.options.versionTimeoutMs ?? CLAUDE_VERSION_PREFLIGHT_TIMEOUT_MS;
    const output = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelPreflight = undefined;
        this.signalOwnedProcess(child, "SIGKILL");
        fn();
      };
      const timer = setTimeout(() => {
        settle(() => reject(new EngineVersionError(`Claude version preflight timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      this.cancelPreflight = () => settle(() => reject(new ClaudeClientError("claude client closed")));
      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.once("error", (error) => settle(() => reject(new EngineVersionError(`Claude version preflight failed: ${error.message}`))));
      child.once("close", (code) => {
        if (code !== 0) {
          settle(() => reject(new EngineVersionError(`Claude version preflight exited ${code}: ${stderr.slice(-500)}`)));
          return;
        }
        settle(() => resolve(stdout));
      });
    });
    const version = parseClaudeVersion(output);
    if (version === null || !isSupportedClaudeVersion(version)) {
      throw new EngineVersionError(`Unsupported Claude version: ${output.trim() || "unparseable"} (supported ${">=2.1.212"})`);
    }
  }

  private bindStdioErrors(child: ChildProcess): void {
    const onStreamError = (stream: "stdin" | "stdout" | "stderr") => (error: Error): void => {
      if (this.closing) return;
      this.failTerminal(new ClaudeClientError(`claude ${stream} failed: ${error.message}`));
      void this.close();
    };
    child.stdin?.on("error", onStreamError("stdin"));
    child.stdout?.on("error", onStreamError("stdout"));
    child.stderr?.on("error", onStreamError("stderr"));
  }

  private bindChild(child: ChildProcess): void {
    this.bindStdioErrors(child);
    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendStderr(chunk.toString("utf8")));
    child.once("error", (error) => this.failTerminal(new ClaudeClientError(`claude spawn error: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (!this.closing) this.failTerminal(new ClaudeClientError(`claude exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`));
    });
  }

  private awaitSpawn(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.terminalError) {
        reject(this.terminalError);
        return;
      }
      child.once("spawn", () => resolve());
      child.once("error", (error) => reject(error));
    });
  }

  private onStdout(chunk: Buffer): void {
    this.lineBuffer += this.decoder.write(chunk);
    for (;;) {
      const newline = this.lineBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.lineBuffer.slice(0, newline).replace(/\r$/, "");
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line === "") continue;
      if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        this.failTerminal(new ClaudeClientError(`claude NDJSON line exceeds ${this.maxLineBytes} bytes`));
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.failTerminal(new ClaudeClientError("claude emitted malformed NDJSON"));
        return;
      }
      this.dispatch(message);
      if (this.terminalError) return;
    }
    if (Buffer.byteLength(this.lineBuffer, "utf8") > this.maxLineBytes) {
      this.failTerminal(new ClaudeClientError(`claude NDJSON line exceeds ${this.maxLineBytes} bytes`));
    }
  }

  private dispatch(value: unknown): void {
    if (value === null || typeof value !== "object") {
      this.failTerminal(new ClaudeClientError("claude emitted a non-object NDJSON frame"));
      return;
    }
    const message = value as { type?: unknown };
    if (typeof message.type !== "string") {
      this.failTerminal(new ClaudeClientError("claude emitted a frame with no type"));
      return;
    }
    switch (message.type) {
      case "control_response":
        this.onControlResponseEnvelope(value as ClaudeControlResponseEnvelope);
        return;
      case "control_request":
        this.onControlRequestEnvelope(value as ClaudeControlRequestEnvelope);
        return;
      case "control_cancel_request":
        this.onControlCancelRequest(value as ClaudeControlCancelRequestEnvelope);
        return;
      default:
        if (isClaudeStreamMessageType(message.type)) {
          this.pushNotification(value as ClaudeStreamMessage);
          return;
        }
        if (isClaudeTransportOnlyType(message.type)) {
          // `tool_progress` heartbeat during a long tool call (
          // probes, P2a) — accepted so the turn survives, but dropped here
          // rather than queued: it carries no turn content the translator's
          // ClaudeStreamMessage vocabulary is built to consume. Its
          // `elapsed_time_seconds` is the intended source for a future
          // "running Ns" progress ticker; slice S3 stayed transport-only and
          // did NOT build it, so it is still owed — pick it up right here,
          // on `value`, in whichever slice takes the card work.
          return;
        }
        this.failTerminal(new ClaudeClientError(`claude emitted an unrecognized frame type: ${message.type}`));
    }
  }

  /** Our own outbound control_request correlation (host -> CLI -> us). */
  private onControlResponseEnvelope(envelope: ClaudeControlResponseEnvelope): void {
    const requestId = envelope.response.request_id;
    const pending = this.pending.get(requestId);
    if (pending === undefined) return; // stale response after a timeout, or an answer to our own inbound reply — harmless.
    this.pending.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    if (envelope.response.subtype === "error") {
      pending.reject(new ClaudeClientError(`claude control request failed: ${envelope.response.error}`));
    } else {
      pending.resolve(envelope.response.response);
    }
  }

  /**
   * CLI-initiated control_request (contract §2.2): `can_use_tool`,
   * `hook_callback`, `mcp_message`, or an unrecognized future subtype. Fail-
   * closed by default — CC-B builds no approvals UI (§1.3 scope). The
   * "unhandled-subtype rule" is normative: the CLI blocks the turn on this
   * request until it gets a response OR a cancel, so silence is never safe.
   */
  private onControlRequestEnvelope(envelope: ClaudeControlRequestEnvelope): void {
    const requestId = envelope.request_id;
    const state = { settled: false, cancel: new AbortController() };
    this.pendingInbound.set(requestId, state);
    const responder: ControlRequestResponder = {
      success: (response) => this.answerInbound(requestId, state, {
        type: "control_response",
        response: { subtype: "success", request_id: requestId, ...(response === undefined ? {} : { response }) },
      }),
      error: (message) => this.answerInbound(requestId, state, unhandledControlError(requestId, message)),
    };
    if (this.options.onControlRequest === undefined) {
      responder.error();
      return;
    }
    Promise.resolve()
      .then(() => this.options.onControlRequest!(
        { requestId, subtype: envelope.request.subtype, request: envelope.request, signal: state.cancel.signal },
        responder,
      ))
      .then(() => {
        if (!state.settled) responder.error();
      })
      .catch(() => responder.error());
  }

  /**
   * Pairing rule (contract §2.2, normative): every CLI->host control_request
   * ends in exactly one of our control_response OR this cancel — never both.
   * Dropping the bookkeeping means a LATER `responder.success()`/`.error()`
   * call from a slow approval handler becomes a safe no-op in `answerInbound`,
   * never a stray write (live-observed hazard: interrupt-during-approval,
   * `w0-03-interrupt-pending.jsonl`).
   *
   * Suppressing the write is only half of it: the handler itself has to be
   * released, or it stays parked on a decision nobody will ever make. The CLI
   * withdraws a `can_use_tool` on its OWN initiative (an interrupt it decided
   * on, a tool it abandoned) — with no `denyAll()` from our side to unblock the
   * bridge — and a handler left waiting there keeps the approval modal open and
   * its serialization latch shut, so every subsequent approval in the session
   * is refused with "another approval is already pending". Aborting FIRST, then
   * dropping the bookkeeping, settles the handler and makes its eventual answer
   * a no-op.
   */
  private onControlCancelRequest(envelope: ClaudeControlCancelRequestEnvelope): void {
    const state = this.pendingInbound.get(envelope.request_id);
    this.pendingInbound.delete(envelope.request_id);
    state?.cancel.abort();
  }

  private answerInbound(requestId: string, state: { settled: boolean }, envelope: ClaudeControlResponseEnvelope): void {
    if (state.settled) return;
    state.settled = true;
    const wasCancelled = !this.pendingInbound.has(requestId);
    this.pendingInbound.delete(requestId);
    if (wasCancelled) return; // never answer a cancelled request (pairing rule).
    try {
      this.write(envelope);
    } catch {
      // stdin is gone; the request dies with the child.
    }
  }

  /**
   * The first observed `system/init` (turn-scoped, never at handshake —
   * probe #1) is the version-independent capability gate (contract §3): its
   * absence fails closed rather than silently degrading interrupt semantics.
   */
  private pushNotification(message: ClaudeStreamMessage): void {
    if (!this.sawFirstSystemInit && message.type === "system" && isClaudeSystemInitMessage(message)) {
      this.sawFirstSystemInit = true;
      if (!hasGatedCapability(message.capabilities)) {
        this.failTerminal(new EngineVersionError(`claude system/init is missing required capability "${GATED_CAPABILITY}"`));
        return;
      }
    }
    for (const observe of this.observers) {
      try {
        observe(message);
      } catch {
        // An observer is a side-channel; it can never fail the transport.
      }
    }
    this.queue.push(message);
  }

  private write(payload: unknown): void {
    if (this.child?.stdin === null || this.child?.stdin === undefined || this.terminalError) {
      throw this.terminalError ?? new ClaudeClientError("claude stdin is unavailable");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private pauseStdout(): void {
    if (!this.stdoutPaused) {
      this.child?.stdout?.pause();
      this.stdoutPaused = true;
    }
  }

  private resumeStdout(): void {
    if (this.stdoutPaused) {
      this.child?.stdout?.resume();
      this.stdoutPaused = false;
    }
  }

  private appendStderr(text: string): void {
    this.stderr = `${this.stderr}${text}`;
    if (Buffer.byteLength(this.stderr, "utf8") > STDERR_TAIL_BYTES) {
      this.stderr = Buffer.from(this.stderr, "utf8").subarray(-STDERR_TAIL_BYTES).toString("utf8");
    }
  }

  private reportOwnedProcess(child: ChildProcess, exited = false): void {
    const ownership = this.options.processOwnership;
    const pid = child.pid;
    if (ownership === undefined || pid === undefined || process.platform === "win32") return;
    ownership.report({
      type: ENGINE_PROCESS_REGISTRATION_TYPE,
      ...(exited ? { exited: true as const } : {}),
      hostPid: ownership.hostPid,
      generation: ownership.generation,
      enginePid: pid,
      pgid: pid,
      ...(this.options.modelProbe ? { auxiliary: true as const } : {}),
    });
  }

  private signalOwnedProcess(child: ChildProcess, signal: NodeJS.Signals): void {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The group can already be gone; direct child is the narrow fallback.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // best effort only; bounded close remains responsible for returning.
    }
  }

  private failTerminal(error: Error): void {
    if (this.terminalError) return;
    this.terminalError = error;
    // every terminal path (unexpected child close/error, stream
    // failure, protocol failure) releases the owned file immediately — the
    // private document must never outlive the process that reads it.
    this.cleanupOwnedMcpConfig();
    this.queue.close();
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    // Inbound requests die with the transport too: nothing can answer them and
    // nothing will cancel them, so their handlers are released here rather than
    // parked forever (same leak class as `onControlCancelRequest`).
    for (const inbound of this.pendingInbound.values()) inbound.cancel.abort();
    this.pendingInbound.clear();
    this.options.onTerminal?.();
  }
}
