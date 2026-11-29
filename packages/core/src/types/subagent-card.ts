/**
 * Persisted subagent card snapshot (slice S1, CUT-S1 §2.1). Chosen
 * storage shape: a versioned terminal snapshot riding the paired tool_result's
 * `presentation` field — no SQLite migration in S1 (CUT-S1 §0.1).
 *
 * Pure types, no imports from tools/events: `types/tools.ts` imports THIS
 * file for `ToolResult.presentation`, so importing back would create a cycle.
 */

import type { WorkflowCardSnapshotV1 } from "./workflow-card.js";

/** Terminal status of a settled subagent — same union as SubagentOutcome["status"]. */
export type SubagentCardFinalStatus = "completed" | "max_turns" | "cancelled" | "error";

export interface SubagentCardActivityEntry {
  /** <= SUBAGENT_ACTIVITY_TOOL_NAME_MAX_CHARS (80 code points), sanitized at the tools/agent.ts bridge. */
  toolName: string;
  /** <= SUBAGENT_ACTIVITY_SUMMARY_MAX_CHARS (160 code points), sanitized at the same bridge. */
  summary: string;
}

/**
 * S1 only ever produces `{kind:"inline"}`. The `session` variant is the S2
 * contract (child-session addressing `(parentSessionId, spawnToolCallId)`,
 * S2-memo §4) — reserved here so S1's shape does not need to change under S2.
 */
export type SubagentCardTarget =
  | { kind: "inline" }
  | { kind: "session"; childSessionId: string; parentSessionId: string; spawnToolCallId: string };

export interface SubagentCardSnapshotV1 {
  kind: "subagent";
  version: 1;
  target: SubagentCardTarget;
  /** When a Claude CLI task that ran in the background was started. */
  claudeBackgroundStartedAt?: number;
  identity: {
    agentType: string;
    description: string;
    /** null = the child inherited the parent's model. */
    model: string | null;
    /**
     * For an inherited child (`model: null`): the model the PARENT was running
     * at spawn, so a card rendered later (after a model switch or a session
     * resume) shows what this child actually ran on instead of the parent's
     * current model. Absent on legacy snapshots and on children that named
     * their own model.
     */
    parentModel?: string;
    engine: "codex" | "claude" | null;
  };
  counters: { turns: number; toolCalls: number; lastTool: string | null };
  activity: {
    /** <= SUBAGENT_CARD_ACTIVITY_RING, oldest-first. */
    entries: SubagentCardActivityEntry[];
    /** Ring-cap evictions + byte-cap evictions + the source's activitySuppressed. */
    dropped: number;
  };
  /**
   * REQUIRED (CUT-S1 §0.4): a persisted snapshot is only ever written once the
   * Agent tool call has settled, so a durable record without a terminal status
   * would be a contradiction. Nullable `final` lives only in the internal
   * accumulator (SubagentCardAccumulator), never in this persisted shape.
   */
  final: {
    status: SubagentCardFinalStatus;
    durationMs: number;
    /** A Claude CLI task can still report its real outcome after this provisional end. */
    claudeProvisional?: "owner-ended" | "snapshot-omitted";
    /**
     * Provider-reported model id observed on the child's port (raw wire
     * claim, not SDK-derived echo). Absent on legacy snapshots, engine
     * children, session-tier children, inherited-port children, and
     * providers exposing no raw claim. This is the provider's CLAIM,
     * not proof of serving.
     */
    responseModel?: string;
    /**
     * Present only when the child's final turn_end carried finishReason "length" —
     * the report was cut by the model's output-token ceiling. Absent on legacy
     * snapshots and runs whose final turn ended normally.
     */
    finalTurnFinishReason?: "length";
  };
  /** Reserved for S2 (the "waiting for permission" badge). S1 never writes or reads this. */
  attention?: "waiting_permission";
}

export type ReplToolName = "Read" | "Write" | "Edit" | "Glob" | "Grep" | "Bash";

export interface ReplCallInput {
  /** Bounded input fields. A truncated Edit/Write can still render a partial diff. */
  fields: Record<string, unknown>;
  truncated?: true;
}

export interface ReplCallStart {
  callId: string;
  toolName: ReplToolName;
  input: ReplCallInput;
}

export interface ReplCallSnapshot extends ReplCallStart {
  status: "success" | "error" | "invalid_input" | "denied" | "timed_out" | "cancelled" | "max_turns";
  durationMs: number;
  outputPreview?: string;
}

export interface ReplSnapshot {
  code: string;
  calls: ReplCallSnapshot[];
}

export type ReplEndReason = "ok" | "syntax" | "uncaught" | "denied" | "cancelled" | "limit" | "stalled";

export interface ReplMetrics {
  nestedCalls: number;
  nestedByTool: Partial<Record<ReplToolName, number>>;
  endReason: ReplEndReason;
  activeJsMs: number;
}

/** Envelope on a tool result. Extensible: other presentation kinds (e.g. workflow cards) add sibling keys later. */
export interface ToolResultPresentation {
  subagent?: SubagentCardSnapshotV1;
  /** Native agent launch recorded before its terminal event. */
  subagentOutcomePending?: true;
  /** Native task launch that owns this Bash tool result. */
  claudeBashLaunch?: string;
  /** Last observed outcome of a Claude CLI Bash task that ran in the background. */
  claudeBashOutcome?: { status: "completed" | "failed" | "stopped" | "unknown"; summary?: string };
  /**
   * GitHub #17 slice D: this Agent call DISPATCHED a child that
   * keeps running in the background — an admission/handoff, not a finished
   * review. Deliberately NOT a terminal SubagentCardSnapshotV1: a persisted
   * "completed" card for unfinished work would be a lie, and the renderer's
   * background-agents strip is the live view for this child. `reason`
   * distinguishes an explicitly detached call from a synchronous one that
   * waited out its join budget.
   */
  subagentHandoff?: {
    target: Extract<SubagentCardTarget, { kind: "session" }>;
    reason: "requested" | "join_budget";
  };
  /** slice S5: the workflow tool's own persisted card, riding the same envelope. */
  workflow?: WorkflowCardSnapshotV1;
  repl?: ReplSnapshot;
}
