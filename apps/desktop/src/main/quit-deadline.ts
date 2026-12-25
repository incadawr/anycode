/**
 * Upper bound on quitting. The JS teardown is bounded by `runTeardown`. After
 * the `quit` event no JS runs, and native cleanup waits forever for async fs
 * requests that never complete, so a short-lived OS process ends us.
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { win32 } from "node:path";

/** Teardown ceiling before `app.quit()`, then the helper's grace after the `quit` event. */
export const QUIT_LIMITS = {
  healthy: { ceilingMs: 45_000, graceMs: 10_000 },
  stalled: { ceilingMs: 12_000, graceMs: 3_000 },
} as const;

/** Resolves when `work` settles or at the ceiling; `true` means the ceiling expired. Never rejects. */
export function runTeardown(work: Promise<unknown>, ceilingMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(true), ceilingMs);
    const settled = () => { clearTimeout(timer); resolve(false); };
    work.then(settled, settled);
  });
}

export function buildQuitHelper(platform: NodeJS.Platform, pid: number, graceMs: number, systemRoot = "C:\\Windows"): { command: string; args: string[] } {
  if (platform === "win32") {
    return {
      command: win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      // Holding the process object from the start ties the kill to this process, not to its pid.
      args: ["-NoProfile", "-NonInteractive", "-Command", `$p = Get-Process -Id ${pid} -ErrorAction Stop; if (-not $p.WaitForExit(${graceMs})) { $p.Kill() }`],
    };
  }
  // The parent check makes pid reuse harmless: once the app has exited, this shell has another parent.
  return {
    command: "/bin/sh",
    args: ["-c", 'sleep "$2"; [ "$(ps -o ppid= -p $$ | tr -d " ")" = "$1" ] && kill -9 "$1"', "sh", String(pid), String(Math.ceil(graceMs / 1000))],
  };
}

interface HelperProcess {
  pid?: number;
  on(event: "error", listener: (error: Error) => void): unknown;
  unref(): void;
}

export function armQuitHelper(options: {
  platform: NodeJS.Platform;
  pid: number;
  graceMs: number;
  systemRoot?: string;
  /** Must reach the disk synchronously. */
  log: (line: string) => void;
  spawn?: (command: string, args: string[], options: SpawnOptions) => HelperProcess;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}): void {
  const { platform, pid, graceMs, log } = options;
  const systemRoot = options.systemRoot ?? "C:\\Windows";
  const fallback = () => {
    log("[main] quit helper could not start; ending the process now");
    (options.kill ?? ((target, signal) => { process.kill(target, signal); }))(pid, "SIGKILL");
  };
  try {
    const { command, args } = buildQuitHelper(platform, pid, graceMs, systemRoot);
    const child = (options.spawn ?? nodeSpawn)(command, args, {
      // Windows PowerShell exits at once without a console, which is what `detached` gives it there.
      // Attached, libuv's job object also ends the helper together with us, so it never meets a reused pid.
      detached: platform !== "win32", stdio: "ignore", windowsHide: true, cwd: platform === "win32" ? systemRoot : "/",
    });
    child.on("error", error => log(`[main] quit helper error: ${error.name}`));
    if (child.pid === undefined) return fallback();
    child.unref();
  } catch { fallback(); }
}
