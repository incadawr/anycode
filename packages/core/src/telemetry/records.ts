/**
 * records.ts (slice 6.6, design slice-6.6-cut.md §2-B2): the whitelist
 * projection AgentEvent -> telemetry record, and the tap closure that wires a
 * TelemetryPort into AgentLoopConfig.eventTap.
 */

import type { AgentEvent } from "../types/events.js";
import type { TelemetryEventRecord, TelemetryPort } from "../ports/telemetry.js";
import type { ReplEndReason, ReplToolName } from "../types/subagent-card.js";

const REPL_TOOLS: readonly ReplToolName[] = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"];
const REPL_END_REASONS: readonly ReplEndReason[] = ["ok", "syntax", "uncaught", "denied", "cancelled", "limit", "stalled"];

/** Pure whitelist projection AgentEvent -> telemetry record (slice 6.6).
 *  Fields are copied ONE BY ONE and never spread from the event; every event
 *  variant not listed — including any FUTURE variant — maps to null
 *  (fail-closed). Text-bearing fields (deltas, inputs, outputs, error
 *  messages, descriptions, labels, retry reasons, workflow names) are
 *  deliberately dropped, except classified Codex error messages. */
export function telemetryRecordFor(event: AgentEvent): TelemetryEventRecord | null {
  switch (event.type) {
    case "turn_end":
      return { t: "turn_end", turn: event.turn, finishReason: event.finishReason };
    case "finish":
      return {
        t: "usage",
        inputTokens: event.usage.inputTokens,
        outputTokens: event.usage.outputTokens,
        totalTokens: event.usage.totalTokens,
        // Copied only when reported: an absent key reads "not reported",
        // never a 0% cache hit.
        ...(event.usage.cachedInputTokens !== undefined ? { cachedInputTokens: event.usage.cachedInputTokens } : {}),
      };
    case "tool_result": {
      const record: Extract<TelemetryEventRecord, { t: "tool" }> = {
        t: "tool",
        tool: event.outcome.toolName,
        status: event.outcome.status,
        durationMs: event.outcome.durationMs,
      };
      const metrics = event.outcome.result?.replMetrics;
      if (record.tool === "REPL" && metrics !== undefined && REPL_END_REASONS.includes(metrics.endReason)) {
        record.nestedCalls = metrics.nestedCalls;
        record.nestedByTool = {};
        for (const tool of REPL_TOOLS) {
          const count = metrics.nestedByTool[tool];
          if (count !== undefined) record.nestedByTool[tool] = count;
        }
        record.endReason = metrics.endReason;
        record.activeJsMs = metrics.activeJsMs;
      }
      return record;
    }
    case "loop_end":
      return { t: "loop_end", reason: event.reason, turns: event.turns };
    case "compaction_start":
      return { t: "compaction_start", trigger: event.trigger, ...(event.pressure ? { pressure: event.pressure } : {}) };
    case "compaction_end":
      return {
        t: "compaction_end",
        ok: event.ok,
        preTokens: event.preTokens,
        postTokens: event.postTokens,
        durationMs: event.durationMs,
        // Presence-only: the same AgentEvent reaches this mapper from the
        // desktop engine taps, whose messages are arbitrary transport/RPC
        // text — no reason text crosses this port (the reason's durable home
        // is the transcript row, not telemetry).
        ...(event.error !== undefined ? { error: true as const } : {}),
        ...(event.skipped !== undefined ? { skipped: true as const } : {}),
      };
    case "microcompact":
      return {
        t: "microcompact",
        clearedToolResults: event.clearedToolResults,
        savedTokens: event.savedTokens,
      };
    case "context_usage":
      return {
        t: "context_usage",
        estimatedTokens: event.estimatedTokens,
        budgetTokens: event.budgetTokens,
        source: event.source,
        ...(event.reasoningCompactorStatus !== undefined
          ? { reasoningCompactorStatus: event.reasoningCompactorStatus } : {}),
        ...(event.reasoningCompactorUsage !== undefined ? {
          reasoningCompactorUsage: event.reasoningCompactorUsage.map(usage => ({
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            costUsd: usage.costUsd,
          })),
        } : {}),
      };
    case "subagent_start":
      // §3.10: `route` (the host's entryKey identity) and
      // `fallbackReason` (why a non-primary entry ran) copied field-by-field,
      // same whitelist discipline — absent for every non-routed spawn.
      return {
        t: "subagent_start",
        agentType: event.agentType,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.engine !== undefined ? { engine: event.engine } : {}),
        ...(event.route !== undefined ? { route: event.route } : {}),
        ...(event.fallbackReason !== undefined ? { fallbackReason: event.fallbackReason } : {}),
      };
    case "subagent_end":
      // closes the known gap where a completed child's model
      // attribution never reached telemetry at all. `model` (the REQUESTED
      // id, owner's ruling: "the model will never answer, what matters is what
      // requests we send") and `responseModel` (the provider's own claim,
      // kept as separate evidence) are added field-by-field,
      // same whitelist discipline as every other case here — this stays a
      // projection, never a spread of the raw event.
      //
      // `ceiling` (the child's ladder summary) is copied the
      // same field-by-field way — numbers and the closed refusal enum only,
      // never the ladder's `remaining`/`nextAction` text.
      return {
        t: "subagent_end",
        status: event.status,
        turns: event.turns,
        durationMs: event.durationMs,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.responseModel !== undefined ? { responseModel: event.responseModel } : {}),
        ...(event.engine !== undefined ? { engine: event.engine } : {}),
        ...(event.ceiling !== undefined
          ? {
              ceiling: {
                rounds: event.ceiling.rounds,
                grantedTurns: event.ceiling.grantedTurns,
                ...(event.ceiling.lastRefusal !== undefined
                  ? { lastRefusal: event.ceiling.lastRefusal }
                  : {}),
              },
            }
          : {}),
      };
    case "workflow_end":
      return {
        t: "workflow_end",
        status: event.status,
        completedSteps: event.completedSteps,
        totalSteps: event.totalSteps,
        durationMs: event.durationMs,
      };
    case "workflow_step_end":
      // the step's terminal FACT only — status/turns/duration and
      // `unlaunched`. `failure` (text), `stepId` and `usage` are deliberately
      // NOT copied: this stays a whitelist projection, and a step's failure
      // reason is text (dropped per the module doc above; its durable home is
      // history_items, F6 in the plan).
      return {
        t: "workflow_step_end",
        status: event.status,
        turns: event.turns,
        durationMs: event.durationMs,
        ...(event.unlaunched === true ? { unlaunched: true } : {}),
      };
    case "stream_retry":
      return {
        t: "stream_retry",
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
      };
    case "degeneration":
      return {
        t: "degeneration",
        channel: event.channel,
        period: event.period,
        repeats: event.repeats,
        turn: event.turn,
      };
    case "ceiling_refused":
      // refusal FACT only — closed reason enum plus numbers. The
      // paired `remaining`/`nextAction` text (on ceiling_grant) is never
      // carried on this port.
      return {
        t: "ceiling_refused",
        reason: event.reason,
        turn: event.turn,
        round: event.round,
      };
    case "ceiling_grant":
      // numeric projection only — `remaining`/`nextAction` are the
      // model's free text and are deliberately dropped here.
      return {
        t: "ceiling_grant",
        round: event.round,
        granted: event.granted,
        totalGranted: event.totalGranted,
      };
    case "permission_auto_decided":
      // the counter's facts only. `reason` is the classifier's own
      // free text and `toolCallId`/`score` are not needed for the counter, so
      // they are dropped; `error` is presence-only, like `error` above.
      return {
        t: "permission_auto_decided",
        classifier: event.classifier,
        decision: event.decision,
        latencyMs: event.latencyMs,
        ...(event.error !== undefined ? { error: true as const } : {}),
      };
    case "error":
      return { t: "error", ...((event.safe?.code === "codex_usage_limit" || event.safe?.code === "codex_error") ? { message: event.safe.message } : {}) };
    case "checkpoint_created":
      return { t: "checkpoint_created" };
    case "checkpoint_failed":
      return { t: "checkpoint_failed" };
    default:
      return null;
  }
}

/** Composes the mapper with a sink into an AgentLoopConfig.eventTap closure —
 *  the ONE shared tap both wiring paths (cli/main.ts, desktop host) attach. */
export function buildTelemetryTap(
  port: TelemetryPort,
  session: string,
): (event: AgentEvent) => void {
  return (event) => {
    const rec = telemetryRecordFor(event);
    if (rec !== null) {
      port.record({ v: 1, ts: Date.now(), session, ...rec });
    }
  };
}

/**
 * Telemetry track: the tap an inline subagent's child AgentLoop
 * gets, so its usage/tool/turn_end records land in the PARENT's sink
 * (decision §2.2 option (a) — same file, marked by tier) with the child's
 * `agentType`/`model` stamped as the envelope's `sub`. Same whitelist as
 * buildTelemetryTap (telemetryRecordFor) — a null-mapped event is never
 * stamped or recorded.
 */
export function buildSubagentTelemetryTap(
  port: TelemetryPort,
  session: string,
  spawn: { agentType: string; model?: string },
): (event: AgentEvent) => void {
  const sub = {
    agentType: spawn.agentType,
    ...(spawn.model !== undefined ? { model: spawn.model } : {}),
  };
  return (event) => {
    const rec = telemetryRecordFor(event);
    if (rec !== null) {
      port.record({ v: 1, ts: Date.now(), session, sub, ...rec });
    }
  };
}

/** `d = cur >= prev ? cur - prev : cur` — shared by all three engine-tap
 *  counters (total/input/output): a drop means THAT counter's own reset, so
 *  the lower value becomes its next baseline rather than going negative. */
function deltaSince(current: number, previous: number): number {
  return current >= previous ? current - previous : current;
}

/**
 * Telemetry track (§2.3): the tap a codex/claude engine boot passes
 * as its Session.eventTap. `engine_session_tokens` is NOT in
 * telemetryRecordFor's whitelist (it is CUMULATIVE — replace, not
 * accumulate, per events.ts ~:283-302) and is intercepted here BEFORE the
 * whitelist: this stateful shim converts it to a standard additive
 * `t:"usage"` record holding only the delta since the previous snapshot.
 * `total`/`input`/`output` are three INDEPENDENT cumulative counters on the
 * wire — each gets its own baseline and its own `deltaSince` (a reset of
 * `total` alone does not reset `input`/`output`, and vice versa) — matching
 * the core path (`finish` -> `usage`, ~:20-26) which always carries both
 * halves when present. `inputTokens`/`outputTokens` are set on the record
 * only when the source event actually carried that part (key absent, never
 * `undefined`, when it didn't); `totalTokens` is always present. Record
 * emission is gated ONLY on the `total` delta being nonzero (a no-op turn
 * emits nothing) — the input/output deltas ride along whatever that decision
 * is, even a zero per-field delta, as long as the field was present. Every
 * other event passes through telemetryRecordFor unchanged, so
 * engine_quota/preview_console/etc. still fail-closed to null exactly as
 * buildTelemetryTap does.
 *
 * `opts.baselineFromFirstEvent` (default false): a codex RESUME boot's first
 * `engine_session_tokens` snapshot already includes pre-restart history that
 * was recorded in this same file on the earlier boot — pass `true` so that
 * first snapshot only SETS the baseline for ALL THREE counters (emits
 * nothing) instead of being recorded as a fresh delta. Fresh boots (and
 * claude, whose accumulator is per-process) pass `false`/omit — the implicit
 * baseline is 0 for all three, so the first snapshot's deltas equal their
 * totals.
 */
export function buildEngineTelemetryTap(
  port: TelemetryPort,
  session: string,
  opts?: { baselineFromFirstEvent?: boolean },
): (event: AgentEvent) => void {
  let prevTotal = 0;
  let prevInput = 0;
  let prevOutput = 0;
  let prevCached = 0;
  let awaitingBaseline = opts?.baselineFromFirstEvent === true;
  return (event) => {
    if (event.type === "engine_session_tokens") {
      const total = event.total;
      const input = event.input;
      const output = event.output;
      const cached = event.cachedInput;
      if (awaitingBaseline) {
        prevTotal = total;
        if (typeof input === "number") prevInput = input;
        if (typeof output === "number") prevOutput = output;
        if (typeof cached === "number") prevCached = cached;
        awaitingBaseline = false;
        return;
      }
      const totalDelta = deltaSince(total, prevTotal);
      prevTotal = total;
      if (totalDelta === 0) return;
      let inputDelta: number | undefined;
      if (typeof input === "number") {
        inputDelta = deltaSince(input, prevInput);
        prevInput = input;
      }
      let outputDelta: number | undefined;
      if (typeof output === "number") {
        outputDelta = deltaSince(output, prevOutput);
        prevOutput = output;
      }
      // the cache-read counter is a fourth independent cumulative
      // counter, recorded only alongside an input delta it is a subset of —
      // clamped to it so a lone reset of one counter can never claim more
      // cached input than input.
      let cachedDelta: number | undefined;
      if (typeof cached === "number") {
        const delta = deltaSince(cached, prevCached);
        prevCached = cached;
        if (inputDelta !== undefined) cachedDelta = Math.min(delta, inputDelta);
      }
      port.record({
        v: 1,
        ts: Date.now(),
        session,
        t: "usage",
        ...(inputDelta !== undefined ? { inputTokens: inputDelta } : {}),
        ...(outputDelta !== undefined ? { outputTokens: outputDelta } : {}),
        totalTokens: totalDelta,
        ...(cachedDelta !== undefined ? { cachedInputTokens: cachedDelta } : {}),
      });
      return;
    }
    const rec = telemetryRecordFor(event);
    if (rec !== null) {
      port.record({ v: 1, ts: Date.now(), session, ...rec });
    }
  };
}
