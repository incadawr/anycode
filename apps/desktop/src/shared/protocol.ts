import type { ClaudeCommandRow } from "./claude-commands.js";
import type { ClaudeSubagentTranscriptResult } from "./claude-subagent-transcript.js";
import type { AgentDelivery, AgentDisplayCard } from "./communication.js";
/**
 * Wire protocol between the sandboxed renderer and the host utilityProcess
 * (design/phase-mvp.md §3). FROZEN by task MVP.1 — do not change shapes here
 * without going back through the architect; MVP.2-5 all build against this
 * file as their only shared contract (together with the store shape in
 * renderer/src/store.ts).
 *
 * Principle: we do not invent a second vocabulary. The core's `AgentEvent`
 * travels to the renderer as-is, inside an envelope. The only transformation
 * is sanitizing the non-serializable (`error: unknown` -> `SerializedError`)
 * so every message is structured-clone-safe (in practice JSON-safe).
 *
 * NOTE (deviation from the literal §3 snippet): in addition to the type-only
 * imports mandated by the design, this file also imports `PERMISSION_MODES`
 * as a *value* from `@anycode/core` to build the `set_mode`/`permission_request`
 * zod schemas without hand-duplicating the mode literal list (which would
 * drift silently if core ever adds/removes a mode). This is a deliberate,
 * narrow exception: it stays safe for the renderer bundle because renderer
 * code only ever imports the *types* from this file (`import type`), which
 * `verbatimModuleSyntax` guarantees are erased — the zod schemas (and this
 * value import) are only ever pulled in at runtime by the host (MVP.3).
 *
 * Wave-1 revision: NO wire message shapes changed. The control-plane
 * window-message envelopes (`anycode:port` / `anycode:host-exited`) are
 * fixed in the sibling value-only module shared/envelopes.ts — they must
 * NOT live here, precisely because of the runtime imports above (a value
 * import of this file from the renderer would drag zod + the core barrel
 * into the web bundle).
 */
import { z } from "zod";
import { PERMISSION_MODES } from "@anycode/core";
import type {
  AgentEvent,
  BackgroundTaskSnapshot,
  ChatMessage,
  CodexRateLimitsWire,
  CommandHookDeclaration,
  CompactionRecord,
  ImageAttachment,
  ImageMediaType,
  McpServerStatus,
  PermissionMode,
  ReasoningEffort,
  RiskLevel,
  SideEffectScope,
  TelemetryStatus,
} from "@anycode/core";
import type { LspServerStatus } from "@anycode/core";
import type { EngineId } from "./engines.js";
import { ENGINE_IDS } from "./engines.js";
import type { UsageLimitNotice } from "./usage-limit.js";
// slice 3 §2(a): the exact childSessionId shape bound every producer
// on the host<->main child-session wire already validates against — reused
// here rather than re-derived, so the UI wire's cap can never silently drift
// from the id shape this system actually mints.
import { CHILD_ID_MAX_CHARS } from "./child-sessions.js";
import type { WorkspaceTrustItemWire } from "./workspace-trust.js";
import type { ChildCeilingSummary } from "./child-sessions.js";
// Slice 5.7 (design slice-5.7-cut.md §2.1): git-domain types for the additive
// git wire surface. Type-only (verbatimModuleSyntax erases them from the renderer
// bundle — hard requirement, see this file's header). They ride the ports barrel
// (@anycode/core -> ports/index.ts) and are the frozen shapes GitPort already speaks.
import type {
  GitBranchInfo,
  GitCommitInfo,
  GitDiffTarget,
  GitFileChange,
  GitHead,
  GitStatusSummary,
} from "@anycode/core";

export interface SerializedError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

/**
 * UI-safe, immutable engine feature verdicts. External engines own their own
 * loop and policy, so this is a presentation/gating projection rather than a
 * promise that AnyCode's core services exist for the session.
 */
export interface EngineCapabilitiesProjection {
  supportsCorePermissions: boolean;
  supportsRewind: boolean;
  supportsWorkflow: boolean;
  supportsGitMutations: boolean;
  supportsContextUsage: boolean;
  supportsContextBreakdown: boolean;
  supportsInteractiveApprovals: boolean;
  costAccounting: boolean;
  supportsModelSelection: boolean;
  supportsReasoningEffort: boolean;
  supportsDeferredEffortChange?: boolean;
  supportsImages: boolean;
  supportsTasks: boolean;
  supportsFileSnapshots: boolean;
  /** (additive wire field): engine can run a manual compaction — gates the Compact slash-menu row. */
  supportsManualCompact: boolean;
}

/** One selectable model choice for a non-core engine's draft/mid-session picker (cut §3.1). */
export interface EngineModelChoice {
  /** Optional read-back id for resolving full-id picks to catalog aliases. */
  resolvedId?: string;
  supportsFast?: boolean;
  id: string;
  label?: string;
  efforts?: string[];
}

/** One selectable permission posture for a non-core engine (cut §3.1) — engine-side table, never a raw config payload from the renderer. */
export interface EnginePermissionPreset {
  id: string;
  label: string;
  description: string;
}

/**
 * Omitted for legacy core sessions so their historical host_ready wire stays
 * exact. `model`/`permissions` (codex-fixes, cut §3.1) are additive
 * and optional: absent for core (and for any engine that has not yet wired a
 * model/preset catalog) so this projection's core wire shape is unchanged.
 *
 * `account`/`quota` (codex-profiles cut §3.5) are ALSO additive-optional, for
 * the same reason: absent for core and for any engine that has not wired
 * account/quota reporting.
 */
export interface EnginePresentation {
  id: EngineId;
  capabilities: EngineCapabilitiesProjection;
  model?: { current: string; available: EngineModelChoice[]; effort?: string };
  fast?: boolean;
  permissions?: { presets: EnginePermissionPreset[]; activePresetId: string };
  /**
   * What to show in the account chip (cut §3.5/§4.4 custody): `label` is the
   * human-editable profile label, NEVER the sole identifier; e-mail (when
   * present on the underlying `CodexAccount`) is a display-time concern of
   * the consuming UI, not carried here — this projection intentionally omits
   * it so the wire shape itself cannot leak it by construction.
   */
  account?: { label: string; kind: string; plan?: string };
  /** Starting quota snapshot (cut §3.5/§6.1); live updates arrive as `engine_quota` AgentEvents. */
  quota?: CodexRateLimitsWire;
}

/**
 * Shell (AnyCode UI chrome) capabilities, independent of the agent-runtime
 * capabilities above (codex-fixes, cut §3.2/§2(f)). Emitted ONLY
 * alongside a present `host_ready.engine` (i.e. never for core — core wire
 * stays byte-identical by construction); a renderer that sees no `shell`
 * field treats every shell feature as enabled (legacy core behavior).
 */
export interface ShellCapabilitiesProjection {
  /** status / diff / Review / Environment panels. */
  gitReadOnly: boolean;
  /** user-triggered commit/branch/stage UI. */
  gitUserMutations: boolean;
  terminal: boolean;
}

/**
 * AgentEvent after sanitization: the {type:"error"} variant carries a
 * SerializedError built EXCLUSIVELY from the core event's redacted `safe`
 * descriptor (W7b-FIX #2) — the raw error never crosses. `retry`
 * (W8) rides through unchanged from the core event. `notice`
 * (W7b-FIX #2) is the numbers-only usage_limit descriptor the host parses from
 * the raw message at the wire boundary, because the redacted `error.message`
 * the renderer now receives no longer carries the parseable z.ai text. All
 * three fields are additive-optional.
 */
export type WireAgentEvent =
  | Exclude<AgentEvent, { type: "error" }>
  | {
      type: "error";
      error: SerializedError;
      retry?: { attemptsMade: number; replayStopped?: "output_started"; maxAttempts?: number; retryable: boolean; hadModelOutput: boolean; code: string };
      notice?: UsageLimitNotice;
    };

/** Host-owned presentation retained for the lifetime of a session. */
export interface PresentationTurn {
  turnId: string;
  requestId: string;
  startedAt: number;
  text?: string;
  images?: ImageAttachment[];
  origin?: "system";
  events: { event: WireAgentEvent; step?: number; attempt?: number; at?: number }[];
  fileSnapshots?: Extract<HostToUiMessage, { type: "file_snapshot" }>[];
}

/** UI-safe subset of ToolMetadata (flat data only, no schemas/handlers). */
export interface WireToolMeta {
  name: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  riskLevel: RiskLevel;
  sideEffectScope: SideEffectScope;
  /** True only for a mandatory-approval tool: the modal hides its "Always allow" checkbox. */
  mandatoryApproval?: boolean;
}

/**
 * One persisted history item projected for transcript hydration of a resumed
 * session (design/phase-2.md §3.3). The in-memory replay ring buffer (`Outbound`)
 * is empty on a fresh host, so the persistent history — model-level
 * `HistoryItem[]`, not `AgentEvent` — is shipped as its own message rather than
 * a faked replay. `message` is JSON-safe by construction of Phase 1 (invalid
 * input was sanitized to `{}` before it was written, phase-1 §2.9).
 */
export interface WireHistoryItem {
  id: string;
  createdAt: number;
  kind?: "normal" | "compact_summary" | "microcompact_cleared" | "compaction_redacted" | "turn_error";
  error?: SerializedError;
  /** slice 2: mirrors core's `HistoryItem.origin` — marks a `role:"user"` item the host injected (a detached child's report), not the human. See that field's own doc. */
  origin?: "system";
  /**
   * causal stamps, mirrored from core's `HistoryItem.turnId`/`step`
   * (buildSessionHistory copies them verbatim). `turnId` = the outer turn
   * UUID (`turn_started.turnId`), `step` = the inner request ordinal within
   * that outer turn (user frame is 0). Absent on every pre-117 item and on
   * foreign-engine history (their projection never stamps) — the renderer
   * treats absent as "unknown" and never matches against it.
   */
  turnId?: string;
  step?: number;
  message: ChatMessage; // type-only import from core; erased from the renderer bundle
}

// ─────────────────────────────────────────────────────────────────────────
// ── git (slice 5.7) ── GUI-git desktop-core wire surface.
// Additive by the mcp_status precedent: three new top-level wire variants
// (git_command ui->host under zod; git_status/git_result host->ui). Destructive
// operations (discard/stash/reset/force) are NOT expressible by construction —

// ─────────────────────────────────────────────────────────────────────────

/** Cap on EACH of the three status lists (staged/unstaged/untracked) shipped on the wire. */
export const GIT_STATUS_MAX_FILES = 1_000;
/** Cap on the diff text carried in one git_result (chars). */
export const GIT_WIRE_DIFF_MAX_CHARS = 500_000;

const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const satisfies readonly ImageMediaType[];
const _imageMediaTypeExhaustive: [Exclude<ImageMediaType, (typeof IMAGE_MEDIA_TYPES)[number]>] extends [never]
  ? true
  : never = true;
void _imageMediaTypeExhaustive;
const IMAGE_MAX_BYTES = 3_750_000;
const IMAGE_MAX_PER_MESSAGE = 8;
const IMAGE_BASE64_MAX_CHARS = Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 4;

/** renderer -> host: one git command. Slice 5.7 shipped the non-destructive set;
 *  slice 5.8 adds the destructive tail (below), each expressible ONLY with `confirmed: true`. */
export type GitCommand =
  | { op: "refresh" }
  | { op: "branches" }
  | { op: "log"; limit?: number }
  | { op: "diff"; target?: GitDiffTarget; path?: string }
  | { op: "switch_branch"; name: string }
  | { op: "create_branch"; name: string; switch?: boolean }
  | { op: "stage"; paths: string[] }
  | { op: "unstage"; paths: string[] }
  | { op: "stage_all" }
  | { op: "commit"; message: string }
  // ── destructive tail (slice 5.8, design slice-5.8-cut.md §2.3): expressible ONLY with

  | { op: "discard"; paths: string[]; confirmed: true }
  | { op: "stash_push"; message?: string; includeUntracked?: boolean; confirmed: true }
  | { op: "stash_pop"; confirmed: true }
  | { op: "reset"; mode: "mixed" | "hard"; confirmed: true };

/**
 * Projection of {@link GitStatusSummary} with caps: the three lists are truncated
 * to {@link GIT_STATUS_MAX_FILES} each, but `dirtyCount` is the TRUE total BEFORE
 * the cap and `filesTruncated` flags whether any list was trimmed.
 */
export interface WireGitStatus {
  head: GitHead;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  untracked: string[];
  dirtyCount: number;
  filesTruncated: boolean;
}

/** host -> renderer: the result of one git_command, discriminated by ok/kind. */
export type GitCommandOutcome =
  | { ok: false; reason: string }
  | { ok: true; kind: "unit" } // switch/create/stage/unstage/stage_all
  | { ok: true; kind: "branches"; branches: GitBranchInfo[] }
  | { ok: true; kind: "log"; commits: GitCommitInfo[] }
  | { ok: true; kind: "diff"; diff: string; truncated: boolean }
  | { ok: true; kind: "commit"; sha: string };

// ─────────────────────────────────────────────────────────────────────────
// ── env status (slice P7.8) ── telemetry + repo-map read-only status surface.
// Additive by the mcp_status/git_status precedent: one trusted host->ui
// composite variant, no zod (both statuses come from the same host process,
// no untrusted input). `null` per-field means the corresponding feature is
// disabled (opt-in via .anycode/config.json) — not an error.
// ─────────────────────────────────────────────────────────────────────────

/** Repo-map status projection: `TelemetryStatus` (core) is reused as-is (flat, JSON-safe). */
export interface WireRepoMapStatus {
  fileCount: number; // ext.repoMapFiles.length (discovered)
  includedCount: number; // fileCount - omittedCount (made it into the prompt)
  truncated: boolean;
  maxTokens: number; // effective budget (post-clamp)
}

/** null = telemetry disabled (opt-in). Reuses core TelemetryStatus — flat by construction. */
export interface WireEnvStatus {
  telemetry: TelemetryStatus | null;
  repoMap: WireRepoMapStatus | null; // null = repo-map disabled
}

// ─────────────────────────────────────────────────────────────────────────
// ── ctx-breakdown (slice P7.17 · F12) ── per-category context-token surface
// for the ctx-meter hover popover. Additive by the model_changed precedent
// (emitted ONLY in response to a request ⇒ byte-locked replay/automation
// snapshots of legacy flows are untouched by construction, design §2.2/§4).
// ─────────────────────────────────────────────────────────────────────────

/**
 * Flat JSON-safe mirror of core `ContextBreakdown` (loop/agent-loop.ts). All six
 * leaves are provider-anchored shares that sum EXACTLY to totalEstimatedTokens
 * (the same number the ctx-ring headline reports). Percentages are computed in
 * the renderer (tokens / totalEstimatedTokens); core ships raw counts only.
 */
export interface WireContextBreakdown {
  messagesTokens: number;
  systemToolsTokens: number;
  mcpToolsTokens: number;
  skillsTokens: number;
  systemPromptTokens: number;
  metaTokens: number;
  totalEstimatedTokens: number;
}

// ─────────────────────────────────────────────────────────────────────────
// ── provider-usage audit ── durable per-step usage.
// On-demand only, exactly like context_breakdown: the host->ui variant
// (usage_audit) is emitted ONLY in response to a request, and the
// session_checkpoint.usageAudit field is additive-optional, so no legacy/
// byte-locked replay or automation snapshot carries one. The ui->host
// direction is untrusted -> validated by zod below (fail-closed).
// ─────────────────────────────────────────────────────────────────────────

/**
 * One completed model step's durable usage row (mirror of core's
 * `ProviderUsageRecord` minus sessionId). Optional-absent fields mean
 * "provider did not report", never 0.
 */
export interface WireUsageAuditStep {
  generationDurationMs?: number;
  timeToFirstEventMs?: number;
  turnId: string;
  step: number;
  createdAt: number;
  model?: string;
  reasoningEffort?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  finishReason: string;
  transportRetries: number;
  costUsd?: number;
  cacheSavingsUsd?: number;
  priceBasisId?: string;
}

/** Honest session totals folded from the durable step list; `stepsReported`/`stepsWithCache` expose the coverage. */
export interface WireUsageAuditTotals {
  generationTokensPerSecond?: number;
  input: number;
  output: number;
  total: number;
  stepsReported: number;
  stepsWithCache: number;
  costUsd?: number;
  cacheSavingsUsd?: number;
  unknownSavingsSteps?: number;
  priceBasisIds?: string[];
  unpricedSteps?: number;
  subscriptionSteps?: number;
  subagentCostUsd?: number;
  subagentUnpriced?: number;
  subagentSubscription?: number;
  subagentIncludedInReportedCost?: boolean;
  subagentCount?: number;
}

// ─────────────────────────────────────────────────────────────────────────
// ── checkpoints / rewind (slice P7.26 · R2) ── timeline + /rewind wire surface.
// On-demand only, exactly like context_breakdown (§2.4): the host->ui variants
// (checkpoint_list / rewind_result) are emitted ONLY in response to a request,
// so no legacy/byte-locked replay or automation snapshot carries one. The ui->host
// direction is untrusted -> validated by zod below (fail-closed).
// ─────────────────────────────────────────────────────────────────────────

/**
 * Wire projection of core `CheckpointMeta` (design slice-P7.26-cut.md §2.5):
 * drops `sessionId` (implicit — the session owns its own list) and `commitHash`
 * (prefix resolution is CLI-only; the wire always carries the full `id`). Age is
 * computed renderer-side from `createdAt`.
 */
export interface WireCheckpointMeta {
  id: string;
  label: string;
  createdAt: number; // epoch ms
  reason: "auto" | "pre-rewind";
}

/** Scope of a rewind: files, conversation, or both (mirror of core RewindScope). */
export type RewindScopeWire = "both" | "files" | "conversation";

/**
 * slice 3 §2: one live detached (background) child, as pushed to the
 * renderer. Deliberately its own type rather than an import of host/
 * child-session-port.ts's `BackgroundChildSnapshot` (same "Wire"-prefixed,
 * self-contained-projection precedent as `WireCheckpointMeta` above) — the
 * two shapes are intentionally kept field-for-field identical.
 */
export interface WireBackgroundChild {
  childSessionId: string;
  spawnToolCallId?: string;
  failureReason?: string;
  agentType: string;
  description: string;
  startedAt: number; // epoch ms
  /** Frozen end time (epoch ms) of a failed row; presentation timing only, never sent by the host. */
  endedAt?: number;
  /**
   * GitHub #17 slice E: light optional progress. Absent when the
   * child has not reported that fact (an engine that reports no turns keeps
   * `turns` absent rather than showing a fictitious zero), while `startedAt`
   * stays the ADMISSION time so elapsed time never resets at a handoff.
   */
  turns?: number;
  toolCalls?: number;
  lastTool?: string;
  /** True while the child is blocked on a permission ask of its own. */
  waitingForApproval?: boolean;
}

/** An ask that expired unanswered, as the UI needs it to name it, show it again and approve its retry once. */
export interface WireExpiredApproval {
  requestId: string;
  toolCallId?: string;
  toolName: string;
  input: unknown;
  mode: PermissionMode;
  metadata: WireToolMeta;
  orchestrate?: boolean;
  workspaceWriteInside?: boolean;
  /** Epoch ms when the ask expired. */
  expiredAt: number;
  /** False for a tool that always needs a fresh approval (a plan, for example): the retry can only be asked for again. */
  canApproveOnce: boolean;
}

// ── renderer -> host ──
export type UiToHostMessage =
  | { type: "approval_recover" }
  /**
   * Approve the expired ask `requestId` once, for the identical call, in the turn that starts with the user message `prompt`
   * (until that turn ends); also ends the unattended latch. The host answers with `approval_state.retry`.
   */
  | { type: "approval_retry"; requestId: string; prompt: string }
  | { type: "approval_visibility"; requestId: string; visible: boolean }
  | { type: "ui_ready"; orchestrationProtocol?: 1 } // handshake; host replies host_ready + replay
  | {
      type: "user_message";
      requestId: string;
      text: string;
      images?: ImageAttachment[];
      /** Reserved atomic orchestration intent; currently unavailable. */
      orchestrate?: "enable";
      /** Composer FIFO dispatch: retain at the host if a next-turn delivery wins admission. */
      fromQueue?: true;
      connectionId?: string;
      // slices 2+3 (merged): set ONLY when the renderer is draining a
      // queued detached-child report (tab-registry.ts's dispatchQueuedPrompt,
      // mirror of `QueuedPrompt.origin` — store.ts). Absent for every ordinary
      // human-typed send (Composer, App.tsx's retry offer, automation.ts).
      // This ONE field carries both things the host needs to know about such a
      // message. (1) Display, slice 2: threaded verbatim onto the appended
      // HistoryItem's own `origin` (session.ts's runTurn -> RunTurnOptions ->
      // AgentLoop.runTurn) so a reload's `session_history` replay renders the
      // SAME system card — see WireHistoryItem.origin. (2) Presence, slice 3:
      // `session.ts`'s `route()` skips `broker.noteHumanPresent()` for it, so
      // a background wake-up cannot silently rearm's unattended latch
      // on an autonomous run nobody is actually attending — a wake-up is not
      // proof anyone is at the screen. Untrusted input: `userMessageSchema`
      // below is the fail-closed authority, not this type comment.
      origin?: "system";
    } // starts a turn
  | { type: "steer_message"; requestId: string; text: string }
  | { type: "cancel_turn" } // abort the in-flight turn
  | { type: "network_retry_now" } // stop waiting for the network and probe now
  | { type: "exit_worktree"; cleanup: "auto" | "keep" }
  | {
      type: "permission_response";
      requestId: string;
      behavior: "allow" | "deny";
      updatedInput?: unknown;

      // on an "allow", the host adds a rule (toolName from the pending ask) with
      // the given pattern. Optional -> the old renderer stays valid; the host
      // ignores this field until 2.2.3 (no-op by construction).
      remember?: { pattern?: string };
    } // MVP UI only ever sends allow/deny (no input editing); 2.2 adds optional `remember`
  | { type: "set_mode"; mode: PermissionMode } // valid between turns AND mid-turn: applies to the next not-yet-taken permission decision; an already-open ask completes under its snapshotted mode
  // §3.7: toggle this tab's orchestrate state (a TAB-level flag,
  // NOT a PermissionMode — enabling switches the mode to plan + swaps the
  // plan-mode reminder for the orchestrate reminder; disabling restores the
  // remembered pre-orchestrate mode). Between-turns only (busy => silent
  // drop, the set_mode discipline); acked by `orchestrate_changed`. Untrusted
  // -> validated by `setOrchestrateSchema` below (fail-closed).
  | { type: "set_orchestrate"; enabled: boolean; requestId?: string; connectionId?: string }
  | { type: "set_reasoning_effort"; effort: ReasoningEffort; requestId?: string }
  // Slice P7.15 (F14): mid-session model switch (mirror of the CLI `/model`
  // re-budget, host-side switch not a respawn). Untrusted -> validated by
  // `setModelSchema` below (fail-closed). Honored only between turns (Session
  // silently drops it while busy, mirroring set_reasoning_effort).
  | { type: "set_model"; model: string; requestId?: string }
  // Codex-fixes (cut §3.3): switch a non-core engine's permission
  // posture. Mirrors set_model's between-turns discipline (a pending-override
  // the engine applies to the NEXT turn/start, cut §2(d)) — untrusted ->
  // validated by `setEnginePresetSchema` below (fail-closed); host-authoritative
  // membership check against the engine's own preset table happens at route()
  // time, never a raw config payload from the renderer.
  | { type: "set_engine_preset"; presetId: string }
  | { type: "set_engine_effort"; effort: string }
  | { type: "set_engine_fast"; fast: boolean }
  // swap the active engine between turns; history transplant is
  // NOT part of this message (the canonical transcript stays; the new engine's
  // native context starts empty and receives a bundled first prompt).
  // Untrusted -> validated by `engineSwitchRequestSchema` below (fail-closed);
  // honored only between turns (busy/child-attached refusals get an
  // `engine_switch_failed` reply — the switch surface is non-silent, mirror of
  // rewind_request's discipline).
  | { type: "engine_switch_request"; requestId: string; engine: EngineId; model: string; generation?: number; connectionId?: string; codexProfileId?: string }
  | { type: "runtime_input_discard"; turnId: string }
  // Slice 5.7 (design slice-5.7-cut.md §2.1): one user-initiated git command.
  // Untrusted -> validated by `gitCommandMessageSchema` below (fail-closed). NO

  | { type: "git_command"; requestId: string; command: GitCommand }
  // Renderer Panels sub-slice A: read-only LSP server-status request.
  | { type: "lsp_status_request" }
  // payload-less; restarts every crashed language server
  | { type: "lsp_restart_request" }
  // Slice P7.17 (F12, design §2.2): read-only per-category context-token
  // breakdown request. Mirror of lsp_status_request — payload-less, served even
  // mid-turn (contextBreakdown() is a pure read). Sent only when the ctx-meter
  // popover opens.
  | { type: "context_breakdown_request" }
  // payload-less persistent provider-usage audit
  // request (mirror of context_breakdown_request). Served by the CORE host
  // only — a foreign engine's host never answers (the renderer's list stays
  // null, same posture as an unsupported context_breakdown).
  | { type: "usage_audit_request" }
  | { type: "claude_commands_request"; requestId: string }
  // Payloadless manual conversation compaction, served between turns.
  // Session visibly refuses busy, child, and unsupported engine requests.
  | { type: "compact_request" }
  | { type: "claude_restart_request" }
  // Renderer Panels sub-slice D: background-task list/output/kill controls.
  | { type: "task_list_request" }
  | { type: "task_output_request"; taskId: string }
  | { type: "claude_task_output_request"; taskId: string; requestId: string }
  | { type: "claude_subagent_transcript_request"; requestId: string; toolCallId: string }
  | { type: "task_kill_request"; requestId: string; taskId: string; confirmed: true }
  // Slice P7.26/R2 (design slice-P7.26-cut.md §4-7): read-only checkpoint-list
  // request (mirror of lsp_status_request — payload-less, served even mid-turn:
  // list() is a pure store read). Sent when the timeline panel opens.
  | { type: "checkpoint_list_request" }
  // Slice P7.26/R2: rewind this session to a checkpoint. Untrusted -> validated by
  // `rewindRequestSchema` below (fail-closed). Honored only between turns (Session
  // busy-rejects WITH a rewind_result reply while a turn runs, unlike set_model's
  // silent drop — the timeline needs a non-silent refusal).
  | { type: "rewind_request"; requestId: string; checkpointId: string; scope: RewindScopeWire }
  // slice 2: acknowledges ONE `child_report` (HostToUiMessage below)
  // by its stable `id` — the renderer sends this the instant it has enqueued
  // (or recognized as an already-queued duplicate of) that report, BEFORE the
  // queue actually drains it onto the wire as a real `user_message`. The
  // host's pending-report queue (child-report-queue.ts) removes the report on
  // receipt and stops resending it on future `ui_ready`s — see that file's
  // doc for why "renderer confirmed enqueue" (not "turn actually sent") is
  // the chosen removal point.
  | { type: "child_report_ack"; id: string }
  // slice 3 §2: read-only background-children list request (mirror of
  // task_list_request — payload-less, served even mid-turn: listing the
  // host's own in-memory registry is a pure read). This slice wires only the
  // data + command on the wire, purposely NOT a renderer surface (design
  // mandate: no new panel here, a later slice draws it).
  | { type: "background_children_request" }
  // slice 3 §2(a): cancel ONE detached child by id (mirror of
  // task_kill_request's shape). Untrusted -> validated by
  // `backgroundChildCancelRequestSchema` below.
  | { type: "background_child_cancel_request"; requestId: string; childSessionId: string }
  | { type: "background_agent_request"; spawnToolCallIds: string[] };

// ── host -> renderer ──
export interface WorktreeProjection {
  id: string;
  path: string;
  branch: string;
  baseRef: string;
  ownedByAnyCode: boolean;
}

/** Atomic replacement of every engine-dependent composer projection. */
export interface EngineSwitchProjection {
  engine: EnginePresentation | null;
  shell: ShellCapabilitiesProjection | null;
  model: string;
  mode: PermissionMode;
  reasoningEffort: ReasoningEffort;
  availableEffortLevels?: ReasoningEffort[];
  imageInput: boolean;
  imageFallback: boolean;
  contextWindowAssumed: boolean;
  modelSettingsConnectionId: string | null;
  steering: { supported: boolean; ready: boolean } | null;
  orchestration: { enabled: boolean; available: boolean };
  pinnedConnection: { connectionId: string; providerId: string } | null;
}

export type HostToUiMessage =
  | { type: "claude_commands_result"; requestId: string; rows: ClaudeCommandRow[] }
  | { type: "todo_reminder_snapshot"; state: { count: number; threshold: number } | null }
  // Phase-2 §3.3: `sessionId` added (host knows it at boot); renderer binds the
  // tab to its session (badge, picker annotation). Additive on the wire.
  | {
      type: "host_ready";
      engineSwitch?: { enabled: true; generation: number };
      workspace: string;
      /** Stable project identity; differs from workspace while a worktree is active. */
      projectRoot?: string;
      /** Present only while this session is executing inside a git worktree. */
      worktree?: WorktreeProjection;
      mode: PermissionMode;
      model: string;
      sessionId: string;
      /** Active turn at handshake, before any queued reports may drain. */
      activeTurn?: { requestId: string; turnId: string; startedAt?: number };
      /** Runtime snapshot; available is false until atomic admission is implemented. */
      orchestration?: { enabled: boolean; available: boolean; reason?: string; posture?: "off" | "on" | "transitioning" | "quarantined"; revision?: number };
      /** Absence on older hosts also means unsupported. */
      orchestrationProtocol?: { version: 1; hostIncarnation: string; connectionId: string; atomicSubmit: boolean; correlatedToggle: boolean };
      contextUsage?: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" };
      reasoningEffort?: ReasoningEffort;
      effortAdjustment?: { from: ReasoningEffort; to: ReasoningEffort };
      availableEffortLevels?: ReasoningEffort[];
      /**
       * W2: live image-input verdict for the CURRENT model (Session's
       * `imageInputEnabled` closure over the active model). A MODEL-level fact,
       * not an engine capability, so it rides beside the `engine` block rather
       * than inside EngineCapabilitiesProjection (`engine.capabilities.
       * supportsImages` stays the engine-level verdict). Additive + optional:
       * absent (older host / no seam wired) means the renderer applies no
       * model-level attachment gating — exactly the behavior.
       */
      imageInput?: boolean;
      /**
       * slice C (plan §1.3/§4): live verdict for the vision-fallback
       * recognizer — true exactly when `settings.recognizer` currently
       * resolves to a usable endpoint, independent of `imageInput` above (a
       * blind model can still accept images through the fallback). Additive
       * + optional, same discipline as `imageInput`: absent (older host / no
       * seam wired) means the renderer applies no fallback-aware gating.
       */
      imageFallback?: boolean;
      /** the active model's context window is the assumed unknown-model fallback (128K). Additive + optional: absent = no hint. */
      contextWindowAssumed?: boolean;
      modelSettingsConnectionId?: string | null;
      /**
       * the engine's live steering verdict over the
       * deferred-injection slot (core) / app-server steer (codex). Absent on
       * legacy hosts and engines without the seam (claude) — the renderer then
       * keeps the prompt-queue fallback for sends while running.
       */
      steering?: { supported: boolean; ready: boolean };
      /** Present only for a non-core engine; absent retains legacy core wire exactly. */
      engine?: EnginePresentation;
      /** Present only alongside `engine` (never for core, cut §3.2/§2(f)); absent = every shell feature enabled. */
      shell?: ShellCapabilitiesProjection;
    }
  // Phase-2 §3.3: transcript hydration of a resumed session. Emitted per
  // ui_ready AFTER host_ready and BEFORE Outbound.replay(), only when the boot
  // history is non-empty. The renderer mapping into transcript blocks is task
  // 2.1.5; task 2.1.1 adds only the type + a no-op reducer branch.
  | { type: "agent_message"; delivery: AgentDelivery }
  | { type: "agent_message_display"; cards: AgentDisplayCard[] }
  /**
   * rework (Opus defect 1): a UI steer_message whose frame
   * could NOT be delivered into the running turn (idle/pre-loop, Stop,
   * ceiling/deadline refusal, superseded, host shutting down). Core-engine
   * UI steers only — never emitted for agent-to-agent envelopes. The
   * renderer converts the pending bubble into a prompt-queue item; the
   * existing drainer delivers it as the next turn, so the text is never
   * lost. Absent on every other engine and on legacy hosts.
   *
   * Cross-review F2 (2026-10-24): `text` carries the steer's own words so a
   * renderer that RELOADED between send and refusal (its pendingSteers entry
   * died with performReset) can still re-queue the text — the message is in
   * the replay ring, so it re-fires after the reload. Additive-optional:
   * absent on legacy hosts, and the renderer's unknown-requestId no-op
   * behavior is unchanged for a textless copy.
   */
  | { type: "steer_requeued"; requestId: string; reason: string; text?: string; hostQueued?: boolean }
  | {
      type: "session_history";
      sessionId: string;
      items: WireHistoryItem[];
      truncated: boolean;
      /**
       * GitHub #36: the session's durable compaction presentation records
       * (newest last, bounded by the store). Additive-optional: absent on a
       * legacy host or a session that never compacted, which is exactly the
       * pre-#36 message. They are how a reopened session shows every compaction
       * it went through — including the failed ones, which leave no history item.
       */
      compactions?: CompactionRecord[];
    }
  /** Presentation and history observed at the same reconnect boundary. */
  | {
      type: "presentation_snapshot";
      turns: PresentationTurn[];
      /** Includes discarded turns whose old replay events must remain suppressed. */
      coveredTurnIds: string[];
      items: WireHistoryItem[];
      truncated: boolean;
      /** GitHub #36: same durable compaction rows the `session_history` frame carries (see there). */
      compactions?: CompactionRecord[];
      liveTurnId?: string;
      historyTracksTurns: boolean;
    }
  /** The enclosed ring events predate the presentation snapshot. */
  | { type: "presentation_replay_start" }
  | { type: "presentation_replay_end" }
  | { type: "worktree_notice"; message: string }
  /** `startedAt` (epoch ms, host clock): when the turn really began — a re-asserted or replayed copy carries the original, so a footer's duration survives a reconnect. Absent from older hosts. */
  | { type: "turn_started"; requestId: string; turnId: string; startedAt?: number }
  | { type: "user_message_accepted"; requestId: string; turnId: string }
  /** runtimeRecoveryTurnId links an unsent request to its durable pending input. */
  | { type: "turn_rejected"; requestId: string; runtimeRecoveryTurnId?: string; queuePauseReason?: "cancelled" | "error" | "max_turns"; reason: "busy" | "not_ready" | "unsupported_images" | "input_not_sent" }
  | { type: "runtime_input_recovery"; turnId: string; text: string; status: "pending" | "uncertain" }
  | { type: "user_message_invalid"; requestId: string }
  /** Diagnostic for this frame only; requestId may already name an accepted turn. */
  | { type: "user_message_unavailable"; requestId: string; reason: "orchestrate_unavailable" | "posture_unavailable" }
  /**
   * additive envelope step: the inner request ordinal within the
   * outer turn, mirroring core's `turn_start.turn` (1-based; the loop resets
   * it per outer turn). Sent ONLY by a core-engine host (session.ts stamps it
   * when `engine.id === "core"`); absent on every foreign-engine and legacy
   * message — the renderer treats absent as unknown and never matches
   * against it. Rides EVERY agent_event of that step (turn_start, streams,
   * tool lifecycle, turn_end alike) so replayed events and durable history
   * items share one key space: `${turnId}:${step}`. Core also stamps the
   * attempt within each step, starting at zero and advancing on retry.
   */
  | { type: "agent_event"; turnId: string; boundaryId?: string; boundaryAfter?: string; step?: number; attempt?: number; event: WireAgentEvent; /** Host completion time for a loop_end. */ at?: number }
  /**
   * the host's authoritative pending-prompt push (sendDirect,
   * regenerated on every ui_ready — never ring-buffered). Present iff an
   * outer turn with a user prompt is live AND its durable user item
   * (turnId, step 0) has not landed yet. A null payload (fields absent)
   * clears the renderer's pending prompt state; `outcome` tells the renderer
   * what to do with a rendered pending BUBBLE block on that clear:
   *   • absent — the state push itself (ui_ready cascade); keep the bubble
   *     (it is the turn's only rendered record until a fresh
   *     session_history supersedes it — its frame may not be durable yet).
   *   • "settled" — the turn TERMINATED normally (teardown); the user frame
   *     IS durable, keep the bubble as the rendering record (the next
   *     reconnect's session_history replaces it by identity).
   *   • "cancelled" — the prompt never became durable (cancel mid-hook,
   *     shutdown, rewind, pre-append refusal): retire the bubble too, the
   *     conversation must not show a message that never happened.
   * Core-engine hosts only; foreign engines never emit a non-empty one.
   */
  | {
      type: "pending_prompt";
      turnId?: string;
      requestId?: string;
      text?: string;
      images?: ImageAttachment[];
      outcome?: "settled" | "cancelled";
    }
  // control/accounting checkpoint: ONE snapshot message re-sent on
  // EVERY ui_ready (sendDirect, regenerated per connect — never
  // ring-buffered) so a reconnecting renderer recovers exactly the wire
  // state the replay ring used to hold — even after the ring has overflowed
  // (REPLAY_BUFFER_CAP) and evicted every finish/context_usage event.
  // CORE-ENGINE ONLY: durable history carries no usage/control fields, so a
  // core host captures these AT EMISSION TIME in its own turn-event loop; a
  // native Codex/Claude host never sends one (their `engine_session_tokens`
  // REPLACE semantics ride the ring exactly as before). Every field is
  // additive-optional: absent (older host / nothing captured yet) = the
  // renderer changes nothing.
  //   • `sessionTokens` — the session's cumulative finish totals (SUM
  //     semantics, mirroring the renderer's accumulateSessionTokens); a
  //     fresh store REPLACES with this exact value, never re-adds.
  //   • `contextUsage` — the latest context_usage reading (latest-wins
  //     scalar; absent when the loop has not reported one yet).
  //   • `permission` — the broker's CURRENTLY-SHOWN parked ask, re-asserted
  //     so a reconnect (whose fresh store missed the evicted
  //     permission_request) re-renders the modal. Absent when no ask is
  //     parked — an absent field never resurrects a settled ask.
  | {
      /**
       * acceptance defect 1: the live PARTIAL stream checkpoint. The
       * agent_event replay ring is bounded (REPLAY_BUFFER_CAP); a long model
       * stream (>CAP deltas between two ui_readys) evicts the step's
       * `text_start`, and the renderer's `text_delta` handler DROPS deltas
       * with no open stream block — the visible transcript froze at the last
       * durable assistant item (the original symptom, surviving the
       * snapshot rebuild). This field re-asserts the CURRENTLY-OPEN streams
       * on the session_checkpoint (sendDirect, regenerated per ui_ready —
       * never ring-buffered), so the reconnecting renderer re-opens its
       * `openStreamBlocks` entries and BOTH the partial text and every later
       * live delta of the same (turnId, step, streamId) render.
       *
       * Shape mirrors the wire stream events: one entry per OPEN stream
       * (bounded — a step holds at most a couple), `text`/`reasoning` is the
       * FULL accumulated body so far (host-side fold at emission time; the
       * renderer REPLACES, never concatenates). `replayChars` is the exact
       * number of chars of THIS stream's delta text the replay ring still
       * holds — an arbitrary SUFFIX of the partial (the ring evicts from the
       * front), so the renderer cannot recognize replayed deltas by prefix
       * matching; the host computes the count at push time and the renderer
       * consumes exactly that many chars of replayed deltas before appending
       * live ones. Absent on an idle turn, on non-core engines (host-side
       * capture gate) and on older hosts — the renderer changes nothing.
       * `streamId` is the raw text_start id (step-scoped; the renderer keys
       * by `${turnId}:${step}:${streamId}`). A ring delta never precedes its
       * own text_start (same for-await, FIFO ring), so the replayed suffix
       * is contiguous with the live tail and the char count is exact.
       */
      streams?: { step: number; attempt?: number; streamId: string; kind: "text" | "reasoning"; text: string; replayChars: number }[];
      /** Current core attempt, retained even while no stream is open. */
      currentAttempt?: { step: number; attempt: number };
      /**
       * acceptance defect 2: the LIVE outer turn's id at push time
       * (`Session.turnId`), absent when no turn is running. The renderer's
       * history-cut replay guard uses it to exempt the CURRENT turn's events
       * from below-cut suppression when the truncated snapshot carries no
       * item of that turn yet (all its durable items are still pending) —
       * a ring-replayed `turn_started` for a CUT turn must never earn the
       * same exemption (it re-sets the renderer's `turn.turnId` on replay,
       * so the store's own slot is not a trustworthy discriminator).
       */
      liveTurnId?: string;
      /**
       * acceptance defect 1 (strict ownership vs new turns): the
       * ids of every outer turn the truncated session_history cut away
       * ENTIRELY (present in the engine's durable history, absent from the
       * snapshot, and not the live turn). Computed by the host at push time
       * from the SAME history the snapshot was built from — the only party
       * that knows both sets. The renderer's below-cut guard uses it as the
       * positive discriminator for events whose turnId has NO boundary
       * entry: suppressed iff listed here; an UNKNOWN id (a genuinely NEW
       * turn admitted after the handshake) renders. Shipped on EVERY
       * truncated snapshot — an EMPTY list is authoritative (the cut landed
       * within turns; nothing whole was cut, so no unknown id may be
       * suppressed). Absent ONLY when the snapshot was not truncated
       * (nothing was cut) and on older hosts — an older renderer ignores
       * it, and a fresh renderer on an older host keeps the legacy
       * suppress-unless-live rule.
       */
      cutTurnIds?: string[];
      type: "session_checkpoint";
      /** Most recently admitted turn, including one that ended without usage. */
      latestTurnId?: string;
      /**
       * supervisor correction defect 1: toolCallIds whose
       * `tool_execution_start` has been emitted and whose `tool_result` has
       * not landed yet (host-side fold at emission time). The assistant item
       * carrying the call is durable BEFORE dispatch, so a reconnecting
       * store hydrates the card `proposed`; the ring-replayed start event is
       * the only other `running` source and a >CAP overflow evicts it. Each
       * id flips the hydrated card to `running`; a later live/replayed
       * `tool_result` settles it normally. Absent when nothing is executing
       * (idle turn, permission-parked call — its start was never emitted —
       * or an older host): the renderer changes nothing.
       */
      runningTools?: string[];
      /**
       * Cross-review F3 (2026-10-24): this tab's UI steers still pending in
       * the running core turn's injection queue (accepted by
       * `handleUiSteerMessage`, seam not flushed yet), in send order. A
       * reconnecting renderer's pendingSteers/uiSteerPending died with
       * `performReset`, and neither `pending_prompt` (turn-opening prompt
       * only) nor `session_history` (nothing durable until the seam flushes)
       * carries them — without this projection the sent text is invisible
       * until `user_injected` lands. Restored entries ride the SAME retire
       * paths as live-sent ones (`user_injected` FIFO pop, loop_end
       * re-queue). Absent when nothing is pending (idle turn / no steers /
       * non-core engine / older host) — the renderer changes nothing.
       */
      pendingSteers?: { requestId: string; text: string }[];
      sessionTokens?: { input: number; output: number; total: number; latestCacheRead?: number; latestCacheInput?: number };
      /**
       * Fold keys (`${turnId}:${step}`) of every finish whose usage the
       * sessionTokens total ALREADY includes (host-side emission-time
       * accumulation). The renderer must NEVER re-apply a finish whose key
       * is in this set — whether it replays from the ring (the normal case)
       * or arrives uncovered (the finish-yielded-before-append window).
       * Present only alongside sessionTokens; bounded (the host keeps the
       * newest entries — anything older cannot still be in the ring).
       */
      countedSteps?: string[];
      contextUsage?: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" };
      /**
       * the SQLite-backed provider-usage audit slice
       * for THIS session (last completed step + honest totals + step count),
       * read from the durable provider_usage table — the record that
       * survives a host restart, unlike sessionTokens above (process
       * lifetime). Every field additive-optional: absent = older host / no
       * audit / nothing captured; the renderer changes nothing.
       */
      usageAudit?: {
        lastStep: WireUsageAuditStep | null;
        totals: WireUsageAuditTotals | null;
        totalSteps: number;
      };
      permission?: {
        orchestrate?: boolean;
        workspaceWriteInside?: boolean;
        deadline?: number;
        requestId: string;
        toolName: string;
        input: unknown;
        mode: PermissionMode;
        metadata: WireToolMeta;
      };
    }
  | {
      type: "approval_state";
      unattended: boolean;
      pending: { orchestrate?: boolean; requestId: string; toolCallId?: string; toolName: string; input: unknown; mode: PermissionMode; metadata: WireToolMeta; deadline?: number; workspaceWriteInside?: boolean } | null;
      /** While `unattended`: the ask that expired unanswered and armed the latch. Gone once a human is back. Absent from count-only updates. */
      expired?: WireExpiredApproval;
      /** While `unattended`: how many asks were denied without asking since the latch armed. Absent while 0. */
      deniedWhileUnattended?: number;
      /** Only on the reply to `approval_retry`: whether that request was approved once (false for a stale or non-approvable one). */
      retry?: { requestId: string; approved: boolean };
    }
  | {
      type: "permission_request";
      orchestrate?: boolean;
      workspaceWriteInside?: boolean;
      deadline?: number;
      requestId: string;
      toolCallId?: string;
      toolName: string;
      input: unknown;
      mode: PermissionMode;
      metadata: WireToolMeta;
    }
  | {
      type: "permission_settled";
      requestId: string;
      behavior: "allow" | "deny";
      origin: "ui" | "external" | "timeout" | "turn_cancelled" | "disconnect" | "shutdown";
    }
  | {
      type: "file_snapshot";
      toolCallId: string;
      path: string;
      phase: "before" | "after";
      content: string | null;
      truncated: boolean;
    } // content:null = unreadable / too large
  // trusted provider-usage audit list, sent ONLY in
  // response to a usage_audit_request (no zod, precedent context_breakdown).
  // No legacy/byte-locked flow emits one, so automation/replay snapshots stay
  // byte-identical. Core host only; a foreign host never answers.
  | {
      type: "usage_audit";
      /** Newest-first, bounded to the last 50 steps. */
      steps: WireUsageAuditStep[];
      totals: WireUsageAuditTotals | null;
    }
  | { type: "mode_changed"; mode: PermissionMode }
  // §3.7: host ack for `set_orchestrate` (trusted, no zod,
  // precedent mode_changed). Carries the resulting state so the renderer's
  // tab-scoped orchestrateActive stays in sync even across a reconnect.
  | { type: "orchestration_state"; connectionId: string; revision: number; enabled: boolean; available: boolean; posture: "off" | "on" | "transitioning" | "quarantined" }
  | { type: "orchestrate_changed"; enabled: boolean }
  | { type: "orchestrate_result"; requestId: string; connectionId?: string; outcome: "applied" | "rejected" | "unknown"; reason?: string; enabled?: boolean }
  | { type: "orchestrate_frame_diagnostic"; requestId: string; reason: "conflict" }
  | { type: "reasoning_effort_pending"; effort: ReasoningEffort | null }
  | { type: "reasoning_effort_changed"; effort: ReasoningEffort; requestId?: string; availableEffortLevels?: ReasoningEffort[] }
  // Slice P7.15 (F14): host acknowledges a `set_model` switch (trusted, no zod,
  // precedent mode_changed/reasoning_effort_changed). `reasoningEffort` is the
  // effort re-resolved for the NEW model (collapses to "off" on a non-reasoning
  // model); `availableEffortLevels` is absent when the new model is not
  // reasoning-capable (the UI then hides the effort segment). Emitted ONLY in
  // response to a `set_model` — no legacy/byte-locked flow sends one, so the
  // automation byte-snapshots stay untouched (design slice-P7.15-cut.md §2.5).
  // `imageInput` (W2, additive + optional, precedent
  // availableEffortLevels): the live image-input verdict re-read for the NEW
  // model, so the renderer can re-gate attachments upfront on a mid-session
  // vision -> non-vision switch. Absent (older host) = no model-level gating.
  | {
      type: "model_changed";
      requestId?: string;
      effortRequestId?: string;
      /** Budget and selected tier belong to this same model acknowledgement. */
      contextUsage?: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" };
      selectedReasoningEffort?: ReasoningEffort;
      requestedReasoningEffort?: ReasoningEffort;
      effortAdjustment?: { from: ReasoningEffort; to: ReasoningEffort };
      model: string;
      reasoningEffort: ReasoningEffort;
      availableEffortLevels?: ReasoningEffort[];
      imageInput?: boolean;
      /** slice C: the fallback verdict re-read for the NEW model, same precedent as `imageInput` above. */
      imageFallback?: boolean;
      /** the active model's context window is the assumed unknown-model fallback (128K). Additive + optional: absent = no hint. */
      contextWindowAssumed?: boolean;
    }
  | { type: "mode_change_rejected"; reason: string }
  // GitHub #14: the host visibly refused a `compact_request` (busy race after
  // the renderer checked idle, unsupported engine/child, relocation, or
  // shutdown) instead of silently dropping it. Trusted host->renderer, no zod
  // (only the untrusted UiToHostMessage direction is validated), precedent
  // mode_change_rejected above. `compact_request` itself stays payload-less.
  | { type: "compact_rejected"; reason: string }
  // Additive (manual-compaction review minor): an engine's capabilities can be
  // revoked MID-SESSION — the Codex app-server answers `thread/compact/start`
  // with -32601/-32000 only on first use, at which point the engine flips
  // `supportsManualCompact` off. The renderer learned the session-start
  // projection from host_ready and would keep offering `/compact` (every try
  // re-refused) until a reconnect re-read host_ready; this push re-advertises
  // the LIVE capabilities so the command disappears immediately. Trusted
  // host->renderer, no zod (only the untrusted UiToHostMessage direction is
  // validated), precedent engine_switched/engine_settings_changed.
  | { type: "engine_capabilities_changed"; capabilities: EngineCapabilitiesProjection }
  | { type: "engine_model_catalog_changed"; models: EngineModelChoice[] }
  // Codex-fixes (cut §3.3): host acknowledges a `set_engine_preset` or a
  // `set_model` for an engine with native controls — trusted, no zod, precedent
  // mode_changed/model_changed. `appliesFrom:"next_turn"` is the ONLY value today
  // (cut §2(d): preset/model changes apply to the next turn/start, never
  // mid-turn); a literal, not a boolean, so a future immediate-apply variant is
  // addable without breaking this shape. No legacy/byte-locked flow emits one
  // (core never builds an EnginePresentation with `permissions`), so
  // automation/replay snapshots stay byte-identical.
  //
  // `state` (additive, optional — B2-host carve-out) makes the ack TWO-PHASE,
  // because the app-server has no ack channel of its own: it never sends a
  // settings-updated notification (live fact L6), so there is nothing to relay.
  //   "pending" — the host validated the choice and recorded it; nothing has been
  //               sent to the server yet and the session still runs the old one.
  //   "applied" — a `turn/start` carrying the new values was ACCEPTED by the
  //               server. That acceptance is the only honest confirmation that
  //               exists; a phantom notification must never be invented for it.
  // Optional so an older renderer (and any future engine that applies settings
  // immediately) stays valid without it.
  | {
      type: "engine_settings_changed";
      imageInput?: boolean;
      imageFallback?: boolean;
      clearContextUsage?: boolean;
      model?: string;
      activePresetId?: string;
      effort?: string;
      fast?: boolean;
      deferredEffort?: boolean;
      state?: "pending" | "applied";
      appliesFrom: "next_turn";
    }
  // host acknowledges a successful in-place engine swap. Trusted
  // host->renderer, no zod (only the untrusted UiToHostMessage direction is
  // validated), precedent model_changed above. Emitted only AFTER the new
  // engine is live and the old one disposed, so receiving it means every later
  // message flows through the replacement engine.
  | { type: "context_usage_checkpoint"; contextUsage: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" } | null }
  | { type: "claude_restart_state"; available: boolean }
  | { type: "engine_switched"; requestId: string; engine: EngineId; previousEngine: EngineId; generation?: number; projection?: EngineSwitchProjection }
  // non-silent refusal for engine_switch_request — mirror of
  // rewind_result's failure shape (the UI must be able to show WHY the switch
  // did not happen: turn running, child attached, same engine, factory absent
  // or the factory's own error e.g. "codex not signed in").
  | { type: "engine_switch_failed"; requestId: string; reason: string; generation?: number }
  // Phase 4 slice 4.4-T (design feature-session-titles.md §4): emitted once
  // the heuristic derives a title from the first user message, and again if
  // the async tier-2 LLM refinement upgrades it. Like `mode_changed` above,
  // this host->renderer direction is trusted and carries no zod schema (only
  // the untrusted UiToHostMessage direction is validated).
  | { type: "title_changed"; title: string }
  // Slice 3.2 (design slice-3.2-cut.md §3.5): MCP server status snapshot. Host
  // emits it on status change and on UI bind (host sends the current snapshot,
  // mirroring the host_ready cascade). Sending/consuming is task 3.2.4; this
  // task adds only the additive variant. `McpServerStatus` is flat, serializable
  // data (strings/numbers/booleans), so no sanitizer branch is needed. Like the
  // other HostToUiMessage variants, this host->renderer direction is trusted and
  // carries no zod schema (only the untrusted UiToHostMessage direction does).
  | { type: "mcp_status"; servers: McpServerStatus[] }

  // git surface (no zod schema, mirror of mcp_status). `git_status` is buffered +
  // replayed and re-pushed on UI bind, so it survives a renderer reload; `status:
  // null` means git is unavailable in this workspace (not a git repository).
  // `git_result` is an ephemeral request/response (sendDirect only — it never
  // enters the replay ring buffer, so large diffs cannot balloon host memory).
  | { type: "git_status"; status: WireGitStatus | null }
  | { type: "git_result"; requestId: string; outcome: GitCommandOutcome }
  // Renderer Panels sub-slice A: trusted snapshot of LspManager.status().
  | { type: "lsp_status"; servers: LspServerStatus[] }
  // Renderer Panels sub-slice B: trusted static command-hook config list.
  | { type: "hooks_list"; hooks: CommandHookDeclaration[]; configError?: string }
  // the project folder's own spawn declarations are held until the
  // user decides (display-only rows; the answer goes back as a tab id + decision).
  | { type: "workspace_trust_required"; state: "unknown" | "changed"; workspace: string; items: WorkspaceTrustItemWire[] }
  // Renderer Panels sub-slice D: trusted background-task snapshots and output chunks.
  | { type: "task_list"; tasks: BackgroundTaskSnapshot[] }
  | { type: "task_output"; taskId: string; snapshot: BackgroundTaskSnapshot | null; newOutput: string }
  | { type: "claude_task_output"; taskId: string; requestId: string; sessionRef?: string }
  // Answer to claude_subagent_transcript_request; `unavailable` off the Claude engine. The host resolves the CLI's own subagent file.
  | { type: "claude_subagent_transcript"; requestId: string; toolCallId: string; result: ClaudeSubagentTranscriptResult }
  | { type: "task_kill_result"; requestId: string; ok: boolean; reason?: string }
  // slice 3 §2: trusted snapshot of the host's own live
  // background-children registry (host/child-session-port.ts). Pushed on
  // ui_ready (mirror of hooks_list/task_list) and in response to a
  // background_children_request; no zod schema (host->renderer direction).
  | { type: "background_children"; children: WireBackgroundChild[] }
  // slice 3 §2(a): trusted result of one background_child_cancel_request
  // (mirror of task_kill_result). `ok:false` covers an unknown/already-finished
  // childSessionId — not a refusal on the merits.
  | { type: "background_child_cancel_result"; requestId: string; ok: boolean; reason?: string }
  // Slice P7.8: trusted composite telemetry + repo-map status snapshot. Pushed
  // on ui_ready (after pushTaskList) and on turn teardown — never a pull

  | { type: "env_status"; status: WireEnvStatus }
  // Slice P7.17 (F12, design §2.2): trusted per-category context breakdown, sent
  // ONLY in response to a context_breakdown_request (no zod, precedent
  // model_changed). No legacy/byte-locked flow emits one, so automation/replay
  // snapshots stay byte-identical.
  | { type: "context_breakdown"; breakdown: WireContextBreakdown }
  // Slice P7.26/R2: trusted checkpoint timeline snapshot, sent ONLY in response to
  // a checkpoint_list_request (no zod, precedent context_breakdown). No legacy/
  // byte-locked flow emits one, so automation/replay snapshots stay byte-identical.
  | { type: "checkpoint_list"; checkpoints: WireCheckpointMeta[] }
  // Slice P7.26/R2: trusted result of one rewind_request. `conversationRestored`
  // drives the renderer's transcript-scoped clear (a truncated `session_history`
  // follows on the same port when true, in that order — design §1). `restoredPaths`
  // is the count of worktree files the file-restore touched (null when scope was
  // conversation-only or the rewind failed). Emitted ONLY in response to a
  // rewind_request — no legacy/byte-locked flow carries one.
  | {
      type: "rewind_result";
      requestId: string;
      ok: boolean;
      reason?: string;
      conversationRestored: boolean;
      restoredPaths: number | null;
      safetyCheckpointId?: string;
    }
  // slice 1/2: delivers a DETACHED child session's terminal report to
  // its parent. `text` is the FULL pre-formatted `<task-notification>` block
  // (@anycode/core's formatChildTaskNotification) — already XML-escaped and
  // length-capped; the renderer treats it as opaque prompt text and enqueues
  // it through the EXISTING P7.14 prompt queue (store.ts's applyHostMessage,
  // tab-registry.ts's maybeDrain), so it is sent right away if the parent is
  // idle or held until the current turn ends otherwise — no new turn-start
  // path is introduced by this message. Sent via `sendDirect` (UNBUFFERED),
  // deliberately not `emit`: a REPLAY-ring resend on renderer reconnect would
  // re-enqueue the same report under a FRESH `enqueuePrompt`-minted id every
  // time (no dedup possible). Reconnect-safety instead lives one level up
  // (slice 2): `id` — the spawning Agent tool_call id (`spawnToolCallId`),
  // stable across every re-delivery of THIS report — lets the renderer dedupe
  // at enqueue time (store.ts's `child_report` case) and lets the host's own
  // pending-report queue (child-report-queue.ts) track which reports are
  // still unacknowledged and re-`sendDirect` them on the NEXT `ui_ready`
  // (session.ts) if this attempt never reached a live renderer.
  | {
      type: "child_report";
      id: string;
      text: string;
      /**
       * Structured terminal metadata for the renderer's subagent-card patch
       * (additive): present only for reports emitted by a host that tracks
       * the child's final turn's finishReason; absent for stall notices,
       * cap notices, and reports from older host binaries.
       */
      childTerminal?: {
        status: "completed" | "max_turns" | "cancelled" | "error";
        durationMs: number;
        failureReason?: string;
        finalTurnFinishReason?: "length";
        /** cross-review F2: the child's ceiling summary (additive; absent when the ceiling never tripped). */
        ceiling?: ChildCeilingSummary;
      };
    }
  // slice C (plan §1.3): fires strictly AFTER a live recognizer-config
  // push (main's RecognizerConfigChanged, E1) has been COMMITTED
  // host-side — applied immediately while idle, or deferred to the very next
  // busy->idle boundary and applied there, last-pending-value-wins (mirrors
  // model_changed's own imageInput re-read, never a bare echo of the
  // endpoint's presence on the wire). Lets the composer re-gate attachments
  // without waiting for an unrelated model switch. No zod schema (host->
  // renderer direction, trusted, precedent mode_changed/title_changed).
  | { type: "image_fallback_changed"; imageFallback: boolean }
  | { type: "fatal"; message: string };

/** Minimal port abstraction — host logic is unit-tested over worker_threads MessageChannel. */
export interface WirePort {
  post(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): void;
  onClose(cb: () => void): void;
}

// ─────────────────────────────────────────────────────────────────────────
// zod schemas for incoming UiToHostMessage (host-side validation, MVP.3).
// Invalid/garbage input must be dropped silently with a warn-log — fail
// closed: junk can never grant a permission or start an unintended turn.
// One schema per message variant + a discriminated union, mirroring the
// UiToHostMessage type above 1:1.
// ─────────────────────────────────────────────────────────────────────────

const permissionModeSchema = z.enum(PERMISSION_MODES);

export const uiReadySchema = z
  .object({
    type: z.literal("ui_ready"),
    orchestrationProtocol: z.literal(1).optional(),
  })
  .strict();

export const userMessageSchema = z
  .object({
    type: z.literal("user_message"),
    requestId: z.string(),
    text: z.string(),
    orchestrate: z.literal("enable").optional(),
    fromQueue: z.literal(true).optional(),
    connectionId: z.string().min(1).max(128).optional(),
    images: z
      .array(
        z
          .object({
            mediaType: z.union([
              z.literal("image/png"),
              z.literal("image/jpeg"),
              z.literal("image/gif"),
              z.literal("image/webp"),
            ]),
            data: z.string().min(1).max(IMAGE_BASE64_MAX_CHARS),
            sourcePath: z.string().min(1).max(4096).optional(),
          })
          .strict(),
      )
      .max(IMAGE_MAX_PER_MESSAGE)
      .optional(),
    // slices 2+3 (merged): renderer-set only when draining a queued
    // detached-child report (QueuedPrompt.origin). Validated here like every
    // other untrusted field — and unlike slice 2's original reading, a mis-set
    // value is NOT display-only: it also suppresses's human-presence
    // signal (see the UiToHostMessage union's own doc), so fail-closed
    // validation here is load-bearing, not just defense in depth.
    origin: z.literal("system").optional(),
  })
  .strict();

export const cancelTurnSchema = z
  .object({
    type: z.literal("cancel_turn"),
  })
  .strict();

/** the "Retry now" control on a turn parked in "waiting for network". */
export const networkRetryNowSchema = z
  .object({
    type: z.literal("network_retry_now"),
  })
  .strict();

export const exitWorktreeSchema = z
  .object({
    type: z.literal("exit_worktree"),
    // The chrome action never exposes destructive removal; dirty removal stays
    // behind the tool permission flow and its explicit consent.
    cleanup: z.enum(["auto", "keep"]),
  })
  .strict();

export const permissionResponseSchema = z
  .object({
    type: z.literal("permission_response"),
    requestId: z.string(),
    behavior: z.enum(["allow", "deny"]),
    updatedInput: z.unknown().optional(),
    // Slice 2.2 (additive, strict-safe): absent -> old renderer valid; present ->
    // { pattern? } drives always-allow persistence (host consumes it in 2.2.3).
    remember: z.object({ pattern: z.string().optional() }).optional(),
  })
  .strict();

export const setModeSchema = z
  .object({
    type: z.literal("set_mode"),
    mode: permissionModeSchema,
  })
  .strict();

export const setReasoningEffortSchema = z.object({
  type: z.literal("set_reasoning_effort"),
  effort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  requestId: z.string().min(1).max(128).optional(),
}).strict();

// §3.7: untrusted set_orchestrate. Mirror of setModeSchema —
// literal + boolean, strict; nothing else rides. Fail-closed in route().
export const setOrchestrateSchema = z
  .object({
    type: z.literal("set_orchestrate"),
    enabled: z.boolean(),
    requestId: z.string().min(1).max(128).optional(),
    connectionId: z.string().min(1).max(128).optional(),
  })
  .strict();

// Slice P7.15 (F14): untrusted set_model. Mirror of the CLI /model ambiguity
// rules — a non-empty id with no internal whitespace; the Session route applies
// the trim + whitespace check too (defense in depth), but bounding length here
// keeps a hostile renderer from shipping a megabyte string. Fail-closed: junk
// is dropped in route() before any switch happens.
export const setModelSchema = z
  .object({
    type: z.literal("set_model"),
    model: z.string().min(1).max(256),
    requestId: z.string().min(1).max(128).optional(),
  })
  .strict();

// Codex-fixes (cut §3.3): untrusted set_engine_preset. Mirrors
// setModelSchema's bounded-length discipline (defense in depth — the route()
// handler is the actual membership-against-the-engine's-own-table authority,
// cut §2(d) "host-authoritative"); a hostile renderer cannot ship more than a
// short id string, let alone a raw policy/config object.
export const setEnginePresetSchema = z
  .object({
    type: z.literal("set_engine_preset"),
    presetId: z.string().min(1).max(128),
  })
  .strict();

export const setEngineEffortSchema = z
  .object({ type: z.literal("set_engine_effort"), effort: z.string().min(1).max(32) })
  .strict();

/** Renderer selection only. Paths, credentials and runtime options are resolved by main. */
export const engineSwitchTargetSchema = z.discriminatedUnion("engine", [
  z.object({ engine: z.literal("core"), model: z.string().min(1).max(128), connectionId: z.string().min(1).max(128) }).strict(),
  z.object({ engine: z.literal("codex"), model: z.string().min(1).max(128), codexProfileId: z.string().min(1).max(128).optional() }).strict(),
  z.object({ engine: z.literal("claude"), model: z.string().min(1).max(128) }).strict(),
]);
export type EngineSwitchTarget = z.infer<typeof engineSwitchTargetSchema>;

// untrusted engine_switch_request. Mirrors setEnginePresetSchema's
// bounded-length discipline; `engine` is validated against ENGINE_IDS (the same
// table isEngineId uses) so a hostile renderer cannot ship an unknown engine id,
// let alone a raw factory/config object. The host re-checks id validity against
// the live factory at route() time.
export const engineSwitchRequestSchema = z
  .object({
    type: z.literal("engine_switch_request"),
    requestId: z.string().min(1).max(128),
    engine: z.enum(ENGINE_IDS),
    model: z.string().min(1).max(128).refine(value => value.trim().length > 0),
    generation: z.number().int().positive().optional(),
    connectionId: z.string().min(1).max(128).optional(),
    codexProfileId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(value => (value.engine === "core" || value.connectionId === undefined) && (value.engine === "codex" || value.codexProfileId === undefined));

// ── git (slice 5.7): untrusted UiToHostMessage side; semantics FROZEN incl. caps.
// DRIFT-LOCK: GIT_DIFF_TARGETS is the single source of truth for the diff.target
// enum AND is `satisfies readonly GitDiffTarget[]`, so if core renames/removes a
// GitDiffTarget this file fails to typecheck; the paired `never` assertion below
// fails to typecheck if core ADDS one — either direction is caught at compile time.
const GIT_DIFF_TARGETS = ["head", "staged", "worktree"] as const satisfies readonly GitDiffTarget[];
// `[T] extends [never]` (tuple-wrapped to defeat distribution) is `true` iff the
// tuple above already covers every GitDiffTarget; a new core target makes Exclude
// non-`never` and forces the type to `never`, so this line stops compiling.
const _gitDiffTargetExhaustive: [Exclude<GitDiffTarget, (typeof GIT_DIFF_TARGETS)[number]>] extends [never]
  ? true
  : never = true;
void _gitDiffTargetExhaustive;

const gitCommandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("refresh") }).strict(),
  z.object({ op: z.literal("branches") }).strict(),
  z.object({ op: z.literal("log"), limit: z.number().int().min(1).max(500).optional() }).strict(),
  z
    .object({
      op: z.literal("diff"),
      target: z.enum(GIT_DIFF_TARGETS).optional(),
      path: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  z.object({ op: z.literal("switch_branch"), name: z.string().min(1).max(512) }).strict(),
  z.object({ op: z.literal("create_branch"), name: z.string().min(1).max(512), switch: z.boolean().optional() }).strict(),
  z.object({ op: z.literal("stage"), paths: z.array(z.string().min(1).max(4096)).min(1).max(1000) }).strict(),
  z.object({ op: z.literal("unstage"), paths: z.array(z.string().min(1).max(4096)).min(1).max(1000) }).strict(),
  z.object({ op: z.literal("stage_all") }).strict(),
  z.object({ op: z.literal("commit"), message: z.string().min(1).max(10_000) }).strict(),
  // ── destructive tail (slice 5.8, design slice-5.8-cut.md §2.3): `confirmed: z.literal(true)`
  // makes every destructive op INEXPRESSIBLE without an explicit confirm. confirmed:false /
  // absence / "true" / 1 / any extra key under .strict() fails closed BEFORE any spawn (§6#5).
  z
    .object({
      op: z.literal("discard"),
      paths: z.array(z.string().min(1).max(4096)).min(1).max(1000),
      confirmed: z.literal(true),
    })
    .strict(),
  z
    .object({
      op: z.literal("stash_push"),
      message: z.string().min(1).max(10_000).optional(),
      includeUntracked: z.boolean().optional(),
      confirmed: z.literal(true),
    })
    .strict(),
  z.object({ op: z.literal("stash_pop"), confirmed: z.literal(true) }).strict(),
  z.object({ op: z.literal("reset"), mode: z.enum(["mixed", "hard"]), confirmed: z.literal(true) }).strict(),
]);

export const gitCommandMessageSchema = z
  .object({
    type: z.literal("git_command"),
    requestId: z.string().min(1).max(128),
    command: gitCommandSchema,
  })
  .strict();

export const lspStatusRequestSchema = z
  .object({
    type: z.literal("lsp_status_request"),
  })
  .strict();

// payload-less restart request (mirror of
// lspStatusRequestSchema). Untrusted ui->host direction, so it rides zod even
// though it carries no data — fail-closed on any extra key under .strict().
export const lspRestartRequestSchema = z
  .object({ type: z.literal("lsp_restart_request") })
  .strict();

// Slice P7.17 (F12): payload-less breakdown request (mirror of
// lspStatusRequestSchema). Untrusted ui->host direction, so it rides zod even
// though it carries no data — fail-closed on any extra key under .strict().
export const contextBreakdownRequestSchema = z
  .object({
    type: z.literal("context_breakdown_request"),
  })
  .strict();

// payload-less usage-audit request (mirror of
// contextBreakdownRequestSchema). Untrusted ui->host direction, so it rides
// zod even though it carries no data — fail-closed on any extra key.
export const usageAuditRequestSchema = z
  .object({
    type: z.literal("usage_audit_request"),
  })
  .strict();

// payload-less manual-compaction request (mirror of
// contextBreakdownRequestSchema). Fail-closed on any extra key under .strict().
export const compactRequestSchema = z
  .object({
    type: z.literal("compact_request"),
  })
  .strict();

export const taskListRequestSchema = z
  .object({
    type: z.literal("task_list_request"),
  })
  .strict();

export const taskOutputRequestSchema = z
  .object({
    type: z.literal("task_output_request"),
    taskId: z.string().min(1).max(128),
  })
  .strict();

export const taskKillRequestSchema = z
  .object({
    type: z.literal("task_kill_request"),
    requestId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    confirmed: z.literal(true),
  })
  .strict();

// Slice P7.26/R2: payload-less checkpoint-list request (mirror of
// lspStatusRequestSchema). Fail-closed on any extra key under .strict().
export const checkpointListRequestSchema = z
  .object({
    type: z.literal("checkpoint_list_request"),
  })
  .strict();

// Slice P7.26/R2: untrusted rewind request. Non-empty requestId/checkpointId +
// a scope enum; bounded lengths keep a hostile renderer from shipping a megabyte
// id. Fail-closed: junk is dropped in route() before any store/git spawn.
export const rewindRequestSchema = z
  .object({
    type: z.literal("rewind_request"),
    requestId: z.string().min(1).max(128),
    checkpointId: z.string().min(1).max(128),
    scope: z.enum(["both", "files", "conversation"]),
  })
  .strict();

// slice 2: untrusted ack for ONE `child_report` — see that
// HostToUiMessage variant's own doc for the id's provenance (spawnToolCallId).
export const childReportAckSchema = z
  .object({
    type: z.literal("child_report_ack"),
    id: z.string().min(1).max(256),
  })
  .strict();

// slice 3 §2: payload-less background-children list request (mirror
// of taskListRequestSchema). Fail-closed on any extra key under .strict().
export const backgroundChildrenRequestSchema = z
  .object({
    type: z.literal("background_children_request"),
  })
  .strict();

// slice 3 §2(a): untrusted background-child cancel request (mirror
// of taskKillRequestSchema). `childSessionId` is capped at CHILD_ID_MAX_CHARS
// — the exact bound `shared/child-sessions.ts`'s own `isValidChildId` enforces
// on every childSessionId this system ever mints, reused here rather than
// re-derived so the two sides of "what a valid id looks like" never drift.
export const backgroundChildCancelRequestSchema = z
  .object({
    type: z.literal("background_child_cancel_request"),
    requestId: z.string().min(1).max(128),
    childSessionId: z.string().min(1).max(CHILD_ID_MAX_CHARS),
  })
  .strict();

export const backgroundAgentRequestSchema = z.object({
  type: z.literal("background_agent_request"),
  spawnToolCallIds: z.array(z.string().min(1).max(CHILD_ID_MAX_CHARS)).min(1).max(24),
}).strict();

/** Discriminated union validating any incoming UiToHostMessage; unknown `type` values fail closed. */
export const uiToHostMessageSchema = z.discriminatedUnion("type", [
  uiReadySchema,
  userMessageSchema,
  z.object({ type: z.literal("steer_message"), requestId: z.string(), text: z.string().min(1).max(32000) }).strict(),
  cancelTurnSchema,
  networkRetryNowSchema,
  exitWorktreeSchema,
  permissionResponseSchema,
  z.object({ type: z.literal("approval_recover") }).strict(),
  z.object({ type: z.literal("approval_retry"), requestId: z.string().min(1).max(200), prompt: z.string().min(1).max(4000) }).strict(),
  z.object({ type: z.literal("approval_visibility"), requestId: z.string(), visible: z.boolean() }).strict(),
  setModeSchema,
  setReasoningEffortSchema,
  setOrchestrateSchema,
  setModelSchema,
  setEnginePresetSchema,
  setEngineEffortSchema,
  z.object({ type: z.literal("set_engine_fast"), fast: z.boolean() }).strict(),
  engineSwitchRequestSchema,
  z.object({ type: z.literal("runtime_input_discard"), turnId: z.string().min(1).max(128) }).strict(),
  gitCommandMessageSchema,
  lspStatusRequestSchema,
  lspRestartRequestSchema,
  contextBreakdownRequestSchema,
  usageAuditRequestSchema,
  z.object({ type: z.literal("claude_commands_request"), requestId: z.string().min(1).max(128) }).strict(),
  compactRequestSchema,
  z.object({ type: z.literal("claude_restart_request") }).strict(),
  taskListRequestSchema,
  taskOutputRequestSchema,
  z.object({ type: z.literal("claude_task_output_request"), taskId: z.string().min(1).max(128), requestId: z.string().min(1).max(128) }).strict(),
  z.object({ type: z.literal("claude_subagent_transcript_request"), requestId: z.string().min(1).max(128), toolCallId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict(),
  taskKillRequestSchema,
  checkpointListRequestSchema,
  rewindRequestSchema,
  childReportAckSchema,
  backgroundChildrenRequestSchema,
  backgroundChildCancelRequestSchema,
  backgroundAgentRequestSchema,
]);
