/**
 * Core event vocabulary. ModelStreamEvent mirrors the AI SDK fullStream part
 * types translated from hyphenated to underscored names at the ModelPort
 * boundary, so nothing above the provider layer depends on SDK types.
 * AgentEvent adds loop-level events (turns, tool execution) on top.
 */

import type { ToolCallOutcome } from "./tools.js";
import type { WorkspaceTransition } from "../ports/worktrees.js";
import type { ProviderQuotaUpdate } from "../provider/quota.js";
import type { ReplCallSnapshot, ReplCallStart } from "./subagent-card.js";
import type { ReasoningSource } from "./history.js";

export interface TokenUsage {
  costUsd?: number;
  inputTokens?: number;
  /** Input tokens served from the provider prompt cache; included in inputTokens. */
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** Public endpoint facts captured from the port which completed this step. */
export interface UsageEndpointSnapshot {
  model: string;
  baseUrl: string;
  transport: import("../provider/catalog.js").ProviderTransport;
  metadata: Record<string, unknown>;
}

export type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "error"
  | "other"
  | "unknown"
  /**
   * The turn was cut by the degenerate-generation guard, not by
   * the provider: DegenerationDetector caught a tandem-repeat loop mid-stream
   * and the loop aborted the request itself. Never comes from a provider —
   * synthesized locally in agent-loop.ts alongside the `degeneration` event
   * that carries the measured period/repeats.
   */
  | "degenerate";

/** A tool invocation proposed by the model. Input is raw and unvalidated; the dispatcher validates it. */
export interface ProposedToolCall {
  /** Provider-assigned tool call id, echoed back in the tool result message. */
  id: string;
  name: string;
  input: unknown;
  /**
   * Input failed to parse at the SDK level (part.invalid) — must NOT be
   * dispatched. The loop synthesizes an invalid_input outcome and writes the
   * assistant tool_call with input sanitized to {} (design §2.9).
   */
  invalid?: { reason: string };
}

/** Events yielded by ModelPort.streamText for a single model step. */
export type ModelStreamEvent =
  | { type: "start" }
  | { type: "text_start"; id: string }
  | { type: "text_delta"; id: string; text: string }
  | { type: "text_end"; id: string }
  | { type: "reasoning_start"; id: string }
  | { type: "reasoning_delta"; id: string; text: string }
  /**
   * `providerMetadata` (merged over the block's start/delta/end) and `source`
   * are set only on a route that replays reasoning (GitHub #41).
   */
  | {
    type: "reasoning_end";
    id: string;
    providerMetadata?: Record<string, Record<string, unknown>>;
    source?: ReasoningSource;
  }
  | { type: "reasoning_replay_metadata"; id: string; providerMetadata: Record<string, Record<string, unknown>>; source: ReasoningSource }
  | { type: "tool_input_start"; id: string; toolName: string }
  | { type: "tool_input_delta"; id: string; delta: string }
  | { type: "tool_input_end"; id: string }
  | { type: "tool_call"; toolCall: ProposedToolCall }
  /**
   * `timeToFirstEventMs` is time from request start to the FIRST OUTPUT
   * TOKEN (text, reasoning or tool content — never a metadata chunk), and
   * `generationDurationMs` is the span from that token to this finish. Both
   * are absent when the step streamed no output token at all, so a consumer
   * never derives a rate from a wait it cannot attribute to generation.
   */
  | { type: "finish"; finishReason: FinishReason; usage: TokenUsage; endpointSnapshot?: UsageEndpointSnapshot; timeToFirstEventMs?: number; generationDurationMs?: number }
  /**
   * `retry` (W7b) is additive-optional terminal-retry metadata the loop
   * attaches to every passing error event: `attemptsMade` is the count of
   * `stream_retry` events already seen this turn, `maxAttempts` comes from the
   * last `stream_retry` event (absent when the turn never retried — the port
   * owns the policy, not the loop), `retryable`/`code` come from
   * `classifyProviderFailure` (provider/failure.ts), and `hadModelOutput` from
   * `isModelOutputEvent`. `code` is a plain string (not the provider/failure.ts
   * union) to keep this file free of a dependency on the provider layer.
   */
  | {
      type: "error";
      /**
       * RAW thrown value — in-process ONLY. Diagnosable at host-local sinks
       * (session.ts process log, CLI ANYCODE_DEBUG_ERRORS) but NEVER serialized
       * across a process boundary: a provider error can embed a response body or
       * auth header in its `.message`/`.stack`. Every trust-boundary surface (wire
       * serializer, CLI stdout/stream-json, renderer) renders from `safe`, never
       * this field (W7b-FIX #2).
       */
      error: unknown;
      retry?: {
        attemptsMade: number;
        /** Automatic replay stopped because text or tool output was delivered. */
        replayStopped?: "output_started";
        maxAttempts?: number;
        /**
         * Whether a MANUAL retry (W8's Try-again button) may succeed — NOT the
         * auto-retry decision (that is `isRetryableStreamError`, observable via
         * `attemptsMade`). The two intentionally diverge; see
         * `classifyProviderFailure` in provider/failure.ts.
         */
        retryable: boolean;
        hadModelOutput: boolean;
        code: string;
      };
      /**
       * Whitelist-derived redacted descriptor (`ProviderFailureSafe` in
       * provider/failure.ts) the loop attaches alongside `retry` from ONE
       * `classifyProviderFailure` call. This is the ONLY field a trust boundary
       * may surface: `message` is sanitized provider text, redacted and bounded to 300 chars,
       * `code`/`statusCode` are safe by construction. Additive-optional and typed
       * inline (string `code`, not the provider union) to keep this file free of a
       * provider-layer dependency, same precedent as `retry.code`.
       */
      safe?: { code: string; message: string; statusCode?: number };
    }
  | {
      type: "stream_retry";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      /**
       * review F5: present only on a retry that follows a
       * recovered network wait — the episode's duration (the retry fired at
       * once; `delayMs` is 0). Rendered as "now (network back after N s)",
       * never as a pending delay. Absent on every ordinary retry.
       */
      waitedMs?: number;
      /**
       * review F2: on a RECOVERY retry (waitedMs present), which
       * waiting source recovered — mirrors `waiting_for_network.waitSource`,
       * so a tab-level banner counting episodes per source decrements the
       * right one. Absent otherwise and on legacy replays.
       */
      waitSource?: "parent" | "subagent";
      /**
       * True when the abandoned attempt had already streamed assistant text or
       * reasoning: consumers must drop that partial output (it was never
       * committed and the step is re-issued from scratch). Lines already
       * emitted live (stream-json) are not retracted. Absent otherwise.
       */
      discardedOutput?: true;
      reason: string;
    }
  /**
   * the adapter parked a pre-content transient network failure and
   * is probing until the endpoint is reachable again (or the wait bound is hit,
   * which ends the turn with the original error). Emitted once per waiting
   * episode, before the probing begins. Recovery emits `network_wait_end` and
   * the usual `stream_retry`. Status only: it is not model output.
   *
   * `startedAt` and `deadlineAt` are epoch milliseconds. The deadline is a
   * wall-clock projection of the remaining cumulative monotonic wait allowance.
   * `failureCode` is the safe `classifyProviderFailure` code.
   *
   * Review F2: `waitSource` identifies WHO is waiting — the parent's own model
   * port or an inline-subagent child sharing that port. A tab-level banner
   * keyed on the flag alone flickers when parent and child park at once (the
   * first recovery clears the other's banner); consumers that show ONE banner
   * count episodes per source instead (set on +1, cleared on 0). Absent on
   * replays from before the field existed; treat absence as the parent.
   */
  | { type: "waiting_for_network"; waitSource?: "parent" | "subagent"; waitId?: string; startedAt?: number; deadlineAt?: number; failureCode?: string }
  /** Status-only end of an episode; it may be absent if the stream is disposed.
   * `failed` means the bounded cumulative wait allowance was exhausted. */
  | { type: "network_wait_end"; waitId: string; waitSource?: "parent" | "subagent"; outcome: "recovered" | "failed" | "cancelled" }
  /**
   * Provider-reported quota from response headers.
   * Emitted after a model attempt completes, at most once per attempt;
   * null-suppressed (a provider that reports nothing emits nothing). This is
   * the FIRST core-loop-emitted quota variant — the engine-external
   * `engine_quota` AgentEvent (below) serves only engine brokers
   * (Codex/Claude), never the core HTTP model port.
   */
  | { type: "provider_quota"; quota: ProviderQuotaUpdate; baseUrl: string };

/**
 * Why an auto compaction ran: `"threshold"` — the estimate reached the
 * compaction threshold; `"microcompact_stall"` — GitHub #127, microcompact
 * stopped relieving pressure between the two thresholds and escalated.
 */
export type CompactionPressure = "threshold" | "microcompact_stall";

/**
 * Why a loop stopped. `max_turns` means BUDGET EXHAUSTED — either the turn cap
 * or, for a subagent child, the wall-clock deadline (AgentLoopConfig.deadlineAt);
 * both leave a balanced history and an unfinished task, and every consumer
 * treats them identically, so they share one reason rather than splitting the
 * union across the ~10 files that map it.
 */
export type LoopEndReason = "completed" | "max_turns" | "cancelled" | "error" | "workspace_transition";

/**
 * Why the turn-ceiling ladder refused a round. Closed enum: telemetry and UI
 * project this list verbatim, never the model's free text. One refusal reason
 * per `ceiling_refused` event, emitted immediately before the paired
 * `loop_end`.
 */
export type CeilingRefusalReason =
  | "ladder_disabled"
  | "rounds_exhausted"
  | "no_successful_tool_calls"
  | "grant_budget_exhausted"
  | "window_collapsed"
  | "unreadable_verdict"
  | "verdict_rejected"
  /**
   * (adaptive mode only): the verdict was structurally readable
   * but the round just spent shows no QUALIFYING progress (zero successful
   * non-read-only tool calls) — the run is restating its plan without doing
   * work, so the budget is not "too small", the run has stalled. Distinct from
   * `no_successful_tool_calls` (the cheap pre-call gate, still emitted there
   * in ladder mode) and from `verdict_rejected` (a readable verdict rejected
   * while productive progress DID exist).
   */
  | "stalled";

/** Full event stream produced by the agent loop; superset of the model stream vocabulary. */
export type AgentEvent =
  | ModelStreamEvent
  | { type: "acp_tool_update"; toolCallId: string; input: unknown }
  | { type: "plan_update"; planId: string; entries: Array<{ content: string; status: "pending" | "in_progress" | "completed"; priority: "high" | "medium" | "low" }> }
  | { type: "claude_background_task"; taskId: string; toolCallId: string; kind: "bash" | "monitor"; description: string; startedAt: number; status: "running" | "completed" | "failed" | "stopped" | "unknown"; summary?: string; outputFile?: string; /** The CLI tracks it for a foreground call (`is_backgrounded:false`): not a background task for display. */ foreground?: true; /** Observation ended with the Claude connection. */ abandoned?: true }
  /**
   * How many agents the session's engine has working in the background. Emitted
   * today by the Claude engine, so another engine can emit the same event
   * later. `abandoned` is true when the count fell to 0 because the engine
   * process that ran them is gone, not because they finished. `settledAt` is
   * set on a drop to 0: the epoch ms at which the count really reached 0, which
   * is earlier than this event when the drop was held back to rule out a
   * transient 0 (an agent restarted right after its command ended). A consumer
   * that cares whether anyone was looking at the moment the work finished reads
   * it instead of the arrival time.
   */
  | {
      type: "engine_background_agents";
      count: number;
      abandoned: boolean;
      settledAt?: number;
      /** Counted agents whose run ended while their own background command keeps running; each restarts when the command ends. */
      waiting?: Array<{ toolCallId: string; agentType: string; description: string; startedAt: number }>;
    }
  /** Ephemeral unassigned Claude output; never a transcript or history item. */
  | { type: "claude_turn_preview"; preview: { text: string; tools: Array<{ id: string; name: string; status: "preparing" | "requested" | "completed" | "failed" }> } | null }
  | { type: "turn_start"; turn: number }
  | { type: "turn_end"; turn: number; finishReason: FinishReason }
  /**
   * a user frame injected between steps of the
   * running turn at the single legal seam (all of the step's tool results
   * appended, loop continuing — never between a tool_call and its result).
   * Additive: rides the existing agent_event envelope on the desktop wire
   * (sanitizeAgentEvent passes non-error variants through unchanged), same
   * precedent as `ceiling_grant`. `step` is the ordinal of the step whose
   * results precede the frame; `text` is the frame verbatim so a transcript
   * can render it without correlation. The core loop emits it ONLY from the
   * flush of a `queueInjection` slot.
   */
  | { type: "user_injected"; step: number; text: string }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; input: unknown }
  | { type: "tool_result"; outcome: ToolCallOutcome }
  | ({ type: "repl_call_start"; toolCallId: string } & ReplCallStart)
  | { type: "repl_call_end"; toolCallId: string; callId: string; outcome: ReplCallSnapshot }
  | { type: "todo_reminder_state"; count: number; threshold: number }
  | { type: "workspace_transition"; transition: WorkspaceTransition }
  | {
      type: "loop_end";
      reason: LoopEndReason;
      turns: number;
      /** True only for a READABLE turn-cap verdict done:true; unreadable/refused leaves it unset. */
      declaredDoneAtCeiling?: boolean;
    }
  /**
   * `trigger: "auto"` is the threshold-driven compaction the loop runs
   * inside a turn; `"manual"` is a user-initiated one, reaching the same
   * cycle through `AgentLoop.compactNow` — from the CLI's `/compact`
   * (cli/commands.ts) and from the desktop's Compact slash-menu row
   * (host/session.ts's `compact_request`). `pressure` is set on auto runs
   * only and says why the auto run fired (GitHub #127).
   */
  | { type: "compaction_start"; trigger: "auto" | "manual"; pressure?: CompactionPressure }
  /**
   * GitHub #36: the outcome carries what the row needs to show WHAT survived
   * the swap, not just how the meter moved — the summary text that now stands
   * in for the compacted prefix (`summary`), the id of the persisted history
   * item holding it (`summaryItemId`, the durable link a resumable transcript
   * can follow), the instruction the summarizing model was given (`prompt`) and
   * the model itself (`model`), when the port exposes one. All four are
   * additive-optional: a pre-#36 core event, or a foreign engine that compacts
   * natively without exposing a summary, simply carries none of them.
   */
  | {
      type: "compaction_end";
      ok: boolean;
      preTokens?: number;
      postTokens?: number;
      durationMs: number;
      error?: string;
      /**
       * True when the cycle was a structural NO-OP — nothing to compact (an
       * empty prefix, or an already fully summarized one). Not a failure: no
       * model call happened and the history is untouched, and `error` states
       * the reason in plain words for a reader. Consumers use this to say so
       * once and plainly instead of framing it as a refusal (UI audit v0.0.49
       * §C3: the headline sentence, not "Compaction not applied: compaction
       * skipped: …", and not a second toast beside the transcript row).
       */
      skipped?: true;
      /** Model-visible summary installed as the new history head (success only). */
      summary?: string;
      /** Id of the `compact_summary` history item that holds `summary`. */
      summaryItemId?: string;
      /** Instruction sent to the summarizing model (core-engine compaction). */
      prompt?: string;
      /**
       * Constructed-port model id of the summarizing call, when known. Present
       * on FAILED calls too — the model that was asked is known before the
       * call fails, and a row that reports a failure must say who was asked.
       */
      model?: string;
      /**
       * Id of the durable presentation record the host wrote for this outcome
       * (GitHub #36). HOST-stamped, absent on the engine's own event: it is the
       * join key between the live row and the one hydration restores, so a
       * reconnect patches the row in its original position instead of adding a
       * second copy of the same compaction.
       */
      recordId?: string;
    }
  | { type: "microcompact"; clearedToolResults: number; savedTokens: number }
  /**
   * One granted extension of the turn ceiling (cut-1). Additive: it
   * rides the existing agent_event envelope on the desktop wire with no
   * protocol change (protocol.ts projects new AgentEvent variants
   * automatically), same precedent as `engine_notice` above. Emitted ONLY when
   * a grant was actually issued — a refused round instead emits the paired
   * `ceiling_refused` event below. `round` counts from 1
   * and never exceeds MAX_CEILING_ROUNDS; `totalGranted` is the running sum of
   * turns this session's ladder has handed out (bounded by the loop's
   * maxGrantedTurns); `remaining`/`nextAction` come verbatim from the model's
   * structured verdict.
   */
  | {
      type: "ceiling_grant";
      round: number;
      granted: number;
      totalGranted: number;
      remaining: string[];
      nextAction?: string;
      /**
       * which grant path produced this round — the
       * decreasing ladder (default) or the progress-scaled adaptive mode
       * (CeilingConfig.adaptive). Additive-optional: absent on replays from
       * before the field existed, which reads as the legacy ladder path.
       */
      mode?: "ladder" | "adaptive";
      /**
       * the per-round activity measures the gate ran on —
       * `successfulToolCalls` counts every successful call, `productiveToolCalls`
       * only the non-read-only ones (a file read alone is not progress).
       * Numbers only, no model text. Additive-optional, same replay rule.
       */
      progress?: { successfulToolCalls: number; productiveToolCalls: number };
    }
  /**
   * One refused round of the turn-ceiling ladder. Emitted exactly
   * once per refusal, immediately before the paired `loop_end` (which still
   * carries `reason: "max_turns"`), same additive precedent as `ceiling_grant`
   * above. `turn` is the number of COMPLETED turns at the refusal — the same
   * number the paired `loop_end.turns` reports (the caller passes turn-1 while
   * the turn being attempted never started). `round` is ceilingRounds+1: it
   * equals MAX_CEILING_ROUNDS+1 on the rounds_exhausted refusal, 1 when the
   * ladder was disabled. A readable done:true verdict is event-free — the
   * ladder accepted the finish, and only `loop_end` fires.
   */
  | { type: "ceiling_refused"; reason: CeilingRefusalReason; turn: number; round: number }
  /** Emitted after each finish (design §2.5): provider usage wins over the local estimate. */
  | {
      type: "context_usage";
      /** Separately billed reasoning compactor calls for this response. */
      reasoningCompactorUsage?: TokenUsage[];
      reasoningCompactorStatus?: "failed" | "cancelled";
      estimatedTokens: number;
      budgetTokens: number;
      source: "provider" | "estimate";
    }
  /**
   * The degenerate-generation guard caught a tandem-repeat loop
   * mid-stream and cut the turn. Additive: rides the existing agent_event
   * envelope on the desktop wire with no protocol change (protocol.ts
   * projects new AgentEvent variants automatically), same precedent as
   * `ceiling_grant` above. `channel` names which of the two per-turn
   * DegenerationDetector instances fired (loop/degeneration-detector.ts);
   * `period`/`repeats` are its verdict verbatim. Emitted ONLY on an
   * unsupervised turn where the guard actually acted — a supervised root
   * (ceiling.supervisedRoot() === true) ignores the same verdict entirely, so
   * no event and no abort. The turn's own `turn_end.finishReason` carries the
   * matching `"degenerate"` FinishReason for consumers that only look there.
   */
  | { type: "degeneration"; channel: "text" | "reasoning"; period: number; repeats: number; turn: number }
  // Subagent coarse-progress events (Phase 3, design §3.3). Additive: they ride
  // the existing agent_event envelope on the desktop wire with no protocol
  // change. The full child result arrives in the Agent tool's tool_result;
  // these carry only the toolCallId + counters (no nested stream forwarding).
  | {
      type: "subagent_start";
      toolCallId: string;
      agentType: string;
      description: string;
      /** A native Claude agent confirmed to be working in the background. */
      claudeBackground?: { startedAt: number; revived?: true };
      /**
       * REQUESTED child model id (request override, else the persona's own
       * `model:`) — what we put in the request, not the constructed port's
       * own identity (reversing the previous port-identity readback;
       * see `subagent_end.model` below for the same field on the other end
       * of a run). Absent ⇒ the child inherited the parent's model.
       */
      model?: string;
      /**
       * The model the PARENT was running when this child was spawned —
       * present only alongside an absent `model`, i.e. for a child that
       * inherited the parent's port. `model` keeps its meaning (what
       * we asked for), while this records the fact the persisted card needs
       * later: after a model switch or a session resume, the child's card
       * must keep showing the model it actually ran on rather than whatever
       * the parent is on now. Additive-optional; absent on replays from
       * before this field existed.
       */
      parentModel?: string;
      /**
       * Set only for an engine persona (md-profile `engine:`) — a one-shot
       * foreign CLI run (Codex or Claude Code) in place of an in-process
       * child (mirrors SubagentProgress's `start` variant, ports/subagent.ts).
       * Additive: absent on a replay from before this field existed, which
       * falls back to legacy (engine-agnostic) rendering — never infer the
       * engine from `agentType` (R5, wave2-cut §5.4).
       */
      engine?: "codex" | "claude";
      /**
       * §3.10: set when the spawn used a ROLE ROUTE entry — the
       * host's entryKey(role, entry) identity (e.g. "executor|codex|"). Lets
       * telemetry correlate a spawn with its route chain position without
       * carrying the whole entry. Additive-optional: absent for every
       * non-routed spawn (the overwhelming majority) and on replay from
       * before this field existed.
       */
      route?: string;
      /**
       * §3.10: set when the spawn ran on a NON-PRIMARY route
       * entry (spawn-time health skip or a respawn) — the short skip reason
       * (e.g. "quota"). Absent on primary-entry runs; never task-failure
       * text (fallbacks are infrastructure-only, §2.7).
       */
      fallbackReason?: string;
    }
  | {
      type: "subagent_progress";
      toolCallId: string;
      turns: number;
      toolCalls: number;
      lastTool?: string;
      /**
       * the provider's own model claim, live (first response frame
       * onward). Same semantics as `subagent_end.responseModel` — a claim, never
       * proof of serving, never merged into `model`. Absent until observed.
       */
      responseModel?: string;
    }
  | {
      type: "subagent_end";
      toolCallId: string;
      status: "completed" | "max_turns" | "cancelled" | "error";
      /** Claude stopped tracking this card before the actual agent outcome arrived. */
      claudeProvisional?: "owner-ended" | "snapshot-omitted";
      turns: number;
      /**
       * The run's exact final tool-call count (mirror of the terminal
       * outcome's own counter). `subagent_progress` frames are throttled on
       * the session tier (a leading-edge 1000 ms boundary) and the inline
       * runner's last frame can equally predate the final call, so the
       * settle is the only report guaranteed to be exact — a card that reads
       * only the progress stream would keep a lower count forever.
       * Additive-optional: absent on legacy replays and for consumers that
       * never measured one (Codex collaboration cards, engine children),
       * in which case the last known progress count stands.
       */
      toolCalls?: number;
      durationMs: number;
      /**
       * Count of subagent_activity events the runner withheld past
       * SUBAGENT_ACTIVITY_MAX_EVENTS this run (slice S1 W2, CUT-S1
       * §0.5). Additive-optional: absent on a replay from before this field
       * existed (falls back to the pre-S1 "silently bounded" behavior), and
       * absent whenever the run never actually crossed the cap. Feeds the
       * persisted card's honest `activity.dropped` count alongside the
       * reducer's own ring/byte-cap evictions (card-snapshot.ts).
       */
      activitySuppressed?: number;
      /**
       * REQUESTED child model id — same value and precedence as
       * `subagent_start.model` above, echoed again here so a
       * completed run's `subagent_end` record is self-describing on its own,
       * without needing to correlate back to an earlier `subagent_start`
       * line (telemetry's whitelist projection carries no toolCallId to join
       * on). Absent ⇒ the child inherited the parent's model.
       */
      model?: string;
      /**
       * Provider-reported model id observed on the child's port after its
       * final model call (including the wrap-up rescue call). Absent for
       * engine children, session-tier children that inherited or share a
       * port (a DEDICATED core session child can carry a known claim read
       * off its own port at terminal), children that inherited the
       * parent's port, and providers that expose no raw claim. This is the
       * provider's CLAIM, not proof of serving — a SEPARATE datum from
       * `model` above (owner's ruling: the request, not the
       * provider's claim, decides "which model did the child run on"); kept
       * distinct because it is the only instrument for the open z.ai
       * accounting investigation.
       */
      responseModel?: string;
      /**
       * Set only for an engine persona (md-profile `engine:`) — mirrors
       * `subagent_start.engine` above and SubagentProgress's `end` variant
       * (ports/subagent.ts). Additive-optional: absent on legacy replays;
       * never inferred from `agentType`.
       */
      engine?: "codex" | "claude";
      /**
       * Present only when the child's final turn_end carried finishReason
       * "length" — the report was cut by the model's output-token ceiling.
       * Additive-optional: absent on legacy replays and runs whose final
       * turn ended normally; never inferred from other fields.
       */
      finalTurnFinishReason?: "length";
      /**
       * the child's turn-ceiling summary, folded from its own
       * ceiling_grant/ceiling_refused events — `rounds` = granted rounds,
       * `grantedTurns` = their turn sum, `lastRefusal` = the reason of the
       * refusal that ended the ladder (if it ended on one). Numbers and the
       * closed CeilingRefusalReason enum only — no model text, so every
       * consumer (telemetry included) can carry it verbatim. Absent when the
       * child never tripped the ceiling at all; `lastRefusal` alone is absent
       * when the child exhausted its turns without a refusal event (a plain
       * cap trip on a disabled ladder).
       */
      ceiling?: {
        rounds: number;
        grantedTurns: number;
        lastRefusal?: CeilingRefusalReason;
      };
    }
  /**
   * Permission-broker gate crossing for a session-tier subagent (
   * CUT-S2 §2.2/§0.8). Additive-optional: rides the existing agent_event
   * envelope on the desktop wire with no protocol change (mirrors
   * subagent_start/progress/end's precedent), and is a structured-clone
   * passthrough — the wire format is unaffected. ONLY a session-tier
   * `Agent` call ever produces it (bridged from SubagentProgress's
   * `attention` variant, ports/subagent.ts); an inline subagent never does.
   * The S1 durable-card reducer (subagents/card-snapshot.ts) treats this as
   * a no-op for the PERSISTED snapshot — attention is transient live-only
   * state, not part of the terminal record (CUT-S1 §2.1).
   */
  | { type: "subagent_attention"; toolCallId: string; waiting: boolean }
  /**
   * Stall report (slice 1, subagents/stall-clock.ts). REPORTS ONLY —
   * the child keeps running; nothing about this event ever kills, aborts or
   * ends the loop. Fired at most once per unbroken silent stretch past
   * SUBAGENT_STALL_TIMEOUT_MS (re-armed only by a genuine later sign of life),
   * for either subagent tier. `agentType`/`description` ride the event itself
   * (not just correlated via toolCallId) so a consumer never has to join back
   * to an earlier subagent_start record to read what stalled — same
   * self-describing precedent as `subagent_end.model`.
   * `waitingForApproval` is always false as produced by SubagentStallClock: a
   * report is only ever emitted while UNPAUSED (an unanswered permission ask
   * pauses the detector rather than ever producing a report for it) — the
   * field still rides the wire so a consumer never special-cases its absence.
   */
  | {
      type: "subagent_stalled";
      toolCallId: string;
      agentType: string;
      description: string;
      /** Ms since the child's last confirmed sign of life (excludes any paused/waiting-for-human interval). */
      silentMs: number;
      /** Last tool name / activity label observed before the silence began, if any. */
      lastActivity?: string;
      waitingForApproval: boolean;
    }
  // Per-child-tool activity (Phase 7 slice P7.18/F16b). Additive: rides the same
  // agent_event envelope on the desktop wire with no protocol change (protocol.ts
  // projects new AgentEvent variants automatically). One bounded one-liner per
  // child tool call for the live activity feed — `summary` is pre-capped and
  // sanitized (never raw child input); still no nested child-stream forwarding.
  | { type: "subagent_activity"; toolCallId: string; toolName: string; summary: string }
  // Workflow coarse-progress events (Phase 3 slice 3.4, design §2.3). Additive:
  // they ride the same agent_event envelope on the desktop wire with no protocol
  // change (protocol.ts projects new AgentEvent variants automatically). Coarse

  // progress surfaces as workflow_step_progress, not subagent_*.
  // this event says the run has a valid graph and WILL settle with
  // one workflow_step_end per step — it does NOT say any child has launched.
  // A step's actual launch is workflow_step_running (post-semaphore); a step
  // whose terminal is reached without the engine ever calling subagents.run
  // carries `unlaunched: true` on its own workflow_step_end instead.
  | {
      type: "workflow_start";
      toolCallId: string;
      workflow: string;
      totalSteps: number;
      /**
       * slice S3: the run's step graph (id/agentType/dependsOn), so
       * the desktop card can hold and order all N steps before the first
       * `workflow_step_start` arrives, rather than discovering steps one at a
       * time in event-ARRIVAL order.
       *
       * Shape duplicated from `ports/workflow.ts`'s `WorkflowStepGraphNode`
       * rather than imported: `ports/workflow.ts` already imports `TokenUsage`
       * FROM this file (for `WorkflowProgress`'s usage fields), so importing
       * `WorkflowStepGraphNode` back here would close a cycle between
       * `types/events.ts` and `ports/workflow.ts`. Both fields are
       * `import type`-only today, which TS tolerates, but this package's
       * layering elsewhere (e.g. workflow/engine.ts's own header comment)
       * treats ports/types as a one-way arrow — keeping this inline avoids
       * relying on TS's tolerance for a cycle the rest of the codebase
       * otherwise avoids.
       */
      steps: readonly { id: string; agentType: string; dependsOn?: readonly string[] }[];
    }
  | { type: "workflow_step_start"; toolCallId: string; stepId: string; agentType: string }
  // slice S3: the step's REAL (post-semaphore) start, distinct from
  // workflow_step_start above — that one fires the instant a step becomes
  // ready, BEFORE it may have to wait behind the shared subagent semaphore.
  // A step carrying workflow_step_start but no workflow_step_running yet is
  // honestly "queued", not "running": a client-side guess from dependsOn
  // alone cannot tell the two apart (engine.ts emits step_start before ever
  // calling subagents.run).
  | { type: "workflow_step_running"; toolCallId: string; stepId: string }
  | {
      type: "workflow_step_progress";
      toolCallId: string;
      stepId: string;
      turns: number;
      toolCalls: number;
      lastTool?: string;
      /**
       * slice S2: the step's token spend, cumulative since that step
       * started. The receiver REPLACES its stored value rather than adding, so
       * a dropped or duplicated event leaves the total intact. Absent means the
       * tier reported no spend at all — not that the step spent nothing.
       */
      usage?: TokenUsage;
    }
  // Per-step tool activity (slice S1). The workflow mirror of
  // `subagent_activity` above, and additive in the same way. Before this
  // variant a workflow run was a black box: `workflow_step_progress` carries
  // counters only, so the parent could see THAT a step had made 7 tool calls
  // but never WHICH. One lane per RUN, not per step — hence `stepId` on every
  // row (WorkflowProgress's own "step_activity" doc has the rationale).
  | { type: "workflow_step_activity"; toolCallId: string; stepId: string; toolName: string; summary: string }
  | {
      type: "workflow_step_end";
      toolCallId: string;
      stepId: string;
      status: "completed" | "max_turns" | "cancelled" | "error" | "skipped";
      turns: number;
      durationMs: number;
      /** slice S2: the step's final spend, from its SubagentOutcome. */
      usage?: TokenUsage;
      /**
       * present only for a step that did not complete. Shape
       * duplicated from `workflow/step-failure.ts`'s `StepFailure` rather than
       * imported, for the same reason `workflow_start`'s `steps` field above
       * duplicates `WorkflowStepGraphNode`: `workflow/step-failure.ts` imports
       * `WorkflowStepOutcome` from `ports/workflow.ts`, which itself imports
       * `TokenUsage` FROM this file, so importing `StepFailure` back here
       * would close a three-hop type-only cycle through this file.
       */
      failure?: { kind: "error" | "degenerate" | "max_turns"; text: string; truncated: boolean };
      /** Mirrors WorkflowStepOutcome.unlaunched: the step's terminal was reached without the engine ever calling subagents.run. */
      unlaunched?: true;
    }
  | {
      type: "workflow_end";
      toolCallId: string;
      status: "completed" | "failed" | "cancelled";
      completedSteps: number;
      totalSteps: number;
      durationMs: number;
    }
  // Checkpoint coarse events (Phase 4 slice 4.7, design §2.3). Additive: they
  // ride the existing agent_event envelope on the desktop wire with no protocol
  // change (protocol.ts projects new AgentEvent variants automatically). They
  // surface only when the wiring supplied a capturer (prod REPL); the desktop
  // host and headless print never do, so these are dormant by construction.
  | { type: "checkpoint_created"; id: string; label: string }
  | { type: "checkpoint_failed"; reason: string }
  /**
   * Stage 1: one consulted ask-zone decision. Emitted by the
   * dispatcher for every Bash ask the classifier was consulted on: `allow`
   * skipped the broker; `ask` went to the broker (by verdict, or by `error`
   * when the classifier failed, timed out or answered badly). Additive: absent
   * unless a classifier is configured. The text fields are the classifier's
   * own (`reason`), never the command; telemetry drops `reason` entirely.
   */
  | {
      type: "permission_auto_decided";
      toolCallId: string;
      toolName: string;
      classifier: string;
      decision: "allow" | "ask";
      reason: string;
      score?: number;
      latencyMs: number;
      error?: string;
    }
  /**
   * External-engine notice (codex-fixes, cut §2(i)/§3.4): a warning,
   * retry, or informational notice from an engine that owns its own runtime
   * outside AnyCode's core loop (e.g. Codex app-server auth/quota/network
   * retries). Additive — the core loop itself NEVER emits this variant, so
   * every existing scripted-model-port core-loop test sequence is unaffected
   * (cut §7 test-hazard #3); only an external engine's own translator
   * constructs one.
   */
  | { type: "engine_notice"; level: "warning" | "retry" | "info"; message: string }
  /**
   * External-engine subscription quota snapshot (codex-profiles cut §3.4/§6):
   * pushed live during a turn AND as a boot snapshot. Additive — the core
   * loop NEVER emits this variant (same test-hazard #3 discipline as
   * `engine_notice` above, restated at codex-profiles cut §3.4); only
   * Codex's own translator constructs one, from `account/rateLimits/read`
   * (pull) or `account/rateLimits/updated` (push, sparse-merged before this
   * event is built — see shared/codex-quota.ts's `mergeCodexRateLimits`).
   */
  | { type: "engine_quota"; quota: CodexRateLimitsWire }
  /**
   * External-engine cumulative session token usage (codex-profiles cut
   * §3.4/§5.3). SEMANTICS ARE REPLACE, NOT ACCUMULATE: `thread/tokenUsage/
   * updated.total` on the Codex wire is ALREADY cumulative, whereas the
   * store's `accumulateSessionTokens` (store.ts) SUMS every `finish` event it
   * receives — reusing `finish`'s accumulate path for an already-cumulative
   * number would double (then triple, then quadruple...) the displayed
   * total. This is a DELIBERATELY SEPARATE event variant so the store can
   * dispatch it to a distinct, non-accumulating reducer path instead of
   * silently reusing `finish`'s. Additive — the core loop NEVER emits this
   * variant (same test-hazard #3 discipline as `engine_notice`/
   * `engine_quota` above); only Codex's own translator constructs one.
   */
  | {
      type: "engine_session_tokens";
      input: number;
      output: number;
      total: number;
      cachedInput?: number;
      reasoningOutput?: number;
    }
  /**
   * Preview-window console/pageerror forward (night-track wave-1 cut
   * §2.3/§2.4): additive AgentEvent variant the core loop never emits — only
   * the desktop host's preview control-plane bridge (apps/desktop/src/host/
   * index.ts) constructs one, translating a main-process `PREVIEW_EVENT_TYPE`
   * control message (apps/desktop/src/shared/preview.ts) as it crosses into
   * the outbound wire. NOT scoped to any turn: a preview window can emit
   * console output long after its opening turn ended, or with no turn ever
   * having run at all — the renderer's turn-scoped drop guard exempts this
   * variant by type (same exemption shape as `context_usage`, store.ts).
   * `suppressed` is present ONLY on a pure throttle-window summary (every
   * entry in that window was dropped, main's forwarding cap is ≤20 forwarded
   * per preview per rolling 10s); a normal forwarded entry never carries it.
   * `message` is pre-capped to 500 chars main-side.
   */
  | {
      type: "preview_console";
      previewId: string;
      level: "log" | "warn" | "error" | "pageerror";
      message: string;
      suppressed?: number;
    }
  /**
   * review F2: ONE completed model round on an external engine
   * whose native "turn" is coarser than a model round. Claude Code emits a
   * `message_start` stream event exactly once per assistant message; every
   * other engine-visible boundary (turn_start/turn_end) fires once per
   * runTurn — so a claude child session running 40 model rounds inside one
   * runTurn reported "1 turn" to its parent, and the parent's
   * approaching-turn-budget latch (which compares that count against the
   * child's cap) could never fire. Additive: the core loop NEVER emits this
   * variant (same test-hazard #3 discipline as `engine_notice`/
   * `engine_quota`/`engine_session_tokens` above); only the Claude engine's
   * own translator constructs one, per assistant message seen. No payload
   * beyond the marker: the consumer that needs a COUNT keeps its own tally,
   * exactly like it tallies turn_end today.
   */
  | { type: "engine_model_round" };

/**
 * Wire shape of a Codex quota/rate-limit snapshot, as carried by
 * `engine_quota` above. Structurally identical to (and kept in sync with)
 * `apps/desktop/src/shared/codex-quota.ts`'s `CodexRateLimits` — redeclared
 * here rather than imported so `packages/core` never depends on
 * `apps/desktop`'s shared layer (the desktop shell depends on core, never
 * the reverse). `byLimitId` is recursive (self-referential minus itself),
 * mirroring the wire's multi-bucket view.
 */
export interface CodexRateLimitsWire {
  primary?: { usedPercent: number; family?: string; windowDurationMins?: number | null; resetsAt?: number | null } | null;
  secondary?: { usedPercent: number; family?: string; windowDurationMins?: number | null; resetsAt?: number | null } | null;
  governing?: { usedPercent: number; family: string; resetsAt?: number | null } | null;
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string | null } | null;
  planType?: string | null;
  limitName?: string | null;
  byLimitId?: Record<string, Omit<CodexRateLimitsWire, "byLimitId">>;
  observedAt: string;
}
