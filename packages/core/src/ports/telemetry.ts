/**
 * TelemetryPort (slice 6.6, design slice-6.6-cut.md §2-B1): a local, opt-in,
 * append-only observability sink. Records are a whitelist of structured fields.
 * Classified Codex error messages are the only error text carried; other raw
 * errors, prompts and tool contents remain excluded. Written by
 * adapters/node/node-telemetry.ts (JsonlTelemetrySink) and consumed by CLI/host
 * wiring; tool handlers cannot write to it.
 *
 * Telemetry track additions: `session_start.engine` /
 * `.parentSession`, `subagent_start.model` / `.engine`, and the envelope's
 * `sub` are all names/enums/ids by type — the privacy theorem above still
 * holds, no free-text field was added.
 *
 * addition: `subagent_end.model` (the REQUESTED child model id,
 * closing the gap where a completed child's model attribution never reached
 * this whitelist at all) and `subagent_end.responseModel` (the provider's
 * own model CLAIM, a separate id-typed datum — never free text, and never
 * conflated with `model`). Owner's ruling: the request is authoritative for
 * "which model did the child run on"; the provider's claim is kept only as
 * distinct evidence for the open z.ai accounting investigation.
 *
 * S9 addendum: `session_start.enginePreset` — an id from a closed,
 * host-validated preset table (same shape as `engine`: a name, never free
 * text). WARNING for any future reader of `mode`: the short window between
 * S5 landing and this fix shipped `session_start` records that carried an
 * engine preset id INSIDE `mode` (via an `as PermissionMode` cast) on
 * codex/claude boots. A reader of `mode` MUST check membership in
 * `PERMISSION_MODES` and treat any non-member value as absent rather than
 * trusting the type.
 */

import type { CeilingRefusalReason, CompactionPressure, FinishReason, LoopEndReason, TokenUsage } from "../types/events.js";
import type { ToolCallStatus } from "../types/tools.js";
import type { PermissionMode } from "../types/permissions.js";
import type { ReplMetrics } from "../types/subagent-card.js";

/** One JSONL line; classified Codex errors are the only error text retained. */
export type TelemetryEventRecord =
  | { t: "turn_end"; turn: number; finishReason: FinishReason }
  | {
      t: "usage";
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      /** Input tokens the provider served from its prompt cache — a SUBSET of
       *  `inputTokens`, never an addend. Absent = the provider did not report
       *  it (not a 0% hit); 0 = an honest miss. */
      cachedInputTokens?: number;
    }
  | ({ t: "tool"; tool: string; status: ToolCallStatus; durationMs: number } & Partial<ReplMetrics>)
  | { t: "loop_end"; reason: LoopEndReason; turns: number }
  | { t: "compaction_start"; trigger: "auto" | "manual"; pressure?: CompactionPressure }
  | {
      t: "compaction_end";
      ok: boolean;
      preTokens?: number;
      postTokens?: number;
      durationMs: number;
      /** Presence-only: the cycle failed or was skipped. Never text — the same
       *  event is emitted by the desktop engine taps with arbitrary
       *  transport/RPC text in `error`, so no reason text crosses this port. */
      error?: true;
      /** True when the cycle was a structural no-op (nothing to compact). */
      skipped?: true;
    }
  | { t: "microcompact"; clearedToolResults: number; savedTokens: number }
  | {
      t: "context_usage";
      estimatedTokens: number;
      budgetTokens: number;
      source: "provider" | "estimate";
      reasoningCompactorUsage?: TokenUsage[];
      reasoningCompactorStatus?: "failed" | "cancelled";
    }
  | { t: "subagent_start"; agentType: string; model?: string; engine?: string; route?: string; fallbackReason?: string }
  | {
      t: "subagent_end";
      status: "completed" | "max_turns" | "cancelled" | "error";
      turns: number;
      durationMs: number;
      /** REQUESTED child model id — same value as `subagent_start.model`. */
      model?: string;
      /** Provider's own model CLAIM — distinct from `model`. */
      responseModel?: string;
      /**
       * the child's ceiling ladder summary — rounds/granted
       * turns and, when the ladder ended on a refusal, its closed reason.
       * Numbers + the CeilingRefusalReason enum only (same footing as
       * `ceiling_refused` above): no free text crosses this port.
       */
      ceiling?: {
        rounds: number;
        grantedTurns: number;
        lastRefusal?: CeilingRefusalReason;
      };
    }
  | { t: "workflow_end"; status: "completed" | "failed" | "cancelled"; completedSteps: number; totalSteps: number; durationMs: number }
  /**
   * slice S4: a workflow step's terminal FACT — status/turns/
   * duration, and whether the step's terminal was reached without the engine
   * ever calling subagents.run (`unlaunched`). No `stepId` and no `failure`:
   * this port carries no free-form text by construction (module doc above),
   * and a step's failure reason is text (workflow/step-failure.ts's
   * StepFailure) — its durability is `history_items` (F6), not telemetry.
   */
  | {
      t: "workflow_step_end";
      status: "completed" | "max_turns" | "cancelled" | "error" | "skipped";
      turns: number;
      durationMs: number;
      unlaunched?: true;
    }
  | { t: "stream_retry"; attempt: number; maxAttempts: number; delayMs: number }
  /**
   * the degenerate-generation guard cut a turn. `channel` names
   * which of the per-turn DegenerationDetector instances fired
   * (loop/degeneration-detector.ts); `period`/`repeats` are its verdict
   * verbatim and `turn` is the cut turn's number — plain numbers/enums, same
   * footing as `stream_retry`'s counters above, never the repeated text itself.
   */
  | { t: "degeneration"; channel: "text" | "reasoning"; period: number; repeats: number; turn: number }
  /**
   * the turn-ceiling ladder refused a round. `reason` is the closed
   * CeilingRefusalReason enum (never free text), `turn`/`round` are plain
   * numbers — the telemetry face of the `ceiling_refused` AgentEvent.
   */
  | { t: "ceiling_refused"; reason: CeilingRefusalReason; turn: number; round: number }
  /**
   * a granted ladder round, projected to numbers ONLY — `remaining`/
   * `nextAction` (the model's free text) are deliberately NOT carried here.
   */
  | { t: "ceiling_grant"; round: number; granted: number; totalGranted: number }
  | { t: "error"; message?: string }
  | { t: "checkpoint_created" }
  | { t: "checkpoint_failed" }
  /**
   * the counter of consulted ask-zone decisions. Numbers, the
   * classifier's configured id and the closed decision only — never the
   * command, the classifier's reason or its score.
   */
  | {
      t: "permission_auto_decided";
      classifier: string;
      decision: "allow" | "ask";
      latencyMs: number;
      error?: true;
    };

export type TelemetryLifecycleRecord =
  | {
      t: "session_start";
      model: string;
      provider: string;
      /** Core's own permission mode. Present exactly when `engine` is
       *  absent — a codex/claude engine session has no core PermissionMode
       *  by construction (`supportsCorePermissions` is false for both), so
       *  the field is never written on an engine boot. */
      mode?: PermissionMode;
      appVersion?: string;
      /** Present only when the root Native registry exposes Code Mode. */
      codeMode?: true;
      /** Which runtime produced this session. Absent = core (the AgentLoop
       *  path) — correct by construction for every pre-existing file, since
       *  codex/claude engine boots wrote no records before this field
       *  existed. */
      engine?: "codex" | "claude" | "acp";
      /** Closed ACP profile identifier, supplied only for ACP sessions. */
      acpProfileId?: "opencode";
      /** Present exactly when `engine` is present: the engine's own
       *  permission-preset id (codex: `ask|approve-for-me|full-access|
       *  read-only`; claude: `read-only|ask|workspace`) — a name from a
       *  closed, host-validated preset table, never free text. Deliberately
       *  its own field rather than being smuggled through `mode`: the two
       *  vocabularies overlap on some ids with different semantics and must
       *  not be conflated in the type system. Precedent:
       *  `apps/desktop/src/host/session.ts`'s `SessionPersistence.touch`. */
      enginePreset?: string;
      /** Set only when this boot is a session-tier child
       *  the parent session's id, ties the child file back to its parent. */
      parentSession?: string;
    }
  | { t: "session_end" };

export type TelemetryRecord = { v: 1; ts: number; session: string; sub?: { agentType: string; model?: string } } & (
  | TelemetryEventRecord
  | TelemetryLifecycleRecord
);

export interface TelemetryStatus {
  filePath: string;
  /** Records successfully appended to the sink file. */
  written: number;
  /** Records dropped: full pending queue, oversized line, write failure, post-dispose. */
  dropped: number;
  /** Last sink write failure, for /telemetry display ONLY — never itself recorded. */
  lastWriteError?: string;
}

export interface TelemetryPort {
  /** Synchronous fire-and-forget enqueue. NEVER throws, NEVER blocks the caller;
   *  drops (dropped++) when the pending queue is full or after dispose(). */
  record(record: TelemetryRecord): void;
  status(): TelemetryStatus;
  /** Waits for currently in-flight appends to settle (does NOT close the sink —
   *  record() keeps working after flush() resolves). Bounded by the same
   *  TELEMETRY_DISPOSE_DEADLINE_MS race as dispose(); never rejects. */
  flush(): Promise<void>;
  /** Bounded flush-and-close (TELEMETRY_DISPOSE_DEADLINE_MS race); idempotent; never rejects. */
  dispose(): Promise<void>;
}
