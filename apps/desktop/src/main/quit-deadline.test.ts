import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { armQuitHelper, buildQuitHelper, runTeardown } from "./quit-deadline.js";

afterEach(() => { vi.useRealTimers(); });

describe("runTeardown", () => {
  it("resolves as soon as the work does, or fails", async () => {
    vi.useFakeTimers();
    await expect(runTeardown(Promise.resolve(), 1_000)).resolves.toBe(false);
    await expect(runTeardown(Promise.reject(new Error("teardown failed")), 1_000)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up at the ceiling", async () => {
    vi.useFakeTimers();
    const result = runTeardown(new Promise(() => {}), 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe(true);
  });
});

describe("buildQuitHelper", () => {
  const unix = {
    command: "/bin/sh",
    args: ["-c", 'sleep "$2"; [ "$(ps -o ppid= -p $$ | tr -d " ")" = "$1" ] && kill -9 "$1"', "sh", "42", "10"],
  };

  it.each(["darwin", "linux"] as const)("uses /bin/sh on %s", platform => {
    expect(buildQuitHelper(platform, 42, 10_000)).toEqual(unix);
  });

  it("uses Windows PowerShell by full path on win32", () => {
    expect(buildQuitHelper("win32", 42, 3_000, "D:\\Win")).toEqual({
      command: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "$p = Get-Process -Id 42 -ErrorAction Stop; if (-not $p.WaitForExit(3000)) { $p.Kill() }"],
    });
  });
});

describe("armQuitHelper", () => {
  const base = { platform: "darwin" as const, pid: 42, graceMs: 1_000 };

  it("spawns a detached helper and lets go of it", () => {
    const child = Object.assign(new EventEmitter(), { pid: 7, unref: vi.fn() });
    const spawnHelper = vi.fn(() => child);
    const kill = vi.fn();
    armQuitHelper({ ...base, spawn: spawnHelper, kill, log: () => {} });
    expect(spawnHelper).toHaveBeenCalledWith("/bin/sh", expect.any(Array), { detached: true, stdio: "ignore", windowsHide: true, cwd: "/" });
    expect(child.unref).toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("keeps the helper attached on win32, where a detached PowerShell never runs", () => {
    const spawnHelper = vi.fn(() => Object.assign(new EventEmitter(), { pid: 7, unref: vi.fn() }));
    armQuitHelper({ ...base, platform: "win32", systemRoot: "D:\\Win", spawn: spawnHelper, log: vi.fn() });
    expect(spawnHelper).toHaveBeenCalledWith(expect.stringContaining("powershell.exe"), expect.any(Array), { detached: false, stdio: "ignore", windowsHide: true, cwd: "D:\\Win" });
  });

  it.each([
    ["spawn throws", () => { throw new Error("EMFILE"); }],
    ["there is no pid", () => Object.assign(new EventEmitter(), { unref: () => {} })],
  ])("ends the process itself when %s", (_name, spawnHelper) => {
    const kill = vi.fn(), log = vi.fn();
    armQuitHelper({ ...base, spawn: spawnHelper, kill, log });
    expect(kill).toHaveBeenCalledWith(42, "SIGKILL");
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("quit helper in a real process", () => {
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("./quit-deadline.ts", import.meta.url))).href;
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

  /** Runs a child that arms the helper against itself and then does `after`. */
  async function run(graceMs: number, after: string) {
    const dir = await mkdtemp(join(tmpdir(), "quit-helper-"));
    try {
      const script = join(dir, "child.mjs");
      await writeFile(script, `const { armQuitHelper } = await import(${JSON.stringify(moduleUrl)});
armQuitHelper({ platform: process.platform, pid: process.pid, graceMs: ${graceMs}, systemRoot: process.env.SystemRoot, log: line => console.error(line) });
process.stdout.write("armed\\n");
${after}
`);
      const child = spawn(process.execPath, ["--import", tsx, script], { stdio: ["ignore", "pipe", "inherit"] });
      let armedAt = 0;
      child.stdout.once("data", () => { armedAt = Date.now(); });
      const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.once("exit", (c, s) => resolve([c, s])));
      clearTimeout(guard);
      return { code, signal, elapsedMs: Date.now() - armedAt, armed: armedAt > 0 };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  it("kills a process whose thread is blocked", async () => {
    const result = await run(2_000, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
    expect(result.armed).toBe(true);
    // Windows reports a killed process by exit code, Unix by signal.
    if (process.platform === "win32") expect(result.code).not.toBe(0);
    else expect(result.signal).toBe("SIGKILL");
    expect(result.elapsedMs).toBeGreaterThan(500);
    expect(result.elapsedMs).toBeLessThan(20_000);
  }, 40_000);

  it("leaves a normal exit alone", async () => {
    const result = await run(5_000, "");
    expect(result).toMatchObject({ armed: true, code: 0, signal: null });
    expect(result.elapsedMs).toBeLessThan(5_000);
  }, 40_000);
});

describe("quit listener order", () => {
  it("runs a listener added earlier, such as the updater install, before the helper is armed", () => {
    const app = new EventEmitter();
    const order: string[] = [];
    app.once("quit", () => order.push("updater install"));
    app.once("quit", () => order.push("quit helper"));
    app.emit("quit");
    expect(order).toEqual(["updater install", "quit helper"]);
  });
});
