import { mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPerformance, createPerfJournal, startLagMonitor, instrumentPersistence, runWithPerfLabel, takeBlockedLabel } from "./perf-journal.js";

const dirs: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
describe("performance journal", () => {
  it("writes versioned records and removes old journal files only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "anycode-perf-")); dirs.push(dir);
    const journal = createPerfJournal(dir);
    journal.write({ t: "closeTab", totalMs: 42 });
    await journal.flush();
    const [name] = await readdir(dir);
    const record = JSON.parse(await readFile(join(dir, name!), "utf8"));
    expect(record).toMatchObject({ v: 1, t: "closeTab", totalMs: 42 });
    const old = join(dir, "1-1-0.jsonl");
    await writeFile(old, "old");
    await utimes(old, new Date(0), new Date(0));
    await writeFile(join(dir, "unrelated"), "keep");
    await journal.sweep();
    expect(await readdir(dir)).toContain("unrelated");
    expect(await readdir(dir)).not.toContain("1-1-0.jsonl");
  });
  it("rotates at the per-file size limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "anycode-perf-")); dirs.push(dir);
    const journal = createPerfJournal(dir);
    journal.write({ t: "test", padding: "x".repeat(600_000) });
    journal.write({ t: "test", padding: "x".repeat(600_000) });
    await journal.flush();
    expect((await readdir(dir)).filter(name => name.endsWith(".jsonl"))).toHaveLength(2);
  });
  it("starts and stops the sampler", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    let now = 0;
    const stop = startLagMonitor(write, () => "testOperation", () => now);
    now = 1050;
    vi.advanceTimersByTime(1000);
    expect(write).not.toHaveBeenCalled();
    now = 2251;
    vi.advanceTimersByTime(1000);
    expect(write).toHaveBeenCalledWith({ t: "lag", durationMs: 201, label: "testOperation" });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("records only slow persistence method names and counts, never inputs", async () => {
  vi.useFakeTimers();
  const write = vi.fn();
  let elapsed = 0;
  const adapter = instrumentPersistence({
    async fast(_sql: string) { elapsed += 49; return [1]; },
    async slow(_sql: string) { elapsed += 51; return [1, 2]; },
  }, write, () => elapsed);
  await adapter.fast("SECRET SQL");
  expect(write).not.toHaveBeenCalled();
  expect(await adapter.slow("SECRET SQL")).toEqual([1, 2]);
  expect(write).toHaveBeenCalledWith({ t: "persistence", operation: "slow", durationMs: 51, rows: 2 });
  expect(JSON.stringify(write.mock.calls)).not.toContain("SECRET");
});

it("attributes synchronous nested stalls to the innermost known operation", () => {
  runWithPerfLabel("ipc.outer", () => runWithPerfLabel("persistence.loadHistory", () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
  }));
  expect(takeBlockedLabel()).toBe("persistence.loadHistory");
  expect(takeBlockedLabel()).toBeUndefined();
});

it.each(["off", "0", "false", "OFF"])("does no IO or scheduling when disabled by %s", async value => {
  const dir = await mkdtemp(join(tmpdir(), "perf-off-")); dirs.push(dir);
  vi.useFakeTimers();
  const read = vi.fn(() => "{}");
  for (const role of ["main", "host"] as const) {
    expect(startPerformance(join(dir, "perf"), role, read, { ANYCODE_TELEMETRY: value })).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(await readdir(dir)).toEqual([]);
});

it("distinguishes explicit opt-out from missing settings and stops live instrumentation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "perf-off-")); dirs.push(dir);
  vi.useFakeTimers();
  expect(startPerformance(dir, "main", () => '{"telemetry":{"enabled":false}}', {})).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  const runtime = startPerformance(dir, "main", () => "{}", {})!;
  expect(vi.getTimerCount()).toBe(2);
  runtime.stop();
  runtime.write({ t: "environment" });
  await runtime.flush();
  expect(vi.getTimerCount()).toBe(0);
  expect(await readdir(dir)).toEqual([]);
});

it("bounds fresh segments across writers and reserves room during rotation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "perf-budget-")); dirs.push(dir);
  const limit = 1024 * 1024;
  for (const pid of [process.ppid, 99999999]) {
    for (let n = 0; n < 50; n++) {
      const path = join(dir, `${pid}-1-${n}.jsonl`);
      await writeFile(path, "");
      await truncate(path, limit);
    }
  }
  const journal = createPerfJournal(dir);
  const total = async () => (await Promise.all((await readdir(dir)).map(async name => (await stat(join(dir, name))).size))).reduce((a, b) => a + b, 0);
  await journal.sweep();
  expect(await total()).toBeLessThanOrEqual(64 * limit);
  for (let i = 0; i < 4; i++) journal.write({ padding: "x".repeat(800_000) });
  await journal.flush();
  expect(await total()).toBeLessThanOrEqual(64 * limit);
  expect(await readdir(dir)).toContain(`${process.ppid}-1-49.jsonl`);
});

it("matches the histogram peak to the earlier long block, omitting ambiguous matches", () => {
  let time = 10;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => time);
  try {
    runWithPerfLabel("persistence.loadHistory", () => { time += 350; });
    time += 60;
    runWithPerfLabel("persistence.listRootSessions", () => { time += 140; });
    expect(takeBlockedLabel(0, 1000, 353)).toBe("persistence.loadHistory");
    runWithPerfLabel("a", () => { time += 150; });
    runWithPerfLabel("b", () => { time += 152; });
    expect(takeBlockedLabel(0, 1000, 151)).toBeUndefined();
    for (let i = 0; i < 3; i++) runWithPerfLabel("persistence.loadHistory", () => { time += 160; });
    expect(takeBlockedLabel(850, 1500, 160)).toBe("persistence.loadHistory");
  } finally { clock.mockRestore(); }
});

it("counts successful history batches without inspecting items or guessing failed counts", async () => {
  let time = 0;
  const write = vi.fn();
  const items = Array(1000).fill({ toJSON() { throw Error("secret"); } });
  const adapter = instrumentPersistence({
    async appendHistory(_id: string, _items: unknown[]) { time += 60; },
    async replaceHistory(id: string, _items: unknown[]) { time += 60; if (!id) throw Error("secret"); },
  }, write, () => time);
  await adapter.appendHistory("private", items);
  await adapter.replaceHistory("private", items);
  await expect(adapter.replaceHistory("", items)).rejects.toThrow("secret");
  expect(write.mock.calls.map(([r]) => r)).toEqual([
    { t: "persistence", operation: "appendHistory", durationMs: 60, rows: 1000 },
    { t: "persistence", operation: "replaceHistory", durationMs: 60, rows: 1000 },
    { t: "persistence", operation: "replaceHistory", durationMs: 60 },
  ]);
});

it("expires stale reservations for reused PIDs while protecting two active writer instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "perf-reuse-")); dirs.push(dir);
  const stale = join(dir, `${process.ppid}-1-0.jsonl`);
  await writeFile(stale, "x");
  await utimes(stale, 0, 0);
  const a = createPerfJournal(dir);
  const b = createPerfJournal(dir);
  a.write({ t: "lag", durationMs: 111 });
  await a.flush();
  expect(await readdir(dir)).not.toContain(`${process.ppid}-1-0.jsonl`);
  b.write({ t: "lag", durationMs: 222 });
  await b.flush();
  const active = await readdir(dir);
  expect(active).toHaveLength(2);
  for (let i = 0; i < 64; i++) {
    const path = join(dir, `99999999-1-${i}.jsonl`);
    await writeFile(path, "");
    await truncate(path, 1024 * 1024);
  }
  await createPerfJournal(dir).sweep();
  const files = await readdir(dir);
  expect(files).toEqual(expect.arrayContaining(active));
  expect(files).toHaveLength(64);
});
