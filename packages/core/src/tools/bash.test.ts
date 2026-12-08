import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionAdapter } from "../adapters/node/node-execution.js";
import { NodeFileSystemAdapter } from "../adapters/node/node-file-system.js";
import { NodeHttpAdapter } from "../adapters/node/node-http.js";
import type { ToolContext } from "../types/tools.js";
import { bashTool } from "./bash.js";
import { InMemoryTodoStore } from "./todo-store.js";

const fs = new NodeFileSystemAdapter();
const exec = new NodeExecutionAdapter();

function ctxFor(cwd: string, overrides?: Partial<ToolContext>): ToolContext {
  return {
    toolCallId: "t1",
    abortSignal: new AbortController().signal,
    cwd,
    ports: { fs, exec, http: new NodeHttpAdapter(), todos: new InMemoryTodoStore() },
    ...overrides,
  };
}

describe("bashTool", () => {
  let tmpDir: string;

  it("marks foreground execution as a Bash tool call", async () => {
    const run = vi.fn(async () => ({ status: "completed" as const, exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 0 }));
    const ctx = ctxFor("/workspace");
    await bashTool.handler({ command: "echo hello" }, { ...ctx, ports: { ...ctx.ports, exec: { run } } });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: "echo hello", cwd: "/workspace", bashTool: true }));
  });

  it("states the shell semantics a caller cannot guess", () => {
    const description = bashTool.metadata.description;
    // `cd` does not persist between calls.
    expect(description).toMatch(/cd/);
    expect(description).toMatch(/do NOT persist/);
    // A pipeline reports the last command's exit code unless pipefail is set.
    expect(description).toMatch(/pipefail/);
  });

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("includes the captured output tail in the timeout error", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
    const result = await bashTool.handler(
      { command: "echo out-marker; echo err-marker >&2; sleep 30", timeout: 700 },
      ctxFor(tmpDir),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^command timed_out/);
    expect(result.error).toContain("out-marker");
    expect(result.error).toContain("err-marker");
  });

  it("reports the actual rolling tail and capture truncation on failure", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
    const result = await bashTool.handler({ command: "head -c 1100000 /dev/zero | tr '\\0' x; echo FINAL-MARKER; sleep 30", timeout: 700 }, ctxFor(tmpDir));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("capture truncated");
    expect(result.error).toContain("FINAL-MARKER");
    expect(result.output?.stdoutTruncated).toBe(true);
  });

  it("runs a command and reports stdout/exit code", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
    const result = await bashTool.handler({ command: "echo hi-there" }, ctxFor(tmpDir));

    expect(result.ok).toBe(true);
    expect(result.output?.status).toBe("completed");
    expect(result.output?.exitCode).toBe(0);
    expect(result.output?.stdout).toContain("hi-there");
  });

  it("treats a non-zero exit code as a completed (not handler-failed) run", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
    const result = await bashTool.handler({ command: "exit 7" }, ctxFor(tmpDir));

    expect(result.ok).toBe(true);
    expect(result.output?.status).toBe("failed");
    expect(result.output?.exitCode).toBe(7);
  });

  it(
    "honors a per-call timeout override and reports timed_out",
    async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
      const result = await bashTool.handler({ command: "sleep 5", timeout: 200 }, ctxFor(tmpDir));

      expect(result.ok).toBe(false);
      expect(result.output?.status).toBe("timed_out");
      expect(result.error).toMatch(/timed_out/);
    },
    10_000,
  );

  it(
    "propagates ctx.abortSignal and reports cancelled",
    async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-bash-"));
      const controller = new AbortController();
      const handlerPromise = bashTool.handler(
        { command: "sleep 5" },
        ctxFor(tmpDir, { abortSignal: controller.signal }),
      );
      setTimeout(() => controller.abort(), 200);

      const result = await handlerPromise;

      expect(result.ok).toBe(false);
      expect(result.output?.status).toBe("cancelled");
    },
    10_000,
  );
});
