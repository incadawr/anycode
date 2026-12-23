import { EventEmitter } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NodeFileSystemAdapter } from "@anycode/core";
import { collectProjectSpawnConfig, defaultTrustStorePath, writeTrustDecision } from "@anycode/core/workspace-trust";
import { establishHostWorkspaceTrust } from "../../host/workspace-trust.js";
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
  process.env.ANYCODE_PERF_DIR = join(dir, "ambient-perf");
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
    expect(forkEnvs[0]!.ANYCODE_PERF_DIR).toBeUndefined();
    expect(forkEnvs[0]!.ANYCODE_WORKSPACE_TRUST_ONCE).toBeUndefined();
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
  const perfRecord = vi.fn();
  const runtime = createSessionRuntime({
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath: ":memory:", hostEntry: "/desktop-host.js",
    safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
    getWindow: () => null, appVersion: "desktop", isPackaged: false, closeLastRootAllowed: false, log: () => {},
    hostLiveness: { listLiveHosts: async () => { events.push("fence"); return []; }, terminate: async () => { throw new Error("unexpected terminate"); } },
    fork: (entry, args, opts) => { calls.push({ entry, args, env: opts.env }); const host = new Host(); queueMicrotask(() => host.emit("spawn")); return host; },
    desktop: {
      managerDeps: () => ({ env: () => ({ DESKTOP_ENV: "yes" }), perfRecord, perfDirectory: () => join(dir, "perf") }),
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
    expect(calls[0]).toMatchObject({ entry: "/desktop-host.js", env: { DESKTOP_ENV: "yes", ANYCODE_PERF_DIR: join(dir, "perf") } });
    expect(calls[0]!.args).toContain("--session");
    expect(calls[0]!.args).not.toContain("--server-instance");
    if (!created.ok) throw new Error("tab creation failed");
    expect(await runtime.manager!.closeTab(created.tab.tabId)).toMatchObject({ ok: false });
    await runtime.shutdown();
    expect(perfRecord).toHaveBeenCalledWith(expect.objectContaining({ t: "hostStartup", outcome: "closed" }));
    expect(events.slice(-2)).toEqual(["additional", "persistence"]);
  } finally { await runtime.shutdown().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
});

it.each([
  { stalled: false, disposeWaitMs: 5_000 },
  { stalled: true, disposeWaitMs: 1_000 },
])("desktop shutdown gets past a dispose and an additional shutdown that never settle (stalled: $stalled)", async ({ stalled, disposeWaitMs }) => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-session-shutdown-"));
  const events: string[] = [];
  const expired: string[] = [];
  class Host extends EventEmitter {
    pid = 1234;
    postMessage(message: { type?: string }) { if (message.type === "shutdown") { events.push("hosts"); queueMicrotask(() => this.emit("exit", 0)); } }
    kill() { this.emit("exit", 0); return true; }
  }
  const never = () => new Promise<void>(() => {});
  const runtime = createSessionRuntime({
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath: ":memory:", hostEntry: "/desktop-host.js",
    safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
    getWindow: () => null, appVersion: "desktop", isPackaged: false, closeLastRootAllowed: false, log: () => {},
    hostLiveness: { listLiveHosts: async () => [], terminate: async () => {} },
    fork: () => { const host = new Host(); queueMicrotask(() => host.emit("spawn")); return host; },
    desktop: {
      managerDeps: () => ({ env: () => ({}) }),
      communicationDeps: () => ({ logger: { error: () => {} }, env: () => undefined, isSessionExposed: () => false }),
      shutdownAdditional: () => { events.push("additional"); return never(); },
      closePersistence: async () => { events.push("persistence"); },
      logDeadline: line => expired.push(line),
    },
  });
  try {
    await runtime.start();
    expect(runtime.manager!.createTab({ workspace: dir, sessionId: "desktop-root", resume: false }).ok).toBe(true);
    runtime.communication!.dispose = () => { events.push("dispose"); return never(); };
    vi.useFakeTimers();
    const stopping = runtime.shutdown({ stalled });
    await vi.advanceTimersByTimeAsync(disposeWaitMs - 1);
    expect(events).toEqual(["dispose"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["dispose", "hosts", "additional"]);
    await vi.advanceTimersByTimeAsync(7_000 + 2_000);
    await stopping;
    expect(events).toEqual(["dispose", "hosts", "additional", "persistence"]);
    expect(expired).toEqual([
      "[main] shutdown step timed out: communication dispose",
      "[main] shutdown step timed out: additional shutdown",
      "[main] shutdown step timed out: communication dispose after hosts",
    ]);
  } finally { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); }
});

it("uses the injected vault and live project policy for API admission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-policy-"));
  const workspace = join(dir, "project"); await mkdir(workspace);
  await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { test: { command: "node", env: { TOKEN: "${secret:TOKEN}" } } } }));
  const safeStorage = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" };
  const vault = new Vault({ safeStorage, secretsPath: join(dir, "injected-vault.json") });
  expect(await vault.setSecret(mcpSecretKey("TOKEN"), "from-injected-vault", { allowWeak: true })).toEqual({ ok: true });
  const oldEnv = { ...process.env }; process.env.HOME = dir; process.env.ANYCODE_API_KEY = "test-key"; process.env.ANYCODE_MODEL = "test-model";
  await mkdir(join(dir, ".anycode"));
  const fs = new NodeFileSystemAdapter();
  const storePath = defaultTrustStorePath(dir);
  const configHash = async () => (await collectProjectSpawnConfig(fs, realpathSync(workspace), dir)).hash;
  await writeTrustDecision(fs, storePath, realpathSync(workspace), "trusted", await configHash());
  expect((await establishHostWorkspaceTrust(fs, { workspace: realpathSync(workspace), home: dir, env: {}, realpathSync })).projectTrusted).toBe(true);
  const secretReads = vi.spyOn(vault, "getMcpSecretValues");
  expect(await vault.listMcpSecretNames()).toContain("TOKEN");
  const secretLists = vi.spyOn(vault, "listMcpSecretNames");
  const dbPath = join(dir, "sessions.sqlite"); const envs: NodeJS.ProcessEnv[] = [];
  const hosts: EventEmitter[] = [];
  let allow = true, trust = true;
  const deps: SessionRuntimeDeps = {
    dataDir: dir, settingsPath: join(dir, "settings.json"), dbPath, hostEntry: "/fake.js", safeStorage, vault, home: () => dir,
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
  };
  let runtime = createSessionRuntime(deps);
  let client: Client | undefined;
  try {
    await runtime.start();
    const discovery = JSON.parse(await readFile(join(dir, "discovery.json"), "utf8"));
    client = new Client({ name: "policy-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
    const created = await client.callTool({ name: "create_session", arguments: { workspace } });
    expect(created.isError).not.toBe(true);
    expect(secretReads).toHaveBeenCalled();
    expect(JSON.parse(envs[0]!.ANYCODE_MCP_SECRETS!)).toEqual({ TOKEN: "from-injected-vault" });
    expect((await establishHostWorkspaceTrust(fs, { workspace: realpathSync(workspace), home: dir, env: envs[0]!, realpathSync })).projectTrusted).toBe(true);
    expect(envs[0]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "1" });
    hosts[0]!.emit("exit", 1);
    await vi.waitFor(() => expect(envs).toHaveLength(2));
    expect(envs[1]).toMatchObject({ ANYCODE_ENGINE: "core", ANYCODE_HOST_GENERATION: "2" });
    expect(JSON.parse(envs[1]!.ANYCODE_MCP_SECRETS!)).toEqual({ TOKEN: "from-injected-vault" });
    expect((await establishHostWorkspaceTrust(fs, { workspace: realpathSync(workspace), home: dir, env: envs[1]!, realpathSync })).projectTrusted).toBe(true);
    await mkdir(join(workspace, ".anycode"));
    await writeFile(join(workspace, ".anycode", "config.json"), JSON.stringify({ hooks: { PreToolUse: [{ command: "changed-hook" }] } }));
    const readsBeforeChange = secretReads.mock.calls.length;
    const listsBeforeChange = secretLists.mock.calls.length;
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).not.toBe(true);
    expect(envs[2]!.ANYCODE_MCP_SECRETS).toBeUndefined();
    expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env: envs[2]!, realpathSync })).projectTrusted).toBe(false);
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    await client.close(); client = undefined; await runtime.shutdown();
    process.env.ANYCODE_API_KEY = "test-key";
    runtime = createSessionRuntime(deps); await runtime.start();
    expect(envs).toHaveLength(5);
    for (const env of envs.slice(3)) {
      expect(env.ANYCODE_MCP_SECRETS).toBeUndefined();
      expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env, realpathSync })).projectTrusted).toBe(false);
    }
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    const hookDiscovery = JSON.parse(await readFile(join(dir, "discovery.json"), "utf8"));
    client = new Client({ name: "policy-changed-hooks", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(hookDiscovery.url), { requestInit: { headers: { Authorization: `Bearer ${hookDiscovery.token}` } } }));
    await writeFile(join(workspace, ".anycode", "config.json"), JSON.stringify({ hooks: {} }));
    await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { test: { command: "changed-mcp", env: { TOKEN: "${secret:TOKEN}" } } } }));
    const changed = await client.callTool({ name: "create_session", arguments: { workspace } });
    expect(changed.isError).not.toBe(true);
    expect(envs[5]!.ANYCODE_MCP_SECRETS).toBeUndefined();
    expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env: envs[5]!, realpathSync })).projectTrusted).toBe(false);
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    hosts[3]!.emit("exit", 1);
    await vi.waitFor(() => expect(envs).toHaveLength(7));
    expect(envs[6]!.ANYCODE_MCP_SECRETS).toBeUndefined();
    expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env: envs[6]!, realpathSync })).projectTrusted).toBe(false);
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    await client.close(); client = undefined; await runtime.shutdown();
    process.env.ANYCODE_API_KEY = "test-key";
    runtime = createSessionRuntime(deps); await runtime.start();
    expect(envs).toHaveLength(10);
    for (const env of envs.slice(7)) {
      expect(env.ANYCODE_MCP_SECRETS).toBeUndefined();
      expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env, realpathSync })).projectTrusted).toBe(false);
    }
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    await writeTrustDecision(fs, storePath, realpathSync(workspace), "denied", await configHash());
    await runtime.shutdown(); process.env.ANYCODE_API_KEY = "test-key";
    runtime = createSessionRuntime(deps); await runtime.start();
    expect(envs).toHaveLength(13);
    for (const env of envs.slice(10)) {
      expect(env.ANYCODE_MCP_SECRETS).toBeUndefined();
      expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env, realpathSync })).projectTrusted).toBe(false);
    }
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    const restarted = JSON.parse(await readFile(join(dir, "discovery.json"), "utf8"));
    client = new Client({ name: "policy-denied", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(restarted.url), { requestInit: { headers: { Authorization: `Bearer ${restarted.token}` } } }));
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).not.toBe(true);
    expect(envs[13]!.ANYCODE_MCP_SECRETS).toBeUndefined();
    expect((await establishHostWorkspaceTrust(fs, { workspace, home: dir, env: envs[13]!, realpathSync })).projectTrusted).toBe(false);
    expect(secretReads).toHaveBeenCalledTimes(readsBeforeChange);
    expect(secretLists).toHaveBeenCalledTimes(listsBeforeChange);
    allow = false;
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).toBe(true);
    allow = true; trust = false;
    expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).toBe(true);
    expect(envs).toHaveLength(14);
    allow = true; trust = true;
    await writeTrustDecision(fs, storePath, realpathSync(workspace), "trusted", await configHash());
    for (let i = 0; i < 2; i++) expect((await client.callTool({ name: "create_session", arguments: { workspace } })).isError).not.toBe(true);
    expect(envs).toHaveLength(16);
    hosts[hosts.length - 2]!.emit("exit", 1);
    hosts[hosts.length - 1]!.emit("exit", 1);
    await vi.waitFor(() => expect(envs).toHaveLength(18));
    for (const env of envs.slice(14)) expect(JSON.parse(env.ANYCODE_MCP_SECRETS!)).toEqual({ TOKEN: "from-injected-vault" });
  } finally { await client?.close(); await runtime.shutdown().catch(() => {}); process.env = oldEnv; await rm(dir, { recursive: true, force: true }); }
}, 30000);
