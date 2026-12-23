/**
 * Live lifecycle of the Sessions API. Owns at most ONE running
 * communication server plus a lazy app-owned broker, and is driven by the `communication` settings block
 * (or by the legacy env override, which wins and makes the UI read-only).
 *
 * Every mutation (apply, regenerate, dispose) goes through a single promise
 * queue so rapid toggles cannot interleave two servers. A failed start never
 * throws out of the controller: it becomes an `error/start_failed` status with a
 * FIXED-vocabulary detail, and the app keeps running. Neither the status nor the
 * log ever carries the bearer token or the discovery-file contents.
 */
import { communicationDiscoveryFile, startCommunicationServer, type CloseSessionOutcome, type CommunicationManager, type CommunicationServerOptions, type CreateSessionOutcome, type CreateSessionRequest, type LiveCommunicationConfig } from "./communication-server.js";
import { createCommunicationBroker, type CommunicationBroker } from "./communication-broker.js";
import { StorageTimeoutError } from "./communication-ledger.js";
import { withDeadline } from "../shared/deadline.js";
import type { CommunicationStatus } from "../shared/communication-config.js";
import type { SessionOptionsCatalog } from "@anycode/core/sessions-api-contract";

export type { CommunicationStatus };

export interface CommunicationServerHandle {
  url: string;
  discoveryFile: string;
  close(): Promise<void>;
}

type StartFn = (options: CommunicationServerOptions & ({ configFile: string } | { config: LiveCommunicationConfig })) => Promise<CommunicationServerHandle>;

export interface CommunicationControllerDeps {
  /** Test seams for the shared broker. */
  createBroker?: typeof createCommunicationBroker;
  brokerDeadlineMs?: number;
  /** The live tab manager, or null before boot wires it. */
  manager(): CommunicationManager | null;
  nativeSessionsEnabled?: boolean;
  userData: string;
  logger: { error(message: string): void; warn?(message: string): void };
  /** Injected for tests; defaults to the real server. */
  startServer?: StartFn;
  /** The legacy env override (ANYCODE_COMMUNICATION_CONFIG), read once per apply. */
  env(): string | undefined;
  /** Per-session exposure switch (main-owned), consulted on every request. */
  isSessionExposed(sessionId: string): boolean;
  /** Session handle for `list_sessions` (main-owned). */
  handleOf?(sessionId: string): string | undefined;
  /** per-session External approvals switch (main-owned). Absent = no approvals anywhere. The env-file mode never gets it. */
  isExternalApprovalEnabled?(sessionId: string): boolean;
  /** opens a tab for `create_session`. Absent = create_session always refuses. Settings mode only; the env-file mode never gets it. */
  createSessionByAgent?(request: CreateSessionRequest): Promise<CreateSessionOutcome>;
  /** canonical keys with the per-project agent switch on, for `list_agent_projects`. Settings mode only; the env-file mode never gets it. */
  listAgentProjects?(): string[];
  /** Per-project agent switch for a workspace folder; gates list/status/send/create in settings mode. Absent = no project gate. */
  isProjectEnabled?(workspace: string): boolean;
  isProjectEscalationAllowed?(workspace: string): boolean;
  /** Selector catalog for `list_session_options`. Settings mode only; the env-file mode never gets it. */
  listSessionOptions?(workspace: string): Promise<SessionOptionsCatalog>;
  /** Folder-trust gate applied to `list_session_options`, like `create_session`. */
  isFolderTrusted?(workspace: string): Promise<boolean>;
  agentOpenedSessions?: Set<string>;
  creatorOwnsAdmission?: boolean;
  closeSessionByAgent?(sessionId: string): Promise<CloseSessionOutcome>;
  /** Number of sessions currently switched on, for the status line. */
  countExposed?(): number;
  /**
   * File name of the discovery file inside `userData` when the config carries
   * none (an unpackaged run sharing the installed app's profile passes the dev
   * name). The durable ledger follows it as `${discoveryFile}.messages`.
   */
  discoveryFileName?: string;
}

/** The settings-derived input to apply(). */
export interface CommunicationApplyInput {
  enabled: boolean;
  workspaces: string[];
  port?: number;
}

export type CommunicationStartFailureDetail = "port in use" | "folder not found" | "could not start" | "host not ready";

export type CommunicationRegenerateResult = { ok: true; status: CommunicationStatus } | { ok: false; reason: "not_running" | "env_controlled"; status?: CommunicationStatus };

const START_FAILED_LOG = "[main] communication MCP startup failed; check configuration and file permissions";

function classifyStartFailure(error: unknown): CommunicationStartFailureDetail {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EADDRINUSE") return "port in use";
  if (code === "ENOENT") return "folder not found";
  if (error instanceof Error && error.message === "Communication listener unavailable") return "could not start";
  return "could not start";
}

export function createCommunicationController(deps: CommunicationControllerDeps) {
  const startServer: StartFn = deps.startServer ?? (startCommunicationServer as StartFn);
  const bootEnv = deps.env() || undefined;
  let shared: Promise<CommunicationBroker> | undefined;
  let disposed = false;
  const createBroker = deps.createBroker ?? createCommunicationBroker;
  /** Bounds one caller's wait. The creation itself stays the only owner of the ledger until it settles. */
  const bounded = (work: Promise<CommunicationBroker>) =>
    withDeadline(work, deps.brokerDeadlineMs ?? 5_000, () => new StorageTimeoutError("storage_timeout: the message ledger did not open in time"));
  const getBroker = () => {
    if (disposed) return Promise.reject(new Error("Communication broker closed"));
    if (!shared) shared = (async () => {
      const manager = deps.manager();
      if (!manager) throw new Error("Host not ready");
      const file = await communicationDiscoveryFile(deps.userData, bootEnv, deps.discoveryFileName);
      return createBroker({ manager, ledgerFile: `${file}.messages`, nativeSessionsEnabled: deps.nativeSessionsEnabled });
    })().catch((error) => { shared = undefined; throw error; });
    return bounded(shared);
  };
  let running: CommunicationServerHandle | null = null;
  let mode: "off" | "settings" | "env" = "off";
  let settingsInput: CommunicationApplyInput | null = null;
  let current: CommunicationStatus = { state: "off", workspaces: 0, sessions: 0 };
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  };
  const sessionCount = () => deps.countExposed?.() ?? 0;
  const portOf = (url: string) => Number(new URL(url).port);
  const listening = (state: "listening" | "env", handle: CommunicationServerHandle, workspaces: number): CommunicationStatus =>
    ({ state, url: handle.url, port: portOf(handle.url), workspaces, sessions: sessionCount() });
  const failed = (error: unknown, workspaces: number): CommunicationStatus => {
    deps.logger.error(START_FAILED_LOG);
    return { state: "error", reason: "start_failed", detail: classifyStartFailure(error), workspaces, sessions: sessionCount() };
  };

  async function stopRunning(): Promise<void> {
    const handle = running;
    running = null;
    if (handle) await handle.close();
  }

  const warn = deps.logger.warn ? (message: string) => deps.logger.warn?.(message) : undefined;

  async function startSettings(input: CommunicationApplyInput): Promise<CommunicationStatus> {
    const manager = deps.manager();
    if (!manager) return { state: "error", reason: "start_failed", detail: "host not ready", workspaces: input.workspaces.length, sessions: sessionCount() };
    try {
      running = await startServer({
        manager, getBroker,
        userData: deps.userData,
        ...(deps.discoveryFileName !== undefined ? { discoveryFileName: deps.discoveryFileName } : {}),
        // The saved Allowed folders list is no longer a gate: the per-project switch decides.
        config: { workspaces: [], port: input.port ?? 0 },
        ...(warn ? { warn } : {}),
        isSessionExposed: (sessionId) => deps.isSessionExposed(sessionId),
        handleOf: deps.handleOf ? (sessionId) => deps.handleOf?.(sessionId) : undefined,
        creatorOwnsAdmission: deps.creatorOwnsAdmission,
        ...(deps.agentOpenedSessions ? { agentOpenedSessions: deps.agentOpenedSessions } : {}),
        ...(deps.closeSessionByAgent ? { closeSessionByAgent: (sessionId: string) => deps.closeSessionByAgent!(sessionId) } : {}),
        ...(deps.createSessionByAgent ? { createSessionByAgent: (request: CreateSessionRequest) => deps.createSessionByAgent!(request) } : {}),
        ...(deps.isProjectEscalationAllowed ? { isProjectEscalationAllowed: (workspace: string) => deps.isProjectEscalationAllowed!(workspace) } : {}),
        ...(deps.isFolderTrusted ? { isFolderTrusted: (workspace: string) => deps.isFolderTrusted!(workspace) } : {}),
        ...(deps.listSessionOptions ? { listSessionOptions: (workspace: string) => deps.listSessionOptions!(workspace) } : {}),
        ...(deps.isProjectEnabled ? { isProjectEnabled: (workspace: string) => deps.isProjectEnabled!(workspace) } : {}),
        ...(deps.listAgentProjects ? { listAgentProjects: () => deps.listAgentProjects!() } : {}),
        ...(deps.isExternalApprovalEnabled ? { isExternalApprovalEnabled: (sessionId: string) => deps.isExternalApprovalEnabled?.(sessionId) === true } : {}),
      });
      mode = "settings";
      return listening("listening", running, input.workspaces.length);
    } catch (error) {
      mode = "off";
      return failed(error, input.workspaces.length);
    }
  }

  async function applyNow(input: CommunicationApplyInput): Promise<CommunicationStatus> {
    const envConfig = deps.env();
    if (envConfig !== undefined && envConfig !== "") {
      if (mode !== "env" || running === null) {
        await stopRunning();
        const manager = deps.manager();
        if (!manager) return failed(new Error("host not ready"), 0);
        try {
          running = await startServer({ manager, getBroker, userData: deps.userData, ...(deps.discoveryFileName !== undefined ? { discoveryFileName: deps.discoveryFileName } : {}), configFile: envConfig, ...(warn ? { warn } : {}), handleOf: deps.handleOf ? (sessionId) => deps.handleOf?.(sessionId) : undefined });
          mode = "env";
          current = listening("env", running, 0);
        } catch (error) {
          mode = "off";
          current = failed(error, 0);
        }
      } else {
        current = listening("env", running, 0);
      }
      return current;
    }
    await stopRunning();
    mode = "off";
    settingsInput = input.enabled ? { enabled: true, workspaces: [...input.workspaces], port: input.port } : null;
    if (!input.enabled) {
      current = { state: "off", workspaces: input.workspaces.length, sessions: sessionCount() };
      return current;
    }
    current = await startSettings(input);
    return current;
  }

  return {
    broker: getBroker,
    /** Applies the settings block (or the env override) and returns the resulting status. Never throws. */
    apply(input: CommunicationApplyInput): Promise<CommunicationStatus> {
      return enqueue(() => applyNow(input));
    },
    /** New token = close and start again with the same config. Refused in env mode. */
    regenerateToken(): Promise<CommunicationRegenerateResult> {
      return enqueue(async (): Promise<CommunicationRegenerateResult> => {
        if (mode === "env") return { ok: false, reason: "env_controlled" };
        if (running === null || settingsInput === null) return { ok: false, reason: "not_running" };
        await stopRunning();
        current = await startSettings(settingsInput);
        if (current.state !== "listening") return { ok: false, reason: "not_running", status: current };
        return { ok: true, status: current };
      });
    },
    /** Read-only snapshot. Contains no token and no discovery path. */
    status(): CommunicationStatus {
      return { ...current, sessions: sessionCount() };
    },
    /** The discovery file of the running server, for the copied MCP config only. */
    discoveryFile(): string | undefined {
      return running?.discoveryFile;
    },
    /** Closes the adapter and shared broker on quit. Idempotent. */
    dispose(): Promise<void> {
      return enqueue(async () => {
        disposed = true;
        await stopRunning();
        if (shared) {
          const opening = shared;
          const broker = await bounded(opening).catch(() => undefined);
          if (broker) await broker.dispose();
          else void opening.then(late => late.dispose()).catch(() => {});
        }
        mode = "off";
        settingsInput = null;
        current = { state: "off", workspaces: 0, sessions: 0 };
      });
    },
  };
}

export type CommunicationController = ReturnType<typeof createCommunicationController>;

/** Projects the persisted `communication` block to the controller's apply input (absent = disabled). */
export function applyInputFromBlock(block: { enabled: boolean; workspaces: string[]; port?: number } | undefined): CommunicationApplyInput {
  if (block === undefined) return { enabled: false, workspaces: [] };
  return { enabled: block.enabled, workspaces: [...block.workspaces], ...(block.port !== undefined ? { port: block.port } : {}) };
}
export { START_FAILED_LOG };
