import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createHostLiveness, scanLinuxProcesses } from "./liveness.js";
import { parseHostArgs } from "../../../desktop/src/host/boot.js";

it("bounds Linux proc scanning and skips foreign or inaccessible processes", async () => {
  let active = 0, peak = 0;
  const found = await scanLinuxProcesses(Array.from({ length: 200 }, (_, i) => String(i + 1)), 42, async pid => {
    if (pid === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return pid === 3 ? 99 : 42;
  }, async pid => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--; return pid;
  });
  expect(peak).toBeLessThanOrEqual(16);
  expect(found).toHaveLength(198);
  expect(found).not.toContain(2); expect(found).not.toContain(3);
});

it("leaves host session parsing unchanged with the server marker", () => {
  expect(parseHostArgs(["--server-instance", "instance-1", "--session", "session-1"])).toMatchObject({ sessionId: "session-1", resume: false });
  expect(parseHostArgs(["--resume", "session-1", "--server-instance", "instance-1"])).toMatchObject({ sessionId: "session-1", resume: true });
});
it("finds marked processes under a Russian locale, refuses mismatched identities and escalates after grace", async () => {
  vi.stubEnv("LANG", "ru_RU.UTF-8");
  vi.stubEnv("LC_ALL", "ru_RU.UTF-8");
  const dir = mkdtempSync(join(tmpdir(), "host-live-"));
  const script = join(dir, "fixture.cjs");
  writeFileSync(script, "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)");
  const instance = `test-${process.pid}`;
  const child = spawn(process.execPath, [script, "--resume", "session-1", "--server-instance", instance], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  try {
    await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("error", reject); });
    const liveness = createHostLiveness({ graceMs: 100, pollMs: 20 });
    expect(await liveness.listLiveHosts(instance)).toContainEqual({ pid: child.pid, sessionId: "session-1" });
    await expect(liveness.terminate(child.pid!, "wrong")).rejects.toThrow();
    await liveness.terminate(child.pid!, "session-1");
    await exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(await liveness.listLiveHosts(instance)).toEqual([]);
  } finally { child.kill("SIGKILL"); await exited; rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); }
}, 20000);
