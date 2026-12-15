/**
 * Tab control-plane IPC handlers (design/phase-2.md §3.2/§4.1): the three
 * `ipcMain.handle` endpoints the renderer drives via its contextBridge `anycode`
 * object. Requests are zod-validated here — main is the trust boundary for the

 * page is parsed before it reaches the manager/persistence.
 *
 * zod is imported directly (a direct dep of @anycode/desktop), NOT through the
 * @anycode/core barrel: routing runtime schemas through the barrel would bundle
 * core's ai-SDK runtime into the thin main process. The channel constants + wire
 * types come from shared/tabs.ts (value-only, no zod), the persistence access
 * point from the @anycode/core/persistence subpath (via main/index.ts wiring).
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { guardedIpcHandle, guardedIpcOn } from "./ipc-guard.js";
import { z } from "zod";
import type { HistoryItem, PersistencePort, SessionMeta, SqlitePersistenceAdapter } from "@anycode/core";
import { projectClaudeHistory } from "../host/engines/claude/history-projection.js";
import {
  SESSION_RENAME_CHANNEL,
  ENGINES_LIST_CHANNEL,
  SESSIONS_LIST_CHANNEL,
  SESSIONS_DELETE_OLDER_CHANNEL,
  SESSION_DELETE_CHANNEL,
  TAB_CLOSE_CHANNEL,
  TAB_CREATE_CHANNEL,
  TAB_BOOTSTRAP_CHANNEL,
  TAB_SELECT_CHANNEL,
  TAB_REBIND_CHANNEL,
  WORKSPACE_PICK_CHANNEL,
} from "../shared/tabs.js";
import type {
  SessionRenameRequest, SessionRenameResult, TabTitleSnapshot,
  AvailableEngines,
  CloseTabResult,
  CreateTabRequest,
  CreateTabResult,
  DeleteSessionResult,
  DeleteSessionsOlderResult,
  SessionDeleteSummaryWire,
  SessionSummary,
  TabRebindRequest,
  TabRebindResult,
  WorkspacePickResult,
  CodexNotReadyReason,
} from "../shared/tabs.js";
import type { CodexDoctorReport } from "../shared/codex-doctor.js";
import { canonicalWorkspace, type TabHostManager } from "./tabs.js";
import { isEngineId, type EngineId } from "../shared/engines.js";
// CUT-S2 §10.5/§10.8.1 point 5: `isValidChildId` is the SAME
// shape/charset pre-flight the parent host's RPC client (host/child-session-port.ts)
// runs before putting a spawnToolCallId on the child-spawn wire — reused here
// so a malformed id from a compromised/buggy renderer is refused BEFORE it
// ever reaches `getChildSession` (fail-closed, §2.5's "avtorizatsiya rodstvom").
import { isValidChildId } from "../shared/child-sessions.js";
// CUT-S2 §2.5/§10.8.1: the read-only completed-child history channel's
// wire item shape — imported type-only from shared/protocol.ts (unrestricted
// read access; only EDITING apps/desktop/src/shared/** is out of this slice's
// fence). `CHILD_HISTORY_CHANNEL`/`ChildHistoryResult` themselves are NOT
// declared in shared/** (that tree is frozen for this slice) — they are
// duplicated across this file, preload/index.ts, and the renderer's
// child-history.ts, the SAME "duplicated on purpose" convention this codebase
// already uses for ARTIFACT_READ_IMAGE_CHANNEL/ArtifactReadImageResult across
// main/artifacts-ipc.ts, preload/index.ts, and renderer/src/anycode-window.d.ts.
import type { WireHistoryItem } from "../shared/protocol.js";

/** Structural view of dialog.showOpenDialog (injected so main owns the real one). */
export interface DialogLike {
  showOpenDialog(options: {
    properties: Array<"openDirectory">;
    defaultPath?: string;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/**
 * Resolution of a resumed session's pinned provider connection (W10):
 * `ok` with the connection id to re-pin the tab to (undefined = a legacy session
 * with no pin — resume on the current default, documented behaviour), or a
 * refusal carrying the deleted connection's id (the renderer offers a
 * replacement instead of silently switching accounts).
 *
 * W10-FIX F3: the `ok` branch carries a `release` the caller MUST invoke
 * (in a `finally`) once the tab is registered or on any failure — it drops the
 * synchronous pin reservation that guards the resume/delete race. Optional so
 * legacy wiring / unit fixtures that don't reserve stay source-compatible.
 */
export type ResumePinResult =
  | { ok: true; connectionId?: string; release?: () => void }
  | { ok: false; connectionId: string };

/**
 * Resolution of an opaque Codex profile id — the draft's pick on a `new`
 * request, or a resumed session's persisted `codexProfileId` (codex-profiles
 * cut §3.3, W3-F) — into the argv facts main/tabs.ts's `createTab` forwards.
 * `codexProfile` absent on the `ok` branch means the `system` pseudo-profile
 * (byte-identical ambient CODEX_HOME, main/tabs.ts's own `null` default).
 * `ok: false` is a fail-closed refusal (deleted/invalid registry id) — the
 * caller must never silently fall back to spawning on the ambient account.
 */
export type ResolveCodexProfileResult =
  | { ok: true; codexProfile?: { id?: string; home?: string; authLink?: string } }
  | { ok: false };

export interface TabIpcDeps {
  providerReadiness?(connectionId?: string): Promise<import("../shared/settings.js").ProviderReadiness>;
  manager: TabHostManager;
  readSessionTitles?(id: string): TabTitleSnapshot;
  setSessionUserTitle?(id: string, title: string | null, allowUnmaterialized: boolean): boolean;
  /**
   * part C: awaited before a tab is created so the MCP secret
   * hand-off for the workspace is current when spawnTabHost reads it. Optional.
   */
  primeMcpSecrets?(workspace: string): Promise<void>;
  /**
   * The picker/resume reads main uses (§2.3), plus `touchSession` (W10-FIX F1):
   * re-pinning a resumed session to a replacement connection writes only
   * `SessionMetaPatch.connectionId` (already part of the core port — ZERO core
   * delta). CUT-S2 §2.5/§10.8.1 (slice C4) additive: `getChildSession`
   * (relationship-authorized point lookup — null for a non-child or a child of
   * a DIFFERENT parent) + `loadHistory` (the authorized child's own transcript)
   * back the read-only `CHILD_HISTORY_CHANNEL` handler below.
   */
  persistence: Pick<
    PersistencePort,
    | "getRootSession"
    | "listRootSessions"
    | "touchSession"
    | "getChildSession"
    | "getSessionById"
    | "loadHistory"
    | "deleteSession"
    | "listSessionsOlderThan"
    | "deleteSessions"
  > & Partial<Pick<SqlitePersistenceAdapter, "listClaudeTranscriptItems">>;
  dialog: DialogLike;
  /** Production gate proves the path is still a registered worktree on the persisted branch. */
  validateWorktreeResume?(meta: SessionMeta): Promise<boolean>;
  /**
   * best-effort removal of the deleted sessions'
   * artifact directories (NodeArtifactStore.removeSession per id, called with
   * the cascade summary's removedIds — roots plus children). Absent (legacy
   * tests) => deletion proceeds, the age-based sweep remains the backstop.
   * Never fails the delete: handlers wrap it in try/catch.
   */
  removeSessionArtifacts?(sessionIds: readonly string[]): Promise<void>;
  /**
   * The active provider connection id, pinned onto a NEW core session at creation
   * (W10). Undefined = no default configured (a fresh install, or an
   * env-override boot) — the tab stays unpinned and runs on the current default.
   * Never consulted for a non-core engine (Codex owns its own account).
   */
  activeConnectionId?(): string | undefined;
  /**
   * cut-1 stage A: does this connection id exist in main's live
   * connection registry right now? Backs the New Session model picker's
   * cross-connection pick — a `new` request's explicit `connectionId` is
   * validated against this BEFORE it is trusted (see handleCreate). Absent =
   * legacy wiring / unit fixtures with no registry to check; an explicit id
   * then fail-closed refuses (never a silent fallback to the active
   * connection) rather than trusting an unverifiable id.
   */
  connectionExists?(connectionId: string): boolean;
  /**
   * cut-1 review fix (P1, owner live smoke): primes the per-connection
   * fork env for an explicit NEW-tab connection pick, mirroring what
   * `resolveResumePin` already does for a RESUMED tab's stored pin. Without this,
   * `hostEnvByConnection` (main/index.ts) is only ever filled by the resume path
   * and `refreshProviderState`'s already-live tabs — a `new` request pinned to a
   * non-active connection reached `manager.createTab` with no primed env and was
   * refused fail-closed by the spawn guard (main/tabs.ts). Called ONLY after
   * `connectionExists` has already validated the id. Absent = legacy wiring /
   * unit fixtures with no env cache to prime (byte-identical to before this fix).
   * A rejection is fail-closed `not_ready`, never a silent spawn on unprimed env.
   */
  ensureConnectionEnv?(connectionId: string): Promise<void>;
  /**
   * cut-2 (§D3/D5 of the design doc): the MODEL the target
   * connection is currently configured with, read off main's live settings
   * (`connectionById(settings, id)?.model`). `handleTabRebind` stamps it over
   * the session row (`touchSession({ model })`) so the row never describes a
   * posture the re-bound host does not actually run: a core host reads its
   * boot model off the fork ENV (`currentModel = envConfig.model`,
   * host/index.ts), which after the rebind IS the target connection's model —
   * the resume path itself never writes the model column. Absent = legacy
   * wiring / unit fixtures; the pin is still re-written, only the model column
   * is left as-is.
   */
  /**
   * GitHub #33: writes the TARGET connection's model during a re-bind —
   * `handleConnectionUpdate`'s own settings writer, invoked from here so the
   * write is part of the same locked operation as the child gate and the
   * drain. The renderer no longer writes it first: a switch the user then
   * declines must leave the connection exactly as it was, and there must be
   * no window in which a child could be admitted between the gate and the
   * write. Absent (legacy wiring / unit fixtures) = a request carrying `model`
   * fails closed with `model_write_failed` rather than booting the target on a
   * model the user did not pick.
   */
  writeConnectionModel?(connectionId: string, model: string): Promise<boolean>;
  /**
   * Resolves the connection a RESUMED session is pinned to (W10). Absent
   * = pinning disabled (legacy wiring / unit fixtures) so resume behaves as before.
   */
  resolveResumePin?(meta: SessionMeta): Promise<ResumePinResult>;
  /**
   * Resolves an opaque Codex profile id against main's profile registry
   * (codex-profiles cut §3.3, W3-F) — called with a `new` request's draft
   * pick, or a resumed session's persisted `codexProfileId`. Absent = profile
   * resolution disabled (legacy wiring / unit fixtures); a request/session
   * carrying a profile id then REFUSES fail-closed (see handleCreate) rather
   * than silently spawning on the ambient account.
   *
   * `undefined` is the DEFAULT account: the registry's configured
   * `settings.codex.activeProfileId` (Settings → Codex "Make default"), or
   * the `system` pseudo-profile when nothing is chosen. Every session born
   * without an explicit pick — the start screen, the Sessions API — resolves
   * through this one call, which is what closes the
   * "missing codexProfileId ⇒ system" gap.
   */
  resolveCodexProfile?(profileId: string | undefined): Promise<ResolveCodexProfileResult>;
  /**
   * Reads WITHOUT deleting the model a rollout import pinned for a session (S4-1
   * arm 2, W4-F1; L4·1 peek-then-confirm). The FIRST resume of an imported session
   * PEEKS this to stamp it over the fork env's ANYCODE_MODEL so the tab boots on the
   * user's picked model, not the active connection's default (§8.8). The pick is
   * burned via `consumePendingImportModel` ONLY after createTab succeeds, so a
   * refused/aborted resume leaves it intact for a later retry. Absent = disabled
   * (legacy wiring / unit fixtures); a `new` request never consults it, and a
   * non-imported resume finds no entry — both byte-identical to pre-S4-1.
   */
  peekPendingImportModel?(sessionId: string): string | undefined;
  /**
   * Consumes (reads-and-deletes) the pick previously surfaced by
   * `peekPendingImportModel`, called ONLY after a successful createTab on the
   * resume path (L4·1 peek-then-confirm) so consume-once triggers on the commit,
   * never on a refused attempt. Absent = disabled (legacy wiring / unit fixtures).
   */
  consumePendingImportModel?(sessionId: string): string | undefined;
  /**
   * is the readiness verdict for this engine/profile KNOWN yet? Splits
   * `canSpawn`'s fail-closed false into known-bad (refuse) vs unknown (await
   * `hydrateEngineReady` before the verdict). The boot-time Codex recheck is
   * fire-and-forget (main/index.ts), so until its first doctor snapshot lands —
   * and indefinitely for a profile nobody diagnosed yet — the sync gate reads a
   * false that is really "not known", not "not configured". Absent = every
   * verdict counts as known (legacy wiring / unit fixtures — byte-identical).
   */
  engineReadyKnown?(engine: EngineId, codexProfileId?: string): boolean;
  /**
   * awaits the first readiness verdict for an engine/profile whose
   * answer is still UNKNOWN (codex: runs — or coalesces onto — the doctor
   * recheck for that profile; core readiness is settled at boot before IPC
   * registers, so it never reaches here). Called ONLY after `engineReadyKnown`
   * reported unknown, so a genuinely unconfigured provider/profile never
   * triggers a doctor run per click. Best-effort: a rejection is swallowed by
   * the caller and leaves the gate fail-closed.
   */
  hydrateEngineReady?(engine: EngineId, codexProfileId?: string): Promise<unknown>;
  validateAcpWorkspace?(workspace: string): Promise<boolean>;
  /**
   * the last cached Codex doctor verdict for this profile
   * (absent id = the active one), or undefined when none landed. Read-only —
   * lets `notReady` carry the doctor's exact status (signed_out,
   * update_required, not_installed, error) into the refusal so the renderer
   * can show engine-correct copy instead of the generic one. Absent = legacy
   * wiring / unit fixtures: plain refusal, byte-identical to before.
   */
  latestCodexReport?(codexProfileId?: string): CodexDoctorReport | undefined;
  /**
   * async freshness guard for a KNOWN-READY codex verdict —
   * detects an externally-changed binary (size+mtime stamp vs the cached
   * doctor verdict) and force-rechecks (which itself runs the bounded
   * refresh-before-refuse) before the spawn is allowed or refused. Called
   * before the host fork, so a stale policy can never reach the host preflight
   * without a refresh attempt first. Absent = legacy behavior.
   */
  verifyCodexSpawn?(codexProfileId?: string): Promise<boolean>;
}

async function notReady(
  deps: TabIpcDeps,
  engine: string,
  connectionId?: string,
  codexProfileId?: string,
): Promise<CreateTabResult> {
  if (engine !== "core") {
    if (engine === "acp") return { ok: false, reason: "not_ready", detail: "OpenCode CLI is unavailable; install it and retry." };
    // with the doctor-cache dependency wired, carry the exact
    // verdict for the requested/resumed profile into the refusal. No report,
    // a ready report inconsistent with the spawn gate, a getter failure, or
    // any other status all fall back to the generic codex_error. A trust
    // refusal stays codex_error and carries its binary path separately.
    if (engine === "codex" && deps.latestCodexReport !== undefined) {
      let report: CodexDoctorReport | undefined;
      try {
        report = deps.latestCodexReport(codexProfileId);
      } catch {
        report = undefined;
      }
      let notReadyReason: CodexNotReadyReason | undefined;
      let notReadyDetail: string | undefined;
      let notReadyBinaryPath: string | undefined;
      if (report?.status === "signed_out") {
        notReadyReason = "codex_signed_out";
      } else if (report?.status === "update_required") {
        notReadyReason = "codex_update_required";
        notReadyDetail = report.version;
      } else if (report?.status === "not_installed") {
        notReadyReason = "codex_not_installed";
      } else if (report?.status === "error") {
        notReadyReason = "codex_error";
        notReadyBinaryPath = report.trustRefusal?.binaryPath;
      } else {
        notReadyReason = "codex_error";
      }
      return {
        ok: false,
        reason: "not_ready",
        notReadyReason,
        ...(notReadyDetail !== undefined ? { notReadyDetail } : {}),
        ...(notReadyBinaryPath !== undefined ? { notReadyBinaryPath } : {}),
      };
    }
    return { ok: false, reason: "not_ready" };
  }
  if (!deps.providerReadiness) return { ok: false, reason: "not_ready" };
  try {
    const status = await deps.providerReadiness(connectionId);
    const notReadyReason = !status.transportReady ? "transport_unsupported" : !status.apiKeyReady ? "credential_missing" : !status.modelReady ? "model_missing" : undefined;
    return { ok: false, reason: "not_ready", ...(notReadyReason ? { notReadyReason } : {}) };
  } catch {
    return { ok: false, reason: "not_ready" };
  }
}

/** exported for tests (tab-ipc.test.ts): the fail-closed request schema. */
export const createTabRequestSchema: z.ZodType<CreateTabRequest> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("new"),
    workspace: z.string().min(1).max(4096).optional(),
    // SLICE-CC A1: "claude" widened alongside "codex" — a claude tab request
    // is still refused by spawnableWhenKnown (canSpawn is unconditionally
    // false until CC-C, main/tabs.ts), never by this schema.
    engine: z.enum(["core", "codex", "claude", "acp"]).optional(),
    acpProfileId: z.string().min(1).max(128).optional(),
    // W3 join: bounds only (a hostile-length string). IDENTITY is the host's
    // job (its own live catalog / frozen preset table), never main's.
    engineModel: z.string().min(1).max(128).optional(),
    enginePreset: z.string().min(1).max(128).optional(),
    // Codex-profiles W3-F: bounds only (a hostile-length string) — main
    // resolves the id against its own registry (resolveCodexProfile), never
    // trusts it directly, same discipline as engineModel/enginePreset above.
    codexProfileId: z.string().min(1).max(128).optional(),
    // cut-1 stage A: bounds only (a hostile-length string) — main
    // resolves the id against its own live connection registry
    // (deps.connectionExists), never trusts it directly, same discipline as
    // codexProfileId above.
    connectionId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    kind: z.literal("resume"),
    sessionId: z.string().min(1),
    // W10-FIX F1: additive-optional re-pin target (bounds only — main validates
    // existence against live settings via resolveResumePin, never trusts the id).
    replacementConnectionId: z.string().min(1).max(128).optional(),
  }),
]);

const closeTabRequestSchema = z.object({ tabId: z.string().min(1) });

/**
 * cut-2: the fail-closed re-bind request schema. Bounds only (a
 * hostile-length string) — main resolves the tab against its own live
 * registry (`manager.getTab`) and the connection against
 * `deps.connectionExists`, never trusting either id, the same discipline as
 * `createTabRequestSchema`'s `connectionId`.
 */
const tabRebindRequestSchema: z.ZodType<TabRebindRequest> = z.object({
  tabId: z.string().min(1).max(128),
  connectionId: z.string().min(1).max(128),
  priorEffort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  // GitHub #33 (additive): the model the pick chose on the TARGET connection —
  // written by main inside the locked rebind, never by the renderer first.
  model: z.string().min(1).max(256).optional(),
  // `dryRun` = validate and answer, mutate nothing; `cancelChildren` = the
  // user's explicit consent to the cancellation a re-bind performs. Both are
  // booleans only — no other shape is accepted.
  dryRun: z.boolean().optional(),
  cancelChildren: z.boolean().optional(),
});

/** cut-2: exported for tests (tab-ipc.test.ts) — the fail-closed re-bind request schema. */
export { tabRebindRequestSchema };

/** single hard-delete — the id only; the active/not-found verdicts are main's, below. */
const sessionDeleteRequestSchema = z.object({ sessionId: z.string().min(1) });

/**
 * bulk delete of one project's sessions older than N whole days.
 * `dryRun` counts the candidates (and the active skips) without deleting —
 * the renderer's confirm dialog shows exactly this number BEFORE committing.
 */
const sessionsDeleteOlderRequestSchema = z.object({
  workspace: z.string().min(1).max(4096),
  olderThanDays: z.number().int().min(1).max(3650),
  dryRun: z.boolean().optional(),
});

const DAY_MS = 24 * 60 * 60 * 1000;

function emptyDeleteSummaryWire(): SessionDeleteSummaryWire {
  return {
    deleted: [],
    skippedActive: [],
    removedIds: [],
    counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
  };
}

/**
 * active-session gate (the persistence layer itself never checks
 * liveness): a session is undeletable while THAT session is bound to a live
 * tab. Two accessors answer the same question, because `sessionOpenInTab`
 * alone has a spawn-window race — a running host whose session row is not
 * flushed yet is reachable through `listTabs()` before the index answers for
 * it — and a worktree-relocated tab is reached the same way.
 *
 * Narrowed by the owner's live smoke 15.08 (defect 3). The original
 * clause refused a session while ANY tab lived on its project, which hid the
 * delete affordance from EVERY row of a project as soon as one session there
 * was open — i.e. in the state the app is normally in. A sibling session is
 * not a conflict: the sidebar lists roots only, `deleteSessionTree` walks the
 * target's own tree, and the store is one database either way.
 * children need no clause of their own — a child runs inside its root's host,
 * so a root with no tab has no running child to protect.
 */
export function isSessionActive(deps: TabIpcDeps, sessionId: string): boolean {
  if (deps.manager.sessionOpenInTab(sessionId) !== undefined) {
    return true;
  }
  // Second accessor, same question: a tab may carry the session id without the
  // openInTab index answering for it (spawn window, relocated worktree tab).
  // Matching on the ID — never on the workspace — is what keeps a SIBLING
  // session of the same project deletable.
  return deps.manager.listTabs().some((tab) => tab.sessionId === sessionId);
}

/** hard-delete one session. Exported for tests (tab-ipc.test.ts). */
export async function handleSessionDelete(deps: TabIpcDeps, sessionId: string): Promise<DeleteSessionResult> {
  const meta = await deps.persistence.getRootSession(sessionId);
  if (meta === null) {
    return { ok: false, reason: "not_found" };
  }
  if (isSessionActive(deps, sessionId)) {
    return { ok: false, reason: "active" };
  }
  const summary = await deps.persistence.deleteSession(sessionId);
  // a hard delete is the ONLY session-death point that
  // removes artifacts (tab close / quit keep them — the session stays
  // resumable). Best-effort: never fails the delete itself.
  if (summary.removedIds.length > 0) {
    try {
      await deps.removeSessionArtifacts?.(summary.removedIds);
    } catch (error) {
      console.warn(`[tab-ipc] artifact cleanup failed for session ${sessionId}:`, error);
    }
  }
  return { ok: true, summary: { ...summary, skippedActive: [] } };
}

/**
 * bulk delete. Candidates come from `listSessionsOlderThan` (roots
 * only — children ride their root's cascade); active ones are SKIPPED, not
 * blocking, and reported in `skippedActive`. `dryRun` returns the exact same
 * selection with zero deletion so the confirm dialog can quote the count.
 * Exported for tests (tab-ipc.test.ts).
 */
export async function handleSessionsDeleteOlder(
  deps: TabIpcDeps,
  req: { workspace: string; olderThanDays: number; dryRun?: boolean },
): Promise<DeleteSessionsOlderResult> {
  const cutoff = Date.now() - req.olderThanDays * DAY_MS;
  const candidates = await deps.persistence.listSessionsOlderThan(req.workspace, cutoff);
  const deletable: string[] = [];
  const skippedActive: string[] = [];
  for (const meta of candidates) {
    if (isSessionActive(deps, meta.id)) {
      skippedActive.push(meta.id);
    } else {
      deletable.push(meta.id);
    }
  }
  if (req.dryRun === true) {
    const summary = emptyDeleteSummaryWire();
    summary.deleted = deletable;
    summary.skippedActive = skippedActive;
    return { ok: true, summary };
  }
  const deleted = await deps.persistence.deleteSessions(deletable);
  // same best-effort artifact cleanup as the single
  // delete above, over the merged cascade of the whole batch. (dryRun returns
  // before this point, so a dry run never removes anything.)
  if (deleted.removedIds.length > 0) {
    try {
      await deps.removeSessionArtifacts?.(deleted.removedIds);
    } catch (error) {
      console.warn(`[tab-ipc] artifact cleanup failed for bulk delete:`, error);
    }
  }
  return { ok: true, summary: { ...deleted, skippedActive } };
}

/** optional page size for the sidebar's default capped view — applied WITHIN
 *  each project, so one busy project cannot push other projects' folders out
 *  of the page. Fail-open: an unparseable request degrades to the full list.
 *  Bounds mirror the CLI picker's limit discipline (1..1000 whole numbers). */
export const sessionsListRequestSchema = z.object({
  limit: z.number().int().min(1).max(1000).optional(),
});

/** the sidebar list read, exported for tests (handleSessionsDeleteOlder
 *  precedent). Root-only by construction (S2a §2.4). `limit ===
 *  undefined` = full list (StartScreen/ModelPill/palette/automation keep it);
 *  a limit pages per project (the renderer re-caps and flags the overflow). */
export async function handleSessionsList(deps: TabIpcDeps, raw?: unknown): Promise<SessionSummary[]> {
  const parsed = sessionsListRequestSchema.safeParse(raw ?? {});
  const limit = parsed.success ? parsed.data.limit : undefined;
  const sessions = await deps.persistence.listRootSessions(limit !== undefined ? { perWorkspaceLimit: limit } : undefined);
  return sessions.map((meta) => toSummary(meta, deps.manager));
}

// CUT-S2 §2.5/§10.8.1: read-only completed-child transcript channel.
// `CHILD_HISTORY_CHANNEL`/`ChildHistoryResult` are the source of truth this
// slice owns — preload/index.ts and renderer/src/child-history.ts each carry
// a byte-identical DUPLICATE (see this file's header comment for why: the
// natural shared home, apps/desktop/src/shared/**, is frozen for this slice).
export const CHILD_HISTORY_CHANNEL = "anycode:child-history";

export type ChildHistoryResult =
  | { ok: true; items: WireHistoryItem[]; running?: true }
  | { ok: false; reason: "invalid_id" | "not_found" };

/** `HistoryItem` (core) -> `WireHistoryItem` (wire), dropping the core-only `tokenEstimate` cache field — same field-projection host/session.ts's own `buildSessionHistory` applies to a resumed session's boot history. */
function toWireHistoryItems(items: readonly HistoryItem[]): WireHistoryItem[] {
  return items.map((item) => ({
    id: item.id,
    createdAt: item.createdAt,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    // slice 2: kept in parity with host/session.ts's buildSessionHistory
    // (this file's own doc comment above) — a child never actually receives a
    // system-origin item itself, but the projection stays byte-identical either way.
    ...(item.origin !== undefined ? { origin: item.origin } : {}),
    message: item.message,
  }));
}

/**
 * `CHILD_HISTORY_CHANNEL` handler (exported for tests, mirroring
 * `handleCreate`/`handleWorkspacePick` above): a completed (or still-live,
 * cancelled, whatever settled state) child's read-only transcript, gated by
 * relationship — a request naming a parent this child does NOT belong to (or
 * naming a spawn that never happened) gets the exact same `not_found` refusal
 * as a typo'd id, never a hint about which half was wrong.
 *
 * §10.8.1 point 5 (fail-closed pre-flight): BOTH ids are run through
 * `isValidChildId` BEFORE `deps.persistence` is touched at all — a malformed
 * id (wrong shape/charset, oversized) never reaches a SQL query. This is the
 * same shape rule `parseChildSpawnRequest` (shared/child-sessions.ts)
 * enforces on the child-spawn wire, reused here for the SAME reason: a
 * disagreement between the two would let a malformed id slip through on one
 * side. Renderer identity discipline (§2.3's header, mirrored by C4's own
 * law): the two ids this handler trusts are whatever the RENDERER'S CALLER
 * (App.tsx, keyed off ambient `tab.sessionId` + `block.toolCallId` — never a
 * card's own persisted `target` fields) put in the request; this handler adds
 * no further ambient check of its own (unlike the child-spawn/progress wire,
 * there is no "sender process" to correlate against here — the renderer IS
 * the truthful sender of an invoke call, contextBridge's whole point).
 */
export async function handleChildHistory(
  deps: Pick<TabIpcDeps, "persistence"> & { manager?: Pick<TabHostManager, "followUpChildSessionId"> & Partial<Pick<TabHostManager, "isChildSessionLive" | "hasAdmittedChildRun">> },
  raw: unknown,
): Promise<ChildHistoryResult> {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, reason: "invalid_id" };
  }
  const { parentSessionId, spawnToolCallId } = raw as Record<string, unknown>;
  if (!isValidChildId(parentSessionId) || !isValidChildId(spawnToolCallId)) {
    return { ok: false, reason: "invalid_id" };
  }
  let meta = await deps.persistence.getChildSession(parentSessionId, spawnToolCallId);
  if (meta === null) {
    // A follow-up run continued an existing child: its row keeps the FIRST
    // spawn's call id, so main's own alias (never the renderer's) maps this
    // card to it — and the row must still name this parent.
    const aliased = deps.manager?.followUpChildSessionId(parentSessionId, spawnToolCallId);
    const candidate = aliased !== undefined ? await deps.persistence.getSessionById(aliased) : null;
    meta = candidate !== null && candidate.parentSessionId === parentSessionId ? candidate : null;
  }
  if (meta === null) {
    // A fresh engine child writes its row only at its first `system/init`:
    // an admitted run for exactly this pair is a starting child, not a miss.
    if (deps.manager?.hasAdmittedChildRun?.(parentSessionId, spawnToolCallId) === true) {
      return { ok: true, items: [], running: true };
    }
    return { ok: false, reason: "not_found" };
  }
  const history = await loadChildTranscript(deps.persistence, meta);
  const running = deps.manager?.isChildSessionLive?.(meta.id) === true;
  return { ok: true, items: toWireHistoryItems(history), ...(running ? { running: true as const } : {}) };
}

/**
 * The child's transcript, read the way that engine's own tab restore reads
 * it. A Claude child keeps its turns in `claude_transcript_items` (by
 * `externalSessionRef`), projected by `projectClaudeHistory` exactly like a
 * resumed Claude tab; `history_items` only holds its terminal snapshot, which
 * may be missing or stale. Core and Codex read `history_items`: core writes
 * there live, and a Codex child's terminal flush writes the SAME
 * `readTranscript()` projection Codex resume builds from `thread/read` (the
 * native thread lives in the Codex app-server, not in SQLite —
 * `codex_thread_items` only carries command-execution rows).
 */
async function loadChildTranscript(
  persistence: TabIpcDeps["persistence"],
  meta: SessionMeta,
): Promise<HistoryItem[]> {
  if (meta.engineId === "claude" && meta.externalSessionRef !== undefined && persistence.listClaudeTranscriptItems !== undefined) {
    const items = projectClaudeHistory(await persistence.listClaudeTranscriptItems(meta.externalSessionRef));
    // Rows land only at turn end: before the first one, fall back to whatever
    // the universal table holds (the prompt), never to an empty view.
    if (items.length > 0) return items;
  }
  return persistence.loadHistory(meta.id);
}

/** exported for tests (tab-ipc.test.ts): the persistence->picker projection. */
export function toSummary(meta: SessionMeta, manager: TabHostManager): SessionSummary {
  const openInTabId = manager.sessionOpenInTab(meta.id);
  return {
    id: meta.id,
    workspace: meta.workspace,
    ...(meta.projectRoot !== undefined ? { projectRoot: meta.projectRoot } : {}),
    ...(meta.worktree !== undefined ? { worktree: meta.worktree } : {}),
    model: meta.model,
    mode: meta.mode,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.userTitle !== undefined ? { userTitle: meta.userTitle } : {}),
    ...(openInTabId !== undefined ? { openInTabId } : {}),
    // carry the session's engine to the renderer so a resume `not_ready`
    // toast can read the engine-correct copy (Sidebar -> handleCreateTabResult).
    ...(meta.engineId !== undefined ? { engineId: meta.engineId } : {}),
  };
}

/**
 * the spawn gate's async verdict. `manager.canSpawn` is fail-closed on
 * UNKNOWN readiness — right after launch (boot recheck still in flight), or for
 * a Codex profile nobody diagnosed yet, that bounced a session click with a
 * false "not ready". A refused sync verdict that is merely UNKNOWN first awaits
 * the first snapshot (`hydrateEngineReady`), then re-reads the sync gate, so a
 * refusal is returned only for a KNOWN not-ready (genuinely unconfigured
 * provider / signed-out profile). `createTab`'s own sync guard stays the
 * authoritative backstop on the far side.
 */
async function spawnableWhenKnown(deps: TabIpcDeps, engine: EngineId, codexProfileId?: string): Promise<boolean> {
  if (deps.manager.canSpawn(engine, codexProfileId)) {
    // a KNOWN-READY codex verdict is only valid while the binary
    // file it judged is unchanged; the guard force-rechecks (with the bounded
    // refresh-before-refuse inside) before the spawn may proceed.
    if (engine === "codex" && deps.verifyCodexSpawn !== undefined) {
      let fresh = false;
      try { fresh = await deps.verifyCodexSpawn(codexProfileId); } catch { fresh = false; }
      if (!fresh) return false;
    }
    return true;
  }
  const known = deps.engineReadyKnown?.(engine, codexProfileId) ?? true;
  if (known || deps.hydrateEngineReady === undefined) {
    // Known-bad (or legacy wiring with no tri-state): refuse as-is. The verdict
    // cannot change without a hydration, so the sync gate is not re-read here.
    return false;
  }
  await deps.hydrateEngineReady(engine, codexProfileId).catch(() => {});
  return deps.manager.canSpawn(engine, codexProfileId);
}

/**
 * tab-create (§3.2 CreateTabResult) — exported for tests (tab-ipc.test.ts):
 *  - new: capacity-guard -> workspace source (GUI-P1: a preselected
 *    `req.workspace` skips the dialog; otherwise showOpenDialog, cancel ->
 *    "cancelled") -> fresh uuid session -> spawn + deliver.
 *  - resume: published running tab -> managed refusal -> getRootSession
 *    (missing, or a child session's id -> "session_not_found")

 * MAX_TABS is enforced authoritatively by manager.createTab.
 */
export async function handleCreate(deps: TabIpcDeps, req: CreateTabRequest): Promise<CreateTabResult> {

  // reading persistence (createTab is the authoritative guard; this avoids a
  // pointless dialog). Renderer maps not_ready to a "configure your provider"
  // notice.
  if (req.kind === "new") {
    const engine = req.engine ?? "core";
    if (engine === "acp" ? req.acpProfileId !== "opencode" || req.engineModel !== undefined || req.enginePreset !== undefined || req.codexProfileId !== undefined || req.connectionId !== undefined : req.acpProfileId !== undefined) return { ok: false, reason: "not_ready", detail: "Invalid ACP profile or launch options." };
    // Codex-profiles S3-1: gate on the draft's PICKED profile (raw renderer id —
    // a pure cache lookup, unknown ⇒ fail-closed refuse; identity authority stays
    // with resolveCodexProfile below), so a ready non-active pick spawns even when
    // the active account is signed out. Absent id ⇒ the active profile answers.
    // an UNKNOWN verdict (boot recheck in flight / never-diagnosed
    // profile) awaits the first snapshot instead of falsely refusing.
    if (!(await spawnableWhenKnown(deps, engine, req.codexProfileId))) {
      return notReady(deps, engine, req.connectionId, req.codexProfileId);
    }
    // Codex-profiles W3-F: resolve the draft's profile pick BEFORE prompting
    // (same "never make the user pick a folder for a refused request"
    // reasoning as the atCapacity guard below). A profile id with no resolver
    // wired, or one the registry refuses, is a fail-closed "not_ready" — NEVER
    // a silent fallback onto the ambient (`system`) account.
    //
    // A request WITHOUT a pick on the Codex engine resolves to the DEFAULT
    // account (Settings → Codex "Make default"; `resolveCodexProfile(undefined)`),
    // never to the ambient `~/.codex` one. That is the whole point of the
    // default: the start screen and the Sessions API both reach
    // this line with no id, and before it existed every one of them silently
    // spent the user's personal plan.
    let codexProfile: { id?: string; home?: string; authLink?: string } | undefined;
    const resolvesCodexProfile =
      req.codexProfileId !== undefined || (engine === "codex" && deps.resolveCodexProfile !== undefined);
    if (resolvesCodexProfile) {
      if (deps.resolveCodexProfile === undefined) {
        return { ok: false, reason: "not_ready" };
      }
      const resolved = await deps.resolveCodexProfile(req.codexProfileId);
      if (!resolved.ok) {
        return { ok: false, reason: "not_ready" };
      }
      codexProfile = resolved.codexProfile;
    }
    // cut-1 stage A: resolve the New Session picker's explicit
    // connection pick BEFORE prompting — same "never make the user pick a
    // folder for a refused request" reasoning as the Codex profile resolution
    // above. Fail-closed: an id absent from main's live registry (or no
    // registry wired at all) refuses `not_ready`, it NEVER falls back to the
    // active connection. Non-core engines never consult `req.connectionId` —
    // it is simply not read below.
    let explicitConnectionId: string | undefined;
    if (engine === "core" && req.connectionId !== undefined) {
      if (deps.connectionExists === undefined || !deps.connectionExists(req.connectionId)) {
        return { ok: false, reason: "not_ready" };
      }
      explicitConnectionId = req.connectionId;
      // cut-1 review fix (P1): prime the fork env for this pick BEFORE
      // createTab — a validated-but-unprimed id would reach the spawn guard
      // (main/tabs.ts) with no entry in `hostEnvByConnection` and be refused
      // fail-closed there instead. A throw (vault read failure, same class
      // `resolveResumePin` already guards against) is `not_ready`, never a
      // silent spawn on the wrong/unprimed env.
      if (deps.ensureConnectionEnv !== undefined) {
        try {
          await deps.ensureConnectionEnv(explicitConnectionId);
        } catch {
          return { ok: false, reason: "not_ready" };
        }
      }
    }
    // Guard capacity BEFORE prompting: never make the user pick a folder we
    // cannot open (UI also disables "+" at capacity, this is the backstop).
    if (deps.manager.atCapacity()) {
      const cap = typeof deps.manager.capacity === "function" ? deps.manager.capacity() : undefined;
      return { ok: false, reason: "max_tabs", ...(cap !== undefined ? { openTabs: cap.open, maxTabs: cap.max } : {}) };
    }

    // DEV facade) is used verbatim, skipping the folder dialog. No existence
    // check — parity with the resume branch, which boots into a possibly-vanished
    // meta.workspace today. Absent workspace ⇒ dialog path, byte-equivalent to
    // pre-GUI-P1 (cancel -> "cancelled" no-op).
    let workspace: string;
    if (req.workspace !== undefined) {
      workspace = req.workspace;
    } else {
      const picked = await deps.dialog.showOpenDialog({ properties: ["openDirectory"], defaultPath: homedir() });
      const dialogWorkspace = picked.filePaths[0];
      if (picked.canceled || dialogWorkspace === undefined) {
        return { ok: false, reason: "cancelled" };
      }
      workspace = dialogWorkspace;
    }
    if (engine === "acp" && !(await deps.validateAcpWorkspace?.(workspace))) return { ok: false, reason: "not_ready", detail: "OpenCode requires a trusted local workspace." };
    // W10: a NEW core session is pinned to the active connection at
    // creation (main stamps it into the fork env, the host persists it), so a
    // later default-switch never retargets this session's account. Codex owns
    // its own account, so a codex tab is never pinned to a core connection.
    // cut-1 stage A: an explicit (already-validated) picker pick
    // wins over the active connection — `settings.provider.activeConnectionId`
    // itself is never touched by this pick (session-scoped, not a default
    // change).
    const newConnectionId = engine === "core" ? (explicitConnectionId ?? deps.activeConnectionId?.()) : undefined;
    if (engine !== "acp") await deps.primeMcpSecrets?.(workspace);
    // GitHub #6: a first fork parked in a provider refresh is AWAITED here. Until
    // it resolves this new session does not exist yet, so reporting success would
    // add a tab, queue the first prompt (and its attachments) into a host that may
    // never boot and discard the draft if the folder vanished during the wait.
    // The deferred completion refuses `folder_not_found` and rolls everything
    // back, exactly like the synchronous path; the start screen then keeps the
    // draft intact and says which folder is gone.
    const result = await deps.manager.createTabAwaitingInitialSpawn({
      workspace,
      sessionId: randomUUID(),
      resume: false,
      ...(req.engine !== undefined ? { engine } : {}),
      // W3 join: forwarded verbatim (bounded above); manager.createTab (main/
      // tabs.ts) re-bounds via argvId and rides them into argv ONLY on this
      // session-creating spawn.
      ...(req.engineModel !== undefined ? { engineModel: req.engineModel } : {}),
      ...(req.enginePreset !== undefined ? { enginePreset: req.enginePreset } : {}),
      ...(newConnectionId !== undefined ? { connectionId: newConnectionId } : {}),
      ...(codexProfile !== undefined ? { codexProfile } : {}),
    });
    if (!result.ok) {
      return result;
    }
    // A deferred first fork delivered its port from its own completion before
    // this awaited result resolved (GitHub #6) — delivering again would hand the
    // running host a second UI channel for no reason.
    if (result.deferred !== true) deps.manager.deliverTabPort(result.tab);
    return { ok: true, tabId: result.tab.tabId, workspace: result.tab.workspace };
  }

  const openInTabId = deps.manager.sessionOpenInTab(req.sessionId, true);
  if (openInTabId !== undefined) {
    return { ok: false, reason: "already_open", focusTabId: openInTabId };
  }
  const managedRefusal = deps.manager.managedContinuationRefusal?.(req.sessionId);
  if (managedRefusal) return { ok: false, reason: "worktree_unavailable", ...managedRefusal };
  const meta = await deps.persistence.getRootSession(req.sessionId);
  if (meta === null) {
    return { ok: false, reason: "session_not_found" };
  }
  const tiedRefusal = deps.manager.managedContinuationRefusal?.(req.sessionId, meta.worktree?.path ?? meta.workspace);
  if (tiedRefusal) return { ok: false, reason: "worktree_unavailable", ...tiedRefusal };
  if (meta.worktree !== undefined) {
    if (meta.workspace !== meta.worktree.path || !existsSync(meta.worktree.path)) {
      return { ok: false, reason: "worktree_unavailable", worktreePath: meta.worktree.path };
    }
    if (deps.validateWorktreeResume !== undefined && !(await deps.validateWorktreeResume(meta))) {
      return { ok: false, reason: "worktree_unavailable", worktreePath: meta.worktree.path };
    }
  }
  // A resumed engine is persisted host metadata, never renderer input. Old
  // rows have no identity and remain the historical core engine.
  const engine = meta.engineId ?? "core";
  // ACP can always open its durable projection; the host attempts recovery
  // and falls back to read-only if the CLI or native history is unavailable.
  const historyOnly = (engine === "claude" && !meta.externalSessionRef) || engine === "acp";
  // Codex-profiles S3-1: gate on the profile the session was CREATED under
  // (persisted `meta.codexProfileId` — never the renderer's current active pick),
  // consistent with the re-resolve below; a legacy/system session (no id) keeps
  // the active-profile answer. same UNKNOWN-await as the "new" branch —
  // a resumed profile nobody diagnosed since boot is hydrated, not refused.
  if (!isEngineId(engine) || (!historyOnly && !(await spawnableWhenKnown(deps, engine, meta.codexProfileId)))) {
    return notReady(deps, engine, meta.connectionId, meta.codexProfileId);
  }
  // Codex-profiles W3-F: resume re-resolves the profile the session was
  // CREATED under (`meta.codexProfileId`, persisted host metadata — never the
  // renderer's current `activeProfileId`, which could resume the wrong
  // account). A profile that vanished from the registry since creation
  // refuses fail-closed; a legacy/system session (no persisted id) resumes on
  // the ambient CODEX_HOME, byte-identical to today's behaviour.
  let resumeCodexProfile: { id?: string; home?: string; authLink?: string } | undefined;
  if (meta.codexProfileId !== undefined) {
    if (deps.resolveCodexProfile === undefined) {
      return { ok: false, reason: "not_ready" };
    }
    const resolved = await deps.resolveCodexProfile(meta.codexProfileId);
    if (!resolved.ok) {
      return { ok: false, reason: "not_ready" };
    }
    resumeCodexProfile = resolved.codexProfile;
  }
  // W10: resume resolves the connection the session was pinned to. A
  // deleted pin refuses `connection_missing` (renderer offers a replacement — no
  // silent switch to the current default); a legacy session (no pin) resolves
  // `{ok:true}` with no connectionId and resumes on the current default.
  let pinnedConnectionId: string | undefined;
  // Hold the destination reservation until the tab has claimed the pin.
  let replacingCoreConnection = false;
  let releasePin: (() => void) | undefined;
  try {
    if (engine !== "acp" && deps.resolveResumePin !== undefined) {
      let pin = await deps.resolveResumePin(meta);
      if (pin.ok) {
        releasePin = pin.release;
      }
      // W10-FIX F1: a DEAD stored pin + an explicit user-chosen replacement re-targets
      // the session to the replacement, then resumes on the replacement's pinned path.
      // A live stored pin ignores the replacement entirely (never retarget a healthy
      // pin); a replacement that is itself gone stays refused `connection_missing`.
      if (!pin.ok && req.replacementConnectionId !== undefined) {
        const retargeted = await deps.resolveResumePin({ ...meta, connectionId: req.replacementConnectionId });
        if (!retargeted.ok) {
          return { ok: false, reason: "connection_missing", connectionId: retargeted.connectionId };
        }
        releasePin = retargeted.release;
        replacingCoreConnection = engine === "core";
        if (!replacingCoreConnection) await deps.persistence.touchSession(req.sessionId, { connectionId: req.replacementConnectionId });
        pin = retargeted;
      }
      if (!pin.ok) {
        return { ok: false, reason: "connection_missing", connectionId: pin.connectionId };
      }
      pinnedConnectionId = pin.connectionId;
    }
    // Keep the imported model pending until the first host actually forks.
    // A deferred fork consumes it in its completion callback; a synchronous
    // refusal or a deferred failure leaves it available for retry.
    if (engine !== "acp") await deps.primeMcpSecrets?.(meta.workspace);
    const importModelOverride = deps.peekPendingImportModel?.(req.sessionId);
    const result = deps.manager.createTab({
      workspace: meta.workspace,
      ...(meta.projectRoot !== undefined ? { projectRoot: meta.projectRoot } : {}),
      ...(meta.worktree !== undefined ? { worktree: meta.worktree } : {}),
      sessionId: req.sessionId,
      resume: true,
      ...(historyOnly ? { historyOnly: true } : {}),
      engine,
      ...(engine === "core" && !replacingCoreConnection ? { engineModel: meta.model } : {}),
      ...(pinnedConnectionId !== undefined ? { connectionId: pinnedConnectionId } : {}),
      ...(resumeCodexProfile !== undefined ? { codexProfile: resumeCodexProfile } : {}),
      ...(replacingCoreConnection ? { resumeForkModel: "rebind" as const, deferPublication: true }
        : importModelOverride !== undefined ? { modelOverride: importModelOverride, resumeForkModel: "import" as const } : {}),
      onDeferredInitialSpawn: replacingCoreConnection ? undefined : () => { deps.consumePendingImportModel?.(req.sessionId); },
    });
    if (!result.ok) {
      return result;
    }
    if (replacingCoreConnection &&
        (!await deps.manager.completeCoreRebind(result.tab) || !deps.manager.publishPreparedTab(result.tab.tabId))) {
      await deps.manager.abortPreparedTab(result.tab.tabId);
      return result.tab.missingWorkspace === true
        ? { ok: false, reason: "folder_not_found", workspace: result.tab.workspace }
        : { ok: false, reason: "not_ready" };
    }
    // A synchronous successful fork has applied the pick. GitHub #6: a resume
    // whose workspace folder is gone does NOT fork — main keeps the tab so the
    // surface can show the error, and the pick must stay pending so the retry
    // after the folder is restored still boots on it.
    if (replacingCoreConnection || (!result.deferred && result.tab.missingWorkspace !== true)) deps.consumePendingImportModel?.(req.sessionId);
    deps.manager.deliverTabPort(result.tab);
    return { ok: true, tabId: result.tab.tabId, workspace: result.tab.workspace };
  } finally {
    releasePin?.();
  }
}

/**
 * The New Session start screen's folder control (slice P7.12 §4.4) — exported
 * for tests (tab-ipc.test.ts): no request payload, reuses the same injected
 * `DialogLike` as the legacy no-workspace `handleCreate` branch above. Cancel
 * (or an empty pick) -> `{ workspace: null }`.
 */
export async function handleWorkspacePick(deps: TabIpcDeps): Promise<WorkspacePickResult> {
  const picked = await deps.dialog.showOpenDialog({ properties: ["openDirectory"], defaultPath: homedir() });
  const workspace = picked.filePaths[0];
  return { workspace: picked.canceled || workspace === undefined ? null : canonicalWorkspace(workspace) };
}

/**
 * cut-2 — re-binds a RUNNING tab's session to another provider
 * connection, exported for tests (tab-ipc.test.ts). The tab, its session id
 * and its terminal panel all survive; `manager.rebindTab` replaces the host
 * process with a resume host booted on the target connection's fork env (the
 * `relocateTab` precedent, design doc §D1). Fail-closed in EXACTLY this
 * order, cheapest-and-most-certain first, and every refusal leaves the tab
 * running on its ORIGINAL connection:
 *  - `unknown_tab`: no such tab, or a child session's tab (a child is not
 *    externally addressable — `closeTab`'s own rule);
 *  - `busy`: the tab is not in the `running` state (closing / crash-looped);
 *    the between-turns guard the renderer's `modelPickDisabled` already
 *    mirrors client-side (design doc §D2) — this is the backstop;
 *  - `non_core`: a codex/claude tab owns its own account and is never pinned
 *    to a core connection (the same law `handleCreate` applies);
 *  - `same_connection`: the target IS the current pin — a no-op refuses
 *    rather than silently re-forking the host;
 *  - `connection_missing`: the id is absent from main's live registry (or no
 *    registry is wired at all — never a silent fallback);
 *  - `children_running`: the tab has live child sessions and the request did
 *    not carry the user's explicit `cancelChildren` consent (GitHub #33).
 *    `rebindTab` cancels those children by design — a foreign connection is a
 *    different account, so their in-flight work cannot continue — but that is
 *    terminal for work the user may not have in front of them, so it is never
 *    the silent price of a model pick. The count rides on the refusal, and the
 *    renderer names it before anything is written;
 *  - `not_ready`: `ensureConnectionEnv` threw, or `rebindTab` found the
 *    target's env unprimed after all.
 *
 * GitHub #33 also adds `dryRun`: the same validation, answered WITHOUT
 * priming an env, draining children or replacing the host, so the renderer can
 * ask "would this switch cancel my running subagents?" before it writes the
 * target connection's model. A dry run never mutates, so it takes no rebind
 * lock (a question must not make a concurrent real switch refuse).
 *
 * On the commit path the session row is re-pinned only AFTER `rebindTab`
 * reports the new host spawned. The reverse order would make a refused
 * re-bind leave a durable pin on the TARGET while the tab keeps running on
 * the original connection — the row and the live host disagreeing about the
 * account, and the next resume of that session silently jumping to a
 * connection the user never got. Writing after costs a crash window in which
 * the pin still names the old connection, which is the honest failure: the
 * switch simply did not stick, and the model chip says so.
 */
export async function handleTabRebind(deps: TabIpcDeps, req: TabRebindRequest): Promise<TabRebindResult> {
  const validate = (): TabRebindResult | undefined => {
    const tab = deps.manager.getTab(req.tabId);
    // A child session's tabId is not externally addressable —
    // the same "reads as no such tab" closeTab applies.
    if (tab === undefined || tab.childOf !== undefined) {
      return { ok: false, reason: "unknown_tab" };
    }
    if (tab.state !== "running") {
      return { ok: false, reason: "busy" };
    }
    if (tab.engine !== "core") {
      return { ok: false, reason: "non_core" };
    }
    if (req.connectionId === tab.connectionId) {
      return { ok: false, reason: "same_connection" };
    }
    if (deps.connectionExists === undefined || !deps.connectionExists(req.connectionId)) {
      return { ok: false, reason: "connection_missing" };
    }
    const runningChildren = deps.manager.runningChildCount(tab.tabId);
    if (runningChildren > 0 && req.cancelChildren !== true) {
      return { ok: false, reason: "children_running", runningChildren };
    }
    return undefined;
  };
  if (req.dryRun === true) {
    return validate() ?? { ok: true, connectionId: req.connectionId };
  }
  if (!deps.manager.acquireRebind(req.tabId)) return { ok: false, reason: "not_ready" };
  try {
    const blocked = validate();
    if (blocked !== undefined) {
      return blocked;
    }
    const tab = deps.manager.getTab(req.tabId);
    // Unreachable after `validate` (which read the same live registry), but a
    // cheap re-read keeps this narrowing honest instead of asserting.
    if (tab === undefined) {
      return { ok: false, reason: "unknown_tab" };
    }
    // GitHub #33: the target connection's model is written HERE, inside the
    // locked operation and AFTER the child gate above, never by the renderer
    // before it. Two properties follow, and both were broken when the renderer
    // wrote first: a switch that does not happen (the user declined, or the
    // drain refused) has changed no persisted setting, and the write cannot be
    // interleaved with a child admission — `acquireRebind` refuses admission
    // for this tab for the whole operation, so the gate checked above is still
    // true at the drain below.
    if (req.model !== undefined) {
      if (deps.writeConnectionModel === undefined || !(await deps.writeConnectionModel(req.connectionId, req.model))) {
        return { ok: false, reason: "model_write_failed" };
      }
    }
    // Prime the fork env AFTER the model write and BEFORE anything is mutated —
    // the same validated-then-primed order the cut-1 `new`-tab pick
    // established. A throw (vault read failure) is a fail-closed `not_ready`,
    // never a spawn on an unprimed env.
    if (deps.ensureConnectionEnv !== undefined) {
      try {
        await deps.ensureConnectionEnv(req.connectionId);
      } catch {
        return { ok: false, reason: "not_ready" };
      }
    }
    const rebound = await deps.manager.rebindTab(tab, req.connectionId, req.priorEffort, {
      cancelChildren: req.cancelChildren === true,
    });
    if (!rebound.ok) {
      // Nothing durable was written, so the refusal leaves the session row
      // pinned where the tab still runs.
      return rebound.reason === "children_running"
        ? { ok: false, reason: "children_running", runningChildren: rebound.runningChildren ?? 0 }
        : { ok: false, reason: rebound.reason };
    }
    deps.consumePendingImportModel?.(tab.sessionId);
    return { ok: true, connectionId: req.connectionId };
  } finally {
    deps.manager.releaseRebind(req.tabId);
  }
}

/**
 * Registers the four invoke handlers on ipcMain (design §4.1/§4.4). Each
 * validates its request; a malformed payload is rejected with the safe
 * negative result of that channel rather than throwing across the bridge.
 */
const renameSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("tab"), tabId: z.string().min(1).max(128), title: z.string() }),
  z.strictObject({ kind: z.literal("session"), sessionId: z.string().min(1).max(128), title: z.string() }),
]);
export function handleSessionRename(deps: TabIpcDeps, request: SessionRenameRequest): SessionRenameResult {
  const title = request.title.trim();
  if (title.length > 160 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(title)) return { ok: false, reason: "invalid" };
  const tabs = deps.manager.listTabs().filter(tab => !tab.childOf && tab.state !== "closing");
  const tab = request.kind === "tab" ? tabs.find(t => t.tabId === request.tabId) : tabs.find(t => t.sessionId === request.sessionId);
  if (request.kind === "tab" && !tab) return { ok: false, reason: "not_found" };
  const sessionId = request.kind === "tab" ? tab!.sessionId : request.sessionId;
  try {
    if (!deps.setSessionUserTitle?.(sessionId, title || null, request.kind === "tab")) return { ok: false, reason: "not_found" };
    return { ok: true, sessionId, ...(tab ? { tabId: tab.tabId } : {}), userTitle: title || null };
  } catch { return { ok: false, reason: "write_failed" }; }
}

export function registerTabIpc(deps: TabIpcDeps): void {
  guardedIpcHandle(SESSION_RENAME_CHANNEL, (_event, raw: unknown): SessionRenameResult => {
    const parsed = renameSchema.safeParse(raw);
    return parsed.success ? handleSessionRename(deps, parsed.data) : { ok: false, reason: "invalid" };
  });
  let selectedTabId: string | null = null;
  guardedIpcOn(TAB_SELECT_CHANNEL, (_event, raw: unknown) => {
    if (typeof raw === "string" && deps.manager.listTabs().some((tab) => tab.tabId === raw && !tab.childOf)) {
      selectedTabId = raw;
    }
  });
  guardedIpcHandle(TAB_BOOTSTRAP_CHANNEL, () => {
    const tabs = deps.manager.listTabs().filter((tab) => !tab.childOf).map(({ tabId, workspace, sessionId }) => {
      try { return { tabId, workspace, titles: deps.readSessionTitles?.(sessionId) }; } catch { return { tabId, workspace }; }
    });
    return { tabs, activeTabId: tabs.some((tab) => tab.tabId === selectedTabId) ? selectedTabId : null };
  });
  guardedIpcHandle(TAB_CREATE_CHANNEL, async (_event, raw: unknown): Promise<CreateTabResult> => {
    const parsed = createTabRequestSchema.safeParse(raw);
    if (!parsed.success) {
      // A create request main cannot understand is treated as a no-op cancel.
      return { ok: false, reason: "cancelled" };
    }
    return handleCreate(deps, parsed.data);
  });

  guardedIpcHandle(TAB_CLOSE_CHANNEL, async (_event, raw: unknown): Promise<CloseTabResult> => {
    const parsed = closeTabRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: "unknown_tab" };
    }
    return deps.manager.closeTab(parsed.data.tabId);
  });

  // cut-2: a malformed re-bind request is the same safe negative as
  // an unknown tab — nothing is mutated and the tab keeps running.
  guardedIpcHandle(TAB_REBIND_CHANNEL, async (_event, raw: unknown): Promise<TabRebindResult> => {
    const parsed = tabRebindRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: "unknown_tab" };
    }
    return handleTabRebind(deps, parsed.data);
  });

  guardedIpcHandle(SESSIONS_LIST_CHANNEL, async (_event, raw: unknown): Promise<SessionSummary[]> =>
    handleSessionsList(deps, raw),
  );

  guardedIpcHandle(SESSION_DELETE_CHANNEL, async (_event, raw: unknown): Promise<DeleteSessionResult> => {
    const parsed = sessionDeleteRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: "not_found" };
    }
    return handleSessionDelete(deps, parsed.data.sessionId);
  });

  guardedIpcHandle(SESSIONS_DELETE_OLDER_CHANNEL, async (_event, raw: unknown): Promise<DeleteSessionsOlderResult> => {
    const parsed = sessionsDeleteOlderRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: "unknown_workspace" };
    }
    return handleSessionsDeleteOlder(deps, parsed.data);
  });

  guardedIpcHandle(WORKSPACE_PICK_CHANNEL, async (): Promise<WorkspacePickResult> => handleWorkspacePick(deps));

  guardedIpcHandle(CHILD_HISTORY_CHANNEL, async (_event, raw: unknown): Promise<ChildHistoryResult> =>
    handleChildHistory(deps, raw),
  );

  guardedIpcHandle(ENGINES_LIST_CHANNEL, (): AvailableEngines => ({
    // SLICE-CC C5: "claude" is now a real candidate — CC-A's unconditional
    // `canSpawn("claude") === false` was removed once `bootClaude` existed
    // (main/tabs.ts), so the Claude button appears exactly when the doctor
    // reports the profile ready, and not before (cut §1.4 DoD).
    engineIds: (["core", "codex", "claude", "acp"] as const).filter((engine) => deps.manager.canSpawn(engine)),
    claudeOrchestrateEnabled: deps.manager.claudeOrchestrationIntentEnabled(),
  }));
}
