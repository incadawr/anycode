/**
 * Isolated Codex app-server transport. It is not registered with the product
 * yet: W0 leaves process-tree/orphan support blocked, so this client owns only
 * its direct child and makes no group-reaping claim.
 */

import { CodexBuiltinSkills, type CodexBuiltinPreparation } from "./builtin-skills.js";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { proxyRelayLookup } from "@anycode/core/proxy-relay";
import { proxyValueCarriesCredential } from "@anycode/core/child-env";
import type { EngineBootstrap } from "../bootstrap.js";
import type { EngineProcessRegistrationMessage } from "../../../shared/engines.js";
import { ENGINE_PROCESS_REGISTRATION_TYPE, ENV_CODEX_PROXY_URL, applyEngineProxyOverride } from "../../../shared/engines.js";
import { SESSION_TOOL_ENV_KEYS } from "../../../shared/session-env.js";
import { checkConsentedBinaryTrust, type BinaryTrustConsent, type CodexPathStat } from "../../../shared/codex-binary-trust.js";
import {
  CODEX_TEARDOWN_SIGKILL_WAIT_MS,
  CODEX_TEARDOWN_SIGTERM_WAIT_MS,
  CODEX_TEARDOWN_STDIN_EOF_WAIT_MS,
  CODEX_VERSION_PREFLIGHT_TIMEOUT_MS,
} from "../../../shared/codex-timeouts.js";
import {
  EngineVersionError,
  type JsonRpcError,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type JsonRpcServerRequest,
  UNHANDLED_SERVER_REQUEST_ERROR,
  parseCodexVersion,
} from "./protocol.js";
import { resolveHostCodexVersionPolicy } from "./version-policy.js";

export const CODEX_MAX_LINE_BYTES = 10 * 1024 * 1024;
export const CODEX_MAX_PENDING_REQUESTS = 64;
export const CODEX_NOTIFICATION_HIGH_WATER = 512;
export const CODEX_NOTIFICATION_LOW_WATER = 128;
const STDERR_TAIL_BYTES = 128 * 1024;

export interface ServerRequestResponder {
  result(value: unknown): void;
  error(error?: JsonRpcError): void;
}

export interface AppServerClientOptions {
  /** Absolute path to the reviewed user-installed binary. */
  binaryPath: string;
  /** Host factory supplies fresh policy and lease for this concrete process only. */
  prepareBuiltinSkills?: () => Promise<CodexBuiltinPreparation | undefined>;
  cwd: string;
  /** Source only; buildCodexChildEnv selects an explicit allowlist. */
  sourceEnv: NodeJS.ProcessEnv;
  /**
   * Profile CODEX_HOME (codex-profiles cut §2.6): an absolute path main/host
   * already resolved and validated. When present it OVERRIDES any ambient
   * CODEX_HOME the allowlist passthrough would inherit — a developer shell's
   * export must never hijack a profile session's account. Absent = the
   * `system` pseudo-profile: env custody stays byte-identical to today.
   */
  codexHome?: string;
  /**
   * rework: a codex CHILD's private temp dir
   * (`~/.anycode/tmp/<childSessionId>`, created 0700 by the boot site). When
   * present it OVERRIDES the TMPDIR passthrough value (and sets TMPPREFIX for
   * zsh heredocs plus the TMP/TEMP Windows spellings) in EVERY env this
   * client builds — the app-server spawn AND the `--version` preflight both
   * run through the same builder. Absent = byte-identical owner-tab env.
   * Codex itself does not redirect TMPDIR, so the exclusion of /tmp and
   * $TMPDIR from the sandbox writable roots is only survivable because this
   * replacement dir exists and is writable.
   */
  tempDir?: string;
  /**
   * Per-spawn profile-home guard (cut §2.5 + amendment §A1.2), re-run
   * immediately before EACH spawn exactly like `binaryTrust`: returns null
   * when the home (and its auth.json symlink intent, when any) is still
   * sound, or a diagnostic that REFUSES the spawn. The home holds a
   * credential, so it gets the same TOCTOU narrative as the binary.
   */
  homeTrust?: () => string | null;
  /** Test-only launcher prefix; production keeps it empty. */
  binaryArgs?: readonly string[];
  /** Process-scoped Codex configuration overrides; never used by version preflight. */
  configOverrides?: readonly string[];
  bootstrap?: EngineBootstrap;
  /** May await a future UI approval; safe denial happens only after it settles. */
  onServerRequest?: (request: JsonRpcServerRequest, respond: ServerRequestResponder) => void | Promise<void>;
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** DI seam for the spawn-time trust gate; production re-reads the real filesystem (`checkCodexBinaryTrustOnDisk`). */
  binaryTrust?: (binaryPath: string) => string | null;
  versionTimeoutMs?: number;
  maxLineBytes?: number;
  maxPendingRequests?: number;
  notificationHighWater?: number;
  notificationLowWater?: number;
  /** Main-owned generation proof; only POSIX dedicated groups are reportable. */
  processOwnership?: {
    hostPid: number;
    generation: number;
    report(message: EngineProcessRegistrationMessage): void;
  };
}

export class AppServerClientError extends Error {
  /**
   * The JSON-RPC `code` of the server's error response, when it carried one.
   * The message alone cannot classify a failure (it is free-form server prose),
   * so callers that must react to a SPECIFIC refusal — e.g. `-32600` "no active
   * turn to interrupt", the app-server's answer to an interrupt that arrives
   * inside its turn-start reject window — read this instead.
   * Undefined for every locally-raised failure (timeout, transport, bounds).
   */
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "AppServerClientError";
    this.code = code;
  }
}

/** One response was over the line limit. Only its own request fails; the connection stays usable. */
export class CodexResponseTooLargeError extends AppServerClientError {
  constructor(readonly method: string, readonly maxBytes: number) {
    super(`app-server response to ${method} exceeds ${maxBytes} bytes`);
    this.name = "CodexResponseTooLargeError";
  }
}

/** Matches the start of a successful response line; the only oversized frame that can be dropped safely. */
const RESULT_LINE_PREFIX = /^\{"id":(\d+),"result":/;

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

/**
 * Every directory that can be used to swap the binary out from under us: the
 * FULL ancestor chain (up to the filesystem root) of the resolved file's
 * directory, plus — when the candidate path is a symlink — the same chain
 * for the directory holding that symlink. A single-level check misses a
 * writable GRANDPARENT that can rename or replace an otherwise-safe
 * immediate directory (W5.5-review High), so every ancestor up to `/` is
 * walked, not just the leaf. Deduplicated: a shared ancestor (the common
 * case) is only statted and judged once. Duplicated from main/codex-binary.ts
 * on purpose — see this file's trust-reader comment below.
 */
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

/**
 * The host's OWN filesystem read for the SHARED trust policy
 * (shared/codex-binary-trust.ts). A host->main import is architecturally
 * forbidden (cut §2(g)), so main/codex-binary.ts holds a sibling reader: the
 * `stat` plumbing is duplicated across that boundary on purpose — the POLICY,
 * the part whose divergence would actually be dangerous, is not.
 *
 * Called immediately before EACH `spawn()` this client makes (see
 * `assertTrusted`), NOT only once at discovery or once per `start()`: a path
 * validated once and executed later — even moments later, across a
 * `--version` round-trip — is precisely the TOCTOU the policy narrows. It
 * narrows and does not close it (see the policy module's header).
 */
export function checkCodexBinaryTrustOnDisk(
  binaryPath: string,
  platform: NodeJS.Platform = process.platform,
  consents: readonly BinaryTrustConsent[] = [],
): string | null {
  if (platform === "win32") return null;
  try {
    const resolved = realpathSync(binaryPath);
    // A symlink lets an attacker swap the LINK instead of the target, so the
    // link's own ancestor chain is part of the trusted set too.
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
    return "Codex binary path does not exist";
  }
}

type Pending = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/**
 * macOS GUI PATH augmentation (byte-mirror of main/codex-doctor.ts's
 * `augmentPathForGui`, duplicated for the same host->main-independence reason
 * as the rest of this file). An app launched from Finder/Dock inherits the
 * launchd default PATH — never the user's login-shell PATH — so a
 * node-shebang CLI (the npm `codex` shim, `#!/usr/bin/env node`) dies with
 * exit 127 ("env: node: No such file or directory") even though the same
 * spawn succeeds in a terminal. Appending the well-known install prefixes
 * after the inherited PATH keeps a user-set PATH first (it always wins)
 * while giving `/usr/bin/env node` somewhere to resolve from.
 */
export function augmentCodexPathForGui(pathValue: string | undefined, platform = process.platform): string {
  if (platform === "win32") {
    return pathValue ?? "";
  }
  const wellKnown = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin"];
  const entries = (pathValue ?? "").split(":").filter((entry) => entry !== "");
  for (const candidate of wellKnown) {
    if (!entries.includes(candidate)) {
      entries.push(candidate);
    }
  }
  return entries.join(":");
}

/**
 * Explicit child env custody: no ambient spread, especially no ANYCODE_* secrets.
 * `codexHome` (codex-profiles cut §2.6.2) is assigned LAST, after the
 * passthrough list, so a selected profile's home always beats an ambient
 * `CODEX_HOME` from the developer shell; absent, the passthrough behaviour is
 * byte-identical to the pre-profiles build. `tempDir` (rework)
 * follows the SAME last-assignment discipline for the tmp family: a codex
 * child's private temp dir beats the ambient TMPDIR/TEMP/TMP the passthrough
 * copied in, and TMPPREFIX (zsh heredoc temp files) is set alongside — the
 * child's sandbox excludes /tmp and $TMPDIR, so without this replacement
 * every os.tmpdir() consumer inside the child would fail (the Opus review's
 * zsh "can't create temp file for here document" reproduction).
 */
export function buildCodexChildEnv(source: NodeJS.ProcessEnv, platform = process.platform, codexHome?: string, tempDir?: string): NodeJS.ProcessEnv {
  const posix = [
    "HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  ];
  const win = [
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATH", "PATHEXT",
    "SystemRoot", "SYSTEMROOT", "ComSpec", "USERNAME", "PROGRAMDATA",
  ];
  const passThrough = [
    "CODEX_HOME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy",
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
  // `settings.codex.proxyUrl`, carried in from main under a private
  // name and turned into the real proxy family here. It OVERWRITES whatever the
  // passthrough list just copied in — that value can only be the connection's
  // proxy, since main withholds the carrier entirely when the shell owns the
  // family, which is precisely the `shell > engine > connection` ladder. Same
  // call runs for a subagent child (host/engine-children.ts funnels through this
  // builder), so a codex subagent of a CORE tab proxies by codex's setting.
  // The carrier itself is never forwarded: the allowlist above does not name it.
  applyEngineProxyOverride(env, source, ENV_CODEX_PROXY_URL);
  env.PATH = augmentCodexPathForGui(env.PATH, platform);
  if (codexHome !== undefined) env.CODEX_HOME = codexHome;
  // rework: assigned AFTER the passthrough so the private dir
  // always wins over the ambient values. All four spellings because the
  // app-server inherits them verbatim into ITS tool children: TMPDIR/TMP
  // (posix os.tmpdir() and various tools), TEMP/TMP on Windows, TMPPREFIX
  // (zsh heredoc scratch files, `$TMPPREFIX<pid>`).
  if (tempDir !== undefined) {
    env.TMPDIR = tempDir;
    env.TMP = tempDir;
    env.TEMP = tempDir;
    env.TMPPREFIX = `${tempDir}/zsh`;
  }
  return env;
}

class NotificationQueue implements AsyncIterable<JsonRpcNotification> {
  private readonly values: JsonRpcNotification[] = [];
  private waiter: ((result: IteratorResult<JsonRpcNotification>) => void) | undefined;
  private closed = false;

  constructor(
    private readonly onHighWater: () => void,
    private readonly onLowWater: () => void,
    private readonly highWater: number,
    private readonly lowWater: number,
  ) {}

  push(value: JsonRpcNotification): void {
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

  [Symbol.asyncIterator](): AsyncIterator<JsonRpcNotification> {
    return {
      next: (): Promise<IteratorResult<JsonRpcNotification>> => {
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

export class AppServerClient {
  private readonly spawnImpl: NonNullable<AppServerClientOptions["spawnImpl"]>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly decoder = new StringDecoder("utf8");
  private readonly pending = new Map<number, Pending>();
  private readonly maxLineBytes: number;
  private readonly maxPendingRequests: number;
  private readonly queue: NotificationQueue;
  private readonly observers = new Set<(notification: JsonRpcNotification) => void>();
  private readonly builtinSkills = new CodexBuiltinSkills(() => !this.closing && !this.terminalError);
  private stopRequested = false;
  private replacement?: AppServerClient;
  private initializeParams?: unknown;
  private child: ChildProcess | null = null;
  private nextRequestId = 1;
  private lineBuffer = "";
  private discardingLine = false;
  private stderr = "";
  private closing = false;
  /** The one in-flight teardown; every later `close()` awaits this same promise. */
  private closePromise: Promise<void> | null = null;
  private terminalError: Error | null = null;
  private stdoutPaused = false;
  /**
   * True once the initialize handshake's RESPONSE has been dispatched
   * (amendment §A3.8). Until then EVERY server notification is silently
   * dropped — the live 0.144.5 server emits `remoteControl/status/changed`
   * around initialize, and pre-handshake chatter must be neither queued, nor
   * an error, nor a terminalization-counter tick. Flipped SYNCHRONOUSLY
   * inside dispatch() (not in the request's .then), because the response and
   * a legitimate post-init notification can share one stdout chunk — a
   * microtask-deferred flip would drop that notification too.
   */
  private initialized = false;
  /** The in-flight initialize request's id; how dispatch() recognizes the handshake response. */
  private initializeRequestId: number | null = null;

  constructor(private readonly options: AppServerClientOptions) {
    this.spawnImpl = options.spawnImpl ?? ((command, args, opts) => spawn(command, args, opts));
    this.env = buildCodexChildEnv(options.sourceEnv, process.platform, options.codexHome, options.tempDir);
    this.maxLineBytes = options.maxLineBytes ?? CODEX_MAX_LINE_BYTES;
    this.maxPendingRequests = options.maxPendingRequests ?? CODEX_MAX_PENDING_REQUESTS;
    const highWater = options.notificationHighWater ?? CODEX_NOTIFICATION_HIGH_WATER;
    const lowWater = options.notificationLowWater ?? CODEX_NOTIFICATION_LOW_WATER;
    if (lowWater >= highWater) throw new AppServerClientError("notification low-water must be below high-water");
    this.queue = new NotificationQueue(
      () => this.pauseStdout(),
      () => this.resumeStdout(),
      highWater,
      lowWater,
    );
  }

  get pid(): number | null {
    return this.replacement ? this.replacement.pid : this.child?.pid ?? null;
  }

  get stderrTail(): string {
    return this.replacement?.stderrTail ?? this.stderr;
  }

  private versionWarningValue: string | null = null;
  private orchestrationVersionAllowedValue = false;
  get orchestrationVersionAllowed(): boolean { return this.replacement?.orchestrationVersionAllowed ?? this.orchestrationVersionAllowedValue; }
  /** Session warning for an unverified patch in a manifest gap. Newer releases are reported only in Settings. */
  get versionWarning(): string | null {
    return this.replacement ? this.replacement.versionWarning : this.versionWarningValue;
  }

  notifications(): AsyncIterable<JsonRpcNotification> {
    return this.replacement?.notifications() ?? this.queue;
  }

  /**
   * Synchronous tap on the notification stream, in wire order, invoked at
   * dispatch time — i.e. BEFORE the pull-based `notifications()` consumer can
   * observe the same line. A server request (an approval) dispatched in the
   * same stdout chunk as the `item/started` that describes it would otherwise
   * race the consumer; this is the ordering guarantee the approval-correlation
   * index depends on. Observers are diagnostic-only: one that throws is
   * isolated and can never break the transport.
   */
  observeNotifications(observe: (notification: JsonRpcNotification) => void): () => void {
    this.observers.add(observe);
    return () => {
      this.observers.delete(observe);
    };
  }

  /** Preflight + spawn only. Caller sends initialize after the bootstrap owns disposal. */
  async start(): Promise<void> {
    if (this.closing) throw new AppServerClientError("app-server client closed");
    if (this.child !== null) throw new AppServerClientError("app-server client already started");
    if (!isAbsolute(this.options.binaryPath)) {
      throw new EngineVersionError("Codex binary path must be absolute");
    }
    await this.preflightVersion();
    if (this.closing) throw new AppServerClientError("app-server client closed");
    // Re-validated HERE, immediately before THIS spawn — not merely once
    // before preflight (W5.5-review Medium). A binary that passed both
    // discovery and the `--version` preflight can still be swapped in the
    // interval between that preflight and this long-lived spawn; checking
    // once before preflight and executing unchecked afterward leaves exactly
    // that interval open. See `assertTrusted`.
    await this.builtinSkills.prepare(this.options.prepareBuiltinSkills);
    let child: ChildProcess;
    const spawnOptions = this.spawnOptions(true);
    try {
      this.assertTrusted();
      child = this.spawnImpl(this.options.binaryPath, [...(this.options.binaryArgs ?? []), ...(this.options.configOverrides ?? []).flatMap((value) => ["-c", value]), "app-server", "--stdio"], spawnOptions);
    } catch (error) { this.builtinSkills.abortNeverSpawned(); throw error; }
    this.child = child;
    try {
      this.builtinSkills.bind(child, spawnOptions.detached === true);
      this.reportOwnedProcess(child);
      child.once("close", () => this.reportOwnedProcess(child, true));
      // Adopt immediately after spawn, before any JSON-RPC initialize/account/thread work.
      this.options.bootstrap?.adopt(() => this.close());
      this.bindChild(child);
      await this.awaitSpawn(child);
    } catch (error) { await this.close(); throw error; }
  }

  /** Shared handshake seam; no roots are installed unless the process factory opts in. */
  async afterInitializeBuiltinSkills(timeoutMs: number): Promise<void> {
    if (this.replacement) return this.replacement.afterInitializeBuiltinSkills(timeoutMs);
    try { await this.builtinSkills.afterInitialize({ request: (method, params) => this.request(method, params, { timeoutMs }) }, timeoutMs); }
    catch (error) {
      if (this.closing || this.terminalError) throw error;
      // A hook failure may leave a late set in flight. Retire that process;
      // fresh process-local roots start empty. Never retry forwarding here.
      await (this.closePromise ??= this.teardown(this.child!));
      if (this.stopRequested) throw error;
      const next = this.replacement = new AppServerClient({ ...this.options, prepareBuiltinSkills: undefined });
      next.observeNotifications(n => { for (const observer of this.observers) { try { observer(n); } catch {} } });
      try {
        await next.start();
        await next.request("initialize", this.initializeParams, { timeoutMs }); next.notify("initialized");
      } catch (failure) { await next.close(); throw failure; }
    }
  }

  request<T>(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    if (this.replacement) return this.replacement.request<T>(method, params, opts);
    if (method === "initialize") this.initializeParams = params;
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.child === null) return Promise.reject(new AppServerClientError("app-server client is not started"));
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(new AppServerClientError(`app-server pending request limit (${this.maxPendingRequests}) exceeded`));
    }
    const id = this.nextRequestId++;
    if (method === "initialize") this.initializeRequestId = id;
    return new Promise<T>((resolve, reject) => {
      const timer = opts?.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new AppServerClientError(`app-server request timed out: ${method}`));
          }, opts.timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.write({ id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(error instanceof Error ? error : new AppServerClientError(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.replacement) return this.replacement.notify(method, params);
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  /**
   * Bounded teardown of the POSIX group we created (Windows stays direct-child
   * only), in the exact three-stage recipe frozen in shared/codex-timeouts.ts:
   * stdin EOF -> SIGTERM -> SIGKILL, each stage exiting early the moment the
   * child actually closes. main's onboarding doctor runs the SAME recipe from
   * the SAME constants: two independently-drifting teardown state machines is
   * precisely how the probe harness once stranded a child for >300s.
   *
   * Idempotent AND awaitable: a second call while one is in flight returns the
   * SAME in-flight teardown promise rather than resolving early. Callers that
   * must not outlive the child (app quit, host shutdown) therefore always await
   * the real teardown, never a no-op — and the child still never sees a second
   * signal storm.
   */
  close(): Promise<void> {
    this.stopRequested = true;
    if (this.replacement) return this.replacement.close();
    this.closing = true;
    this.closePromise ??= this.child === null ? Promise.resolve() : this.teardown(this.child);
    return this.closePromise;
  }

  private async teardown(child: ChildProcess): Promise<void> {
    this.closing = true;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      try {
        child.stdin?.end();
      } catch {
        // direct child may have already exited.
      }
      if (await this.exitedWithin(closed, CODEX_TEARDOWN_STDIN_EOF_WAIT_MS)) return;
      this.signalOwnedProcess(child, "SIGTERM");
      if (await this.exitedWithin(closed, CODEX_TEARDOWN_SIGTERM_WAIT_MS)) return;
      this.signalOwnedProcess(child, "SIGKILL");
      await this.exitedWithin(closed, CODEX_TEARDOWN_SIGKILL_WAIT_MS);
    } finally {
      // The stage races above all key off the DIRECT CHILD's `close` event —
      // but a child exiting does not mean its GROUP is empty. A grandchild that
      // ignores SIGTERM outlives a parent that honours it, and every early
      // return above would then leave that grandchild running with nothing left
      // to reap it. The group is therefore swept once more, unconditionally.
      this.sweepOwnedGroup(child);
      this.failTerminal(new AppServerClientError("app-server client closed"));
    }
  }

  /**
   * SIGKILLs any process still alive in the group we created. `kill(-pgid, 0)`
   * is a pure existence probe: a group with no members raises ESRCH, which is
   * the success case. Anything still answering it after `close()` is by
   * definition an orphan of a client that no longer exists.
   */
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

  /** Resolves true if the child closed inside the stage budget, false on stage timeout. */
  private exitedWithin(closed: Promise<void>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void closed.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * The spawn-time trust gate, re-run immediately before EACH individual
   * `spawn()` this client makes (preflight's and the long-lived app-server's)
   * rather than once for the pair (W5.5-review Medium). A check that ran
   * once and then covered two spawns separated by a `--version` round-trip
   * leaves the SECOND spawn executing whatever the FIRST check found,
   * however long ago that was — precisely the TOCTOU shared/codex-binary-
   * trust.ts exists to narrow.
   */
  private assertTrusted(): void {
    const untrusted = (this.options.binaryTrust ?? checkCodexBinaryTrustOnDisk)(this.options.binaryPath);
    if (untrusted !== null) {
      throw new EngineVersionError(untrusted);
    }
    // The profile home carries a credential, so it gets the same per-spawn
    // re-assertion as the binary (cut §2.5 + amendment §A1.2): validated once
    // and spawned later is exactly the TOCTOU both gates narrow. Absent for
    // the system pseudo-profile — zero behaviour delta without profiles.
    const untrustedHome = this.options.homeTrust?.() ?? null;
    if (untrustedHome !== null) {
      throw new AppServerClientError(`Codex profile home rejected: ${untrustedHome}`);
    }
  }

  private spawnOptions(dedicatedProcessGroup = false): SpawnOptions {
    return {
      cwd: this.options.cwd,
      env: this.env,
      shell: false,
      windowsHide: true,
      // C2: POSIX child becomes a dedicated session/process-group leader. W0
      // showed a non-detached harness shares its caller PGID, so that shape is
      // never reported to main as reaper-owned. Windows remains deliberately
      // direct-child-only until equivalent tree evidence exists.
      detached: dedicatedProcessGroup && process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    };
  }

  /**
   * The version preflight owns a process GROUP of its own, exactly like the
   * long-lived app-server child does (W2-review High). A `--version` that is
   * really a wrapper script can fork a grandchild and hang; killing only the
   * direct wrapper on timeout strands that grandchild permanently, because this
   * spawn happens BEFORE the client exists and nothing else will ever reap it.
   *
   * The group is reaped on EVERY settle path, not just the timeout: a wrapper
   * that exits 0 having left a background helper behind is just as much of an
   * orphan, and once preflight has answered we have no further use for anything
   * it started. An already-empty group raises ESRCH, which is the success case.
   */
  private async preflightVersion(): Promise<void> {
    try {
      await this.preflightVersionOnce();
    } catch (error) {
      if (!(error instanceof EngineVersionError) || !error.message.startsWith("Codex version preflight timed out after ")) throw error;
      await this.preflightVersionOnce();
    }
  }

  private async preflightVersionOnce(): Promise<void> {
    // Re-validated HERE, immediately before the preflight's OWN spawn — see
    // `assertTrusted`.
    this.assertTrusted();
    const child = this.spawnImpl(this.options.binaryPath, [...(this.options.binaryArgs ?? []), "--version"], this.spawnOptions(true));
    this.reportOwnedProcess(child);
    child.once("close", () => this.reportOwnedProcess(child, true));
    const timeoutMs = this.options.versionTimeoutMs ?? CODEX_VERSION_PREFLIGHT_TIMEOUT_MS;
    const output = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.signalOwnedProcess(child, "SIGKILL");
        fn();
      };
      const timer = setTimeout(() => {
        settle(() => reject(new EngineVersionError(`Codex version preflight timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      // Same unhandled-stream-error hazard as the long-lived child's stdio
      // (bindStdioErrors): a pipe error here must not escalate into a process
      // kill. The outcome is decided by `close`/`error`/the timeout below, so a
      // broken pipe needs no action beyond not being fatal.
      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.once("error", (error) => settle(() => reject(new EngineVersionError(`Codex version preflight failed: ${error.message}`))));
      child.once("close", (code) => {
        if (code !== 0) {
          settle(() => reject(new EngineVersionError(`Codex version preflight exited ${code}: ${stderr.slice(-500)}`)));
          return;
        }
        settle(() => resolve(stdout));
      });
    });
    const policy = resolveHostCodexVersionPolicy(this.options.sourceEnv);
    const version = parseCodexVersion(output);
    const verdict = version && policy.judge(version);
    if (!verdict?.allowed) {
      throw new EngineVersionError(`Unsupported Codex version: ${output.trim() || "unparseable"} (supported ${policy.supportedRange})`);
    }
    this.versionWarningValue = verdict.warning ?? null;
    this.orchestrationVersionAllowedValue = !verdict.risk && !verdict.warning;
  }

  /**
   * A broken pipe is a TRANSPORT failure, never a process-killing throw
   * (W2-review High). A still-running Codex that closes fd 0 makes the next
   * `.write()` raise an asynchronous EPIPE on the stdin socket; an `error`
   * event with no listener is escalated by Node into an unhandled exception
   * that terminates the OWNING process (here: the whole host). Every stdio
   * stream therefore carries a listener that routes the failure into the same
   * bounded terminal path as any other transport death: pending RPCs reject,
   * the child is torn down, the process lives.
   */
  private bindStdioErrors(child: ChildProcess): void {
    const onStreamError = (stream: "stdin" | "stdout" | "stderr") => (error: Error): void => {
      // A pipe breaking DURING our own bounded teardown is the expected
      // consequence of ending stdin, not a new failure to act on.
      if (this.closing) return;
      this.failTerminal(new AppServerClientError(`app-server ${stream} failed: ${error.message}`));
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
    child.once("error", (error) => this.failTerminal(new AppServerClientError(`app-server spawn error: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (!this.closing) this.failTerminal(new AppServerClientError(`app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`));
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
    let text = this.decoder.write(chunk);
    if (this.discardingLine) {
      const end = text.indexOf("\n");
      if (end < 0) return;
      this.discardingLine = false;
      text = text.slice(end + 1);
    }
    this.lineBuffer += text;
    for (;;) {
      const newline = this.lineBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.lineBuffer.slice(0, newline).replace(/\r$/, "");
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line === "") continue;
      if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        if (this.rejectOversized(line)) continue;
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.failTerminal(new AppServerClientError("app-server emitted malformed JSON-RPC"));
        return;
      }
      this.dispatch(message);
      if (this.terminalError) return;
    }
    if (Buffer.byteLength(this.lineBuffer, "utf8") > this.maxLineBytes && this.rejectOversized(this.lineBuffer)) {
      this.lineBuffer = "";
      this.discardingLine = true;
    }
  }

  /**
   * An oversized successful response rejects its own request and returns true
   * (a stale id is simply dropped). Any other oversized frame is terminal.
   */
  private rejectOversized(line: string): boolean {
    const match = RESULT_LINE_PREFIX.exec(line);
    if (match === null) {
      this.failTerminal(new AppServerClientError(`app-server JSON-RPC line exceeds ${this.maxLineBytes} bytes`));
      return false;
    }
    const id = Number(match[1]);
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new CodexResponseTooLargeError(pending.method, this.maxLineBytes));
    }
    return true;
  }

  private dispatch(value: unknown): void {
    if (value === null || typeof value !== "object") {
      this.failTerminal(new AppServerClientError("app-server emitted a non-object JSON-RPC frame"));
      return;
    }
    const message = value as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if ((typeof message.id === "number" || typeof message.id === "string") && typeof message.method === "string") {
      this.onServerRequest({ id: message.id, method: message.method, ...(message.params === undefined ? {} : { params: message.params }) });
      return;
    }
    if (typeof message.id === "number" && ("result" in message || "error" in message)) {
      // The handshake gate flips here, in wire order, BEFORE the pending
      // lookup — even a timed-out initialize whose response arrives late
      // still opens the notification stream the moment the server answered.
      if (message.id === this.initializeRequestId && message.error === undefined) this.initialized = true;
      const pending = this.pending.get(message.id);
      if (pending === undefined) return; // stale response after a timeout is harmless.
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error !== undefined) {
        const error = message.error as { message?: unknown; code?: unknown };
        pending.reject(new AppServerClientError(
          `app-server request failed: ${typeof error.message === "string" ? error.message : "unknown error"}`,
          typeof error.code === "number" ? error.code : undefined,
        ));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      // Pre-initialize notifications are dropped SILENTLY (amendment §A3.8):
      // not queued, not observed, not counted, never an error.
      if (!this.initialized) return;
      const notification: JsonRpcNotification = {
        method: message.method,
        ...(message.params === undefined ? {} : { params: message.params }),
      };
      for (const observe of this.observers) {
        try {
          observe(notification);
        } catch {
          // An observer is a side-channel; it can never fail the transport.
        }
      }
      this.queue.push(notification);
      return;
    }
    this.failTerminal(new AppServerClientError("app-server emitted an invalid JSON-RPC frame"));
  }

  private onServerRequest(request: JsonRpcServerRequest): void {
    let settled = false;
    // A dead transport must not turn a settled decision into an unhandled
    // rejection: the answer is simply undeliverable, and the request is marked
    // settled regardless so no second answer is ever attempted.
    const answer = (payload: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      try {
        this.write(payload);
      } catch {
        // stdin is gone; the request dies with the child.
      }
    };
    const respond: ServerRequestResponder = {
      result: (result) => answer({ id: request.id, result }),
      error: (error = UNHANDLED_SERVER_REQUEST_ERROR) => answer({ id: request.id, error }),
    };
    if (this.options.onServerRequest === undefined) {
      respond.error();
      return;
    }
    Promise.resolve()
      .then(() => this.options.onServerRequest!(request, respond))
      // A handler may await a UI decision. Only once that promise settles can
      // an unsettled request be denied safely.
      .then(() => {
        if (!settled) respond.error();
      })
      .catch(() => respond.error());
  }

  private write(payload: Record<string, unknown>): void {
    if (this.child?.stdin === null || this.child?.stdin === undefined || this.terminalError) {
      throw this.terminalError ?? new AppServerClientError("app-server stdin is unavailable");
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
    this.queue.close();
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
