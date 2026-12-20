/**
 * the Sessions API `create_session` hook, extracted
 * from `main/index.ts` so the production path is directly testable with two
 * connections (the pin-before-spawn ordering is the load-bearing behaviour —
 * a non-active connection MUST be primed before `createTab`, or the fork env
 * cache misses and the tab dies fail-closed as `crash_looped`).
 *
 * Main owns every gate: the per-project switch, workspace trust, tab capacity,
 * engine readiness, the core `model` -> provider connection resolution, and the
 * native-engine `model` confirmation (`set_session_model`) that turns an id the
 * account does not offer into an explicit `invalid_model` instead of a session
 * quietly running the engine's default.
 */

import { creationAdmissionFor, type CreatorAdmissionPolicy } from "./communication-creation-admission.js";
import { normalizePeerWorkspaceKey } from "./session-peer-policy.js";
import type { WorkspaceTrustStore } from "@anycode/core/workspace-trust";
import { canonicalWorkspaceKey } from "@anycode/core/workspace-trust";
import type { CreateSessionOutcome, CreateSessionRequest } from "./communication-server.js";
import { normalizeHandle, type SessionAccessStore } from "./communication-sessions.js";
import type { NewSessionPin, ResumePinResult } from "./session-pin.js";
import type { ChildWorktreeReceipt } from "./child-worktree-resource.js";
import type { TabHostManager } from "./tabs.js";
import {
  SET_SESSION_EFFORT_OPERATION,
  SET_SESSION_FAST_OPERATION,
  SET_SESSION_MODEL_OPERATION,
  type SetSessionEffortOutcome,
  type SetSessionFastOutcome,
  type SetSessionModelOutcome,
  type SetSessionModelPayload,
} from "../shared/communication.js";
import { selectCodexAccount, type CodexAccountOption } from "../shared/codex-account.js";
import { resolveCoreConnectionForModel } from "../shared/core-model-connection.js";
import { listConnectionTargets } from "../host/list-connections.js";
import type { AnycodeSettings } from "../shared/settings.js";

export interface CreateSessionByAgentDeps {
  /** Per-project agent-open switch, or null before boot wires it. */
  projects: { isAllowed(key: string): boolean; isEscalationAllowed?(key: string): boolean } | null;
  /**
   * Live tab manager, READ AT CALL TIME. Boot builds this deps bag BEFORE it
   * assigns `manager`; snapshotting the value here would freeze `null` into
   * every later `create_session` (always `not_ready`), so the bag carries a
   * thunk exactly like `createCommunicationController`'s own `manager`.
   */
  manager(): TabHostManager | null;
  /** Live session-access store, read at call time for the same reason. */
  sessions(): SessionAccessStore | null;
  /** Node realpath used to canonicalise the workspace trust key. */
  realpathSync(path: string): string;
  platform?: NodeJS.Platform;
  /** Reads the workspace trust store (fail-soft on the caller's side). */
  readTrustStore(): Promise<WorkspaceTrustStore>;
  /** Primes the MCP secret fork cache for a canonical workspace key. */
  mcpSecretPrime(key: string): Promise<void>;
  /** Live settings (or the empty v2 default before load). */
  currentSettings(): AnycodeSettings;
  /** Primes + reserves a NEW session's pinned connection before createTab. */
  primeNewSessionPin(
    connectionId: string | undefined,
    activeConnectionId: string | undefined,
    resolveResumePin: (meta: { connectionId?: string }) => Promise<ResumePinResult>,
  ): Promise<NewSessionPin>;
  /** Resolves a pinned connection for the resume path (shared with priming). */
  resolveResumePin(meta: { connectionId?: string }): Promise<ResumePinResult>;
  /**
   * Resolves a Codex account for the new tab: an explicit profile id from
   * `account`, or `undefined` for the DEFAULT account (Settings → Codex
   * "Make default"). Same contract as tab-ipc's `resolveCodexProfile`; absent
   * = legacy wiring, where only an explicit `account` is refused rather than a
   * default silently being invented here.
   */
  resolveCodexProfile?(profileId: string | undefined): Promise<{ ok: true; codexProfile?: { id?: string; home?: string; authLink?: string } } | { ok: false }>;
  /**
   * Main's Codex account list (the `system` pseudo-account plus every persisted
   * profile), for matching `account` by id OR label. Absent = `account` cannot
   * be honoured and the request is refused, never matched against a guess.
   */
  listCodexAccounts?(): Promise<CodexAccountOption[]>;
  randomUUID(): string;
  agentOpenedSessions: Set<string>;
  /**
   * Starts External approvals ON for an externally created task when the
   * Settings → Sessions API default is on. Absent = never (the switch stays
   * at its normal default).
   */
  enableExternalApprovalsForNewTask?(sessionId: string): void;
  canViewAgentTab?(openerSessionId: string, targetSessionId: string): Promise<boolean>;
  agentSessionOpeners?: Map<string, string>;
  agentSessionTitles: Map<string, string>;
  /**
   * Retains the accepted handle as the tab's durable title: pushes it to the
   * host now and keeps it for a retry when that push cannot land (a booting,
   * exiting or respawning host). Optional so a bare test bench stays valid;
   * `agentSessionTitles` is still the in-memory source the sidebar reads.
   */
  pushAgentTitle?(sessionId: string): void;
  /** Live tab list, for handle-uniqueness checks against live sessions. */
  listTabs(): ReadonlyArray<{ sessionId: string; tabId?: string; workspace?: string; activityState?: string }>;
  /**
   * Deletes the database row of a session this attempt just allocated, when
   * preparation fails after the host forked (an abandoned prepared session
   * must not leave a picker entry behind). Called only AFTER the host is really
   * gone — registration is deferred to the host's own exit event when a hung
   * process outlives the abort's reap deadlines — so a late host write can
   * never recreate the row. Only the fresh id this attempt minted is ever
   * passed. Absent in legacy rigs -> nothing is deleted (the pre-effort
   * behavior).
   */
  deleteSessionRow?(sessionId: string): Promise<void>;
  /** Overall deadline for preparing a created session's effort (tests shorten it). */
  preparationDeadlineMs?: number;
  /** Poll step for the readiness probe inside that deadline (tests shorten it). */
  preparationPollMs?: number;
}

/** Default budget for forking a host, waiting for readiness and configuring its effort. */
const DEFAULT_PREPARATION_DEADLINE_MS = 20_000;
const DEFAULT_PREPARATION_POLL_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Remaining budget, floored so a single request can never outlive the deadline it belongs to. */
function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

/** Capture before the shared creator queue; policy changes affect only later calls. */
function captureManagedOpen(deps: CreateSessionByAgentDeps, policy: CreatorAdmissionPolicy) {
  const tabs = deps.manager();
  const summary = policy.kind === "native" ? tabs?.listTabs().find(t => t.sessionId === policy.openerSessionId) : undefined;
  const parent = summary && tabs?.getTab(summary.tabId);
  if (!parent?.childWorktreePolicy || !tabs) return undefined;
  const { proc, hostGeneration, workspace, projectRoot } = parent;
  return { parent, workspace, projectRoot, worktreeRefused: false, resources: tabs.childWorktreeResources,
    current: () => deps.manager() === tabs && tabs.getTab(parent.tabId) === parent &&
      parent.proc === proc && proc !== null && parent.hostGeneration === hostGeneration &&
      parent.workspace === workspace && parent.projectRoot === projectRoot && parent.state === "running" };
}

/**
 * The full `create_session` admission + creation path. Mirrors the previous
 * `main/index.ts` closure exactly; the wiring (this function + the real deps
 * bag) lives in `main/index.ts`, and `create-session-by-agent.test.ts` drives
 * this function with two connections to prove a non-active pin is primed
 * before the fork, and that a priming failure refuses with a safe reason.
 */
export async function createSessionForAgent(
  request: CreateSessionRequest,
  deps: CreateSessionByAgentDeps,
  policy: CreatorAdmissionPolicy = { kind: "external" },
): Promise<CreateSessionOutcome> {
  const managed = captureManagedOpen(deps, policy);
  const manager = deps.manager();
  const openerId = policy.kind === "native" ? manager?.sessionOpenInTab(policy.openerSessionId) : undefined;
  const opener = openerId ? manager?.getTab(openerId) : undefined;
  const openerProc = opener?.proc;
  let deliver: (() => Promise<{ state: string; messageId?: string }>) | undefined;
  const outcome = await creationAdmissionFor(deps.agentOpenedSessions, deps.listTabs).run(() =>
    createAdmittedSession(request, deps, policy, callback => { deliver = callback; }, managed), {
      limits: () => deps.currentSettings().sessionLimits,
      describe: async (busy, limit) => {
        const visible: string[] = [];
        const sessions = deps.sessions();
        for (const tab of busy) {
          if (!tab.tabId || !tab.workspace || !sessions) continue;
          try {
            // Restrict external diagnostics to the already-authorized requested
            // workspace and exposed sessions. Native access is rechecked.
            const key = deps.realpathSync(tab.workspace);
            const requestKey = deps.realpathSync(request.workspace);
            if (key !== requestKey) continue;
            if (policy.kind === "external") {
              if (!sessions.isExposed(tab.sessionId)) continue;
            } else {
              if (!deps.canViewAgentTab || !await deps.canViewAgentTab(policy.openerSessionId, tab.sessionId)) continue;
            }
            const handle = sessions.getHandle(tab.sessionId);
            visible.push(`tabId=${tab.tabId}, handle=${handle ?? "(none)"}, state=${tab.activityState ?? "unknown"}`);
          } catch { /* Fail closed on stale paths or permissions. */ }
        }
        return `Active agent-opened tab limit ${limit} reached. Wait for a turn to finish or close a busy tab.${visible.length ? ` Accessible busy tabs: ${visible.join("; ")}` : " No busy tabs in the requested workspace are available to this caller."}`;
      },
    });
  if (outcome.ok && opener && manager?.getTab(opener.tabId) === opener && opener.proc === openerProc)
    delete opener.childWorktreeRefusal;
  if (!outcome.ok && managed?.current() && managed.worktreeRefused)
    managed.parent.childWorktreeRefusal = outcome.detail ?? "Worktree creation failed; start a new session.";
  return outcome.ok && deliver ? { ...outcome, delivery: await deliver() } : outcome;
}

async function createAdmittedSession(request: CreateSessionRequest, deps: CreateSessionByAgentDeps,
  policy: CreatorAdmissionPolicy, afterCreation: (deliver: () => Promise<{ state: string; messageId?: string }>) => void,
  managed: ReturnType<typeof captureManagedOpen>): Promise<CreateSessionOutcome> {
  const projects = deps.projects;
  const tabs = deps.manager();
  const sessions = deps.sessions();
  if (projects === null || tabs === null || sessions === null) return { ok: false, reason: "not_ready" };
  let key: string;
  try {
    key = policy.kind === "native" ? deps.realpathSync(request.workspace) : canonicalWorkspaceKey(request.workspace, deps.realpathSync);
  } catch { return { ok: false, reason: "folder_not_found" }; }
  const peerKey = normalizePeerWorkspaceKey(key, deps.platform);
  const current = () => !managed || managed.current();
  const authorized = async () => {
    try {
      if (!current()) return false;
      const allowed = policy.kind === "native" ? peerKey !== null && await policy.authorize(request.workspace, peerKey, projects.isAllowed(key)) : projects.isAllowed(key);
      return allowed && current();
    } catch { return false; }
  };
  if (!await authorized()) return { ok: false, reason: "not_allowed" };
  const trust = await deps.readTrustStore();
  if (!current()) return { ok: false, reason: "not_allowed" };
  if (trust.folders[key]?.decision !== "trusted") return { ok: false, reason: "not_trusted" };
  if (tabs.atCapacity()) return { ok: false, reason: "too_many", detail: "The overall open-tab limit is reached. Close a tab or adjust Maximum open tabs in Settings." };
  const engine = request.engine ?? "core";
  if (managed) {
    let sameCheckout = false;
    try { sameCheckout = key === deps.realpathSync(managed.workspace); } catch { /* Refuse unreadable source. */ }
    if (engine !== "core" || !sameCheckout || !managed.resources) {
      managed.worktreeRefused = true;
      return { ok: false, reason: "not_ready", detail: "Worktree SessionOpen requires Core, the opener checkout, and an available allocator." };
    }
  }
  if (request.connection !== undefined && engine !== "core") return { ok: false, reason: "invalid_argument", detail: "connection is only available for core" };
  if (request.fast !== undefined && engine !== "codex") return { ok: false, reason: "invalid_argument", detail: "fast is only available for Codex" };
  if (request.account !== undefined && engine !== "codex") {
    // `account` names a Codex account; on any other engine there is nothing it
    // could select, so the caller gets an honest refusal instead of a session
    // that silently ignored half of its request.
    return {
      ok: false,
      reason: "invalid_account",
      detail: `\`account\` selects a Codex account and cannot be set for engine "${engine}"`,
    };
  }
  /**
   * Codex account (only for `engine: "codex"`). `account` is an OPAQUE
   * caller string — an id or a label — matched against main's own registry
   * here, never trusted as an id. An unmatched or ambiguous value is
   * `invalid_account` carrying the complete candidate list. With no
   * `account`, the session starts on the DEFAULT account; before that
   * existed, every API-created Codex tab silently ran on the user's
   * personal `~/.codex` plan.
   */
  let codexProfileId: string | undefined;
  let codexProfile: { id?: string; home?: string; authLink?: string } | undefined;
  if (engine === "codex") {
    if (request.account !== undefined) {
      if (deps.listCodexAccounts === undefined) return { ok: false, reason: "not_ready" };
      const picked = selectCodexAccount(request.account, await deps.listCodexAccounts());
      if (!picked.ok) {
        return {
          ok: false,
          reason: "invalid_account",
          detail: `no account named ${JSON.stringify(request.account)}; known accounts: ${picked.candidates.join(", ")}`,
        };
      }
      codexProfileId = picked.id;
    }
    if (deps.resolveCodexProfile !== undefined) {
      const resolved = await deps.resolveCodexProfile(codexProfileId);
      if (!resolved.ok) {
        return codexProfileId === undefined
          ? { ok: false, reason: "not_ready" }
          : { ok: false, reason: "invalid_account", detail: `the account ${JSON.stringify(codexProfileId)} is no longer available` };
      }
      codexProfile = resolved.codexProfile;
    } else if (codexProfileId !== undefined) {
      // An explicit account nobody can resolve must not degrade to the ambient home.
      return { ok: false, reason: "not_ready" };
    }
  }
  try {
    await deps.mcpSecretPrime(key);
    if (!current()) return { ok: false, reason: "not_allowed" };
  } catch {
    return { ok: false, reason: "not_ready" };
  }
  /**
   * for the CORE engine `model` selects the provider CONNECTION,
   * not an engine argv (see resolveCoreConnectionForModel).
   */
  let connectionId = engine === "core" ? deps.currentSettings().provider.activeConnectionId : undefined;
  let modelOverride: string | undefined;
  if (engine === "core" && request.connection !== undefined) {
    const connection = listConnectionTargets(deps.currentSettings()).connections.find((candidate) => candidate.id === request.connection);
    if (!connection) return { ok: false, reason: "invalid_model", detail: `unknown connection ${JSON.stringify(request.connection)}` };
    connectionId = connection.id;
    if (request.model !== undefined) {
      const model = connection.models.find((candidate) => candidate.id === request.model);
      if (!model) return { ok: false, reason: "invalid_model", detail: `model ${JSON.stringify(request.model)} is not offered by connection ${JSON.stringify(connection.id)}` };
      modelOverride = model.default ? undefined : model.id;
    }
  } else if (engine === "core" && request.model !== undefined) {
    const resolved = resolveCoreConnectionForModel(deps.currentSettings(), request.model);
    if (!resolved.ok) {
      return { ok: false, reason: "invalid_model", detail: resolved.detail };
    }
    connectionId = resolved.connectionId;
    modelOverride = resolved.model;
  }
  /**
   * a tab pinned to a NON-active connection spawns with that
   * connection's cached env; a cache miss is fail-closed (crash_looped). Prime
   * + reserve the pin BEFORE createTab. A priming failure is a clean refusal,
   * never a crashed tab, and carries a safe, actionable reason.
   */
  const pin = await deps.primeNewSessionPin(
    engine === "core" ? connectionId : undefined,
    deps.currentSettings().provider.activeConnectionId,
    deps.resolveResumePin,
  );
  if (!pin.ok) {
    return pin.reason === "connection_missing"
      ? { ok: false, reason: "invalid_model", detail: `connection ${pin.connectionId ?? "?"} no longer exists` }
      : { ok: false, reason: "not_ready", detail: pin.detail };
  }
  const releasePin = pin.release;
  if (!current()) { releasePin(); return { ok: false, reason: "not_allowed" }; }
  if (!await authorized()) {
    releasePin();
    return { ok: false, reason: "not_allowed" };
  }
  const sessionId = deps.randomUUID();
  let handle: string | undefined;
  let receipt: ChildWorktreeReceipt | undefined;
  let retained = false;
  const refuse = async (outcome: CreateSessionOutcome): Promise<CreateSessionOutcome> => {
    if (outcome.ok || !receipt || !managed) return outcome;
    managed.worktreeRefused = true;
    let phase = "unknown";
    if (!retained) {
      retained = true;
      try { phase = (await tabs.settleManagedWorktree(receipt)).phase; }
      catch { /* The durable allocation receipt remains available. */ }
    }
    return { ...outcome, detail: `${outcome.detail ?? outcome.reason}. Worktree ${phase}: ${receipt.path} (${receipt.branch}).` };
  };
  /**
   * Registers everything the FIRST port envelope (and the sidebar) attributes
   * this session by: agent ownership, the shared/exposed flag, and the handle
   * that doubles as the tab title. `deliverTabPort` builds that envelope from
   * live state, so this must run BEFORE the port is delivered — for a deferred
   * first fork that delivery happens inside the fork's own completion, before
   * `createTabAwaitingInitialSpawn` reports (GitHub #6). A SYNCHRONOUS fork has
   * not delivered anything yet at that point, so the success path below calls
   * it before delivering itself.
   */
  const registerAttribution = (): void => {
    deps.agentOpenedSessions.add(sessionId);
    // Native creation preserves the access default registered by createTab.
    if (policy.kind === "external") { sessions.set(sessionId, true); deps.enableExternalApprovalsForNewTask?.(sessionId); }
    else deps.agentSessionOpeners?.set(sessionId, policy.openerSessionId);
    if (request.handle === undefined) return;
    const normalized = normalizeHandle(request.handle);
    if (!normalized.ok || normalized.handle === null) return;
    const isLive = (id: string) => deps.listTabs().some((tab) => tab.sessionId === id);
    if (!sessions.setHandle(sessionId, normalized.handle, isLive).ok) return;
    handle = normalized.handle;
    deps.agentSessionTitles.set(sessionId, handle);
    // Never awaited or fatal; main retains the title for a later host generation.
    try {
      deps.pushAgentTitle?.(sessionId);
    } catch (error) {
      console.warn("[main] failed to push agent session title", error);
    }
  };
  /**
   * A native engine's `model` is argv-only at fork time, where the host
   * resolves it privately against the account's live catalog. A value that
   * catalog cannot match would then be replaced by the engine's default
   * silently — the caller is told its model was accepted while the session
   * runs something else. So for "codex"/"claude" the request is ALSO applied
   * and confirmed through the host's `set_session_model` before the tab is
   * published: the same catalog decides, but an id it does not offer is an
   * explicit `invalid_model` refusal (and the half-made tab is rolled back).
   */
  const needsModelConfirmation = engine !== "core" && request.model !== undefined;
  const wantsPreparation = request.effort !== undefined || request.mode !== undefined || request.fast !== undefined || needsModelConfirmation;
  let created: Awaited<ReturnType<TabHostManager["createTabAwaitingInitialSpawn"]>>;
  try {
    // GitHub #6: the first fork can be parked in a provider refresh. Await its
    // outcome — reporting the session as created before that fork ran let the
    // folder vanish during the wait while the API had already answered with a
    // session that could never receive a message (and spent its creation slot).
    if (managed) {
      const snapshot = await managed.resources!.snapshot(managed.workspace, managed.projectRoot);
      if (!current()) return refuse({ ok: false, reason: "not_allowed" });
      receipt = await managed.resources!.allocate(snapshot, { parentSessionId: managed.parent.sessionId, childSessionId: sessionId });
      if (!await authorized()) return refuse({ ok: false, reason: "not_allowed" });
    }
    created = await tabs.createTabAwaitingInitialSpawn({
      workspace: receipt?.path ?? key,
      ...(managed ? { projectRoot: managed.projectRoot, childWorktree: receipt, initialSpawnAllowed: current } : {}),
      sessionId,
      resume: false,
      engine,
      ...(engine !== "core" && request.model !== undefined ? { engineModel: request.model } : {}),
      ...(modelOverride !== undefined ? { modelOverride } : {}),
      ...(connectionId !== undefined ? { connectionId } : {}),
      ...(codexProfile !== undefined ? { codexProfile } : {}),
      // GitHub #6: a deferred fork delivers its port from its own completion,
      // i.e. before this await resolves — the attribution must already be
      // registered for that first envelope to carry the agent badge + title.
      beforeDeferredPortDelivery: () => registerAttribution(),
      ...(wantsPreparation || managed ? { deferPublication: true } : {}),
    });
  } catch (error) {
    if (!managed) throw error;
    managed.worktreeRefused = true;
    return refuse({ ok: false, reason: "not_ready", detail: error instanceof Error ? error.message : "Session creation failed" });
  } finally {
    releasePin();
  }
  if (!created.ok) {
    // GitHub #6: the folder can vanish between the server's realpath check and
    // this asynchronous preparation (trust, secrets, connection priming) — or
    // while the first fork is parked in a provider refresh. Main then rolls the
    // half-made tab (and its binding) back instead of reporting a session that
    // can never receive a message; propagate that as the folder refusal, not the
    // generic not_ready. Nothing was registered and the caller's rate budget
    // stays unspent (only `ok` creations count).
    if (created.reason === "folder_not_found") return refuse({ ok: false, reason: "folder_not_found" });
    return refuse({ ok: false, reason: created.reason === "max_tabs" ? ("too_many" as const) : ("not_ready" as const) });
  }
  const tab = created.tab;

  /**
   * Discards a prepared session whose model or effort could not be configured.
   * Order is load-bearing: the row is deleted only from the host-gone callback,
   * so a late host write cannot recreate the row we delete. When the host
   * outlives the reaper's deadlines that callback is armed for its real exit
   * and the refusal returns first — the deletion still happens, just later.
   * Only the id minted by this attempt is ever deleted.
   */
  const abortPrepared = async (
    reason: "invalid_model" | "invalid_effort" | "invalid_mode" | "invalid_argument" | "not_ready" | "not_allowed",
    detail?: string,
  ): Promise<CreateSessionOutcome> => {
    const deleteRow = async (): Promise<void> => {
      if (deps.deleteSessionRow === undefined) return;
      try {
        await deps.deleteSessionRow(sessionId);
      } catch {
        // A leftover picker row must never turn the refusal into an error.
      }
    };
    await tabs.abortPreparedTab(tab.tabId, deleteRow);
    return refuse({ ok: false, reason, ...(policy.kind === "native" ? { sessionId, tabId: tab.tabId } : {}), ...(detail !== undefined ? { detail } : {}) });
  };

  if (!current()) return abortPrepared("not_ready", "The opener changed during creation");

  if (wantsPreparation) {
    const deadline = Date.now() + (deps.preparationDeadlineMs ?? DEFAULT_PREPARATION_DEADLINE_MS);
    const pollMs = deps.preparationPollMs ?? DEFAULT_PREPARATION_POLL_MS;
    // 1. Readiness only. The host is reachable over the internal control plane
    // before it is published, so this probe observes the REAL new host (and
    // thereby its real model vocabulary) instead of main guessing a default.
    let ready = false;
    for (;;) {
      try {
        await tabs.communicationRequest(sessionId, "get_session_status", undefined, tab.workspace, {
          timeoutMs: remaining(deadline),
        });
        if (!current()) return abortPrepared("not_ready", "The opener changed during preparation");
        ready = true;
        break;
      } catch {
        // Host still booting, or it never will: bounded by the deadline below.
      }
      if (!current()) return abortPrepared("not_ready", "The opener changed during preparation");
      if (Date.now() >= deadline) break;
      await delay(Math.min(pollMs, remaining(deadline)));
      if (!current()) return abortPrepared("not_ready", "The opener changed during preparation");
    }
    if (!ready) return abortPrepared("not_ready", "the new session host did not become ready in time");

    // 2. The model first: the effort below is validated against the model the
    // session actually runs, so it must already be the requested one. Exactly
    // one mutation — an unknown transport outcome is never retried, because a
    // second attempt could apply a different model than the one reported. An id
    // the account does not offer is the host's `invalid_model`, never a quiet
    // default, and the half-made tab is rolled back.
    if (needsModelConfirmation) {
      let modelOutcome: unknown;
      try {
        modelOutcome = await tabs.communicationRequest(
          sessionId,
          SET_SESSION_MODEL_OPERATION,
          { model: request.model } satisfies SetSessionModelPayload,
          tab.workspace,
          { timeoutMs: remaining(deadline) },
        );
      } catch {
        return abortPrepared("not_ready", "the new session could not confirm its model");
      }
      const modelResult = modelOutcome as SetSessionModelOutcome | null;
      if (modelResult === null || typeof modelResult !== "object" || typeof modelResult.ok !== "boolean") {
        return abortPrepared("not_ready", "the new session could not confirm its model");
      }
      if (!modelResult.ok) {
        // `invalid_model` keeps the host's classification and complete detail
        // (engine, requested value, available ids) verbatim.
        return modelResult.reason === "invalid_model"
          ? abortPrepared("invalid_model", modelResult.detail)
          : abortPrepared("not_ready", modelResult.detail);
      }
    }

    if (request.mode !== undefined) {
      let result: Awaited<ReturnType<import("../host/session.js").Session["communicationSetMode"]>> | null;
      try { result = await tabs.communicationRequest(sessionId, "set_session_mode", { mode: request.mode, allowEscalation: projects.isAllowed(managed?.projectRoot ?? key) && projects.isEscalationAllowed?.(managed?.projectRoot ?? key) === true }, tab.workspace, { timeoutMs: remaining(deadline) }) as typeof result; }
      catch { return abortPrepared("not_ready", "the new session could not configure its permission mode"); }
      if (!result || typeof result.ok !== "boolean") return abortPrepared("not_ready", "the new session could not configure its permission mode");
      if (!result.ok) return abortPrepared(result.reason, result.detail);
      if (!current()) return abortPrepared("not_ready", "The opener changed during preparation");
    }
    // 3. Exactly one effort mutation, same no-retry rule.
    if (request.effort !== undefined) {
      let outcome: unknown;
      try {
        outcome = await tabs.communicationRequest(
          sessionId,
          SET_SESSION_EFFORT_OPERATION,
          { effort: request.effort },
          tab.workspace,
          { timeoutMs: remaining(deadline) },
        );
      } catch {
        return abortPrepared("not_ready", "the new session could not confirm its reasoning effort");
      }
      if (!current()) return abortPrepared("not_ready", "The opener changed during preparation");
      const result = outcome as SetSessionEffortOutcome | null;
      if (result === null || typeof result !== "object" || typeof result.ok !== "boolean") {
        return abortPrepared("not_ready", "the new session could not confirm its reasoning effort");
      }
      if (!result.ok) {
        // `invalid_effort` keeps the host's classification and complete detail
        // (model, requested value, allowed list) verbatim.
        return result.reason === "invalid_effort"
          ? abortPrepared("invalid_effort", result.detail)
          : abortPrepared("not_ready", result.detail);
      }
    }
    if (request.fast !== undefined) {
      let result: SetSessionFastOutcome | null;
      try { result = await tabs.communicationRequest(sessionId, SET_SESSION_FAST_OPERATION, request.fast, tab.workspace, { timeoutMs: remaining(deadline) }) as SetSessionFastOutcome | null; }
      catch { return abortPrepared("not_ready", "the new session could not configure its speed"); }
      if (!result || typeof result !== "object" || typeof result.ok !== "boolean") return abortPrepared("not_ready", "the new session could not configure its speed");
      if (!result.ok) return abortPrepared(result.reason === "invalid_argument" ? "invalid_argument" : "not_ready", result.detail);
    }
  }
  if (wantsPreparation || managed) {
    if (managed && !await authorized()) return abortPrepared("not_ready", "The opener is no longer authorized");
    // 4. Only now does this session exist for anyone else.
    if (!tabs.publishPreparedTab(tab.tabId)) {
      return abortPrepared("not_ready", "the prepared session host exited before it could be published");
    }
  }

  if (created.deferred !== true || wantsPreparation || managed) {
    registerAttribution();
    tabs.deliverTabPort(tab);
  }
  if (policy.kind === "native" && request.firstMessage !== undefined) {
    const payload = request.firstMessage;
    // Delivery may wait on a host indefinitely; it must not retain the creation slot.
    afterCreation(async () => {
      try {
        return await authorized() && policy.deliverFirstMessage
          ? await policy.deliverFirstMessage(sessionId, payload) : { state: "rejected" };
      } catch { return { state: "unknown" }; }
    });
  }
  return { ok: true, sessionId, tabId: tab.tabId, ...(handle !== undefined ? { handle } : {}) };
}
