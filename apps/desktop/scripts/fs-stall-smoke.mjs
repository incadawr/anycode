/**
 * Main-process file system stall smoke (macOS and Linux). Run `pnpm build` first.
 *
 * Launches the built, unpackaged app with `--inspect`, then blocks the whole
 * libuv pool of MAIN with four reads of FIFOs that have no writer. No product
 * test hook is involved.
 *
 * CLI: [--only name,name] [--png-dir DIR] [--keep]. Exit 0 PASS, 1 FAIL.
 * Every path of every launch is inside a fresh temp directory. The script only
 * signals processes it spawned itself, plus the crash handlers those launches
 * detached (identified by the run's own temp root). It never matches by name.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEngineSmokeFixtures } from "./engine-smoke-fixtures.mjs";
import { inside, peerEnv, wait } from "./session-peers-smoke.mjs";
import { smokeElectronSwitches } from "./smoke-electron-launch.mjs";
import { smokeProviderProfile } from "./smoke-provider-profile.mjs";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electronBinary = createRequire(join(desktop, "package.json"))("electron");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (since) => Math.round((Date.now() - since) / 100) / 10;

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = option("--only")?.split(",");
const pngDir = option("--png-dir") && resolve(option("--png-dir"));
const keep = args.includes("--keep");

const PATH_VARS = [
  "ANYCODE_USER_DATA_DIR", "ANYCODE_SETTINGS_PATH", "ANYCODE_SECRETS_PATH", "ANYCODE_DB_PATH", "ANYCODE_AUTOMATION_INFO",
  "ANYCODE_SUBAGENTS_HOME", "ANYCODE_PROFILE_HOME", "ANYCODE_CODEX_PROFILES_HOME", "ANYCODE_MCP_IMPORT_HOME",
  "ANYCODE_SKILLS_IMPORT_HOME", "ANYCODE_TELEMETRY_DIR", "ANYCODE_CODEX_BIN", "ANYCODE_CLAUDE_BIN", "CODEX_HOME",
  "CLAUDE_CONFIG_DIR", "HOME",
];

async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** Node inspector client for MAIN. `expectedPid` ties the socket to our own child. */
async function inspect(port, expectedPid) {
  const url = await wait(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())[0]?.webSocketDebuggerUrl; } catch { return undefined; }
  });
  const socket = new WebSocket(url);
  await new Promise((r, reject) => { socket.onopen = r; socket.onerror = () => reject(new Error("Inspector socket failed")); });
  let nextId = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const evaluate = async (expression) => {
    const id = ++nextId;
    const reply = await new Promise((r, reject) => {
      const timer = setTimeout(() => reject(new Error(`Inspector timed out: ${expression.slice(0, 80)}`)), 30_000);
      pending.set(id, (message) => { clearTimeout(timer); r(message); });
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", // Holding the promise keeps V8 from collecting it mid-await.
        params: { expression: `(() => { const held = (globalThis.__held ??= []); const value = Promise.resolve(${expression}); held.push(value); return value; })()`, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true } }));
    });
    if (reply.error || reply.result.exceptionDetails) throw new Error(`Inspector evaluation failed: ${JSON.stringify(reply.error ?? reply.result.exceptionDetails).slice(0, 600)}`);
    return reply.result.result.value;
  };
  // The first evaluation can race the startup of MAIN.
  const pid = await wait(() => evaluate("process.pid").catch(() => undefined));
  if (expectedPid !== undefined) assert.equal(pid, expectedPid, "Inspector belongs to another process");
  return { pid, evaluate, close: () => socket.close() };
}

const ELECTRON = `process.getBuiltinModule("module").createRequire(${JSON.stringify(join(desktop, "package.json"))})("electron")`;

function findFiles(root, name, found = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) findFiles(path, name, found);
    else if (entry.name === name) found.push(path);
  }
  return found;
}

/**
 * One isolated profile with one running app. `gate: false` drops the strict
 * fresh-root startup gate (it refuses a second start on the same root, which
 * a relaunch is); every path override stays.
 */
async function startApp({ gate = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "anycode-fsstall-")));
  const path = (leaf) => inside(root, join(root, leaf));
  const fixtures = await createEngineSmokeFixtures(root);
  const provider = smokeProviderProfile("custom:local", "core-model", { credentialFromEnv: true });
  provider.custom = [{ id: "custom:local", name: "Fixture", baseUrl: fixtures.baseUrl, kind: "openai-compatible", models: ["core-model"] }];
  Object.assign(provider.connections[0], { baseUrl: fixtures.baseUrl, transport: "openai-chat-completions", authOptional: true, modelOverrides: { "core-model": { contextWindowTokens: 128000 } } });
  writeFileSync(path("settings.json"), JSON.stringify({ version: 2, provider, tools: {}, permissions: { alwaysAllow: [] }, security: { allowWeakSecretStorage: false, trustedBinaries: fixtures.consents }, ui: { theme: "dark" } }));
  writeFileSync(path("unavailable-engine"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

  const env = peerEnv(process.env, root, fixtures.binaries);
  if (!gate) delete env.ANYCODE_ISOLATED_SMOKE;
  // A missing override would let the dev app write the owner's real files.
  assert.equal(env.ANYCODE_AUTOMATION, "1");
  for (const key of PATH_VARS) {
    assert(env[key], `${key} is not set`);
    if (key !== "HOME") inside(root, env[key]); else assert.equal(env[key], root);
  }

  const port = await freePort();
  const output = [];
  const child = spawn(electronBinary, [desktop, ...smokeElectronSwitches(), "--remote-debugging-port=0", `--inspect=127.0.0.1:${port}`], { cwd: desktop, env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => output.push(String(chunk)));
  const exit = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal, at: Date.now() })));
  const running = () => child.exitCode === null && child.signalCode === null;

  const fifos = [];
  let main;
  let stalled = false;
  const app = {
    root, path, child, exit, running, fixtures, port,
    output: () => output.join(""),
    get main() { return main; },
    renderer: (expression) => main.evaluate(`${ELECTRON}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(expression)}, true)`),
    log: () => findFiles(root, "anycode.log").map((file) => readFileSync(file, "utf8")).join(""),
    /** Four reads that never finish = the whole default libuv pool. */
    async stall() {
      for (let i = 0; i < 4; i += 1) {
        const fifo = path(`fifo-${fifos.length}`);
        execFileSync("/usr/bin/mkfifo", [fifo]);
        fifos.push(fifo);
      }
      await main.evaluate(`(() => { const fs = process.getBuiltinModule("fs"); globalThis.__stall = ${JSON.stringify(fifos)}.map((p) => fs.promises.open(p, "r")); return true; })()`);
      stalled = true;
      // Proof that the pool is really blocked, not only that the calls were made.
      const answered = await main.evaluate(`Promise.race([process.getBuiltinModule("fs").promises.stat(${JSON.stringify(root)}).then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))])`);
      assert.equal(answered, false, "async fs still answers: the stall did not take");
    },
    async release() {
      // A non-blocking writer succeeds only once a reader is waiting.
      const writers = [];
      const left = [...fifos];
      await wait(async () => {
        for (const fifo of [...left]) {
          try { writers.push(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); left.splice(left.indexOf(fifo), 1); } catch (error) { if (error.code !== "ENXIO") throw error; }
        }
        return left.length === 0;
      });
      await main.evaluate("Promise.all(globalThis.__stall).then((handles) => Promise.all(handles.map((h) => h.close()))).then(() => true)");
      for (const fd of writers) closeSync(fd);
      stalled = false;
    },
    /** Asks the app to quit the way Cmd-Q does, then measures until the process is gone. */
    async quit({ times = 1, limitMs = 90_000 } = {}) {
      await main.evaluate(`(() => { const { app } = ${ELECTRON}; for (let i = 0; i < ${times}; i += 1) setTimeout(() => app.quit(), 100 + i * 100); return true; })()`);
      const asked = Date.now();
      // An attached inspector client would hold the exit.
      main.close();
      const result = await Promise.race([exit, sleep(limitMs).then(() => null)]);
      assert(result, `the app is still running ${limitMs / 1000}s after quit`);
      return { code: result.code, signal: result.signal, seconds: Math.round((result.at - asked) / 100) / 10 };
    },
    async dispose() {
      if (running()) { child.kill("SIGKILL"); await exit; }
      // Readers of a dead process are gone; nothing else holds the FIFOs.
      fixtures.fixture.closeAllConnections();
      await new Promise((r) => fixtures.fixture.close(r));
      // Crashpad handlers detach from the app. Ours carry this run's unique temp root.
      for (const line of execFileSync("/bin/ps", ["-Ao", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\n")) {
        if (line.includes(`--database=${root}/`)) try { process.kill(Number.parseInt(line, 10), "SIGTERM"); } catch { /* already gone */ }
      }
      if (keep) console.log(`  kept profile: ${root}`);
      else rmSync(root, { recursive: true, force: true });
    },
    reconnect: async (expectedPid) => { main = await inspect(port, expectedPid); return main; },
    get isStalled() { return stalled; },
  };
  try {
    await app.reconnect(child.pid);
    await wait(() => app.renderer("typeof window.anycode?.createTab === 'function'").catch(() => false), 60_000);
  } catch (error) {
    console.error(app.output().slice(-4000));
    await app.dispose();
    throw error;
  }
  return app;
}

/** Sessions API on, one shared Core tab as the recipient. */
async function exposeRecipient(app) {
  const workspace = app.path("A");
  mkdirSync(workspace);
  const hash = createHash("sha256").update(JSON.stringify({ items: [], version: 1 })).digest("hex");
  mkdirSync(app.path(".anycode"), { recursive: true });
  writeFileSync(app.path(".anycode/workspace-trust.json"), JSON.stringify({ version: 1, folders: { [workspace]: { decision: "trusted", hash, decidedAt: new Date().toISOString() } } }), { mode: 0o600 });
  const call = (expression) => app.renderer(expression);
  const tab = await call(`window.anycode.createTab(${JSON.stringify({ kind: "new", workspace, engine: "core" })})`);
  assert(tab.ok, `createTab failed: ${JSON.stringify(tab)}`);
  assert((await call("window.anycode.communication.setEnabled(true)")).ok, "Sessions API did not start");
  assert((await call(`window.anycode.communication.agentProjectsSet(${JSON.stringify(workspace)}, true)`)).ok, "project switch failed");
  await wait(async () => (await call(`window.anycode.communication.setSessionAccess(${JSON.stringify(tab.tabId)}, true)`)).ok);
  const discovery = findFiles(app.root, "communication.json")[0];
  assert(discovery, "no discovery file inside the profile");
  const { url, token } = JSON.parse(readFileSync(discovery, "utf8"));
  const tool = async (name, input) => {
    const started = Date.now();
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(40_000), headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }) });
    const { result } = await response.json();
    const text = result.content[0].text;
    return { isError: result.isError === true, text, value: result.isError ? undefined : JSON.parse(text), seconds: seconds(started) };
  };
  const session = await wait(async () => (await tool("list_sessions", {})).value?.sessions[0], 60_000).catch(async (error) => { throw new Error(`${error.message}; list_sessions: ${(await tool("list_sessions", {})).text}; access: ${JSON.stringify(await call(`window.anycode.communication.setSessionAccess(${JSON.stringify(tab.tabId)}, true)`))}; status: ${JSON.stringify(await call("window.anycode.communication.get()"))}`); });
  // History is resent with every request: count the copies in the latest request that has any.
  const delivered = (nonce) => app.fixtures.providerInputs.map((messages) => messages.filter((message) => JSON.stringify(message).includes(nonce)).length).filter(Boolean).at(-1) ?? 0;
  // Warm-up: proves the delivery path works before anything is blocked.
  const warm = `warm-${randomUUID()}`;
  const first = await tool("send_message", { sessionId: session.sessionId, payload: warm, mode: "next_turn" });
  assert(!first.isError, first.text);
  await wait(() => delivered(warm) === 1);
  await wait(async () => (await tool("get_session_status", { sessionId: session.sessionId })).text.includes("idle"));
  return { sessionId: session.sessionId, tool, delivered, discovery };
}

/** Screenshot of this app's own window only, including a native sheet where the OS allows. */
async function screenshot(app, name, { native = false } = {}) {
  if (!pngDir) return;
  mkdirSync(pngDir, { recursive: true });
  const file = join(pngDir, `${name}.png`);
  if (native && process.platform === "darwin") {
    try {
      const source = await app.main.evaluate(`${ELECTRON}.BrowserWindow.getAllWindows()[0].getMediaSourceId()`);
      execFileSync("/usr/sbin/screencapture", ["-x", "-o", `-l${source.split(":")[1]}`, file], { timeout: 15_000, stdio: "pipe" });
      console.log(`  screenshot: ${file}`);
    } catch (error) { console.log(`  screenshot ${name} not taken: ${String(error.message).split("\n")[0]}`); }
    return;
  }
  const png = await app.main.evaluate(`${ELECTRON}.BrowserWindow.getAllWindows()[0].webContents.capturePage().then((image) => image.toPNG().toString("base64"))`);
  writeFileSync(file, Buffer.from(png, "base64"));
  console.log(`  screenshot: ${file}`);
}

const declared = (app) => /\[fs-watchdog\] stall \{/.test(app.log());
async function waitDeclared(app, since) {
  await wait(() => declared(app), 180_000);
  const record = JSON.parse(app.log().match(/\[fs-watchdog\] stall (\{.*\})/)[1]);
  console.log(`  declared after ${seconds(since)}s; markerExists=${record.markerExists}`);
  return record;
}

const scenarios = {
  async "control-quit"(app) {
    await exposeRecipient(app);
    const result = await app.quit();
    console.log(`  quit: ${result.seconds}s code=${result.code} signal=${result.signal}`);
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
  },

  async "quit-twice"(app) {
    const api = await exposeRecipient(app);
    const result = await app.quit({ times: 3 });
    console.log(`  quit x3: ${result.seconds}s code=${result.code} signal=${result.signal}`);
    assert.equal(result.code, 0);
    // Teardown disposes the Sessions API, which removes its discovery file.
    assert.equal(existsSync(api.discovery), false, "teardown was skipped");
  },

  /** Declaration, notice, page error, bounded send, release, retry, recovery. */
  async "stall-and-recover"(app) {
    const api = await exposeRecipient(app);
    await app.stall();
    const stalledAt = Date.now();

    const key = randomUUID();
    const nonce = `stalled-${randomUUID()}`;
    const request = { sessionId: api.sessionId, payload: nonce, mode: "next_turn", idempotencyKey: key };
    const failed = await api.tool("send_message", request);
    console.log(`  send_message answered in ${failed.seconds}s: ${failed.text}`);
    assert(failed.isError && failed.text.startsWith("storage_timeout:"), "expected storage_timeout");
    await sleep(2000);
    assert.equal(api.delivered(nonce), 0, "the recipient received a failed send");

    const opened = Date.now();
    const click = (pattern) => app.renderer(`(() => { const el = [...document.querySelectorAll('button, [role=tab], [role=menuitem]')].findLast((b) => ${pattern}.test((b.getAttribute('aria-label') || '') + '|' + b.textContent.trim())); el?.click(); return !!el; })()`);
    assert(await click("/^Settings\\||\\|Settings$/"), "Settings button not found");
    await wait(() => click("/\\|Sessions API$/"));
    await wait(() => app.renderer("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Retry')"), 30_000);
    console.log(`  Sessions API page shows Retry after ${seconds(opened)}s`);
    assert(seconds(opened) <= 15, "page error took too long");
    await screenshot(app, "sessions-api-error");

    const record = await waitDeclared(app, stalledAt);
    assert.equal(record.markerExists, false);
    await sleep(1500);
    await screenshot(app, "stall-notice", { native: true });

    await app.release();
    await wait(() => app.log().includes("[fs-watchdog] file system answered again"), 30_000);
    console.log(`  ${app.log().match(/\[fs-watchdog\] file system answered again[^\n]*/)[0]}`);
    const retried = await api.tool("send_message", request);
    assert(!retried.isError, retried.text);
    await wait(() => api.delivered(nonce) === 1);
    const again = await api.tool("send_message", request);
    assert(!again.isError, again.text);
    await sleep(3000);
    assert.equal(api.delivered(nonce), 1, "not delivered exactly once");
    console.log("  retry with the same key: delivered exactly once");
    const result = await app.quit();
    console.log(`  quit after recovery: ${result.seconds}s code=${result.code} signal=${result.signal}`);
  },

  async "declared-quit"(app) {
    await app.stall();
    await waitDeclared(app, Date.now());
    const result = await app.quit();
    console.log(`  quit while declared: ${result.seconds}s code=${result.code} signal=${result.signal}`);
    assert(result.seconds <= 15, "declared stall quit is too slow");
  },

  async "immediate-quit"(app) {
    await exposeRecipient(app);
    await app.stall();
    const result = await app.quit({ times: 2 });
    console.log(`  quit right after the stall: ${result.seconds}s code=${result.code} signal=${result.signal}`);
    assert(result.seconds <= 60, "undeclared stall quit is too slow");
  },

  /**
   * The notice's Restart answer, under a real stall. A native dialog cannot be
   * pressed by automation, so only `dialog.showMessageBox` of this one app is
   * replaced; relaunch, teardown and the quit helper are the real ones.
   */
  async "restart-answer"(app) {
    await app.stall();
    const old = app.child.pid;
    await app.main.evaluate(`(() => { const { dialog } = ${ELECTRON}; dialog.showMessageBox = (_window, options) => { process.stdout.write("[smoke] notice " + JSON.stringify({ title: options.title, message: options.message, buttons: options.buttons, defaultId: options.defaultId }) + "\\n"); return Promise.resolve({ response: 1 }); }; return true; })()`);
    // Left attached, the inspector would hold the exit.
    app.main.close();
    const stalledAt = Date.now();
    const result = await Promise.race([app.exit, sleep(200_000).then(() => null)]);
    assert(result, "the old process did not restart");
    console.log(`  ${app.output().match(/\[smoke\] notice[^\n]*/)?.[0]}`);
    console.log(`  old process gone ${seconds(stalledAt)}s after the stall (code=${result.code} signal=${result.signal})`);
    // The relaunched app keeps the arguments, so it serves the same inspector port.
    const next = await app.reconnect();
    assert.notEqual(next.pid, old);
    assert.equal(await next.evaluate("process.env.ANYCODE_SETTINGS_PATH"), app.path("settings.json"));
    console.log("  relaunched app is up on the same isolated profile");
    await wait(() => app.renderer("typeof window.anycode?.createTab === 'function'").catch(() => false), 60_000);
    await next.evaluate(`(() => { setTimeout(() => ${ELECTRON}.app.quit(), 100); return true; })()`);
    next.close();
    // Not our child: watch its inspector port close instead of signalling it.
    await wait(async () => { try { await fetch(`http://127.0.0.1:${app.port}/json/list`); return false; } catch { return true; } }, 90_000);
    console.log("  relaunched app quit");
  },
};

let failures = 0;
for (const [name, run] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  console.log(`RUN  ${name}`);
  let app;
  try {
    app = await startApp({ gate: name !== "restart-answer" });
    const outcome = await run(app);
    console.log(`${outcome === "SKIP" ? "SKIP" : "PASS"} ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.stack ?? error.message}`);
    if (app) console.log(app.output().split("\n").filter((line) => /fs-watchdog|shutdown|quit|Error|error/i.test(line)).slice(-30).join("\n"));
  } finally {
    await app?.dispose();
  }
}
process.exit(failures === 0 ? 0 : 1);
