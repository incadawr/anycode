import type { ReasoningEffort } from "@anycode/core";
/**
 * Control-plane contract for the tab invoke-API between main and renderer
 * (design/phase-2.md §3.2, refrozen by task 2.1.1). The renderer drives tab
 * lifecycle via `ipcRenderer.invoke` (exposed through a contextBridge `anycode`
 * object in task 2.1.2); main answers with `ipcMain.handle`.
 *
 * VALUE-ONLY module with zero imports, by the exact precedent of

 * CJS), the renderer web bundle, AND main, so it must never drag zod or the
 * @anycode/core barrel into a bundle that cannot afford it. The zod schemas
 * that validate these request shapes live in main/tab-ipc.ts (a task-2.1.2
 * file, main-only), NOT here — same reasoning that keeps the runtime schemas
 * out of shared/protocol.ts's type surface.
 *
 * Nothing consumes these types yet; they are declared now so the whole 2.1
 * wave can build against a frozen contract (main-side handlers = 2.1.2,
 * renderer-side picker/TabBar = 2.1.4/2.1.5).
 *
 * Additive amendment (task 2.1.6, ratified by the integration-architect
 * ruling): `CloseTabResult` below is added to close the gap left by the freeze
 * — main (2.1.2) and the renderer (2.1.4/2.1.5) each declared their own local
 * copy, which conflicted at the ambient-type seam. This is a pure addition;
 * nothing above is changed.
 */

export const SESSION_RENAME_CHANNEL = "anycode:session-rename";
export type SessionRenameRequest = { kind: "tab"; tabId: string; title: string } | { kind: "session"; sessionId: string; title: string };
export type SessionRenameResult = { ok: true; sessionId: string; tabId?: string; userTitle: string | null } | { ok: false; reason: "invalid" | "not_found" | "write_failed" };
export interface TabTitleSnapshot { title: string | null; userTitle: string | null }
export const TAB_BOOTSTRAP_CHANNEL = "anycode:tab-bootstrap";
export const TAB_SELECT_CHANNEL = "anycode:tab-select";
export interface TabBootstrap {
  tabs: Array<{ tabId: string; workspace: string; titles?: TabTitleSnapshot }>;
  activeTabId: string | null;
}

/** invoke channel: create a tab (new session or resume). */
export const TAB_CREATE_CHANNEL = "anycode:tab-create";

/** invoke channel: close a tab by id. */
export const TAB_CLOSE_CHANNEL = "anycode:tab-close";

/**
 * invoke channel: re-bind a RUNNING tab to another provider connection
 * (cut-2 §D1/§D6). Not a close and not a create — the tab row, its
 * session id, and its terminal panel all survive; only the host process is
 * replaced by a resume host booted on the target connection's fork env.
 */
export const TAB_REBIND_CHANNEL = "anycode:tab-rebind";

/**
 * Re-bind request (cut-2 §D6): the renderer knows `tabId` from the
 * tabs-store, `connectionId` is an opaque id from main's live connection
 * registry — never a credential. Main validates BOTH against its own state
 * (the tab must be a running root core tab; the connection must exist) before
 * anything is mutated.
 *
 * GitHub #33 (additive): a re-bind drains the tab's running child sessions —
 * that is the mechanism's contract, but it is terminal for work the user may
 * have forgotten about, so it is never silent:
 *  - `dryRun` asks main to run the SAME fail-closed validation and report the
 *    blockers it would refuse on, WITHOUT writing anything, priming an env or
 *    replacing the host. The renderer uses it to find out whether the switch
 *    would cancel running subagents before it commits to anything;
 *  - `cancelChildren` is the user's explicit consent to that cancellation. A
 *    tab with live children refuses `children_running` without it, so no
 *    caller can cancel someone's running subagents by accident. Main also
 *    refuses NEW child admission while the rebind runs, so the set the user
 *    was asked about is the set that is drained — not one that grew during
 *    the switch;
 *  - `model` is the model the pick chose on the target connection. Main writes
 *    it as part of the locked operation (after the child gate, before the fork
 *    env is primed), so a switch that ends up not happening leaves the
 *    connection's saved model untouched.
 */
export interface TabRebindRequest {
  tabId: string;
  connectionId: string;
  priorEffort?: ReasoningEffort;
  model?: string;
  dryRun?: boolean;
  cancelChildren?: boolean;
}

/**
 * Result of a re-bind request (cut-2 §D6), fail-closed in every
 * refusal — a refused re-bind leaves the tab running on its ORIGINAL
 * connection, never on an unprimed or wrong one:
 *  - `unknown_tab`: no such tab, or a child session's id (a child is not
 *    externally addressable, same rule `closeTab` already applies);
 *  - `busy`: the tab is not in the `running` state (closing / crash-looped);
 *  - `non_core`: a codex/claude tab owns its own account (the same law
 *    `handleCreate` applies to a `new` request's connection pick);
 *  - `same_connection`: the target IS the tab's current pin (no-op refusal);
 *  - `connection_missing`: the id is absent from main's live registry;
 *  - `children_running`: the tab has live child sessions (background or
 *    session-tier subagents) and the request did not carry the user's
 *    `cancelChildren` consent — the count rides along so the renderer can
 *    name it ("3 subagents are running and will be cancelled");
 *  - `model_write_failed`: the target connection's model could not be saved
 *    (read-only settings, unknown connection id, or no writer wired). Nothing
 *    was rebound and nothing else was written;
 *  - `not_ready`: the target connection's fork env could not be primed.
 *  - `spawn_failed`: the replacement host could not be started.
 *
 * A `dryRun` request answers with `ok: true` when nothing would block the
 * switch, and with the same refusal it would give for real otherwise — it is
 * a question, never a switch.
 */
export type TabRebindResult =
  | { ok: true; connectionId: string }
  | { ok: false; reason: "children_running"; runningChildren: number }
  | {
      ok: false;
      reason:
        | "unknown_tab"
        | "busy"
        | "connection_missing"
        | "not_ready"
        | "spawn_failed"
        | "same_connection"
        | "non_core"
        | "model_write_failed";
    };

/** Request: optional { limit?: number } — absent = full list. */
export const SESSIONS_LIST_CHANNEL = "anycode:sessions-list";

/** invoke channel: hard-delete one session and its cascade. */
export const SESSION_DELETE_CHANNEL = "anycode:session-delete";

/** invoke channel: bulk-delete a project's sessions older than N days; `dryRun` counts without deleting. */
export const SESSIONS_DELETE_OLDER_CHANNEL = "anycode:sessions-delete-older";

/** Aggregate of a session delete call (mirrors core's SessionDeleteSummary, value-only re-declaration). */
export interface SessionDeleteSummaryWire {
  deleted: string[];
  /** Roots main refused as active (open in a tab / live tab on the workspace) — never reached persistence. */
  skippedActive: string[];
  removedIds: string[];
  counts: {
    historyItems: number;
    checkpoints: number;
    claudeTranscriptItems: number;
    codexThreadItems: number;
    /** provider_usage rows (core migration v19) the cascade removed. */
    providerUsage: number;
  };
}

/** Result of a session-delete request; `active` = the session is open in a tab or its project has a live tab. */
export type DeleteSessionResult =
  | { ok: true; summary: SessionDeleteSummaryWire }
  | { ok: false; reason: "active" | "not_found" };

/** Result of a bulk delete-older request; with `dryRun: true` nothing was deleted — `summary.deleted` is the candidate count source. */
export type DeleteSessionsOlderResult =
  | { ok: true; summary: SessionDeleteSummaryWire }
  | { ok: false; reason: "unknown_workspace" };

/** invoke channel: open the folder-picker dialog for the New Session start screen (slice P7.12 §4.4). No request payload. */
export const WORKSPACE_PICK_CHANNEL = "anycode:workspace-pick";

/** IPC channel returning engines that main has already validated as spawnable. */
export const ENGINES_LIST_CHANNEL = "anycode:engines-list";

/**
 * Main-owned availability snapshot. This is deliberately only an identity
 * list: paths, diagnostics, account data, and raw environment never cross the
 * preload boundary.
 */
export interface AvailableEngines {
  /** Main launch flag projection for draft intent; host readiness still decides admission. */
  claudeOrchestrateEnabled?: boolean;
  // SLICE-CC A1: "claude" added alongside "codex" — main's ENGINES_LIST_CHANNEL
  // handler (main/tab-ipc.ts) still filters this through canSpawn, so its
  // presence here is a type-widening only, not a behavior change (main/tabs.ts
  // refuses every claude canSpawn call unconditionally until CC-C).
  engineIds: readonly ("core" | "codex" | "claude" | "acp")[];
}

/** Request to open a tab: a brand-new session (workspace chosen by main) or a resume. */
export type CreateTabRequest =
  // workspace absent ⇒ main prompts via dialog.showOpenDialog (unchanged);
  // workspace present ⇒ preselected project path, no folder dialog
  // (sidebar project menu, GUI-P1).
  | {
      kind: "new";
      workspace?: string;
      // SLICE-CC A1: "claude" widened alongside "codex" (main/tab-ipc.ts's zod
      // schema enum is the paired edit) — a request naming "claude" is still
      // refused by spawnableWhenKnown/canSpawn until CC-C, never by this type.
      engine?: "core" | "codex" | "claude" | "acp";
      acpProfileId?: string;
      /**
       * The New Session start screen's Codex draft picks (W3 join, closing
       * dangling wire: the draft picker existed, main's argv
       * forwarding existed, nothing connected them). Opaque ids only — main
       * (tab-ipc.ts) bounds their length, the host validates IDENTITY against
       * its own live model catalog / frozen preset table before either ever
       * reaches the wire. Absent ⇒ the host's own default applies. Only read
       * on the session-CREATING spawn (main/tabs.ts), never a resume/respawn.
       */
      engineModel?: string;
      enginePreset?: string;
      /**
       * Codex account-profile pick (codex-profiles cut §3.3, amended §A1.1
       * closing note): an opaque profile id from main's registry — never a
       * path. Absent ⇒ the DEFAULT account: main resolves
       * `settings.codex.activeProfileId` (Settings → Codex "Make default"),
       * and that is the `system` pseudo-profile only when no
       * account was ever made default — no longer an unconditional ambient
       * `CODEX_HOME`. Main resolves this id to
       * the concrete `--codex-profile`/`--codex-home`/`--codex-auth-link`
       * argv the host receives (main/tabs.ts, W2 lane A) — never forwarded
       * to the host verbatim. Only read on the session-CREATING spawn, same
       * discipline as `engineModel`/`enginePreset` above.
       */
      codexProfileId?: string;
      /**
       * The New Session start screen's cross-connection model picker pick
       * (cut-1 stage A): an opaque provider-connection id from
       * main's live connection registry — never a credential. Absent ⇒ the
       * host's own default applies (`activeConnectionId()`, today's
       * behavior). Only read on the session-CREATING spawn (main/tabs.ts),
       * never a resume/respawn, and only for engine `core` — a non-core
       * engine owns its own account and never consults this field, same
       * discipline as `codexProfileId` being non-core's own opaque channel.
       */
      connectionId?: string;
    }
  | {
      kind: "resume";
      sessionId: string;
      /**
       * Re-pin target for a session whose stored connection was deleted (
       * W10-FIX F1). Additive-optional: present ONLY when the user explicitly picks
       * a replacement from the `connection_missing` notice (never an automatic
       * switch). Ignored when the stored pin is still alive; a deleted pin + this
       * id re-targets the session to it before resuming. The full replacement
       * picker (W12) rides this SAME field — no second channel.
       */
      replacementConnectionId?: string;
    };

/**
 * Result of a create-tab request; `already_open` carries the tab to focus instead.
 *

 * `secret-clear` on an open window lets `+` spawn a host with no provider key —
 * main refuses `createTab` while `providerReady` is false and the renderer maps
 * it to a "configure your provider" notice.
 */
export type CreateTabResult =
  | { ok: true; tabId: string; workspace: string }
  | {
      ok: false;
      reason:
        | "cancelled"
        | "max_tabs"
        | "session_not_found"
        | "already_open"
        | "not_ready"
        | "worktree_unavailable"
        // The workspace folder no longer exists (GitHub #6): a NEW session cannot
        // be started there at all, so main refuses instead of opening a tab that
        // could never get a host. `workspace` names the missing path so the
        // start screen can keep the user's draft and say which folder is gone.
        | "folder_not_found"
        // The session was pinned to a provider connection that has since been
        // deleted (W10). Resume must NOT silently fall back to the current
        // default — the renderer offers a replacement instead. `connectionId` is
        // the missing pin, for the actionable notice.
        | "connection_missing";
      focusTabId?: string; // already_open -> renderer focuses this tab
      detail?: string; // managed continuation refusal
      worktreePath?: string; // actionable recovery detail for worktree_unavailable
      workspace?: string; // folder_not_found -> the path whose directory is gone
      openTabs?: number;  // max_tabs -> live root-tab count at refusal
      maxTabs?: number;   // max_tabs -> the effective ceiling at refusal
      connectionId?: string; // connection_missing -> the deleted pin
      notReadyReason?:
        | "credential_missing"
        | "model_missing"
        | "transport_unsupported"
        | "engine_not_ready"
        | CodexNotReadyReason;
      /** Unsupported Codex version detail (codex_update_required). */
      notReadyDetail?: string;
      /** Structured trust refusal path (codex_error). */
      notReadyBinaryPath?: string;
    };

/**
 * Codex doctor verdict vocabulary carried into not_ready failures.
 * `codex_error` is the generic fallback (including trust refusals, which carry
 * a separate binary path rather than a distinct status).
 */
export type CodexNotReadyReason =
  | "codex_signed_out"
  | "codex_update_required"
  | "codex_not_installed"
  | "codex_error";

/** Result of a close-tab request; main refuses to close the last remaining tab or an id it doesn't know about. */
export type CloseTabResult = { ok: true } | { ok: false; reason: "last_tab" | "unknown_tab" };

/** Result of a workspace-pick request (slice P7.12 §4.4); `workspace: null` means the dialog was cancelled. */
export type WorkspacePickResult = { workspace: string | null };

/**
 * Projection of persistence SessionMeta (ports/persistence.ts) for the picker.
 * `openInTabId` is main's annotation: the session is already bound to a live tab.
 */
export interface SessionSummary {
  id: string;
  workspace: string;
  projectRoot?: string;
  worktree?: {
    id: string;
    path: string;
    branch: string;
    baseRef: string;
    ownedByAnyCode: boolean;
  };
  model: string;
  mode: string;
  createdAt: number;
  updatedAt: number;
  title?: string;
  userTitle?: string;
  openInTabId?: string; // session already bound to a live tab (main's annotation)
  /**
   * The engine the session was created under (projected from persistence
   * SessionMeta.engineId; opaque host identity, absent = a historical core
   * session). the Sidebar forwards this to `handleCreateTabResult` so a
   * `not_ready` resume failure on a Codex session reads the sign-in-specific copy
   * ("Sign in to Codex…") instead of the irrelevant "Configure a provider…"
   * core copy. Display-only — main is the authoritative spawn gate.
   */
  engineId?: string;
}
