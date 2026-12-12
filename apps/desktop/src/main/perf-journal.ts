import { randomBytes } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { appendFile, lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

const segmentSize = 1024 * 1024;
const budget = 64 * segmentSize;
// Environment records renew the lease every ten minutes. A sleeping writer
// must re-enter admission before appending after the lease has expired.
const leaseMs = 30 * 60_000;

function live(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Serialize only admission and cleanup. Regular appends use the reserved space. */
async function withBudgetLock(directory: string, action: () => Promise<void>) {
  const lock = join(directory, ".rotation-lock");
  for (let attempt = 0; attempt < 40; attempt++) {
    try { await mkdir(lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 60_000) await rmdir(lock).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 10));
      continue;
    }
    try { await action(); } finally { await rmdir(lock); }
    return;
  }
}

/** Reserve one segment per recently active writer, including concurrent instances in a process. */
export function createPerfJournal(directory: string, signal?: AbortSignal) {
  const prefix = `${process.pid}-${Date.now()}${randomBytes(8).readBigUInt64BE()}`;
  let renewed = 0;
  let bytes = 0;
  let sequence = 0;
  let pending = 0;
  let tail = Promise.resolve();
  async function trim(now: number, reserve: number) {
    const files = [];
    const latest = new Map<string, number>();
    for (const name of await readdir(directory)) {
      const match = /^(\d+)-(\d+)-(\d+)\.jsonl$/.exec(name);
      if (!match) continue;
      const path = join(directory, name);
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const pid = Number(match[1]);
      const writer = `${pid}-${match[2]}`;
      const seq = Number(match[3]);
      latest.set(writer, Math.max(seq, latest.get(writer) ?? -1));
      files.push({ path, pid, writer, seq, mtime: info.mtimeMs, size: info.size });
    }
    let total = reserve;
    const closed = [];
    for (const file of files) {
      if (latest.get(file.writer) === file.seq && !(reserve && file.writer === prefix) &&
          now - file.mtime < leaseMs && live(file.pid)) {
        total += Math.max(file.size, segmentSize);
      } else {
        total += file.size;
        closed.push(file);
      }
    }
    for (const file of closed.sort((a, b) => a.mtime - b.mtime)) {
      if (signal?.aborted) return false;
      if (now - file.mtime > 14 * 86400_000 || total > budget) {
        await unlink(file.path);
        total -= file.size;
      }
    }
    return total <= budget;
  }
  const write = (record: Record<string, string | number>) => {
    if (pending >= 256 || signal?.aborted) return;
    const line = JSON.stringify({ v: 1, ts: Date.now(), ...record }) + "\n";
    const size = Buffer.byteLength(line);
    if (size > segmentSize) return;
    pending++;
    tail = tail.then(async () => {
      if (signal?.aborted) return;
      if (bytes && (bytes + size > segmentSize || Date.now() - renewed >= leaseMs)) { sequence++; bytes = 0; }
      const path = join(directory, `${prefix}-${sequence}.jsonl`);
      if (!bytes) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await withBudgetLock(directory, async () => {
          if (!await trim(Date.now(), segmentSize) || signal?.aborted) return;
          await appendFile(path, line, { flag: "wx", mode: 0o600 });
          bytes = size;
          renewed = Date.now();
        });
      } else {
        await appendFile(path, line, { mode: 0o600 });
        bytes += size;
        renewed = Date.now();
      }
    }).catch(() => {}).finally(() => { pending--; });
  };
  function sweep(now = Date.now()) {
    tail = tail.then(async () => {
      if (!signal?.aborted) await withBudgetLock(directory, async () => { await trim(now, 0); });
    }).catch(() => {});
    return tail;
  }
  return { write, sweep, flush: () => tail };
}

const blocks: { label: string; start: number; ended: number }[] = [];
/** Record synchronous work only. Prefer inner calls over their enclosing stage. */
export function runWithPerfLabel<T>(label: string, operation: () => T): T {
  const start = performance.now();
  try { return operation(); }
  finally {
    const ended = performance.now();
    const previous = blocks.at(-1);
    if (ended - start > 100 && (!previous || previous.start < start)) {
      if (blocks.length === 32) blocks.shift();
      blocks.push({ label, start, ended });
    }
  }
}

export function takeBlockedLabel(since = performance.now() - 2000, until = performance.now(), measured?: number): string | undefined {
  // Histogram resolution is 20 ms. Only competing labels make a match ambiguous.
  const matches = blocks.splice(0).filter(block => block.start >= since && block.ended <= until &&
    (measured === undefined || Math.abs(block.ended - block.start - measured) <= 25));
  return matches.every(block => block.label === matches[0]?.label) ? matches[0]?.label : undefined;
}

/** Sample event-loop stalls; the label is supplied by the active synchronous operation. */
export function startLagMonitor(write: (record: Record<string, string | number>) => void, label: (since: number, until: number, measured: number) => string | undefined = takeBlockedLabel, now: () => number = () => performance.now()) {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let last = now();
  const timer = setInterval(() => {
    const sampledAt = now();
    const delay = sampledAt - last - 1000;
    const measured = Math.max(delay, histogram.max / 1e6 - 20);
    const operation = label(last, sampledAt, measured);
    last = sampledAt;
    if (measured > 100) write({ t: "lag", durationMs: Math.round(measured), ...(operation ? { label: operation } : {}) });
    histogram.reset();
  }, 1000);
  timer.unref();
  return () => { clearInterval(timer); histogram.disable(); };
}

/** Time adapter calls without recording arguments, SQL, errors or returned contents. */
export function instrumentPersistence<T extends object>(target: T, write: (record: Record<string, string | number>) => void, now: () => number = () => performance.now(), signal?: AbortSignal): T {
  const wrappers = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string") return value;
      if (wrappers.has(property)) return wrappers.get(property);
      const wrapped = (...args: unknown[]) => {
        if (signal?.aborted) return Reflect.apply(value, object, args);
        const start = now();
        const batch = (property === "appendHistory" || property === "replaceHistory") && Array.isArray(args[1])
          ? args[1].length : undefined;
        const finish = (result?: unknown, failed = false) => {
          const durationMs = now() - start;
          if (durationMs <= 50) return;
          const rows = failed ? undefined : batch ?? (Array.isArray(result) ? result.length : undefined);
          write({ t: "persistence", operation: property, durationMs: Math.round(durationMs),
            ...(rows === undefined ? {} : { rows }) });
        };
        try {
          const result: unknown = runWithPerfLabel(`persistence.${property}`, () => Reflect.apply(value, object, args));
          if (result instanceof Promise) return result.then(value => { finish(value); return value; }, error => { finish(undefined, true); throw error; });
          finish(result);
          return result;
        } catch (error) { finish(undefined, true); throw error; }
      };
      wrappers.set(property, wrapped);
      return wrapped;
    },
  });
}

/** Main decides once before creating any timers. Hosts receive only the approved path. */
export function startPerformance(directory: string | undefined, role: "main" | "host", readConfig?: () => string, env: NodeJS.ProcessEnv = process.env) {
  if (!directory || /^(off|false|0)$/i.test(env.ANYCODE_TELEMETRY ?? "")) return;
  if (readConfig) {
    try {
      if (JSON.parse(readConfig())?.telemetry?.enabled === false) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  }
  const controller = new AbortController();
  const { signal } = controller;
  const journal = createPerfJournal(directory, signal);
  const write = (record: Record<string, string | number>) => {
    if (!signal.aborted) journal.write(role === "host" ? { ...record, process: role } : record);
  };
  const stopLag = startLagMonitor(write);
  function schedule(callback: () => void, interval: number) {
    if (signal.aborted) return;
    callback();
    const timer = setInterval(callback, interval);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer));
  }
  if (role === "main") schedule(() => { void journal.sweep(); }, 86400_000);
  else schedule(() => write({ t: "hostEnvironment", rss: process.memoryUsage.rss() }), 600_000);
  return {
    write, schedule, flush: journal.flush,
    wrap<T extends object>(target: T) { return instrumentPersistence(target, write, undefined, signal); },
    stop() { controller.abort(); stopLag(); },
  };
}
