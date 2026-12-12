import { expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { telemetryProfile } from "./perf-profile.js";
import { createPerfJournal } from "./perf-journal.js";
import { exportPerformanceDiagnostics } from "./perf-export.js";

it("uses userData alone for logs and export destination while retaining the profile home", () => {
  const home = join(tmpdir(), "home");
  const data = join(tmpdir(), "user-data");
  expect(telemetryProfile(home, null, data)).toEqual({
    home, perfDir: join(home, ".anycode", "perf"), telemetryDir: undefined,
    logDir: join(data, "logs"), exportRoot: data,
  });
});

it("isolates both journals, cleanup and automatic exports with a profile home", async () => {
  const home = await mkdtemp(join(tmpdir(), "perf-home-"));
  try {
    const real = join(home, ".anycode", "perf");
    await mkdir(real, { recursive: true });
    const old = join(real, "1-1-0.jsonl");
    await writeFile(old, "old");
    await utimes(old, 0, 0);
    await writeFile(join(real, "1-1-1.jsonl"), JSON.stringify({ v: 1, t: "lag", ts: Date.now(), durationMs: 456789 }));
    const data = join(home, "temporary");
    const profile = telemetryProfile(home, data, null);
    expect(profile.telemetryDir).toBe(join(data, ".anycode", "telemetry"));
    expect(profile.logDir).toBe(join(data, "logs"));
    expect(telemetryProfile(home, data, join(data, "user-data"), undefined, true)).toMatchObject({
      telemetryDir: join(data, "telemetry"), exportRoot: data,
    });
    expect(telemetryProfile(home, null, null, data).perfDir).toBeUndefined();
    const journal = createPerfJournal(profile.perfDir!);
    journal.write({ t: "lag", durationMs: 123456 });
    await journal.flush();
    await journal.sweep();
    const path = join(profile.exportRoot!, "bundle.zip");
    await exportPerformanceDiagnostics({ perfDir: profile.perfDir!, logDir: data, path, snapshot: {} });
    const zip = await readFile(path, "latin1");
    expect(zip).toContain("123456");
    expect(zip).not.toContain("456789");
    expect(await readFile(old, "utf8")).toBe("old");
  } finally { await rm(home, { recursive: true, force: true }); }
});
