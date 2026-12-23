import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withDeadline } from "./deadline.js";

const timeout = () => new Error("late");
function controlled() {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe("withDeadline", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("resolves with the work and clears its timer", async () => {
    await expect(withDeadline(Promise.resolve("ok"), 100, timeout)).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the work's error and clears its timer", async () => {
    await expect(withDeadline(Promise.reject(new Error("boom")), 100, timeout)).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the timeout error", async () => {
    const result = expect(withDeadline(controlled().promise, 100, timeout)).rejects.toThrow("late");
    await vi.advanceTimersByTimeAsync(100);
    await result;
  });

  it("ignores a late resolve", async () => {
    const work = controlled();
    const result = expect(withDeadline(work.promise, 100, timeout)).rejects.toThrow("late");
    await vi.advanceTimersByTimeAsync(100);
    work.resolve("too late");
    await result;
  });

  it("absorbs a late rejection", async () => {
    vi.useRealTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const work = controlled();
      await expect(withDeadline(work.promise, 1, timeout)).rejects.toThrow("late");
      work.reject(new Error("too late"));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("unhandledRejection", unhandled); }
  });
});
