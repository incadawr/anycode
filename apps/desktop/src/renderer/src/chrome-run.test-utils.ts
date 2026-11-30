import { spawnSync, type SpawnSyncReturns } from "node:child_process";

/** How long one Chrome run may take. A cold start on a loaded CI runner can take most of it. */
const ATTEMPT_MS = 30_000;
const ATTEMPTS = 2;
/** `spawnSync` ends a child whose output passes 1 MiB by default, and a dumped page carries its stylesheets: one layout fixture is already past it. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Room around the runs in a test: temp files, the fixture, the assertions. */
const TEST_OVERHEAD_MS = 15_000;

/** The vitest timeout for a test that makes `runs` Chrome runs, each of which may use every attempt. */
export function chromeTestTimeout(runs = 1): number {
  return runs * ATTEMPTS * ATTEMPT_MS + TEST_OVERHEAD_MS;
}

export interface ChromeRunOptions {
  /** Text the dumped DOM must contain once Chrome exits cleanly, such as `<pre id="result">`. */
  readonly marker?: string;
  readonly timeoutMs?: number;
  readonly attempts?: number;
}

const tail = (text: string, length = 500): string => (text.length > length ? `…${text.slice(-length)}` : text);

/** Each attempt gets its own profile: a run that was killed may leave its profile locked or half written. */
function argsForAttempt(args: readonly string[], attempt: number): string[] {
  return attempt === 1 ? [...args] : args.map(arg => (arg.startsWith("--user-data-dir=") ? `${arg}-attempt${attempt}` : arg));
}

/**
 * Runs `chrome --dump-dom …` for a layout test and returns what `spawnSync` returned.
 *
 * A run that exceeds its time is ended with SIGTERM, which Chrome may answer by exiting 0, so `status` alone cannot tell a timed-out
 * run from a finished one; this checks `error` too. A run that did not finish by itself, because it timed out or was killed by a
 * signal (Chrome can crash on start when many start at once), is tried again, once, on a fresh profile: that says something about
 * the runner, not the page. When every attempt fails that way, or Chrome exits cleanly without printing the `marker`, this throws
 * with what each attempt did and what Chrome printed. A clean exit without the marker is not retried: that is a finding about the
 * page. A failing exit code is returned for the caller's own check.
 */
export function runChrome(chrome: string, args: readonly string[], options: ChromeRunOptions = {}): SpawnSyncReturns<string> {
  const { marker, timeoutMs = ATTEMPT_MS, attempts = ATTEMPTS } = options;
  const history: string[] = [];
  let run: SpawnSyncReturns<string> | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const started = Date.now();
    run = spawnSync(chrome, argsForAttempt(args, attempt), { encoding: "utf8", timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES });
    const took = `${Date.now() - started} ms`;
    const code = run.error !== undefined && "code" in run.error ? run.error.code : undefined;
    if (run.error !== undefined && code !== "ETIMEDOUT") {
      throw new Error(`Chrome could not be run: ${run.error.message} (stdout ${run.stdout?.length ?? 0} chars, stderr ${run.stderr?.length ?? 0} chars)`);
    }
    const timedOut = code === "ETIMEDOUT";
    const killed = !timedOut && run.status === null && run.signal !== null;
    history.push(`attempt ${attempt}: ${timedOut ? "timed out" : killed ? `killed by ${run.signal}` : `status ${run.status}`} after ${took}`);
    if (!timedOut && !killed) {
      break;
    }
    if (attempt === attempts) {
      throw new Error(`Chrome did not finish on any attempt (limit ${timeoutMs} ms each):\n${history.join("\n")}\nstderr: ${tail(run.stderr ?? "")}\nstdout: ${tail(run.stdout ?? "")}`);
    }
  }
  if (run === undefined) {
    throw new Error("runChrome needs at least one attempt");
  }
  if (run.status === 0 && marker !== undefined && !run.stdout.includes(marker)) {
    throw new Error(`Chrome exited 0 without ${marker} in its output:\n${history.join("\n")}\nstderr: ${tail(run.stderr)}\nstdout: ${tail(run.stdout)}`);
  }
  return run;
}
