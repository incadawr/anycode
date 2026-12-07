import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { NodeExecutionAdapter } from "../adapters/node/node-execution.js";
import { NodeFileSystemAdapter } from "../adapters/node/node-file-system.js";
import { NodeHttpAdapter } from "../adapters/node/node-http.js";
import { InMemoryTodoStore } from "./todo-store.js";
import type { ToolContext } from "../types/tools.js";
import { GLOB_MAX_RESULTS, globTool } from "./glob.js";

const fs = new NodeFileSystemAdapter();
const exec = new NodeExecutionAdapter();

function ctxFor(cwd: string): ToolContext {
  return { toolCallId: "t1", abortSignal: new AbortController().signal, cwd, ports: { fs, exec, http: new NodeHttpAdapter(), todos: new InMemoryTodoStore() } };
}

describe("globTool", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  async function setupTree(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "anycode-glob-"));
    await fs.writeFile(join(dir, "a.ts"), "a");
    await fs.writeFile(join(dir, "b.md"), "b");
    await fs.mkdir(join(dir, "sub"));
    await fs.writeFile(join(dir, "sub", "c.ts"), "c");
    await fs.mkdir(join(dir, "sub", "deeper"));
    await fs.writeFile(join(dir, "sub", "deeper", "d.ts"), "d");
    await fs.mkdir(join(dir, "node_modules"));
    await fs.writeFile(join(dir, "node_modules", "e.ts"), "e");
    await fs.mkdir(join(dir, ".git"));
    await fs.writeFile(join(dir, ".git", "f.ts"), "f");
    await fs.mkdir(join(dir, "dist"));
    await fs.writeFile(join(dir, "dist", "g.ts"), "g");
    return dir;
  }

  it("matches a glob pattern recursively and ignores .git/node_modules/dist", async () => {
    tmpDir = await setupTree();

    const result = await globTool.handler({ pattern: "**/*.ts" }, ctxFor(tmpDir));

    expect(result.ok).toBe(true);
    const files = result.output?.files ?? [];
    expect(files).toContain(join(tmpDir, "a.ts"));
    expect(files).toContain(join(tmpDir, "sub", "c.ts"));
    expect(files).toContain(join(tmpDir, "sub", "deeper", "d.ts"));
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
    expect(files.some((f) => f.includes(`${tmpDir}/.git`))).toBe(false);
    expect(files.some((f) => f.includes("/dist/"))).toBe(false);
    expect(result.output?.totalMatched).toBe(3);
    expect(result.output?.truncated).toBe(false);
  });

  it("does not match files outside the pattern's extension", async () => {
    tmpDir = await setupTree();

    const result = await globTool.handler({ pattern: "**/*.ts" }, ctxFor(tmpDir));

    expect(result.output?.files).not.toContain(join(tmpDir, "b.md"));
  });

  it("uses the provided `path` instead of cwd when given", async () => {
    tmpDir = await setupTree();
    const otherCwd = await mkdtemp(join(tmpdir(), "anycode-glob-other-"));

    const result = await globTool.handler({ pattern: "*.ts", path: tmpDir }, ctxFor(otherCwd));

    expect(result.ok).toBe(true);
    expect(result.output?.files).toContain(join(tmpDir, "a.ts"));
    await rm(otherCwd, { recursive: true, force: true });
  });

  it("sorts matches by modification time, most recent first", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-glob-sort-"));
    await fs.writeFile(join(tmpDir, "oldest.ts"), "x");
    await fs.writeFile(join(tmpDir, "middle.ts"), "x");
    await fs.writeFile(join(tmpDir, "newest.ts"), "x");

    const now = Date.now() / 1000;
    await utimes(join(tmpDir, "oldest.ts"), now - 300, now - 300);
    await utimes(join(tmpDir, "middle.ts"), now - 200, now - 200);
    await utimes(join(tmpDir, "newest.ts"), now - 100, now - 100);

    const result = await globTool.handler({ pattern: "*.ts" }, ctxFor(tmpDir));

    expect(result.output?.files).toEqual([
      join(tmpDir, "newest.ts"),
      join(tmpDir, "middle.ts"),
      join(tmpDir, "oldest.ts"),
    ]);
  });

  it("caps results at GLOB_MAX_RESULTS and sets truncated", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-glob-cap-"));
    const count = GLOB_MAX_RESULTS + 5;
    await Promise.all(
      Array.from({ length: count }, (_, i) => fs.writeFile(join(tmpDir, `f${i}.ts`), "x")),
    );

    const result = await globTool.handler({ pattern: "*.ts" }, ctxFor(tmpDir));

    expect(result.ok).toBe(true);
    expect(result.output?.files.length).toBe(GLOB_MAX_RESULTS);
    expect(result.output?.totalMatched).toBe(count);
    expect(result.output?.truncated).toBe(true);
  }, 30_000);

  it("returns an error for a path that does not exist", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-glob-missing-"));

    const result = await globTool.handler(
      { pattern: "*.ts", path: join(tmpDir, "nope") },
      ctxFor(tmpDir),
    );

    expect(result.ok).toBe(false);
  });

  it("returns an error when path is a file, not a directory", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-glob-file-"));
    await fs.writeFile(join(tmpDir, "a-file.ts"), "x");

    const result = await globTool.handler(
      { pattern: "*.ts", path: join(tmpDir, "a-file.ts") },
      ctxFor(tmpDir),
    );

    expect(result.ok).toBe(false);
  });

  it("handles more than 150,000 files in a child directory", async () => {
    const names = Array.from({ length: 150_001 }, (_, i) => `f${i}.ts`);
    const ctx = ctxFor("/root");
    ctx.ports.fs = {
      ...ctx.ports.fs,
      exists: async () => true,
      readdir: async (path) => path === "/root" ? ["child"] : names,
      stat: async (path) => ({ isDirectory: path === "/root" || path === "/root/child", isFile: path !== "/root" && path !== "/root/child", mtimeMs: 0, size: 0 }),
    };
    const result = await globTool.handler({ pattern: "**/*.ts" }, ctx);
    expect(result.output?.totalMatched).toBe(150_001);
    expect(result.output?.files).toHaveLength(GLOB_MAX_RESULTS);
    expect(result.output?.truncated).toBe(true);
  }, 30_000);

  it("limits traversal to a literal base and preserves full-walk results", async () => {
    tmpDir = await setupTree();
    await fs.mkdir(join(tmpDir, "some", "dir"));
    await fs.writeFile(join(tmpDir, "some", "dir", "x.md"), "x");
    await fs.mkdir(join(tmpDir, "some", "other"));
    await fs.writeFile(join(tmpDir, "some", "other", "y.md"), "y");
    await fs.mkdir(join(tmpDir, "a{b,c}"));
    await fs.writeFile(join(tmpDir, "a{b,c}", "z.md"), "z");
    const all: { path: string; mtimeMs: number }[] = [];
    const fullWalk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir)) {
        if ([".git", "node_modules", "dist"].includes(entry)) continue;
        const path = join(dir, entry);
        const stat = await fs.stat(path);
        if (stat.isDirectory) await fullWalk(path);
        else if (stat.isFile) all.push({ path, mtimeMs: stat.mtimeMs });
      }
    };
    await fullWalk(tmpDir);
    const reads: string[] = [];
    const ctx = ctxFor("/unused");
    ctx.ports.fs = new Proxy(fs, { get(target, prop, receiver) {
      if (prop === "readdir") return async (path: string) => { reads.push(path); return fs.readdir(path); };
      return Reflect.get(target, prop, receiver);
    } });
    const patterns = ["some/dir/*.md", "some/**/*.md", "**/*.ts", "./sub/*.ts", "../sub/*.ts", "/sub/*.ts", "node_modules/*.ts", "missing/*.ts", "a.ts/*.ts", "Sub/*.ts", "a{b,c}/*.md", "a\\{b,c\\}/*.md", "@(some|sub)/**/*.ts", "!sub/*.ts"];
    for (const pattern of patterns) {
      reads.length = 0;
      const result = await globTool.handler({ pattern, path: tmpDir }, ctx);
      const matches = all.filter((f) => picomatch(pattern)(f.path.slice(tmpDir.length + 1)))
        .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      expect(result.output, pattern).toEqual({ files: matches.slice(0, GLOB_MAX_RESULTS).map((f) => f.path), totalMatched: matches.length, truncated: matches.length > GLOB_MAX_RESULTS });
      if (pattern === "some/dir/*.md") expect(reads).not.toContain(join(tmpDir, "some", "other"));
      if (["./sub/*.ts", "../sub/*.ts", "/sub/*.ts", "node_modules/*.ts", "missing/*.ts", "a.ts/*.ts", "Sub/*.ts"].includes(pattern)) {
        expect(reads, pattern).toContain(join(tmpDir, "some", "other"));
      }
    }
  });
});
