import { randomUUID } from "node:crypto";
import type {
  ReadSessionEventsInput,
  SessionEventCursor,
  SessionEventsPage,
  SessionStreamEvent,
} from "@anycode/core/sessions-api-contract";
import type { HostToUiMessage } from "../shared/protocol.js";
import { describeApproval } from "./approval-summary.js";

/** Events kept per session; an older cursor is answered with `reset: true`. */
export const SESSION_EVENT_FEED_CAPACITY = 5000;
/** Largest tool input (serialized JSON) and tool result text carried by one event. */
export const SESSION_EVENT_TEXT_LIMIT = 8 * 1024;
const TITLE_LIMIT = 200;
const DEFAULT_WAIT_MS = 15000;
const MAX_WAIT_MS = 25000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

type Distribute<T> = T extends unknown ? Omit<T, "seq" | "at"> : never;
type EventDraft = Distribute<SessionStreamEvent>;

const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

function pathsOf(input: unknown): string[] | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const found: string[] = [];
  for (const key of PATH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value !== "") found.push(value);
  }
  if (Array.isArray(record.paths)) for (const value of record.paths) if (typeof value === "string" && value !== "") found.push(value);
  return found.length === 0 ? undefined : found.slice(0, 20);
}

/** The input as JSON when it fits the limit; otherwise undefined (the event simply omits it). */
function boundedInput(input: unknown): unknown {
  if (input === undefined) return undefined;
  try {
    const json = JSON.stringify(input);
    if (json === undefined || json.length > SESSION_EVENT_TEXT_LIMIT) return undefined;
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function todoPlan(input: unknown): Array<{ content: string; status: "pending" | "in_progress" | "completed" }> | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const todos = (input as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) return undefined;
  const entries: Array<{ content: string; status: "pending" | "in_progress" | "completed" }> = [];
  for (const todo of todos) {
    if (todo === null || typeof todo !== "object") continue;
    const { content, status } = todo as { content?: unknown; status?: unknown };
    if (typeof content !== "string") continue;
    entries.push({ content, status: status === "in_progress" || status === "completed" ? status : "pending" });
  }
  return entries;
}

/**
 * Per-session ring of public stream events (long-poll source for the
 * Sessions API `read_session_events`). It sees every host -> UI message once,
 * projects the ones an outside client may read and drops the rest.
 */
export class SessionEventFeed {
  readonly epoch: string;
  private readonly events: SessionStreamEvent[] = [];
  private lastSeq = 0;
  private readonly requestByTurn = new Map<string, string>();
  private readonly errorByTurn = new Map<string, string>();
  private readonly wakers = new Set<() => void>();

  constructor(private readonly capacity: number = SESSION_EVENT_FEED_CAPACITY, private readonly now: () => number = Date.now, epoch: string = randomUUID()) {
    this.epoch = epoch;
  }

  /** Projects one host -> UI message into zero or more public events. Never throws. */
  record(message: HostToUiMessage): void {
    let drafts: EventDraft[];
    try { drafts = this.project(message); } catch { return; }
    if (drafts.length === 0) return;
    const at = this.now();
    for (const draft of drafts) {
      this.events.push({ ...draft, seq: ++this.lastSeq, at } as SessionStreamEvent);
    }
    if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity);
    for (const wake of [...this.wakers]) wake();
  }

  private cursor(seq: number): SessionEventCursor { return `${this.epoch}:${seq}`; }

  /**
   * Events after the cursor. Answers at once when there are any; otherwise it
   * waits for the first new event or `waitMs`. `signal` only releases the wait.
   */
  async read(input: Omit<ReadSessionEventsInput, "sessionId"> & { sessionId?: string }, signal?: AbortSignal): Promise<SessionEventsPage> {
    const sessionId = input.sessionId ?? "";
    if (input.tail === true) return { sessionId, events: [], nextCursor: this.cursor(this.lastSeq), reset: false };
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const waitMs = Math.min(Math.max(Math.trunc(input.waitMs ?? DEFAULT_WAIT_MS), 0), MAX_WAIT_MS);
    const oldest = this.events[0]?.seq ?? this.lastSeq + 1;

    let after = oldest - 1;
    let reset = false;
    if (input.cursor !== undefined) {
      const separator = input.cursor.lastIndexOf(":");
      const epoch = separator < 0 ? "" : input.cursor.slice(0, separator);
      const seq = separator < 0 ? NaN : Number(input.cursor.slice(separator + 1));
      if (epoch !== this.epoch || !Number.isInteger(seq) || seq < 0 || seq > this.lastSeq) {
        reset = true;
      } else if (seq < oldest - 1) {
        reset = true; // the ring dropped events the client never saw
      } else {
        after = seq;
      }
    }

    const collect = (): SessionEventsPage | undefined => {
      const start = this.events.findIndex((event) => event.seq > after);
      if (start < 0) return undefined;
      const page = this.events.slice(start, start + limit);
      return { sessionId, events: page, nextCursor: this.cursor(page[page.length - 1]!.seq), reset };
    };
    const ready = collect();
    if (ready) return ready;
    const empty = (): SessionEventsPage => ({ sessionId, events: [], nextCursor: this.cursor(Math.max(after, this.lastSeq)), reset });
    if (waitMs === 0 || signal?.aborted) return empty();

    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.wakers.delete(done); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, waitMs);
      this.wakers.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    return collect() ?? empty();
  }

  private project(message: HostToUiMessage): EventDraft[] {
    switch (message.type) {
      case "turn_started":
        this.requestByTurn.set(message.turnId, message.requestId);
        if (this.requestByTurn.size > 16) this.requestByTurn.delete(this.requestByTurn.keys().next().value!);
        return [{ type: "turn_started", turnId: message.turnId, requestId: message.requestId }];
      case "permission_request":
        return [{
          type: "approval_pending",
          approvalId: message.requestId,
          tool: message.toolName,
          description: describeApproval(message.toolName, message.input),
          answerable: message.toolName !== "ExitPlanMode" && message.toolName !== "AskUserQuestion",
          // main replaces this with the live External approvals switch of the session
          externalApproval: false,
        }];
      case "permission_settled":
        return [{ type: "approval_settled", approvalId: message.requestId, behavior: message.behavior, origin: message.origin }];
      case "mode_changed":
        return [{ type: "mode_changed", mode: message.mode }];
      case "agent_event":
        return message.turnId === "detached-subagent" ? [] : this.projectAgentEvent(message.turnId, message.event);
      default:
        return [];
    }
  }

  private projectAgentEvent(turnId: string, event: Extract<HostToUiMessage, { type: "agent_event" }>["event"]): EventDraft[] {
    switch (event.type) {
      case "text_delta":
        return [{ type: "text_delta", turnId, id: event.id, text: event.text }];
      case "reasoning_delta":
        return [{ type: "reasoning_delta", turnId, id: event.id, text: event.text }];
      case "tool_call": {
        const { id, name, input } = event.toolCall;
        const title = describeApproval(name, input);
        const paths = pathsOf(input);
        const bounded = boundedInput(input);
        const drafts: EventDraft[] = [{
          type: "tool_call",
          turnId,
          toolCallId: id,
          tool: name,
          title: (title === "" ? name : title).slice(0, TITLE_LIMIT),
          ...(paths ? { paths } : {}),
          ...(bounded !== undefined ? { input: bounded } : {}),
        }];
        if (name === "TodoWrite") {
          const entries = todoPlan(input);
          if (entries) drafts.push({ type: "plan", turnId, entries });
        }
        return drafts;
      }
      case "tool_execution_start":
        return [{ type: "tool_started", turnId, toolCallId: event.toolCallId }];
      case "tool_result": {
        const { outcome } = event;
        const truncated = outcome.modelText.length > SESSION_EVENT_TEXT_LIMIT;
        return [{
          type: "tool_result",
          turnId,
          toolCallId: outcome.toolCallId,
          status: outcome.status === "success" ? "ok" : "error",
          text: truncated ? outcome.modelText.slice(0, SESSION_EVENT_TEXT_LIMIT) : outcome.modelText,
          truncated,
          durationMs: outcome.durationMs,
        }];
      }
      case "plan_update":
        return [{ type: "plan", turnId, entries: event.entries.map(({ content, status }) => ({ content, status })) }];
      case "error":
        this.errorByTurn.set(turnId, event.error.message);
        if (this.errorByTurn.size > 16) this.errorByTurn.delete(this.errorByTurn.keys().next().value!);
        return [];
      case "loop_end": {
        const requestId = this.requestByTurn.get(turnId) ?? "";
        const errorText = this.errorByTurn.get(turnId);
        this.errorByTurn.delete(turnId);
        const reason = event.reason === "workspace_transition" ? "completed" : event.reason;
        return [{
          type: "turn_end",
          turnId,
          requestId,
          reason,
          ...(reason === "error" && errorText !== undefined ? { errorText } : {}),
        }];
      }
      default:
        return [];
    }
  }
}
