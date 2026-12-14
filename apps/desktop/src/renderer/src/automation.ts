/**
 * Renderer-side automation facade (design/build/design/phase-2-smoke-channel.md
 * §2.2/§3.2, task S2): installs `window.__anycodeAutomation`, the single
 * addressable surface main's HTTP smoke-server (S3, `main/automation/*`)
 * drives via `webContents.executeJavaScript`. DEV-only by construction — see
 * `installAutomation`'s call site in main.tsx, gated on `import.meta.env.DEV`
 * so the whole module (and this file's chunk) is physically absent from a
 * production renderer bundle (§5).
 *
 * Non-negotiable principle (design §1/§2.1): the facade opens NO second code
 * path. Every read goes straight at the same live zustand instances the React
 * tree renders (`tabRegistry.getStore(tabId)` / `useTabsStore`, no mirrored
 * state); every injected message is the exact `UiToHostMessage` variant and
 * client-side guard the matching component (`Composer`, `PermissionModal`)
 * uses, sent through the same `tabRegistry.sendToTab`; every tab-lifecycle
 * call goes through the same `window.anycode` contextBridge invoke-API the
 * picker/TabBar use. A drift in a facade guard can never open a path closed
 * to the UI — the host's zod validation and turn/permission state machine are

 *
 * DI shape mirrors the rest of this renderer (`createDesktopStore`,
 * `createTabRegistry`, `createTabsStore`): `createAutomationFacade` takes the
 * registry/tabs-store/bridge as parameters (defaulting to the app singletons
 * and the real `window.anycode`), so tests build the facade over fakes with
 * zero DOM/Electron — same isolation discipline as tab-registry.test.ts.
 */
import type { ImageAttachment, ImageMediaType, PermissionMode, ReasoningEffort } from "@anycode/core";
import {
  PROFILE_PANE_SETTLE_DEADLINE_MS as PROFILE_PANE_SETTLE_DEADLINE_MS_SHARED,
  VISION_PANE_PROBE_DEADLINE_MS as VISION_PANE_PROBE_DEADLINE_MS_SHARED,
} from "../../shared/automation-deadlines.js";
import { flushSync } from "react-dom";
import type {
  ConnectionPhase,
  ContextUsage,
  GitDestructiveIntent,
  GitPanelView,
  GitPendingRequest,
  GitSlice,
  Notice,
  PermissionUiRequest,
  QueuedPromptImage,
  SessionTokens,
  TranscriptBlock,
  TurnState,
} from "./store.js";
import { buildConfirmedGitCommand, isSessionBusy } from "./store.js";
import { dispatchTryAgain } from "./App.js";
import type { CtxPopoverRow } from "./components/Composer.js";
import {
  COMPOSER_IMAGE_MAX_BYTES,
  COMPOSER_IMAGE_MAX_PER_MESSAGE,
  isSendBlockedByModelImages,
  shouldEnqueue,
  sniffComposerImageMediaType,
} from "./components/Composer.js";
import { confirmDialogCopy } from "./components/GitConfirmDialog.js";
import { buildDiffRequest } from "./components/GitPanel.js";
import { isAtBottom } from "./components/MessageList.js";
import {
  modelDisplayName,
  modelMenuItems,
  modelPickDisabled as computeModelPickDisabled,
  pillLabel,
  providerModelsFor,
  resolvePillTarget,
} from "./components/ModelPill.js";
import { PROFILE_PERIODS, type ProfilePeriod } from "./components/ProfilePane.js";
import {
  engineControlDisabled,
  engineEffortDisabled,
  engineEffortControlState,
  engineEffortOptions,
  engineMenuChipLabel,
  engineModelItems,
} from "./components/EngineControls.js";
import type { ProfilePhase } from "./components/profile-loader.js";
import { submitStartDraft, type StartSubmitDeps } from "./start-session.js";
import { handleCreateTabResult } from "./components/SessionPicker.js";
import { resumeWithMarker } from "./pending-resumes.js";
import { tabRegistry, type DesktopStoreApi, type TabRegistry } from "./tab-registry.js";
import { useTabsStore, type TabInfo, type TabsStoreApi } from "./tabs-store.js";
import { childLayoutStore as defaultChildLayoutStore, type ChildLayoutStoreApi, type ChildLayoutView } from "./child-layout.js";
import { childRelationKey, childRelationStore, sameChildPredicate } from "./child-sessions.js";
import {
  createReplayClock,
  defaultReplayTimer,
  isEditableTarget,
  replayKeyAction,
  replayStateJson,
  replayStore as defaultReplayStore,
  rootVisible,
  type ReplayFocus,
  type ReplayKeyAction,
  type ReplayStateJson,
  type ReplayStoreApi,
  type ReplayTimer,
} from "./replay.js";
import { useSettingsStore, type SettingsStoreApi } from "./settings-store.js";
import { useDockStore as dockStore } from "./dock/dock-store.js";
import { groupAlwaysAllowRules } from "./permission-rules.js";
import { ruleDisplayPattern, ruleHasPattern, ruleRemoveAriaLabel } from "./components/PermissionsEditor.js";
import { slashQueryAt } from "./slash-menu.js";
import { formatCheckpointReason, sortCheckpointsNewestFirst } from "./components/checkpoint-model.js";
import { formatAge } from "./components/Sidebar.js";
import type { GitCommand, RewindScopeWire, UiToHostMessage, WireEnvStatus, EngineModelChoice } from "../../shared/protocol.js";
import type { CreateTabRequest, CreateTabResult, CloseTabResult, SessionSummary } from "../../shared/tabs.js";
import { ENGINE_IDS, isEngineId, type EngineId } from "../../shared/engines.js";
import { activeProviderView } from "../../shared/settings.js";
import type { McpConfigSource, McpHarnessKind } from "../../shared/mcp-config.js";
import type { SkillHarnessKind, SkillScope, SkillSourceKind } from "../../shared/skills-config.js";
import type { SubagentSourceKind } from "../../shared/subagents-config.js";
import type { ScopeWorkspaceEntry } from "../../shared/scope-workspaces.js";

/**
 * Mirrors Composer.tsx's `PERMISSION_MODE_OPTIONS` (deliberately duplicated,
 * not imported as a value — same rationale as Composer's own copy: renderer
 * runtime code may only ever `import type` from `@anycode/core`, so a real
 * value import of `PERMISSION_MODES` would drag the core barrel into the web
 * bundle). `setMode`'s wire signature takes an untyped `string` (§3.2 — the
 * HTTP body is JSON, not a TS union), so the facade is the one place that has
 * to validate a caller-supplied mode string before it can be treated as a
 * `PermissionMode` at all.
 */
const PERMISSION_MODE_OPTIONS: readonly PermissionMode[] = ["plan", "build", "edit", "auto", "yolo"];

function isPermissionMode(mode: string): mode is PermissionMode {
  return (PERMISSION_MODE_OPTIONS as readonly string[]).includes(mode);
}

/**
 * Mirrors GitPanel.tsx's non-exported `VIEWS` (`:25`) — same duplicate-not-
 * import rationale as `PERMISSION_MODE_OPTIONS` above (the component does not
 * export it, and `gitSetView`'s wire signature is an untyped `string`, so the
 * facade is the one place that validates a caller-supplied view string before
 * it can be treated as a `GitPanelView`).
 */
const GIT_PANEL_VIEW_OPTIONS: readonly GitPanelView[] = ["changes", "history", "diff"];

function isGitPanelView(view: string): view is GitPanelView {
  return (GIT_PANEL_VIEW_OPTIONS as readonly string[]).includes(view);
}

/**
 * Mirrors GitPanel's inline (command, pending) pairs verbatim (GitPanel.tsx
 * `:122-150`,`:359-367`,`:445-446`,`:463` + `buildDiffRequest` `:45-50`).
 * Returns null for the four destructive ops — a deliberate dispatch refusal,
 * since the two-step confirm flow (`gitStageConfirm` -> `gitConfirm`) is the

 * diff without an explicit path+target, which the UI never dispatches
 * (`buildDiffRequest` requires both). `kind` is a pure function of `op`
 * (design §2.1b), so the resulting `git_result` is dispatched into exactly the

 * `label` (which feeds the in-panel `lastError` line) could ever drift.
 */
export function derivePendingForGitCommand(command: GitCommand): GitPendingRequest | null {
  switch (command.op) {
    case "refresh":
      return { kind: "refresh", label: "refresh" };
    case "branches":
      return { kind: "branches", label: "branches" };
    case "log":
      return { kind: "log", label: "history" };
    case "diff":
      // The UI only ever dispatches a diff for a concrete file+target
      // (buildDiffRequest requires both) — a bare diff has no pending slot.
      if (command.path === undefined || command.target === undefined) {
        return null;
      }
      return buildDiffRequest(command.path, command.target).pending;
    case "stage":
      return { kind: "mutation", label: "stage" };
    case "unstage":
      return { kind: "mutation", label: "unstage" };
    case "stage_all":
      return { kind: "mutation", label: "stage all" };
    case "commit":
      return { kind: "mutation", label: "commit" };
    case "switch_branch":
      return { kind: "mutation", label: "switch branch" };
    case "create_branch":
      return { kind: "mutation", label: "create branch" };
    case "discard":
    case "stash_push":
    case "stash_pop":
    case "reset":

      // intent + gitConfirm is the sole constructor of a destructive command.
      return null;
    default: {
      const _exhaustive: never = command;
      void _exhaustive;
      return null;
    }
  }
}

/**
 * `TranscriptBlock` with user_text images stripped of their
 * base64 payload (`data`) and provenance extras (`ref`, `cssSize`) — media
 * type + optional sourcePath only, the same shape `promptQueue`/`retryOffer`
 * already expose. Every other block kind passes through unchanged.
 */
export type SnapshotTranscriptBlock =
  | (Omit<Extract<TranscriptBlock, { kind: "user_text" }>, "images"> & { images?: readonly { mediaType: string; sourcePath?: string }[] })
  | Exclude<TranscriptBlock, { kind: "user_text" }>;

/** Projection of one tab's `DesktopState`, functions stripped (design §3.2 — must be JSON-safe for `executeJavaScript`'s return-value serialization). */
export interface TabStateSnapshot {
  connection: ConnectionPhase;
  workspace: string | null;
  model: string | null;
  mode: PermissionMode | null;
  /**
   * §3.7 (part B): the tab-level orchestrate flag (the store's
   * copy, kept from the host's `orchestrate_changed` acks). Additive field —
   * the smoke asserts it flips after the ack, same read-only discipline as
   * `mode`.
   */
  orchestrateActive: boolean;
  turn: TurnState;
  transcript: SnapshotTranscriptBlock[];
  permission: PermissionUiRequest | null;
  notice: Notice | null;
  contextUsage: ContextUsage | null;
  lastFatal: string | null;
  /**
   * The tab's whole git slice (design §2.1a — owner-sanctioned reversal of

   * construction (no functions), so it stays JSON-safe for `executeJavaScript`
   * serialization like every other snapshot field; `transcriptTail` does not
   * touch it. Read-only projection — the facade adds zero wire messages by

   */
  git: GitSlice;
  /**

   * same read-only, zero-new-wire-message discipline as `git` above. This is
   * the sanctioned data-only substitute for a Settings-DOM facade: the
   * Environment pane isn't otherwise visible to this snapshot (§1), so the
   * live-smoke asserts wiring via this field instead of pixels.
   */
  envStatus: WireEnvStatus | null;
  /**
   * Prompt-queue projection (design/slice-P7.14-cut.md §5 W3), additive at the
   * end of this interface per the P7.12 draft-slot discipline. Attachments are
   * stripped to a count — base64 `ImageAttachment` payloads never enter a

   * staying function-free, not size).
   */
  promptQueue: readonly { id: string; text: string; imageCount: number }[];
  queuePaused: boolean;
  /**
   * Codex-fixes (cut §3.7, additive-optional; frozen in C0b, WIRED in
   * B5-auto). Present only for a non-core engine session (mirrors
   * `host_ready.engine`'s "absent = legacy core" projection discipline, cut
   * §2(f)) — an existing core-session snapshot is byte-untouched until
   * B5-auto populates this from the live store's `engine`/preset state.
   */
  engine?: { id: EngineId; model?: string; activePresetId?: string };
  /**
   * W8 armed Try-again offer projection: mirrors the store's `retry`
   * field, null when nothing is offered. Same attachment-stripping discipline
   * as `promptQueue` above (`imageCount`, not the base64 payloads) — `text`
   * is kept as-is since it's just the user's own prompt, already visible
   * verbatim in `transcript`'s matching `user_text` block.
   */
  retryOffer: { loopEndBlockId: string; text: string; imageCount: number } | null;
}

/**
 * Strips base64 image payloads from user_text blocks: the live
 * echo now carries `images` on the block, but snapshots must stay
 * base64-free (the §5 invariant `promptQueue`/`retryOffer` already follow —
 * media type + optional sourcePath only, no `data`, no `ref`, no `cssSize`).
 * Non-user blocks and image-less user_text blocks pass through by reference.
 */
export function snapshotTranscript(blocks: readonly TranscriptBlock[]): SnapshotTranscriptBlock[] {
  return blocks.map((b) =>
    b.kind === "user_text" && b.images?.length
      ? {
          ...b,
          images: b.images.map((i) => ({ mediaType: i.mediaType, ...(i.sourcePath !== undefined ? { sourcePath: i.sourcePath } : {}) })),
        }
      : b,
  );
}

/**
 * a live child tab's state (never in tabsStore) plus its
 * relation to the parent. A child session's store exists only in the tab
 * registry (tab-registry.ts's child registration path deliberately skips
 * `addTab`), so the facade snapshot carries children separately — `states`
 * stays root-only (smokes assert that).
 */
export interface ChildTabStateSnapshot extends TabStateSnapshot {
  child: { parentTabId: string; parentSessionId: string; spawnToolCallId: string; childSessionId: string };
}

/** Return shape of `snapshot()` (design §3.2). */
export interface SnapshotJson {
  tabs: TabInfo[];
  activeTabId: string | null;
  states: Record<string, TabStateSnapshot>;
  /**
   * keyed by childTabId; `states` stays root-only (smokes
   * assert that). Each entry is the child tab's own state projection plus the
   * `child` relation meta (parent/spawn/child session ids), so a supervisor
   * can discover a codex child's pending approval and answer it precisely
   * with `respondPermission(childTabId, …, requestId)`.
   */
  childStates: Record<string, ChildTabStateSnapshot>;
  /**
   * Reference copy of tabs-store's hidden-projects set (design/slice-GUI-P1-cut.md
   * §2F.5/§2F.1). Shell-level, NOT per-tab — `TabStateSnapshot` stays unchanged;
   * a hidden workspace with an open tab self-heals out of this set via `addTab`

   */
  hiddenWorkspaces: readonly string[];
}

export interface FacadeOk {
  ok: true;
}

export interface FacadeErr {
  ok: false;
  reason: string;
}

export type FacadeResult = FacadeOk | FacadeErr;

/** `subagentsEditorPreview`'s ok-shape (design §4 W4): the REAL final child system prompt + effective tool list a draft would spawn with (design §2-D4), or a typed refusal. */
export type SubagentsPreviewFacadeResult =
  | { ok: true; systemPrompt: string; effectiveTools: string[] }
  | { ok: false; reason: string };

/** `subagentsEditorSave`'s ok-shape (design §4 W4): a rejected save carries the SAME `issues[]` the editor dialog itself would render below the refusal message (design §2-D7's stricter-than-loader validation), unlike the plain `FacadeErr` every other driver above uses. */
export type SubagentsEditorSaveResult = { ok: true } | { ok: false; reason: string; issues?: string[] };

/**
 * `transcriptScrollState`'s ok-shape (design/slice-P7.3-cut.md §3.3): a live
 * read of the `.message-list` scroll container's geometry, with `atBottom`
 * computed via the SAME exported `isAtBottom` MessageList.tsx itself uses for
 * sticky-follow — single source of truth, so this probe cannot drift from the
 * product predicate it is verifying.
 */
export interface TranscriptScrollState {
  ok: true;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  atBottom: boolean;
  jumpVisible: boolean;
}

/**
 * Structural view of a scrollable element (assignable from a real
 * `HTMLDivElement`, fakeable in tests with a plain object — same DI
 * discipline as `AnycodeBridge`). `scrollTop` is mutable: `transcriptScrollTo`
 * assigns it directly so the container's REAL `onScroll` handler fires (design
 * §3.3 — the probe exercises the product recompute path, not a
 * re-implementation of it).
 */
export interface ScrollContainer {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/**
 * `todoPanelState`'s ok-shape (design/slice-P7.11-cut.md §3 W2): a live DOM
 * read of the `TodoPanel.tsx` overlay, same "no mirrored state" discipline as
 * `TranscriptScrollState` — `visible: false` (with the other fields at their
 * defaults) is a normal, valid reading (no TodoWrite yet / panel unmounted),
 * NOT an error; `ok: false` is reserved for the structural refusals shared
 * with the scroll probe (`tab_not_active` / `no_transcript`).
 */
export interface TodoPanelState {
  ok: true;
  visible: boolean;
  header: string | null;
  panelCollapsed: boolean;
  completedRow: string | null;
  items: Array<{ glyph: "done" | "active" | "pending"; content: string }>;
  /**
   * live acceptance (optional, read-only): whether the panel is
   * currently showing the "may be stale" badge, plus the badge's hint text
   * ("Plan not updated for N mutating tool calls — …") parsed out of it.
   * Absent (undefined) only if an older build is under test.
   */
  stale?: boolean;
  staleHint?: string | null;
}

/**
 * `startScreenState`'s ok-shape (design/slice-P7.12-cut.md §5 W2, extended by
 * slice-F5-1b-cut.md §2-D4): a live read of the tabs-store draft slot
 * (`active`/`workspace`/`prompt`/`model`/`mode`) plus a DOM probe of the mounted
 * `StartScreen.tsx` card (`rendered`/`recentCount`/`projectMenuOpen`), same
 * "no mirrored state" discipline as `TodoPanelState`. `sendEnabled` is
 * computed with the EXACT same rule as `StartScreen.tsx`'s own
 * `computeSendDisabledReason` (§3-D3: a folder chosen AND a non-blank
 * prompt) — a plain field here rather than that reason string, since the
 * caller only ever needs the boolean. `model` is the draft's raw pick
 * (`null` = provider default, never re-resolved here — the resolved
 * display id/label is `StartScreen.tsx`'s own `computeModelChipDisplay`,
 * not duplicated in this probe). `recentCount` is redefined (F5#1b §2-D4):
 * it counts the `.start-recent-item` rows rendered INSIDE the project
 * popover while `projectMenuOpen` is true, and reads `0` while it's closed —
 * this falls out of the DOM structure unchanged (the popover, and every row
 * inside it, is conditionally rendered only while open), so no code change
 * was needed here, only this doc update.
 */
export interface StartScreenState {
  ok: true;
  active: boolean;
  rendered: boolean;
  workspace: string | null;
  prompt: string;
  model: string | null;
  mode: PermissionMode | null;
  sendEnabled: boolean;
  recentCount: number;
  projectMenuOpen: boolean;
  /**
   * Codex-fixes (cut §3.7, additive-optional; frozen in C0b, WIRED in
   * B5-auto). The draft's current engine pick + the catalog of engines the
   * start screen offers. Optional so this block's freeze adds no behavior:
   * `startScreenState()`'s existing implementation is unaffected until B5-auto
   * populates these two fields from the real draft/registry state.
   */
  engine?: EngineId;
  availableEngines?: EngineId[];
}

/**
 * `startScreenModelMenuState`'s ok-shape (cut-1): a DOM read of the
 * New Session model popover's grouped rows, same "no mirrored state"
 * discipline as `StartScreenState` above — `open: false` with `groups: []`
 * is a normal reading (the popover isn't rendered), not an error. `groups`
 * mirrors `buildStartModelMenuGroups`/`modelMenuRows` (StartScreen.tsx) one
 * for one, read straight off the rendered DOM via `StartScreenDom.modelMenuGroups`.
 */
export interface StartScreenModelMenuState {
  ok: true;
  open: boolean;
  /** which level of the drill-down is on screen (`root` / `group` / `effort`); `null` while the popover is closed. */
  level: string | null;
  groups: Array<{
    connectionId: string;
    label: string;
    /** The group's full model count, known at every level — `items` is only what is rendered right now. */
    count: number;
    items: Array<{ id: string; name: string; current: boolean }>;
  }>;
}

/** DOM accessor DI for the transcript-scroll probe (design §3.3), injectable for tests exactly like `AnycodeBridge`. */
export interface TranscriptDom {
  /**
   * The live `.message-list` scroll container for the GIVEN tab, or `null` if
   * no transcript for that exact tab is mounted (codex P7.3-F2 finding 2: a
   * background/no-longer-active tab's node must never be picked up by
   * accident during the store-update-to-React-commit gap — see
   * `realTranscriptDom` below for the matching discipline).
   */
  container(tabId: string): ScrollContainer | null;
  /** Whether the `.jump-to-latest` chip is currently in the DOM. */
  jumpButtonVisible(): boolean;
}

/**
 * DOM accessor DI for the todo-panel probe (design/slice-P7.11-cut.md §3 W2),
 * same injectable-for-tests discipline as `TranscriptDom`. Deliberately its
 * own tiny interface rather than reusing `TranscriptDom.container` (whose
 * `ScrollContainer` return type only exposes scroll geometry, not queryable
 * DOM children) — `panel()` reads the `TodoPanel.tsx` card's rendered content
 * directly and returns `null` when the card isn't mounted at all (collapsed
 * vs. absent is distinguished by the caller via `panelCollapsed`, not by this
 * DI's return value).
 */
export interface TodoPanelDom {
  panel(tabId: string): {
    header: string;
    panelCollapsed: boolean;
    completedRow: string | null;
    items: Array<{ glyph: "done" | "active" | "pending"; content: string }>;
  } | null;
  /**
   * live acceptance (optional so existing fakes keep working):
   * the stale badge's presence + hint text off the same scoped card.
   */
  staleBadge?(tabId: string): { stale: boolean; hint: string | null };
}

/**
 * DOM accessor DI for the start-screen probe (design/slice-P7.12-cut.md §5
 * W2, extended by slice-F5-1b-cut.md §2-D4), same injectable-for-tests
 * discipline as `TranscriptDom`/`TodoPanelDom`. Unlike those two,
 * `StartScreen.tsx` isn't scoped to a tab (it renders in place of the whole
 * tab area while `draftActive`, App.tsx §4.6), so this queries the document
 * directly rather than a `data-tab-id`-tagged container. `projectMenuOpen`/
 * `clickProjectChip` are the F5#1b addition: the project popover's open state
 * is local component `useState` with no store action to toggle instead (same
 * posture as `ModelPillDom`/`CtxPopoverDom`'s click-driven popovers), so
 * `clickProjectChip` fires a REAL `.click()` on the project control's own
 * chip button (`.start-folder`) — the exact node a user click on the chip hits.
 */
export interface StartScreenDom {
  rendered(): boolean;
  recentCount(): number;
  /** Whether the project popover (`.start-project-menu`) is currently in the DOM. */
  projectMenuOpen(): boolean;
  /** A real `.click()` on the project control's chip button; toggles the popover via `StartScreen.tsx`'s own `onClick`. */
  clickProjectChip(): void;
  /** Whether the model popover (`.start-model-menu`) is currently in the DOM (cut-1). */
  modelMenuOpen(): boolean;
  /** A real `.click()` on the model control's chip button; toggles the popover via `StartScreen.tsx`'s own `onClick`. */
  clickModelChip(): void;
  /** Which level of the drill-down the popover is showing — the `data-level` attribute `StartScreen.tsx` stamps on the popover. `null` when it is closed. */
  modelMenuLevel(): string | null;
  /**
   * The rendered popover's groups (cut-1; drill-down form),
   * read straight off the DOM in the SAME order `StartScreen.tsx` renders
   * them — one entry per `.start-model-group` row of the ROOT level.
   *
   * `count` is the group's own model count (`data-model-count`), known at
   * every level; `items` are only the rows CURRENTLY on screen for that
   * connection, so they are populated once that group's level is open and
   * empty while the root is showing. A probe cannot drill on its own — it
   * reads, it does not click; `clickModelGroup` is the driver.
   *
   * `connectionId`/`id` are read off the `data-connection-id`/`data-model-id`
   * attributes `StartScreen.tsx` stamps on those exact nodes (the automation
   * channel's one product-code hook here, same posture as
   * `ToolCallCard.tsx`'s `data-tool-call-id`) — display labels alone cannot
   * be trusted to key a click, since two connections can carry the same
   * auto-generated name.
   */
  modelMenuGroups(): Array<{
    connectionId: string;
    label: string;
    count: number;
    items: Array<{ id: string; name: string; current: boolean }>;
  }>;
  /**
   * drill-down form: a real `.click()` on the root level's group row
   * for this connection — opens that connection's models as a level. `false`
   * if no such row is rendered (wrong level, or an unknown connection).
   */
  clickModelGroup(connectionId: string): boolean;
  /** A real `.click()` on the item button matching this connection+model pair; `false` if no such row is rendered. */
  clickModelItem(connectionId: string, modelId: string): boolean;
}

/**
 * `modelPillState`'s ok-shape (design/slice-P7.15-cut.md §2.6 W4): a live DOM
 * read of the `ModelPill.tsx` chip/popover, same "no mirrored state"
 * discipline as `TodoPanelState`/`StartScreenState` — `present: false` (with
 * the other fields at their conservative defaults) is a normal reading (no
 * tab active yet, or `model === null` pre-`host_ready`), NOT an error;
 * `ok: false` is reserved for the one structural refusal shared with
 * `todoPanelState` (`tab_not_active` — `ModelPill` only ever mounts inside
 * the active tab's `ActiveTabBody`, App.tsx). `menuOpen`/`page` are read off
 * the DOM (the popover's open/page state is local `useState` inside the
 * component, not store-observable); every other field is computed with the
 * SAME exported pure helpers `ModelPill.tsx` itself renders with
 * (`modelDisplayName`/`modelMenuItems`/`pillLabel`/`modelPickDisabled`), so
 * this probe cannot drift from the product's own labeling/gating logic.
 */
export interface ModelPillState {
  ok: true;
  present: boolean;
  label: string | null;
  menuOpen: boolean;
  page: "root" | "model" | "effort";
  effortRowVisible: boolean;
  modelItems: { id: string; name: string }[];
  /**
   * The SELECTED model's advertised effort vocabulary. Native engines advertise
   * free-form strings (`xhigh`, or whatever a future binary adds), so this is a
   * plain string list — core's closed `ReasoningEffort` union describes only
   * core and must not be used to type a native menu.
   */
  effortItems: string[];
  currentModel: string | null;
  currentEffort: string | null;
  modelPickDisabled: boolean;
  manageModelsDisabled: boolean;
}

/**
 * A `modelPillPick` request (design §2.6 W4): `"open"` opens the popover;
 * `"model"`/`"effort"` drive a full pick (open the popover if needed,
 * navigate to that page if needed, then click the item matching `value` — a
 * model id for `"model"`, an advertised effort string for `"effort"`). Native
 * engines advertise their own vocabulary, so an effort value is a plain string
 * rather than core's closed union.
 */
export type ModelPillPick = { kind: "open" } | { kind: "model"; value: string } | { kind: "effort"; value: string };

/**
 * The native (engine-owned) menu rendered by `EngineControls.tsx`'s
 * `EngineModelMenu`. Its pages are stamped `data-model-pill-page` and its items
 * carry `data-model-id` / `data-effort`, so this surface is driven by RAW
 * ATTRIBUTE IDENTITY — never by an index derived from a provider catalog (the
 * two can disagree, and display names can collide).
 *
 * Optional on `ModelPillDom` so every pre-native fake stays valid.
 */
export interface NativeModelPillMenu {
  /** Whether a native page (`.model-pill-popover[data-model-pill-page]`) is rendered. */
  visible(): boolean;
  /** The rendered native page, or null when none is. */
  page(): "root" | "model" | "effort" | null;
  /** Whether the root page's Effort row is on screen. */
  effortRowVisible(): boolean;
  /** The visible model rows' `data-model-id` values, in render order. */
  models(): string[];
  /** The visible effort rows' `data-effort` values, in render order. */
  efforts(): string[];
  /** A real click on the root row for this page; false when it is not rendered. */
  clickRootRow(row: "model" | "effort"): boolean;
  /** A real click on the sub-page's back button; false when none is rendered. */
  clickBack(): boolean;
  /** A real click on the model row with this exact id; false when absent. */
  clickModel(id: string): boolean;
  /** A real click on the effort row with this exact value; false when absent. */
  clickEffort(value: string): boolean;
}

/**
 * DOM accessor DI for the model-pill probe/driver (design §2.6 W4), same
 * injectable-for-tests discipline as `TranscriptDom`/`TodoPanelDom`. Unlike
 * those two, this DI is also the DRIVE surface (`clickChip`/`clickRootRow`/
 * `clickItemAt` fire real `.click()` calls on the pill's own DOM nodes — the
 * exact same elements a user's click hits, since the popover's open/page
 * state is local component `useState` with no store action to call instead;
 * precedent submitStartDraft P7.12 "one product path, not a second" is
 * honored by driving the REAL nodes rather than re-implementing the
 * component's click handlers).
 */
export interface ModelPillDom {
  /** Whether `.model-pill` is currently mounted at all. */
  mounted(): boolean;
  /** Whether `.model-pill-popover` is currently in the DOM. */
  popoverOpen(): boolean;
  /** Which sub-page is showing (meaningless when the popover is closed — callers only consult this after confirming `popoverOpen()`). */
  currentPage(): "root" | "model" | "effort";
  /** Whether the footer's "Manage models…" row currently carries `disabled` (only readable while the root page is showing; `true` otherwise — it is never reachable unless rendered). */
  manageDisabled(): boolean;
  /** A real `.click()` on the chip button (a no-op on a disabled button, exactly like a real user click). */
  clickChip(): void;
  /** A real `.click()` on the root-page row named "Model" or "Effort" (a no-op if that row isn't rendered — e.g. the Effort row when non-reasoning). */
  clickRootRow(row: "model" | "effort"): void;
  /** A real `.click()` on the Nth `.model-pill-item` in whichever sub-page is currently rendered (a no-op if out of range). */
  clickItemAt(index: number): void;
  /**
   * drill-down surface (optional — every member below is additive so
   * the pre-drill fakes and legacy call sites stay valid): the popover now
   * renders the SHARED drill-down (`ModelDrillMenu`, `.start-model-menu`)
   * instead of the pill's own root/model/effort pages, so the driver reads
   * and clicks THAT markup. All queries are scoped to this pill's
   * `.model-pill-popover`; attribute values are matched as raw
   * `getAttribute` strings, never interpolated into a selector.
   */
  /** Whether the drill-down menu (`.start-model-menu`) is currently rendered inside the popover. */
  drillMenuVisible?(): boolean;
  /** The menu's `data-level` (`"root" | "group" | "effort"`), or `null` when no menu is rendered. */
  drillMenuLevel?(): string | null;
  /** The visible `.start-model-group` rows, in render order, with their `data-connection-id` and `data-model-count`. */
  drillMenuGroups?(): Array<{ connectionId: string; count: number }>;
  /** The visible `.start-model-item[data-model-id]` rows (popular picks on root, a group's models on a group level), in render order. */
  drillMenuModels?(): Array<{ connectionId: string; modelId: string }>;
  /** Whether the root level's effort row (`.start-model-effort-row`) is currently rendered. */
  drillEffortRowVisible?(): boolean;
  /** A real `.click()` on the level's back button; `false` when no back button is rendered. */
  clickDrillBack?(): boolean;
  /** A real `.click()` on the root-level group row for this connection; `false` when no such row is rendered. */
  clickDrillGroup?(connectionId: string): boolean;
  /** A real `.click()` on the visible model item matching this connection+model pair; `false` when no such row is rendered. */
  clickDrillModel?(connectionId: string, modelId: string): boolean;
  /** A real `.click()` on the root level's effort row; `false` when it isn't rendered. */
  clickDrillEffortRow?(): boolean;
  /** A real `.click()` on the effort-level item with this exact `data-effort`; `false` when no such row is rendered. */
  clickDrillEffort?(value: string): boolean;
  /**
   * The NATIVE engine menu surface (`EngineModelMenu`), present on the real
   * accessor. Its pages/items are identified by their own `data-*` stamps, so
   * a native pick never depends on the provider catalog the core menu uses.
   */
  native?: NativeModelPillMenu;
}

/**
 * `ctxPopoverState`'s ok-shape (design/slice-P7.17-cut.md F12 W4): a live DOM
 * read of the `CtxPopover` (Composer.tsx) hover/click popover, same "no
 * mirrored state" discipline as `ModelPillState`/`TodoPanelState` — `open:
 * false` (with the other fields at their empty defaults) is a normal reading
 * (the meter hasn't rendered yet — pre-`context_usage`, Composer's own
 * `ctxPercent !== null` mount gate — or the popover is simply closed), NOT an
 * error; `ok: false` is reserved for the one structural refusal shared with
 * `modelPillState` (`tab_not_active` — `CtxPopover` only ever mounts inside
 * the active tab's `Composer`). `rows` reuses Composer.tsx's own exported
 * `CtxPopoverRow` shape rather than duplicating it. `sessionTokens` is copied
 * straight off the live store's own `sessionTokens` field (`store.js`'s
 * `SessionTokens`, same read-only reference-copy discipline as
 * `TabStateSnapshot.git`/`envStatus`) rather than re-parsed from the rendered
 * the usage footnote's rendered text, which loses precision once a count
 * crosses the K/M formatting threshold — the DOM stays the source for
 * `open`/`headline`/`percentText`/`rows`, none of which have a raw
 * store-side counterpart.
 */
export interface CtxPopoverState {
  ok: true;
  open: boolean;
  /** Whether the panel's context section is expanded (it starts collapsed; the header toggles it). */
  contextExpanded: boolean;
  headline: string | null;
  percentText: string | null;
  rows: CtxPopoverRow[];
  sessionTokens: SessionTokens | null;
}

/**
 * DOM accessor DI for the ctx-popover probe/driver (design F12 W4), same
 * injectable-for-tests discipline as `ModelPillDom` — `clickTrigger` fires a
 * REAL `.click()` on the meter chip (`.composer-ctx-meter`), the exact
 * element `CtxPopover`'s own `handleClick` toggles `open` from. The
 * hover-intent path (mouseenter + 150ms delay) is deliberately NOT driven
 * here: a real click is instant/deterministic and lands on the SAME `open`
 * state a hover eventually would (`CtxPopover`'s `handleClick`), so it is the
 * one product path this facade needs to reach either open or closed.
 */
export interface CtxPopoverDom {
  /** Whether `.composer-ctx-meter` (the trigger chip) is currently mounted at all. */
  mounted(): boolean;
  /** Whether `.ctx-popover` (the panel) is currently in the DOM. */
  open(): boolean;
  /** A real `.click()` on the trigger chip — toggles `open` via `CtxPopover`'s own `handleClick`. */
  clickTrigger(): void;
  /** The trigger chip's own rendered text (e.g. `"42% ctx"`), or `null` if not mounted. */
  percentText(): string | null;
  /** The open panel's headline text (`.ctx-popover-headline`), or `null` if absent/closed. */
  headline(): string | null;
  /** Every rendered CATEGORY row (`.ctx-popover-rows > .ctx-popover-row`): label/percent from its text nodes, tokens from the row's `data-tokens` (the formatted text loses precision); empty if closed, collapsed or no rows yet. */
  rows(): CtxPopoverRow[];
  /** Whether the panel's context section is expanded (`.ctx-popover-header-toggle[aria-expanded]`); false when closed or collapsed. */
  contextExpanded(): boolean;
  /** A real `.click()` on the panel's header toggle — expands/collapses the context section through `CtxPopover`'s own `onToggleContext`. */
  clickContextToggle(): void;
  /** Whether the panel's usage footnote (`.ctx-popover-session`) is currently rendered — used only as a "loaded" gate; the numeric reading itself comes off the live store (see `CtxPopoverState` above). */
  sessionLineVisible(): boolean;
}

/**
 * `agentCardState`'s ok-shape (design/slice-P7.18-cut.md §4 W4): the three
 * DOM facts that are NOT already carried by the snapshot's `TranscriptBlock`
 * (§2 — `modelText`/`subagent.activity` ride the snapshot untouched, no new
 * `SnapshotJson` field this wave) — whether the card is user-expanded,
 * whether the PROMPT plaque is still collapsed (the two-level-collapse DoD
 * point, §1 invariant 1/§4 W3 point 4), and whether the Markdown RESULT
 * actually rendered a node. `feedRowCount` is included for convenience (it
 * IS derivable from the snapshot's `subagent.activity.length` +
 * `activityDropped>0`, but counting the live `<li>` rows directly proves the
 * feed really painted, not just that the store holds the data). A
 * not-yet-rendered card (unknown `toolCallId`, or the block hasn't reached
 * the transcript) is a normal, valid reading — same "no mirrored state,
 * absence is not an error" discipline as `TodoPanelState`/`CtxPopoverState`
 * — `ok: false` stays reserved for the structural refusals shared with every
 * other transcript-scoped probe (`tab_not_active`/`unknown_tab`).
 */
export interface AgentCardState {
  ok: true;
  expanded: boolean;
  promptCollapsed: boolean;
  feedRowCount: number;
  resultRendered: boolean;
}

/** Parsed read of one `.tool-call-card[data-tool-call-id]` node (design §4 W4) — mirrors `TodoPanelDom.panel`'s fully-parsed-object shape rather than `CtxPopoverDom`'s granular accessors, since this probe never drives a click. */
export interface AgentCardDomState {
  expanded: boolean;
  promptCollapsed: boolean;
  feedRowCount: number;
  resultRendered: boolean;
}

/**
 * DOM accessor DI for `agentCardState` (design §4 W4), same injectable-for-
 * tests discipline as `TodoPanelDom`. `state` returns `null` when the card
 * itself isn't in the DOM yet (transcript not mounted for this tab, OR no
 * `.tool-call-card` carries this exact `toolCallId`) — the facade turns that
 * into the valid-empty `AgentCardState` reading, never an error.
 */
export interface AgentCardDom {
  state(tabId: string, toolCallId: string): AgentCardDomState | null;
  /** A real `.click()` on the card's own `.tool-call-toggle` header button — the exact node a user click on the collapsed row fires (Agent cards default to collapsed in every status, `defaultExpanded`'s Agent-only branch, so a live smoke has no other path to the expanded body). Returns `false` (no-op) if no card with this `toolCallId` is currently rendered. */
  clickToggle(tabId: string, toolCallId: string): boolean;
}

/** `tryAgainButtonState`'s ok-shape (W8-FIX #2): a DOM-level truth for whether the rendered Try-again button really exists on a given `loop_end` block, so a live smoke can assert on it directly instead of trusting `retryOffer` store state alone (which proves the offer is armed, not that the button actually painted). */
export interface TryAgainButtonState {
  ok: true;
  count: number;
  visible: boolean;
  enabled: boolean;
}

/** `workflowStepsState`'s ok-shape (slice S4): same "ok:true folded into the DOM reading" shape as `AgentCardState`/`TryAgainButtonState`. `failure` is the rendered `.workflow-step-failure` block's own label/text, or `null` when no step is selected, the selected step has no failure record, or the card isn't rendered at all. */
export interface WorkflowStepsState {
  ok: true;
  rows: WorkflowStepRowView[];
  activityRows: string[];
  failure: { kind: string; text: string } | null;
}

/** Parsed read of one `loop_end` block's `.retry-try-again-button` children (W8-FIX #2) — `count` rides through uncollapsed (rather than the facade reducing it to a boolean) so the caller itself can assert "exactly one", since more than one would itself be the defect this probe exists to catch. */
export interface TryAgainButtonDomState {
  count: number;
  visible: boolean;
  enabled: boolean;
}

/**
 * DOM accessor DI for `tryAgainButtonState`/`tryAgainButtonClick` (
 * W8-FIX #2), same injectable-for-tests discipline as `AgentCardDom`. `state`
 * returns `null` when the named `loop_end` block isn't in the DOM at all
 * (transcript not mounted for this tab, or no block carries this exact id) —
 * the facade turns that into the valid-empty `TryAgainButtonState` reading
 * (`count:0`), never an error.
 */
export interface TryAgainButtonDom {
  state(tabId: string, blockId: string): TryAgainButtonDomState | null;
  /** A real `.click()` on the block's own `.retry-try-again-button` — the exact node the rendered button's `onClick` fires from (App.tsx's `dispatchTryAgain`), unlike the `tryAgain` facade method above which calls `dispatchTryAgain` directly. Returns `false` (no-op) if the block isn't rendered, or doesn't carry exactly one such button. */
  click(tabId: string, blockId: string): boolean;
}

/**
 * DOM accessor DI for `childCloseClick` (S8.3), same
 * injectable-for-tests discipline as `TryAgainButtonDom`/`WorkflowStepsDom`
 * above. Click-only: the layout itself is already readable through
 * `childLayoutState`, so this seam exists purely to press the button.
 */
export interface ChildCloseDom {
  /**
   * A real `.click()` on the ONE control that returns a root tab from a child
   * pane to its master: layout B's `.child-breadcrumb-master`
   * (`childLayoutStore.close`, App.tsx) or the split pane's
   * `.child-split-head-close` (ChildSplitPane.tsx). The two layouts are
   * mutually exclusive branches of the same render, so exactly one such node
   * exists whenever a child is open; anything else (master view, nothing
   * mounted, an ambiguous pair) returns `false` without clicking.
   */
  click(): boolean;
}

/**
 * DOM accessor DI for `childSplitClick` (S9.4), the entry-side twin
 * of `ChildCloseDom` above. A SEPARATE parameter rather than a second method
 * on `ChildCloseDom` on purpose: adding a required method there would make
 * every existing `ChildCloseDom` fake in the tests structurally invalid, and
 * a red test that only says "this object grew a field" hides whatever else
 * the change did.
 */
export interface ChildSplitDom {
  /**
   * A real `.click()` on layout B's `.child-breadcrumb-split` — the button
   * whose `onClick` calls `childLayoutStore.enterSplit` (App.tsx). Only
   * layout B renders it (in the split layout the stack head carries the
   * inverse control instead), so `false` — no click — is the honest answer
   * anywhere else, exactly as for `ChildCloseDom`.
   */
  click(): boolean;
}

/** One row of `WorkflowStepsBody`'s checklist (slice S4): the button's own `.workflow-step-id` text plus whether it currently carries the click-driven selection (`aria-pressed`, `ToolCallCard.tsx`'s own `selected` prop). Rendered order rides through as-is (`orderStepsByDependency`'s topological order, read straight off the DOM — never re-derived), so a live smoke can assert on it directly. `meta` (§10 finding 2) is the same button's `.workflow-step-meta` text — `workflowStepMeta`'s rendered output (e.g. "Error · not launched") — read so a live smoke can prove that meta machine-readably instead of only by screenshot. */
export interface WorkflowStepRowView {
  stepId: string;
  selected: boolean;
  meta: string;
}

/** Parsed read of one workflow card's checklist + activity lane (slice S4). `activityRows` is whatever `WorkflowActivityFeed` currently renders — already filtered down to the selected step's rows when one is selected, since that filtering is `workflowActivityRows`' pure client-side slice of `WorkflowSubStatus.activity`, not a separate store fetch. `failure` reads the rendered `.workflow-step-failure-label`/`-text` pair off the DOM (ToolCallCard.tsx's own markup) — `kind` here is the human LABEL text ("Error", not the wire's "error"), since a DOM probe can only see what actually painted. */
export interface WorkflowStepsDomState {
  rows: WorkflowStepRowView[];
  activityRows: string[];
  failure: { kind: string; text: string } | null;
}

/**
 * DOM accessor DI for `workflowStepsState`/`workflowStepClick` (
 * slice S4), same injectable-for-tests discipline as `AgentCardDom`/
 * `TryAgainButtonDom`. `state` returns `null` when the card isn't in the DOM
 * yet (transcript not mounted for this tab, or no `.tool-call-card` carries
 * this exact `toolCallId`) — the facade turns that into the valid-empty
 * reading, never an error.
 */
export interface WorkflowStepsDom {
  state(tabId: string, toolCallId: string): WorkflowStepsDomState | null;
  /** A real `.click()` on the ONE `.workflow-step-button` whose `.workflow-step-id` text equals `stepId` — the exact node `WorkflowStepsBody`'s `onClick={() => onSelectStep(step.stepId)}` fires from. Returns `false` (no-op) if the card isn't rendered, or no button (or more than one) matches this `stepId`. */
  click(tabId: string, toolCallId: string, stepId: string): boolean;
}

/** One node of the Workflow run map: the `<g class="workflow-map-node substatus-<kind>">`'s own `data-step-id` hook (added by this task beside the class — the only prior id carrier was the CLIPPED `workflowMapLabel` text), the `substatus-*` kind off the same class (same vocabulary the checklist rows use), and whether it currently carries the click-driven selection (`aria-pressed` — the map is a second view of ONE selection, never a second selection of its own). DOM order rides through as-is. */
export interface WorkflowMapNodeView {
  stepId: string;
  kind: string;
  selected: boolean;
}

/** One edge of the Workflow run map: the `<path class="workflow-map-edge">`'s own `data-from`/`data-to` hooks — the dependency the edge actually paints, never re-derived from `dependsOn`. DOM order. */
export interface WorkflowMapEdgeView {
  from: string;
  to: string;
}

/** Parsed read of one workflow card's run map. `togglePresent` is exactly-one-`.workflow-map-toggle` (absent for a single-step run — one box is not a shape); `open` is its `aria-expanded`. The map only mounts while `mapWorthOffering && mapOpen`, so `open: true` implies the SVG is in the DOM; `open: false` is an honestly-collapsed map, not an absent one. */
export interface WorkflowMapDomState {
  togglePresent: boolean;
  open: boolean;
  nodes: WorkflowMapNodeView[];
  edges: WorkflowMapEdgeView[];
}

/** `workflowMapState`'s success shape — `WorkflowMapDomState` plus the `ok: true` marker, same convention as `WorkflowStepsState`. */
export interface WorkflowMapState {
  ok: true;
  togglePresent: boolean;
  open: boolean;
  nodes: WorkflowMapNodeView[];
  edges: WorkflowMapEdgeView[];
}

/** Parsed read of one workflow card's collapsed-header tick strip: `.workflow-ticks`' own `aria-label` (`workflowTickLabel`'s rendered aggregate) plus one `substatus-<kind>` per `.workflow-tick`, DOM order (= dependency order — the strip is the map's shape flattened into the header). `present` is `false` whenever the strip isn't mounted, which is any time the card is EXPANDED: the ticks are the collapsed card's only shape signal. */
export interface WorkflowTicksDomState {
  present: boolean;
  label: string;
  kinds: string[];
}

/** `workflowTicksState`'s success shape — `WorkflowTicksDomState` plus the `ok: true` marker. */
export interface WorkflowTicksState {
  ok: true;
  present: boolean;
  label: string;
  kinds: string[];
}

/**
 * DOM accessor DI for `workflowMapState`/`workflowMapToggle`
 * same injectable-for-tests discipline as `WorkflowStepsDom`. `state` returns
 * `null` when the card isn't in the DOM yet — the facade turns that into the
 * valid-empty reading (a COLLAPSED card honestly reads this way too: the map
 * and its toggle live inside the expanded body, `ToolCallCard.tsx`'s
 * `{expanded && …}` gate), never an error.
 */
export interface WorkflowMapDom {
  state(tabId: string, toolCallId: string): WorkflowMapDomState | null;
  /** A real `.click()` on the ONE `.workflow-map-toggle` — the exact node `WorkflowStepsBody`'s `onClick={() => setMapOpen((open) => !open)}` fires from. Returns `false` (no-op) if the card isn't rendered, or the toggle is absent or ambiguous (more than one). */
  clickToggle(tabId: string, toolCallId: string): boolean;
}

/**
 * DOM accessor DI for `workflowTicksState`. Probe-only by
 * design: the ticks are store-driven (`WorkflowSubStatus`), not interactive,
 * so there is no driver twin — same "no mirrored state" posture as the map
 * hooks. `state` returns `null` when the card isn't in the DOM yet.
 */
export interface WorkflowTicksDom {
  state(tabId: string, toolCallId: string): WorkflowTicksDomState | null;
}

/**
 * `settingsState()`'s shape (design/slice-P7.16-cut.md §5 W4): a live read
 * that deliberately mixes two sources — `permissions.groups` comes from the
 * settings-store snapshot (the persisted source of truth, same discipline as
 * `TabStateSnapshot.git`/`envStatus` riding the live store read-only), while
 * `open`/`activePane`/`panesVisible`/`searchQuery` are read off the DOM (the
 * dialog's open state and the rail's active/visible panes are local component
 * `useState` inside `SettingsScreen`/`SettingsDialog`, not store-observable —
 * same posture as `ModelPillState.menuOpen`/`page`). `groups`/`rules` are
 * computed with the SAME exported pure helpers `PermissionsEditor.tsx` itself
 * renders with (`groupAlwaysAllowRules`/`ruleHasPattern`/`ruleDisplayPattern`),
 * so this probe cannot drift from the on-screen grouping/"all uses" logic.
 */
export interface SettingsPermissionRuleView {
  pattern: string | null;
  display: string;
}
export interface SettingsPermissionGroupView {
  toolName: string;
  rules: SettingsPermissionRuleView[];
}
export interface SettingsStateResult {
  open: boolean;
  activePane: string | null;
  panesVisible: string[];
  searchQuery: string;
  permissions: { groups: SettingsPermissionGroupView[] };
}

/**
 * DOM accessor DI for the Settings probe/driver (design §5 W4), same
 * injectable-for-tests discipline as `ModelPillDom` — the drive methods fire
 * real `.click()`/value-set calls on the SAME nodes a user would touch (the
 * gear trigger, the Back-to-app row, the rail tabs, the manual-add form's
 * inputs/button, a rule row's remove button), never a synthetic store poke,
 * so the smoke exercises the exact user path (including the W1-FIX Bash
 * sanitizer, which only fires from `PermissionsEditor`'s real `handleAdd`).
 */
export interface SettingsDom {
  /** Whether the fullscreen `.settings-screen` is currently mounted at all (the dialog is open). */
  mounted(): boolean;
  /** The `SettingsPaneId` of the currently `aria-selected` rail tab, or `null` if none is (unreachable while `mounted()` is true — every render always selects one visible pane). */
  activePane(): string | null;
  /** The `SettingsPaneId`s of every rail tab currently rendered, in rail order (already narrowed by the search filter). */
  panesVisible(): string[];
  /** The live value of the rail's search input. */
  searchQuery(): string;
  /** A real `.click()` on the sidebar's gear trigger (`.sidebar-settings`) — the same button `onOpenSettings` fires from. */
  clickSidebarSettings(): void;
  /** A real `.click()` on the rail's "← Back to app" row (`.settings-back`) — the same `onClose` a real click fires. */
  clickBackToApp(): void;
  /** A real `.click()` on the rail tab for `paneId`, or a no-op (returns `false`) if that pane isn't currently rendered (filtered out by search). */
  clickPaneTab(paneId: string): boolean;
  /** Sets the manual-add form's tool-name input to `value` via a real React-observed value set, or returns `false` if the form isn't currently rendered (wrong pane active). */
  fillPermissionTool(value: string): boolean;
  /** Sets the manual-add form's pattern input to `value` the same way — a no-op if the form isn't rendered. */
  fillPermissionPattern(value: string): void;
  /** The manual-add form's tool-name input's live value (used as the post-click "did it clear" commit signal). */
  permissionToolInputValue(): string;
  /** Whether the manual-add form's Add button is currently enabled. */
  canSubmitPermissionAdd(): boolean;
  /** A real `.click()` on the manual-add form's Add button. */
  clickPermissionAdd(): void;
  /** A real `.click()` on the rule row whose remove button carries this EXACT `aria-label` (computed by `ruleRemoveAriaLabel`, same byte-parity discipline as the label reads above); returns `false` if no such row is rendered. */
  clickPermissionRemove(ariaLabel: string): boolean;
  /** Whether a rule row with this `aria-label` is still in the DOM (the post-click "did it disappear" commit signal). */
  permissionRemoveRowExists(ariaLabel: string): boolean;
}

/**
 * `mcpPaneState()`'s shape (design/slice-P7.19-cut.md §4 W4): a live DOM read
 * of the mounted `McpServersPane.tsx` — dedicated probe route, `GET /state`
 * and `settingsState()` stay byte-untouched (design §3 byte-lock). Same "no
 * mirrored state" discipline as `SettingsStateResult`: an unmounted pane
 * (Settings closed, or a different pane selected) reads as the empty defaults
 * below, not an error. `rows` covers BOTH the "Configured servers" and "From
 * .mcp.json" sections in the SAME DOM order they render, since the pane's own
 * config-view join (not this probe) is what decides section membership.
 * `dotKind`/`enabled` are read straight off the row's own `mcp-dot-<kind>`
 * class (`describeMcpConfigRow` — this probe cannot drift from the on-screen
 * status dot); `commandLine` is read off the row's own `title` attribute
 * (already carrying the exact `McpConfigEntryView.commandLine` string, W3),
 * not re-parsed from the rendered `"stdio · …"` text. `importCandidates`/
 * `consentChecked` are populated only while the import dialog is open — a
 * closed dialog reads as `importOpen:false` with both at their empty
 * defaults, mirroring `CtxPopoverState`'s "closed panel, empty rows" posture.
 */
export interface McpPaneRowState {
  name: string;
  source: McpConfigSource;
  enabled: boolean;
  dotKind: string;
  toolsBadge: string | null;
  commandLine: string;
}
export interface McpPaneImportCandidateState {
  harness: McpHarnessKind;
  name: string;
  checked: boolean;
  alreadyConfigured: boolean;
}
export interface McpPaneState {
  rows: McpPaneRowState[];
  problems: number;
  importOpen: boolean;
  importCandidates: McpPaneImportCandidateState[];
  consentChecked: boolean;
}

/**
 * DOM accessor DI for the MCP Servers pane probe/driver (design §4 W4), same
 * injectable-for-tests discipline as `SettingsDom`/`CtxPopoverDom`. The drive
 * methods fire real `.click()`/checkbox-toggle calls on the SAME nodes a user
 * would touch (a row's enable switch, the header import button, an import
 * candidate's own checkbox, the consent checkbox, the dialog's Apply button)
 * — no synthetic store poke, since the pane's mutations all round-trip
 * through the real `McpConfigBridge` the component itself calls.
 */
export interface McpPaneDom {
  /** Whether `.mcp-pane` is currently mounted (Settings open with the "mcp" pane selected). */
  mounted(): boolean;
  /** Every `.mcp-row` currently rendered, in DOM order (configured section then the read-only ".mcp.json" section). */
  rows(): McpPaneRowState[];
  /** One row's live `enabled` reading (derived from its dot class, same as `rows()`), or `undefined` if no row with this exact name is rendered. */
  rowEnabled(name: string): boolean | undefined;
  /** A real `.click()` on the named row's enable/disable switch; `false` if no such row is rendered or the row has no switch at all (a read-only `.mcp.json` row). */
  clickRowToggle(name: string): boolean;
  /** Direct children of `.mcp-pane` that are a `.mcp-problem-strip` (excludes the import dialog's OWN scan-problem strips, a distinct list). */
  problemCount(): number;
  /** Whether `.mcp-import-dialog` is currently in the DOM. */
  importOpen(): boolean;
  /** Whether the open dialog's scan has resolved (even to zero candidates) — `data-mcp-scan-loaded` on its body, set the instant `scan !== null`. */
  importScanLoaded(): boolean;
  /** Every `.mcp-import-row` currently rendered in the open dialog. */
  importCandidates(): McpPaneImportCandidateState[];
  /** The open dialog's single consent checkbox ("Copy secret values…"), or `false` if the dialog isn't open. */
  consentChecked(): boolean;
  /** Clicks the named candidate's own checkbox until it reads `checked`; `false` if no such candidate row is rendered. */
  setCandidateChecked(name: string, checked: boolean): boolean;
  /** Clicks the consent checkbox until it reads `checked` (a no-op if already there, or if the dialog isn't open). */
  setConsentChecked(checked: boolean): void;
  /** A real `.click()` on the header's "Import MCP servers" button. */
  clickImportButton(): void;
  /** A real `.click()` on the open dialog's Apply button; `false` if the dialog isn't open or the button is currently `disabled` (nothing selected). */
  clickApplyButton(): boolean;
  /** A cheap change-detection signature of the dialog's post-apply results list (`""` before any apply) — used to await an in-flight apply's commit without re-deriving its content. */
  importResultsSignature(): string;
  /** Whether the add/edit form dialog (`dialog.mcp-form-dialog`, never the import dialog) is currently in the DOM. */
  formOpen(): boolean;
  /** A real `.click()` on the pane toolbar's "Add MCP server" button. */
  clickAddServerButton(): void;
  /** Sets the named form field's text via native React-visible events; `false` if the form isn't open or no field with that label is rendered. */
  setFormText(label: "Name" | "Command" | "URL" | "Arguments (one per line)", value: string): boolean;
  /** The named form field's current text value, or `null` if not rendered. */
  formTextValue(label: "Name" | "Command" | "URL" | "Arguments (one per line)"): string | null;
  /** A real `.click()` on the named radio group's matching input (skipped if already checked); `false` if absent OR disabled. Only `mcp-transport` exists in the form markup — the scope radio is gone (the write target follows the header scope bar, driven via `ScopeDom`). */
  clickFormRadio(group: "mcp-transport", value: "stdio" | "http"): boolean;
  /** Whether the named radio group's matching input is currently checked. */
  formRadioChecked(group: "mcp-transport", value: "stdio" | "http"): boolean;
  /** A real `.click()` on the form dialog's submit (primary) button; `false` if the form isn't open or the button is currently `disabled`. */
  clickFormSubmit(): boolean;
  /** The form dialog's `.mcp-problem-strip` text (the submit-refusal surface), or `null` if none. */
  formErrorText(): string | null;
}

/**
 * `skillsPaneState()`'s shape (design/slice-P7.20-cut.md §5 W4): a live DOM
 * read of the mounted `SkillsPane.tsx` — a DEDICATED probe route, `GET
 * /state` and `settingsState()` stay byte-untouched (§4 custody). Same "no
 * mirrored state" discipline as `McpPaneState`: an unmounted pane (Settings
 * closed, or a different pane selected) reads as the empty defaults below,
 * not an error. `rows` covers every row across BOTH groups (Workspace/
 * Personal, then Plugin) in the SAME DOM order they render — the pane's own
 * `partitionSkillRows` join (not this probe) decides group membership.
 * `sourceKind`/`enabled` are read straight off the row's own
 * `data-skill-source`/`data-skill-enabled` attributes (`SkillRowItem` — this
 * probe cannot drift from the on-screen badge/switch state); `hasToggle` is
 * `true` only for a row that actually renders the enable/disable switch (a
 * read-only plugin row has none). `importCandidates` is populated only while
 * the import dialog is open — a closed dialog reads as `importOpen:false`
 * with an empty list, mirroring `McpPaneState`'s closed-dialog posture (no
 * `consentChecked` here — design §2 D2, skills import has no separate
 * consent gate, the per-candidate checkbox IS the consent act).
 */
export interface SkillsPaneRowState {
  name: string;
  sourceKind: SkillSourceKind | "builtin";
  enabled: boolean;
  hasToggle: boolean;
}
export interface SkillsPaneImportCandidateState {
  id: string;
  harness: SkillHarnessKind;
  name: string;
  checked: boolean;
  needsConversion: boolean;
  alreadyPresent: boolean;
}
export interface SkillsPaneState {
  rows: SkillsPaneRowState[];
  problems: number;
  importOpen: boolean;
  importCandidates: SkillsPaneImportCandidateState[];
}

/**
 * DOM accessor DI for the Skills pane probe/driver (design §5 W4), same
 * injectable-for-tests discipline as `McpPaneDom`. The drive methods fire
 * real `.click()`/checkbox-toggle calls on the SAME nodes a user would touch
 * (a row's enable switch, the row's delete-then-confirm buttons, the header
 * import button, an import candidate's own checkbox, the dialog's Apply
 * button) — no synthetic bridge poke, since the pane's mutations all
 * round-trip through the real `SkillsBridge` the component itself calls.
 * Scope is NOT driven here: the dialog's "Import into" radios are gone, the
 * write target follows the header scope bar (`ScopeDom`'s picks).
 */
export interface SkillsPaneDom {
  /** Whether `.skills-pane` is currently mounted (Settings open with the "skills" pane selected). */
  mounted(): boolean;
  /** Every `.skills-row` currently rendered, in DOM order (Workspace/Personal group then the read-only Plugin group). */
  rows(): SkillsPaneRowState[];
  /** One row's live `enabled` reading, or `undefined` if no row with this exact name is rendered. */
  rowEnabled(name: string): boolean | undefined;
  /** Whether a row with this exact name is currently rendered at all (the post-delete "did it disappear" commit signal). */
  rowExists(name: string): boolean;
  /** A real `.click()` on the named row's enable/disable switch; `false` if no such row is rendered or the row has no switch at all (a read-only plugin row). */
  clickRowToggle(name: string): boolean;
  /** A real `.click()` on the named row's trash icon (opens the inline "Delete "<name>"?" confirm row); `false` if no such row/button is rendered. */
  clickRowDelete(name: string): boolean;
  /** Whether the named row's inline delete-confirm row is currently rendered (the post-click commit signal `clickRowDelete` polls for before the confirm button exists to click). */
  confirmDeleteVisible(name: string): boolean;
  /** A real `.click()` on the named row's confirm-row "Delete" button; `false` if the confirm row isn't rendered. */
  clickRowConfirmDelete(name: string): boolean;
  /** Direct children of `.skills-pane` that are a `.skills-problem-strip` (excludes the import dialog's OWN scan-problem strips, a distinct list sharing only the unprefixed `mcp-problem-strip` class). */
  problemCount(): number;
  /** Whether `.skills-import-dialog` is currently in the DOM. */
  importOpen(): boolean;
  /** Whether the open dialog's scan has resolved (even to zero candidates) — `data-skills-scan-loaded` on its body, set the instant `scan !== null`. */
  importScanLoaded(): boolean;
  /** Every `.mcp-import-row` currently rendered in the open dialog (skills reuses the mcp-import-row CSS vocabulary, tagged with skills-specific `data-skills-import-*` attributes). */
  importCandidates(): SkillsPaneImportCandidateState[];
  /** Clicks the named candidate's own checkbox (identified by its stable `id`, never by name alone — design §5 W2 note) until it reads `checked`; `false` if no such candidate row is rendered. */
  setCandidateChecked(id: string, checked: boolean): boolean;
  /** A real `.click()` on the header's "Import skills" button. */
  clickImportButton(): void;
  /** A real `.click()` on the open dialog's Apply button; `false` if the dialog isn't open or the button is currently `disabled` (nothing selected). */
  clickApplyButton(): boolean;
  /** A cheap change-detection signature of the dialog's post-apply results list (`""` before any apply) — same rationale as `McpPaneDom.importResultsSignature`. */
  importResultsSignature(): string;
}

/**
 * `subagentsPaneState()`'s shape (design/slice-P7.21-cut.md §4 W4): a live DOM
 * read of the mounted `SubagentsPane.tsx` — a DEDICATED probe route, `GET
 * /state`/`settingsState()`/`mcpPaneState()`/`skillsPaneState()` stay
 * byte-untouched (§4 custody: dedicated route family). Same "no mirrored
 * state" discipline as the Skills pane probe above: an unmounted pane (Settings
 * closed, or a different pane selected) reads as the empty defaults below, not
 * an error. `rows` covers every row across all three groups (Built-in -> User
 * -> Plugin, design §1 group order) in the SAME DOM order they render;
 * `sourceKind` is read straight off the row's own `data-subagent-source`
 * attribute (`SubagentsPane.tsx`), `toolsBadge`/`description` off the row's own
 * badge/description text nodes (byte-parity with the on-screen row, no
 * re-derivation), and `editable` off whether the row renders a mutation
 * controls cell at all (built-in/plugin rows render none). `editor` is
 * populated only while the in-app editor dialog is open — a closed editor
 * reads as `{open:false, mode:null, tab:null, ...blank fields}`, mirroring the
 * closed-dialog posture of `McpPaneState`/`SkillsPaneState`.
 */
export interface SubagentsPaneRowState {
  name: string;
  sourceKind: SubagentSourceKind;
  toolsBadge: string;
  /** The row's model badge text; "" when the profile pins no model (inherits the parent's). */
  model: string;
  description: string;
  /** false for `builtin` and `plugin` rows — no mutation affordance rendered (design §2-D2). */
  editable: boolean;
}
export interface SubagentsPaneEditorState {
  open: boolean;
  mode: "create" | "edit" | null;
  tab: "edit" | "preview" | null;
  name: string;
  description: string;
  tools: string[];
  body: string;
  /** The Model field's raw value; "" = inherit the parent's model. */
  model: string;
  canSave: boolean;
  error: string | null;
  issues: string[];
  previewLoading: boolean;
  /** The rendered final child system prompt (design §2-D4's REAL builder), or `null` before a preview has ever been fetched. */
  previewSystemPrompt: string | null;
  /** Parsed from the preview tab's "Effective tools: a, b, c" / "Effective tools: none" caption; `null` before a preview has ever been fetched. */
  previewEffectiveTools: string[] | null;
}
export interface SubagentsPaneState {
  rows: SubagentsPaneRowState[];
  problems: number;
  editor: SubagentsPaneEditorState;
}

/** The closed-editor reading (design §4 W4) — same "valid empty defaults, not an error" posture as `SkillsPaneState`'s closed-dialog shape. */
function blankSubagentsEditorState(): SubagentsPaneEditorState {
  return {
    open: false,
    mode: null,
    tab: null,
    name: "",
    description: "",
    tools: [],
    body: "",
    model: "",
    canSave: false,
    error: null,
    issues: [],
    previewLoading: false,
    previewSystemPrompt: null,
    previewEffectiveTools: null,
  };
}

/**
 * DOM accessor DI for the Subagents pane probe/driver (design §4 W4), same
 * injectable-for-tests discipline as `SkillsPaneDom`. The drive methods fire
 * real `.click()`/native-value-setter calls on the SAME nodes a user would
 * touch (the header's create button, a row's edit/delete/reveal buttons, the
 * editor dialog's name/description/body fields and tool chips, its Edit/Preview
 * tabs, its Save button) — no synthetic bridge poke, since the pane's own
 * mutations all round-trip through the real `SubagentsBridge` the component
 * itself calls. This is a read-only DOM-driving layer over `SubagentsPane.tsx`
 * exactly as it ships (W4 adds NO `data-*` attribute to that component beyond
 * what W3 already stamped) — field identification for the name/description
 * inputs (which carry no `aria-label`/`id`) is done structurally, by walking
 * to the `.settings-field` whose own `.settings-field-label` text matches.
 */
export interface SubagentsPaneDom {
  /** Whether `.subagents-pane` is currently mounted (Settings open with the "subagents" pane selected). */
  mounted(): boolean;
  /** Every row across all three groups, in DOM order. */
  rows(): SubagentsPaneRowState[];
  /** Whether a row with this exact name is currently rendered at all (the post-delete "did it disappear" commit signal). */
  rowExists(name: string): boolean;
  /** A real `.click()` on the header's "Create subagent" button. */
  clickCreateButton(): void;
  /** A real `.click()` on the named row's Edit (pencil) button; `false` if no such row/button is rendered (a built-in/plugin row has none). */
  clickRowEdit(name: string): boolean;
  /** A real `.click()` on the named row's trash icon (opens the inline "Delete "<name>"?" confirm row); `false` if no such row/button is rendered. */
  clickRowDelete(name: string): boolean;
  /** Whether the named row's inline delete-confirm row is currently rendered. */
  confirmDeleteVisible(name: string): boolean;
  /** A real `.click()` on the named row's confirm-row "Delete" button; `false` if the confirm row isn't rendered. */
  clickRowConfirmDelete(name: string): boolean;
  /** Direct children of `.subagents-pane` that are a `.skills-problem-strip`. */
  problemCount(): number;
  /** Whether the editor dialog (`.subagents-editor-dialog`) is currently in the DOM. */
  editorOpen(): boolean;
  /** "create" | "edit", read off the dialog's own `aria-label`; `null` while unmounted. */
  editorMode(): "create" | "edit" | null;
  /** "edit" | "preview", read off the tab with `aria-selected="true"`; `null` while unmounted. */
  editorTab(): "edit" | "preview" | null;
  /** A real `.click()` on the "Edit" tab button; `false` while unmounted. */
  clickEditTab(): boolean;
  /** A real `.click()` on the "Preview" tab button; `false` while unmounted. */
  clickPreviewTab(): boolean;
  /** Current live values of the Name/Description/Model/Body fields + the selected tool chips; `null` while unmounted. */
  fieldValues(): { name: string; description: string; tools: string[]; body: string; model: string } | null;
  /** Native-setter + dispatched `input` event on the Name field (design §5 W4's `setNativeInputValue` discipline); `false` while unmounted. */
  setName(value: string): boolean;
  setDescription(value: string): boolean;
  setBody(value: string): boolean;
  setModel(value: string): boolean;
  /** Clicks tool chip checkboxes until the selected set reads EXACTLY `tools` (order-insensitive); `false` while unmounted. */
  setTools(tools: readonly string[]): boolean;
  /** Whether the preview tab's own `data-subagents-preview-loading` reads `"true"`. */
  previewLoading(): boolean;
  /** The rendered `<pre>` system-prompt text, or `null` (no result yet / not on the preview tab / editor closed). */
  previewPromptText(): string | null;
  /** The rendered "Effective tools: ..." caption line, or `null`. */
  previewToolsLine(): string | null;
  /** Whether the Save button is currently enabled (present + not `disabled`). */
  canSave(): boolean;
  /** A real `.click()` on the Save button; `false` if disabled or the dialog isn't open. */
  clickSave(): boolean;
  /** A real `.click()` on the Cancel button; a no-op if the dialog isn't open. */
  clickCancel(): void;
  /** The refusal message text (first text node of `.settings-env-warning`, excluding the issues list), or `null`. */
  errorText(): string | null;
  /** Every `<li>` of the `.subagents-issue-list`, in order. */
  issues(): string[];
}


/**
 * `profilePaneState()`'s shape (design/slice-P7.22-cut.md §4 W4): a live DOM
 * read of the mounted `ProfilePane.tsx` — a DEDICATED probe route, `GET
 * /state`/`settingsState()`/`mcpPaneState()`/`skillsPaneState()`/
 * `subagentsPaneState()` stay byte-untouched (§4 custody: dedicated route
 * family). Same "no mirrored state" discipline as the Subagents pane probe
 * above: an unmounted pane (Settings closed, or a different pane selected)
 * reads as the empty defaults below, not an error — likewise the cold first
 * paint (the `.profile-pane` root is mounted but `ProfileBody` has not
 * rendered yet) reads as `mounted:true` with every other field at its empty
 * default, exactly like an unmounted pane.
 *
 * S5 REPLACES THE OLD "just poll past it" ADVICE THAT STOOD HERE.
 * The pre-187 text told a caller that the "Loading profile…" line was a
 * moment to wait out, and its own polling loop was the only thing that could
 * tell "still loading" from "genuinely empty". That advice is what let a
 * sixteen-second first paint (defect 2) look like normal operation
 * to every tool in this file. The pane now stamps `data-profile-phase` on its
 * root, and this probe reads it as `phase` below: `skeleton` IS "still
 * loading", `ready` with empty values IS "genuinely empty", and no polling
 * heuristic has to guess between them. `tiles`/`insights`/`topTools` are read straight off the rendered
 * tile captions/values, insight label/value rows, and top-tools row names
 * (`ProfilePane.tsx`'s own `buildProfileTiles`/`ActivityInsights`/
 * `topToolRows` output, byte-parity with the on-screen strip — this probe
 * cannot drift from what a user actually sees) rather than re-deriving them
 * from a mirrored `ProfileStatsView`. `heatmapNonEmptyCells` counts rendered
 * `.profile-heatmap-cell` nodes whose own intensity-bucket class is NOT
 * `profile-heatmap-bucket-0` — bucket 0 is reserved for both zero-token real
 * days AND every grid-alignment padding cell (`buildHeatmapCells`), so this
 * is exactly "how many days in the 12-month window actually have tokens",
 * with no need to separately filter padding. `telemetryEnabled`/
 * `killSwitchActive` are read off the toggle switch's own `aria-checked`/
 * `disabled` attributes (`TelemetryToggleBlock`) — the switch is rendered in
 * every branch that carries a non-null view (i.e. every branch but
 * `io-error`), so `disabled` is a faithful `killSwitchActive` reading
 * whenever it exists at all. `emptyStateHero`/`frozenBanner` are read off
 * `.profile-empty-hero[data-profile-branch="hero"]` / `.profile-banner`
 * respectively (`computeProfileBranch`'s own DOM markers, byte-parity with
 * the branch a real render picked).
 *
 * addendum (the period filter + full models list this probe
 * originally shipped without, design/slice-P7.22-cut.md's own §S7 follow-on):
 * `period`/`periods` cover `PeriodControl`; `coverageNotice`/`models`/
 * `modelsTotalCount`/`modelsExpanded` cover the honesty note and the full,
 * expandable Models list; `tools` adds per-row call counts the pre-172
 * `topTools` (name-only, kept byte-untouched below) never carried.
 * `PROFILE_PERIODS` is imported straight from `ProfilePane.tsx` — the SAME
 * array `PeriodControl`'s own `.map()` renders from, so button DOM POSITION
 * (not a `data-*` attribute the component doesn't stamp) is what maps a
 * rendered button back to a `ProfilePeriod` value, same "slot index" posture
 * `ShortcutsPaneDom`'s `slotIndex` addressing uses.
 */
export interface ProfilePaneTileState {
  label: string;
  value: string;
}
export interface ProfilePaneInsightsState {
  /** "Tokens in period" row, compact-formatted (e.g. "1.1bn") — the value the period switch's own DoD is anchored: distinct from `tokens` anywhere else in this file, this one is re-sliced by the currently selected period, never the lifetime total the tiles row carries. */
  tokensInPeriod: string;
  totalSessions: number;
  totalRuns: number;
  toolCalls: number;
  subagentRuns: number;
  mostUsedModel: string;
}
/** One `.profile-top-row` under the Tools column: name + parsed "N calls" count (the pre-existing `topTools` below is name-only). */
export interface ProfilePaneToolState {
  name: string;
  count: number;
}
/** One `.profile-model-row` under the (possibly collapsed) Models list. `tokens` is the rendered compact string (e.g. "1.1bn"), same "read the on-screen text, never re-derive" posture as `ProfilePaneTileState.value`. */
export interface ProfilePaneModelRow {
  model: string;
  tokens: string;
}
export interface ProfilePaneState {
  /** Whether `.profile-pane` is currently mounted at all (Settings open with the "profile" pane selected) — see the class doc above re: the loading moment. */
  mounted: boolean;
  tiles: ProfilePaneTileState[];
  insights: ProfilePaneInsightsState;
  /** Name-only reading, kept byte-untouched since before — see `tools` below for the counted version. */
  topTools: string[];
  tools: ProfilePaneToolState[];
  heatmapNonEmptyCells: number;
  telemetryEnabled: boolean;
  killSwitchActive: boolean;
  truncated: boolean;
  /** True only for the `hero` branch (no-data + disabled) — `io-error` reads as `false` here (a distinct, refusal-carrying branch this probe does not conflate with the empty-history hero). */
  emptyStateHero: boolean;
  /** True only for the `banner` branch (data present + disabled — "Telemetry is off — stats are frozen"). */
  frozenBanner: boolean;
  /** `ProfileBody`'s own local `period` state, read off which `.ak-seg__item` currently reads `aria-pressed="true"`. Defaults to `"all"` (the component's own initial `useState` value) whenever the control isn't rendered at all — unmounted, still loading, or the hero/io-error branch (`PeriodControl` only renders past those). */
  period: ProfilePeriod;
  /** The static `PROFILE_PERIODS` catalog, always all four entries regardless of mount/branch — same "always the static catalog" posture as start-screen's `availableEngines`. */
  periods: { period: ProfilePeriod; label: string }[];
  /** `.profile-coverage-notice`'s rendered text, or `null` when it isn't rendered (scan never truncated, or the selected period's start is already within the covered range). */
  coverageNotice: string | null;
  /** Currently rendered `.profile-model-row`s (the collapsed 8-row slice, or the full list once expanded) — see `modelsTotalCount`/`modelsExpanded` for the collapse state itself. */
  models: ProfilePaneModelRow[];
  /** Total row count backing the "Show all (N)" expander, independent of how many rows are currently rendered — equals `models.length` whenever the expander itself isn't rendered (<= `PROFILE_MODELS_COLLAPSED_ROWS` rows total, nothing to collapse). */
  modelsTotalCount: number;
  modelsExpanded: boolean;
  /** `data-profile-phase` off the pane root (S5) — `"unknown"` when the pane isn't mounted or carries no such attribute (a build predating the S4 wire contract). */
  phase: ProfilePaneRenderPhase;
  /** Whether the pane root carries `data-profile-catchup` — an automatic backlog pass is running underneath a `ready` phase (the numbers on screen are real, more history is still arriving). */
  catchingUp: boolean;
  /** `data-profile-backlog` — sink files the last pass left unread, or `null` when the pane publishes no counter at all (unmounted, or nothing on screen: the `skeleton` phase and the io-error branch both render without a view). `0` is a real reading: a pass that left nothing behind. */
  backlogRemaining: number | null;
  /** `data-profile-pending-exact` — cross-file sessions whose exact activity pass has not converged, `null` on the same "no view" readings as `backlogRemaining`. The pane is finished only when BOTH counters are `0`: the catch-up chain continues while either is non-zero. */
  pendingExactSessions: number | null;
  /** Whether `.profile-refining-note` is rendered — the RENDER fact behind `pendingExactSessions > 0` (`Longest task` is flagged as an estimate). Kept beside the counter, not replaced by it: one is the number, the other is whether the pane actually says so. */
  activityRefining: boolean;
  /** Whether the toolbar's Refresh button is present AND clickable (not held by an in-flight pass). A `false` reading is exactly what makes `profileRefresh()`'s `busy` refusal honest. */
  refreshEnabled: boolean;
  /** Whether the footer's cache-rebuild row is rendered with its primary action clickable. */
  rebuildAvailable: boolean;
  /** Whether the rebuild row's two-step gesture is currently armed (the "Rebuild now" / "Cancel" pair is showing instead of "Rebuild the stats cache"). */
  rebuildArmed: boolean;
  /**
   * `.profile-stale-note`'s rendered text, or `null` when no coverage
   * collapse stands. The pane raises it when an `{ok:true}` pass came back
   * with an EMPTY aggregate while admitting it was truncated — the newest
   * sink file could not be read, or is over the per-file limit — and the
   * numbers on screen were therefore kept from the previous pass rather than
   * replaced by zeros. Without this field the guard is invisible from
   * outside: `tiles` look identical either way, and the pane's other two
   * notes (`coverageNotice`, `updateError`) are different elements that stay
   * `null` through a collapse. The text itself distinguishes the three
   * readings (`retrying` / `stopped` / `permanent`) the pane may be in.
   */
  coverageCollapseNote: string | null;
  /** `.profile-update-error`'s rendered text, or `null` when no update has failed. This is the ONLY way to see plan D-4's honesty guarantee from outside — a failed update renders its message OVER the previously loaded numbers instead of wiping them, so `tiles` alone cannot tell a successful read from a stale one under a standing error. */
  updateError: string | null;
}

/** `data-profile-phase`'s four values (imported straight from `profile-loader.ts` — the producer of the attribute, so the vocabulary cannot drift), plus the reading for "no such attribute in the DOM at all". */
export type ProfilePaneRenderPhase = ProfilePhase | "unknown";

/** The empty-defaults reading (design §4 W4) — same "valid empty defaults, not an error" posture as `blankSubagentsEditorState`. `periods` is the one field that stays the real static catalog even unmounted (see the interface doc above). */
function blankProfilePaneState(): ProfilePaneState {
  return {
    mounted: false,
    tiles: [],
    insights: { tokensInPeriod: "", totalSessions: 0, totalRuns: 0, toolCalls: 0, subagentRuns: 0, mostUsedModel: "" },
    topTools: [],
    tools: [],
    heatmapNonEmptyCells: 0,
    telemetryEnabled: false,
    killSwitchActive: false,
    truncated: false,
    emptyStateHero: false,
    frozenBanner: false,
    period: "all",
    periods: PROFILE_PERIODS,
    coverageNotice: null,
    models: [],
    modelsTotalCount: 0,
    modelsExpanded: false,
    phase: "unknown",
    catchingUp: false,
    backlogRemaining: null,
    pendingExactSessions: null,
    activityRefining: false,
    refreshEnabled: false,
    rebuildAvailable: false,
    rebuildArmed: false,
    coverageCollapseNote: null,
    updateError: null,
  };
}

/**
 * `profileRefresh()`'s ok-shape: `changed` is a real before/after
 * diff of the rendered tiles/branch/insight-rows/models/notice signature —
 * `false` is a normal, honest reading (a genuinely fast re-fetch that
 * returned identical data, e.g. no new telemetry recorded since the last
 * read), not a failure.
 *
 * S5 — WHY THE CLICK ALONE IS NO LONGER PROOF. Before S4 the Refresh
 * button was always enabled, so a `.click()` that returned `true` had
 * necessarily delivered. S4 holds the button (`disabled={busy}`) for the
 * length of every pass, INCLUDING the automatic catch-up chain that runs
 * while the phase still reads `ready` — and a disabled button swallows a
 * `.click()` without a trace. A route that reported `ok:true` off the click
 * would therefore certify a gesture that never happened, the same false-`ok`
 * class as the `HTTP 200` response. So this route now refuses `busy` on a held
 * button, requires the busy window to actually OPEN after the click
 * (`did_not_start`), and waits for it to close again including the catch-up
 * flag (`did_not_settle`) — a wait that stops at `refreshing → ready` while
 * `data-profile-catchup` is still set would be the same lie one step later.
 */
export type ProfilePaneRefreshResult = { ok: true; changed: boolean } | { ok: false; reason: string };

/** One horizontal `getBoundingClientRect` slice, in CSS pixels, rounded to 2 decimals (sub-hundredth noise from fractional layout carries no information and only makes two readings of an unchanged layout differ). */
export interface SettingsLayoutRect {
  left: number;
  right: number;
  width: number;
}

/**
 * `settingsLayoutState()`'s shape (S5, §S5) —
 * the probe defect 1 never had. The scrollbar's position was invisible to
 * every existing route because no route measured geometry at all: the bug
 * (`max-width` and `overflow-y` on the SAME element, so the scroll port is
 * the 46rem column and the bar is drawn at its edge rather than the window's)
 * is a pure layout fact with no state, no text and no attribute behind it.
 *
 * `scrollbarGap` is the single number that states it: `container.right -
 * pane.right`, i.e. how much dead space sits to the right of the scroll port
 * inside the settings content column. Pre-fix it is the full width of the
 * content area minus 46rem (measured ~540 px on the owner's window); post-fix
 * it is 0 — the scroll port spans the container and only its INNER wrapper
 * (`content`) keeps the 46rem cap. `header` is read alongside because
 * `.settings-content-header` carries its own `max-width: 46rem` OUTSIDE the
 * scroll port: the pane title is pinned above the scroll port by decision
 * so the probe asserts that its column stays aligned with the
 * content column instead of drifting apart from it.
 *
 * Every field reads `null` while the Settings dialog is closed — a valid
 * empty reading, not an error, same posture as every pane probe above.
 */
export interface SettingsLayoutState {
  /** Whether `.settings-pane` is in the DOM at all (Settings open with some pane selected). */
  mounted: boolean;
  /** Which pane is rendered, off `.settings-pane`'s own `id="settings-pane-<id>"`. */
  activePane: string | null;
  windowInnerWidth: number;
  windowInnerHeight: number;
  /** `.settings-content` — the column that holds the header and the scroll port; the reference edge `scrollbarGap` is measured against. */
  container: SettingsLayoutRect | null;
  /** `.settings-pane` — the scroll port. `scrollable` is the only thing that makes a gap reading meaningful: with no overflow there is no bar to be in the wrong place. */
  pane: (SettingsLayoutRect & { scrollHeight: number; clientHeight: number; scrollable: boolean }) | null;
  /** `.settings-pane-content` — the width-capped wrapper the fix introduces; `null` on a build that predates it, which is itself the finding. */
  content: SettingsLayoutRect | null;
  /** `.settings-content-header` — pinned outside the scroll port. */
  header: SettingsLayoutRect | null;
  /** `container.right - pane.right`: dead space to the right of the scroll port, i.e. how far the scrollbar sits from where it belongs. `null` when either rect is missing. */
  scrollbarGap: number | null;
}

/**
 * `dockLayoutState()`'s shape: a live DOM-measured reading of
 * the right-side dock — the squash defect's core numbers (conversation
 * width, dock width/mode) have no store counterpart, exactly the
 * settings-geometry probe's rationale (S5). `conversationWidth` is
 * `.session-conversation`'s rendered width; `tabs[].id/kind/title/active`
 * mirror the dock store's tab set (read through the store — the strip DOM
 * and the store are one render apart, and the smoke needs the committed
 * list, not a mid-render one); width/mode are the store's own
 * clamped/mode values cross-checked against the panel's rendered
 * `data-dock-mode`. An unmounted dock (no tabs) reads as `mounted:false`
 * with empty tabs — a valid reading, not an error.
 */
export interface DockLayoutState {
  mounted: boolean;
  mode: "column" | "drawer" | null;
  width: number | null;
  /** `.session-conversation`'s live width — the number the whole fix exists to protect. */
  conversationWidth: number | null;
  tabs: { id: string; kind: string; title: string; active: boolean }[];
  /** Stage 2 (§3): the pinned split tab id, else null. */
  split: string | null;
}

/**
 * DOM accessor DI for the dock probe/driver, same
 * injectable-for-tests discipline as `SettingsLayoutDom`. The click drivers
 * fire REAL `.click()`s on the tab strip's own `[data-tab-id]` buttons and
 * their `.dock-tab-close` children — the exact nodes the operator touches.
 */
export interface DockDom {
  panelMode(): string | null;
  panelWidth(): number | null;
  conversationWidth(): number | null;
  tabButton(id: string): { disabled: boolean } | null;
  clickTab(id: string): boolean;
  clickTabClose(id: string): boolean;
  clickTabSplit(id: string): boolean;
}

function realDockDom(): DockDom {
  return {
    panelMode: () => document.querySelector<HTMLElement>(".dock-panel")?.getAttribute("data-dock-mode") ?? null,
    panelWidth: () => {
      const el = document.querySelector<HTMLElement>(".dock-panel");
      return el ? Math.round(el.getBoundingClientRect().width) : null;
    },
    conversationWidth: () => {
      const el = document.querySelector<HTMLElement>(".session-conversation");
      return el ? Math.round(el.getBoundingClientRect().width) : null;
    },
    tabButton: (id: string) => {
      const el = document.querySelector<HTMLButtonElement>(`.dock-tab[data-tab-id="${CSS.escape(id)}"] > .dock-tab-select`);
      return el ? { disabled: el.disabled } : null;
    },
    clickTab: (id: string) => {
      const el = document.querySelector<HTMLButtonElement>(`.dock-tab[data-tab-id="${CSS.escape(id)}"] > .dock-tab-select`);
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    clickTabClose: (id: string) => {
      const el = document.querySelector<HTMLButtonElement>(`.dock-tab[data-tab-id="${CSS.escape(id)}"] .dock-tab-close`);
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    clickTabSplit: (id: string) => {
      const el = document.querySelector<HTMLButtonElement>(`.dock-tab[data-tab-id="${CSS.escape(id)}"] [data-split-for="${CSS.escape(id)}"]`);
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
  };
}

/** DOM accessor DI for the settings-geometry probe (S5), same injectable-for-tests discipline as `ProfilePaneDom` — the real one is the only implementation that touches `getBoundingClientRect`. */
export interface SettingsLayoutDom {
  activePane(): string | null;
  windowInnerWidth(): number;
  windowInnerHeight(): number;
  containerRect(): SettingsLayoutRect | null;
  paneRect(): (SettingsLayoutRect & { scrollHeight: number; clientHeight: number }) | null;
  contentRect(): SettingsLayoutRect | null;
  headerRect(): SettingsLayoutRect | null;
}

/**
 * DOM accessor DI for the Profile pane probe/driver (design §4 W4), same
 * injectable-for-tests discipline as `SubagentsPaneDom`. `clickTelemetryToggle`
 * fires a REAL `.click()` on the SAME switch a user would touch — the toggle
 * round-trips through the real `ProfileBridge.setTelemetry` the component
 * itself calls (main IPC + atomic user-config write), not a synthetic bridge
 * poke.
 */
export interface ProfilePaneDom {
  /** Whether `.profile-pane` is currently mounted (Settings open with the "profile" pane selected). */
  mounted(): boolean;
  /** `data-profile-branch` off `.profile-empty-hero`, or `null` when that element isn't rendered (banner/normal branch, or still loading). */
  branch(): string | null;
  /** Whether `.profile-banner` ("stats are frozen") is currently rendered. */
  bannerVisible(): boolean;
  /** Whether the `.profile-truncated-note` is currently rendered. */
  truncatedVisible(): boolean;
  /** Every `.profile-tile`, in ref order (Lifetime tokens / Peak tokens / Longest task / Current streak / Longest streak); empty outside the banner/normal branches. */
  tiles(): ProfilePaneTileState[];
  /** Every `.profile-insight-row`, in ref order; empty outside the banner/normal branches. */
  insightRows(): { label: string; value: string }[];
  /** The "Top tools" column's row names, in rendered (count-desc) order. */
  topToolNames(): string[];
  /** Count of rendered heatmap cells whose intensity bucket is non-zero (see class doc). */
  heatmapNonEmptyCellCount(): number;
  /** The telemetry toggle switch's live `aria-checked`/`disabled` reading, or `null` if the switch isn't rendered at all (the `io-error` branch, or still loading). */
  telemetrySwitch(): { checked: boolean; disabled: boolean } | null;
  /** A real `.click()` on the toggle switch; `false` if it isn't rendered. */
  clickTelemetryToggle(): boolean;
  /** Every `.ak-seg__item`, in rendered DOM order (the SAME order `PeriodControl`'s own `PROFILE_PERIODS.map()` renders, so position `i` always corresponds to `PROFILE_PERIODS[i]`); empty outside the banner/normal branches, same posture as `tiles()`/`insightRows()`. */
  periodButtons(): { label: string; active: boolean }[];
  /** A real `.click()` on the `.ak-seg__item` at DOM position `index`; `false` if the control isn't rendered or `index` is out of range. */
  clickPeriodButtonAt(index: number): boolean;
  /** `.profile-coverage-notice`'s rendered text, or `null` when it isn't rendered. */
  coverageNoticeText(): string | null;
  /** Every currently rendered `.profile-model-row`, in DOM order (tokens-desc, as rendered — the collapsed 8-row slice or the full list, whichever `ToolsAndModelsColumn` is currently showing). */
  modelRows(): { model: string; tokens: string }[];
  /** The `.profile-show-all-models` expander button's own text ("Show all (N)" / "Show less"), or `null` when it isn't rendered (<= `PROFILE_MODELS_COLLAPSED_ROWS` total rows, nothing to collapse). */
  modelsExpandButtonText(): string | null;
  /** A real `.click()` on the models expander button; `false` if it isn't rendered. */
  clickModelsExpand(): boolean;
  /** Every `.profile-top-row` under the tools `<ul>` (the FIRST `.profile-top-list`, same scoping `topToolNames()` uses), name + parsed "N calls" count, in rendered (count-desc) order. */
  toolRows(): { name: string; count: number }[];
  /** A real `.click()` on the toolbar's `.profile-refresh-button`; `false` if the pane isn't mounted (the button renders unconditionally once mounted, in every branch — `ProfilePane`'s own toolbar sits ABOVE the loading/hero/banner/normal split). NOTE (S5): a `true` here means the click was DELIVERED to the element, never that the element acted on it — a `disabled` button swallows it silently, which is why `refreshButton()` below exists and every caller reads it first. */
  clickRefresh(): boolean;
  /** `data-profile-phase` off the `.profile-pane` root, or `null` when the pane isn't mounted / the attribute is absent (S4 wire contract). */
  phase(): string | null;
  /** Whether the pane root carries `data-profile-catchup` (present only while an automatic backlog pass runs). */
  catchingUp(): boolean;
  /** The Refresh button's live presence + `disabled` reading, or `null` when the button isn't in the DOM at all. Distinct from `clickRefresh()` on purpose: this is the ONLY way to tell "the click will be acted on" from "the click will be swallowed". */
  refreshButton(): { disabled: boolean } | null;
  /** `.profile-truncated-note`'s rendered text, or `null` when it isn't rendered. Part of the rendered signature `profileRefresh` diffs; it is NOT a counter source — see `backlogAttr()`. */
  truncatedNoteText(): string | null;
  /** Raw `data-profile-backlog` off the pane root (sink files the last pass left unread), or `null` when the attribute is absent — no view is on screen yet. */
  backlogAttr(): string | null;
  /** Raw `data-profile-pending-exact` off the pane root (cross-file sessions whose exact activity pass has not converged), or `null` when the attribute is absent. */
  pendingExactAttr(): string | null;
  /** Whether `.profile-refining-note` is rendered (`pendingExactSessions > 0`). */
  refiningNoteVisible(): boolean;
  /** `.profile-stale-note`'s rendered text — the coverage-collapse banner — or `null` when it isn't rendered. */
  collapseNoteText(): string | null;
  /** `.profile-update-error`'s rendered text, or `null` when it isn't rendered. */
  updateErrorText(): string | null;
  /** The footer rebuild row's reading — `armed` is the two-step gesture's state (`data-profile-rebuild-armed`), `disabled` the current primary action's own `disabled`; `null` when the row isn't rendered at all. */
  rebuildRow(): { armed: boolean; disabled: boolean } | null;
  /** A real `.click()` on the row's arming button ("Rebuild the stats cache"); `false` if the row is missing or already armed. */
  clickRebuild(): boolean;
  /** A real `.click()` on `.profile-rebuild-confirm` ("Rebuild now"); `false` unless the row is rendered and armed. */
  clickRebuildConfirm(): boolean;
  /** A real `.click()` on the armed row's Cancel button; `false` unless the row is rendered and armed. Used to leave no armed residue behind a refused rebuild. */
  clickRebuildCancel(): boolean;
}

/**
 * One row of the Vision pane's recognizer-connection `<select>` (
 * slice E2c) — a DOM read, byte-parity with what `visionConnectionOptions()`
 * (`vision-pane-model.ts`) rendered. `label` is the `<option>`'s own rendered
 * text, which is the DECORATED string `VisionPane.tsx` prints for a
 * non-selectable row (`${label} — OAuth`), never the underlying option's raw
 * label — same "byte-parity with what is on screen" posture as every other
 * probe in this file. `proxyWarning` reads `data-proxy-warning` (a
 * `VisionPane.tsx` addition for this probe): the component itself only ever
 * prints the SELECTED option's own warning prose as a separate hint below the
 * select, never per-option, so this is the one way a caller can see which
 * OTHER options carry one before picking them.
 */
export interface VisionPaneConnectionOption {
  id: string;
  label: string;
  selectable: boolean;
  proxyWarning: string | null;
}

/**
 * Real DOM state of the Vision settings panel (slice E2c) — a DOM
 * probe, same "no mirrored state" discipline as the Profile pane probe above:
 * an unmounted pane (Settings closed, or a different pane selected) reads as
 * the empty defaults, not an error.
 */
export interface VisionPaneState {
  /** Whether `.vision-pane` is currently mounted (Settings open with the "vision" pane selected). */
  mounted: boolean;
  /** Whether the Vision badge reports an enabled fallback. */
  enabled: boolean;
  /** `.vision-pane-current-pair`'s rendered text ("<label> · <modelId>"), or `null` when the badge reads "Off" (the component renders no pair span at all in that branch). */
  currentPairText: string | null;
  connectionOptions: VisionPaneConnectionOption[];
  /** The `<select>`'s own live value — `""` for the unselected placeholder, the same sentinel `visionSubmitDisabled` treats as "nothing chosen". */
  selectedConnectionId: string;
  /** The model `<input>`'s own live value. */
  modelValue: string;
  /** `<datalist>` suggestion ids, in rendered order — each `<option>`'s VALUE (what a pick actually submits), not its display label. */
  modelHints: string[];
  saveDisabled: boolean;
  probeDisabled: boolean;
  /** `null` when the fallback is off (neither "Turn off" nor "Really turn off?" is rendered at all) — the control reads as ABSENT, not merely "not disabled". Reflects whichever of the two buttons the two-step gesture currently shows. */
  turnOffDisabled: boolean | null;
  /** `.vision-pane-error`'s rendered text, or `null` when it isn't rendered. */
  errorText: string | null;
  /** `.vision-pane-probe-result`'s rendered text (either branch), or `null` when no probe result is showing. */
  probeResultText: string | null;
  /** `null` whenever `probeResultText` is `null`; otherwise whether the result rendered as `.settings-notice-ok` (success) rather than `.settings-notice` (failure). */
  probeResultOk: boolean | null;
}

/**
 * DOM accessor DI for the Vision pane probe/driver (slice E2c), same
 * injectable-for-tests discipline as `ProfilePaneDom` — the real one is the
 * only implementation that touches `document`.
 */
export interface VisionPaneDom {
  mounted(): boolean;
  enabled(): boolean;
  currentPairText(): string | null;
  connectionOptions(): VisionPaneConnectionOption[];
  selectedConnectionId(): string;
  /** A real `<select>` value-pick + `change` event (`setNativeSelectValue`). `false` when the select is missing/disabled, `connectionId` names no option, or that option is itself disabled (an OAuth connection — a real user cannot pick a disabled `<option>` through the native control either). */
  selectConnection(connectionId: string): boolean;
  modelValue(): string;
  /** A real `<input>` value-set + `input` event (`setNativeInputValue`); `false` when the field is missing/disabled. */
  setModel(modelId: string): boolean;
  /** `<datalist>` suggestion ids, in rendered order. */
  modelHints(): string[];
  saveButton(): { disabled: boolean } | null;
  /** A real `.click()` on the Save button; `false` only if it isn't rendered (always rendered once mounted). Same "delivered, not necessarily acted on" posture as `ProfilePaneDom.clickRefresh` — a disabled button swallows it silently, which is why callers check `saveButton()` first. */
  clickSave(): boolean;
  probeButton(): { disabled: boolean } | null;
  /** A real `.click()` on the Probe button; same delivered-not-acted-on posture as `clickSave`. */
  clickProbe(): boolean;
  /** The unarmed "Turn off" button — present only while the fallback is on AND the two-step confirm has not been armed yet. */
  turnOffButton(): { disabled: boolean } | null;
  /** A real `.click()` on the unarmed "Turn off" button (arms the two-step gesture — a local `useState` flip, no IPC); `false` only if it isn't rendered. */
  clickTurnOff(): boolean;
  /** The armed "Really turn off?" button — present only once the gesture above has been armed. */
  turnOffConfirmButton(): { disabled: boolean } | null;
  /** A real `.click()` on the armed "Really turn off?" button (the real `recognizerSet` round trip); `false` only if it isn't rendered. */
  clickTurnOffConfirm(): boolean;
  errorText(): string | null;
  probeResultText(): { ok: boolean; text: string } | null;
}

/**
 * `shortcutsPaneState()`'s row shape (design/slice-P7.24-cut.md §4 W4): a live
 * DOM read of one `KeyboardShortcutsPane.tsx` row, byte-parity with what a
 * user sees — `bindings` is each rendered badge's chord text (already run
 * through `formatBinding`, never a raw serialized chord string), `overridden`
 * mirrors the presence of the row's own Reset button, `unassigned` the
 * "Unassigned" pill, and `recording` whether this row currently owns the
 * active recording chip (suppressed while `!editable`, exactly one row at
 * a time — `KeyboardShortcutsPane`'s own `recording` state).
 */
export interface ShortcutsPaneRowState {
  action: string;
  name: string;
  description: string;
  editable: boolean;
  bindings: string[];
  overridden: boolean;
  unassigned: boolean;
  recording: boolean;
}

export interface ShortcutsPaneState {
  /** Whether `.shortcuts-pane` is currently mounted (Settings open with the "shortcuts" pane selected). */
  mounted: boolean;
  /** Live value of the search input, or `""` while unmounted. */
  query: string;
  rows: ShortcutsPaneRowState[];
  /** The active recording chip's inline refusal text ("Use ⌘/Ctrl + key" / "Reserved shortcut" / `Already used by "..."`), or `null` when no chip is showing an error (not recording, or recording with no refusal yet). */
  errorText: string | null;
}

/** The empty-defaults reading (design §4 W4) — same "valid empty defaults, not an error" posture as `blankProfilePaneState`. */
function blankShortcutsPaneState(): ShortcutsPaneState {
  return { mounted: false, query: "", rows: [], errorText: null };
}

/**
 * DOM accessor DI for the Keyboard shortcuts pane probe/driver (design §4
 * W4), same injectable-for-tests discipline as `ProfilePaneDom`. Slot indices
 * address badges by their rendered POSITION within a row (`.shortcuts-badge`,
 * in DOM order) — the SAME index `applyRecord`/`removeBinding`
 * (`KeyboardShortcutsPane.tsx`) key off, whether the badge showing at that
 * position is a normal chord or the live recording chip (which shares the
 * base `.shortcuts-badge` class but carries none of the edit/remove buttons,
 * so a click on either at a recording slot faithfully returns `false`).
 */
export interface ShortcutsPaneDom {
  mounted(): boolean;
  query(): string;
  rows(): ShortcutsPaneRowState[];
  /** The recording chip's inline text, or `null` if not currently recording. */
  recordingChipText(): string | null;
  /** A real `.click()` on the row's "+ Add" button (append a new slot); `false` if absent/disabled/row unknown. */
  clickAdd(action: string): boolean;
  /** A real `.click()` on the pencil at `slotIndex`; `false` if that badge isn't a normal (non-recording) chord badge. */
  clickEditSlot(action: string, slotIndex: number): boolean;
  /** A real `.click()` on the "×" at `slotIndex`; `false` if that badge isn't a normal (non-recording) chord badge. */
  clickRemoveSlot(action: string, slotIndex: number): boolean;
  /** A real `.click()` on the row's Reset button; `false` if absent (not overridden, or row unknown/non-editable). */
  clickReset(action: string): boolean;
}

/**
 * `slashMenuState`'s ok-shape (design/slice-P7.23-cut.md §7 W4): a live read
 * of the composer's `/`-triggered menu (Composer.tsx/SlashMenu.tsx), same "no
 * mirrored state" discipline as the other popover probes above — `open:
 * false` (with `items: []`) is a normal reading (no trigger active, or the
 * trigger closed/dismissed/zero-matched), NOT an error; `ok: false` is
 * reserved for the one structural refusal shared with `modelPillState`/
 * `ctxPopoverState` (`tab_not_active` — the composer only ever mounts inside
 * the active tab's `ActiveTabBody`). `draft` is read straight off the live
 * textarea value (doubling as the insert-assert — a selected skill row
 * replaces the slash token with `$name `, directly observable here with no
 * separate "last inserted text" field). `query` is recomputed via the SAME
 * pure `slashQueryAt` Composer.tsx itself calls every render — reusing it
 * here cannot drift from what the component derives, since both read the
 * identical (text, caret) pair off the same live textarea. `items`/
 * `selectedIndex` are read off the RENDERED `.slash-menu-row` nodes (never
 * re-filtered independently), so this probe can never disagree with what's
 * on screen; a row's `highlighted` flag is "does this row's name contain at
 * least one `<b>` match span" (`SlashMenu.tsx`'s own `renderHighlightedName`).
 */
export interface SlashMenuItemState {
  name: string;
  section: "commands" | "skills";
  sourceLabel?: string;
  disabled: boolean;
  highlighted: boolean;
}

export interface SlashMenuState {
  ok: true;
  open: boolean;
  query: string;
  selectedIndex: number;
  draft: string;
  items: SlashMenuItemState[];
}

/**
 * §3.7 (part B): read-only projection of the ModeMenu popover.
 * `open:false` (with `rows:[]`) is a normal reading — the chip is closed.
 * `rows` reads the RENDERED `.mode-menu-item` nodes in DOM order; each row's
 * `checked` mirrors its `aria-checked` (the five modes are `menuitemradio`,
 * the Orchestrate toggle a `menuitemcheckbox` — both carry `aria-checked`).
 * Same structural `tab_not_active` refusal as `slashMenuState`.
 */
export interface ModeMenuRowState {
  name: string;
  checked: boolean;
}

export interface ModeMenuState {
  ok: true;
  open: boolean;
  chipLabel: string;
  rows: ModeMenuRowState[];
}

/** §3.9 (part B): read-only RolePickerDialog projection. */
export interface RolePickerState {
  ok: true;
  mounted: boolean;
  selectedPreset: string | null;
  saveDisabled: boolean;
}

/**
 * DOM accessor DI for the RolePickerDialog probe/drivers (§3.9
 * part B), same discipline as `ModeMenuDom`.
 */
export interface RolePickerDom {
  dialog(): HTMLElement | null;
  selectedPreset(): string | null;
  saveDisabled(): boolean;
  clickPreset(presetId: string): boolean;
  clickSave(): boolean;
  clickSkip(): boolean;
}

function realRolePickerDom(): RolePickerDom {
  const doc = (): Document | null => (typeof document === "undefined" ? null : document);
  const dialog = (): HTMLElement | null => doc()?.querySelector<HTMLElement>(".role-picker-dialog") ?? null;
  return {
    dialog,
    selectedPreset: () =>
      dialog()?.querySelector<HTMLElement>(".role-picker-preset-chip-active")?.getAttribute("data-testid") ?? null,
    saveDisabled: () => dialog()?.querySelector<HTMLButtonElement>("[data-testid=\"role-picker-save\"]")?.disabled ?? true,
    clickPreset: (presetId: string) => {
      const chip = dialog()?.querySelector<HTMLButtonElement>(`[data-testid="role-preset-${presetId}"]`);
      if (!chip) {
        return false;
      }
      chip.click();
      return true;
    },
    clickSave: () => {
      const save = dialog()?.querySelector<HTMLButtonElement>("[data-testid=\"role-picker-save\"]");
      if (!save) {
        return false;
      }
      save.click();
      return true;
    },
    clickSkip: () => {
      const skip = dialog()?.querySelector<HTMLButtonElement>("[data-testid=\"role-picker-skip\"]");
      if (!skip) {
        return false;
      }
      skip.click();
      return true;
    },
  };
}

/**
 * DOM accessor DI for the ModeMenu probe/drivers (§3.7 part B),
 * same injectable-for-tests discipline as `ComposerSlashDom` — the node-env
 * vitest passes a fake and never touches `document`. The click drivers run
 * REAL `.click()` calls on the rendered nodes so the popover's open/close and
 * the row's handler go through React exactly as a user's click does.
 */
export interface ModeMenuDom {
  chip(): HTMLButtonElement | null;
  popover(): HTMLElement | null;
  rows(): ModeMenuRowState[];
  /** Real click on the mode chip — opens/closes the popover. */
  clickChip(): boolean;
  /**
   * Real click on the rendered row with this name (`.mode-menu-item-name`
   * text). Returns false when the popover or the row is absent.
   */
  clickRow(name: string): boolean;
}

function realModeMenuDom(): ModeMenuDom {
  // The node-env vitest has no `document`; the closures below are only ever
  // CALLED in a browser, but the DI default itself is evaluated eagerly at
  // createAutomationFacade call time in tests too — so guard the accessor,
  // not the call sites (same net posture as realComposerSlashDom: probing an
  // absent DOM reads as "nothing mounted").
  const doc = (): Document | null => (typeof document === "undefined" ? null : document);
  const rowButton = (name: string): HTMLButtonElement | null => {
    for (const item of Array.from(doc()?.querySelectorAll<HTMLButtonElement>(".mode-menu-popover .mode-menu-item") ?? [])) {
      if (item.querySelector(".mode-menu-item-name")?.textContent?.trim() === name) {
        return item;
      }
    }
    return null;
  };
  return {
    chip: () => doc()?.querySelector<HTMLButtonElement>(".mode-chip") ?? null,
    popover: () => doc()?.querySelector<HTMLElement>(".mode-menu-popover") ?? null,
    rows: () =>
      Array.from(doc()?.querySelectorAll<HTMLButtonElement>(".mode-menu-popover .mode-menu-item") ?? []).map((item) => ({
        name: item.querySelector(".mode-menu-item-name")?.textContent?.trim() ?? "",
        checked: item.getAttribute("aria-checked") === "true",
      })),
    clickChip: () => {
      const chip = doc()?.querySelector<HTMLButtonElement>(".mode-chip") ?? null;
      if (chip === null) {
        return false;
      }
      chip.click();
      return true;
    },
    clickRow: (name: string) => {
      const row = rowButton(name);
      if (row === null) {
        return false;
      }
      row.click();
      return true;
    },
  };
}

/**
 * DOM accessor DI for the slash-menu probe/driver (design §7 W4), same
 * injectable-for-tests discipline as `ModelPillDom`/`CtxPopoverDom`.
 * `textarea()` is also the DRIVE surface `composerType`/`composerKey` act on
 * directly (a real native-setter value assignment / a real dispatched
 * `KeyboardEvent`, not a synthetic store poke — the menu's open/selection
 * state is local Composer `useState` with no store action to call instead).
 */
export interface ComposerSlashDom {
  /** The active tab's composer `<textarea>`, or `null` before `ActiveTabBody` mounts. */
  textarea(): HTMLTextAreaElement | null;
  /** Whether `.slash-menu` is currently in the DOM. */
  menuMounted(): boolean;
  /**
   * Every rendered `.slash-menu-row`, each carrying the index baked into its
   * `slash-menu-option-<n>` id (`SlashMenu.tsx`'s own per-row index — the
   * SAME index `aria-activedescendant`/`slashSelIndex` reference), in DOM
   * order. `section` is derived from DOM POSITION relative to the (at most
   * one) `.slash-menu-section` header — every row before it is `"commands"`,
   * every row at/after it is `"skills"` (`SlashMenu.tsx`'s own render order:
   * commands first, unconditionally, then the header, then skill rows).
   */
  rows(): Array<{
    index: number;
    name: string;
    section: "commands" | "skills";
    sourceLabel: string | null;
    disabled: boolean;
    selected: boolean;
    highlighted: boolean;
  }>;
}

/**
 * `lspPanelState`'s ok-shape (design/slice-P7.25-cut.md §3 W3): a live DOM
 * read of the mounted `LspPanel.tsx`, same "no mirrored state" discipline as
 * `TodoPanelState` — `open: false` (with `counts: null, servers: []`) is a
 * normal reading (the panel isn't toggled open for this tab), NOT an error;
 * `ok: false` is reserved for the one structural refusal shared with
 * `todoPanelState`/`modelPillState` (`tab_not_active` — `LspPanel` only ever
 * renders for the active tab, App.tsx). `counts` rides the SAME
 * `.lsp-panel-summary` text `formatLspSummary` renders (W2 polish); `servers`
 * is read straight off each `.lsp-server-row`'s own name/state class, so this
 * probe cannot drift from what a user actually sees.
 */
export interface LspPanelState {
  ok: true;
  open: boolean;
  counts: string | null;
  servers: Array<{ name: string; state: string }>;
}

/**
 * DOM accessor DI for the LSP-panel probe/driver (design §3 W3), same
 * injectable-for-tests discipline as `TodoPanelDom`. `panel()` returns `null`
 * when `<aside class="lsp-panel">` isn't in the DOM at all (closed) — the
 * facade turns that into the valid-empty `LspPanelState` reading, never an
 * error. `toggle()` opens Extensions → LSP → Details through the same
 * controls a user would press, or clicks the panel's own close button.
 * Each menu click is flushed before querying the next control.
 */
export interface LspPanelDom {
  panel(): { counts: string | null; servers: Array<{ name: string; state: string }> } | null;
  toggle(): void;
}

/**
 * `hooksPanelState`'s ok-shape (design/slice-P7.25-cut.md §3 W3): a live DOM
 * read of the mounted `HooksPanel.tsx`, same "no mirrored state" discipline
 * as `LspPanelState` above — `open: false` (with `configError: null, groups:
 * []`) is a normal reading, NOT an error; `ok: false` is reserved for the
 * same `tab_not_active` structural refusal. `groups` is read straight off
 * each `.hooks-group`'s own title/count text (`HooksPanel.tsx`'s
 * `groupHooksByEvent`/`EVENT_LABELS`, whose event labels are byte-identical to
 * the `HookEvent` values), so `event` here is a real `HookEvent` string, not
 * a re-derived guess.
 */
export interface HooksPanelState {
  ok: true;
  open: boolean;
  configError: string | null;
  groups: Array<{ event: string; count: number }>;
}

/**
 * DOM accessor DI for the Hooks-panel probe/driver (design §3 W3), same
 * injectable-for-tests discipline as `LspPanelDom`. `panel()` returns `null`
 * when `<aside class="hooks-panel">` isn't in the DOM at all (closed).
 * Since the header toggle button was removed, `toggle()` drives the
 * Extensions menu's `hooks-details` action (close via the panel's own
 * `aria-label="Close hooks"` button, open via `.session-extensions-trigger` +
 * Hooks category + Details) — same shape as the LSP driver above.
 */
export interface HooksPanelDom {
  panel(): { configError: string | null; groups: Array<{ event: string; count: number }> } | null;
  toggle(): void;
}

/**
 * `checkpointPanelState`'s ok-shape (design slice-P7.26-R2-ratification.md §1
 * W3; rework): a live STORE read of the tab's `checkpoints`
 * slice — same "no mirrored state" discipline as
 * `LspPanelState`/`HooksPanelState`. The TimelinePanel DOM panel is gone
 * (4742: rewind moved into the transcript tick rail's popover), so this
 * probe no longer opens/clicks anything: it asks the host for a fresh list
 * (`checkpoint_list_request` over the tab's real send port — the SAME
 * message the rail's refresh effect sends) and waits for the resulting
 * `checkpoint_list` to replace the store's array (a NEW array identity
 * arrives even when the content is unchanged — the store replaces
 * wholesale). The items keep the EXACT shape the old panel's DOM rows
 * yielded (`{id,label,reason,age}`, newest-first, reason as the same
 * human text, age via the same formatAge), so the automation wire contract
 * (`GET /tabs/:id/checkpoints`) is byte-identical and `rewind-ui-smoke.mjs`
 * needs no edits. `ok: false` stays reserved for the one structural refusal
 * (`tab_not_active`).
 */
export interface CheckpointTimelineRow {
  /**
   * The checkpoint's own stable id (W3-FIX), the ONLY reliable row identity —
   * every Write-triggered checkpoint's `label` is `deriveCheckpointLabel`'s
   * first-64-chars-of-prompt truncation (core), so two rows commonly COLLIDE
   * on an identical label; a caller diffing "which checkpoint is new" (e.g. a
   * live smoke, post-rewind) must key on `id`, never `label`.
   */
  id: string;
  label: string;
  age: string;
  reason: string;
}

export interface CheckpointPanelState {
  ok: true;
  visible: boolean;
  items: CheckpointTimelineRow[];
}

/**
 * `rewindState`'s ok-shape (design §1 W3, `ok`/`reason` added W3-FIX): a
 * reference-copy read of the tab's own `lastRewindResult` (store.ts), minus
 * the ephemeral `requestId` (correlation-only, consumed by `checkpointRewind`
 * below — never a caller-facing field), plus the deterministic
 * transcript-truncation proof — the count of rendered `[data-block-id]`
 * transcript blocks (MessageList.tsx), the same DOM the transcript itself
 * renders, so this can never drift from what a user actually sees shrink
 * after a conversation-restoring rewind (ratification §1's TRANSCRIPT-SCOPED
 * clear + `session_history` rehydrate). `lastResult` is `null` before any
 * `rewind_result` has landed this session (store.ts's own initial value).
 * `ok`/`reason` mirror the HOST's real outcome verbatim (W3-FIX: codex #1 —
 * a `GET` must reflect the last rewind's TRUE disposition, e.g. a busy-reject,
 * not just "this probe read successfully").
 */
export interface RewindLastResult {
  ok: boolean;
  reason: string | null;
  conversationRestored: boolean;
  restoredPaths: number | null;
  safetyId: string | null;
}

export interface RewindStateResult {
  ok: true;
  lastResult: RewindLastResult | null;
  transcriptBlockCount: number;
}

/**
 * `checkpointRewind`'s settled-outcome shape (design §1 W3-FIX, codex #1): the
 * top-level `ok`/`reason` mirror the HOST's real disposition for the EXACT
 * `rewind_request` this call dispatched (correlated by `requestId` — see the
 * facade method below), never the "did this probe read succeed" `ok:true`
 * `RewindStateResult` carries. A rejected rewind (e.g. busy — "a turn is
 * running") settles with `ok:false` here, not a false `ok:true`.
 */
export interface CheckpointRewindResult {
  ok: boolean;
  reason: string | null;
  lastResult: RewindLastResult | null;
  transcriptBlockCount: number;
}

/**
 * DOM accessor DI for `rewindState`'s transcript-block count (design §1 W3):
 * counts rendered `[data-block-id]` nodes (MessageList.tsx `:398`) inside the
 * tab's own `data-tab-id`-tagged `.message-list` container, same exact-tabId
 * match discipline as `realTranscriptDom`/`realTodoPanelDom` above.
 * Deliberately its own tiny interface rather than extending `TranscriptDom`
 * (whose `ScrollContainer` return type exposes only scroll geometry, not
 * queryable DOM children) — same "one dedicated DI per probe" discipline as
 * the panel DOM accessors above.
 */
export interface TranscriptBlockDom {
  count(tabId: string): number;
}

/**
 * One `ConnectionTile` row as `settingsProviderPaneState` reads it (
 * W12): every field is read straight off the tile's own rendered DOM tokens
 * (name/model text, the `connection-tile-status-<tone>` class, `aria-pressed`,
 * the menu-popover/confirm-view's mere presence) — same "cannot drift from
 * what a user actually sees" discipline as `realLspPanelDom`'s state-class
 * reads above, never a re-derived guess of `ConnectionTile`'s own props.
 */
export interface ProviderConnectionRowView {
  connectionId: string;
  providerName: string;
  displayName: string;
  model: string;
  statusText: string;
  statusTone: string;
  selected: boolean;
  menuOpen: boolean;
  confirmingDelete: boolean;
}

/**
 * The live DOM read backing `ProviderDrawerView` below (W12): `stage`
 * mirrors `ConnectionDrawerFields`' own `createdConnectionId === null` split
 * (design §"Add/Edit flow" sequencing) — `"template"` before a connection
 * exists yet, `"credential"` once metadata is minted and the credential
 * section has activated. `embedded` distinguishes the WelcomeScreen first-run
 * embed (no dialog chrome, no close affordance) from the Settings grid's
 * `ConnectionDrawer` wrapper.
 */
export interface ProviderDrawerDomState {
  embedded: boolean;
  stage: "template" | "credential";
  providerId: string;
  templateLocked: boolean;
  label: string;
  model: string;
  transport: string;
  transportOptions: string[];
  baseUrlVisible: boolean;
  baseUrl: string;
  /** "Max output tokens" — the raw field text, `""` when left at the provider default. */
  maxOutputTokens: string;
  /** slice 3 — the click-to-fill preset chips under that field, in render order, each with whether it currently reads as active. Exactly one is active at a time ("Custom" when the field holds a value no chip spells). */
  maxOutputTokensPresets: { label: string; selected: boolean }[];
  authKind: "api_key" | "oauth";
  /** Whether the credential input currently holds a non-empty typed value — never the value itself (custody: a plaintext-in-progress credential never crosses this dev-only channel either). */
  apiKeyEntered: boolean;
  credentialStatusText: string | null;
  oauthPending: boolean;
  primaryButtonLabel: string | null;
  primaryButtonEnabled: boolean;
  saveKeyEnabled: boolean;
  oauthSignInUnavailable?: boolean;
  clearKeyEnabled: boolean;
}

/**
 * DOM accessor DI for the provider connections grid + drawer probe/driver
 * (W12), same injectable-for-tests discipline as `SettingsDom`.
 * `rows()`/`drawer()` return the empty/`null` reading when their respective
 * root (`.connection-grid` / `.connection-drawer-body`) isn't in the DOM —
 * the facade turns that into the valid "not mounted"/"closed" state, never an
 * error (same "no mirrored state" posture as every other pane probe). Every
 * click method fires a real `.click()` on the exact node a user would press,
 * returning `false` for a no-op (control absent or disabled) rather than
 * throwing — mirrors `SettingsDom`'s own click-method discipline.
 */
export interface ProviderPaneDom {
  gridMounted(): boolean;
  envOverrideVisible(): boolean;
  rows(): ProviderConnectionRowView[];
  clickAddTile(): boolean;
  clickTileSelect(connectionId: string): boolean;
  clickMenuTrigger(connectionId: string): boolean;
  /** Clicks the tile's Nth open-menu item — 0=Edit, 1=Replace key/Sign in-out, 2=Check, 3=Delete (`ConnectionTile.tsx`'s own render order, stable regardless of the Replace-key label's auth-kind-dependent text). */
  clickMenuItem(connectionId: string, index: number): boolean;
  /** Clicks the tile menu's inline delete-confirm popover's own "Delete" button. */
  clickConfirmDelete(connectionId: string): boolean;
  drawer(): ProviderDrawerDomState | null;
  setDrawerProvider(value: string): boolean;
  setDrawerLabel(value: string): boolean;
  setDrawerModel(value: string): boolean;
  openDrawerModels?(): boolean;
  addDrawerModel?(value: string): boolean;
  commitDrawerManualModel?(): boolean;
  chooseDrawerModel?(value: string): boolean;
  finishDrawerModels?(): boolean;
  setDrawerTransport(value: string): boolean;
  setDrawerBaseUrl(value: string): boolean;
  setDrawerMaxOutputTokens(value: string): boolean;
  /** slice 3: clicks a "Max output tokens" preset chip BY LABEL ("Default"/"8192"/"16384"/"32768"/"Custom") — the chip's own click path, not a typed value, so a driver can prove the chip writes what it says. `false` when no chip carries that label. */
  clickDrawerMaxOutputPreset(label: string): boolean;
  setDrawerApiKey(value: string): boolean;
  /** Clicks the drawer's own top-level action button — "Create connection"/"Save" pre-creation, the single unified "Save" post-creation (folded "Save changes"+"Save key" into one). */
  clickDrawerPrimary(): boolean;
  /** clicks the unified post-creation "Save" (metadata + a typed key together) — the old separate "Save key" no longer exists; for a keyed catalog provider the key is now folded into "Create" or this "Save". Returns `false` pre-creation. */
  clickDrawerSaveKey(): boolean;
  /** Clicks the credential section's danger action (API key "Clear key" OR OAuth "Sign out"). */
  clickDrawerClearKey(): boolean;
  /** X, then the footer "Done" button, else `false` (the WelcomeScreen embed has neither). */
  clickDrawerClose(): boolean;
}

/** The tile menu's four actions (`ConnectionTile.tsx`'s own render order — see `ProviderPaneDom.clickMenuItem`'s doc comment). */
export type ProviderMenuAction = "edit" | "replace_key" | "check" | "delete";

/**
 * `settingsProviderPaneState`'s drawer reading (W12): `open: false`
 * (every other field `null`/empty/`false`) is the closed reading; `open:
 * true` mirrors `ProviderDrawerDomState` verbatim (see that interface's own
 * doc comment for field semantics) — this is deliberately the SAME shape
 * plus the `open` discriminant, not a re-derived summary of it.
 */
export interface ProviderDrawerView {
  open: boolean;
  embedded: boolean;
  stage: "template" | "credential" | null;
  providerId: string | null;
  templateLocked: boolean;
  label: string | null;
  model: string | null;
  transport: string | null;
  transportOptions: string[];
  baseUrlVisible: boolean;
  baseUrl: string | null;
  maxOutputTokens: string | null;
  maxOutputTokensPresets: { label: string; selected: boolean }[];
  authKind: "api_key" | "oauth" | null;
  apiKeyEntered: boolean;
  credentialStatusText: string | null;
  oauthPending: boolean;
  primaryButtonLabel: string | null;
  primaryButtonEnabled: boolean;
  saveKeyEnabled: boolean;
  clearKeyEnabled: boolean;
}

/**
 * `settingsProviderPaneState`'s ok-shape (W12): unlike every tab-
 * scoped probe above, the provider pane is NOT tab-scoped (Settings/Welcome
 * are shell-level), so there is no `tab_not_active` structural refusal here —
 * `mounted: false` (grid not rendered) and `drawer.open: false` (drawer not
 * rendered) are both ordinary readings, never an error, same "no mirrored
 * state" posture as every other pane probe in this file.
 */
export interface ProviderPaneState {
  mounted: boolean;
  envOverrideVisible: boolean;
  rows: ProviderConnectionRowView[];
  drawer: ProviderDrawerView;
}

/**
 * `focusState()`'s shape (W12-smoke): a generic, dev-only read of
 * `document.activeElement` — no pane owns this (unlike every probe above), so
 * it carries no "mounted"/"not applicable" refusal, only `present: false` when
 * focus sits on `<body>` or nothing focusable exists yet. Exists because no
 * existing probe surfaces which element is focused, which a live a11y smoke
 * (initial focus on mount, focus-trap/return, roving tabindex) needs to
 * assert against the REAL DOM rather than re-deriving it from local component
 * state that could drift from what a keyboard/SR user actually lands on.
 */
export interface FocusState {
  present: boolean;
  tagName: string | null;
  role: string | null;
  ariaLabel: string | null;
  className: string | null;
  disabled: boolean;
}

/**
 * One profile row of `codexPaneState()` (W4-F0, findings S1-1 probe (a)):
 * every field is a live read of the row's OWN rendered nodes
 * (`CodexEnginePane.tsx`'s `CodexProfileRow`), byte-parity with what a user
 * sees — `statusHeadline`/`statusTone` come off the `.settings-secret-status`
 * span and its `-<tone>` class suffix, `quotaLines` are the rendered
 * `.codex-profile-quota-line` strings (already derived from live
 * `windowDurationMins` by `codexQuotaLines`), `buttons` are the row's action
 * buttons with their rendered labels/disabled state. CUSTODY (cut §4.4): the
 * account e-mail is deliberately NOT carried — only `emailRendered` (presence)
 * crosses this channel, so a smoke run's HTTP log can never capture the
 * owner's address.
 */
export interface CodexPaneRowState {
  label: string;
  statusHeadline: string;
  statusTone: string;
  statusDetail: string;
  emailRendered: boolean;
  quotaLines: string[];
  buttons: { label: string; disabled: boolean }[];
  signingIn: boolean;
}

/**
 * The binary/manifest block of `codexPaneState()` (W4-F0, DoD probe (a)):
 * `binaryPath`/`sourceLabel` are parsed off the pane's own `<code>{path}</code>
 * ({source})` description line; `supportedRange`/`recommended`/`manifestSource`
 * off the "Supported range: … Recommended: …" line (each `null` while the
 * corresponding line isn't rendered). `installButton` is the ONE
 * `.ak-btn--primary` of the binary action row (the "Install Codex X" /
 * "Update to X" button — `null` when the binary is already usable and no such
 * button renders); `riskToggleVisible` mirrors the "Use anyway" button's
 * presence (rendered only for `update_required`, cut §7.4).
 */
export interface CodexPaneBinaryState {
  statusHeadline: string;
  statusTone: string;
  statusDetail: string;
  binaryPath: string | null;
  sourceLabel: string | null;
  supportedRange: string | null;
  recommended: string | null;
  manifestSource: string | null;
  installButton: { label: string; disabled: boolean } | null;
  riskToggleVisible: boolean;
  actions: { label: string; disabled: boolean }[];
}

/**
 * `codexPaneState()`'s shape (W4-F0, findings S1-1 probe (a)): a live DOM
 * read of the Settings Codex pane (`CodexEnginePane.tsx`), same "no mirrored
 * state" discipline as the MCP/Skills pane probes above. An unmounted pane
 * (Settings closed, or a different pane selected) reads as
 * `mounted: false` with the other fields at their empty defaults, not an
 * error. `notices` carries every rendered `.settings-notice` alert text of
 * the pane (install failures, refusals, the untested-version warning) so an
 * offline-degradation smoke (W4-S2) can assert the honest failure copy.
 */
export interface CodexPaneState {
  mounted: boolean;
  binary: CodexPaneBinaryState | null;
  rows: CodexPaneRowState[];
  notices: string[];
  /**
   * (D-S4-6): present iff the binary/manifest block's doctor report
   * carries a structured `trustRefusal` — absent (not present-with-null)
   * otherwise. `binaryPath`/`reason` are read off the "Trust this
   * binary…" button's OWN `data-trust-binary-path`/`data-trust-reason`
   * attributes, never parsed out of rendered copy. `buttonVisible` is the
   * `offsetParent !== null` convention `TryAgainButtonDom` already uses.
   */
  trust?: { binaryPath: string; reason: string; buttonVisible: boolean; staleConsent: boolean };
}

/**
 * DOM accessor DI for the Codex pane probe/driver (W4-F0), same
 * injectable-for-tests discipline as `McpPaneDom`/`SkillsPaneDom`. The click
 * methods fire REAL `.click()` calls on the pane's own buttons — the exact
 * nodes a user's click hits, so `codexPaneInstall`/`codexPaneRecheckAll`/
 * `codexPaneRefreshManifest` run the SAME controller calls
 * (`bridge.install`/`recheck`/`manifestRefresh`) the buttons' own onClick
 * handlers make (one product path, never a re-implementation).
 */
export interface CodexPaneDom {
  mounted(): boolean;
  binary(): CodexPaneBinaryState;
  rows(): CodexPaneRowState[];
  notices(): string[];
  /** Binary action-row button lookup by EXACT rendered label; `null` = not rendered. */
  actionButton(label: string): { disabled: boolean } | null;
  /** A real `.click()` on the binary action-row button with EXACTLY this label; `false` when absent. */
  clickAction(label: string): boolean;
  /** The binary action row's one `.ak-btn--primary` (Install/Update), or `null`. */
  installButton(): { label: string; disabled: boolean } | null;
  clickInstall(): boolean;
  /** A real `.click()` on the accounts block's "Import a Codex session…" button; `false` when absent. */
  clickImportSession(): boolean;
  /**
   * (D-S4-6): the "Trust this binary…" button's structured facts
   * off its `data-trust-binary-path`/`data-trust-reason` attributes, or
   * `null` when the button isn't rendered (no trust refusal).
   */
  trust(): { binaryPath: string; reason: string; buttonVisible: boolean; staleConsent: boolean } | null;
}

/**
 * `binaryTrustDialogState()`'s shape (CUT-S4.md §3.8): a live DOM
 * read of `BinaryTrustDialog.tsx`'s own `<dialog>`. `open: false` (dialog not
 * mounted) reads every other field at its empty default, same "valid
 * reading, not an error" posture as `CodexPaneState.mounted`. `binaryPath`/
 * `reason` are read off the dialog's OWN `data-trust-binary-path`/
 * `data-trust-reason` attributes — never parsed out of the rendered copy
 * paragraphs (D-S4-6's "no string-matching" carried into automation).
 */
export interface BinaryTrustDialogState {
  open: boolean;
  binaryPath?: string;
  reason?: string;
  visible: boolean;
  /** fix wave (D-S4-17): read off the dialog's own `data-trust-stale-consent` attribute when open. */
  staleConsent?: boolean;
}

/**
 * DOM accessor DI for the binary-trust dialog probe/driver, same
 * injectable-for-tests discipline as `CodexPaneDom`. The click methods fire
 * REAL `.click()` calls on the dialog's own Accept/Cancel buttons.
 */
export interface BinaryTrustDialogDom {
  state(): BinaryTrustDialogState;
  clickAccept(): boolean;
  clickDecline(): boolean;
}

/**
 * `trustedBinariesState()`'s row shape (D-S4-7): `path` off the
 * row's own `data-trusted-binary-path` attribute (never parsed out of the
 * rendered `<code>` text); `visible` is the `offsetParent !== null`
 * convention (`TryAgainButtonDom`/`CodexPaneDom.trust` precedent).
 */
export interface TrustedBinariesState {
  rows: Array<{ path: string; visible: boolean }>;
}

/**
 * DOM accessor DI for the Trusted-binaries Settings-section probe/driver
 * same injectable-for-tests discipline as `CodexPaneDom`.
 * `mounted()` reads the section's OWN `.trusted-binaries-section` root, not
 * merely `#settings-pane-permissions` presence — the pane can be open on a
 * DIFFERENT pane while this section is unmounted.
 */
export interface TrustedBinariesSectionDom {
  mounted(): boolean;
  rows(): Array<{ path: string; visible: boolean }>;
  clickRevoke(path: string): boolean;
}

/** One selectable row of the codex account-profile chip's rendered popover (W4-F0 probe (b)) — read off the REAL `.model-pill-item` button (label text, `disabled` attribute, `aria-checked`). */
export interface CodexProfileChipOptionState {
  label: string;
  disabled: boolean;
  current: boolean;
}

/**
 * `codexProfileChipState()`'s shape (W4-F0, findings S1-1 probe (b)): a live
 * DOM read of the StartScreen's codex account-profile chip
 * (`StartScreen.tsx`, cut §3.3/W3-F) plus the tabs-store draft's raw
 * `codexProfileId` (same draft-scoped read discipline as
 * `startScreenState().model`). `chipVisible: false` (empty defaults) is a
 * normal reading — a core draft, no registered profiles, or NO draft at all
 * (the started-session case: the chip unmounts with the start screen, which
 * is exactly the read-only-after-start observability the S1b gate asserts —
 * `draftActive:false`, `chipVisible:false`, and the pick driver refusing).
 * `options` populate only while the popover is open (CtxPopoverState
 * precedent) — they are read off the RENDERED rows, never re-derived from the
 * profile registry. `addAccountLast` is true iff the popover's LAST button is
 * the "Add account…" row (the F-S dropdown-order gate, cut §3.3).
 */
export interface CodexProfileChipState {
  ok: true;
  chipVisible: boolean;
  label: string | null;
  menuOpen: boolean;
  options: CodexProfileChipOptionState[];
  addAccountLast: boolean;
  draftActive: boolean;
  draftCodexProfileId: string | null;
}

/**
 * DOM accessor DI for the codex profile chip probe/driver (W4-F0), same
 * injectable-for-tests discipline as `ModelPillDom` (whose CSS vocabulary the
 * chip reuses — `.start-codex-profile` wraps a `.model-pill-chip` +
 * `.model-pill-popover`). `clickOptionAt` fires a real `.click()` on the Nth
 * rendered option row — a no-op on a `disabled` row, exactly like a real user
 * click, so a live smoke can prove the product's own signed_out gate rather
 * than a facade guard standing in front of it.
 */
export interface CodexProfileChipDom {
  mounted(): boolean;
  label(): string;
  menuOpen(): boolean;
  options(): CodexProfileChipOptionState[];
  addAccountLast(): boolean;
  clickChip(): void;
  /** Real `.click()` on the Nth `.model-pill-item` row; `false` when out of range. */
  clickOptionAt(index: number): boolean;
}

/**
 * Raw rendered facts of one `.codex-rollout-row` as the DOM accessor reads
 * them — renderer-internal ONLY. `cwd`/`preview` are the row's raw
 * session-content text (owner-authored, richer than an e-mail); they exist
 * solely as the redaction input for `CodexImportRolloutRowState` below and
 * NEVER appear on `CodexImportState`/the HTTP channel (W4-F0c finding A
 * custody norm: session-content plane never crosses the channel raw —
 * loopback+Bearer+dev-only does not exempt it, the channel is deliberately
 * logged by smokes). `fileName` is the row's `data-file-name` (finding B).
 */
export interface CodexImportRolloutRowDomFacts {
  fileName: string | null;
  timestamp: string;
  size: string;
  cwd: string | null;
  preview: string | null;
  selected: boolean;
}

/**
 * One rollout row of `codexImportState()` (W4-F0c finding A shape redaction)
 * — the session-content fields cross the channel REDACTED: `cwdRendered` is
 * presence-only (probe (a) `emailRendered` precedent), `preview` rides as
 * the rendered text's length plus the first 12 hex chars of its SHA-256 —
 * 48 bits is collision-safe for measurement discrimination (S4 asserts the
 * digest of a rollout it planted itself) and useless for content recovery
 * from an opportunistically-read log. `timestamp`/`size` stay raw (the
 * component's own deterministic `formatRolloutTimestamp`/`formatRolloutSize`
 * output — product-generated, not user text); `fileName` is the row's
 * machine-generated identity (`data-file-name`, finding B — rows no longer
 * need index-only addressing).
 */
export interface CodexImportRolloutRowState {
  fileName: string;
  timestamp: string;
  size: string;
  cwdRendered: boolean;
  preview: { rendered: boolean; length: number; sha256_12: string | null };
  selected: boolean;
}

/**
 * `codexImportState()`'s shape (W4-F0, findings S1-1 probe (c)): a live DOM
 * read of the "Import a Codex session" dialog
 * (`CodexRolloutImportDialog.tsx`, cut §8.8). A closed dialog reads as
 * `open: false` with empty defaults, not an error. `listLoading`/
 * `previewLoading` are classified off the component's own rendered
 * placeholder literals ("Loading sessions…"/"Loading preview…") — byte-parity
 * with the on-screen strings, no store-side counterpart exists. `notices`
 * carries every `.settings-notice` alert inside the dialog (list errors,
 * preview-stage failures, warnings, the import-refusal reason — including
 * `invalid_model`'s "Pick a model for the new session first."), so a smoke
 * asserts the exact honest copy a user reads. `importDisabled` mirrors the
 * Import button's own rendered `disabled` (the `importDisabled()` predicate's
 * committed result, never re-derived here). `rollouts` rows are custody-
 * redacted (see `CodexImportRolloutRowState`); `rolloutsFor`/`previewFor`
 * surface the dialog's own provenance stamps (`data-rollouts-for`/
 * `data-preview-for`, W4-F0c finding B) — WHOSE reply the rendered list/
 * preview belongs to, `null` while loading (no committed result).
 */
export interface CodexImportState {
  paneMounted: boolean;
  open: boolean;
  profileId: string | null;
  profileOptions: { id: string; label: string }[];
  listLoading: boolean;
  listEmptyText: string | null;
  rollouts: CodexImportRolloutRowState[];
  rolloutsFor: string | null;
  previewLoading: boolean;
  previewFor: string | null;
  statsLines: string[];
  notices: string[];
  modelValue: string | null;
  modelOptions: { id: string; name: string }[];
  importDisabled: boolean;
  importing: boolean;
}

/**
 * DOM accessor DI for the rollout-import dialog probe/driver (W4-F0), same
 * injectable-for-tests discipline as `CodexPaneDom` above. `setProfile`/
 * `setModel` drive the dialog's REAL `<select>`s via the same
 * `setNativeSelectValue` discipline as the provider drawer's selects;
 * `clickRolloutAt` fires a real `.click()` on a row's own radio input (the
 * exact node `selectRollout` listens on). `listLoadingVisible`/`listSettled`
 * and their preview twins classify the component's own rendered placeholder/
 * loaded/error branches; `rolloutsFor`/`previewFor` read the dialog's
 * provenance stamps (W4-F0c finding B), so the drivers settle on IDENTITY
 * (the stamp names the awaited profile/file), not on timing — a settled DOM
 * still showing the PREVIOUS selection's reply can never satisfy the wait.
 */
export interface CodexImportDialogDom {
  open(): boolean;
  clickClose(): boolean;
  profileValue(): string;
  profileOptions(): { id: string; label: string }[];
  setProfile(id: string): boolean;
  /** Text of the list's placeholder (`.settings-mcp-empty` while loading, `.ak-empty--inline` when empty), `null` when rows/error/no list render. */
  listEmptyText(): string | null;
  listLoadingVisible(): boolean;
  /** True once the list block shows a real outcome: rows, the empty text, or an error notice — anything but absent/loading. */
  listSettled(): boolean;
  /** The list block's `data-rollouts-for` stamp — whose reply the rendered rows answer; `null` while loading (no committed result). */
  rolloutsFor(): string | null;
  rollouts(): CodexImportRolloutRowDomFacts[];
  clickRolloutAt(index: number): boolean;
  previewLoadingVisible(): boolean;
  /** True once the preview block shows a real outcome: the loaded stats section or an error notice. */
  previewSettled(): boolean;
  /** The preview block's `data-preview-for` stamp — whose file the rendered preview answers; `null` while loading. */
  previewFor(): string | null;
  statsLines(): string[];
  notices(): string[];
  modelValue(): string | null;
  modelOptions(): { id: string; name: string }[];
  setModel(id: string): boolean;
  importButton(): { label: string; disabled: boolean } | null;
  /** A real `.click()` on the "Import & open" button; `false` when absent or disabled. */
  clickImport(): boolean;
}

/** One sidebar project group as the DOM shows it (probe). */
export interface SidebarGroupDomFacts {
  /** Full workspace path — the heading's `title=`, which is the group's identity. */
  workspace: string;
  /** Displayed basename. */
  label: string;
  /** `aria-expanded` of the group chevron — false = whole group folded away. */
  expanded: boolean;
  /** Titles of the rows actually DRAWN, in DOM order. Rows past the cut are unmounted, so this is the truth on screen. */
  rowTitles: string[];
  /** The row-cut toggle (`.sidebar-group-more`), `null` when the group takes no cut. */
  more: { label: string; expanded: boolean } | null;
}

/**
 * Sidebar accessor. Reads the rendered list rather than any store:
 * the row cut is a RENDER decision, so a probe that consulted state instead of
 * the DOM could not tell a cut list from a full one.
 */
export interface SidebarDom {
  groups(): SidebarGroupDomFacts[];
  /** A real `.click()` on the group's cut toggle; `false` when that group draws none. */
  clickMore(workspace: string): boolean;
  filterQuery(): string;
  setFilter(query: string): boolean;
}

/* */
export interface AnycodeBridge {
  createTab(request: CreateTabRequest): Promise<CreateTabResult>;
  closeTab(tabId: string): Promise<CloseTabResult>;
  listSessions(limit?: number): Promise<SessionSummary[]>;
}

/**
 * one live reading of the composer's queue affordances
 * for a running turn — the facts the owner repro needed, addressable from a
 * smoke without a hand-driven app. `queueLength`/`paused`/`draining` come
 * straight off the live store (no mirror); `inputEnabled`/`placeholder`/`draft`
 * off the REAL textarea (the exact node a user types into); `enqueueWouldFire`
 * reuses Composer's own exported `shouldEnqueue` predicate — no re-derivation.
 */
export interface ComposerQueueState {
  ok: true;
  running: boolean;
  connection: ConnectionPhase;
  inputEnabled: boolean | null;
  placeholder: string | null;
  draft: string;
  enqueueWouldFire: boolean;
  queueLength: number;
  paused: boolean;
  draining: boolean;
}

/**
 * the Settings scope dropdown's read-only probe (`scopeState()`),
 * read off the trigger's `data-scope-value` (the selected id or "user") and the
 * count chip. Dedicated probe: `settingsState()` stays byte-untouched.
 */
export interface ScopeStateResult {
  selection: string | null;
  label: string | null;
  count: string | null;
}
export interface ScopeDom {
  state(): ScopeStateResult;
  /** A real `.click()` on the trigger, then — once the menu's commit lands — on the menu's user option; `false` when either node never appears. */
  pickUser(): Promise<boolean>;
  /** A real `.click()` on the trigger, then — once the menu's commit lands — on the option for `workspaceId`; `false` when no enabled option with that id is rendered (the menu is closed again before returning). */
  pickWorkspace(workspaceId: string): Promise<boolean>;
}
/** Shared drive for `realScopeDom`'s picks: click the trigger open (skipped when `aria-expanded` already says so — its own onClick toggles), wait out the menu's commit (a discrete user click flushes synchronously in the app shell, but a facade-fired `.click()` under test lands a macrotask later), then click the option `choose` selects. A zero-option first read re-opens the trigger ONCE — the menu can race closed under a concurrent pick, and reopening also resets a user-typed filter — and a choice not yet listed waits out one commit before the pick is judged refused (the bar refetches its folder list on every open, so an option can land a render after the menu). Every failure path closes the trigger again: a refused call never leaves the dropdown hanging open. */
async function clickScopeOption(choose: (options: HTMLElement[]) => HTMLElement | null): Promise<boolean> {
  const trigger = document.querySelector<HTMLButtonElement>("[data-scope-trigger]");
  if (!trigger) {
    return false;
  }
  const openMenu = async (): Promise<boolean> => {
    if (trigger.getAttribute("aria-expanded") !== "true") {
      trigger.click();
      if (!(await waitUntil(() => trigger.getAttribute("aria-expanded") === "true", SCOPE_SWITCH_COMMIT_DEADLINE_MS))) {
        return false;
      }
    }
    return true;
  };
  const closeMenu = async (): Promise<void> => {
    if (trigger.getAttribute("aria-expanded") === "true") {
      trigger.click();
      await waitUntil(() => trigger.getAttribute("aria-expanded") !== "true", SCOPE_SWITCH_COMMIT_DEADLINE_MS);
    }
  };
  const scopeOptions = () => Array.from(document.querySelectorAll<HTMLElement>("[data-scope-option]"));
  if (!(await openMenu())) {
    return false;
  }
  if (scopeOptions().length === 0) {
    await closeMenu();
    if (!(await openMenu()) || scopeOptions().length === 0) {
      await closeMenu();
      return false;
    }
  }
  let option = choose(scopeOptions());
  if (!option) {
    option = (await waitUntil(() => choose(scopeOptions()) !== null, SCOPE_SWITCH_COMMIT_DEADLINE_MS)) ? choose(scopeOptions()) : null;
  }
  if (!option) {
    await closeMenu();
    return false;
  }
  option.click();
  return true;
}
function realScopeDom(): ScopeDom {
  return {
    state() {
      const trigger = document.querySelector<HTMLElement>("[data-scope-trigger]");
      if (!trigger) return { selection: null, label: null, count: null };
      return {
        selection: trigger.getAttribute("data-scope-value"),
        label: trigger.textContent?.trim() || null,
        count: document.querySelector<HTMLElement>("[data-scope-count]")?.textContent?.trim() || null,
      };
    },
    pickUser: () =>
      clickScopeOption((options) => options.find((el) => el.getAttribute("data-scope-option") === "user") ?? null),
    pickWorkspace: (workspaceId: string) =>
      clickScopeOption((options) =>
        options.find((el) => el.getAttribute("data-scope-option") === workspaceId && el.getAttribute("aria-disabled") !== "true") ?? null,
      ),
  };
}

/** Frozen contract (design §3.2) that `window.__anycodeAutomation` exposes to the main-process HTTP server (S3). */
export interface AutomationFacade {
  snapshot(transcriptTail?: number): SnapshotJson;
  /**
   * live-smoke facade extension: `images`, when present, are already
   * read + base64-encoded by handlers.ts (main has no way to sniff/size them
   * against Composer's own rules — that validation is renderer-only, see
   * `createAutomationFacade`'s implementation). Reasons beyond the pre-image
   * set (`unknown_tab`/`not_ready`/`busy`): `image_too_many` (over
   * `COMPOSER_IMAGE_MAX_PER_MESSAGE`), `image_unsupported_type` (the sniffed
   * bytes aren't one of the four supported formats), `image_too_large` (over
   * `COMPOSER_IMAGE_MAX_BYTES`), and `images_unsupported` (W3-FIX's
   * existing `isSendBlockedByModelImages` gate — a blind model with no
   * configured recognizer fallback, same reason `tryAgain` already reports).
   */
  steerPrompt(tabId: string, text: string): { ok: true; requestId: string } | FacadeErr;
  sendPrompt(
    tabId: string,
    text: string,
    images?: readonly { data: string; sourcePath: string }[],
  ): { ok: true; requestId: string } | FacadeErr;
  // W8: the same click driver as `agentCardExpand` above — no facade
  // guard of its own beyond "does an offer exist" (`retry === null` is a
  // no-op click), everything else is the REAL `dispatchTryAgain` (App.tsx)
  // the button's own onClick calls, so a live smoke exercises the exact
  // send/queue/busy decision the product makes, not a re-derived guess of it.
  tryAgain(tabId: string): FacadeResult;
  // W8-FIX #2: a DOM-level probe/driver pair for the Try-again
  // button, distinct from `tryAgain` above — `tryAgain` calls
  // `dispatchTryAgain` directly (a facade shortcut that bypasses the
  // rendered button's own onClick wiring entirely), while
  // `tryAgainButtonClick` fires a REAL `.click()` on the button DOM node
  // itself, so a live smoke exercises the actual render + click-handler
  // wiring, not just the dispatch function in isolation.
  tryAgainButtonState(tabId: string, blockId: string): TryAgainButtonState | FacadeErr;
  tryAgainButtonClick(tabId: string, blockId: string): FacadeResult;
  // slice S4: a DOM-level probe/driver pair for the workflow
  // checklist's click-to-filter row, same "real click on the actual button"
  // posture as tryAgainButtonClick above — `WorkflowStepsBody`'s
  // `onSelectStep` is local component `useState` (`ToolCallCard`'s own
  // `selectedStepId`), not a store action, so there is no facade shortcut to
  // call directly the way `tryAgain` calls `dispatchTryAgain`.
  workflowStepsState(tabId: string, toolCallId: string): WorkflowStepsState | FacadeErr;
  workflowStepClick(tabId: string, toolCallId: string, stepId: string): Promise<FacadeResult>;
  // probe/driver pairs for the Workflow run map, the collapsed
  // tick strip, and the card disclosure's missing half. `workflowMapToggle`
  // is an idempotent BINARY (target `open`, no click when already there) — a
  // re-run smoke must not collapse a map it wanted open, the same posture as
  // ctxPopoverOpen. `agentCardCollapse` is the twin `agentCardExpand` froze
  // out: expand stays ensure-expanded (contract pinned by README/tests), so
  // automation could never reach the one state where ticks render.
  workflowMapState(tabId: string, toolCallId: string): WorkflowMapState | FacadeErr;
  workflowMapToggle(tabId: string, toolCallId: string, open: boolean): Promise<FacadeResult>;
  workflowTicksState(tabId: string, toolCallId: string): WorkflowTicksState | FacadeErr;
  agentCardCollapse(tabId: string, toolCallId: string): Promise<FacadeResult>;
  respondPermission(tabId: string, behavior: "allow" | "deny", requestId?: string): FacadeResult;
  setMode(tabId: string, mode: string): FacadeResult;
  /**
   * §3.7 (part B): the Orchestrate row's driver — sends
   * `set_orchestrate` (the exact wire message ModeMenu's row click sends via
   * Composer's handleToggleOrchestrate). The smoke asserts the UI row itself
   * through `modeMenuState` below and drives the toggle through the SAME
   * guard the component applies (ready-only; the host silently drops a busy
   * toggle).
   */
  setOrchestrate(tabId: string, enabled: boolean): FacadeResult;
  /**
   * §3.7 (part B): read-only probe of the mode menu popover —
   * `open`, the rendered row names (five modes + the Orchestrate row when
   * the tab wires it), and which row is checked. Same read-only posture as
   * `slashMenuState`: the smoke's transitions are real DOM clicks; this only
   * reads the result.
   */
  modeMenuState(tabId: string): ModeMenuState | FacadeErr;
  /**
   * §3.7 (part B): real DOM click drivers for the popover —
   * `modeMenuClickChip` opens/closes, `modeMenuClickRow` clicks the rendered
   * row with the given name (e.g. "Orchestrate"). Real `.click()` so React's
   * own handlers run, exactly like `agentCardDom.clickToggle`.
   */
  modeMenuClickChip(tabId: string): FacadeResult;
  modeMenuClickRow(tabId: string, name: string): FacadeResult;
  /**
   * §3.9 (part B): read-only probe of the RolePickerDialog (is
   * the first-run modal up, which preset chip is selected) + real DOM click
   * drivers for a preset chip and the Save/Skip buttons. The dialog is
   * tab-scoped UI mounted by the active tab's Composer, so same
   * `tab_not_active` structural refusal as the mode menu probes.
   */
  rolePickerState(tabId: string): RolePickerState | FacadeErr;
  rolePickerClickPreset(tabId: string, presetId: string): FacadeResult;
  rolePickerClickSave(tabId: string): FacadeResult;
  rolePickerClickSkip(tabId: string): FacadeResult;
  stop(tabId: string): FacadeResult;
  selectTab(tabId: string): FacadeResult;
  /**
   * S2d D1 (CUT-S2 §2.5/§4.2 item 5, "Open click"): switches `rootTabId`'s
   * pane onto its `spawnToolCallId` child, the SAME unconditional call
   * ToolCallCard.tsx's Open button makes (`childLayoutStore.open` —
   * child-layout.ts). Composer/permission addressing for the opened child
   * need no new facade method: `sendPrompt`/`respondPermission` above already
   * take any registered tabId, root or child (`registry.getStore` has no
   * root-only filter — `tab-registry.ts`'s `registerPort` creates a store for
   * a child tab exactly like a root one, it just skips the tabs-store/Sidebar
   * bootstrap), so a smoke driver addresses the child's own composer/
   * permission-modal by passing its `childTabId` (off `/state`'s `childRuns`
   * or `/child-runs`) straight into those two existing methods.
   */
  childOpen(rootTabId: string, spawnToolCallId: string): FacadeResult;
  /**
   * S3c (CUT-S3 §6.2, read-only PROBE — not a driver): thin-forward
   * read of `childLayoutStore.view(rootTabId)`. Deliberately the ONLY
   * facade surface S3 adds for layout state — `enterSplit`/`exitSplit`/
   * `expandRow` get NO facade drivers (CUT-S3 §6.1/§9 item 8): a driver would
   * open a second path into the store that bypasses the real button ->
   * store-method wiring the smoke exists to pin, so every layout TRANSITION
   * in the smoke is a real DOM `.click()`, and this method only ever reads
   * the result. Same `unknown_tab` structural refusal as `childOpen`/
   * `selectTab` above (a child tabId is never in tabsStore either).
   */
  childLayoutState(rootTabId: string): { ok: true; view: ChildLayoutView } | FacadeErr;
  resumeSession(sessionId: string, replacementConnectionId?: string): Promise<CreateTabResult>;
  closeTab(tabId: string): Promise<{ ok: boolean; reason?: string }>;
  listSessions(): Promise<SessionSummary[]>;
  // ── project (design/slice-GUI-P1-cut.md §2F.5) — each mirrors exactly one

  projectNewSession(workspace: string): Promise<CreateTabResult>; // mirror of menu item 1: bridge.createTab({kind:"new", workspace}); main is the authority (resumeSession posture)
  projectHide(workspace: string): FacadeResult; // mirror of item 2: real hideWorkspace() -> false ⇒ {ok:false, reason:"project_has_open_tabs"}
  // ── git (design §2.1c) — each method mirrors exactly one component path. ──
  gitCommand(tabId: string, command: GitCommand): { ok: true; requestId: string } | FacadeErr;
  gitStageConfirm(tabId: string, intent: GitDestructiveIntent): FacadeResult;
  gitConfirm(tabId: string): { ok: true; requestId: string } | FacadeErr;
  gitCancelConfirm(tabId: string): FacadeResult;
  gitSetPanelOpen(tabId: string, open: boolean): FacadeResult;
  gitSetView(tabId: string, view: string): FacadeResult;
  // ── transcript sticky-follow probe (design/slice-P7.3-cut.md §3.3) ──
  transcriptScrollState(tabId: string): TranscriptScrollState | FacadeErr;
  transcriptScrollTo(tabId: string, to: "top" | "bottom"): FacadeResult;
  // ── todo panel probe (design/slice-P7.11-cut.md §3 W2) ──
  todoPanelState(tabId: string): TodoPanelState | FacadeErr;
  // ── start screen (design/slice-P7.12-cut.md §5 W2) — all over the SAME
  // tabs-store draft actions / `submitStartDraft` the UI uses, no second path. ──
  startScreenState(): StartScreenState;
  startScreenOpen(workspace?: string): FacadeResult;
  startScreenSetWorkspace(workspace: string): FacadeResult;
  startScreenSetPrompt(prompt: string): FacadeResult;
  // ── task-model + project-popover (slice-F5-1b-cut.md §2-D4) — same
  // no-second-path discipline: the draft setters write through the store's
  // own actions, ToggleProjectMenu drives the real chip click. ──
  startScreenSetModel(model: string | null): FacadeResult;
  startScreenSetMode(mode: string): FacadeResult;
  // Codex-fixes (cut §3.7, additive; frozen in C0b, IMPLEMENTED in
  // B5-auto): renderer-plane engine pick for a not-yet-created start-screen
  // draft, same thin no-second-path discipline as startScreenSetModel above.
  // Optional so this freeze adds zero behavior — createAutomationFacade()'s
  // existing object literal stays a valid AutomationFacade without this
  // method until B5-auto wires the real draft action + main-side HTTP route.
  startScreenSetEngine?(engineId: string): Promise<FacadeResult>;
  startScreenToggleProjectMenu(open: boolean): Promise<FacadeResult>;
  // ── model-menu grouped picker (cut-1): mirrors the project-menu
  // driver's discipline one for one — a DOM probe for the rendered groups,
  // and a real-click driver for open/close and per-row select. ──
  startScreenModelMenuState(): StartScreenModelMenuState;
  startScreenToggleModelMenu(open: boolean): Promise<FacadeResult>;
  startScreenSelectModelRow(connectionId: string, modelId: string): Promise<FacadeResult>;
  startScreenSubmit(): Promise<{ ok: true; tabId: string } | { ok: false; message: string }>;
  // ── prompt queue (design/slice-P7.14-cut.md §5 W3) — all over the SAME
  // store actions Composer/PromptQueue.tsx call; `sendPrompt` above is
  // untouched (busy is not this method's business — that IS the point). ──
  queuePrompt(tabId: string, text: string): { ok: true; id: string } | FacadeErr;
  queueEdit(tabId: string, id: string, text: string): FacadeResult;
  queueDelete(tabId: string, id: string): FacadeResult;
  queueResume(tabId: string): FacadeResult;
  queueClear(tabId: string): FacadeResult;
  // ── model pill probe/driver (design/slice-P7.15-cut.md §2.6 W4) ──
  modelPillState(tabId: string): ModelPillState | FacadeErr;
  modelPillPick(tabId: string, pick: ModelPillPick): Promise<FacadeResult>;
  // ── ctx-meter popover probe/driver (design/slice-P7.17-cut.md F12 W4) ──
  ctxPopoverState(tabId: string): CtxPopoverState | FacadeErr;
  ctxPopoverOpen(tabId: string, open: boolean): Promise<FacadeResult>;
  ctxPopoverContext(tabId: string, expanded: boolean): Promise<FacadeResult>;
  // ── Agent card probe (design/slice-P7.18-cut.md §4 W4) — reads DOM facts
  // (expanded / prompt-collapsed / feed-row-count / result-rendered) not
  // already carried by snapshot() (§2), same read-only "no mirrored state"
  // posture as the probes above; no new SnapshotJson field. ──
  agentCardState(tabId: string, toolCallId: string): AgentCardState | FacadeErr;
  // A real click driver (design §4 W4) — Agent cards default to collapsed
  // in every status (design/slice-P7.4-cut.md §3.2), so a live smoke has no
  // other path to reach the expanded body agentCardState reads.
  agentCardExpand(tabId: string, toolCallId: string): Promise<FacadeResult>;
  // ── sidebar row-cut probe/driver — the cut is a render decision
  // with no store to inspect, so the probe reads the DOM and the driver clicks
  // the real toggle. `sidebarFilter` is here because the filter LIFTS the cut:
  // without it that rule has no live witness. ──
  sidebarGroups(): SidebarGroupDomFacts[];
  sidebarShowMore(workspace: string): Promise<FacadeResult>;
  sidebarFilter(query: string): Promise<FacadeResult>;
  // ── settings probe/driver (design/slice-P7.16-cut.md §5 W4) ──
  settingsState(): SettingsStateResult;
  settingsOpen(): Promise<FacadeResult>;
  settingsClose(): Promise<FacadeResult>;
  settingsSelectPane(paneId: string): Promise<FacadeResult>;
  settingsPermissionAdd(args: { toolName: string; pattern?: string }): Promise<FacadeResult>;
  settingsPermissionRemove(args: { toolName: string; pattern?: string }): Promise<FacadeResult>;
  // ── Settings scope dropdown probe — read-only, dedicated route. ──
  scopeState(): ScopeStateResult;
  // ── MCP Servers pane probe/driver (design/slice-P7.19-cut.md §4 W4) — a
  // DEDICATED probe, `snapshot()`/`settingsState()` stay byte-untouched (§3
  // byte-lock). Same "no mirrored state" discipline as the settings probe
  // above: an unmounted pane reads as the empty defaults, not an error. ──
  mcpPaneState(): McpPaneState;
  mcpToggle(name: string): Promise<FacadeResult>;
  mcpImportOpen(): Promise<FacadeResult>;
  mcpImportApply(args: { consent: boolean; names?: string[] }): Promise<FacadeResult>;
  mcpAddServer(args: { name: string; command?: string; argsText?: string; url?: string; transport?: "stdio" | "http"; scope?: "project" | "user" }): Promise<FacadeResult>;
  // ── Skills pane probe/driver (design/slice-P7.20-cut.md §5 W4) — a
  // DEDICATED probe, `snapshot()`/`settingsState()`/`mcpPaneState()` stay
  // byte-untouched (§4 custody: dedicated route family). Same "no mirrored
  // state" discipline as the MCP pane probe above: an unmounted pane reads
  // as the empty defaults, not an error. `skillsImportApply`'s `ids` mirrors
  // `mcpImportApply`'s `names` (a caller-selected subset of candidate
  // IDENTITIES, never bare names — two harnesses can share a name); omitted
  // ⇒ leave the dialog's own current (default) selection as-is. ──
  skillsPaneState(): SkillsPaneState;
  skillsToggle(name: string): Promise<FacadeResult>;
  skillsDelete(name: string): Promise<FacadeResult>;
  skillsImportOpen(): Promise<FacadeResult>;
  skillsImportApply(args: { scope: SkillScope; ids?: string[] }): Promise<FacadeResult>;
  // ── Subagents pane probe/driver (design/slice-P7.21-cut.md §4 W4) — a
  // DEDICATED probe, `snapshot()`/`settingsState()`/`mcpPaneState()`/
  // `skillsPaneState()` stay byte-untouched (§4 custody). Same "no mirrored
  // state" discipline as the Skills pane probe above: an unmounted pane reads
  // as the empty defaults, not an error. `subagentsOpenEditor(name?)` opens
  // the create dialog when `name` is omitted, else the named row's edit
  // dialog; `subagentsEditorSet` drives the SAME fields the editor form
  // renders (a partial patch — only the provided keys are touched);
  // `subagentsEditorPreview` invokes the REAL `buildSubagentSystemPrompt`
  // builder through the Preview tab (design §2-D4); `subagentsEditorSave`
  // clicks Save (create or edit, whichever mode is open); `subagentsDelete`
  // mirrors `skillsDelete`'s two-click (trash icon -> confirm) discipline. ──
  subagentsPaneState(): SubagentsPaneState;
  subagentsOpenEditor(name?: string): Promise<FacadeResult>;
  subagentsEditorSet(args: { name?: string; description?: string; tools?: string[]; body?: string; model?: string }): Promise<FacadeResult>;
  subagentsEditorPreview(): Promise<SubagentsPreviewFacadeResult>;
  subagentsEditorSave(): Promise<SubagentsEditorSaveResult>;
  subagentsDelete(name: string): Promise<FacadeResult>;
  // ── Profile pane probe/driver (design/slice-P7.22-cut.md §4 W4) — a
  // DEDICATED probe, `snapshot()`/`settingsState()`/`mcpPaneState()`/
  // `skillsPaneState()`/`subagentsPaneState()` stay byte-untouched (§4
  // custody). Same "no mirrored state" discipline as the Subagents pane probe
  // above: an unmounted pane (or the still-loading moment) reads as the
  // empty defaults, not an error. `profileToggleTelemetry` always flips the
  // CURRENT effective state (mirrors `ProfilePane.tsx`'s own
  // `nextTelemetryToggleValue` — there is no separate "set to X" request
  // shape, same unary posture as a real click on the switch). adds
  // three more unary/near-unary actions on the SAME pane, same discipline:
  // `profileSelectPeriod` drives a real click on the target `.profile-
  // period-button` (found by DOM position, matching `PROFILE_PERIODS`'
  // order — the component stamps no `data-period` attribute);
  // `profileToggleModelsExpanded` always flips the CURRENT "Show all (N)" /
  // "Show less" state, same unary posture as the telemetry toggle;
  // `profileRefresh` drives a real click on the toolbar's Refresh button and
  // reports whether the rendered numbers actually changed (`changed`) — a
  // genuinely fast re-fetch that returns identical data is a normal, honest
  // `changed:false`, not a failure (see `ProfilePaneRefreshResult`'s own doc
  // comment). S5 rebuilds `profileRefresh` on the S4 wire contract
  // (`data-profile-phase` / `data-profile-catchup` / the held button) so it
  // can no longer certify a click a disabled button swallowed, extends
  // `profilePaneState` with the same observables plus BOTH work-left
  // counters the pane publishes (`data-profile-backlog` /
  // `data-profile-pending-exact` — the catch-up chain runs while either is
  // non-zero, so neither alone answers "has it finished?"),
  // and adds `profileRebuild` for the footer's two-step cache-rebuild
  // gesture (two real clicks in the pane — the pane deliberately uses no
  // modal, since `window.prompt`/`confirm`/`alert` throw here). ──
  profilePaneState(): ProfilePaneState;
  profileToggleTelemetry(): Promise<FacadeResult>;
  profileSelectPeriod(period: ProfilePeriod): Promise<FacadeResult>;
  profileToggleModelsExpanded(): Promise<FacadeResult>;
  profileRefresh(): Promise<ProfilePaneRefreshResult>;
  profileRebuild(): Promise<FacadeResult>;
  // ── Vision pane probe/driver (slice E2c) — a DEDICATED probe, every
  // probe above stays byte-untouched. `visionSelectConnection`/`visionSetModel`
  // drive the pane's own local draft fields (a real `<select>` pick / a real
  // keystroke into the model `<input>` — a local `useState`, no IPC round
  // trip); `visionSave`/`visionTurnOff` round-trip the real `recognizerSet`
  // channel (an atomic settings.json write); `visionProbe` round-trips the
  // real `recognizerProbe` channel — a genuine network call to whatever
  // provider the candidate connection names, so it alone needs the file's
  // longest settle deadline (see `VISION_PANE_PROBE_DEADLINE_MS`'s own doc
  // comment for why none of the existing long deadlines actually cover its
  // real worst case). `visionTurnOff` mirrors `profileRebuild`'s two-step-
  // in-the-pane discipline (arm, then confirm) rather than a modal —
  // `window.prompt`/`confirm`/`alert` throw under this Electron
  // configuration. ──
  visionPaneState(): VisionPaneState;
  visionSelectConnection(connectionId: string): Promise<FacadeResult>;
  visionSetModel(modelId: string): Promise<FacadeResult>;
  visionSave(): Promise<FacadeResult>;
  visionProbe(): Promise<FacadeResult>;
  visionTurnOff(): Promise<FacadeResult>;
  // ── Settings geometry probe (S5, plan §S5) — a DEDICATED probe
  // over the layout itself, not over any one pane: `.settings-pane` is the
  // scroll port of ALL fourteen panes, so defect 1 ("the scrollbar sits at
  // the 46rem column edge, not the window edge") is one measurement that
  // covers every one of them. No prior probe measured geometry at all, which
  // is exactly why the defect survived to a release. ──
  settingsLayoutState(): SettingsLayoutState;
  // ── Right-side dock probe/driver — `dockLayoutState` is a
  // DEDICATED DOM-measured probe (conversation width is a layout fact, no
  // store carries it — SettingsLayoutState's own rationale); the click
  // drivers fire REAL clicks on the tab strip's own buttons. Shell-level
  // probe: no tab_not_active refusals (there is exactly one dock per
  // window, exactly like the settings geometry probe). ──
  dockLayoutState(): DockLayoutState;
  dockTabClick(id: string): FacadeResult;
  dockTabClose(id: string): FacadeResult;
  /** Stage 2 (§3): pin a tab into the dock's secondary pane (the ⫿ button's driver). */
  dockTabSplit(id: string): FacadeResult;
  // ── Slash-command menu probe/driver (design/slice-P7.23-cut.md §7 W4) — a
  // DEDICATED probe, every prior probe above stays byte-untouched. `draft`
  // doubles as the insert-assert (§7). `composerType`/`composerKey` drive the
  // REAL textarea the same way a real keystroke would (native value setter +
  // `input` event / a real dispatched `KeyboardEvent`) — the menu has no
  // store action a synthetic poke could call instead. ──
  slashMenuState(tabId: string): SlashMenuState | FacadeErr;
  composerType(tabId: string, text: string): FacadeResult;
  composerKey(tabId: string, key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab" | "Escape"): FacadeResult;
  composerQueueState(tabId: string): ComposerQueueState | FacadeErr;
  // ── Keyboard shortcuts pane probe/driver (design/slice-P7.24-cut.md §4
  // W4) — a DEDICATED probe, every prior probe above stays byte-untouched.
  // `shortcutsStartRecord` mirrors a real click on a slot's pencil (or the
  // "+ Add" button when `slotIndex` is omitted — appends past the current
  // end, same posture as the pane's own Add button). `shortcutsPressChord`
  // dispatches a REAL window-level `keydown` (capture-visible, so the pane's
  // OWN capture-phase recorder sees it first, exactly like a live keystroke)
  // — a bare dispatch with no built-in settle-wait, same posture as
  // `composerKey`: while recording, the caller polls `shortcutsPaneState()`
  // afterward for the badge/error to update (the commit itself round-trips
  // through the async `setPatch` write); OUTSIDE record mode (pane
  // unmounted, or a different pane/no Settings at all) the identical call
  // exercises the REAL global shortcut path instead (App.tsx's bubble-phase
  // `matchKeymap` dispatcher) — the one seam that can prove a rebind actually
  // took effect end-to-end, not just that the Settings row displays it.
  // `shortcutsRemoveBinding`/`shortcutsReset` mirror a real click on a
  // badge's "×" / the row's Reset button, each with the same commit-race
  // `waitUntil` guard as `mcpToggle`/`skillsToggle` (async `setPatch` write
  // before the row's own rendered bindings/overridden flag actually flips). ──
  shortcutsPaneState(): ShortcutsPaneState;
  shortcutsStartRecord(action: string, slotIndex?: number): Promise<FacadeResult>;
  shortcutsPressChord(chord: { key: string; mod: boolean; shift?: boolean }): FacadeResult;
  shortcutsRemoveBinding(action: string, slotIndex: number): Promise<FacadeResult>;
  shortcutsReset(action: string): Promise<FacadeResult>;
  // ── LSP / Hooks panel probes/drivers (design/slice-P7.25-cut.md §3 W3) — the
  // harness wave for the panels' Definition of Done (§4). Same "no mirrored
  // state" discipline as the probes above: an unmounted (closed) panel reads
  // as the empty defaults, not an error; `tab_not_active` is the one
  // structural refusal, shared with `todoPanelState`/`modelPillState` (both
  // panels only ever render for the active tab). The toggle drivers click the
  // REAL `SessionHeader` buttons — no store poke, no second path. ──
  lspPanelState(tabId: string): LspPanelState | FacadeErr;
  lspPanelToggle(tabId: string): FacadeResult;
  hooksPanelState(tabId: string): HooksPanelState | FacadeErr;
  hooksPanelToggle(tabId: string): FacadeResult;
  // ── Checkpoint timeline / rewind probes+driver (design
  // slice-P7.26-R2-ratification.md §1 W3; rework) —
  // `checkpointPanelState` requests a fresh checkpoint list over the tab's
  // real send port (see its doc comment above: the checkpoint list is
  // on-demand-only, nothing to read until asked; the old TimelinePanel DOM
  // panel is gone). `checkpointRewind` resolves its target checkpoint
  // by explicit id or by newest-first index (the same
  // `sortCheckpointsNewestFirst` order the removed panel's rows rendered),
  // dispatches the SAME `rewind_request` shape the tick rail's confirm
  // sends, and returns `rewindState` once the result lands. ──
  checkpointPanelState(tabId: string): Promise<CheckpointPanelState | FacadeErr>;
  rewindState(tabId: string): RewindStateResult | FacadeErr;
  checkpointRewind(
    tabId: string,
    args: { checkpointId?: string; index?: number; scope: RewindScopeWire },
  ): Promise<CheckpointRewindResult | FacadeErr>;
  // ── Provider connections pane probe/driver (W12) — a DEDICATED
  // probe, every prior probe above stays byte-untouched. `settingsProviderPaneState`
  // reads the mounted grid (`ProviderSettings`) AND the drawer
  // (`ConnectionDrawerFields`, mounted either inside the Settings dialog's
  // `ConnectionDrawer` or embedded raw in WelcomeScreen's first-run flow) in
  // ONE read, same "no mirrored state" discipline as the other pane probes: an
  // unmounted grid reads as `rows:[]`/`envOverrideVisible:false`; a closed
  // drawer reads as `drawer.open:false`. `settingsProviderAddOpen` clicks the
  // trailing "+ Add connection" tile; `settingsProviderTileClick` clicks a
  // tile's own select button (make-default); `settingsProviderMenuAction`
  // opens a tile's overflow menu and invokes ONE of its four items — `delete`
  // additionally drives the inline confirm popover's own Delete button.
  // `settingsProviderDrawerSet` drives the drawer's fields via the SAME
  // native-setter + `fieldByLabel` discipline as the rest of this file;
  // `settingsProviderDrawerSubmit`/`SaveKey`/`ClearKey` click the drawer's own
  // buttons and wait for the settings-store's `snapshot` object reference to
  // change (a fresh object on every successful round-trip through
  // `connectionCreate`/`Update`/`setSecret`/`clearSecret` — a more reliable
  // settle signal than the rendered text, which can read byte-identical
  // before/after a same-shaped credential replace). `settingsProviderDrawerClose`
  // mirrors the brief's own close-affordance fallback (X, then Done, then a
  // refusal) — the WelcomeScreen embed has neither. ──
  settingsProviderPaneState(): ProviderPaneState;
  settingsProviderAddOpen(): Promise<FacadeResult>;
  settingsProviderTileClick(args: { connectionId: string }): Promise<FacadeResult>;
  settingsProviderMenuAction(args: { connectionId: string; action: ProviderMenuAction }): Promise<FacadeResult>;
  settingsProviderDrawerSet(args: {
    providerId?: string;
    label?: string;
    model?: string;
    transport?: string;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<FacadeResult>;
  settingsProviderDrawerSubmit(): Promise<FacadeResult>;
  settingsProviderDrawerSaveKey(): Promise<FacadeResult>;
  settingsProviderDrawerClearKey(): Promise<FacadeResult>;
  settingsProviderDrawerClose(): Promise<FacadeResult>;
  // ── generic focus probe (W12-smoke): see FocusState's doc comment
  // above — no pane owns this, it reads `document.activeElement` directly. ──
  focusState(): FocusState;
  // ── Codex pane probe/driver (W4-F0, findings S1-1 probe (a)) — a DEDICATED
  // probe, every prior probe above stays byte-untouched. `codexPaneState`
  // reads the whole pane (binary/manifest block + per-profile account rows)
  // off the rendered DOM; the three drivers fire REAL clicks on the pane's
  // own buttons — the "Install …"/"Update to …" primary, "Recheck all", and
  // "Refresh manifest" — so each runs the exact `bridge.install`/`recheck`/
  // `manifestRefresh` controller call the button's own onClick makes (one
  // product path). All three are fire-and-return (no built-in settle wait,
  // `shortcutsPressChord` posture): install/recheck are long-running
  // downloads/sequential doctor passes — the caller polls `codexPaneState`
  // for the status/actions to change. ──
  codexPaneState(): CodexPaneState;
  codexPaneInstall(): FacadeResult;
  codexPaneRecheckAll(): FacadeResult;
  codexPaneRefreshManifest(): FacadeResult;
  // (D-S4-6/D-S4-8): opens the binary-trust consent dialog via a
  // REAL click on the pane's own "Trust this binary…" button — the SAME
  // `codexPaneRecheckAll` mechanism (a plain labeled action-row button,
  // `clickAction`), not a new DOM method.
  codexPaneTrustOpen(): FacadeResult;
  // ── Binary-trust consent dialog probe/driver (CUT-S4.md §3.8) —
  // `binaryTrustDialogState` reads the REAL `<dialog>` BinaryTrustDialog.tsx
  // mounts (disambiguated from ConsentDialog.tsx's own `.consent-dialog` by
  // the `binary-trust-dialog` class token); `binaryTrustDialogResolve` fires
  // a real click on Accept (`true`) or Cancel (`false`) — the exact nodes the
  // user's click hits, never a re-implementation of the grant/decline call.
  // `open:false` (dialog unmounted) reads every other field at its empty
  // default, same "valid reading, not an error" posture as `codexPaneState`. ──
  binaryTrustDialogState(): BinaryTrustDialogState;
  binaryTrustDialogResolve(accept: boolean): FacadeResult;
  // ── Trusted-binaries Settings-section probe/driver (D-S4-7) —
  // `trustedBinariesState` reads the Permissions pane's section (caller must
  // have opened `/settings/pane` = permissions first, same precondition
  // every other pane-scoped probe here carries; not-open ⇒ `rows: []`, a
  // valid reading not an error). `trustedBinaryRevoke` fires a real click on
  // the named row's own Revoke button. ──
  trustedBinariesState(): TrustedBinariesState;
  trustedBinaryRevoke(path: string): FacadeResult;
  // ── Codex profile chip probe/driver (W4-F0, findings S1-1 probe (b)) —
  // `codexProfileChipOpen` drives a real click on the chip button;
  // `codexProfileChipPick` clicks the Nth RENDERED option row (rows carry no
  // stable id in the DOM, and clicking by index mirrors the component's own
  // `.map()` render order — `modelPillPick`'s clickItemAt discipline). A
  // disabled row's click is deliberately FIRED (it no-ops, browser
  // semantics), not pre-refused — the S1b gate proves the PRODUCT's
  // signed_out lockout by observing the draft unchanged afterward. ──
  codexProfileChipState(): CodexProfileChipState;
  codexProfileChipOpen(open: boolean): Promise<FacadeResult>;
  codexProfileChipPick(index: number): Promise<FacadeResult>;
  // ── Rollout-import dialog probe/driver (W4-F0, findings S1-1 probe (c)) —
  // open the dialog via the pane's own "Import a Codex session…" button, pick
  // a profile / a rollout row / a model through the dialog's REAL controls,
  // and trigger the import via the real "Import & open" button. The
  // profile-select and rollout-pick drivers settle on IDENTITY (W4-F0c
  // finding B): settled outcome AND the dialog's own provenance stamp
  // (`data-rollouts-for`/`data-preview-for`) naming the awaited profile/file
  // — never on timing, which a stale-but-settled previous reply satisfies.
  // `codexImportApply` settles on either the dialog closing (success) or a
  // fresh refusal notice appearing (`import_refused` — the caller reads the
  // honest copy via `codexImportState().notices`). The state read is async
  // (W4-F0c finding A): preview digests hash via `crypto.subtle` — the
  // executeJavaScript seam awaits thenables, so the wire shape is the
  // resolved object either way. ──
  codexImportState(): Promise<CodexImportState>;
  codexImportOpen(open: boolean): Promise<FacadeResult>;
  codexImportSetProfile(profileId: string): Promise<FacadeResult>;
  codexImportSelectRollout(index: number): Promise<FacadeResult>;
  codexImportSetModel(model: string): Promise<FacadeResult>;
  codexImportApply(): Promise<FacadeResult>;
  // ── Replay pult (S2, plan §3.2) — the debug-only playback of an
  // ALREADY RECORDED session. Flat `replay*` methods, never a nested
  // `facade.replay.*` object: main's HTTP side addresses the facade by METHOD
  // NAME (`main/automation/handlers.ts`'s `FacadeCaller`), so a nested object
  // would be unreachable over the wire.
  //
  // The state machine itself is `replay.ts` (slice S1); these methods add
  // exactly what needs the app: which tab is being replayed, the refusals
  // (`unknown_tab`/`already_armed`/`busy`/`empty_transcript`) the store
  // deliberately does not make, and the ROOT SINK that swaps the armed tab's
  // `transcript` for the replay's visible prefix and restores it on disarm.
  //
  // `target` addresses one surface: `"root"`, or `{ child: spawnToolCallId }`
  // for an expanded child. Omitted, it means "whatever is focused" — and an
  // accepted child TAKES focus (replay.ts's `offerChild`), so a command meant
  // for the root while a child is on screen must say `"root"` explicitly.
  //
  // S8.1: every command below takes the armed tab's id as its FIRST argument
  // and refuses (`not_armed_for_tab`) when it names a tab other than the one
  // currently armed. The pre-S8 shape took no tabId at all and acted on
  // "whatever is armed", which turned a stale id in the URL into a hijack: a
  // `disarm` addressed to a long-gone tab tore down the replay running on a
  // live one (§11 finding B, found live). `replayArm` — which CHOOSES the tab
  // — and the read-only, deliberately global `replayState` keep their shapes.
  //
  // S11: the four commands that MOVE the film add `off_screen` — the armed
  // tab can be the right tab and still not be the surface on screen (another
  // tab active, the start screen over the pane, layout B showing a child).
  // `replayPause`, `replayDisarm` and `replaySetParams` are exempt; a pause
  // given from off screen is how an operator overrules the automatic park.
  //
  // S13: a `{ child }` target that names no accepted child is `unknown_child`
  // — checked before `off_screen`, and on `replayPause` too, because an
  // address is wrong whatever the command. It is the child-level twin of
  // `unknown_tab`: the store answers an unknown key with silence, so without
  // this refusal a typo'd `spawnToolCallId` came back `ok` with nothing moved.
  replayArm(tabId?: string): FacadeResult;
  replayDisarm(tabId: string): FacadeResult;
  replayPlay(tabId: string, target?: ReplayFocus): FacadeResult;
  replayPause(tabId: string, target?: ReplayFocus): FacadeResult;
  replayToggle(tabId: string, target?: ReplayFocus): FacadeResult;
  /** `n` defaults to one frame forward; negative steps backward. */
  replayStep(tabId: string, n?: number, target?: ReplayFocus): FacadeResult;
  replaySeek(tabId: string, index: number, target?: ReplayFocus): FacadeResult;
  /** Folds an untrusted patch onto the playback params; unusable fields are dropped, never fatal. */
  replaySetParams(tabId: string, patch: unknown): FacadeResult;
  replayState(): ReplayStateJson;
  /**
   * Closes the child pane the root tab currently shows (S8.3), by a
   * REAL `.click()` on the control an operator would use — layout B's master
   * breadcrumb, or the split pane's own close button — never by poking
   * `childLayoutStore` directly. That is the CUT-S3 §6.1/§9 item 8 ruling quoted
   * on `childOpen`'s neighbours above: a second path into the store would
   * bypass the very button→store wiring a smoke exists to pin, so every
   * layout TRANSITION stays a real click.
   *
   * Refusals: `unknown_tab` (not a known root tab), `not_active` (only the
   * active tab is mounted, so none of this tab's controls are clickable),
   * `not_open` (the tab shows the master view, or no single close control is
   * rendered).
   */
  childCloseClick(rootTabId: string): FacadeResult;
  /**
   * Puts the root tab's open child pane into the SPLIT layout (
   * S9.4) — the same real `.click()` posture as `childCloseClick` above, on
   * layout B's own "Split" breadcrumb button.
   *
   * It exists so the split branch of the replay's end-of-child rule is
   * machine-reachable: only in split is the root transcript on screen, and
   * only there does an exhausted child hand playback back to the root by
   * itself (`replay.ts`'s `tick`). Without a driver, that branch could be
   * entered by a human click alone.
   *
   * Refusals: `unknown_tab`, `not_active` (as above), `not_open` — the tab
   * shows the master view, or the button is not rendered (it is layout B's
   * only; the split layout has no "enter split").
   */
  childSplitClick(rootTabId: string): FacadeResult;
}

/** The real `window.anycode` bridge, resolved lazily (only read when a caller omits the `bridge` DI parameter — never at module load, so this file stays importable from a plain Node test context with no `window`). */
function realBridge(): AnycodeBridge {
  return window.anycode;
}

/**
 * The real DOM accessor (design §3.3): queries live at call time, not at
 * construction — `realTranscriptDom()` itself touches no global (`document`,
 * `window`), only the closures it returns do, so evaluating this as a default
 * parameter stays safe outside a browser (same laziness discipline as
 * `realBridge` above; tests always pass an explicit `dom` and never hit it).
 *
 * codex P7.3-F2 finding 2: matching on `.message-list` alone (the previous
 * behavior) trusted that the DOM already agreed with the tabs-store's
 * `activeTabId` by the time this runs — but `setActiveTab` flips that store
 * synchronously while the OLD active tab's `MessageList` (with the old tab's
 * own live scroll geometry) can still be the only node mounted for a render
 * tick or two. A caller whose `tabId` argument matches the (already-updated)
 * store could then read/scroll the WRONG tab's transcript. `MessageList.tsx`
 * now stamps its container with `data-tab-id` (see that file), so this
 * queries for the container tagged with the EXACT tabId requested — during
 * the gap above, no node carries that tag yet, so the read/scroll honestly
 * reports "no transcript" rather than silently touching a different tab's
 * DOM. `querySelectorAll` (not a single `querySelector` on the attribute
 * selector) also guards the pathological case of two `.message-list` nodes
 * both tagged with the same id (should never happen — one active tab is
 * mounted at a time — but a stray duplicate must refuse, not pick one blind).
 */
function realTranscriptDom(): TranscriptDom {
  return {
    container: (tabId: string) => {
      const matches = document.querySelectorAll<HTMLDivElement>(
        `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      return matches.length === 1 ? (matches[0] ?? null) : null;
    },
    jumpButtonVisible: () => document.querySelector(".jump-to-latest") !== null,
  };
}

/**
 * live acceptance: the scoped `.todo-panel-card` node for a tab
 * (same scoping guard `realTodoPanelDom.panel` used inline), so the stale-badge
 * read and the panel read share one resolution path.
 */
function cardDom(tabId: string): HTMLElement | null {
  const matches = document.querySelectorAll<HTMLDivElement>(
    `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
  );
  const container = matches.length === 1 ? matches[0] : null;
  return container?.querySelector<HTMLElement>(".todo-panel-card") ?? null;
}

/**
 * The real todo-panel DOM accessor (design/slice-P7.11-cut.md §3 W2): queries
 * live at call time, same laziness discipline as `realTranscriptDom` (safe to
 * evaluate as a default parameter outside a browser; tests always pass an
 * explicit `todoPanelDom` and never reach this). Scoped to the SAME
 * `data-tab-id`-tagged `.message-list` node `realTranscriptDom` guards on, so
 * a mismatched/stale active tab never leaks a different tab's panel content.
 */
function realTodoPanelDom(): TodoPanelDom {
  return {
    panel(tabId: string) {
      const card = cardDom(tabId);
      if (!card) {
        return null;
      }
      const header = card.querySelector(".todo-panel-title")?.textContent ?? "";
      const panelCollapsed = card.classList.contains("todo-panel-collapsed");
      const completedRow = card.querySelector(".todo-panel-completed-toggle")?.textContent?.trim() ?? null;
      const items = Array.from(card.querySelectorAll(".todo-item")).map((item) => {
        const content = item.querySelector(".todo-content")?.textContent ?? "";
        const glyph: "done" | "active" | "pending" = item.classList.contains("todo-item-status-completed")
          ? "done"
          : item.classList.contains("todo-item-status-in_progress")
            ? "active"
            : "pending";
        return { glyph, content };
      });
      return { header, panelCollapsed, completedRow, items };
    },
    // live acceptance: the badge node's presence + hint (title attr).
    staleBadge(tabId: string) {
      const node = cardDom(tabId)?.querySelector<HTMLElement>(".todo-panel-stale") ?? null;
      return { stale: node !== null, hint: node?.getAttribute("title") ?? null };
    },
  };
}

/**
 * The real start-screen DOM accessor (design/slice-P7.12-cut.md §5 W2): same
 * laziness discipline as `realTranscriptDom`/`realTodoPanelDom` (safe to
 * evaluate as a default parameter outside a browser; tests always pass an
 * explicit `startScreenDom` and never reach this).
 */
function realStartScreenDom(): StartScreenDom {
  return {
    rendered: () => document.querySelector(".start-screen") !== null,
    recentCount: () => document.querySelectorAll(".start-recent-item").length,
    projectMenuOpen: () => document.querySelector(".start-project-menu") !== null,
    clickProjectChip: () => {
      document.querySelector<HTMLButtonElement>(".start-folder")?.click();
    },
    modelMenuOpen: () => document.querySelector(".start-model-menu") !== null,
    clickModelChip: () => {
      document.querySelector<HTMLButtonElement>(".start-model .model-pill-chip")?.click();
    },
    modelMenuLevel: () => document.querySelector(".start-model-menu")?.getAttribute("data-level") ?? null,
    modelMenuGroups: () => {
      // drill-down: the ROOT level renders the group rows (plus the
      // popular picks and the effort row); a group's models are a level of
      // their own. The probe reports every group row it can see, with the
      // rows currently on screen for it — which is nothing while the root is
      // showing, and that group's models once its level is open. `count` is
      // the group's real size either way.
      const menu = document.querySelector(".start-model-menu");
      if (!menu) {
        return [];
      }
      const groups: Array<{
        connectionId: string;
        label: string;
        count: number;
        items: Array<{ id: string; name: string; current: boolean }>;
      }> = [];
      const itemsOf: Record<string, Array<{ id: string; name: string; current: boolean }>> = {};
      for (const row of Array.from(menu.querySelectorAll<HTMLButtonElement>(".start-model-group"))) {
        const connectionId = row.getAttribute("data-connection-id") ?? "";
        groups.push({
          connectionId,
          label: row.querySelector(".start-model-row-name")?.textContent?.trim() ?? "",
          count: Number(row.getAttribute("data-model-count") ?? "0"),
          items: [],
        });
        itemsOf[connectionId] = groups[groups.length - 1]!.items;
      }
      for (const item of Array.from(menu.querySelectorAll<HTMLButtonElement>(".start-model-item[data-model-id]"))) {
        const connectionId = item.getAttribute("data-connection-id") ?? "";
        const bucket = itemsOf[connectionId];
        if (!bucket) {
          continue;
        }
        bucket.push({
          id: item.getAttribute("data-model-id") ?? "",
          name: item.querySelector(".start-model-item-name")?.textContent?.trim() ?? "",
          current: item.getAttribute("aria-checked") === "true",
        });
      }
      return groups;
    },
    clickModelGroup: (connectionId) => {
      const row = document.querySelector<HTMLButtonElement>(
        `.start-model-group[data-connection-id="${CSS.escape(connectionId)}"]`,
      );
      if (!row) {
        return false;
      }
      row.click();
      return true;
    },
    clickModelItem: (connectionId, modelId) => {
      // drill-down: a model row only exists in the DOM while its
      // group's level is open — or on the root, when the model happens to be
      // one of the popular picks. Try the direct hit first; on a miss, open
      // that connection's level and retry once — the same two real clicks a
      // user would make, no synthetic store poke.
      const hit = () =>
        document.querySelector<HTMLButtonElement>(
          `.start-model-menu .start-model-item[data-connection-id="${CSS.escape(connectionId)}"][data-model-id="${CSS.escape(modelId)}"]`,
        );
      const button = hit();
      if (button) {
        button.click();
        return true;
      }
      const row = document.querySelector<HTMLButtonElement>(
        `.start-model-group[data-connection-id="${CSS.escape(connectionId)}"]`,
      );
      if (!row) {
        return false;
      }
      row.click();
      const retry = hit();
      if (!retry) {
        return false;
      }
      retry.click();
      return true;
    },
  };
}

/**
 * The real model-pill DOM accessor (design/slice-P7.15-cut.md §2.6 W4): same
 * laziness discipline as `realTranscriptDom`/`realTodoPanelDom`/
 * `realStartScreenDom` (safe to evaluate as a default parameter outside a
 * browser; tests always pass an explicit `modelPillDom` and never reach
 * this). `ModelPill` mounts at most once (only for the active tab,
 * `ActiveTabBody`), so this queries the document directly — same posture as
 * `realStartScreenDom` — rather than a `data-tab-id`-scoped query. Exported
 * for tests (the drill-down selector suite stubs `document` with a fake
 * node tree and drives THIS accessor, so a stale class name in the real
 * selector strings fails a test instead of a live smoke).
 */
export function realModelPillDom(): ModelPillDom {
  function root(): HTMLDivElement | null {
    return document.querySelector<HTMLDivElement>(".engine-model-menu") ?? document.querySelector<HTMLDivElement>(".model-pill");
  }
  function popover(): HTMLDivElement | null {
    return root()?.querySelector<HTMLDivElement>(".model-pill-popover") ?? null;
  }
  /** The native menu's row for a page, matched by its rendered NAME (the markup stamps no id on the two root rows). */
  function nativeRootRow(row: "model" | "effort"): HTMLButtonElement | null {
    const wanted = row === "model" ? "Model" : "Effort";
    const rows = Array.from(popover()?.querySelectorAll<HTMLButtonElement>(".model-pill-row") ?? []);
    return rows.find((candidate) => candidate.querySelector(".model-pill-row-name")?.textContent?.trim() === wanted) ?? null;
  }
  /** Attribute-identity click shared by the native model/effort pages — never an interpolated selector, never an index. */
  function nativeClickByAttribute(attribute: "data-model-id" | "data-effort", selector: string, value: string): boolean {
    const rows = Array.from(popover()?.querySelectorAll<HTMLButtonElement>(selector) ?? []);
    const target = rows.find((candidate) => candidate.getAttribute(attribute) === value);
    if (!target) {
      return false;
    }
    target.click();
    return true;
  }
  const native: NativeModelPillMenu = {
    visible: () => nativePage() !== null,
    page: () => nativePage(),
    effortRowVisible: () => nativeRootRow("effort") !== null,
    models: () =>
      Array.from(popover()?.querySelectorAll<HTMLButtonElement>(".model-pill-item[data-model-id]") ?? []).map(
        (item) => item.getAttribute("data-model-id") ?? "",
      ),
    efforts: () =>
      Array.from(popover()?.querySelectorAll<HTMLButtonElement>(".model-pill-item[data-effort]") ?? []).map(
        (item) => item.getAttribute("data-effort") ?? "",
      ),
    clickRootRow: (row) => {
      const target = nativeRootRow(row);
      if (!target) {
        return false;
      }
      target.click();
      return true;
    },
    clickBack: () => {
      const back = popover()?.querySelector<HTMLButtonElement>(".model-pill-back");
      if (!back) {
        return false;
      }
      back.click();
      return true;
    },
    clickModel: (id) => nativeClickByAttribute("data-model-id", ".model-pill-item[data-model-id]", id),
    clickEffort: (value) => nativeClickByAttribute("data-effort", ".model-pill-item[data-effort]", value),
  };
  /** The native page currently rendered, read from the explicit attribute (never from back-button text). */
  function nativePage(): "root" | "model" | "effort" | null {
    const attr = popover()?.getAttribute("data-model-pill-page");
    return attr === "root" || attr === "model" || attr === "effort" ? attr : null;
  }
  return {
    mounted: () => root() !== null,
    popoverOpen: () => popover() !== null,
    currentPage: () => {
      const pop = popover();
      if (!pop) {
        return "root";
      }
      // The page identity is stamped explicitly by the NATIVE menu
      // (`data-model-pill-page`) — read before any text-based fallback, so a
      // relabelled back button can never change which page this reads.
      const stamped = nativePage();
      if (stamped !== null) {
        return stamped;
      }
      // drill-down: when the popover renders the SHARED menu, the
      // level comes off its `data-level` attribute — group/effort mapped to
      // the public model/effort shape. Legacy fallback below keeps the
      // pre-drill popover pages working (and any popover without a menu).
      const menu = pop.querySelector(".start-model-menu");
      if (menu) {
        const level = menu.getAttribute("data-level");
        if (level === "group") {
          return "model";
        }
        if (level === "effort") {
          return "effort";
        }
        return "root";
      }
      const back = pop.querySelector(".model-pill-back");
      if (!back) {
        return "root";
      }
      return back.textContent?.trim() === "Effort" ? "effort" : "model";
    },
    manageDisabled: () => {
      const pop = popover();
      const button = pop?.querySelector<HTMLButtonElement>(".model-pill-manage");
      return button ? button.disabled : true;
    },
    clickChip: () => {
      root()?.querySelector<HTMLButtonElement>(".model-pill-chip")?.click();
    },
    clickRootRow: (row) => {
      const pop = popover();
      if (!pop) {
        return;
      }
      const wanted = row === "model" ? "Model" : "Effort";
      const rows = Array.from(pop.querySelectorAll<HTMLButtonElement>(".model-pill-row"));
      const target = rows.find((candidate) => candidate.querySelector(".model-pill-row-name")?.textContent?.trim() === wanted);
      target?.click();
    },
    clickItemAt: (index) => {
      const pop = popover();
      const items = pop?.querySelectorAll<HTMLButtonElement>(".model-pill-item");
      items?.[index]?.click();
    },
    // drill-down surface: the real popover renders the SHARED
    // `ModelDrillMenu` inside `.model-pill-popover`, so every query below is
    // scoped to that popover and matches raw `data-*` attribute values —
    // never an interpolated selector (a `"` in an id would break out).
    // Normalized with an explicit comparison, not `!== null` alone: when the
    // popover/root is absent the whole chain yields `undefined`, which a
    // bare `!== null` would misread as true.
    drillMenuVisible: () => (popover()?.querySelector(".start-model-menu") ?? null) !== null,
    drillMenuLevel: () => popover()?.querySelector(".start-model-menu")?.getAttribute("data-level") ?? null,
    drillMenuGroups: () =>
      Array.from(popover()?.querySelectorAll<HTMLButtonElement>(".start-model-menu .start-model-group") ?? []).map((row) => ({
        connectionId: row.getAttribute("data-connection-id") ?? "",
        count: Number(row.getAttribute("data-model-count") ?? "0"),
      })),
    drillMenuModels: () =>
      Array.from(
        popover()?.querySelectorAll<HTMLButtonElement>(".start-model-menu .start-model-item[data-model-id]") ?? [],
      ).map((item) => ({
        connectionId: item.getAttribute("data-connection-id") ?? "",
        modelId: item.getAttribute("data-model-id") ?? "",
      })),
    drillEffortRowVisible: () =>
      (popover()?.querySelector(".start-model-menu .start-model-effort-row") ?? null) !== null,
    clickDrillBack: () => {
      const back = popover()?.querySelector<HTMLButtonElement>(".start-model-menu .start-model-back");
      if (!back) {
        return false;
      }
      back.click();
      return true;
    },
    clickDrillGroup: (connectionId) => {
      const row = Array.from(
        popover()?.querySelectorAll<HTMLButtonElement>(".start-model-menu .start-model-group") ?? [],
      ).find((candidate) => candidate.getAttribute("data-connection-id") === connectionId);
      if (!row) {
        return false;
      }
      row.click();
      return true;
    },
    clickDrillModel: (connectionId, modelId) => {
      const row = Array.from(
        popover()?.querySelectorAll<HTMLButtonElement>(".start-model-menu .start-model-item[data-model-id]") ?? [],
      ).find((candidate) => candidate.getAttribute("data-connection-id") === connectionId && candidate.getAttribute("data-model-id") === modelId);
      if (!row) {
        return false;
      }
      row.click();
      return true;
    },
    clickDrillEffortRow: () => {
      const row = popover()?.querySelector<HTMLButtonElement>(".start-model-menu .start-model-effort-row");
      if (!row) {
        return false;
      }
      row.click();
      return true;
    },
    clickDrillEffort: (value) => {
      const row = Array.from(
        popover()?.querySelectorAll<HTMLButtonElement>(".start-model-menu .start-model-item[data-effort]") ?? [],
      ).find((candidate) => candidate.getAttribute("data-effort") === value);
      if (!row) {
        return false;
      }
      row.click();
      return true;
    },
    native,
  };
}

/**
 * The real ctx-popover DOM accessor (design F12 W4): same laziness
 * discipline as `realModelPillDom` (safe to evaluate as a default parameter
 * outside a browser; tests always pass an explicit `ctxPopoverDom` and never
 * reach this). `CtxPopover` mounts at most once (only inside the active
 * tab's `Composer`, gated on `ctxPercent !== null`), so this queries the
 * document directly — same posture as `realModelPillDom`/`realStartScreenDom`
 * — rather than a `data-tab-id`-scoped query.
 */
function realCtxPopoverDom(): CtxPopoverDom {
  function trigger(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(".composer-ctx-meter");
  }
  function panel(): HTMLDivElement | null {
    return document.querySelector<HTMLDivElement>(".ctx-popover");
  }
  return {
    mounted: () => trigger() !== null,
    open: () => panel() !== null,
    clickTrigger: () => {
      trigger()?.click();
    },
    percentText: () => trigger()?.textContent?.trim() ?? null,
    headline: () => panel()?.querySelector(".ctx-popover-headline")?.textContent?.trim() ?? null,
    // Category rows only: the "Free in window" row shares the row class but is
    // not part of the breakdown, and its percent is a share of the BUDGET.
    rows: () =>
      Array.from(panel()?.querySelectorAll<HTMLDivElement>(".ctx-popover-rows > .ctx-popover-row") ?? []).map((row) => {
        const label = row.querySelector(".ctx-popover-row-label")?.textContent?.trim() ?? "";
        const percentText = row.querySelector(".ctx-popover-row-percent")?.textContent?.trim() ?? "";
        const percent = Number.parseFloat(percentText);
        const tokens = Number.parseInt(row.dataset.tokens ?? "", 10);
        return { label, percent: Number.isFinite(percent) ? percent : 0, tokens: Number.isFinite(tokens) ? tokens : 0 };
      }),
    contextExpanded: () => panel()?.querySelector(".ctx-popover-header-toggle")?.getAttribute("aria-expanded") === "true",
    clickContextToggle: () => {
      panel()?.querySelector<HTMLButtonElement>(".ctx-popover-header-toggle")?.click();
    },
    sessionLineVisible: () => (panel()?.querySelector(".ctx-popover-session") ?? null) !== null,
  };
}

/**
 * The real Agent-card DOM accessor (design §4 W4): same laziness discipline
 * as `realCtxPopoverDom`/`realTodoPanelDom` (safe to evaluate as a default
 * parameter outside a browser; tests always pass an explicit `agentCardDom`
 * and never reach this). Scoped to the SAME `data-tab-id`-tagged
 * `.message-list` node `realTranscriptDom`/`realTodoPanelDom` guard on, so a
 * mismatched/stale active tab never leaks a different tab's card; the card
 * itself is located by the `data-tool-call-id` `ToolCallCard.tsx` now stamps
 * on its root (§4 W4's one product-code hook, same posture as
 * `MessageList`'s own `data-tab-id`).
 */
function realAgentCardDom(): AgentCardDom {
  return {
    state(tabId, toolCallId) {
      const containers = document.querySelectorAll<HTMLDivElement>(
        `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      const container = containers.length === 1 ? containers[0] : null;
      const card =
        container?.querySelector<HTMLDivElement>(`.tool-call-card[data-tool-call-id="${CSS.escape(toolCallId)}"]`) ??
        null;
      if (!card) {
        return null;
      }
      const plaque = card.querySelector<HTMLButtonElement>(".subagent-prompt-plaque");
      return {
        // A card only ever grows a `.tool-call-body` child while user-expanded
        // (ToolCallCard.tsx's own `{expanded && (...)}` guard) — mirrors that
        // condition rather than re-deriving it from status.
        expanded: card.querySelector(".tool-call-body") !== null,
        // No plaque rendered (no prompt text at all, or the card is still
        // collapsed) reads as collapsed — there is nothing expanded to see.
        promptCollapsed: plaque === null ? true : plaque.getAttribute("aria-expanded") !== "true",
        feedRowCount: card.querySelectorAll(".subagent-activity-row").length,
        resultRendered: card.querySelector(".tool-call-agent-result") !== null,
      };
    },
    clickToggle(tabId, toolCallId) {
      const containers = document.querySelectorAll<HTMLDivElement>(
        `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      const container = containers.length === 1 ? containers[0] : null;
      const card =
        container?.querySelector<HTMLDivElement>(`.tool-call-card[data-tool-call-id="${CSS.escape(toolCallId)}"]`) ??
        null;
      const toggle = card?.querySelector<HTMLButtonElement>(".tool-call-toggle") ?? null;
      if (!toggle) {
        return false;
      }
      toggle.click();
      return true;
    },
  };
}

/**
 * The real Try-again-button DOM accessor (W8-FIX #2): same laziness
 * discipline as `realAgentCardDom` (safe to evaluate as a default parameter
 * outside a browser; tests always pass an explicit `tryAgainButtonDom` and
 * never reach this). Scoped to the SAME `data-tab-id`-tagged `.message-list`
 * node `realAgentCardDom` guards on; the `loop_end` block itself is located
 * by `data-block-id` (MessageList.tsx stamps it on every `loop_end` block,
 * same posture as `ToolCallCard`'s `data-tool-call-id`). `state`'s `count`
 * deliberately isn't collapsed to a boolean here either — this accessor is
 * the one place that would notice a rendering bug that painted the button
 * twice.
 */
function realTryAgainButtonDom(): TryAgainButtonDom {
  function block(tabId: string, blockId: string): HTMLElement | null {
    const containers = document.querySelectorAll<HTMLDivElement>(
      `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
    );
    const container = containers.length === 1 ? containers[0] : null;
    return container?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`) ?? null;
  }
  return {
    state(tabId, blockId) {
      const el = block(tabId, blockId);
      if (!el) {
        return null;
      }
      const buttons = el.querySelectorAll<HTMLButtonElement>(".retry-try-again-button");
      const only = buttons.length === 1 ? buttons[0]! : null;
      return {
        count: buttons.length,
        visible: only !== null && only.offsetParent !== null,
        enabled: only !== null && !only.disabled,
      };
    },
    click(tabId, blockId) {
      const el = block(tabId, blockId);
      const buttons = el?.querySelectorAll<HTMLButtonElement>(".retry-try-again-button") ?? [];
      if (buttons.length !== 1) {
        return false;
      }
      buttons[0]!.click();
      return true;
    },
  };
}

/**
 * The real child-close DOM accessor (S8.3): same lazy-query
 * discipline as every `real*Dom` above — nothing global is touched until
 * `click` runs. Unscoped by tabId on purpose: only the ACTIVE tab is mounted
 * (tab-context.tsx), and `childCloseClick` checks that the caller's tab IS
 * the active one before ever reaching here, so a document-wide query cannot
 * land on another tab's pane.
 */
function realChildCloseDom(): ChildCloseDom {
  return {
    click() {
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        ".child-breadcrumb-master, .child-split-head-close",
      );
      if (buttons.length !== 1) {
        return false;
      }
      buttons[0]!.click();
      return true;
    },
  };
}

/**
 * The real Split-entry DOM accessor (S9.4): same lazy-query,
 * document-wide-because-only-the-active-tab-is-mounted discipline as
 * `realChildCloseDom` above.
 */
function realChildSplitDom(): ChildSplitDom {
  return {
    click() {
      const buttons = document.querySelectorAll<HTMLButtonElement>(".child-breadcrumb-split");
      if (buttons.length !== 1) {
        return false;
      }
      buttons[0]!.click();
      return true;
    },
  };
}

/**
 * The real Workflow-steps DOM accessor (slice S4): same laziness/
 * scoping discipline as `realAgentCardDom` above — the card itself is
 * located by `.tool-call-card[data-tool-call-id]` inside the active tab's
 * `.message-list[data-tab-id]`. Step rows are matched by their own rendered
 * `.workflow-step-id` text (the button carries no separate data attribute
 * for it — `ToolCallCard.tsx`'s own markup, byte-untouched here), the same
 * "read what the product already renders" posture as every other `real*Dom`
 * accessor in this file. `failure` reads the `.workflow-step-
 * failure-label`/`-text` pair the same way — present only while a step
 * carrying a failure record is the selected one (`ToolCallCard.tsx`'s own
 * gate), absent otherwise.
 */
function realWorkflowStepsDom(): WorkflowStepsDom {
  function card(tabId: string, toolCallId: string): HTMLElement | null {
    const containers = document.querySelectorAll<HTMLDivElement>(
      `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
    );
    const container = containers.length === 1 ? containers[0] : null;
    return (
      container?.querySelector<HTMLElement>(`.tool-call-card[data-tool-call-id="${CSS.escape(toolCallId)}"]`) ?? null
    );
  }
  function stepButtons(tabId: string, toolCallId: string): HTMLButtonElement[] {
    const el = card(tabId, toolCallId);
    return Array.from(el?.querySelectorAll<HTMLButtonElement>(".workflow-step-button") ?? []);
  }
  return {
    state(tabId, toolCallId) {
      const el = card(tabId, toolCallId);
      if (!el) {
        return null;
      }
      const rows = stepButtons(tabId, toolCallId).map((button) => ({
        stepId: button.querySelector(".workflow-step-id")?.textContent?.trim() ?? "",
        selected: button.getAttribute("aria-pressed") === "true",
        meta: button.querySelector(".workflow-step-meta")?.textContent?.trim() ?? "",
      }));
      const activityRows = Array.from(
        el.querySelectorAll<HTMLLIElement>(".workflow-activity-feed .subagent-activity-row"),
      ).map((row) => row.textContent?.trim() ?? "");
      const failureLabel = el.querySelector<HTMLElement>(".workflow-step-failure-label");
      const failureText = el.querySelector<HTMLElement>(".workflow-step-failure-text");
      const failure =
        failureLabel !== null && failureText !== null
          ? { kind: failureLabel.textContent?.trim() ?? "", text: failureText.textContent?.trim() ?? "" }
          : null;
      return { rows, activityRows, failure };
    },
    click(tabId, toolCallId, stepId) {
      const matches = stepButtons(tabId, toolCallId).filter(
        (button) => (button.querySelector(".workflow-step-id")?.textContent?.trim() ?? "") === stepId,
      );
      if (matches.length !== 1) {
        return false;
      }
      matches[0]!.click();
      return true;
    },
  };
}

/**
 * The real Workflow-map DOM accessor: same laziness/scoping
 * discipline as `realWorkflowStepsDom` above — the card itself is located by
 * `.tool-call-card[data-tool-call-id]` inside the active tab's
 * `.message-list[data-tab-id]`. Nodes are identified by their own
 * `data-step-id` attribute (added beside `substatus-<kind>` by this task —
 * the only prior id carrier was the CLIPPED `workflowMapLabel` text), edges
 * by their own `data-from`/`data-to`; the kind comes off the class via the
 * same regex shape `realMcpPaneDom`'s `dotMatch` uses. `togglePresent`
 * demands EXACTLY one `.workflow-map-toggle` — zero is an honest reading
 * (single-step run, or the card collapsed: the whole body unmounts), two
 * would mean the probe cannot tell which toggle is real.
 */
function realWorkflowMapDom(): WorkflowMapDom {
  function card(tabId: string, toolCallId: string): HTMLElement | null {
    const containers = document.querySelectorAll<HTMLDivElement>(
      `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
    );
    const container = containers.length === 1 ? containers[0] : null;
    return (
      container?.querySelector<HTMLElement>(`.tool-call-card[data-tool-call-id="${CSS.escape(toolCallId)}"]`) ?? null
    );
  }
  return {
    state(tabId, toolCallId) {
      const el = card(tabId, toolCallId);
      if (!el) {
        return null;
      }
      const toggles = el.querySelectorAll<HTMLElement>(".workflow-map-toggle");
      const togglePresent = toggles.length === 1;
      const open = togglePresent ? toggles[0]!.getAttribute("aria-expanded") === "true" : false;
      const nodes = Array.from(el.querySelectorAll<SVGGElement>(".workflow-map-node")).map((node) => ({
        stepId: node.getAttribute("data-step-id") ?? "",
        kind: /substatus-([a-z_]+)/.exec(node.getAttribute("class") ?? "")?.[1] ?? "",
        selected: node.getAttribute("aria-pressed") === "true",
      }));
      const edges = Array.from(el.querySelectorAll<SVGPathElement>(".workflow-map-edge")).map((edge) => ({
        from: edge.getAttribute("data-from") ?? "",
        to: edge.getAttribute("data-to") ?? "",
      }));
      return { togglePresent, open, nodes, edges };
    },
    clickToggle(tabId, toolCallId) {
      const toggles = Array.from(card(tabId, toolCallId)?.querySelectorAll<HTMLElement>(".workflow-map-toggle") ?? []);
      if (toggles.length !== 1) {
        return false;
      }
      toggles[0]!.click();
      return true;
    },
  };
}

/**
 * The real Workflow-ticks DOM accessor: probe-only (the ticks
 * are store-driven, not interactive — there is no click to proxy), reading
 * the collapsed header's `.workflow-ticks` strip straight off the DOM. The
 * strip mounts only while the card is collapsed AND the run has steps
 * (`WorkflowCollapsedTicks`'s own gate), so `present: false` on an expanded
 * card is the honest reading, not a miss.
 */
function realWorkflowTicksDom(): WorkflowTicksDom {
  function card(tabId: string, toolCallId: string): HTMLElement | null {
    const containers = document.querySelectorAll<HTMLDivElement>(
      `.message-list[data-tab-id="${CSS.escape(tabId)}"]`,
    );
    const container = containers.length === 1 ? containers[0] : null;
    return (
      container?.querySelector<HTMLElement>(`.tool-call-card[data-tool-call-id="${CSS.escape(toolCallId)}"]`) ?? null
    );
  }
  return {
    state(tabId, toolCallId) {
      const el = card(tabId, toolCallId);
      if (!el) {
        return null;
      }
      const strip = el.querySelector<HTMLElement>(".workflow-ticks");
      if (!strip) {
        return { present: false, label: "", kinds: [] };
      }
      const kinds = Array.from(strip.querySelectorAll<HTMLElement>(".workflow-tick")).map(
        (tick) => /substatus-([a-z_]+)/.exec(tick.getAttribute("class") ?? "")?.[1] ?? "",
      );
      return { present: true, label: strip.getAttribute("aria-label")?.trim() ?? "", kinds };
    },
  };
}

/**
 * The real MCP-pane DOM accessor (design §4 W4): queries live at call time,
 * same laziness discipline as `realSettingsDom` (safe to evaluate as a
 * default parameter outside a browser; tests always pass an explicit
 * `mcpPaneDom` and never reach this). `.mcp-pane` only ever mounts while
 * Settings is open with the "mcp" pane selected (`SettingsScreen.tsx`'s own
 * `{activePane === "mcp" && <McpServersPane/>}` guard), so `mounted()` is an
 * unambiguous reading.
 */
export function realMcpPaneDom(): McpPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".mcp-pane");
  }
  function rowEl(name: string): HTMLLIElement | null {
    return pane()?.querySelector<HTMLLIElement>(`.mcp-row[data-mcp-name="${CSS.escape(name)}"]`) ?? null;
  }
  function parseRow(li: HTMLLIElement): McpPaneRowState {
    const dotMatch = /\bmcp-dot-([a-z]+)\b/.exec(li.className);
    const dotKind = dotMatch ? dotMatch[1]! : "off";
    // The source badge is the first `.mcp-badge` on line 1 that ISN'T the
    // tools-count badge (`sourceBadgeLabel` renders "Project"/"User"/"Compat",
    // which lower-cases to the exact `McpConfigSource` literal — no separate
    // data attribute needed for this one).
    const sourceBadge = li.querySelector<HTMLElement>(".mcp-row-line1 .mcp-badge:not(.mcp-badge-tools)");
    const source = (sourceBadge?.textContent ?? "").trim().toLowerCase() as McpConfigSource;
    const toolsBadgeEl = li.querySelector<HTMLElement>(".mcp-badge-tools");
    const line2 = li.querySelector<HTMLElement>(".mcp-row-line2");
    return {
      name: li.getAttribute("data-mcp-name") ?? "",
      source,
      // Disabled is the ONE dot state that can never carry a live/neutral
      // status (`describeMcpConfigRow`'s first branch) — so this is a
      // byte-parity readback of the product's own enabled/disabled split,
      // not a re-derivation of it.
      enabled: dotKind !== "off",
      dotKind,
      toolsBadge: toolsBadgeEl ? (toolsBadgeEl.textContent ?? "").trim() : null,
      // The row's own `title` attribute carries the EXACT `commandLine` string
      // (McpRowItem.tsx) — reading it avoids re-parsing the rendered
      // `"<transport> · <commandLine>"` text, which would break on a
      // commandLine containing " · ".
      commandLine: line2?.getAttribute("title") ?? "",
    };
  }
  function importDialog(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".mcp-import-dialog");
  }
  function formDialog(): HTMLElement | null {
    return document.querySelector<HTMLElement>("dialog.mcp-form-dialog:not(.mcp-import-dialog)");
  }
  /** The `.settings-field` whose own `.settings-field-label` text matches — same structural identification a sighted user relies on (SubagentsPane precedent). */
  function formField(label: string): HTMLElement | null {
    for (const field of formDialog()?.querySelectorAll<HTMLElement>(".settings-field, .ak-field") ?? []) {
      if (field.querySelector(".settings-field-label, .ak-field__label")?.textContent?.trim() === label) {
        return field;
      }
    }
    return null;
  }
  /** The radio input for `group`/`value`, or `null` when absent OR disabled (never click a disabled Project radio and report success). */
  function formRadio(group: string, value: string): HTMLInputElement | null {
    for (const input of formDialog()?.querySelectorAll<HTMLInputElement>(`input[name="${group}"]`) ?? []) {
      if (input.disabled) {
        continue;
      }
      const labelText = (input.closest("label")?.textContent ?? "").toLowerCase();
      if (labelText.includes(value)) {
        return input;
      }
    }
    return null;
  }
  function candidateRow(name: string): HTMLLabelElement | null {
    return importDialog()?.querySelector<HTMLLabelElement>(`.mcp-import-row[data-mcp-import-name="${CSS.escape(name)}"]`) ?? null;
  }
  function consentInput(): HTMLInputElement | null {
    return importDialog()?.querySelector<HTMLInputElement>('.mcp-consent-row input[type="checkbox"]') ?? null;
  }
  return {
    mounted: () => pane() !== null,
    rows: () => Array.from(pane()?.querySelectorAll<HTMLLIElement>(".mcp-row") ?? []).map(parseRow),
    rowEnabled: (name) => {
      const li = rowEl(name);
      return li ? parseRow(li).enabled : undefined;
    },
    clickRowToggle: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>('[role="switch"]');
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    // `:scope > .mcp-problem-strip` deliberately excludes the import dialog's
    // OWN scan-problem strips (`.mcp-import-dialog .mcp-dialog-body
    // .mcp-problem-strip`), which share the same class but are a distinct list
    // (design §4 W4 probe: `problems` counts the main pane's config problems).
    problemCount: () => pane()?.querySelectorAll(":scope > .mcp-problem-strip").length ?? 0,
    importOpen: () => importDialog() !== null,
    importScanLoaded: () =>
      importDialog()?.querySelector('.mcp-dialog-body[data-mcp-scan-loaded="true"]') !== null,
    importCandidates: () =>
      Array.from(importDialog()?.querySelectorAll<HTMLLabelElement>(".mcp-import-row") ?? []).map((label) => ({
        harness: (label.getAttribute("data-mcp-import-harness") ?? "") as McpHarnessKind,
        name: label.getAttribute("data-mcp-import-name") ?? "",
        checked: label.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked ?? false,
        alreadyConfigured: label.getAttribute("data-mcp-import-already") === "true",
      })),
    consentChecked: () => consentInput()?.checked ?? false,
    setCandidateChecked: (name, checked) => {
      const input = candidateRow(name)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!input) {
        return false;
      }
      if (input.checked !== checked) {
        input.click();
      }
      return true;
    },
    setConsentChecked: (checked) => {
      const input = consentInput();
      if (input && input.checked !== checked) {
        input.click();
      }
    },
    clickImportButton: () => {
      document
        .querySelector<HTMLButtonElement>('.mcp-pane .mcp-pane-actions [aria-label="Import MCP servers"]')
        ?.click();
    },
    clickApplyButton: () => {
      const button = importDialog()?.querySelector<HTMLButtonElement>(".mcp-dialog-actions .ak-btn--primary");
      if (!button || button.disabled) {
        return false;
      }
      button.click();
      return true;
    },
    importResultsSignature: () =>
      Array.from(importDialog()?.querySelectorAll(".mcp-import-result") ?? [])
        .map((el) => el.textContent ?? "")
        .join("|"),
    formOpen: () => formDialog() !== null,
    clickAddServerButton: () => {
      document.querySelector<HTMLButtonElement>('.mcp-pane .mcp-pane-actions [aria-label="Add MCP server"]')?.click();
    },
    setFormText: (label, value) => {
      const field = formField(label);
      if (!field) {
        return false;
      }
      const input = field.querySelector<HTMLInputElement>("input");
      if (input) {
        setNativeInputValue(input, value);
        return true;
      }
      const textarea = field.querySelector<HTMLTextAreaElement>("textarea");
      if (textarea) {
        setNativeTextAreaValue(textarea, value);
        return true;
      }
      return false;
    },
    formTextValue: (label) => {
      const field = formField(label);
      const input = field?.querySelector<HTMLInputElement>("input");
      if (input) {
        return input.value;
      }
      return field?.querySelector<HTMLTextAreaElement>("textarea")?.value ?? null;
    },
    clickFormRadio: (group, value) => {
      const input = formRadio(group, value);
      // `HTMLElement.click()` returns undefined, so an optional-chain
      // `?.click() ?? false` would report failure for every PRESENT radio —
      // check presence explicitly, skip the click when already checked (a
      // no-op re-click would fire the group's onChange needlessly), and
      // report success only for a usable (present, enabled) input.
      if (!input) {
        return false;
      }
      if (!input.checked) {
        input.click();
      }
      return true;
    },
    formRadioChecked: (group, value) => formRadio(group, value)?.checked ?? false,
    clickFormSubmit: () => {
      const button = formDialog()?.querySelector<HTMLButtonElement>(".mcp-dialog-actions .ak-btn--primary");
      if (!button || button.disabled) {
        return false;
      }
      button.click();
      return true;
    },
    formErrorText: () => formDialog()?.querySelector(".mcp-problem-strip")?.textContent?.trim() ?? null,
  };
}

/**
 * The real Skills-pane DOM accessor (design §5 W4): queries live at call
 * time, same laziness discipline as `realMcpPaneDom` (safe to evaluate as a
 * default parameter outside a browser; tests always pass an explicit
 * `skillsPaneDom` and never reach this). `.skills-pane` only ever mounts
 * while Settings is open with the "skills" pane selected (`SettingsScreen
 * .tsx`'s own `{activePane === "skills" && <SkillsPane/>}` guard), so
 * `mounted()` is an unambiguous reading.
 */
export function realSkillsPaneDom(): SkillsPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".skills-pane");
  }
  function rowEl(name: string): HTMLLIElement | null {
    return pane()?.querySelector<HTMLLIElement>(`.skills-row[data-skill-name="${CSS.escape(name)}"]`) ?? null;
  }
  function parseRow(li: HTMLLIElement): SkillsPaneRowState {
    return {
      name: li.getAttribute("data-skill-name") ?? "",
      sourceKind: (li.getAttribute("data-skill-source") ?? "") as SkillsPaneRowState["sourceKind"],
      // Read straight off the row's own `data-skill-enabled` attribute
      // (`SkillRowItem`) rather than the switch's `aria-checked` — a
      // read-only plugin row carries NO switch at all, so this stays a
      // valid reading (byte-parity with the snapshot's own `enabled` field)
      // even for a row `hasToggle` reports `false` for.
      enabled: li.getAttribute("data-skill-enabled") === "true",
      hasToggle: li.querySelector('[role="switch"]') !== null,
    };
  }
  function importDialog(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".skills-import-dialog");
  }
  function candidateRow(id: string): HTMLLabelElement | null {
    return importDialog()?.querySelector<HTMLLabelElement>(`.mcp-import-row[data-skills-import-id="${CSS.escape(id)}"]`) ?? null;
  }
  return {
    mounted: () => pane() !== null,
    rows: () => Array.from(pane()?.querySelectorAll<HTMLLIElement>(".skills-row") ?? []).map(parseRow),
    rowEnabled: (name) => {
      const li = rowEl(name);
      return li ? parseRow(li).enabled : undefined;
    },
    rowExists: (name) => rowEl(name) !== null,
    clickRowToggle: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>('[role="switch"]');
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    clickRowDelete: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>(`[aria-label="Delete ${CSS.escape(name)}"]`);
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    confirmDeleteVisible: (name) => (rowEl(name)?.querySelector(".mcp-confirm-row") ?? null) !== null,
    clickRowConfirmDelete: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>(".mcp-confirm-row .ak-btn--danger");
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    // `:scope > .skills-problem-strip` deliberately excludes the import
    // dialog's OWN scan-problem strips (`.mcp-import-dialog .mcp-dialog-body
    // .mcp-problem-strip`, an UNPREFIXED class shared with the main pane's
    // strip but never carrying `skills-problem-strip`) — same distinct-list
    // discipline as `McpPaneDom.problemCount`.
    problemCount: () => pane()?.querySelectorAll(":scope > .skills-problem-strip").length ?? 0,
    importOpen: () => importDialog() !== null,
    importScanLoaded: () =>
      importDialog()?.querySelector('.mcp-dialog-body[data-skills-scan-loaded="true"]') !== null,
    importCandidates: () =>
      Array.from(importDialog()?.querySelectorAll<HTMLLabelElement>(".mcp-import-row") ?? []).map((label) => ({
        id: label.getAttribute("data-skills-import-id") ?? "",
        harness: (label.getAttribute("data-skills-import-harness") ?? "") as SkillHarnessKind,
        name: label.getAttribute("data-skills-import-name") ?? "",
        checked: label.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked ?? false,
        needsConversion: label.getAttribute("data-skills-import-needs-conversion") === "true",
        alreadyPresent: label.getAttribute("data-skills-import-already") === "true",
      })),
    setCandidateChecked: (id, checked) => {
      const input = candidateRow(id)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!input) {
        return false;
      }
      if (input.checked !== checked) {
        input.click();
      }
      return true;
    },
    clickImportButton: () => {
      document.querySelector<HTMLButtonElement>('.skills-pane .skills-icon-button[aria-label="Import skills"]')?.click();
    },
    clickApplyButton: () => {
      const button = importDialog()?.querySelector<HTMLButtonElement>(".mcp-dialog-actions .ak-btn--primary");
      if (!button || button.disabled) {
        return false;
      }
      button.click();
      return true;
    },
    importResultsSignature: () =>
      Array.from(importDialog()?.querySelectorAll(".mcp-import-result") ?? [])
        .map((el) => el.textContent ?? "")
        .join("|"),
  };
}

/**
 * Sets a value on a React-controlled `<input>` the way a real keystroke would
 * (design §5 W4): a plain `input.value = x` assignment is invisible to React
 * (it tracks the DOM property through its own descriptor, not the raw
 * setter), so a subsequent `input` event fires with the STALE value and the
 * component's `onChange` never runs. Calling the native `HTMLInputElement`
 * value setter first, then dispatching a real bubbling `input` event, is the
 * standard workaround — the manual-add form's `toolInput`/`patternInput` are
 * local `useState`, with no store action this facade could call instead (same
 * "drive the real DOM" posture as `ModelPillDom`'s click methods).
 */
function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Sets a value on a React-controlled `<textarea>` the way a real keystroke
 * would — same rationale/mechanism as `setNativeInputValue` above, just over
 * `HTMLTextAreaElement`'s own value descriptor (a distinct prototype from
 * `HTMLInputElement`, so the native setter must be looked up separately).
 */
function setNativeTextAreaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter) {
    setter.call(textarea, value);
  } else {
    textarea.value = value;
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Sets a value on a React-controlled `<select>` the way a real option-pick
 * would (W12): unlike `<input>`/`<textarea>`, React does not patch
 * `HTMLSelectElement.prototype.value` with its own tracked setter (a select's
 * value is derived from its `<option>` children, not a single text property
 * React needs to "un-stick"), so a plain `select.value = x` assignment is
 * already visible; the native `change` event (not `input`) is what a
 * `<select>`'s own `onChange` listens for.
 */
function setNativeSelectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Parses `formatEffectiveToolsLine`'s rendered caption ("Effective tools: a, b, c" / "Effective tools: none") back into an array; `null` propagates a missing/absent line (SubagentsPane.tsx's own helper is the format oracle — this is its exact inverse). */
function parseEffectiveToolsLine(line: string | null): string[] | null {
  if (line === null) {
    return null;
  }
  const prefix = "Effective tools: ";
  const rest = line.startsWith(prefix) ? line.slice(prefix.length) : line;
  if (rest === "none") {
    return [];
  }
  return rest.split(", ").filter((tool) => tool.length > 0);
}

/**
 * The real Subagents-pane DOM accessor (design §4 W4): queries live at call
 * time, same laziness discipline as `realSkillsPaneDom` (safe to evaluate as a
 * default parameter outside a browser; tests always pass an explicit
 * `subagentsPaneDom` and never reach this). `.subagents-pane` only ever mounts
 * while Settings is open with the "subagents" pane selected (`SettingsScreen
 * .tsx`'s own guard), so `mounted()` is an unambiguous reading. The Name/
 * Description fields carry no `aria-label`/`id` (SubagentsPane.tsx W3's own
 * markup) — `fieldByLabel` walks to the `.settings-field` whose own
 * `.settings-field-label` text matches, the same structural identification a
 * sighted user relies on.
 */
export function realSubagentsPaneDom(): SubagentsPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".subagents-pane");
  }
  function rowEl(name: string): HTMLLIElement | null {
    return pane()?.querySelector<HTMLLIElement>(`.skills-row[data-subagent-name="${CSS.escape(name)}"]`) ?? null;
  }
  function parseRow(li: HTMLLIElement): SubagentsPaneRowState {
    return {
      name: li.getAttribute("data-subagent-name") ?? "",
      sourceKind: (li.getAttribute("data-subagent-source") ?? "") as SubagentSourceKind,
      toolsBadge: li.querySelector(".subagents-badge-tools")?.textContent ?? "",
      // "" (not null) when the row pins no model — the badge is absent by
      // construction for a profile that inherits the parent's.
      model: li.querySelector(".subagents-badge-model")?.textContent?.trim() ?? "",
      description: li.querySelector(".mcp-row-line2")?.textContent ?? "",
      // Only a User-group row renders a `.mcp-row-controls` cell at all
      // (design §2-D2 — built-in/plugin rows render NO mutation affordance).
      editable: li.querySelector(".mcp-row-controls") !== null,
    };
  }
  function dialog(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".subagents-editor-dialog");
  }
  function fieldByLabel(labelText: string): HTMLElement | null {
    const fields = Array.from(dialog()?.querySelectorAll<HTMLElement>(".settings-field, .ak-field") ?? []);
    return fields.find((el) => el.querySelector(".settings-field-label, .ak-field__label")?.textContent?.trim() === labelText) ?? null;
  }
  function nameInput(): HTMLInputElement | null {
    return fieldByLabel("Name")?.querySelector<HTMLInputElement>("input") ?? null;
  }
  function descriptionInput(): HTMLInputElement | null {
    return fieldByLabel("Description")?.querySelector<HTMLInputElement>("input") ?? null;
  }
  function modelInput(): HTMLSelectElement | null {
    return fieldByLabel("Model")?.querySelector<HTMLSelectElement>("select") ?? null;
  }
  function bodyTextarea(): HTMLTextAreaElement | null {
    return fieldByLabel("System prompt (body)")?.querySelector<HTMLTextAreaElement>("textarea") ?? null;
  }
  function toolChips(): HTMLLabelElement[] {
    return Array.from(dialog()?.querySelectorAll<HTMLLabelElement>(".subagents-tool-chip") ?? []);
  }
  function saveButton(): HTMLButtonElement | null {
    return dialog()?.querySelector<HTMLButtonElement>(".mcp-dialog-actions .ak-btn--primary") ?? null;
  }
  return {
    mounted: () => pane() !== null,
    rows: () => Array.from(pane()?.querySelectorAll<HTMLLIElement>(".skills-row") ?? []).map(parseRow),
    rowExists: (name) => rowEl(name) !== null,
    clickCreateButton: () => {
      document.querySelector<HTMLButtonElement>('.subagents-pane [aria-label="Create subagent"]')?.click();
    },
    clickRowEdit: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>(`[aria-label="Edit ${CSS.escape(name)}"]`);
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    clickRowDelete: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>(`[aria-label="Delete ${CSS.escape(name)}"]`);
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    confirmDeleteVisible: (name) => (rowEl(name)?.querySelector(".mcp-confirm-row") ?? null) !== null,
    clickRowConfirmDelete: (name) => {
      const button = rowEl(name)?.querySelector<HTMLButtonElement>(".mcp-confirm-row .ak-btn--danger");
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    // `:scope > .skills-problem-strip` — SubagentsPane.tsx reuses the SAME
    // `.skills-problem-strip`/`.mcp-problem-strip` CSS vocabulary as SkillsPane
    // (no subagents-specific problem-strip class exists), so this scopes to
    // direct children of `.subagents-pane` (there is no import dialog on this
    // pane to accidentally include, unlike `SkillsPaneDom.problemCount`).
    problemCount: () => pane()?.querySelectorAll(":scope > .skills-problem-strip").length ?? 0,
    editorOpen: () => dialog() !== null,
    editorMode: () => {
      const label = dialog()?.getAttribute("aria-label");
      if (label === "Create subagent") {
        return "create";
      }
      if (label === "Edit subagent") {
        return "edit";
      }
      return null;
    },
    editorTab: () => {
      const selected = dialog()?.querySelector<HTMLButtonElement>('.subagents-editor-tab[aria-selected="true"]');
      const text = selected?.textContent?.trim();
      return text === "Preview" ? "preview" : text === "Edit" ? "edit" : null;
    },
    clickEditTab: () => {
      const tabs = Array.from(dialog()?.querySelectorAll<HTMLButtonElement>(".subagents-editor-tab") ?? []);
      const tab = tabs.find((el) => el.textContent?.trim() === "Edit");
      if (!tab) {
        return false;
      }
      tab.click();
      return true;
    },
    clickPreviewTab: () => {
      const tabs = Array.from(dialog()?.querySelectorAll<HTMLButtonElement>(".subagents-editor-tab") ?? []);
      const tab = tabs.find((el) => el.textContent?.trim() === "Preview");
      if (!tab) {
        return false;
      }
      tab.click();
      return true;
    },
    fieldValues: () => {
      if (dialog() === null) {
        return null;
      }
      return {
        name: nameInput()?.value ?? "",
        description: descriptionInput()?.value ?? "",
        tools: toolChips()
          .filter((chip) => chip.classList.contains("subagents-tool-chip-selected"))
          .map((chip) => chip.textContent?.trim() ?? ""),
        body: bodyTextarea()?.value ?? "",
        model: modelInput()?.value ?? "",
      };
    },
    setModel: (value) => {
      const input = modelInput();
      if (!input) {
        return false;
      }
      if (![...input.options].some((option) => option.value === value && !option.disabled)) return false;
      setNativeSelectValue(input, value);
      return true;
    },
    setName: (value) => {
      const input = nameInput();
      if (!input) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    setDescription: (value) => {
      const input = descriptionInput();
      if (!input) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    setBody: (value) => {
      const textarea = bodyTextarea();
      if (!textarea) {
        return false;
      }
      setNativeTextAreaValue(textarea, value);
      return true;
    },
    setTools: (tools) => {
      if (dialog() === null) {
        return false;
      }
      const wanted = new Set(tools);
      for (const chip of toolChips()) {
        const tool = chip.textContent?.trim() ?? "";
        const checkbox = chip.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!checkbox) {
          continue;
        }
        if (checkbox.checked !== wanted.has(tool)) {
          checkbox.click();
        }
      }
      return true;
    },
    previewLoading: () => dialog()?.querySelector('.subagents-preview-pane[data-subagents-preview-loading="true"]') !== null,
    previewPromptText: () => dialog()?.querySelector(".subagents-preview-prompt")?.textContent ?? null,
    previewToolsLine: () => dialog()?.querySelector(".subagents-preview-tools")?.textContent ?? null,
    canSave: () => {
      const button = saveButton();
      return button !== null && !button.disabled;
    },
    clickSave: () => {
      const button = saveButton();
      if (!button || button.disabled) {
        return false;
      }
      button.click();
      return true;
    },
    clickCancel: () => {
      const buttons = Array.from(dialog()?.querySelectorAll<HTMLButtonElement>(".mcp-dialog-actions button") ?? []);
      buttons.find((el) => el.textContent?.trim() === "Cancel")?.click();
    },
    errorText: () => {
      const warning = dialog()?.querySelector(".settings-env-warning");
      if (!warning) {
        return null;
      }
      // The error string is the div's own leading text node (React renders a
      // plain-string child directly); the optional `.subagents-issue-list`
      // that may follow it is read separately by `issues()`.
      const textNode = Array.from(warning.childNodes).find((node) => node.nodeType === Node.TEXT_NODE);
      return textNode?.textContent?.trim() ?? null;
    },
    issues: () =>
      Array.from(dialog()?.querySelectorAll(".subagents-issue-list li") ?? []).map((li) => li.textContent ?? ""),
  };
}

/**
 * The real Profile-pane DOM accessor (design §4 W4): queries live at call
 * time, same laziness discipline as `realSubagentsPaneDom` (safe to evaluate
 * as a default parameter outside a browser; tests always pass an explicit
 * `profilePaneDom` and never reach this). `.profile-pane` only ever mounts
 * while Settings is open with the "profile" pane selected (`SettingsScreen
 * .tsx`'s own guard), so `mounted()` is an unambiguous reading.
 */
function realProfilePaneDom(): ProfilePaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".profile-pane");
  }
  function heroEl(): HTMLElement | null {
    return pane()?.querySelector<HTMLElement>(".profile-empty-hero") ?? null;
  }
  function switchEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>('.profile-telemetry-block [role="switch"]') ?? null;
  }
  function refreshButtonEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>(".profile-refresh-button") ?? null;
  }
  function rebuildRowEl(): HTMLElement | null {
    return pane()?.querySelector<HTMLElement>(".profile-rebuild-row") ?? null;
  }
  return {
    mounted: () => pane() !== null,
    branch: () => heroEl()?.getAttribute("data-profile-branch") ?? null,
    bannerVisible: () => (pane()?.querySelector(".profile-banner") ?? null) !== null,
    truncatedVisible: () => (pane()?.querySelector(".profile-truncated-note") ?? null) !== null,
    tiles: () =>
      Array.from(pane()?.querySelectorAll<HTMLElement>(".profile-tile") ?? []).map((el) => ({
        label: el.querySelector(".profile-tile-caption")?.textContent?.trim() ?? "",
        value: el.querySelector(".profile-tile-value")?.textContent?.trim() ?? "",
      })),
    insightRows: () =>
      Array.from(pane()?.querySelectorAll<HTMLElement>(".profile-insight-row") ?? []).map((el) => ({
        label: el.querySelector(".profile-insight-label")?.textContent?.trim() ?? "",
        value: el.querySelector(".profile-insight-value")?.textContent?.trim() ?? "",
      })),
    // `.profile-top-tools` renders TWO `ul.profile-top-list`s that share the
    // exact same row/name classes -- the tools list, then (only when models
    // are non-empty) a second "Top models" list right after it
    // (`TopToolsColumn`). The tools list is always the FIRST one in document
    // order (it renders unconditionally, ahead of the models block), so
    // `querySelector` (first match only, not `querySelectorAll`) scopes
    // correctly without needing a dedicated class to tell the two lists
    // apart.
    topToolNames: () =>
      Array.from(
        pane()?.querySelector<HTMLElement>(".profile-top-tools ul.profile-top-list")?.querySelectorAll<HTMLElement>(".profile-top-row .settings-mcp-name") ?? [],
      ).map((el) => el.textContent?.trim() ?? ""),
    heatmapNonEmptyCellCount: () =>
      Array.from(pane()?.querySelectorAll<HTMLElement>(".profile-heatmap-cell") ?? []).filter(
        (el) => !el.classList.contains("profile-heatmap-bucket-0"),
      ).length,
    telemetrySwitch: () => {
      const el = switchEl();
      return el ? { checked: el.getAttribute("aria-checked") === "true", disabled: el.disabled } : null;
    },
    clickTelemetryToggle: () => {
      const el = switchEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    periodButtons: () =>
      Array.from(pane()?.querySelectorAll<HTMLButtonElement>(".profile-period-control .ak-seg__item") ?? []).map((el) => ({
        label: el.textContent?.trim() ?? "",
        active: el.getAttribute("aria-pressed") === "true",
      })),
    clickPeriodButtonAt: (index) => {
      const buttons = Array.from(pane()?.querySelectorAll<HTMLButtonElement>(".profile-period-control .ak-seg__item") ?? []);
      const el = buttons[index];
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    coverageNoticeText: () => pane()?.querySelector(".profile-coverage-notice")?.textContent?.trim() ?? null,
    modelRows: () =>
      Array.from(pane()?.querySelectorAll<HTMLElement>(".profile-models-list .profile-model-row") ?? []).map((el) => ({
        model: el.querySelector(".profile-model-name")?.textContent?.trim() ?? "",
        tokens: el.querySelector(".profile-model-tokens")?.textContent?.trim() ?? "",
      })),
    modelsExpandButtonText: () => pane()?.querySelector(".profile-show-all-models")?.textContent?.trim() ?? null,
    clickModelsExpand: () => {
      const el = pane()?.querySelector<HTMLButtonElement>(".profile-show-all-models") ?? null;
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    toolRows: () =>
      Array.from(
        pane()?.querySelector<HTMLElement>(".profile-top-tools ul.profile-top-list")?.querySelectorAll<HTMLElement>(".profile-top-row") ?? [],
      ).map((el) => {
        const raw = el.querySelector(".profile-top-count")?.textContent?.trim() ?? "";
        const count = Number(raw.replace(/[^\d.]/g, ""));
        return {
          name: el.querySelector(".settings-mcp-name")?.textContent?.trim() ?? "",
          count: Number.isFinite(count) ? count : 0,
        };
      }),
    clickRefresh: () => {
      const el = refreshButtonEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    phase: () => pane()?.getAttribute("data-profile-phase") ?? null,
    // Presence, not value: the component stamps `catchingUp || undefined`, so
    // the attribute is absent whenever the flag is false and carries "true"
    // whenever it is set. Testing presence survives any later change of the
    // rendered value (empty string, "1") without silently reading `false`.
    catchingUp: () => pane()?.hasAttribute("data-profile-catchup") ?? false,
    refreshButton: () => {
      const el = refreshButtonEl();
      return el ? { disabled: el.disabled } : null;
    },
    truncatedNoteText: () => pane()?.querySelector(".profile-truncated-note")?.textContent?.trim() ?? null,
    backlogAttr: () => pane()?.getAttribute("data-profile-backlog") ?? null,
    pendingExactAttr: () => pane()?.getAttribute("data-profile-pending-exact") ?? null,
    refiningNoteVisible: () => (pane()?.querySelector(".profile-refining-note") ?? null) !== null,
    collapseNoteText: () => pane()?.querySelector(".profile-stale-note")?.textContent?.trim() ?? null,
    updateErrorText: () => pane()?.querySelector(".profile-update-error")?.textContent?.trim() ?? null,
    rebuildRow: () => {
      const row = rebuildRowEl();
      if (!row) {
        return null;
      }
      const armed = row.hasAttribute("data-profile-rebuild-armed");
      // Armed, the primary action is the confirm button; unarmed, it is the
      // single arming button. Cancel is never the primary and never disabled.
      const primary = armed
        ? row.querySelector<HTMLButtonElement>(".profile-rebuild-confirm")
        : row.querySelector<HTMLButtonElement>(".profile-rebuild-action");
      return { armed, disabled: primary?.disabled ?? true };
    },
    clickRebuild: () => {
      const row = rebuildRowEl();
      if (!row || row.hasAttribute("data-profile-rebuild-armed")) {
        return false;
      }
      const el = row.querySelector<HTMLButtonElement>(".profile-rebuild-action");
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    clickRebuildConfirm: () => {
      const row = rebuildRowEl();
      if (!row || !row.hasAttribute("data-profile-rebuild-armed")) {
        return false;
      }
      const el = row.querySelector<HTMLButtonElement>(".profile-rebuild-confirm");
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    clickRebuildCancel: () => {
      const row = rebuildRowEl();
      if (!row || !row.hasAttribute("data-profile-rebuild-armed")) {
        return false;
      }
      const el = row.querySelector<HTMLButtonElement>(".profile-rebuild-action:not(.profile-rebuild-confirm)");
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
  };
}

/**
 * The real Vision-pane DOM accessor (slice E2c): queries live at call
 * time, same laziness discipline as `realProfilePaneDom`. `.vision-pane` only
 * ever mounts while Settings is open with the "vision" pane selected
 * (`SettingsScreen.tsx`'s own guard), so `mounted()` is an unambiguous
 * reading. Every accessor scopes through `pane()` first — `.settings-notice`/
 * `.settings-notice-ok` alone are shared with a dozen other panes (see
 * `errorText`/`probeResultText`'s own dedicated `vision-pane-*` marker
 * classes for how this probe tells apart the two DIFFERENT elements that can
 * carry the bare `settings-notice` class within this one pane).
 */
export function realVisionPaneDom(): VisionPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".vision-pane");
  }
  function selectEl(): HTMLSelectElement | null {
    return pane()?.querySelector<HTMLSelectElement>(".vision-pane-connection-select") ?? null;
  }
  function inputEl(): HTMLInputElement | null {
    return pane()?.querySelector<HTMLInputElement>(".vision-pane-model-input") ?? null;
  }
  function saveButtonEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>(".vision-pane-save-button") ?? null;
  }
  function probeButtonEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>(".vision-pane-probe-button") ?? null;
  }
  function turnOffButtonEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>(".vision-pane-turnoff-button") ?? null;
  }
  function turnOffConfirmButtonEl(): HTMLButtonElement | null {
    return pane()?.querySelector<HTMLButtonElement>(".vision-pane-turnoff-confirm-button") ?? null;
  }
  return {
    mounted: () => pane() !== null,
    enabled: () => (pane()?.querySelector('[data-automation="vision-state"] .ak-badge')?.getAttribute("data-tone") === "success"),
    currentPairText: () => pane()?.querySelector(".vision-pane-current-pair")?.textContent?.trim() ?? null,
    connectionOptions: () =>
      // The placeholder ("Select a connection…") carries `value=""` — the
      // same sentinel `visionSubmitDisabled`/`selectedConnectionId()` treat as
      // "nothing chosen", and no real connection id is ever the empty string
      // — so filtering it out this way needs no extra DOM marker.
      Array.from(selectEl()?.options ?? [])
        .filter((option) => option.value !== "")
        .map((option) => ({
          id: option.value,
          label: option.textContent?.trim() ?? "",
          selectable: !option.disabled,
          proxyWarning: option.getAttribute("data-proxy-warning"),
        })),
    selectedConnectionId: () => selectEl()?.value ?? "",
    selectConnection: (connectionId) => {
      const select = selectEl();
      if (!select || select.disabled) {
        return false;
      }
      const option = Array.from(select.options).find((candidate) => candidate.value === connectionId);
      if (!option || option.disabled) {
        return false;
      }
      setNativeSelectValue(select, connectionId);
      return true;
    },
    modelValue: () => inputEl()?.value ?? "",
    setModel: (modelId) => {
      const input = inputEl();
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, modelId);
      return true;
    },
    modelHints: () =>
      Array.from(document.querySelectorAll<HTMLOptionElement>("#vision-model-suggestions option")).map(
        (option) => option.value,
      ),
    saveButton: () => {
      const el = saveButtonEl();
      return el ? { disabled: el.disabled } : null;
    },
    clickSave: () => {
      const el = saveButtonEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    probeButton: () => {
      const el = probeButtonEl();
      return el ? { disabled: el.disabled } : null;
    },
    clickProbe: () => {
      const el = probeButtonEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    turnOffButton: () => {
      const el = turnOffButtonEl();
      return el ? { disabled: el.disabled } : null;
    },
    clickTurnOff: () => {
      const el = turnOffButtonEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    turnOffConfirmButton: () => {
      const el = turnOffConfirmButtonEl();
      return el ? { disabled: el.disabled } : null;
    },
    clickTurnOffConfirm: () => {
      const el = turnOffConfirmButtonEl();
      if (!el) {
        return false;
      }
      el.click();
      return true;
    },
    errorText: () => pane()?.querySelector(".vision-pane-error")?.textContent?.trim() ?? null,
    probeResultText: () => {
      const el = pane()?.querySelector<HTMLElement>(".vision-pane-probe-result") ?? null;
      if (!el) {
        return null;
      }
      return { ok: el.classList.contains("ak-banner--success"), text: el.textContent?.trim() ?? "" };
    },
  };
}

/**
 * The real settings-geometry accessor (S5): queries live at call
 * time, same laziness discipline as `realProfilePaneDom` (safe to evaluate as
 * a default parameter outside a browser; tests always pass an explicit
 * `settingsLayoutDom` and never reach this).
 */
function realSettingsLayoutDom(): SettingsLayoutDom {
  // Sub-hundredth-pixel noise from fractional layout carries no information
  // and would make two readings of an unchanged layout compare unequal.
  function round(n: number): number {
    return Math.round(n * 100) / 100;
  }
  function rectOf(selector: string): SettingsLayoutRect | null {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) {
      return null;
    }
    const r = el.getBoundingClientRect();
    return { left: round(r.left), right: round(r.right), width: round(r.width) };
  }
  return {
    activePane: () => {
      const id = document.querySelector<HTMLElement>(".settings-pane")?.id ?? "";
      const prefix = "settings-pane-";
      return id.startsWith(prefix) ? id.slice(prefix.length) : null;
    },
    windowInnerWidth: () => window.innerWidth,
    windowInnerHeight: () => window.innerHeight,
    containerRect: () => rectOf(".settings-content"),
    paneRect: () => {
      const el = document.querySelector<HTMLElement>(".settings-pane");
      const base = rectOf(".settings-pane");
      if (!el || !base) {
        return null;
      }
      return { ...base, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    },
    contentRect: () => rectOf(".settings-pane-content"),
    headerRect: () => rectOf(".settings-content-header"),
  };
}

/**
 * The real slash-menu DOM accessor (design §7 W4): queries live at call time,
 * same laziness discipline as `realModelPillDom`/`realCtxPopoverDom` (safe to
 * evaluate as a default parameter outside a browser; tests always pass an
 * explicit `composerSlashDom` and never reach this). `.composer-textarea`
 * mounts at most once (only for the active tab, `ActiveTabBody`), same
 * posture as `realModelPillDom`'s `.model-pill` query.
 */
function realComposerSlashDom(): ComposerSlashDom {
  function menu(): HTMLDivElement | null {
    return document.querySelector<HTMLDivElement>(".slash-menu");
  }
  return {
    textarea: () => document.querySelector<HTMLTextAreaElement>(".composer-textarea"),
    menuMounted: () => menu() !== null,
    rows: () => {
      const menuEl = menu();
      if (!menuEl) {
        return [];
      }
      const out: ReturnType<ComposerSlashDom["rows"]> = [];
      let inSkills = false;
      for (const child of Array.from(menuEl.children)) {
        if (!(child instanceof HTMLElement)) {
          continue;
        }
        if (child.classList.contains("slash-menu-section")) {
          inSkills = true;
          continue;
        }
        if (!child.classList.contains("slash-menu-row")) {
          continue;
        }
        const idPrefix = "slash-menu-option-";
        const index = child.id.startsWith(idPrefix) ? Number(child.id.slice(idPrefix.length)) : -1;
        const nameEl = child.querySelector(".slash-menu-row-name");
        const sourceEl = child.querySelector(".slash-menu-row-source");
        out.push({
          index,
          name: nameEl?.textContent ?? "",
          section: inSkills ? "skills" : "commands",
          sourceLabel: sourceEl?.textContent ?? null,
          disabled: child.classList.contains("slash-menu-row-disabled"),
          selected: child.getAttribute("aria-selected") === "true",
          highlighted: (nameEl?.querySelector("b") ?? null) !== null,
        });
      }
      return out;
    },
  };
}

/**
 * The real Keyboard shortcuts pane DOM accessor (design §4 W4): queries live
 * at call time, same laziness discipline as `realProfilePaneDom` (safe to
 * evaluate as a default parameter outside a browser; tests always pass an
 * explicit `shortcutsPaneDom` and never reach this). `.shortcuts-pane` only
 * ever mounts while Settings is open with the "shortcuts" pane selected
 * (`SettingsScreen.tsx`'s own guard). Badge slots are addressed by rendered
 * POSITION (`.shortcuts-badge`, in DOM order) — a recording chip shares that
 * base class but carries neither `.shortcuts-badge-edit` nor
 * `.shortcuts-badge-remove`, so `clickEditSlot`/`clickRemoveSlot` on a
 * currently-recording slot faithfully return `false` rather than mis-firing.
 */
export function realShortcutsPaneDom(): ShortcutsPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".shortcuts-pane");
  }
  function rowEl(action: string): HTMLElement | null {
    return pane()?.querySelector<HTMLElement>(`.shortcuts-row[data-shortcut-action="${CSS.escape(action)}"]`) ?? null;
  }
  function rows(): ShortcutsPaneRowState[] {
    return Array.from(pane()?.querySelectorAll<HTMLElement>(".shortcuts-row") ?? []).map((el) => {
      const badges = Array.from(el.querySelectorAll<HTMLElement>(".shortcuts-badge"));
      return {
        action: el.getAttribute("data-shortcut-action") ?? "",
        name: el.querySelector(".shortcuts-row-name")?.textContent?.trim() ?? "",
        description: el.querySelector(".shortcuts-row-description")?.textContent?.trim() ?? "",
        editable: el.querySelector(".shortcuts-builtin-pill") === null,
        bindings: badges
          .filter((badge) => !badge.classList.contains("shortcuts-badge-recording"))
          .map((badge) => badge.querySelector(".shortcuts-badge-chord")?.textContent?.trim() ?? ""),
        overridden: el.querySelector("[data-automation='shortcuts-reset']") !== null,
        unassigned: el.querySelector(".shortcuts-unassigned") !== null,
        recording: el.querySelector(".shortcuts-badge-recording") !== null,
      };
    });
  }
  return {
    mounted: () => pane() !== null,
    query: () => pane()?.querySelector<HTMLInputElement>(".shortcuts-pane-search .ak-search input")?.value ?? "",
    rows,
    recordingChipText: () =>
      pane()?.querySelector<HTMLElement>(".shortcuts-badge-recording .shortcuts-badge-chord")?.textContent?.trim() ?? null,
    clickAdd: (action) => {
      const btn = rowEl(action)?.querySelector<HTMLButtonElement>("[data-automation='shortcuts-add']") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickEditSlot: (action, slotIndex) => {
      const badge = Array.from(rowEl(action)?.querySelectorAll<HTMLElement>(".shortcuts-badge") ?? [])[slotIndex];
      const btn = badge?.querySelector<HTMLButtonElement>(".shortcuts-badge-edit") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickRemoveSlot: (action, slotIndex) => {
      const badge = Array.from(rowEl(action)?.querySelectorAll<HTMLElement>(".shortcuts-badge") ?? [])[slotIndex];
      const btn = badge?.querySelector<HTMLButtonElement>(".shortcuts-badge-remove") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickReset: (action) => {
      const btn = rowEl(action)?.querySelector<HTMLButtonElement>("[data-automation='shortcuts-reset']") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
  };
}

/**
 * The real Settings DOM accessor (design §5 W4): queries live at call time,
 * same laziness discipline as `realModelPillDom` (safe to evaluate as a
 * default parameter outside a browser; tests always pass an explicit
 * `settingsDom` and never reach this). `.settings-screen` only ever mounts
 * while the fullscreen dialog is open (the WelcomeScreen embed mounts
 * `ProviderSettings` directly, never `SettingsScreen` itself), so `mounted()`
 * is an unambiguous open/closed read.
 */
export function realSettingsDom(): SettingsDom {
  function screen(): HTMLDivElement | null {
    return document.querySelector<HTMLDivElement>(".settings-screen");
  }
  function toolInput(): HTMLInputElement | null {
    return screen()?.querySelector<HTMLInputElement>('input[aria-label="Tool name"]') ?? null;
  }
  function patternInput(): HTMLInputElement | null {
    return screen()?.querySelector<HTMLInputElement>('input[aria-label="Pattern"]') ?? null;
  }
  function addButton(): HTMLButtonElement | null {
    return screen()?.querySelector<HTMLButtonElement>(".settings-rule-add .ak-btn--primary") ?? null;
  }
  return {
    mounted: () => screen() !== null,
    activePane: () => {
      const tab = screen()?.querySelector<HTMLButtonElement>('.settings-nav-item[aria-selected="true"]');
      return tab ? tab.id.replace(/^settings-tab-/, "") : null;
    },
    panesVisible: () => {
      const tabs = screen()?.querySelectorAll<HTMLButtonElement>(".settings-nav-item") ?? [];
      return Array.from(tabs).map((tab) => tab.id.replace(/^settings-tab-/, ""));
    },
    searchQuery: () => screen()?.querySelector<HTMLInputElement>(".settings-search .ak-search input")?.value ?? "",
    clickSidebarSettings: () => {
      document.querySelector<HTMLButtonElement>(".sidebar-settings, .welcome-screen [data-open-settings]")?.click();
    },
    clickBackToApp: () => {
      screen()?.querySelector<HTMLButtonElement>(".settings-back")?.click();
    },
    clickPaneTab: (paneId) => {
      const tab = document.getElementById(`settings-tab-${paneId}`) as HTMLButtonElement | null;
      if (!tab) {
        return false;
      }
      tab.click();
      return true;
    },
    fillPermissionTool: (value) => {
      const input = toolInput();
      if (!input) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    fillPermissionPattern: (value) => {
      const input = patternInput();
      if (input) {
        setNativeInputValue(input, value);
      }
    },
    permissionToolInputValue: () => toolInput()?.value ?? "",
    canSubmitPermissionAdd: () => {
      const button = addButton();
      return button !== null && !button.disabled;
    },
    clickPermissionAdd: () => {
      addButton()?.click();
    },
    clickPermissionRemove: (ariaLabel) => {
      const button = screen()?.querySelector<HTMLButtonElement>(`.settings-rule-remove[aria-label="${CSS.escape(ariaLabel)}"]`);
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    permissionRemoveRowExists: (ariaLabel) =>
      (screen()?.querySelector(`.settings-rule-remove[aria-label="${CSS.escape(ariaLabel)}"]`) ?? null) !== null,
  };
}

/**
 * The real LSP-panel DOM accessor (design/slice-P7.25-cut.md §3 W3): queries
 * live at call time, same laziness discipline as `realModelPillDom`/
 * `realStartScreenDom` (safe to evaluate as a default parameter outside a
 * browser; tests always pass an explicit `lspPanelDom` and never reach this).
 * `LspPanel.tsx` mounts a single `<aside class="lsp-panel">` unscoped to any
 * `data-tab-id` (App.tsx renders it once per active tab, not per tab id), so
 * this queries the document directly — same posture as `realModelPillDom`.
 * `:not(.hooks-panel)` excludes `HooksPanel.tsx`'s own `<aside>`, which reuses
 * the `lsp-panel` class for CSS only (HooksPanel.tsx). A server row's raw
 * `LspServerState` is read off its own `lsp-state-<state>` class (the SAME
 * token `LspServerRow` renders, byte-parity with the on-screen badge) rather
 * than the human-readable label text, so a live smoke can assert exact state
 * transitions.
 */
export function realLspPanelDom(): LspPanelDom {
  function aside(): HTMLElement | null {
    return document.querySelector<HTMLElement>("aside.lsp-panel:not(.hooks-panel)");
  }
  return {
    panel() {
      const el = aside();
      if (!el) {
        return null;
      }
      const counts = el.querySelector(".lsp-panel-summary")?.textContent ?? null;
      const servers = Array.from(el.querySelectorAll(".lsp-server-row")).map((row) => {
        const name = row.querySelector(".lsp-server-name")?.textContent ?? "";
        const stateClass = Array.from(row.querySelector('[class*="lsp-state-"]')?.classList ?? []).find((cls) =>
          cls.startsWith("lsp-state-"),
        );
        const state = stateClass ? stateClass.slice("lsp-state-".length) : "";
        return { name, state };
      });
      return { counts, servers };
    },
    toggle() {
      const el = aside();
      if (el) {
        el.querySelector<HTMLButtonElement>(".lsp-panel-close")?.click();
        return;
      }
      // React 19 defers discrete updates: commit both the menu and category
      // selection before querying the controls they render.
      if (!document.querySelector('[data-extension-category="lsp"]')) {
        const trigger = document.querySelector<HTMLButtonElement>(".session-extensions-trigger");
        if (trigger) flushSync(() => trigger.click());
      }
      const category = document.querySelector<HTMLButtonElement>('[data-extension-category="lsp"]');
      if (category) flushSync(() => category.click());
      document.querySelector<HTMLButtonElement>('[data-extension-action="lsp-details"]')?.click();
    },
  };
}

/**
 * The real Hooks-panel DOM accessor (design/slice-P7.25-cut.md §3 W3), same
 * laziness/document-query posture as `realLspPanelDom` above. `HooksPanel.tsx`
 * mounts `<aside class="hooks-panel lsp-panel">` — the `hooks-panel` class is
 * unique to this panel, so no `:not(...)` exclusion is needed here. `event`
 * is read off each group's own title text (`HooksPanel.tsx`'s
 * `formatHookEvent`, whose labels are byte-identical to the raw `HookEvent`
 * enum values), so this is a real `HookEvent` string, not a re-derived guess.
 */
export function realHooksPanelDom(): HooksPanelDom {
  function aside(): HTMLElement | null {
    return document.querySelector<HTMLElement>("aside.hooks-panel");
  }
  return {
    panel() {
      const el = aside();
      if (!el) {
        return null;
      }
      const configError = el.querySelector(".hooks-error span")?.textContent ?? null;
      const groups = Array.from(el.querySelectorAll(".hooks-group")).map((group) => {
        const event = group.querySelector(".hooks-group-title")?.textContent ?? "";
        const countText = group.querySelector(".hooks-group-count")?.textContent ?? "";
        const count = Number.parseInt(countText, 10);
        return { event, count: Number.isNaN(count) ? 0 : count };
      });
      return { configError, groups };
    },
    toggle() {
      const el = aside();
      if (el) {
        el.querySelector<HTMLButtonElement>('button[aria-label="Close hooks"]')?.click();
        return;
      }
      // Commit both menu and category before querying their mounted controls.
      if (!document.querySelector('[data-extension-category="hooks"]')) {
        const trigger = document.querySelector<HTMLButtonElement>(".session-extensions-trigger");
        if (trigger) flushSync(() => trigger.click());
      }
      const category = document.querySelector<HTMLButtonElement>('[data-extension-category="hooks"]');
      if (category) flushSync(() => category.click());
      document.querySelector<HTMLButtonElement>('[data-extension-action="hooks-details"]')?.click();
    },
  };
}

/**
 * The real transcript-block-count DOM accessor for `rewindState` (design §1
 * W3), same exact-tabId match discipline as `realTranscriptDom` above (a
 * stray duplicate `.message-list[data-tab-id]` must refuse — count as 0 —
 * rather than pick one blind).
 */
function realTranscriptBlockDom(): TranscriptBlockDom {
  return {
    count(tabId: string): number {
      const matches = document.querySelectorAll<HTMLDivElement>(`.message-list[data-tab-id="${CSS.escape(tabId)}"]`);
      const container = matches.length === 1 ? matches[0] : null;
      return container ? container.querySelectorAll("[data-block-id]").length : 0;
    },
  };
}

/**
 * The real provider-connections grid + drawer DOM accessor (W12),
 * same laziness/document-query posture as `realSettingsDom` above.
 * `fieldControl` walks to the `label.settings-field` whose own
 * `.settings-field-label` text matches exactly, then returns the input/select
 * it wraps — the SAME implicit label/control association a screen reader
 * relies on (`ConnectionDrawerFields.tsx` renders each as a native `<label>`
 * wrapping both the caption and the control), so this reads the form the same
 * way an a11y tree would, not a re-derived guess of its markup. The credential
 * input is looked up structurally (`input[type="password"]`) instead, since
 * its caption text is auth-kind/status-dependent ("API key" vs "Replace
 * key…").
 */
export function realProviderPaneDom(): ProviderPaneDom {
  function grid(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".connection-grid");
  }
  function tileEl(connectionId: string): HTMLElement | null {
    return grid()?.querySelector<HTMLElement>(`[data-connection-id="${CSS.escape(connectionId)}"]`) ?? null;
  }
  function drawerBody(): HTMLElement | null {
    const modal = document.querySelector<HTMLElement>("dialog.connection-drawer[open] .connection-drawer-body");
    if (modal) return modal;
    // A resumed, incomplete setup may coexist behind Settings. Drive the
    // visible management dialog instead of the hidden first-run form.
    if (document.querySelector(".settings-dialog[open]")) return null;
    return document.querySelector<HTMLElement>(".welcome-screen .connection-drawer-body");
  }
  function credentialSection(body: HTMLElement): HTMLElement | null {
    return body.querySelector<HTMLElement>(".connection-drawer-credential");
  }
  function fieldControl(body: HTMLElement, labelText: string): HTMLInputElement | HTMLSelectElement | null {
    const label = Array.from(body.querySelectorAll<HTMLLabelElement>("label.settings-field")).find(
      (l) => l.querySelector(".settings-field-label")?.textContent?.trim() === labelText,
    );
    return label?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select") ?? null;
  }
  /** Max output tokens segments: the driver's contract names presets by their old chip labels (Default/8192/16384/32768/Custom). */
  function maxOutputSegmentLabel(segment: string): string {
    if (segment === "default") {
      return "Default";
    }
    return segment === "custom" ? "Custom" : segment;
  }
  function primaryTopButton(body: HTMLElement): HTMLButtonElement | null {
    // The one `.settings-field-row` that is a DIRECT child of the form body
    // (the credential section's own Clear-key row is nested inside
    // `.connection-drawer-credential`, and the custom-provider Fetch-models
    // row inside `.connection-drawer-fetch-models`, both a level deeper, so
    // `:scope >` excludes them). Pre-creation this is "Create connection"/
    // "Save"; post-creation it is the single unified "Save" — both
    // carry `-primary`.
    return (
      body.querySelector<HTMLButtonElement>(":scope > .connection-drawer-actions .ak-btn--primary") ??
      body.querySelector<HTMLButtonElement>(":scope > .connection-drawer-actions .ak-btn")
    );
  }
  // The credential input — post-creation it lives in `.connection-drawer-credential`
  // (label text is auth-kind/status-dependent, so looked up structurally);
  // pre-creation the create form's own key field carries
  // `.connection-drawer-create-key`.
  function credentialInput(body: HTMLElement): HTMLInputElement | null {
    const sec = credentialSection(body);
    const inSection = sec?.querySelector<HTMLInputElement>('input[type="password"]');
    return inSection ?? body.querySelector<HTMLInputElement>(".connection-drawer-create-key");
  }
  // The single unified post-creation "Save" — metadata + a typed key.
  function unifiedSaveButton(body: HTMLElement): HTMLButtonElement | null {
    return body.querySelector<HTMLButtonElement>(".connection-drawer-save");
  }

  return {
    gridMounted: () => grid() !== null,
    envOverrideVisible: () => document.querySelector(".connection-env-banner") !== null,
    rows(): ProviderConnectionRowView[] {
      const g = grid();
      if (!g) {
        return [];
      }
      return Array.from(g.querySelectorAll<HTMLElement>("[data-connection-id]")).map((el) => {
        const statusEl = el.querySelector<HTMLElement>(".connection-tile-status");
        const toneClass = Array.from(statusEl?.classList ?? []).find((cls) =>
          /^connection-tile-status-(ok|warn|danger|muted)$/.test(cls),
        );
        const selectBtn = el.querySelector<HTMLButtonElement>(".connection-tile-select");
        return {
          connectionId: el.getAttribute("data-connection-id") ?? "",
          providerName: el.querySelector(".connection-tile-provider")?.textContent ?? "",
          displayName: el.querySelector(".connection-tile-name")?.textContent ?? "",
          model: el.querySelector(".connection-tile-model")?.textContent ?? "",
          statusText: statusEl?.querySelectorAll("span")[1]?.textContent ?? "",
          statusTone: toneClass ? toneClass.slice("connection-tile-status-".length) : "",
          selected: selectBtn?.getAttribute("aria-pressed") === "true",
          menuOpen: el.querySelector(".connection-tile-menu-popover") !== null,
          confirmingDelete: el.querySelector(".connection-tile-confirm") !== null,
        };
      });
    },
    clickAddTile(): boolean {
      const btn = grid()?.querySelector<HTMLButtonElement>(".connection-tile-add") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickTileSelect(connectionId: string): boolean {
      const btn = tileEl(connectionId)?.querySelector<HTMLButtonElement>(".connection-tile-select") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickMenuTrigger(connectionId: string): boolean {
      const btn = tileEl(connectionId)?.querySelector<HTMLButtonElement>(".connection-tile-menu-trigger") ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickMenuItem(connectionId: string, index: number): boolean {
      const items =
        tileEl(connectionId)?.querySelectorAll<HTMLButtonElement>(".connection-tile-menu-popover .connection-tile-menu-item") ??
        ([] as unknown as NodeListOf<HTMLButtonElement>);
      const btn = items[index];
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickConfirmDelete(connectionId: string): boolean {
      const btn =
        tileEl(connectionId)?.querySelector<HTMLButtonElement>(".connection-tile-confirm-actions .ak-btn--danger") ?? null;
      if (!btn) {
        return false;
      }
      btn.click();
      return true;
    },
    drawer(): ProviderDrawerDomState | null {
      const body = drawerBody();
      if (!body) {
        return null;
      }
      const embedded = body.closest(".connection-drawer") === null;
      const sec = credentialSection(body);
      const stage: "template" | "credential" = sec ? "credential" : "template";
      const providerSelect = fieldControl(body, "Provider") as HTMLSelectElement | null;
      const labelInput = fieldControl(body, "Label (optional)") as HTMLInputElement | null;
      const modelInput = fieldControl(body, "Model") as HTMLInputElement | null;
      const transportSelect = fieldControl(body, "Transport") as HTMLSelectElement | null;
      const baseUrlInput = fieldControl(body, "Base URL") as HTMLInputElement | null;
      // The input exists only while the Custom segment is shown (see the drawer's MaxOutputSegmented).
      const maxOutputTokensInput = body.querySelector<HTMLInputElement>('input[aria-label="Max output tokens"]');
      const maxOutputPresetChips = Array.from(body.querySelectorAll<HTMLButtonElement>(".connection-drawer-segmented .ak-seg__item"));
      const secretInput = credentialInput(body);
      const authKind: "api_key" | "oauth" = sec?.querySelector(".settings-oauth-block") ? "oauth" : "api_key";
      const credentialStatusEl = sec?.querySelector<HTMLElement>('[class*="settings-secret-status"]') ?? null;
      const primary = primaryTopButton(body);
      // API keys use the unified Save; OAuth uses its own Sign in button.
      const saveKeyBtn = authKind === "oauth" ? sec?.querySelector<HTMLButtonElement>(".settings-oauth-block .ak-btn--primary") ?? null : unifiedSaveButton(body);
      const clearKeyBtn = sec?.querySelector<HTMLButtonElement>('[data-automation="clear-key"]') ?? null;
      return {
        embedded,
        stage,
        providerId: providerSelect?.value ?? "",
        templateLocked: providerSelect?.disabled ?? false,
        label: labelInput?.value ?? "",
        model: modelInput?.value ?? body.querySelector<HTMLElement>(".connection-drawer-model-chip-selected")?.dataset.modelId ?? "",
        transport: transportSelect?.value ?? "",
        transportOptions: transportSelect
          ? Array.from(transportSelect.options)
              .map((o) => o.value)
              .filter((v) => v !== "")
          : [],
        baseUrlVisible: baseUrlInput !== null,
        baseUrl: baseUrlInput?.value ?? "",
        maxOutputTokens: maxOutputTokensInput?.value ?? "",
        maxOutputTokensPresets: maxOutputPresetChips.map((chip) => ({
          label: maxOutputSegmentLabel(chip.dataset.segment ?? ""),
          selected: chip.getAttribute("aria-pressed") === "true",
        })),
        authKind,
        apiKeyEntered: (secretInput?.value ?? "") !== "",
        credentialStatusText: credentialStatusEl?.textContent ?? null,
        oauthPending: (sec?.textContent ?? "").includes("Waiting for browser sign-in"),
        primaryButtonLabel: primary?.textContent ?? null,
        primaryButtonEnabled: primary !== null && !primary.disabled,
        saveKeyEnabled: saveKeyBtn !== null && !saveKeyBtn.disabled,
        oauthSignInUnavailable: authKind === "oauth" && saveKeyBtn === null,
        clearKeyEnabled: clearKeyBtn !== null && !clearKeyBtn.disabled,
      };
    },
    setDrawerProvider(value: string): boolean {
      const body = drawerBody();
      const select = body && (fieldControl(body, "Provider") as HTMLSelectElement | null);
      if (!select || select.disabled) {
        return false;
      }
      setNativeSelectValue(select, value);
      return true;
    },
    setDrawerLabel(value: string): boolean {
      const body = drawerBody();
      const input = body && (fieldControl(body, "Label (optional)") as HTMLInputElement | null);
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    setDrawerModel(value: string): boolean {
      const body = drawerBody();
      const input = body && (fieldControl(body, "Model") as HTMLInputElement | null);
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    openDrawerModels(): boolean {
      const button = drawerBody()?.querySelector<HTMLButtonElement>(".connection-drawer-model-open");
      if (!button || button.disabled) return false;
      if (button.getAttribute("aria-expanded") !== "true") button.click();
      return true;
    },
    addDrawerModel(value: string): boolean {
      const body = drawerBody();
      const input = body?.querySelector<HTMLInputElement>('[aria-label="Manual model ID"]');
      if (!input || input.disabled) return false;
      setNativeInputValue(input, value);
      return true;
    },
    commitDrawerManualModel(): boolean {
      const button = drawerBody()?.querySelector<HTMLButtonElement>(".connection-drawer-model-add");
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    chooseDrawerModel(value: string): boolean {
      const buttons = drawerBody()?.querySelectorAll<HTMLButtonElement>(".connection-drawer-popup-row button");
      const button = Array.from(buttons ?? []).find(item => item.getAttribute("aria-label") === `Set ${value} as default`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    finishDrawerModels(): boolean {
      const button = drawerBody()?.querySelector<HTMLButtonElement>(".connection-drawer-model-done");
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    setDrawerTransport(value: string): boolean {
      const body = drawerBody();
      const select = body && (fieldControl(body, "Transport") as HTMLSelectElement | null);
      if (!select || select.disabled) {
        return false;
      }
      setNativeSelectValue(select, value);
      return true;
    },
    setDrawerBaseUrl(value: string): boolean {
      const body = drawerBody();
      const input = body && (fieldControl(body, "Base URL") as HTMLInputElement | null);
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    setDrawerMaxOutputTokens(value: string): boolean {
      const body = drawerBody();
      // Only mounted while Custom is selected: click the Custom segment first.
      const input = body && body.querySelector<HTMLInputElement>('input[aria-label="Max output tokens"]');
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    clickDrawerMaxOutputPreset(label: string): boolean {
      const body = drawerBody();
      if (!body) {
        return false;
      }
      const chip = Array.from(body.querySelectorAll<HTMLButtonElement>(".connection-drawer-segmented .ak-seg__item")).find(
        (candidate) => maxOutputSegmentLabel(candidate.dataset.segment ?? "") === label,
      );
      if (!chip || chip.disabled) {
        return false;
      }
      chip.click();
      return true;
    },
    setDrawerApiKey(value: string): boolean {
      const body = drawerBody();
      // the key field is the pre-creation create-key OR the
      // post-creation credential-section password — `credentialInput` finds
      // whichever is currently mounted.
      const input = body && credentialInput(body);
      if (!input || input.disabled) {
        return false;
      }
      setNativeInputValue(input, value);
      return true;
    },
    clickDrawerPrimary(): boolean {
      const body = drawerBody();
      const btn = body && primaryTopButton(body);
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickDrawerSaveKey(): boolean {
      // post-creation the unified "Save" persists the typed key (the
      // old separate credential "Save key" is gone); for oauth it is the
      // credential section's "Sign in" primary instead.
      const body = drawerBody();
      if (!body) {
        return false;
      }
      const sec = credentialSection(body);
      const oauthBlock = sec?.querySelector(".settings-oauth-block");
      const oauthSignIn = oauthBlock?.querySelector<HTMLButtonElement>(".ak-btn--primary") ?? null;
      if (oauthBlock && !oauthSignIn) return false;
      const btn = oauthBlock ? oauthSignIn : unifiedSaveButton(body);
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickDrawerClearKey(): boolean {
      const body = drawerBody();
      const sec = body && credentialSection(body);
      const btn = sec?.querySelector<HTMLButtonElement>('[data-automation="clear-key"]') ?? null;
      if (!btn || btn.disabled) {
        return false;
      }
      btn.click();
      return true;
    },
    clickDrawerClose(): boolean {
      const closeX = document.querySelector<HTMLButtonElement>(".connection-drawer-close");
      if (closeX) {
        closeX.click();
        return true;
      }
      const done = document.querySelector<HTMLButtonElement>(".connection-drawer-footer .ak-btn--primary");
      if (done) {
        done.click();
        return true;
      }
      return false;
    },
  };
}

/**
 * Shared read for `rewindState`/`checkpointRewind` (design §1 W3) — a plain
 * function (not an object method) so both facade methods above build the
 * identical reading without one calling the other through `this`. Guards
 * mirror `todoPanelState`'s exactly (`tab_not_active` then `no_transcript`).
 */
function readRewindState(
  registry: TabRegistry,
  tabsStore: TabsStoreApi,
  dom: TranscriptDom,
  transcriptBlockDom: TranscriptBlockDom,
  tabId: string,
): RewindStateResult | FacadeErr {
  if (tabsStore.getState().activeTabId !== tabId) {
    return { ok: false, reason: "tab_not_active" };
  }
  if (!dom.container(tabId)) {
    return { ok: false, reason: "no_transcript" };
  }
  const lastRewindResult = registry.getStore(tabId)?.getState().lastRewindResult ?? null;
  return {
    ok: true,
    lastResult: lastRewindResult
      ? {
          ok: lastRewindResult.ok,
          reason: lastRewindResult.reason ?? null,
          conversationRestored: lastRewindResult.conversationRestored,
          restoredPaths: lastRewindResult.restoredPaths,
          safetyId: lastRewindResult.safetyCheckpointId ?? null,
        }
      : null,
    transcriptBlockCount: transcriptBlockDom.count(tabId),
  };
}

/**
 * Yields one tick to the event loop so a just-fired `.click()`'s React commit
 * gets a chance to land before the caller re-probes the DOM. Prefers
 * `requestAnimationFrame` (aligns with paint in a real browser); falls back
 * to `setTimeout(0)` where rAF is absent (jsdom/node test environments —
 * this repo's automation.test.ts runs under `environment: "node"`, §desktop
 * vitest.config.ts, which has no rAF at all).
 */
function nextTick(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Polls `predicate` once per `nextTick()` until it returns true or
 * `deadlineMs` elapses, then returns the final result either way (`true` iff
 * the predicate was satisfied before the deadline). This is the fix for the
 * `modelPillPick` race a live smoke caught: `clickChip()`/`clickRootRow()`
 * fire a real DOM `.click()`, which schedules a React state update
 * (`setOpen`/page nav) — React has not necessarily committed that update by
 * the very next synchronous line, so re-probing `popoverOpen()`/
 * `currentPage()` immediately can read the STALE pre-click DOM and report a
 * false negative (`did_not_open`/`navigation_failed`). Polling (not a single
 * fixed sleep) keeps this fast on a normal commit and bounded when the click
 * genuinely no-ops (e.g. a disabled button, or a row absent from the DOM) —
 * it never blocks longer than `deadlineMs` regardless.
 */
async function waitUntil(predicate: () => boolean, deadlineMs: number): Promise<boolean> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start >= deadlineMs) {
      return predicate();
    }
    await nextTick();
  }
  return true;
}

/** Deadline for `waitUntil` polls inside `modelPillPick` (design §2.6 W4 fix) — generous enough for a slow React commit under test/CI load, short enough to fail fast on a genuine no-op click. */
const MODEL_PILL_COMMIT_DEADLINE_MS = 500;

/**
 * Drives a pick over the NATIVE engine menu (`EngineControls.tsx`). Everything
 * is identified by the rendered `data-*` stamps — never by an index computed
 * from AnyCode's provider catalog, which does not even describe a native
 * engine's models. The vocabulary checked here is the engine's own, exactly
 * what the component renders, so:
 *  - `effort_row_hidden` means this menu has no effort capability at all;
 *  - `unknown_value` means the row exists but this value is not in the
 *    advertised vocabulary (nothing is clicked — an approximate pick would
 *    change the session to a level the user did not ask for).
 *
 * Every level-changing click is followed by a bounded `waitUntil` poll for the
 * DOM fact it should produce, the same commit-race discipline as the core path.
 */
async function nativeModelPillPick(
  dom: NativeModelPillMenu,
  model: { current: string; available: readonly EngineModelChoice[] },
  pendingModel: string | undefined,
  pick: { kind: "model" | "effort"; value: string },
): Promise<FacadeResult> {
  const deadline = MODEL_PILL_COMMIT_DEADLINE_MS;
  const page = (): string | null => dom.page();

  /** Backs out to the root page (the only page that links to either sub-page). */
  const backToRoot = async (): Promise<boolean> => {
    if (page() === "root") {
      return true;
    }
    if (!dom.clickBack()) {
      return false;
    }
    return waitUntil(() => page() === "root", deadline);
  };

  if (pick.kind === "effort") {
    const efforts = engineEffortOptions(model, pendingModel);
    if (efforts.length === 0) {
      return { ok: false, reason: "effort_row_hidden" };
    }
    if (!efforts.includes(pick.value)) {
      return { ok: false, reason: "unknown_value" };
    }
    if (!(await backToRoot())) {
      return { ok: false, reason: "navigation_failed" };
    }
    if (!dom.effortRowVisible() || !dom.clickRootRow("effort")) {
      return { ok: false, reason: "effort_row_hidden" };
    }
    if (!(await waitUntil(() => page() === "effort", deadline))) {
      return { ok: false, reason: "navigation_failed" };
    }
    if (!dom.efforts().includes(pick.value)) {
      return { ok: false, reason: "unknown_value" };
    }
    if (!dom.clickEffort(pick.value)) {
      return { ok: false, reason: "unknown_value" };
    }
    return { ok: true };
  }

  // ── kind: "model" ────────────────────────────────────────────────────────
  const models = engineModelItems(model.current, model.available).map((item) => item.id);
  if (!models.includes(pick.value)) {
    return { ok: false, reason: "unknown_value" };
  }
  if (!(await backToRoot())) {
    return { ok: false, reason: "navigation_failed" };
  }
  if (!dom.clickRootRow("model")) {
    return { ok: false, reason: "navigation_failed" };
  }
  if (!(await waitUntil(() => page() === "model", deadline))) {
    return { ok: false, reason: "navigation_failed" };
  }
  // Match the rendered row by its own id: the model page also carries a
  // "current model appended" defensive row that has no catalog entry.
  if (!dom.models().includes(pick.value)) {
    return { ok: false, reason: "unknown_value" };
  }
  if (!dom.clickModel(pick.value)) {
    return { ok: false, reason: "unknown_value" };
  }
  return { ok: true };
}

/**
 * The pill's drill-down surface (`ModelPillDom`'s optional members),
 * narrowed to the shape `modelPillDrillPick` actually drives. A DI without
 * these members never reaches this helper — `modelPillPick` only takes the
 * drill path when `drillMenuVisible?.()` reports the shared menu rendered,
 * and a real popover always renders it once open.
 */
type DrillModelPillDom = ModelPillDom &
  Required<
    Pick<
      ModelPillDom,
      | "drillMenuVisible"
      | "drillMenuLevel"
      | "drillMenuGroups"
      | "drillMenuModels"
      | "drillEffortRowVisible"
      | "clickDrillBack"
      | "clickDrillGroup"
      | "clickDrillModel"
      | "clickDrillEffortRow"
      | "clickDrillEffort"
    >
  >;

/**
 * Drives a model/effort pick over the SHARED drill-down menu the pill's
 * popover now renders (cut-2 §D4): a root level (popular picks +
 * one row per connection group + the effort row), a per-connection group
 * level, and an effort level — all keyed by the `data-level`/
 * `data-connection-id`/`data-model-id`/`data-effort` attributes the shared
 * `ModelDrillMenu` markup stamps, never by position computed from a catalog
 * (render order and catalog order can disagree; display names can collide).
 *
 * Same commit-race discipline as `modelPillPick`'s legacy half: every click
 * that changes the level is followed by a bounded `waitUntil` poll for the
 * DOM fact it should produce — a real React commit is not necessarily
 * visible on the very next line. Bounded everywhere: a click that no-ops
 * (row absent, guard drift) fails fast with `navigation_failed` /
 * `effort_row_hidden`, never hangs.
 *
 * Selection semantics:
 * - the CURRENT pinned connection wins when several root levels expose the
 *   same model id (a popular pick plus its own group row); otherwise the
 *   first group in rendered order;
 * - a model must be found rendered (popular strip or an opened group) — a
 *   DIFFERENT model is never clicked as a fallback;
 * - a group whose rendered rows lack the model is backed out of and the
 *   walk continues with the next group.
 */
async function modelPillDrillPick(dom: DrillModelPillDom, pick: ModelPillPick & { value: string }, store: DesktopStoreApi): Promise<FacadeResult> {
  const deadline = MODEL_PILL_COMMIT_DEADLINE_MS;
  /** The level currently on screen, per `data-level`. */
  const level = (): string | null => dom.drillMenuLevel();

  /** Clicks the back button and polls until the root level is showing. */
  const backToRoot = async (): Promise<boolean> => {
    if (!dom.clickDrillBack()) {
      return false;
    }
    return waitUntil(() => level() === "root", deadline);
  };

  if (pick.kind === "effort") {
    // The effort level is only reachable from the root (the root's effort
    // row opens it) — back out of whatever level is showing first.
    if (level() !== "root" && !(await backToRoot())) {
      return { ok: false, reason: "navigation_failed" };
    }
    if (!dom.drillEffortRowVisible()) {
      // A non-reasoning pair renders no effort row at all (design §2.2).
      return { ok: false, reason: "effort_row_hidden" };
    }
    if (!dom.clickDrillEffortRow()) {
      return { ok: false, reason: "effort_row_hidden" };
    }
    if (!(await waitUntil(() => level() === "effort", deadline))) {
      return { ok: false, reason: "navigation_failed" };
    }
    if (!dom.clickDrillEffort(pick.value)) {
      // The row exists only for a level the current pair's vocabulary
      // declares — an off-vocabulary value renders no row to click.
      return { ok: false, reason: "unknown_value" };
    }
    return { ok: true };
  }

  // ── kind:"model" ────────────────────────────────────────────────────────
  // The pinned connection is the pair the session actually runs on — when
  // its group also lists the model, prefer it over a same-id popular pick
  // or another connection's row (the plan's determinism rule).
  const pinnedConnectionId = store.getState().pinnedConnection?.connectionId ?? null;

  /** Every visible model row matching this exact rendered id, in render order. */
  const rowsFor = (modelId: string): Array<{ connectionId: string; modelId: string }> =>
    dom.drillMenuModels().filter((row) => row.modelId === modelId);

  /**
   * Clicks the first rendered row for `modelId`, preferring the pinned
   * connection; polls nothing afterwards — the click is terminal (the
   * component closes the popover on pick).
   */
  const clickModelRow = (modelId: string): boolean => {
    const candidates = rowsFor(modelId);
    if (candidates.length === 0) {
      return false;
    }
    const pinned = pinnedConnectionId !== null ? candidates.find((row) => row.connectionId === pinnedConnectionId) : undefined;
    const target = pinned ?? candidates[0]!;
    return dom.clickDrillModel(target.connectionId, target.modelId);
  };

  // Fast path: the model is visible right now (a popular pick on the root,
  // or we are already sitting in its group's level).
  if (clickModelRow(pick.value)) {
    return { ok: true };
  }

  // General path: make sure we are at the root, then walk the rendered
  // group rows in order, opening each and looking for the model inside.
  if (level() !== "root" && !(await backToRoot())) {
    return { ok: false, reason: "navigation_failed" };
  }
  const groups = dom.drillMenuGroups();
  // The pinned connection's group goes FIRST — when several group levels
  // expose the same model id, the pinned one must win, regardless of the
  // order the root happened to render them in. The rest keep render order.
  const orderedGroups =
    pinnedConnectionId !== null
      ? [...groups].sort((a, b) => Number(b.connectionId === pinnedConnectionId) - Number(a.connectionId === pinnedConnectionId))
      : groups;
  for (const group of orderedGroups) {
    // A group whose level is ALREADY showing re-renders no group rows — its
    // models were already checked by the fast path above; skip it.
    if (level() !== "root") {
      continue;
    }
    if (!dom.clickDrillGroup(group.connectionId)) {
      // The row vanished between the enumeration and the click — a real
      // required navigation failed, not a mere miss.
      return { ok: false, reason: "navigation_failed" };
    }
    if (!(await waitUntil(() => level() === "group", deadline))) {
      return { ok: false, reason: "navigation_failed" };
    }
    if (clickModelRow(pick.value)) {
      return { ok: true };
    }
    // Not in this group: back out to the root and try the next one.
    if (!(await backToRoot())) {
      return { ok: false, reason: "navigation_failed" };
    }
  }
  // Every reachable group was opened and none rendered the id — a genuine
  // unknown value, and no item click ever fired.
  return { ok: false, reason: "unknown_value" };
}

/** Deadline for `waitUntil` polls inside the Settings facade methods (design §5 W4) — same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const SETTINGS_COMMIT_DEADLINE_MS = 500;

/** Deadline for `waitUntil` polls inside `ctxPopoverOpen` (design F12 W4) — same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const CTX_POPOVER_COMMIT_DEADLINE_MS = 500;

/** Deadline for `waitUntil` polls inside `agentCardExpand` (design §4 W4) — same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const AGENT_CARD_COMMIT_DEADLINE_MS = 500;

/** Deadline for `waitUntil` polls inside `mcpToggle`/`mcpImportOpen`'s open-click (design §4 W4) — same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const MCP_PANE_COMMIT_DEADLINE_MS = 500;

/** Deadline for `mcpImportOpen`'s scan-settle poll (design §4 W4) — longer than the other commit deadlines above: the scan is a real main-process fs fan-out (§3 allowlist, up to 6 files) round-tripped over IPC, not a synchronous React click commit. */
const MCP_PANE_SCAN_DEADLINE_MS = 10_000;

/** Deadline for `mcpImportApply`'s post-click results-settle poll (design §4 W4) — same rationale as `MCP_PANE_SCAN_DEADLINE_MS`: a real main-process config write round-tripped over IPC. */
const MCP_PANE_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `waitUntil` polls inside `skillsToggle`/`skillsDelete`'s click-then-confirm steps (design §5 W4) — same rationale as `MCP_PANE_COMMIT_DEADLINE_MS`. */
const SKILLS_PANE_COMMIT_DEADLINE_MS = 500;

/** Deadline for `skillsImportOpen`'s scan-settle poll (design §5 W4) — same rationale as `MCP_PANE_SCAN_DEADLINE_MS`: a real main-process fs fan-out over the §3 allowlist, not a synchronous React click commit. */
const SKILLS_PANE_SCAN_DEADLINE_MS = 10_000;

/** Deadline for `skillsToggle`/`skillsDelete`/`skillsImportApply`'s post-click settle polls (design §5 W4) — same rationale as `MCP_PANE_APPLY_DEADLINE_MS`: a real main-process config/catalog write round-tripped over IPC. */
const SKILLS_PANE_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `ensurePaneScope`'s post-pick readback poll — the ScopeSwitcher's pick is a synchronous local `useState` commit flipping the trigger's `data-scope-value`, no IPC round-trip, same rationale as `SKILLS_PANE_COMMIT_DEADLINE_MS`. */
const SCOPE_SWITCH_COMMIT_DEADLINE_MS = 500;

/**
 * Drives the Settings scope bar (ScopeSwitcher) to the requested pane scope
 * BEFORE the caller's write targets it. Both config panes derive their write
 * scope from the bar alone (`SkillsPane.tsx`/`McpServersPane.tsx`'s
 * `scopeMode`) — the per-dialog scope radios are gone — so writing against a
 * stale bar would silently land in the wrong catalog, and driving a
 * nonexistent radio refuses outright. "user" maps to the bar's user option;
 * "project" to the option for the ACTIVE TAB's workspace — the pane's
 * pre-scope-bar meaning ("the folder the session you are looking at lives
 * in"). The menu's DOM exposes no per-tab attribute (options carry only the
 * opaque entry id), so the active tab's option is resolved through the same
 * main-side list that feeds the bar — `scopeWorkspaces.list()`'s entries
 * carry `tabIds` — and the pick re-verifies that id against the RENDERED
 * options. No active tab, or one whose folder has no option, refuses
 * `scope_unavailable` WITHOUT touching the bar: tab-opening order is not a
 * fallback (the old first-enabled-option pick silently targeted a background
 * tab's folder). Returns `null` once the bar reads the requested scope
 * (already there, or after a pick confirmed by the trigger's own
 * `data-scope-value` readback) — a loud refusal, never a silent write
 * elsewhere.
 */
async function ensurePaneScope(scopeDom: ScopeDom, scope: "project" | "user", tabsStore: TabsStoreApi): Promise<FacadeResult | null> {
  if (scope === "user") {
    return drivePaneScopeTo(scopeDom, "user");
  }
  const workspaceId = await activeTabWorkspaceOptionId(tabsStore);
  if (workspaceId === null) {
    return { ok: false, reason: "scope_unavailable" };
  }
  return drivePaneScopeTo(scopeDom, workspaceId);
}

/** Clicks the bar to the exact selection id (`"user"` or a workspace id) and confirms on the trigger's own `data-scope-value` readback; `scope_unavailable` when the pick never lands. */
async function drivePaneScopeTo(scopeDom: ScopeDom, target: string): Promise<FacadeResult | null> {
  const matches = () => scopeDom.state().selection === target;
  if (matches()) {
    return null;
  }
  const picked = await (target === "user" ? scopeDom.pickUser() : scopeDom.pickWorkspace(target));
  if (!picked) {
    return { ok: false, reason: "scope_unavailable" };
  }
  await nextTick();
  if (matches() || (await waitUntil(matches, SCOPE_SWITCH_COMMIT_DEADLINE_MS))) {
    return null;
  }
  return { ok: false, reason: "scope_unavailable" };
}

/** The scope-workspaces list the Settings bar itself renders from, fetched the same way it is (`scopeWorkspaces.list()`); `null` when the bridge is absent (plain-node test context) or the fetch failed — same lazy-`window` discipline as `realBridge`. */
async function scopeWorkspaceEntries(): Promise<ScopeWorkspaceEntry[] | null> {
  const bridge = typeof window === "undefined" ? undefined : window.anycode?.scopeWorkspaces;
  if (!bridge) {
    return null;
  }
  try {
    const result = await bridge.list();
    return result.ok ? result.workspaces : null;
  } catch {
    return null;
  }
}

/**
 * `scope:"project"`'s concrete pick target: the workspace entry the ACTIVE
 * tab maps to (`entry.tabIds` — the main registry's tab→folder join, the
 * only tab↔workspace mapping the renderer gets), or `null` when there is no
 * active tab or no entry for it.
 */
async function activeTabWorkspaceOptionId(tabsStore: TabsStoreApi): Promise<string | null> {
  const activeTabId = tabsStore.getState().activeTabId;
  if (activeTabId === null) {
    return null;
  }
  const entries = await scopeWorkspaceEntries();
  if (entries === null) {
    return null;
  }
  const entry = entries.find((candidate) => candidate.tabIds.includes(activeTabId));
  return entry === undefined ? null : entry.id;
}

/** Deadline for `waitUntil` polls inside `subagentsOpenEditor`'s open-commit (design §4 W4) — generous enough to cover `openEdit`'s real `bridge.read()` IPC round-trip (main re-resolves the path + fs read), same rationale as `MCP_PANE_SCAN_DEADLINE_MS`. */
const SUBAGENTS_PANE_OPEN_DEADLINE_MS = 10_000;

/** Deadline for `waitUntil` polls inside `subagentsEditorSet`'s per-field commit checks (design §4 W4) — same rationale as `SETTINGS_COMMIT_DEADLINE_MS`: a synchronous local `useState` update, not an IPC round-trip. */
const SUBAGENTS_PANE_COMMIT_DEADLINE_MS = 500;

/** Deadline for `subagentsEditorPreview`'s settle poll (design §4 W4) — same rationale as `SKILLS_PANE_APPLY_DEADLINE_MS`: a real main-process preview build (core's `buildSubagentSystemPrompt`) round-tripped over IPC. */
const SUBAGENTS_PANE_PREVIEW_DEADLINE_MS = 10_000;

/** Deadline for `subagentsEditorSave`/`subagentsDelete`'s post-click settle polls (design §4 W4) — same rationale as `SKILLS_PANE_APPLY_DEADLINE_MS`: a real main-process profile-file write/delete round-tripped over IPC. */
const SUBAGENTS_PANE_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `profileToggleTelemetry`'s post-click settle poll (design/slice-P7.22-cut.md §4 W4) — same rationale as `SKILLS_PANE_APPLY_DEADLINE_MS`: a real main-process atomic user-config write round-tripped over IPC. */
const PROFILE_PANE_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `profileSelectPeriod`/`profileToggleModelsExpanded`'s post-click settle polls — local React `useState` inside `ProfileBody` (`period`/`modelsExpanded`), no IPC round-trip at all, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. Also `profileRefresh`'s poll — that one IS a real IPC round trip (a `getStats()` telemetry-directory scan), but deliberately the SHORT deadline anyway: a local-disk read bounded by the scan's own byte budget, and a "no new data" outcome would otherwise always burn a much longer deadline for no benefit. */
const PROFILE_PANE_COMMIT_DEADLINE_MS = 500;

/**
 * Deadline for the SETTLE poll of `profileRefresh`/`profileRebuild`
 * (S5) — a genuine ceiling, not an expected duration. Three things
 * stack up behind one gesture: a full uncached pass over the owner's own
 * telemetry directory measured 16.2 s to `JSON.parse` alone (defect
 * 3, 60 767 files), a rebuild deliberately re-reads every one of them, and
 * both routes wait out the automatic catch-up chain rather than returning at
 * the first `ready`. The short commit deadline above stays in force for the
 * two things that must happen promptly — the busy window opening after the
 * click, and the rebuild row arming — so a genuinely dead click still fails
 * in half a second instead of a minute.
 */
const PROFILE_PANE_SETTLE_DEADLINE_MS = PROFILE_PANE_SETTLE_DEADLINE_MS_SHARED;

/**
 * Whether the Profile pane currently has ANY pass outstanding (S5).
 * Three independent DOM readings, deliberately OR-ed rather than trusting one:
 * the Refresh button's own `disabled` (`busy = inFlight !== null`), the
 * `data-profile-catchup` flag (an automatic pass that keeps the phase at
 * `ready` on purpose — numbers on screen are real, more history is arriving),
 * and any non-`ready` phase. A pane that reads busy on any of the three is
 * busy; only the conjunction of all three being clear is a settled pane.
 */
function profilePaneWorkInFlight(dom: ProfilePaneDom): boolean {
  const phase = dom.phase();
  return (
    dom.refreshButton()?.disabled === true ||
    dom.catchingUp() ||
    phase === "skeleton" ||
    phase === "cached-updating" ||
    phase === "refreshing"
  );
}

/** The rendered signature `profileRefresh` diffs across a pass — everything this probe can see change, including the honesty note that carries the backlog counter (so a catch-up pass that only shrank the backlog still reads as `changed`). */
function profilePaneSignature(dom: ProfilePaneDom): string {
  return JSON.stringify({
    tiles: dom.tiles(),
    branch: dom.branch(),
    insightRows: dom.insightRows(),
    models: dom.modelRows(),
    notice: dom.coverageNoticeText(),
    truncatedNote: dom.truncatedNoteText(),
    collapseNote: dom.collapseNoteText(),
  });
}

/**
 * Everything a pass leaves behind once it is over: the rendered signature
 * plus the update-error line. Used as the "it really ran" evidence after a
 * click, NOT as the `changed` diff — see `profilePaneStarted`.
 */
function profilePaneAftermath(dom: ProfilePaneDom): string {
  return JSON.stringify([profilePaneSignature(dom), dom.updateErrorText()]);
}

/**
 * Whether the click just delivered actually set a pass going. The busy window
 * is the primary evidence, but it is NOT the only one, and treating it as the
 * only one produced a live false negative: a rebuild whose cache-file delete
 * fails with EACCES refuses inside main before any directory work, so the
 * whole request opened and closed between two polls and the route reported
 * `did_not_start` for a pass that had demonstrably run and printed its own
 * error banner.
 *
 * So a pass that is already over counts too, recognised by what it left on
 * the pane: a new update-error line, or any change to the rendered
 * signature. A click a disabled button swallowed leaves neither, which is the
 * case this gate exists to catch, and it still fails.
 */
async function profilePaneStarted(dom: ProfilePaneDom, aftermathBefore: string): Promise<boolean> {
  return waitUntil(
    () => profilePaneWorkInFlight(dom) || profilePaneAftermath(dom) !== aftermathBefore,
    PROFILE_PANE_COMMIT_DEADLINE_MS,
  );
}

/**
 * One work-left counter off the pane root's `data-*` contract, or `null` when
 * the attribute is absent (no view on screen: the `skeleton` phase, or a
 * refusal with nothing to show).
 *
 * WHY AN ATTRIBUTE AND NOT THE COPY (S5 final pass). This probe used
 * to parse "N files left" out of the honesty notes. That copy was rewritten
 * three times inside alone, and a fourth rewording would have turned
 * the reading into a silent `0` — a probe reporting "nothing left" over a
 * backlog of sixty thousand files, with every unit test still green because
 * the tests fed the fake the same sentence the parser expected.
 * `profilePaneDataAttributes` publishes both counters as digits from ONE
 * pinned source, so the probe and the pane cannot drift apart.
 *
 * A non-numeric attribute value reads `null` rather than `0`, for the same
 * reason: "I cannot see it" and "I see nothing left" are different facts.
 */
function profilePaneCounter(raw: string | null): number | null {
  // The empty string is excluded by hand: `Number("")` is 0, so an attribute
  // stamped with no value would otherwise read as the very "nothing left"
  // this function exists to stop being invented.
  if (raw === null || raw.trim() === "") {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Whether the pane's own counters say a further pass has something to do.
 *
 * BOTH counters, not just the backlog: the S4 catch-up chain continues while
 * EITHER the unread-file backlog or the count of unconverged exact sessions
 * is non-zero (`shouldAutoContinue` -> `profileWorkLeft`), so a "did it
 * finish?" test written on the backlog alone reports done one pass early on
 * any directory whose last budget cut fell inside the exact-activity pass.
 * An absent counter is not work: the pane has no view at all.
 */
function profilePaneWorkLeft(dom: ProfilePaneDom): boolean {
  return (profilePaneCounter(dom.backlogAttr()) ?? 0) > 0 || (profilePaneCounter(dom.pendingExactAttr()) ?? 0) > 0;
}

/**
 * Waits out everything one gesture set in motion — the pass itself plus the
 * automatic catch-up chain behind it — and answers whether the pane really
 * came to rest inside `deadlineMs`. Shared by `profileRefresh` and
 * `profileRebuild`; `true` is also the reading for a pane that unmounted
 * mid-wait (the caller checks `mounted()` itself and turns that into its own
 * refusal).
 *
 * TWO CONDITIONS, because since S4 "no pass is outstanding right now" stopped
 * being the same fact as "the pane has finished". The chain issues its next
 * pass from the previous pass's own settle callback, so the two React updates
 * are batched into one commit and the idle frame between them is invisible
 * TODAY — but that is a property of React's batching, not of anything this
 * probe can see, and a route whose only stop condition is the busy flag would
 * report `ok:true` mid-chain the moment that batching stopped holding. The
 * pane's own counters are the durable statement of work left, so an idle pane
 * that still publishes work gets one commit window to reopen the busy
 * window.
 *
 * Nothing reopening is a legitimate end, not a timeout: an idle pane with
 * work left is a chain the progress guard stopped for good (`autoStalled` —
 * an unreadable newest file, repeated passes returning identical numbers),
 * and the pane is honest about it in the coverage-collapse note. Waiting for
 * counters that nothing is working on would turn that state into a 60-second
 * `did_not_settle` instead of the `ok:true` it is.
 */
async function waitForProfilePaneSettled(dom: ProfilePaneDom, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const idle = await waitUntil(() => !dom.mounted() || !profilePaneWorkInFlight(dom), deadline - Date.now());
    if (!idle) {
      return false;
    }
    if (!dom.mounted() || !profilePaneWorkLeft(dom)) {
      return true;
    }
    const grace = Math.min(PROFILE_PANE_COMMIT_DEADLINE_MS, deadline - Date.now());
    if (!(await waitUntil(() => profilePaneWorkInFlight(dom), grace))) {
      return true;
    }
  }
}

/** Deadline for `visionSelectConnection`/`visionSetModel`'s commit polls and `visionTurnOff`'s arm step (slice E2c) — local React `useState` (`connectionId`/`modelId`/`confirmingOff`), no IPC round-trip at all, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const VISION_PANE_COMMIT_DEADLINE_MS = 500;

/** Deadline for `visionSave`/`visionTurnOff`'s confirm-step settle polls (slice E2c) — same rationale as `PROFILE_PANE_APPLY_DEADLINE_MS`: both round-trip the real `recognizerSet` channel, an atomic settings.json write over IPC. */
const VISION_PANE_APPLY_DEADLINE_MS = 10_000;

/**
 * Deadline for `visionProbe`'s settle poll (slice E2c) — a genuine
 * ceiling, not an expected duration, sized against `recognizer-probe.ts`'s OWN
 * worst case rather than reused from an existing constant: the probe spawns a
 * child whose own abort budget is `RECOGNIZER_PROBE_TIMEOUT_MS` (60 000 ms),
 * and the parent then waits a further `RECOGNIZER_PROBE_KILL_GRACE_MS`
 * (2 000 ms) past that before it can even report a timeout — a true worst
 * case of ~62 s. This file's own longest existing deadline
 * (`PROFILE_PANE_SETTLE_DEADLINE_MS`, 60 000 ms) sits BELOW that true ceiling,
 * so reusing it here would risk this route reporting `did_not_settle` up to
 * ~2 s before the real IPC call it is waiting on has even resolved — exactly
 * the failure-path case (an unreachable/hanging recognizer endpoint) a caller
 * of this route is most likely to be exercising on purpose. Sized with
 * headroom above the true ceiling rather than flush against it.
 */
const VISION_PANE_PROBE_DEADLINE_MS = VISION_PANE_PROBE_DEADLINE_MS_SHARED;

/** Deadline for `shortcutsStartRecord`'s post-click settle poll (design/slice-P7.24-cut.md §4 W4) — local React `useState`, no IPC round-trip, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const SHORTCUTS_PANE_COMMIT_DEADLINE_MS = 500;

/** Deadline for `shortcutsRemoveBinding`/`shortcutsReset`'s post-click settle polls (design §4 W4) — same rationale as `SKILLS_PANE_APPLY_DEADLINE_MS`: a real `setPatch` settings.json write round-tripped over IPC. */
const SHORTCUTS_PANE_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `checkpointPanelState`'s post-request settle poll (design slice-P7.26-R2-ratification.md §1 W3; rework) — same rationale as `MCP_PANE_SCAN_DEADLINE_MS`: a real host round-trip (`checkpoint_list_request` -> store array replacement -> `checkpoint_list` reply), not a synchronous commit. */
const CHECKPOINT_PANEL_LOAD_DEADLINE_MS = 3_000;

/** Deadline for `checkpointRewind`'s post-send settle poll (design §1 W3) — longer than the other host-round-trip deadlines above: a rewind writes a mandatory safety checkpoint (shadow-git commit) AND restores files across a two-tree diff before the host ever replies. */
const REWIND_SETTLE_DEADLINE_MS = 15_000;

/** Deadline for `startScreenToggleProjectMenu`'s post-click settle poll (design/slice-F5-1b-cut.md §2-D4) — local React `useState`, no IPC round-trip, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const START_SCREEN_COMMIT_DEADLINE_MS = 500;

/** Deadline for the provider connections grid/drawer's post-click settle polls (W12) — generous enough for a real connection-CRUD/secret-vault IPC round-trip (main writes settings.json / the OS keychain), same rationale as `MCP_PANE_COMMIT_DEADLINE_MS`. */
const PROVIDER_PANE_COMMIT_DEADLINE_MS = 2_000;

/** Deadline for `codexProfileChipOpen`/`Pick`'s post-click commit polls (W4-F0 probe (b)) — local React `useState`, no IPC round-trip, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const CODEX_CHIP_COMMIT_DEADLINE_MS = 500;

/** Deadline for `codexImportOpen`'s dialog open/close commit polls (W4-F0 probe (c)) — local React `useState` + `<dialog>` showModal, same rationale as `MODEL_PILL_COMMIT_DEADLINE_MS`. */
const CODEX_IMPORT_COMMIT_DEADLINE_MS = 500;

/** Deadline for `codexImportSetProfile`/`SelectRollout`'s settle polls (W4-F0 probe (c)) — a real main-process fs scan / bounded rollout-head parse round-tripped over IPC, same rationale as `MCP_PANE_SCAN_DEADLINE_MS`. The settle predicate is identity-gated (W4-F0c finding B): it requires the dialog's own provenance stamp to name the awaited profile/file, so no loading-appear pre-wait exists — a settled DOM still showing the previous selection's reply simply keeps polling. */
const CODEX_IMPORT_LIST_DEADLINE_MS = 10_000;

/** Deadline for `codexImportApply`'s post-click settle poll (W4-F0 probe (c)) — a real import (≤32 MiB rollout parse + session persist) plus the resume-path tab open, same rationale as `MCP_PANE_APPLY_DEADLINE_MS`. */
const CODEX_IMPORT_APPLY_DEADLINE_MS = 10_000;

/** Deadline for `workflowStepClick`'s post-click settle poll (slice S4) — same 500ms budget as `AGENT_CARD_COMMIT_DEADLINE_MS`: a local `useState` toggle (`selectedStepId`) with no async work of its own. */
const WORKFLOW_STEP_CLICK_COMMIT_DEADLINE_MS = 500;

/** Deadline for `workflowMapToggle`'s post-click settle poll — same 500ms budget as `WORKFLOW_STEP_CLICK_COMMIT_DEADLINE_MS`: a local `useState` toggle (`WorkflowStepsBody`'s own `mapOpen`) with no async work of its own. */
const WORKFLOW_MAP_TOGGLE_COMMIT_DEADLINE_MS = 500;

/** Reads a button's rendered label + disabled state (shared by the codex pane/import DOM accessors below). */
function buttonFacts(button: HTMLButtonElement): { label: string; disabled: boolean } {
  return { label: (button.textContent ?? "").trim(), disabled: button.disabled };
}

/**
 * First 12 hex chars of SHA-256 over the exact rendered text (W4-F0c finding
 * A): 48 bits — collision-safe for measurement discrimination, useless for
 * recovering the content from an opportunistically-read smoke log. Computed
 * HERE in the facade (the custody enforcement point — one shape truth for
 * facade and wire, no main-side transform); `crypto.subtle` is why
 * `codexImportState()` is async.
 */
async function sha256Prefix12(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

/**
 * Custody redaction for one rollout row (W4-F0c finding A): raw session text
 * (`cwd`, `preview`) is reduced to presence/length/digest before it can reach
 * `CodexImportState` — the only shape the HTTP channel ever serializes.
 */
async function redactRolloutRow(row: CodexImportRolloutRowDomFacts): Promise<CodexImportRolloutRowState> {
  // Every row field is read HERE, synchronously at entry (W4-F0e finding H1):
  // Promise.all's map runs this far before codexImportState's await, so the
  // whole row belongs to the same atomic snapshot — no field is read after
  // the digest suspension (the literal-order form this replaces read
  // `selected` post-await).
  const { fileName, timestamp, size, cwd, preview, selected } = row;
  return {
    fileName: fileName ?? "",
    timestamp,
    size,
    cwdRendered: cwd !== null,
    preview:
      preview === null
        ? { rendered: false, length: 0, sha256_12: null }
        : { rendered: true, length: preview.length, sha256_12: await sha256Prefix12(preview) },
    selected,
  };
}

/**
 * The real Codex-pane DOM accessor (W4-F0 probe (a)): queries live at call
 * time, same laziness discipline as `realMcpPaneDom` (safe to evaluate as a
 * default parameter outside a browser; tests always pass an explicit
 * `codexPaneDom` and never reach this). The pane carries no dedicated root
 * class of its own — it mounts as `CodexEnginePane`'s `.settings-section`
 * inside SettingsScreen's `#settings-pane-codex` container (the id only ever
 * exists on the ACTIVE pane), so `mounted()` is an unambiguous reading. The
 * binary block's facts are parsed off the pane's own rendered description
 * lines (path `<code>` + "(source)" suffix; "Supported range: … Recommended:
 * …") — byte-parity with the on-screen copy, the only render-side source
 * these facts have.
 */
export function realCodexPaneDom(): CodexPaneDom {
  function pane(): HTMLElement | null {
    return document.querySelector<HTMLElement>("#settings-pane-codex .settings-section");
  }
  /** The binary action row: the one `.settings-field-row` holding the always-rendered "Recheck all" button. */
  function actionRow(): HTMLElement | null {
    const root = pane();
    if (!root) {
      return null;
    }
    for (const row of Array.from(root.querySelectorAll<HTMLElement>(":scope > .settings-field-row"))) {
      const labels = Array.from(row.querySelectorAll<HTMLButtonElement>("button")).map((b) => (b.textContent ?? "").trim());
      if (labels.includes("Recheck all")) {
        return row;
      }
    }
    return null;
  }
  function actionButtons(): HTMLButtonElement[] {
    return Array.from(actionRow()?.querySelectorAll<HTMLButtonElement>("button") ?? []);
  }
  function findAction(label: string): HTMLButtonElement | null {
    return actionButtons().find((b) => (b.textContent ?? "").trim() === label) ?? null;
  }
  function installButtonEl(): HTMLButtonElement | null {
    return actionRow()?.querySelector<HTMLButtonElement>(".ak-btn--primary") ?? null;
  }
  function parseRow(li: HTMLLIElement): CodexPaneRowState {
    const status = li.querySelector<HTMLElement>(".settings-secret-status");
    const toneMatch = /\bsettings-secret-status-([a-z]+)\b/.exec(status?.className ?? "");
    return {
      label: (li.querySelector(".settings-mcp-name")?.textContent ?? "").trim(),
      statusHeadline: (status?.textContent ?? "").trim(),
      statusTone: toneMatch ? toneMatch[1]! : "",
      statusDetail: (li.querySelector(".settings-mcp-detail")?.textContent ?? "").trim(),
      // Presence only — the rendered address itself never crosses the
      // automation channel (custody §4.4: no e-mail in logs/telemetry/disk).
      emailRendered: li.querySelector(".codex-profile-email") !== null,
      quotaLines: Array.from(li.querySelectorAll(".codex-profile-quota-line")).map((line) => (line.textContent ?? "").trim()),
      buttons: Array.from(li.querySelectorAll<HTMLButtonElement>(".settings-field-row button")).map(buttonFacts),
      signingIn: li.querySelector(".settings-oauth-pending") !== null,
    };
  }
  return {
    mounted: () => pane() !== null,
    binary: () => {
      const root = pane();
      const status = root?.querySelector<HTMLElement>(":scope > .settings-field-row .settings-secret-status") ?? null;
      const toneMatch = /\bsettings-secret-status-([a-z]+)\b/.exec(status?.className ?? "");
      const descriptions = Array.from(root?.querySelectorAll<HTMLElement>(":scope > .settings-page-description") ?? []);
      // The path line is the one description whose FIRST element child is the
      // `<code>{binaryPath}</code>` followed by the "(source label)" suffix.
      const pathLine = descriptions.find((p) => p.firstElementChild?.tagName === "CODE" && /\(([^)]*)\)\s*$/.test(p.textContent ?? ""));
      const pathSuffix = /\(([^)]*)\)\s*$/.exec(pathLine?.textContent ?? "");
      const supportLine = descriptions.find((p) => (p.textContent ?? "").startsWith("Supported range:"));
      const supportCodes = Array.from(supportLine?.querySelectorAll("code") ?? []).map((code) => (code.textContent ?? "").trim());
      const manifestSourceMatch = /\((network|cache|bundled)\)/.exec(supportLine?.textContent ?? "");
      const install = installButtonEl();
      return {
        statusHeadline: (status?.textContent ?? "").trim(),
        statusTone: toneMatch ? toneMatch[1]! : "",
        // The FIRST description line is the status detail (rendered
        // unconditionally, straight after the status row).
        statusDetail: (descriptions[0]?.textContent ?? "").trim(),
        binaryPath: pathLine ? ((pathLine.querySelector("code")?.textContent ?? "").trim() || null) : null,
        sourceLabel: pathSuffix ? pathSuffix[1]! : null,
        supportedRange: supportCodes[0] ?? null,
        recommended: supportCodes[1] ?? null,
        manifestSource: manifestSourceMatch ? manifestSourceMatch[1]! : null,
        installButton: install ? buttonFacts(install) : null,
        riskToggleVisible: findAction("Use anyway") !== null,
        actions: actionButtons().map(buttonFacts),
      };
    },
    rows: () => Array.from(pane()?.querySelectorAll<HTMLLIElement>(".codex-profile-row") ?? []).map(parseRow),
    notices: () => Array.from(pane()?.querySelectorAll(":scope > .settings-notice") ?? []).map((el) => (el.textContent ?? "").trim()),
    actionButton: (label) => {
      const button = findAction(label);
      return button ? { disabled: button.disabled } : null;
    },
    clickAction: (label) => {
      const button = findAction(label);
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    installButton: () => {
      const button = installButtonEl();
      return button ? buttonFacts(button) : null;
    },
    clickInstall: () => {
      const button = installButtonEl();
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    clickImportSession: () => {
      const root = pane();
      const button = Array.from(root?.querySelectorAll<HTMLButtonElement>(":scope > .settings-field-row > button") ?? []).find(
        (b) => (b.textContent ?? "").trim() === "Import a Codex session…",
      );
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    trust: () => {
      const button = findAction("Trust this binary…");
      if (!button) {
        return null;
      }
      return {
        binaryPath: button.getAttribute("data-trust-binary-path") ?? "",
        reason: button.getAttribute("data-trust-reason") ?? "",
        buttonVisible: button.offsetParent !== null,
        staleConsent: button.getAttribute("data-trust-stale-consent") === "true",
      };
    },
  };
}

/**
 * The real binary-trust dialog DOM accessor (CUT-S4.md §3.8):
 * queries live at call time, same laziness discipline as `realCodexPaneDom`.
 * Disambiguated from ConsentDialog.tsx's own `.consent-dialog` node by the
 * `data-binary-trust-dialog` attribute BinaryTrustDialog.tsx stamps on the
 * kit Modal's `<dialog>` root via its `data` prop — never class name alone,
 * since both dialogs put `consent-dialog` on their modal. `visible` reads the
 * native `<dialog>` element's OWN `.open` boolean property (the browser's top-layer promotion signal, set synchronously inside the
 * component's open effect) rather than `offsetParent` — an open modal
 * `<dialog>` is promoted to the top layer with UA-stylesheet `position:
 * fixed`, for which `offsetParent` is spec'd to read `null` regardless of
 * actual visibility, so that convention (used elsewhere in this file for
 * in-flow buttons) would be a false negative here. The DOM-presence-vs-
 * native-open gap it exists to catch: a React commit lands the `<dialog>`
 * node in the DOM one tick before the open effect promotes it — `open:true`
 * with `visible:false` in that transient window is a genuine, meaningful
 * reading, not noise.
 */
function realBinaryTrustDialogDom(): BinaryTrustDialogDom {
  function dialog(): HTMLDialogElement | null {
    return document.querySelector<HTMLDialogElement>("dialog[data-binary-trust-dialog]");
  }
  return {
    state: () => {
      const el = dialog();
      if (!el) {
        return { open: false, visible: false };
      }
      return {
        open: true,
        binaryPath: el.getAttribute("data-trust-binary-path") ?? undefined,
        reason: el.getAttribute("data-trust-reason") ?? undefined,
        visible: el.open,
        staleConsent: el.getAttribute("data-trust-stale-consent") === "true",
      };
    },
    clickAccept: () => {
      const button = dialog()?.querySelector<HTMLButtonElement>(".consent-accept-button") ?? null;
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    clickDecline: () => {
      const button = dialog()?.querySelector<HTMLButtonElement>(".consent-decline-button") ?? null;
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
  };
}

/**
 * The real Trusted-binaries Settings-section DOM accessor (
 * D-S4-7): queries live at call time, same laziness discipline as
 * `realCodexPaneDom`. Scoped to the Permissions pane's own container
 * (`#settings-pane-permissions`, the SettingsScreen.tsx convention every
 * pane-scoped probe in this file relies on) so a row never reads as present
 * while a DIFFERENT pane is active. `.trusted-binary-row`/
 * `.trusted-binary-revoke` are dedicated automation-query classes
 * (TrustedBinariesSection.tsx) — deliberately not the reused
 * `.settings-mcp-row` alone, so this probe can never accidentally read a
 * Codex/MCP pane's own rows.
 */
function realTrustedBinariesSectionDom(): TrustedBinariesSectionDom {
  function section(): HTMLElement | null {
    return document.querySelector<HTMLElement>("#settings-pane-permissions .trusted-binaries-section");
  }
  function rowEls(): HTMLElement[] {
    return Array.from(section()?.querySelectorAll<HTMLElement>(".trusted-binary-row") ?? []);
  }
  return {
    mounted: () => section() !== null,
    rows: () =>
      rowEls().map((row) => ({
        path: row.getAttribute("data-trusted-binary-path") ?? "",
        visible: row.offsetParent !== null,
      })),
    clickRevoke: (path) => {
      const row = rowEls().find((r) => r.getAttribute("data-trusted-binary-path") === path);
      const button = row?.querySelector<HTMLButtonElement>(".trusted-binary-revoke") ?? null;
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
  };
}

/**
 * The real codex profile chip DOM accessor (W4-F0 probe (b)): queries live at
 * call time, same laziness discipline as `realModelPillDom` (whose CSS
 * vocabulary the chip reuses under its own `.start-codex-profile` root —
 * StartScreen.tsx only ever renders it while a codex draft with registered
 * profiles is showing, so `mounted()` is an unambiguous reading).
 */
function realCodexProfileChipDom(): CodexProfileChipDom {
  function root(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".start-codex-profile");
  }
  function popover(): HTMLElement | null {
    return root()?.querySelector<HTMLElement>(".model-pill-popover") ?? null;
  }
  function optionButtons(): HTMLButtonElement[] {
    return Array.from(popover()?.querySelectorAll<HTMLButtonElement>(".model-pill-item") ?? []);
  }
  return {
    mounted: () => root() !== null,
    label: () => (root()?.querySelector(".model-pill-label")?.textContent ?? "").trim(),
    menuOpen: () => popover() !== null,
    options: () =>
      optionButtons().map((button) => ({
        label: (button.querySelector(".model-pill-item-name")?.textContent ?? "").trim(),
        disabled: button.disabled,
        current: button.getAttribute("aria-checked") === "true",
      })),
    addAccountLast: () => {
      const buttons = Array.from(popover()?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      const last = buttons[buttons.length - 1];
      return last !== undefined && last.classList.contains("model-pill-row") && (last.textContent ?? "").trim() === "Add account…";
    },
    clickChip: () => {
      root()?.querySelector<HTMLButtonElement>(".model-pill-chip")?.click();
    },
    clickOptionAt: (index) => {
      const button = optionButtons()[index];
      if (button === undefined) {
        return false;
      }
      button.click();
      return true;
    },
  };
}

/** The rollout-import dialog's list-loading placeholder literal — byte-parity with `CodexRolloutImportDialog.tsx`'s own render. */
const CODEX_IMPORT_LIST_LOADING_TEXT = "Loading sessions…";
/** The rollout-import dialog's preview-loading placeholder literal — byte-parity with `CodexRolloutImportDialog.tsx`'s own render. */
const CODEX_IMPORT_PREVIEW_LOADING_TEXT = "Loading preview…";

/**
 * The real rollout-import dialog DOM accessor (W4-F0 probe (c)): queries live
 * at call time, same laziness discipline as `realCodexPaneDom` above.
 * `.codex-rollout-dialog` only ever mounts while the pane's import entry
 * point opened it, so `open()` is an unambiguous reading. The profile select
 * is the dialog body's FIRST `.settings-field-row select` (the model select
 * only ever renders inside `.codex-rollout-preview`, so the two cannot be
 * confused structurally).
 */
function realCodexImportDialogDom(): CodexImportDialogDom {
  function dialog(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".codex-rollout-dialog");
  }
  function profileSelect(): HTMLSelectElement | null {
    return dialog()?.querySelector<HTMLSelectElement>(".mcp-dialog-body > .settings-field-row select") ?? null;
  }
  function listBlock(): HTMLElement | null {
    return dialog()?.querySelector<HTMLElement>(".codex-rollout-list") ?? null;
  }
  function previewBlock(): HTMLElement | null {
    return dialog()?.querySelector<HTMLElement>(".codex-rollout-preview") ?? null;
  }
  function modelSelect(): HTMLSelectElement | null {
    return previewBlock()?.querySelector<HTMLSelectElement>("select") ?? null;
  }
  function importButtonEl(): HTMLButtonElement | null {
    return dialog()?.querySelector<HTMLButtonElement>(".mcp-dialog-actions .ak-btn--primary") ?? null;
  }
  function rolloutRadios(): HTMLInputElement[] {
    return Array.from(listBlock()?.querySelectorAll<HTMLInputElement>('.codex-rollout-row input[type="radio"]') ?? []);
  }
  function listEmpty(): string | null {
    const text = listBlock()?.querySelector(".settings-mcp-empty, .ak-empty--inline")?.textContent ?? null;
    return text === null ? null : text.trim();
  }
  function previewEmpty(): string | null {
    const text = previewBlock()?.querySelector(".settings-mcp-empty, .ak-empty--inline")?.textContent ?? null;
    return text === null ? null : text.trim();
  }
  return {
    open: () => dialog() !== null,
    clickClose: () => {
      const button = Array.from(dialog()?.querySelectorAll<HTMLButtonElement>(".mcp-dialog-actions button") ?? []).find(
        (b) => (b.textContent ?? "").trim() === "Close",
      );
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    profileValue: () => profileSelect()?.value ?? "",
    profileOptions: () =>
      Array.from(profileSelect()?.querySelectorAll("option") ?? [])
        .filter((option) => !option.disabled)
        .map((option) => ({ id: option.value, label: (option.textContent ?? "").trim() })),
    setProfile: (id) => {
      const select = profileSelect();
      if (!select || !Array.from(select.options).some((option) => option.value === id)) {
        return false;
      }
      setNativeSelectValue(select, id);
      return true;
    },
    listEmptyText: listEmpty,
    listLoadingVisible: () => listEmpty() === CODEX_IMPORT_LIST_LOADING_TEXT,
    listSettled: () => {
      const block = listBlock();
      if (!block) {
        return false;
      }
      const empty = listEmpty();
      if (empty === CODEX_IMPORT_LIST_LOADING_TEXT) {
        return false;
      }
      return empty !== null || block.querySelector(".codex-rollout-row") !== null || block.querySelector(".settings-notice") !== null;
    },
    rolloutsFor: () => listBlock()?.getAttribute("data-rollouts-for") ?? null,
    rollouts: () =>
      Array.from(listBlock()?.querySelectorAll<HTMLLIElement>(".codex-rollout-row") ?? []).map((li) => ({
        fileName: li.getAttribute("data-file-name"),
        timestamp: (li.querySelector(".codex-rollout-timestamp")?.textContent ?? "").trim(),
        size: (li.querySelector(".codex-rollout-size")?.textContent ?? "").trim(),
        cwd: li.querySelector(".settings-mcp-detail")?.textContent?.trim() ?? null,
        preview: li.querySelector(".codex-rollout-preview-line")?.textContent?.trim() ?? null,
        selected: li.querySelector<HTMLInputElement>('input[type="radio"]')?.checked ?? false,
      })),
    clickRolloutAt: (index) => {
      const radio = rolloutRadios()[index];
      if (radio === undefined) {
        return false;
      }
      radio.click();
      return true;
    },
    previewLoadingVisible: () => previewEmpty() === CODEX_IMPORT_PREVIEW_LOADING_TEXT,
    previewSettled: () => {
      const block = previewBlock();
      if (!block) {
        return false;
      }
      if (previewEmpty() === CODEX_IMPORT_PREVIEW_LOADING_TEXT) {
        return false;
      }
      return block.querySelector(".settings-section-title") !== null || block.querySelector(".settings-notice") !== null;
    },
    previewFor: () => previewBlock()?.getAttribute("data-preview-for") ?? null,
    statsLines: () => Array.from(previewBlock()?.querySelectorAll(".codex-rollout-stat-line") ?? []).map((el) => (el.textContent ?? "").trim()),
    notices: () => Array.from(dialog()?.querySelectorAll(".settings-notice") ?? []).map((el) => (el.textContent ?? "").trim()),
    modelValue: () => modelSelect()?.value ?? null,
    modelOptions: () =>
      Array.from(modelSelect()?.querySelectorAll("option") ?? []).map((option) => ({
        id: option.value,
        name: (option.textContent ?? "").trim(),
      })),
    setModel: (id) => {
      const select = modelSelect();
      if (!select || !Array.from(select.options).some((option) => option.value === id)) {
        return false;
      }
      setNativeSelectValue(select, id);
      return true;
    },
    importButton: () => {
      const button = importButtonEl();
      return button ? buttonFacts(button) : null;
    },
    clickImport: () => {
      const button = importButtonEl();
      if (!button || button.disabled) {
        return false;
      }
      button.click();
      return true;
    },
  };
}

/**
 * The real sidebar accessor. Queries live at call time, same
 * laziness discipline as `realSettingsDom`. Rows are read through
 * `.sidebar-row-title` INSIDE each `.sidebar-group` section — the cut toggle
 * deliberately does not carry `.sidebar-row`, so it can never be miscounted as
 * a task row here either.
 */
function realSidebarDom(): SidebarDom {
  function sections(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".sidebar-group"));
  }
  function sectionFor(workspace: string): HTMLElement | null {
    return sections().find((s) => s.querySelector(".sidebar-group-label")?.getAttribute("title") === workspace) ?? null;
  }
  function searchInput(): HTMLInputElement | null {
    return document.querySelector<HTMLInputElement>(".sidebar-search .ak-search input");
  }
  return {
    groups: () =>
      sections().map((section) => {
        const heading = section.querySelector(".sidebar-group-label");
        const toggle = section.querySelector<HTMLButtonElement>(".sidebar-group-toggle");
        const more = section.querySelector<HTMLButtonElement>(".sidebar-group-more");
        return {
          workspace: heading?.getAttribute("title") ?? "",
          label: section.querySelector(".sidebar-group-name")?.textContent?.trim() ?? "",
          expanded: toggle?.getAttribute("aria-expanded") === "true",
          rowTitles: Array.from(section.querySelectorAll<HTMLElement>(".sidebar-row .sidebar-row-title")).map(
            (el) => el.textContent?.trim() ?? "",
          ),
          more:
            more === null
              ? null
              : { label: more.textContent?.trim() ?? "", expanded: more.getAttribute("aria-expanded") === "true" },
        };
      }),
    clickMore: (workspace) => {
      const button = sectionFor(workspace)?.querySelector<HTMLButtonElement>(".sidebar-group-more") ?? null;
      if (!button) {
        return false;
      }
      button.click();
      return true;
    },
    filterQuery: () => searchInput()?.value ?? "",
    setFilter: (query) => {
      const input = searchInput();
      if (!input) {
        return false;
      }
      setNativeInputValue(input, query);
      return true;
    },
  };
}

/**
 * Reverse of Composer's own `bytesToBase64` — used only by `sendPrompt`'s
 * image path below, decoding the base64 handlers.ts (main) already read off
 * disk. `atob` (not `Buffer`) because this module runs in the renderer, same
 * global Composer's encoder relies on.
 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Tail path segment for the queue-list pill / transcript badge (`QueuedPromptImage.name`) — no node:path in a renderer module, same bare-lastIndexOf discipline as core's `imageExtensionOf`. */
function basenameOfPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/**
 * Builds an `AutomationFacade` over the given registry/tabs-store/bridge.
 * `createAutomationFacade()` with no arguments (what `installAutomation`
 * uses) wires the app's real singletons; tests pass fakes built the same way
 * tab-registry.test.ts does (`createTabRegistry`/`createTabsStore` over fake
 * ports) plus a stub `AnycodeBridge`.
 */
export function createAutomationFacade(
  registry: TabRegistry = tabRegistry,
  tabsStore: TabsStoreApi = useTabsStore,
  bridge: AnycodeBridge = realBridge(),
  dom: TranscriptDom = realTranscriptDom(),
  todoPanelDom: TodoPanelDom = realTodoPanelDom(),
  startScreenDom: StartScreenDom = realStartScreenDom(),
  modelPillDom: ModelPillDom = realModelPillDom(),
  settingsStore: SettingsStoreApi = useSettingsStore,
  settingsDom: SettingsDom = realSettingsDom(),
  ctxPopoverDom: CtxPopoverDom = realCtxPopoverDom(),
  agentCardDom: AgentCardDom = realAgentCardDom(),
  mcpPaneDom: McpPaneDom = realMcpPaneDom(),
  skillsPaneDom: SkillsPaneDom = realSkillsPaneDom(),
  subagentsPaneDom: SubagentsPaneDom = realSubagentsPaneDom(),
  profilePaneDom: ProfilePaneDom = realProfilePaneDom(),
  composerSlashDom: ComposerSlashDom = realComposerSlashDom(),
  shortcutsPaneDom: ShortcutsPaneDom = realShortcutsPaneDom(),
  lspPanelDom: LspPanelDom = realLspPanelDom(),
  hooksPanelDom: HooksPanelDom = realHooksPanelDom(),
  transcriptBlockDom: TranscriptBlockDom = realTranscriptBlockDom(),
  tryAgainButtonDom: TryAgainButtonDom = realTryAgainButtonDom(),
  providerPaneDom: ProviderPaneDom = realProviderPaneDom(),
  codexPaneDom: CodexPaneDom = realCodexPaneDom(),
  codexProfileChipDom: CodexProfileChipDom = realCodexProfileChipDom(),
  codexImportDom: CodexImportDialogDom = realCodexImportDialogDom(),
  // appended at the END of this long positional-parameter list on
  // purpose — every existing test call site in automation.test.ts supplies
  // these DI params POSITIONALLY, so inserting new ones anywhere upstream
  // (even right beside their nearest thematic neighbor, `codexPaneDom`)
  // silently reassigns every parameter after the insertion point. Caught
  // exactly this way: `tsc` red on three existing positional calls when a
  // first draft inserted these two between `codexPaneDom` and
  // `codexProfileChipDom`.
  binaryTrustDialogDom: BinaryTrustDialogDom = realBinaryTrustDialogDom(),
  trustedBinariesSectionDom: TrustedBinariesSectionDom = realTrustedBinariesSectionDom(),
  // Positions 27-28 above are pinned by `buildTrustFacade`'s annotated
  // positional call; `childLayoutStore` has no positional call site and so
  // follows them at 29 rather than displacing them.
  childLayoutStore: ChildLayoutStoreApi = defaultChildLayoutStore,
  // appended at the END for the reason spelled out at positions
  // 27-28 above — every existing positional call site would shift otherwise.
  sidebarDom: SidebarDom = realSidebarDom(),
  // S5: appended at the END for the same reason.
  settingsLayoutDom: SettingsLayoutDom = realSettingsLayoutDom(),
  // appended at the END for the same reason (every existing
  // positional call site would shift otherwise).
  dockDom: DockDom = realDockDom(),
  // slice S4: appended at the END for the same reason.
  workflowStepsDom: WorkflowStepsDom = realWorkflowStepsDom(),
  // slice E2c: appended at the END for the same reason as every DI
  // param above it — every existing positional call site would shift
  // otherwise.
  visionPaneDom: VisionPaneDom = realVisionPaneDom(),
  // S2: appended at the END for the same reason as every DI param
  // above it — every existing positional call site would shift otherwise.
  // `replayTimer` stays optional rather than defaulted here so that passing
  // `undefined` lands on `createReplayClock`'s own real-`setTimeout` default.
  replayStore: ReplayStoreApi = defaultReplayStore,
  replayTimer?: ReplayTimer,
  // S8.3: appended at the END for the same reason as every DI param
  // above it — every existing positional call site would shift otherwise.
  childCloseDom: ChildCloseDom = realChildCloseDom(),
  // S9.4: appended at the END for the same reason as every DI param
  // above it — every existing positional call site would shift otherwise.
  childSplitDom: ChildSplitDom = realChildSplitDom(),
  // appended at the END for the same reason as every DI param
  // above it — every existing positional call site would shift otherwise.
  workflowMapDom: WorkflowMapDom = realWorkflowMapDom(),
  workflowTicksDom: WorkflowTicksDom = realWorkflowTicksDom(),
  // §3.7 (part B): appended at the END for the same reason.
  modeMenuDom: ModeMenuDom = realModeMenuDom(),
  // §3.9 (part B): appended at the END for the same reason.
  rolePickerDom: RolePickerDom = realRolePickerDom(),
  // appended at the END (positional DI call sites, see above).
  scopeDom: ScopeDom = realScopeDom(),
): AutomationFacade {
  /**
   * The pill's provider catalog, computed the EXACT way ModelPill.tsx itself
   * does post-FXH (S5-1 fix, W4-findings-S5.md): the tab's PINNED connection
   * wins over the active one (`resolvePillTarget`, W10-FIX F2), and a
   * `custom:*` provider with no builtin catalog entry falls back to its own
   * curated `models[]` (`providerModelsFor`, FXH F2). The pre-FXH expression
   * this replaces (`catalog.find(activeId)?.models`) ignored both axes, so the
   * probe could disagree with the on-screen popover in either direction — the
   * "cannot disagree with the on-screen label" doc promise only holds while
   * this stays byte-parity with `ModelPill.tsx`'s own render inputs.
   */
  function pillCatalogModels(
    pinnedConnection: { connectionId: string; providerId: string } | null,
  ): readonly { id: string; name?: string }[] | undefined {
    const settingsSnapshot = settingsStore.getState().snapshot;
    const activeProviderId = settingsSnapshot ? activeProviderView(settingsSnapshot.settings).id : undefined;
    const { providerId, writeTargetConnectionId } = resolvePillTarget(pinnedConnection, activeProviderId, settingsSnapshot?.settings.provider.activeConnectionId);
    const connection = settingsSnapshot?.settings.provider.connections.find(item => item.id === writeTargetConnectionId);
    return providerModelsFor(providerId, settingsSnapshot?.catalog, settingsSnapshot?.settings.provider.custom, connection?.models, connection?.visibleModels, connection?.transport, connection, settingsSnapshot?.envOverrides);
  }

  // ── Replay (S2) ────────────────────────────────────────────────
  //
  // The frame clock drives every target the store reports playing — the root,
  // and any child `ChildHistoryContent` offers (slice S3). It is created once
  // with the facade and never disposed: the facade itself lives as long as
  // the DEV renderer window does (`installAutomation` runs once), and the
  // subscription is inert whenever nothing is armed.
  createReplayClock(replayStore, replayTimer);

  /** The live root sink's disposer plus the tab it is bound to; null while nothing is armed. */
  let replayRootSink: { rootTabId: string; dispose(): void } | null = null;

  /**
   * The root sink (plan §4): while armed, the armed tab's `transcript` is
   * driven by the replay store's visible prefix instead of by the host.
   *
   * Written with a raw `setState` deliberately — replay is a DEV-only overlay
   * ON TOP of the real store, not a second product path: no store action
   * exists (or should) for "show fewer blocks than the session actually has",
   * and everything else about the tab — turn state, permissions, git — keeps
   * running off the untouched real store.
   *
   * `rootVisible` hands back a reference the replay store keeps STABLE while
   * the content is unchanged (replay.ts's `preserveRef`), so this writes
   * exactly once per frame and a no-op command re-renders nothing.
   */
  function attachReplayRootSink(rootTabId: string, store: DesktopStoreApi): void {
    let lastVisible: TranscriptBlock[] | null = null;
    const unsubscribe = replayStore.subscribe((state) => {
      const visible = rootVisible(state);
      if (visible === null || visible === lastVisible) {
        return;
      }
      lastVisible = visible;
      store.setState({ transcript: visible });
    });
    replayRootSink = { rootTabId, dispose: unsubscribe };
  }

  function detachReplayRootSink(): void {
    replayRootSink?.dispose();
    replayRootSink = null;
  }

  // S12: "is the armed root in frame" is NOT computed here any more. It used
  // to be a hand-written predicate over three routing facts (the active tab,
  // the start screen's draft, and the child layout), and each live pass found
  // one more door that list did not name (§11 findings D3, D4) — it could only
  // ever enumerate the ways the root could vanish, never derive them. The
  // answer now comes from the one fact all of those doors share: whether the
  // root's own `SessionSurface` is mounted, reported by that component into
  // `replayStore.surfaceMounted`/`surfaceUnmounted` (App.tsx).

  /** The live layout watch's disposer; null while nothing is armed. */
  let replayLayoutWatch: (() => void) | null = null;

  /**
   * The layout watch (S8.2, §11 finding C). ONE job since S12 — the frame
   * question it used to answer alongside it is now derived from the mounted
   * surface, not from the layout — and that job needs the app, so it cannot
   * live in `replay.ts`:
   *
   *  in layout B it arms `ReplayParams.childDoneCloseMs`: N ms after the
   *  open child has run out of frames, CLOSE its pane by a real click
   *  (`childCloseDom`, the same node `childCloseClick` presses). The close
   *  unmounts the child, `withdrawChild` fires exactly as it does for a
   *  human click, and the root resumes down its normal path — no second
   *  "resume" rule, and no store poke behind the button's back. `0`
   *  disables it: the operator closes the pane by hand.
   *
   * At most ONE close timer exists, and it is re-armed only when the child it
   * was armed for changes — a params change or an unrelated store write while
   * the same child sits exhausted leaves the running countdown alone.
   */
  function attachReplayLayoutWatch(rootTabId: string): void {
    const timer: ReplayTimer = replayTimer ?? defaultReplayTimer;
    let closeHandle: unknown = null;
    let closeArmedFor: string | null = null;

    function cancelClose(): void {
      if (closeHandle !== null) {
        timer.clear(closeHandle);
        closeHandle = null;
      }
      closeArmedFor = null;
    }

    function syncAutoClose(): void {
      const state = replayStore.getState();
      const view = childLayoutStore.getState().view(rootTabId);
      if (state.params.childDoneCloseMs <= 0 || view.kind !== "child") {
        cancelClose();
        return;
      }
      const child = state.children.get(view.spawnToolCallId);
      // "Exhausted" is a fact of the CURSOR alone: every frame consumed. The
      // store derives `playing` from that same cursor (S13), so an exhausted
      // child always reads `playing: false` and asking would add nothing.
      // Until S13 it did not: `End`/`step`/`seek` carried `playing: true` onto
      // the end of the tape, and this watch — which did ask — read that as
      // "still running" and never armed the close (§11 finding D5, layout B).
      if (child === undefined || child.cursor < child.frames.length) {
        cancelClose();
        return;
      }
      if (closeArmedFor === view.spawnToolCallId) {
        return;
      }
      cancelClose();
      closeArmedFor = view.spawnToolCallId;
      closeHandle = timer.set(() => {
        closeHandle = null;
        closeArmedFor = null;
        childCloseDom.click();
      }, state.params.childDoneCloseMs);
    }

    syncAutoClose();
    const unsubscribeLayout = childLayoutStore.subscribe(() => {
      syncAutoClose();
    });
    // The layout listener above covers "the view changed"; this one covers
    // "the film moved" — a child reaching its last frame is a replay-store
    // write, with no layout change to notice it by.
    const unsubscribeReplay = replayStore.subscribe(() => {
      syncAutoClose();
    });
    replayLayoutWatch = (): void => {
      unsubscribeLayout();
      unsubscribeReplay();
      cancelClose();
    };
  }

  function detachReplayLayoutWatch(): void {
    replayLayoutWatch?.();
    replayLayoutWatch = null;
  }

  /** The live tabs watch's disposer; null while nothing is armed. */
  let replayTabsWatch: (() => void) | null = null;

  /**
   * The tabs watch (S9.1, §11 finding D1). Closing the armed tab used to
   * strand the pult: `armed` pointed at a tab that no longer existed, and
   * after S8.1 made `tabId` mandatory there was no call left that could clear
   * it — `arm` on any other tab answered `already_armed`, `disarm` on the dead
   * id `unknown_tab`, `disarm` on a live one `not_armed_for_tab`, and the
   * hotkeys addressed the dead id too. Only restarting the app got the replay
   * back.
   *
   * Both close paths — the facade's `closeTab` and App.tsx's `handleCloseTab`
   * — end in `registry.disposeTab`, which removes the tab's tabs-store record
   * (tab-registry.ts). So the armed root LEAVING `tabsStore.tabs` is the one
   * signal both paths share, and it is what this watches.
   *
   * The listener compares against the previous state (the tab-registry's own
   * `subscribe((state, prevState) =>` idiom) so that only a real removal tears
   * down: an unrelated tabs mutation, or an arm on a surface that was never in
   * the tabs store to begin with, must not look like a close.
   *
   * There is nothing to restore on this path — the tab, its store and its
   * transcript are already gone — so this is `teardownReplay` without the
   * write-back that `replayDisarm` does.
   */
  function attachReplayTabsWatch(rootTabId: string): void {
    replayTabsWatch = tabsStore.subscribe((state, prevState) => {
      const present = state.tabs.some((tab) => tab.tabId === rootTabId);
      const wasPresent = prevState.tabs.some((tab) => tab.tabId === rootTabId);
      if (!present && wasPresent) {
        teardownReplay();
      }
      // S10 asked this watch a second question — is the armed root still the
      // surface in frame — because a tab switch changes no layout and the
      // layout watch could not see it. S12 removed it: switching tabs
      // unmounts the root's `SessionSurface`, and that unmount is what the
      // store now hears, so no watch has to guess at the routing at all.
    });
  }

  function detachReplayTabsWatch(): void {
    replayTabsWatch?.();
    replayTabsWatch = null;
  }

  /**
   * Drops every subscription the arm put up and disarms the store. Every
   * listener is detached BEFORE `disarm` writes, so the disarm's own store
   * write reaches neither the root sink (which would push the empty state onto
   * the tab) nor the layout watch (which would re-evaluate a replay that no
   * longer exists).
   */
  function teardownReplay(): void {
    detachReplayRootSink();
    detachReplayLayoutWatch();
    detachReplayTabsWatch();
    replayStore.getState().disarm();
  }

  /**
   * Validates an untrusted `target` (it reaches the facade from DevTools or,
   * once slice S5 lands the routes, straight off an HTTP body). `undefined`
   * is not an error — it means "the focused target", which is what the store
   * itself defaults to.
   */
  function resolveReplayFocus(
    target: ReplayFocus | undefined,
  ): { ok: true; focus: ReplayFocus | undefined } | FacadeErr {
    if (target === undefined || target === "root") {
      return { ok: true, focus: target };
    }
    if (typeof target === "object" && target !== null) {
      const child = (target as { child?: unknown }).child;
      if (typeof child === "string") {
        return { ok: true, focus: { child } };
      }
    }
    return { ok: false, reason: "bad_target" };
  }

  /**
   * The armed-tab guard every playback command shares (S8.1, §11 finding B).
   * Four refusals in a fixed order, each answering a different question:
   *
   *  - `unknown_tab`      — this id names no tab at all (a typo, or an id
   *                         from a session that is long gone);
   *  - `not_armed`        — the tab exists but nothing anywhere is armed;
   *  - `not_armed_for_tab`— something IS armed, on a DIFFERENT tab. This is
   *                         the refusal the defect needed: without it the
   *                         command silently acted on that other tab's replay.
   *  - `unknown_child`    — the target names a child this replay has not
   *                         accepted (S13, §11 finding D7). The store is
   *                         silent on an unknown key, exactly as it is on an
   *                         unknown withdrawal, so without this the answer to
   *                         a typo'd `spawnToolCallId` was `ok` and nothing
   *                         moved. It is the same question `unknown_tab` asks,
   *                         one level down — an ADDRESS, checked before the
   *                         frame, and the two sets never overlap (`off_screen`
   *                         is only ever the root's, `unknown_child` only ever
   *                         a child's).
   *
   * Fail-closed by construction: the command runs only after the caller's
   * tabId has been matched against `armed.rootTabId`.
   *
   * `frameGated` adds a fifth refusal, `off_screen`, for the commands that
   * MOVE the film (S11, §11 finding D4): the armed tab may be the right tab
   * and still not be the surface a human can see — another tab is active, the
   * start screen has the pane, or layout B put a child in its place, all of
   * which take the root's own `SessionSurface` down, which since S12 is what
   * the flag is read from. The store refuses the same order on its own — and
   * since S12 drops the frame tick too; the flag is what turns that
   * silent no-op into an answer a driver can read. `pause`, `disarm` and
   * `params` are NOT gated: stopping and configuring are safe from anywhere,
   * and an off-screen `pause` is precisely how an operator overrides the
   * machine's park. Children are never FRAME-gated — an accepted child's pane
   * is mounted, so it is on screen by construction — but they are ADDRESS
   * checked, on every command including `pause`: a name the store does not
   * hold is a caller error whatever the command. An omitted target is not
   * checked: it means "whatever has focus", and the focus never rests on a
   * withdrawn child (`withdrawChild` returns it to the root).
   */
  function driveReplay(
    tabId: string,
    target: ReplayFocus | undefined,
    frameGated: boolean,
    run: (focus: ReplayFocus | undefined) => void,
  ): FacadeResult {
    const guard = requireArmedFor(tabId);
    if (guard !== null) {
      return guard;
    }
    const resolved = resolveReplayFocus(target);
    if (!resolved.ok) {
      return resolved;
    }
    if (resolved.focus !== undefined && resolved.focus !== "root") {
      if (!replayStore.getState().children.has(resolved.focus.child)) {
        return { ok: false, reason: "unknown_child" };
      }
    }
    if (frameGated) {
      const replay = replayStore.getState();
      // `undefined` means "whatever has focus", which is what the store falls
      // back to — so the gate must resolve it the same way before judging.
      if ((resolved.focus ?? replay.focus) === "root" && !replay.rootOnScreen) {
        return { ok: false, reason: "off_screen" };
      }
    }
    run(resolved.focus);
    return { ok: true };
  }

  /** The guard above as a predicate: `null` when `tabId` is the armed tab, else the refusal to return. */
  function requireArmedFor(tabId: string): FacadeErr | null {
    if (!registry.getStore(tabId)) {
      return { ok: false, reason: "unknown_tab" };
    }
    const armed = replayStore.getState().armed;
    if (armed === null) {
      return { ok: false, reason: "not_armed" };
    }
    if (armed.rootTabId !== tabId) {
      return { ok: false, reason: "not_armed_for_tab" };
    }
    return null;
  }

  return {
    snapshot(transcriptTail?: number): SnapshotJson {
      const { tabs, activeTabId, hiddenWorkspaces } = tabsStore.getState();
      const states: Record<string, TabStateSnapshot> = {};
      // the one per-tab projection both loops share — a child
      // tab's store lives only in the registry, so `childStates` reuses the
      // exact same field set on its own state.
      const project = (state: ReturnType<DesktopStoreApi["getState"]>): TabStateSnapshot => {
        // live user_text blocks may carry `images` (base64) —
        // strip them to {mediaType, sourcePath?} so the snapshot stays
        // base64-free (same discipline as promptQueue/retryOffer).
        const transcript = snapshotTranscript(
          transcriptTail !== undefined && transcriptTail >= 0 ? state.transcript.slice(-transcriptTail) : state.transcript,
        );
        return {
          connection: state.connection,
          workspace: state.workspace,
          model: state.model,
          mode: state.mode,
          // §3.7 (part B): the tab-level orchestrate flag — the
          // smoke asserts it flips after the host's orchestrate_changed ack.
          orchestrateActive: state.orchestrateActive,
          turn: state.turn,
          transcript,
          permission: state.permission,
          notice: state.notice,
          contextUsage: state.contextUsage,
          lastFatal: state.lastFatal,
          // Same reference-copy discipline as `turn`/`transcript` above — the
          // whole git slice rides along read-only (design §2.1a).
          git: state.git,
          envStatus: state.envStatus,
          promptQueue: state.promptQueue.map((item) => ({ id: item.id, text: item.text, imageCount: item.images.length })),
          queuePaused: state.queuePaused,
          retryOffer:
            state.retry !== null
              ? { loopEndBlockId: state.retry.loopEndBlockId, text: state.retry.text, imageCount: state.retry.images.length }
              : null,
          // Codex-fixes (cut §3.7): mirrors host_ready.engine's own
          // "absent = legacy core" discipline (cut §2(f)) — `state.engine` is
          // null for every core session, so this key is `undefined` (omitted
          // from the JSON the executeJavaScript bridge returns) and the
          // existing core-session byte-snapshot test stays untouched.
          engine:
            state.engine !== null
              ? { id: state.engine.id, model: state.engine.model?.current, activePresetId: state.engine.permissions?.activePresetId }
              : undefined,
        };
      };
      for (const tab of tabs) {
        const store = registry.getStore(tab.tabId);
        if (!store) {
          // Defensive only: registerPort/disposeTab keep the tabs-store row
          // and the registry entry in lockstep, so this should never happen
          // in practice (tab-registry.ts's own invariant).
          continue;
        }
        states[tab.tabId] = project(store.getState());
      }
      // children were never in tabsStore (the child
      // registration path skips addTab by design), so they are enumerated
      // through the registry's own child seam instead.
      const childStates: Record<string, ChildTabStateSnapshot> = {};
      for (const { tabId, child } of registry.listChildTabs()) {
        const store = registry.getStore(tabId);
        if (!store) continue;
        childStates[tabId] = { ...project(store.getState()), child: { ...child } };
      }
      return { tabs, activeTabId, states, childStates, hiddenWorkspaces };
    },

    steerPrompt(tabId: string, text: string): { ok: true; requestId: string } | FacadeErr {
      const store = registry.getStore(tabId);
      if (!store) return { ok: false, reason: "unknown_tab" };
      if (store.getState().connection !== "ready") return { ok: false, reason: "not_ready" };
      const requestId = crypto.randomUUID();
      registry.sendToTab(tabId, { type: "steer_message", requestId, text });
      return { ok: true, requestId }; // GUI transport submission; inspect agent_message delivery for app-server acknowledgement.
    },

    sendPrompt(
      tabId: string,
      text: string,
      images?: readonly { data: string; sourcePath: string }[],
    ): { ok: true; requestId: string } | FacadeErr {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Mirrors Composer.handleSend's guard exactly (design §3.2): ready &&
      // idle. The host is still the final word (busy -> turn_rejected,
      // junk -> zod drop) — this is a UX-parity guard, not the security
      // boundary. Runs BEFORE any image work below: a busy/not-ready tab
      // never even decodes the payload.
      if (state.connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      if (state.turn.status !== "idle") {
        return { ok: false, reason: "busy" };
      }
      // live-smoke facade extension: `images` arrive as base64 +
      // sourcePath ONLY — handlers.ts (main) has no way to sniff/size them
      // (that's Composer's job, and Composer is a renderer-only module), so
      // this is where a live drag-drop's OWN validation runs: the real
      // magic-byte sniff (`sniffComposerImageMediaType`, never the extension)
      // and the SAME size/count caps the composer UI enforces. Rejecting here
      // fails closed with nothing sent — no partial text-only send — since a
      // caller that explicitly asked for an image turn is proving something
      // about that image, and a silent strip would misreport what happened.
      const queuedImages: QueuedPromptImage[] = [];
      if (images !== undefined && images.length > 0) {
        if (images.length > COMPOSER_IMAGE_MAX_PER_MESSAGE) {
          return { ok: false, reason: "image_too_many" };
        }
        for (const image of images) {
          const bytes = base64ToBytes(image.data);
          if (bytes.length > COMPOSER_IMAGE_MAX_BYTES) {
            return { ok: false, reason: "image_too_large" };
          }
          const mediaType = sniffComposerImageMediaType(bytes);
          if (mediaType === null) {
            return { ok: false, reason: "image_unsupported_type" };
          }
          queuedImages.push({
            name: basenameOfPath(image.sourcePath),
            sizeBytes: bytes.length,
            attachment: { mediaType, data: image.data, sourcePath: image.sourcePath },
          });
        }
        // Same W3-FIX gate `tryAgain` already reports as
        // `images_unsupported` below, and `dispatchInitialPrompt`
        // (tab-registry.ts) applies on a tab's first turn — a blind model
        // with no configured recognizer fallback (slice D) refuses
        // the WHOLE send rather than silently stripping the images, so a
        // live smoke asserting on this reason can never be lied to by a
        // facade shortcut.
        if (isSendBlockedByModelImages(state.imageInput, state.imageFallback, queuedImages.length)) {
          return { ok: false, reason: "images_unsupported" };
        }
      }
      const requestId = crypto.randomUUID();
      // Composer-echo: the wire never echoes the user's own text back (§3
      // MVP) — appendUserText is the transcript write, same as the real
      // button.
      state.appendUserText(requestId, text, queuedImages.length > 0 ? queuedImages.map((image) => image.attachment) : undefined);
      // W8: byte-parity with Composer.handleSend's direct-send
      // branch — records what actually went on the wire so a live smoke
      // driving turns through this facade can still exercise the Try-again
      // offer (arming requires `lastSentMessage`).
      state.recordSentMessage(text, queuedImages, requestId);
      const message: UiToHostMessage = {
        type: "user_message",
        requestId,
        text,
        ...(queuedImages.length > 0 ? { images: queuedImages.map((image) => image.attachment) } : {}),
      };
      registry.sendToTab(tabId, message);
      return { ok: true, requestId };
    },

    tryAgain(tabId: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (store.getState().retry === null) {
        return { ok: false, reason: "no_retry_offer" };
      }
      // Mirrors dispatchTryAgain's own readiness gate (App.tsx, W8-FIX #1):
      // it bails without consuming the offer when disconnected, leaving it
      // armed for when the connection returns. Without this check the route
      // would report {ok:true} even though dispatchTryAgain sent nothing —
      // a lying facade that could mask a real regression in a live smoke.
      if (store.getState().connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      // The REAL dispatch: same function the button's own onClick calls
      // (App.tsx), through the SAME `registry.sendToTab` every other facade
      // driver uses — no second path.
      const outcome = dispatchTryAgain(store, (msg) => registry.sendToTab(tabId, msg));
      // W3-FIX: dispatchTryAgain's entry gate can refuse an
      // image-bearing offer the live model verdict no longer accepts,
      // leaving it armed rather than sending — report that truthfully
      // instead of a blanket {ok:true} (same facade-honesty precedent as
      // the not_ready check above: a lying facade could mask a real
      // regression in a live smoke).
      if (outcome === "blocked_images") {
        return { ok: false, reason: "images_unsupported" };
      }
      return { ok: true };
    },

    tryAgainButtonState(tabId: string, blockId: string): TryAgainButtonState | FacadeErr {
      // Same two structural refusals as agentCardState (W8-FIX #2):
      // the button only ever lives inside the active tab's mounted transcript.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = tryAgainButtonDom.state(tabId, blockId);
      if (state === null) {
        // A valid reading, not an error (agentCardState precedent): the
        // transcript isn't mounted for this tab yet, or no block with this
        // exact id has landed there yet.
        return { ok: true, count: 0, visible: false, enabled: false };
      }
      return { ok: true, ...state };
    },

    tryAgainButtonClick(tabId: string, blockId: string): FacadeResult {
      // Same two structural refusals as tryAgainButtonState above.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      // A real click on the button's own DOM node (W8-FIX #2) — not
      // a call into `dispatchTryAgain` directly, unlike `tryAgain` above.
      // React's onClick fires synchronously off a native `.click()` (same as
      // every other click-driver in this file), and the handler it wires to
      // (`handleTryAgain` in App.tsx) IS `dispatchTryAgain`, so this still
      // exercises the exact same send/queue/busy decision — just through the
      // real render + event-handler path instead of skipping straight to it.
      // {ok:true} here is a DELIVERY claim, not an outcome claim (this class
      // of DOM click-driver's contract throughout the file, distinct from the
      // facade shortcuts above): a delivered click can still be refused by
      // `dispatchTryAgain`'s W3-FIX entry gate (`blocked_images`) — that
      // outcome is read off the state plane (`retryOffer`/`notice`/
      // `tryAgainButtonState`), not this return (finding 1).
      const clicked = tryAgainButtonDom.click(tabId, blockId);
      return clicked ? { ok: true } : { ok: false, reason: "not_present" };
    },

    workflowStepsState(tabId: string, toolCallId: string): WorkflowStepsState | FacadeErr {
      // Same two structural refusals as agentCardState/tryAgainButtonState:
      // the checklist only ever lives inside the active tab's mounted
      // transcript.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = workflowStepsDom.state(tabId, toolCallId);
      if (state === null) {
        // A valid reading, not an error (agentCardState/tryAgainButtonState
        // precedent): the transcript isn't mounted for this tab yet, or no
        // card with this exact toolCallId has landed there yet.
        return { ok: true, rows: [], activityRows: [], failure: null };
      }
      return { ok: true, ...state };
    },

    async workflowStepClick(tabId: string, toolCallId: string, stepId: string): Promise<FacadeResult> {
      // Same two structural refusals as workflowStepsState above.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const before = workflowStepsDom.state(tabId, toolCallId);
      if (before === null || !before.rows.some((row) => row.stepId === stepId)) {
        return { ok: false, reason: "not_present" };
      }
      const wasSelected = before.rows.find((row) => row.stepId === stepId)?.selected === true;
      // A real click on the step's own `.workflow-step-button` (
      // slice S4) — not a synthetic store poke, since the selection is local
      // component useState (`ToolCallCard`'s own `selectedStepId`), same
      // posture as `agentCardExpand`'s `clickToggle`. Re-clicking an already
      // selected step CLEARS it (`toggleWorkflowStepSelection`), so the
      // settle condition below waits for `selected` to FLIP, not to become
      // `true` unconditionally.
      const clicked = workflowStepsDom.click(tabId, toolCallId, stepId);
      if (!clicked) {
        return { ok: false, reason: "not_present" };
      }
      // Same commit-race guard as agentCardExpand/ctxPopoverOpen: a real
      // click schedules a React state update that may not have committed by
      // the very next synchronous line.
      const committed = await waitUntil(
        () => workflowStepsDom.state(tabId, toolCallId)?.rows.find((row) => row.stepId === stepId)?.selected !== wasSelected,
        WORKFLOW_STEP_CLICK_COMMIT_DEADLINE_MS,
      );
      return committed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    workflowMapState(tabId: string, toolCallId: string): WorkflowMapState | FacadeErr {
      // Same two structural refusals as workflowStepsState above.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = workflowMapDom.state(tabId, toolCallId);
      if (state === null) {
        // A valid reading, not an error (workflowStepsState precedent) — and
        // a COLLAPSED card honestly reads this way too: the map and its
        // toggle live inside the expanded body (`ToolCallCard.tsx`'s
        // `{expanded && …}` gate), so "nothing mounted" and "collapsed" are
        // indistinguishable to any DOM probe, by design.
        return { ok: true, togglePresent: false, open: false, nodes: [], edges: [] };
      }
      return { ok: true, ...state };
    },

    async workflowMapToggle(tabId: string, toolCallId: string, open: boolean): Promise<FacadeResult> {
      // Same two structural refusals as workflowMapState above.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = workflowMapDom.state(tabId, toolCallId);
      if (state === null || !state.togglePresent) {
        return { ok: false, reason: "not_present" };
      }
      // Idempotent binary, not a blind click-through: a re-run smoke must
      // not collapse a map it wanted open (ctxPopoverOpen's posture).
      if (state.open === open) {
        return { ok: true };
      }
      // A real click on the toggle's own `.workflow-map-toggle` — the map's
      // open state is local component useState (`WorkflowStepsBody`'s own
      // `mapOpen`), not a store action, so there is no facade shortcut.
      const clicked = workflowMapDom.clickToggle(tabId, toolCallId);
      if (!clicked) {
        return { ok: false, reason: "not_present" };
      }
      // Same commit-race guard as workflowStepClick: a real click schedules
      // a React state update that may not have committed by the very next
      // synchronous line.
      const committed = await waitUntil(
        () => workflowMapDom.state(tabId, toolCallId)?.open === open,
        WORKFLOW_MAP_TOGGLE_COMMIT_DEADLINE_MS,
      );
      return committed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    workflowTicksState(tabId: string, toolCallId: string): WorkflowTicksState | FacadeErr {
      // Same two structural refusals as workflowMapState above.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = workflowTicksDom.state(tabId, toolCallId);
      if (state === null) {
        // A valid reading, not an error (workflowStepsState precedent): the
        // transcript isn't mounted for this tab yet, or no card with this
        // exact toolCallId has landed there yet.
        return { ok: true, present: false, label: "", kinds: [] };
      }
      return { ok: true, ...state };
    },

    async agentCardCollapse(tabId: string, toolCallId: string): Promise<FacadeResult> {
      // `agentCardExpand` inverted, same two structural refusals (
      // 4161): expand stays ensure-expanded (its contract is pinned by
      // README rows and existing tests), so collapse arrives as a twin
      // instead of a body-driven toggle on expand.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const before = agentCardDom.state(tabId, toolCallId);
      if (before === null) {
        return { ok: false, reason: "not_present" };
      }
      if (!before.expanded) {
        return { ok: true };
      }
      // A real click on the card's own toggle button — same posture as
      // `agentCardExpand`'s `clickToggle` (disclosure is local component
      // useState, `ToolCallCard`'s own `userExpanded`).
      agentCardDom.clickToggle(tabId, toolCallId);
      // Same commit-race guard as agentCardExpand: a real click schedules a
      // React state update that may not have committed by the very next
      // synchronous line.
      const committed = await waitUntil(
        () => agentCardDom.state(tabId, toolCallId)?.expanded === false,
        AGENT_CARD_COMMIT_DEADLINE_MS,
      );
      return committed ? { ok: true } : { ok: false, reason: "did_not_collapse" };
    },

    respondPermission(tabId: string, behavior: "allow" | "deny", requestId?: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const pending = store.getState().permission;
      if (!pending) {
        return { ok: false, reason: "no_pending_request" };
      }
      const target = requestId ?? pending.requestId;
      if (target !== pending.requestId) {
        // Fail-closed (design §3.2): a stale/mismatched requestId sends
        // nothing at all, not even a deny for the wrong request.
        return { ok: false, reason: "requestId_mismatch" };
      }
      const message: UiToHostMessage = { type: "permission_response", requestId: target, behavior };
      registry.sendToTab(tabId, message);
      return { ok: true };
    },

    setMode(tabId: string, mode: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!isPermissionMode(mode)) {
        return { ok: false, reason: "invalid_mode" };
      }
      const state = store.getState();
      // Mirrors Composer.handleModeChange's guard: ready only — a
      // running turn no longer refuses; the mode applies to the turn's next
      // permission decision.
      if (state.connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      const message: UiToHostMessage = { type: "set_mode", mode };
      registry.sendToTab(tabId, message);
      return { ok: true };
    },

    /**
     * §3.7 (part B): the Orchestrate toggle's wire send — the
     * exact message Composer.handleToggleOrchestrate sends for the ModeMenu
     * row's click, with the same ready-only guard (the host applies
     * set_orchestrate between turns and acks with orchestrate_changed, which
     * the store keeps into `orchestrateActive`).
     */
    setOrchestrate(tabId: string, enabled: boolean): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (store.getState().connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      const requestId = crypto.randomUUID();
      const connectionId = store.getState().beginOrchestrationToggle(requestId);
      if (!connectionId) return { ok: false, reason: "not_ready" };
      const message: UiToHostMessage = { type: "set_orchestrate", enabled, requestId, connectionId };
      registry.sendToTab(tabId, message);
      return { ok: true };
    },

    /**
     * §3.7 (part B): read-only ModeMenu popover projection.
     * Reads the rendered DOM only (through the `modeMenuDom` DI accessor) —
     * never re-derives the row list — so it cannot disagree with what is on
     * screen.
     */
    modeMenuState(tabId: string): ModeMenuState | FacadeErr {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (modeMenuDom.popover() === null) {
        // Closed chip is a normal reading, not an error (slashMenuState's
        // open:false posture).
        return { ok: true, open: false, chipLabel: modeMenuDom.chip()?.textContent?.trim() ?? "", rows: [] };
      }
      return { ok: true, open: true, chipLabel: modeMenuDom.chip()?.textContent?.trim() ?? "", rows: modeMenuDom.rows() };
    },

    /** §3.7 (part B): real click on the mode chip (popover open/close). */
    modeMenuClickChip(tabId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return modeMenuDom.clickChip() ? { ok: true } : { ok: false, reason: "not_present" };
    },

    /** §3.7 (part B): real click on the named rendered row. */
    modeMenuClickRow(tabId: string, name: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return modeMenuDom.clickRow(name) ? { ok: true } : { ok: false, reason: "row_not_found" };
    },

    /** §3.9 (part B): RolePickerDialog read-only probe. */
    rolePickerState(tabId: string): RolePickerState | FacadeErr {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const dialog = rolePickerDom.dialog();
      if (dialog === null) {
        return { ok: true, mounted: false, selectedPreset: null, saveDisabled: true };
      }
      return { ok: true, mounted: true, selectedPreset: rolePickerDom.selectedPreset(), saveDisabled: rolePickerDom.saveDisabled() };
    },

    /** §3.9 (part B): real click on a preset chip. */
    rolePickerClickPreset(tabId: string, presetId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return rolePickerDom.clickPreset(presetId) ? { ok: true } : { ok: false, reason: "not_present" };
    },

    /** §3.9 (part B): real click on Save. */
    rolePickerClickSave(tabId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return rolePickerDom.clickSave() ? { ok: true } : { ok: false, reason: "not_present" };
    },

    /** §3.9 (part B): real click on Skip. */
    rolePickerClickSkip(tabId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return rolePickerDom.clickSkip() ? { ok: true } : { ok: false, reason: "not_present" };
    },

    stop(tabId: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const message: UiToHostMessage = { type: "cancel_turn" };
      registry.sendToTab(tabId, message);
      return { ok: true };
    },

    selectTab(tabId: string): FacadeResult {
      if (!tabsStore.getState().tabs.some((tab) => tab.tabId === tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      // Pure renderer-side selection (design §3.2) — same call TabBar's click
      // handler makes (App.tsx's onSelectTab).
      tabsStore.getState().setActiveTab(tabId);
      return { ok: true };
    },

    childOpen(rootTabId: string, spawnToolCallId: string): FacadeResult {
      // Same structural refusal as selectTab above (rootTabId must be a
      // known ROOT tab — a child tabId is never in tabsStore, tab-registry.ts's
      // own doc). Deliberately NOT re-deriving ToolCallCard.tsx's
      // `hasOpenableChild` badge-visibility gate here: `childLayoutStore.open`
      // is itself unconditional (child-layout.ts: "there is no prior state to
      // reconcile against"), and C4 renders a read-only surface for ANY
      // spawnToolCallId with no live/ever-registered relation, so refusing on
      // that gate would make this facade LESS permissive than the real button.
      if (!tabsStore.getState().tabs.some((tab) => tab.tabId === rootTabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      // resolve this spawn's childSessionId through the real
      // relation store and pass the same-child predicate, so opening a
      // continuation of a child already on the split stack folds onto that
      // row instead of appending a second one — the same Open-path fold
      // ToolCallCard/BackgroundAgents use.
      const parentSessionId = tabsStore.getState().tabs.find((tab) => tab.tabId === rootTabId)?.sessionId ?? undefined;
      const relations = childRelationStore.getState().relations;
      const cs =
        parentSessionId !== undefined
          ? relations.get(childRelationKey(parentSessionId, spawnToolCallId))?.childSessionId
          : undefined;
      childLayoutStore
        .getState()
        .open(rootTabId, spawnToolCallId, cs !== undefined && parentSessionId !== undefined ? sameChildPredicate(relations, parentSessionId, cs) : undefined);
      return { ok: true };
    },

    childLayoutState(rootTabId: string): { ok: true; view: ChildLayoutView } | FacadeErr {
      // Same structural refusal as childOpen/selectTab above — no separate
      // "does this view make sense" gate, it just reads whatever the store
      // holds (MASTER_VIEW for a root tab the store has never heard from).
      if (!tabsStore.getState().tabs.some((tab) => tab.tabId === rootTabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      return { ok: true, view: childLayoutStore.getState().view(rootTabId) };
    },

    async resumeSession(sessionId: string, replacementConnectionId?: string): Promise<CreateTabResult> {
      // Same shared pending-resume seam as the UI resume paths (Sidebar,
      // command palette, Codex import) — an automation-opened tab suppresses
      // the session's history row in the sidebar identically.
      const result = await resumeWithMarker(sessionId, (request) => bridge.createTab(request), replacementConnectionId);
      handleCreateTabResult(result, {
        onTabCreated: ({ tabId, workspace }) => {
          tabsStore.getState().addTab({ tabId, workspace });
          tabsStore.getState().setActiveTab(tabId);
        },
        onFocusTab: (tabId) => tabsStore.getState().setActiveTab(tabId),
      });
      return result;
    },

    async closeTab(tabId: string): Promise<{ ok: boolean; reason?: string }> {
      const result = await bridge.closeTab(tabId);
      if (result.ok) {
        // Mirrors App.tsx's handleCloseTab success path: only an explicit
        // ok:true disposes the tab locally (a refusal leaves it exactly
        // as-is — nothing stale to clean up). The renderer-confirm over a

        registry.disposeTab(tabId);
      }
      return result;
    },

    listSessions(): Promise<SessionSummary[]> {
      return bridge.listSessions();
    },

    projectNewSession(workspace: string): Promise<CreateTabResult> {
      // Mirror of the sidebar project menu's "New session in this project"
      // (design §2F.2 item 1) — the SAME contextBridge invoke the component
      // calls (`resumeSession`'s posture above: bridge is the path, main is
      // the authority). No dialog, no renderer-side bookkeeping beyond this
      // call — the resulting tab's port delivery auto-registers it exactly as
      // a real click would.
      return bridge.createTab({ kind: "new", workspace });
    },

    projectHide(workspace: string): FacadeResult {
      // Mirror of "Remove project from list" (design §2F.2 item 2). The
      // open-tabs refusal is decided by the REAL store action, not

      // `false` return means the workspace still has an open tab.
      if (!tabsStore.getState().hideWorkspace(workspace)) {
        return { ok: false, reason: "project_has_open_tabs" };
      }
      return { ok: true };
    },

    gitCommand(tabId: string, command: GitCommand): { ok: true; requestId: string } | FacadeErr {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Mirrors GitPanel.dispatch's reachability exactly (design §2.1c): the
      // git surface is structurally unreachable until the tab is `ready` and
      // a live environment menu can expose Git controls (no status -> no
      // enabled inspector). These are UX-parity guards, not the security
      // boundary; the host's zod + git state machine remain the final word.
      if (state.connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      if (!state.git.statusKnown || state.git.status === null) {
        return { ok: false, reason: "git_unavailable" };
      }
      const pending = derivePendingForGitCommand(command);
      if (pending === null) {
        // Two distinct null causes: a destructive op (which has a live confirm
        // path, so signal that) vs. a bare diff with no path+target (which the
        // UI can never dispatch — a malformed command).
        const destructive =
          command.op === "discard" ||
          command.op === "stash_push" ||
          command.op === "stash_pop" ||
          command.op === "reset";
        return { ok: false, reason: destructive ? "destructive_requires_confirm" : "invalid_command" };
      }
      const requestId = crypto.randomUUID();
      state.gitRequestStarted(requestId, pending);
      const message: UiToHostMessage = { type: "git_command", requestId, command };
      registry.sendToTab(tabId, message);
      return { ok: true, requestId };
    },

    gitStageConfirm(tabId: string, intent: GitDestructiveIntent): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Same reachability guards as gitCommand (design §2.1c): the destructive
      // buttons live inside the open panel behind a live pill.
      if (state.connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      if (!state.git.statusKnown || state.git.status === null) {
        return { ok: false, reason: "git_unavailable" };
      }

      // action, not re-implemented here — the facade only maps its `false`
      // (turn running -> confirm untouched) to a reason code. On success the
      // staged intent mounts the real GitConfirmDialog in the live app.
      if (!state.gitStageConfirm(intent)) {
        return { ok: false, reason: "turn_running" };
      }
      return { ok: true };
    },

    gitConfirm(tabId: string): { ok: true; requestId: string } | FacadeErr {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Verbatim mirror of GitConfirmDialog.handleConfirm (`:110-122`), with no
      // guards beyond the dialog's own (parity — the dialog only mounts on a
      // staged intent, so `ready`/`statusKnown` were already true when it was
      // staged). `buildConfirmedGitCommand` (store.ts) is the SOLE constructor

      // literal itself.
      const intent = state.git.confirm;
      if (intent === null) {
        return { ok: false, reason: "no_staged_confirm" };
      }
      const command = buildConfirmedGitCommand(intent);
      if (command === null) {
        // Defensive only: `intent` is non-null here, so buildConfirmedGitCommand
        // returns null only for an unreachable (exhaustive-switch) shape —
        // fall through with nothing sent and the confirm left staged, exactly
        // as the dialog's own early-return does.
        return { ok: false, reason: "no_staged_confirm" };
      }
      const requestId = crypto.randomUUID();
      // Label byte-parity with the dialog (anti-drift): same confirmDialogCopy
      // the on-screen button renders, lower-cased.
      state.gitRequestStarted(requestId, { kind: "mutation", label: confirmDialogCopy(intent).confirmLabel.toLowerCase() });
      const message: UiToHostMessage = { type: "git_command", requestId, command };
      registry.sendToTab(tabId, message);
      state.gitClearConfirm();
      return { ok: true, requestId };
    },

    gitCancelConfirm(tabId: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      // Mirrors Cancel/Esc (`GitConfirmDialog:106-108`): unconditional clear —
      // the fail-safe direction always succeeds for a known tab.
      store.getState().gitClearConfirm();
      return { ok: true };
    },

    gitSetPanelOpen(tabId: string, open: boolean): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Opening mirrors the environment menu: it is only reachable once the
      // tab is ready and status is live. Closing (`X` /
      // `:489`) is the fail-safe direction — unconditional. Opening in the
      // live app mounts the real GitPanel, whose effect (`:452-456`) then
      // dispatches refresh+branches — the very interaction layer R8 validates.
      if (open === true) {
        if (state.connection !== "ready") {
          return { ok: false, reason: "not_ready" };
        }
        if (!state.git.statusKnown || state.git.status === null) {
          return { ok: false, reason: "git_unavailable" };
        }
      }
      state.gitSetPanelOpen(open);
      return { ok: true };
    },

    gitSetView(tabId: string, view: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!isGitPanelView(view)) {
        return { ok: false, reason: "invalid_view" };
      }
      const state = store.getState();
      // Tabs exist only inside an open panel (strict UI parity, design §2.1c).
      // Switching to history with `log===null` fires the real lazy-log effect
      // (`GitPanel:461-465`) in the live app.
      if (state.git.panelOpen === false) {
        return { ok: false, reason: "panel_closed" };
      }
      state.gitSetView(view);
      return { ok: true };
    },

    transcriptScrollState(tabId: string): TranscriptScrollState | FacadeErr {
      // Only the active tab's DOM is ever mounted (design §3.3) — a background
      // tab's `.message-list` does not exist, so a mismatched tabId is refused
      // rather than silently reading the wrong (or no) tab's geometry.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const el = dom.container(tabId);
      if (!el) {
        return { ok: false, reason: "no_transcript" };
      }
      return {
        ok: true,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        // Single source of truth (design §3.3): the exact predicate
        // MessageList.tsx's own onScroll handler uses, so this read can never
        // disagree with the product's follow/pause state.
        atBottom: isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight),
        jumpVisible: dom.jumpButtonVisible(),
      };
    },

    transcriptScrollTo(tabId: string, to: "top" | "bottom"): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const el = dom.container(tabId);
      if (!el) {
        return { ok: false, reason: "no_transcript" };
      }
      // A real property assignment (not a re-implemented scroll-math call) —
      // fires the container's actual `scroll` event, so MessageList's own
      // onScroll/isAtBottom recompute runs exactly as it would for a user

      el.scrollTop = to === "top" ? 0 : el.scrollHeight;
      return { ok: true };
    },

    todoPanelState(tabId: string): TodoPanelState | FacadeErr {
      // Same structural refusals as transcriptScrollState (design §3 W2): the
      // panel only ever lives inside the active tab's mounted `.message-list`.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!dom.container(tabId)) {
        return { ok: false, reason: "no_transcript" };
      }
      const panel = todoPanelDom.panel(tabId);
      if (panel === null) {
        // A valid reading, not an error (design §3 W2): no completed
        // TodoWrite yet, or the last one's `todos` array is empty.
        return { ok: true, visible: false, header: null, panelCollapsed: false, completedRow: null, items: [], stale: false, staleHint: null };
      }
      // live acceptance: the stale badge's presence + hint text,
      // through the same DI accessor as the panel read (no direct DOM here).
      const badgeInfo = todoPanelDom.staleBadge?.(tabId) ?? { stale: false, hint: null };
      return { ok: true, visible: true, ...panel, stale: badgeInfo.stale, staleHint: badgeInfo.hint };
    },

    startScreenState(): StartScreenState {
      const { draft, draftActive } = tabsStore.getState();
      const workspace = draft?.workspace ?? null;
      const prompt = draft?.prompt ?? "";
      return {
        ok: true,
        active: draftActive,
        rendered: startScreenDom.rendered(),
        workspace,
        prompt,
        model: draft?.model ?? null,
        mode: draft?.mode ?? null,
        // Byte-parity with StartScreen.tsx's computeSendDisabledReason (§3-D3).
        sendEnabled: workspace !== null && prompt.trim().length > 0,
        recentCount: startScreenDom.recentCount(),
        projectMenuOpen: startScreenDom.projectMenuOpen(),
        // Codex-fixes (cut §3.7): `engine` mirrors the draft-state
        // discipline of `workspace`/`prompt`/`model` above — undefined until a
        // draft exists, then the draft's own pick (defaulted to "core" by
        // tabsStore.openDraft). `availableEngines` is the compiled-in catalog
        // (shared/engines.ts ENGINE_IDS), not draft-scoped — it is the set of
        // engines this build knows how to speak to at all, independent of
        // whether a start-screen draft happens to be open right now.
        engine: draft?.engine,
        availableEngines: [...ENGINE_IDS],
      };
    },

    startScreenOpen(workspace?: string): FacadeResult {
      // Same call the "New Session" entry points make (App.tsx/Sidebar.tsx
      // §4.6): create-or-focus, an existing draft's prompt/workspace are kept
      // unless `workspace` overwrites them (§3-D7).
      tabsStore.getState().openDraft(workspace);
      return { ok: true };
    },

    startScreenSetWorkspace(workspace: string): FacadeResult {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      tabsStore.getState().setDraftWorkspace(workspace);
      return { ok: true };
    },

    startScreenSetPrompt(prompt: string): FacadeResult {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      tabsStore.getState().setDraftPrompt(prompt);
      return { ok: true };
    },

    startScreenSetModel(model: string | null): FacadeResult {
      // Same no_draft guard as startScreenSetWorkspace/SetPrompt above — a
      // write-through to the store's own setDraftModel (design §2-D4), no
      // second path.
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      tabsStore.getState().setDraftModel(model);
      return { ok: true };
    },

    // Codex-fixes (cut §3.7, IMPLEMENTED here): same no_draft guard
    // and write-through-the-store discipline as startScreenSetModel above —
    // drives the EXISTING setDraftEngine action (tabs-store.ts), no second
    // path. `async` to match the frozen `Promise<FacadeResult>` signature;
    // the write itself is synchronous, so this never actually awaits.
    async startScreenSetEngine(engineId: string): Promise<FacadeResult> {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      if (!isEngineId(engineId)) {
        return { ok: false, reason: "invalid_engine" };
      }
      tabsStore.getState().setDraftEngine(engineId);
      return { ok: true };
    },

    startScreenSetMode(mode: string): FacadeResult {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      if (!isPermissionMode(mode)) {
        return { ok: false, reason: "invalid_mode" };
      }
      tabsStore.getState().setDraftMode(mode);
      return { ok: true };
    },

    async startScreenToggleProjectMenu(open: boolean): Promise<FacadeResult> {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      if (startScreenDom.projectMenuOpen() === open) {
        return { ok: true };
      }
      // A real click on the project control's chip (design §2-D4) — not a
      // synthetic store poke, since the popover's open state is local
      // component useState with no store action to call instead (same
      // posture as ctxPopoverOpen's clickTrigger).
      startScreenDom.clickProjectChip();
      // Same commit-race guard as ctxPopoverOpen/modelPillPick: a real click
      // schedules a React state update that may not have committed by the
      // very next synchronous line.
      const committed = await waitUntil(() => startScreenDom.projectMenuOpen() === open, START_SCREEN_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: open ? "did_not_open" : "did_not_close" };
    },

    startScreenModelMenuState(): StartScreenModelMenuState {
      return {
        ok: true,
        open: startScreenDom.modelMenuOpen(),
        level: startScreenDom.modelMenuLevel(),
        groups: startScreenDom.modelMenuGroups(),
      };
    },

    async startScreenToggleModelMenu(open: boolean): Promise<FacadeResult> {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      if (startScreenDom.modelMenuOpen() === open) {
        return { ok: true };
      }
      // A real click on the model control's chip — not a synthetic store
      // poke, same posture as startScreenToggleProjectMenu/clickProjectChip
      // above (the popover's open state is local component useState).
      startScreenDom.clickModelChip();
      const committed = await waitUntil(() => startScreenDom.modelMenuOpen() === open, START_SCREEN_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: open ? "did_not_open" : "did_not_close" };
    },

    async startScreenSelectModelRow(connectionId: string, modelId: string): Promise<FacadeResult> {
      if (tabsStore.getState().draft === null) {
        return { ok: false, reason: "no_draft" };
      }
      if (!startScreenDom.modelMenuOpen()) {
        startScreenDom.clickModelChip();
        const opened = await waitUntil(() => startScreenDom.modelMenuOpen(), START_SCREEN_COMMIT_DEADLINE_MS);
        if (!opened) {
          return { ok: false, reason: "did_not_open" };
        }
      }
      // A real click on the matching row (§ above) — sets both axes of the
      // pair at once via StartScreen.tsx's own selectModel/selectStartModelRow,
      // no synthetic store poke.
      if (!startScreenDom.clickModelItem(connectionId, modelId)) {
        return { ok: false, reason: "not_present" };
      }
      const closed = await waitUntil(() => !startScreenDom.modelMenuOpen(), START_SCREEN_COMMIT_DEADLINE_MS);
      return closed ? { ok: true } : { ok: false, reason: "did_not_close" };
    },

    startScreenSubmit(): Promise<{ ok: true; tabId: string } | { ok: false; message: string }> {
      // The EXACT shared implementation the Send button calls (start-session.ts
      // §4.3, no second path) — only the DI is swapped for this facade's own
      // injected registry/tabsStore/bridge, so this stays testable over fakes.
      const deps: StartSubmitDeps = {
        createTab: (req) => bridge.createTab(req),
        registry,
        tabsStore,
      };
      return submitStartDraft(deps);
    },

    queuePrompt(tabId: string, text: string): { ok: true; id: string } | FacadeErr {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      // Mirrors Composer.handleSend's ready guard (design §3.2) — deliberately
      // NOT a busy guard: queuing while running is the whole point (§0).
      if (state.connection !== "ready") {
        return { ok: false, reason: "not_ready" };
      }
      // enqueuePrompt (store.ts) mints the id itself and RETURNS it — use that
      // directly. A tail read would crash at truly-idle: the enqueue
      // synchronously fires the drainer, which pops the just-added item into
      // `queueInFlight` before the tail read, leaving `queue[-1]` undefined.
      const id = state.enqueuePrompt({ text, images: [] });
      return { ok: true, id };
    },

    queueEdit(tabId: string, id: string, text: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!store.getState().promptQueue.some((prompt) => prompt.id === id)) {
        return { ok: false, reason: "unknown_prompt" };
      }
      store.getState().editQueuedPrompt(id, text);
      return { ok: true };
    },

    queueDelete(tabId: string, id: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!store.getState().promptQueue.some((prompt) => prompt.id === id)) {
        return { ok: false, reason: "unknown_prompt" };
      }
      store.getState().deleteQueuedPrompt(id);
      return { ok: true };
    },

    queueResume(tabId: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      store.getState().resumeQueue();
      return { ok: true };
    },

    queueClear(tabId: string): FacadeResult {
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      store.getState().clearQueue();
      return { ok: true };
    },

    modelPillState(tabId: string): ModelPillState | FacadeErr {
      // Same structural refusal as todoPanelState (design §2.6 W4): the pill
      // only ever lives inside the active tab's mounted ActiveTabBody.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!modelPillDom.mounted()) {
        // A valid reading, not an error (design §2.6 W4 / todoPanelState
        // precedent): no active tab's chat UI mounted yet, or `model` is
        // still `null` pre-host_ready (ModelPill's own `{model === null}` guard).
        return {
          ok: true,
          present: false,
          label: null,
          menuOpen: false,
          page: "root",
          effortRowVisible: false,
          modelItems: [],
          effortItems: [],
          currentModel: null,
          currentEffort: null,
          modelPickDisabled: true,
          manageModelsDisabled: true,
        };
      }
      const state = store.getState();
      // NATIVE engine presentation: the pill is `EngineControls.tsx`'s
      // engine-owned menu, so its model/effort vocabulary and applied values
      // come from `state.engine` and its queued choices from the store's own
      // pending delta. Core's provider catalog and reasoning fields stay at
      // their defaults here and MUST NOT be consulted — that is exactly the
      // confusion this branch removes.
      if (state.engine?.model !== undefined) {
        const engineModel = state.engine.model;
        const pending = state.pendingEngineChange;
        const efforts = engineEffortOptions(engineModel, pending?.model);
        // Same applied/selected split the rendered control uses: a queued model
        // switch has no applied effort yet, so it is not reported as one.
        const effortState = engineEffortControlState(engineModel, pending?.model, pending?.effort);
        const menuOpen = modelPillDom.popoverOpen();
        return {
          ok: true,
          present: true,
          label: engineMenuChipLabel(engineModel, pending?.model, effortState),
          menuOpen,
          page: menuOpen ? (modelPillDom.native?.page() ?? modelPillDom.currentPage()) : "root",
          // Capability is the advertised vocabulary, not the presence of a
          // current value: an unknown current effort still has a row.
          effortRowVisible: efforts.length > 0,
          modelItems: engineModelItems(engineModel.current, engineModel.available).map((item) => ({ id: item.id, name: item.label })),
          effortItems: [...efforts],
          currentModel: engineModel.current,
          currentEffort: effortState?.current ?? null,
          // The matching component's OWN predicate (the native menu has no
          // core-only mid-turn allowance).
          modelPickDisabled: engineControlDisabled(state.turn.status, state.queueInFlight, state.connection === "ready"),
          // The native menu has no "Manage models…" row at all.
          manageModelsDisabled: true,
        };
      }
      // S5-1 fix (W4-findings-S5.md): the SAME pinned-aware, custom-aware
      // catalog resolution ModelPill.tsx renders with — see pillCatalogModels.
      const catalogModels = pillCatalogModels(state.pinnedConnection);
      const model = state.model;
      const menuOpen = modelPillDom.popoverOpen();
      return {
        ok: true,
        present: true,
        // pillLabel/modelDisplayName are the EXACT functions ModelPill.tsx
        // renders with (design §2.6 W4) — this probe cannot disagree with the
        // on-screen label.
        label: model !== null ? pillLabel(modelDisplayName(model, catalogModels), state.reasoningEffort, state.availableEffortLevels) : null,
        menuOpen,
        page: menuOpen ? modelPillDom.currentPage() : "root",
        effortRowVisible: state.availableEffortLevels !== undefined,
        modelItems: modelMenuItems(model ?? "", catalogModels),
        effortItems: [...(state.availableEffortLevels ?? [])],
        currentModel: model,
        currentEffort: state.reasoningEffort,
        // same engine-dependent predicate the pill itself now
        // renders with — core stays pickable mid-turn, a foreign engine keeps
        // its between-turns gate (`state.engine === null` IS core).
        modelPickDisabled: computeModelPickDisabled(state.turn.status, state.queueInFlight, state.connection === "ready", state.engine === null),
        manageModelsDisabled: modelPillDom.manageDisabled(),
      };
    },

    async modelPillPick(tabId: string, pick: ModelPillPick): Promise<FacadeResult> {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!modelPillDom.mounted()) {
        return { ok: false, reason: "not_present" };
      }
      const state = store.getState();
      // The exact client-side guard the rendered chip computes: core's pill
      // (ModelPill.tsx) vs the native engine menu (EngineControls.tsx). A
      // disabled chip refuses EVERY pick kind, including "open" (the real
      // button is `disabled`, so a real click does nothing either). Stays
      // synchronous and BEFORE any click: a real disabled button no-ops a real
      // click too, so there is no commit to await here.
      if (state.engine?.model !== undefined
        ? (pick.kind === "model"
          ? engineControlDisabled(state.turn.status, state.queueInFlight, state.connection === "ready")
          : engineEffortDisabled(state.turn.status, state.queueInFlight, state.connection === "ready", state.engine.capabilities.supportsDeferredEffortChange === true && engineEffortOptions(state.engine.model, state.pendingEngineChange?.model).length > 0))
        : computeModelPickDisabled(state.turn.status, state.queueInFlight, state.connection === "ready", state.engine === null)) {
        return { ok: false, reason: "pick_disabled" };
      }
      if (!modelPillDom.popoverOpen()) {
        modelPillDom.clickChip();
      }
      // `clickChip()` fires the chip's real onClick -> `setOpen(true)`, but
      // React has not necessarily committed that state update by the very
      // next synchronous line — re-probing `popoverOpen()` immediately here
      // used to race the commit and report a false `did_not_open` (caught by
      // a live smoke). Poll for the commit instead of trusting one read.
      if (!(await waitUntil(() => modelPillDom.popoverOpen(), MODEL_PILL_COMMIT_DEADLINE_MS))) {
        return { ok: false, reason: "did_not_open" };
      }
      if (pick.kind === "open") {
        return { ok: true };
      }
      // ── NATIVE engine menu (EngineModelMenu) ─────────────────────────────
      // Its pages/items are identified by their own `data-*` stamps, and its
      // effort vocabulary is the engine's own — never the provider catalog.
      if (state.engine?.model !== undefined && modelPillDom.native !== undefined) {
        return nativeModelPillPick(modelPillDom.native, state.engine.model, state.pendingEngineChange?.model, pick);
      }
      // ── drill-down path ─────────────────────────────────────────
      // When the popover renders the SHARED drill-down (`ModelDrillMenu`,
      // `.start-model-menu`), the pill's own root/model/effort pages are
      // gone — the driver reads and clicks THAT markup instead. Selection is
      // by the rendered `data-model-id` identity (never a position computed
      // from the pinned catalog, which can disagree with the rendered rows),
      // and the level walk follows the DOM: back to root as needed, then
      // group by group.
      if (modelPillDom.drillMenuVisible?.()) {
        return modelPillDrillPick(modelPillDom as DrillModelPillDom, pick, store);
      }
      // ── Legacy path (pre-drill popover pages) — unchanged semantics. ────
      if (modelPillDom.currentPage() !== pick.kind) {
        modelPillDom.clickRootRow(pick.kind);
      }
      // Same commit-race guard as above, for the root-row navigation click.
      if (!(await waitUntil(() => modelPillDom.currentPage() === pick.kind, MODEL_PILL_COMMIT_DEADLINE_MS))) {
        // The effort row is absent for a non-reasoning model (design §2.2) —
        // the only reason navigating to "effort" can fail structurally.
        return { ok: false, reason: pick.kind === "effort" ? "effort_row_hidden" : "navigation_failed" };
      }
      // S5-1 fix (W4-findings-S5.md): the index below must be computed over
      // the SAME item list the popover actually renders — the pinned-aware,
      // custom-aware catalog — or a pick could click the wrong row.
      const catalogModels = pillCatalogModels(state.pinnedConnection);
      const values: readonly string[] =
        pick.kind === "model" ? modelMenuItems(state.model ?? "", catalogModels).map((item) => item.id) : (state.availableEffortLevels ?? []);
      const index = values.indexOf(pick.value);
      if (index < 0) {
        return { ok: false, reason: "unknown_value" };
      }
      // Same index the component's own `.map()` render uses (design §2.6 W4) —
      // clicking by position, not by matching visible text, so a duplicate
      // display name can never mis-click the wrong item. Terminal action: the
      // smoke re-reads state over a fresh HTTP round-trip afterward, so no
      // post-click settle is needed here.
      modelPillDom.clickItemAt(index);
      return { ok: true };
    },

    ctxPopoverState(tabId: string): CtxPopoverState | FacadeErr {
      // Same structural refusal as modelPillState (design F12 W4): the ctx
      // meter only ever lives inside the active tab's mounted Composer.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!ctxPopoverDom.mounted()) {
        // A valid reading, not an error (modelPillState precedent): the
        // meter hasn't rendered yet (pre-`context_usage`, Composer's own
        // `ctxPercent !== null` mount gate).
        return { ok: true, open: false, contextExpanded: false, headline: null, percentText: null, rows: [], sessionTokens: null };
      }
      const open = ctxPopoverDom.open();
      const sessionTokens = store.getState().sessionTokens;
      return {
        ok: true,
        open,
        percentText: ctxPopoverDom.percentText(),
        // headline/rows/sessionTokens only ever render while the panel is
        // open (Composer.tsx's own `{level !== 0 && (...)}` guard) — mirror
        // that here rather than reporting stale content from a since-closed
        // panel. `rows` additionally needs the context section expanded: it
        // starts collapsed, so a fresh panel legitimately reads `[]`.
        headline: open ? ctxPopoverDom.headline() : null,
        contextExpanded: open && ctxPopoverDom.contextExpanded(),
        rows: open ? ctxPopoverDom.rows() : [],
        sessionTokens: open && ctxPopoverDom.sessionLineVisible() ? sessionTokens : null,
      };
    },

    async ctxPopoverOpen(tabId: string, open: boolean): Promise<FacadeResult> {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!ctxPopoverDom.mounted()) {
        return { ok: false, reason: "not_present" };
      }
      if (ctxPopoverDom.open() === open) {
        return { ok: true };
      }
      // A real click on the trigger chip toggles `open` via CtxPopover's own
      // handleClick (design F12 W4) — not a synthetic store poke, since the
      // popover's open state is local component useState with no store
      // action to call instead (same posture as modelPillPick's clickChip).
      ctxPopoverDom.clickTrigger();
      // Same commit-race guard as modelPillPick (design §2.6 W4 fix): a real
      // click schedules a React state update that may not have committed by
      // the very next synchronous line.
      const committed = await waitUntil(() => ctxPopoverDom.open() === open, CTX_POPOVER_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: open ? "did_not_open" : "did_not_close" };
    },

    /**
     * Expands/collapses the panel's context section (the breakdown rows).
     * The context starts COLLAPSED, so a probe that wants rows has to ask
     * for them the way a user does: a real click on the header toggle.
     * Opens the panel first when it is closed — the toggle only exists in
     * the dialog, never in the hover hint.
     */
    async ctxPopoverContext(tabId: string, expanded: boolean): Promise<FacadeResult> {
      // Same two structural refusals as ctxPopoverState (design F12 W4).
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (!ctxPopoverDom.mounted()) {
        return { ok: false, reason: "not_present" };
      }
      if (!ctxPopoverDom.open()) {
        ctxPopoverDom.clickTrigger();
        const opened = await waitUntil(() => ctxPopoverDom.open(), CTX_POPOVER_COMMIT_DEADLINE_MS);
        if (!opened) {
          return { ok: false, reason: "did_not_open" };
        }
      }
      if (ctxPopoverDom.contextExpanded() === expanded) {
        return { ok: true };
      }
      // A real click on the header toggle — not a synthetic store poke, since
      // the collapsed context is local component useState (`CtxPopover`'s own
      // `ctxExpanded`), same posture as agentCardExpand's `clickToggle`.
      ctxPopoverDom.clickContextToggle();
      const committed = await waitUntil(() => ctxPopoverDom.contextExpanded() === expanded, CTX_POPOVER_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: expanded ? "did_not_expand" : "did_not_collapse" };
    },

    agentCardState(tabId: string, toolCallId: string): AgentCardState | FacadeErr {
      // Same two structural refusals as ctxPopoverState (design §4 W4): the
      // card only ever lives inside the active tab's mounted transcript.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = agentCardDom.state(tabId, toolCallId);
      if (state === null) {
        // A valid reading, not an error (TodoPanelState/CtxPopoverState
        // precedent): the transcript isn't mounted for this tab yet, or no
        // card with this exact toolCallId has landed there yet.
        return { ok: true, expanded: false, promptCollapsed: true, feedRowCount: 0, resultRendered: false };
      }
      return { ok: true, ...state };
    },

    async agentCardExpand(tabId: string, toolCallId: string): Promise<FacadeResult> {
      // Same two structural refusals as agentCardState (design §4 W4).
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const before = agentCardDom.state(tabId, toolCallId);
      if (before === null) {
        return { ok: false, reason: "not_present" };
      }
      if (before.expanded) {
        return { ok: true };
      }
      // A real click on the card's own toggle button (design §4 W4) — not a
      // synthetic store poke, since disclosure is local component useState
      // (`ToolCallCard`'s own `userExpanded`), same posture as
      // `ctxPopoverOpen`'s `clickTrigger`.
      agentCardDom.clickToggle(tabId, toolCallId);
      // Same commit-race guard as ctxPopoverOpen/modelPillPick: a real click
      // schedules a React state update that may not have committed by the
      // very next synchronous line.
      const committed = await waitUntil(
        () => agentCardDom.state(tabId, toolCallId)?.expanded === true,
        AGENT_CARD_COMMIT_DEADLINE_MS,
      );
      return committed ? { ok: true } : { ok: false, reason: "did_not_expand" };
    },

    settingsState(): SettingsStateResult {
      if (!settingsDom.mounted()) {
        return { open: false, activePane: null, panesVisible: [], searchQuery: "", permissions: { groups: [] } };
      }
      const rules = settingsStore.getState().snapshot?.settings.permissions.alwaysAllow ?? [];
      // Same exported pure helpers PermissionsEditor.tsx itself renders with
      // (design §5 W4) — this probe cannot drift from the on-screen grouping.
      const groups = groupAlwaysAllowRules(rules).map((group) => ({
        toolName: group.toolName,
        rules: group.rules.map((rule) => ({
          pattern: ruleHasPattern(rule) ? (rule.pattern as string) : null,
          display: ruleDisplayPattern(rule),
        })),
      }));
      return {
        open: true,
        activePane: settingsDom.activePane(),
        panesVisible: settingsDom.panesVisible(),
        searchQuery: settingsDom.searchQuery(),
        permissions: { groups },
      };
    },

    sidebarGroups(): SidebarGroupDomFacts[] {
      return sidebarDom.groups();
    },

    async sidebarShowMore(workspace: string): Promise<FacadeResult> {
      const before = sidebarDom.groups().find((g) => g.workspace === workspace);
      if (!before) {
        return { ok: false, reason: "unknown_workspace" };
      }
      if (before.more === null) {
        return { ok: false, reason: "no_cut" };
      }
      if (!sidebarDom.clickMore(workspace)) {
        return { ok: false, reason: "no_cut" };
      }
      // React commits the re-render asynchronously; wait for the row count to
      // actually move rather than reporting the click as the outcome.
      const committed = await waitUntil(() => {
        const after = sidebarDom.groups().find((g) => g.workspace === workspace);
        return after !== undefined && after.rowTitles.length !== before.rowTitles.length;
      }, SETTINGS_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: "did_not_commit" };
    },

    async sidebarFilter(query: string): Promise<FacadeResult> {
      if (!sidebarDom.setFilter(query)) {
        return { ok: false, reason: "no_search_input" };
      }
      const committed = await waitUntil(() => sidebarDom.filterQuery() === query, SETTINGS_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: "did_not_commit" };
    },

    async settingsOpen(): Promise<FacadeResult> {
      if (settingsDom.mounted()) {
        return { ok: true };
      }
      // The real path (design §5 W4): a click on the sidebar gear trigger,
      // the SAME button `onOpenSettings` fires from — `settingsOpen` is not a
      // synthetic state poke (there is no store action to call instead;
      // `settingsOpen` is App.tsx-local `useState`).
      settingsDom.clickSidebarSettings();
      const opened = await waitUntil(() => settingsDom.mounted(), SETTINGS_COMMIT_DEADLINE_MS);
      return opened ? { ok: true } : { ok: false, reason: "did_not_open" };
    },

    async settingsClose(): Promise<FacadeResult> {
      if (!settingsDom.mounted()) {
        return { ok: true };
      }
      // The real path: a click on the rail's "← Back to app" row, the same
      // `onClose` a real click fires (Esc's `onCancel` path is equivalent but
      // this facade drives the visible affordance, same posture as
      // modelPillPick driving the chip rather than a keyboard event).
      settingsDom.clickBackToApp();
      const closed = await waitUntil(() => !settingsDom.mounted(), SETTINGS_COMMIT_DEADLINE_MS);
      return closed ? { ok: true } : { ok: false, reason: "did_not_close" };
    },

    async settingsSelectPane(paneId: string): Promise<FacadeResult> {
      if (!settingsDom.mounted()) {
        return { ok: false, reason: "not_open" };
      }
      if (!settingsDom.clickPaneTab(paneId)) {
        return { ok: false, reason: "pane_not_visible" };
      }
      const switched = await waitUntil(() => settingsDom.activePane() === paneId, SETTINGS_COMMIT_DEADLINE_MS);
      return switched ? { ok: true } : { ok: false, reason: "pane_switch_failed" };
    },

    async settingsPermissionAdd({ toolName, pattern }: { toolName: string; pattern?: string }): Promise<FacadeResult> {
      if (!settingsDom.mounted()) {
        return { ok: false, reason: "not_open" };
      }
      if (!settingsDom.fillPermissionTool(toolName)) {
        return { ok: false, reason: "form_not_present" };
      }
      settingsDom.fillPermissionPattern(pattern ?? "");
      if (!settingsDom.canSubmitPermissionAdd()) {
        return { ok: false, reason: "add_disabled" };
      }
      // Deliberately the form, not `store.addRule` directly (design §5 W4) —
      // the smoke must exercise the user path, including the W1-FIX Bash
      // env-prefix sanitizer, which only fires from PermissionsEditor's real
      // `handleAdd`. `handleAdd` is async (submitPermissionAdd -> addRule
      // round-trip) and only clears the tool input on success
      // (PermissionsEditor.tsx), so the cleared input is the observable
      // commit signal — same commit-race discipline as modelPillPick.
      settingsDom.clickPermissionAdd();
      const cleared = await waitUntil(() => settingsDom.permissionToolInputValue() === "", SETTINGS_COMMIT_DEADLINE_MS);
      return cleared ? { ok: true } : { ok: false, reason: "add_failed" };
    },

    async settingsPermissionRemove({ toolName, pattern }: { toolName: string; pattern?: string }): Promise<FacadeResult> {
      if (!settingsDom.mounted()) {
        return { ok: false, reason: "not_open" };
      }
      // Same aria-label PermissionsEditor.tsx computes for the row's remove
      // button (design §5 W4, byte-parity via the shared helper) — this
      // cannot drift from which row a real click would hit.
      const ariaLabel = ruleRemoveAriaLabel({ toolName, pattern });
      if (!settingsDom.clickPermissionRemove(ariaLabel)) {
        return { ok: false, reason: "rule_not_found" };
      }
      const removed = await waitUntil(() => !settingsDom.permissionRemoveRowExists(ariaLabel), SETTINGS_COMMIT_DEADLINE_MS);
      return removed ? { ok: true } : { ok: false, reason: "remove_failed" };
    },

    scopeState(): ScopeStateResult {
      return scopeDom.state();
    },
    mcpPaneState(): McpPaneState {
      if (!mcpPaneDom.mounted()) {
        // A valid reading, not an error (SettingsStateResult precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return { rows: [], problems: 0, importOpen: false, importCandidates: [], consentChecked: false };
      }
      const open = mcpPaneDom.importOpen();
      return {
        rows: mcpPaneDom.rows(),
        problems: mcpPaneDom.problemCount(),
        importOpen: open,
        // Only populated while the dialog is open (CtxPopoverState precedent):
        // a closed dialog has no live candidates/consent state to report.
        importCandidates: open ? mcpPaneDom.importCandidates() : [],
        consentChecked: open ? mcpPaneDom.consentChecked() : false,
      };
    },

    async mcpToggle(name: string): Promise<FacadeResult> {
      if (!mcpPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const before = mcpPaneDom.rowEnabled(name);
      if (before === undefined) {
        return { ok: false, reason: "row_not_found" };
      }
      // A real click on the row's own enable/disable switch (design §4 W4) —
      // not a synthetic store poke, since the toggle round-trips through the
      // real `McpConfigBridge.setEnabled` the component itself calls. A
      // read-only `.mcp.json` row has no switch at all (`clickRowToggle`
      // returns `false`) — the ONE structural refusal beyond "unknown row".
      if (!mcpPaneDom.clickRowToggle(name)) {
        return { ok: false, reason: "not_toggleable" };
      }
      // Same commit-race guard as modelPillPick/ctxPopoverOpen: the click
      // schedules an async bridge round-trip (main IPC + fs write) before the
      // row's own dot class actually flips.
      const toggled = await waitUntil(() => mcpPaneDom.rowEnabled(name) !== before, MCP_PANE_APPLY_DEADLINE_MS);
      return toggled ? { ok: true } : { ok: false, reason: "did_not_toggle" };
    },

    async mcpImportOpen(): Promise<FacadeResult> {
      if (!mcpPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!mcpPaneDom.importOpen()) {
        // A real click on the header's import button (design §4 W4) — the
        // SAME button `openImportDialog` fires from; there is no store action
        // to call instead (the dialog's open state is local component
        // `useState`), same posture as `settingsOpen`'s sidebar-gear click.
        mcpPaneDom.clickImportButton();
        const opened = await waitUntil(() => mcpPaneDom.importOpen(), MCP_PANE_COMMIT_DEADLINE_MS);
        if (!opened) {
          return { ok: false, reason: "did_not_open" };
        }
      }
      // Opening the dialog kicks off a real `bridge.importScan` round-trip
      // (main-process fs fan-out over the §3 allowlist) — wait for it to
      // settle (even to zero candidates) before returning, so a caller's very
      // next `mcpPaneState()` read never races an in-flight scan.
      const scanned = await waitUntil(() => mcpPaneDom.importScanLoaded(), MCP_PANE_SCAN_DEADLINE_MS);
      return scanned ? { ok: true } : { ok: false, reason: "scan_timeout" };
    },

    async mcpImportApply({ consent, names }: { consent: boolean; names?: string[] }): Promise<FacadeResult> {
      if (!mcpPaneDom.importOpen()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      if (!mcpPaneDom.importScanLoaded()) {
        return { ok: false, reason: "scan_not_loaded" };
      }
      if (names !== undefined) {
        // Sets the selection to EXACTLY `names` (checked) with every other
        // currently-listed candidate unchecked — not merely "ensure these are
        // checked" — so a caller can apply one specific candidate at a time
        // regardless of the dialog's own default-checked seeding
        // (`defaultImportSelection`).
        const wanted = new Set(names);
        for (const candidate of mcpPaneDom.importCandidates()) {
          if (!mcpPaneDom.setCandidateChecked(candidate.name, wanted.has(candidate.name))) {
            return { ok: false, reason: "candidate_not_found" };
          }
        }
      }
      mcpPaneDom.setConsentChecked(consent);
      const before = mcpPaneDom.importResultsSignature();
      // A real click on the dialog's Apply button (design §4 W4) — not a
      // synthetic bridge call, so the smoke exercises the exact same
      // `applyImport` path a user's click fires, including the consent flag
      // it reads off the SAME checkbox `setConsentChecked` above just drove.
      if (!mcpPaneDom.clickApplyButton()) {
        return { ok: false, reason: "apply_disabled" };
      }
      // Apply is a real main-process IPC round-trip (config-write.ts's
      // atomic tmp+rename); wait for the dialog's results list to visibly
      // change before returning, so a caller's very next disk read never
      // races an in-flight write.
      const applied = await waitUntil(() => mcpPaneDom.importResultsSignature() !== before, MCP_PANE_APPLY_DEADLINE_MS);
      return applied ? { ok: true } : { ok: false, reason: "apply_timeout" };
    },

    async mcpAddServer(args: { name: string; command?: string; argsText?: string; url?: string; transport?: "stdio" | "http"; scope?: "project" | "user" }): Promise<FacadeResult> {
      if (!mcpPaneDom.mounted()) return { ok: false, reason: "pane_not_mounted" };
      if (mcpPaneDom.formOpen()) return { ok: false, reason: "form_already_open" };
      // The form seeds its scope from the pane's write target AT OPEN TIME
      // (`blankMcpFormFields(scopeMode)` — the in-form "Add to" radios are
      // gone), so the header scope bar must already read the requested scope
      // before the form opens; switching afterwards would silently write to
      // the seeded target, so a mismatch refuses here instead.
      if (args.scope !== undefined) {
        const refused = await ensurePaneScope(scopeDom, args.scope, tabsStore);
        if (refused) return refused;
      }
      mcpPaneDom.clickAddServerButton();
      if (!(await waitUntil(() => mcpPaneDom.formOpen(), MCP_PANE_COMMIT_DEADLINE_MS))) return { ok: false, reason: "did_not_open" };
      // Radio clicks before text fills — switching transport swaps which fields render.
      // Supervisor correction 3 (strict): the native setter changes `input.value`
      // and the radio's `checked` SYNCHRONOUSLY, so a readback equality check can
      // pass before React has committed the state update (and, after a transport
      // click, before the transport-dependent fields have rendered at all).
      // `waitUntil` polls starting with an IMMEDIATE predicate check, so on a DOM
      // adapter it could sail through every write and submit without yielding a
      // single macrotask — a race on the form's own `set()` (which builds the new
      // fields object from the RENDER's fields, so a second synchronous write
      // overwrites the first). The explicit `await nextTick()` after each
      // radio-click/field-write guarantees a real React commit opportunity before
      // the readback poll and the next action; the bounded `waitUntil` still
      // guards against a write that never commits.
      if (args.transport !== undefined) {
        const transport = args.transport;
        if (!mcpPaneDom.clickFormRadio("mcp-transport", transport)) return { ok: false, reason: "field_not_found" };
        await nextTick();
        if (!mcpPaneDom.formRadioChecked("mcp-transport", transport)) {
          if (!(await waitUntil(() => mcpPaneDom.formRadioChecked("mcp-transport", transport), MCP_PANE_COMMIT_DEADLINE_MS))) {
            return { ok: false, reason: "set_failed" };
          }
        }
      }
      const fills: Array<["Name" | "Command" | "URL" | "Arguments (one per line)", string]> = [["Name", args.name]];
      if (args.command !== undefined) fills.push(["Command", args.command]);
      if (args.argsText !== undefined) fills.push(["Arguments (one per line)", args.argsText]);
      if (args.url !== undefined) fills.push(["URL", args.url]);
      for (const [label, value] of fills) {
        if (!mcpPaneDom.setFormText(label, value)) return { ok: false, reason: "field_not_found" };
        await nextTick();
        if (mcpPaneDom.formTextValue(label) !== value) {
          if (!(await waitUntil(() => mcpPaneDom.formTextValue(label) === value, MCP_PANE_COMMIT_DEADLINE_MS))) {
            return { ok: false, reason: "set_failed" };
          }
        }
      }
      // The submit button's disabled state IS the readback: canSubmitMcpForm gates it on name + command/url.
      if (!mcpPaneDom.clickFormSubmit()) return { ok: false, reason: "submit_disabled" };
      const settled = await waitUntil(() => !mcpPaneDom.formOpen() || mcpPaneDom.formErrorText() !== null, MCP_PANE_APPLY_DEADLINE_MS);
      if (!settled) return { ok: false, reason: "did_not_settle" };
      return mcpPaneDom.formOpen() ? { ok: false, reason: "refused" } : { ok: true };
    },

    skillsPaneState(): SkillsPaneState {
      if (!skillsPaneDom.mounted()) {
        // A valid reading, not an error (McpPaneState precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return { rows: [], problems: 0, importOpen: false, importCandidates: [] };
      }
      const open = skillsPaneDom.importOpen();
      return {
        rows: skillsPaneDom.rows(),
        problems: skillsPaneDom.problemCount(),
        importOpen: open,
        // Only populated while the dialog is open (McpPaneState precedent):
        // a closed dialog has no live candidates to report.
        importCandidates: open ? skillsPaneDom.importCandidates() : [],
      };
    },

    async skillsToggle(name: string): Promise<FacadeResult> {
      if (!skillsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const before = skillsPaneDom.rowEnabled(name);
      if (before === undefined) {
        return { ok: false, reason: "row_not_found" };
      }
      // A real click on the row's own enable/disable switch (design §5 W4)
      // — not a synthetic bridge poke, since the toggle round-trips through
      // the real `SkillsBridge.setEnabled` the component itself calls. A
      // read-only plugin row has no switch at all (`clickRowToggle` returns
      // `false`) — the ONE structural refusal beyond "unknown row", same
      // posture as `mcpToggle`'s `not_toggleable`.
      if (!skillsPaneDom.clickRowToggle(name)) {
        return { ok: false, reason: "not_toggleable" };
      }
      // Same commit-race guard as mcpToggle: the click schedules an async
      // bridge round-trip (main IPC + fs write) before the row's own
      // `data-skill-enabled` attribute actually flips.
      const toggled = await waitUntil(() => skillsPaneDom.rowEnabled(name) !== before, SKILLS_PANE_APPLY_DEADLINE_MS);
      return toggled ? { ok: true } : { ok: false, reason: "did_not_toggle" };
    },

    async skillsDelete(name: string): Promise<FacadeResult> {
      if (!skillsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!skillsPaneDom.rowExists(name)) {
        return { ok: false, reason: "row_not_found" };
      }
      // Two real clicks (design §5 W3's inline confirm-row UX, mirrored
      // faithfully rather than skipped): the trash icon opens the inline
      // "Delete "<name>"?" confirm row, THEN its own Delete button actually
      // fires `SkillsBridge.delete`. A read-only plugin row renders neither
      // control (`clickRowDelete` returns `false`).
      if (!skillsPaneDom.clickRowDelete(name)) {
        return { ok: false, reason: "not_deletable" };
      }
      const confirmShown = await waitUntil(() => skillsPaneDom.confirmDeleteVisible(name), SKILLS_PANE_COMMIT_DEADLINE_MS);
      if (!confirmShown) {
        return { ok: false, reason: "confirm_not_shown" };
      }
      if (!skillsPaneDom.clickRowConfirmDelete(name)) {
        return { ok: false, reason: "confirm_not_shown" };
      }
      const deleted = await waitUntil(() => !skillsPaneDom.rowExists(name), SKILLS_PANE_APPLY_DEADLINE_MS);
      return deleted ? { ok: true } : { ok: false, reason: "did_not_delete" };
    },

    async skillsImportOpen(): Promise<FacadeResult> {
      if (!skillsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!skillsPaneDom.importOpen()) {
        // A real click on the header's import button (design §5 W4) — the
        // SAME button `openImport` fires from; there is no store action to
        // call instead (the dialog's open state is local component
        // `useState`), same posture as `mcpImportOpen`'s header click.
        skillsPaneDom.clickImportButton();
        const opened = await waitUntil(() => skillsPaneDom.importOpen(), SKILLS_PANE_COMMIT_DEADLINE_MS);
        if (!opened) {
          return { ok: false, reason: "did_not_open" };
        }
      }
      // Opening the dialog kicks off a real `bridge.importScan` round-trip
      // (main-process fs fan-out over the §3 allowlist) — wait for it to
      // settle (even to zero candidates) before returning, so a caller's
      // very next `skillsPaneState()` read never races an in-flight scan.
      const scanned = await waitUntil(() => skillsPaneDom.importScanLoaded(), SKILLS_PANE_SCAN_DEADLINE_MS);
      return scanned ? { ok: true } : { ok: false, reason: "scan_timeout" };
    },

    async skillsImportApply({ scope, ids }: { scope: SkillScope; ids?: string[] }): Promise<FacadeResult> {
      if (!skillsPaneDom.importOpen()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      if (!skillsPaneDom.importScanLoaded()) {
        return { ok: false, reason: "scan_not_loaded" };
      }
      if (ids !== undefined) {
        // Sets the selection to EXACTLY `ids` (checked) with every other
        // currently-listed candidate unchecked — not merely "ensure these
        // are checked" — same posture as `mcpImportApply`'s `names`, but
        // keyed on the candidate's stable `id` (design §5 W2 note: two
        // harnesses can share a bare `name`, `id` cannot collide). Omitted
        // ⇒ leave the dialog's own current (default-checked) selection
        // as-is, e.g. a caller that only wants `skillsImportOpen`'s default
        // seeding (`defaultImportSelection` — compatible AND not already
        // present) applied verbatim.
        const wanted = new Set(ids);
        for (const candidate of skillsPaneDom.importCandidates()) {
          if (!skillsPaneDom.setCandidateChecked(candidate.id, wanted.has(candidate.id))) {
            return { ok: false, reason: "candidate_not_found" };
          }
        }
      }
      // The dialog's "Import into" radios are gone — the write target follows
      // the header scope bar (SkillsPane.tsx's `scopeMode`), so the bar must
      // already read the requested scope before Apply fires. The old in-dialog
      // radio drive silently no-op'd once the radios were removed (importing
      // into whichever scope the bar happened to carry); driving the bar HERE,
      // before the click, refuses loudly when the scope isn't selectable
      // instead of silently landing the import somewhere else.
      const refused = await ensurePaneScope(scopeDom, scope, tabsStore);
      if (refused) return refused;
      const before = skillsPaneDom.importResultsSignature();
      // A real click on the dialog's Apply button (design §5 W4) — not a
      // synthetic bridge call, so the smoke exercises the exact same
      // `applyImport` path a user's click fires, writing into the scope the
      // `ensurePaneScope` call above confirmed on the scope bar.
      if (!skillsPaneDom.clickApplyButton()) {
        return { ok: false, reason: "apply_disabled" };
      }
      // Apply is a real main-process IPC round-trip (convert+copy into the
      // target catalog, atomic config write); wait for the dialog's results
      // list to visibly change before returning, so a caller's very next
      // disk read never races an in-flight write.
      const applied = await waitUntil(() => skillsPaneDom.importResultsSignature() !== before, SKILLS_PANE_APPLY_DEADLINE_MS);
      return applied ? { ok: true } : { ok: false, reason: "apply_timeout" };
    },

    subagentsPaneState(): SubagentsPaneState {
      if (!subagentsPaneDom.mounted()) {
        // A valid reading, not an error (SkillsPaneState precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return { rows: [], problems: 0, editor: blankSubagentsEditorState() };
      }
      const editorOpen = subagentsPaneDom.editorOpen();
      const fields = editorOpen ? subagentsPaneDom.fieldValues() : null;
      return {
        rows: subagentsPaneDom.rows(),
        problems: subagentsPaneDom.problemCount(),
        editor: editorOpen
          ? {
              open: true,
              mode: subagentsPaneDom.editorMode(),
              tab: subagentsPaneDom.editorTab(),
              name: fields?.name ?? "",
              description: fields?.description ?? "",
              tools: fields?.tools ?? [],
              body: fields?.body ?? "",
              model: fields?.model ?? "",
              canSave: subagentsPaneDom.canSave(),
              error: subagentsPaneDom.errorText(),
              issues: subagentsPaneDom.issues(),
              previewLoading: subagentsPaneDom.previewLoading(),
              previewSystemPrompt: subagentsPaneDom.previewPromptText(),
              previewEffectiveTools: parseEffectiveToolsLine(subagentsPaneDom.previewToolsLine()),
            }
          : blankSubagentsEditorState(),
      };
    },

    async subagentsOpenEditor(name?: string): Promise<FacadeResult> {
      if (!subagentsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (subagentsPaneDom.editorOpen()) {
        return { ok: false, reason: "already_open" };
      }
      if (name === undefined) {
        // A real click on the header's "Create subagent" button (design §4
        // W4) — `openCreate` is purely local `useState`, so the dialog mounts
        // synchronously; no IPC round-trip to await.
        subagentsPaneDom.clickCreateButton();
      } else {
        if (!subagentsPaneDom.rowExists(name)) {
          return { ok: false, reason: "row_not_found" };
        }
        // A real click on the row's Edit button (design §4 W4) — `openEdit`
        // round-trips through a REAL `bridge.read()` IPC call (main
        // re-resolves the path + parses the file) before the dialog mounts, a
        // read-only built-in/plugin row has no Edit button at all.
        if (!subagentsPaneDom.clickRowEdit(name)) {
          return { ok: false, reason: "not_editable" };
        }
      }
      const opened = await waitUntil(() => subagentsPaneDom.editorOpen(), SUBAGENTS_PANE_OPEN_DEADLINE_MS);
      return opened ? { ok: true } : { ok: false, reason: "did_not_open" };
    },

    async subagentsEditorSet({
      name,
      description,
      tools,
      body,
      model,
    }: {
      name?: string;
      description?: string;
      tools?: string[];
      body?: string;
      model?: string;
    }): Promise<FacadeResult> {
      if (!subagentsPaneDom.editorOpen()) {
        return { ok: false, reason: "editor_not_open" };
      }
      if (name !== undefined) {
        if (!subagentsPaneDom.setName(name)) {
          return { ok: false, reason: "field_not_found" };
        }
        const applied = await waitUntil(() => subagentsPaneDom.fieldValues()?.name === name, SUBAGENTS_PANE_COMMIT_DEADLINE_MS);
        if (!applied) {
          return { ok: false, reason: "set_failed" };
        }
      }
      if (description !== undefined) {
        if (!subagentsPaneDom.setDescription(description)) {
          return { ok: false, reason: "field_not_found" };
        }
        const applied = await waitUntil(
          () => subagentsPaneDom.fieldValues()?.description === description,
          SUBAGENTS_PANE_COMMIT_DEADLINE_MS,
        );
        if (!applied) {
          return { ok: false, reason: "set_failed" };
        }
      }
      if (model !== undefined) {
        if (!subagentsPaneDom.setModel(model)) {
          return { ok: false, reason: "field_not_found" };
        }
        const applied = await waitUntil(() => subagentsPaneDom.fieldValues()?.model === model, SUBAGENTS_PANE_COMMIT_DEADLINE_MS);
        if (!applied) {
          return { ok: false, reason: "set_failed" };
        }
      }
      if (body !== undefined) {
        if (!subagentsPaneDom.setBody(body)) {
          return { ok: false, reason: "field_not_found" };
        }
        const applied = await waitUntil(() => subagentsPaneDom.fieldValues()?.body === body, SUBAGENTS_PANE_COMMIT_DEADLINE_MS);
        if (!applied) {
          return { ok: false, reason: "set_failed" };
        }
      }
      if (tools !== undefined) {
        if (!subagentsPaneDom.setTools(tools)) {
          return { ok: false, reason: "field_not_found" };
        }
        const wanted = new Set(tools);
        const applied = await waitUntil(() => {
          const current = new Set(subagentsPaneDom.fieldValues()?.tools ?? []);
          return current.size === wanted.size && [...wanted].every((tool) => current.has(tool));
        }, SUBAGENTS_PANE_COMMIT_DEADLINE_MS);
        if (!applied) {
          return { ok: false, reason: "set_failed" };
        }
      }
      return { ok: true };
    },

    async subagentsEditorPreview(): Promise<SubagentsPreviewFacadeResult> {
      if (!subagentsPaneDom.editorOpen()) {
        return { ok: false, reason: "editor_not_open" };
      }
      if (subagentsPaneDom.editorTab() !== "preview" && !subagentsPaneDom.clickPreviewTab()) {
        return { ok: false, reason: "preview_tab_not_found" };
      }
      // Switching to Preview kicks off a real `bridge.preview()` IPC
      // round-trip (main builds the REAL child system prompt, design §2-D4).
      // `previewLoading()` alone is a vacuous-truth trap: it reads false BOTH
      // when the round-trip has genuinely finished AND before the click's
      // `setEditorTab("preview")`/`setPreviewLoading(true)` pair has even
      // committed (the `.subagents-preview-pane` loading marker doesn't exist
      // yet, so the query finds nothing and reads as "not loading"). A
      // programmatic `.click()` does not flush its React state update
      // synchronously here, so `waitUntil`'s first predicate check can land in
      // that pre-commit window and return `settled` instantly, before the
      // preview ever started — the caller then reads a stale/absent prompt
      // and reports `preview_unavailable` even though the real preview later
      // arrives just fine. Gating on `editorTab() === "preview"` too closes
      // the window: that flips in the SAME commit as `previewLoading`, so
      // "not preview yet" can never be misread as "loading finished".
      const settled = await waitUntil(
        () => subagentsPaneDom.editorTab() === "preview" && !subagentsPaneDom.previewLoading(),
        SUBAGENTS_PANE_PREVIEW_DEADLINE_MS,
      );
      if (!settled) {
        return { ok: false, reason: "preview_timeout" };
      }
      const systemPrompt = subagentsPaneDom.previewPromptText();
      if (systemPrompt === null) {
        return { ok: false, reason: "preview_unavailable" };
      }
      return { ok: true, systemPrompt, effectiveTools: parseEffectiveToolsLine(subagentsPaneDom.previewToolsLine()) ?? [] };
    },

    async subagentsEditorSave(): Promise<SubagentsEditorSaveResult> {
      if (!subagentsPaneDom.editorOpen()) {
        return { ok: false, reason: "editor_not_open" };
      }
      if (!subagentsPaneDom.clickSave()) {
        return { ok: false, reason: "cannot_save" };
      }
      // Save is a real main-process IPC round-trip (validate + atomic
      // tmp+rename write, design §2-D7); a successful save closes the dialog,
      // a refused one keeps it open with `.settings-env-warning` populated —
      // wait for either observable outcome before returning.
      const settled = await waitUntil(
        () => !subagentsPaneDom.editorOpen() || subagentsPaneDom.errorText() !== null,
        SUBAGENTS_PANE_APPLY_DEADLINE_MS,
      );
      if (!settled) {
        return { ok: false, reason: "save_timeout" };
      }
      if (subagentsPaneDom.editorOpen()) {
        const issues = subagentsPaneDom.issues();
        return { ok: false, reason: subagentsPaneDom.errorText() ?? "save_rejected", ...(issues.length > 0 ? { issues } : {}) };
      }
      return { ok: true };
    },

    async subagentsDelete(name: string): Promise<FacadeResult> {
      if (!subagentsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!subagentsPaneDom.rowExists(name)) {
        return { ok: false, reason: "row_not_found" };
      }
      // Two real clicks (SkillsPane's inline confirm-row UX, mirrored
      // faithfully): the trash icon opens the "Delete "<name>"?" confirm row,
      // THEN its own Delete button actually fires `SubagentsBridge.delete`. A
      // read-only built-in/plugin row renders neither control.
      if (!subagentsPaneDom.clickRowDelete(name)) {
        return { ok: false, reason: "not_deletable" };
      }
      const confirmShown = await waitUntil(() => subagentsPaneDom.confirmDeleteVisible(name), SUBAGENTS_PANE_COMMIT_DEADLINE_MS);
      if (!confirmShown) {
        return { ok: false, reason: "confirm_not_shown" };
      }
      if (!subagentsPaneDom.clickRowConfirmDelete(name)) {
        return { ok: false, reason: "confirm_not_shown" };
      }
      const deleted = await waitUntil(() => !subagentsPaneDom.rowExists(name), SUBAGENTS_PANE_APPLY_DEADLINE_MS);
      return deleted ? { ok: true } : { ok: false, reason: "did_not_delete" };
    },

    profilePaneState(): ProfilePaneState {
      if (!profilePaneDom.mounted()) {
        // A valid reading, not an error (SubagentsPaneState precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return blankProfilePaneState();
      }
      const branch = profilePaneDom.branch();
      const insightRows = profilePaneDom.insightRows();
      const insightValue = (label: string): string => insightRows.find((row) => row.label === label)?.value ?? "";
      const parseCount = (label: string): number => {
        const n = Number(insightValue(label));
        return Number.isFinite(n) ? n : 0;
      };
      const sw = profilePaneDom.telemetrySwitch();
      // which `.ak-seg__item` reads `active` maps back to
      // a `ProfilePeriod` purely by DOM POSITION — `PeriodControl` renders
      // `PROFILE_PERIODS.map(...)` in that exact order and stamps no
      // `data-period` attribute, so position `i` always corresponds to
      // `PROFILE_PERIODS[i]` (same "slot index" posture as the shortcuts
      // pane's badge addressing).
      const periodButtons = profilePaneDom.periodButtons();
      const activePeriodIndex = periodButtons.findIndex((b) => b.active);
      const period: ProfilePeriod = activePeriodIndex >= 0 ? (PROFILE_PERIODS[activePeriodIndex]?.period ?? "all") : "all";
      const modelRows = profilePaneDom.modelRows();
      const expandText = profilePaneDom.modelsExpandButtonText();
      const modelsExpanded = expandText === "Show less";
      // "Show all (N)" is the only place N is rendered while collapsed — the
      // DOM itself only carries the 8-row slice at that point. No expander
      // (`expandText === null`) or already-expanded both mean `modelRows`
      // itself is already the full list.
      const collapsedTotal = expandText?.match(/\((\d+)\)/)?.[1];
      const modelsTotalCount = !modelsExpanded && collapsedTotal !== undefined ? Number(collapsedTotal) : modelRows.length;
      // S5. The phase attribute is the S4 wire contract; a build that
      // predates it reads `unknown` rather than being coerced into one of the
      // four real values. The two work-left counters come off the same
      // contract (`profilePaneDataAttributes`), so they are readable in every
      // branch that has a view behind it — including the hero branch, where
      // the pane renders no note but the numbers still exist. They read
      // `null` ("not observable") exactly where the pane publishes nothing:
      // no view at all, i.e. the `skeleton` phase and the io-error branch.
      const rawPhase = profilePaneDom.phase();
      const phase: ProfilePaneRenderPhase =
        rawPhase === "skeleton" || rawPhase === "cached-updating" || rawPhase === "refreshing" || rawPhase === "ready"
          ? rawPhase
          : "unknown";
      const refresh = profilePaneDom.refreshButton();
      const rebuild = profilePaneDom.rebuildRow();
      return {
        mounted: true,
        tiles: profilePaneDom.tiles(),
        insights: {
          tokensInPeriod: insightValue("Tokens in period"),
          totalSessions: parseCount("Total tasks"),
          totalRuns: parseCount("Total runs"),
          toolCalls: parseCount("Tool calls"),
          subagentRuns: parseCount("Subagent runs"),
          mostUsedModel: insightValue("Most used model"),
        },
        topTools: profilePaneDom.topToolNames(),
        tools: profilePaneDom.toolRows(),
        heatmapNonEmptyCells: profilePaneDom.heatmapNonEmptyCellCount(),
        telemetryEnabled: sw?.checked ?? false,
        killSwitchActive: sw?.disabled ?? false,
        truncated: profilePaneDom.truncatedVisible(),
        emptyStateHero: branch === "hero",
        frozenBanner: profilePaneDom.bannerVisible(),
        period,
        periods: PROFILE_PERIODS,
        coverageNotice: profilePaneDom.coverageNoticeText(),
        models: modelRows,
        modelsTotalCount,
        modelsExpanded,
        phase,
        catchingUp: profilePaneDom.catchingUp(),
        backlogRemaining: profilePaneCounter(profilePaneDom.backlogAttr()),
        pendingExactSessions: profilePaneCounter(profilePaneDom.pendingExactAttr()),
        activityRefining: profilePaneDom.refiningNoteVisible(),
        refreshEnabled: refresh !== null && !refresh.disabled,
        rebuildAvailable: rebuild !== null && !rebuild.disabled,
        rebuildArmed: rebuild?.armed ?? false,
        coverageCollapseNote: profilePaneDom.collapseNoteText(),
        updateError: profilePaneDom.updateErrorText(),
      };
    },

    async profileToggleTelemetry(): Promise<FacadeResult> {
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const before = profilePaneDom.telemetrySwitch();
      if (before === null) {
        return { ok: false, reason: "toggle_not_present" };
      }
      if (before.disabled) {
        return { ok: false, reason: "toggle_disabled" };
      }
      // A real click on the toggle switch (design §4 W4) — not a synthetic
      // bridge poke, since the flip round-trips through the real
      // `ProfileBridge.setTelemetry` the component itself calls (main IPC +
      // atomic user-config write).
      if (!profilePaneDom.clickTelemetryToggle()) {
        return { ok: false, reason: "toggle_not_present" };
      }
      const toggled = await waitUntil(
        () => profilePaneDom.telemetrySwitch()?.checked !== before.checked,
        PROFILE_PANE_APPLY_DEADLINE_MS,
      );
      return toggled ? { ok: true } : { ok: false, reason: "did_not_toggle" };
    },

    async profileSelectPeriod(period: ProfilePeriod): Promise<FacadeResult> {
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const index = PROFILE_PERIODS.findIndex((p) => p.period === period);
      if (index < 0) {
        return { ok: false, reason: "invalid_period" };
      }
      if (profilePaneDom.periodButtons().length === 0) {
        // The control only renders past the hero/io-error branches (design
        // §S7 item 4) — a valid refusal, not an internal error.
        return { ok: false, reason: "control_not_present" };
      }
 // A real click on the target button ("no reinvented
      // vocabulary" boundary) — `PeriodControl`'s local `setPeriod` is a pure
      // client-side re-render, no IPC round trip, same posture as
      // `modelsExpanded` below.
      if (!profilePaneDom.clickPeriodButtonAt(index)) {
        return { ok: false, reason: "control_not_present" };
      }
      const switched = await waitUntil(() => profilePaneDom.periodButtons()[index]?.active === true, PROFILE_PANE_COMMIT_DEADLINE_MS);
      return switched ? { ok: true } : { ok: false, reason: "did_not_switch" };
    },

    async profileToggleModelsExpanded(): Promise<FacadeResult> {
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const before = profilePaneDom.modelsExpandButtonText();
      if (before === null) {
        // A valid refusal: <= PROFILE_MODELS_COLLAPSED_ROWS total rows, so
        // ToolsAndModelsColumn never rendered an expander to click at all.
        return { ok: false, reason: "expander_not_present" };
      }
      if (!profilePaneDom.clickModelsExpand()) {
        return { ok: false, reason: "expander_not_present" };
      }
      const toggled = await waitUntil(() => profilePaneDom.modelsExpandButtonText() !== before, PROFILE_PANE_COMMIT_DEADLINE_MS);
      return toggled ? { ok: true } : { ok: false, reason: "did_not_toggle" };
    },

    async profileRefresh(): Promise<ProfilePaneRefreshResult> {
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      // A real getStats() IPC round trip (design's own doc: "a genuine
      // main-process read, not cosmetic"). Since S4 the pane HAS a
      // DOM signal for "request in flight" — the held button, the phase
      // attribute and the catch-up flag — and this route is built entirely
      // out of it, because the click alone stopped being evidence the moment
      // the button could be disabled (see `ProfilePaneRefreshResult`).
      //
      // Order of the three gates matters. `busy` BEFORE the click: a click
      // into a held button is swallowed with no trace, so delivering one and
      // then measuring would be measuring nothing. `did_not_start` AFTER it:
      // the button holds synchronously within the click's own discrete-event
      // commit, so a pass that really began is always visible on the next
      // poll, and a click that did nothing is caught in half a second.
      // `did_not_settle` last, over the LONG deadline, through
      // `waitForProfilePaneSettled` — S4 keeps the phase at `ready` during an
      // automatic catch-up pass on purpose, so a wait that watched only
      // `refreshing → ready` would report a finished refresh while the
      // backlog was still being eaten, and a wait on the busy flag alone
      // would do the same the moment two chained passes stopped landing in
      // one React commit (see that helper for both counters it reads).
      if (profilePaneDom.refreshButton() === null) {
        return { ok: false, reason: "refresh_not_present" };
      }
      if (profilePaneWorkInFlight(profilePaneDom)) {
        return { ok: false, reason: "busy" };
      }
      const before = profilePaneSignature(profilePaneDom);
      const aftermathBefore = profilePaneAftermath(profilePaneDom);
      if (!profilePaneDom.clickRefresh()) {
        return { ok: false, reason: "refresh_not_present" };
      }
      if (!(await profilePaneStarted(profilePaneDom, aftermathBefore))) {
        return { ok: false, reason: "did_not_start" };
      }
      const settled = await waitForProfilePaneSettled(profilePaneDom, PROFILE_PANE_SETTLE_DEADLINE_MS);
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!settled) {
        return { ok: false, reason: "did_not_settle" };
      }
      // `changed` is a real before/after diff of everything this probe can
      // see; identical data after a genuinely fast re-fetch is a normal,
      // honest `changed:false`, not folded into `ok`.
      return { ok: true, changed: profilePaneSignature(profilePaneDom) !== before };
    },

    async profileRebuild(): Promise<FacadeResult> {
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const row = profilePaneDom.rebuildRow();
      if (row === null) {
        return { ok: false, reason: "rebuild_not_present" };
      }
      if (profilePaneWorkInFlight(profilePaneDom)) {
        return { ok: false, reason: "busy" };
      }
      // The gesture is two-step IN THE PANE (arm, then confirm), not a modal:
      // `window.prompt`/`confirm`/`alert` throw under this Electron
      // configuration, so a dialog-guarded rebuild would be dead in
      // production with a green gate. This route therefore drives two real
      // clicks on two real buttons, and an already-armed row (a previous,
      // abandoned gesture) is confirmed directly rather than re-armed.
      if (!row.armed) {
        if (row.disabled) {
          return { ok: false, reason: "busy" };
        }
        if (!profilePaneDom.clickRebuild()) {
          return { ok: false, reason: "rebuild_not_present" };
        }
        const armed = await waitUntil(() => profilePaneDom.rebuildRow()?.armed === true, PROFILE_PANE_COMMIT_DEADLINE_MS);
        if (!armed) {
          return { ok: false, reason: "did_not_arm" };
        }
      }
      const confirmRow = profilePaneDom.rebuildRow();
      if (confirmRow === null || !confirmRow.armed) {
        return { ok: false, reason: "rebuild_not_present" };
      }
      if (confirmRow.disabled) {
        // Leave no armed residue behind a refusal — the pane would otherwise
        // stay showing "Rebuild now" to the next reader of this probe.
        profilePaneDom.clickRebuildCancel();
        return { ok: false, reason: "busy" };
      }
      const aftermathBefore = profilePaneAftermath(profilePaneDom);
      if (!profilePaneDom.clickRebuildConfirm()) {
        profilePaneDom.clickRebuildCancel();
        return { ok: false, reason: "rebuild_not_present" };
      }
      // The confirm handler disarms the row and calls `rebuild()` in the same
      // commit, and `rebuild()` can still be refused by the loader's own
      // in-flight guard — so a disarmed row proves nothing on its own and the
      // pass has to be observed, either running or already finished.
      if (!(await profilePaneStarted(profilePaneDom, aftermathBefore))) {
        return { ok: false, reason: "did_not_start" };
      }
      const settled = await waitForProfilePaneSettled(profilePaneDom, PROFILE_PANE_SETTLE_DEADLINE_MS);
      if (!profilePaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      return settled ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    visionPaneState(): VisionPaneState {
      if (!visionPaneDom.mounted()) {
        // A valid reading, not an error (ProfilePaneState/SubagentsPaneState
        // precedent): the Settings dialog is closed, or a different pane is
        // currently active.
        return {
          mounted: false,
          enabled: false,
          currentPairText: null,
          connectionOptions: [],
          selectedConnectionId: "",
          modelValue: "",
          modelHints: [],
          saveDisabled: false,
          probeDisabled: false,
          turnOffDisabled: null,
          errorText: null,
          probeResultText: null,
          probeResultOk: null,
        };
      }
      const save = visionPaneDom.saveButton();
      const probe = visionPaneDom.probeButton();
      const turnOff = visionPaneDom.turnOffButton();
      const turnOffConfirm = visionPaneDom.turnOffConfirmButton();
      const probeResult = visionPaneDom.probeResultText();
      return {
        mounted: true,
        enabled: visionPaneDom.enabled(),
        currentPairText: visionPaneDom.currentPairText(),
        connectionOptions: visionPaneDom.connectionOptions(),
        selectedConnectionId: visionPaneDom.selectedConnectionId(),
        modelValue: visionPaneDom.modelValue(),
        modelHints: visionPaneDom.modelHints(),
        // Both buttons always render once mounted — a `null` reading here
        // would mean the DOM stopped matching this component's own JSX, so
        // this defaults to the "can't act on it" (disabled) reading rather
        // than a permissive one, same posture as `ProfilePaneState.refreshEnabled`.
        saveDisabled: save?.disabled ?? true,
        probeDisabled: probe?.disabled ?? true,
        turnOffDisabled: (turnOff ?? turnOffConfirm)?.disabled ?? null,
        errorText: visionPaneDom.errorText(),
        probeResultText: probeResult?.text ?? null,
        probeResultOk: probeResult?.ok ?? null,
      };
    },

    async visionSelectConnection(connectionId: string): Promise<FacadeResult> {
      if (!visionPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!visionPaneDom.selectConnection(connectionId)) {
        return { ok: false, reason: "option_not_present" };
      }
      const committed = await waitUntil(
        () => visionPaneDom.selectedConnectionId() === connectionId,
        VISION_PANE_COMMIT_DEADLINE_MS,
      );
      return committed ? { ok: true } : { ok: false, reason: "did_not_select" };
    },

    async visionSetModel(modelId: string): Promise<FacadeResult> {
      if (!visionPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      if (!visionPaneDom.setModel(modelId)) {
        return { ok: false, reason: "field_not_present" };
      }
      const committed = await waitUntil(() => visionPaneDom.modelValue() === modelId, VISION_PANE_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: "did_not_commit" };
    },

    async visionSave(): Promise<FacadeResult> {
      if (!visionPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = visionPaneDom.saveButton();
      if (button === null) {
        return { ok: false, reason: "save_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "save_disabled" };
      }
      if (!visionPaneDom.clickSave()) {
        return { ok: false, reason: "save_not_present" };
      }
      // Two-phase, same reasoning as `profilePaneStarted`/
      // `waitForProfilePaneSettled`: the button's own `disabled` goes
      // false -> true -> false across the round trip, so a single "wait until
      // false" poll could resolve on its ALREADY-false starting reading
      // without observing the round trip happen at all. Waiting for the
      // KNOWN-false reading to flip to true first proves the click actually
      // started something.
      const started = await waitUntil(() => visionPaneDom.saveButton()?.disabled === true, VISION_PANE_COMMIT_DEADLINE_MS);
      if (!started) {
        return { ok: false, reason: "did_not_start" };
      }
      const settled = await waitUntil(() => visionPaneDom.saveButton()?.disabled === false, VISION_PANE_APPLY_DEADLINE_MS);
      return settled ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async visionProbe(): Promise<FacadeResult> {
      if (!visionPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = visionPaneDom.probeButton();
      if (button === null) {
        return { ok: false, reason: "probe_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "probe_disabled" };
      }
      if (!visionPaneDom.clickProbe()) {
        return { ok: false, reason: "probe_not_present" };
      }
      // Same two-phase reasoning as `visionSave` above.
      const started = await waitUntil(() => visionPaneDom.probeButton()?.disabled === true, VISION_PANE_COMMIT_DEADLINE_MS);
      if (!started) {
        return { ok: false, reason: "did_not_start" };
      }
      // The one genuine network round trip in this file's whole Vision
      // surface — see `VISION_PANE_PROBE_DEADLINE_MS`'s own doc comment for
      // why this is NOT one of the existing long deadlines.
      const settled = await waitUntil(() => visionPaneDom.probeButton()?.disabled === false, VISION_PANE_PROBE_DEADLINE_MS);
      return settled ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async visionTurnOff(): Promise<FacadeResult> {
      if (!visionPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      // An already-armed gesture (a previous, abandoned call) is confirmed
      // directly rather than re-armed — same posture as `profileRebuild`.
      if (visionPaneDom.turnOffConfirmButton() === null) {
        const turnOff = visionPaneDom.turnOffButton();
        if (turnOff === null) {
          return { ok: false, reason: "turnoff_not_present" };
        }
        if (turnOff.disabled) {
          return { ok: false, reason: "turnoff_disabled" };
        }
        if (!visionPaneDom.clickTurnOff()) {
          return { ok: false, reason: "turnoff_not_present" };
        }
        const armed = await waitUntil(() => visionPaneDom.turnOffConfirmButton() !== null, VISION_PANE_COMMIT_DEADLINE_MS);
        if (!armed) {
          return { ok: false, reason: "did_not_arm" };
        }
      }
      const confirm = visionPaneDom.turnOffConfirmButton();
      if (confirm === null) {
        return { ok: false, reason: "turnoff_not_present" };
      }
      if (confirm.disabled) {
        return { ok: false, reason: "turnoff_disabled" };
      }
      if (!visionPaneDom.clickTurnOffConfirm()) {
        return { ok: false, reason: "turnoff_not_present" };
      }
      // A successful `recognizerSet({recognizer: null})` disables the
      // fallback, which un-mounts BOTH turn-off buttons entirely (VisionPane
      // .tsx's own `fallback.enabled` gate) — a failed one leaves the armed
      // "Really turn off?" button standing (re-enabled, with `errorText` now
      // set), so waiting for it to disappear is an honest settle signal
      // either way.
      const settled = await waitUntil(() => visionPaneDom.turnOffConfirmButton() === null, VISION_PANE_APPLY_DEADLINE_MS);
      return settled ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    settingsLayoutState(): SettingsLayoutState {
      const pane = settingsLayoutDom.paneRect();
      const container = settingsLayoutDom.containerRect();
      return {
        mounted: pane !== null,
        activePane: settingsLayoutDom.activePane(),
        windowInnerWidth: settingsLayoutDom.windowInnerWidth(),
        windowInnerHeight: settingsLayoutDom.windowInnerHeight(),
        container,
        pane: pane === null ? null : { ...pane, scrollable: pane.scrollHeight > pane.clientHeight },
        content: settingsLayoutDom.contentRect(),
        header: settingsLayoutDom.headerRect(),
        // Measured against the CONTAINER's right edge, not the window's: the
        // settings dialog does not span the window, so a window-relative gap
        // would fold the dialog's own right margin into the defect's number
        // and never reach 0 even once the layout is correct.
        scrollbarGap: pane === null || container === null ? null : Math.round((container.right - pane.right) * 100) / 100,
      };
    },

    dockLayoutState(): DockLayoutState {
      const mode = dockDom.panelMode();
      const dockState = dockStore.getState();
      return {
        mounted: mode !== null,
        mode: mode === "column" || mode === "drawer" ? mode : null,
        width: dockDom.panelWidth(),
        conversationWidth: dockDom.conversationWidth(),
        tabs: dockState.tabs.map((tab) => ({
          id: tab.id,
          kind: tab.kind,
          title: tab.title,
          active: tab.id === dockState.activeTabId,
        })),
        split: dockState.splitTabId,
      };
    },

    dockTabClick(id: string): FacadeResult {
      const button = dockDom.tabButton(id);
      if (button === null) {
        return { ok: false, reason: "tab_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "tab_disabled" };
      }
      return dockDom.clickTab(id) ? { ok: true } : { ok: false, reason: "tab_not_present" };
    },

    dockTabClose(id: string): FacadeResult {
      // The close affordance has no disabled state — presence is the only gate.
      return dockDom.clickTabClose(id) ? { ok: true } : { ok: false, reason: "tab_not_present" };
    },

    dockTabSplit(id: string): FacadeResult {
      // The ⫿ driver: a REAL click on the tab's own split affordance, same
      // posture as dockTabClick/Close. Cross-review D6: the click can be
      // refused (store `splitRight` no-ops when the window is too narrow or
      // the tab is not splittable) — report that honestly instead of ok:true,
      // comparing the pinned tab before/after the click.
      const before = dockStore.getState().splitTabId;
      if (!dockDom.clickTabSplit(id)) {
        return { ok: false, reason: "tab_not_present" };
      }
      return dockStore.getState().splitTabId !== before ? { ok: true } : { ok: false, reason: "split_refused" };
    },

    slashMenuState(tabId: string): SlashMenuState | FacadeErr {
      // Same structural refusal as modelPillState/ctxPopoverState (design §7
      // W4): the composer only ever lives inside the active tab's mounted
      // ActiveTabBody.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const textarea = composerSlashDom.textarea();
      const draft = textarea?.value ?? "";
      const caret = textarea?.selectionStart ?? draft.length;
      // Same pure fn Composer.tsx itself calls every render (design §7) — a
      // fresh recompute over the identical (text, caret) pair cannot drift
      // from what the component derives.
      const query = slashQueryAt(draft, caret)?.query ?? "";
      if (!composerSlashDom.menuMounted()) {
        // A valid reading, not an error (ModelPillState/CtxPopoverState
        // precedent): no trigger active, or the menu is closed/dismissed/
        // zero-matched.
        return { ok: true, open: false, query, selectedIndex: 0, draft, items: [] };
      }
      const rows = [...composerSlashDom.rows()].sort((a, b) => a.index - b.index);
      return {
        ok: true,
        open: true,
        query,
        selectedIndex: rows.find((row) => row.selected)?.index ?? 0,
        draft,
        items: rows.map((row) => ({
          name: row.name,
          section: row.section,
          sourceLabel: row.sourceLabel ?? undefined,
          disabled: row.disabled,
          highlighted: row.highlighted,
        })),
      };
    },

    composerType(tabId: string, text: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const textarea = composerSlashDom.textarea();
      if (!textarea) {
        return { ok: false, reason: "not_present" };
      }
      // Same native-setter + real-event discipline as `setNativeTextAreaValue`
      // above (design §7: "must go through React, NOT a bare .value=") — the
      // caret is explicitly placed at the end BEFORE dispatch, so Composer's
      // own onChange->syncCaret reads the post-keystroke caret position
      // synchronously within the same dispatch, exactly like a real typed run.
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) {
        setter.call(textarea, text);
      } else {
        textarea.value = text;
      }
      textarea.setSelectionRange(text.length, text.length);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    },

    composerKey(tabId: string, key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab" | "Escape"): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      if (!registry.getStore(tabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      const textarea = composerSlashDom.textarea();
      if (!textarea) {
        return { ok: false, reason: "not_present" };
      }
      // A real dispatched KeyboardEvent (design §7), so Composer's own
      // onKeyDown handler runs exactly as it would for a real keystroke.
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      return { ok: true };
    },

    composerQueueState(tabId: string): ComposerQueueState | FacadeErr {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      const state = store.getState();
      const textarea = composerSlashDom.textarea();
      return {
        ok: true,
        running: isSessionBusy(state.turn.status),
        connection: state.connection,
        inputEnabled: textarea === null ? null : !textarea.disabled,
        placeholder: textarea?.placeholder ?? null,
        draft: textarea?.value ?? "",
        enqueueWouldFire: shouldEnqueue(state.turn.status, state.queueInFlight, state.childSurface),
        queueLength: state.promptQueue.length,
        paused: state.queuePaused,
        draining: state.queueInFlight !== null,
      };
    },

    shortcutsPaneState(): ShortcutsPaneState {
      if (!shortcutsPaneDom.mounted()) {
        // A valid reading, not an error (ProfilePaneState precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return blankShortcutsPaneState();
      }
      const chipText = shortcutsPaneDom.recordingChipText();
      return {
        mounted: true,
        query: shortcutsPaneDom.query(),
        rows: shortcutsPaneDom.rows(),
        // "Press shortcut…" is the neutral (no-refusal-yet) chip text
        // (`RecordingChip`'s own default) — everything else IS a refusal.
        errorText: chipText !== null && chipText !== "Press shortcut…" ? chipText : null,
      };
    },

    async shortcutsStartRecord(action: string, slotIndex?: number): Promise<FacadeResult> {
      if (!shortcutsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const row = shortcutsPaneDom.rows().find((r) => r.action === action);
      if (!row) {
        return { ok: false, reason: "row_not_found" };
      }
      if (!row.editable) {
        return { ok: false, reason: "not_editable" };
      }
      const targetSlot = slotIndex ?? row.bindings.length;
      // A real click on the pencil (re-record an existing slot) or the "+
      // Add" button (append) — the SAME two entry points
      // `KeyboardShortcutsPane.tsx`'s own `startRecording` call sites use.
      const clicked =
        targetSlot >= row.bindings.length ? shortcutsPaneDom.clickAdd(action) : shortcutsPaneDom.clickEditSlot(action, targetSlot);
      if (!clicked) {
        return { ok: false, reason: "control_not_present" };
      }
      // Local `useState` flip (design §4 W4), no IPC round-trip — same
      // commit-race guard as modelPillPick, just a shorter deadline.
      const started = await waitUntil(
        () => shortcutsPaneDom.rows().find((r) => r.action === action)?.recording === true,
        SHORTCUTS_PANE_COMMIT_DEADLINE_MS,
      );
      return started ? { ok: true } : { ok: false, reason: "did_not_start" };
    },

    shortcutsPressChord(chord: { key: string; mod: boolean; shift?: boolean }): FacadeResult {
      const platform = window.anycode?.platform ?? "darwin";
      // `key` is dispatched VERBATIM (design §4 W4) — a real KeyboardEvent's
      // `.key` for a bare letter is exactly that lowercase character (e.g.
      // "d"), while special keys carry their own capitalized name (e.g.
      // "Escape", matched by the pane's OWN cancel branch via an exact
      // `event.key === "Escape"` check); forcing a case transform here would
      // silently break that path. `matchKeymap`/`classifyRecordedStroke`
      // already lowercase internally before comparing, so a caller-supplied
      // lowercase letter needs no help from this driver.
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: chord.key,
          code: chord.key.length === 1 ? `Key${chord.key.toUpperCase()}` : chord.key,
          metaKey: platform === "darwin" && chord.mod,
          ctrlKey: platform !== "darwin" && chord.mod,
          shiftKey: chord.shift ?? false,
          altKey: false,
          bubbles: true,
          cancelable: true,
        }),
      );
      return { ok: true };
    },

    async shortcutsRemoveBinding(action: string, slotIndex: number): Promise<FacadeResult> {
      if (!shortcutsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const before = shortcutsPaneDom.rows().find((r) => r.action === action);
      if (!before) {
        return { ok: false, reason: "row_not_found" };
      }
      // A real click on the badge's "×" (design §4 W4) — not a synthetic
      // store poke, since the removal round-trips through the real
      // `store.setPatch` the component itself calls.
      if (!shortcutsPaneDom.clickRemoveSlot(action, slotIndex)) {
        return { ok: false, reason: "control_not_present" };
      }
      const beforeCount = before.bindings.length;
      const removed = await waitUntil(() => {
        const now = shortcutsPaneDom.rows().find((r) => r.action === action);
        return now !== undefined && now.bindings.length === beforeCount - 1;
      }, SHORTCUTS_PANE_APPLY_DEADLINE_MS);
      return removed ? { ok: true } : { ok: false, reason: "did_not_remove" };
    },

    async shortcutsReset(action: string): Promise<FacadeResult> {
      if (!shortcutsPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const row = shortcutsPaneDom.rows().find((r) => r.action === action);
      if (!row) {
        return { ok: false, reason: "row_not_found" };
      }
      if (!row.overridden) {
        return { ok: false, reason: "not_overridden" };
      }
      // A real click on the row's Reset button (design §4 W4) — not a
      // synthetic store poke, since it round-trips through the real
      // `store.setPatch` the component itself calls.
      if (!shortcutsPaneDom.clickReset(action)) {
        return { ok: false, reason: "control_not_present" };
      }
      const reset = await waitUntil(
        () => shortcutsPaneDom.rows().find((r) => r.action === action)?.overridden === false,
        SHORTCUTS_PANE_APPLY_DEADLINE_MS,
      );
      return reset ? { ok: true } : { ok: false, reason: "did_not_reset" };
    },

    lspPanelState(tabId: string): LspPanelState | FacadeErr {
      // Same structural refusal as todoPanelState/modelPillState (design §3
      // W3): LspPanel only ever renders for the active tab.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const panel = lspPanelDom.panel();
      if (panel === null) {
        // A valid reading, not an error (design §3 W3): the panel isn't
        // toggled open for this tab.
        return { ok: true, open: false, counts: null, servers: [] };
      }
      return { ok: true, open: true, ...panel };
    },

    lspPanelToggle(tabId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      // A real click on the SessionHeader toggle button (design §3 W3) — not
      // a synthetic store poke, matching the panel's own toggleLspPanel path.
      lspPanelDom.toggle();
      return { ok: true };
    },

    hooksPanelState(tabId: string): HooksPanelState | FacadeErr {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const panel = hooksPanelDom.panel();
      if (panel === null) {
        return { ok: true, open: false, configError: null, groups: [] };
      }
      return { ok: true, open: true, ...panel };
    },

    hooksPanelToggle(tabId: string): FacadeResult {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      hooksPanelDom.toggle();
      return { ok: true };
    },

    async checkpointPanelState(tabId: string): Promise<CheckpointPanelState | FacadeErr> {
      // Same structural refusal as lspPanelState/hooksPanelState (design §1
      // W3): the checkpoint list is only readable for the active tab.
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      // the TimelinePanel DOM panel is gone — request a fresh
      // list directly (the SAME checkpoint_list_request the rail's refresh
      // effect sends, over the tab's real send port) and wait for the
      // store's `checkpoints` array to be REPLACED. The store replaces the
      // array wholesale on every checkpoint_list (store.ts), so a new array
      // identity arrives even when the content is unchanged — no
      // content-compare needed, and no panel to click.
      const before = store.getState().checkpoints;
      registry.sendToTab(tabId, { type: "checkpoint_list_request" });
      await waitUntil(() => store.getState().checkpoints !== before, CHECKPOINT_PANEL_LOAD_DEADLINE_MS);
      // Same newest-first order the panel's rows (and rewind-ui-smoke's
      // label matching) have always seen; same human reason text and the
      // same formatAge the old rows rendered, so the wire contract is
      // byte-identical.
      const now = Date.now();
      const items: CheckpointTimelineRow[] = sortCheckpointsNewestFirst(store.getState().checkpoints).map((checkpoint) => ({
        id: checkpoint.id,
        label: checkpoint.label,
        reason: formatCheckpointReason(checkpoint.reason),
        age: formatAge(checkpoint.createdAt, now),
      }));
      return { ok: true, visible: true, items };
    },

    rewindState(tabId: string): RewindStateResult | FacadeErr {
      return readRewindState(registry, tabsStore, dom, transcriptBlockDom, tabId);
    },

    async checkpointRewind(
      tabId: string,
      args: { checkpointId?: string; index?: number; scope: RewindScopeWire },
    ): Promise<CheckpointRewindResult | FacadeErr> {
      if (tabsStore.getState().activeTabId !== tabId) {
        return { ok: false, reason: "tab_not_active" };
      }
      const store = registry.getStore(tabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      let checkpointId = args.checkpointId;
      if (checkpointId === undefined) {
        if (args.index === undefined) {
          return { ok: false, reason: "checkpoint_not_specified" };
        }
        // Same newest-first order the removed timeline panel's rows (and
        // rewind-ui-smoke's label matching) have always seen (design §7 — a
        // TIMELINE, not wire/creation order).
        const ordered = sortCheckpointsNewestFirst(store.getState().checkpoints);
        const target = ordered[args.index];
        if (!target) {
          return { ok: false, reason: "checkpoint_not_found" };
        }
        checkpointId = target.id;
      }
      // W3-FIX (codex #1): correlate the settled reply against THIS call's own
      // requestId, not "any change to the slot" — a busy/disabled rewind still
      // fires a rewind_result (design §1: "a non-silent refusal"), and two
      // concurrent rewinds must not satisfy each other's wait.
      const requestId = crypto.randomUUID();
      // The SAME wire message the tick rail's rewind confirm sends (
      // 4742; formerly TimelinePanel.confirmRewind) — built inline rather
      // than via buildRewindRequest since that hardcodes v1's `scope:
      // "both"`, while this driver must exercise every scope.
      const message: UiToHostMessage = { type: "rewind_request", requestId, checkpointId, scope: args.scope };
      registry.sendToTab(tabId, message);
      const settled = await waitUntil(() => store.getState().lastRewindResult?.requestId === requestId, REWIND_SETTLE_DEADLINE_MS);
      if (!settled) {
        return { ok: false, reason: "rewind result timeout" };
      }
      const state = readRewindState(registry, tabsStore, dom, transcriptBlockDom, tabId);
      if (!state.ok) {
        return state;
      }
      // The just-matched result IS `state.lastResult` (readRewindState reads
      // the same live store field this predicate just confirmed carries our
      // requestId) — surface its real ok/reason at the top level too (codex
      // #1's literal ask), not the structural probe-succeeded `ok:true` above.
      const hostResult = store.getState().lastRewindResult;
      return { ok: hostResult?.ok ?? false, reason: hostResult?.reason ?? null, lastResult: state.lastResult, transcriptBlockCount: state.transcriptBlockCount };
    },

    settingsProviderPaneState(): ProviderPaneState {
      const mounted = providerPaneDom.gridMounted();
      const d = providerPaneDom.drawer();
      const drawer: ProviderDrawerView = d
        ? { open: true, ...d }
        : {
            open: false,
            embedded: false,
            stage: null,
            providerId: null,
            templateLocked: false,
            label: null,
            model: null,
            transport: null,
            transportOptions: [],
            baseUrlVisible: false,
            baseUrl: null,
            maxOutputTokens: null,
            maxOutputTokensPresets: [],
            authKind: null,
            apiKeyEntered: false,
            credentialStatusText: null,
            oauthPending: false,
            primaryButtonLabel: null,
            primaryButtonEnabled: false,
            saveKeyEnabled: false,
            clearKeyEnabled: false,
          };
      return {
        mounted,
        envOverrideVisible: mounted ? providerPaneDom.envOverrideVisible() : false,
        rows: mounted ? providerPaneDom.rows() : [],
        drawer,
      };
    },

    async settingsProviderAddOpen(): Promise<FacadeResult> {
      if (!providerPaneDom.gridMounted()) {
        return { ok: false, reason: "grid_not_mounted" };
      }
      if (providerPaneDom.drawer() !== null) {
        return { ok: true };
      }
      if (!providerPaneDom.clickAddTile()) {
        return { ok: false, reason: "add_tile_not_present" };
      }
      const opened = await waitUntil(() => providerPaneDom.drawer() !== null, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return opened ? { ok: true } : { ok: false, reason: "did_not_open" };
    },

    async settingsProviderTileClick({ connectionId }: { connectionId: string }): Promise<FacadeResult> {
      if (!providerPaneDom.gridMounted()) {
        return { ok: false, reason: "grid_not_mounted" };
      }
      const row = providerPaneDom.rows().find((r) => r.connectionId === connectionId);
      if (!row) {
        return { ok: false, reason: "connection_not_found" };
      }
      // Mirrors ProviderSettings.tsx's own onSelect guard: clicking the
      // already-default tile is a no-op, not a redundant round-trip.
      if (row.selected) {
        return { ok: true };
      }
      if (!providerPaneDom.clickTileSelect(connectionId)) {
        return { ok: false, reason: "tile_not_present" };
      }
      const before = settingsStore.getState().snapshot;
      const changed = await waitUntil(() => settingsStore.getState().snapshot !== before, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return changed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async settingsProviderMenuAction({
      connectionId,
      action,
    }: {
      connectionId: string;
      action: ProviderMenuAction;
    }): Promise<FacadeResult> {
      if (!providerPaneDom.gridMounted()) {
        return { ok: false, reason: "grid_not_mounted" };
      }
      const row = providerPaneDom.rows().find((r) => r.connectionId === connectionId);
      if (!row) {
        return { ok: false, reason: "connection_not_found" };
      }
      if (!row.menuOpen) {
        if (!providerPaneDom.clickMenuTrigger(connectionId)) {
          return { ok: false, reason: "menu_trigger_not_present" };
        }
        const opened = await waitUntil(
          () => providerPaneDom.rows().find((r) => r.connectionId === connectionId)?.menuOpen === true,
          PROVIDER_PANE_COMMIT_DEADLINE_MS,
        );
        if (!opened) {
          return { ok: false, reason: "menu_did_not_open" };
        }
      }
      // ConnectionTile.tsx's own fixed render order (its own doc comment) —
      // stable regardless of the Replace-key item's auth-kind-dependent text.
      const itemIndex = { edit: 0, replace_key: 1, check: 2, delete: 3 }[action];
      if (!providerPaneDom.clickMenuItem(connectionId, itemIndex)) {
        return { ok: false, reason: "menu_item_not_present" };
      }
      if (action === "delete") {
        // The click above only switches the popover to its inline
        // delete-confirm sub-view (ConnectionTile.tsx) — the actual delete
        // is that sub-view's OWN "Delete" button, a distinct node.
        const confirming = await waitUntil(
          () => providerPaneDom.rows().find((r) => r.connectionId === connectionId)?.confirmingDelete === true,
          PROVIDER_PANE_COMMIT_DEADLINE_MS,
        );
        if (!confirming) {
          return { ok: false, reason: "confirm_did_not_open" };
        }
        const before = settingsStore.getState().snapshot;
        if (!providerPaneDom.clickConfirmDelete(connectionId)) {
          return { ok: false, reason: "confirm_delete_not_present" };
        }
        const changed = await waitUntil(() => settingsStore.getState().snapshot !== before, PROVIDER_PANE_COMMIT_DEADLINE_MS);
        return changed ? { ok: true } : { ok: false, reason: "did_not_settle" };
      }
      // edit/replace_key(api_key) open the drawer (local component state);
      // replace_key(oauth)/check round-trip through main and land a fresh
      // settings snapshot instead — wait for whichever this action actually
      // does rather than assuming one shape.
      const before = settingsStore.getState().snapshot;
      const settled = await waitUntil(
        () => providerPaneDom.drawer() !== null || settingsStore.getState().snapshot !== before,
        PROVIDER_PANE_COMMIT_DEADLINE_MS,
      );
      return settled ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async settingsProviderDrawerSet(args: {
      providerId?: string;
      label?: string;
      model?: string;
      transport?: string;
      baseUrl?: string;
      maxOutputTokens?: string;
      maxOutputTokensPreset?: string;
      apiKey?: string;
    }): Promise<FacadeResult> {
      if (providerPaneDom.drawer() === null) {
        return { ok: false, reason: "drawer_not_open" };
      }
      if (args.providerId !== undefined && !providerPaneDom.setDrawerProvider(args.providerId)) {
        return { ok: false, reason: "provider_unavailable" };
      }
      if (args.label !== undefined && !providerPaneDom.setDrawerLabel(args.label)) {
        return { ok: false, reason: "label_unavailable" };
      }
      if (args.model !== undefined && !providerPaneDom.setDrawerModel(args.model)) {
        const id = args.model;
        if (!providerPaneDom.openDrawerModels?.()) return { ok: false, reason: "model_unavailable" };
        if (!await waitUntil(() => !!providerPaneDom.chooseDrawerModel?.(id), 500)) {
          if (!providerPaneDom.addDrawerModel?.(id)) return { ok: false, reason: "model_unavailable" };
          if (!await waitUntil(() => !!providerPaneDom.commitDrawerManualModel?.(), 1000)) return { ok: false, reason: "model_unavailable" };
          if (!await waitUntil(() => !!providerPaneDom.chooseDrawerModel?.(id), 1000)) return { ok: false, reason: "model_unavailable" };
        }
        if (!await waitUntil(() => !!providerPaneDom.finishDrawerModels?.(), PROVIDER_PANE_COMMIT_DEADLINE_MS)) return { ok: false, reason: "model_unavailable" };
      }
      if (args.transport !== undefined && !providerPaneDom.setDrawerTransport(args.transport)) {
        return { ok: false, reason: "transport_unavailable" };
      }
      if (args.baseUrl !== undefined && !providerPaneDom.setDrawerBaseUrl(args.baseUrl)) {
        return { ok: false, reason: "base_url_unavailable" };
      }
      if (args.maxOutputTokens !== undefined && !providerPaneDom.setDrawerMaxOutputTokens(args.maxOutputTokens)) {
        return { ok: false, reason: "max_output_tokens_unavailable" };
      }
      // Applied AFTER the typed value on purpose: a driver that sends both is
      // exercising "type something, then click a chip over it", which is the
      // order a human produces and the only one where the chip's write is
      // observable.
      if (
        args.maxOutputTokensPreset !== undefined &&
        !providerPaneDom.clickDrawerMaxOutputPreset(args.maxOutputTokensPreset)
      ) {
        return { ok: false, reason: "max_output_tokens_preset_unavailable" };
      }
      if (args.apiKey !== undefined && !providerPaneDom.setDrawerApiKey(args.apiKey)) {
        return { ok: false, reason: "api_key_unavailable" };
      }
      return { ok: true };
    },

    async settingsProviderDrawerSubmit(): Promise<FacadeResult> {
      const d = providerPaneDom.drawer();
      if (d === null) {
        return { ok: false, reason: "drawer_not_open" };
      }
      if (!d.primaryButtonEnabled) {
        return { ok: false, reason: "submit_disabled" };
      }
      const before = settingsStore.getState().snapshot;
      if (!providerPaneDom.clickDrawerPrimary()) {
        return { ok: false, reason: "button_not_present" };
      }
      const changed = await waitUntil(() => settingsStore.getState().snapshot !== before, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return changed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async settingsProviderDrawerSaveKey(): Promise<FacadeResult> {
      const d = providerPaneDom.drawer();
      if (d === null) {
        return { ok: false, reason: "drawer_not_open" };
      }
      if (d.oauthSignInUnavailable) return { ok: false, reason: "oauth_sign_in_unavailable" };
      if (!d.saveKeyEnabled) {
        return { ok: false, reason: "save_key_disabled" };
      }
      const before = settingsStore.getState().snapshot;
      if (!providerPaneDom.clickDrawerSaveKey()) {
        return { ok: false, reason: "button_not_present" };
      }
      const changed = await waitUntil(() => settingsStore.getState().snapshot !== before, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return changed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async settingsProviderDrawerClearKey(): Promise<FacadeResult> {
      const d = providerPaneDom.drawer();
      if (d === null) {
        return { ok: false, reason: "drawer_not_open" };
      }
      if (!d.clearKeyEnabled) {
        return { ok: false, reason: "clear_key_disabled" };
      }
      const before = settingsStore.getState().snapshot;
      if (!providerPaneDom.clickDrawerClearKey()) {
        return { ok: false, reason: "button_not_present" };
      }
      const changed = await waitUntil(() => settingsStore.getState().snapshot !== before, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return changed ? { ok: true } : { ok: false, reason: "did_not_settle" };
    },

    async settingsProviderDrawerClose(): Promise<FacadeResult> {
      const d = providerPaneDom.drawer();
      if (d === null) {
        return { ok: true };
      }
      if (d.embedded) {
        // The WelcomeScreen first-run embed has no dialog chrome to close
        // (design §"Separate first-run empty state" — App's own readiness
        // gate is what unmounts it, not a user close action).
        return { ok: false, reason: "no_close_affordance" };
      }
      if (!providerPaneDom.clickDrawerClose()) {
        return { ok: false, reason: "close_control_not_present" };
      }
      const closed = await waitUntil(() => providerPaneDom.drawer() === null, PROVIDER_PANE_COMMIT_DEADLINE_MS);
      return closed ? { ok: true } : { ok: false, reason: "did_not_close" };
    },

    focusState(): FocusState {
      const el = document.activeElement;
      if (!(el instanceof HTMLElement) || el === document.body) {
        return { present: false, tagName: null, role: null, ariaLabel: null, className: null, disabled: false };
      }
      const disabled = "disabled" in el && typeof (el as HTMLButtonElement).disabled === "boolean" ? (el as HTMLButtonElement).disabled : false;
      return {
        present: true,
        tagName: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        ariaLabel: el.getAttribute("aria-label"),
        className: el.className || null,
        disabled,
      };
    },

    codexPaneState(): CodexPaneState {
      if (!codexPaneDom.mounted()) {
        // A valid reading, not an error (McpPaneState precedent): the
        // Settings dialog is closed, or a different pane is currently active.
        return { mounted: false, binary: null, rows: [], notices: [] };
      }
      return {
        mounted: true,
        binary: codexPaneDom.binary(),
        rows: codexPaneDom.rows(),
        notices: codexPaneDom.notices(),
        trust: codexPaneDom.trust() ?? undefined,
      };
    },

    codexPaneInstall(): FacadeResult {
      if (!codexPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = codexPaneDom.installButton();
      if (button === null) {
        // No Install/Update primary rendered — the binary is already usable
        // (or no manifest facts arrived yet); an honest structural refusal,
        // never a blind click somewhere else.
        return { ok: false, reason: "button_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "button_disabled" };
      }
      // Fire-and-return (shortcutsPressChord posture): a real install is a
      // long download + doctor pass — the caller polls codexPaneState.
      codexPaneDom.clickInstall();
      return { ok: true };
    },

    codexPaneRecheckAll(): FacadeResult {
      if (!codexPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = codexPaneDom.actionButton("Recheck all");
      if (button === null) {
        return { ok: false, reason: "button_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "button_disabled" };
      }
      // Fire-and-return: refreshAll diagnoses every profile SEQUENTIALLY
      // (cut §4.3) — the caller polls the rows' "Checking…" state instead.
      codexPaneDom.clickAction("Recheck all");
      return { ok: true };
    },

    codexPaneRefreshManifest(): FacadeResult {
      if (!codexPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = codexPaneDom.actionButton("Refresh manifest");
      if (button === null) {
        return { ok: false, reason: "button_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "button_disabled" };
      }
      codexPaneDom.clickAction("Refresh manifest");
      return { ok: true };
    },

    codexPaneTrustOpen(): FacadeResult {
      if (!codexPaneDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const button = codexPaneDom.actionButton("Trust this binary…");
      if (button === null) {
        return { ok: false, reason: "button_not_present" };
      }
      if (button.disabled) {
        return { ok: false, reason: "button_disabled" };
      }
      // Fire-and-return: opens the dialog — the caller polls
      // binaryTrustDialogState for its open/visible/path/reason.
      codexPaneDom.clickAction("Trust this binary…");
      return { ok: true };
    },

    binaryTrustDialogState(): BinaryTrustDialogState {
      return binaryTrustDialogDom.state();
    },

    binaryTrustDialogResolve(accept: boolean): FacadeResult {
      const state = binaryTrustDialogDom.state();
      if (!state.open) {
        return { ok: false, reason: "dialog_not_open" };
      }
      // Fire-and-return (shortcutsPressChord posture): Accept triggers a
      // grant IPC round-trip + a recheck — the caller polls codexPaneState
      // for the card to resolve. Decline writes nothing.
      const clicked = accept ? binaryTrustDialogDom.clickAccept() : binaryTrustDialogDom.clickDecline();
      if (!clicked) {
        return { ok: false, reason: "button_not_present" };
      }
      return { ok: true };
    },

    trustedBinariesState(): TrustedBinariesState {
      if (!trustedBinariesSectionDom.mounted()) {
        // A valid reading, not an error (CodexPaneState precedent): the
        // Permissions pane isn't the currently-active pane, or Settings is
        // closed — the caller must open `/settings/pane`=permissions first.
        return { rows: [] };
      }
      return { rows: trustedBinariesSectionDom.rows() };
    },

    trustedBinaryRevoke(path: string): FacadeResult {
      if (!trustedBinariesSectionDom.mounted()) {
        return { ok: false, reason: "pane_not_mounted" };
      }
      const clicked = trustedBinariesSectionDom.clickRevoke(path);
      if (!clicked) {
        return { ok: false, reason: "button_not_present" };
      }
      return { ok: true };
    },

    codexProfileChipState(): CodexProfileChipState {
      const { draft, draftActive } = tabsStore.getState();
      const mounted = codexProfileChipDom.mounted();
      const menuOpen = mounted && codexProfileChipDom.menuOpen();
      return {
        ok: true,
        chipVisible: mounted,
        label: mounted ? codexProfileChipDom.label() : null,
        menuOpen,
        // Only populated while the popover is open (CtxPopoverState
        // precedent): the rows are read off the RENDERED popover, and a
        // closed popover renders none.
        options: menuOpen ? codexProfileChipDom.options() : [],
        addAccountLast: menuOpen ? codexProfileChipDom.addAccountLast() : false,
        draftActive,
        draftCodexProfileId: draft?.codexProfileId ?? null,
      };
    },

    async codexProfileChipOpen(open: boolean): Promise<FacadeResult> {
      if (!codexProfileChipDom.mounted()) {
        return { ok: false, reason: "not_present" };
      }
      if (codexProfileChipDom.menuOpen() === open) {
        return { ok: true };
      }
      // A real click on the chip button (StartScreen.tsx's own toggle) — the
      // popover's open state is local component useState, no store action
      // exists (same posture as modelPillPick's clickChip).
      codexProfileChipDom.clickChip();
      const committed = await waitUntil(() => codexProfileChipDom.menuOpen() === open, CODEX_CHIP_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: open ? "did_not_open" : "did_not_close" };
    },

    async codexProfileChipPick(index: number): Promise<FacadeResult> {
      if (!codexProfileChipDom.mounted()) {
        return { ok: false, reason: "not_present" };
      }
      if (!codexProfileChipDom.menuOpen()) {
        codexProfileChipDom.clickChip();
        if (!(await waitUntil(() => codexProfileChipDom.menuOpen(), CODEX_CHIP_COMMIT_DEADLINE_MS))) {
          return { ok: false, reason: "did_not_open" };
        }
      }
      // A disabled row's click is FIRED, not pre-refused: the click no-ops
      // (browser semantics for a disabled button), so the caller observes the
      // PRODUCT's own signed_out lockout — draft unchanged, popover still
      // open — instead of this facade's guard standing in for it.
      if (!codexProfileChipDom.clickOptionAt(index)) {
        return { ok: false, reason: "unknown_option" };
      }
      return { ok: true };
    },

    async codexImportState(): Promise<CodexImportState> {
      const paneMounted = codexPaneDom.mounted();
      if (!codexImportDom.open()) {
        // A valid reading, not an error (McpPaneState precedent): the dialog
        // simply isn't open.
        return {
          paneMounted,
          open: false,
          profileId: null,
          profileOptions: [],
          listLoading: false,
          listEmptyText: null,
          rollouts: [],
          rolloutsFor: null,
          previewLoading: false,
          previewFor: null,
          statsLines: [],
          notices: [],
          modelValue: null,
          modelOptions: [],
          importDisabled: true,
          importing: false,
        };
      }
      // Atomic synchronous DOM snapshot (W4-F0e finding H1): EVERY DOM fact —
      // the raw row facts, both provenance stamps, all scalars — is captured
      // in one uninterruptible synchronous block BEFORE the first await, so a
      // React commit landing during the digest await can never tear the
      // payload (rows of profile A stamped with profile B). The digest runs
      // afterwards over this snapshot (row facts are materialized at read
      // time and never re-read), and the payload is assembled from the
      // snapshot ONLY — zero DOM reads after the first await.
      const listLoading = codexImportDom.listLoadingVisible();
      const listText = codexImportDom.listEmptyText();
      const importButton = codexImportDom.importButton();
      const profileValue = codexImportDom.profileValue();
      const profileOptions = codexImportDom.profileOptions();
      const rows = codexImportDom.rollouts();
      const rolloutsFor = codexImportDom.rolloutsFor();
      const previewLoading = codexImportDom.previewLoadingVisible();
      const previewFor = codexImportDom.previewFor();
      const statsLines = codexImportDom.statsLines();
      const notices = codexImportDom.notices();
      const modelValue = codexImportDom.modelValue();
      const modelOptions = codexImportDom.modelOptions();
      // Custody redaction (W4-F0c finding A): the raw DOM facts never reach
      // this shape — cwd/preview cross as presence/length/digest only.
      const rollouts = await Promise.all(rows.map((row) => redactRolloutRow(row)));
      return {
        paneMounted,
        open: true,
        // "" is the disabled "Choose a profile…" placeholder — reported as
        // null, never as a pickable id.
        profileId: profileValue === "" ? null : profileValue,
        profileOptions,
        listLoading,
        listEmptyText: listLoading ? null : listText,
        rollouts,
        rolloutsFor,
        previewLoading,
        previewFor,
        statsLines,
        notices,
        modelValue,
        modelOptions,
        // Byte-parity with the rendered button's own `disabled` — the
        // committed result of the component's importDisabled() predicate.
        importDisabled: importButton?.disabled ?? true,
        importing: importButton?.label === "Importing…",
      };
    },

    async codexImportOpen(open: boolean): Promise<FacadeResult> {
      if (open) {
        if (codexImportDom.open()) {
          return { ok: true };
        }
        if (!codexPaneDom.mounted()) {
          return { ok: false, reason: "pane_not_mounted" };
        }
        // The pane's own "Import a Codex session…" button (CodexEnginePane
        // .tsx) — the dialog's only product entry point.
        if (!codexPaneDom.clickImportSession()) {
          return { ok: false, reason: "button_not_present" };
        }
        const opened = await waitUntil(() => codexImportDom.open(), CODEX_IMPORT_COMMIT_DEADLINE_MS);
        return opened ? { ok: true } : { ok: false, reason: "did_not_open" };
      }
      if (!codexImportDom.open()) {
        return { ok: true };
      }
      if (!codexImportDom.clickClose()) {
        return { ok: false, reason: "button_not_present" };
      }
      const closed = await waitUntil(() => !codexImportDom.open(), CODEX_IMPORT_COMMIT_DEADLINE_MS);
      return closed ? { ok: true } : { ok: false, reason: "did_not_close" };
    },

    async codexImportSetProfile(profileId: string): Promise<FacadeResult> {
      if (!codexImportDom.open()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      if (!codexImportDom.setProfile(profileId)) {
        return { ok: false, reason: "unknown_profile" };
      }
      // Identity-gated settle (W4-F0c finding B): the list must be settled
      // AND its provenance stamp must name THIS profile. Identity is strictly
      // stronger than the timing guard it replaces — the previous profile's
      // still-rendered rows (the passive-effect window) and a late-landing
      // reply to the OLD profile are both settled DOM, but both carry the OLD
      // stamp, so neither can satisfy this poll.
      const settled = await waitUntil(
        () => codexImportDom.listSettled() && codexImportDom.rolloutsFor() === profileId,
        CODEX_IMPORT_LIST_DEADLINE_MS,
      );
      return settled ? { ok: true } : { ok: false, reason: "list_timeout" };
    },

    async codexImportSelectRollout(index: number): Promise<FacadeResult> {
      if (!codexImportDom.open()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      // List-staleness guard (W4-F0e finding H3): the rendered rows must be
      // stamped with the profile the select CURRENTLY names before any row
      // is captured or clicked. `fileName` is RELATIVE to a profile's
      // sessions dir, so two profiles can legally render the SAME fileName —
      // in the stale window after a profile switch the OLD profile's settled
      // preview (same name) would otherwise satisfy the identity settle
      // below. A loading list (no stamp) or a foreign stamp refuses
      // fail-closed, with a reason distinct from unknown_rollout.
      const currentProfile = codexImportDom.profileValue();
      const rowsStampedFor = codexImportDom.rolloutsFor();
      if (rowsStampedFor === null || rowsStampedFor !== (currentProfile === "" ? null : currentProfile)) {
        return { ok: false, reason: "list_stale" };
      }
      // The clicked row's identity is captured BEFORE the click (W4-F0c
      // finding B): rows carry their machine-generated `data-file-name`, and
      // the settle below waits for the preview stamped with EXACTLY this
      // file — not for "some preview settled", which a stale reply to the
      // previously-selected row satisfies.
      const fileName = codexImportDom.rollouts()[index]?.fileName ?? null;
      // A real click on the row's own radio input — the exact node
      // selectRollout's onChange listens on (same clickItemAt discipline as
      // modelPillPick). A missing row OR a row without its identity stamp
      // refuses fail-closed.
      if (fileName === null || !codexImportDom.clickRolloutAt(index)) {
        return { ok: false, reason: "unknown_rollout" };
      }
      const settled = await waitUntil(
        () => codexImportDom.previewSettled() && codexImportDom.previewFor() === fileName,
        CODEX_IMPORT_LIST_DEADLINE_MS,
      );
      return settled ? { ok: true } : { ok: false, reason: "preview_timeout" };
    },

    async codexImportSetModel(model: string): Promise<FacadeResult> {
      if (!codexImportDom.open()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      if (!codexImportDom.setModel(model)) {
        // Absent select (preview not loaded) or a value outside the rendered
        // options — one refusal for both, the GET's modelOptions disambiguates.
        return { ok: false, reason: "unknown_model" };
      }
      const committed = await waitUntil(() => codexImportDom.modelValue() === model, CODEX_IMPORT_COMMIT_DEADLINE_MS);
      return committed ? { ok: true } : { ok: false, reason: "did_not_set" };
    },

    async codexImportApply(): Promise<FacadeResult> {
      if (!codexImportDom.open()) {
        return { ok: false, reason: "dialog_not_open" };
      }
      const before = codexImportDom.notices().join("|");
      // A real click on "Import & open" — a disabled button (importDisabled's
      // committed render) refuses here rather than firing a no-op.
      if (!codexImportDom.clickImport()) {
        return { ok: false, reason: "import_disabled" };
      }
      // Success closes the dialog (onClose after the resume-path tab opens);
      // a refusal keeps it open and renders a fresh notice — settle on
      // whichever lands first, and report the refusal honestly (the caller
      // reads the rendered copy via codexImportState().notices).
      const settled = await waitUntil(
        () => !codexImportDom.open() || codexImportDom.notices().join("|") !== before,
        CODEX_IMPORT_APPLY_DEADLINE_MS,
      );
      if (!settled) {
        return { ok: false, reason: "import_timeout" };
      }
      return !codexImportDom.open() ? { ok: true } : { ok: false, reason: "import_refused" };
    },

    // ── Replay pult (S2) ─────────────────────────────────────────

    replayArm(tabId?: string): FacadeResult {
      const rootTabId = tabId ?? tabsStore.getState().activeTabId;
      if (rootTabId === null) {
        return { ok: false, reason: "unknown_tab" };
      }
      const store = registry.getStore(rootTabId);
      if (!store) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (replayStore.getState().armed !== null) {
        return { ok: false, reason: "already_armed" };
      }
      const state = store.getState();
      // A running turn would keep appending blocks to a transcript the sink is
      // about to overwrite frame by frame — the two writers would fight.
      if (state.turn.status !== "idle") {
        return { ok: false, reason: "busy" };
      }
      // The store arms an empty list happily (it has no notion of "worth
      // replaying"); refusing is the facade's job — arming an empty tab would
      // blank nothing and leave the operator with no way to tell it worked.
      if (state.transcript.length === 0) {
        return { ok: false, reason: "empty_transcript" };
      }
      // The sink is attached BEFORE arming so that `arm`'s own write — the
      // opening empty frame — is the first thing it delivers.
      attachReplayRootSink(rootTabId, store);
      if (!replayStore.getState().arm(rootTabId, state.transcript)) {
        detachReplayRootSink();
        return { ok: false, reason: "already_armed" };
      }
      // Attached only once the store really is armed: the watch's countdown
      // is armed off the armed replay's own params, so there is nothing for it
      // to do before.
      attachReplayLayoutWatch(rootTabId);
      // S9.1: the armed state must not be able to outlive the tab it names.
      attachReplayTabsWatch(rootTabId);
      return { ok: true };
    },

    replayDisarm(tabId: string): FacadeResult {
      // S9.1 (§11 finding D1): deliberately NOT `requireArmedFor` — its first
      // question is "does this tab still exist", which is exactly the question
      // that must not be able to block a teardown. Disarming is the way OUT of
      // a replay, so it is answerable from the replay's own state alone: what
      // is armed, and does the caller name it. Whether the tab is still around
      // decides only whether there is anything to restore, below.
      const armed = replayStore.getState().armed;
      if (armed === null) {
        return { ok: false, reason: "not_armed" };
      }
      if (armed.rootTabId !== tabId) {
        return { ok: false, reason: "not_armed_for_tab" };
      }
      // `source` is the array handed in at arm time, with the ORIGINAL block
      // ids — restoring `shown` instead would leave the tab holding the
      // replay's re-id'd copies (`freshIds`), which every id-addressed probe
      // and every React key would then disagree about. Read before `disarm`
      // drops it, and with the sink already detached so the disarm write
      // cannot reach the tab store first.
      const source = replayStore.getState().root?.source ?? null;
      teardownReplay();
      // The guard above proved `armed.rootTabId === tabId`, so the tab whose
      // transcript is restored is the caller's own — never another tab's. A
      // missing store means the tab is gone (a close the watch above has not
      // been told about, or never could be): the teardown still happened and
      // the answer is still `ok` — there is simply nothing left to write to.
      const store = registry.getStore(tabId);
      if (store && source !== null) {
        store.setState({ transcript: source });
      }
      return { ok: true };
    },

    replayPlay(tabId: string, target?: ReplayFocus): FacadeResult {
      return driveReplay(tabId, target, true, (focus) => {
        replayStore.getState().play(focus);
      });
    },

    // The one un-gated driver: a stop is honoured from off screen, and it
    // overrides the machine's park (S11, §11 finding D4).
    replayPause(tabId: string, target?: ReplayFocus): FacadeResult {
      return driveReplay(tabId, target, false, (focus) => {
        replayStore.getState().pause(focus);
      });
    },

    replayToggle(tabId: string, target?: ReplayFocus): FacadeResult {
      return driveReplay(tabId, target, true, (focus) => {
        replayStore.getState().toggle(focus);
      });
    },

    replayStep(tabId: string, n = 1, target?: ReplayFocus): FacadeResult {
      return driveReplay(tabId, target, true, (focus) => {
        replayStore.getState().step(n, focus);
      });
    },

    replaySeek(tabId: string, index: number, target?: ReplayFocus): FacadeResult {
      return driveReplay(tabId, target, true, (focus) => {
        replayStore.getState().seek(index, focus);
      });
    },

    replaySetParams(tabId: string, patch: unknown): FacadeResult {
      // Params are settings, not session state: a patch whose every field is
      // unusable is a silent no-op rather than a refusal (replay.ts's
      // `mergeReplayParams`), and there is deliberately no per-tab params
      // state — one pult, one set of settings, reported by `replayState`.
      //
      // But one set of settings shared between tabs is what made S9.2's
      // finding (D2) possible: with a replay armed, a call from a DIFFERENT
      // live tab retuned the film running on the armed one. So the guard is
      // conditional on what is armed, not uniform:
      //
      //  - armed → the same `requireArmedFor` every playback command uses, so
      //    only the tab being replayed can change its own timings;
      //  - nothing armed → any live tab, because setting the film up BEFORE
      //    arming it is a real workflow and there is no film to hijack yet.
      if (replayStore.getState().armed !== null) {
        const guard = requireArmedFor(tabId);
        if (guard !== null) {
          return guard;
        }
      } else if (!registry.getStore(tabId)) {
        // The tabId still has to name something (§11 finding B: a URL
        // contract that lies is worse than an absent one).
        return { ok: false, reason: "unknown_tab" };
      }
      replayStore.getState().setParams(patch);
      return { ok: true };
    },

    replayState(): ReplayStateJson {
      return replayStateJson(replayStore.getState());
    },

    childCloseClick(rootTabId: string): FacadeResult {
      // Same structural refusal as childOpen/childLayoutState above.
      if (!tabsStore.getState().tabs.some((tab) => tab.tabId === rootTabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      // Only the active tab is mounted (tab-context.tsx), so a click aimed at
      // a background tab could only land on the ACTIVE tab's pane — refuse
      // rather than close the wrong tab's child.
      if (tabsStore.getState().activeTabId !== rootTabId) {
        return { ok: false, reason: "not_active" };
      }
      // Nothing to close: the tab already shows its master view. Read from
      // the store rather than the DOM so the refusal is the same whether or
      // not React has finished a render.
      if (childLayoutStore.getState().view(rootTabId).kind === "master") {
        return { ok: false, reason: "not_open" };
      }
      // A real click, per the CUT-S3 ruling; a missing (or ambiguous) control
      // is the same honest "there is nothing open to close".
      return childCloseDom.click() ? { ok: true } : { ok: false, reason: "not_open" };
    },

    childSplitClick(rootTabId: string): FacadeResult {
      // Guard for guard the same as childCloseClick above — same route family,
      // same reasons, and the same CUT-S3 posture of pressing the operator's
      // own button rather than calling `childLayoutStore.enterSplit`.
      if (!tabsStore.getState().tabs.some((tab) => tab.tabId === rootTabId)) {
        return { ok: false, reason: "unknown_tab" };
      }
      if (tabsStore.getState().activeTabId !== rootTabId) {
        return { ok: false, reason: "not_active" };
      }
      if (childLayoutStore.getState().view(rootTabId).kind === "master") {
        return { ok: false, reason: "not_open" };
      }
      // Already in split is not an error state, but the button that enters it
      // is not rendered there — the DOM's `false` is the honest answer, and it
      // is not overridden here (childCloseClick's posture).
      return childSplitDom.click() ? { ok: true } : { ok: false, reason: "not_open" };
    },
  };
}

declare global {
  interface Window {
    __anycodeAutomation?: AutomationFacade;
  }
}

/**
 * The single keystroke `installReplayHotkeys` needs, stated structurally so
 * the installer is testable with a fake target: this renderer's vitest setup
 * builds no DOM at all (node environment, `*.test.ts` only), so a hotkey
 * proven against a real `KeyboardEvent` could not be proven at all.
 * `installAutomation` below adapts the real `window` onto this shape.
 */
export interface ReplayKeyEvent {
  key: string;
  target: { tagName?: string; isContentEditable?: boolean } | null;
  preventDefault(): void;
}

/** The listener registrar `installReplayHotkeys` needs — `window`, or a fake in tests. */
export interface ReplayHotkeyTarget {
  addEventListener(type: "keydown", listener: (event: ReplayKeyEvent) => void): void;
}

/**
 * Wires the replay hotkey table (plan §3.2) onto `target`, driving the facade
 * — never the store directly, so a key does exactly what the matching
 * `replay*` call does, refusals included.
 *
 * The table is live only while something is armed and only when the keystroke
 * did not land in a text field, both decided by `replay.ts`'s pure
 * `replayKeyAction`/`isEditableTarget`; when it yields no action the event is
 * left completely alone, so typing in the composer is untouched. `]`/`[`
 * scale the CURRENT speed rather than setting a fixed one, which is what
 * makes repeated presses compound.
 *
 * A REFUSED command leaves the event alone too (S11, §11 finding D4): the key
 * is claimed only once the facade has accepted it, so a Space pressed while
 * the armed tab is off screen keeps its ordinary meaning for the page instead
 * of being swallowed by a pult that did nothing.
 */
export function installReplayHotkeys(
  target: ReplayHotkeyTarget,
  facade: AutomationFacade,
  store: ReplayStoreApi = defaultReplayStore,
): void {
  const SPEED_STEP = 1.5;
  target.addEventListener("keydown", (event) => {
    const armed = store.getState().armed;
    const action = replayKeyAction(event.key, isEditableTarget(event.target), armed !== null);
    if (action === null || armed === null) {
      return;
    }
    // S8.1: every command below is addressed to the tab that is actually
    // armed. The listener has no other id to offer — it is global, one per
    // window, and the pult holds exactly one arming.
    //
    // S11 (§11 finding D4) retired what this comment used to claim next: that
    // the armed tab is therefore "the one on screen being replayed". Since
    // S10 an armed tab can sit behind another tab, behind the start screen or
    // behind a child pane, and a Space pressed there ran the film out of sight
    // (measured live: 103 → 107 → 120). Which tab is IN FRAME is the facade's
    // judgement, not this listener's; the listener's job is only to name the
    // armed tab and to claim the key when the facade accepts the command.
    const tabId = armed.rootTabId;
    if (dispatch(action, tabId).ok) {
      event.preventDefault();
    }
  });

  /** Runs one key's command against the facade and hands back its verdict. */
  function dispatch(action: ReplayKeyAction, tabId: string): FacadeResult {
    switch (action) {
      case "toggle":
        return facade.replayToggle(tabId);
      case "step_forward":
        return facade.replayStep(tabId, 1);
      case "step_back":
        return facade.replayStep(tabId, -1);
      case "seek_start":
        return facade.replaySeek(tabId, 0);
      case "seek_end":
        // The store clamps to the timeline's length, so "past the end" is the end.
        return facade.replaySeek(tabId, Number.MAX_SAFE_INTEGER);
      case "faster":
        return facade.replaySetParams(tabId, { speed: store.getState().params.speed * SPEED_STEP });
      case "slower":
        return facade.replaySetParams(tabId, { speed: store.getState().params.speed / SPEED_STEP });
      case "disarm":
        return facade.replayDisarm(tabId);
    }
  }
}

/** Installs the facade onto `window.__anycodeAutomation`. Called only from main.tsx's `import.meta.env.DEV`-gated dynamic import (design §2.2/§5). */
export function installAutomation(
  facade: AutomationFacade = createAutomationFacade(),
  replayStore: ReplayStoreApi = defaultReplayStore,
): void {
  window.__anycodeAutomation = facade;
  installReplayHotkeys(
    {
      addEventListener(type, listener): void {
        window.addEventListener(type, (event) => {
          listener({
            key: event.key,
            target: event.target as { tagName?: string; isContentEditable?: boolean } | null,
            preventDefault: () => {
              event.preventDefault();
            },
          });
        });
      },
    },
    facade,
    replayStore,
  );
}
