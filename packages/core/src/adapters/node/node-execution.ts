/**
 * Node implementation of ExecutionPort over node:child_process.spawn
 * (plain spawn, no pty). Kill contract: on abort or timeout send SIGTERM to
 * the process group, escalate to SIGKILL after SIGKILL_GRACE_MS (750ms) if the
 * child has not exited. Output collectors enforce maxOutputBytes per stream
 * and set the *Truncated flags on overflow. `run` and `runBinary` share the
 * same lifecycle tracking (timeout/abort/kill-sequence/output-capture); they
 * differ only in how the child is spawned (shell string vs argv, optional
 * stdin). The child env is sanitised: buildChildEnv drops proxy
 * variables that carry credentials and the ANYCODE_*_PROXY_URL engine carriers
 * from every non-engine child, without ever touching process.env. When a
 * credential-free loopback relay is already up for this process (started by a
 * boot path via resolveProxyRelay, or on the first spawn through
 * ensureProxyRelay below), the dropped values are REPLACED by the relay URL —
 * npm/git/curl keep working behind the authenticating proxy and the child
 * still sees no credential.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_TOOL_TIMEOUT_MS, SIGKILL_GRACE_MS } from "../../types/config.js";
import { buildChildEnv, sanitizeChildEnv } from "./child-env.js";
import { ensureProxyRelay, proxyRelayLookup } from "./proxy-relay.js";
import type {
  BinaryExecRequest,
  ExecRequest,
  ExecResult,
  ExecStatus,
  ExecutionPort,
  PersistentChildHandle,
  PersistentChildRequest,
} from "../../ports/execution.js";

/**
 * Shell used for shell-string spawns. Node's `shell: true` means `/bin/sh`
 * (dash in many containers), where bash syntax such as `[[ ]]`,
 * `set -o pipefail` or `source` fails. When `/bin/bash` exists we use it
 * explicitly; otherwise we keep `shell: true` (Windows always keeps it).
 * Resolved once and cached: the filesystem does not change under us.
 */
let cachedPosixShell: string | true | undefined;
function posixShell(): string | true {
  if (cachedPosixShell === undefined) {
    cachedPosixShell =
      process.platform !== "win32" && existsSync("/bin/bash") ? "/bin/bash" : true;
  }
  return cachedPosixShell;
}

/**
 * Sends `signal` to the whole process tree rooted at `child`. The child is
 * spawned detached (POSIX) so its pid is also its process group id; a
 * negative pid targets the group. Windows has no process-group kill via
 * `process.kill`, so `taskkill /t` is used to reach descendants instead.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid == null) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    } catch {
      // best-effort; process may already be gone
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // ESRCH: process (group) already exited
  }
}

/** Appends a chunk to an accumulated string, capping at maxBytes (UTF-8). Returns whether truncation occurred. */
function appendCapped(current: string, chunk: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  const currentBytes = Buffer.byteLength(current, "utf-8");
  const remaining = maxBytes - currentBytes;
  if (remaining <= 0) {
    return { text: current, truncated: true };
  }
  const chunkBytes = Buffer.byteLength(chunk.toString("utf-8"), "utf-8");
  if (chunkBytes <= remaining) {
    return { text: current + chunk.toString("utf-8"), truncated: false };
  }
  return { text: current + chunk.subarray(0, remaining).toString("utf-8"), truncated: true };
}

function cancelledResult(start: number): ExecResult {
  return {
    status: "cancelled",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: Date.now() - start,
  };
}

function discardOutput(): void {}

/** How long after the shell exits we keep waiting for its stdout/stderr pipes to close. */
const PIPE_DRAIN_GRACE_MS = 300;

interface TrackOptions {
  timeoutMs: number;
  settleOnShellExit?: boolean;
  maxOutputBytes: number;
  abortSignal?: AbortSignal;
  /** Written to the child's stdin then EOF; only meaningful when the spawn used a "pipe" stdin. */
  stdin?: string;
  /** Live-output callback fired per data chunk (uncapped) before appendCapped; the consumer buffers/caps. */
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
}

/** Locate direnv without adding discovery directories to the exported environment. */
export function findDirenv(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "direnv";
  const path = env.PATH ?? "/usr/bin:/bin";
  const home = env.HOME || homedir();
  const directories = [...path.split(delimiter), "/opt/homebrew/bin", "/usr/local/bin",
    join(home, ".nix-profile/bin"), join(home, ".local/bin"), "/nix/var/nix/profiles/default/bin"];
  for (const directory of directories) {
    const candidate = resolve(cwd, directory || ".", "direnv");
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch { /* Try the next directory. */ }
  }
  return "direnv";
}

/** Windows environment names are case-insensitive, including deletion. */
export function applyDirenvVariable(env: NodeJS.ProcessEnv, key: string, value: string | null, platform: NodeJS.Platform = process.platform): void {
  const matches = platform === "win32" ? Object.keys(env).filter(name => name.toUpperCase() === key.toUpperCase()) : [key];
  const target = matches[0] ?? key;
  for (const name of matches) delete env[name];
  if (value !== null) env[target] = value;
}

export class NodeExecutionAdapter implements ExecutionPort {
  constructor(private readonly options: { settingsPath?: string } = {}) {}

  async run(request: ExecRequest): Promise<ExecResult> {
    const start = Date.now();
    if (request.abortSignal?.aborted) {
      return cancelledResult(start);
    }
    ensureProxyRelay();

    let env: NodeJS.ProcessEnv = Object.assign(Object.create(null), buildChildEnv(process.env, request.env, proxyRelayLookup()), { BASH_ENV: undefined });
    if (request.bashTool && await this.direnvEnabled()) {
      if (request.abortSignal?.aborted) return cancelledResult(start);
      const exported = await this.spawnAndTrack(start, () => spawn(findDirenv(env, request.cwd), ["export", "json"], {
        cwd: request.cwd, env, shell: false, detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      }), { timeoutMs: Math.min(10_000, request.timeoutMs), maxOutputBytes: 1024 * 1024, abortSignal: request.abortSignal });
      if (exported.status === "cancelled" || request.abortSignal?.aborted) return cancelledResult(start);
      let failure: string | undefined;
      if (exported.status === "spawn_error") failure = exported.stderr.includes("ENOENT")
        ? "direnv is enabled in Settings but was not found on PATH"
        : `direnv could not start: ${exported.stderr}`;
      else if (exported.status === "timed_out") failure = "direnv export timed out";
      else if (exported.status !== "completed" || /\.envrc is blocked/i.test(exported.stderr))
        failure = `direnv export failed: ${exported.stderr.slice(0, 4000) || `exit code ${exported.exitCode}`}`;
      else if (exported.stdoutTruncated) failure = "direnv export output exceeded the size limit";
      else if (exported.stdout.trim()) {
        try {
          const values: unknown = JSON.parse(exported.stdout);
          if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
          for (const [key, value] of Object.entries(values)) {
            if (!key || /[=\0]/.test(key) || (typeof value !== "string" && value !== null)) throw new Error();
            if (["ANYCODE_SESSION_ID", "ANYCODE_SESSION_WORKSPACE", "BASH_ENV"].includes(key.toUpperCase())) continue;
            applyDirenvVariable(env, key, value);
          }
        } catch { failure = "direnv export returned invalid JSON (expected an object of strings or nulls)"; }
      }
      if (failure) {
        request.onOutput?.({ stream: "stderr", text: failure });
        return { ...exported, status: "spawn_error", exitCode: null, stdout: "", stderr: failure, stderrTruncated: false };
      }
      env = sanitizeChildEnv(env, proxyRelayLookup());
    }
    if (request.abortSignal?.aborted) return cancelledResult(start);

    return this.spawnAndTrack(
      start,
      () =>
        spawn(request.command, {
          cwd: request.cwd,
          env,
          shell: posixShell(),
          detached: process.platform !== "win32",
          stdio: [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        }),
      {
        timeoutMs: request.timeoutMs,
        settleOnShellExit: request.settleOnShellExit,
        maxOutputBytes: request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        abortSignal: request.abortSignal,
        stdin: request.stdin,
        onOutput: request.onOutput,
      },
    );
  }

  private async direnvEnabled(): Promise<boolean> {
    if (!this.options.settingsPath) return false;
    try {
      const settings: unknown = JSON.parse(await readFile(this.options.settingsPath, "utf8"));
      return !!settings && typeof settings === "object" && "tools" in settings &&
        !!settings.tools && typeof settings.tools === "object" && "direnv" in settings.tools && settings.tools.direnv === true;
    } catch { return false; }
  }

  /** Argv spawn (no shell): `file`/`args` are passed to execve verbatim, never interpreted by /bin/sh. */
  runBinary(request: BinaryExecRequest): Promise<ExecResult> {
    const start = Date.now();
    if (request.abortSignal?.aborted) {
      return Promise.resolve(cancelledResult(start));
    }
    ensureProxyRelay();

    return this.spawnAndTrack(
      start,
      () =>
        spawn(request.file, request.args, {
          cwd: request.cwd ?? process.cwd(),
          env: buildChildEnv(process.env, request.env, proxyRelayLookup()),
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      {
        timeoutMs: request.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
        maxOutputBytes: request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        abortSignal: request.abortSignal,
      },
    );
  }

  /**
   * Long-lived bidirectional stdio child (LSP servers). argv spawn, no shell,
   * no wall-clock timeout: lifetime is bounded by kill()/disposeAll only. Reuses
   * the same kill machinery as run/runBinary — killProcessTree (SIGTERM to the
   * detached process group, then SIGKILL after SIGKILL_GRACE_MS) — so the
   * orphan/pgid discipline is inherited at the module level, not reinvented.
   */
  spawnPersistent(request: PersistentChildRequest): PersistentChildHandle {
    ensureProxyRelay();
    let child: ChildProcess;
    let exited = false;
    let killInitiated = false;
    let killGaveUp = false;
    const closeResolvers: Array<() => void> = [];
    const killTimers: NodeJS.Timeout[] = [];

    const resolveAllKills = () => {
      for (const resolve of closeResolvers.splice(0)) resolve();
    };

    // Exactly-once terminal: the first of error/close (or a synchronous spawn
    // throw) wins; later events are ignored. Also unblocks any pending kill().
    const settle = (info: { code: number | null; signal: string | null; spawnError?: string }) => {
      if (exited) return;
      exited = true;
      for (const timer of killTimers) clearTimeout(timer);
      killTimers.length = 0;
      request.onExit(info);
      resolveAllKills();
    };

    try {
      child = spawn(request.file, request.args, {
        cwd: request.cwd ?? process.cwd(),
        env: buildChildEnv(process.env, request.env, proxyRelayLookup()),
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      // Synchronous spawn failure (invalid options); report asynchronously so
      // the caller receives the handle before onExit fires. ENOENT does not land
      // here — it arrives on the async "error" event below.
      const spawnError = err instanceof Error ? err.message : String(err);
      queueMicrotask(() => settle({ code: null, signal: null, spawnError }));
      return {
        pid: undefined,
        get exited() {
          return exited;
        },
        write() {
          // Never started; writing is a no-op.
        },
        kill() {
          return Promise.resolve();
        },
      };
    }

    const spawnedChild = child;
    // A child that exits without reading stdin raises EPIPE on write; swallow it
    // (the close-event path still reports the correct exit).
    spawnedChild.stdin?.on("error", () => {});

    spawnedChild.stdout?.on("data", (chunk: Buffer) => {
      request.onStdout(chunk);
    });
    spawnedChild.stderr?.on("data", (chunk: Buffer) => {
      request.onStderr?.(chunk.toString("utf-8"));
    });

    spawnedChild.on("error", (err) => {
      settle({ code: null, signal: null, spawnError: err instanceof Error ? err.message : String(err) });
    });
    spawnedChild.on("close", (code, signal) => {
      settle({ code, signal });
    });

    const kill = (): Promise<void> => {
      if (exited || killGaveUp) return Promise.resolve();
      return new Promise<void>((resolve) => {
        if (exited || killGaveUp) {
          resolve();
          return;
        }
        closeResolvers.push(resolve);
        if (killInitiated) return;
        killInitiated = true;
        killProcessTree(spawnedChild, "SIGTERM");
        killTimers.push(
          setTimeout(() => {
            killProcessTree(spawnedChild, "SIGKILL");
          }, SIGKILL_GRACE_MS),
        );
        // Hard bound: an unkillable child never hangs the caller. After this the
        // caller is unblocked regardless of whether close was observed.
        killTimers.push(
          setTimeout(() => {
            killGaveUp = true;
            resolveAllKills();
          }, SIGKILL_GRACE_MS + 250),
        );
      });
    };

    return {
      get pid() {
        return spawnedChild.pid;
      },
      get exited() {
        return exited;
      },
      write(data: Buffer | string) {
        if (exited) return;
        try {
          spawnedChild.stdin?.write(data);
        } catch {
          // stdin already closed/destroyed; a post-exit write is a documented no-op.
        }
      },
      kill,
    };
  }

  private spawnAndTrack(start: number, spawnChild: () => ChildProcess, opts: TrackOptions): Promise<ExecResult> {
    const maxBytes = opts.maxOutputBytes;

    return new Promise<ExecResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnChild();
      } catch (err) {
        resolve({
          status: "spawn_error",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: Date.now() - start,
        });
        return;
      }

      if (opts.stdin !== undefined) {
        // A child that exits without reading stdin raises EPIPE on write; swallow it
        // (the close-event path below still reports the correct exit status).
        child.stdin?.on("error", () => {});
        child.stdin?.end(opts.stdin);
      }

      let stdout = "";
      let stderr = "";
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let forcedStatus: ExecStatus | undefined;
      let drainTimer: NodeJS.Timeout | undefined;

      const finish = (status: ExecStatus, exitCode: number | null, signal: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        // A shell can exit while a SIGTERM-resistant descendant remains.
        // Do not cancel escalation merely because the shell or pipes closed.
        if (!forcedStatus) clearTimeout(killTimer);
        clearTimeout(drainTimer);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        child.stdout?.removeListener("data", onStdout);
        child.stderr?.removeListener("data", onStderr);
        child.stdout?.on("data", discardOutput);
        child.stderr?.on("data", discardOutput);
        (child.stdout as { unref?: () => void } | null)?.unref?.();
        (child.stderr as { unref?: () => void } | null)?.unref?.();
        child.removeListener("exit", onExit);
        child.removeListener("close", onClose);
        child.removeListener("error", onError);
        child.on("error", discardOutput);
        resolve({
          status,
          exitCode,
          signal,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
          durationMs: Date.now() - start,
        });
        stdout = "";
        stderr = "";
      };

      const onStdout = (chunk: Buffer) => {
        opts.onOutput?.({ stream: "stdout", text: chunk.toString("utf-8") });
        const res = appendCapped(stdout, chunk, maxBytes);
        stdout = res.text;
        if (res.truncated) stdoutTruncated = true;
      };
      const onStderr = (chunk: Buffer) => {
        opts.onOutput?.({ stream: "stderr", text: chunk.toString("utf-8") });
        const res = appendCapped(stderr, chunk, maxBytes);
        stderr = res.text;
        if (res.truncated) stderrTruncated = true;
      };
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);

      const startKillSequence = (status: ExecStatus) => {
        if (settled || forcedStatus) return;
        forcedStatus = status;
        killProcessTree(child, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessTree(child, "SIGKILL");
          // A descendant in another process group can keep a pipe open even
          // after escalation. Bound foreground Bash settlement in that case.
          if (!settled && opts.settleOnShellExit) {
            drainTimer = setTimeout(() => finish(status, child.exitCode, child.signalCode), PIPE_DRAIN_GRACE_MS);
          }
        }, SIGKILL_GRACE_MS);
      };

      const timeoutTimer = setTimeout(() => {
        startKillSequence("timed_out");
      }, opts.timeoutMs);

      const onAbort = () => {
        startKillSequence("cancelled");
      };
      opts.abortSignal?.addEventListener("abort", onAbort);
      if (opts.abortSignal?.aborted) onAbort();

      const onError = (err: Error) => {
        if (!stderr) stderr = err.message;
        finish("spawn_error", null, null);
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
        const status: ExecStatus = forcedStatus ?? (code === 0 ? "completed" : "failed");
        finish(status, code, signal);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled || forcedStatus || !opts.settleOnShellExit) return;
        // A successful shell exit before the deadline fixes the result even if
        // descendants keep the pipes open beyond the deadline.
        clearTimeout(timeoutTimer);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        drainTimer = setTimeout(() => finish(code === 0 ? "completed" : "failed", code, signal), PIPE_DRAIN_GRACE_MS);
        drainTimer.unref?.();
      };
      child.on("error", onError);
      child.on("close", onClose);
      child.on("exit", onExit);
    });
  }
}
