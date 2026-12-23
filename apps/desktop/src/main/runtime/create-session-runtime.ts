import { createNativePeerRuntime } from "./native-peer-runtime.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { access as fsAccess, readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NodeFileSystemAdapter } from "@anycode/core";
import { defaultTrustStorePath, resolveWorkspaceTrust } from "@anycode/core/workspace-trust";
import type { AnycodeSettings } from "../../shared/settings.js";
import { ENV_ENGINE, ENV_HOST_GENERATION } from "../../shared/engines.js";
import { connectionById } from "../../shared/settings.js";
import { loadSettings } from "../../settings/files.js";
import { withDeadline } from "../../shared/deadline.js";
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
import { createCommunicationController, type CommunicationControllerDeps } from "../communication-controller.js";
import { closeSessionForAgent } from "../communication-close-session.js";
import type { CreateSessionByAgentDeps } from "../create-session-by-agent.js";
import { createCommunicationBroker, type CommunicationBroker } from "../communication-broker.js";
import { startCommunicationServer } from "../communication-server.js";
import { McpSecretForkCache } from "../mcp-secret-fork-cache.js";

export interface SessionRuntimeDeps {
  dataDir: string; settingsPath: string; dbPath: string; hostEntry: string;
  fork: (entry: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => unknown;
  safeStorage: SafeStorageLike; getWindow: () => null | unknown;
  appVersion: string; isPackaged: boolean; closeLastRootAllowed: boolean; log: (line: string) => void;
  hostLiveness: HostLiveness;
  home?: () => string;
  proxy?: ProxyMaterializationDeps;
  createChannel?: TabHostManagerDeps["createChannel"];
  fenceOptions?: Parameters<typeof fencePreviousHosts>[2];
  serverConfig?: { communication: { port: number; discoveryFile: string }; projects: Array<{ path: string; trusted: boolean; agentsMayOpen: boolean }>; approvals: { externalByDefault: boolean } };
  vault?: Vault;
  projectPolicy?: {
    isTrusted(workspace: string): boolean;
    agentsMayOpen(workspace: string): boolean;
    allowedWorkspaces: string[];
  };
  /** Desktop owns its live settings, OAuth, UI and persistence boot sequence. */
  desktop?: {
    managerDeps: () => Omit<TabHostManagerDeps, "fork" | "hostEntry" | "createChannel" | "getWindow" | "closeLastRootAllowed">;
    communicationDeps: () => Omit<CommunicationControllerDeps, "manager" | "userData">;
    shutdownAdditional: () => Promise<void>;
    closePersistence: () => Promise<void>;
    /** Where an expired shutdown limit is reported; defaults to `log`. */
    logDeadline?: (message: string) => void;
  };
}
export interface SessionRuntime {
  readonly manager: TabHostManager | null;
  readonly communication: ReturnType<typeof createCommunicationController> | null;
  readonly stores: ReturnType<typeof createSessionStores>;
  start(): Promise<void>;
  /** `stalled` shortens the desktop waits when main's async fs is known to be stuck. */
  shutdown(options?: { stalled?: boolean }): Promise<void>;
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
  const stores = createSessionStores(deps.dataDir, deps.settingsPath, { externalApprovalsDefault: deps.serverConfig?.approvals.externalByDefault });
  if (deps.desktop) {
    const desktop = deps.desktop;
    let manager: TabHostManager | null = null;
    let communication: ReturnType<typeof createCommunicationController> | null = null;
    let started = false;
    let stopping: Promise<void> | undefined;
    return {
      stores,
      get manager() { return manager; },
      get communication() { return communication; },
      async start() {
        if (started || stopping) throw new Error("Session runtime already started or stopped");
        started = true;
        await fencePreviousHosts(deps.hostLiveness, "", deps.fenceOptions);
        communication = createCommunicationController({ ...desktop.communicationDeps(), manager: () => manager, userData: deps.dataDir });
        manager = new TabHostManager({ ...desktop.managerDeps(),
          fork: (entry, args, opts) => deps.fork(entry, [...args], opts) as ReturnType<HostForkFn>, hostEntry: deps.hostEntry,
          createChannel: deps.createChannel ?? (() => { throw new Error("UI channel unavailable"); }),
          getWindow: () => deps.getWindow() as WindowLike | null,
          closeLastRootAllowed: deps.closeLastRootAllowed,
        });
      },
      shutdown({ stalled = false } = {}) {
        return stopping ??= (async () => {
          // A step that outlives its limit is logged and left behind; it is not cancelled.
          const within = async (step: string, ms: number, work: Promise<unknown>) => {
            const expired = new Error(step);
            try { await withDeadline(work, ms, () => expired); }
            catch (error) {
              if (error !== expired) throw error;
              (desktop.logDeadline ?? deps.log)(`[main] shutdown step timed out: ${step}`);
            }
          };
          const disposed = Promise.resolve(communication?.dispose())
            .catch(() => deps.log("[main] communication shutdown failed"));
          await within("communication dispose", stalled ? 1_000 : 5_000, disposed);
          await Promise.allSettled([
            manager && manager.count() > 0 ? manager.shutdownAllTabHosts() : Promise.resolve(),
            within("additional shutdown", 7_000, desktop.shutdownAdditional()),
          ]);
          // Stopped hosts settle pending sends, so a healthy ledger can still write its final state.
          await within("communication dispose after hosts", 2_000, disposed);
          await desktop.closePersistence();
        })();
      },
    };
  }
  let manager: TabHostManager | null = null;
  let communication: ReturnType<typeof createCommunicationController> | null = null;
  let persistence: Awaited<ReturnType<typeof openSessionPersistence>> | null = null;
  let settings: AnycodeSettings;
  const roots = new AgentRootRegistry(join(deps.dataDir, "agent-roots.json"));
  const opened = new Set<string>(); const openers = new Map<string, string>(); const titles = new Map<string, string>();
  let envs = new Map<string, NodeJS.ProcessEnv>();
  let activeEnv: NodeJS.ProcessEnv = {}; let providerReady = false;
  let customBroker: Promise<CommunicationBroker> | undefined;
  const instanceId = serverInstanceId(deps.dataDir);
  let bootEnv: NodeJS.ProcessEnv;
  let startInvoked = false;
  let stopping: Promise<void> | undefined;
  const vault = deps.vault ?? new Vault({ safeStorage: deps.safeStorage, secretsPath: join(dirname(deps.settingsPath), "secrets.json") });
  const homeDirectory = deps.home ?? homedir;
  const mcpSecrets = new McpSecretForkCache({ vault, home: homeDirectory, logger: deps.log,
    fs: { exists: async path => { try { await fsAccess(path); return true; } catch { return false; } }, readFile: path => fsReadFile(path, "utf8") } });
  const getSecret = (key: Parameters<Vault["getSecretValue"]>[0]) => vault.getSecretValue(key);
  const projectConfig = () => deps.serverConfig?.projects ?? [];
  const trusted = (workspace: string) => { try { if (deps.projectPolicy) return deps.projectPolicy.isTrusted(workspace); const key = realpathSync(workspace); return projectConfig().some(p => p.trusted && realpathSync(p.path) === key); } catch { return false; } };
  const projectAllowed = (workspace: string) => {
    try { return stores.projects.isAllowed(workspace) && (!deps.projectPolicy || (trusted(workspace) && deps.projectPolicy.agentsMayOpen(workspace))); }
    catch { return false; }
  };
  const prepareWorkspace = async (workspace: string) => {
    if (!trusted(workspace)) throw new Error("Workspace is not trusted");
    const key = realpathSync(workspace);
    const home = homeDirectory();
    const trust = await resolveWorkspaceTrust(new NodeFileSystemAdapter(), { workspace: key, home, storePath: defaultTrustStorePath(home), realpathSync });
    if (trust.projectTrusted) {
      const secrets = await mcpSecrets.prepare(key);
      const current = await resolveWorkspaceTrust(new NodeFileSystemAdapter(), { workspace: key, home, storePath: defaultTrustStorePath(home), realpathSync });
      if (current.projectTrusted && current.hash === trust.hash) return secrets;
    }
    return undefined;
  };
  const getCustomBroker = () => {
    if (!manager || !deps.serverConfig) return Promise.reject(new Error("Host not ready"));
    return customBroker ??= createCommunicationBroker({ manager, ledgerFile: `${deps.serverConfig.communication.discoveryFile}.messages`, nativeSessionsEnabled: true })
      .catch(error => { customBroker = undefined; throw error; });
  };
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
  const peers = createNativePeerRuntime({ enabled: true, policy: stores.peerPolicy, isTrusted: trusted, manager: () => manager, communication: () => communication,
    open: (request, policy) => createDurableAgentSession(request, creator, roots, policy) });
  const currentPeer = peers.current;
  const access = peers.access!;
  return {
    stores,
    get manager() { return manager; }, get communication() { return communication; },
    async start() {
      if (startInvoked || stopping) throw new Error("Session runtime already started or stopped");
      startInvoked = true;
      bootEnv = snapshotBootEnv(process.env); scrubSecretEnv(process.env);
      // These values are per-workspace decisions, never inherited by the server.
      delete bootEnv.ANYCODE_WORKSPACE_TRUST_ONCE;
      delete bootEnv.ANYCODE_MCP_SECRETS;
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
      const projects = deps.projectPolicy
        ? deps.projectPolicy.allowedWorkspaces.map(path => ({ path, agentsMayOpen: deps.projectPolicy!.agentsMayOpen(path) }))
        : projectConfig();
      for (const project of projects) if (!stores.projects.setAllowed(project.path, project.agentsMayOpen)) throw new Error("Could not apply project policy");
      manager = new TabHostManager({
        fork: ((entry, args, opts) => adaptHost(deps.fork(entry, [...args, "--server-instance", instanceId], opts) as ReturnType<HostForkFn>)) as HostForkFn,
        hostEntry: deps.hostEntry, createChannel: deps.createChannel ?? (() => { throw new Error("UI channel unavailable"); }), getWindow: () => deps.getWindow() as WindowLike | null,
        closeLastRootAllowed: deps.closeLastRootAllowed, env: id => id && id !== settings.provider.activeConnectionId ? envs.get(id) : activeEnv,
        engineEnv: (engine, generation) => ({ [ENV_ENGINE]: engine, [ENV_HOST_GENERATION]: String(generation) }),
        prepareHostSecrets: prepareWorkspace,
        providerReady: () => providerReady, logger: { log: deps.log, warn: deps.log, error: deps.log },
        beforeRootClose: ({ sessionId }) => journalRootClose(roots, sessionId),
        onSessionRegistered: info => { const a = stores.sessions.register(info), b = stores.approvals.register(info), c = stores.browser.register(info); return () => { if (a) stores.sessions.remove(info.sessionId); if (b) stores.approvals.remove(info.sessionId); if (c) stores.browser.remove(info.sessionId); }; },
        onSessionPeerRequest: peers.handler,
        onFileActivity: peers.activity?.accept, onFileActivityLifecycle: peers.activity?.sync,
        registerPeerDrain: peers.registerDrain, onSessionPeerDrain: peers.requestDrain, releasePeerDrain: peers.releaseDrain,
      });
      creator = { projects: { isAllowed: projectAllowed }, manager: () => manager, sessions: () => stores.sessions, realpathSync,
        readTrustStore: async () => ({ version: 1, folders: Object.fromEntries((deps.projectPolicy ? deps.projectPolicy.allowedWorkspaces.filter(trusted) : projectConfig().filter(p => p.trusted).map(p => p.path)).map(path => [realpathSync(path), { decision: "trusted", hash: "configured", decidedAt: new Date(0).toISOString() }])) }),
        mcpSecretPrime: async () => {}, currentSettings: () => settings, primeNewSessionPin, resolveResumePin: pin, randomUUID,
        canViewAgentTab: async (from, to) => { const a = currentPeer(from), b = currentPeer(to); if (!a || !b || !await access.canAccess(a, b, "list")) return false; const freshA = currentPeer(from), freshB = currentPeer(to); return !!freshA && !!freshB && freshA.proc === a.proc && freshA.generation === a.generation && freshA.workspaceKey === a.workspaceKey && freshB.proc === b.proc && freshB.generation === b.generation && freshB.workspaceKey === b.workspaceKey && await access.canAccess(freshA, freshB, "list"); },
        agentOpenedSessions: opened, agentSessionOpeners: openers, agentSessionTitles: titles, listTabs: () => manager?.listTabs() ?? [],
        deleteSessionRow: async id => { await persistence?.deleteSession(id); },
      };
      communication = createCommunicationController({ nativeSessionsEnabled: true, manager: () => manager, userData: deps.dataDir,
        ...(deps.serverConfig ? { startServer: options => startCommunicationServer({ ...options, getBroker: getCustomBroker, config: { ...("config" in options ? options.config : { workspaces: [] }), discoveryFile: deps.serverConfig!.communication.discoveryFile } }) } : {}),
        logger: { error: deps.log, warn: deps.log }, env: () => undefined, isSessionExposed: id => stores.sessions.isExposed(id),
        handleOf: id => stores.sessions.getHandle(id), countExposed: () => stores.sessions.exposedCount(),
        isExternalApprovalEnabled: id => stores.approvals.isExposed(id), creatorOwnsAdmission: true, agentOpenedSessions: opened,
        listAgentProjects: () => stores.projects.allowedKeys().filter(projectAllowed), isProjectEnabled: projectAllowed,
        createSessionByAgent: request => createDurableAgentSession(request, creator, roots),
        closeSessionByAgent: id => closeSessionForAgent(manager, opened, id, () => {}),
      });
      if (deps.serverConfig) communication.broker = getCustomBroker;
      for (const record of roots.list()) {
        if (!record.open) continue;
        const row = await persistence.getRootSession(record.sessionId);
        if (!row || row.workspace !== record.workspace || !trusted(record.workspace) || !projectAllowed(record.workspace)) continue;
        const resolved = await pin(row); if (!resolved.ok) continue;
        try { const result = await manager.createTabAwaitingInitialSpawn({ workspace: row.workspace, sessionId: row.id, resume: true, connectionId: resolved.connectionId }); if (result.ok) { opened.add(row.id); openers.set(row.id, record.opener); } } finally { resolved.release(); }
      }
      const input = deps.serverConfig ? { enabled: true, workspaces: [], port: deps.serverConfig.communication.port } : { enabled: settings.communication?.enabled ?? false, workspaces: settings.communication?.workspaces ?? [], port: settings.communication?.port };
      const status = await communication.apply(input);
      if (input.enabled && status.state !== "listening") throw new Error("Sessions API failed to start");
    },
    shutdown() {
      return stopping ??= (async () => {
        peers.dispose();
        try { await communication?.dispose(); }
        finally {
          try { if (customBroker) await (await customBroker).dispose(); }
          finally { try { await manager?.shutdownAllTabHosts(); } finally { await persistence?.close(); } }
        }
      })();
    },
  };
}
