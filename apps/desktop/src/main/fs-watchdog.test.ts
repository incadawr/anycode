import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsWatchdog, noteFsEvent, type WatchdogFs } from "./fs-watchdog.js";

function controlled() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup(overrides: { stat?: () => Promise<unknown>; mkdir?: () => Promise<unknown>; markerExists?: boolean; pool?: boolean } = {}) {
  const lines: string[] = [];
  const fs = {
    stat: vi.fn(overrides.stat ?? (() => Promise.resolve())),
    mkdir: vi.fn(overrides.mkdir ?? (() => Promise.resolve())),
    existsSync: vi.fn(() => overrides.markerExists ?? false),
    rmdirSync: vi.fn(),
    readdirSync: vi.fn(() => ["0", "1", "2"]),
  } satisfies WatchdogFs;
  const onStall = vi.fn(), onRecover = vi.fn();
  const watchdog = createFsWatchdog({
    userData: "/data", logDir: "/data/logs", fs, onStall, onRecover,
    log: line => lines.push(line),
    describe: () => ({ app: "1.2.3", tabs: 2, liveHosts: 1 }),
    randomBytes: (_size, callback) => { if (overrides.pool ?? true) callback(); },
  });
  watchdog.start();
  const record = () => JSON.parse(lines.find(line => line.startsWith("[fs-watchdog] stall "))!.slice("[fs-watchdog] stall ".length));
  return { watchdog, fs, lines, onStall, onRecover, record };
}

const never = () => new Promise<never>(() => {});
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** A clock jump with a single tick after it, as after system sleep. */
const sleep = async (ms: number) => { vi.setSystemTime(Date.now() + ms); await advance(5_000); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("fs watchdog", () => {
  it("never declares a healthy file system, probing once a minute", async () => {
    const f = setup();
    await advance(10 * 60_000);
    expect(f.onStall).not.toHaveBeenCalled();
    expect(f.lines).toEqual([]);
    expect(f.fs.stat.mock.calls.length).toBeGreaterThan(8);
    expect(f.fs.stat.mock.calls.length).toBeLessThanOrEqual(11);
    f.watchdog.stop();
  });

  it("counts a rejection as an answer", async () => {
    const f = setup({ stat: () => Promise.reject(new Error("ENOENT")) });
    await advance(10 * 60_000);
    expect(f.lines).toEqual([]);
    expect(f.watchdog.stalled).toBe(false);
  });

  it("declares after two silent windows, with one regular probe outstanding", async () => {
    const f = setup({ stat: never, mkdir: never, pool: false });
    await advance(29_999);
    expect(f.lines).toEqual([]);
    await advance(1);
    expect(f.lines).toHaveLength(1);
    expect(f.fs.mkdir).toHaveBeenCalledTimes(1);
    await advance(29_999);
    expect(f.onStall).not.toHaveBeenCalled();
    await advance(1);
    expect(f.onStall).toHaveBeenCalledTimes(1);
    expect(f.watchdog.stalled).toBe(true);
    await advance(10 * 60_000);
    expect(f.onStall).toHaveBeenCalledTimes(1);
    expect(f.fs.stat).toHaveBeenCalledTimes(1);
    expect(f.fs.mkdir).toHaveBeenCalledTimes(1);
    expect(f.lines).toHaveLength(2);
  });

  it("declares within two minutes of a stall that starts right after a good probe", async () => {
    let calls = 0;
    const f = setup({ stat: () => calls++ === 0 ? Promise.resolve() : never(), mkdir: never });
    await advance(120_000);
    expect(f.onStall).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("records the marker state %s and the context", async markerExists => {
    const f = setup({ stat: never, mkdir: never, markerExists });
    noteFsEvent("hostSpawn");
    await advance(60_000);
    expect(f.record()).toMatchObject({
      app: "1.2.3", tabs: 2, liveHosts: 1, poolProbe: true, markerExists,
      lastGoodProbeAt: null, missedProbeAt: expect.any(String), firstMissAt: expect.any(String),
      events: { hostSpawn: expect.any(String) },
    });
    expect(f.record().openFds).toBe(process.platform === "win32" ? null : 3);
    expect(f.fs.rmdirSync).toHaveBeenCalled();
  });

  it("only notes a first miss when the disk answers after 45 s", async () => {
    const slow = controlled(), slowMarker = controlled();
    const f = setup({ stat: () => slow.promise, mkdir: () => slowMarker.promise });
    await advance(45_000);
    slow.resolve(); slowMarker.resolve();
    await advance(60_000 - 1);
    expect(f.onStall).not.toHaveBeenCalled();
    expect(f.onRecover).not.toHaveBeenCalled();
    expect(f.lines).toEqual([
      "[fs-watchdog] no answer from the file system for 30 s; checking again",
      "[fs-watchdog] file system answered; not a stall",
    ]);
  });

  it.each([
    ["first", 20_000],
    ["second", 50_000],
  ])("does not declare across a sleep in the %s window", async (_window, before) => {
    const f = setup({ stat: never, mkdir: never });
    await advance(before);
    await sleep(8 * 3600_000);
    await advance(25_000);
    expect(f.onStall).not.toHaveBeenCalled();
    await advance(35_000);
    expect(f.onStall).toHaveBeenCalledTimes(1);
  });

  it("recovers once when a probe completes late, then resumes probing", async () => {
    const slow = controlled(), slowMarker = controlled();
    let calls = 0;
    const f = setup({ stat: () => calls++ === 0 ? slow.promise : Promise.resolve(), mkdir: () => slowMarker.promise });
    await advance(90_000);
    expect(f.onStall).toHaveBeenCalledTimes(1);
    f.fs.rmdirSync.mockClear();
    slowMarker.resolve(); slow.resolve();
    await advance(0);
    expect(f.onRecover).toHaveBeenCalledTimes(1);
    expect(f.fs.rmdirSync).toHaveBeenCalled();
    expect(f.watchdog.stalled).toBe(false);
    expect(f.lines.at(-1)).toBe("[fs-watchdog] file system answered again after 90 s");
    await advance(70_000);
    expect(f.fs.stat).toHaveBeenCalledTimes(2);
  });

  it("keeps the declared state readable after stop and ignores late answers", async () => {
    const slow = controlled();
    const f = setup({ stat: () => slow.promise, mkdir: never });
    await advance(60_000);
    f.watchdog.stop();
    slow.resolve();
    await advance(60_000);
    expect(f.watchdog.stalled).toBe(true);
    expect(f.onRecover).not.toHaveBeenCalled();
  });

  it("removes the marker when stopped between the first miss and the declaration", async () => {
    const f = setup({ stat: never, mkdir: never });
    await advance(45_000);
    f.fs.rmdirSync.mockClear(); // the marker is now on disk and its completion never comes
    f.watchdog.stop();
    expect(f.fs.rmdirSync).toHaveBeenCalledWith(`/data/logs/.fs-probe-${process.pid}`);
  });

  it("removes the marker when the regular probe answers and mkdir never does", async () => {
    const slow = controlled();
    const f = setup({ stat: () => slow.promise, mkdir: never });
    await advance(45_000);
    f.fs.rmdirSync.mockClear();
    slow.resolve();
    await advance(0);
    expect(f.fs.rmdirSync).toHaveBeenCalledWith(`/data/logs/.fs-probe-${process.pid}`);
    expect(f.onStall).not.toHaveBeenCalled();
    f.watchdog.stop();
  });
});
