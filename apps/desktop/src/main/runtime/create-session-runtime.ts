import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { access as fsAccess, readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NodeFileSystemAdapter } from "@anycode/core";
import { collectProjectSpawnConfig } from "@anycode/core/workspace-trust";
import type { AnycodeSettings } from "../../shared/settings.js";
import { connectionById } from "../../shared/settings.js";
import { loadSettings } from "../../settings/files.js";
import { TabHostManager, type HostForkFn, type TabHostManagerDeps, type WindowLike } from "../tabs.js";
import { Vault, type SafeStorageLike } from "../vault.js";
import { buildHostEnvFor } from "./build-host-env-for.js";
import { resolveCatalog, authKindFor, activeCredential, selectedTransportInfo } from "./provider-selection.js";
import { connectionSecretKey, computeProviderReady, snapshotBootEnv, scrubSecretEnv, type ProxyMaterializationDeps } from "../host-env.js";
import { resolveProviderSelection } from "../token-broker.js";
import { openSessionPersistence, sweepManagedWorktrees } from "./persistence-boot.js";
import { createSessionStores } from "./session-stores.js";
import { AgentRootRegistry } from "./agent-root-registry.js";
import { createDurableAgentSession, journalRootClose } from "./agent-session-lifecycle.js";
import { fencePreviousHosts, serverInstanceId, type HostLiveness } from "./host-liveness.js";
import { resolveResumePin } from "./resolve-resume-pin.js";
import { ensurePinnedEnv } from "./ensure-pinned-env.js";
import { rebuildProviderState } from "./rebuild-provider-state.js";
import { primeNewSessionPin } from "../session-pin.js";
import { createCommunicationController } from "../communication-controller.js";
import { closeSessionForAgent } from "../communication-close-session.js";
import { createSessionPeerAccess } from "../session-peer-access.js";
import { createSessionPeersHandler, type PeerHost } from "../session-peers.js";
import { createSessionPeerDrain } from "../session-peer-drain.js";
import { createSessionPeerReplies } from "../session-peer-replies.js";
import { createSessionPeerReplyCoordinator } from "../session-peer-reply-coordinator.js";
import type { CreateSessionByAgentDeps } from "../create-session-by-agent.js";
import type { CommunicationRecord } from "../communication-ledger.js";
import { createCommunicationBroker, type CommunicationBroker } from "../communication-broker.js";
import { startCommunicationServer } from "../communication-server.js";
import { McpSecretForkCache } from "../mcp-secret-fork-cache.js";
import { createFileActivityIngress } from "../file-activity-ingress.js";

export interface SessionRuntimeDeps {
  dataDir: string; settingsPath: string; dbPath: string; hostEntry: string;
  fork: (entry: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => unknown;
  safeStorage: SafeStorageLike; getWindow: () => null | unknown;
  appVersion: string; isPackaged: boolean; closeLastRootAllowed: boolean; log: (line: string) => void;
  hostLiveness: HostLiveness;
  proxy?: ProxyMaterializationDeps;
  createChannel?: TabHostManagerDeps["createChannel"];
  fenceOptions?: Parameters<typeof fencePreviousHosts>[2];
  serverConfig?: { communication: { port: number; discoveryFile: string }; projects: Array<{ path: string; trusted: boolean; agentsMayOpen: boolean }>; approvals: { externalByDefault: boolean } };
}
export interface SessionRuntime {
  readonly manager: TabHostManager | null;
  readonly communication: ReturnType<typeof createCommunicationController> | null;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

/** I-1 has no removeListener; multiplex it through one listener per event. */
function adaptHost(raw: ReturnType<HostForkFn>): ReturnType<HostForkFn> {
  const events = new EventEmitter();
  raw.on("message", message => events.emit("message", message));
  raw.on("spawn", () => events.emit("spawn"));
  raw.once("exit", code => events.emit("exit", code));
  Object.assign(events, {
    postMessage: (...args: Parameters<typeof raw.postMessage>) => raw.postMessage(...args),
    kill: () => raw.kill(),
  });
  Object.defineProperties(events, {
    pid: { get: () => raw.pid }, stdout: { get: () => raw.stdout }, stderr: { get: () => raw.stderr },
  });
  return events as unknown as ReturnType<HostForkFn>;
}

export function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  let manager: TabHostManager | null = null;
  let communication: ReturnType<typeof createCommunicationController> | null = null;
  let persistence: Awaited<ReturnType<typeof openSessionPersistence>> | null = null;
  let settings: AnycodeSettings;
  const stores = createSessionStores(deps.dataDir, deps.settingsPath, { externalApprovalsDefault: deps.serverConfig?.approvals.externalByDefault });
  const roots = new AgentRootRegistry(join(deps.dataDir, "agent-roots.json"));
  const opened = new Set<string>(); const openers = new Map<string, string>(); const titles = new Map<string, string>();
  let envs = new Map<string, NodeJS.ProcessEnv>();
  let activeEnv: NodeJS.ProcessEnv = {}; let providerReady = false;
  let drain: ReturnType<typeof createSessionPeerDrain> | undefined;
  let replies: ReturnType<typeof createSessionPeerReplies> | undefined;
  let broker: CommunicationBroker | undefined;
  let customBroker: Promise<CommunicationBroker> | undefined;
  const snapshots = new WeakMap<object, { sender: PeerHost; recipient: PeerHost }>();
  const instanceId = serverInstanceId(deps.dataDir);
  let bootEnv: NodeJS.ProcessEnv;
  let startInvoked = false;
  let stopping: Promise<void> | undefined;
  const vault = new Vault({ safeStorage: deps.safeStorage, secretsPath: join(dirname(deps.settingsPath), "secrets.json") });
  const trustHashes = new Map<string, string>();
  const mcpSecrets = new McpSecretForkCache({ vault, home: () => homedir(), logger: deps.log,
    fs: { exists: async path => { try { await fsAccess(path); return true; } catch { return false; } }, readFile: path => fsReadFile(path, "utf8") } });
  const getSecret = (key: Parameters<Vault["getSecretValue"]>[0]) => vault.getSecretValue(key);
  const projectConfig = () => deps.serverConfig?.projects ?? [];
  const trusted = (workspace: string) => { try { const key = realpathSync(workspace); return projectConfig().some(p => p.trusted && realpathSync(p.path) === key); } catch { return false; } };
  const prepareWorkspace = async (workspace: string) => {
    if (!trusted(workspace)) throw new Error("Workspace is not trusted");
    const key = realpathSync(workspace);
    const config = await collectProjectSpawnConfig(new NodeFileSystemAdapter(), key, homedir());
    trustHashes.set(key, config.hash);
    await mcpSecrets.prime(key);
  };
  const currentPeer = (id: string) => { const tab = manager?.listTabs().find(t => t.sessionId === id); return tab ? manager?.peerHost(tab.tabId) : undefined; };
  const getCustomBroker = () => {
    if (!manager || !deps.serverConfig) return Promise.reject(new Error("Host not ready"));
    return customBroker ??= createCommunicationBroker({ manager, ledgerFile: `${deps.serverConfig.communication.discoveryFile}.messages`, nativeSessionsEnabled: true })
      .catch(error => { customBroker = undefined; throw error; });
  };
  const access = createSessionPeerAccess({ enabled: () => true, policy: stores.peerPolicy, isTrusted: trusted, realpathSync, statSync });
  const fileActivity = createFileActivityIngress(true, tabId => manager?.peerHost(tabId));
  const build = async (view: AnycodeSettings) => {
    const credential = activeCredential(view).credentialKey;
    return buildHostEnvFor({ settings: view, bootEnv, nativeSessionsEnabled: true, getSecret,
      resolveSelection: () => resolveProviderSelection({ settings: view, bootEnv, resolveCatalog,
        getApiKey: id => getSecret(connectionSecretKey(id, "api_key")), getAccessToken: async () => undefined }),
      resolveActiveCredential: () => credential ? getSecret(credential) : Promise.resolve(undefined),
      proxy: deps.proxy,
      recognizerAuthKindFor: authKindFor, recognizerCatalogFor: resolveCatalog,
    }, { skillsHome: null, codexProfilesHome: null, diagnosticsDir: join(deps.dataDir, "diagnostics"), appVersion: deps.appVersion });
  };
  const pin = (meta: { connectionId?: string }) => resolveResumePin(meta, {
    exists: id => !!connectionById(settings, id), reserve: () => {}, release: () => {},
    ensurePinnedEnv: id => ensurePinnedEnv(id, { settings: () => settings, epoch: () => 0, build,
      publish: (key, env) => { envs.set(key, env); } }),
  });
  let creator: CreateSessionByAgentDeps;
  const peerHandler = createSessionPeersHandler({
    open: (request, policy) => createDurableAgentSession(request, creator, roots, policy),
    files: fileActivity?.index,
    current: tabId => manager?.peerHost(tabId),
    targets: () => (manager?.listTabs() ?? []).flatMap(tab => { const h = manager?.peerHost(tab.tabId); return h ? [h] : []; }),
    prepare: async () => {}, access,
    send: async (caller, input, authorize) => {
      broker = await communication!.broker();
      drain ??= createSessionPeerDrain({ lookup: id => broker!.ledger.messages.get(id), current: currentPeer, prepare: async () => {}, access });
      const capture = (record: CommunicationRecord, sender: PeerHost, recipient: PeerHost) => {
        for (const pinned of [sender, recipient]) { const live = currentPeer(pinned.sessionId); if (!live?.live || !live.root || live.restricted || (pinned === sender && live.readOnly) || live.proc !== pinned.proc || live.generation !== pinned.generation || live.tabId !== pinned.tabId || live.workspace !== pinned.workspace || live.workspaceKey !== pinned.workspaceKey) throw new Error("Peer generation changed"); }
        snapshots.set(record, { sender: { ...sender }, recipient: { ...recipient } });
      };
      if (!replies) {
        const coordinator = createSessionPeerReplyCoordinator(broker, { current: currentPeer, sendAuto: async (sender, source, payload) => {
          let recipient: PeerHost | undefined;
          return replies!.auto(sender, source, payload, async id => { const s = currentPeer(sender.sessionId), t = currentPeer(id); if (!s || s.proc !== sender.proc || s.generation !== sender.generation || s.workspace !== sender.workspace || s.workspaceKey !== sender.workspaceKey || !t || !await access.canAccess(s, t, "send")) throw new Error("Peer access refused"); if (currentPeer(id)?.proc !== t.proc || currentPeer(sender.sessionId)?.proc !== s.proc) throw new Error("Peer generation changed"); recipient = t; const tab = manager?.listTabs().find(x => x.sessionId === id && x.tabId === t.tabId); if (!tab) throw new Error("Peer unavailable"); return tab; }, undefined, record => capture(record, sender, recipient!));
        } });
        replies = createSessionPeerReplies(broker, Date.now, coordinator);
      }
      let recipient: PeerHost | undefined;
      return replies.send(caller, input, async id => { const host = await authorize(id); recipient = host; const tab = manager?.listTabs().find(t => t.sessionId === id && t.tabId === host.tabId); if (!tab) throw new Error("Peer unavailable"); return tab; }, undefined, record => capture(record, caller, recipient!));
    },
  });
  return {
    get manager() { return manager; }, get communication() { return communication; },
    async start() {
      if (startInvoked || stopping) throw new Error("Session runtime already started or stopped");
      startInvoked = true;
      bootEnv = snapshotBootEnv(process.env); scrubSecretEnv(process.env);
      bootEnv.ANYCODE_DB_PATH = deps.dbPath; bootEnv.ANYCODE_SETTINGS_PATH = deps.settingsPath;
      settings = (await loadSettings(deps.settingsPath)).settings;
      await fencePreviousHosts(deps.hostLiveness, instanceId, deps.fenceOptions);
      persistence = await openSessionPersistence(deps.dbPath);
      await sweepManagedWorktrees(persistence, deps.log);
      await rebuildProviderState({ settings, epoch: 0, refreshProxySecrets: async () => {}, prewarmProxyRelays: async () => {},
        refreshSystemProxy: async () => {}, build,
        ready: current => computeProviderReady({ bootEnv, settings: current, getSecret, credentialKey: activeCredential(current).credentialKey, ...selectedTransportInfo(current, bootEnv) }),
        pinned: () => manager?.pinnedConnectionIds() ?? new Set(), reserved: () => false, cache: () => envs,
        remember: () => {}, publishActive: env => { activeEnv = env; }, publishReady: ready => { providerReady = ready; },
        publishCache: cache => { envs = cache; } });
      for (const project of projectConfig()) if (!stores.projects.setAllowed(project.path, project.agentsMayOpen)) throw new Error("Could not apply project policy");
      manager = new TabHostManager({
        fork: ((entry, args, opts) => adaptHost(deps.fork(entry, [...args, "--server-instance", instanceId], opts) as ReturnType<HostForkFn>)) as HostForkFn,
        hostEntry: deps.hostEntry, createChannel: deps.createChannel ?? (() => { throw new Error("UI channel unavailable"); }), getWindow: () => deps.getWindow() as WindowLike | null,
        closeLastRootAllowed: deps.closeLastRootAllowed, env: id => id && id !== settings.provider.activeConnectionId ? envs.get(id) : activeEnv,
        workspaceTrustOnce: workspace => { try { return trustHashes.get(realpathSync(workspace)); } catch { return undefined; } },
        mcpSecretsEnv: workspace => mcpSecrets.get(workspace),
        providerReady: () => providerReady, logger: { log: deps.log, warn: deps.log, error: deps.log },
        beforeRootClose: ({ sessionId }) => journalRootClose(roots, sessionId),
        onSessionRegistered: info => { const a = stores.sessions.register(info), b = stores.approvals.register(info), c = stores.browser.register(info); return () => { if (a) stores.sessions.remove(info.sessionId); if (b) stores.approvals.remove(info.sessionId); if (c) stores.browser.remove(info.sessionId); }; },
        onSessionPeerRequest: peerHandler,
        onFileActivity: fileActivity?.accept, onFileActivityLifecycle: fileActivity?.sync,
        registerPeerDrain: (envelope, recipient) => { const record = broker?.ledger.messages.get(envelope.messageId), pinned = record && snapshots.get(record); if (!record?.peer) return false; if (record.envelope !== envelope || !pinned || !recipient || pinned.recipient.proc !== recipient.proc || !drain?.register(record, pinned.sender, pinned.recipient)) throw new Error("Peer drain registration refused"); return true; },
        onSessionPeerDrain: async (proc, raw) => drain?.request(proc, raw), releasePeerDrain: (proc, raw) => { drain?.release(proc, raw); },
      });
      creator = { projects: stores.projects, manager: () => manager, sessions: () => stores.sessions, realpathSync,
        readTrustStore: async () => ({ version: 1, folders: Object.fromEntries(projectConfig().filter(p => p.trusted).map(p => [realpathSync(p.path), { decision: "trusted", hash: "configured", decidedAt: new Date(0).toISOString() }])) }),
        mcpSecretPrime: prepareWorkspace, currentSettings: () => settings, primeNewSessionPin, resolveResumePin: pin, randomUUID,
        canViewAgentTab: async (from, to) => { const a = currentPeer(from), b = currentPeer(to); if (!a || !b || !await access.canAccess(a, b, "list")) return false; const freshA = currentPeer(from), freshB = currentPeer(to); return !!freshA && !!freshB && freshA.proc === a.proc && freshA.generation === a.generation && freshA.workspaceKey === a.workspaceKey && freshB.proc === b.proc && freshB.generation === b.generation && freshB.workspaceKey === b.workspaceKey && await access.canAccess(freshA, freshB, "list"); },
        agentOpenedSessions: opened, agentSessionOpeners: openers, agentSessionTitles: titles, listTabs: () => manager?.listTabs() ?? [],
        deleteSessionRow: async id => { await persistence?.deleteSession(id); },
      };
      communication = createCommunicationController({ nativeSessionsEnabled: true, manager: () => manager, userData: deps.dataDir,
        ...(deps.serverConfig ? { startServer: options => startCommunicationServer({ ...options, getBroker: getCustomBroker, config: { ...("config" in options ? options.config : { workspaces: [] }), discoveryFile: deps.serverConfig!.communication.discoveryFile } }) } : {}),
        logger: { error: deps.log, warn: deps.log }, env: () => undefined, isSessionExposed: id => stores.sessions.isExposed(id),
        handleOf: id => stores.sessions.getHandle(id), countExposed: () => stores.sessions.exposedCount(),
        isExternalApprovalEnabled: id => stores.approvals.isExposed(id), creatorOwnsAdmission: true, agentOpenedSessions: opened,
        listAgentProjects: () => stores.projects.allowedKeys(), isProjectEnabled: workspace => stores.projects.isAllowed(workspace),
        createSessionByAgent: request => createDurableAgentSession(request, creator, roots),
        closeSessionByAgent: id => closeSessionForAgent(manager, opened, id, () => {}),
      });
      if (deps.serverConfig) communication.broker = getCustomBroker;
      for (const record of roots.list()) {
        if (!record.open) continue;
        const row = await persistence.getRootSession(record.sessionId);
        if (!row || row.workspace !== record.workspace || !trusted(record.workspace) || !stores.projects.isAllowed(record.workspace)) continue;
        await prepareWorkspace(row.workspace);
        const resolved = await pin(row); if (!resolved.ok) continue;
        try { const result = await manager.createTabAwaitingInitialSpawn({ workspace: row.workspace, sessionId: row.id, resume: true, connectionId: resolved.connectionId }); if (result.ok) { opened.add(row.id); openers.set(row.id, record.opener); } } finally { resolved.release(); }
      }
      const input = deps.serverConfig ? { enabled: true, workspaces: [], port: deps.serverConfig.communication.port } : { enabled: settings.communication?.enabled ?? false, workspaces: settings.communication?.workspaces ?? [], port: settings.communication?.port };
      const status = await communication.apply(input);
      if (input.enabled && status.state !== "listening") throw new Error("Sessions API failed to start");
    },
    shutdown() {
      return stopping ??= (async () => {
        drain?.dispose(); fileActivity?.dispose();
        try { await communication?.dispose(); }
        finally {
          try { if (customBroker) await (await customBroker).dispose(); }
          finally { try { await manager?.shutdownAllTabHosts(); } finally { await persistence?.close(); } }
        }
      })();
    },
  };
}
