import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fencePreviousHosts, serverInstanceId } from "./host-liveness.js";

it("keeps a stable instance id and fails closed on a corrupted marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-instance-"));
  try {
    expect(serverInstanceId(dir)).toBe(serverInstanceId(dir));
    writeFileSync(join(dir, "server-instance-id"), "bad");
    expect(() => serverInstanceId(dir)).toThrow("Invalid server instance id");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("waits for the host to exit without terminating it", async () => {
  let time = 0;
  const terminate = vi.fn();
  const listLiveHosts = vi.fn().mockResolvedValueOnce([{ pid: 3, sessionId: "s" }]).mockResolvedValue([]);
  await fencePreviousHosts({ listLiveHosts, terminate }, "instance", { now: () => time, sleep: async ms => { time += ms; } });
  expect(terminate).not.toHaveBeenCalled();
});

it("terminates hosts remaining after the grace period and verifies they are gone", async () => {
  let time = 0; let live = [{ pid: 3, sessionId: "s" }];
  const terminate = vi.fn(async () => { live = []; });
  await fencePreviousHosts({ listLiveHosts: async () => live, terminate }, "instance", {
    now: () => time, graceMs: 200, pollMs: 100, sleep: async ms => { time += ms; },
  });
  expect(terminate).toHaveBeenCalledWith(3, "s");
});

it("refuses to proceed when termination does not remove the host", async () => {
  await expect(fencePreviousHosts({ listLiveHosts: async () => [{ pid: 3, sessionId: "s" }], terminate: async () => {} },
    "instance", { graceMs: 0 })).rejects.toThrow("still alive");
});
