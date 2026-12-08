import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDirenvVariable, NodeExecutionAdapter } from "./node-execution.js";
import { InProcessTaskManager } from "../../tasks/manager.js";

describe.skipIf(process.platform === "win32")("Bash direnv integration", () => {
  let dir: string;
  let settings: string;
  let exec: NodeExecutionAdapter;
  const originalPath = process.env.PATH;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "anycode-direnv-"));
    settings = join(dir, "settings.json");
    await writeFile(settings, JSON.stringify({ tools: { direnv: true } }));
    exec = new NodeExecutionAdapter({ settingsPath: settings });
    process.env.PATH = `${dir}:${originalPath ?? ""}`;
  });
  afterEach(async () => {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  });
  async function fake(body: string) {
    const path = join(dir, "direnv");
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
  }
  const run = (command: string, extra: Record<string, unknown> = {}) => exec.run({
    command, cwd: dir, bashTool: true, timeoutMs: 5000, ...extra,
  });

  it("keeps the previous environment when disabled", async () => {
    await writeFile(settings, '{"tools":{"direnv":false}}');
    await fake("exit 42");
    const result = await run('printf "%s" "$OLD_VAR"', { env: { OLD_VAR: "original" } });
    expect(result).toMatchObject({ status: "completed", stdout: "original" });
  });

  it("applies exports and deletions while protecting session variables", async () => {
    await fake(`printf '%s' '{"FROM_ENVRC":"hello","OLD_VAR":null,"ANYCODE_SESSION_ID":"wrong","ANYCODE_SESSION_WORKSPACE":"wrong"}'`);
    const result = await run('printf "%s|%s|%s|%s|%s" "$FROM_ENVRC" "${OLD_VAR-unset}" "$ANYCODE_SESSION_ID" "$ANYCODE_SESSION_WORKSPACE" "$PWD"',
      { env: { OLD_VAR: "old", ANYCODE_SESSION_ID: "session", ANYCODE_SESSION_WORKSPACE: dir } });
    expect(result).toMatchObject({ status: "completed", stdout: `hello|unset|session|${dir}|${await realpath(dir)}` });
  });

  it("finds direnv in the nix profile without adding it to the command PATH", async () => {
    const bin = join(dir, ".nix-profile", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "direnv"), `#!/bin/sh\nprintf '%s' '{"FROM_ENVRC":"found"}'\n`);
    await chmod(join(bin, "direnv"), 0o755);
    const result = await run('printf "%s|%s" "$FROM_ENVRC" "$PATH"', { env: { PATH: dir, HOME: dir } });
    expect(result).toMatchObject({ status: "completed", stdout: `found|${dir}` });
  });

  it("prefers direnv from PATH over the fallback", async () => {
    const bin = join(dir, ".nix-profile", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "direnv"), "#!/bin/sh\nexit 1\n");
    await chmod(join(bin, "direnv"), 0o755);
    await fake(`printf '%s' '{"FROM_ENVRC":"path"}'`);
    const result = await run('printf "%s" "$FROM_ENVRC"', { env: { PATH: dir, HOME: dir } });
    expect(result).toMatchObject({ status: "completed", stdout: "path" });
  });

  it("reports a missing binary and does not run the command", async () => {
    const result = await run("echo SHOULD_NOT_RUN", { env: { PATH: dir } });
    expect(result.status).toBe("spawn_error");
    expect(result.stderr).toContain("direnv is enabled in Settings but was not found on PATH");
    expect(result.stdout).not.toContain("SHOULD_NOT_RUN");
  });

  it.each(["exit 1", "exit 0"])("rejects a blocked envrc even if direnv returns success (%s)", async (exit) => {
    await fake(`echo '.envrc is blocked. Run direnv allow' >&2\n${exit}`);
    const result = await run("echo SHOULD_NOT_RUN");
    expect(result.status).toBe("spawn_error");
    expect(result.stderr).toContain("direnv allow");
    expect(result.stdout).not.toContain("SHOULD_NOT_RUN");
  });

  it("rejects invalid JSON and timeouts", async () => {
    await fake("echo invalid");
    expect((await run("echo SHOULD_NOT_RUN")).stderr).toContain("invalid JSON");
    await fake("sleep 30");
    expect((await run("echo SHOULD_NOT_RUN", { timeoutMs: 50 })).stderr).toContain("timed out");
  });

  it("cancels while loading direnv", async () => {
    await fake("sleep 30");
    const controller = new AbortController();
    const result = run("echo SHOULD_NOT_RUN", { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await result).toMatchObject({ status: "cancelled", stdout: "" });
  });

  it("uses the same environment for background Bash and supports kill", async () => {
    await fake(`printf '%s' '{"FROM_ENVRC":"background"}'`);
    const manager = new InProcessTaskManager(exec);
    const task = manager.start({ command: 'echo "$FROM_ENVRC"; sleep 30', cwd: dir });
    if (!task.ok) throw new Error(task.message);
    try {
      await viWait(() => manager.peekOutput(task.taskId)?.output.includes("background") === true);
      expect(manager.kill(task.taskId)).toBe(true);
      await viWait(() => manager.get(task.taskId)?.status === "killed");
    } finally { await manager.disposeAll(); }
  });

  it("exposes direnv errors in background task output", async () => {
    await fake("echo '.envrc is blocked. Run direnv allow' >&2; exit 1");
    const manager = new InProcessTaskManager(exec);
    const task = manager.start({ command: "echo SHOULD_NOT_RUN", cwd: dir });
    if (!task.ok) throw new Error(task.message);
    try {
      await viWait(() => manager.get(task.taskId)?.status === "spawn_error");
      expect(manager.peekOutput(task.taskId)?.output).toContain("direnv allow");
      expect(manager.peekOutput(task.taskId)?.output).not.toContain("SHOULD_NOT_RUN");
    } finally { await manager.disposeAll(); }
  });
});

it("overwrites and deletes Windows environment variables case-insensitively", () => {
  const env: NodeJS.ProcessEnv = { Path: "original", PATH: "duplicate", OTHER: "keep" };
  applyDirenvVariable(env, "PATH", "new", "win32");
  expect(env).toEqual({ Path: "new", OTHER: "keep" });
  applyDirenvVariable(env, "path", null, "win32");
  expect(env).toEqual({ OTHER: "keep" });
});

async function viWait(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(predicate()).toBe(true);
}
