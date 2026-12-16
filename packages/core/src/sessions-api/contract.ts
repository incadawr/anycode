/**
 * Sessions API contract shared by the desktop host (event feed, options
 * catalog) and the `anycode-acp` IDE agent. Types only.
 */

/** Opaque: "<epoch>:<seq>". Clients never parse it. */
export type SessionEventCursor = string;

export type SessionStreamEvent = { seq: number; at: number } & (
  | { type: "turn_started"; turnId: string; requestId: string }
  | { type: "text_delta"; turnId: string; id: string; text: string }
  | { type: "reasoning_delta"; turnId: string; id: string; text: string }
  | {
      type: "tool_call";
      turnId: string;
      toolCallId: string;
      tool: string;
      title: string;
      paths?: string[];
      /** JSON, <= 8 KB, otherwise omitted. */
      input?: unknown;
    }
  | { type: "tool_started"; turnId: string; toolCallId: string }
  | {
      type: "tool_result";
      turnId: string;
      toolCallId: string;
      status: "ok" | "error";
      /** <= 8 KB. */
      text: string;
      truncated: boolean;
      durationMs?: number;
    }
  | {
      type: "plan";
      turnId: string;
      entries: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>;
    }
  | {
      type: "approval_pending";
      approvalId: string;
      tool: string;
      description: string;
      answerable: boolean;
      externalApproval: boolean;
    }
  | {
      type: "approval_settled";
      approvalId: string;
      behavior: "allow" | "deny";
      origin: "ui" | "external" | "timeout" | "turn_cancelled" | "disconnect" | "shutdown";
    }
  | { type: "mode_changed"; mode: string }
  | {
      type: "turn_end";
      turnId: string;
      requestId: string;
      reason: "completed" | "max_turns" | "cancelled" | "error";
      errorText?: string;
    }
);

export interface ReadSessionEventsInput {
  sessionId: string;
  /** No cursor and no tail: start from the oldest buffered event. */
  cursor?: SessionEventCursor;
  /** true: events = [], nextCursor = end of buffer (no wait). */
  tail?: boolean;
  /** 0..25000, default 15000. */
  waitMs?: number;
  /** 1..500, default 200. */
  limit?: number;
}

export interface SessionEventsPage {
  sessionId: string;
  events: SessionStreamEvent[];
  nextCursor: SessionEventCursor;
  /** Stale cursor (overflow or new epoch): events were skipped. */
  reset: boolean;
}

export type SessionEngineId = "core" | "codex" | "claude";

export interface SessionOptionModel {
  id: string;
  label: string;
  efforts: string[];
  default: boolean;
}

export interface SessionOptionConnection {
  /** Core: connection id; Codex: profile id ("system" or a profile). */
  id: string;
  label: string;
  default: boolean;
  /** false: the model list is unknown without a live session. */
  modelsKnown: boolean;
  models: SessionOptionModel[];
}

export interface SessionOptionEngine {
  id: SessionEngineId;
  label: string;
  /** false: engine not configured or not signed in. */
  available: boolean;
  /** null: no connection selector (Claude). */
  connectionLabel: "Connection" | "Account" | null;
  /** Claude: a single entry with id "default". */
  connections: SessionOptionConnection[];
  modes: Array<{ id: string; label: string }>;
  defaultMode: string;
}

export interface SessionOptionsCatalog {
  workspace: string;
  defaultEngine: SessionEngineId;
  engines: SessionOptionEngine[];
}
