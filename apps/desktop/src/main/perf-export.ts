import { SqlitePersistenceAdapter } from "@anycode/core/persistence";
import { crc32 } from "node:zlib";
import { setImmediate } from "node:timers/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { lstat, open, opendir, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { redactDiagnostic, safeHostLine } from "./diagnostic-log.js";

/** Never retain arbitrary log bodies: even a recognized prefix can contain a prompt. */
export async function filterPerformanceLog(input: string): Promise<string> {
  const kept: string[] = [];
  let omitted = 0;
  let scanned = 0;
  for (const [line] of input.matchAll(/[^\r\n]+/g)) {
    if (++scanned % 128 === 0) await setImmediate();
    if (!line) continue;
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) \[(main (?:log|info|warn|error|debug)|host (?:stdout|stderr))\] (.*)$/.exec(line);
    if (!match) { omitted++; continue; }
    const [, timestamp, source, body] = match;
    if (source!.startsWith("host ")) {
      const safe = safeHostLine(body!);
      if (safe === undefined) { omitted++; continue; }
      kept.push(redactDiagnostic(`${timestamp} [${source}] ${safe}`));
    } else {
      const category = /^\[(main|automation|telemetry-retention|plugins|updater)\]/.exec(body!);
      if (!category) { omitted++; continue; }
      kept.push(redactDiagnostic(`${timestamp} [${source}] [${category[1]}] (details omitted)`));
    }
  }
  kept.push(`${omitted} lines omitted`);
  return kept.join("\n") + "\n";
}

const numericFields = new Map<string, string[]>([
  ["lag", ["durationMs"]],
  ["ipc", ["durationMs"]],
  ["persistence", ["durationMs", "rows"]],
  ["hostStartup", ["resume", "hostStartedMs", "portDeliveredMs", "hostReadyMs", "totalMs"]],
  ["closeTab", ["drainChildrenMs", "shutdownTabHostMs", "settleManagedWorktreeMs", "onTabClosedMs", "totalMs"]],
  ["environment", ["dbBytes", "walBytes", "tabs", "children", "hosts", "mainRss"]],
  ["hostEnvironment", ["rss"]],
]);
function environmentFields(source: Record<string, unknown>) {
  const safe: Record<string, string | number> = {};
  for (const key of numericFields.get("environment")!) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) safe[key] = value;
  }
  if (typeof source.version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc)\.\d{1,6})?$/.test(source.version)) safe.version = source.version;
  return safe;
}
const persistenceMethods = new Set(Object.getOwnPropertyNames(SqlitePersistenceAdapter.prototype));
const closeLabels = new Set(["closeTab.drainChildren", "closeTab.shutdownTabHost", "closeTab.settleManagedWorktree", "closeTab.onTabClosed"]);
export function filterPerfJournal(input: string, since: number, channels: ReadonlySet<string> = new Set()): string {
  const output: string[] = [];
  for (const line of input.split("\n")) {
    try {
      const record: unknown = JSON.parse(line);
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      const source = record as Record<string, unknown>;
      if (source.v !== 1 || typeof source.ts !== "number" || source.ts < since || typeof source.t !== "string" || !numericFields.has(source.t) || !Number.isFinite(source.ts)) continue;
      const safe: Record<string, string | number> = { v: 1, ts: source.ts, t: source.t };
      if (source.t === "environment") Object.assign(safe, environmentFields(source));
      for (const [key, value] of Object.entries(source)) {
        if (numericFields.get(source.t)!.includes(key) && typeof value === "number" && Number.isFinite(value)) safe[key] = value;
        if (typeof value !== "string") continue;
        if (key === "outcome" && ((source.t === "closeTab" && ["ok", "error"].includes(value)) ||
          (source.t === "hostStartup" && ["ready", "exit", "closed", "replaced", "fork_failed"].includes(value)))) safe[key] = value;
        if (source.t === "persistence" && key === "operation" && persistenceMethods.has(value)) safe[key] = value;
        if (source.t === "ipc" && key === "channel" && channels.has(value)) safe[key] = value;
        if (["lag", "persistence", "hostEnvironment"].includes(source.t) && key === "process" && (value === "main" || value === "host")) safe[key] = value;
        if (source.t === "lag" && key === "label" && (closeLabels.has(value) || (value.startsWith("persistence.") && persistenceMethods.has(value.slice(12))) || (value.startsWith("ipc.") && channels.has(value.slice(4))))) safe[key] = value;
      }
      output.push(JSON.stringify(safe));
    } catch { /* malformed lines are omitted */ }
  }
  return output.length ? output.join("\n") + "\n" : "";
}

type Entry = { name: string; data: Buffer };
const MiB = 1024 * 1024;

// Backpressure keeps only one filtered segment and the small central directory in memory.
async function* zip(entries: AsyncIterable<Entry>) {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  for await (const { name, data } of entries) {
    count++;
    const filename = Buffer.from(name);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x21, 12); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(0x21, 14);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(data.length, 20); directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(filename.length, 28); directory.writeUInt32LE(offset, 42);
    yield header; yield filename; yield data;
    central.push(directory, filename);
    offset += header.length + filename.length + data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  yield* central;
  yield end;
}

type ExportOptions = { perfDir: string; logDir: string; path: string; snapshot: Record<string, number | string>; channels?: ReadonlySet<string>; now?: number; days?: number };

// Bound reads even if the active journal grows after stat.
async function readSegment(path: string, remaining: number, since = 0) {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.mtimeMs < since || info.size > Math.min(remaining, 2 * MiB)) return;
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return;
  try {
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return data.subarray(0, offset);
  } finally { await file.close(); }
}

async function* entries(opts: ExportOptions): AsyncGenerator<Entry> {
  const since = (opts.now ?? Date.now()) - (opts.days ?? 7) * 86400_000;
  let remaining = 64 * MiB;
  let records = 250_000;
  let segments = 0;
  let journalLimit: "bytes" | "segments" | "records" | undefined;
  const candidates = [];
  const dir = await opendir(opts.perfDir).catch(() => undefined);
  if (dir) for await (const { name } of dir) {
    if (!/^\d+-\d+-\d+\.jsonl$/.test(name)) continue;
    const path = join(opts.perfDir, name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile() && info.mtimeMs >= since && info.size <= 2 * MiB) {
      candidates.push({ name, path, mtime: info.mtimeMs, size: info.size });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const { name, path, size } of candidates) {
    if (segments >= 1024) { journalLimit = "segments"; break; }
    if (!records) { journalLimit = "records"; break; }
    if (size > remaining) { journalLimit = "bytes"; break; }
    const input = await readSegment(path, remaining, since);
    if (!input) continue;
    remaining -= input.length;
    segments++;
    let lines = input.toString().split("\n").filter(line => line.length && line.length <= 8192);
    if (lines.length > records) {
      lines = lines.slice(-records);
      journalLimit = "records";
    }
    const parts: string[] = [];
    // Yield to IPC and timers between small batches, including malformed input.
    for (let i = 0; i < lines.length && records; ) {
      const size = Math.min(128, records, lines.length - i);
      const batch = lines.slice(i, i + size);
      records -= batch.length;
      if (batch.length) parts.push(filterPerfJournal(batch.join("\n"), since, opts.channels));
      i += size;
      await setImmediate();
    }
    const data = Buffer.from(parts.join(""));
    if (data.length) yield { name: `perf/${name}`, data };
  }
  for (const name of ["anycode.log", "anycode.log.1"]) {
    const input = await readSegment(join(opts.logDir, name), 2 * MiB);
    yield { name, data: Buffer.from(await filterPerformanceLog(input?.toString() ?? "")) };
  }
  yield { name: "environment.json", data: Buffer.from(JSON.stringify({ t: "environment", ...environmentFields(opts.snapshot), journalLimit }, null, 2)) };
}

export async function exportPerformanceDiagnostics(opts: ExportOptions): Promise<string> {
  const temporary = opts.path + "." + randomUUID();
  try {
    await pipeline(zip(entries(opts)), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
    await rename(temporary, opts.path);
    return opts.path;
  } finally { await unlink(temporary).catch(() => {}); }
}
