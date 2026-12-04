/**
 * ripgrep-backed Grep implementation. `resolveRgPath` lazily imports
 * `@vscode/ripgrep` (a standalone-binary, non-ABI dependency — no
 * electron-rebuild) and memoizes the result for the process lifetime;
 * import failure caches `undefined` so every subsequent call short-circuits
 * to the JS fallback in tools/grep.ts without re-attempting the import.
 *
 * Spawning goes through `ExecutionPort.runBinary` (argv, no shell) — the
 * regex pattern and path are attacker-influenced-adjacent (model-proposed
 * tool input), so a shell string would be a quoting/injection surface.
 *
 * Always requests `--json` regardless of output_mode (rather than rg's own
 * `-l`/`--count` text formats): one NDJSON parser covers all three
 * GrepOutput shapes, matches the JS backend's "lines matched, not raw
 * occurrences" counting semantics exactly, and is what the fixture-based
 * unit tests below exercise.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../types/config.js";
import type { ToolContext } from "../types/tools.js";
import type { GrepInput, GrepMatch, GrepOutput } from "./schemas.js";

export type RgImporter = () => Promise<{ rgPath: string }>;

const defaultImporter: RgImporter = () => import("@vscode/ripgrep");

let rgPathCache: Promise<string | undefined> | undefined;

/** rg binary name plus the platform package that ships it (`@vscode/ripgrep` >= 1.18 layout). */
const RG_BINARY_NAME = process.platform === "win32" ? "rg.exe" : "rg";
const RG_PLATFORM_PACKAGE = `@vscode/ripgrep-${process.platform}-${process.arch}`;
const RG_PLATFORM_BIN = `${RG_PLATFORM_PACKAGE}/bin/${RG_BINARY_NAME}`;
const MAX_ANCESTOR_WALK = 8;

/** Marker of the on-disk tree electron-builder unpacks exec'd binaries into. */
const UNPACKED_MARKER = "app.asar.unpacked";

/**
 * `app.asar` cannot be exec'd; electron-builder unpacks the binary next to it
 * as `app.asar.unpacked`. The rewrite is IDEMPOTENT: the wrapper's own
 * `rgPath` may already point into the unpacked tree (it resolves the platform
 * package either from the asar URL or from the unpacked one), and rewriting
 * that again yields `app.asar.unpacked.unpacked`, which does not exist —
 * `spawn` then fails with ENOENT and every Grep silently degrades to the JS
 * walker. An already-unpacked path comes out byte-identical.
 */
function unpacked(path: string): string {
  if (path.includes(UNPACKED_MARKER)) return path;
  return path.replace(/\bapp\.asar\b/, UNPACKED_MARKER);
}

/**
 * Both shapes a resolved rg path can have: the unpacked rewrite first (the
 * only one that is executable inside a packaged app), then the path verbatim.
 * A path that needs no rewrite yields a single entry, so it is probed once.
 */
function pathVariants(path: string): string[] {
  const rewritten = unpacked(path);
  return rewritten === path ? [path] : [rewritten, path];
}

/** This module's own directory — the host bundle's dir inside a packaged app. */
function moduleDir(): string | undefined {
  try {
    const url = import.meta.url;
    if (typeof url === "string" && url.startsWith("file:")) return dirname(fileURLToPath(url));
  } catch {
    // not an ESM context (a CJS bundle shims import.meta away)
  }
  return undefined;
}

/**
 * `<Resources>` of the `app.asar` this module was loaded from; undefined
 * outside an asar bundle. Independent of `process.resourcesPath`, which is not
 * verified for utility processes (same reasoning as
 * apps/desktop/src/host/anycode-setup-docs.ts).
 */
function asarHostingResourcesDir(dir: string): string | undefined {
  let current = resolve(dir);
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth += 1) {
    if (basename(current) === "app.asar") return dirname(current);
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * rg candidates that do not depend on the wrapper's own resolution.
 *
 * A second chance, not a verdict on the wrapper: the wrapper
 * (`@vscode/ripgrep`, ESM) resolves the platform package itself, and the
 * macOS packaged build unpacks BOTH the wrapper and the platform package to
 * `app.asar.unpacked`. Depending on whether its module URL is the asar path
 * or the unpacked one, `rgPath` can therefore come back in either shape — and
 * if neither shape exists on disk (broken/partial asar layout), or the
 * wrapper cannot be imported at all, these candidates give the tier another
 * way in. Every candidate goes through the same existence probe as the
 * wrapper's own path; none can win over a path that exists.
 *
 * Locations: the platform package resolvable from this module (pnpm/npm
 * hoisting) and from the wrapper's own entry, plus the two
 * `<Resources>/app.asar[.unpacked]/node_modules/...` shapes of a packaged
 * Electron app. (`process.resourcesPath` is not verified for utility
 * processes, hence the asar-ancestor walk as the second root.)
 */
function directCandidates(): string[] {
  const out: string[] = [];
  try {
    out.push(createRequire(import.meta.url).resolve(RG_PLATFORM_BIN));
  } catch {
    // not resolvable from this module
  }
  try {
    // The wrapper's own location — where pnpm/npm link its platform package.
    const wrapperEntry = createRequire(import.meta.url).resolve("@vscode/ripgrep");
    out.push(createRequire(wrapperEntry).resolve(RG_PLATFORM_BIN));
  } catch {
    // wrapper itself not resolvable from this module
  }
  const dir = moduleDir();
  const roots = [
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    dir === undefined ? undefined : asarHostingResourcesDir(dir),
  ];
  for (const root of roots) {
    if (root === undefined || root === "") continue;
    out.push(join(root, "app.asar.unpacked", "node_modules", RG_PLATFORM_PACKAGE, "bin", RG_BINARY_NAME));
    out.push(join(root, "app.asar", "node_modules", RG_PLATFORM_PACKAGE, "bin", RG_BINARY_NAME));
  }
  return out;
}

export interface ResolveRgPathOptions {
  /** Candidates tried after the wrapper's own path; `() => []` disables the fallbacks (hermetic tests). */
  readonly candidates?: () => string[];
  /** Existence probe applied to EVERY candidate, injected so the order is unit-testable. */
  readonly exists?: (path: string) => boolean;
}

/**
 * Memoized lazy resolver: first call imports @vscode/ripgrep, later calls reuse
 * the cached outcome (path or undefined on failure).
 *
 * Every candidate is verified on disk — including the wrapper's own `rgPath` —
 * because a path that does not exist is worse than `undefined`: `spawn` fails
 * with ENOENT, `tryRipgrep` swallows it, and the call is answered by the JS
 * walker with no trace. Each candidate is tried as its unpacked rewrite and
 * then verbatim (see `unpacked`); the first one that exists wins.
 *
 * A missing wrapper path (import failure, or a path shape that is not on disk)
 * falls through to `directCandidates()`, also verified. Neither half pretends
 * the other is broken.
 */
export async function resolveRgPath(
  importer: RgImporter = defaultImporter,
  options: ResolveRgPathOptions = {},
): Promise<string | undefined> {
  if (!rgPathCache) {
    const candidatesOf = options.candidates ?? directCandidates;
    const exists = options.exists ?? existsSync;
    rgPathCache = (async () => {
      const probed = new Set<string>();
      const firstExisting = (path: string): string | undefined => {
        for (const candidate of pathVariants(path)) {
          if (probed.has(candidate)) continue;
          probed.add(candidate);
          if (exists(candidate)) return candidate;
        }
        return undefined;
      };

      try {
        const mod = await importer();
        if (typeof mod?.rgPath === "string" && mod.rgPath.length > 0) {
          const found = firstExisting(mod.rgPath);
          if (found !== undefined) return found;
        }
      } catch {
        // wrapper import failed — the direct candidates below still apply
      }
      for (const candidate of candidatesOf()) {
        const found = firstExisting(candidate);
        if (found !== undefined) return found;
      }
      return undefined;
    })();
  }
  return rgPathCache;
}

/** Test-only: clears the memoized rgPath so a fresh resolver run can be exercised. */
export function __resetRgPathCacheForTests(): void {
  rgPathCache = undefined;
}

/* */
const FORCED_EXCLUDE_GLOBS = ["!node_modules", "!.git", "!dist"];

/** Builds ripgrep argv for one Grep call. Exported for direct unit testing of the flag mapping. */
export function buildRgArgs(input: GrepInput, target: string, isDirectory: boolean): string[] {
  const args: string[] = ["--json", "--no-config"];

  if (input["-i"]) args.push("-i");
  if (input.multiline) args.push("-U", "--multiline-dotall");

  if (input.output_mode === "content") {
    const before = input["-C"] ?? input["-B"] ?? 0;
    const after = input["-C"] ?? input["-A"] ?? 0;
    if (before > 0) args.push("-B", String(before));
    if (after > 0) args.push("-A", String(after));
  }

  if (isDirectory) {
    for (const glob of FORCED_EXCLUDE_GLOBS) args.push("--glob", glob);
    if (input.glob) args.push("-g", input.glob);
  }

  args.push("--", input.pattern, target);
  return args;
}

/**
 * tgrep argv for one Grep call. `--no-index` is NOT passed:
 * the card's contract is "server when available, local on-disk index, else
 * tgrep scans" — every tier answers the full corpus, so an absent daemon
 * degrades speed, not results. `--no-max-filesize` lifts tgrep's 64 MiB
 * default cap (card: a trimmed "no matches" is worse than a slow answer).
 * `--no-config` keeps tgrep from reading user config, same discipline as rg.
 */
export function buildTgrepArgs(input: GrepInput, target: string, isDirectory: boolean): string[] {
  const args = buildRgArgs(input, target, isDirectory);
  args.splice(args.indexOf("--no-config") + 1, 0, "--no-max-filesize");
  return args;
}

interface RgEvent {
  type: "match" | "context";
  path: string;
  lineNumber: number;
  line: string;
}

/**
 * Parses ripgrep's `--json` NDJSON stream in one pass. `events` keeps only
 * match/context lines (begin/end carry no per-line data we need);
 * `sawSummary` records whether rg's end-of-scan `summary` event was present —
 * the only reliable proof that rg reached the end of the tree rather than
 * dying on an error (rg emits it for a completed scan even with zero matches,
 * and omits it for an invalid regex or bad arguments).
 */
function parseRgJsonStream(stdout: string): { events: RgEvent[]; sawSummary: boolean } {
  const events: RgEvent[] = [];
  let sawSummary = false;
  for (const raw of stdout.split("\n")) {
    if (raw.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue; // stray non-JSON line; ignore rather than fail the whole search
    }
    const obj = parsed as { type?: string; data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
    if (obj.type === "summary") {
      sawSummary = true;
      continue;
    }
    if (obj.type !== "match" && obj.type !== "context") continue;
    const lineText = obj.data?.lines?.text ?? "";
    events.push({
      type: obj.type,
      path: obj.data?.path?.text ?? "",
      lineNumber: obj.data?.line_number ?? 0,
      line: lineText.endsWith("\n") ? lineText.slice(0, -1) : lineText,
    });
  }
  return { events, sawSummary };
}

/** Parses ripgrep's `--json` NDJSON stream, keeping only match/context lines. */
export function parseRgJsonEvents(stdout: string): RgEvent[] {
  return parseRgJsonStream(stdout).events;
}

function applyLimit<T>(items: T[], limit: number): { items: T[]; truncated: boolean } {
  if (limit > 0 && items.length > limit) {
    return { items: items.slice(0, limit), truncated: true };
  }
  return { items, truncated: false };
}

function buildContentOutput(events: RgEvent[], includeLineNumber: boolean, limit: number): GrepOutput {
  const allMatches: GrepMatch[] = events.map((e) => ({
    path: e.path,
    lineNumber: includeLineNumber ? e.lineNumber : undefined,
    line: e.line,
  }));
  const totalMatches = events.filter((e) => e.type === "match").length;
  const { items: matches, truncated } = applyLimit(allMatches, limit);
  return { mode: "content", matches, totalMatches, truncated };
}

function buildFilesWithMatchesOutput(events: RgEvent[], limit: number): GrepOutput {
  const seen = new Set<string>();
  const allFiles: string[] = [];
  for (const e of events) {
    if (e.type !== "match" || seen.has(e.path)) continue;
    seen.add(e.path);
    allFiles.push(e.path);
  }
  const totalMatches = allFiles.length;
  const { items: files, truncated } = applyLimit(allFiles, limit);
  return { mode: "files_with_matches", files, totalMatches, truncated };
}

function buildCountOutput(events: RgEvent[], limit: number): GrepOutput {
  const counts: Record<string, number> = {};
  const order: string[] = [];
  for (const e of events) {
    if (e.type !== "match") continue;
    if (!(e.path in counts)) {
      counts[e.path] = 0;
      order.push(e.path);
    }
    counts[e.path] = (counts[e.path] ?? 0) + 1;
  }
  const totalMatches = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const { items: finalOrder, truncated } = applyLimit(order, limit);
  const finalCounts = Object.fromEntries(finalOrder.map((path) => [path, counts[path] ?? 0]));
  return { mode: "count", counts: finalCounts, totalMatches, truncated };
}

/**
 * Builds the mode-specific `GrepOutput` from already-parsed rg-shaped events.
 * Separate from `shapeRgJsonOutput` so `searchWithRipgrep` can share one parse
 * (events + summary presence) between its usability check and the shaping.
 */
function shapeRgEvents(input: GrepInput, events: RgEvent[]): GrepOutput {
  const limit = input.head_limit;

  if (input.output_mode === "files_with_matches") return buildFilesWithMatchesOutput(events, limit);
  if (input.output_mode === "count") return buildCountOutput(events, limit);
  return buildContentOutput(events, input["-n"] ?? true, limit);
}

/**
 * Shared result-shaping for rg-shaped `--json` NDJSON output (used by both
 * the rg backend and the tgrep backend, whose `--json` is documented
 * ripgrep-shaped): parses match/context events and builds the mode-specific
 * `GrepOutput`. Extracted verbatim from `searchWithRipgrep`
 * — zero behaviour change for the rg path.
 */
export function shapeRgJsonOutput(input: GrepInput, stdout: string): GrepOutput {
  return shapeRgEvents(input, parseRgJsonEvents(stdout));
}

/**
 * Capture cap for one rg run, passed explicitly instead of inheriting the
 * host adapter's 256 KiB default. `--json` duplicates every matching line
 * (path/lines/submatches), so a broad search over a real repo crosses 256 KiB
 * easily (a 284 KB stdout for `imageInput` here) — at the default cap the
 * adapter cut the stream mid-line, `parseRgJsonEvents` skipped the unparsable
 * tail and the call looked like a complete answer. 64 MiB keeps such a search
 * intact while still bounding memory; if a run exceeds even that, the result is
 * marked truncated and a warning is emitted rather than passed off as complete.
 */
const RG_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Sink for degradations that must stay visible to an operator (the model never sees them). */
export type RgWarningSink = (message: string) => void;

/**
 * rg hit its timeout before producing anything usable. This is NOT a fallback
 * signal: the JS walker would be slower than the run that just ran out of time
 * and would hit the same limit, and an empty "0 matches" answer would read as
 * "nothing found". tools/grep.ts rethrows it past the JS fallback and turns it
 * into an `ok: false` tool error with a narrowing hint for the model.
 */
export class GrepTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrepTimeoutError";
  }
}

/**
 * Runs one Grep search through ripgrep.
 *
 * Exit code 1 is ripgrep's normal "no matches". Exit code 2 means either "the
 * scan ran but some paths were unreadable" (rg still prints a `summary` event
 * at the end) or a hard error such as an invalid regex / bad argument (stdout
 * empty, no `summary`). The distinction is made on the stream: only a `summary`
 * event proves the scan reached its end, and only then is rg's output — which
 * may legitimately be empty — returned, with a warning. Everything else
 * (spawn failure, cancellation, exit 2 without a summary) throws so the caller
 * (tools/grep.ts) can fall back to the JS backend.
 *
 * A timeout is different: rg already spent the budget and the JS walker would
 * hit the same wall more slowly. A timed-out run that produced at least one
 * event returns that partial output; one that produced nothing throws
 * `GrepTimeoutError` (never an empty "0 matches" answer) and tools/grep.ts
 * turns it into an `ok: false` tool error without running the JS walk.
 */
export async function searchWithRipgrep(
  input: GrepInput,
  ctx: ToolContext,
  rgPath: string,
  root: string,
  isDirectory: boolean,
  timeoutMs: number = DEFAULT_TOOL_TIMEOUT_MS,
  onWarning?: RgWarningSink,
): Promise<GrepOutput> {
  const runBinary = ctx.ports.exec.runBinary;
  if (!runBinary) {
    throw new Error("ExecutionPort.runBinary is not available");
  }

  const args = buildRgArgs(input, root, isDirectory);
  const result = await runBinary({
    file: rgPath,
    args,
    cwd: ctx.cwd,
    timeoutMs,
    maxOutputBytes: RG_MAX_OUTPUT_BYTES,
    abortSignal: ctx.abortSignal,
  });

  const { events, sawSummary } = parseRgJsonStream(result.stdout);
  // `truncated` is set only where the answer itself was cut short; an exit-2
  // scan that reached its summary is COMPLETE for the readable paths and keeps
  // shaping's own head_limit flag, so the two conditions stay distinguishable.
  const partial = (reason: string, truncated?: true): GrepOutput => {
    onWarning?.(reason);
    const output = shapeRgEvents(input, events);
    return truncated ? { ...output, truncated: true } : output;
  };

  if (result.status === "spawn_error" || result.status === "cancelled") {
    throw new Error(`ripgrep ${result.status}: ${result.stderr}`);
  }
  if (result.status === "timed_out") {
    if (events.length === 0 && !sawSummary) {
      // No usable output at all: an empty success would tell the model
      // "0 matches" for a scan that never finished, and the JS walker would
      // only repeat the same work more slowly. Fail loudly, with a hint.
      throw new GrepTimeoutError(
        `ripgrep timed out after ${Math.round(timeoutMs / 1000)} s with no results. ` +
          "Narrow the search (an explicit `path`, a `glob` filter, a smaller `head_limit`, or a more specific pattern) and retry.",
      );
    }
    return partial(
      "ripgrep timed out; returning the partial output produced before the limit",
      true,
    );
  }
  if (result.status === "failed" && result.exitCode !== 1) {
    // The capture cap keeps the HEAD of the stream, so a scan that reached the
    // end of the tree but tripped over an unreadable path can lose its trailing
    // `summary` event. `stdoutTruncated` therefore also proves the scan ran:
    // answer with rg's parsed output, marked truncated, naming the cap.
    if (result.stdoutTruncated) {
      return partial(
        `ripgrep output hit the ${RG_MAX_OUTPUT_BYTES}-byte capture cap (ripgrep exit code ${String(result.exitCode)}); the result is truncated, not complete`,
        true,
      );
    }
    // No summary and an untruncated stream ⇒ rg died before finishing
    // (invalid regex, bad arguments); its stdout is not an answer.
    if (!sawSummary) throw new Error(`ripgrep exited with code ${String(result.exitCode)}: ${result.stderr}`);
    return partial(
      `some paths were unreadable (ripgrep exit code ${String(result.exitCode)}); the result is complete for the paths that could be read`,
    );
  }

  const output = shapeRgEvents(input, events);
  if (result.stdoutTruncated) {
    onWarning?.(
      `ripgrep output hit the ${RG_MAX_OUTPUT_BYTES}-byte capture cap; the result is truncated, not complete`,
    );
    return { ...output, truncated: true };
  }
  return output;
}
