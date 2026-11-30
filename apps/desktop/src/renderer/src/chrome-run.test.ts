import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chromeTestTimeout, runChrome } from "./chrome-run.test-utils.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A stand-in for Chrome: a shell script that logs its arguments, then runs `body` with `$n` set to the attempt number. */
function fakeChrome(body: string): { chrome: string; calls: () => string[] } {
  const directory = mkdtempSync(resolve(tmpdir(), "chrome-run-"));
  directories.push(directory);
  const chrome = resolve(directory, "chrome");
  const log = resolve(directory, "calls");
  writeFileSync(chrome, `#!/bin/sh\necho "$*" >> '${log}'\nn=$(wc -l < '${log}' | tr -d ' ')\n${body}\n`);
  chmodSync(chrome, 0o755);
  return { chrome, calls: () => readFileSync(log, "utf8").trim().split("\n") };
}

const ARGS = ["--headless", "--user-data-dir=/p/profile", "--dump-dom", "file:///x.html"];
const RESULT = '<pre id="result">{}</pre>';

describe("runChrome", () => {
  it("runs Chrome once and returns its output when it finishes in time", () => {
    const { chrome, calls } = fakeChrome(`echo '${RESULT}'`);
    const run = runChrome(chrome, ARGS, { marker: '<pre id="result">' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(RESULT);
    expect(calls()).toHaveLength(1);
  });

  it("tries again, on a fresh profile, when the first run times out", () => {
    const { chrome, calls } = fakeChrome(`[ "$n" = 1 ] && exec sleep 5\necho '${RESULT}'`);
    const run = runChrome(chrome, ARGS, { timeoutMs: 400, marker: '<pre id="result">' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(RESULT);
    const [first, second] = calls();
    expect(first).toContain("--user-data-dir=/p/profile ");
    expect(second).toContain("--user-data-dir=/p/profile-attempt2 ");
  });

  it("fails with every attempt in the message when all of them time out", () => {
    const { chrome, calls } = fakeChrome("exec sleep 5");
    expect(() => runChrome(chrome, ARGS, { timeoutMs: 300 })).toThrow(/did not finish[\s\S]*attempt 1: timed out[\s\S]*attempt 2: timed out/);
    expect(calls()).toHaveLength(2);
  });

  it("tries again when Chrome is killed by a signal, as when it crashes on start", () => {
    const { chrome, calls } = fakeChrome(`[ "$n" = 1 ] && kill -SEGV $$\necho '${RESULT}'`);
    const run = runChrome(chrome, ARGS, { marker: '<pre id="result">' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(RESULT);
    expect(calls()).toHaveLength(2);
  });

  it("names the signal when every attempt is killed", () => {
    const { chrome } = fakeChrome("kill -SEGV $$");
    expect(() => runChrome(chrome, ARGS)).toThrow(/attempt 1: killed by SIGSEGV[\s\S]*attempt 2: killed by SIGSEGV/);
  });

  it("fails with the reason when Chrome cannot be started at all", () => {
    expect(() => runChrome("/nonexistent/chrome", ARGS)).toThrow(/ENOENT/);
  });

  it("fails on a run that times out but exits 0, instead of passing it", () => {
    // Chrome handles the SIGTERM that ends a timed-out run and exits 0, so `status` alone cannot tell it from a finished run.
    const { chrome } = fakeChrome(`trap 'exit 0' TERM\nsleep 5 &\nwait`);
    expect(() => runChrome(chrome, ARGS, { timeoutMs: 300, attempts: 1 })).toThrow(/did not finish[\s\S]*timed out/);
  });

  it("does not retry a run that exits without the marker, and shows what it printed", () => {
    const { chrome, calls } = fakeChrome(`echo '<html>no result here</html>'\necho 'gpu noise' >&2`);
    expect(() => runChrome(chrome, ARGS, { marker: '<pre id="result">' })).toThrow(/no result here[\s\S]*gpu noise|gpu noise[\s\S]*no result here/);
    expect(calls()).toHaveLength(1);
  });

  it("returns a failing exit as it is, without retrying", () => {
    const { chrome, calls } = fakeChrome("echo oops >&2\nexit 3");
    const run = runChrome(chrome, ARGS);
    expect(run.status).toBe(3);
    expect(run.stderr).toContain("oops");
    expect(calls()).toHaveLength(1);
  });

  it("keeps the whole DOM of a page whose CSS makes it larger than spawnSync's default 1 MiB buffer", () => {
    // The result sits at the end of the dump, after the page's stylesheets.
    const { chrome } = fakeChrome(`head -c 3000000 /dev/zero | tr '\\0' 'x'\necho '${RESULT}'`);
    const run = runChrome(chrome, ARGS, { marker: '<pre id="result">' });
    expect(run.stdout.length).toBeGreaterThan(3_000_000);
    expect(run.stdout).toContain(RESULT);
  });

  it("gives a test room for every attempt of every run", () => {
    expect(chromeTestTimeout()).toBeGreaterThan(2 * 30_000);
    expect(chromeTestTimeout(3)).toBeGreaterThan(3 * 2 * 30_000);
  });
});
