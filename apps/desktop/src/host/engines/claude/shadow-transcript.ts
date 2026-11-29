import { createSubagentCardAccumulator, reduceSubagentCardEvent, finalizeSubagentCard, type SubagentCardAccumulator } from "@anycode/core";
import type { ClaudeCommandRow } from "../../../shared/claude-commands.js";
import { projectClaudeHistory } from "./history-projection.js";
/**
 * Host-owned fire-and-forget sink of a Claude turn's already-translated
 * `AgentEvent` stream into the additive `claude_transcript_items` SQLite
 * mirror (SLICE-CC D-min, cut §1.5). This is the ONLY source resume can read
 * a transcript from: `--resume` never re-emits history on the wire (W0 probe
 * #4, `w0-04-resume-part2.jsonl`), and the on-disk `.jsonl` Claude Code itself
 * writes is deliberately never parsed (cut invariant §0.2-4).
 *
 * `record()` mirrors `SqliteCodexShadowLog`'s posture (host/engines/codex/
 * shadow-log.ts): a write must never block or fail a live turn, so a failure
 * is logged and swallowed, never thrown into `runTurn()`.
 *
 * Custody (cut §0.2 invariant 2, DoD-5): `projectClaudeTurn` below builds
 * items ONLY from the translated `AgentEvent` stream (text/tool_call/
 * tool_result) — the same stream already sent to the UI. It never touches
 * `initialize`'s `account` (email/tokens) or `get_context_usage.memoryFiles[]`
 * (the 0-token home-path metadata, C2) — those never reach `AgentEvent` at
 * all, so the mirror cannot carry either sentinel class by construction.
 */

import type { AgentEvent, HistoryItem, PermissionMode, ReasoningEffort } from "@anycode/core";
import type { ClaudeTranscriptItem, SqlitePersistenceAdapter } from "@anycode/core";
import type { EngineCapabilities, RunTurnOptions, SessionEngine } from "../session-engine.js";

/**
 * cross-review F1: the structural shape `ClaudeShadowTranscriptEngine`
 * needs BEYOND `SessionEngine` to forward manual compaction. `ClaudeEngine`
 * satisfies it (`compactNow` exists whenever `slashPassthrough` armed the
 * capability), while a child-shaped engine (flagged spawn,
 * `supportsManualCompact: false`) does not — so the wrapper's own
 * `compactNow` is derived by METHOD PRESENCE on the wrapped engine, never by
 * an `instanceof` check: this file decorates anything engine-shaped (its
 * tests use a plain fake), and `ClaudeEngine` is not imported here at all.
 */
export interface ClaudeShadowTranscriptHost extends SessionEngine {
  listClaudeCommands?(): Promise<ClaudeCommandRow[]>;
  compactNow?(options: { signal: AbortSignal }): AsyncIterable<AgentEvent>;
}

export interface ClaudeShadowTranscriptPort {
  flushChecked?(): Promise<void>;
  /** Fire-and-forget: called synchronously after a turn finishes, never awaited by the caller. */
  record(sessionRef: string, items: readonly ClaudeTranscriptItem[]): void;
  /** Full mirror for one native session, in write order — the resume-projection's only input. */
  list(sessionRef: string): Promise<ClaudeTranscriptItem[]>;
}

export class SqliteClaudeShadowTranscript implements ClaudeShadowTranscriptPort {
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, { ref: string; item: ClaudeTranscriptItem }>();
  constructor(private readonly persistence: SqlitePersistenceAdapter) {}

  record(sessionRef: string, items: readonly ClaudeTranscriptItem[]): void {
    for (const value of items) {
      const item = JSON.parse(JSON.stringify(value)) as ClaudeTranscriptItem;
      const key = JSON.stringify([sessionRef,item.itemId]);
      this.pending.set(key,{ref:sessionRef,item});
      this.tail = this.tail.then(async () => {
        await this.persistence.recordClaudeTranscriptItem(sessionRef,item);
        if (this.pending.get(key)?.item === item) this.pending.delete(key);
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[claude] shadow transcript write failed for session ${sessionRef} item ${item.itemId}: ${message}`);
      });
    }
  }

  async flushChecked(): Promise<void> {
    await this.tail;
    // Retain failed records for an explicit retry; a second read must never
    // mistake an acknowledged error window for a complete mirror.
    for (const [key,{ref,item}] of this.pending) {
      await this.persistence.recordClaudeTranscriptItem(ref,item);
      if (this.pending.get(key)?.item === item) this.pending.delete(key);
    }
  }

  list(sessionRef: string): Promise<ClaudeTranscriptItem[]> {
    return this.persistence.listClaudeTranscriptItems(sessionRef);
  }
}

/**
 * Pure projection of one turn's user input + translated `AgentEvent` stream
 * into ordered, ready `HistoryItem` forms (cut §1.5: "writes PROJECTIONS, not
 * raw bytes — raw carries thinking/truncated deltas"). `reasoning_*` events
 * are deliberately skipped: core's `ChatMessage` union has no assistant
 * content slot for thinking at all, so there is nothing stable to persist.
 * `text_delta`s are accumulated per streamed-text id and flushed as one
 * assistant text item on `text_end`, mirroring exactly what the live UI
 * showed (the translator has already deduplicated the streamed-vs-fallback
 * text pair, cut §1.4 hazard (з)) — never the raw partial deltas.
 */
export function projectClaudeTurn(
  input: string | undefined,
  events: readonly AgentEvent[],
  now: () => number = Date.now,
  turnOrdinal = 0,
): HistoryItem[] {
  const items: HistoryItem[] = [];
  const base = now();
  let cursor = 0;
  const nextCreatedAt = (): number => base + cursor++;

  // The turn ordinal is part of the id because a HistoryItem id must be unique
  // across the WHOLE hydrated transcript, not just within one turn. Every other
  // id here is derived from a wire id that is already turn-unique (a message id,
  // a tool_use id); the user item has no such wire id of its own, so a bare
  // "user" would repeat on every turn — and a two-turn resume would hydrate two
  // items with the same id, colliding as React keys and making dedup ambiguous.
  if (input !== undefined) items.push({ id: `user:${turnOrdinal}`, createdAt: nextCreatedAt(), message: { role: "user", content: input } });

  const openText = new Map<string, string>();
  for (const event of events) {
    switch (event.type) {
      case "text_start":
        openText.set(event.id, "");
        break;
      case "text_delta": {
        const buffered = openText.get(event.id);
        if (buffered !== undefined) openText.set(event.id, buffered + event.text);
        break;
      }
      case "text_end": {
        const text = openText.get(event.id);
        openText.delete(event.id);
        if (text !== undefined && text.length > 0) {
          items.push({
            id: `assistant:${event.id}`,
            createdAt: nextCreatedAt(),
            message: { role: "assistant", content: [{ type: "text", text }] },
          });
        }
        break;
      }
      case "tool_call":
        items.push({
          id: `tool_call:${event.toolCall.id}`,
          createdAt: nextCreatedAt(),
          message: {
            role: "assistant",
            content: [{ type: "tool_call", toolCallId: event.toolCall.id, toolName: event.toolCall.name, input: event.toolCall.input }],
          },
        });
        break;
      case "tool_result":
        items.push({
          id: `tool_result:${event.outcome.toolCallId}`,
          createdAt: nextCreatedAt(),
          message: {
            role: "tool",
            content: [{
              type: "tool_result",
              toolCallId: event.outcome.toolCallId,
              toolName: event.outcome.toolName,
              text: event.outcome.modelText,
              status: event.outcome.status,
              ...(event.outcome.result?.presentation ? { presentation: event.outcome.result.presentation } : {}),
            }],
          },
        });
        break;
      default:
        break;
    }
  }
  return items;
}

interface ShadowCard {
  activity: SubagentCardAccumulator;
  result?: ClaudeTranscriptItem & { data: HistoryItem };
  provisional?: Extract<AgentEvent, { type: "subagent_end" }>["claudeProvisional"];
}

/**
 * Decorator over a live `ClaudeEngine`-shaped `SessionEngine`: forwards every
 * `runTurn` event unchanged (tee, never alters what the UI sees), then
 * fire-and-forget projects+records the finished turn into the mirror.
 * `historyItems()` is overridden to return the BOOT-time mirror read (the
 * transcript from BEFORE this process started) — the underlying engine's own
 * `historyItems()` is always `[]` by construction (CC-C). Kept as a wrapper
 * rather than a `claude-engine.ts` change: every method it needs
 * (`models`/`presets`/`snapshot`/`selectModel`/`selectPreset`/`selectEffort`)
 * is already public there.
 */
export class ClaudeShadowTranscriptEngine implements SessionEngine {
  readonly id = "claude" as const;
  private nextTurnOrdinal: number;
  private projectionFailure: unknown;
  // A native background task can finish on either side of its launch turn's
  // commit. Keep the bounded activity accumulator until both halves arrive.
  private readonly cards = new Map<string, ShadowCard>();
  private readonly provisionalCards = new Map<string, ShadowCard>();

  observeSubagent(event: AgentEvent): void {
    if (event.type !== "subagent_start" && event.type !== "subagent_activity" &&
        event.type !== "subagent_progress" && event.type !== "subagent_end") return;
    const id = event.toolCallId;
    const revived = event.type === "subagent_start" && event.claudeBackground?.revived;
    const suspended = this.provisionalCards.get(id);
    const card = this.cards.get(id) ??
      ((revived || event.type === "subagent_end") ? suspended :
        event.type === "subagent_start" ? { activity: createSubagentCardAccumulator() } : undefined);
    if (!card) return;
    if (revived || (event.type === "subagent_end" && suspended)) {
      this.provisionalCards.delete(id);
      card.activity = { ...card.activity, end: null };
      delete card.provisional;
    }
    this.cards.set(id, card);
    if (event.type === "subagent_end") {
      card.provisional = event.claudeProvisional;
      if (card.provisional === "snapshot-omitted") {
        this.retainProvisionalCard(id, card);
        return;
      }
    }
    card.activity = reduceSubagentCardEvent(card.activity, event.type === "subagent_start" ? { ...event, engine: event.engine ?? "claude" } : event);
    if (card.result && event.type === "subagent_end") {
      this.attachSubagent(card.result);
      this.sink.record(this.sessionRef, [card.result]);
    }
  }

  private retainProvisionalCard(id: string, card: ShadowCard): void {
    this.cards.delete(id);
    this.provisionalCards.set(id, card);
    if (this.provisionalCards.size > 500) this.provisionalCards.delete(this.provisionalCards.keys().next().value!);
  }

  private attachSubagent(row: ClaudeTranscriptItem & { data: HistoryItem }): void {
    const message = row.data.message;
    if (message.role !== "tool") return;
    const part = message.content[0];
    if (!part) return;
    const card = this.cards.get(part.toolCallId) ?? this.provisionalCards.get(part.toolCallId);
    if (!card) return;
    if ((part.presentation?.subagent && card.result !== row) || !["Agent", "Task", "SendMessage"].includes(part.toolName)) {
      this.cards.delete(part.toolCallId);
      this.provisionalCards.delete(part.toolCallId);
      return;
    }
    card.result = row;
    if (!card.activity.end) {
      part.presentation = { ...part.presentation, subagentOutcomePending: true };
      return;
    }
    const snapshot = finalizeSubagentCard(card.activity, card.activity.end);
    if (snapshot) {
      const { subagentOutcomePending: _pending, ...presentation } = part.presentation ?? {};
      part.presentation = { ...presentation, subagent: snapshot, ...(card.provisional ? { subagentOutcomePending: true } : {}) };
    }
    if (card.provisional) this.retainProvisionalCard(part.toolCallId, card);
    else this.cards.delete(part.toolCallId);
  }

  /**
   * cross-review F1: own-property delegation, installed in the
   * constructor IFF the wrapped engine has the method. Without this, manual
   * compaction is unreachable in the real product path: Session receives THIS
   * wrapper (not the bare `ClaudeEngine`) for every root Claude session
   * (host/index.ts composition), and its `compact_request` rail gates on
   * `engine.compactNow === undefined` (session.ts route()/onCompact) — a
   * wrapper that forwards `capabilities` (advertising
   * `supportsManualCompact: true`, so the renderer shows an enabled Compact
   * row) but not the method would make every compaction request a silent
   * drop. Installing it as a constructor-assigned own property (not a
   * prototype method) mirrors the engine gate 1:1: absent on the wrapped
   * engine (child-shaped, flagged spawn) → absent on the wrapper, so Session
   * keeps failing closed exactly as before.
   *
   * Delegation is pass-through verbatim: events stream unchanged, and an
   * inner throw surfaces as a throw (Session.onCompact's own catch is the
   * documented defensive net) — the wrapper never swallows. A compaction is
   * NOT a turn and records NOTHING in the mirror: it has no user input to
   * project and `compaction_*` events have no HistoryItem form; the CLI's own
   * post-compaction transcript swap is picked up natively by the NEXT resumed
   * session's boot-time mirror read (CC-D) — `nextTurnOrdinal` advances only
   * in runTurn, keeping turn ids stable against the on-disk mirror.
   */
  compactNow?: (options: { signal: AbortSignal }) => AsyncIterable<AgentEvent>;
  /** Same own-property delegation: the restart action must reach the real engine through this wrapper. */
  restartStopped?: () => Promise<boolean>;
  listClaudeCommands?: () => Promise<ClaudeCommandRow[]>;

  constructor(
    private readonly engine: ClaudeShadowTranscriptHost,
    private readonly sink: ClaudeShadowTranscriptPort,
    private readonly sessionRef: string,
    private readonly bootHistory: readonly HistoryItem[],
    startingTurnOrdinal = 0,
    private readonly now: () => number = Date.now,
  ) {
    this.nextTurnOrdinal = startingTurnOrdinal;
    const innerCompact = this.engine.compactNow;
    if (innerCompact !== undefined) {
      this.compactNow = (options) => innerCompact.call(this.engine, options);
    }
    if (this.engine.listClaudeCommands) this.listClaudeCommands = () => this.engine.listClaudeCommands!();
    const innerRestart = this.engine.restartStopped;
    if (innerRestart !== undefined) {
      this.restartStopped = () => innerRestart.call(this.engine);
    }
  }

  get orchestrationPolicy() { return this.engine.orchestrationPolicy; }
  get verifyOrchestrationOff() { return this.engine.verifyOrchestrationOff?.bind(this.engine); }
  get orchestrationComposition() { return this.engine.orchestrationComposition; }
  get orchestrationCompositionReady() { return this.engine.orchestrationCompositionReady; }

  get capabilities(): EngineCapabilities {
    return this.engine.capabilities;
  }

  mode(): PermissionMode {
    return this.engine.mode();
  }

  reasoningEffort(): ReasoningEffort | undefined {
    return this.engine.reasoningEffort();
  }

  importBudgetBytes(): number | undefined { return this.engine.importBudgetBytes?.(); }

  setReasoningEffort(effort: ReasoningEffort | undefined): void {
    this.engine.setReasoningEffort(effort);
  }

  historyItems(): readonly HistoryItem[] {
    return this.bootHistory;
  }

  async readTranscript(): Promise<readonly HistoryItem[]> {
    if (this.projectionFailure) throw new Error("Claude transcript projection failed", { cause: this.projectionFailure });
    await this.sink.flushChecked?.();
    return projectClaudeHistory(await this.sink.list(this.sessionRef));
  }

  async *runTurn(input: string, options: RunTurnOptions): AsyncIterable<AgentEvent> {
    const turn = this.nextTurnOrdinal++;
    const events: AgentEvent[] = [];
    let accepted = options.onInputDispatched === undefined;
    try {
      for await (const event of this.engine.runTurn(input, { ...options, onInputAccepted: (nativeId) => { options.onInputAccepted?.(nativeId); accepted = true; } })) {
        if (event.type === "claude_turn_preview") { yield event; continue; }
        this.observeSubagent(event);
        events.push(event);
        yield event;
      }
    } finally {
      // The resume settle-patch that used to fire here is gone: the session row
      // is materialized and patched from `ClaudeEngine.onFirstSystemInit`
      // instead (host/index.ts), which is both earlier — the init, not the end
      // of the turn that carried it — and reads the engine's reconciled
      // snapshot rather than raw wire values.
      try {
        if (!accepted) return;
        const projected = projectClaudeTurn(input, events, this.now, turn).map((item) => options.turnId ? { ...item, turnId: options.turnId } : item);
        const rows = projected.map((data, index) => ({ turnOrdinal: turn, positionInTurn: index, itemId: `${turn}:${index}`, data }));
        for (const row of rows) this.attachSubagent(row);
        this.sink.record(this.sessionRef, rows);
      } catch (error) {
        this.projectionFailure = error;
        console.error(`[claude] shadow transcript projection failed for turn ${turn}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        // An interrupted tool can end the turn without producing a result row.
        for (const event of events) {
          if (event.type === "subagent_start" && !this.cards.get(event.toolCallId)?.result) this.cards.delete(event.toolCallId);
        }
      }
    }
  }

  async *recordNativeTurn(source: AsyncIterable<AgentEvent>, turnId: string): AsyncIterable<AgentEvent> {
    const turn = this.nextTurnOrdinal++;
    const events: AgentEvent[] = [];
    try {
      for await (const event of source) { this.observeSubagent(event); events.push(event); yield event; }
    } finally {
      try {
        const projected = projectClaudeTurn(undefined, events, this.now, turn).map(item => ({ ...item, turnId }));
        const rows = projected.map((data, positionInTurn) => ({ turnOrdinal: turn, positionInTurn, itemId: `${turn}:${positionInTurn}`, data }));
        for (const row of rows) this.attachSubagent(row);
        this.sink.record(this.sessionRef, rows);
      } catch (error) {
        this.projectionFailure = error;
        console.error(`[claude] native turn projection failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  dispose(reason: "session-close" | "host-shutdown"): Promise<void> {
    return this.engine.dispose(reason);
  }
}
