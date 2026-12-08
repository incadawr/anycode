/**
 * ContextManager (design §2.6): microcompact (local, no LLM) + transactional
 * LLM auto-compaction with a circuit breaker. Called by the loop at the start
 * of every iteration; provider usage numbers recorded via noteUsage always
 * override local estimates.
 */

import { COMPACTION_INSTRUCTION } from "../prompts/compaction.js";
import { classifyProviderFailure } from "../provider/failure.js";
import type { ModelPort, ModelRequest } from "../ports/model.js";
import type { CompactionPressure, TokenUsage } from "../types/events.js";
import type { ChatMessage, HistoryItem } from "../types/history.js";
import {
  compactThresholdTokens,
  effectiveWindowTokens,
  microcompactThresholdTokens,
  type ContextBudgetConfig,
} from "./budget.js";
import { estimateMessageTokens, messageTokenText, type ConversationHistory } from "./history.js";
import type { Tokenizer } from "./tokenizer.js";

/** Replacement text for tool results cleared by microcompact (own text, design §2.6). */
export const MICROCOMPACT_CLEARED_TEXT =
  "[tool result cleared to free context space; re-run the tool if this output is needed again]";

/** Own wrapper prefixed to the LLM summary when it replaces the compacted prefix (design §2.6). */
const COMPACT_SUMMARY_PREFIX = "Session continued. Summary of the earlier conversation:\n\n";

/** Failure reason when a structural skip happens while the context is under compaction pressure. */
const COMPACTION_SKIP_UNDER_PRESSURE =
  "compaction skipped but the context is still above the compaction threshold";

// Leave room for the summary, request overhead and subsequent work.
const COMPACT_TAIL_THRESHOLD_FRACTION = 0.2;
const COMPACT_USER_WINDOW_FRACTION = 0.25;
const COMPACT_EXCERPT_CHARS = 4096;

export interface ContextManagerDeps {
  history: ConversationHistory;
  tokenizer: Tokenizer;
  modelPort: ModelPort;
  config: ContextBudgetConfig;
  requestOverheadTokens?: () => number;
  reasoningEffort?: () => ModelRequest["reasoningEffort"];
}

export type RunCompactionResult =
  | {
      ok: true;
      preTokens: number;
      postTokens: number;
      /**
       * The summary exactly as it was installed in history (own prefix
       * included — that wrapper is part of what the model now sees).
       */
      summary: string;
      /** Id of the persisted `compact_summary` item holding `summary`. */
      summaryItemId: string;
      /** The instruction that was sent to the summarizing model. */
      prompt: string;
      /** Constructed-port model id of the summarizing call, when the port has one. */
      model?: string;
    }
  | {
      ok: false;
      preTokens: number;
      /**
       * The reason, already phrased for a human reader: this field is shown
       * verbatim by the CLI line and the desktop row, so it must never carry
       * internal vocabulary ("keep-recent window", "prefix").
       */
      error: string;
      /**
       * True when nothing was ATTEMPTED — an empty prefix, or one that is
       * already fully summarized. Not a failure: the model was never called
       * and the history was never touched. Consumers render it as a plain
       * statement of a deliberate no-op rather than as a refusal, and the
       * desktop does not repeat it as a second surface (UI audit v0.0.49 §C3).
       */
      skipped?: true;
      /**
       * The instruction that WOULD have been / was sent. Carried on every
       * outcome (GitHub #36) so a refused or failed row can still show the
       * prompt beside its reason; for a structural skip the model was never
       * called, and this is the instruction the skipped call would have used.
       */
      prompt: string;
      /**
       * Constructed-port model id of the summarizing call, present when the
       * port exposes one — on failures too: the model was chosen before the
       * call failed, so a failed row can name who was asked.
       */
      model?: string;
    };

export class ContextManager {
  /** Authoritative last-context-size from the provider, or null before any usage / after compaction. */
  private providerTokens: number | null = null;
  /** Local estimate captured at the moment providerTokens was recorded (the delta anchor). */
  private baselineEstimate = 0;
  /** Consecutive compaction failures; trips the circuit breaker at the configured max. */
  private consecutiveFailures = 0;
  /** A successful auto swap that still left pressure cannot be retried as a remedy. */
  private autoCompactionStillPressured = false;
  /**
   * GitHub #127: consecutive microcompact passes that left the estimate at or
   * above the microcompact threshold. Reaching the configured count escalates
   * to LLM compaction below the compaction threshold.
   */
  private microcompactNoReliefSteps = 0;
  /**
   * Set when an escalated compaction failed, was skipped, or succeeded but
   * still left microcompact pressure; cleared once the estimate drops below
   * the microcompact threshold. Never feeds the circuit breaker.
   */
  private microcompactEscalationBlocked = false;

  constructor(private readonly deps: ContextManagerDeps) {}

  /**
   * Records provider usage after a finish. inputTokens (the provider's own
   * count of everything sent for that step) becomes the authoritative baseline;
   * subsequent estimate() calls add only the locally-estimated delta on top of
   * it. Usage without a numeric inputTokens is ignored (keeps the last anchor).
   */
  noteUsage(usage: TokenUsage): void {
    if (typeof usage.inputTokens === "number" && usage.inputTokens >= 0) {
      this.providerTokens = usage.inputTokens;
      this.baselineEstimate = this.deps.history.totalTokenEstimateForRoute(this.deps.modelPort.reasoningReplaySource?.(this.deps.reasoningEffort?.()));
    }
  }

  /**
   * Current context size. With a provider baseline: providerTokens + the change
   * in the local estimate since that baseline (clamped at 0) — so appends grow
   * it and microcompact shrinks it while the provider number stays authoritative
   * for the bulk. Without one: the pure local estimate.
   */
  estimate(): { tokens: number; source: "provider" | "estimate" } {
    const raw = this.deps.history.totalTokenEstimateForRoute(this.deps.modelPort.reasoningReplaySource?.(this.deps.reasoningEffort?.()));
    if (this.providerTokens !== null) {
      const delta = raw - this.baselineEstimate;
      return { tokens: Math.max(0, this.providerTokens + delta), source: "provider" };
    }
    return { tokens: raw + (this.deps.requestOverheadTokens?.() ?? 0), source: "estimate" };
  }

  /** Discard usage from a previous model while retaining history and breaker state. */
  invalidateProviderAnchor(): void {
    this.providerTokens = null;
    this.baselineEstimate = 0;
  }

  /** Current budget config (slice 6.4: /context introspection + the re-budget base). */
  getBudgetConfig(): ContextBudgetConfig {
    return this.deps.config;
  }

  /**
   * Replaces the budget config mid-session (slice 6.4: /model re-budget).
   * Every internal read already goes through deps.config, so the swap takes
   * effect on the very next shouldAutoCompact/microcompact/compaction call.
   * Deliberately does NOT touch providerTokens/baselineEstimate/
   * consecutiveFailures — the provider estimate anchor and the circuit
   * breaker survive a window change.
   */
  setBudgetConfig(config: ContextBudgetConfig): void {
    this.deps.config = config;
  }

  /** True once consecutive failures tripped the auto-compact breaker (manual /compact still works). */
  breakerTripped(): boolean {
    return this.consecutiveFailures >= this.deps.config.maxConsecutiveCompactionFailures;
  }

  compactionStalled(): boolean {
    return this.autoCompactionStillPressured && this.breakerTripped();
  }

  /**
   * Clears tool-result texts of tool-role messages older than the most recent
   * N (config.microcompactKeepRecentToolResults). Messages are never deleted —
   * only their text is replaced with a marker — so tool_call/tool_result pairs
   * stay intact by construction. Returns null (and leaves history untouched)
   * when pressure is below the microcompact threshold, nothing is clearable, or
   * the savings fall below the configured minimum.
   */
  maybeMicrocompact(turnId?: string, turnStartItemId?: string): { clearedToolResults: number; savedTokens: number } | null {
    const microThreshold = microcompactThresholdTokens(this.deps.config);
    if (this.estimate().tokens < microThreshold) {
      this.resetMicrocompactStall();
      return null;
    }
    // GitHub #127: once clearing has stopped helping and LLM compaction is the
    // available remedy, do not strip the freshest results the model just
    // produced; the caller runs that compaction right after this call. That
    // includes the pass that would itself make the escalation due (the N-th
    // no-relief pass): it is counted without clearing, so the summarizer gets
    // the result's content instead of a stub.
    if (this.stallEscalationReady(this.microcompactNoReliefSteps + 1)) {
      this.microcompactNoReliefSteps = Math.max(this.microcompactNoReliefSteps, this.deps.config.microcompactEscalateAfterSteps);
      return null;
    }
    const result = this.clearOldToolResults(turnId, turnStartItemId);
    if (this.estimate().tokens < microThreshold) {
      this.resetMicrocompactStall();
    } else {
      this.microcompactNoReliefSteps += 1;
    }
    return result;
  }

  private resetMicrocompactStall(): void {
    this.microcompactNoReliefSteps = 0;
    this.microcompactEscalationBlocked = false;
  }

  private clearOldToolResults(turnId?: string, turnStartItemId?: string): { clearedToolResults: number; savedTokens: number } | null {
    const items = this.deps.history.items;
    const keep = this.deps.config.microcompactKeepRecentToolResults;

    const toolItemIndices: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      if (items[i]!.message.role === "tool") {
        toolItemIndices.push(i);
      }
    }
    if (toolItemIndices.length <= keep) {
      return null;
    }
    const clearable = new Set(toolItemIndices.slice(0, toolItemIndices.length - keep));
    // Keep all reasoning from the current turn, including before steering frames.
    const turnStart = items.findIndex((item) => turnStartItemId !== undefined ? item.id === turnStartItemId :
      turnId !== undefined && item.turnId === turnId && item.step === 0 && item.message.role === "user");
    const lastUserIndex = items.findLastIndex((item) => item.message.role === "user" && item.origin !== "system");
    const reasoningCutoff = Math.min(toolItemIndices[toolItemIndices.length - keep] ?? items.length, turnStart >= 0 ? turnStart : (turnId !== undefined || turnStartItemId !== undefined ? 0 : lastUserIndex));

    let clearedToolResults = 0;
    let savedTokens = 0;
    let toolSavedTokens = 0;
    let mutated = false;

    const next: HistoryItem[] = items.map((item, index) => {
      if (item.message.role === "assistant" && index < reasoningCutoff && item.message.content.some((part) => part.type === "reasoning")) {
        mutated = true;
        const message: ChatMessage = { role: "assistant", content: item.message.content.filter((part) => part.type !== "reasoning") };
        const oldEstimate = item.tokenEstimate ?? estimateMessageTokens(this.deps.tokenizer, item.message);
        const newEstimate = estimateMessageTokens(this.deps.tokenizer, message);
        savedTokens += oldEstimate - newEstimate;
        return { ...item, message, tokenEstimate: newEstimate };
      }
      if (!clearable.has(index) || item.message.role !== "tool") {
        return item;
      }
      let itemChanged = false;
      const content = item.message.content.map((part) => {
        if (part.text === MICROCOMPACT_CLEARED_TEXT) {
          return part;
        }
        itemChanged = true;
        clearedToolResults += 1;

        // destructuring exclusion, NOT a spread-over — spreading `...part` would
        // carry `images` through and leak the very payload this clear frees.
        const { images: _cleared, ...rest } = part;
        return { ...rest, text: MICROCOMPACT_CLEARED_TEXT };
      });
      if (!itemChanged) {
        return item;
      }
      mutated = true;
      const message: ChatMessage = { role: "tool", content };
      const oldEstimate =
        item.tokenEstimate ?? estimateMessageTokens(this.deps.tokenizer, item.message);
      const newEstimate = estimateMessageTokens(this.deps.tokenizer, message);
      savedTokens += oldEstimate - newEstimate;
      toolSavedTokens += oldEstimate - newEstimate;
      return { ...item, message, tokenEstimate: newEstimate, kind: "microcompact_cleared" };
    });

    if (!mutated || clearedToolResults === 0 || toolSavedTokens < this.deps.config.microcompactMinSavingsTokens) {
      return null;
    }
    this.deps.history.replaceAll(next);
    return { clearedToolResults, savedTokens };
  }

  /** True when autoCompactionPressure() names a reason; false once the circuit breaker has tripped. */
  shouldAutoCompact(): boolean {
    return this.autoCompactionPressure() !== null;
  }

  /**
   * Why auto compaction should run now, or null. "threshold" is the classic
   * compaction-threshold path (breaker-guarded). "microcompact_stall"
   * (GitHub #127) fires below that threshold when microcompact has left the
   * estimate above its own threshold for `microcompactEscalateAfterSteps`
   * consecutive passes; its failures never feed the breaker and instead block
   * escalation until the estimate falls below the microcompact threshold.
   */
  autoCompactionPressure(): CompactionPressure | null {
    if (this.breakerTripped()) return null;
    const tokens = this.estimate().tokens;
    const threshold = compactThresholdTokens(this.deps.config);
    const microThreshold = microcompactThresholdTokens(this.deps.config);
    if (tokens < microThreshold) this.resetMicrocompactStall();
    if (tokens < threshold) this.autoCompactionStillPressured = false;
    else if (this.autoCompactionStillPressured) {
      this.consecutiveFailures = this.deps.config.maxConsecutiveCompactionFailures;
      return null;
    }
    if (tokens < threshold) {
      return this.stallEscalationReady(this.microcompactNoReliefSteps) ? "microcompact_stall" : null;
    }
    return this.hasFoldableHistory(threshold) ? "threshold" : null;
  }

  /**
   * Whether the microcompact-stall escalation is due given `steps` no-relief
   * passes: breaker intact, the estimate between the two thresholds,
   * escalation not blocked, and a history larger than the tail budget derived
   * from the microcompact threshold. Side-effect free.
   */
  private stallEscalationReady(steps: number): boolean {
    if (this.breakerTripped() || this.microcompactEscalationBlocked) return false;
    if (steps < this.deps.config.microcompactEscalateAfterSteps) return false;
    const tokens = this.estimate().tokens;
    const microThreshold = microcompactThresholdTokens(this.deps.config);
    if (tokens < microThreshold || tokens >= compactThresholdTokens(this.deps.config)) return false;
    return this.hasFoldableHistory(microThreshold);
  }

  /** History is long enough for compaction to fold it below the tail budget of `threshold`. */
  private hasFoldableHistory(threshold: number): boolean {
    const historyTokens = this.deps.history.totalTokenEstimateForRoute(this.deps.modelPort.reasoningReplaySource?.(this.deps.reasoningEffort?.()));
    const tailBudget = Math.max(1, Math.floor(threshold * COMPACT_TAIL_THRESHOLD_FRACTION));
    return this.deps.history.items.length > 1 && historyTokens > tailBudget;
  }

  /**
   * LLM compaction, transactional. The prefix is everything before a boundary
   * placed at `len - keepRecentMessages` and shifted back to the latest valid
   * user or assistant block. The tail is then planned against a token budget,
   * retaining the latest user request and intact tool call/result blocks.
   * The prefix and any shortened tail content are summarized via
   * modelPort (text only; tool calls ignored) and the whole history is swapped
   * for [compact_summary user item, ...tail] in one replaceAll. On an empty
   * prefix — or one consisting only of existing compact_summary items (
   * a repeated compaction of an already-summarized prefix) — the call is a
   * structural no-op. Below the compaction threshold that is not a breaker
   * failure, and neither on a still-short history whose pressure comes from
   * the request overhead alone; on a longer history under pressure the skip
   * would repeat on every turn while the context keeps growing, so it counts
   * as a breaker failure. On
   * error/empty-summary/abort the history is untouched and — on the auto
   * trigger — the failure counter increments; the configured number of
   * consecutive failures trips the breaker. The breaker is fed on the auto
   * trigger only: a manual /compact never changes its state (its structural
   * skip stays a benign no-op, and a failed attempt leaves the breaker alone —
   * the user is present, reads the error, and simply retries).
   */
  async runCompaction(opts: { signal?: AbortSignal; trigger?: "auto" | "manual"; pressure?: CompactionPressure }): Promise<RunCompactionResult> {
    // A manual /compact never feeds the breaker: a structural skip there is
    // the benign no-op it is below the threshold, and none of its real
    // failures (provider error, cancel, empty summary) may disable the
    // session's auto-compaction — the user is present and can read the row
    // and retry, unlike the auto path where a skip would repeat on every turn
    // while the context keeps growing.
    const trigger = opts.trigger ?? "auto";
    // GitHub #127: an escalated run (below the compaction threshold) blocks
    // further escalation unless it succeeds with relief; it never feeds the
    // breaker nor the still-pressured latch of the threshold path.
    const escalation = trigger === "auto" && opts.pressure === "microcompact_stall";
    if (escalation) this.microcompactEscalationBlocked = true;
    const preTokens = this.estimate().tokens;
    const signal = opts.signal;
    const items = this.deps.history.items;
    // Constructed-port identity of the summarizing call (GitHub #36 meta line).
    // Read once here: a port's id never changes, and an unnamed port (a stub,
    // or a transport that exposes none) simply leaves the field off.
    const modelId = this.deps.modelPort.modelId;

    const pressured = trigger === "auto" && preTokens >= compactThresholdTokens(this.deps.config);
    const boundary = this.compactionBoundary(items, pressured);
    // Under pressure a structural skip would repeat on every turn while the
    // context keeps growing — invisible to the breaker, so the retry loop
    // would never end. Only when the history is long enough for compaction to
    // be the remedy, though: overhead-dominated pressure on a still-short
    // history (e.g. a degraded small-window boot) skips benignly, exactly as
    // below the threshold. The auto trigger only — see runCompaction's head.
    const underPressure =
      trigger === "auto" &&
      preTokens >= compactThresholdTokens(this.deps.config) &&
      items.length > this.deps.config.keepRecentMessages;
    // boundary <= 0 => empty prefix: nothing to compact. Not a failure below
    // the compaction threshold; under pressure it counts as one.
    if (boundary <= 0) {
      if (underPressure) {
        return this.recordFailure(preTokens, COMPACTION_SKIP_UNDER_PRESSURE, modelId, trigger === "auto" && !escalation);
      }
      return {
        ok: false,
        preTokens,
        error: "Nothing to compact yet — the conversation is too short",
        skipped: true,
        prompt: COMPACTION_INSTRUCTION,
        ...(modelId !== undefined ? { model: modelId } : {}),
      };
    }
    // A prefix made up entirely of existing compact_summary items (a repeated
    // /compact right after a prior success) has nothing new to summarize.
    // Pure structural check on `kind`; same skip semantics as an empty prefix.
    if (items.slice(0, boundary).every((item) => item.kind === "compact_summary")) {
      if (underPressure) {
        return this.recordFailure(preTokens, COMPACTION_SKIP_UNDER_PRESSURE, modelId, trigger === "auto" && !escalation);
      }
      return {
        ok: false,
        preTokens,
        error: "Nothing to compact yet — the earlier conversation is already summarized",
        skipped: true,
        prompt: COMPACTION_INSTRUCTION,
        ...(modelId !== undefined ? { model: modelId } : {}),
      };
    }

    const planned = this.planTail(items, boundary);
    // Include original tail content whenever it was shortened or omitted, so
    // the summarizer can retain its substance before the atomic replacement.
    const prefixMessages = this.summaryInput(items, boundary, planned.items);
    const tail = planned.items;

    let summary = "";
    let streamError: string | null = null;
    let aborted = false;
    try {
      const request: ModelRequest = {
        messages: [...prefixMessages, { role: "user", content: COMPACTION_INSTRUCTION }],
        tools: [],
        abortSignal: signal,
      };
      for await (const event of this.deps.modelPort.streamText(request)) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        if (event.type === "text_delta") {
          summary += event.text;
        } else if (event.type === "stream_retry") {
          // review: a mid-stream replay discards the partial
          // attempt; keeping its text would install a duplicated summary.
          summary = "";
        } else if (event.type === "error") {
          streamError = errorText(event.error);
          break;
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        aborted = true;
      } else {
        streamError = errorText(error);
      }
    }

    if (aborted || signal?.aborted) {
      // A user-cancelled escalation says nothing about whether compaction
      // helps: keep it available for the next step. Any other abort (a
      // transport/provider timeout) blocks like a stream error, otherwise it
      // would re-run on every step with nothing to stop it.
      if (escalation && signal?.aborted) this.microcompactEscalationBlocked = false;
      return this.recordFailure(preTokens, "compaction aborted", modelId, trigger === "auto" && !escalation);
    }
    if (streamError !== null) {
      return this.recordFailure(preTokens, streamError, modelId, trigger === "auto" && !escalation);
    }
    const trimmed = summary.trim();
    if (trimmed.length === 0) {
      return this.recordFailure(preTokens, "compaction produced an empty summary", modelId, trigger === "auto" && !escalation);
    }

    const summaryText = `${COMPACT_SUMMARY_PREFIX}${trimmed}`;
    const message: ChatMessage = { role: "user", content: summaryText };
    const summaryItem: HistoryItem = {
      id: globalThis.crypto.randomUUID(),
      createdAt: Date.now(),
      message,
      tokenEstimate: estimateMessageTokens(this.deps.tokenizer, message),
      kind: "compact_summary",
    };

    this.deps.history.replaceAll([summaryItem, ...tail]);
    this.consecutiveFailures = 0;
    this.microcompactNoReliefSteps = 0;
    // The provider baseline counted the pre-compaction context; it is now stale.
    this.invalidateProviderAnchor();
    const postTokens = this.estimate().tokens;
    if (escalation) {
      this.microcompactEscalationBlocked = postTokens >= microcompactThresholdTokens(this.deps.config);
    } else {
      this.autoCompactionStillPressured = trigger === "auto" && postTokens >= compactThresholdTokens(this.deps.config);
    }
    // GitHub #36: the row that reports this swap must be able to show what
    // replaced the prefix — the text itself, the durable item that holds it,
    // and which model/instruction produced it.
    return {
      ok: true,
      preTokens,
      postTokens,
      summary: summaryText,
      summaryItemId: summaryItem.id,
      prompt: COMPACTION_INSTRUCTION,
      ...(modelId !== undefined ? { model: modelId } : {}),
    };
  }

  /**
   * Latest user or assistant block at or before the initial recent window,
   * preferring one with new material in its prefix. A block boundary keeps
   * tool calls with their results. Returns 0 if none exists.
   */
  private compactionBoundary(items: readonly HistoryItem[], pressured: boolean): number {
    const raw = pressured ? Math.max(1, items.length - this.deps.config.keepRecentMessages) : items.length - this.deps.config.keepRecentMessages;
    const upper = Math.min(raw, items.length - 1);
    for (let i = upper; i >= 1; i -= 1) {
      if ((items[i]!.message.role === "user" || items[i]!.message.role === "assistant") &&
          items.slice(0, i).some((item) => item.kind !== "compact_summary")) {
        return i;
      }
    }
    if (pressured) {
      for (let i = upper + 1; i < items.length; i += 1) {
        if ((items[i]!.message.role === "user" || items[i]!.message.role === "assistant") &&
            items.slice(0, i).some((item) => item.kind !== "compact_summary")) return i;
      }
    }
    // Preserve the existing structural-skip reporting for summary-only prefixes.
    for (let i = upper; i >= 1; i -= 1) {
      if (items[i]!.message.role === "user" || items[i]!.message.role === "assistant") return i;
    }
    return 0;
  }

  private planTail(items: readonly HistoryItem[], boundary: number): { items: HistoryItem[]; changed: boolean } {
    const tokenizer = this.deps.tokenizer;
    const budget = Math.max(1, Math.floor(compactThresholdTokens(this.deps.config) * COMPACT_TAIL_THRESHOLD_FRACTION));
    const userBudget = Math.floor(this.deps.config.contextWindowTokens * COMPACT_USER_WINDOW_FRACTION);
    const lastUser = items.findLastIndex((item) => item.message.role === "user" && item.kind !== "compact_summary" && item.origin !== "system");
    const callPaths = new Map<string, string>();
    for (const item of items) {
      if (item.message.role !== "assistant") continue;
      for (const part of item.message.content) {
        if (part.type !== "tool_call" || !part.input || typeof part.input !== "object") continue;
        const input = part.input as Record<string, unknown>;
        const path = input.file_path ?? input.path;
        if (typeof path === "string") callPaths.set(part.toolCallId, path.slice(0, 256));
      }
    }
    let start = boundary;
    let changed = false;
    const tail = items.slice(start);
    let total = tail.reduce((sum, item) => sum + (item.tokenEstimate ?? estimateMessageTokens(tokenizer, item.message)), 0);
    const lastAssistant = tail.findLastIndex((item) => item.message.role === "assistant");
    // Prefer preserving the newest results. Shorten largest older results first,
    // and shorten assistant text only before the current user turn.
    const candidates = tail.map((item, index) => ({ item, index, size: estimateMessageTokens(tokenizer, withoutReasoning(item.message)) }))
      .filter(({ item, index }) => item.message.role === "tool" || (item.message.role === "assistant" && start + index < lastUser))
      .sort((a, b) => Number(a.index > lastAssistant) - Number(b.index > lastAssistant) || b.size - a.size);
    for (const { index } of candidates) {
      if (total <= budget) break;
      const item = tail[index]!;
      const msg = item.message;
      let message: ChatMessage;
      if (msg.role === "tool") {
        message = { role: "tool", content: msg.content.map((part) => {
          const { images: _images, ...rest } = part;
          const path = callPaths.get(part.toolCallId);
          const instruction = path && /^(read|read_file)$/i.test(part.toolName)
            ? `re-read ${path} if needed`
            : `output summarized${path ? ` (${path})` : ""}; do not re-run unless needed`;
          const excerpt = index > lastAssistant ? ` ${excerptText(part.text, COMPACT_EXCERPT_CHARS)}` : "";
          return { ...rest, text: `[${part.toolName}: ${part.text.length} characters; ${instruction}]${excerpt}` };
        }) };
      } else if (msg.role === "assistant") {
        message = { role: "assistant", content: msg.content.map((part) => part.type === "text" ? { ...part, text: "[assistant reply condensed; see summary]" } : part) };
      } else continue;
      const old = item.tokenEstimate ?? estimateMessageTokens(tokenizer, msg);
      const tokenEstimate = estimateMessageTokens(tokenizer, message);
      if (tokenEstimate >= old) continue;
      tail[index] = { ...item, message, tokenEstimate, kind: "compaction_redacted" };
      total -= old - tokenEstimate;
      changed = true;
    }
    while (total > budget && tail.length > 1) {
      const next = tail.findIndex((item, index) => index > 0 && (item.message.role === "user" || item.message.role === "assistant"));
      if (next < 0) break;
      for (const item of tail.splice(0, next)) total -= item.tokenEstimate ?? estimateMessageTokens(tokenizer, item.message);
      start += next;
      changed = true;
    }
    // Retain the latest human request even when the chain itself fills the tail.
    if (lastUser >= 0 && lastUser < start) {
      tail.unshift(items[lastUser]!);
      changed = true;
    }
    let userTokens = tail.reduce((sum, item) => sum + (item.message.role === "user" ? estimateMessageTokens(tokenizer, item.message) : 0), 0);
    if (userTokens > userBudget) {
      for (let i = 0; i < tail.length && userTokens > userBudget; i += 1) {
        const item = tail[i]!;
        if (item.message.role !== "user") continue;
        const old = estimateMessageTokens(tokenizer, item.message);
        const message: ChatMessage = { role: "user", content: "[User message condensed; see summary.]" };
        const tokenEstimate = estimateMessageTokens(tokenizer, message);
        if (old <= tokenEstimate) continue;
        tail[i] = { ...item, message, tokenEstimate, kind: "compaction_redacted" };
        userTokens -= old - tokenEstimate;
        changed = true;
      }
    }
    return { items: tail, changed };
  }

  private summaryInput(items: readonly HistoryItem[], boundary: number, tail: readonly HistoryItem[]): ChatMessage[] {
    const tokenizer = this.deps.tokenizer;
    const reserve = Math.min(this.deps.config.outputReserveTokens, Math.floor(this.deps.config.contextWindowTokens * 0.25));
    const budget = Math.max(1, effectiveWindowTokens(this.deps.config) - reserve - tokenizer.count(COMPACTION_INSTRUCTION) - (this.deps.requestOverheadTokens?.() ?? 0));
    const originals = new Map(items.map((item) => [item.id, item]));
    const retained = new Map(tail.map((item) => [item.id, item]));
    const changed = items.slice(boundary).filter((item) => retained.get(item.id) !== item);
    const prefix = items.slice(0, boundary).map((item) => summaryMessage(item.message));
    const excerpts = changed.map((item) => {
      const original = originals.get(item.id)!;
      const text = messageTokenText(summaryMessage(original.message));
      return `[${original.message.role}, ${text.length} characters] ${excerptText(text, COMPACT_EXCERPT_CHARS)}`;
    });
    // GitHub #127: microcompact stubs are folded into one line instead of
    // being fed to the summarizer hundreds of times.
    const cleared = [...items.slice(0, boundary), ...changed].reduce((sum, item) =>
      sum + (item.message.role === "tool" ? item.message.content.filter((part) => part.text === MICROCOMPACT_CLEARED_TEXT).length : 0), 0);
    const notes = [
      ...(cleared > 0 ? [`${cleared} earlier tool result${cleared === 1 ? " was" : "s were"} already cleared from context (shown as "${SUMMARY_CLEARED_TEXT}"); their output is unavailable.`] : []),
      ...(excerpts.length ? [`Additional condensed tail material:\n${excerpts.join("\n")}`] : []),
    ];
    const extra = notes.join("\n");
    const prefixSize = prefix.reduce((sum, message) => sum + estimateMessageTokens(tokenizer, message), 0);
    if (prefixSize + tokenizer.count(extra) <= budget) {
      return extra ? [...prefix, { role: "user", content: extra }] : prefix;
    }
    // Flatten only when necessary: this avoids splitting tool pairs when a
    // very large prefix must itself be reduced for the summarizer request.
    const text = [...prefix.map((message) => `[${message.role}] ${excerptText(messageTokenText(message), COMPACT_EXCERPT_CHARS)}`), extra].join("\n");
    let low = 0;
    let high = text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (tokenizer.count(excerptText(text, middle)) <= budget) low = middle;
      else high = middle - 1;
    }
    return [{ role: "user", content: excerptText(text, low) }];
  }

  /**
   * Records a failed attempt. Feeds the circuit breaker only when the caller
   * asked for the compaction itself (the auto trigger): a manual /compact
   * failure returns the error to its caller without touching breaker state.
   */
  private recordFailure(
    preTokens: number,
    error: string,
    modelId: string | undefined,
    feedsBreaker: boolean,
  ): RunCompactionResult {
    if (feedsBreaker) {
      this.consecutiveFailures += 1;
    }
    return {
      ok: false,
      preTokens,
      error,
      prompt: COMPACTION_INSTRUCTION,
      ...(modelId !== undefined ? { model: modelId } : {}),
    };
  }
}

/**
 * Short stand-in for a microcompact stub in the summarizer request. Not empty:
 * some providers reject an empty tool result, and the call/result pairing must
 * stay intact.
 */
const SUMMARY_CLEARED_TEXT = "[cleared]";

/** Summarizer view of a message: no old reasoning, microcompact stubs shortened. */
function summaryMessage(message: ChatMessage): ChatMessage {
  const clean = withoutReasoning(message);
  if (clean.role !== "tool" || !clean.content.some((part) => part.text === MICROCOMPACT_CLEARED_TEXT)) return clean;
  return { ...clean, content: clean.content.map((part) => part.text === MICROCOMPACT_CLEARED_TEXT ? { ...part, text: SUMMARY_CLEARED_TEXT } : part) };
}

/** The summarizer needs what was said and done, not the old reasoning (GitHub #41). */
function excerptText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n…[${text.length - maxChars} characters omitted]…\n${text.slice(text.length - (maxChars - half))}`;
}

function withoutReasoning(message: ChatMessage): ChatMessage {
  if (message.role !== "assistant" || !message.content.some((part) => part.type === "reasoning")) return message;
  return { role: "assistant", content: message.content.filter((part) => part.type !== "reasoning") };
}

/** Detects a DOMException/AbortError-shaped rejection so aborts aren't treated as errors. */
function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

/**
 * Redacted description of a compaction stream failure. Surfaces as
 * `compaction_end.error`, which crosses the host↔renderer wire and is rendered
 * by the CLI, so it must be the sanitized safe message — NEVER the raw
 * `error.message`, which can embed a response body or auth header (
 * W7b-FIX #2).
 */
function errorText(error: unknown): string {
  return classifyProviderFailure(error).safe.message;
}
