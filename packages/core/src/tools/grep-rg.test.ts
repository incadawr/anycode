import { afterEach, describe, expect, it, vi } from "vitest";
import type { BinaryExecRequest, ExecResult } from "../ports/execution.js";
import type { ToolContext } from "../types/tools.js";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../types/config.js";
import type { GrepInput } from "./schemas.js";
import {
  __resetRgPathCacheForTests,
  buildRgArgs,
  buildTgrepArgs,
  GrepTimeoutError,
  parseRgJsonEvents,
  resolveRgPath,
  searchWithRipgrep,
  shapeRgJsonOutput,
} from "./grep-rg.js";

function matchEvent(path: string, lineNumber: number, line: string): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: path },
      lines: { text: `${line}\n` },
      line_number: lineNumber,
      absolute_offset: 0,
      submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
    },
  });
}

function contextEvent(path: string, lineNumber: number, line: string): string {
  return JSON.stringify({
    type: "context",
    data: { path: { text: path }, lines: { text: `${line}\n` }, line_number: lineNumber },
  });
}

/** rg's end-of-scan event: present exactly when the scan reached the end of the tree. */
function summaryEvent(): string {
  return JSON.stringify({
    type: "summary",
    data: { elapsed_total: { secs: 0, nanos: 1 }, stats: { matches: 0, searches: 1 } },
  });
}

function baseInput(overrides: Partial<GrepInput> = {}): GrepInput {
  return {
    pattern: "needle",
    output_mode: "content",
    "-n": true,
    head_limit: 0,
    multiline: false,
    ...overrides,
  };
}

function ctxWithRunBinary(execResult: ExecResult): { ctx: ToolContext; runBinary: ReturnType<typeof vi.fn> } {
  const runBinary = vi.fn().mockResolvedValue(execResult);
  const ctx = {
    toolCallId: "t1",
    abortSignal: new AbortController().signal,
    cwd: "/repo",
    ports: {
      fs: {} as ToolContext["ports"]["fs"],
      exec: { run: vi.fn(), runBinary },
      http: {} as ToolContext["ports"]["http"],
      todos: {} as ToolContext["ports"]["todos"],
    },
  } as ToolContext;
  return { ctx, runBinary };
}

function completedResult(stdout: string, exitCode = 0): ExecResult {
  return {
    status: exitCode === 0 ? "completed" : "failed",
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 5,
  };
}

describe("buildRgArgs", () => {
  it("maps content-mode flags: --json, -i, -A/-B/-C, multiline", () => {
    const args = buildRgArgs(
      baseInput({ "-i": true, "-C": 2, multiline: true }),
      "/repo/src",
      true,
    );
    expect(args).toContain("--json");
    expect(args).toContain("-i");
    expect(args).toEqual(expect.arrayContaining(["-U", "--multiline-dotall"]));
    expect(args).toEqual(expect.arrayContaining(["-B", "2", "-A", "2"]));
    expect(args[args.length - 2]).toBe("needle");
    expect(args[args.length - 1]).toBe("/repo/src");
  });

  it("forces node_modules/.git/dist excludes and applies glob only for directory targets", () => {
    const args = buildRgArgs(baseInput({ glob: "*.md" }), "/repo/src", true);
    expect(args).toEqual(expect.arrayContaining(["--glob", "!node_modules", "--glob", "!.git", "--glob", "!dist"]));
    expect(args).toEqual(expect.arrayContaining(["-g", "*.md"]));
  });

  it("skips exclude globs and glob filter for a single-file target", () => {
    const args = buildRgArgs(baseInput({ glob: "*.md" }), "/repo/src/a.ts", false);
    expect(args).not.toContain("--glob");
    expect(args).not.toContain("-g");
  });

  it("omits -A/-B/-C for non-content modes", () => {
    const args = buildRgArgs(baseInput({ output_mode: "count", "-C": 3 }), "/repo", true);
    expect(args).not.toContain("-A");
    expect(args).not.toContain("-B");
  });
});

describe("buildTgrepArgs", () => {
  it("equals buildRgArgs with --no-max-filesize inserted right after --no-config (directory target with glob)", () => {
    const input = baseInput({ glob: "*.md" });
    const expected = buildRgArgs(input, "/repo/src", true);
    const idx = expected.indexOf("--no-config");
    expected.splice(idx + 1, 0, "--no-max-filesize");

    expect(buildTgrepArgs(input, "/repo/src", true)).toEqual(expected);
  });

  it("equals buildRgArgs plus --no-max-filesize for a single-file target", () => {
    const input = baseInput();
    const expected = buildRgArgs(input, "/repo/src/a.ts", false);
    expected.splice(expected.indexOf("--no-config") + 1, 0, "--no-max-filesize");

    expect(buildTgrepArgs(input, "/repo/src/a.ts", false)).toEqual(expected);
  });

  it("equals buildRgArgs plus --no-max-filesize for content mode with -C 2", () => {
    const input = baseInput({ "-C": 2 });
    const expected = buildRgArgs(input, "/repo", true);
    expected.splice(expected.indexOf("--no-config") + 1, 0, "--no-max-filesize");

    expect(buildTgrepArgs(input, "/repo", true)).toEqual(expected);
  });
});

describe("shapeRgJsonOutput (extraction from searchWithRipgrep)", () => {
  const ndjson = [
    matchEvent("/repo/a.ts", 1, "const needle = 1;"),
    contextEvent("/repo/a.ts", 2, "const other = 2;"),
    matchEvent("/repo/sub/d.ts", 3, "needle again"),
  ].join("\n");

  it("maps a match+context NDJSON fixture through files_with_matches (contexts ignored, files deduped)", () => {
    const output = shapeRgJsonOutput(baseInput({ output_mode: "files_with_matches", head_limit: 0 }), ndjson);
    expect(output.mode).toBe("files_with_matches");
    expect(output.files).toEqual(["/repo/a.ts", "/repo/sub/d.ts"]);
    expect(output.totalMatches).toBe(2);
    expect(output.truncated).toBe(false);
  });

  it("maps a match+context NDJSON fixture through count (contexts not counted)", () => {
    const output = shapeRgJsonOutput(baseInput({ output_mode: "count", head_limit: 0 }), ndjson);
    expect(output.mode).toBe("count");
    expect(output.counts).toEqual({ "/repo/a.ts": 1, "/repo/sub/d.ts": 1 });
    expect(output.totalMatches).toBe(2);
    expect(output.truncated).toBe(false);
  });

  it("keeps the content-mode contract: context lines included in matches, matches only in totalMatches", () => {
    const output = shapeRgJsonOutput(baseInput({ "-n": true, head_limit: 0 }), ndjson);
    expect(output.mode).toBe("content");
    expect(output.matches).toHaveLength(3); // 2 matches + 1 context line
    expect(output.totalMatches).toBe(2);
  });
});

describe("parseRgJsonEvents", () => {
  it("parses match/context events and strips trailing newline from line text", () => {
    const stdout = [
      matchEvent("/repo/a.ts", 1, "const needle = 1;"),
      contextEvent("/repo/a.ts", 2, "const other = 2;"),
      JSON.stringify({ type: "begin", data: { path: { text: "/repo/a.ts" } } }),
      "",
    ].join("\n");

    const events = parseRgJsonEvents(stdout);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "match", path: "/repo/a.ts", lineNumber: 1, line: "const needle = 1;" });
    expect(events[1]?.type).toBe("context");
  });

  it("skips stray non-JSON lines instead of throwing", () => {
    const stdout = ["not json", matchEvent("/repo/a.ts", 1, "needle")].join("\n");
    expect(() => parseRgJsonEvents(stdout)).not.toThrow();
    expect(parseRgJsonEvents(stdout)).toHaveLength(1);
  });
});

describe("searchWithRipgrep", () => {
  it("maps content mode from --json match events, honoring -n for lineNumber", () => {
    const stdout = [matchEvent("/repo/a.ts", 1, "const needle = 1;"), matchEvent("/repo/sub/d.ts", 3, "needle again")].join("\n");
    const { ctx } = ctxWithRunBinary(completedResult(stdout));

    return searchWithRipgrep(baseInput({ "-n": true, head_limit: 0 }), ctx, "/rg", "/repo", true).then((output) => {
      expect(output.mode).toBe("content");
      expect(output.matches).toHaveLength(2);
      expect(output.matches?.[0]).toEqual({ path: "/repo/a.ts", lineNumber: 1, line: "const needle = 1;" });
      expect(output.totalMatches).toBe(2);
      expect(output.truncated).toBe(false);
    });
  });

  it("omits lineNumber when -n is false", async () => {
    const stdout = matchEvent("/repo/a.ts", 1, "needle");
    const { ctx } = ctxWithRunBinary(completedResult(stdout));

    const output = await searchWithRipgrep(baseInput({ "-n": false, head_limit: 0 }), ctx, "/rg", "/repo", true);
    expect(output.matches?.[0]?.lineNumber).toBeUndefined();
  });

  it("maps files_with_matches mode to a deduped, ordered file list", async () => {
    const stdout = [
      matchEvent("/repo/a.ts", 1, "needle"),
      matchEvent("/repo/a.ts", 5, "needle again"),
      matchEvent("/repo/sub/d.ts", 1, "needle"),
    ].join("\n");
    const { ctx } = ctxWithRunBinary(completedResult(stdout));

    const output = await searchWithRipgrep(baseInput({ output_mode: "files_with_matches", head_limit: 0 }), ctx, "/rg", "/repo", true);
    expect(output.mode).toBe("files_with_matches");
    expect(output.files).toEqual(["/repo/a.ts", "/repo/sub/d.ts"]);
    expect(output.totalMatches).toBe(2); // 2 files, not 3 match lines
    expect(output.truncated).toBe(false);
  });

  it("maps count mode to per-file match-line counts", async () => {
    const stdout = [
      matchEvent("/repo/a.ts", 1, "needle"),
      matchEvent("/repo/a.ts", 5, "needle again"),
      matchEvent("/repo/sub/d.ts", 1, "needle"),
    ].join("\n");
    const { ctx } = ctxWithRunBinary(completedResult(stdout));

    const output = await searchWithRipgrep(baseInput({ output_mode: "count", head_limit: 0 }), ctx, "/rg", "/repo", true);
    expect(output.mode).toBe("count");
    expect(output.counts).toEqual({ "/repo/a.ts": 2, "/repo/sub/d.ts": 1 });
    expect(output.totalMatches).toBe(3);
    expect(output.truncated).toBe(false);
  });

  it("applies head_limit and sets truncated without changing totalMatches", async () => {
    const stdout = [
      matchEvent("/repo/a.ts", 1, "needle"),
      matchEvent("/repo/b.ts", 1, "needle"),
      matchEvent("/repo/c.ts", 1, "needle"),
    ].join("\n");
    const { ctx } = ctxWithRunBinary(completedResult(stdout));

    const output = await searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches", head_limit: 2 }),
      ctx,
      "/rg",
      "/repo",
      true,
    );
    expect(output.files).toHaveLength(2);
    expect(output.truncated).toBe(true);
    expect(output.totalMatches).toBe(3); // untruncated total, matching the JS-path contract
  });

  it("treats exit code 1 (no matches) as a normal empty result, not a failure", async () => {
    const { ctx } = ctxWithRunBinary(completedResult("", 1));
    const output = await searchWithRipgrep(baseInput({ output_mode: "files_with_matches" }), ctx, "/rg", "/repo", true);
    expect(output.files).toEqual([]);
    expect(output.totalMatches).toBe(0);
  });

  it("exit 2 with no summary event (invalid regex / bad arguments) still throws so the caller falls back", async () => {
    const { ctx } = ctxWithRunBinary(completedResult("", 2));
    await expect(searchWithRipgrep(baseInput(), ctx, "/rg", "/repo", true)).rejects.toThrow();
  });

  it("exit 2 with match events but no summary event is not trusted as an answer", async () => {
    // Only the summary proves rg reached the end of the tree; a mid-scan death
    // with a few lines of output is an error, not a result.
    const { ctx } = ctxWithRunBinary(completedResult(matchEvent("/repo/a.ts", 1, "needle"), 2));
    await expect(searchWithRipgrep(baseInput(), ctx, "/rg", "/repo", true)).rejects.toThrow();
  });

  it("exit 2 + capture-cap truncation without a summary → answered by rg, truncated, cap named in the warning", async () => {
    // The cap keeps the HEAD of the stream, so the trailing `summary` event can
    // be cut off; stdoutTruncated alone proves the scan ran.
    const result: ExecResult = {
      ...completedResult(matchEvent("/repo/a.ts", 1, "needle"), 2),
      stdoutTruncated: true,
    };
    const { ctx } = ctxWithRunBinary(result);
    const warnings: string[] = [];

    const output = await searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches" }),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      (warning) => warnings.push(warning),
    );

    expect(output.files).toEqual(["/repo/a.ts"]);
    expect(output.totalMatches).toBe(1);
    expect(output.truncated).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("capture cap");
    expect(warnings[0]).toContain("exit code 2");
  });

  it("cancelled still throws", async () => {
    const { ctx } = ctxWithRunBinary({
      status: "cancelled",
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 1,
    });
    await expect(searchWithRipgrep(baseInput(), ctx, "/rg", "/repo", true)).rejects.toThrow();
  });

  it("timed_out with no events → GrepTimeoutError with a narrowing hint (never an empty answer)", async () => {
    const { ctx } = ctxWithRunBinary({
      status: "timed_out",
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 120_000,
    });

    const attempt = searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches" }),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      () => {},
    );

    await expect(attempt).rejects.toBeInstanceOf(GrepTimeoutError);
    await expect(attempt).rejects.toThrow(/timed out after 120 s/);
    await expect(attempt).rejects.toThrow(/`path`.*`glob`.*`head_limit`/);
  });

  it("throws when ExecutionPort.runBinary is unavailable", async () => {
    const ctx = {
      toolCallId: "t1",
      abortSignal: new AbortController().signal,
      cwd: "/repo",
      ports: { fs: {}, exec: { run: vi.fn() }, http: {}, todos: {} },
    } as unknown as ToolContext;
    await expect(searchWithRipgrep(baseInput(), ctx, "/rg", "/repo", true)).rejects.toThrow();
  });

  it("passes a capture cap well above the host's 256 KiB default", async () => {
    const { ctx, runBinary } = ctxWithRunBinary(completedResult(matchEvent("/repo/a.ts", 1, "needle")));

    await searchWithRipgrep(baseInput(), ctx, "/rg", "/repo", true);

    const request = runBinary.mock.calls[0]?.[0] as BinaryExecRequest;
    expect(request.maxOutputBytes).toBeGreaterThan(262_144);
  });

  it("exit 2 + summary with matches → rg's complete-for-readable-paths answer plus a warning, no throw", async () => {
    const stdout = [
      matchEvent("/repo/a.ts", 1, "needle"),
      matchEvent("/repo/a.ts", 5, "needle again"),
      summaryEvent(),
    ].join("\n");
    const { ctx } = ctxWithRunBinary(completedResult(stdout, 2));
    const warnings: string[] = [];

    const output = await searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches" }),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      (warning) => warnings.push(warning),
    );

    expect(output.files).toEqual(["/repo/a.ts"]);
    expect(output.totalMatches).toBe(1);
    expect(output.truncated).toBe(false); // complete for the paths that could be read
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("some paths were unreadable");
    expect(warnings[0]).toContain("complete for the paths that could be read");
  });

  it("exit 2 + summary-only stdout (all matches absent, one path unreadable) → empty answer, not a throw", async () => {
    const { ctx } = ctxWithRunBinary(completedResult(summaryEvent(), 2));
    const warnings: string[] = [];

    const output = await searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches" }),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      (warning) => warnings.push(warning),
    );

    expect(output.files).toEqual([]);
    expect(output.totalMatches).toBe(0);
    expect(output.truncated).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("some paths were unreadable");
  });

  it("timeout with usable stdout → partial result plus a warning", async () => {
    const stdout = matchEvent("/repo/a.ts", 1, "needle");
    const { ctx } = ctxWithRunBinary({
      status: "timed_out",
      exitCode: null,
      signal: "SIGTERM",
      stdout,
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 120_000,
    });
    const warnings: string[] = [];

    const output = await searchWithRipgrep(
      baseInput(),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      (warning) => warnings.push(warning),
    );

    expect(output.matches).toHaveLength(1);
    expect(output.totalMatches).toBe(1);
    expect(output.truncated).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("timed out");
  });

  it("still throws on exit code 2 when there is neither a summary event nor a match", async () => {
    const { ctx: exitTwo } = ctxWithRunBinary(completedResult("regex parse error", 2));
    await expect(searchWithRipgrep(baseInput(), exitTwo, "/rg", "/repo", true)).rejects.toThrow();
  });

  it("a truncated stdout is reported as truncated, never as a complete result", async () => {
    const { ctx } = ctxWithRunBinary({ ...completedResult(matchEvent("/repo/a.ts", 1, "needle")), stdoutTruncated: true });
    const warnings: string[] = [];

    const output = await searchWithRipgrep(
      baseInput({ output_mode: "files_with_matches" }),
      ctx,
      "/rg",
      "/repo",
      true,
      DEFAULT_TOOL_TIMEOUT_MS,
      (warning) => warnings.push(warning),
    );

    expect(output.files).toEqual(["/repo/a.ts"]);
    expect(output.truncated).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("capture cap");
  });
});

describe("resolveRgPath", () => {
  afterEach(() => {
    __resetRgPathCacheForTests();
  });

  it("memoizes a successful import across calls", async () => {
    const importer = vi.fn().mockResolvedValue({ rgPath: "/opt/rg" });
    // Existence is injected: every candidate is verified, and a real rg binary
    // in this checkout must not stand in for the fixture path.
    const options = { candidates: () => [], exists: () => true };
    expect(await resolveRgPath(importer, options)).toBe("/opt/rg");
    expect(await resolveRgPath(importer, options)).toBe("/opt/rg");
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("caches undefined when the import fails, without retrying", async () => {
    const importer = vi.fn().mockRejectedValue(new Error("module not found"));
    // No fallbacks: a real rg binary on this machine would otherwise win.
    const options = { candidates: () => [] };
    expect(await resolveRgPath(importer, options)).toBeUndefined();
    expect(await resolveRgPath(importer, options)).toBeUndefined();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("falls back to a direct candidate when the wrapper import fails (packaged app: platform package is unpacked-only)", async () => {
    const importer = vi.fn().mockRejectedValue(new Error("Could not find @vscode/ripgrep-darwin-arm64"));
    const packed =
      "/Applications/AnyCode.app/Contents/Resources/app.asar/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
    const unpackedPath =
      "/Applications/AnyCode.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
    const seen: string[] = [];

    const resolved = await resolveRgPath(importer, {
      candidates: () => [packed],
      exists: (path) => {
        seen.push(path);
        return path === unpackedPath;
      },
    });

    expect(resolved).toBe(unpackedPath);
    expect(seen).toEqual([unpackedPath]); // the unpacked rewrite wins, the packed path is never probed
  });

  it("returns undefined when neither the wrapper nor a direct candidate exists", async () => {
    const importer = vi.fn().mockRejectedValue(new Error("module not found"));
    expect(await resolveRgPath(importer, { candidates: () => ["/nope/rg"], exists: () => false })).toBeUndefined();
  });

  it("does not return a wrapper rgPath that does not exist on disk; falls through to candidates", async () => {
    const importer = vi.fn().mockResolvedValue({ rgPath: "/opt/missing-rg" });
    const seen: string[] = [];
    const resolved = await resolveRgPath(importer, {
      candidates: () => ["/opt/fallback-rg"],
      exists: (path) => {
        seen.push(path);
        return path === "/opt/fallback-rg";
      },
    });

    expect(resolved).toBe("/opt/fallback-rg");
    expect(seen).toEqual(["/opt/missing-rg", "/opt/fallback-rg"]);
  });

  it("returns undefined when the wrapper rgPath does not exist and there are no fallbacks", async () => {
    const importer = vi.fn().mockResolvedValue({ rgPath: "/opt/missing-rg" });
    expect(await resolveRgPath(importer, { candidates: () => [], exists: () => false })).toBeUndefined();
  });

  it("returns an already-unpacked path byte-identical (the rewrite is idempotent)", async () => {
    const alreadyUnpacked =
      "/Applications/AnyCode.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
    const importer = vi.fn().mockResolvedValue({ rgPath: alreadyUnpacked });
    const seen: string[] = [];

    const resolved = await resolveRgPath(importer, {
      candidates: () => [],
      exists: (path) => {
        seen.push(path);
        return true;
      },
    });

    expect(resolved).toBe(alreadyUnpacked);
    expect(seen).toEqual([alreadyUnpacked]); // probed exactly once, never re-rewritten
    expect(resolved).not.toContain("app.asar.unpacked.unpacked");
  });

  it("rewrites an app.asar path to app.asar.unpacked (packaged Electron asar fix)", async () => {
    const importer = vi.fn().mockResolvedValue({
      rgPath: "/Applications/AnyCode.app/Contents/Resources/app.asar/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
    });
    const unpackedPath =
      "/Applications/AnyCode.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";

    expect(await resolveRgPath(importer, { candidates: () => [], exists: (path) => path === unpackedPath })).toBe(
      unpackedPath,
    );
  });

  it("leaves a path without app.asar byte-identical (inert outside packaged Electron)", async () => {
    const plain = "/Users/dev/anycode/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
    const importer = vi.fn().mockResolvedValue({ rgPath: plain });
    expect(await resolveRgPath(importer, { candidates: () => [], exists: () => true })).toBe(plain);
  });
});
