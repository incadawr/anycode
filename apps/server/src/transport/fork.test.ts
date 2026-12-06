import { execFileSync, fork } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, expect, it } from "vitest";
import { forkHost, type HostProcess } from "./fork.js";

const root = resolve(import.meta.dirname, "../../../..");
const require = createRequire(resolve(root, "apps/desktop/node_modules/vite/package.json"));
const esbuild = require("esbuild") as typeof import("esbuild");
let dir: string;
let bundle: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "anycode-fork-"));
  bundle = join(dir, "host.mjs");
  await esbuild.build({ entryPoints: [join(root, "apps/desktop/src/host/node-entry.ts")], outfile: bundle,
    bundle: true, platform: "node", format: "esm", target: "node22", external: ["electron", "node-pty"],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' } });
}, 30000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function exitOf(host: HostProcess): Promise<number> { return new Promise(resolve => host.once("exit", resolve)); }
function rpc(host: HostProcess, operation: string, payload?: unknown): Promise<any> {
  const requestId = Math.random().toString();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${operation}`)), 15000);
    host.on("message", (value: any) => {
      if (value?.type !== "communication_response" || value.requestId !== requestId) return;
      clearTimeout(timer);
      if (value.error) reject(new Error(value.error)); else resolve(value.result);
    });
    host.postMessage({ type: "communication_request", requestId, operation, payload });
  });
}

it("runs a model turn through real host IPC without a UI port and shuts down", async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = { id: "fixture", object: "chat.completion.chunk", created: 0, model: "test", choices: [{ index: 0, delta: { role: "assistant", content: "hello from model" }, finish_reason: null }] };
    res.end(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  const workspace = join(dir, "workspace");
  execFileSync("mkdir", ["-p", workspace]);
  const env = { PATH: process.env.PATH, HOME: dir, ANYCODE_SETTINGS_PATH: join(dir, "settings.json"), ANYCODE_DB_PATH: join(dir, "db.sqlite"), ANYCODE_DIAGNOSTICS_DIR: join(dir, "diag"), ANYCODE_MODEL: "test", ANYCODE_PROVIDER_ID: "openai-compatible", ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions", ANYCODE_BASE_URL: `http://127.0.0.1:${port}/v1`, ANYCODE_API_KEY: "test", ANYCODE_NATIVE_SESSIONS_ENABLED: "0" };
  const host = forkHost(bundle, ["--session", "test-session"], { cwd: workspace, env });
  let stderr = ""; host.stderr?.on("data", chunk => { stderr += String(chunk); });
  const exited = exitOf(host);
  try {
    expect(await rpc(host, "get_session_status")).toBeTruthy();
    expect(await rpc(host, "send_message", { messageId: "first", sender: "external:test", recipientSessionId: "test-session", kind: "agent_message", mode: "next_turn", payload: "Say hello", createdAt: new Date().toISOString() })).toMatchObject({ state: "acknowledged" });
    await viWait(() => requests > 0);
    await viWait(async () => { const result = await rpc(host, "get_message_result", "first"); return JSON.stringify(result).includes("hello from model"); });
  } catch (error) { throw new Error(`${error}\nHost stderr: ${stderr}`); }
  finally { host.postMessage({ type: "shutdown" }); await Promise.race([exited, new Promise<void>(resolve => setTimeout(() => { host.kill(); resolve(); }, 2000))]); await new Promise<void>(resolve => server.close(() => resolve())); }
}, 45000);
async function viWait(check: () => boolean | Promise<boolean>) { const deadline = Date.now() + 15000; while (Date.now() < deadline) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); } throw new Error("condition timed out"); }

it("reports failed spawn and signal exits as failures", async () => {
  const bad = forkHost(bundle, [], { cwd: join(dir, "missing"), env: process.env });
  expect(await exitOf(bad)).not.toBe(0);
  const fixture = join(dir, "fixture.cjs"); writeFileSync(fixture, "setInterval(() => {}, 1000)");
  const host = forkHost(fixture, [], { cwd: dir, env: process.env });
  const exited = exitOf(host); await new Promise<void>(resolve => host.on("spawn", resolve));
  expect(host.kill()).toBe(true); expect(await exited).not.toBe(0);
});

it("exits after the parent IPC channel disconnects", async () => {
  const child = fork(bundle, ["--session", "disconnect-session"], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, ANYCODE_SETTINGS_PATH: join(dir, "disconnect-settings.json"), ANYCODE_DB_PATH: join(dir, "disconnect.sqlite"), ANYCODE_MODEL: "test", ANYCODE_API_KEY: "test" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const exit = new Promise<number | null>(resolve => child.once("exit", resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host did not respond")), 15000);
      child.on("message", (value: any) => { if (value?.requestId === "ready") { clearTimeout(timer); resolve(); } });
      child.send({ type: "communication_request", requestId: "ready", operation: "get_session_status" });
    });
    child.disconnect();
    expect(await Promise.race([exit, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("host did not exit")), 10000))])).toBe(0);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}, 30000);
