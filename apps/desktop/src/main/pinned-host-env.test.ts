import { describe, expect, it, vi } from "vitest";
import { singleFlightPinnedEnv, waitForPinnedHostEnv } from "./pinned-host-env.js";

describe("pinned host env preparation", () => {
  it("primes an uncached live pin even when the global env is fresh", async () => {
    const envs = new Map<string, string>();
    const waitForGlobal = vi.fn(async () => {});
    const ensurePinnedEnv = vi.fn(async (id: string) => { envs.set(id, "target credentials"); });
    const pending = waitForPinnedHostEnv({
      globalStale: () => false, waitForGlobal,
      connectionExists: (id) => id === "target",
      envAvailable: (id) => envs.has(id), ensurePinnedEnv,
    }, "target");
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    expect(envs.get("target")).toBe("target credentials");
    expect(ensurePinnedEnv).toHaveBeenCalledOnce();
    expect(waitForGlobal).not.toHaveBeenCalled();
  });

  it("does not wait or build for a deleted pin when the global env is fresh", () => {
    const waitForGlobal = vi.fn(async () => {});
    const ensurePinnedEnv = vi.fn(async () => {});
    expect(waitForPinnedHostEnv({
      globalStale: () => false, waitForGlobal, connectionExists: () => false,
      envAvailable: () => false, ensurePinnedEnv,
    }, "deleted")).toBeUndefined();
    expect(waitForGlobal).not.toHaveBeenCalled();
    expect(ensurePinnedEnv).not.toHaveBeenCalled();
  });

  it("coalesces concurrent builds and permits a later retry after failure", async () => {
    let reject!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, fail) => { reject = fail; });
    const build = vi.fn(() => gate);
    const ensure = singleFlightPinnedEnv(build);
    const first = ensure("target");
    const second = ensure("target");
    expect(first).toBe(second);
    expect(build).toHaveBeenCalledOnce();
    reject(new Error("build failed"));
    await expect(first).rejects.toThrow("build failed");
    await expect(second).rejects.toThrow("build failed");
    await expect(ensure("target")).rejects.toThrow("build failed");
    expect(build).toHaveBeenCalledTimes(2);
  });
});
