/**
 * Own conversation envelope (Phase 1, design §2.1). No type from the "ai" SDK
 * appears above the provider layer: the loop, context manager and persistence
 * all speak ChatMessage/HistoryItem; provider/sdk-mapping.ts converts to SDK
 * shapes at the boundary.
 */

import type { TokenUsage } from "./events.js";
import type { ToolCallStatus } from "./tools.js";
import type { ImageAttachment } from "./images.js";
import type { ToolResultPresentation } from "./subagent-card.js";

export interface AssistantTextPart {
  type: "text";
  text: string;
}

export interface AssistantToolCallPart {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  /** Always a JSON object. Invalid model input is sanitized to {} before append (design §2.9). */
  input: unknown;
}

/**
 * The route that produced a reasoning part. Reasoning is replayed only to the
 * same route: signatures are provider-bound (GitHub #41).
 */
export interface ReasoningSource {
  transport: string;
  /** Only factual mode selects a stored summary; unset preserves original replay. */
  replayFactual?: boolean;
  /** The route accepts unsigned Anthropic thinking blocks. */
  replayUnsigned?: boolean;
  /** Compatibility for endpoints declaring reasoning_content on tool messages. */
  requireReasoningContent?: boolean;
  /** Catalog entry name; absent for a custom endpoint. */
  provider?: string;
  baseUrl: string;
  model: string;
}

/**
 * Model reasoning kept for replay on the next request (GitHub #41). Never part
 * of "the assistant's text": final answers, reports and titles skip it.
 */
export interface AssistantReasoningPart {
  type: "reasoning";
  /** Original text and metadata remain untouched for audit. */
  factualSummary?: Readonly<{
    text: string;
    tokenCap: number;
    model: string;
    usage: TokenUsage;
  }>;
  text: string;
  /** Provider metadata kept verbatim (anthropic `signature` / `redactedData`). */
  providerMetadata?: Record<string, Record<string, unknown>>;
  source?: ReasoningSource;
}

export type AssistantPart = AssistantTextPart | AssistantToolCallPart | AssistantReasoningPart;

export interface ToolResultPart {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  /** Model-visible result text (= ToolCallOutcome.modelText). */
  text: string;
  /** Present only on successful image-capable tool outcomes; microcompact clears it together with the text. */
  images?: ImageAttachment[];
  /** Kept for persistence/analytics; only `text` reaches the model. */
  status: ToolCallStatus;
  /**
   * Persistence/hydration only (slice S1, CUT-S1 §2.3): NOT part of
   * messageTokenText (context/history.ts) and never mapped onto an SDK
   * message (provider/sdk-mapping.ts) — the model never sees this field on
   * any transport.
   */
  presentation?: ToolResultPresentation;
}

export type ChatMessage =
  | { role: "user"; content: string; images?: ImageAttachment[] }
  | { role: "assistant"; content: AssistantPart[] }
  | { role: "tool"; content: ToolResultPart[] };

/** Presentation-only terminal failure, stored separately from model history. */
export interface TurnErrorRecord {
  kind: "turn_error";
  id: string;
  createdAt: number;
  turnId: string;
  engine: string;
  model: string;
  afterItemId?: string;
  nativeTurnId?: string;
  afterNativeTurnId?: string;
  error: { name: string; message: string; code?: string };
}

export interface HistoryItem {
  /** Display-only identity in the durable multi-runtime transcript. */
  segmentId?: string;
  sourceItemId?: string;
  /** Display-only delivery provenance, retained after the transient input journal is pruned. */
  nativeTurnId?: string;
  runtimeInputDigest?: string;
  /** Stable uuid; persisted as-is. */
  id: string;
  /** Epoch milliseconds. */
  createdAt: number;
  message: ChatMessage;
  /** Cached token estimate (items are immutable after append; replacement recomputes). */
  tokenEstimate?: number;
  kind?: "normal" | "compact_summary" | "microcompact_cleared" | "compaction_redacted";
  /**
   * causal identity (presentation-only, sqlite JSON keeps the whole
   * item as-is — no migration): `turnId` is the HOST-OWNED outer turn UUID
   * (Session.runTurn's `turn_started` id), `step` is the loop's inner request
   * ordinal within that outer turn (the `turn_start.turn` counter, 1-based).
   * Stamps: a user item {step:0} (the frame precedes the first model request
   * of its outer turn); an assistant item the ordinal of the model step that
   * produced it; a tool-result item the ordinal of the step whose dispatch
   * settled it (cancelled stragglers included). NEVER part of
   * messageTokenText or any SDK mapping — the model never sees it. Absent on
   * every pre-117 item and on any writer that did not thread the stamps
   * (foreign engines, compaction swaps) — readers treat absent as "unknown"
   * and never guess.
   */
  turnId?: string;
  step?: number;
  /**
   * slice 2: marks a `role:"user"` item the human never typed — the
   * host injected it on the model's behalf (a detached background child's
   * terminal report). `role` stays "user" (owner decision, spec §4bis item 1:
   * the MODEL must not be able to tell the two apart), so this field exists
   * purely for PRESENTATION — a renderer/CLI reading persisted history picks
   * a different view for it without the model-facing role ever lying about
   * who "spoke". Absent = an ordinary human-typed turn (the overwhelming
   * majority of items).
   */
  origin?: "system";
}
