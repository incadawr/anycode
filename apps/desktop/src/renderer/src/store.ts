import type { ClaudeSubagentTranscriptResult } from "../../shared/claude-subagent-transcript.js";
import type { ClaudeCommandRow } from "../../shared/claude-commands.js";
import { type AgentDisplayCard, agentMessageText } from "../../shared/communication.js";
import type { AgentDelivery } from "../../shared/communication.js";
/**
 * Renderer zustand store. FROZEN shape (design/phase-mvp.md §5) — MVP.1
 * fixed the state contract and a skeletal reducer over HostToUiMessage so
 * MVP.4 (full transcript accumulation, rAF delta batching) and MVP.5
 * (permission modal / diff view) could build against a stable shape in
 * parallel. MVP.4 fills in the `agent_event` branch (transcript
 * accumulation) and adds the rAF delta-batching infrastructure below; the
 * state shape and the four MVP.1 actions (`applyHostMessage`,
 * `setAwaitingPort`, `setHostExited`, `reset`) are unchanged.
 *
 * Wave-1 revision: adds the `error`
 * transcript block (mid-stream provider errors keep their detail visible),
 * the one-slot `notice` channel + `setNotice` (turn_rejected /
 * mode_change_rejected / non-ui permission_settled feed it; the toast
 * component itself is MVP.5), `setAwaitingHostReady` (handshake phase),
 * and `appendUserText` (transcript writes go through the reducer, not raw
 * setState). No fields or actions were removed or reshaped.
 *
 * MVP.5 fills in the `file_snapshot` branch (`patchFileSnapshot` below):
 * before/after snapshots are attached to the matching `tool_call` block's
 * `snapshots.<phase>` by `toolCallId`, merging so one phase never clobbers
 * the other. Purely a reducer-internal addition — no new state fields or
 * actions, same as MVP.4's `agent_event` fill-in above.
 *
 * Task 1.9 (design §2.12) fills in the Phase 1 context/retry branch that MVP
 * left as a documented no-op: `compaction_start`/`compaction_end`/
 * `microcompact` and `stream_retry` now feed the existing one-slot `notice`
 * channel (additive `NoticeKind` variants — the toast component and its
 * dismiss contract are unchanged), and `context_usage` lands in a new
 * `contextUsage` status-bar field. Everything else (the frozen shape, the
 * other four MVP.1 actions, the exhaustiveness guard) is untouched.
 *
 * Task 2.1.5 (design/phase-2.md §3.3) fills in the `session_history` branch
 * that 2.1.1 left as a documented no-op: `projectHistoryToBlocks` (below)
 * projects a resumed session's persisted `WireHistoryItem[]` into
 * `TranscriptBlock[]` per the §3.3 mapping, and the reducer merges the result
 * into `transcript` deduped by block id (so a second `session_history` for
 * items already hydrated — e.g. a respawn re-sending the same boot snapshot —
 * never duplicates blocks). `truncated: true` raises a notice on the same
 * one-slot channel (additive `NoticeKind` variant, same pattern as task 1.9).
 *
 * Task 3.1.4 (design/phase-3.md §3.3/§4.2) fills in the `subagent_*` branch
 * that 3.1.1 left as a documented no-op: a new `subagent: SubagentSubStatus |
 * null` field on the `tool_call` variant of `TranscriptBlock` (default null
 * everywhere a tool_call block is created) tracks a child subagent's coarse
 * progress keyed by `toolCallId` — start seeds it, progress refreshes the
 * counters, end fills the terminal status. Purely additive: no existing
 * field, action, or the frozen five-kind `TranscriptBlock` union changes.
 *
 * Task 3.2.4 (design/slice-3.2-cut.md §6) fills in the `mcp_status` branch
 * that 3.2.1 left as a documented no-op: a new `mcpServers: McpServerStatus[]`
 * field (part of the session slice, so it resets alongside
 * turn/transcript/permission/notice/contextUsage on `reset()`/a respawned
 * `host_ready` — a fresh host process boots its own McpManager, whose bind-
 * time status snapshot supersedes whatever the dead host last reported)
 * simply mirrors the latest `McpServerStatus[]` snapshot the host sends —
 * SettingsScreen (task 3.2.4) is the sole reader.
 *
 * Task 3.4.5 (design/slice-3.4-cut.md §6) fills in the five `workflow_*`
 * branches that 3.4.1 left as a documented no-op passthrough: a new
 * `workflow: WorkflowSubStatus | null` field on the `tool_call` variant of
 * `TranscriptBlock` (default null everywhere a tool_call block is created,
 * mirroring `subagent`) tracks a Workflow tool call's coarse DAG progress
 * keyed by `toolCallId` — `workflow_start` seeds it, `workflow_step_start`
 * refreshes a step entry, `workflow_step_progress` refreshes a step's
 * counters, `workflow_step_activity` appends a row to the run-wide activity
 * lane, `workflow_step_end` settles that step, and `workflow_end` fills the
 * run-level terminal status. Purely additive: no existing field, action, or
 * the frozen five-kind `TranscriptBlock` union changes.
 *
 * slice S3 revises the `workflow_start`/`workflow_step_start` pair
 * above: `workflow_start` now PREFILLS `steps` with every step of the run's
 * graph (not `steps: []`), so the card holds all N steps before the first one
 * launches; `workflow_step_start` UPDATES the matching prefilled entry in
 * place rather than appending. See `WorkflowStepStatus`/`WorkflowSubStatus`'s
 * own doc comments below for the full per-field semantics.
 *
 * Codex-fixes (B2-ui, cut §2(k).3/§3.3) fills in the
 * `engine_settings_changed` branch that B2-host's contracts left as a
 * documented no-op: `pendingEngineChange` (new session-slice field) tracks a
 * `set_model`/`set_engine_preset` the host has ACCEPTED
 * (`engine_settings_changed{state:"pending"}`) but not yet APPLIED. There is
 * no server ack channel of its own for a pre-turn override, so host/session.ts
 * answers in two phases on this SAME message: `state:"pending"` the instant
 * it validates+records the choice, then a separate `state:"applied"` once a
 * `turn/start` carrying it was actually accepted by the server (its
 * `onSettingsApplied` hook) — that second message is the authoritative
 * "actually active now" signal this reducer folds into
 * `engine.model.current`/`engine.permissions.activePresetId`, clearing the
 * matching pending field(s) in the SAME atomic `set()`. (`model_changed`, the
 * pre-existing core `set_model` ack, stays core-only in practice — an engine
 * session with its own catalog routes `set_model` entirely through
 * `engine_settings_changed` instead, host/session.ts's own routing.) Also
 * fills the `engine_notice` AgentEvent branch (cut §2(k).2's drift warning:
 * the server's effective posture came back weaker than the persisted preset
 * claims) into the existing one-slot notice/toast channel — "surface it,
 * don't swallow it" — via one additive `NoticeKind` variant.
 */
import type { RolesDraft } from "./role-editor-model.js";
import type { ProviderConnection } from "../../shared/settings.js";
import { create } from "zustand";
import type {
  AssistantPart,
  BackgroundTaskSnapshot,
  CodexRateLimitsWire,
  CommandHookDeclaration,
  CompactionRecord,
  GitBranchInfo,
  GitCommitInfo,
  GitDiffTarget,
  ImageAttachment,
  LspServerStatus,
  McpServerStatus,
  PermissionMode,
  ReasoningEffort,
  ReplCallSnapshot,
  ReplSnapshot,
  TokenUsage,
  ToolCallStatus,
  ToolResultPart,
  ToolResultPresentation,
} from "@anycode/core";
import type {
  GitCommand,
  GitCommandOutcome,
  HostToUiMessage,
  SerializedError,
  WireAgentEvent,
  WireBackgroundChild,
  WireCheckpointMeta,
  WireContextBreakdown,
  WireEnvStatus,
  WireGitStatus,
  WireHistoryItem,
  WireExpiredApproval,
  WireToolMeta,
  WireUsageAuditStep,
  WireUsageAuditTotals,
  EnginePresentation,
  EngineSwitchTarget,
  ShellCapabilitiesProjection,
} from "../../shared/protocol.js";
import { stripReminderBlocks } from "./transcript-sanitize.js";
import { type UsageLimitNotice } from "./provider-notices.js";
import { saveConnectionSwitch, type ConnectionSwitchRecord } from "./provider-switch-log.js";
import { decodeSubagentCardSnapshot, isSubagentHandoff, projectSubagentCard } from "./subagent-card.js";
import { countRunningBackgroundChildren } from "./background-children.js";
import { badgeTaskCount } from "./claude-background-tasks.js";
import { isOutcomeLost } from "./child-layout.js";
import { appendTranscriptBlock, reuseTranscriptToolCalls } from "./transcript-tool-calls.js";
import { dismissFailedChild, recordFailedChild } from "./failed-background-children.js";
import { decodeWorkflowCardSnapshot, projectWorkflowCard } from "./workflow-card.js";
// the global settings-store (NOT part of DesktopState) — the
// provider_quota case projects the observation onto its snapshot's matching
// connection `lastQuota` so the connect card updates live.
import { useSettingsStore } from "./settings-store.js";
import type { WorkspaceTrustItemWire } from "../../shared/workspace-trust.js";

/** the pending project-trust question shown for a tab. */
export interface WorkspaceTrustRequest {
  state: "unknown" | "changed";
  workspace: string;
  items: WorkspaceTrustItemWire[];
}

/** Host's engine-switch announcement sentinel (mirrors host/engine-switch.ts ENGINE_SWITCH_TURN_ID). */
const ENGINE_SWITCH_NOTICE_TURN_ID = "engine-switch";
const MANUAL_COMPACTION_TURN_ID = "manual-compaction";

/** Lifecycle of the renderer<->host port itself, independent of the agent turn lifecycle. */
export type ConnectionPhase = "awaiting_port" | "awaiting_host_ready" | "ready" | "host_exited";

export interface PendingEngineSwitch { requestId: string; generation: number; target: EngineSwitchTarget }

export interface TurnState {
  /**
   * `"compacting"` is a MANUAL conversation compaction running
   * BETWEEN turns: the host holds its own `busy` flag for the duration, so
   * every renderer idle predicate (`shouldEnqueue` and therefore
   * `modelPickDisabled`/`engineControlDisabled`, the prompt-queue drainer)
   * must read the session as not-idle — a prompt typed now has to queue, not
   * race the swap. It is set and cleared ONLY by `compaction_start`/
   * `compaction_end` observed while the turn is otherwise idle; an AUTO
   * compaction inside a running turn never touches it (the turn already
   * owns the status, and stealing it would flip the turn to idle early).
   * `turnId`/`requestId` stay null throughout: no turn is open.
   */
  status: "idle" | "running" | "compacting";
  turnId: string | null;
  requestId: string | null;
  startedAt?: number;
}

/**
 * "The session is occupied" — the one predicate behind the Stop button,
 * Esc-to-interrupt and the `turn.interrupt` action. Both non-idle
 * statuses qualify: a running turn AND a manual compaction are host-side
 * `busy` phases that a `cancel_turn` aborts (Session.onCancel aborts whatever
 * controller is parked in `this.abort`, host/session.ts). Distinct from
 * `shouldEnqueue`, which additionally covers the drained-but-unacked
 * `queueInFlight` window; a send has to be conservative there, an interrupt
 * has nothing to interrupt.
 */
export function isSessionBusy(status: TurnState["status"]): boolean {
  return status !== "idle";
}

/** Tool-call transcript card status: proposed (awaiting dispatch/permission) -> running -> terminal outcome. */
export type ToolCallCardStatus = "proposed" | "running" | ToolCallStatus;

export interface ToolCallSnapshot {
  content: string | null;
  truncated: boolean;
}

type ReplChildCall = Pick<ReplCallSnapshot, "callId" | "toolName" | "input"> | ReplCallSnapshot;
type ClaudeBashOutcome = NonNullable<ToolResultPresentation["claudeBashOutcome"]>;

function decodeClaudeBashOutcome(toolName: string, value: { status?: unknown; summary?: unknown } | undefined): ClaudeBashOutcome | undefined {
  if (toolName !== "Bash" || (value?.status !== "completed" && value?.status !== "failed" && value?.status !== "stopped" && value?.status !== "unknown")) return undefined;
  return { status: value.status, ...(typeof value.summary === "string" ? { summary: value.summary } : {}) };
}

const REPL_CHILD_TOOLS = new Set(["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
const REPL_CHILD_STATUSES = new Set(["success", "error", "invalid_input", "denied", "timed_out", "cancelled", "max_turns"]);

function decodeReplSnapshot(toolName: string, value: ReplSnapshot | undefined): ReplSnapshot | undefined {
  if (toolName !== "REPL" || typeof value?.code !== "string" || !Array.isArray(value.calls)) return undefined;
  const calls = new Map<string, ReplCallSnapshot>();
  for (const call of value.calls.slice(0, 64)) {
    if (typeof call?.callId !== "string" || !REPL_CHILD_TOOLS.has(call.toolName) ||
      !REPL_CHILD_STATUSES.has(call.status) || !Number.isFinite(call.durationMs) || call.durationMs < 0 ||
      (call.outputPreview !== undefined && typeof call.outputPreview !== "string") ||
      !call.input?.fields || typeof call.input.fields !== "object" || Array.isArray(call.input.fields)) continue;
    calls.set(call.callId, call);
  }
  return { code: value.code.slice(0, 32 * 1024), calls: [...calls.values()] };
}

/**
 * Sub-status of an Agent tool call's child subagent loop (design §3.3/§4.2,
 * task 3.1.4), keyed onto the Agent tool_call block by `toolCallId`.
 * `subagent_start` seeds it (turns/toolCalls at 0, `activity` empty,
 * `activityDropped` 0, `final` null, `engine` from the event or null — the
 * card shows a spinner while `final` is null); `subagent_progress` refreshes
 * the counters; `subagent_activity` appends a live per-child-tool row (slice
 * P7.18/F16b, ring-capped — see `SUBAGENT_ACTIVITY_RING`); `subagent_attention`
 * toggles `waiting` (session-tier children only, CUT-S2 §2.5);
 * `subagent_end` fills `final`, flipping the card to the terminal status. The
 * full child result/text is NOT here — it arrives capped in the ordinary
 * `tool_result` that settles this same tool_call (design §3.3: no nested
 * stream forwarding).
 */
export interface SubagentSubStatus {
  agentType: string;
  description: string;
  claudeBackgroundStartedAt?: number;
  /** Resolved child model id; null when the child inherited the parent's model. */
  model: string | null;
  /**
   * The model the PARENT was running at spawn, present only for an inherited
   * child (see `model`). It is the historical fact the card shows once the
   * parent switches models or the session is resumed: without it a settled
   * card would re-label itself with whatever model the tab is on NOW. Absent
   * on legacy persisted cards and for children that named their own model.
   */
  parentModel?: string;
  /**
   * Set only for an engine persona (md-profile `engine:`) — a one-shot
   * foreign CLI run (Codex or Claude Code) in place of an in-process child;
   * null for an in-process child AND for a legacy transcript replayed from
   * before `subagent_start` carried this field (R5, wave2-cut §1.4/
   * §5.4 — never inferred from `agentType`). Read by
   * `formatSubagentCounters` (ToolCallCard.tsx) to label/adjust the counter
   * line per engine.
   */
  engine: "codex" | "claude" | null;
  turns: number;
  toolCalls: number;
  lastTool: string | null;
  /** Live per-child-tool activity feed rows, oldest first, ring-capped at `SUBAGENT_ACTIVITY_RING`. */
  activity: { toolName: string; summary: string }[];
  /** Count of activity rows dropped from the front of the ring once the cap was exceeded (honest overflow counter, not a wire field). */
  activityDropped: number;
  /**
   * the provider's model claim as seen LIVE on `subagent_progress`
   * (first response frame onward). Live-only: the persisted card and the
   * settled `final.responseModel` supersede it once the run ends. Absent
   * until observed; never erased by a later progress that lacks it.
   */
  responseModel?: string;
  final: {
    status: "completed" | "max_turns" | "cancelled" | "error";
    claudeProvisional?: Extract<WireAgentEvent, { type: "subagent_end" }>["claudeProvisional"];
    durationMs: number;
    failureReason?: string;
    /**
     * Provider-reported model id read off the child's port after its final
     * model call (raw wire claim). Absent for engine children,
     * session-tier children, inherited-port children, and providers exposing
     * no raw claim. This is the provider's CLAIM, not proof of serving.
     */
    responseModel?: string;
    /** Present only when the child's final turn_end carried finishReason "length" (output-token ceiling cut). */
    finalTurnFinishReason?: "length";
    /**
     * the child's turn-ceiling summary (rounds granted, turns
     * granted, and the refusal reason that ended the ladder when it ended on
     * one). Lets the UI tell "budget too small" from a hard stop. Absent on
     * legacy replays and runs that never tripped the ceiling.
     */
    ceiling?: {
      rounds: number;
      grantedTurns: number;
      lastRefusal?: string;
    };
  } | null;
  /**
   * PRESENCE, not value, is the signal: `true` while a session-tier child
   * session is blocked on a permission ask, and the key is ABSENT — never
   * `false` — the moment the ask is answered or the card settles. A single
   * encoding is load-bearing here (CUT-S2 §2.5 review finding 2):
   * both `patchSubagentAttention(false)` and `patchSubagentEnd`'s settle
   * strip the key in the SAME way, so any reader — including the future
   * badge-priority VM (CUT-S2 §2.5) — can test `"waiting" in subagent`
   * (or truthiness) and get the right answer either way. Typed `?: true`
   * rather than `?: boolean` so a value-based `waiting === false` write can
   * never even compile. Absent for inline subagents and for cards hydrated
   * from the durable S1 snapshot (attention is transient live-only state the
   * snapshot never carries — CUT-S1 §2.1, CUT-S2 §2.5).
   */
  waiting?: true;
  /**
   * PRESENCE-encoded (`?: true`, same discipline as `waiting` above): set
   * ONLY by `projectSubagentCard` when the terminal S1 snapshot's
   * `target.kind === "session"` — i.e. this Agent call spawned a session-tier
   * child (CUT-S2 §2.5/§10.8). Live subagent_* patches never set it
   * (the live Open path resolves through the child relation-store instead);
   * inline cards and legacy hydrations never have the key.
   */
  sessionChild?: true;
  /**
   * Live stall report (follow-up slice): set ONLY by the
   * `subagent_stalled` AgentEvent while the child is unsettled; carries the
   * detector's own fields verbatim — never inferred. Cleared (key removed)
   * by the next `subagent_progress`, `subagent_activity`, or `subagent_end`
   * update on the same card: any confirmed sign of life ends the stall.
   * Absent on settled cards — a stall after `final` is a no-op (terminal
   * replay guard).
   */
  stalled?: {
    silentMs: number;
    lastActivity?: string;
    waitingForApproval: boolean;
  };
}

/** Ring cap for `SubagentSubStatus.activity` (design slice-P7.18-cut.md §4 W2): oldest row drops, `activityDropped` increments. Renderer-side bound independent of the core's own per-run emission cap. */
export const SUBAGENT_ACTIVITY_RING = 100;

/**
 * Coarse progress of one DAG step within a running Workflow tool call
 * (design/slice-3.4-cut.md §2.3/§6, task 3.4.5). slice S3:
 * `workflow_start` now PREFILLS this array with every step of the run's
 * graph (`started`/`running` both false, `final` null), so the array order
 * is `workflow_start`'s own definition order — NOT arrival order of
 * `workflow_step_start` as it used to be. `workflow_step_start` UPDATES the
 * matching entry in place (`started: true`) rather than appending;
 * `workflow_step_running` sets `running: true`; `workflow_step_progress`
 * refreshes the counters; `workflow_step_end` fills `final` (which can now
 * arrive for a step that never started at all — a fail-fast "skipped"
 * terminal, engine.ts's own synthetic outcome for a never-launched step).
 */
export interface WorkflowStepStatus {
  stepId: string;
  agentType: string;
  /** The step's declared dependencies (slice S3), straight off the
   *  run's graph — used to lay the checklist out by dependency level rather
   *  than trust this array's own order (see `orderStepsByDependency` in
   *  ToolCallCard.tsx), since a definition may legally declare a step before
   *  the steps it depends on. */
  dependsOn: readonly string[];
  turns: number;
  toolCalls: number;
  lastTool: string | null;
  /**
   * The step's token spend (slice S2), cumulative since that step
   * started. `null` means the tier reported none at all — engine and
   * session-tier children surface no spend, and a card must show nothing there
   * rather than a zero it cannot vouch for. Wire events REPLACE this value;
   * an event that omits it leaves the last known number standing rather than
   * erasing it.
   */
  usage: TokenUsage | null;
  /** `workflow_step_start` observed (slice S3). False means the step
   *  has never been scheduled (no `workflow_step_start`) — its dependencies
   *  aren't all satisfied yet, or launches are frozen (fail-fast/
   *  cancellation) and never will be. Whether the CHILD itself ever launched
   *  is a separate question this field does not answer: a synthetic
   *  pre-check throw (`errorOutcome()`) still emits `step_start`
   *  before settling, so `started: true` and `final.unlaunched: true` are
   *  both legally true on the same step. The fact of launch lives on the
   *  terminal — absence of `final.unlaunched` once settled. */
  started: boolean;
  /** `workflow_step_running` observed (slice S3): the step cleared
   *  the shared subagent semaphore and its child is actually executing. A
   *  step with `started: true` but `running: false` is honestly "queued" —
   *  `started` alone cannot tell the two apart (§B7: step_start fires before
   *  the engine ever touches the semaphore). */
  running: boolean;
  final: {
    status: "completed" | "max_turns" | "cancelled" | "error" | "skipped";
    durationMs: number;
    /**
     * the runtime's own reason the step did not complete, present
     * only for `error`/`max_turns` (never `completed`/`skipped`/`cancelled`
     * — `cancelled`'s last-finished-turn text is not a cause, see
     * `workflow/step-failure.ts`). `kind` labels what `text` IS: an error
     * message, or a partial output the child never finished. `truncated` is
     * the DISJUNCTION of the wire's own bit and this card's local byte cap
     * (`workflow-card.ts`'s decoder does the same for a hydrated card) — a
     * record that arrives already marked truncated must never look whole
     * again just because it also happens to fit under the local cap.
     */
    failure?: { kind: "error" | "degenerate" | "max_turns"; text: string; truncated: boolean };
    /** Mirrors WorkflowStepOutcome.unlaunched (core): this terminal was reached without the engine ever calling subagents.run. */
    unlaunched?: true;
  } | null;
}

/**
 * Sub-status of a Workflow tool call's DAG run (design §2.3/§6, task 3.4.5),
 * keyed onto the Workflow tool_call block by `toolCallId` — the workflow
 * mirror of `SubagentSubStatus`. slice S3: `workflow_start` seeds it
 * with EVERY step of the run's graph already in `steps` (`started`/`running`
 * both false, `final` null) — not the empty array it used to seed, since the
 * card is meant to hold all N steps before the first one launches; each
 * `workflow_step_*` event patches the matching entry in `steps` (keyed by
 * `stepId`, found by `.map`, never appended — an event for a `stepId` outside
 * the seeded graph is a no-op); `workflow_end` fills `final`, flipping the
 * card to the terminal status. Like `SubagentSubStatus`, the full step/run
 * output text is NOT here — it arrives capped in the ordinary `tool_result`
 * that settles this same tool_call. The one exception is a failed step's
 * `final.failure` its own bounded reason rides the terminal
 * `workflow_step_end` event itself, independently capped, so a click can
 * reveal it without waiting on (or duplicating) the tool_result text.
 */
export interface WorkflowSubStatus {
  workflow: string;
  totalSteps: number;
  steps: WorkflowStepStatus[];
  /**
   * Live per-step-tool activity rows (slice S1), ONE lane for the
   * whole run rather than one per step. A DAG runs steps concurrently, so a
   * per-step lane would both grow the card by a lane per step and destroy the
   * only thing a reader wants here — the chronology BETWEEN steps. Each row
   * therefore carries its own `stepId`, and the renderer prefixes it.
   */
  activity: { stepId: string; toolName: string; summary: string }[];
  /** Count of activity rows dropped from the front of the ring once the cap was exceeded (honest overflow counter, not a wire field). */
  activityDropped: number;
  final: { status: "completed" | "failed" | "cancelled"; completedSteps: number; durationMs: number } | null;
}

/**
 * Ring cap for `WorkflowSubStatus.activity` (slice S1). Deliberately
 * larger than SUBAGENT_ACTIVITY_RING: that ring holds ONE child's rows, this
 * one is shared by every concurrent step of a DAG, so at equal size a
 * multi-lane run would keep a proportionally shorter stretch of history. The
 * core's own per-run emission cap (SUBAGENT_ACTIVITY_MAX_EVENTS) still applies
 * per STEP upstream — this is the renderer's independent retention bound.
 */
export const WORKFLOW_ACTIVITY_RING = 200;

/** W7b terminal-error retry metadata — mirrors the core AgentEvent's `error.retry` field (types/events.ts) 1:1. */
export interface ErrorRetryMeta {
  attemptsMade: number;
  replayStopped?: "output_started";
  maxAttempts?: number;
  retryable: boolean;
  hadModelOutput: boolean;
  code: string;
}

/**
 * One rendered block in the transcript. Streaming text/reasoning blocks
 * accumulate in place (MVP.4 rAF-batches the deltas that feed them); a
 * tool_call block is keyed by toolCallId so later events/snapshots patch it
 * instead of appending a new block.
 */
export type TranscriptBlock =
  | { kind: "acp_plan"; id: string; entries: Extract<WireAgentEvent, { type: "plan_update" }>["entries"] }
  | {
      kind: "user_text";
      id: string;
      text: string;
      /**
       * Attached images rendered as thumbnails (MessageList.tsx). Populated by
       * the resume/projection path (projectHistoryToBlocks) and the reconnect
       * `turn_started` bubble, and — since — by every
       * LIVE append path too (appendUserText / pendingSteer flush), so the
       * thumbnail shows immediately after send instead of only after a reload.
       */
      images?: readonly ImageAttachment[];
      /** slice 2: present iff this "user" turn was host-injected (a detached child's report), not typed by the human — MessageList.tsx renders it as a compact system card instead of the normal user bubble. Survives reload: mirrors WireHistoryItem.origin via projectHistoryToBlocks, and the live append path (tab-registry.ts) stamps it too. */
      origin?: "system";
      /** Authenticated agent delivery, distinct from a detached child report. */
      agentMessage?: true;
      /** Original payload for the minimap preview, without envelope metadata or delivery status. */
      agentMessagePayload?: string;
      agentMessageCard?: AgentDisplayCard;
      /**
       * GitHub #19: the delivery's terminal state, kept as a STRUCTURED field
       * (not only as prose inside `text`) so a renderer reload, a state update
       * and the grouped agent-message view can show it without re-parsing the
       * text. Absent on hydrated history blocks, which only carry the legacy
       * `Delivery: <state>` suffix inside `text`.
       */
      agentMessageState?: AgentDelivery["state"];
      /** GitHub #19: the host's one-line detail for that state, when it sent one. */
      agentMessageDetail?: string;
      /** Epoch ms: when the message was sent (live: renderer clock at creation; reload: the persisted item's createdAt). Absent -> no time shown. */
      at?: number;
    }
  | { kind: "assistant_text"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string; collapsed: boolean }
  | {
      kind: "tool_call";
      id: string;
      toolCallId: string;
      toolName: string;
      input: unknown;
      status: ToolCallCardStatus;
      modelText: string | null;
      snapshots: { before: ToolCallSnapshot | null; after: ToolCallSnapshot | null };
      /** Null until a `subagent_start` for this toolCallId arrives (only ever set for the Agent tool). */
      subagent: SubagentSubStatus | null;
      /** Reconstructed from the durable background admission presentation. */
      subagentDispatched?: true;
      subagentOutcomeUnknown?: true;
      claudeBashOutcome?: ClaudeBashOutcome;
      /** Null until a `workflow_start` for this toolCallId arrives (only ever set for the Workflow tool). */
      workflow: WorkflowSubStatus | null;
      /** Children are presentation of this REPL, outside the transcript and model history. */
      repl?: { code?: string; calls: ReplChildCall[] };
    }
  /**
   * `retry` (W8) mirrors the core AgentEvent's additive-optional
   * `error.retry` field 1:1 (types/events.ts) — absent for a pre-W7b core
   * event. Feeds the "(failed after N attempts)" suffix (MessageList,
   * wording mirrors cli/render.ts) and, via `lastErrorRetry` below, the
   * terminal Try-again offer.
   */
  | { kind: "error"; id: string; error: SerializedError; restartResolved?: boolean; retry?: ErrorRetryMeta }
  /** Renderer-only quota diagnostic; never reconstructed into prompt history. */
  | { kind: "usage_limit"; id: string; notice: UsageLimitNotice }
  | { kind: "output_truncated"; id: string }
  /**
   * One row per `degeneration` AgentEvent: the degenerate-
   * generation guard caught a tandem-repeat loop in this turn's own output
   * and cut it. `channel` names which stream (text/reasoning) looped;
   * `period`/`repeats` are the detector's verdict verbatim — same minimal,
   * always-visible posture as `ceiling_grant` above (a guard acted; the feed
   * must say so, never silently).
   */
  | { kind: "degeneration"; id: string; channel: "text" | "reasoning"; period: number; repeats: number }
  /** Wall time from turn start to completion, using host timestamps when available. */
  | { kind: "loop_end"; id: string; reason: string; turns: number; durationMs?: number; /** Epoch ms when the turn ended. */ at?: number }
  /**
   * One persisted line per `stream_retry` AgentEvent (W8), ADDITIVE to
   * the existing one-slot `notice` toast (which still shows the LATEST retry
   * only) — this gives the transcript a full history of every attempt this
   * turn made, not just the last one.
   */
  | {
      kind: "stream_retry";
      id: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      /**
       * review F5: present only on a retry that follows a
       * recovered network wait — the episode's duration (the retry itself
       * fired at once; `delayMs` is 0). Rendered as "now (network back after
       * N s)", never as a pending delay.
       */
      waitedMs?: number;
    }
  /**
   * One row per compaction, manual or automatic: the
   * `compaction_start`/`compaction_end` pair rendered as ONE card, appended
   * when the compaction starts and patched IN PLACE when it ends — the same
   * pending->result shape a `tool_call` has. ADDITIVE to the one-slot `notice`
   * toast, on the `stream_retry` precedent above: the toast is transient and
   * overwritten by the next notice, so without this row a user who looked away
   * learns nothing about a compaction that already happened, and the only
   * remaining trace is a context meter that fell for no visible reason.
   *
   * `preTokens`/`postTokens` are the readings either side of the swap, both
   * absent while the compaction is still running; `error` is present exactly
   * when `status` is "failed" and the host named a reason.
   *
   * GitHub #36: `summary` is the text that now stands in for the compacted
   * prefix (what the model actually sees), `summaryItemId` the persisted
   * history item holding it, `prompt`/`model` the instruction and model of the
   * summarizing call. All four are additive-optional — a foreign engine that
   * compacts natively (claude) exposes no summary, and a pre-#36 host sends
   * none of them. `restored` marks a row rebuilt from persisted history at
   * hydration (it has the summary but never saw the live event); such a row
   * starts expanded so a resumed transcript does not hide text the old
   * projection rendered as a plain bubble.
   *
   * Durable (GitHub #36 follow-up): a row is NOT lost when the tab closes. The
   * host writes one record per outcome into its own bounded table and ships
   * them back with `session_history`/`presentation_snapshot`, so a reopened
   * session shows EVERY compaction it went through — repeated ones each with
   * their own summary, failed ones with their own reason — even though a later
   * compaction replaced the history (and its summary item) that used to be the
   * only trace. `recordId` is the join key: the live event carries the same id,
   * so a replayed outcome patches the restored row IN PLACE instead of adding a
   * second row at the wrong position.
   *
   * `restored` marks a row rebuilt at hydration rather than from a live event;
   * `summaryOrigin` says where its summary text came from — `"record"` (a
   * durable record: prompt/model included, collapsed by default) or
   * `"history"` (the legacy fallback, an item still in the history: the
   * projection expands it, because the pre-#36 transcript showed that text).
   */
  | {
      kind: "compaction";
      id: string;
      /** Absent when this tab never saw the START (a reload mid-compaction): unknown, never guessed. */
      trigger?: "auto" | "manual";
      status: "running" | "done" | "failed";
      preTokens?: number;
      postTokens?: number;
      durationMs?: number;
      error?: string;
      /**
       * The cycle was a structural no-op (nothing to compact), not a failed
       * attempt — `error` then reads as a plain statement and the row is not
       * tinted as an error (UI audit v0.0.49 §C3).
       */
      skipped?: true;
      /** Model-visible summary that replaced the prefix (absent while running, or when the engine exposed none). */
      summary?: string;
      /** Id of the persisted `compact_summary` history item carrying `summary`. */
      summaryItemId?: string;
      /** Instruction ACTUALLY sent to the summarizing model; absent when it was not recorded. */
      prompt?: string;
      /** Model id of the summarizing call, when the host knew one — failures included. */
      model?: string;
      /** True when this row was rebuilt from persisted state at hydration, not from a live event. */
      restored?: boolean;
      /** Where a restored row's summary came from; absent on live rows. */
      summaryOrigin?: "record" | "history";
      /** The durable record this row was built from / patched by (see the block doc). */
      recordId?: string;
    }
  /**
   * One row per `preview_console` AgentEvent (slice 96-D, night-track
   * wave-1 cut §2.4): a preview window's forwarded console/pageerror line,
   * or a throttle-window summary (`suppressed` present, no single real
   * `level` to report — see the AgentEvent's own doc comment in
   * types/events.ts). Never reconstructed into prompt history — same
   * renderer-only posture as `usage_limit` above.
   */
  | {
      kind: "preview_console";
      id: string;
      previewId: string;
      level: "log" | "warn" | "error" | "pageerror";
      message: string;
      suppressed?: number;
      entries: Array<{ level: "warn" | "error" | "pageerror"; message: string; count: number }>;
      dropped?: number;
    }
  /**
   * One row per `ceiling_grant` AgentEvent (cut-1): the turn-ceiling
   * ladder granted an extension — round number, how many turns it bought and
   * the model's own remaining list. Kept minimal on purpose: the interactive
   * continuation affordance (a button that lets a human overrule a refusal)
   * is cut-2; cut-1 only needs the grant to be VISIBLE in the feed, never
   * silent ("Visibility"). The optional `nextAction` rides along only
   * so the cut-2 UI does not need a wire change to show it.
   */
  | {
      kind: "ceiling_grant";
      id: string;
      round: number;
      granted: number;
      totalGranted: number;
      remaining: string[];
      nextAction?: string;
    }
  /**
   * cut-2 §D5: the ledger line marking the moment this session moved
   * to another provider connection (a rebind — the host was shut down and
   * respawned on the resume path, §D1). Renderer-only, never reconstructed
   * into prompt history: the model learns which provider it is from its own
   * fork env, not from the transcript — same posture as `usage_limit` above.
   *
   * `effortResetTo` is present exactly when the running effort did not fit the
   * new model's vocabulary and was therefore reset (§D3): the switch says so
   * out loud rather than substituting a level silently.
   */
  | { kind: "engine_boundary"; id: string; text: string }
  | {
      kind: "connection_changed";
      id: string;
      fromLabel: string;
      toLabel: string;
      model: string;
      effortResetTo?: string;
    };

/** Convenience alias for the tool_call variant of TranscriptBlock (used by ToolCallCard). */
export type ToolCallBlock = Extract<TranscriptBlock, { kind: "tool_call" }>;

/**
 * Index of the newest compaction card still running, or -1 when none is open
 * Scanned from the END so a session that compacted more than once
 * closes the card THIS `compaction_end` belongs to, and an earlier finished
 * card is never rewritten by a later outcome.
 */
export function findOpenCompaction(transcript: readonly TranscriptBlock[]): number {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const block = transcript[index];
    if (block !== undefined && block.kind === "compaction" && block.status === "running") {
      return index;
    }
  }
  return -1;
}

export interface PermissionUiRequest {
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

/**
 * Sources that can raise a transient notice (single-slot toast channel).
 * Task 1.9 (design §2.12) adds the four Phase 1 context/retry sources on top
 * of the MVP set — same channel, same single-slot semantics, no new plumbing.
 * Task 2.1.5 (design §3.3) adds `session_history_truncated` on the same
 * pattern: the resumed session's boot history was capped at
 * `SESSION_HISTORY_MAX_ITEMS`, so the hydrated transcript only shows the tail.
 * Slice P7.26/R2 adds `rewind_restored`/`rewind_rejected` for the checkpoint
 * timeline's `rewind_result` outcome (design slice-P7.26-R2-ratification.md §1).
 * W3-FIX adds `retry_blocked`: `dispatchTryAgain` (App.tsx) refuses an
 * armed offer whose images the live model verdict no longer accepts, leaving
 * the offer armed instead of consuming it (finding 2 §(c)).
 */
export type NoticeKind =
  | "turn_rejected"
  | "mode_change_rejected"
  | "permission_settled"
  | "compaction_start"
  | "compaction_end"
  | "microcompact"
  | "stream_retry"
  | "session_history_truncated"
  | "image_attach_rejected"
  | "background_task_rejected"
  | "rewind_restored"
  | "rewind_rejected"
  | "engine_notice"
  | "worktree_notice"
  | "retry_blocked"
  /** The user chose "Resume approvals" after an approval request expired: approvals are back, nothing was retried. */
  | "approvals_resumed"
  /**
   * cut-2 §D6: `tab-rebind` refused the provider switch the user just
   * picked (`busy`, `connection_missing`, `not_ready`, …). The pick is NOT
   * applied and the session keeps running on its current connection, so the
   * refusal has to be visible — silence would read as a switch that happened.
   */
  | "rebind_failed"
  /**
   * the host refused an `engine_switch_request` (turn running,
   * child attached, same engine, switch factory unavailable or failed). The
   * session keeps running on the current engine — the refusal must be visible,
   * silence would read as a switch that happened (same family as rebind_failed).
   */
  | "engine_switch_failed"
  /**
   * rework (Opus defect 1): a UI steer could not be delivered
   * into the running turn — it was moved into the prompt queue for the next
   * turn instead (never dropped), and the user must see that it happened.
   */
  | "steer_requeued"
  /**
   * GitHub #14: a bare slash command was consumed at submit time and refused
   * (busy compaction, unsupported engine/child, not ready, attachments, bare
   * /orchestrate, or a host-side `compact_rejected` race). The refusal is
   * visible, the draft is retained, and nothing is sent to the model.
   */
  | "slash_command_rejected";

/** Status-bar projection of the `context_usage` event (design §2.5/§2.12) — last-known reading, minimal. */
export interface ContextUsage {
  estimatedTokens: number;
  budgetTokens: number;
  source: "provider" | "estimate";
}

/**
 * Accumulated token totals for the whole session (slice P7.17 · F12 W3): the
 * ctx-popover's "Session tokens" line. `null` until the first step-level
 * `finish` AgentEvent lands; part of the session slice (see `SessionSlice`
 * below) so a respawned `host_ready` / a public `reset()` clears it — a fresh
 * host has produced no usage yet.
 */
export interface SessionTokens {
  input: number;
  output: number;
  total: number;
  /** Prompt-cache measurement from the latest provider finish; absent when not reported. */
  latestCacheRead?: number;
  /** Matching input-token total for latestCacheRead (the cache-hit denominator). */
  latestCacheInput?: number;
}

/**
 * Adds one step's `TokenUsage` (from a `finish` AgentEvent) onto the running
 * session total. A multi-step turn (tool calls -> another model step)
 * finishes more than once, so this SUMS rather than replaces — mirrors the
 * reducer's own accumulate-not-overwrite discipline elsewhere (rAF delta
 * buffers, subagent/workflow progress counters). Missing `TokenUsage` fields
 * (the AI SDK does not guarantee all three) count as 0; `total` prefers the
 * provider's own total when present, else falls back to input+output so the
 * running total never silently drops a step whose provider omitted it.
 * Exported for unit testing.
 */
export function accumulateSessionTokens(prev: SessionTokens | null, usage: TokenUsage): SessionTokens {
  const base = prev ?? { input: 0, output: 0, total: 0 };
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const total = usage.totalTokens ?? input + output;
  return {
    input: base.input + input,
    output: base.output + output,
    total: base.total + total,
    ...(usage.cachedInputTokens !== undefined
      ? { latestCacheRead: usage.cachedInputTokens, latestCacheInput: input }
      : {}),
  };
}

/**
 * Builds `SessionTokens` from an `engine_session_tokens` AgentEvent
 * (codex-profiles cut §3.4/§5.3). SEMANTICS ARE REPLACE, NOT
 * ACCUMULATE — deliberately NOT `accumulateSessionTokens`: the event's
 * `total`/`input`/`output` are already the wire's cumulative session totals
 * (`thread/tokenUsage/updated.total`), so summing them onto a running base
 * would double-count every reading after the first. `cachedInput` maps onto
 * `latestCacheRead` and the event's own `input` becomes the matching
 * `latestCacheInput` denominator, mirroring `accumulateSessionTokens`'s cache
 * pairing above. Exported for unit testing.
 */
export function sessionTokensFromEngineEvent(event: {
  input: number;
  output: number;
  total: number;
  cachedInput?: number;
}): SessionTokens {
  return {
    input: event.input,
    output: event.output,
    total: event.total,
    ...(event.cachedInput !== undefined ? { latestCacheRead: event.cachedInput, latestCacheInput: event.input } : {}),
  };
}

/**
 * projects a core `provider_quota` observation
 * (provider layer's `ProviderQuotaUpdate`) onto the SAME wire slot the
 * engine brokers use (`CodexRateLimitsWire`, the Composer popover's sole
 * reader) — primary/secondary carry through, `observedAt` stamps the
 * arrival. Credits and planType stay absent; the reported family supplies limitName.
 * Exported for unit testing.
 */
export function providerQuotaToWire(
  quota: import("@anycode/core/provider/quota").ProviderQuotaUpdate,
): CodexRateLimitsWire {
  return {
    ...(quota.primary !== undefined ? { primary: { ...quota.primary } } : {}),
    ...(quota.secondary !== undefined ? { secondary: { ...quota.secondary } } : {}),
    ...(quota.primary?.family !== undefined ? { limitName: quota.primary.family } : {}),
    observedAt: new Date().toISOString(),
  };
}

/**
 * One transient notification for the toast channel. Single slot: each new
 * notice replaces the previous one (a fresh object identity per assignment,
 * so effect-driven toast timers retrigger on repeats of the same text). The
 * toast component that renders/dismisses it is MVP.5.
 */
export interface Notice {
  kind: NoticeKind;
  text: string;
}

// ─────────────────────────────────────────────────────────────────────────
// git slice (design slice-5.8-cut.md §2.5) — FROZEN contract for waves C/D.
//
// The renderer's git surface: the last git_status snapshot, the changes/
// history/diff panel state, per-request correlation (`pending`), a single

// and the confirm-dialog staging area (`confirm`) that is the SOLE producer of

// ─────────────────────────────────────────────────────────────────────────

/** Which tab of the git panel is showing. */
export type GitPanelView = "changes" | "history" | "diff";

/** What a given git request expects back, so its `git_result` is dispatched correctly. */
export type GitPendingKind = "refresh" | "branches" | "log" | "diff" | "mutation";

export interface GitPendingRequest {
  /** Optional UI observer, called only for this request after its result is applied. */
  onResult?: (outcome: GitCommandOutcome) => void;
  kind: GitPendingKind;
  /** kind:"diff" only — what was asked for, so a stale/mismatched result is dropped. */
  diff?: { path: string | null; target: GitDiffTarget };
  /** Short op label for the in-panel error line ("stage", "discard", "reset"…). */
  label: string;
}

/** Destructive intent staged for the confirm dialog — the ONLY source of confirmed:true. */
export type GitDestructiveIntent =
  | { op: "discard"; paths: string[] }
  | { op: "stash_push"; message?: string; includeUntracked?: boolean }
  | { op: "stash_pop" }
  | { op: "reset"; mode: "mixed" | "hard" };

export interface GitDiffState {
  path: string | null;
  target: GitDiffTarget;
  text: string;
  truncated: boolean;
}

export interface GitSlice {
  /** Last `git_status` payload; null = git unavailable in this workspace (not a repo). */
  status: WireGitStatus | null;
  /** False until the FIRST `git_status` arrives (the pill renders nothing until then). */
  statusKnown: boolean;
  panelOpen: boolean;
  view: GitPanelView;
  branches: GitBranchInfo[] | null;
  branchesError: string | null;
  log: GitCommitInfo[] | null;
  diff: GitDiffState | null;
  /** Destructive intent awaiting confirmation; null = no dialog open. */
  confirm: GitDestructiveIntent | null;
  /** requestId -> disposition of its `git_result`. */
  pending: Record<string, GitPendingRequest>;
  /* */
  lastError: { label: string; reason: string } | null;
}

/** Root refusals are re-sent by the drainer; a child surface holds the text until the user restores it. */
function steerRefusedNotice(childSurface: boolean): string {
  return childSurface
    ? "Steer not delivered — held; restore the draft to send it again."
    : "Steer not delivered into the running turn — queued for the next turn.";
}

function initialGitSlice(): GitSlice {
  return {
    status: null,
    statusKnown: false,
    panelOpen: false,
    view: "changes",
    branches: null,
    branchesError: null,
    log: null,
    diff: null,
    confirm: null,
    pending: {},
    lastError: null,
  };
}

/**

 * null unless a confirm is staged, so a dispatch without the confirm dialog is
 * structurally impossible. Pure — exported for the unit gate (§6#6) and used by
 * GitConfirmDialog (wave D2) as the one place a `confirmed: true` command is built.
 */
export function buildConfirmedGitCommand(confirm: GitDestructiveIntent | null): GitCommand | null {
  if (confirm === null) {
    return null;
  }
  switch (confirm.op) {
    case "discard":
      return { op: "discard", paths: confirm.paths, confirmed: true };
    case "stash_push":
      return {
        op: "stash_push",
        ...(confirm.message !== undefined ? { message: confirm.message } : {}),
        ...(confirm.includeUntracked !== undefined ? { includeUntracked: confirm.includeUntracked } : {}),
        confirmed: true,
      };
    case "stash_pop":
      return { op: "stash_pop", confirmed: true };
    case "reset":
      return { op: "reset", mode: confirm.mode, confirmed: true };
    default: {
      const _exhaustive: never = confirm;
      void _exhaustive;
      return null;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// prompt queue (slice P7.14 · F15) — pure renderer state, ZERO wire delta.
//
// A per-tab FIFO of user prompts entered while a turn is running. The host's
// busy-reject stays the protocol's guard; the queue holds messages on the
// renderer side and drains them one-at-a-time on turn-end (tab-registry's
// drainer subscription). These slots are deliberately NOT part of
// `initialSessionSlice`: a host respawn (`host_ready`) must preserve prompts
// the user already typed, so `performReset` leaves them alone — only a public
// `reset()` (a genuinely new session in the tab) clears them via `clearQueue`.
// ─────────────────────────────────────────────────────────────────────────

export interface QueuedPromptImage {
  /** Filename for the queue-list pill. */
  name: string;
  /** Byte size for the queue-list pill. */
  sizeBytes: number;
  /** The `user_message.images` payload carried through to the wire on drain. */
  attachment: ImageAttachment;
}

export interface QueuedPrompt {
  /** Recovery sends need their own delivery record, independently of the original. */
  trackDelivery?: boolean;
  /** Recovery queue items remain fenced by the full source attempt tree. */
  recoverySourceId?: string;
  /** Explicit system-report retry, conditional on the original still being rejected. */
  retryOf?: string;
  /** Retained only for explicit recovery; never resend as an ordinary turn. */
  orchestrate?: "enable";
  /** The whole draft needs a user's explicit recovery before sending. */
  requiresRestore?: boolean;
  runtimeRecoveryTurnId?: string;
  initialPicks?: { model?: string; mode?: PermissionMode; effort?: string; reasoningEffort?: string };
  /** Queue identity for edit/delete; a refused steer retains its request id. */
  id: string;
  /** Final send text — paste markers already reconstituted at enqueue time. */
  text: string;
  images: readonly QueuedPromptImage[];
  /**
   * slice 2: presence marks this item as a detached child's terminal
   * report (a SYSTEM-origin queue item), not an ordinary human-typed prompt —
   * absent for every other enqueue call site (Composer, App.tsx's retry
   * offer, automation.ts). Drives two things: `takeQueueHead`'s pause-bypass
   * below (spec §4 point 2 — "a system report passes through queuePaused"),
   * and the wire `user_message.origin`/transcript `user_text.origin` a drain
   * stamps (tab-registry.ts's `dispatchQueuedPrompt`).
   */
  origin?: "system";
  /**
   * The report's own stable id (`spawnToolCallId`, carried on the wire as
   * `child_report.id`) — used ONLY to dedupe a re-delivered-but-not-yet-acked
   * report (host's `child-report-queue.ts` resends on every `ui_ready`)
   * against one already sitting in this queue or in flight. Always present
   * alongside `origin`; always absent otherwise.
   */
  originId?: string;
  /** Original reports in a coalesced turn, retained for recovery and deduplication. */
  systemItems?: readonly QueuedPrompt[];
}

/** Renderer-lifetime evidence for an orchestration or initial request; local send is not an acknowledgement. */
export interface OrchestrationDelivery {
  requestId: string;
  text: string;
  images: readonly QueuedPromptImage[];
  orchestrate?: "enable";
  initialPicks?: QueuedPrompt["initialPicks"];
  origin?: "system";
  originId?: string;
  systemItems?: readonly QueuedPrompt[];
  retryQueued?: boolean;
  /** Explicit pre-admission refusal; retry only after a stable host update. */
  retryAfterPosture?: true;
  parentRequestId?: string;
  status: "pending" | "unknown" | "rejected" | "started" | "finished" | "conflict";
  terminalReason?: "completed" | "error" | "cancelled" | "max_turns";
  restored: boolean;
  reviewed: boolean;
  turnId?: string;
  /** Ordinary direct sends may compact only after a confirmed completed turn. */
  ordinaryDirect?: true;
  /** Payload was released after completion; only correlation is retained. */
  payloadOmitted?: true;
  /** Once delivery is unknown, retain its full payload even after late start. */
  preservePayload?: true;
  /** User explicitly discarded a settled payload; correlation remains bounded. */
  dismissed?: true;
  /** A confirmed child-surface steer follows the same bounded retention policy. */
  childSteer?: true;
}

/** Bounded correlation horizon for ordinary, confirmed and completed sends. */
export const COMPLETED_DIRECT_CORRELATION_LIMIT = 256;

function boundDeliveryTombstones(deliveries: readonly OrchestrationDelivery[], state: DesktopState): readonly OrchestrationDelivery[] {
  // Pin whole families with payload, unresolved outcomes, or live references.
  // A fully settled family can be truncated to the correlation horizon; its
  // remaining roots stay tombstones and therefore cannot become retryable.
  const visited = new Set<string>();
  const eligible = new Set<string>();
  for (const item of deliveries) {
    if (visited.has(item.requestId)) continue;
    const family = recoveryTreeIds(deliveries, item.requestId);
    if (!family) { visited.add(item.requestId); continue; }
    for (const id of family) visited.add(id);
    const referenced = family.has(state.restoredComposerDraft?.deliveryRequestId ?? "") ||
      family.has(state.composerRolePicker?.deliveryRequestId ?? "") ||
      state.promptQueue.some(entry => family.has(entry.recoverySourceId ?? "") || family.has(entry.retryOf ?? "")) ||
      family.has(state.queueInFlight?.requestId ?? "") || family.has(state.queueInFlight?.item.recoverySourceId ?? "") ||
      state.pendingSteers.some(entry => family.has(entry.requestId));
    if (!referenced && deliveries.every(entry => !family.has(entry.requestId) ||
      (entry.payloadOmitted && !entry.retryQueued && (entry.status === "started" || ((entry.status === "rejected" || entry.status === "finished") && entry.dismissed))))) {
      for (const id of family) eligible.add(id);
    }
  }
  const evictable = deliveries.filter(item => eligible.has(item.requestId));
  const remove = new Set(evictable.slice(0, Math.max(0, evictable.length - COMPLETED_DIRECT_CORRELATION_LIMIT)).map(item => item.requestId));
  return deliveries.filter(item => !remove.has(item.requestId)).map(item => {
    if (!item.parentRequestId || !remove.has(item.parentRequestId)) return item;
    const { parentRequestId: _removedParent, ...retained } = item;
    return retained;
  });
}

function compactCompletedDirect(state: DesktopState, turnId: string, reason: string): readonly OrchestrationDelivery[] {
  const deliveries = state.orchestrationDeliveries.map(item => {
    const linked = state.restoredComposerDraft?.deliveryRequestId === item.requestId ||
      state.orchestrationDeliveries.some(child => child.parentRequestId === item.requestId) ||
      state.promptQueue.some(queued => queued.recoverySourceId === item.requestId) ||
      state.queueInFlight?.item.recoverySourceId === item.requestId;
    return (reason === "completed" || reason === "error" || reason === "cancelled" || reason === "max_turns") && (item.ordinaryDirect || item.childSteer) && item.status === "started" && item.turnId === turnId && item.requestId === state.turn.requestId && !item.preservePayload && !item.restored && !linked
      ? { ...item, text: "", images: [], payloadOmitted: true as const }
      : item;
  });
  return boundDeliveryTombstones(deliveries, state);
}

function deliveryStarted(item: OrchestrationDelivery, turnId: string): OrchestrationDelivery {
  if (item.status === "conflict") return item.turnId ? item : { ...item, turnId };
  if (item.status === "finished" && item.turnId === turnId) return item;
  if (item.status === "rejected" || ((item.status === "started" || item.status === "finished") && item.turnId !== turnId)) return { ...item, turnId: item.turnId ?? turnId, status: "conflict", reviewed: false, dismissed: undefined };
  return { ...item, status: "started", turnId };
}
function deliveryRejected(item: OrchestrationDelivery): OrchestrationDelivery {
  if (item.status === "conflict") return item;
  if (item.status === "started" || item.status === "finished") return { ...item, status: "conflict", reviewed: false, dismissed: undefined };
  return { ...item, status: "rejected" };
}
function deliveryUnknown(item: OrchestrationDelivery): OrchestrationDelivery {
  return item.status === "pending" ? { ...item, status: "unknown", preservePayload: true } : item;
}

function recoveryTreeIds(deliveries: readonly OrchestrationDelivery[], requestId: string): Set<string> | null {
  const byId = new Map(deliveries.map(item => [item.requestId,item]));
  if (byId.size !== deliveries.length || !byId.has(requestId)) return null;
  const ids = new Set([requestId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of deliveries) {
      if (ids.has(item.requestId) && item.parentRequestId && !ids.has(item.parentRequestId)) {ids.add(item.parentRequestId); changed = true;}
      if (item.parentRequestId && ids.has(item.parentRequestId) && !ids.has(item.requestId)) {ids.add(item.requestId); changed = true;}
    }
  }
  for (const id of ids) {
    const path = new Set<string>(); let current: string | undefined = id;
    while (current) {
      if (path.has(current) || !byId.has(current)) return null;
      path.add(current); current = byId.get(current)?.parentRequestId;
    }
  }
  return ids;
}

export function recoveryTreeBlocked(deliveries: readonly OrchestrationDelivery[], requestId: string, ignorePendingId?: string): boolean {
  const ids = recoveryTreeIds(deliveries,requestId);
  if (!ids) return true;
  return deliveries.some(item => ids.has(item.requestId) && !(item.requestId === ignorePendingId && item.status === "pending") &&
    (item.payloadOmitted || item.dismissed || item.status === "pending" || item.status === "started" || item.status === "finished" || ((item.status === "unknown" || item.status === "conflict") && !item.reviewed)));
}

export function canDismissRejectedDelivery(state: DesktopState, requestId: string): boolean {
  const item = state.orchestrationDeliveries.find(entry => entry.requestId === requestId);
  if (!item || (item.status !== "rejected" && item.status !== "finished") || item.origin === "system" || item.dismissed || item.payloadOmitted || item.retryQueued) return false;
  if (!recoveryTreeIds(state.orchestrationDeliveries, requestId)) return false;
  const descendants = new Set([requestId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of state.orchestrationDeliveries) {
      if (entry.parentRequestId && descendants.has(entry.parentRequestId) && !descendants.has(entry.requestId)) {
        descendants.add(entry.requestId);
        changed = true;
      }
    }
  }
  if (state.orchestrationDeliveries.some(entry => entry.requestId !== requestId && descendants.has(entry.requestId) && !(entry.status === "finished" && !entry.retryQueued) && !(entry.status === "rejected" && entry.dismissed && entry.payloadOmitted && !entry.retryQueued))) return false;
  return !descendants.has(state.restoredComposerDraft?.deliveryRequestId ?? "") &&
    !descendants.has(state.composerRolePicker?.deliveryRequestId ?? "") &&
    !state.promptQueue.some(entry => descendants.has(entry.recoverySourceId ?? "") || descendants.has(entry.retryOf ?? "")) &&
    !descendants.has(state.queueInFlight?.requestId ?? "") && !descendants.has(state.queueInFlight?.item.recoverySourceId ?? "") &&
    !state.pendingSteers.some(entry => descendants.has(entry.requestId));
}

function startedDeliveries(state: DesktopState, requestId: string, turnId: string): readonly OrchestrationDelivery[] {
  const existing = state.orchestrationDeliveries.find(item => item.requestId === requestId);
  if (existing) return state.orchestrationDeliveries.map(item => item.requestId === requestId ? deliveryStarted(item, turnId) : item);
  const steer = state.pendingSteers.find(item => item.requestId === requestId);
  if (!steer || steer.pendingEcho || state.uiSteerPending.includes(requestId)) return state.orchestrationDeliveries;
  return [...state.orchestrationDeliveries, { requestId, text: steer.sentMessage.text, images: steer.sentMessage.images.map(image => ({ ...image, attachment: { ...image.attachment } })), status: "started", turnId, restored: false, reviewed: false, childSteer: true }];
}

export function recoveryAdmissionBlocked(state: Pick<DesktopState,"orchestrationDeliveries" | "promptQueue" | "queueInFlight">, requestId: string, opts?: {ignorePendingId?:string; ignoreQueueId?:string; ignoreInFlightId?:string}): boolean {
  const ids = recoveryTreeIds(state.orchestrationDeliveries,requestId);
  if (!ids || recoveryTreeBlocked(state.orchestrationDeliveries,requestId,opts?.ignorePendingId)) return true;
  if (state.promptQueue.some(item => item.id !== opts?.ignoreQueueId && !!item.recoverySourceId && ids.has(item.recoverySourceId))) return true;
  const inFlight = state.queueInFlight;
  return !!inFlight && inFlight.requestId !== opts?.ignoreInFlightId && !!inFlight.item.recoverySourceId && ids.has(inFlight.item.recoverySourceId);
}

export function systemRetrySafe(deliveries: readonly OrchestrationDelivery[], requestId: string, currentAttemptId?: string): boolean {
  const source = deliveries.find(item => item.requestId === requestId);
  const ids = new Set(source ? reportIds(source) : []);
  return !!source && source.origin === "system" && !!source.originId && source.status === "rejected" &&
    deliveries.every(item => item.requestId === currentAttemptId || item.origin !== "system" || !reportIds(item).some(id => ids.has(id)) || item.status === "rejected");
}

function reportIds(item: Pick<QueuedPrompt, "originId" | "systemItems">): string[] {
  return item.systemItems ? item.systemItems.flatMap(reportIds) : item.originId ? [item.originId] : [];
}

function withoutQueuedReport(item: QueuedPrompt, id: string): QueuedPrompt | null {
  if (!item.systemItems) return item.originId === id ? null : item;
  const systemItems = item.systemItems.flatMap(child => {
    const kept = withoutQueuedReport(child, id);
    return kept ? [kept] : [];
  });
  if (!systemItems.length) return null;
  return systemItems.length === item.systemItems.length && systemItems.every((child, index) => child === item.systemItems![index])
    ? item : { ...item, systemItems, text: systemItems.map(child => child.text).join("\n\n") };
}

function reconcileQueuedRetries(queue: readonly QueuedPrompt[], deliveries: readonly OrchestrationDelivery[]): {promptQueue: QueuedPrompt[]; orchestrationDeliveries: OrchestrationDelivery[]} {
  const cancelled = new Set(queue.flatMap(item => item.retryOf && !systemRetrySafe(deliveries,item.retryOf) ? [item.retryOf] : []));
  return {
    promptQueue: queue.filter(item => !item.retryOf || !cancelled.has(item.retryOf))
      .map(item => item.recoverySourceId && recoveryTreeBlocked(deliveries,item.recoverySourceId) ? {...item,requiresRestore:true} : item),
    orchestrationDeliveries: deliveries.map(item => cancelled.has(item.requestId) ? {...item,retryQueued:false} : item),
  };
}

/** Preserve the wire id and payload when a queued turn loses its transport. */
function holdInFlightUnknown(state: DesktopState): Pick<DesktopState, "queueInFlight" | "orchestrationDeliveries" | "promptQueue" | "pendingSteers" | "uiSteerPending"> {
  const current = state.queueInFlight;
  const cancelledRetries = new Set(state.promptQueue.flatMap(item => item.retryOf ? [item.retryOf] : []));
  const promptQueue = state.promptQueue.filter(item => !item.retryOf);
  const deliveries = state.orchestrationDeliveries.map(item => cancelledRetries.has(item.requestId) ? {...deliveryUnknown(item),retryQueued:false} : deliveryUnknown(item));
  for (const steer of state.pendingSteers) {
    if (!deliveries.some(item => item.requestId === steer.requestId)) deliveries.push({ requestId: steer.requestId, text: steer.sentMessage.text, images: steer.sentMessage.images.map(image => ({ ...image, attachment: { ...image.attachment } })), status: "unknown", restored: false, reviewed: false });
  }
  if (!current || deliveries.some(item => item.requestId === current.requestId)) return {queueInFlight:null,orchestrationDeliveries:deliveries,promptQueue,pendingSteers:[],uiSteerPending:[]};
  const item = current.item;
  return {queueInFlight:null,promptQueue,pendingSteers:[],uiSteerPending:[],orchestrationDeliveries:[...deliveries,{
    requestId:current.requestId,text:item.text,images:item.images.map(image => ({...image,attachment:{...image.attachment}})),
    ...(item.orchestrate ? {orchestrate:item.orchestrate} : {}),...(item.initialPicks ? {initialPicks:{...item.initialPicks}} : {}),
    ...(item.recoverySourceId ? {parentRequestId:item.recoverySourceId} : {}),
    ...(item.origin ? {origin:item.origin} : {}),...(item.originId ? {originId:item.originId} : {}),...(item.systemItems ? {systemItems:item.systemItems} : {}),status:"unknown",restored:false,reviewed:false,
  }]};
}

/**
 * W8 one-shot "Try again": the exact text+images actually put on the
 * wire, snapshotted at send time by `recordSentMessage` (Composer's direct
 * path, tab-registry's queue-drain/initial-prompt paths — the only three
 * places a `user_message` is ever sent) so a later retry can replay the
 * SAME content rather than re-deriving it from the (lossy, display-only)
 * transcript `user_text` block.
 */
export interface LastSentMessage {
  orchestrate?: "enable";
  text: string;
  images: readonly QueuedPromptImage[];
}

/**
 * W8 armed Try-again state: set on `loop_end` when the turn ended in
 * a retryable, no-model-output error (`ErrorRetryMeta.retryable &&
 * !hadModelOutput`), null otherwise. `loopEndBlockId` ties the offer to the
 * SPECIFIC `loop_end` transcript block it belongs to — MessageList shows the
 * button only on that block, so an older failed turn's button (still in
 * transcript history) never reappears once a newer turn supersedes it.
 * Cleared on the next `turn_started` (covers BOTH "used" — a retry click
 * always starts a new turn — and "a new turn started some other way") and by
 * `consumeRetry()` synchronously at click time (one-shot even while the
 * resend is merely queued, not yet an acknowledged turn).
 */
export interface RetryOffer {
  loopEndBlockId: string;
  text: string;
  images: readonly QueuedPromptImage[];
}

/**
 * Codex-fixes (cut §2(k).3): a `set_model`/`set_engine_preset` the
 * host has ACCEPTED (an `engine_settings_changed{state:"pending"}` landed)
 * but not yet APPLIED (the matching `state:"applied"` — host/session.ts's
 * `onSettingsApplied`, fired only once a `turn/start` carrying the change was
 * actually accepted by the server — has not landed since). Both fields are
 * independent — a model pick pending while the preset stays confirmed leaves
 * `activePresetId` absent, and vice versa.
 *
 * `effort` belongs to the model it was chosen for: while `model` is pending,
 * an effort equal to the APPLIED model's effort is still a real choice for the
 * new model and is kept here.
 */
export interface PendingEngineChange {
  fast?: boolean;
  model?: string;
  activePresetId?: string;
  effort?: string;
}

export interface ModelSelectionAck {
  kind: "model" | "effort";
  model: string | null;
  effort: ReasoningEffort;
  requestId?: string;
  effortRequestId?: string;
}

export interface DesktopState {
  connection: ConnectionPhase;
  /**
   * The provider connection this tab is pinned to (W10-FIX F2), delivered
   * on the tab-port envelope (control plane, NOT a host message). Null for an
   * unpinned/legacy tab — the ModelPill then targets the active connection. Set at
   * port attach and stable for the tab's life (survives host respawns), so it lives
   * outside the session slice a host_ready reset clears.
   */
  pinnedConnection: { connectionId: string; providerId: string } | null;
  /**
   * CUT-S2 §10.15.1: true for a child-session tab's store, set once
   * at `registerPort` (tab-registry.ts's child branch) and never flipped back
   * — same "control-plane, outside the session slice" shape as
   * `pinnedConnection` above, so a host_ready respawn never drops it. Lets
   * the composer force the direct-send path for a child surface (its
   * rendererside prompt queue has no drainer subscribed, §1.1: the renderer
   * prompt-queue is never used for a child surface) instead of parking a
   * steer message where it would sit forever.
   */
  childSurface: boolean;
  /**
   * provider-switch markers are STAGED renderer-locally while
   * the hydrated history of the respawned host has not landed yet
   * (`hostHistoryArrived` false ⇔ the `host_ready` reset happened but the
   * following `session_history` has not), and flushed/persisted at that same
   * boundary. Outside the session slice so a `host_ready` reset never drops
   * them; the public `reset()` clears them. `lastHistoryTail` is the last
   * hydrated item's id (persistence anchor); `sessionId` is the tab's session
   * when known. NEVER sent into host/model history.
   */
  hostHistoryArrived: boolean;
  lastHistoryTail: string | null;
  pendingConnectionChanges: Array<{
    id?: string;
    fromLabel: string;
    toLabel: string;
    model: string;
    effortResetTo?: string;
    sessionId: string | null;
  }>;
  /** the tab's session id, lifted at attach; null before the handshake. */
  sessionId: string | null;
  workspace: string | null;
  model: string | null;
  mode: PermissionMode | null;
  /**
   * §3.7 (part A): tab-scoped orchestrate flag, kept from the
   * host's `orchestrate_changed` acks (same pattern as `mode`). Part B (UI
   * steps 8–11) renders the ModeMenu row/dialog; part A only keeps state.
   */
  orchestrateActive: boolean;
  orchestration: { available: boolean; reason?: string; posture: "off" | "on" | "transitioning" | "quarantined"; protocol: { hostIncarnation: string; connectionId: string; atomicSubmit: boolean; correlatedToggle: boolean } | null; pendingToggle: { requestId: string; connectionId: string } | null; pendingSubmit: string | null; observedEnabled: boolean | null };
  beginEngineSwitch(requestId: string, target: EngineSwitchTarget): number | null;
  beginOrchestrationToggle(requestId: string): string | null;
  beginOrchestrationSubmit(requestId: string): string | null;

  /** Current host verdict, refreshed after reconnect replay. */
  claudeRestartAvailable: boolean;
  /** Host-authoritative external-engine projection; null means historical core wire. */
  engine: EnginePresentation | null;
  /**
   * Codex-fixes (cut §2(k).3): a model/preset change the host has
   * accepted but not yet applied — see `PendingEngineChange`'s own doc
   * comment. Null when nothing is queued (the common case: `engine === null`
   * for core, or an engine session with no outstanding change). Part of the
   * session slice so a respawn/reset clears it — a fresh host has nothing
   * pending yet.
   */
  pendingEngineChange: PendingEngineChange | null;
  engineSwitch: { enabled: true; generation: number } | null;
  pendingEngineSwitch: PendingEngineSwitch | null;
  /**
   * Host-authoritative shell (AnyCode chrome) capability projection (design
   * §2(f)/§3.2): null for core (legacy wire) OR whenever the host
   * omitted it -- every consumer treats null the SAME as "every shell
   * feature enabled" (`shell?.x ?? true`), never as "everything disabled".
   */
  shell: ShellCapabilitiesProjection | null;
  pendingReasoningEffort: ReasoningEffort | null;
  reasoningEffort: ReasoningEffort;
  /** Effort levels the current model supports; undefined ⇒ hide the selector. */
  availableEffortLevels: ReasoningEffort[] | undefined;
  /**
   * W3: live image-input verdict for the CURRENT model, carried on
   * `host_ready`/`model_changed` (W2). `undefined` means the host omitted the
   * field (no seam wired, or a legacy host) — the renderer then applies NO
   * model-level attachment gating, exactly today's behavior.
   * Lives alongside `model`/`reasoningEffort` (NOT in `SessionSlice`) for the
   * same reason: `host_ready` sets it explicitly, `performReset` must not
   * clear it out from under an in-flight model pick.
   */
  imageInput: boolean | undefined;
  /**
   * slice D: whether a recognizer connect is configured, so images can
   * still be attached to a model that cannot see them — the host runs them
   * through the `InspectImage` fallback instead of the model's own vision.
   * `undefined` means the host never sent the field (a legacy host); the
   * renderer then gates on `imageInput` alone, exactly today's behavior.
   * Lives beside `imageInput` for the same reason: `host_ready` sets it
   * explicitly and `performReset` must not clear it out from under a live
   * recognizer config.
   */
  imageFallback: boolean | undefined;
  /** host says the context window is the assumed 128K fallback (set by host_ready/model_changed). */
  contextWindowAssumed: boolean | undefined;
  modelSettingsConnectionId: string | null | undefined;
  /**
   * the host's steering verdict from `host_ready`
   * (engine-level: core's deferred-injection slot / Codex app-server steer).
   * null on a legacy host or an engine without the seam (claude) — the
   * composer then keeps the prompt-queue fallback for sends while running.
   * Reset with the host_ready respawn reset (performReset clears it via the
   * same explicit re-set below).
   */
  steering: { supported: boolean; ready: boolean } | null;
  turn: TurnState;
  /** Last admitted turn, retained after it ends for usage selection. */
  latestTurnId: string | null;
  transcript: TranscriptBlock[];
  todoReminderState: { count: number; threshold: number } | null;
  permission: PermissionUiRequest | null;
  unattended: boolean;
  /** While `unattended`: the ask that expired unanswered, as the host reports it (what the banner names and offers to retry). */
  expiredApproval: WireExpiredApproval | null;
  /** While `unattended`: asks denied without asking since the latch armed. */
  deniedWhileUnattended: number;
  /** The host's answer to the last `approval_retry`: whether that expired request was approved once. */
  approvalRetry: { requestId: string; approved: boolean } | null;
  /**
   * S1: toolCallIds of live Agent tool_call blocks whose child is
   * currently blocked on a permission ask (mirrors `SubagentSubStatus.waiting`
   * presence across the transcript, maintained incrementally by
   * `patchSubagentAttention`/`patchSubagentEnd` rather than scanned). A SET,
   * not a counter — a duplicate `waiting:true` for the same toolCallId must
   * stay a single member, or the matching single `waiting:false`/settle would
   * leave a phantom entry the row can never clear. `deriveCoarse`
   * (tab-status-store.ts) reads only `.size > 0` so the parent row's
   * `needsApproval` goes true while ANY child waits, in O(1) — never iterate
   * the transcript here. Part of the session slice so a respawn/reset/rewind
   * clears it alongside the blocks it indexes.
   */
  waitingSubagents: ReadonlySet<string>;
  /** Only starts observed on this host connection count. History alone never proves liveness. */
  liveSubagents: ReadonlySet<string>;
  /** Native Claude runs can have no top-level transcript card (nested agents). */
  liveClaudeAgents: ReadonlyMap<string, { agentType: string; description: string; startedAt: number }>;
  /** Transient toast-channel notice; null when nothing is pending. Fed by the reducer, rendered by MVP.5. */
  notice: Notice | null;
  /**
   * the running turn is parked waiting for the network (a
   * `waiting_for_network` event). Cleared by the recovery `stream_retry`, and
   * by the turn's end. Drives the "Waiting for network…" status line only.
   */
  waitingForNetwork: boolean;
  /**
   * review F2: open waiting episodes per source — the parent's
   * own model port and inline-subagent children share one network, so both
   * can park at once; `waitingForNetwork` is this map's `sum > 0` projection
   * so the banner survives the FIRST recovery of a simultaneous pair.
   */
  networkWaitEpisodes: { parent: number; subagent: number };
  /** Last `context_usage` reading (design §2.12); null before the first one arrives in a session. */
  modelSelectionAck?: ModelSelectionAck | null;
  effortSelectionAck?: ModelSelectionAck | null;
  contextUsage: ContextUsage | null;
  /** Last fatal message from the host (e.g. sanitizer failure); null once nothing has fired yet. */
  lastFatal: string | null;
  hostFailure: import("../../shared/host-failure.js").HostFailure | null;
  /**
   * GitHub #6: the tab is stopped for good because its workspace folder is gone
   * (main checked before forking and delivered an error instead of a host). Part
   * of the session slice so a real `host_ready` — the folder came back and a
   * host finally booted — clears it. Only this terminal condition may hide the
   * connection lines; an ordinary fatal leaves them alone (a failed turn or
   * compaction does not stop the host from reconnecting).
   */
  workspaceMissing: boolean;
  /**
   * Latest MCP server status snapshot (design slice-3.2-cut.md §3.5/§6, task
   * 3.2.4): mirrors the host's `mcp_status` message verbatim — a full
   * replacement of the array on every change, never merged. Empty before the
   * first snapshot arrives (fresh boot) or when this tab's host has zero MCP
   * servers configured. SettingsScreen renders it; no other component reads it.
   */
  mcpServers: McpServerStatus[];
  /** Latest LSP server status snapshot from the host, replaced wholesale. */
  lspServers: LspServerStatus[];
  /** Static command-hook config list for this session, replaced wholesale on host bind. */
  hookDeclarations: CommandHookDeclaration[];
  /** Hook config load error, if the host fail-softed to no command hooks. */
  hookConfigError: string | null;
  /** this folder's pending project-trust question, or null once decided. */
  workspaceTrust: WorkspaceTrustRequest | null;
  /** Latest background-task snapshots from the host, replaced wholesale. */
  backgroundTasks: BackgroundTaskSnapshot[];
  claudeBackgroundTasks: Array<Extract<WireAgentEvent, { type: "claude_background_task" }>>;
  /** Last known state per launching tool call (bounded), independent of the popover list cap: feeds the Bash card link. */
  claudeTaskByToolCall: Record<string, Extract<WireAgentEvent, { type: "claude_background_task" }>>;
  claudeTaskOutput: { taskId: string; requestId: string; sessionRef?: string } | null;
  claudeSubagentTranscript: { requestId: string; toolCallId: string; result: ClaudeSubagentTranscriptResult } | null;
  claudeTurnPreview: Extract<WireAgentEvent, { type: "claude_turn_preview" }>["preview"];
  /** Accumulated output chunks keyed by taskId. */
  backgroundTaskOutput: Record<string, string>;
  /**
   * Detached (background) child agents still running for this session, as the
   * host's registry last pushed them (background_children, replaced wholesale).
   * Their parent turn has already ended, so this is the only live sign of them.
   */
  backgroundChildren: WireBackgroundChild[];
  /** `countRunningBackgroundChildren(backgroundChildren)`, kept in step so the per-tab status derivation stays O(1). */
  runningBackgroundChildren: number;
  /**
   * The engine's background agent count as the host last reported it (Claude CLI today). `abandoned` = the session ended with work unsettled
   * (it stays true until new work starts). `settledAt` = when a count of 0 really happened, which is earlier than its report.
   */
  engineBackgroundAgents: { count: number; abandoned: boolean; settledAt?: number; waiting?: ReadonlyArray<WaitingClaudeAgent> };
  /** Running Bash/monitor tasks the composer lists (`claudeBackgroundTasks`), kept in step so the per-tab status derivation stays O(1). */
  runningBackgroundTasks: number;
  recentBackgroundChildren: WireBackgroundChild[];
  failedBackgroundChildren: WireBackgroundChild[];
  /**
   * Report identities of failed rows the user dismissed in this session, so a
   * replayed child_report cannot bring a dismissed row back. Cleared by
   * `reset()` only, never by a parent turn.
   */
  dismissedFailedChildReports: string[];
  /** Model turns this tab finished (`turn_end` count) — a live child's "turn N" while its loop still runs. */
  modelTurns: number;
  /**
   * GUI-git slice (design slice-5.8-cut.md §2.5): per-tab, part of the session
   * slice so `reset()`/a respawned `host_ready` clear it wholesale — a fresh

   */
  git: GitSlice;
  /**
   * Telemetry + repo-map read-only status surface (design slice-P7.8-cut.md
   * §3.4): mirrors the host's `env_status` message verbatim, replaced
   * wholesale. Null before the first snapshot arrives (fresh boot) or when
   * this tab has no active host yet. Consumed only by the Settings
   * "Environment" pane.
   */
  envStatus: WireEnvStatus | null;
  /**
   * Latest per-category context-token breakdown (slice P7.17 · F12), fetched on
   * demand when the ctx-meter popover opens (context_breakdown reducer branch);
   * null until the first response arrives / after reset. Part of the session
   * slice so a respawn clears it. The popover renders a skeleton while null.
   */
  claudeCommands: { requestId: string; rows: ClaudeCommandRow[] } | null;
  contextBreakdown: WireContextBreakdown | null;
  /**
   * Session-wide accumulated token totals (slice P7.17 · F12 W3): summed
   * across every `finish` AgentEvent by `accumulateSessionTokens`. Part of
   * the session slice so a respawn/reset clears it. Null until the first
   * `finish` of the session lands. The ctx-popover's sole reader.
   */
  sessionTokens: SessionTokens | null;
  /**
   * the DURABLE provider-usage audit slice, restored
   * from SQLite via `session_checkpoint.usageAudit` (REPLACE-merge: the
   * host's lastStep/totals/totalSteps win) and the `usage_audit` list reply
   * (fetched when the ctx-popover opens). `list: null` = never loaded /
   * foreign host that never answers. Part of the session slice so a
   * respawn/reset clears it. The ctx-popover's sole reader.
   */
  usageAudit: {
    lastStep: WireUsageAuditStep | null;
    totals: WireUsageAuditTotals | null;
    totalSteps: number;
    list: WireUsageAuditStep[] | null;
  };
  /**
   * Codex subscription-quota snapshot (codex-profiles cut §3.4/§6):
   * seeded from `host_ready.engine.quota` and REPLACED wholesale by every
   * `engine_quota` AgentEvent — the sparse merge (null never wipes a known
   * field) already happened host-side (`shared/codex-quota.ts`'s
   * `mergeCodexRateLimits`), so the renderer only ever stores the latest
   * snapshot as-is. Null when the engine has no quota reporting (core, or
   * before the first snapshot arrives). Part of the session slice so a
   * respawn/reset clears it. The ctx-popover's sole reader.
   */
  quota: CodexRateLimitsWire | null;
  /**
   * Checkpoint timeline snapshot (slice P7.26/R2): fetched on demand when the
   * timeline panel opens (`checkpoint_list_request`), replaced wholesale on
   * each `checkpoint_list` reply. Part of the session slice so a respawn/reset
   * clears it. Empty both when no checkpoint has been captured yet AND when
   * the checkpoint seam is disabled — the wire carries no way to tell those
   * apart (design slice-P7.26-R2-ratification.md §2.1), so the panel's empty
   * state must stay honest about that ambiguity.
   */
  checkpoints: WireCheckpointMeta[];
  /**
   * Outcome of the last `rewind_request` sent this session; null before the
   * first one. Set alongside the toast the reducer raises on the same event
   * (design §1) — no dedicated reader yet, kept for a future timeline "last
   * rewind" readout.
   */
  lastRewindResult: RewindResultInfo | null;

  /** W8: the exact text+images last actually sent (see `LastSentMessage` doc). Part of the session slice. */
  lastSentMessage: LastSentMessage | null;
  /**
   * W8: the CURRENT turn's most recent `error` AgentEvent's retry
   * metadata (overwritten by every error this turn — only the last one before
   * a `loop_end` matters), read by the `loop_end` handler to decide whether to
   * arm `retry`. Part of the session slice; cleared on `turn_started`.
   */
  lastErrorRetry: ErrorRetryMeta | null;
  /** W8 armed Try-again offer; see `RetryOffer` doc. Part of the session slice. */
  retry: RetryOffer | null;
  /**
   * the host-pushed in-flight prompt of the CURRENT outer turn
   * (`pending_prompt` wire message, core-only). Rendered as a REAL pending
   * bubble block (`pending:{turnId}`, appended by the pending_prompt handler
   * itself) only while no durable user item (turnId, step 0) exists — the
   * hydrated user_text block takes over the rendering the moment the frame
   * is persisted. Cleared by every empty `pending_prompt` push (host clears
   * at every terminal: teardown, cancel, shutdown, rewind, continuation) and
   * by the session-slice reset. Part of the session slice.
   */
  pendingPrompt: { turnId: string; requestId: string; text: string; images?: ImageAttachment[] } | null;

  /**
   * steers sent directly to the host while a turn is running on a
   * child surface (`user_message` already on the wire, its `turn_started`
   * not yet seen). Shown outside stream order in the composer queue area;
   * appended as a `user_text` block ONLY on a matching `turn_started`
   * (delivery position), removed by a matching `turn_rejected` without
   * appending. Ordinary Claude sends use pendingEcho until native acceptance
   * or terminal resolution; they do not create steer delivery records.
   * Part of the session slice — cleared by reset()/respawn.
   */
  pendingSteers: { requestId: string; text: string; images?: readonly ImageAttachment[]; sentMessage: LastSentMessage; pendingEcho?: true }[];
  /**
   * rework (Opus defects 1+2): requestIds of the entries in
   * `pendingSteers` this tab's own core-engine `steer_message` path owns (a
   * CHILD surface's `user_message` steers are host-queued and deliver at
   * their own next `turn_started` — they are NOT in here). Only these
   * entries are re-queued into `promptQueue` when the turn ends or the host
   * reports `steer_requeued` without delivering; child-surface entries
   * survive `loop_end` untouched (regression).
   */
  uiSteerPending: string[];

  /**
   * Prompt queue (slice P7.14 · F15): FIFO of prompts the user entered while a
   * turn was running, head = index 0. NOT part of the session slice — survives
   * a host respawn (see the section comment above `QueuedPrompt`).
   */
  promptQueue: readonly QueuedPrompt[];
  orchestrationDeliveries: readonly OrchestrationDelivery[];
  /** Uncommitted queue edit, owned by this tab and this queue item. */
  queueEditDraft: { id: string; text: string } | null;
  composerRolePicker: { id: string; task: string | null; forToggle: boolean; draft?: RolesDraft; seededDraft?: RolesDraft | null; saveOperation?: string; completionClaim?: string; deliveryRequestId?: string; sourceDraft?: boolean } | null;
  contextWindowDraft: { id: string; connection: ProviderConnection; model: string; raw?: string } | null;
  /** Recovered composer draft; tab-scoped across component unmounts. */
  restoredComposerDraft: { text: string; images: readonly QueuedPromptImage[]; orchestrate?: "enable"; initialPicks?: QueuedPrompt["initialPicks"]; deliveryRequestId?: string } | null;
  composerImageGeneration: number;
  completedComposerImages: readonly QueuedPromptImage[];
  pendingComposerImages: readonly { id: string; name: string }[];
  /**
   * Cross-review F2 (2026-10-24): requestIds of the steers whose text was
   * ALREADY recovered into `promptQueue` from a `steer_requeued` message (the
   * reload-recovery path — no pendingSteers entry existed). NOT part of the
   * session slice (mirrors promptQueue): the replay ring may re-deliver the
   * same steer_requeued after a host_ready, and this list keeps that duplicate
   * from enqueueing the text twice. Unbounded growth is not a concern: it
   * holds one short id per REFUSED steer in this renderer's lifetime.
   */
  steerRequeueSeen: string[];
  /** True after an anomalous turn end / respawn / reject left the queue held for the user to Resume or Clear. */
  queuePaused: boolean;
  /** Why the prompt queue is paused; read by the PromptQueue banner. */
  queuePauseReason: "max_turns" | "cancelled" | "error" | "rejected";
  /** One-shot Continue offer armed by a max_turns loop_end (remainder 1). */
  continueOffer: { loopEndBlockId: string } | null;
  /**
   * The single item currently "in flight": taken off the queue with its wire
   * `user_message` sent, but its `turn_started` not yet acknowledged. The
   * drainer's re-entrancy gate — non-null means a drain is already underway, so
   * the next drain must wait. Constructed ONLY by `takeQueueHead`.
   */
  queueInFlight: { requestId: string; item: QueuedPrompt; queueIndex?: number } | null;

  /** Single reducer entry point: applies one HostToUiMessage to the store. */
  applyHostMessage(message: HostToUiMessage): void;

  /* */
  setAwaitingPort(): void;
  setPortClosed(): void;
  /** Marks the handshake in flight: port received and ui_ready sent, host_ready not yet received. */
  setAwaitingHostReady(): void;
  /**
   * GitHub #6: `missingWorkspace` marks the terminal case where main refused to
   * start a host because the tab's folder is gone — the banner then shows the
   * error instead of a reconnecting state that can never resolve. Defaults to
   * false: every ordinary exit keeps the connection lines.
   */
  setHostExited(missingWorkspace?: boolean, failure?: import("../../shared/host-failure.js").HostFailure): void;
  /** Records the tab's pinned connection from the tab-port envelope (W10-FIX F2). */
  setPinnedConnection(pinnedConnection: { connectionId: string; providerId: string }): void;
  /** Marks this tab's store as a child surface (CUT-S2 §10.15.1); set once, never cleared. */
  setChildSurface(): void;
  /** Sets or clears (null) the transient notice; the toast UI (MVP.5) dismisses through this. */
  setNotice(notice: Notice | null): void;
  /**
   * Appends the local user's message to the transcript (the wire never echoes
   * user input back, §3). `origin` (slice 2) is `"system"` only when
   * this append is draining a queued detached-child report — see
   * `QueuedPrompt.origin`; absent for every ordinary human-typed send.
   * `images` carries the sent attachments onto the
   * block so the live echo renders thumbnails (spread only when non-empty).
   */
  appendUserText(id: string, text: string, images?: readonly ImageAttachment[], origin?: "system"): void;
  /**
   * records a steer already sent on the wire while a turn was
   * running (child surface). Pending only — NO transcript write; the block
   * is appended by the matching `turn_started`. `text` is the display text
   * (raw, no image annotation); `images` carries the sent
   * attachments onto the delivered block; `sentMessage` keeps the ORIGINAL
   * outgoing text+images for `lastSentMessage` restore at delivery.
   */
  recordPendingSteer(requestId: string, text: string, images: readonly ImageAttachment[] | undefined, sentMessage: LastSentMessage): void;
  /**
   * rework (Opus defect 1): moves a still-pending UI steer
   * (host could not deliver it into the running turn — steer_requeued, or
   * the turn ended before delivery) into the prompt queue at the given
   * index (default: tail), keeping its place among its own kind. The bubble
   * stays visible as a queue item until the drainer delivers it as the next
   * turn — the text is never lost. Core-engine UI steers only.
   */
  requeuePendingSteer(requestId: string, index?: number): void;
  /**
   * rework: marks a pendingSteer entry as this tab's own UI
   * steer (sent via steer_message on a core session) — only UI-owned entries
   * are re-queued at loop_end / steer_requeued; child-surface entries keep
   * their turn_started delivery.
   */
  markUiSteer(requestId: string): void;
  /** Appends a renderer-only persisted provider diagnostic; never sent to the host/model. */
  appendUsageLimitNotice(notice: UsageLimitNotice): void;
  /**
   * Appends the renderer-only provider-switch ledger line (cut-2
   * §D5). The caller supplies the labels/model it wants recorded; `id` is
   * minted here unless one is passed (tests pin it). Must be called AFTER the
   * respawned host's `host_ready` — `performReset` wipes the transcript, so a
   * line written before it would never be seen.
   *
   * while the hydrated history has not arrived yet
   * (`hostHistoryArrived` false) the marker is STAGED (with the caller's
   * optional `sessionId`) and flushed at the `session_history` boundary —
   * staged/persisted renderer-locally, never sent to the host/model.
   */
  appendConnectionChanged(
    block: Omit<Extract<TranscriptBlock, { kind: "connection_changed" }>, "kind" | "id"> & {
      id?: string;
      sessionId?: string | null;
    },
  ): void;
  /**
   * restores persisted provider-switch markers into the
   * transcript at their recorded history boundaries (chronological; ids
   * already present are skipped; null/missing/truncated anchors insert at the
   * earliest visible boundary). Pure transcript insertion — no writes, no
   * host sends.
   */
  insertConnectionChangedAt(records: readonly ConnectionSwitchRecord[]): void;
  /**
   * W8: snapshots the text+images just put on the wire as
   * `lastSentMessage`, so a later terminal retryable failure can offer to
   * replay this SAME content. Called at every `user_message` send site
   * (Composer's direct path; tab-registry's queue-drain and initial-prompt
   * paths) — NOT a new send path of its own.
   */
  recordSentMessage(text: string, images: readonly QueuedPromptImage[], requestId?: string, orchestrate?: "enable", initialPicks?: QueuedPrompt["initialPicks"], parentRequestId?: string, systemOriginId?: string, trackDirect?: boolean, systemItems?: readonly QueuedPrompt[]): void;
  returnUnsentQueueBatch(requestId: string): void;
  dismissRejectedDelivery(requestId: string): void;
  /** Local presentation only: drops one failed background row; never touches the child, its worktree or its report. */
  dismissFailedBackgroundChild(childSessionId: string): void;
  claimRecoveryAttempt(sourceId: string, requestId: string, text: string, images: readonly QueuedPromptImage[], picks: QueuedPrompt["initialPicks"], opts?: {orchestrate?:"enable"; pickerId?:string; bindDraft?:boolean}): boolean;
  enqueueRecoveryPrompt(sourceId: string, item: Omit<QueuedPrompt,"id" | "recoverySourceId">): boolean;
  markOrchestrationDeliveryUnknown(requestId: string): void;
  retryRejectedSystemDelivery(requestId: string): void;
  holdBlockedRecovery(requestId: string): void;
  cancelUnsentSystemRetry(requestId: string): void;
  /**
   * W8 one-shot consume: clears `retry` synchronously (so the button
   * cannot be clicked twice even while the resend is merely queued, not yet
   * an acknowledged turn) and returns the offer that was just cleared (null
   * if there was none — a stale/double click).
   */
  consumeRetry(): RetryOffer | null;
  /**
   * one-shot consume: mirrors `consumeRetry` semantics —
   * return-and-clear (null when nothing armed), so the Continue button
   * cannot fire twice.
   */
  consumeContinue(): { loopEndBlockId: string } | null;
  /**
   * Records a pending git request keyed by `requestId` so the matching
   * `git_result` can be dispatched (the caller sends the wire message itself
   * via useTabSend). A `kind:"diff"` request also stamps `git.diff` with the
   * requested {path,target} (text empty until the result lands) so a later
   * out-of-order diff result can be stale-dropped (see the `git_result` reducer).
   */
  gitRequestStarted(requestId: string, request: GitPendingRequest): void;
  /** Opens/closes the right-hand Git Review panel. */
  gitSetPanelOpen(open: boolean): void;
  /** Switches the git panel's active view (changes/history/diff). */
  gitSetView(view: GitPanelView): void;
  /**
   * Stages a destructive intent for the confirm dialog. REFUSES (returns false,

   * may be writing the same files). Returns true when the intent was staged.
   */
  gitStageConfirm(intent: GitDestructiveIntent): boolean;
  /** Clears the staged destructive intent (Cancel/Esc/after-dispatch). */
  gitClearConfirm(): void;
  /**
   * Full session reset: clears turn/transcript/permission/notice/
   * contextUsage/lastFatal, and drains the rAF delta buffers (pendingText/
   * pendingReasoning — otherwise-invisible closure state that lives outside
   * this store, see the rAF batching section below).
   *

   * say reset is "NOT called on renderer reload or host respawn" because

   * respawn story — main's `TabHostManager` now treats every respawn as a

   * persisted history replaces the old process's memory). A `host_ready`
   * arriving on an already-hydrated store is therefore never "the same
   * session continuing" — it is always a NEW, now-authoritative process — so
   * `applyHostMessage`'s `host_ready` branch calls this same reset path
   * before the `session_history`/replay that follows on the same port
   * hydrates the transcript from persisted truth. `reset()` itself is
   * unchanged as the public action for a workspace switch or other explicit
   * "start over" call site.
   */
  reset(): void;

  // ── prompt queue actions (slice P7.14 · F15) — pure reducer mutations, no IPC ──
  /**
   * Appends a prompt to the queue tail, minting its `id`, and RETURNS that id.
   * Returning the id (rather than making the caller read it back off the tail)
   * is load-bearing: at truly-idle the enqueue synchronously fires the drainer,
   * which pops the just-added item into `queueInFlight` before any tail read —
   * so the tail no longer holds this item. The UI's Composer ignores the return.
   */
  enqueuePrompt(item: Omit<QueuedPrompt, "id">): string;
  /** Replaces the text of the queued prompt matching `id` (no-op on an unknown id); images are not editable in v1. */
  editQueuedPrompt(id: string, text: string): void;
  /** Removes the queued prompt matching `id` (no-op on an unknown id). */
  deleteQueuedPrompt(id: string): void;
  /**
   * ATOMICALLY takes the head of the queue and marks it in flight under
   * `requestId`. Returns null (no state change) when the queue is empty, paused,
   * or already has an item in flight — the double-guard that makes the drainer
   * re-entrancy-safe. The SOLE constructor of `queueInFlight`.
   */
  takeQueueHead(requestId: string): QueuedPrompt | null;
  /** Clears the paused flag so the drainer can resume (Resume button). */
  resumeQueue(): void;
  /** Empties unsent items and un-pauses; a posted in-flight request stays correlated. */
  clearQueue(): void;
}

/**
 * Renderer-side echo of one `rewind_result` (slice P7.26/R2, design
 * slice-P7.26-R2-ratification.md §1). No dedicated consumer yet beyond the
 * toast the reducer raises alongside it, PLUS `requestId` (W3-FIX): the
 * automation facade's `checkpointRewind` correlates its own dispatched
 * request against this field rather than "any change to this slot", since two
 * concurrent rewinds (or a stale result the facade merely raced past) would
 * otherwise both look like a satisfied wait. NOT in `TabStateSnapshot`
 * (automation.ts) — this stays a facade-only read via the tab's live store,
 * same posture as before.
 */
export interface RewindResultInfo {
  requestId: string;
  ok: boolean;
  reason?: string;
  conversationRestored: boolean;
  restoredPaths: number | null;
  safetyCheckpointId?: string;
}

interface SessionSlice {
  claudeRestartAvailable: boolean;
  engine: EnginePresentation | null;
  /** Codex-fixes (cut §2(k).3): see `PendingEngineChange`'s own doc comment. */
  pendingEngineChange: PendingEngineChange | null;
  engineSwitch: { enabled: true; generation: number } | null;
  pendingEngineSwitch: PendingEngineSwitch | null;
  /** Design §2(f)/§3.2: mirrors `engine` -- reset alongside it on a respawn/reset. */
  shell: ShellCapabilitiesProjection | null;
  turn: TurnState;
  latestTurnId: string | null;
  transcript: TranscriptBlock[];
  todoReminderState: { count: number; threshold: number } | null;
  permission: PermissionUiRequest | null;
  unattended: boolean;
  /** While `unattended`: the ask that expired unanswered, as the host reports it (what the banner names and offers to retry). */
  expiredApproval: WireExpiredApproval | null;
  /** While `unattended`: asks denied without asking since the latch armed. */
  deniedWhileUnattended: number;
  /** The host's answer to the last `approval_retry`: whether that expired request was approved once. */
  approvalRetry: { requestId: string; approved: boolean } | null;
  /** S1: see `DesktopState.waitingSubagents`'s own doc comment. */
  waitingSubagents: ReadonlySet<string>;
  /** Only starts observed on this host connection count. History alone never proves liveness. */
  liveSubagents: ReadonlySet<string>;
  /** Native Claude runs can have no top-level transcript card (nested agents). */
  liveClaudeAgents: ReadonlyMap<string, { agentType: string; description: string; startedAt: number }>;
  notice: Notice | null;
  /** see DesktopState.waitingForNetwork. */
  waitingForNetwork: boolean;
  /** GitHub #6: see DesktopState.workspaceMissing. */
  workspaceMissing: boolean;
  /** review F2: see DesktopState.networkWaitEpisodes. */
  networkWaitEpisodes: { parent: number; subagent: number };
  modelSelectionAck?: ModelSelectionAck | null;
  effortSelectionAck?: ModelSelectionAck | null;
  contextUsage: ContextUsage | null;
  mcpServers: McpServerStatus[];
  lspServers: LspServerStatus[];
  hookDeclarations: CommandHookDeclaration[];
  hookConfigError: string | null;
  workspaceTrust: WorkspaceTrustRequest | null;
  backgroundTasks: BackgroundTaskSnapshot[];
  claudeBackgroundTasks: Array<Extract<WireAgentEvent, { type: "claude_background_task" }>>;
  /** Last known state per launching tool call (bounded), independent of the popover list cap: feeds the Bash card link. */
  claudeTaskByToolCall: Record<string, Extract<WireAgentEvent, { type: "claude_background_task" }>>;
  claudeTaskOutput: { taskId: string; requestId: string; sessionRef?: string } | null;
  claudeSubagentTranscript: { requestId: string; toolCallId: string; result: ClaudeSubagentTranscriptResult } | null;
  claudeTurnPreview: Extract<WireAgentEvent, { type: "claude_turn_preview" }>["preview"];
  backgroundTaskOutput: Record<string, string>;
  backgroundChildren: WireBackgroundChild[];
  /** `countRunningBackgroundChildren(backgroundChildren)`, kept in step so the per-tab status derivation stays O(1). */
  runningBackgroundChildren: number;
  /**
   * The engine's background agent count as the host last reported it (Claude CLI today). `abandoned` = the session ended with work unsettled
   * (it stays true until new work starts). `settledAt` = when a count of 0 really happened, which is earlier than its report.
   */
  engineBackgroundAgents: { count: number; abandoned: boolean; settledAt?: number; waiting?: ReadonlyArray<WaitingClaudeAgent> };
  /** Running Bash/monitor tasks the composer lists (`claudeBackgroundTasks`), kept in step so the per-tab status derivation stays O(1). */
  runningBackgroundTasks: number;
  recentBackgroundChildren: WireBackgroundChild[];
  failedBackgroundChildren: WireBackgroundChild[];
  modelTurns: number;
  git: GitSlice;
  envStatus: WireEnvStatus | null;
  claudeCommands: { requestId: string; rows: ClaudeCommandRow[] } | null;
  contextBreakdown: WireContextBreakdown | null;
  sessionTokens: SessionTokens | null;
  /** durable audit slice; see `DesktopState.usageAudit`'s own doc. */
  usageAudit: {
    lastStep: WireUsageAuditStep | null;
    totals: WireUsageAuditTotals | null;
    totalSteps: number;
    list: WireUsageAuditStep[] | null;
  };
  /** Codex subscription-quota snapshot (codex-profiles cut §3.4/§6); see `DesktopState.quota`'s own doc comment. */
  quota: CodexRateLimitsWire | null;
  /** On-demand checkpoint-timeline snapshot (slice P7.26/R2); replaced wholesale on each `checkpoint_list`. */
  checkpoints: WireCheckpointMeta[];
  /** Outcome of the last `rewind_request`, if any this session; null before the first one. */
  lastRewindResult: RewindResultInfo | null;
  /** W8: the exact text+images last actually sent (see `LastSentMessage` doc). */
  lastSentMessage: LastSentMessage | null;
  /** W8: the CURRENT turn's most recent `error` AgentEvent's retry metadata; cleared on `turn_started`. */
  lastErrorRetry: ErrorRetryMeta | null;
  /** W8 armed Try-again offer; see `RetryOffer` doc. */
  retry: RetryOffer | null;
  /**
   * the host-pushed in-flight prompt of the CURRENT outer turn
   * (`pending_prompt` wire message, core-only). Rendered as a pending bubble
   * only while no durable user item (turnId, step 0) exists — the hydrated
   * user_text block takes over the rendering the moment the frame is
   * persisted. Cleared by every empty `pending_prompt` push (host clears at
   * every terminal: teardown, cancel, shutdown, rewind success, continuation)
   * and by the session-slice reset.
   */
  pendingPrompt: { turnId: string; requestId: string; text: string; images?: ImageAttachment[] } | null;
  /** see DesktopState.pendingSteers. Part of the session slice. */
  pendingSteers: { requestId: string; text: string; images?: readonly ImageAttachment[]; sentMessage: LastSentMessage; pendingEcho?: true }[];
  /** see DesktopState.uiSteerPending. Part of the session slice. */
  uiSteerPending: string[];
  /**
   * §3.7 (part A): tab-scoped orchestrate flag from the host's
   * `orchestrate_changed` ack. Part B renders the ModeMenu row/dialog.
   */
  orchestrateActive: boolean;
}

function initialSessionSlice(): SessionSlice {
  return {
    claudeRestartAvailable: false,
    engine: null,
    pendingEngineChange: null,
    engineSwitch: null,
    pendingEngineSwitch: null,
    shell: null,
    turn: { status: "idle", turnId: null, requestId: null },
    latestTurnId: null,
    transcript: [],
    todoReminderState: null,
    permission: null,
    unattended: false,
    expiredApproval: null,
    deniedWhileUnattended: 0,
    approvalRetry: null,
    waitingSubagents: new Set<string>(),
    liveSubagents: new Set<string>(),
    liveClaudeAgents: new Map(),
    notice: null,
    waitingForNetwork: false,
    // GitHub #6: cleared by every respawn/reset — a folder that came back and
    // got a real host must not keep the missing-workspace banner.
    workspaceMissing: false,
    // review F2: per-source count of open waiting episodes
    // (parent + inline-subagent children share one network, so both can park
    // at once). waitingForNetwork is its `sum > 0` projection.
    networkWaitEpisodes: { parent: 0, subagent: 0 },
    modelSelectionAck: null,
    effortSelectionAck: null,
    contextUsage: null,
    mcpServers: [],
    lspServers: [],
    hookDeclarations: [],
    hookConfigError: null,
    workspaceTrust: null,
    backgroundTasks: [],
    claudeBackgroundTasks: [],
    claudeTaskByToolCall: {},
    claudeTaskOutput: null,
    claudeSubagentTranscript: null,
    claudeTurnPreview: null,
    backgroundTaskOutput: {},
    backgroundChildren: [],
    runningBackgroundChildren: 0,
    engineBackgroundAgents: { count: 0, abandoned: false },
    runningBackgroundTasks: 0,
    recentBackgroundChildren: [],
    failedBackgroundChildren: [],
    modelTurns: 0,
    git: initialGitSlice(),
    envStatus: null,
    claudeCommands: null,
    contextBreakdown: null,
    sessionTokens: null,
    usageAudit: { lastStep: null, totals: null, totalSteps: 0, list: null },
    quota: null,
    checkpoints: [],
    lastRewindResult: null,
    lastSentMessage: null,
    lastErrorRetry: null,
    retry: null,
    pendingPrompt: null,
    pendingSteers: [],
    uiSteerPending: [],
    orchestrateActive: false,
  };
}

/**
 * Toast text for permission settlements that did not originate from the UI
 * itself (design §5: the modal closes with a toast explaining why). A plain
 * UI answer produces no notice — the user just clicked the button.
 */
const PERMISSION_SETTLE_TEXT: Record<Exclude<Extract<HostToUiMessage, { type: "permission_settled" }>["origin"], "ui">, string> = {
  external: "Answered from the Sessions API.",
  timeout: "Permission request timed out — denied.",
  turn_cancelled: "Turn cancelled — pending permission denied.",
  disconnect: "UI disconnected — pending permission denied.",
  shutdown: "Shutting down — pending permission denied.",
};

// ─────────────────────────────────────────────────────────────────────────

//
// text_delta/reasoning_delta arrive far more often than the UI needs to
// repaint (a naive `set()` per delta is the known B4.4 footgun). Deltas are
// accumulated in plain Maps (block id -> concatenated text-so-far) that live
// outside zustand state entirely, so appending to them never triggers a
// re-render; a single flush per animation frame drains them into the store
// in one `set()` call. All non-delta agent events (tool cards, loop_end,
// text_start/reasoning_start creating the block shell, etc.) apply
// immediately, per §5.
//
// The scheduler is injected (`FrameScheduler`) instead of calling
// `requestAnimationFrame` directly so tests can supply a manual/fake
// scheduler and assert "N deltas -> 1 scheduled flush" deterministically,
// without depending on real frame timing.
// ─────────────────────────────────────────────────────────────────────────

export interface FrameScheduler {
  /** Schedules `flush` to run once "soon" (e.g. next animation frame). */
  schedule(flush: () => void): void;
}

const defaultScheduler: FrameScheduler = {
  schedule(flush) {
    // boundary fix: `requestAnimationFrame` is reached through
    // `globalThis` with a structural cast, not a bare DOM-global identifier —
    // this module is imported by host-side integration tests
    // (session-reconnect.test.ts) whose tsconfig (node lib, no DOM) must
    // still typecheck. Runtime behavior in the renderer is byte-identical
    // (the global resolves to the very same function), and the non-browser
    // fallback below is unchanged.
    const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
    if (typeof raf === "function") {
      raf(flush);
    } else {
      // Non-browser fallback (shouldn't happen in the renderer at runtime,
      // but keeps this module importable from a plain Node test context).
      setTimeout(flush, 0);
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────
// Session-history hydration (design §3.3, task 2.1.5).
//
// Projects a resumed session's persisted `WireHistoryItem[]` into
// `TranscriptBlock[]`, pure and side-effect free so the mapping itself is
// unit-testable without a live store. Mapping:
//   - `user` message (role "user") -> one `user_text` block, text run through
//     `stripReminderBlocks` (host/core reminder-injection tags stripped
//     presentation-only, wire payload stays honest); if the message is
//     entirely a stripped block (trim()-empty remainder), no block is emitted
//     at all (design slice-P7.9-cut.md §3.5).
//   - `user` message carrying `kind:"compact_summary"` (GitHub #36) -> one
//     `restored` compaction row holding the summary text, NOT a user bubble:
//     it is the model's summary of the compacted prefix, not something the
//     human typed, and the row is where it can be read in full / copied.
//   - `assistant` message -> one block per part, in part order: a `text` part
//     becomes `assistant_text`; a `tool_call` part becomes a `tool_call`
//     block, paired with the `ToolResultPart` of the matching `toolCallId`
//     later in the same turn. Parallel native calls may each occupy their
//     own assistant item before either result arrives. No match
//     (truncation cut the pairing tool-message, or history is a defective
//     resume snapshot) -> status stays "proposed", modelText stays null.
//     `snapshots` is always `{before: null, after: null}` — diffs are never
//     persisted, an honest limitation (design §8).
//   - `tool` message -> no block of its own; it is only consumed above for
//     pairing.
//   - persisted reasoning -> a collapsed reasoning block.
// Block id = `${item.id}:${partIdx}` (`item.id` is the persisted item's own
// stable uuid) — a `user` item has exactly one part, so its id is
// `${item.id}:0`.
// ─────────────────────────────────────────────────────────────────────────

export function projectHistoryToBlocks(items: readonly WireHistoryItem[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];

  const awaiting = new Map<string, AssistantPart>();
  const results = new Map<AssistantPart, ToolResultPart>();
  const redactedResults = new Set<ToolResultPart>();
  let previousTurn: string | undefined;
  for (const item of items) {
    if (item.kind === "turn_error") { awaiting.clear(); continue; }
    const message = item.message;
    if (message.role === "user" || (item.turnId !== undefined && item.turnId !== previousTurn)) awaiting.clear();
    previousTurn = item.turnId;
    if (message.role === "assistant") {
      for (const part of message.content) if (part.type === "tool_call") awaiting.set(part.toolCallId, part);
    } else if (message.role === "tool") {
      for (const result of message.content) {
        if (item.kind === "compaction_redacted") redactedResults.add(result);
        const call = awaiting.get(result.toolCallId);
        if (call) results.set(call, result);
        awaiting.delete(result.toolCallId);
      }
    }
  }

  for (const item of items) {
    const message = item.message;
    if (item.kind === "turn_error") {
      if (item.error) blocks.push({ kind: "error", id: `${item.id}:0`, error: item.error });
      continue;
    }

    // GitHub #36: core's compaction installs its summary as a user-role
    // `compact_summary` item — the ONE durable trace a swap leaves in history.
    // Projecting it as an ordinary `user_text` bubble (the pre-#36 behaviour)
    // put the model's summary in the human's voice and left nothing to open;
    // a `restored` compaction row carries the same text (it starts expanded,
    // so nothing that used to be visible is hidden) and adds the summary's
    // own detail view. Marker items other engines write under the same `kind`
    // (codex truncation markers) are ASSISTANT-role and never reach this
    // branch, so they keep rendering as ordinary assistant text.
    if (message.role === "user" && item.kind === "compact_summary") {
      blocks.push({
        kind: "compaction",
        id: `${item.id}:0`,
        status: "done",
        summary: message.content,
        summaryItemId: item.id,
        restored: true,
        // The legacy fallback: this text was found in the history, not in a
        // durable record, so the card must not pretend to know which prompt
        // produced it (it labels the shown instruction as the current one).
        summaryOrigin: "history",
      });
      continue;
    }

    if (message.role === "user" && item.kind === "compaction_redacted") continue;
    if (message.role === "user") {
      const text = stripReminderBlocks(message.content);
      if (text !== message.content && text.trim() === "") {
        continue;
      }
      blocks.push({
        kind: "user_text",
        id: `${item.id}:0`,
        text,
        ...(message.images?.length ? { images: message.images } : {}),
        // slice 2: reload-path parity with the live append (store.ts's
        // appendUserText) — a persisted `HistoryItem.origin` rehydrates into
        // the SAME system-card view, not the ordinary user bubble.
        ...(item.origin !== undefined ? { origin: item.origin } : {}),
        ...(typeof item.createdAt === "number" && item.createdAt > 0 ? { at: item.createdAt } : {}),
      });
      continue;
    }

    if (message.role === "tool") {
      // Consumed by the preceding assistant item's tool_call pairing below;
      // a tool-role item never gets its own transcript block.
      continue;
    }

    // message.role === "assistant"
    message.content.forEach((part: AssistantPart, partIdx: number) => {
      const id = `${item.id}:${partIdx}`;
      if (part.type === "text") {
        if (item.kind === "compaction_redacted") return;
        if (part.text.trim()) blocks.push({ kind: "assistant_text", id, text: part.text });
        return;
      }
      if (part.type === "reasoning") {
        // Replayable reasoning (GitHub #41) shows as a finished, collapsed block.
        if (part.text !== "") blocks.push({ kind: "reasoning", id, text: part.text, collapsed: true });
        return;
      }
      const result = results.get(part);
      // Persisted subagent card (slice S1, CUT-S1 §3 W5 point 1):
      // the paired tool_result's `presentation.subagent` is the durable
      // terminal snapshot a settled Agent call wrote (core W1-W3) — decode
      // is the LAST line of defense here (`loadHistory` parses the item's
      // JSON with no validation of its own, sqlite-persistence.ts), so any
      // structurally-wrong blob degrades to `null` rather than failing the
      // whole session's hydration. The workflow card (slice S5) has
      // its own persisted terminal snapshot riding the same `presentation`
      // envelope (`presentation.workflow`) and is restored the same way,
      // through the same decode-as-last-line-of-defense.
      const snap = result?.presentation?.subagent !== undefined
        ? decodeSubagentCardSnapshot(result.presentation.subagent, { toolCallId: part.toolCallId, toolName: part.toolName })
        : null;
      if (snap?.target.kind === "inline" && snap.identity.engine === "claude" &&
        snap.final.status === "cancelled" && snap.final.claudeProvisional === undefined &&
        result?.presentation?.subagentOutcomePending === true) {
        snap.final.claudeProvisional = "owner-ended";
      }
      const workflowSnap = result?.presentation?.workflow !== undefined
        ? decodeWorkflowCardSnapshot(result.presentation.workflow, { toolCallId: part.toolCallId, toolName: part.toolName })
        : null;
      const repl = decodeReplSnapshot(part.toolName, result?.presentation?.repl);
      const claudeBashOutcome = decodeClaudeBashOutcome(part.toolName, result?.presentation?.claudeBashOutcome);
      blocks.push({
        kind: "tool_call",
        id,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
        status: result ? result.status : "proposed",
        modelText: result && !redactedResults.has(result) ? stripReminderBlocks(result.text) : null,
        snapshots: { before: null, after: null },
        subagent: snap !== null ? projectSubagentCard(snap) : null,
        ...(snap === null && (result?.presentation?.subagentOutcomePending === true ||
          isSubagentHandoff(result?.presentation?.subagentHandoff, part.toolCallId, part.toolName))
          ? { subagentOutcomeUnknown: true as const } : {}),
        ...(isSubagentHandoff(result?.presentation?.subagentHandoff, part.toolCallId, part.toolName)
          ? { subagentDispatched: true as const } : {}),
        workflow: workflowSnap !== null ? projectWorkflowCard(workflowSnap) : null,
        ...(repl === undefined ? {} : { repl }),
        ...(claudeBashOutcome === undefined ? {} : { claudeBashOutcome }),
      });
    });
  }

  return blocks;
}

/**
 * GitHub #36: turns one durable compaction record into its transcript row.
 * `restored` + `summaryOrigin: "record"` mark it as history-rebuilt evidence
 * (collapsed by default, prompt/model included), so it reads the same on every
 * reopen instead of depending on what this process happened to witness.
 */
export function compactionBlockFromRecord(
  record: CompactionRecord,
): Extract<TranscriptBlock, { kind: "compaction" }> {
  return {
    kind: "compaction",
    id: `compaction-record:${record.id}`,
    recordId: record.id,
    status: record.ok ? "done" : "failed",
    restored: true,
    ...(record.summary !== undefined ? { summaryOrigin: "record" as const } : {}),
    ...(record.trigger !== undefined ? { trigger: record.trigger } : {}),
    ...(record.preTokens !== undefined ? { preTokens: record.preTokens } : {}),
    ...(record.postTokens !== undefined ? { postTokens: record.postTokens } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.skipped === true ? { skipped: true as const } : {}),
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    ...(record.summaryItemId !== undefined ? { summaryItemId: record.summaryItemId } : {}),
    ...(record.prompt !== undefined ? { prompt: record.prompt } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
  };
}

/**
 * The one-slot notice for a finished compaction. Same verdict the transcript row
 * gives (`compactionRowText`): `compaction_end` carries one `error` channel for
 * a refusal and a real failure alike, and the commonest one is core's
 * deliberate no-op. The two surfaces report the same event and must not
 * disagree about it.
 *
 * A structural no-op raises NO notice (UI audit v0.0.49 §C3): its transcript row
 * already states it in plain words, and a toast repeating the same sentence was
 * the second copy — landing on the composer, at the moment nothing had
 * happened. `null` means "say nothing", not "clear the slot".
 */
function compactionEndNotice(
  event: Extract<WireAgentEvent, { type: "compaction_end" }>,
): { kind: "compaction_end"; text: string } | null {
  if (event.skipped === true) {
    return null;
  }
  // Native engines (Codex compaction) may omit both token counts; the verdict
  // below mirrors the transcript row's wording for the same event instead of
  // printing "undefined". One `error` channel serves refusals and failures
  // alike, so the ok:false branch stays "not applied", never "failed".
  let text: string;
  if (!event.ok) {
    text = `Compaction not applied: ${event.error ?? "unknown error"}`;
  } else if (event.postTokens !== undefined) {
    text = `Conversation compacted (${event.preTokens ?? "?"} → ${event.postTokens} tokens).`;
  } else if (event.preTokens !== undefined) {
    text = `Conversation compacted (before: ${event.preTokens} tokens).`;
  } else {
    text = "Conversation compacted.";
  }
  return { kind: "compaction_end", text };
}

/**
 * Where one record's row belongs among the hydrated blocks (GitHub #36).
 *
 * The record has to survive reopen in its ORIGINAL position, but the history it
 * happened against is exactly what it changed. Two anchors, in order of
 * fidelity:
 *  1. the summary item it installed, while that item is still in the history —
 *     the row sits immediately before it (the swap replaced the prefix with
 *     that item);
 *  2. otherwise the item's own clock: the block index of the first history item
 *     created AFTER the compaction. A failed compaction changed nothing, so its
 *     row lands before whatever was said next; a compaction whose summary a
 *     later one folded away lands before that later summary. When nothing is
 *     newer, the row belongs at the end.
 *
 * Pure and exported for the ordering pin.
 */
export function compactionInsertIndex(
  record: CompactionRecord,
  items: readonly WireHistoryItem[],
  offsets: readonly number[],
): number {
  if (record.summaryItemId !== undefined) {
    const index = items.findIndex((item) => item.id === record.summaryItemId);
    if (index !== -1) return offsets[index] ?? 0;
  }
  const next = items.findIndex((item) => item.createdAt > record.createdAt);
  return next === -1 ? (offsets[items.length] ?? 0) : (offsets[next] ?? 0);
}

/**
 * `projectHistoryToBlocks` + the durable compaction rows (GitHub #36): the
 * hydration projection a resumed session actually renders.
 *
 * A record and a still-surviving `compact_summary` item describe the SAME
 * compaction; the record wins (it also has the prompt, the model and — for a
 * failed call — the reason), so the item-derived fallback row is dropped rather
 * than shown twice.
 */
export function projectHistoryWithCompactions(
  items: readonly WireHistoryItem[],
  records: readonly CompactionRecord[] | undefined,
): TranscriptBlock[] {
  const projected = projectHistoryToBlocks(items);
  if (records === undefined || records.length === 0) {
    return projected;
  }

  const blocks = filterCoveredHistoryRows(projected, records);

  // Block offsets per history item: a block id is `${item.id}:${partIndex}` and
  // the part index is numeric, so an item can only own blocks with that shape
  // (item ids may themselves contain colons — "codex-agent-card:<call>").
  const offsets: number[] = new Array<number>(items.length + 1).fill(blocks.length);
  let cursor = 0;
  items.forEach((item, index) => {
    offsets[index] = cursor;
    const prefix = `${item.id}:`;
    while (cursor < blocks.length) {
      const id = blocks[cursor]!.id;
      if (!id.startsWith(prefix) || !/^\d+$/.test(id.slice(prefix.length))) break;
      cursor += 1;
    }
  });
  offsets[items.length] = blocks.length;

  const placements = records
    .map((record) => ({ record, at: compactionInsertIndex(record, items, offsets) }))
    .sort(
      (left, right) =>
        left.at - right.at ||
        left.record.createdAt - right.record.createdAt ||
        left.record.id.localeCompare(right.record.id),
    );

  const merged: TranscriptBlock[] = [];
  let emitted = 0;
  for (const { record, at } of placements) {
    const boundary = Math.min(Math.max(at, emitted), blocks.length);
    merged.push(...blocks.slice(emitted, boundary));
    merged.push(compactionBlockFromRecord(record));
    emitted = boundary;
  }
  merged.push(...blocks.slice(emitted));
  return merged;
}

/**
 * Drops the legacy `summaryOrigin: "history"` rows a durable record already
 * describes (GitHub #36): one compaction must never render as two rows.
 */
export function filterCoveredHistoryRows(
  blocks: readonly TranscriptBlock[],
  records: readonly CompactionRecord[] | undefined,
): TranscriptBlock[] {
  if (records === undefined || records.length === 0) return [...blocks];
  const summaryItemIds = new Set(
    records.flatMap((record) => (record.summaryItemId === undefined ? [] : [record.summaryItemId])),
  );
  return blocks.filter(
    (block) =>
      !(
        block.kind === "compaction" &&
        // Only the LEGACY history-derived row is the duplicate: a row that
        // already carries a durable `recordId` IS that record's rendering
        // (GitHub #36 review 3). Dropping it here while also treating it as
        // already rendered below removed a successful compaction entirely —
        // it normally has BOTH ids.
        block.recordId === undefined &&
        block.summaryItemId !== undefined &&
        summaryItemIds.has(block.summaryItemId)
      ),
  );
}

/**
 * Places the durable compaction rows among ALREADY REBUILT blocks (GitHub #36
 * review) — the `presentation_snapshot` path, where the transcript is not one
 * flat history projection but prefix blocks PLUS replayed turns.
 *
 * The snapshot rebuild knows two things per block: history items carry
 * `createdAt`, turns carry `startedAt`. `anchorOf` supplies that instant (or
 * `undefined` when the block has none), and each record is inserted before the
 * first block that comes strictly after it. That is what keeps a compaction
 * that happened between (or after) replayed turns in its own place, instead of
 * ahead of every turn as a prefix-only insertion would put it.
 *
 * A record whose row was already rebuilt from a replayed event (same
 * `recordId`) is left alone — the replay's position is the exact one.
 */
export function insertCompactionRecordsByTime(
  blocks: readonly TranscriptBlock[],
  records: readonly CompactionRecord[] | undefined,
  anchorOf: (block: TranscriptBlock) => number | undefined,
): TranscriptBlock[] {
  if (records === undefined || records.length === 0) return [...blocks];

  // ORDER MATTERS (GitHub #36 review 3): the legacy duplicates are dropped
  // FIRST, and only then is "already rendered" read off the survivors. The
  // other way round, a replayed successful row (which carries both a recordId
  // and the summaryItemId the filter matches on) was removed as a duplicate
  // AND skipped for reinsertion — the compaction disappeared entirely.
  const kept = filterCoveredHistoryRows(blocks, records);
  const rendered = new Set(
    kept.flatMap((block) =>
      block.kind === "compaction" && block.recordId !== undefined ? [block.recordId] : [],
    ),
  );
  const pending = records
    .filter((record) => !rendered.has(record.id))
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  if (pending.length === 0) return kept;

  const times = kept.map(anchorOf);
  const placements = pending.map((record) => {
    const at = times.findIndex((time) => time !== undefined && time > record.createdAt);
    return { record, at: at === -1 ? kept.length : at };
  });

  const merged: TranscriptBlock[] = [];
  let emitted = 0;
  for (const { record, at } of placements) {
    const boundary = Math.min(Math.max(at, emitted), kept.length);
    merged.push(...kept.slice(emitted, boundary));
    merged.push(compactionBlockFromRecord(record));
    emitted = boundary;
  }
  merged.push(...kept.slice(emitted));
  return merged;
}

/**
 * The instant a rebuilt block belongs to, for `insertCompactionRecordsByTime`
 * (GitHub #36 review). Covers the three shapes a snapshot produces:
 *  - a turn's own user bubble (`pending:<turnId>`, or the requestId for a native
 *    host) -> that turn's host start time. NB: `appendUserText` stamps the
 *    RENDERER clock, which during a rebuild is "now" — using it would push every
 *    record in front of every historical bubble;
 *  - a history item's blocks (`<itemId>:<partIdx>`) -> the item's createdAt;
 *  - anything else -> the block's own `at`, when it has one.
 */
export function snapshotBlockAnchor(
  block: TranscriptBlock,
  itemTimes: ReadonlyMap<string, number>,
  turnStarts: ReadonlyMap<string, number>,
): number | undefined {
  const separator = block.id.lastIndexOf(":");
  if (separator > 0 && /^\d+$/.test(block.id.slice(separator + 1))) {
    const time = itemTimes.get(block.id.slice(0, separator));
    if (time !== undefined) return time;
  }
  const turnTime =
    (block.id.startsWith("pending:") ? turnStarts.get(block.id.slice("pending:".length)) : undefined) ??
    turnStarts.get(block.id);
  if (turnTime !== undefined) return turnTime;
  return block.kind === "user_text" ? block.at : undefined;
}

/**
 * Builds a desktop store instance. Each tab gets its own instance via
 * tab-registry's per-tab factory; this factory is exported so tests can
 * construct an isolated store with an injected `FrameScheduler` test double
 * instead of sharing a single store's buffered-delta state across test cases.
 */
/**
 * New running work makes an earlier abandon history: the flag says the work that just ended did so because its engine went away, so it
 * must not outlive that work and swallow the completion of the next command. Spread into the update that raises the running count.
 */
/** A counted Claude agent whose run ended while its own background command runs on (`engine_background_agents.waiting`). */
export type WaitingClaudeAgent = { toolCallId: string; agentType: string; description: string; startedAt: number };

function sameWaitingAgents(a: ReadonlyArray<WaitingClaudeAgent> | undefined, b: ReadonlyArray<WaitingClaudeAgent> | undefined): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((agent, i) => agent.toolCallId === right[i]!.toolCallId && agent.startedAt === right[i]!.startedAt && agent.description === right[i]!.description);
}

function abandonEnded(state: Pick<DesktopState, "runningBackgroundTasks" | "engineBackgroundAgents">, nextRunning: number): Partial<Pick<DesktopState, "engineBackgroundAgents">> {
  return nextRunning > state.runningBackgroundTasks && state.engineBackgroundAgents.abandoned
    ? { engineBackgroundAgents: { ...state.engineBackgroundAgents, abandoned: false } }
    : {};
}

export function createDesktopStore(scheduler: FrameScheduler = defaultScheduler, projectionMaps?: {
  streams: Map<string, string>;
  reasoning: Map<string, { key: string; attempt?: number }>;
  attempts: Map<string, number>;
}) {
  // Buffered delta text, keyed by the minted transcript block id (see
  // `blockSeq`/`openStreamBlocks` below) that owns the block — NOT the raw
  // stream id, which repeats across steps. Mutated in place (never
  // reassigned) so closures below always see the live buffer.
  const pendingText = new Map<string, string>();
  const pendingReasoning = new Map<string, string>();
  let flushScheduled = false;
  // Monotonic id source for error transcript blocks (the error AgentEvent
  // variant carries no stream id of its own). Never reset: ids stay unique
  // across turns and resets.
  let errorSeq = 0;
  // Monotonic id source for preview_console transcript blocks (slice 96-D):
  // the AgentEvent carries no id of its own, and (unlike error/loop_end
  // blocks) it is not even scoped to a turnId the renderer trusts — see
  // onAgentEvent's turn-gate exemption below. Never reset, same posture as errorSeq.
  let previewConsoleSeq = 0;
  // monotonic id source for user_injected transcript
  // blocks — the event carries no id of its own, so the block id is minted
  // here (`injected:{turnId}:{step}:{seq}`). Never reset, same posture as
  // previewConsoleSeq above.
  let injectedSeq = 0;
  // Mints the id of a compaction card. Never reset: a session may
  // compact many times, and a reused id would patch the wrong card.
  let compactionSeq = 0;
  // Monotonic id source for streamed text/reasoning transcript blocks. The
  // agent loop makes one streamText call per step, so the AI-SDK stream part
  // id (event.id on text_start/reasoning_start) is only unique *within* a
  // step — it restarts at "0" every step. blockSeq mints a turn-global id per
  // block so same-numbered stream parts across steps never collide.
  let blockSeq = 0;
  // Maps the raw (step-scoped) stream id to the minted transcript block id
  // for the currently-open block, so text_delta/reasoning_delta know which
  // block to buffer into. Cleared on reset/respawn (drainPendingDeltas).
  // keyed by the STREAM SCOPE `${turnId}:${step}:${streamId}` —
  // SDK stream ids are REUSED across steps of one outer turn, so a bare-id
  // key would route a later step's deltas into the earlier step's block.
  const openStreamBlocks = projectionMaps?.streams ?? new Map<string, string>();
  let presentationReplayTurns: Set<string> | null = null;
  let orchestrationRevision = -1;
  let presentationReplayActive = false;

  function streamScope(turnId: string, step: number | undefined, streamId: string): string {
    return `${turnId}:${step ?? "_"}:${streamId}`;
  }

  // acceptance defect 1: blocks re-opened from a session_checkpoint
  // `streams` entry, carrying the REMAINING replay budget — how many chars
  // of this stream's delta text the replay ring still holds (host-computed
  // `replayChars`, an exact SUFFIX length; the ring evicts from the front,
  // so renderer-side prefix matching cannot recognize it). Each replayed
  // delta consumes min(its length, budget); once the budget reaches 0 the
  // stream is past the checkpoint tail and deltas append unconditionally.
  // Entries live only while the block is open.
  const checkpointStreams = new Map<string, number>();
  const reasoningOwners = projectionMaps?.reasoning ?? new Map<string, { key: string; attempt?: number }>();
  const currentAttempts = projectionMaps?.attempts ?? new Map<string, number>();
  const checkpointAttempts = new Map<string, number>();

  // ── core-only typed wire-state checkpoint (fold) ───────────────
  // A RECONNECT is: host_ready(reset) -> session_history(fresh durable) ->
  // pending_prompt -> replay(ENTIRE ring). Core persists a user frame BEFORE
  // generation and an assistant item BEFORE tool dispatch, so ring events for
  // already-persisted turns replay ON TOP of hydrated blocks — with DIFFERENT
  // block ids — and every reconnect duplicated the persisted transcript (the
  // original symptom class). The fix is a fold checkpoint keyed by
  // the wire's causal identity `${turnId}:${step}` (agent_event.step +
  // WireHistoryItem.turnId/step — both core-only; foreign engines and legacy
  // hosts leave both absent and NOTHING here engages):
  //   • hydration registers every stamped item as durable coverage;
  //   • every LIVE core agent_event first FOLDS the current wire state into
  //     the checkpoint (BEFORE any cap/cut could drop it), then suppresses
  //     the transcript-materializing handler iff that (turnId, step) is
  //     already durably covered — replayed duplicates fold to no-ops while
  //     their tool_result-equivalent patches still land ONCE;
  //   • a turn is "covered" only when the terminal item for that step is
  //     durable: assistant step S is covered iff an assistant item with that
  //     (turnId, step) exists; a user frame (turnId, 0) covers only itself.
  // The checkpoint is REBUILT (not merged) from each fresh session_history
  // and cleared on every transcript-discard path (reset/rewind), so a cut
  // history can never leave stale suppression shadowing later turns.
  interface FoldStepState {
    /** Ring/live tool_call inputs seen for this step, keyed by toolCallId (latest wins — replay is idempotent). */
    readonly toolCalls: Map<string, { toolName: string; input: unknown }>;
    /** toolCallIds whose RESULT is durably persisted (history tool item or a live tool_result folded once). */
    readonly durableResults: Set<string>;
    /** Session tokens accumulated from `finish` events folded for this step (exactly one finish per step). */
    finishUsage: TokenUsage | null;
    /** phase-1 defect 1: a finish's usage already applied to sessionTokens — a replayed duplicate must never re-arm it. */
    finishApplied: boolean;
    /** Latest context_usage reading folded for this step (session-scoped value; latest wins). */
    contextUsage: ContextUsage | null;
    /** Pending permission request id live at this step (folded from permission_request/settled). */
    permissionRequestId: string | null;
    /** Pending subagent attention ids (subagent_attention true) at fold time. */
    readonly subagentWaiting: Set<string>;
  }
  const foldSteps = new Map<string, FoldStepState>();
  /** Durable (turnId, step) pairs registered by the latest session_history. */
  const durableSteps = new Set<string>();
  /**
   * Opus2 F2 (2026-10-24): exact identities of the durable INJECTED USER
   * items — `${turnId}:${step}:${text}` per hydrated user item with step > 0
   * — the rendering-ownership evidence user_injected's replay dedupe keys on.
   * `durableSteps` alone is NOT that evidence: it is registered by ANY
   * user/assistant item (an assistant/tool pair at the same step stamps the
   * key too), so "step covered" would also suppress a LIVE user_injected that
   * flushed at the seam AFTER a mid-step reload — the frame is not in the
   * snapshot, its hydrated bubble does not exist, and the live append is the
   * only rendering it will ever get before the next reload. Cleared with the
   * rest of the fold checkpoint (every path that discards the transcript);
   * rebuilt by each session_history.
   */
  const durableUserInjections = new Set<string>();
  /**
   * Opus2 F2 (2026-10-24): registers the (turnId, step) of every TURN-CUT
   * hydrated user item into `durableUserInjections`' key scheme — a snapshot
   * truncated past a turn's head (its step-0 frame vanished below the cut)
   * still owns the rendering of that turn's injected frames, so the replayed
   * user_injected for those positions is suppressed without per-text checks.
   */
  const durableUserInjectionTurnCuts = new Set<string>();
  /** Durable toolCallId -> result status/modelText/presentation, from hydrated tool items. */
  const durableToolResults = new Map<string, { status: string; modelText: string }>();
  /**
   * phase-1 defect 2: whether the causal/durable fold is engaged at
   * all. It is a CORE-engine contract — `host_ready` carries NO `engine`
   * block for a core host (EnginePresentation is "present only for a
   * non-core engine", protocol.ts), so a store that just saw an `engine`
   * block is talking to a native Codex/Claude host. For such a host the
   * fold must never engage: its FIXED boot snapshot may contain items that
   * ALREADY carry {turnId, step} stamps (a resumed native session hydrated
   * through the shared projection), and treating those as durable coverage
   * would (a) suppress a genuinely NEW live/replayed tool_result whose id
   * collides with a boot item's, and (b) key suppression to causal stamps
   * the native host never emits on its own events (its agent_events carry no
   * step). Engine identity comes from the handshake discriminator — never
   * from the ABSENCE of metadata on individual events (a foreign engine's
   * events legitimately lack stamps without being anyone's durable record).
   * Cleared by performReset/clearFoldCheckpoint state resets; every host_ready
   * re-derives it before any session_history/agent_event can land.
   */
  let causalFoldEngaged = false;
  /**
   * checkpoint: fold keys (`${turnId}:${step}`) whose finish usage
   * is ALREADY INCLUDED in the sessionTokens value installed by the last
   * `session_checkpoint` REPLACE (host-side emission-time accumulation, the
   * `countedSteps` wire field). The finish branches of onAgentEvent consult
   * this set EXACTLY — a replayed finish whose key is a member adds
   * NOTHING (consumed), whether the step is durable-covered or not (core
   * yields finish BEFORE history.append makes the step durable, so an
   * uncovered replay is a real window); a LIVE finish for a key NOT in the
   * set was emitted after the checkpoint push and applies normally.
   * Cleared with the rest of the fold checkpoint; re-armed by each
   * session_checkpoint that carries countedSteps.
   */
  const checkpointCountedSteps = new Set<string>();
  /** outer turnIds whose loop_end footer already landed (once-per-turn guard against replay duplicates). */
  const loopEndEmitted = new Set<string>();
  /** turnId -> when this renderer saw it start; consumed by that turn's loop_end footer. */
  const turnStartedAt = new Map<string, number>();
  const pendingSentMessages = new Map<string, LastSentMessage>();
  /**
   * acceptance defect 2: the TRUNCATED-snapshot cut boundary — per
   * turnId, the oldest step the latest session_history still covers. Ring
   * events with a causal key STRICTLY OLDER than the boundary replayed into
   * a fresh store would RESURRECT content the cut deliberately discarded
   * (the "replay content outside cut reappears" defect). Null when the
   * latest snapshot was NOT truncated (no cut — nothing is below it);
   * rebuilt on every hydrateSessionHistory; cleared with the fold
   * checkpoint. Only consulted for core causal keys, never for legacy /
   * unstamped events.
   */
  let historyCutBoundary: Map<string, number> | null = null;
  /**
   * acceptance defect 2: the live outer turn id asserted by the
   * last session_checkpoint (`liveTurnId`, host-authoritative, sendDirect).
   * The cut-replay guard's absent-turnId branch exempts EXACTLY this id —
   * never `get().turn.turnId`, which a ring-replayed `turn_started` for a
   * CUT turn re-sets mid-replay. Cleared with the fold checkpoint; re-armed
   * by every session_checkpoint (the cascade delivers it before replay()).
   */
  let handshakeLiveTurnId: string | null = null;
  /**
   * acceptance defect 1 (strict ownership vs new turns): the turns
   * the last TRUNCATED session_history cut away entirely, as listed by the
   * last session_checkpoint's `cutTurnIds` (host-computed at push time from
   * the same history the snapshot was built from). The below-cut guard's
   * absent-turnId branch suppresses EXACTLY these ids — an unknown id (a
   * genuinely NEW turn after the handshake) renders. Null when the last
   * checkpoint carried no list (untruncated history or a legacy host) — the
   * branch then falls back to the legacy suppress-unless-live rule. An
   * AUTHORITATIVE EMPTY set (a truncated snapshot whose cut landed WITHIN
   * its turns — no whole turnId vanished) is distinct from null: it lists
   * nothing, so every absent-boundary turnId renders.
   */
  let handshakeCutTurnIds: Set<string> | null = null;

  /**
   * pure filter: transcript WITHOUT a turn's pending-prompt bubble
   * block (id `pending:{turnId}`). Module-scope-pure (no get/set) so both
   * the fold helpers and the create() closure can use it.
   */
  function stripPendingBubble(transcript: readonly TranscriptBlock[], turnId: string): TranscriptBlock[] {
    const bubbleId = `pending:${turnId}`;
    return transcript.some((block) => block.id === bubbleId)
      ? transcript.filter((block) => block.id !== bubbleId)
      : (transcript as TranscriptBlock[]);
  }

  function foldKey(turnId: string | undefined, step: number | undefined): string | null {
    if (turnId === undefined || step === undefined) {
      return null;
    }
    return `${turnId}:${step}`;
  }

  function foldStepState(key: string): FoldStepState {
    let state = foldSteps.get(key);
    if (state === undefined) {
      state = {
        toolCalls: new Map(),
        durableResults: new Set(),
        finishUsage: null,
        finishApplied: false,
        contextUsage: null,
        permissionRequestId: null,
        subagentWaiting: new Set(),
      };
      foldSteps.set(key, state);
    }
    return state;
  }

  /** Whether a (turnId, step) is durably covered by the latest session_history. */
  function stepCovered(turnId: string | undefined, step: number | undefined): boolean {
    if (!causalFoldEngaged) {
      // phase-1 defect 2: no coverage without the core fold — a
      // native host's events are never suppressed by boot-item stamps.
      return false;
    }
    const key = foldKey(turnId, step);
    return key !== null && durableSteps.has(key);
  }

  function clearFoldCheckpoint(): void {
    foldSteps.clear();
    durableSteps.clear();
    durableUserInjections.clear();
    durableUserInjectionTurnCuts.clear();
    durableToolResults.clear();
    loopEndEmitted.clear();
    // phase-1 defect 2: a discarded transcript has no durable
    // coverage — the fold goes dormant until the next session_history
    // (which re-derives engagement from the handshake's engine block).
    causalFoldEngaged = false;
    // checkpoint: the counted-key set dies with the coverage it
    // guards — the next session_checkpoint re-arms it after its REPLACE.
    checkpointCountedSteps.clear();
    // acceptance defect 2: the cut boundary dies with the snapshot
    // it was derived from, and the live-turn assertion with its connection.
    historyCutBoundary = null;
    handshakeLiveTurnId = null;
    handshakeCutTurnIds = null;
  }

  return create<DesktopState>()((set, get) => {
      /**
   * acceptance defect 1: guards one streamed delta against a
   * checkpoint-reopened block. Returns false when the delta is RING-REPLAY
   * and the stream's replay budget still covers it (the host shipped the
   * EXACT suffix length in `streams[].replayChars` — computed at checkpoint
   * push time from the ring the replay is about to deliver), in which case
   * the caller must NOT append it; the budget is decremented by the consumed
   * length. Once the budget is exhausted the stream is past the checkpoint
   * tail (live) and every delta appends unconditionally. create()-closure
   * scope: mutates only the closure-local budget map.
   */
  function applyStreamDelta(kind: "text" | "reasoning", blockId: string, text: string): boolean {
    const remaining = checkpointStreams.get(blockId);
    if (remaining === undefined) {
      return true; // an ordinary live stream — nothing to dedupe against.
    }
    if (remaining <= 0) {
      checkpointStreams.delete(blockId); // past the checkpoint tail — live from here on.
      return true;
    }
    if (text.length <= remaining) {
      checkpointStreams.set(blockId, remaining - text.length);
      return false;
    }
    // A delta STRADDLING the boundary (replay prefix + live suffix in one
    // event — impossible from a FIFO ring flush-per-event, defended anyway):
    // consume the budget and append only the live remainder.
    checkpointStreams.delete(blockId);
    const live = text.slice(remaining);
    if (live.length > 0) {
      if (kind === "text") {
        pendingText.set(blockId, (pendingText.get(blockId) ?? "") + live);
        scheduleFlush();
      } else {
        pendingReasoning.set(blockId, (pendingReasoning.get(blockId) ?? "") + live);
        scheduleFlush();
      }
    }
    return false;
  }

/**
     * removes the pending-prompt bubble block for a turn (if any).
     * The bubble is a real `user_text` transcript block with the synthetic id
     * `pending:{turnId}` — appended ONLY from the host's `pending_prompt` push
     * (a reconnecting renderer has no Composer echo to show) and retired as
     * soon as its rendering is superseded: the durable user frame hydrating
     * (session_history registers `(turnId, 0)`), the turn's first live
     * `turn_start` (core persists the user frame BEFORE the first model
     * request, so generation starting PROVES durability), or any terminal/
     * clear push. Never rendered twice: the append replaces by id.
     */
    function removePendingBubble(turnId: string | null): void {
      const target = turnId ?? get().pendingPrompt?.turnId ?? null;
      if (target === null) {
        return;
      }
      set((state) => ({ transcript: stripPendingBubble(state.transcript, target) }));
    }

    /** Drains buffered deltas into the store in one `set()`. Idempotent no-op when nothing is pending. */
    function flushDeltas(): void {
      flushScheduled = false;
      if (pendingText.size === 0 && pendingReasoning.size === 0) {
        return;
      }
      const textUpdates = new Map(pendingText);
      const reasoningUpdates = new Map(pendingReasoning);
      pendingText.clear();
      pendingReasoning.clear();
      set((state) => ({
        transcript: reuseTranscriptToolCalls(state.transcript, state.transcript.map((block) => {
          if (block.kind === "assistant_text") {
            const delta = textUpdates.get(block.id);
            return delta ? { ...block, text: block.text + delta } : block;
          }
          if (block.kind === "reasoning") {
            const delta = reasoningUpdates.get(block.id);
            return delta ? { ...block, text: block.text + delta } : block;
          }
          return block;
        })),
      }));
    }

    /**
     * Drops any buffered-but-unflushed deltas without applying them, and
     * cancels the "a flush is already scheduled" bookkeeping. Used by
     * `performReset` below: the transcript blocks those deltas target are
     * about to be discarded wholesale (session reset / respawn-hydration),
     * so flushing them into state first would just be wasted work applied to
     * blocks nobody will see. `flushScheduled` is reset to `false` so a
     * scheduler callback still in flight from before the reset is a no-op
     * when it eventually fires (`flushDeltas`'s empty-map guard).
     */
    function drainPendingDeltas(): void {
      pendingText.clear();
      pendingReasoning.clear();
      openStreamBlocks.clear();
      presentationReplayTurns = null;
      presentationReplayActive = false;
      // acceptance defect 1: the checkpoint-stream registry dies with
      // the open blocks it tracked (blockSeq is never rewound, so the minted
      // ids can never be reused by a later text_start).
      checkpointStreams.clear();
      reasoningOwners.clear();
      currentAttempts.clear();
      checkpointAttempts.clear();
      // the fold checkpoint mirrors durable coverage of the
      // transcript — every path that discards the transcript must discard it
      // too, or a stale suppression entry would shadow post-reset turns. The
      // next session_history re-registers fresh coverage.
      clearFoldCheckpoint();
      flushScheduled = false;
    }

    /**
     * Shared reset path for the public `reset()` action AND the `host_ready`

     * `reset()` docstring above for the respawn-hydration rationale). Drains
     * the rAF delta buffers first so no stale delta from the dead host lands
     * on a transcript block that's about to be cleared anyway.
     */
    function performReset(): void {
      displayCards = []; displayMessages.clear(); displayWrappers.clear();
      drainPendingDeltas();
      turnStartedAt.clear();
      // the transcript is being discarded — the hydration
      // anchor/projection info indexing it dies with it (public reset also
      // clears the public staging fields itself).
      hydrationItemIds = null;
      presentationAnchors.clear();
      set({ ...initialSessionSlice(), lastFatal: null });
    }

    // ── renderer-local provider-switch marker staging/replay ──
    // Hydration anchor info: the item ids of the LATEST session_history, in
    // hydration order, retained so insertConnectionChangedAt can resolve a
    // non-rendering anchor (e.g. a tool item, which projects no blocks) to the
    // preceding visible boundary. Cleared on every transcript-discard path.
    let hydrationItemIds: string[] | null = null;
    const presentationAnchors = new Map<string, string>();

    /** The newest transcript index owned by `itemId`'s projected blocks, or -1. */
    function lastBlockIndexOfItem(transcript: readonly TranscriptBlock[], itemId: string): number {
      const prefix = `${itemId}:`;
      const anchor = presentationAnchors.get(itemId);
      let last = -1;
      for (let index = 0; index < transcript.length; index += 1) {
        if (transcript[index]!.id.startsWith(prefix) || transcript[index]!.id === anchor) {
          last = index;
        }
      }
      return last;
    }

    /**
     * Insertion index for one persisted marker: after the anchor's LAST
     * projected block; a non-rendering anchor (present in the hydration order
     * but projecting no blocks) resolves to the boundary after the nearest
     * PRECEDING item that rendered; a null/missing/truncated anchor resolves
     * to the earliest visible boundary (transcript start).
     */
    function switchMarkerInsertIndex(afterItemId: string | null): number {
      const transcript = get().transcript;
      if (afterItemId !== null) {
        const last = lastBlockIndexOfItem(transcript, afterItemId);
        if (last !== -1) {
          return last + 1;
        }
        if (hydrationItemIds !== null) {
          const order = hydrationItemIds.indexOf(afterItemId);
          for (let index = order - 1; index >= 0; index -= 1) {
            const previous = lastBlockIndexOfItem(transcript, hydrationItemIds[index]!);
            if (previous !== -1) {
              return previous + 1;
            }
          }
        }
      }
      return 0;
    }

    /** Renders one marker block from a persisted record (no sessionId/anchor leak). */
    function connectionChangedBlock(
      record: Pick<ConnectionSwitchRecord, "id" | "fromLabel" | "toLabel" | "model" | "effortResetTo">,
    ): Extract<TranscriptBlock, { kind: "connection_changed" }> {
      return {
        kind: "connection_changed",
        id: record.id,
        fromLabel: record.fromLabel,
        toLabel: record.toLabel,
        model: record.model,
        ...(record.effortResetTo !== undefined ? { effortResetTo: record.effortResetTo } : {}),
      };
    }

    /**
     * Consumes staged markers in order, appends them after the (just-hydrated)
     * transcript tail, and persists each with the current `lastHistoryTail`
     * anchor for a non-null sessionId. Keeps any supplied id; otherwise mints
     * a restart-safe crypto.randomUUID (never the reset-prone errorSeq).
     */
    function flushStagedConnectionChanges(): void {
      const staged = get().pendingConnectionChanges;
      if (staged.length === 0) {
        return;
      }
      const anchor = get().lastHistoryTail;
      const storeSessionId = get().sessionId;
      set({ pendingConnectionChanges: [] });
      for (const entry of staged) {
        const id = entry.id ?? crypto.randomUUID();
        appendBlock(connectionChangedBlock({ id, fromLabel: entry.fromLabel, toLabel: entry.toLabel, model: entry.model, effortResetTo: entry.effortResetTo }));
        const sessionId = entry.sessionId ?? storeSessionId;
        if (sessionId !== null) {
          saveConnectionSwitch(sessionId, { id, fromLabel: entry.fromLabel, toLabel: entry.toLabel, model: entry.model, ...(entry.effortResetTo !== undefined ? { effortResetTo: entry.effortResetTo } : {}), afterItemId: anchor });
        }
      }
    }

    /**
     * Correlates one `git_result` to its pending request (design §2.5). An

     * a result can arrive after `performReset` wiped `pending` on respawn /
     * workspace switch). Otherwise the pending entry is retired and the slice
     * updated by outcome kind: branches/log replace their list; a diff result
     * lands only while `git.diff` still reflects the spec this request asked
     * for (stale-drop of a superseded, slower diff); a successful mutation

     */
    function applyGitResult(requestId: string, outcome: GitCommandOutcome): void {
      const onResult = get().git.pending[requestId]?.onResult;
      if (!get().git.pending[requestId]) {
        console.warn(`[git] git_result for unknown requestId "${requestId}" — ignored (reset race).`);
        return;
      }
      set((state) => {
        const git = state.git;
        const pending = git.pending[requestId];
        if (!pending) {
          // Racing set() already retired it; nothing to do.
          return {};
        }
        const nextPending = { ...git.pending };
        delete nextPending[requestId];
        const next: GitSlice = { ...git, pending: nextPending };

        if (!outcome.ok) {
          if (pending.kind === "branches") next.branchesError = outcome.reason;
          next.lastError = { label: pending.label, reason: outcome.reason };
          return { git: next };
        }

        switch (outcome.kind) {
          case "branches":
            next.branches = outcome.branches;
            next.branchesError = null;
            break;
          case "log":
            next.log = outcome.commits;
            break;
          case "diff": {
            // Stale-drop: apply only while git.diff still points at the spec
            // this request asked for. A newer diff request (which re-stamped
            // git.diff with its own {path,target}) supersedes an older/slower
            // result, so the mismatched result is discarded rather than
            // clobbering the currently-requested view.
            const want = git.diff;
            if (pending.diff && want && want.path === pending.diff.path && want.target === pending.diff.target) {
              next.diff = {
                path: pending.diff.path,
                target: pending.diff.target,
                text: outcome.diff,
                truncated: outcome.truncated,
              };
            }
            break;
          }
          case "unit":
          case "commit":

            next.lastError = null;
            break;
          default: {
            const _exhaustive: never = outcome;
            void _exhaustive;
            break;
          }
        }
        return { git: next };
      });
      onResult?.(outcome);
    }

    function scheduleFlush(): void {
      if (flushScheduled) {
        return;
      }
      flushScheduled = true;
      scheduler.schedule(flushDeltas);
    }

    /** Appends a new transcript block; flushes any pending deltas first so ordering stays intuitive. */
    function appendBlock(block: TranscriptBlock): void {
      flushDeltas();
      set((state) => ({ transcript: appendTranscriptBlock(state.transcript, block) }));
    }

    function settledSubagent(state: DesktopState, toolCallId: string) {
      if (!state.liveSubagents.has(toolCallId) && !state.waitingSubagents.has(toolCallId)) return {};
      const liveSubagents = new Set(state.liveSubagents);
      const waitingSubagents = new Set(state.waitingSubagents);
      liveSubagents.delete(toolCallId);
      waitingSubagents.delete(toolCallId);
      return { liveSubagents, waitingSubagents };
    }

    /** Patches the tool_call block matching `toolCallId` in place (no-op if it isn't in the transcript yet). */
    function patchToolCall(toolCallId: string, patch: Partial<ToolCallBlock>, failedSpawn: boolean): void {
      flushDeltas();
      set((state) => {
        let failed = failedSpawn;
        const transcript = state.transcript.map(block => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId) return block;
          // Claude can close the owner's tool call while its confirmed background agent stays live.
          if (block.subagent?.claudeBackgroundStartedAt !== undefined) failed = false;
          const updated = { ...block, ...patch };
          if (failed && updated.subagent?.waiting) {
            updated.subagent = { ...updated.subagent };
            delete updated.subagent.waiting;
          }
          return updated;
        });
        return { transcript, ...(patch.subagent?.final || failed ? settledSubagent(state, toolCallId) : {}) };
      });
    }

    function patchReplChild(toolCallId: string, child: ReplChildCall): void {
      set((state) => ({
        transcript: state.transcript.map((block) => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId || block.toolName !== "REPL" ||
            (block.status !== "proposed" && block.status !== "running")) return block;
          const calls = block.repl?.calls ?? [];
          const index = calls.findIndex((call) => call.callId === child.callId);
          if (index >= 0 && !("status" in child)) return block;
          const updated = index < 0 ? [...calls, child] : calls.map((call, i) => i === index ? child : call);
          return { ...block, repl: { ...block.repl, calls: updated } };
        }),
      }));
    }

    /**
     * Attaches a `file_snapshot` (before/after content read by the host-side
     * snapshot hook, design §5) to the matching tool_call block's
     * `snapshots.<phase>`, merging rather than replacing so setting one phase
     * never clobbers the other that may have already arrived. No-op if the
     * toolCallId isn't in the transcript yet (defensive: in practice
     * `tool_call` always precedes its `file_snapshot`s in the host's own
     * event ordering, per §5's PreToolUse-hook / post-tool_result sequencing).
     */
    function patchFileSnapshot(toolCallId: string, phase: "before" | "after", snapshot: ToolCallSnapshot): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId
            ? { ...block, snapshots: { ...block.snapshots, [phase]: snapshot } }
            : block,
        ),
      }));
    }

    /**
     * Seeds the sub-status region of the Agent tool_call block matching
     * `toolCallId` on `subagent_start` (design §3.3/§4.2, task 3.1.4): turns/
     * toolCalls start at zero and `final` stays null so the card renders the
     * spinner. No-op if `toolCallId` doesn't match a tool_call block yet
     * (defensive, same posture as `patchFileSnapshot`) or belongs to a
     * different/unknown turn's toolCallId (foreign events are ignored by
     * construction — the map below simply finds nothing to patch).
     *
     * Terminal guard (slice S1, CUT-S1 §3 W5 point 3): a duplicate
     * `subagent_start` arriving AFTER the block's sub-status already settled
     * (`final !== null`) is a no-op. A confirmed Claude revival can reopen a
     * card that was provisionally cancelled when its owner turn ended.
     */
    function patchSubagentStart(
      toolCallId: string,
      agentType: string,
      description: string,
      model: string | null,
      engine: "codex" | "claude" | null,
      parentModel?: string,
      claudeBackground?: Extract<WireAgentEvent, { type: "subagent_start" }>["claudeBackground"],
    ): void {
      flushDeltas();
      set(state => {
        const index = state.transcript.findIndex(block => block.kind === "tool_call" && block.toolCallId === toolCallId);
        const block = state.transcript[index];
        const final = block?.kind === "tool_call" ? block.subagent?.final : undefined;
        const priorStart = block?.kind === "tool_call" ? block.subagent?.claudeBackgroundStartedAt : undefined;
        const newRun = claudeBackground !== undefined && priorStart !== undefined && claudeBackground.startedAt > priorStart;
        if (final && !newRun && !(claudeBackground?.revived && final.claudeProvisional === "owner-ended")) return state;
        const background = claudeBackground && state.liveClaudeAgents.get(toolCallId)?.startedAt !== claudeBackground.startedAt
          ? { liveClaudeAgents: new Map(state.liveClaudeAgents).set(toolCallId, { agentType, description, startedAt: claudeBackground.startedAt }) }
          : {};
        if (block?.kind !== "tool_call") return background;
        if (!claudeBackground && (block.status === "error" || block.status === "cancelled")) return state;
        if (state.liveSubagents.has(toolCallId) && (claudeBackground === undefined || block.subagent?.claudeBackgroundStartedAt === claudeBackground.startedAt)) return background;
        const transcript = state.transcript.slice();
        const subagent = (!newRun && block.subagent) || {
          agentType, description, model, engine,
          ...(parentModel === undefined ? {} : { parentModel }),
          turns: 0, toolCalls: 0, lastTool: null, activity: [], activityDropped: 0, final: null,
        };
        transcript[index] = {
          ...block,
          subagent: { ...subagent, final: null, ...(claudeBackground ? { claudeBackgroundStartedAt: claudeBackground.startedAt } : {}) },
        };
        return { transcript, liveSubagents: new Set(state.liveSubagents).add(toolCallId), ...background };
      });
    }

    /**
     * Refreshes the live counters on `subagent_progress`. Requires a
     * sub-status already seeded by `subagent_start` to merge into — a
     * progress event with no prior start (or a foreign toolCallId) is a
     * no-op, same guard rationale as `patchSubagentStart` above. Terminal
     * guard (CUT-S1 §3 W5 point 3): once `final` is set (live end, or a
     * settled canon already applied), a late/replayed progress event is
     * ALSO a no-op — the terminal record never regresses to "running".
     */
    function patchSubagentProgress(
      toolCallId: string,
      turns: number,
      toolCalls: number,
      lastTool: string | null,
      // the provider's live claim. Stored when present; an absent
      // value keeps the earlier known one (a progress frame without it must
      // never erase the pill).
      responseModel?: string,
    ): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId || !block.subagent || block.subagent.final !== null) {
            return block;
          }
          // Progress is a confirmed sign of life: any prior stall report is
          // stale the moment it lands (follow-up slice).
          const subagent = { ...block.subagent, turns, toolCalls, lastTool };
          if (responseModel !== undefined) {
            subagent.responseModel = responseModel;
          }
          delete subagent.stalled;
          return { ...block, subagent };
        }),
      }));
    }

    /**
     * Appends a live per-child-tool row on `subagent_activity` (slice
     * P7.18/F16b, design §4 W2). Requires a sub-status already seeded by
     * `subagent_start` to append into — same existing-subagent +
     * matching-toolCallId guard as `patchSubagentProgress` (an event for an
     * unseeded or foreign toolCallId is a no-op, nothing invented). Ring-caps
     * at `SUBAGENT_ACTIVITY_RING`: once full, the oldest row drops and
     * `activityDropped` increments — an honest count of rows the renderer
     * chose not to keep, never a wire-reported value. Terminal guard
     * (CUT-S1 §3 W5 point 3): once `final` is set, a late/replayed activity
     * row is a no-op too — the persisted canon's activity list is authoritative
     * once settled, never appended to by a stale live event afterward.
     */
    function patchSubagentActivity(toolCallId: string, toolName: string, summary: string): void {
      flushDeltas();
      set(state => {
        const index = state.transcript.findIndex(block => block.kind === "tool_call" && block.toolCallId === toolCallId);
        const block = state.transcript[index];
        if (block?.kind !== "tool_call" || !block.subagent || block.subagent.final !== null) return state;
        const activity = [...block.subagent.activity, { toolName, summary }];
        const overflow = Math.max(0, activity.length - SUBAGENT_ACTIVITY_RING);
        const subagent = { ...block.subagent, activity: activity.slice(overflow), activityDropped: block.subagent.activityDropped + overflow };
        delete subagent.stalled;
        const transcript = state.transcript.slice();
        transcript[index] = { ...block, subagent };
        // A later turn can be the first to observe a Codex child whose spawn was interrupted.
        if (block.status === "cancelled" && subagent.engine === "codex" && !state.liveSubagents.has(toolCallId)) {
          return { transcript, liveSubagents: new Set(state.liveSubagents).add(toolCallId) };
        }
        return { transcript };
      });
    }

    /**
     * Toggles the session-tier permission-wait flag on `subagent_attention`
     * (CUT-S2 §2.5; store case pulled forward into S2a — CUT-S2
     * §10.1). Same existing-subagent + matching-toolCallId guard as
     * `patchSubagentProgress`, including its terminal guard: once `final` is
     * set, a late/replayed attention event is a no-op — a settled card never
     * regresses to "waiting for permission". Only a session-tier child's
     * permission broker ever produces the event; inline subagents never do.
     *
     * `waiting:false` DELETES the key rather than writing it (review finding
     * 2): `SubagentSubStatus.waiting` is a presence-based flag end to end —
     * writing an explicit `false` here would leave the key present with a
     * falsy value, which a presence-only reader (`"waiting" in subagent`,
     * the same test `patchSubagentEnd`'s settle strip is built and tested
     * against) would still count as waiting. Answering the ask and settling
     * the card must strip the key the SAME way.
     *
     * S1: mirrors the same flip into `waitingSubagents` (a SET) in
     * the SAME atomic update, gated on the identical guard (`matched` — an
     * existing, unsettled subagent block for this exact toolCallId). A Set
     * add/delete rather than a counter increment/decrement: a duplicate
     * `waiting:true` for a toolCallId already in the set is a no-op add, so
     * one `waiting:false` is always enough to clear it — a counter would
     * require the two calls to balance, and a dropped/replayed duplicate
     * would leave the parent row stuck showing "needs approval" forever.
     */
    function patchSubagentAttention(toolCallId: string, waiting: boolean): void {
      flushDeltas();
      set((state) => {
        let matched = false;
        const transcript = state.transcript.map((block) => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId || !block.subagent || block.subagent.final !== null) {
            return block;
          }
          if (waiting && (block.status === "error" || block.status === "cancelled") && !state.liveSubagents.has(toolCallId)) return block;
          matched = true;
          const subagent = { ...block.subagent };
          if (waiting) {
            subagent.waiting = true;
          } else {
            delete subagent.waiting;
          }
          return { ...block, subagent };
        });
        if (!matched) {
          return { transcript };
        }
        const waitingSubagents = new Set(state.waitingSubagents);
        if (waiting) {
          waitingSubagents.add(toolCallId);
        } else {
          waitingSubagents.delete(toolCallId);
        }
        return { transcript, waitingSubagents };
      });
    }

    /**
     * Records a stall report on `subagent_stalled` (live-presentation
     * slice). Same existing-subagent + matching-toolCallId + terminal guard as
     * `patchSubagentProgress`: a foreign/unseeded toolCallId, or a card
     * already settled (`final` set), is a no-op — no state is invented for an
     * unmatched or terminal card. Stores the detector's fields verbatim and
     * never changes run status (the detector reports, it never kills).
     */
    function patchSubagentStalled(toolCallId: string, silentMs: number, lastActivity: string | undefined, waitingForApproval: boolean): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.subagent && block.subagent.final === null
            ? {
                ...block,
                subagent: {
                  ...block.subagent,
                  stalled: {
                    silentMs,
                    ...(lastActivity !== undefined ? { lastActivity } : {}),
                    waitingForApproval,
                  },
                },
              }
            : block,
        ),
      }));
    }

    /**
     * Records the terminal outcome on `subagent_end`: fills `final`, which
     * flips the card from spinner to a settled status label. Same
     * existing-subagent + matching-toolCallId guard as `patchSubagentProgress`,
     * including its terminal guard (CUT-S1 §3 W5 point 3) — a duplicate end
     * arriving after the block already settled is a no-op, so a replayed
     * event can never overwrite the honest terminal record with a different
     * outcome. `activitySuppressed` (CUT-S1 §0.5, core runner honesty count —
     * events the runner withheld past its own per-run cap) folds into
     * `activityDropped` at the SAME moment `final` is set, so the live
     * "+N earlier" count matches what the persisted canon will carry. The
     * settle also strips a stale `waiting` flag (CUT-S2 §2.5/§10.1)
     * — see the inline comment below.
     *
     * S1: the settle also drops `toolCallId` from `waitingSubagents`
     * in the SAME update, gated on the same `matched` guard as
     * `patchSubagentAttention` — unconditionally, whether or not a
     * `waiting:false` ever arrived for this child. A card can settle
     * (cancelled/error) while still mid-ask; without this, a settle that skips
     * the matching attention(false) would leave the toolCallId in the set
     * forever, and the parent row would keep showing "needs approval" for a
     * child that no longer exists.
     */
    function patchSubagentEnd(
      toolCallId: string,
      status: "completed" | "max_turns" | "cancelled" | "error",
      turns: number,
      durationMs: number,
      // The terminal's own exact tool-call count. `subagent_progress` frames
      // are throttled on the session tier (leading-edge 1000 ms), and the
      // inline runner's last frame can equally predate its final call, so a
      // card settled from the progress stream alone keeps a lower count
      // forever. Absent (legacy replay, Codex collaboration card, engine
      // child — no measurement) keeps the last count the card already has.
      toolCalls?: number,
      activitySuppressed?: number,
      responseModel?: string,
      finalTurnFinishReason?: "length",
      // the terminal's own child-fact model/engine — when present
      // they outrank the start event's pre-boot accepted label (the two may
      // legitimately differ, e.g. accepted "default" vs booted
      // "booted-model"); absent (legacy payloads, inline tier) keeps the
      // start values.
      model?: string,
      engine?: "codex" | "claude",
      // the child's ceiling ladder summary (numbers + closed
      // refusal reason) — verbatim passthrough onto the settled card.
      ceiling?: {
        rounds: number;
        grantedTurns: number;
        lastRefusal?: string;
      },
      claudeProvisional?: NonNullable<SubagentSubStatus["final"]>["claudeProvisional"],
    ): void {
      flushDeltas();
      set((state) => {
        const transcript = state.transcript.map((block) => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId || !block.subagent ||
            (block.subagent.final !== null && !(isOutcomeLost(block) && claudeProvisional !== "owner-ended"))) {
            return block;
          }
          const settled: SubagentSubStatus = {
            ...block.subagent,
            turns,
            ...(toolCalls !== undefined ? { toolCalls } : {}),
            activityDropped: block.subagent.activityDropped + (activitySuppressed ?? 0),
            ...(model !== undefined ? { model } : {}),
            ...(engine !== undefined ? { engine } : {}),
            final: {
              status,
              durationMs,
              ...(claudeProvisional ? { claudeProvisional } : {}),
              ...(responseModel !== undefined ? { responseModel } : {}),
              ...(finalTurnFinishReason !== undefined ? { finalTurnFinishReason } : {}),
              ...(ceiling !== undefined ? { ceiling } : {}),
            },
          };
          // The settle strips any stale permission-wait flag in the SAME
          // atomic update (CUT-S2 §2.5/§10.1): a child cancelled or
          // errored mid-ask must land as a terminal card, never one still
          // claiming to wait (`waiting` outranks the terminal badge in the
          // §2.5 priority order, so leaving it set would mask the outcome).
          delete settled.waiting;
          delete settled.stalled;
          return { ...block, subagent: settled };
        });
        const liveClaudeAgents = state.liveClaudeAgents.has(toolCallId) ? new Map(state.liveClaudeAgents) : undefined;
        liveClaudeAgents?.delete(toolCallId);
        return { transcript, ...settledSubagent(state, toolCallId), ...(liveClaudeAgents ? { liveClaudeAgents } : {}) };
      });
    }

    /**
     * Seeds the sub-status region of the Workflow tool_call block matching
     * `toolCallId` on `workflow_start` (design §2.3/§6, task 3.4.5;
     * slice S3). `steps` is PREFILLED from the wire's run graph — one entry
     * per definition step, `started`/`running` both false, `final` null — so
     * the card holds all N steps before the first `workflow_step_start`
     * lands, instead of discovering them one at a time. No-op if
     * `toolCallId` doesn't match a tool_call block yet — same defensive
     * posture as `patchSubagentStart`.
     */
    function patchWorkflowStart(
      toolCallId: string,
      workflow: string,
      totalSteps: number,
      steps: readonly { id: string; agentType: string; dependsOn?: readonly string[] }[],
    ): void {
      flushDeltas();
      const seededSteps: WorkflowStepStatus[] = steps.map((step) => ({
        stepId: step.id,
        agentType: step.agentType,
        dependsOn: step.dependsOn ?? [],
        turns: 0,
        toolCalls: 0,
        lastTool: null,
        usage: null,
        started: false,
        running: false,
        final: null,
      }));
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId
            ? {
                ...block,
                workflow: { workflow, totalSteps, steps: seededSteps, activity: [], activityDropped: 0, final: null },
              }
            : block,
        ),
      }));
    }

    /**
     * Marks the step matching `stepId` as started on `workflow_step_start`
     * (slice S3): UPDATES the entry `workflow_start` already
     * prefilled — never appends, so a `stepId` outside the seeded graph (a
     * genuinely foreign id, as opposed to a known-but-not-yet-started one) is
     * a no-op, same as an unseeded workflow or foreign toolCallId (mirror of
     * `patchSubagentProgress`'s guard).
     */
    function patchWorkflowStepStart(toolCallId: string, stepId: string, agentType: string): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.workflow
            ? {
                ...block,
                workflow: {
                  ...block.workflow,
                  steps: block.workflow.steps.map((step) =>
                    step.stepId === stepId ? { ...step, agentType, started: true } : step,
                  ),
                },
              }
            : block,
        ),
      }));
    }

    /**
     * Marks the step matching `stepId` as actually running on
     * `workflow_step_running` (slice S3) — the honest post-semaphore
     * signal: between this and `workflow_step_start` a step is "queued", not
     * "running" (§B7 — `started` alone cannot tell the two apart, since
     * `step_start` fires before the engine ever touches the shared subagent
     * semaphore). Same existing-workflow + matching-stepId no-op guard as the
     * sibling patchers.
     */
    function patchWorkflowStepRunning(toolCallId: string, stepId: string): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.workflow
            ? {
                ...block,
                workflow: {
                  ...block.workflow,
                  steps: block.workflow.steps.map((step) =>
                    step.stepId === stepId ? { ...step, running: true } : step,
                  ),
                },
              }
            : block,
        ),
      }));
    }

    /**
     * Refreshes the live counters of the step matching `stepId` on
     * `workflow_step_progress`. No-op if the workflow sub-status isn't
     * seeded, or if `stepId` doesn't match a step in the graph `workflow_start`
     * prefilled (the inner `.map` simply finds nothing to patch — same
     * "foreign id is a no-op" posture as the toolCallId guards above).
     */
    function patchWorkflowStepProgress(
      toolCallId: string,
      stepId: string,
      turns: number,
      toolCalls: number,
      lastTool: string | null,
      usage: TokenUsage | undefined,
    ): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.workflow
            ? {
                ...block,
                workflow: {
                  ...block.workflow,
                  steps: block.workflow.steps.map((step) =>
                    step.stepId === stepId
                      ? { ...step, turns, toolCalls, lastTool, usage: usage ?? step.usage }
                      : step,
                  ),
                },
              }
            : block,
        ),
      }));
    }

    /**
     * Appends a live per-step-tool row on `workflow_step_activity` (
     * slice S1) — the workflow mirror of `patchSubagentActivity`, including
     * its two guards: an event for an unseeded or foreign toolCallId is a
     * no-op (nothing invented), and once the RUN's `final` is set a
     * late/replayed row is a no-op too.
     *
     * `stepId` is NOT validated against `steps` on purpose. The row is
     * appended even if no `workflow_step_start` for it has been seen yet:
     * both events originate in the same step's progress callback, so a
     * reordering on the wire would otherwise silently swallow real activity —
     * and an unknown prefix is a strictly better failure than a missing row.
     *
     * Ring-caps at `WORKFLOW_ACTIVITY_RING`; the dropped count is the
     * renderer's own honest tally, never a wire-reported value.
     */
    function patchWorkflowStepActivity(toolCallId: string, stepId: string, toolName: string, summary: string): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) => {
          if (block.kind !== "tool_call" || block.toolCallId !== toolCallId || !block.workflow || block.workflow.final !== null) {
            return block;
          }
          const activity = [...block.workflow.activity, { stepId, toolName, summary }];
          const overflow = activity.length - WORKFLOW_ACTIVITY_RING;
          const ringed = overflow > 0 ? activity.slice(overflow) : activity;
          const activityDropped = block.workflow.activityDropped + Math.max(overflow, 0);
          return { ...block, workflow: { ...block.workflow, activity: ringed, activityDropped } };
        }),
      }));
    }

    /**
     * Records the terminal outcome of the step matching `stepId` on
     * `workflow_step_end`: fills that step's `final`. Same
     * existing-workflow + matching-stepId guard as `patchWorkflowStepProgress`
     * — deliberately NOT gated on `started`: a step the engine fail-fasted
     * before it ever launched (slice S3) gets a synthetic
     * `status:"skipped"` end with `started`/`running` both still false, and
     * this must still apply so the node stops reading "not started" once the
     * run is actually over.
     */
    function patchWorkflowStepEnd(
      toolCallId: string,
      stepId: string,
      status: "completed" | "max_turns" | "cancelled" | "error" | "skipped",
      turns: number,
      durationMs: number,
      usage: TokenUsage | undefined,
      failure: { kind: "error" | "degenerate" | "max_turns"; text: string; truncated: boolean } | undefined,
      unlaunched: true | undefined,
    ): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.workflow
            ? {
                ...block,
                workflow: {
                  ...block.workflow,
                  steps: block.workflow.steps.map((step) =>
                    step.stepId === stepId
                      ? {
                          ...step,
                          turns,
                          usage: usage ?? step.usage,
                          final: {
                            status,
                            durationMs,
                            ...(failure !== undefined ? { failure } : {}),
                            ...(unlaunched !== undefined ? { unlaunched } : {}),
                          },
                        }
                      : step,
                  ),
                },
              }
            : block,
        ),
      }));
    }

    /**
     * Records the terminal outcome of the whole run on `workflow_end`: fills
     * the run-level `final`, which flips the card from spinner to a settled
     * status label. Same existing-workflow + matching-toolCallId guard as
     * `patchSubagentEnd`.
     */
    function patchWorkflowEnd(
      toolCallId: string,
      status: "completed" | "failed" | "cancelled",
      completedSteps: number,
      totalSteps: number,
      durationMs: number,
    ): void {
      flushDeltas();
      set((state) => ({
        transcript: state.transcript.map((block) =>
          block.kind === "tool_call" && block.toolCallId === toolCallId && block.workflow
            ? { ...block, workflow: { ...block.workflow, totalSteps, final: { status, completedSteps, durationMs } } }
            : block,
        ),
      }));
    }

    let displayCards: AgentDisplayCard[] = [];
    let displayMessages = new Set<string>();
    let displayWrappers = new Set<string>();
    function projectDisplayCards(transcript: TranscriptBlock[]): TranscriptBlock[] {
      if (!displayMessages.size) return transcript;
      const remaining = new Map(displayCards.map(card => [card.envelope.messageId, card]));
      const wrappers = new Map(displayCards.map(card => [agentMessageText(card.envelope), card.envelope.messageId]));
      const result: TranscriptBlock[] = [];
      const toBlock = (card: AgentDisplayCard): TranscriptBlock => ({
        kind: "user_text", id: `agent-message:${card.envelope.messageId}`, origin: "system", agentMessage: true,
        text: agentMessageText(card.envelope), agentMessagePayload: card.envelope.payload,
        agentMessageState: card.state, agentMessageDetail: card.detail, agentMessageCard: card,
      });
      for (const block of transcript) {
        const messageId = block.kind === "user_text" ? block.agentMessageCard?.envelope.messageId ??
          (block.id.startsWith("agent-message:") && displayMessages.has(block.id.slice(14)) ? block.id.slice(14) : undefined) ??
          wrappers.get(block.text) : undefined;
        if (messageId === undefined) {
          if (block.kind !== "user_text" || !displayWrappers.has(block.text)) result.push(block);
        }
        else if (remaining.has(messageId)) {
          result.push(toBlock(remaining.get(messageId)!)); remaining.delete(messageId);
        }
      }
      for (const card of remaining.values()) result.push(toBlock(card));
      return result;
    }

    /**
     * Applies one `session_history` message (design §3.3, task 2.1.5):
     * projects `items` via `projectHistoryToBlocks` and merges the result
     * into `transcript`, deduped by block id against what's already there.
     * Idempotent by construction: a second hydration carrying items already
     * represented contributes zero new blocks rather than duplicating them.
     * This is now mostly a defensive backstop rather than the primary
     * respawn-safety mechanism: since `host_ready`'s branch resets the

     * runs, `existingIds` is normally empty going into a respawn's hydration
     * too — the dedup still guards e.g. a host resending an identical
     * `session_history` without an intervening `host_ready`. A page reload
     * needs no special handling here at all — it recreates the store from
     * scratch, so the first (and only) hydration lands on an empty
     * transcript.
     */
    function hydrateSessionHistory(
      items: readonly WireHistoryItem[],
      truncated: boolean,
      compactions?: readonly CompactionRecord[],
    ): void {
      flushDeltas();
      const existingIds = new Set(get().transcript.map((block) => block.id));
      // GitHub #36: a compaction already rendered from a LIVE event must not
      // gain a second, restored row for the same durable one — identity is the
      // durable record id (and, for the legacy summary-item fallback, the item
      // id). (The transcript is normally emptied by `host_ready` before
      // hydration, so this only guards a repeated hydration onto a live
      // transcript.)
      const knownRecordIds = new Set(
        get().transcript.flatMap((block) =>
          block.kind === "compaction" && block.recordId !== undefined ? [block.recordId] : [],
        ),
      );
      const knownSummaryItemIds = new Set(
        get().transcript.flatMap((block) =>
          block.kind === "compaction" && block.summaryItemId !== undefined ? [block.summaryItemId] : [],
        ),
      );
      const newBlocks = projectHistoryWithCompactions(items, compactions).filter((block) => {
        if (existingIds.has(block.id)) {
          return false;
        }
        if (block.kind !== "compaction") {
          return true;
        }
        if (block.recordId !== undefined && knownRecordIds.has(block.recordId)) {
          return false;
        }
        return !(
          block.restored === true &&
          block.summaryItemId !== undefined &&
          knownSummaryItemIds.has(block.summaryItemId)
        );
      });
      if (newBlocks.length > 0) {
        set((state) => ({ transcript: projectDisplayCards([...state.transcript, ...newBlocks]) }));
      }
      // the hydrated boundary has arrived — record the tail
      // anchor and hydration order, then flush any provider-switch markers
      // staged while the history was outstanding (they append after the
      // hydrated tail, persisted with this anchor).
      hydrationItemIds = items.map((item) => item.id);
      set({ hostHistoryArrived: true, lastHistoryTail: items.length > 0 ? items[items.length - 1]!.id : null });
      flushStagedConnectionChanges();
      // REBUILD the fold checkpoint's durable coverage from this
      // fresh snapshot. Every ui_ready on a reconnect rebuilds
      // session_history from CURRENT persisted truth and then replays the
      // WHOLE ring, so ring events for turns already persisted replay on top
      // of these blocks — coverage is exactly "what the latest snapshot
      // shows". Rewind/compaction honesty follows for free: a truncated
      // snapshot simply registers less coverage.
      clearFoldCheckpoint();
      // phase-1 defect 2 FIX: re-derive engagement from the
      // handshake's engine discriminator, mirrored in the `engine` state slot
      // (host_ready sets it: null ⇔ core handshake ⇔ fold engages; a native
      // EnginePresentation block ⇒ never). NEVER from this message (a
      // session_history carries NO engine field — the old `message.engine`
      // read here was a ReferenceError) and NEVER from item stamps (a native
      // host's FIXED boot snapshot may legitimately carry {turnId, step}).
      // The rewind transcript-scoped clear also wipes the slot's session
      // slice, so a post-rewind re-hydration lands disengaged-until-proven —
      // for a core host the very next host_ready/session_history pair
      // re-derives core engagement, and pending_prompt's `causalFoldEngaged`
      // retire guard stays inert for the cleared store either way.
      causalFoldEngaged = get().engine === null;
      // acceptance defect 2: the toolCallIds DECLARED by assistant
      // items inside THIS snapshot. A tool item's result identity is
      // registered for replay suppression ONLY when its declaring assistant
      // item is also in the snapshot — the hydrated card (assistant
      // tool_call part + paired tool result) is the rendering the suppressed
      // replay would duplicate. An ORPHAN tool item (its assistant twin cut
      // off below the boundary) renders nothing (tool items have no blocks),
      // so its replayed tool_result must stay live to settle the
      // replay-created card instead of vanishing with no rendering at all.
      const assistantToolCallIds = new Set<string>();
      for (const item of items) {
        if (item.message.role === "assistant") {
          for (const part of item.message.content) {
            if (part.type === "tool_call") {
              assistantToolCallIds.add(part.toolCallId);
            }
          }
        }
      }
      for (const item of items) {
        if (item.turnId === undefined || item.step === undefined) {
          continue; // pre-117 / foreign-engine item: no causal identity, never matched.
        }
        if (!causalFoldEngaged) {
          continue; // native host: stamps are inert, never fold coverage.
        }
        // acceptance defect 2: coverage is REGISTERED ONLY BY THE
        // ROLE THAT OWNS THE RENDERING the suppression replaces — a USER
        // item covers (turnId, 0) (retire the pending bubble) and an
        // ASSISTANT item covers its own step (its hydrated blocks own the
        // rendering of replayed text/tool_call). A TOOL item registers NO
        // coverage: core appends a step's tool item only after that step's
        // assistant item, so on a full history both keys exist and the
        // behavior is unchanged — but on a history TAIL CUT that retains a
        // tool item while dropping its assistant twin (both share (turnId,
        // step)), tool-registered coverage would suppress the replayed
        // assistant stream with NO hydrated assistant rendering to show
        // instead (invisible assistant text + a tool card whose patched
        // result lands on a card created only by the replayed tool_call —
        // replay suppression class 2). Tool items still fold their durable
        // RESULT identities (durableToolResults) below, which is the exact
        // thing they own.
        if (item.message.role === "user" || item.message.role === "assistant") {
          durableSteps.add(`${item.turnId}:${item.step}`);
        }
        // Opus2 F2 (2026-10-24): register ONLY a durable USER item at the
        // injected position as injected-frame coverage — by (turnId, step,
        // text) when the text survives stripping (the hydrated bubble owns
        // the rendering of exactly that text), or by (turnId, step) when the
        // item is a stripped-reminder husk. An assistant/tool pair at the
        // same step does NOT cover the frame: a reload while step N's tool
        // ran left N durable without the seam ever flushing, and the LIVE
        // user_injected that lands afterwards is the frame's ONLY rendering
        // — suppressing it would retire the pending row and show nothing.
        if (item.message.role === "user" && item.step > 0) {
          const stripped = stripReminderBlocks(item.message.content);
          if (stripped.trim() !== "") {
            durableUserInjections.add(`${item.turnId}:${item.step}:${stripped}`);
          } else {
            durableUserInjectionTurnCuts.add(`${item.turnId}:${item.step}`);
          }
        }
        // a durable user frame (step 0) supersedes the pending
        // bubble's rendering — the hydrated user_text block IS the prompt.
        if (item.step === 0 && item.message.role === "user") {
          removePendingBubble(item.turnId);
        }
        if (item.message.role === "assistant") {
          for (const part of item.message.content) {
            if (part.type === "tool_call") {
              foldStepState(`${item.turnId}:${item.step}`).toolCalls.set(part.toolCallId, {
                toolName: part.toolName,
                input: part.input,
              });
            }
          }
        }
        if (item.message.role === "tool") {
          for (const part of item.message.content) {
            if (!assistantToolCallIds.has(part.toolCallId)) {
              // acceptance defect 2: orphaned below-cut tool item —
              // no hydrated rendering owns this call; its replayed
              // tool_result stays live (see assistantToolCallIds' doc).
              continue;
            }
            durableToolResults.set(part.toolCallId, { status: part.status, modelText: part.text });
            foldStepState(`${item.turnId}:${item.step}`).durableResults.add(part.toolCallId);
          }
        }
      }
      if (truncated) {
        // acceptance defect 2: record the CUT BOUNDARY — the
        // oldest causal step the snapshot still covers, per turn. Ring
        // events keyed STRICTLY OLDER than this boundary belong to a turn
        // segment the host deliberately left out of the snapshot; their
        // materializing handlers must not resurrect that content after the
        // fresh truncated history (the cut's whole point). Non-content
        // classes still apply (control/accounting are not transcript
        // content). Cleared with the rest of the fold checkpoint (an
        // untruncated snapshot has no boundary — nothing is below it).
        historyCutBoundary = new Map();
        for (const item of items) {
          if (item.turnId === undefined || item.step === undefined) {
            continue;
          }
          const known = historyCutBoundary.get(item.turnId);
          if (known === undefined || item.step < known) {
            historyCutBoundary.set(item.turnId, item.step);
          }
        }
        set({
          notice: {
            kind: "session_history_truncated",
            text: "Showing the tail of history — earlier messages were not loaded.",
          },
        });
      } else {
        historyCutBoundary = null;
      }
    }

    /**
     * Applies one `rewind_result` (slice P7.26/R2, design
     * slice-P7.26-R2-ratification.md §1). A conversation-restoring success
     * does a TRANSCRIPT-SCOPED clear — drains the rAF delta buffers (they'd
     * otherwise land stray deltas on blocks about to vanish) then empties
     * `transcript` — so the truncated `session_history` the host sends
     * immediately after on the same port rehydrates onto a blank slate via
     * the existing dedup-append path (`hydrateSessionHistory`). A files-only
     * success (`conversationRestored:false`, scope `"files"`) and any
     * `ok:false` failure leave the transcript untouched. Never resets the
     * rest of the session slice — a faked full reset would blank the
     * LSP/hooks/git/env panels with no re-push to refill them (ratification
     * §1, rejected-mechanism note).
     *
     * S1: the transcript-scoped clear also empties `waitingSubagents`
     * — unlike the panel fields above, it isn't independent session state; it
     * only ever indexes toolCallIds of blocks live IN the transcript being
     * wiped here, and a restored history never carries `waiting` (transient,
     * live-only — see `SubagentSubStatus.waiting`'s doc comment), so nothing
     * would ever repopulate a stale entry. Leaving it non-empty would strand
     * the parent row showing "needs approval" for a child whose block no
     * longer exists.
     */
    function applyRewindResult(message: Extract<HostToUiMessage, { type: "rewind_result" }>): void {
      const lastRewindResult: RewindResultInfo = {
        requestId: message.requestId,
        ok: message.ok,
        conversationRestored: message.conversationRestored,
        restoredPaths: message.restoredPaths,
        ...(message.reason !== undefined ? { reason: message.reason } : {}),
        ...(message.safetyCheckpointId !== undefined ? { safetyCheckpointId: message.safetyCheckpointId } : {}),
      };

      if (!message.ok) {
        set({ lastRewindResult, notice: { kind: "rewind_rejected", text: message.reason ?? "Rewind failed." } });
        return;
      }

      if (message.conversationRestored) {
        drainPendingDeltas();
        set({ transcript: [], waitingSubagents: new Set(), liveSubagents: new Set(), liveClaudeAgents: new Map(), contextUsage: null });
      }
      const shortId = message.safetyCheckpointId?.slice(0, 8);
      set({
        lastRewindResult,
        notice: {
          kind: "rewind_restored",
          text: shortId ? `Restored — safety checkpoint ${shortId}` : "Restored.",
        },
      });
    }

    /**
     * Applies one agent_event envelope. Events whose `turnId` no longer
     * matches the active turn are dropped (design §3: late events from a
     * cancelled/replaced turn must not resurrect stale UI).
     *
     * fold: `onAgentEvent` is THE single choke point every core
     * wire agent_event passes through — live streaming AND reconnect replay
     * alike. Before dispatching to the transcript-materializing switch, the
     * event is FOLDED into the wire-state checkpoint (capturing state BEFORE
     * any cap/cut could evict it from the ring), and the materializing
     * handler is SUPPRESSED iff this step is already durably covered by the
     * latest session_history (a replayed duplicate). Non-materializing
     * side-effects (permission/tokens/context) still apply from the fold so
     * a reconnect never loses accounting. Foreign-engine/legacy envelopes
     * carry no `step` and never engage the fold.
     */
    function onAgentEvent(turnId: string, event: WireAgentEvent, step: number | undefined, attempt?: number, eventAt?: number, boundaryId?: string, boundaryAfter?: string): void {
      const attemptKey = `${turnId}:${step ?? "_"}`;
      if (attempt !== undefined) {
        const current = currentAttempts.get(attemptKey);
        if (current !== undefined && attempt < current) return;
        currentAttempts.set(attemptKey, attempt);
      }
      // `context_usage` is exempt from the turn-scoped guard: it is a
      // SESSION-scoped status-bar reading, not turn content. The Claude engine
      // reads it from `get_context_usage` AFTER the terminal result (the CLI's
      // own accounting is only final then), and `loop_end` has by then already
      // reset `turn.turnId` to null — so the guard would drop every reading
      // that engine produces, leaving its meter permanently blank. Core and
      // Codex emit theirs mid-turn, which is why only Claude was affected.
      //
      // `preview_console` (slice 96-D) is ALSO exempt, for a stronger reason
      // than context_usage's timing race: it is not scoped to any turn AT
      // ALL. A preview window can keep emitting console output long after its
      // opening turn ended, or with no turn ever having run (the user just has
      // the window open) — the host wires it onto a fixed sentinel turnId
      // (index.ts's PREVIEW_CONSOLE_TURN_ID) precisely because there is no
      // real turn to attribute it to, so it could never pass this guard on
      // its own merits.
      //
      // `compaction_start`/`compaction_end` are exempt for the
      // same structural reason as preview_console, not context_usage's timing
      // race: a MANUAL compaction runs BETWEEN turns, so `turn.turnId` is
      // null while it runs and the host tags its events with a fixed sentinel
      // (host/session.ts's MANUAL_COMPACTION_TURN_ID) — it can never match an
      // active turn, and without the exemption every manual compaction would
      // be silently dropped, notice and status flip alike. They are
      // session-scoped bookkeeping (a notice + the turn-status flip below),
      // never transcript content, so admitting a late/foreign one costs at
      // most a stale toast.
      // cross-review: the in-session engine switch announces
      // itself as an `engine_notice` on ENGINE_SWITCH_TURN_ID (host/engine-switch.ts),
      // also a between-turns sentinel. Exempted by the sentinel id, NOT by
      // event type: other engines' drift `engine_notice`s are real turn-scoped
      // events and must keep being dropped when foreign.
      const isEngineSwitchNotice = event.type === "engine_notice" && turnId === ENGINE_SWITCH_NOTICE_TURN_ID;
      const isMaintenanceEvent = turnId === MANUAL_COMPACTION_TURN_ID && (event.type === "engine_session_tokens" || event.type === "engine_notice" || event.type === "engine_quota");
      if (
        get().turn.turnId !== turnId &&
        event.type !== "context_usage" &&
        event.type !== "preview_console" &&
        !((event.type === "claude_background_task" || event.type === "engine_background_agents") && turnId === "detached-subagent") &&
        event.type !== "compaction_start" &&
        event.type !== "compaction_end" &&
        !(turnId === "detached-subagent" && (event.type === "subagent_start" || event.type === "subagent_progress" || event.type === "subagent_activity" || event.type === "subagent_end" || event.type === "engine_quota")) &&
        !isEngineSwitchNotice &&
        !(event.type === "engine_notice" && turnId === "claude-restart") &&
        !isMaintenanceEvent
      ) {
        return;
      }
      // fold this wire event into the checkpoint BEFORE any
      // suppression decision, then suppress the CONTENT-materializing handler
      // iff the step's OWN content item is already durably covered by the
      // latest session_history (a replayed duplicate). What suppression means
      // is decided PER EVENT CLASS — the old WIP blanket return here was the
      // defect: it also swallowed lifecycle/terminal/control events whose
      // replayed duplicates are either idempotent by construction or carry
      // state the hydration path does NOT reconstruct:
      //   • text/reasoning stream content and tool_call APPENDS for a covered
      //     ASSISTANT step are suppressed (the hydrated assistant item owns
      //     the rendering; blocks carry different ids, so an append would
      //     duplicate the transcript);
      //   • tool_result applies by IDENTITY: suppressed only when THIS call's
      //     result is already durable; a live call dispatched after hydration
      //     settled is not in durableToolResults and its result lands;
      //   • turn_start/tool_input_*/start/finish/context_usage are control
      //   and accounting, never transcript content — they pass through
      //     (finish/context_usage already fold once-per-step below, so a
      //     replayed duplicate re-applies nothing);
      //   • loop_end is TERMINAL/lifecycle: the reconnect's fresh store needs
      //     it to append the footer once and flip the turn idle; a duplicate
      //     footer is guarded by the loopEndEmitted marker per turnId.
      const foldKeyStr = foldKey(turnId, step);
      if (foldKeyStr !== null) {
        const state = foldStepState(foldKeyStr);
        switch (event.type) {
          case "tool_call":
            state.toolCalls.set(event.toolCall.id, { toolName: event.toolCall.name, input: event.toolCall.input });
            break;
          case "tool_result":
            state.durableResults.add(event.outcome.toolCallId);
            break;
          case "finish":
            // phase-1 defect 1: once-per-step — a replayed
            // duplicate finish for a step whose usage already folded (or
            // already applied) must never re-arm it.
            if (state.finishUsage === null && !state.finishApplied) {
              state.finishUsage = event.usage;
            }
            break;
          case "context_usage":
            state.contextUsage = { estimatedTokens: event.estimatedTokens, budgetTokens: event.budgetTokens, source: event.source };
            break;
          default:
            break;
        }
      }
      const covered = causalFoldEngaged && foldKeyStr !== null && durableSteps.has(foldKeyStr);
      // acceptance defect 2: a TRUNCATED snapshot's cut boundary —
      // ring events for a causal step STRICTLY OLDER than the oldest step
      // the snapshot still covers belong to a turn segment the host
      // deliberately discarded; their CONTENT materialization would
      // resurrect discarded transcript after the fresh cut history. Same
      // class list as covered-step suppression: control/accounting and
      // lifecycle/terminal classes still apply (finish/context_usage are
      // already folded exactly-once above; loop_end is footer-once-guarded).
      const belowCut =
        causalFoldEngaged &&
        step !== undefined &&
        historyCutBoundary !== null &&
        (() => {
          const boundary = historyCutBoundary.get(turnId);
          // A turnId ABSENT from the boundary map was EITHER cut away
          // ENTIRELY (no item survived) OR is unknown to the snapshot
          // because it is NEWER than it — the CURRENT live turn whose
          // durable items have not landed yet, or a genuinely NEW turn
          // admitted after the handshake (the renderer keeps rendering
          // turns until the next session_checkpoint refresh). The
          // discriminator is host-authoritative: the checkpoint's
          // `cutTurnIds` lists EXACTLY the turns the truncated snapshot cut
          // away entirely, computed from the same history the snapshot was
          // built from. Suppress iff listed; exempt the liveTurnId (belt
          // and braces — the host never lists it); an id in NEITHER set is
          // a NEW turn and RENDERS. Legacy host (no cutTurnIds on a
          // truncated history): keep the old strict rule (suppress
          // everything but the live turn) — never a resurrection.
          if (boundary === undefined) {
            if (handshakeCutTurnIds !== null) {
              return handshakeCutTurnIds.has(turnId);
            }
            return turnId !== handshakeLiveTurnId;
          }
          return step < boundary;
        })();
      if (belowCut) {
        const isContentClass =
          event.type === "text_start" ||
          event.type === "text_delta" ||
          event.type === "text_end" ||
          event.type === "reasoning_start" ||
          event.type === "reasoning_delta" ||
          event.type === "reasoning_end" ||
          event.type === "tool_call" ||
          event.type === "tool_execution_start" ||
          event.type === "tool_result" ||
          // Cross-review F1: the injected user frame is CONTENT — a below-cut
          // replay must not resurrect a frame the truncated snapshot cut away.
          event.type === "user_injected";
        if (isContentClass) {
          return;
        }
      }
      // the pending bubble is NOT retired on turn_start — on a
      // live connection no hydration event ever re-delivers the durable user
      // frame, so the bubble stays as that prompt's ONLY rendered record
      // until a fresh session_history supersedes it (hydrateSessionHistory
      // removes it there, keyed by the durable (turnId, 0) item).
      if (covered) {
        // Once-per-step accounting materializes HERE (the materializing
        // switch is skipped): a step's finish usage applies exactly once
        // (finishUsage is nulled on first apply), and the latest
        // context_usage reading applies idempotently (latest-wins scalar).
        // phase-1 defect 1: a covered `finish` is FULLY CONSUMED by
        // this branch — RETURN here so it can never fall through to the
        // normal finish case below and add the same step's usage a SECOND
        // time (the doubled sessionTokens defect). All other control/
        // lifecycle classes fall through unchanged.
        if (event.type === "finish") {
          const state = foldStepState(foldKeyStr);
          // checkpoint dedup (EXACT key): a finish whose usage is
          // already INCLUDED in the checkpoint-installed sessionTokens
          // (countedSteps member) must NEVER re-add — the REPLACE + re-add
          // double-count. Applies to covered AND uncovered replayed
          // finishes alike: core yields finish BEFORE history.append makes
          // the step durable, so an uncovered replay is a real window the
          // durability coverage alone cannot catch. A LIVE finish for a
          // key NOT in the set was emitted after the checkpoint push and
          // applies normally below (and its own finishApplied-once guard
          // handles replays of it).
          if (checkpointCountedSteps.has(foldKeyStr)) {
            state.finishUsage = null;
            state.finishApplied = true;
            return;
          }
          if (state.finishUsage !== null) {
            set((s) => ({ sessionTokens: accumulateSessionTokens(s.sessionTokens, state.finishUsage!) }));
            state.finishUsage = null;
            state.finishApplied = true;
          }
          return;
        }
        if (event.type === "context_usage") {
          const state = foldStepState(foldKeyStr);
          if (state.contextUsage !== null) {
            set({ contextUsage: state.contextUsage });
            state.contextUsage = null;
          }
          return;
        }
        // Content classes suppressed on a covered step: streamed
        // text/reasoning would open NEW blocks (duplicate rendering);
        // turn_start/tool_input_*/start/turn_end and every lifecycle/
        // terminal/notice class fall through to their normal (idempotent or
        // state-flipping) handlers below.
        const isContentClass =
          event.type === "text_start" ||
          event.type === "text_delta" ||
          event.type === "text_end" ||
          event.type === "reasoning_start" ||
          event.type === "reasoning_delta" ||
          event.type === "reasoning_end" ||
          event.type === "tool_call" ||
          // Cross-review F1: `user_injected`'s durable twin is the step's OWN
          // user item (stamped with the same afterStep the event carries), so
          // a covered-step replay would duplicate the hydrated user_text.
          event.type === "user_injected";
        if (isContentClass) {
          return;
        }
      }
      switch (event.type) {
        // ── streamed text (batched) ──
        case "text_start": {
          // acceptance defect 2: idempotent open — CHECKPOINT-RESTORED
          // SCOPES ONLY. The checkpoint re-opens the host's live streams
          // BEFORE outbound.replay(), so a ring-replayed text_start for the
          // SAME scope finds the entry already present — minting a fresh
          // block here would create an empty TWIN and overwrite the scoped
          // mapping, routing every replayed delta into the unbudgeted twin
          // (doubled content). Skip instead: the existing block (carrying
          // the checkpoint's full partial + replay budget) already owns this
          // stream. The discriminator is the checkpoint registry itself
          // (checkpointStreams, keyed by the block id): a scope mapped to a
          // block WITHOUT an entry is a LEGACY/unstamped reuse of the same
          // SDK stream id in a later step of the SAME turn — its earlier
          // block is still open (per-step blocks are never closed) and MUST
          // NOT absorb the new step's text: mint a fresh block.
          const scope = streamScope(turnId, step, event.id);
          const existing = openStreamBlocks.get(scope);
          if (existing !== undefined && checkpointStreams.has(existing)) {
            return;
          }
          const blockId = `text:${blockSeq++}:${event.id}`;
          openStreamBlocks.set(scope, blockId);
          appendBlock({ kind: "assistant_text", id: blockId, text: "" });
          return;
        }
        case "text_delta": {
          const blockId = openStreamBlocks.get(streamScope(turnId, step, event.id));
          if (blockId === undefined) {
            return;
          }
          // acceptance defect 1 (replay dedupe): after a reconnect
          // whose checkpoint re-opened this stream with its FULL partial
          // body, the replay ring may still hold deltas of the SAME stream
          // that the host folded BEFORE the checkpoint — appending them
          // would duplicate the already-rendered prefix. A replayed delta
          // is EXACTLY-covered iff its text is a prefix of the current
          // rendered body at the matching offset; otherwise it is LIVE
          // (post-checkpoint) and appends normally. The offset advances by
          // the length of every applied (replay-covered or live) delta.
          if (!applyStreamDelta("text", blockId, event.text)) {
            return;
          }
          pendingText.set(blockId, (pendingText.get(blockId) ?? "") + event.text);
          scheduleFlush();
          return;
        }
        case "text_end":
          return;

        // ── streamed reasoning (batched) ──
        case "reasoning_start": {
          // acceptance defect 2: same checkpoint-only idempotent
          // open as text_start above (see that comment) — a legacy/unstamped
          // reuse of the stream id in a later step still mints a new block.
          const scope = streamScope(turnId, step, event.id);
          const existing = openStreamBlocks.get(scope);
          if (existing !== undefined && checkpointStreams.has(existing)) {
            return;
          }
          const blockId = `reason:${blockSeq++}:${event.id}`;
          openStreamBlocks.set(scope, blockId);
          reasoningOwners.set(blockId, { key: attemptKey, attempt });
          appendBlock({ kind: "reasoning", id: blockId, text: "", collapsed: false });
          return;
        }
        case "reasoning_delta": {
          const blockId = openStreamBlocks.get(streamScope(turnId, step, event.id));
          if (blockId === undefined) {
            return;
          }
          // acceptance defect 1: same replay-prefix dedupe as
          // text_delta above (see that comment).
          if (!applyStreamDelta("reasoning", blockId, event.text)) {
            return;
          }
          pendingReasoning.set(blockId, (pendingReasoning.get(blockId) ?? "") + event.text);
          scheduleFlush();
          return;
        }
        case "reasoning_end":
          return;

        // ── tool-call lifecycle: tool_call -> tool_execution_start -> tool_result (immediate) ──
        case "todo_reminder_state":
          set({ todoReminderState: { count: event.count, threshold: event.threshold } });
          return;
        case "acp_tool_update":
          patchToolCall(event.toolCallId, { input: event.input }, false);
          return;
        case "plan_update": {
          const exists = get().transcript.some(block => block.kind === "acp_plan" && block.id === event.planId);
          if (exists) set(state => ({ transcript: state.transcript.map(block => block.kind === "acp_plan" && block.id === event.planId ? { ...block, entries: event.entries } : block) }));
          else appendBlock({ kind: "acp_plan", id: event.planId, entries: event.entries });
          return;
        }
        case "tool_call": {
          // a replayed tool_call for an id ALREADY on screen
          // (hydrated block from session_history, or a live block from an
          // earlier event of this same replay) folds instead of appending —
          // patchToolCall matches by toolCallId, so lifecycle patches above
          // still land on the existing block with zero extra plumbing.
          const alreadyOnScreen = get().transcript.some(
            (block) => block.kind === "tool_call" && block.toolCallId === event.toolCall.id,
          );
          if (!alreadyOnScreen) {
            const task = get().claudeTaskByToolCall[event.toolCall.id];
            const claudeBashOutcome = task?.kind === "bash" ? decodeClaudeBashOutcome(event.toolCall.name, task) : undefined;
            appendBlock({
              kind: "tool_call",
              id: event.toolCall.id,
              toolCallId: event.toolCall.id,
              toolName: event.toolCall.name,
              input: event.toolCall.input,
              status: "proposed",
              modelText: null,
              snapshots: { before: null, after: null },
              subagent: null,
              workflow: null,
              ...(claudeBashOutcome === undefined ? {} : { claudeBashOutcome }),
            });
          }
          return;
        }
        case "tool_execution_start":
          // correction 1: a replayed/late start must never REGRESS
          // an already-settled tool_call block (durable result or a live
          // terminal status) back to "running" — patch only blocks still in
          // a pre-terminal state.
          set((state) => ({
            transcript: state.transcript.map((block) =>
              block.kind === "tool_call" && block.toolCallId === event.toolCallId && block.status === "proposed"
                ? { ...block, status: "running" as const }
                : block,
            ),
          }));
          return;
        case "tool_result": {
          // correction 1: suppress ONLY if THIS RESULT is already
          // durable — a durable assistant step's tool_call does NOT gate a
          // LIVE result for a call created after hydration settled (its id
          // is absent from durableToolResults). The hydration-time identity
          // buffer covers an outcome that (impossibly, same port ordering)
          // preceded its own block.
          if (causalFoldEngaged && durableToolResults.has(event.outcome.toolCallId)) {
            return;
          }
          if (causalFoldEngaged) {
            durableToolResults.set(event.outcome.toolCallId, {
              status: event.outcome.status,
              modelText: event.outcome.modelText,
            });
          }
          // Live-canon (slice S1, CUT-S1 §3 W5 point 2): a settled
          // Agent call's tool_result carries the SAME persisted snapshot
          // (core W3) the ring-capped live subagent_* patches were
          // approximating — on settle it becomes the authoritative source,
          // replacing `subagent` WHOLESALE rather than merging (any
          // divergence between the live ring and the true dropped count
          // collapses to the honest persisted value the instant the call
          // settles). A missing/malformed presentation leaves the live
          // sub-status (if any) untouched. slice S5: a settled
          // Workflow call's `presentation.workflow` is restored the same
          // way — wholesale replacement on decode success, live state left
          // untouched on a missing/malformed payload.
          const presentedSubagent = event.outcome.result?.presentation?.subagent;
          const decodedSubagent = presentedSubagent !== undefined
            ? decodeSubagentCardSnapshot(presentedSubagent, { toolCallId: event.outcome.toolCallId, toolName: event.outcome.toolName })
            : null;
          const presentedWorkflow = event.outcome.result?.presentation?.workflow;
          const decodedWorkflow = presentedWorkflow !== undefined
            ? decodeWorkflowCardSnapshot(presentedWorkflow, { toolCallId: event.outcome.toolCallId, toolName: event.outcome.toolName })
            : null;
          const repl = decodeReplSnapshot(event.outcome.toolName, event.outcome.result?.presentation?.repl);
          const claudeBashOutcome = decodeClaudeBashOutcome(event.outcome.toolName, event.outcome.result?.presentation?.claudeBashOutcome);
          // A successful spawn can return while its child continues in the background.
          const failedSpawn = event.outcome.toolName === "Agent" && !event.outcome.result?.presentation?.subagentOutcomePending
            && (event.outcome.status === "error" || event.outcome.status === "cancelled");
          patchToolCall(event.outcome.toolCallId, {
            status: event.outcome.status,
            modelText: event.outcome.modelText,
            ...(isSubagentHandoff(event.outcome.result?.presentation?.subagentHandoff, event.outcome.toolCallId, event.outcome.toolName)
              ? { subagentDispatched: true as const } : {}),
            ...(decodedSubagent !== null ? { subagent: projectSubagentCard(decodedSubagent) } : {}),
            ...(decodedWorkflow !== null ? { workflow: projectWorkflowCard(decodedWorkflow) } : {}),
            ...(repl === undefined ? {} : { repl }),
            ...(claudeBashOutcome === undefined ? {} : { claudeBashOutcome }),
          }, failedSpawn);
          return;
        }

        // ── loop end: footer block + turn goes idle again (immediate) ──
        case "loop_end": {
          // review F2: the loop ended — no stream can still be parked.
          set({ networkWaitEpisodes: { parent: 0, subagent: 0 }, waitingForNetwork: false, claudeTurnPreview: null });
          // the footer appends ONCE per outer turn — a replayed
          // loop_end (ring duplicate of an already-terminated turn) must not
          // stack a second footer. The idle flip below stays unconditional
          // (idempotent).
          const onceKey = `loop_end:${turnId}`;
          if (loopEndEmitted.has(onceKey)) {
            set((state) => ({ turn: { status: "idle", turnId: null, requestId: null } }));
            return;
          }
          loopEndEmitted.add(onceKey);
          const echo = get().pendingSteers.find(entry => entry.pendingEcho && entry.requestId === get().turn.requestId);
          if (echo) get().applyHostMessage({ type: "user_message_accepted", requestId: echo.requestId, turnId });
          flushDeltas();
          const loopEndId = `loop_end:${turnId}`;
          const startedAt = turnStartedAt.get(turnId);
          turnStartedAt.delete(turnId);
          const endedAt = eventAt ?? Date.now();
          const durationMs = startedAt === undefined ? undefined : Math.max(0, endedAt - startedAt);
          set((state) => {
            const lastSent = state.lastSentMessage;
            const retryMeta = state.lastErrorRetry;
            // W8: arm the one-shot Try-again offer only for a terminal
            // retryable failure that never reached model output — the exact
            // gate the button's own visibility check re-derives from `retry`.
            const armRetry =
              event.reason === "error" &&
              retryMeta !== null &&
              retryMeta.retryable &&
              !retryMeta.hadModelOutput &&
              lastSent !== null;
            // (remainder 1): arm the one-shot Continue
            // offer ONLY on a max_turns stop with an empty queue — with a held
            // queue the Resume banner is already the one-action continue, so
            // the two offers must never coexist. Never armed for
            // completed/cancelled/error (error arms Try-again instead).
            const armContinue = event.reason === "max_turns" && state.promptQueue.length === 0;
            return {
              transcript: [
                ...state.transcript,
                {
                  kind: "loop_end",
                  id: loopEndId,
                  reason: event.reason,
                  turns: event.turns,
                  ...(durationMs !== undefined ? { durationMs } : {}),
                  at: endedAt,
                },
              ],
              ...(armRetry && lastSent !== null
                ? { retry: { loopEndBlockId: loopEndId, text: lastSent.text, images: lastSent.images } }
                : {}),
              ...(armContinue ? { continueOffer: { loopEndBlockId: loopEndId } } : {}),
            };
          });
          // Slice P7.14: flip the turn to idle AND apply any non-"completed"
          // pause in ONE atomic set(). The drainer subscription (tab-registry
          // `maybeDrain`) fires SYNCHRONOUSLY on every set() and dispatches the
          // queue head the instant it observes ready+idle+unpaused+non-empty.
          // A separate `set({turn:idle})` followed by a later pause would let
          // the drainer fire in the idle+unpaused intermediate and silently
          // send a queued prompt after a cancelled/errored/max_turns end — the
          // opposite of "don't send silently" after an anomaly. Merging them
          // means subscribers only ever observe the final, already-paused
          // state. A clean "completed" end leaves the queue unpaused so this
          // same set() drains it normally (FIFO) — the idle flip is what the
          // drainer watches for.
          // rework (Opus defects 1+2): a still-pending HOST steer
          // (this tab's own core-engine steer_message sends; a CHILD surface's
          // user-message steers are not host-owned here) never landed in the
          // turn — RE-QUEUE it instead of dropping it: the loop is over, so
          // the prompt queue (drained at idle) is the honest next-turn owner
          // of that text. Order among the survivors is preserved, and the
          // entries keep their ORIGINAL sent text+images for the next send.
          // Opus2 F1 (2026-10-24): record EVERY re-queued id in
          // steerRequeueSeen — the host's steer_requeued for this id (now
          // carrying text since cross-review F2) may still arrive afterwards
          // (loop_end races the engine's steer-promise rejection by a
          // microtask, and the replay ring duplicates it) and must find the
          // id already seen instead of enqueueing the text a second time.
          set((state) => {
            // A child surface never re-queues here: the child host owns every
            // outcome of its UI steers (injected, host-queued, or rejected)
            // and answers before its terminal, so a renderer-side copy would
            // either be parked in a queue nothing drains or sent twice.
            const uiPending = state.childSurface ? [] : get().uiSteerPending;
            const requeue = state.pendingSteers.filter((entry) => uiPending.includes(entry.requestId));
            const queueAdditions: QueuedPrompt[] = requeue.map((entry) => ({
              id: entry.requestId,
              text: entry.sentMessage.text,
              images: entry.sentMessage.images,
            }));
            const nextQueue = [...state.promptQueue, ...queueAdditions];
            return {
              turn: { status: "idle", turnId: null, requestId: null },
              orchestrationDeliveries: compactCompletedDirect({ ...state, orchestrationDeliveries: state.orchestrationDeliveries.map(item => (event.reason === "completed" || event.reason === "error" || event.reason === "cancelled" || event.reason === "max_turns") && (item.status === "started" || item.status === "conflict") && item.turnId === turnId && item.requestId === state.turn.requestId ? { ...item, ...(item.status === "started" && item.parentRequestId ? { status: "finished" as const } : {}), terminalReason: event.reason } : item) }, turnId, event.reason),
              pendingSteers: state.pendingSteers.filter((entry) => !uiPending.includes(entry.requestId)),
              promptQueue: nextQueue,
              uiSteerPending: state.childSurface ? state.uiSteerPending : [],
              ...(requeue.length > 0
                ? { steerRequeueSeen: [...state.steerRequeueSeen, ...requeue.map((entry) => entry.requestId)] }
                : {}),
              ...(event.reason !== "completed" && nextQueue.length > 0
                ? {
                    queuePaused: true,
                    // the held-queue banner must name the REAL
                    // reason ("turn limit" vs "cancelled/failed")
                    // the "Work" section's honest-held option.
                    queuePauseReason:
                      event.reason === "max_turns" ? "max_turns" : event.reason === "error" ? "error" : "cancelled",
                  }
                : {}),
            };
          });
          return;
        }

        // ── loop-internal bookkeeping with no transcript representation in
        // the frozen TranscriptBlock union (design §5 enumerates exactly:
        // user_text, assistant_text, reasoning, tool_call, loop_end) ──
        case "turn_end":
          set((state) => ({
            modelTurns: state.modelTurns + 1,
            // review F2: a fresh step starts from zero episodes.
            networkWaitEpisodes: { parent: 0, subagent: 0 },
            waitingForNetwork: false,
          }));
          if (event.finishReason === "length") {
            appendBlock({ kind: "output_truncated", id: `output_truncated:${turnId}:${event.turn}` });
          }
          return;
        case "start":
        case "turn_start":
          // phase-1 defect 3: the turn's first STAMPED turn_start
          // (core emits turn/step stamps and appends the user frame strictly
          // before the first model request) proves the prompt is durably
          // recorded — clear the pendingPrompt FIELD while the bubble BLOCK
          // stays as the live rendering record (the durable user frame is
          // only re-delivered by a later session_history, which retires the
          // block by (turnId, 0)). Metadata-absent turn_starts (foreign
          // engines never send a payload-bearing pending_prompt anyway)
          // never trigger this.
          if (event.type === "turn_start" && step !== undefined && get().pendingPrompt?.turnId === turnId) {
            set({ pendingPrompt: null });
          }
          return;
        case "tool_input_start":
        case "tool_input_delta":
        case "tool_input_end":
          return;

        // Session-token accumulator (slice P7.17 · F12 W3): a step-level
        // `finish` carries that step's usage, not a running total — SUM onto
        // `sessionTokens` (accumulateSessionTokens), never replace. No
        // transcript representation (mirrors turn_start/tool_input_*
        // above); the ctx-popover is the sole reader.
        case "finish": {
          // phase-1 defect 1: once-per-step on the LIVE path too —
          // a duplicate finish (replayed or otherwise) for a step whose
          // usage already applied must never add again. The
          // checkpoint-counted key guards the SAME defect for the
          // uncovered window (finish yielded before its append landed, so
          // the step is not durability-covered — see the covered branch's
          // own comment). UNKEYED finishes (no causal stamps: pre-117
          // hosts, foreign engines) have no step identity to dedupe by, so
          // they keep the legacy SUM semantics verbatim.
          if (foldKeyStr !== null) {
            if (checkpointCountedSteps.has(foldKeyStr)) {
              return;
            }
            const state = foldStepState(foldKeyStr);
            if (state.finishApplied) {
              return;
            }
            state.finishApplied = true;
          }
          set((s) => ({ sessionTokens: accumulateSessionTokens(s.sessionTokens, event.usage) }));
          return;
        }

        // ── Phase 1 context/retry events (design §2.12): compaction_*/
        // microcompact/stream_retry surface through the existing one-slot
        // notice channel (same as turn_rejected/mode_change_rejected — a
        // later notice simply replaces an earlier one still showing);
        // context_usage is a pure status-bar reading, no notice ──
        //
        // Retain a notice for each retry and discard provisional reasoning
        // belonging to the abandoned attempt.
        case "stream_retry": {
          if (!stepCovered(turnId, step) && (attempt === undefined || (checkpointAttempts.get(attemptKey) ?? -1) < attempt)) {
            const removed = new Set([...reasoningOwners].filter(([, owner]) => owner.key === attemptKey && (attempt === undefined || owner.attempt === undefined || owner.attempt < attempt)).map(([id]) => id));
            for (const id of removed) { reasoningOwners.delete(id); pendingReasoning.delete(id); checkpointStreams.delete(id); }
            for (const [scope, id] of openStreamBlocks) if (removed.has(id)) openStreamBlocks.delete(scope);
            set((state) => ({ transcript: state.transcript.filter((block) => !removed.has(block.id)) }));
          }
          appendBlock({
            kind: "stream_retry",
            id: `stream_retry:${turnId}:${step ?? "_"}:${event.attempt}`,
            attempt: event.attempt,
            maxAttempts: event.maxAttempts,
            delayMs: event.delayMs,
            // review F5: the recovery retry's wait duration rides
            // the block so the line reads "network back after N s".
            ...(event.waitedMs !== undefined ? { waitedMs: event.waitedMs } : {}),
            reason: event.reason,
          });
          // Past the announced total (network-budget retry) the label drops it.
          // a retry announced here ends any network wait (recovered).
          // Review F2: a RECOVERY retry (waitedMs present) decrements its own
          // source's episode count — the banner clears only when every parked
          // stream (parent + inline-subagent children) has recovered. An
          // ordinary retry still clears outright: the pre-F2 wire carried no
          // episode identity, and an ordinary retry means the port was never
          // parked (no waiting_for_network was emitted for it).
          if (event.waitedMs !== undefined) {
            // An inline-subagent episode is closed by its `network_wait_end`
            // (below); decrementing it here too would count it twice, so a
            // recovery retry labelled "subagent" leaves the counts alone.
            if ((event.waitSource ?? "parent") === "parent") {
              const current = get().networkWaitEpisodes;
              const episodes = { ...current, parent: Math.max(0, current.parent - 1) };
              set({
                networkWaitEpisodes: episodes,
                waitingForNetwork: episodes.parent + episodes.subagent > 0,
              });
            }
          } else {
            set({
              networkWaitEpisodes: { parent: 0, subagent: 0 },
              waitingForNetwork: false,
            });
          }
          set({
            notice: {
              kind: "stream_retry",
              text: event.waitedMs !== undefined
                ? `Retry ${event.attempt} now (network back after ${(event.waitedMs / 1000).toFixed(1)} s): ${event.reason}`
                : `Retry ${event.attempt} in ${(event.delayMs / 1000).toFixed(1)} s: ${event.reason}`,
            },
          });
          return;
        }
        // the adapter parked a transient network failure and is
        // probing. No transcript block and no notice: the status line says it.
        case "waiting_for_network": {
          // review F2: count episodes per source. The parent's
          // own port and an inline-subagent child share one network, so both
          // can park at once — the banner must survive the first recovery.
          // Absent waitSource (legacy replay / port without the label) reads
          // as the parent.
          const source = event.waitSource ?? "parent";
          const episodes = {
            ...get().networkWaitEpisodes,
            [source]: (get().networkWaitEpisodes[source] ?? 0) + 1,
          };
          set({ networkWaitEpisodes: episodes, waitingForNetwork: true });
          return;
        }
        case "compaction_start":
          // a compaction observed while the turn is IDLE is the
          // manual one — it owns the session for its duration, so the status
          // goes to "compacting" and every idle predicate follows for free.
          // An AUTO compaction fires mid-turn, where the status is already
          // "running": leave it alone (overwriting it would report the turn
          // as finished the moment the compaction ended).
          //
          // the card is appended in the SAME set() as the notice and
          // the status flip, for the atomicity the prompt-queue drainer needs
          // (see compaction_end below). Deltas are flushed first so the card
          // lands after the text that was still buffered when it started.
          flushDeltas();
          set((state) => ({
            transcript: [
              ...state.transcript,
              {
                kind: "compaction" as const,
                id: `compaction:${compactionSeq++}`,
                trigger: event.trigger,
                status: "running" as const,
              },
            ],
            notice: {
              kind: "compaction_start" as const,
              text:
                event.trigger === "manual"
                  ? "Compacting conversation…"
                  : event.pressure === "microcompact_stall"
                    ? "Context cleanup stalled — compacting conversation…"
                    : "Context window full — compacting conversation…",
            },
            ...(state.turn.status === "idle"
              ? { turn: { status: "compacting" as const, turnId: null, requestId: null } }
              : {}),
          }));
          return;
        case "compaction_end":
          // release the session in the SAME set() that raises the
          // notice — the prompt-queue drainer (tab-registry's `maybeDrain`)
          // fires synchronously on every set(), so a separate idle flip would
          // let it observe an intermediate state. Same atomicity rule as
          // `loop_end` above. Only a compaction that actually claimed the
          // session releases it: an auto compaction inside a running turn
          // leaves "running" for `loop_end` to clear. Failure releases it too
          // — a refused compaction leaves the session just as free as a
          // successful one, and the notice carries the reason.
          //
          // the same set() also closes the card this compaction
          // opened — the NEWEST still-running one, found from the end so an
          // earlier compaction's finished card is never rewritten. A tab that
          // never saw the start (reattached mid-compaction) has no card to
          // patch and gets a fresh one carrying the outcome alone: the trigger
          // is genuinely unknown there, so it stays absent rather than guessed.
          flushDeltas();
          set((state) => {
            const outcome = {
              status: (event.ok ? "done" : "failed") as "done" | "failed",
              preTokens: event.preTokens,
              durationMs: event.durationMs,
              ...(event.postTokens === undefined ? {} : { postTokens: event.postTokens }),
              ...(event.error === undefined ? {} : { error: event.error }),
              // UI audit v0.0.49 §C3: a structural no-op stays a no-op on the
              // row — plain wording, no error tint — instead of becoming a
              // refusal because the wire carries one `error` channel.
              ...(event.skipped === true ? { skipped: true as const } : {}),
              // GitHub #36: what the swap actually left behind. Additive and
              // independent of `ok` — a failed call still carries the prompt
              // it sent, and only a successful one carries a summary.
              ...(event.summary === undefined ? {} : { summary: event.summary }),
              ...(event.summaryItemId === undefined ? {} : { summaryItemId: event.summaryItemId }),
              ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
              ...(event.model === undefined ? {} : { model: event.model }),
              // The durable id this outcome was recorded under: it is what lets
              // a LATER snapshot/replay recognize the row as already rendered
              // (GitHub #36) instead of adding a second one for the same
              // compaction. Carried on the block itself, not only in `live`.
              ...(event.recordId === undefined ? {} : { recordId: event.recordId }),
            };
            const openAtRaw = findOpenCompaction(state.transcript);
            // GitHub #36 dedupe AND positioning: a compaction that reaches this
            // handler a SECOND time — a reconnect journal replay of the same
            // start/end pair — already has its durable row in the transcript,
            // restored at its original place by hydration (`recordId`, or the
            // legacy `summaryItemId` fallback). That row is PATCHED IN PLACE
            // with the live reading and the replayed "running" card the start
            // appended at the tail is dropped: the row never moves to the end
            // of the transcript, which is where the replay appended it.
            const restoredAt =
              event.recordId !== undefined || event.summaryItemId !== undefined
                ? state.transcript.findIndex(
                    (block) =>
                      block.kind === "compaction" &&
                      block.restored === true &&
                      ((event.recordId !== undefined && block.recordId === event.recordId) ||
                        (event.summaryItemId !== undefined && block.summaryItemId === event.summaryItemId)),
                  )
                : -1;
            const live = outcome;
            const notice = compactionEndNotice(event);
            if (restoredAt !== -1) {
              const transcript = state.transcript.map((block, index) =>
                index === restoredAt && block.kind === "compaction" ? { ...block, ...live } : block,
              );
              if (openAtRaw !== -1 && openAtRaw !== restoredAt) {
                transcript.splice(openAtRaw, 1);
              }
              return {
                ...(event.ok ? { contextUsage: null } : {}),
                transcript,
                ...(notice !== null ? { notice } : {}),
                ...(state.turn.status === "compacting"
                  ? { turn: { status: "idle" as const, turnId: null, requestId: null } }
                  : {}),
              };
            }
            return {
              ...(event.ok ? { contextUsage: null } : {}),
              transcript:
                openAtRaw === -1
                  ? [
                      ...state.transcript,
                      { kind: "compaction" as const, id: `compaction:${compactionSeq++}`, ...outcome },
                    ]
                  : state.transcript.map((block, index) =>
                      index === openAtRaw && block.kind === "compaction" ? { ...block, ...live } : block,
                    ),
              ...(notice !== null ? { notice } : {}),
              ...(state.turn.status === "compacting"
                ? { turn: { status: "idle" as const, turnId: null, requestId: null } }
                : {}),
            };
          });
          return;
        case "microcompact":
          set({
            notice: {
              kind: "microcompact",
              text: `Cleared ${event.clearedToolResults} old tool result(s) to free ~${event.savedTokens} tokens.`,
            },
          });
          return;
        case "context_usage":
          set({
            contextUsage: {
              estimatedTokens: event.estimatedTokens,
              budgetTokens: event.budgetTokens,
              source: event.source,
            },
          });
          return;

        // Mid-stream provider/model error: appended as a dedicated block so
        // the error detail (name/message) stays visible in the transcript —
        // the loop_end that follows (reason:"error") only closes the turn.
        // TODO(MVP.6): proper visual treatment; MessageList renders a minimal
        // line for now.
        //
        // W8: `event.retry` (additive-optional, W7b) rides through onto
        // the transcript block unchanged, feeding MessageList's "(failed after
        // N attempts)" suffix; `lastErrorRetry` records the CURRENT turn's most
        // recent error's retry metadata (overwritten by every error this
        // turn — only the last one before a `loop_end` matters), read by the
        // `loop_end` handler above to decide whether to arm the Try-again offer.
        case "error":
          {
            // review F2: an error ends every episode at once.
            set({ networkWaitEpisodes: { parent: 0, subagent: 0 }, waitingForNetwork: false });
            // The usage_limit notice is parsed host-side (sanitizeAgentEvent) and
            // rides the wire event, because the redacted `error.message` the
            // renderer now receives no longer carries the parseable z.ai text
            // (W7b-FIX #2).
            const quota = event.notice ?? null;
            appendBlock(
              quota
                ? { kind: "usage_limit", id: `usage-limit:${turnId}:${errorSeq}`, notice: quota }
                : {
                    kind: "error",
                    id: `error:${turnId}:${errorSeq}`,
                    error: event.error,
                    ...(event.retry !== undefined ? { retry: event.retry } : {}),
                  },
            );
            if (quota && event.error.code === "codex_usage_limit" && /\bTry again at\b/.test(event.error.message)) {
              appendBlock({ kind: "error", id: `error:${turnId}:${errorSeq}`, error: event.error });
            }
          }
          errorSeq += 1;
          set({ lastErrorRetry: event.retry ?? null });
          return;

        // ── Phase 3 subagent coarse-progress (design §3.3/§4.2, task 3.1.4):
        // additive AgentEvent variants riding the existing agent_event
        // envelope, keyed onto the Agent tool's own tool_call block by
        // toolCallId (patch helpers above no-op on a foreign/unmatched id). ──
        case "subagent_start":
          patchSubagentStart(
            event.toolCallId,
            event.agentType,
            event.description,
            event.model ?? null,
            event.engine ?? null,
            // An empty id is no id: the card must read "unknown", not blank.
            event.parentModel !== undefined && event.parentModel.length > 0 ? event.parentModel : undefined,
            event.claudeBackground,
          );
          return;
        case "subagent_progress":
          patchSubagentProgress(event.toolCallId, event.turns, event.toolCalls, event.lastTool ?? null, event.responseModel);
          return;
        case "subagent_end":
          patchSubagentEnd(
            event.toolCallId,
            event.status,
            event.turns,
            event.durationMs,
            event.toolCalls,
            event.activitySuppressed,
            event.responseModel,
            event.finalTurnFinishReason,
            event.model,
            event.engine,
            event.ceiling,
            event.claudeProvisional,
          );
          return;
        // Per-child-tool activity (slice P7.18/F16b, design §4 W2): additive
        // AgentEvent variant riding the same agent_event envelope, appended to
        // the matching Agent tool_call's `subagent.activity` ring
        // (patchSubagentActivity no-ops on a foreign/unseeded toolCallId).
        case "subagent_activity":
          patchSubagentActivity(event.toolCallId, event.toolName, event.summary);
          return;
        // Session-tier permission-wait flag (CUT-S2 §2.2/§2.5,
        // store case pulled into S2a per §10.1): additive AgentEvent variant
        // riding the same agent_event envelope; toggles
        // `SubagentSubStatus.waiting` under the same S1 guards as
        // progress/activity (unseeded/foreign toolCallId or settled `final`
        // ⇒ no-op). Only a session-tier child ever produces it.
        case "subagent_attention":
          patchSubagentAttention(event.toolCallId, event.waiting);
          return;
        // Stall report (slice 1 + live-presentation slice): the
        // detector REPORTS only — the store records the report verbatim on
        // the matching live card (`stalled` under the same
        // matching-toolCallId + existing-subagent + final === null guards as
        // `patchSubagentProgress`), never touching run status. Cleared by the
        // next progress/activity/end update (confirmed sign of life).
        case "subagent_stalled":
          patchSubagentStalled(event.toolCallId, event.silentMs, event.lastActivity, event.waitingForApproval);
          return;

        // ── Phase 3 workflow coarse-progress (design §2.3/§6, task 3.4.5):
        // additive AgentEvent variants riding the existing agent_event
        // envelope, keyed onto the Workflow tool's own tool_call block by
        // toolCallId (patch helpers above no-op on a foreign/unmatched id,
        // mirror of the subagent_* block above). ──
        case "workflow_start":
          patchWorkflowStart(event.toolCallId, event.workflow, event.totalSteps, event.steps);
          return;
        case "workflow_step_start":
          patchWorkflowStepStart(event.toolCallId, event.stepId, event.agentType);
          return;
        case "workflow_step_running":
          patchWorkflowStepRunning(event.toolCallId, event.stepId);
          return;
        case "workflow_step_progress":
          patchWorkflowStepProgress(
            event.toolCallId,
            event.stepId,
            event.turns,
            event.toolCalls,
            event.lastTool ?? null,
            event.usage,
          );
          return;
        case "workflow_step_activity":
          patchWorkflowStepActivity(event.toolCallId, event.stepId, event.toolName, event.summary);
          return;
        case "workflow_step_end":
          patchWorkflowStepEnd(
            event.toolCallId,
            event.stepId,
            event.status,
            event.turns,
            event.durationMs,
            event.usage,
            event.failure,
            event.unlaunched,
          );
          return;
        case "workflow_end":
          patchWorkflowEnd(event.toolCallId, event.status, event.completedSteps, event.totalSteps, event.durationMs);
          return;

        // ── Phase 4 slice 4.7 checkpoint coarse events (design slice-4.7-cut.md
        // §2.3): additive AgentEvent variants riding the existing agent_event

        // (host/index.ts builds the AgentLoop without checkpoints), so these are
        // dormant by construction; they can only reach the renderer once desktop
        // consumption lands (R3, after M-UI). No-op today keeps the transcript +
        // automation snapshots byte-identical, while satisfying exhaustiveness. ──
        case "checkpoint_created":
        case "checkpoint_failed":
          return;

        // Codex-fixes (cut §2(k).2): additive AgentEvent variant the
        // core loop never emits (dormant for every existing core session).
        // Today's only producer is the host's own drift check — the
        // server's effective posture on resume came back weaker than the
        // persisted preset claims — surfaced honestly via the existing
        // one-slot toast channel ("surface it, don't swallow it"; the
        // transcript/automation snapshot shape is untouched).
        // may additionally give warning/retry/info notices a dedicated
        // transcript line later — additive on top of this, not a
        // replacement.
        case "claude_turn_preview":
          set({ claudeTurnPreview: event.preview });
          return;
        case "engine_background_agents":
          set(state =>
            state.engineBackgroundAgents.count === event.count && state.engineBackgroundAgents.abandoned === event.abandoned && state.engineBackgroundAgents.settledAt === event.settledAt
              && sameWaitingAgents(state.engineBackgroundAgents.waiting, event.waiting)
              ? state
              : { engineBackgroundAgents: { count: event.count, abandoned: event.abandoned, ...(event.settledAt === undefined ? {} : { settledAt: event.settledAt }), ...(event.waiting === undefined ? {} : { waiting: sameWaitingAgents(state.engineBackgroundAgents.waiting, event.waiting) ? state.engineBackgroundAgents.waiting! : event.waiting }) } },
          );
          return;
        case "claude_background_task":
          set(state => {
            // A foreground-tracked call is not a background task: never listed (a later move to the background arrives unflagged).
            if (event.foreground === true) {
              if (!state.claudeBackgroundTasks.some(task => task.taskId === event.taskId)) return {};
              const remaining = state.claudeBackgroundTasks.filter(task => task.taskId !== event.taskId);
              return { claudeBackgroundTasks: remaining, runningBackgroundTasks: badgeTaskCount(state.engine?.id, remaining, state.backgroundTasks) };
            }
            const previous = state.claudeBackgroundTasks.find(task => task.taskId === event.taskId);
            const tasks = [...state.claudeBackgroundTasks.filter(task => task.taskId !== event.taskId), event];
            const { [event.toolCallId]: previousForCall, ...rest } = state.claudeTaskByToolCall;
            const byCall = { ...rest, [event.toolCallId]: event };
            const keys = Object.keys(byCall);
            for (const key of keys.slice(0, Math.max(0, keys.length - 100))) delete byCall[key];
            const claudeBackgroundTasks = [...tasks.filter(task => task.status === "running"), ...tasks.filter(task => task.status !== "running").slice(-5)];
            // When the connection ends, flag abandonment as the last running command drops out. A snapshot omission also has
            // an unknown outcome, but it establishes that the command ended and can raise the normal completion dot.
            const runningBackgroundTasks = badgeTaskCount(state.engine?.id, claudeBackgroundTasks, state.backgroundTasks);
            const abandoned = previous?.status === "running" && event.abandoned === true
              ? runningBackgroundTasks === 0 || state.engineBackgroundAgents.abandoned
              : previous?.status !== "running" && event.status === "running" ? false : state.engineBackgroundAgents.abandoned;
            const outcome = event.kind === "bash" ? decodeClaudeBashOutcome("Bash", event) : undefined;
            const matches = (block: TranscriptBlock): block is ToolCallBlock =>
              block.kind === "tool_call" && block.toolName === "Bash" && block.toolCallId === event.toolCallId;
            const clearOutcome = event.kind === "bash" && event.status === "running" &&
              (previousForCall === undefined || previousForCall.taskId !== event.taskId || previousForCall.startedAt !== event.startedAt);
            return {
              ...((outcome === undefined && !clearOutcome) || !state.transcript.some(block =>
                matches(block) && (outcome !== undefined || block.claudeBashOutcome !== undefined)) ? {} : {
                transcript: state.transcript.map(block =>
                  matches(block) ? { ...block, claudeBashOutcome: outcome } : block,
                ),
              }),
              claudeTaskByToolCall: byCall,
              claudeBackgroundTasks,
              runningBackgroundTasks,
              ...(abandoned !== state.engineBackgroundAgents.abandoned ? { engineBackgroundAgents: { ...state.engineBackgroundAgents, abandoned } } : {}),
            };
          });
          return;
        case "engine_notice":
          if (turnId === ENGINE_SWITCH_NOTICE_TURN_ID && boundaryId) {
            const id = `engine-boundary:${boundaryId}`;
            set(state => {
              if (state.transcript.some(block => block.id === id)) return {};
              const transcript = [...state.transcript];
              const anchor = boundaryAfter ? lastBlockIndexOfItem(transcript, boundaryAfter) : -1;
              const index = anchor < 0 ? transcript.length : anchor + 1;
              transcript.splice(index, 0, { kind: "engine_boundary", id, text: event.message });
              return { transcript };
            });
            return;
          }
          if (turnId === "claude-restart" && event.level === "info") {
            set(state => ({ transcript: state.transcript.map(block => block.kind === "error" ? { ...block, restartResolved: true } : block) }));
          }
          set({ notice: { kind: "engine_notice", text: event.message } });
          return;

        // codex-profiles cut §3.4/§5.3/§6 (W3 lane G): additive
        // AgentEvent variants the core loop never emits (dormant for every
        // existing core session, same test-hazard #3 discipline as
        // `engine_notice` above) — only the Codex host translator produces
        // them. `engine_quota` REPLACES the quota snapshot wholesale (the
        // sparse merge already happened host-side, `shared/codex-quota.ts`);
        // `engine_session_tokens` REPLACES `sessionTokens` via the dedicated
        // `sessionTokensFromEngineEvent` reducer, deliberately NOT
        // `accumulateSessionTokens` (see that function's own doc comment for
        // why summing an already-cumulative total would double-count).
        case "engine_quota":
          set({ quota: event.quota });
          return;
        // core-loop quota from HTTP response headers —
        // the SAME REPLACE semantics as `engine_quota` above (the slot serves
        // both engine brokers and core HTTP sessions; the Composer popover
        // renders whichever one last reported). Also projects the observation
        // onto the GLOBAL settings-store snapshot's matching connection
        // `lastQuota` (match by baseUrl prefix — a connection's baseUrl is the
        // endpoint root the port's baseUrl points at) so the connect card
        // updates live. An unknown base URL leaves connections untouched
        // (defensive).
        case "provider_quota": {
          set({ quota: providerQuotaToWire(event.quota) });
          const snapshot = useSettingsStore.getState().snapshot;
          const settings = snapshot?.settings;
          const primary = event.quota.primary;
          if (snapshot !== null && snapshot !== undefined && settings?.provider?.connections && primary !== undefined) {
            const connections = settings.provider.connections;
            // Attribute to THIS tab's connection (the quota belongs to its key,
            // not to every connection on the same host). Unpinned tab: only an
            // exact, unique baseUrl match — never a guess between siblings.
            const norm = (url: string): string => url.replace(/\/+$/, "");
            const pinnedId = get().pinnedConnection?.connectionId;
            const byUrl = connections.filter((c) => c.baseUrl !== undefined && norm(c.baseUrl) === norm(event.baseUrl));
            const targetId = pinnedId ?? (byUrl.length === 1 ? byUrl[0]!.id : undefined);
            if (targetId !== undefined && connections.some((c) => c.id === targetId)) {
              const observedAt = new Date().toISOString();
              const source = event.quota.primarySource ?? "";
              const next = connections.map((connection) =>
                connection.id === targetId
                  ? {
                      ...connection,
                      // Sparse merge only within the SAME header family: a new
                      // family must not inherit another family's reset time.
                      lastQuota: {
                        ...(connection.lastQuota?.source === source ? connection.lastQuota : {}),
                        ...primary,
                        observedAt,
                        source,
                      },
                    }
                  : connection,
              );
              useSettingsStore.setState({
                snapshot: { ...snapshot, settings: { ...settings, provider: { ...settings.provider, connections: next } } },
              });
            }
          }
          return;
        }
        case "engine_session_tokens":
          set({ sessionTokens: sessionTokensFromEngineEvent(event) });
          return;

        // review F2: model-round marker emitted by the Claude
        // engine's translator (one per assistant message). UI no-op: it is a
        // host-side LIVENESS/counting signal (child-session progress turns
        // and the approaching-turn-budget latch), never a transcript fact —
        // the round's own blocks (text/tool_call) render on their own.
        case "engine_model_round":
          return;

        // Session consumes this control-plane event before it reaches the UI;
        // keep a defensive no-op for structural completeness on a rogue wire.
        case "workspace_transition":
          return;

        // Preview-window console/pageerror forward (slice 96-D, night-track
        // wave-1 cut §2.4): additive AgentEvent variant the core loop never
        // emits (dormant for every existing core/foreign-engine session,
        // same test-hazard #3 discipline as `engine_notice` above) — only the
        // desktop host's preview control-plane bridge (host/index.ts) ever
        // constructs one. Appended as its own transcript block (like
        // `stream_retry`) rather than patched onto a tool_call: a preview
        // console line is not associated with any particular tool call, and
        // may arrive long after the BrowserOpen call that opened the window
        // has already settled.
        case "preview_console": {
          if (event.level === "log" && event.suppressed === undefined) return;
          const entry = { level: event.level === "log" ? "warn" as const : event.level, message: event.message, count: 1 };
          flushDeltas();
          set((state) => {
            const last = state.transcript.at(-1);
            if (last?.kind === "preview_console" && last.previewId === event.previewId) {
              const entries = [...last.entries];
              const previous = entries.at(-1);
              if (previous && previous.level === entry.level && previous.message === entry.message) {
                entries[entries.length - 1] = { ...previous, count: previous.count + 1 };
              } else entries.push(entry);
              let dropped = last.dropped ?? 0;
              if (entries.length > 200) dropped += entries.shift()!.count;
              return { transcript: [...state.transcript.slice(0, -1), { ...last, entries, dropped }] };
            }
            return { transcript: [...state.transcript, {
              kind: "preview_console" as const, id: `preview-console:${previewConsoleSeq++}`,
              previewId: event.previewId, level: event.level, message: event.message, entries: [entry],
            }] };
          });
          return;
        }

        // Degenerate-generation guard: the same "a guard acted,
        // the feed must say so" posture as ceiling_grant below — the model's
        // own output looped and this turn's stream was cut.
        case "degeneration":
          appendBlock({
            kind: "degeneration",
            id: `degeneration:${turnId}:${event.turn}`,
            channel: event.channel,
            period: event.period,
            repeats: event.repeats,
          });
          return;

        // a user frame force-delivered INTO the
        // running turn at the loop's legal seam. Rendered as an ordinary
        // user_text bubble (delivered-into-the-turn is visually DISTINCT from
 // the queue pill — surface requirement), and the oldest
        // matching UI-owned pendingSteer is retired: this event is the
        // delivery confirmation the optimistic bubble was waiting for. Reaching this case means the turn guard above already
        // matched the running turnId.
        case "user_injected": {
          // Cross-review F1 (2026-10-24): REPLAY DEDUPE. The loop's seam
          // stamps the durable user item with the SAME afterStep this event
          // carries (`event.step` = the ordinal of the step whose results
          // precede the frame), so on a reconnect-within-a-turn the fresh
          // session_history hydrates the frame as `${itemId}:0` and a
          // ring-replayed copy of THIS event would append a twin bubble.
          // Suppress the append iff that exact (turnId, event.step) frame is
          // durably covered — the same rule the covered/belowCut lists apply
          // to text/tool_call, keyed on the EVENT's own step (NOT the
          // envelope's: the envelope rides the FOLLOWING model step because
          // the host stamps `currentStep` from the just-yielded turn_start,
          // so an envelope-keyed check would miss the mid-step reconnect).
          // The pendingSteer retire below still runs on a suppressed copy —
          // a reconnected store restored its rows from the checkpoint
          // (cross-review F3) and this replayed delivery confirmation is
          // exactly what retires them; nothing renders twice because the
          // retire only filters rows.
          // Opus2 F2 (2026-10-24): step coverage is NOT the evidence —
          // `durableSteps` is registered by any user/assistant item, so an
          // assistant/tool pair at the injected step would suppress a LIVE
          // user_injected flushed at the seam after a mid-step reload (the
          // frame is not in the snapshot, nothing hydrated owns its
          // rendering, and the message would vanish until the next reload).
          // Suppress ONLY when the durable injected USER item itself is
          // present: the exact (turnId, step, text) identity, or the turn's
          // step-0 frame being entirely cut away (turn-cut — the snapshot's
          // ownership then extends to its injected frames by position).
          const injectedCovered =
            causalFoldEngaged &&
            (durableUserInjections.has(`${turnId}:${event.step}:${event.text}`) ||
              durableUserInjectionTurnCuts.has(`${turnId}:${event.step}`));
          const injectedBelowCut =
            causalFoldEngaged &&
            step !== undefined &&
            historyCutBoundary !== null &&
            (() => {
              const boundary = historyCutBoundary.get(turnId);
              if (boundary === undefined) {
                return handshakeCutTurnIds !== null ? handshakeCutTurnIds.has(turnId) : turnId !== handshakeLiveTurnId;
              }
              return event.step < boundary;
            })();
          // A structured agent-message card already renders this envelope; the
          // injected wrapper text must not stack a raw second copy beside it.
          if (!injectedCovered && !injectedBelowCut && !displayWrappers.has(event.text)) {
            appendBlock({
              kind: "user_text",
              id: `injected:${turnId}:${event.step}:${injectedSeq++}`,
              text: event.text,
              at: Date.now(),
            });
          }
          // 4110 rework: retire the oldest matching pendingSteer AND forget its
          // owner bookkeeping — a delivered steer must never be re-queued by
          // a later loop_end / steer_requeued for the same requestId.
          // Matched by owner AND text, never blindly `[0]`: a steer that did
          // not come from this composer (automation steerPrompt) has no
          // pending entry and must not retire someone else's bubble.
          set((state) => {
            const delivered = state.pendingSteers.find(
              (entry) => state.uiSteerPending.includes(entry.requestId) && entry.text === event.text,
            );
            if (delivered === undefined) return {};
            return {
              pendingSteers: state.pendingSteers.filter((entry) => entry !== delivered),
              uiSteerPending: state.uiSteerPending.filter((id) => id !== delivered.requestId),
            };
          });
          return;
        }

        // Turn-ceiling grant (cut-1): the ladder extended the turn
        // cap — must be visible in the feed, never silent. Minimal row: the
        // interactive continuation button is cut-2.
        case "ceiling_grant":
          appendBlock({
            kind: "ceiling_grant",
            id: `ceiling-grant:${turnId}:${event.round}`,
            round: event.round,
            granted: event.granted,
            totalGranted: event.totalGranted,
            remaining: event.remaining,
            ...(event.nextAction !== undefined ? { nextAction: event.nextAction } : {}),
          });
          return;

        // a refused ladder round is telemetry-only for now — the
        // paired loop_end already stops the feed, so no UI surface.
        case "ceiling_refused":
          return;

        // Stage 1: an ask-zone auto-decision is journaled (the
        // event is the source of truth; telemetry counts it). The muted
        // transcript line "Auto-allowed by classifier <id>" is deferred to the
        // follow-up card with the settings UI, so the transcript stays
        // byte-identical for now.
        case "permission_auto_decided":
        case "reasoning_replay_metadata":
          return;

        // The inline runner never forwards a subagent's recovery
        // `stream_retry`, so its wait episode is closed here (any outcome:
        // recovered, failed or cancelled). The parent's own episode is closed
        // by its recovery `stream_retry` — ignoring its `network_wait_end`
        // keeps one wait from being decremented by both events.
        case "network_wait_end": {
          if (event.waitSource === "subagent") {
            const current = get().networkWaitEpisodes;
            const episodes = { ...current, subagent: Math.max(0, current.subagent - 1) };
            set({
              networkWaitEpisodes: episodes,
              waitingForNetwork: episodes.parent + episodes.subagent > 0,
            });
          }
          return;
        }

        case "repl_call_start": {
          const { toolCallId, callId, toolName, input } = event;
          patchReplChild(toolCallId, { callId, toolName, input });
          return;
        }
        case "repl_call_end":
          if (event.callId === event.outcome.callId) patchReplChild(event.toolCallId, event.outcome);
          return;

        default: {
          const _exhaustive: never = event;
          void _exhaustive;
          return;
        }
      }
    }

    return {
      connection: "awaiting_port",
      // W10-FIX F2: pin is control-plane, set at port attach — OUTSIDE the session
      // slice so a host_ready respawn reset never drops it.
      pinnedConnection: null,
      childSurface: false,
      // provider-switch marker staging (see DesktopState docs).
      hostHistoryArrived: false,
      lastHistoryTail: null,
      pendingConnectionChanges: [],
      sessionId: null,
      workspace: null,
      model: null,
      mode: null,
      pendingReasoningEffort: null,
      reasoningEffort: "off",
      availableEffortLevels: undefined,
      imageInput: undefined,
      imageFallback: undefined,
      contextWindowAssumed: undefined,
      modelSettingsConnectionId: undefined,
      steering: null,
      ...initialSessionSlice(),
      lastFatal: null,
      hostFailure: null,
      // Prompt-queue slots (slice P7.14): outside initialSessionSlice so a
      // host respawn preserves user-typed prompts (see QueuedPrompt comment).
      promptQueue: [],
      dismissedFailedChildReports: [],
      orchestration: { available: false, posture: "off", protocol: null, pendingToggle: null, pendingSubmit: null, observedEnabled: null },
      orchestrationDeliveries: [],
      queueEditDraft: null,
      composerRolePicker: null,
      contextWindowDraft: null,
      restoredComposerDraft: null,
      composerImageGeneration: 0,
      completedComposerImages: [],
      pendingComposerImages: [],
      queuePaused: false,
      queuePauseReason: "cancelled",
      continueOffer: null,
      queueInFlight: null,
      // Cross-review F2: reload-recovery dedupe list — outside the session
      // slice so a respawn+replay never double-enqueues a refused steer.
      steerRequeueSeen: [],

      applyHostMessage(message: HostToUiMessage): void {
        switch (message.type) {
          case "todo_reminder_snapshot":
            set({ todoReminderState: message.state });
            return;
          case "claude_restart_state":
            // The CLI process has stopped. Its native agents cannot send a final event.
            set({ claudeRestartAvailable: message.available, ...(message.available ? { liveSubagents: new Set<string>(), waitingSubagents: new Set<string>(), liveClaudeAgents: new Map() } : {}) });
            return;
          case "host_ready":
            // A `host_ready` on a store that already has session state only

            // resume) — reset BEFORE applying the new connection fields so
            // the `session_history`/replay that follows on this same port
            // (guaranteed in-order on one MessagePort) hydrates a clean
            // slate instead of appending on top of the dead host's stale
            // live-rendered blocks. A no-op on a fresh store (page load: the
            // session slice is already empty).
            //
            // W8-FIX #3: an armed Try-again `retry` offer must survive a host
            // respawn (App.tsx:141-147, `setHostExited`'s own docstring) —
            // `performReset()` wipes the whole session slice, `retry` included,
            // so capture it here and restore it below. This does NOT apply to
            // `performReset`'s other caller (the public `reset()` for a
            // new-task/full reset, below): that path must still clear `retry`,
            // so the preservation lives here, not inside `performReset` itself.
            const armedRetry = get().retry;
            set((state) => state.connection === "ready" ? {} : holdInFlightUnknown(state));
            performReset();
            // the respawn reset discards the old transcript, so
            // the previous hydration boundary is void — markers arriving before
            // the NEW session_history stage instead of appending into a
            // transcript about to be replaced.
            set({ hostHistoryArrived: false, lastHistoryTail: null });
            // phase-1 defect 2 FIX: the causal/durable fold's engine
            // identity is derived HERE, at the handshake — `host_ready.engine`
            // is "present only for a non-core engine" (protocol.ts), so absent
            // ⇔ core ⇔ the fold engages; a native Codex/Claude host (block
            // present) NEVER engages it: its FIXED boot snapshot's
            // {turnId, step} stamps are inert hydration data, and its own
            // agent_events carry no step. Derived AFTER performReset (whose
            // clearFoldCheckpoint disengages) and BEFORE the
            // session_history/replay that follows on this same port; the
            // `engine` slot set below mirrors the same discriminator so
            // hydrateSessionHistory can re-derive it without its own copy.
            orchestrationRevision = message.orchestration?.revision ?? -1;
            causalFoldEngaged = message.engine === undefined;
            // Preserve unacknowledged wire identity before the ready transition
            // can wake the drainer. Reconnect never proves delivery failed.
            set((state) => {
              return {
                ...holdInFlightUnknown(state),
                // a respawn is a failure, not a turn limit — never
                // leave a stale "max_turns" reason on the new pause.
                ...(state.promptQueue.some(item => !item.retryOf) ? { queuePaused: true, queuePauseReason: "error" as const } : {}),
                ...(armedRetry !== null ? { retry: armedRetry } : {}),
              };
            });
            set({
              connection: "ready",
              engineSwitch: message.engineSwitch ?? null,
              ...(message.activeTurn ? { turn: { status: "running" as const, turnId: message.activeTurn.turnId, requestId: message.activeTurn.requestId, startedAt: message.activeTurn.startedAt ?? Date.now() } } : {}),
              orchestrateActive: message.orchestration?.enabled ?? false,
              orchestration: { available: message.orchestration?.available ?? false, reason: message.orchestration?.reason, posture: message.orchestration?.posture ?? (message.orchestration?.enabled ? "on" : "off"), protocol: message.orchestrationProtocol?.version === 1 ? message.orchestrationProtocol : null, pendingToggle: null, pendingSubmit: null, observedEnabled: null },
              contextUsage: message.contextUsage ?? null,
              // the tab's session id, lifted for marker persistence.
              sessionId: message.sessionId,
              workspace: message.workspace,
              mode: message.mode,
                      engine: message.engine ?? null,
              quota: message.engine?.quota ?? null,
              shell: message.shell ?? null,
              model: message.model,
              pendingReasoningEffort: null,
              reasoningEffort: message.reasoningEffort ?? "off",
              ...(message.effortAdjustment !== undefined ? { notice: { kind: "engine_notice" as const, text: `${message.model} reasoning effort adjusted to ${message.effortAdjustment.to}.` } } : {}),
              availableEffortLevels: message.availableEffortLevels,
              // W3: live per-model verdict off the same hello (W2
              // wire). Absent on the message -> undefined here -> no
              // model-level gating (today's behavior for a legacy host).
              imageInput: message.imageInput,
              // slice D: the recognizer verdict rides the same hello.
              // Absent -> undefined -> attachment gating falls back to
              // `imageInput` alone.
              imageFallback: message.imageFallback,
              contextWindowAssumed: message.contextWindowAssumed,
              modelSettingsConnectionId: message.modelSettingsConnectionId,
              // the engine's live steering verdict.
              // Absent (legacy host / engine without the seam) -> null -> the
              // composer's steer branch never engages, the queue stays.
              steering: message.steering ?? null,
            });
            return;
          case "mode_changed":
            set({ mode: message.mode });
            return;
          case "orchestration_state": {
            const current = get().orchestration;
            if (message.connectionId !== current.protocol?.connectionId || message.revision <= orchestrationRevision) return;
            orchestrationRevision = message.revision;
            if (current.pendingToggle || current.pendingSubmit) return;
            set({ orchestrateActive: message.enabled, orchestration: { ...current, available: message.available, posture: message.posture } });
            return;
          }
          case "orchestrate_changed":
            // §3.7: tab-scoped orchestrate flag from the host ack
            // (same pattern as mode). Part A: store sync only; the ModeMenu
            // row/dialog ride in part B (UI steps 8–11 are out of scope here).
            set((state) => (state.orchestration.posture === "quarantined" || (state.orchestration.posture === "transitioning" && !state.orchestration.pendingToggle && !state.orchestration.pendingSubmit)) ? {} : state.orchestration.pendingToggle || state.orchestration.pendingSubmit ? { orchestration: { ...state.orchestration, observedEnabled: message.enabled } } : ({ orchestrateActive: message.enabled, orchestration: { ...state.orchestration, posture: message.enabled ? "on" : "off" } }));
            return;
          case "orchestrate_result": {
            const current = get().orchestration;
            if (!current.pendingToggle || current.pendingToggle.requestId !== message.requestId || current.pendingToggle.connectionId !== message.connectionId) return;
            const enabled = message.outcome === "applied" && message.enabled !== undefined ? message.enabled : current.observedEnabled ?? get().orchestrateActive;
            const posture = message.outcome === "unknown" ? "quarantined" : enabled ? "on" : "off";
            set({ orchestration: { ...current, posture, pendingToggle: null, observedEnabled: null }, ...(message.outcome !== "unknown" ? { orchestrateActive: enabled } : {}) });
            return;
          }
          case "orchestrate_frame_diagnostic":
            return;
          case "user_message_unavailable":
            if (message.reason === "posture_unavailable") {
              const state = get();
              const delivery = state.orchestrationDeliveries.find(item => item.requestId === message.requestId && item.status === "pending");
              const inFlight = state.queueInFlight?.requestId === message.requestId ? state.queueInFlight.item : undefined;
              const steer = state.pendingSteers.find(item => item.requestId === message.requestId);
              const direct = pendingSentMessages.get(message.requestId) ?? steer?.sentMessage;
              const draft = inFlight ?? (delivery ? { id: message.requestId, text: delivery.text, images: delivery.images, ...(delivery.orchestrate ? { orchestrate: delivery.orchestrate } : {}), ...(delivery.initialPicks ? { initialPicks: delivery.initialPicks } : {}) } : direct ? { id: message.requestId, ...direct } : undefined);
              if (draft && !state.promptQueue.some(item => item.id === draft.id)) {
                set({ promptQueue: delivery?.origin === "system" ? state.promptQueue : [{ ...draft, requiresRestore: true }, ...state.promptQueue], queueInFlight: inFlight ? null : state.queueInFlight, ...(delivery?.origin === "system" ? {} : { queuePaused: true, queuePauseReason: "rejected" as const }), pendingSteers: state.pendingSteers.filter(item => item.requestId !== message.requestId), uiSteerPending: state.uiSteerPending.filter(id => id !== message.requestId), orchestrationDeliveries: state.orchestrationDeliveries.map(item => item.requestId === message.requestId && item.status === "pending" ? { ...deliveryRejected(item), ...(item.origin === "system" ? { retryAfterPosture: true as const } : {}) } : item), orchestration: state.orchestration.pendingSubmit === message.requestId ? { ...state.orchestration, pendingSubmit: null } : state.orchestration, transcript: state.transcript.filter(block => block.kind !== "user_text" || block.id !== message.requestId), notice: { kind: "turn_rejected", text: "Session policy is changing. Restore the draft before sending again." } });
                pendingSentMessages.delete(message.requestId);
              }
              return;
            }
            set((state) => state.orchestration.pendingSubmit !== message.requestId || !state.orchestrationDeliveries.some(item => item.requestId === message.requestId && item.status === "pending") ? {} : {
              orchestrationDeliveries: state.orchestrationDeliveries.map(item => item.requestId === message.requestId ? deliveryUnknown(item) : item),
              orchestration: { ...state.orchestration, pendingSubmit: null, posture: "quarantined", observedEnabled: null },
            });
            return;
          case "user_message_invalid":
            // A malformed duplicate can reuse an active requestId; it is not
            // evidence that any earlier turn with that ID was rejected.
            return;
          case "reasoning_effort_pending":
            set({ pendingReasoningEffort: message.effort });
            return;
          case "reasoning_effort_changed":
            set({
              effortSelectionAck: {kind: "effort", model: get().model, effort: message.effort, requestId: message.requestId},
              reasoningEffort: message.effort,
              ...(message.availableEffortLevels !== undefined ? { availableEffortLevels: message.availableEffortLevels } : {}),
            });
            return;
          case "model_changed":
            // Slice P7.15 (F14, design §2.3): the host acknowledged a set_model
            // switch — update the three derived pill fields at once. ZERO new
            // store slots: `model` already exists (host_ready set it), effort +
            // levels reuse the reasoning_effort_changed slots. `reasoningEffort`
            // is the effort re-resolved for the new model ("off" on a
            // non-reasoning model); `availableEffortLevels` is undefined for a
            // non-reasoning model, which hides the effort segment of the pill
            // (same predicate the effort selector already uses).
            //
            // Codex-fixes: host/session.ts's set_model handler routes a
            // session with `engineSettings` wired (Codex) ENTIRELY through
            // `onEngineSettingsChange` (-> engine_settings_changed below) and
            // never falls through to this legacy switchModel path — this
            // message is core-only in practice. No engine-projection handling
            // needed here.
            set({
              contextUsage: message.contextUsage ?? null,
              modelSelectionAck: {kind: "model", model: message.model, effort: message.selectedReasoningEffort ?? message.reasoningEffort, requestId: message.requestId, effortRequestId: message.effortRequestId},
              model: message.model,
              reasoningEffort: message.reasoningEffort,
              availableEffortLevels: message.availableEffortLevels,
              ...(message.effortAdjustment !== undefined ? { notice: { kind: "engine_notice" as const, text: `${message.model} reasoning effort adjusted to ${message.effortAdjustment.to}.` } } : {}),
              // W3: re-gate upfront on a mid-session model switch —
              // vision -> non-vision flips this to false in the SAME push
              // that already updates `model` (W2 re-reads the verdict after
              // switchModel advances the closure). Absent -> undefined -> no
              // gating, matching host_ready's fallback above.
              imageInput: message.imageInput,
              // slice D: a model switch re-reads the recognizer verdict
              // too — the fallback is what keeps attachments legal when the new
              // model is blind.
              imageFallback: message.imageFallback,
              contextWindowAssumed: message.contextWindowAssumed,
            });
            return;
          case "mode_change_rejected":
            set({ notice: { kind: "mode_change_rejected", text: message.reason } });
            return;
          case "compact_rejected":
            // GitHub #14: the host refused a manual compaction after the
            // renderer had already checked idle (a busy race). Outside the
            // turn-scoped agent_event guard by construction — this is a
            // top-level reply, so it must surface even with no active turn.
            set({ notice: { kind: "slash_command_rejected", text: message.reason } });
            return;
          case "worktree_notice":
            set({ notice: { kind: "worktree_notice", text: message.message } });
            return;
          case "turn_started": {
            pendingSentMessages.delete(message.requestId);
            const knownDelivery = get().orchestrationDeliveries.find(item => item.requestId === message.requestId);
            const activeTurn = get().turn;
            // Null requestId does not prove that an incoming request owns a
            // legacy running turn, even when its turnId happens to match.
            const busyForAnotherRequest = isSessionBusy(activeTurn.status) &&
              (activeTurn.status !== "running" || activeTurn.turnId !== message.turnId || activeTurn.requestId !== message.requestId);
            // Any known request starting over a different active turn or
            // manual compaction is contradictory. Preserve the active owner
            // and the delivery payload; no automatic retry is safe here.
            if (knownDelivery && busyForAnotherRequest) {
              set((state) => {
                const deliveries = state.orchestrationDeliveries.map(item => {
                  if (item.requestId !== message.requestId) return item;
                  if (item.terminalReason || item.status === "finished" || item.status === "conflict") return deliveryStarted(item, message.turnId);
                  return { ...item, status: "conflict" as const, turnId: item.turnId ?? message.turnId, reviewed: false, dismissed: undefined, preservePayload: true as const };
                });
                return {
                  ...reconcileQueuedRetries(state.promptQueue, deliveries),
                  ...(state.queueInFlight?.requestId === message.requestId ? { queueInFlight: null } : {}),
                  pendingSteers: state.pendingSteers.filter(entry => entry.requestId !== message.requestId),
                  uiSteerPending: state.uiSteerPending.filter(id => id !== message.requestId),
                };
              });
              return;
            }
            // A replay (or a contradictory second start for a finished request)
            // must update correlation without reviving an already ended turn.
            // Keep this fence across host_ready resets via the delivery ledger.
            if (knownDelivery?.terminalReason || loopEndEmitted.has(`loop_end:${message.turnId}`) ||
              (knownDelivery?.turnId && (knownDelivery.status === "conflict" || knownDelivery.turnId !== message.turnId))) {
              set((state) => reconcileQueuedRetries(state.promptQueue, startedDeliveries(state, message.requestId, message.turnId)));
              return;
            }
            if (presentationReplayActive && presentationReplayTurns?.has(message.turnId)) {
              set((state) => reconcileQueuedRetries(state.promptQueue,startedDeliveries(state,message.requestId,message.turnId)));
              return;
            }
            // fallback: a turn starting means post-switch content
            // is about to land — if the hydration boundary never arrived (no
            // session_history at all), flush staged markers NOW so they
            // precede the new content rather than trailing it forever.
            if (!get().hostHistoryArrived) {
              flushStagedConnectionChanges();
            }
            // Slice P7.14: a queued item whose drain this turn_started
            // acknowledges is officially accepted — clear the in-flight slot so
            // the drainer can dispatch the next item on the following turn-end.
            //
            // Codex-fixes: does NOT fold `pendingEngineChange` here.
            // `turn_started` only announces that a turn began client-side; the
            // host's own `engine_settings_changed{state:"applied"}` (below) is
            // the authoritative "the override actually rode an accepted
            // turn/start" signal (host/session.ts's `onSettingsApplied` fires
            // from inside the RPC, which can land after this event) — folding
            // here would show "active" slightly before the host itself can
            // honestly claim that.
            const inFlight = get().queueInFlight;
            // The host's own clock when it sends one: a turn_started re-asserted
            // on reconnect would otherwise restart the footer's duration at ~0.
            if (!turnStartedAt.has(message.turnId)) {
              turnStartedAt.set(message.turnId, message.startedAt ?? Date.now());
            }
            set({
              ...reconcileQueuedRetries(get().promptQueue,startedDeliveries(get(),message.requestId,message.turnId)),
              ...(get().orchestration.pendingSubmit === message.requestId ? { orchestrateActive: true, orchestration: { ...get().orchestration, posture: "on" as const, pendingSubmit: null, observedEnabled: null } } : {}),
              turn: { status: "running", turnId: message.turnId, requestId: message.requestId, startedAt: turnStartedAt.get(message.turnId) },
              latestTurnId: message.turnId,
              // W8: a new turn starting — whether via the Try-again
              // click (already one-shot consumed by then) or any other
              // send — retires the previous turn's retry bookkeeping so a
              // stale offer never reappears on a later loop_end.
              lastErrorRetry: null,
              retry: null,
              // a new turn (any send) consumes the one-shot
              // Continue offer so a stale button never reappears.
              continueOffer: null,
              ...(inFlight?.requestId === message.requestId ? { queueInFlight: null } : {}),
            });
            // a steer sent while a turn was running delivers at the
            // NEXT turn's start — append its user_text here (after everything
            // the previous turn produced; appendBlock flushes buffered deltas
            // first), retire ONLY the matching pending entry, and restore its
            // original sent content as lastSentMessage. Unrelated/repeated
            // starts match nothing and leave other entries pending.
            const steer = get().pendingSteers.find((entry) => entry.requestId === message.requestId);
            if (steer !== undefined && get().engine?.id !== "claude") {
              // Identity, not text: an echo that already rendered this request
              // (history hydration, a replayed acknowledgement, or the host's
              // `pending_prompt` bubble for THIS turn, which precedes
              // turn_started for a host-queued steer) is reconciled with the
              // pending row instead of adding a second bubble.
              const pendingBubbleId = `pending:${message.turnId}`;
              const hydrated = causalFoldEngaged && durableSteps.has(`${message.turnId}:0`);
              if (!hydrated && !get().transcript.some((block) => block.kind === "user_text" && (block.id === steer.requestId || block.id === pendingBubbleId))) {
                appendBlock({ kind: "user_text", id: steer.requestId, text: steer.text, ...(steer.images?.length ? { images: steer.images } : {}), at: Date.now() });
              }
              set((state) => ({
                pendingSteers: state.pendingSteers.filter((entry) => entry.requestId !== steer.requestId),
                uiSteerPending: state.uiSteerPending.filter((id) => id !== steer.requestId),
                lastSentMessage: steer.sentMessage,
              }));
            }
            return;
          }
          case "user_message_accepted": {
            if (get().engine?.id !== "claude") return;
            const pending = get().pendingSteers.find(entry => entry.requestId === message.requestId);
            if (!pending) return;
            if (!get().transcript.some(block => block.id === pending.requestId)) {
              appendBlock({ kind: "user_text", id: pending.requestId, text: pending.text, ...(pending.images?.length ? { images: pending.images } : {}), at: Date.now() });
            }
            set(state => ({
              pendingSteers: state.pendingSteers.filter(entry => entry.requestId !== pending.requestId),
              lastSentMessage: pending.sentMessage,
            }));
            return;
          }
          case "runtime_input_recovery": {
            const state = get();
            const id = `runtime-recovery:${message.turnId}`;
            set({
              ...(message.status === "pending" && !state.promptQueue.some(item => item.id === id || item.runtimeRecoveryTurnId === message.turnId) ? {
                promptQueue:[...state.promptQueue,{id,text:message.text,images:[],requiresRestore:true,runtimeRecoveryTurnId:message.turnId}],
                queuePaused:true,queuePauseReason:"cancelled" as const,
              } : {}),
              notice:{kind:"turn_rejected",text:message.status === "pending"
                ? "Message was not accepted. Restore the draft to send again, or delete it."
                : `Delivery is unconfirmed for: ${message.text.slice(0,500)}. Reconnect to check native history before resending this message.`},
            });
            return;
          }
          case "turn_rejected": {
            // For untracked requests, a stale busy response must not restore
            // an already started queue item or Claude's pending native echo.
            // Tracked deliveries must still reconcile contradictory outcomes.
            if (message.reason === "busy" && get().turn.status === "running" && get().turn.requestId === message.requestId && !get().orchestrationDeliveries.some(item => item.requestId === message.requestId)) return;
            // Slice P7.14: if the host rejected the very drain we just sent (the
            // race in §0/§2.3 — busy/unsupported_images), return the item to the
            // HEAD of the queue and pause so it isn't re-sent silently. The
            // existing notice explains the pause.
            const { queueInFlight, promptQueue } = get();
            const direct = pendingSentMessages.get(message.requestId) ?? get().pendingSteers.find(item => item.requestId === message.requestId && item.pendingEcho)?.sentMessage;
            const delivery = get().orchestrationDeliveries.find(item => item.requestId === message.requestId);
            const atomicRejected = delivery?.orchestrate === "enable" && delivery.status === "pending" && get().orchestration.pendingSubmit === message.requestId;
            const rejectedSteer = get().pendingSteers.find(item => item.requestId === message.requestId);
            const rejectedSystem = queueInFlight?.requestId === message.requestId && queueInFlight.item.origin === "system" ? queueInFlight.item : undefined;
            const restoreDirect = delivery === undefined && (!rejectedSteer || rejectedSteer.pendingEcho) && queueInFlight?.requestId !== message.requestId && direct !== undefined && !promptQueue.some(item => item.id === message.requestId)
              ? { promptQueue: [{ id: message.requestId, ...direct }, ...promptQueue], queuePaused: true, queuePauseReason: "rejected" as const }
              : null;
            const restore =
              queueInFlight && queueInFlight.requestId === message.requestId && !rejectedSystem && !delivery
                ? {
                    promptQueue: [queueInFlight.item, ...promptQueue],
                    queuePaused: true,
                    queuePauseReason: "rejected" as const,
                    queueInFlight: null,
                  }
                : null;
            const updatedDeliveries = delivery ? get().orchestrationDeliveries.map(item => item.requestId === message.requestId ? deliveryRejected(item) : item) : rejectedSystem ? [...get().orchestrationDeliveries,{requestId:message.requestId,text:rejectedSystem.text,images:rejectedSystem.images,origin:"system" as const,...(rejectedSystem.originId ? {originId:rejectedSystem.originId} : {}),status:"rejected" as const,restored:false,reviewed:false}] : rejectedSteer && !rejectedSteer.pendingEcho ? [...get().orchestrationDeliveries,{requestId:message.requestId,text:rejectedSteer.sentMessage.text,images:rejectedSteer.sentMessage.images.map(image => ({...image,attachment:{...image.attachment}})),status:"rejected" as const,restored:false,reviewed:false}] : get().orchestrationDeliveries;
            const enabledAfterRejection = get().orchestration.observedEnabled ?? get().orchestrateActive;
            const queueAfterRejection = (restore ?? restoreDirect)?.promptQueue ?? promptQueue;
            const reconciled = reconcileQueuedRetries(queueAfterRejection, updatedDeliveries);
            set({
              ...(atomicRejected ? { orchestrateActive: enabledAfterRejection, orchestration: { ...get().orchestration, posture: enabledAfterRejection ? "on" as const : "off" as const, pendingSubmit: null, observedEnabled: null }, queuePaused: true, queuePauseReason: "rejected" as const } : {}),
              ...((rejectedSystem || (delivery && queueInFlight?.requestId === message.requestId)) ? {queueInFlight:null} : {}),
              notice: {
                kind: "turn_rejected",
                text:
                  message.queuePauseReason && (restore || restoreDirect)
                    ? `Message returned to the queue: ${message.queuePauseReason === "max_turns"
                      ? "the turn hit the turn limit"
                      : message.queuePauseReason === "cancelled"
                        ? "the turn was cancelled"
                        : "the turn failed"}.`
                    : message.reason === "input_not_sent"
                    ? "Message was not sent. Restore the saved message before sending again."
                    : message.reason === "busy"
                    ? "Message rejected: the agent is still running the current turn."
                    : message.reason === "unsupported_images"
                      ? "Message rejected: the current model does not accept image attachments."
                    : "Message rejected: the host is not ready yet.",
              },
              ...(restore ?? restoreDirect ?? {}),
              ...((restore || restoreDirect) ? { continueOffer: null } : {}),
              ...((restore || restoreDirect || rejectedSystem) ? {
                transcript: get().transcript.filter(block => block.kind !== "user_text" || block.id !== message.requestId),
              } : {}),
              ...(message.queuePauseReason && (restore || restoreDirect) ? { queuePauseReason: message.queuePauseReason } : {}),
              ...reconciled,
              ...(message.reason === "input_not_sent" ? {
                queuePaused: true, queuePauseReason: "rejected" as const,
                promptQueue: reconciled.promptQueue.map(item => (item.id === message.requestId || item.id === queueInFlight?.item.id) ? { ...item, requiresRestore: true, ...(message.runtimeRecoveryTurnId ? { runtimeRecoveryTurnId: message.runtimeRecoveryTurnId } : {}) } : item),
              } : {}),
              // a rejected steer never becomes transcript text —
              // drop the matching pending entry, keep unrelated ones.
              ...(get().pendingSteers.some((entry) => entry.requestId === message.requestId)
                ? { pendingSteers: get().pendingSteers.filter((entry) => entry.requestId !== message.requestId), uiSteerPending: get().uiSteerPending.filter(id => id !== message.requestId) }
                : {}),
            });
            pendingSentMessages.delete(message.requestId);
            return;
          }
          case "steer_requeued": {
            // An unconfirmed steer held after disconnect must never be
            // automatically re-enqueued by a replay from either incarnation.
            if (get().orchestrationDeliveries.some(item => item.requestId === message.requestId && item.status !== "pending")) return;
            // rework (Opus defect 1): the host could not deliver
            // this UI steer into the running turn (idle/pre-loop, Stop raced,
            // ceiling/deadline, superseded, shutting down). NEVER dropped: the
            // pending bubble becomes a prompt-queue item — the existing
            // drainer sends it as the next turn. An unknown requestId with no
            // text (already delivered/re-queued, or a legacy host) is a no-op.
            //
            // Cross-review F2 (2026-10-24): `text` makes the message
            // SELF-SUFFICIENT — a renderer that reloaded between send and
            // refusal lost its pendingSteers entry (performReset), so the
            // requestId alone identifies nothing; the text (carried by the
            // replayed ring message) is recovered straight into the queue.
            // `steerRequeueSeen` (OUTSIDE the session slice, like promptQueue)
            // keeps the recovery idempotent across the reconnect cascade's
            // replayed duplicate — one enqueue per refused steer.
            //
            // Cross-review F4 (2026-10-24): the queue item lands at the TAIL,
            // matching the loop_end re-queue site's ordering — FIFO by send
            // time across BOTH sites, so a steer refused late never jumps an
            // ordinary prompt typed (and queued) before it.
            const pending = get().pendingSteers.find((entry) => entry.requestId === message.requestId);
            if (message.hostQueued === true) {
              // The child host moved this text into its own steer queue and
              // runs it as the next turn under this very id. The renderer only
              // keeps the pending row (until that turn starts) and gives up
              // ownership: neither loop_end nor the prompt-queue drainer may
              // send it again, and a loop_end that already re-queued it
              // (the refusal can trail the loop end) hands the item back.
              const text = pending?.text ?? message.text;
              if (typeof text !== "string" || text.length === 0) return;
              if (get().steerRequeueSeen.includes(message.requestId) && pending === undefined && !get().promptQueue.some((item) => item.id === message.requestId)) return;
              set((state) => {
                const queued = state.promptQueue.find((item) => item.id === message.requestId);
                const held = queued !== undefined && state.queueInFlight?.requestId !== message.requestId;
                const row = pending ?? (queued !== undefined && held
                  ? { requestId: message.requestId, text: queued.text, sentMessage: { text: queued.text, images: queued.images } }
                  : { requestId: message.requestId, text, sentMessage: { text, images: [] as QueuedPromptImage[] } });
                return {
                  pendingSteers: pending !== undefined ? state.pendingSteers : [...state.pendingSteers, row],
                  uiSteerPending: state.uiSteerPending.filter((id) => id !== message.requestId),
                  promptQueue: held ? state.promptQueue.filter((item) => item.id !== message.requestId) : state.promptQueue,
                  steerRequeueSeen: state.steerRequeueSeen.includes(message.requestId) ? state.steerRequeueSeen : [...state.steerRequeueSeen, message.requestId],
                  notice: { kind: "steer_requeued", text: "Steer will run as the next turn." },
                };
              });
              return;
            }
            if (pending !== undefined) {
              get().requeuePendingSteer(message.requestId);
              set((state) => ({ notice: { kind: "steer_requeued", text: steerRefusedNotice(state.childSurface) } }));
              return;
            }
            if (typeof message.text === "string" && message.text.length > 0 && !get().steerRequeueSeen.includes(message.requestId)) {
              // Reload recovery: this store has no pending entry (performReset
              // wiped it), but the host ONLY emits steer_requeued for a
              // steer_message it could not deliver — the text is owed a
              // next-turn send through the ordinary drainer.
              set((state) => ({
                promptQueue: [...state.promptQueue, { id: message.requestId, text: message.text as string, images: [], ...(state.childSurface ? { requiresRestore: true } : {}) }],
                ...(state.childSurface ? { queuePaused: true, queuePauseReason: "rejected" as const } : {}),
                steerRequeueSeen: [...state.steerRequeueSeen, message.requestId],
                notice: { kind: "steer_requeued", text: steerRefusedNotice(state.childSurface) },
              }));
            }
            return;
          }
          case "agent_message_display": {
            // Main sends a replacement snapshot; stable block ids preserve disclosure state.
            displayMessages = new Set(message.cards.map(card => card.envelope.messageId));
            displayWrappers = new Set(message.cards.map(card => agentMessageText(card.envelope)));
            displayCards = [...new Map(message.cards.map(card => [card.envelope.messageId, card])).values()].slice(-200);
            const ids = new Set(displayCards.map(card => card.envelope.messageId));
            set(state => ({ transcript: projectDisplayCards(state.transcript.filter(block =>
              block.kind !== "user_text" || !block.agentMessageCard || ids.has(block.agentMessageCard.envelope.messageId))) }));
            return;
          }
          case "agent_message": {
            const d = message.delivery;
            if (displayMessages.has(d.envelope.messageId)) return;
            const id = `agent-message:${d.envelope.messageId}`;
            // GitHub #19: keep the delivery state/detail as STRUCTURED fields
            // alongside the legacy prose suffix. A rerendered (or reloaded)
            // transcript then shows the state and a payload preview without
            // parsing, while every existing consumer of `text` still works.
            const block: TranscriptBlock = { kind: "user_text", id, origin: "system", agentMessage: true, agentMessagePayload: d.envelope.payload, agentMessageState: d.state, ...(d.detail !== undefined ? { agentMessageDetail: d.detail } : {}), text: `${agentMessageText(d.envelope)}\nDelivery: ${d.state}${d.detail ? ` — ${d.detail}` : ""}` };
            set((state) => {
              const existing = state.transcript.findIndex((b) => b.id === id || (b.kind === "user_text" && b.text === agentMessageText(d.envelope)));
              if (existing < 0) return { transcript: [...state.transcript, block] };
              return { transcript: state.transcript.map((b, i) => i === existing ? block : b).filter((b, i) => i === existing || (b.id !== id && !(b.kind === "user_text" && b.text === agentMessageText(d.envelope)))) };
            });
            return;
          }
          case "agent_event":
            if (presentationReplayActive && presentationReplayTurns?.has(message.turnId) && !["context_usage", "engine_quota", "provider_quota", "engine_session_tokens", "todo_reminder_state"].includes(message.event.type)) return;
            onAgentEvent(message.turnId, message.event, message.step, message.attempt, message.at, message.boundaryId, message.boundaryAfter);
            return;
          case "pending_prompt": {
            // the host's authoritative in-flight prompt push. A
            // non-empty payload renders a REAL user_text transcript bubble
            // (id `pending:{turnId}`) IFF no durable user item (turnId,
            // step 0) is registered — a reconnecting renderer has no
            // Composer echo, so without this block the in-flight prompt
            // would be invisible. Once the frame is durable the hydrated
            // user_text block owns the rendering and the bubble is retired.
            // An empty payload (turn terminal/cancel/shutdown/rewind)
            // retires the FIELD but leaves the bubble BLOCK in the
            // transcript — until a fresh session_history supersedes it, the
            // bubble is the ONLY rendered record of that prompt (removing
            // it at teardown would erase the user's message from view).
            // Core-only by construction (foreign hosts never send a
            // non-empty one).
            if (message.turnId === undefined || message.text === undefined) {
              // outcome semantics (see the protocol type's doc):
              // "cancelled" retires the bubble block too — the prompt never
              // became durable (cancel mid-hook/shutdown/rewind) and must
              // not stay on screen; "settled" and the bare per-connect push
              // keep it as the turn's rendered record. The push carries the
              // turnId only on "settled"; a bare per-connect push is keyed
              // to the CURRENT field, never to a stale one.
              if (message.outcome === "cancelled") {
                removePendingBubble(message.turnId ?? null);
              }
              if (get().pendingPrompt !== null) {
                set({ pendingPrompt: null });
              }
              return;
            }
            if (causalFoldEngaged && durableSteps.has(`${message.turnId}:0`)) {
              removePendingBubble(message.turnId);
              if (get().pendingPrompt !== null) {
                set({ pendingPrompt: null });
              }
              return;
            }
            removePendingBubble(null); // a new turn's push replaces the old turn's bubble
            set({
              pendingPrompt: {
                turnId: message.turnId,
                requestId: message.requestId ?? "",
                text: message.text,
                ...(message.images?.length ? { images: message.images } : {}),
              },
            });
            // Live-connection dedupe: the Composer/tab-registry send path
            // already echoed this prompt as a user_text block with id ===
            // requestId — never stack a second bubble on top of it. A
            // reconnected store has no such echo, so there the bubble is the
            // prompt's only rendered form.
            const echoed = get().transcript.some((block) => block.id === `pending:${message.turnId}` || (message.requestId !== undefined && block.id === message.requestId));
            if (!echoed) {
              appendBlock({
                kind: "user_text",
                id: `pending:${message.turnId}`,
                text: message.text,
                ...(message.images?.length ? { images: message.images } : {}),
                at: Date.now(),
              });
            }
            return;
          }
          case "approval_state":
            // A count-only update (no `expired`) keeps the ask it was reporting on while the latch stays armed.
            set((state) => ({
              permission: message.pending,
              unattended: message.unattended,
              expiredApproval: message.unattended ? (message.expired ?? state.expiredApproval) : null,
              deniedWhileUnattended: message.deniedWhileUnattended ?? 0,
              ...(message.retry !== undefined ? { approvalRetry: message.retry } : {}),
            }));
            return;
          case "permission_request":
            set({
              permission: {
                requestId: message.requestId,
                ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
                deadline: message.deadline,
                toolName: message.toolName,
                input: message.input,
                mode: message.mode,
                metadata: message.metadata,
                orchestrate: message.orchestrate,
                workspaceWriteInside: message.workspaceWriteInside,
              },
            });
            return;
          case "session_checkpoint":
            // acceptance defect 2: capture the host-authoritative
            // live turn id FIRST — the cut-replay guard below reads it.
            handshakeLiveTurnId = message.liveTurnId ?? null;
            if (message.latestTurnId !== undefined || message.liveTurnId !== undefined) {
              set({ latestTurnId: message.latestTurnId ?? message.liveTurnId ?? null });
            }
            // acceptance defect 1: the positive cut-entirely list —
            // absent ONLY on an untruncated history / legacy host (null =
            // legacy strict rule; see the below-cut guard). A shipped EMPTY
            // list is authoritative: the truncated snapshot cut WITHIN its
            // turns (no whole turnId vanished), so NO absent-boundary
            // turnId is a cut one — every unknown id is NEW and renders.
            // `Array.isArray` keeps a malformed non-array from arming the
            // set-based path with garbage.
            handshakeCutTurnIds =
              message.cutTurnIds !== undefined && Array.isArray(message.cutTurnIds)
                ? new Set(message.cutTurnIds)
                : null;
            // control/accounting checkpoint (host->renderer,
            // sendDirect per ui_ready, core-only): REPLACES this store's
            // slots with the host's emission-time wire state so a reconnect
            // after a replay-ring overflow recovers exactly what the ring
            // evicted (finish totals / context_usage / the parked ask).
            // Replace, never add: the totals were accumulated host-side from
            // the SAME finishes a prior connection's store already counted
            // (double-apply is impossible), and a fresh store starts from
            // the true value. Absent fields change nothing (older host /
            // nothing captured yet); an absent permission field NEVER
            // touches the slot (a settled ask cannot resurrect — only
            // permission_settled or a newer ask may move it).
            // acceptance defect 1: `streams` re-opens the host's
            // currently-OPEN partial streams (bounded) on THIS store — each
            // entry mints a fresh transcript block carrying the FULL partial
            // body and registers the same `${turnId}:${step}:${streamId}`
            // scope in openStreamBlocks, so (a) the partial text renders
            // immediately and (b) LIVE deltas of the same stream that arrive
            // after the checkpoint append onto it. This runs BEFORE
            // outbound.replay() on the wire (same ui_ready cascade), so any
            // ring-replayed text_start/text_delta pair for the SAME scope
            // finds the entry already present: replayed text_start is
            // idempotent (a new block would only stack an empty twin, and
            // the delta then appends ALREADY-SEEN text to the partial —
            // guarded below by the replay-prefix rule). A ring delta can
            // never PRECEDE its own start (host emits through one for-await,
            // the ring is FIFO), so no open stream can be missed here.
            if (message.currentAttempt && message.liveTurnId) {
              const key = `${message.liveTurnId}:${message.currentAttempt.step}`;
              currentAttempts.set(key, message.currentAttempt.attempt);
              checkpointAttempts.set(key, message.currentAttempt.attempt);
            }
            for (const stream of message.streams ?? []) {
              const scope = streamScope(
                get().turn.turnId ?? "",
                stream.step,
                stream.streamId,
              );
              if (openStreamBlocks.has(scope)) {
                continue; // replay/idempotence: the block is already open.
              }
              const blockId =
                stream.kind === "text"
                  ? `text:${blockSeq++}:${stream.streamId}`
                  : `reason:${blockSeq++}:${stream.streamId}`;
              openStreamBlocks.set(scope, blockId);
              // acceptance defect 1: register the host-computed
              // replay budget (the exact chars of this stream the ring still
              // holds) so the replayed suffix is consumed, not re-appended
              // (see applyStreamDelta).
              checkpointStreams.set(blockId, stream.replayChars);
              if (stream.kind === "reasoning") reasoningOwners.set(blockId, { key: `${get().turn.turnId ?? ""}:${stream.step}`, attempt: stream.attempt });
              appendBlock(
                stream.kind === "text"
                  ? { kind: "assistant_text", id: blockId, text: stream.text }
                  : { kind: "reasoning", id: blockId, text: stream.text, collapsed: false },
              );
            }
            if (message.sessionTokens !== undefined) {
              // checkpoint: install the host's cumulative totals
              // (REPLACE, never add) and register the exact finish keys it
              // already includes — every finish that replays from this
              // connect's ring is a countedSteps member and adds NOTHING
              // (double-count guard, exact-key precision).
              for (const key of message.countedSteps ?? []) {
                checkpointCountedSteps.add(key);
              }
            }
            // supervisor correction defect 1: the host's currently-
            // executing calls — flip each hydrated `proposed` card to
            // `running` (its ring-replayed tool_execution_start was evicted
            // by the >CAP overflow; the durable assistant item alone cannot
            // express "executing now"). Terminal statuses are never
            // overwritten: only a `proposed` card flips (a settled result
            // already landed on this store — the host set and the store agree
            // on it, and a stale id must not resurrect progress).
            if (message.runningTools !== undefined && message.runningTools.length > 0) {
              const running = new Set(message.runningTools);
              set((state) => ({
                transcript: state.transcript.map((block) =>
                  block.kind === "tool_call" && running.has(block.toolCallId) && block.status === "proposed"
                    ? { ...block, status: "running" as const }
                    : block,
                ),
              }));
            }
            // Cross-review F3 (2026-10-24): restore this tab's undelivered UI
            // steers from the host's projection — a reconnected store's
            // pendingSteers/uiSteerPending died with performReset, and until
            // the seam flushes nothing else on the wire names them. REPLACES
            // the slots (the host list is the whole truth, in send order);
            // absent on an older host changes nothing. Restored rows ride the
            // SAME lifecycle as live-sent ones: the replayed/live
            // user_injected retires them FIFO, loop_end re-queues the
            // survivors, and a later steer_requeued for a restored id takes
            // the ordinary pending-entry path above.
            if (message.pendingSteers !== undefined && Array.isArray(message.pendingSteers)) {
              const heldIds = new Set(get().orchestrationDeliveries.filter(item => item.status !== "pending").map(item => item.requestId));
              const restored = message.pendingSteers.filter(
                (entry): entry is { requestId: string; text: string } =>
                  typeof entry?.requestId === "string" && typeof entry?.text === "string" && !heldIds.has(entry.requestId),
              );
              set((state) => ({
                pendingSteers: restored.map((entry) => ({
                  requestId: entry.requestId,
                  text: entry.text,
                  sentMessage: { text: entry.text, images: [] },
                })),
                uiSteerPending: restored.map((entry) => entry.requestId),
              }));
            }
            set((state) => ({
              ...(message.sessionTokens !== undefined ? { sessionTokens: message.sessionTokens } : {}),
              ...(message.contextUsage !== undefined ? { contextUsage: message.contextUsage } : {}),
              // REPLACE-merge the durable audit slice
              // — lastStep/totals/totalSteps from the host win; `list`
              // survives (served separately by usage_audit).
              ...(message.usageAudit !== undefined ? { usageAudit: { ...state.usageAudit, ...message.usageAudit } } : {}),
              ...(message.permission !== undefined
                ? {
                    permission: {
                      requestId: message.permission.requestId,
                      // An audit refresh can resend the checkpoint after approval_state.
                      ...(state.permission?.requestId === message.permission.requestId && state.permission.toolCallId !== undefined
                        ? { toolCallId: state.permission.toolCallId } : {}),
                      deadline: message.permission.deadline,
                      toolName: message.permission.toolName,
                      input: message.permission.input,
                      mode: message.permission.mode,
                      metadata: message.permission.metadata,
                      orchestrate: message.permission.orchestrate,
                      workspaceWriteInside: message.permission.workspaceWriteInside,
                    },
                  }
                : {}),
            }));
            return;
          case "permission_settled": {
            // Settlements from outside the UI (timeout/cancel/disconnect/
            // shutdown) explain the vanishing modal via the notice channel
            // (design §5); a plain UI answer raises no notice. The toast
            // component rendering `notice` is MVP.5.
            const notice: Notice | null =
              message.origin === "ui"
                ? null
                : { kind: "permission_settled", text: PERMISSION_SETTLE_TEXT[message.origin] };
            set((state) => ({ permission: state.permission?.requestId === message.requestId ? null : state.permission, notice: notice ?? state.notice }));
            return;
          }
          case "file_snapshot":
            patchFileSnapshot(message.toolCallId, message.phase, {
              content: message.content,
              truncated: message.truncated,
            });
            return;
          case "fatal":
            // Slice P7.14: a fatal is an anomalous end — hold a non-empty queue
            // paused so nothing drains silently after it. Recorded in ONE
            // atomic set() so the drainer subscription (tab-registry
            // `maybeDrain`, fires synchronously per set()) never observes an
            // intermediate state (invariant shared with `loop_end`).
            //
            // cross-review F3: a fatal while a MANUAL
            // compaction claimed the session releases the `compacting` status
            // too. The host emits `fatal` exactly when `Session.onCompact`'s
            // defensive catch fired (a compactNow contract violation) or the
            // host died mid-compaction — either way no `compaction_end` will
            // ever arrive, and without this release the composer stays wedged
            // (Stop button active, queue blocked, model picker disabled) for
            // the rest of the renderer session. The still-running compaction
            // card is NOT patched here: `fatal` carries no compaction
            // verdict, and a `compaction_end` that arrives later (reconnect
            // replay) still closes the newest open card by id.
            set((state) => ({
              lastFatal: message.message,
              ...(state.promptQueue.length > 0 ? { queuePaused: true, queuePauseReason: "error" as const } : {}),
              ...(state.turn.status === "compacting"
                ? { turn: { status: "idle" as const, turnId: null, requestId: null } }
                : {}),
            }));
            return;
          case "session_history":
            hydrateSessionHistory(message.items, message.truncated, message.compactions);
            return;
          case "presentation_snapshot": {
            // Reconstruct in an isolated store: historical terminal events must
            // never drain queues or change the active turn in this store.
            const maps = { streams: new Map<string, string>(), reasoning: new Map<string, { key: string; attempt?: number }>(), attempts: new Map<string, number>() };
            const projection = createDesktopStore({ schedule: (fn) => fn() }, maps);
            const known = new Set(message.coveredTurnIds);
            const isCore = get().engine === null;
            const tracksTurns = message.historyTracksTurns;
            const retained = new Map<string, number>();
            for (const item of message.items) {
              if (item.turnId !== undefined && item.step !== undefined) {
                retained.set(item.turnId, Math.min(retained.get(item.turnId) ?? Infinity, item.step));
              }
            }
            // GitHub #36 review: the instants the rebuilt blocks are ordered by —
            // a history item's clock, and a turn's host start time (keyed both by
            // turnId and by requestId: a native host titles its bubble by the
            // request id).
            const itemTimes = new Map(message.items.map((item) => [item.id, item.createdAt] as const));
            const turnStarts = new Map<string, number>();
            for (const turn of message.turns) {
              turnStarts.set(turn.turnId, turn.startedAt);
              turnStarts.set(turn.requestId, turn.startedAt);
            }
            const prefix = message.items.filter((item) => item.turnId === undefined || !known.has(item.turnId));
            const savedNotices = get().transcript.filter((block) => block.kind === "usage_limit");
            // GitHub #36: the snapshot rebuilds the transcript FROM ZERO, so the
            // durable compaction rows must ride it too — otherwise a reconnect
            // that has a presentation snapshot would lose every resumed row.
            // Positioning happens AFTER the turns are rebuilt (see below): the
            // prefix alone cannot know where a compaction that happened during
            // or after a replayed turn belongs.
            projection.setState({
              transcript: [...savedNotices, ...filterCoveredHistoryRows(projectHistoryToBlocks(prefix), message.compactions)],
            });
            presentationAnchors.clear();
            for (const turn of message.turns) {
              const boundary = retained.get(turn.turnId);
              const userItems = message.items.filter((item) => item.turnId === turn.turnId && item.step === 0 && item.message.role === "user");
              const injectedItems = [...userItems];
              const promptIndex = injectedItems.findIndex((item) => item.message.role === "user" && item.message.content === turn.text);
              if (promptIndex >= 0) injectedItems.splice(promptIndex, 1);
              if (userItems.length) {
                projection.setState((state) => ({ transcript: [...state.transcript, ...projectHistoryToBlocks(userItems)] }));
              } else if (turn.text !== undefined && (!message.truncated || boundary === undefined || boundary === 0)) {
                projection.getState().appendUserText(tracksTurns ? `pending:${turn.turnId}` : turn.requestId, turn.text, turn.images, turn.origin);
              }
              projection.getState().applyHostMessage({ type: "turn_started", turnId: turn.turnId, requestId: turn.requestId, startedAt: turn.startedAt });
              for (const entry of turn.events) {
                if (tracksTurns && boundary !== undefined && entry.step !== undefined && entry.step < boundary) continue;
                const event = entry.event;
                if (event.type === "user_injected" && event.step === 0) {
                  const index = injectedItems.findIndex((item) => item.message.role === "user" && item.message.content === event.text);
                  if (index >= 0) { injectedItems.splice(index, 1); continue; }
                }
                projection.getState().applyHostMessage({ type: "agent_event", turnId: turn.turnId, ...entry });
              }
              for (const snapshot of turn.fileSnapshots ?? []) projection.getState().applyHostMessage(snapshot);
              const tail = projection.getState().transcript.at(-1);
              if (tail) {
                for (const item of message.items) {
                  if (item.turnId === turn.turnId && item.message.role !== "user") presentationAnchors.set(item.id, tail.id);
                }
              }
            }
            flushDeltas();
            openStreamBlocks.clear();
            for (const [scope, id] of maps.streams) openStreamBlocks.set(scope, id);
            reasoningOwners.clear();
            for (const [id, owner] of maps.reasoning) reasoningOwners.set(id, owner);
            currentAttempts.clear();
            for (const [key, attempt] of maps.attempts) currentAttempts.set(key, attempt);
            // GitHub #36 review: now that the prefix AND every replayed turn are
            // in place, drop the session's durable compaction rows into their own
            // positions — before the first block whose instant is later than the
            // record's. Inserting them up front (as part of the prefix) put a
            // compaction that happened between/after turns ahead of those turns,
            // and a replayed event then patched the misplaced row in place.
            const snapshotBlocks = insertCompactionRecordsByTime(
              projection.getState().transcript,
              message.compactions,
              (block) => snapshotBlockAnchor(block, itemTimes, turnStarts),
            );
            const seenNotices = new Set(savedNotices.map((block) => block.kind === "usage_limit" ? JSON.stringify(block.notice) : ""));
            const durableToolPresentation = new Map<string, ToolResultPart>();
            for (const item of message.items) {
              if (item.message.role !== "tool" || item.turnId === undefined || !known.has(item.turnId)) continue;
              for (const result of item.message.content) {
                if (result.toolName === "REPL" || result.presentation?.claudeBashOutcome) durableToolPresentation.set(result.toolCallId, result);
              }
            }
            const transcript = snapshotBlocks.filter((block) => {
              if (block.kind !== "usage_limit" || savedNotices.includes(block)) return true;
              return !seenNotices.has(JSON.stringify(block.notice));
            }).map((block) => {
              if (block.kind !== "tool_call") return block;
              const result = durableToolPresentation.get(block.toolCallId);
              if (!result) return block;
              if (block.toolName === "Bash") {
                const outcome = decodeClaudeBashOutcome(block.toolName, result.presentation?.claudeBashOutcome);
                return outcome === undefined ? block : { ...block, claudeBashOutcome: outcome };
              }
              if (block.toolName !== "REPL") return block;
              const repl = decodeReplSnapshot(block.toolName, result.presentation?.repl);
              return { ...block, status: result.status, modelText: stripReminderBlocks(result.text), ...(repl === undefined ? {} : { repl }) };
            });
            for (const block of transcript) {
              const match = /^(?:text|reason):(\d+):/.exec(block.id);
              if (match) blockSeq = Math.max(blockSeq, Number(match[1]) + 1);
              if (block.kind === "loop_end") loopEndEmitted.add(block.id);
            }
            set((state) => {
              let deliveries = state.orchestrationDeliveries;
              for (const turn of message.turns) {
                const terminal = turn.events.findLast(({ event }) => event.type === "loop_end")?.event;
                if (terminal?.type !== "loop_end" || !["completed", "error", "cancelled", "max_turns"].includes(terminal.reason)) continue;
                deliveries = deliveries.map((item) => {
                  if (item.requestId !== turn.requestId) return item;
                  const started = deliveryStarted(item, turn.turnId);
                  if (started.status !== "started" || started.turnId !== turn.turnId) return started;
                  return { ...started, ...(started.parentRequestId ? { status: "finished" as const } : {}), terminalReason: terminal.reason as NonNullable<OrchestrationDelivery["terminalReason"]> };
                });
              }
              return { transcript, liveClaudeAgents: projection.getState().liveClaudeAgents, modelTurns: projection.getState().modelTurns, continueOffer: projection.getState().continueOffer, ...(!isCore ? { sessionTokens: projection.getState().sessionTokens } : {}), ...reconcileQueuedRetries(state.promptQueue, deliveries) };
            });
            // A refused steer that became a later turn has already been sent.
            // Its original request id survives queue draining in the journal.
            set((state) => {
              const started = new Set(message.turns.map((turn) => turn.requestId));
              return {
                steerRequeueSeen: [...new Set([...state.steerRequeueSeen, ...started])],
                // A host-queued steer whose turn the snapshot already rebuilt
                // has its bubble now; its pending row is retired with it.
                pendingSteers: state.pendingSteers.filter((entry) => state.uiSteerPending.includes(entry.requestId) || !started.has(entry.requestId)),
              };
            });
            presentationReplayTurns = known;
            return;
          }
          case "presentation_replay_start":
            presentationReplayActive = true;
            return;
          case "presentation_replay_end":
            presentationReplayActive = false;
            presentationReplayTurns = null;
            return;
          case "title_changed":
            // Phase 4 slice 4.4-T (design feature-session-titles.md §4): title
            // lives in the tabs-store, not this per-tab DesktopState — lifted
            // by tab-registry.ts's attach() (mirrors host_ready's sessionId
            // lift). No-op here; only present to satisfy the exhaustive switch.
            return;
          case "mcp_status":
            // Slice 3.2 (design §3.5, task 3.2.4): the host sends a full
            // snapshot on every status change AND once more when the UI port
            // binds (mirroring the host_ready cascade for a late-attaching
            // renderer) — a plain replacement, never a merge, since the
            // snapshot is already complete by construction (McpManager.status()).
            set({ mcpServers: message.servers });
            return;
          case "lsp_status":
            // Renderer Panels sub-slice A: request/reply or ui_ready snapshot
            // of LspManager.status(); a plain replacement, never a merge.
            set({ lspServers: message.servers });
            return;
          case "hooks_list":
            // Renderer Panels sub-slice B: host boot's static command-hook list;
            // a plain replacement because ui_ready re-sends the complete set.
            set({ hookDeclarations: message.hooks, hookConfigError: message.configError ?? null });
            return;
          case "workspace_trust_required":
            // host boot found declarations in an undecided or changed
            // folder. Re-sent on every ui_ready while pending; cleared by the dialog
            // once the user answers (the host then restarts and decides again).
            set({
              workspaceTrust: { state: message.state, workspace: message.workspace, items: message.items },
            });
            return;
          case "task_list":
            // Renderer Panels sub-slice D: full snapshot replacement; output is
            // carried by task_output chunks below because core exposes a cursor.
            set((state) => {
              const runningBackgroundTasks = badgeTaskCount(state.engine?.id, state.claudeBackgroundTasks, message.tasks);
              return { backgroundTasks: message.tasks, runningBackgroundTasks, ...abandonEnded(state, runningBackgroundTasks) };
            });
            return;
          case "task_output":
            if (message.snapshot !== null) {
              set((state) => {
                const backgroundTasks = state.backgroundTasks.some((task) => task.taskId === message.snapshot!.taskId)
                  ? state.backgroundTasks.map((task) => (task.taskId === message.snapshot!.taskId ? message.snapshot! : task))
                  : [...state.backgroundTasks, message.snapshot!];
                const runningBackgroundTasks = badgeTaskCount(state.engine?.id, state.claudeBackgroundTasks, backgroundTasks);
                return {
                backgroundTasks,
                runningBackgroundTasks,
                ...abandonEnded(state, runningBackgroundTasks),
                backgroundTaskOutput:
                  message.newOutput.length === 0
                    ? state.backgroundTaskOutput
                    : {
                        ...state.backgroundTaskOutput,
                        [message.taskId]: (state.backgroundTaskOutput[message.taskId] ?? "") + message.newOutput,
                      },
                };
              });
            }
            return;
          case "claude_task_output":
            set({ claudeTaskOutput: { taskId: message.taskId, requestId: message.requestId, sessionRef: message.sessionRef } });
            return;
          case "claude_subagent_transcript":
            set({ claudeSubagentTranscript: { requestId: message.requestId, toolCallId: message.toolCallId, result: message.result } });
            return;
          case "task_kill_result":
            if (!message.ok) {
              set({
                notice: {
                  kind: "background_task_rejected",
                  text: message.reason ?? "Background task was not stopped.",
                },
              });
            }
            return;
          case "git_status":
            // Slice 5.8 (design slice-5.8-cut.md §2.5): buffered/replayed git
            // status snapshot (or null = git unavailable). statusKnown flips true
            // on the first one so the pill stops rendering nothing.
            set((state) => ({ git: { ...state.git, status: message.status, statusKnown: true } }));
            return;
          case "git_result":
            // Slice 5.8: ephemeral request/response correlated by requestId.
            applyGitResult(message.requestId, message.outcome);
            return;
          case "env_status":
            // Slice P7.8 (design slice-P7.8-cut.md §3.4): seam-gated boot/
            // teardown snapshot from the host, replaced wholesale.
            set({ envStatus: message.status });
            return;
          case "context_breakdown":
            // Slice P7.17 (F12): on-demand per-category breakdown response,
            // replaced wholesale (the host recomputes the full snapshot per
            // request). Part of the session slice — cleared by reset()/respawn.
            set({ contextBreakdown: message.breakdown });
            return;
          case "checkpoint_list":
            // Slice P7.26/R2 (W2): on-demand timeline snapshot, replaced
            // wholesale (mirrors lsp_status/context_breakdown — the host
            // resends the complete list per request).
            set({ checkpoints: message.checkpoints });
            return;
          case "rewind_result":
            applyRewindResult(message);
            return;
          // Codex-fixes (cut §3.3/§2(k).3): host ack of a
          // `set_engine_preset`/`set_model`. `state` is the authoritative
          // two-phase signal host/session.ts now sends (there is no server
          // ack channel — `onEngineSettingsChange` emits `state:"pending"`
          // the instant it validates+records the choice; the engine's own
          // `onSettingsApplied` hook later emits a SEPARATE `state:"applied"`
          // once a `turn/start` carrying it was actually accepted by the
          // server — the only honest confirmation that exists).
          //   "pending"            -> record it, don't touch the displayed
          //                           engine.model.current/activePresetId yet.
          //   "applied" | absent   -> fold straight into the displayed
          //                           projection now. `absent` covers a
          //                           future engine with no pending phase at
          //                           all (its ack never sends "pending"
          //                           either, so there is nothing to defer —
          //                           the wire comment's own "applies
          //                           settings immediately" case).
          // Either way, only a genuine DELTA from what's currently displayed
          // is ever recorded pending — a field matching what's already
          // active clears any stale pending entry for that same field
          // instead of leaving it dangling (covers the user picking back to
          // the active value before the queued change applies). No-op while
          // there is no `engine` projection at all (shouldn't happen —
          // host_ready always precedes this on the same port — defensive).
          case "context_usage_checkpoint":
            set({ contextUsage: message.contextUsage });
            return;
          case "engine_model_catalog_changed":
            set(({ engine }) => engine?.model === undefined ? {} : {
              engine: { ...engine, model: { ...engine.model, available: message.models } },
            });
            return;
          case "engine_settings_changed": {
            set((state) => {
              if (state.engine === null) {
                return {};
              }
              const media = {...(message.imageInput !== undefined ? {imageInput:message.imageInput} : {}),...(message.imageFallback !== undefined ? {imageFallback:message.imageFallback} : {})};
              if (message.state === "pending") {
                const nextPending: PendingEngineChange = { ...state.pendingEngineChange };
                let touched = false;
                if (message.model !== undefined) {
                  touched = true;
                  if (message.model === state.engine.model?.current) {
                    delete nextPending.model;
                  } else {
                    nextPending.model = message.model;
                  }
                  if (message.effort === undefined) {
                    delete nextPending.effort;
                  }
                }
                if (message.activePresetId !== undefined) {
                  touched = true;
                  if (message.activePresetId === state.engine.permissions?.activePresetId) {
                    delete nextPending.activePresetId;
                  } else {
                    nextPending.activePresetId = message.activePresetId;
                  }
                }
                if (message.effort !== undefined) {
                  touched = true;
                  // Compare the pick against the applied effort of the model
                  // that will actually RUN, which is the queued one while a
                  // switch is pending (`nextPending.model`, just written
                  // above), never the applied model. Its applied effort says
                  // nothing about the new model: with A applied at `xhigh`,
                  // switching to B and choosing `xhigh` used to look like a
                  // no-op and dropped the choice, so the menu fell back to
                  // Default although the host had accepted B's `xhigh`.
                  const appliedModel = state.engine.model?.current;
                  const selectedModel = nextPending.model ?? appliedModel;
                  const appliedEffort = selectedModel === appliedModel ? state.engine.model?.effort : undefined;
                  if (!message.deferredEffort && appliedEffort !== undefined && message.effort === appliedEffort) delete nextPending.effort;
                  else nextPending.effort = message.effort;
                }
                if (message.fast !== undefined) {
                  touched = true;
                  if (message.fast === state.engine.fast) delete nextPending.fast;
                  else nextPending.fast = message.fast;
                } else if (message.model !== undefined) {
                  delete nextPending.fast;
                }
                if (!touched) {
                  return {};
                }
                const hasPending = nextPending.model !== undefined || nextPending.activePresetId !== undefined || nextPending.effort !== undefined || nextPending.fast !== undefined;
                return { ...media, pendingEngineChange: hasPending ? nextPending : null };
              }
              // "applied" or absent — actually active now. Clear whichever
              // fields this message confirms out of any stale pending entry
              // (model/preset apply independently, cut §2(k).1 — a field
              // this message doesn't carry is left untouched, still pending
              // if it was).
              const nextPending: PendingEngineChange = { ...state.pendingEngineChange };
              if (message.model !== undefined) delete nextPending.model;
              if (message.activePresetId !== undefined) delete nextPending.activePresetId;
              if (message.effort !== undefined) delete nextPending.effort;
              if (message.fast !== undefined || message.model !== undefined) delete nextPending.fast;
              const hasPending = nextPending.model !== undefined || nextPending.activePresetId !== undefined || nextPending.effort !== undefined || nextPending.fast !== undefined;
              const nextEngineModel = state.engine.model === undefined ? undefined : { ...state.engine.model };
              if (nextEngineModel !== undefined) {
                if (message.model !== undefined) {
                  nextEngineModel.current = message.model;
                  if (message.effort === undefined) {
                    delete nextEngineModel.effort;
                  }
                }
                if (message.effort !== undefined) {
                  nextEngineModel.effort = message.effort;
                }
              }
              const nextEngine = { ...state.engine };
              if (message.fast !== undefined) nextEngine.fast = message.fast;
              else if (message.model !== undefined) delete nextEngine.fast;
              return {
                ...media,
                ...(message.clearContextUsage ? { contextUsage: null } : {}),
                engine: {
                  ...nextEngine,
                  ...(nextEngineModel !== undefined ? { model: nextEngineModel } : {}),
                  ...(message.activePresetId !== undefined && state.engine.permissions
                    ? { permissions: { ...state.engine.permissions, activePresetId: message.activePresetId } }
                    : {}),
                },
                pendingEngineChange: hasPending ? nextPending : null,
              };
            });
            return;
          }
          case "child_report": {
            // slice 1/2: enqueues the detached child's report through
            // the SAME P7.14 queue a typed-ahead prompt uses (enqueuePrompt
            // below) — tab-registry's `maybeDrain` fires synchronously on
            // this set() and dispatches it right away (idle, or paused with
            // ONLY this system item eligible — takeQueueHead) or holds it
            // until the current turn ends otherwise, with zero new
            // turn-start machinery. `images: []`: the notification text is
            // the WHOLE payload, never an attachment carrier.
            //
            // Dedup by `message.id` (spec §4 point 1: "the renderer dedups
            // by it when enqueuing"): the host's pending-report
            // queue re-`sendDirect`s an unacknowledged report on every
            // `ui_ready`, so the SAME report can legitimately arrive twice
            // before this renderer's own ack (tab-registry.ts) reaches the
            // host. A duplicate is recognized against BOTH the still-queued
            // items and the one currently in flight (already off promptQueue,
            // wire-sent, `turn_started` not yet acked) — re-enqueuing it there
            // would produce a second turn for the same report. Either way
            // tab-registry.ts acknowledges only after recovery storage commits,
            // including when this report was already queued.
            const { promptQueue, queueInFlight } = get();
            const alreadyQueued =
              promptQueue.some((prompt) => reportIds(prompt).includes(message.id)) ||
              (queueInFlight !== null && reportIds(queueInFlight.item).includes(message.id)) ||
              get().orchestrationDeliveries.some(delivery => reportIds(delivery).includes(message.id));
            const terminalId = message.id.startsWith("stall:") ? message.id.slice(6) : null;
            const stallSuperseded = terminalId !== null && (
              promptQueue.some(prompt => reportIds(prompt).includes(terminalId)) ||
              (queueInFlight !== null && reportIds(queueInFlight.item).includes(terminalId)) ||
              get().orchestrationDeliveries.some(delivery => reportIds(delivery).includes(terminalId))
            );
            if (message.childTerminal) {
              // Remove the obsolete stall in the same update as the terminal
              // enqueue: the synchronous drainer must never see it in between.
              set(state => ({
                promptQueue: [
                  ...state.promptQueue.flatMap(prompt => {
                    const kept = withoutQueuedReport(prompt, `stall:${message.id}`);
                    return kept ? [kept] : [];
                  }),
                  ...(!alreadyQueued ? [{ id: crypto.randomUUID(), text: message.text, images: [], origin: "system" as const, originId: message.id }] : []),
                ],
                queueEditDraft: state.promptQueue.some(prompt => prompt.id === state.queueEditDraft?.id && !withoutQueuedReport(prompt, `stall:${message.id}`)) ? null : state.queueEditDraft,
                orchestrationDeliveries: state.orchestrationDeliveries.map(delivery => state.promptQueue.some(prompt => prompt.retryOf === delivery.requestId && !withoutQueuedReport(prompt, `stall:${message.id}`)) ? { ...delivery, retryQueued: false } : delivery),
              }));
            } else if (!alreadyQueued && !stallSuperseded) {
              get().enqueuePrompt({ text: message.text, images: [], origin: "system", originId: message.id });
            }
            // Truncation correction (additive): a detached child's report
            // carries structured terminal metadata when its final turn was
            // cut by the model's output-token ceiling — patch the spawning
            // Agent block's subagent card so it never reads as
            // Completed/Done. A detached child never had a live card
            // (no subagent_start was ever emitted for it), so the card is
            // synthesized from the block's own input, mirroring App.tsx's
            // fallbackCardFromInput.
            // cross-review F2: the ceiling summary is patched by
            // the same branch (it is the detached child's only terminal channel).
            const childTerminal = message.childTerminal;
            if (get().liveSubagents.has(message.id)) set(state => settledSubagent(state, message.id));
            if (childTerminal?.status === "error" && childTerminal.failureReason) {
              set((state) => {
                const failed = recordFailedChild(
                  state.failedBackgroundChildren,
                  state.dismissedFailedChildReports,
                  [...state.backgroundChildren, ...state.recentBackgroundChildren],
                  { reportId: message.id, failureReason: childTerminal.failureReason!, durationMs: childTerminal.durationMs },
                  Date.now(),
                );
                return failed === null ? {} : { failedBackgroundChildren: failed };
              });
            }
            // a cancelled terminal patches too — the card must read
            // Cancelled, not the admit turn's "Done".
            if (
              childTerminal !== undefined &&
              (childTerminal.finalTurnFinishReason === "length" || childTerminal.ceiling !== undefined || childTerminal.status === "cancelled" || childTerminal.status === "error")
            ) {
              const term: {
                status: "completed" | "max_turns" | "cancelled" | "error";
                durationMs: number;
                failureReason?: string;
                finalTurnFinishReason?: "length";
                ceiling?: { rounds: number; grantedTurns: number; lastRefusal?: string };
              } = {
                status: childTerminal.status,
                durationMs: childTerminal.durationMs,
                ...(childTerminal.failureReason ? { failureReason: childTerminal.failureReason } : {}),
                ...(childTerminal.finalTurnFinishReason === "length" ? { finalTurnFinishReason: "length" as const } : {}),
                ...(childTerminal.ceiling !== undefined ? { ceiling: childTerminal.ceiling } : {}),
              };
              set((state) => {
                let matched = false;
                const transcript = state.transcript.map((block) => {
                  if (block.kind !== "tool_call" || block.toolCallId !== message.id) {
                    return block;
                  }
                  matched = true;
                  if (block.subagent !== null) {
                    // Authoritative length terminal metadata corrects even an
                    // already-settled card (the child_report is the detached
                    // child's ONLY terminal channel; a live settle can only
                    // have come from the admit turn's tool_result). The
                    // childTerminal fact wins and the patch is idempotent.
                    return {
                      ...block,
                      subagent: {
                        ...block.subagent,
                        sessionChild: true as const,
                        final: {
                          status: term.status,
                          durationMs: term.durationMs,
                          ...(term.failureReason ? { failureReason: term.failureReason } : {}),
                          ...(term.finalTurnFinishReason !== undefined ? { finalTurnFinishReason: term.finalTurnFinishReason } : {}),
                          ...(term.ceiling !== undefined ? { ceiling: term.ceiling } : {}),
                        },
                      },
                    };
                  }
                  const input = block.input;
                  const base =
                    typeof input === "object" && input !== null
                      ? (input as { agent_type?: unknown; description?: unknown })
                      : {};
                  const synthesized: SubagentSubStatus = {
                    agentType:
                      typeof base.agent_type === "string" && base.agent_type !== "" ? base.agent_type : "general-purpose",
                    description: typeof base.description === "string" ? base.description : "",
                    model: null,
                    engine: null,
                    turns: 0,
                    toolCalls: 0,
                    lastTool: null,
                    activity: [],
                    activityDropped: 0,
                    sessionChild: true as const,
                    final: {
                      status: term.status,
                      durationMs: term.durationMs,
                      ...(term.failureReason ? { failureReason: term.failureReason } : {}),
                      ...(term.finalTurnFinishReason !== undefined ? { finalTurnFinishReason: term.finalTurnFinishReason } : {}),
                      ...(term.ceiling !== undefined ? { ceiling: term.ceiling } : {}),
                    },
                  };
                  return { ...block, subagent: synthesized };
                });
                return matched ? { transcript } : {};
              });
            }
            return;
          }
          case "background_children":
            // Full snapshot replacement, pushed on ui_ready and on every
            // admit/terminal of a detached child (host/session.ts).
            set((state) => ({
              backgroundChildren: message.children,
              runningBackgroundChildren: countRunningBackgroundChildren(message.children),
              // A Claude abandon is stale once AnyCode children report: the
              // next drop to 0 is theirs and a real completion.
              ...(state.engineBackgroundAgents.abandoned ? { engineBackgroundAgents: { ...state.engineBackgroundAgents, abandoned: false } } : {}),
              failedBackgroundChildren: state.failedBackgroundChildren.filter((child) => !message.children.some((item) => item.childSessionId === child.childSessionId)),
              recentBackgroundChildren: [...state.recentBackgroundChildren, ...state.backgroundChildren.filter((child) => !message.children.some((item) => item.childSessionId === child.childSessionId))].slice(-20),
            }));
            return;
          case "claude_commands_result":
            if (get().claudeCommands?.requestId === message.requestId) set({ claudeCommands: { requestId: message.requestId, rows: message.rows } });
            return;
          case "usage_audit":
            // the durable audit list, served ONLY in
            // response to a usage_audit_request (newest-first, last 50). The
            // host's totals win when present; the list slot is REPLACE-set
            // (list: null = never loaded / foreign host that never answers).
            // The reply's newest row also refreshes lastStep: the checkpoint's
            // copy is only re-read per ui_ready, so it goes stale as live
            // turns add rows within one connection.
            set({
              usageAudit: {
                ...get().usageAudit,
                list: message.steps,
                lastStep: message.steps[0] ?? get().usageAudit.lastStep,
                totals: message.totals ?? get().usageAudit.totals,
              },
            });
            return;
          case "background_child_cancel_result":
            // The host re-pushes background_children right after a cancel, so
            // the list itself already reflects it; only a refusal is news.
            if (!message.ok) {
              get().setNotice({ kind: "background_task_rejected", text: `Could not stop the background agent: ${message.reason ?? "unknown reason"}` });
            }
            return;
          case "image_fallback_changed":
            // slice D: fires after the host has COMMITTED a recognizer
            // config change, so the composer re-gates attachments without a
            // model switch or a host restart.
            set({ imageFallback: message.imageFallback });
            return;
          case "engine_capabilities_changed":
            // Manual-compaction review minor: the host reports a mid-session
            // capability revocation (Codex's app-server refuses
            // `thread/compact/start` with -32601/-32000 on first use, so the
            // engine flips `supportsManualCompact` off). Patch the cached
            // EnginePresentation in place — the Compact slash row reads this
            // projection, so `/compact` disappears for THIS session without a
            // reconnect. No-op when the renderer has no engine projection
            // (core session, legacy host).
            set((state) => ({
              ...(state.engine !== null
                ? { engine: { ...state.engine, capabilities: message.capabilities } }
                : {}),
            }));
            return;
          case "engine_switched": {
            set({ claudeCommands: null });
            const state = get();
            const pending = state.pendingEngineSwitch;
            if (state.engineSwitch && (!pending || pending.requestId !== message.requestId || pending.generation !== message.generation)) return;
            set({ pendingReasoningEffort: null });
            if (message.projection) {
              const { orchestration, ...projection } = message.projection;
              causalFoldEngaged = message.engine === "core";
              clearFoldCheckpoint();
              causalFoldEngaged = message.engine === "core";
              set({ ...projection, quota: projection.engine?.quota ?? null, availableEffortLevels: projection.availableEffortLevels,
                orchestrateActive: orchestration.enabled,
                orchestration: { ...state.orchestration, available: orchestration.available, posture: orchestration.enabled ? "on" : "off", pendingToggle: null, pendingSubmit: null, observedEnabled: null },
                pendingEngineSwitch: null, pendingEngineChange: null, contextUsage: null,
              });
            } else if (!state.engineSwitch) {
              set({ ...(state.engine ? { engine: { ...state.engine, id: message.engine } } : {}), pendingEngineChange: null, contextUsage: null });
            }
            // Commands the Claude CLI was still running when the tab left it are orphaned: its process is gone and its settle events are
            // not forwarded to a non-owning engine, so they would stay "running" (pill, composer list, cards) forever. Settle them here,
            // flagged as an abandon so the sidebar mirror raises no completion dot.
            if (message.engine !== "claude") {
              if (get().liveClaudeAgents.size > 0) set({ liveClaudeAgents: new Map() });
              set((current) => {
                if (!current.claudeBackgroundTasks.some((task) => task.status === "running")) return current;
                const orphan = <T extends { status: string }>(task: T): T => (task.status === "running" ? { ...task, status: "unknown" } : task);
                return {
                  claudeBackgroundTasks: current.claudeBackgroundTasks.map(orphan),
                  claudeTaskByToolCall: Object.fromEntries(Object.entries(current.claudeTaskByToolCall).map(([key, task]) => [key, orphan(task)])),
                  // The CLI is gone with the tab's engine: its waiting agents went with it.
                  engineBackgroundAgents: { count: current.engineBackgroundAgents.count, abandoned: true, ...(current.engineBackgroundAgents.settledAt === undefined ? {} : { settledAt: current.engineBackgroundAgents.settledAt }) },
                };
              });
            }
            // The pill counts only the engine that is live now.
            // Commands the engine we left was running are not finished by this: when the pill's count falls because of the switch (core's
            // own tasks stop counting once the tab is on another engine), flag it as an abandon in the same snapshot, so the sidebar mirror
            // raises no completion dot even when the tab is no longer the one on screen by the time this arrives.
            set((current) => {
              const count = badgeTaskCount(current.engine?.id ?? message.engine, current.claudeBackgroundTasks, current.backgroundTasks);
              if (count === current.runningBackgroundTasks) return current;
              return {
                runningBackgroundTasks: count,
                ...(count < current.runningBackgroundTasks && !current.engineBackgroundAgents.abandoned ? { engineBackgroundAgents: { ...current.engineBackgroundAgents, abandoned: true } } : {}),
                ...abandonEnded(current, count),
              };
            });
            return;
          }
          case "engine_switch_failed": {
            const state = get();
            if (state.engineSwitch && (state.pendingEngineSwitch?.requestId !== message.requestId || state.pendingEngineSwitch.generation !== message.generation)) return;
            set({ pendingEngineSwitch: null, notice: { kind: "engine_switch_failed", text: message.reason } });
            return;
          }
          default: {
            const _exhaustive: never = message;
            void _exhaustive;
          }
        }
      },

      setAwaitingPort(): void {
        set({ connection: "awaiting_port", pendingEngineSwitch: null });
      },

      setPortClosed(): void {
        set((state) => ({connection:"awaiting_port",pendingEngineSwitch:null,...holdInFlightUnknown(state),
          ...(state.promptQueue.some(item => !item.retryOf) ? {queuePaused:true,queuePauseReason:"error" as const} : {})}));
      },

      setAwaitingHostReady(): void {
        set((state) => ({ connection: "awaiting_host_ready", pendingEngineSwitch: null, hostFailure: null, orchestrationDeliveries: state.orchestrationDeliveries.map(deliveryUnknown) }));
      },

      setPinnedConnection(pinnedConnection: { connectionId: string; providerId: string }): void {
        set({ pinnedConnection });
      },

      setChildSurface(): void {
        set({ childSurface: true });
      },

      setHostExited(missingWorkspace = false, failure): void {
        const reason = failure?.message ?? "Host process exited";
        for (const [requestId, pending] of Object.entries(get().git.pending)) {
          if (pending.kind === "mutation") {
            applyGitResult(requestId, { ok: false, reason });
            continue;
          }
          // Read-only loads (refresh/branches/log/diff) are retired without
          // lastError: a host restart is not a git failure, so the panel must
          // not show one. A dropped branch list keeps its own retry affordance
          // via branchesError.
          set((state) => {
            const nextPending = { ...state.git.pending };
            delete nextPending[requestId];
            return {
              git: {
                ...state.git,
                pending: nextPending,
                branchesError: pending.kind === "branches" ? reason : state.git.branchesError,
              },
            };
          });
        }
        // Slice P7.14: the host dying is an anomalous end — hold a non-empty
        // queue paused so nothing drains silently once a new host connects.
        // The connection flip AWAY from "ready" already disables the drainer,
        // but pause and flip land in ONE atomic set() so the invariant is
        // uniform with `loop_end`/`fatal` (drainer never sees an intermediate).
        //
        // A drained item without an acknowledgement becomes an unknown
        // delivery, retaining the actual wire ID; it must not auto-resend.
        set((state) => {
          return {
            connection: "host_exited",
            pendingEngineSwitch: null,
            ...holdInFlightUnknown(state),
            // GitHub #6: only the missing-folder refusal is terminal; every other
            // exit keeps the reconnecting path open, so the flag follows the call.
            workspaceMissing: missingWorkspace,
            hostFailure: failure ?? null,
            // review F3: the host is gone, so the turn is
            // definitionally not waiting on the network any more — clear the
            // flag so the banner never renders over "Host process exited"
            // and Retry now never posts into a dead port.
            networkWaitEpisodes: { parent: 0, subagent: 0 },
            waitingForNetwork: false,
            ...(state.promptQueue.some(item => !item.retryOf) ? { queuePaused: true, queuePauseReason: "error" as const } : {}),
          };
        });
      },

      setNotice(notice: Notice | null): void {
        set({ notice });
      },

      appendUserText(id: string, text: string, images?: readonly ImageAttachment[], origin?: "system"): void {
        // Native Claude may still be releasing its previous stream reader.
        // Keep the echo pending until the CLI confirms acceptance.
        if (get().engine?.id === "claude" && origin !== "system") {
          if (get().pendingSteers.some(entry => entry.requestId === id) || get().transcript.some(block => block.id === id)) return;
          const sent = pendingSentMessages.get(id) ?? get().queueInFlight?.item ?? { text, images: [] };
          get().recordPendingSteer(id, text, images, sent);
          set(state => ({ pendingSteers: state.pendingSteers.map(entry => entry.requestId === id ? { ...entry, pendingEcho: true as const } : entry) }));
          return;
        }
        // The same id is the same message: a repeated echo (replay, a second
        // acknowledgement) must not stack another bubble. Identical TEXT under
        // a different id is a deliberate second prompt and still appends.
        if (get().transcript.some((block) => block.kind === "user_text" && block.id === id)) return;
        appendBlock({ kind: "user_text", id, text, ...(images?.length ? { images } : {}), ...(origin !== undefined ? { origin } : {}), at: Date.now() });
      },

      recordPendingSteer(requestId: string, text: string, images: readonly ImageAttachment[] | undefined, sentMessage: LastSentMessage): void {
        // pending only — no transcript write. The user_text block is
        // appended by the matching turn_started (delivery position), so the
        // queued text never interleaves optimistically with the running turn's
        // streamed output.
        const savedImages = sentMessage.images.map(image => ({ ...image, attachment: { ...image.attachment } }));
        set((state) => ({ pendingSteers: [...state.pendingSteers, { requestId, text, ...(images?.length ? { images: images.map(image => ({ ...image })) } : {}), sentMessage: { ...sentMessage, images: savedImages } }] }));
      },

      requeuePendingSteer(requestId: string, index?: number): void {
        // rework (Opus defect 1): the host could not deliver this
        // UI steer into the running turn (steer_requeued, or the turn ended
        // first) — move it into the prompt queue (never dropped; the drainer
        // owns its next-turn delivery) and retire both the pending entry and
        // its owner bookkeeping. The bubble keeps rendering as a QUEUE item.
        // Cross-review F4 (2026-10-24): the DEFAULT (and every current call
        // site) appends at the TAIL — FIFO by send time, matching the
        // loop_end re-queue site, so a steer never jumps an ordinary queued
        // prompt typed before it. The explicit-index parameter stays for
        // callers with a stronger ordering claim (none today).
        set((state) => {
          const entry = state.pendingSteers.find((e) => e.requestId === requestId);
          if (entry === undefined) return {};
          // A child surface has no prompt-queue drainer, so its refused steer
          // is held for an explicit Restore instead of being parked silently.
          const queueItem: QueuedPrompt = { id: requestId, text: entry.sentMessage.text, images: entry.sentMessage.images, ...(state.childSurface ? { requiresRestore: true } : {}) };
          const at = index !== undefined && index >= 0 && index <= state.promptQueue.length ? index : state.promptQueue.length;
          const promptQueue = [...state.promptQueue.slice(0, at), queueItem, ...state.promptQueue.slice(at)];
          // Opus2 F1 (2026-10-24): mark the id seen — the host may STILL emit
          // steer_requeued for it afterwards (a replayed duplicate, or the
          // pre-loop race where the refusal outran the loop_end), and that
          // message's text must not enqueue a second queue item.
          return {
            pendingSteers: state.pendingSteers.filter((e) => e.requestId !== requestId),
            uiSteerPending: state.uiSteerPending.filter((id) => id !== requestId),
            promptQueue,
            ...(state.childSurface ? { queuePaused: true, queuePauseReason: "rejected" as const } : {}),
            steerRequeueSeen: [...state.steerRequeueSeen, requestId],
          };
        });
      },

      markUiSteer(requestId: string): void {
        set((state) =>
          state.uiSteerPending.includes(requestId)
            ? {}
            : { uiSteerPending: [...state.uiSteerPending, requestId] },
        );
      },

      appendUsageLimitNotice(notice: UsageLimitNotice): void {
        appendBlock({ kind: "usage_limit", id: `usage-limit:restored:${errorSeq}`, notice });
        errorSeq += 1;
      },

      appendConnectionChanged(block): void {
        const { id, sessionId, ...rest } = block;
        if (!get().hostHistoryArrived) {
          // the respawned host's history has not landed — stage
          // (retaining any supplied id + the nullable sessionId); the
          // session_history boundary (or the turn_started fallback) flushes.
          set((state) => ({
            pendingConnectionChanges: [...state.pendingConnectionChanges, { ...rest, ...(id !== undefined ? { id } : {}), sessionId: sessionId ?? null }],
          }));
          return;
        }
        flushStagedConnectionChanges();
        const markerId = id ?? crypto.randomUUID();
        appendBlock(connectionChangedBlock({ id: markerId, ...rest }));
        const storeSessionId = get().sessionId;
        const persistSessionId = sessionId ?? storeSessionId;
        if (persistSessionId !== null) {
          saveConnectionSwitch(persistSessionId, {
            id: markerId,
            ...rest,
            afterItemId: get().lastHistoryTail,
          });
        }
      },

      insertConnectionChangedAt(records): void {
        if (records.length === 0) {
          return;
        }
        const currentIds = () =>
          new Set(
            get()
              .transcript.filter(
                (block): block is Extract<TranscriptBlock, { kind: "connection_changed" }> => block.kind === "connection_changed",
              )
              .map((block) => block.id),
          );
        // Chronological order of THIS record list (the persisted log is saved
        // chronologically): a marker restored by an EARLIER replay (its id
        // already in the transcript) must keep preceding a NEWER record that a
        // LATER replay adds at the SAME boundary.
        const orderById = new Map(records.map((record, index) => [record.id, index] as const));
        const pending = records.filter((record) => !currentIds().has(record.id));
        for (const record of pending) {
          const order = orderById.get(record.id)!;
          let insertAt = switchMarkerInsertIndex(record.afterItemId);
          // Advance past SAME-BOUNDARY markers that are chronologically older
          // per this list — both ones restored by earlier iterations and ones
          // a previous replay already inserted. A marker whose id is NOT in
          // this list (a live marker appended after hydration) is by
          // construction NEWER than every persisted record: stop before it.
          const transcript = get().transcript;
          while (insertAt < transcript.length) {
            const block = transcript[insertAt]!;
            if (block.kind !== "connection_changed") {
              break;
            }
            const otherOrder = orderById.get(block.id);
            if (otherOrder === undefined || otherOrder > order) {
              break;
            }
            insertAt += 1;
          }
          set((state) => {
            const next = [...state.transcript];
            next.splice(insertAt, 0, connectionChangedBlock(record));
            return { transcript: next };
          });
        }
      },

      recordSentMessage(text: string, images: readonly QueuedPromptImage[], requestId?: string, orchestrate?: "enable", initialPicks?: QueuedPrompt["initialPicks"], parentRequestId?: string, systemOriginId?: string, trackDirect = false, systemItems?: readonly QueuedPrompt[]): void {
        if (requestId !== undefined) pendingSentMessages.set(requestId, { text, images, ...(orchestrate !== undefined ? { orchestrate } : {}) });
        set((state) => ({
          lastSentMessage: { text, images },
          ...((trackDirect || orchestrate === "enable" || initialPicks !== undefined) && requestId !== undefined && !state.orchestrationDeliveries.some(item => item.requestId === requestId) ? {
            orchestrationDeliveries: [...state.orchestrationDeliveries, {requestId,text,images:images.map(image => ({...image,attachment:{...image.attachment}})),...(trackDirect ? {ordinaryDirect:true as const} : {}),...(orchestrate ? {orchestrate} : {}),...(initialPicks ? {initialPicks:{...initialPicks}} : {}),...(parentRequestId ? {parentRequestId} : {}),...(systemOriginId ? {origin:"system" as const,originId:systemOriginId} : {}),...(systemItems ? {systemItems} : {}),status:state.connection === "ready" ? "pending" as const : "unknown" as const,...(state.connection !== "ready" ? {preservePayload:true as const} : {}),restored:false,reviewed:false}],
          } : {}),
        }));
      },

      claimRecoveryAttempt(sourceId, requestId, text, images, picks, opts): boolean {
        let claimed = false;
        set((state) => {
          if (state.connection !== "ready" || recoveryAdmissionBlocked(state,sourceId) || state.orchestrationDeliveries.some(item => item.requestId === requestId)) return {};
          if (opts?.bindDraft && state.restoredComposerDraft?.deliveryRequestId !== sourceId) return {};
          if (opts?.pickerId && (state.composerRolePicker?.id !== opts.pickerId || state.composerRolePicker.deliveryRequestId !== sourceId)) return {};
          const savedImages = images.map(image => ({...image,attachment:{...image.attachment}}));
          claimed = true;
          pendingSentMessages.set(requestId,{text,images:savedImages,...(opts?.orchestrate ? {orchestrate:opts.orchestrate} : {})});
          return {
            lastSentMessage:{text,images:savedImages},
            orchestrationDeliveries:[...state.orchestrationDeliveries,{requestId,text,images:savedImages,...(opts?.orchestrate ? {orchestrate:opts.orchestrate} : {}),...(picks ? {initialPicks:{...picks}} : {}),parentRequestId:sourceId,status:"pending",restored:false,reviewed:false}],
            ...(opts?.bindDraft ? {restoredComposerDraft:{...state.restoredComposerDraft!,text,images:savedImages,deliveryRequestId:requestId}} : {}),
            ...(opts?.pickerId ? {composerRolePicker:{...state.composerRolePicker!,deliveryRequestId:requestId}} : {}),
          };
        });
        return claimed;
      },

      enqueueRecoveryPrompt(sourceId, item): boolean {
        let queued = false;
        set((state) => {
          if (state.connection !== "ready" || state.restoredComposerDraft?.deliveryRequestId !== sourceId || recoveryAdmissionBlocked(state,sourceId)) return {};
          queued = true;
          return {promptQueue:[...state.promptQueue,{...item,id:crypto.randomUUID(),trackDelivery:true,recoverySourceId:sourceId}]};
        });
        return queued;
      },

      markOrchestrationDeliveryUnknown(requestId: string): void {
        set((state) => ({orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === requestId ? deliveryUnknown(item) : item)}));
      },

      dismissFailedBackgroundChild(childSessionId: string): void {
        set((state) => {
          const next = dismissFailedChild(state.failedBackgroundChildren, state.dismissedFailedChildReports, childSessionId);
          return next === null ? {} : { failedBackgroundChildren: next.failed, dismissedFailedChildReports: next.dismissedReportIds };
        });
      },

      dismissRejectedDelivery(requestId: string): void {
        set((state) => {
          if (!canDismissRejectedDelivery(state, requestId)) return {};
          return { orchestrationDeliveries: boundDeliveryTombstones(state.orchestrationDeliveries.map(item => item.requestId === requestId ? { ...item, text: "", images: [], payloadOmitted: true as const, dismissed: true as const } : item), state) };
        });
      },

      retryRejectedSystemDelivery(requestId: string): void {
        set((state) => {
          const delivery = state.orchestrationDeliveries.find(item => item.requestId === requestId);
          const heldBatch = state.promptQueue.find(item => item.retryOf === requestId && item.requiresRestore);
          if (!delivery || !systemRetrySafe(state.orchestrationDeliveries,requestId) || delivery.retryQueued || state.connection !== "ready" || state.promptQueue.some(item => item !== heldBatch && item.origin === "system" && item.originId === delivery.originId && !!item.retryOf) || (state.queueInFlight?.item.origin === "system" && state.queueInFlight.item.originId === delivery.originId)) return {};
          const superseded = (id: string) => id.startsWith("stall:") && [...state.promptQueue, ...state.orchestrationDeliveries, ...(state.queueInFlight ? [state.queueInFlight.item] : [])].some(item => reportIds(item).includes(id.slice(6)));
          const remaining = delivery.systemItems?.filter(item => !item.originId || !superseded(item.originId));
          if ((remaining && !remaining.length) || (!remaining && delivery.originId && superseded(delivery.originId))) return {};
          const retry: QueuedPrompt = {id:crypto.randomUUID(),text:remaining ? remaining.map(item => item.text).join("\n\n") : delivery.text,images:delivery.images.map(image => ({...image,attachment:{...image.attachment}})),origin:"system",...(delivery.originId ? {originId:delivery.originId} : {}),...(remaining ? {systemItems:remaining} : {}),retryOf:requestId};
          return {orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === requestId ? {...item,retryQueued:true} : item),promptQueue:heldBatch ? state.promptQueue.map(item => item === heldBatch ? {...heldBatch, requiresRestore:false} : item) : [...state.promptQueue,retry]};
        });
      },

      holdBlockedRecovery(requestId: string): void {
        if (get().queueInFlight?.requestId !== requestId) return;
        pendingSentMessages.delete(requestId);
        set((state) => state.queueInFlight?.requestId !== requestId ? {} : {
          promptQueue:[{...state.queueInFlight.item,requiresRestore:true},...state.promptQueue],queueInFlight:null,
          orchestrationDeliveries:state.orchestrationDeliveries.filter(item => item.requestId !== requestId),
          transcript:state.transcript.filter(block => block.kind !== "user_text" || block.id !== requestId),
          notice:{kind:"slash_command_rejected",text:"The earlier delivery changed. Review the retained draft before retrying."},
        });
      },

      cancelUnsentSystemRetry(requestId: string): void {
        if (get().queueInFlight?.requestId !== requestId) return;
        pendingSentMessages.delete(requestId);
        set((state) => state.queueInFlight?.requestId !== requestId ? {} : {
          queueInFlight:null,transcript:state.transcript.filter(block => block.kind !== "user_text" || block.id !== requestId),
          orchestrationDeliveries:state.orchestrationDeliveries.filter(item => item.requestId !== requestId),
        });
      },

      returnUnsentQueueBatch(requestId: string): void {
        pendingSentMessages.delete(requestId);
        set(state => {
          const flight = state.queueInFlight;
          if (!flight || flight.requestId !== requestId) return {};
          const held = holdInFlightUnknown({ ...state, queueInFlight: null });
          const returned = flight.item.retryOf ? [{ ...flight.item, requiresRestore: true }] : (flight.item.systemItems ?? [flight.item]);
          return {
            ...held,
            connection: "awaiting_port" as const,
            pendingEngineSwitch: null,
            queuePaused: true,
            queuePauseReason: "error" as const,
            promptQueue: [...held.promptQueue.slice(0, flight.queueIndex ?? 0), ...returned, ...held.promptQueue.slice(flight.queueIndex ?? 0)],
            queueInFlight: null,
            orchestrationDeliveries: held.orchestrationDeliveries.filter(item => item.requestId !== requestId).map(item => item.requestId === flight.item.retryOf ? { ...item, retryQueued: false } : item),
            transcript: state.transcript.filter(block => block.kind !== "user_text" || block.id !== requestId),
          };
        });
      },

      consumeRetry(): RetryOffer | null {
        if (get().engine?.recovery === "read_only") return null;
        const offer = get().retry;
        if (offer !== null) {
          set({ retry: null });
        }
        return offer;
      },

      consumeContinue(): { loopEndBlockId: string } | null {
        if (get().engine?.recovery === "read_only") return null;
        const offer = get().continueOffer;
        if (offer !== null) {
          set({ continueOffer: null });
        }
        return offer;
      },

      gitRequestStarted(requestId: string, request: GitPendingRequest): void {
        set((state) => {
          const pending = { ...state.git.pending, [requestId]: request };
          // A diff request stamps git.diff with the requested spec (text empty
          // until the result lands) so a later out-of-order diff result is
          // stale-dropped when it no longer matches (see applyGitResult).
          const diff =
            request.kind === "diff" && request.diff
              ? { path: request.diff.path, target: request.diff.target, text: "", truncated: false }
              : state.git.diff;
          return { git: { ...state.git, pending, diff, branchesError: request.kind === "branches" ? null : state.git.branchesError } };
        });
      },

      gitSetPanelOpen(open: boolean): void {
        set((state) => ({ git: { ...state.git, panelOpen: open } }));
      },

      gitSetView(view: GitPanelView): void {
        set((state) => ({ git: { ...state.git, view } }));
      },

      gitStageConfirm(intent: GitDestructiveIntent): boolean {

        // agent may be writing the same files). Refuse without touching state.
        if (get().turn.status === "running") {
          return false;
        }
        set((state) => ({ git: { ...state.git, confirm: intent } }));
        return true;
      },

      gitClearConfirm(): void {
        set((state) => ({ git: { ...state.git, confirm: null } }));
      },

      reset(): void {
        pendingSentMessages.clear();
        set((state) => ({ restoredComposerDraft: null, dismissedFailedChildReports: [], ...holdInFlightUnknown(state), promptQueue:[], queueEditDraft:null, queuePaused:false, composerRolePicker: null, contextWindowDraft: null, completedComposerImages: [], pendingComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 }));
        performReset();
        // a genuinely new session drops staged markers, the
        // boundary flags and the lifted session id along with the transcript.
        set({ hostHistoryArrived: false, lastHistoryTail: null, pendingConnectionChanges: [], sessionId: null });
        // A genuinely new session in the same tab does NOT own the prior
        // session's queued prompts (slice P7.14) — unlike the respawn path,
        // clear them outright.
        get().clearQueue();
      },

      enqueuePrompt(item: Omit<QueuedPrompt, "id">): string {
        const id = crypto.randomUUID();
        set((state) => ({
          promptQueue: [...state.promptQueue, { ...item, id }],
        }));
        return id;
      },

      editQueuedPrompt(id: string, text: string): void {
        set((state) => ({
          promptQueue: state.promptQueue.map((prompt) => (prompt.id === id && !prompt.retryOf ? { ...prompt, text } : prompt)),
          queueEditDraft: state.queueEditDraft?.id === id ? null : state.queueEditDraft,
        }));
      },

      deleteQueuedPrompt(id: string): void {
        set((state) => { const retryOf = state.promptQueue.find(prompt => prompt.id === id)?.retryOf; return { promptQueue: state.promptQueue.filter((prompt) => prompt.id !== id), queueEditDraft: state.queueEditDraft?.id === id ? null : state.queueEditDraft, ...(retryOf ? {orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === retryOf ? {...item,retryQueued:false} : item)} : {}) }; });
      },

      beginEngineSwitch(requestId: string, target: EngineSwitchTarget): number | null {
        const state = get();
        if (!state.engineSwitch || state.pendingEngineSwitch || state.connection !== "ready" || state.turn.status !== "idle" || state.queueInFlight || state.permission || state.childSurface || state.backgroundChildren.length || (state.engine?.id ?? "core") === target.engine) return null;
        const generation = state.engineSwitch.generation;
        set({ pendingEngineSwitch: { requestId, generation, target } });
        return generation;
      },

      beginOrchestrationToggle(requestId: string): string | null {
        const { orchestration, connection, turn, queueInFlight } = get();
        const protocol = orchestration.protocol;
        if (turn.status !== "idle" || queueInFlight || connection !== "ready" || !protocol?.correlatedToggle || !orchestration.available || orchestration.posture === "transitioning" || orchestration.posture === "quarantined") return null;
        set({ orchestration: { ...orchestration, posture: "transitioning", pendingToggle: { requestId, connectionId: protocol.connectionId }, observedEnabled: null } });
        return protocol.connectionId;
      },

      beginOrchestrationSubmit(requestId: string): string | null {
        const { orchestration, connection, turn, queueInFlight } = get();
        const protocol = orchestration.protocol;
        if (connection !== "ready" || !protocol?.atomicSubmit || !orchestration.available || orchestration.posture === "transitioning" || orchestration.posture === "quarantined" || turn.status !== "idle" || queueInFlight) return null;
        set({ orchestration: { ...orchestration, posture: "transitioning", pendingSubmit: requestId, observedEnabled: null } });
        return protocol.connectionId;
      },

      takeQueueHead(requestId: string): QueuedPrompt | null {
        if (get().engine?.recovery === "read_only") return null;
        if (get().orchestration.posture === "transitioning" || get().orchestration.posture === "quarantined" || get().orchestrationDeliveries.some(item => ((item.orchestrate === "enable" && (item.status === "pending" || item.status === "unknown") && !item.reviewed) || ((item.orchestrate === "enable" || item.origin === "system") && item.status === "started" && !item.terminalReason)))) return null;
        const { promptQueue, queuePaused, queueInFlight, queueEditDraft } = get();
        // Atomic double-guard: held, or a drain already in flight. Read-then-set
        // is atomic in single-threaded JS (no await between), so a re-entrant
        // subscriber fired by the set() below always observes the new inFlight
        // and bails. Checked BEFORE the pause-aware index search below — an
        // in-flight drain gates EVERY kind of item, system report included.
        if (queueInFlight !== null || promptQueue.length === 0) {
          return null;
        }
        // slice 2 (spec §4 point 2): `queuePaused` exists to hold
        // HUMAN-typed prompts after a turn ended anomalously ("don't send
        // silently after an anomaly") — a detached child's system report is
        // not that; it must still leave the queue. While paused, only the
        // EARLIEST system-origin item is eligible; while not paused, the
        // ordinary FIFO head (any kind) is. Splicing out an item from the
        // middle (rather than always shift()ing index 0) is what lets a
        // system report jump a paused, still-held user prompt WITHOUT
        // reordering the user prompts relative to each other — FIFO stays
        // intact within each kind.
        // `promptQueue.length > 0` is already guaranteed by the guard above —
        // An unpaused queue also lets system reports bypass a held head.
        const headHeld = promptQueue[0]?.orchestrate === "enable" || promptQueue[0]?.requiresRestore === true || promptQueue[0]?.id === queueEditDraft?.id;
        const heldRecovery = promptQueue[0]?.requiresRestore === true && !!(promptQueue[0]?.recoverySourceId || promptQueue[0]?.retryOf);
        const takeIndex = queuePaused ? promptQueue.findIndex((prompt) => prompt.origin === "system" && !prompt.requiresRestore && prompt.id !== queueEditDraft?.id)
          : heldRecovery ? promptQueue.findIndex(prompt => !prompt.requiresRestore && prompt.orchestrate !== "enable" && prompt.id !== queueEditDraft?.id)
          : headHeld ? promptQueue.findIndex((prompt) => prompt.origin === "system" && !prompt.requiresRestore && prompt.id !== queueEditDraft?.id) : 0;
        if (takeIndex === -1) {
          return null;
        }
        const head = promptQueue[takeIndex]!;
        if (head.orchestrate === "enable" || head.requiresRestore === true) return null;
        if (head.recoverySourceId && recoveryAdmissionBlocked(get(),head.recoverySourceId,{ignoreQueueId:head.id})) {
          set({promptQueue:promptQueue.map(item => item.id === head.id ? {...item,requiresRestore:true} : item)});
          return null;
        }
        if (head.retryOf && (!systemRetrySafe(get().orchestrationDeliveries,head.retryOf) || !get().orchestrationDeliveries.some(item => item.requestId === head.retryOf && item.retryQueued))) {
          set({promptQueue:[...promptQueue.slice(0,takeIndex),...promptQueue.slice(takeIndex+1)]});
          return null;
        }
        let end = takeIndex + 1;
        // Retries carry their own delivery fence and must remain indivisible.
        if (head.origin === "system" && !head.retryOf && !head.systemItems) {
          while (end < promptQueue.length && promptQueue[end]?.origin === "system" && !promptQueue[end]?.retryOf && !promptQueue[end]?.systemItems && promptQueue[end]?.id !== queueEditDraft?.id && !promptQueue[end]?.requiresRestore) end++;
        }
        const batch = promptQueue.slice(takeIndex, end);
        const item = batch.length > 1 ? { ...head, text: batch.map(prompt => prompt.text).join("\n\n"), systemItems: batch } : head;
        const rest = [...promptQueue.slice(0, takeIndex), ...promptQueue.slice(end)];
        const sendId = get().steerRequeueSeen.includes(head.id) ? head.id : requestId;
        set({ promptQueue: rest, queueInFlight: { requestId: sendId, item, ...(takeIndex ? { queueIndex: takeIndex } : {}) } });
        return item;
      },

      resumeQueue(): void {
        set({ queuePaused: false });
      },

      clearQueue(): void {
        set((state) => { const cancelled = new Set(state.promptQueue.flatMap(item => item.retryOf ? [item.retryOf] : [])); return { promptQueue: [], queueEditDraft: null, queuePaused: false, orchestrationDeliveries:state.orchestrationDeliveries.map(item => cancelled.has(item.requestId) ? {...item,retryQueued:false} : item) }; });
      },
    };
  });
}
