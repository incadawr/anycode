import { crc32 } from "node:zlib";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { exportPerformanceDiagnostics } from "./perf-export.js";
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
// These archives contain stored entries with no extra fields or comments.
function readZip(zip: Buffer) {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  let offset = zip.readUInt32LE(end + 16);
  const entries = new Map<string, string>();
  while (offset < end) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const length = zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", offset + 46, offset + 46 + length);
    const local = zip.readUInt32LE(offset + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + length;
    const data = zip.subarray(start, start + zip.readUInt32LE(offset + 24));
    const crc = crc32(data);
    expect(zip.readUInt32LE(local + 14)).toBe(crc);
    expect(zip.readUInt32LE(offset + 16)).toBe(crc);
    entries.set(name, data.toString());
    offset += 46 + length;
  }
  expect(entries.size).toBe(zip.readUInt16LE(end + 10));
  return entries;
}

it("exports a valid stored ZIP with only filtered logs and performance fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "perf-export-")); dirs.push(dir);
  const perfDir = join(dir, "perf"); const logDir = join(dir, "logs");
  await mkdir(perfDir); await mkdir(logDir);
  await writeFile(join(perfDir, "1-1-0.jsonl"), JSON.stringify({ v: 1, ts: Date.now(), t: "persistence", operation: "loadHistory", durationMs: 99, rows: 2, version: "1.2.3-sk-private-token", prompt: "private-session-content" }) + "\n" + JSON.stringify({ v: 1, ts: Date.now(), t: "persistence", operation: "secretprompt", label: "persistence.secretprompt", durationMs: 99 }) + "\n");
  await writeFile(join(logDir, "anycode.log"), [
    "2026-01-01T00:00:00.000Z [main log] [main] private-session-content token=secret",
    "2026-01-01T00:00:00.000Z [main log] private-session-content",
    "2026-01-01T00:00:00.000Z [host stdout] [host] started. workspace=/private-session-content",
  ].join("\n"));
  await writeFile(join(perfDir, "1-1-0.jsonl"), [
    await readFile(join(perfDir, "1-1-0.jsonl"), "utf8"),
    ...["lag", "environment"].map(t => JSON.stringify({ v: 1, ts: Date.now(), t, version: "1.2.3-sk-private-token" })),
    JSON.stringify({ v: 1, ts: Date.now(), t: "environment", version: "1.2.3-beta.4" }),
  ].join("\n"));
  const path = join(dir, "bundle.zip");
  await exportPerformanceDiagnostics({ perfDir, logDir, path, snapshot: { mainRss: 100, version: "1.2.3-sk-private-token" } });
  const zip = await readFile(path);
  const entries = readZip(zip);
  expect([...entries.keys()]).toEqual(["perf/1-1-0.jsonl", "anycode.log", "anycode.log.1", "environment.json"]);
  expect(entries.get("perf/1-1-0.jsonl")).toContain('"operation":"loadHistory"');
  expect(entries.get("anycode.log")).toContain("1 lines omitted");
  expect(entries.get("anycode.log")).toContain("[host] started");
  expect(zip.toString()).not.toContain("private-session-content");
  expect(zip.toString()).not.toContain("secret");
  expect(entries.get("perf/1-1-0.jsonl")).toContain("1.2.3-beta.4");
  expect([...entries.values()].join("")).not.toContain("sk-private-token");
});

it("services timers while streaming a bounded archive with independently verified CRCs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "perf-stream-")); dirs.push(dir);
  const line = JSON.stringify({ v: 1, t: "lag", ts: Date.now(), durationMs: 111 }) + "\n";
  await Promise.all(Array.from({ length: 20 }, (_, i) => writeFile(join(dir, `1-1-${i}.jsonl`), line.repeat(16000))));
  const path = join(dir, "bundle.zip");
  let previous = performance.now(), worst = 0, ticks = 0;
  const tick = () => {
    const now = performance.now();
    worst = Math.max(worst, now - previous);
    previous = now;
    ticks++;
  };
  const timer = setInterval(tick, 5);
  try { await exportPerformanceDiagnostics({ perfDir: dir, logDir: dir, path, snapshot: {} }); }
  finally { clearInterval(timer); tick(); }
  expect(ticks).toBeGreaterThan(5);
  expect(worst).toBeLessThan(250);
  const entries = readZip(await readFile(path));
  let count = 0;
  for (const [name, text] of entries) if (name.startsWith("perf/")) count += text.split("\n").length - 1;
  expect(count).toBe(250_000);
}, 30000);

it("retains sanitized host categories from both real log files without dynamic details", async () => {
  const { createDiagnosticLog } = await import("./diagnostic-log.js");
  const { rename } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "perf-log-")); dirs.push(dir);
  const log = createDiagnosticLog(dir);
  for (const source of ["host stdout", "host stderr"]) {
    const stream = log.stream(source);
    stream(Buffer.from("[host] started. workspace=/private\n[host] initialized. workspace=/private\nError: private\n[host] UI port wired.\n[host] started private\n"));
    stream.end();
    await log.flush();
    if (source === "host stdout") await rename(join(dir, "anycode.log"), join(dir, "anycode.log.1"));
  }
  const path = join(dir, "bundle.zip");
  await exportPerformanceDiagnostics({ perfDir: dir, logDir: dir, path, snapshot: {} });
  const archive = await readFile(path, "latin1");
  for (const source of ["host stdout", "host stderr"]) {
    for (const category of ["started", "initialized", "Error (details suppressed)", "UI port wired."]) {
      expect(archive).toContain(`[${source}] [host] ${category}\n`);
    }
  }
  expect(archive).not.toContain("private");
});

it.each(["segments", "bytes", "records"])("keeps fresh events and reports the %s limit with valid CRCs", async limit => {
  const { readdir, utimes } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "perf-limit-")); dirs.push(dir);
  const ts = Date.now();
  const line = JSON.stringify({ v: 1, t: "lag", ts, durationMs: 111 }) + "\n";
  const marker = JSON.stringify({ v: 1, t: "closeTab", ts, totalMs: 456789 }) + "\n";
  const count = limit === "segments" ? 1025 : limit === "bytes" ? 65 : 16;
  const rows = limit === "records" ? 16000 : 1;
  const content = limit === "bytes" ? line.padEnd(1024 * 1024, " ") : line.repeat(rows);
  for (let i = 0; i < count; i++) await writeFile(join(dir, `1-1-${i}.jsonl`), content);
  const names = await readdir(dir);
  // Put the freshest event last in directory order. For the row cap, check
  // the tail of the partially included segment too.
  for (const [i, name] of names.entries()) {
    const file = join(dir, name);
    if (i === count - 1 || limit === "records") {
      const updated = line.repeat(rows - 1) + marker;
      await writeFile(file, limit === "bytes" ? updated.padEnd(1024 * 1024, " ") : updated);
    }
    const time = new Date(ts - (count - i) * 1000);
    await utimes(file, time, time);
  }
  const path = join(dir, "bundle.zip");
  await exportPerformanceDiagnostics({ perfDir: dir, logDir: dir, path, snapshot: {} });
  const entries = readZip(await readFile(path));
  const parts = [...entries].filter(([name]) => name.startsWith("perf/"));
  expect(parts).toHaveLength(limit === "records" ? 16 : count - 1);
  expect(parts.filter(([, text]) => text.includes('"totalMs":456789'))).toHaveLength(limit === "records" ? 16 : 1);
  expect(JSON.parse(entries.get("environment.json")!).journalLimit).toBe(limit);
}, 30000);
