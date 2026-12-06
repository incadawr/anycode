import { EventEmitter } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@anycode/core/communication-mcp";
import { SqlitePersistenceAdapter } from "@anycode/core/persistence";
import { createSessionRuntime, type SessionRuntimeDeps } from "./create-session-runtime.js";
import { Vault } from "../vault.js";
import { mcpSecretKey } from "../../shared/mcp-secrets.js";

it("creates through MCP, fences old hosts and resumes only open roots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-runtime-"));
  const workspace = join(dir, "project"); await mkdir(workspace);
  const dbPath = join(dir, "sessions.sqlite"); const calls: string[][] = []; const forkEnvs: NodeJS.ProcessEnv[] = []; const approvalAtDelivery: boolean[] = [];
  let old = [{ pid: 123, sessionId: "old" }], now = 0, terminated = 0, exitNaturally = false;
  const oldEnv = { ...process.env };
  process.env.ANYCODE_API_KEY = "test-key"; process.env.ANYCODE_MODEL = "test-model";
  const deps: SessionRuntimeDeps = {
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath, hostEntry: "/fake.js",
    safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
    getWindow: () => null, appVersion: "test", isPackaged: false, closeLastRootAllowed: true, log: () => {},
    hostLiveness: { listLiveHosts: async () => old, terminate: async () => { terminated++; old = []; } },
    fenceOptions: { graceMs: 200, pollMs: 100, now: () => now, sleep: async ms => { now += ms; if (exitNaturally) old = []; } },
    serverConfig: { projects: [{ path: workspace, trusted: true, agentsMayOpen: true }], approvals: { externalByDefault: true }, communication: { port: 0, discoveryFile: join(dir, "custom-discovery.json") } },
    fork: (_entry, args, opts) => {
      calls.push(args); forkEnvs.push(opts.env);
      class FakeHost extends EventEmitter {
        pid = 1234; stdout = null; stderr = null;
        postMessage(message: { type?: string; requestId?: string; operation?: string; payload?: unknown }) {
          if (message.type === "shutdown") queueMicrotask(() => this.emit("exit", 0));
          if (message.type === "communication_request") {
            if (message.operation === "send_message") approvalAtDelivery.push(JSON.parse(readFileSync(join(dir, "communication-approvals.json"), "utf8"))[args[1]!] === true);
            const result = message.operation === "send_message" ? { state: "queued", envelope: message.payload } : { state: "idle" };
            queueMicrotask(() => this.emit("message", { type: "communication_response", requestId: message.requestId, result }));
          }
        }
        kill() { this.emit("exit", 0); return true; }
      }
      const host = new FakeHost();
      void (async () => {
        if (args[0] === "--session") { const db = new SqlitePersistenceAdapter(dbPath); await db.createSession({ id: args[1]!, workspace: realpathSync(workspace), model: "test-model", mode: "build" }); await db.close(); }
        host.emit("spawn");
      })();
      // I-1 exposes on/once but deliberately no removeListener.
      return { get pid() { return host.pid; }, stdout: null, stderr: null,
        postMessage: (message: { type?: string; requestId?: string; operation?: string; payload?: unknown }) => host.postMessage(message),
        on: (event: string, callback: (...args: any[]) => void) => { host.on(event, callback); },
        once: (event: string, callback: (...args: any[]) => void) => { host.once(event, callback); },
        kill: () => host.kill() };
    },
  };
  let runtime = createSessionRuntime(deps); let client: Client | undefined;
  try {
    await runtime.start(); expect(terminated).toBe(1);
    const discovery = JSON.parse(await readFile(join(dir, "custom-discovery.json"), "utf8"));
    client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
    const result = await client.callTool({ name: "create_session", arguments: { workspace, firstMessage: "hello" } });
    expect(result.isError).not.toBe(true);
    expect(approvalAtDelivery).toEqual([true]);
    expect(await readFile(join(dir, "custom-discovery.json.messages"), "utf8")).toContain("hello");
    const id = calls[0]![1]!; expect(calls[0]).toContain("--session");
    expect(forkEnvs[0]).toMatchObject({ ANYCODE_DB_PATH: dbPath, ANYCODE_SETTINGS_PATH: deps.settingsPath });
    expect(forkEnvs[0]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "1" });
    expect(forkEnvs[0]!.ANYCODE_WORKSPACE_TRUST_ONCE).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(await readFile(join(dir, "communication-approvals.json"), "utf8"))[id]).toBe(true);
    await client.close(); client = undefined; await runtime.shutdown();
    process.env.ANYCODE_API_KEY = "test-key"; old = [{ pid: 456, sessionId: id }]; exitNaturally = true;
    runtime = createSessionRuntime(deps); await runtime.start();
    expect(terminated).toBe(1);
    expect(calls.some(args => args[0] === "--resume" && args[1] === id)).toBe(true);
    expect(forkEnvs[1]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "1" });
    const restartedDiscovery = JSON.parse(await readFile(join(dir, "custom-discovery.json"), "utf8"));
    client = new Client({ name: "test-restarted", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(restartedDiscovery.url), { requestInit: { headers: { Authorization: `Bearer ${restartedDiscovery.token}` } } }));
    const closed = await client.callTool({ name: "close_session", arguments: { sessionId: id } });
    expect(closed.isError).not.toBe(true);
    await client.close(); client = undefined;
    await runtime.shutdown(); process.env.ANYCODE_API_KEY = "test-key"; runtime = createSessionRuntime(deps); await runtime.start();
    expect(calls.filter(args => args[0] === "--resume" && args[1] === id)).toHaveLength(1);
  } finally { await client?.close(); await runtime.shutdown().catch(() => {}); process.env = oldEnv; await rm(dir, { recursive: true, force: true }); }
}, 30000);

it("uses desktop dependencies without server flags and shuts them down in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-session-runtime-"));
  const events: string[] = [];
  const calls: Array<{ entry: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  class Host extends EventEmitter {
    pid = 1234;
    postMessage(message: { type?: string }) { if (message.type === "shutdown") queueMicrotask(() => this.emit("exit", 0)); }
    kill() { this.emit("exit", 0); return true; }
  }
  const runtime = createSessionRuntime({
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath: ":memory:", hostEntry: "/desktop-host.js",
    safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
    getWindow: () => null, appVersion: "desktop", isPackaged: false, closeLastRootAllowed: false, log: () => {},
    hostLiveness: { listLiveHosts: async () => { events.push("fence"); return []; }, terminate: async () => { throw new Error("unexpected terminate"); } },
    fork: (entry, args, opts) => { calls.push({ entry, args, env: opts.env }); const host = new Host(); queueMicrotask(() => host.emit("spawn")); return host; },
    desktop: {
      managerDeps: () => ({ env: () => ({ DESKTOP_ENV: "yes" }) }),
      communicationDeps: () => ({ logger: { error: () => {} }, env: () => undefined, isSessionExposed: () => false }),
      shutdownAdditional: async () => { events.push("additional"); },
      closePersistence: async () => { events.push("persistence"); },
    },
  });
  try {
    await runtime.start();
    expect(events).toEqual(["fence", "fence"]);
    expect(runtime.communication).not.toBeNull();
    const created = runtime.manager!.createTab({ workspace: dir, sessionId: "desktop-root", resume: false });
    expect(created.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ entry: "/desktop-host.js", env: { DESKTOP_ENV: "yes" } });
    expect(calls[0]!.args).toContain("--session");
    expect(calls[0]!.args).not.toContain("--server-instance");
    if (!created.ok) throw new Error("tab creation failed");
    expect(await runtime.manager!.closeTab(created.tab.tabId)).toMatchObject({ ok: false });
    await runtime.shutdown();
    expect(events.slice(-2)).toEqual(["additional", "persistence"]);
  } finally { await runtime.shutdown().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
});

it("uses the injected vault and live project policy for API admission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-policy-"));
  const workspace = join(dir, "project"); await mkdir(workspace);
  await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { test: { command: "node", env: { TOKEN: "${secret:TOKEN}" } } } }));
  const safeStorage = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" };
  const vault = new Vault({ safeStorage, secretsPath: join(dir, "injected-vault.json") });
  expect(await vault.setSecret(mcpSecretKey("TOKEN"), "from-injected-vault", { allowWeak: true })).toEqual({ ok: true });
  const oldEnv = { ...process.env }; process.env.ANYCODE_API_KEY = "test-key"; process.env.ANYCODE_MODEL = "test-model";
  const dbPath = join(dir, "sessions.sqlite"); const envs: NodeJS.ProcessEnv[] = [];
  const hosts: EventEmitter[] = [];
  let allow = true, trust = true;
  const runtime = createSessionRuntime({
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath, hostEntry: "/fake.js", safeStorage, vault,
    getWindow: () => null, appVersion: "test", isPackaged: false, closeLastRootAllowed: true, log: () => {},
    hostLiveness: { listLiveHosts: async () => [], terminate: async () => {} },
    projectPolicy: { allowedWorkspaces: [workspace], isTrusted: path => trust && realpathSync(path) === realpathSync(workspace), agentsMayOpen: path => allow && realpathSync(path) === realpathSync(workspace) },
    serverConfig: { projects: [{ path: workspace, trusted: false, agentsMayOpen: false }], approvals: { externalByDefault: false }, communication: { port: 0, discoveryFile: join(dir, "discovery.json") } },
    fork: (_entry, args, opts) => {
      envs.push(opts.env);
      class Host extends EventEmitter {
        pid = 1234;
        postMessage(message: { type?: string }) { if (message.type === "shutdown") queueMicrotask(() => this.emit("exit", 0)); }
        kill() { this.emit("exit", 0); return true; }
      }
      const host = new Host();
      hosts.push(host);
      void (async () => { if (args[0] === "--session") { const db = new SqlitePersistenceAdapter(dbPath); await db.createSession({ id: args[1]!, workspace: realpathSync(workspace), model: "test-model", mode: "build" }); await db.close(); } host.emit("spawn"); })();
      return { get pid() { return host.pid; }, postMessage: (message: { type?: string }) => host.postMessage(message),
        on: (event: string, callback: (...args: any[]) => void) => { host.on(event, callback); },
        once: (event: string, callback: (...args: any[]) => void) => { host.once(event, callback); }, kill: () => host.kill() };
    },
  });
  let client: Client | undefined;
  try {
    await runtime.start();
    const discovery = JSON.parse(await readFile(join(dir, "discovery.json"), "utf8"));
    client = new Client({ name: "policy-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
    const created = await client.callTool({ name: "create_session", arguments: { workspace } });
    expect(created.isError).not.toBe(true);
    expect(JSON.parse(envs[0]!.ANYCODE_MCP_SECRETS!)).toEqual({ TOKEN: "from-injected-vault" });
    expect(envs[0]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "1" });
    hosts[0]!.emit("exit", 1);
    expect(envs[1]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "2" });
    allow = false;
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).toBe(true);
    allow = true; trust = false;
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).toBe(true);
    expect(envs).toHaveLength(2);
  } finally { await client?.close(); await runtime.shutdown().catch(() => {}); process.env = oldEnv; await rm(dir, { recursive: true, force: true }); }
}, 30000);
