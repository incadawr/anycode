/**
 * Dev-only live smoke: a real dev AnyCode (isolated profile, automation on) +
 * the built shim + an ACP client. The Core engine talks to a local stub of an
 * OpenAI-compatible endpoint, so no key or network is involved.
 *
 *   node apps/acp-agent/scripts/smoke-live.mjs [--keep]
 *
 * Needs `node apps/acp-agent/scripts/build.mjs` first. Never touches ~/.anycode
 * or a running AnyCode: everything lives under a temp profile.
 */
import { spawn } from "node:child_process";
import { chmodSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const require = createRequire(join(here, "../package.json"));
const { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } = await import(require.resolve("@agentclientprotocol/sdk"));
const keep = process.argv.includes("--keep");
const shimFile = join(here, "../dist/anycode-acp.mjs");
if (!existsSync(shimFile)) throw new Error("build the shim first: node apps/acp-agent/scripts/build.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[smoke] ${m}`);
const check = (cond, m) => { if (!cond) throw new Error(m); log(`PASS ${m}`); };

// --- stub OpenAI-compatible endpoint -------------------------------------
const stubRequests = [];
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    stubRequests.push(`${req.method} ${req.url}`);
    if (req.url?.endsWith("/models")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] })); return; }
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "stub-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ role: "assistant", content: "Stub " }));
    res.write(chunk({ content: "answer from the smoke model." }));
    res.write(chunk({}, "stop"));
    res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "stub-model", choices: [], usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubPort = stub.address().port;

// --- isolated profile -----------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), "anycode-acp-smoke-"));
const workspace = realpathSync(mkdtempSync(join(tmpdir(), "anycode-acp-smoke-ws-")));
writeFileSync(join(workspace, "README.md"), "# smoke\n");
const userData = join(profile, "user-data");
mkdirSync(userData, { recursive: true });
mkdirSync(join(profile, ".anycode"), { recursive: true });
const customId = "custom:smokestub";
writeFileSync(join(profile, "settings.json"), JSON.stringify({
  version: 2,
  provider: {
    activeConnectionId: "conn-stub",
    connections: [{ id: "conn-stub", providerId: customId, label: "Smoke stub", model: "stub-model" }],
    custom: [{ id: customId, name: "Smoke stub", baseUrl: `http://127.0.0.1:${stubPort}/v1`, kind: "openai-compatible", models: ["stub-model"] }],
  },
  tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: true },
  communication: { enabled: true, workspaces: [], defaultSessionAccess: "on" },
}), { mode: 0o600 });
// A dummy key: the stub endpoint ignores it, but the Core readiness gate wants one.
writeFileSync(join(profile, "secrets.json"), JSON.stringify({ version: 1, entries: { [`provider.${customId}.apiKey`]: { cipher: "plaintext", value: "smoke-dummy-key" } } }), { mode: 0o600 });
writeFileSync(join(userData, "communication-agent-projects.json"), JSON.stringify({ [workspace]: true }), { mode: 0o600 });
writeFileSync(join(profile, ".anycode", "workspace-trust.json"), JSON.stringify({ version: 1, folders: { [workspace]: { decision: "trusted", hash: "smoke", decidedAt: new Date().toISOString() } } }), { mode: 0o600 });

const env = {
  ...process.env,
  ANYCODE_AUTOMATION: "1",
  ANYCODE_USER_DATA_DIR: userData,
  ANYCODE_DB_PATH: join(profile, "db.sqlite"),
  ANYCODE_AUTOMATION_INFO: join(profile, "automation.json"),
  ANYCODE_SETTINGS_PATH: join(profile, "settings.json"),
  ANYCODE_SECRETS_PATH: join(profile, "secrets.json"),
  ANYCODE_WORKSPACE: workspace,
  ANYCODE_TELEMETRY_DIR: join(profile, "telemetry"),
  ANYCODE_SUBAGENTS_HOME: profile,
  ANYCODE_PROFILE_HOME: profile,
  ANYCODE_CODEX_PROFILES_HOME: profile,
  ANYCODE_MCP_IMPORT_HOME: profile,
  ANYCODE_SKILLS_IMPORT_HOME: profile,
  CODEX_HOME: join(profile, "codex-home"),
  CLAUDE_CONFIG_DIR: join(profile, "claude-home"),
};
for (const key of ["ANYCODE_API_KEY", "ANYCODE_BASE_URL", "ANYCODE_MODEL", "ANYCODE_REASONING_EFFORT", "ANYCODE_AUTOMATION_PORT"]) delete env[key];

const app = spawn("pnpm", ["--filter", "@anycode/desktop", "dev"], { cwd: root, env, stdio: ["ignore", openSync(join(profile, "app.log"), "a"), openSync(join(profile, "app.log"), "a")], detached: true });
let shim;
async function teardown() {
  try { shim?.kill(); } catch { /* gone */ }
  try {
    const info = JSON.parse(readFileSync(join(profile, "automation.json"), "utf8"));
    await fetch(`http://127.0.0.1:${info.port}/quit`, { method: "POST", headers: { Authorization: `Bearer ${info.token}`, "content-type": "application/json" }, body: "{}" });
  } catch { /* not up */ }
  await sleep(2000);
  try { process.kill(-app.pid, "SIGTERM"); } catch { /* exited */ }
  stub.close();
  if (!keep) { rmSync(profile, { recursive: true, force: true }); rmSync(workspace, { recursive: true, force: true }); } else log(`kept profile ${profile}`);
}

try {
  const candidates = [join(userData, "communication.json"), join(userData, "communication.dev.json")];
  const deadline = Date.now() + 150000;
  while (!candidates.some(existsSync) && Date.now() < deadline) await sleep(500);
  const discovery = candidates.find(existsSync) ?? candidates[0];
  check(existsSync(discovery), "dev AnyCode published the Sessions API discovery file");
  chmodSync(discovery, 0o600);
  if (process.argv.includes("--hold")) { log(`holding; profile ${profile}`); await sleep(900000); }

  shim = spawn(process.execPath, [shimFile, "--discovery", discovery, "--engine", "core"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  shim.stderr.on("data", (d) => { stderr += d; });
  const updates = [];
  const conn = new ClientSideConnection(
    () => ({ async sessionUpdate(p) { updates.push(p.update); }, async requestPermission() { return { outcome: { outcome: "cancelled" } }; } }),
    ndJsonStream(Writable.toWeb(shim.stdin), Readable.toWeb(shim.stdout)),
  );
  const init = await conn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  check(init.agentInfo?.name === "anycode", "initialize answered");
  // The app may still be booting its Sessions API; retry session/new briefly.
  let session;
  for (let i = 0; i < 30 && !session; i += 1) {
    try { session = await conn.newSession({ cwd: workspace, mcpServers: [] }); } catch (e) { if (i === 29) throw e; await sleep(2000); }
  }
  check(typeof session.sessionId === "string", "session/new returned a session");
  log(`configOptions: ${(session.configOptions ?? []).map((o) => `${o.id}=${o.currentValue}`).join(", ")}`);
  check((session.configOptions ?? []).some((o) => o.id === "engine"), "engine selector present from the real catalog");

  // The provider readiness check finishes shortly after boot; a refused create_session leaves the draft intact.
  let result;
  for (let i = 0; !result; i += 1) {
    try { result = await conn.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Say hello." }] }); }
    catch (e) { if (i >= 20 || !String(e?.message).includes("not_ready")) throw e; log(`create_session not ready yet (${i + 1}); retrying`); await sleep(3000); }
  }
  const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content?.text ?? "").join("");
  log(`stopReason=${result.stopReason}; streamed text=${JSON.stringify(text)}`);
  check(result.stopReason === "end_turn", "prompt finished with end_turn");
  check(text.includes("Stub answer from the smoke model."), "text streamed from the real turn");
  check(!stderr.includes(JSON.parse(readFileSync(discovery, "utf8")).token), "token absent from shim stderr");
  log(`stub saw: ${[...new Set(stubRequests)].join("; ")}`);
  console.log("SMOKE OK");
} catch (error) {
  console.error(`SMOKE FAILED: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
  process.exitCode = 1;
} finally {
  await teardown();
}
