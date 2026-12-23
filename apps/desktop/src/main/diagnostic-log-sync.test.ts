import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDiagnosticLog } from "./diagnostic-log.js";

// The async queue's first step never completes, as during a stall.
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: vi.fn((path: string, options: unknown) => path.endsWith("stuck-logs") ? new Promise(() => {}) : actual.mkdir(path, options as never)) };
});

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root() { const path = await mkdtemp(join(tmpdir(), "diagnostic-sync-")); roots.push(path); return path; }

it("writes synchronously, redacted and private, while the async queue is stuck", async () => {
  const directory = join(await root(), "stuck-logs");
  const log = createDiagnosticLog(directory);
  log.write("main", "queued and lost");
  log.writeSync("[fs-watchdog] stall token=sentinel");
  const text = readFileSync(join(directory, "anycode.log"), "utf8");
  expect(text).toContain("[main] [fs-watchdog] stall token=");
  expect(text).not.toContain("sentinel");
  expect(text).not.toContain("queued and lost");
  if (process.platform !== "win32") expect(statSync(join(directory, "anycode.log")).mode & 0o777).toBe(0o600);
});

it("swallows a write error", async () => {
  const blocked = join(await root(), "a-file");
  await writeFile(blocked, "");
  expect(() => createDiagnosticLog(blocked).writeSync("line")).not.toThrow();
});
