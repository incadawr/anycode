import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import type { SessionStreamEvent } from "@anycode/core/sessions-api-contract";

type Ev<T extends SessionStreamEvent["type"]> = Extract<SessionStreamEvent, { type: T }>;

// Mirror of host/engines/acp/events.ts (the opposite direction): AnyCode tool name -> ACP tool kind.
const KINDS: Record<string, ToolKind> = {
  Read: "read",
  Edit: "edit",
  Write: "edit",
  ApplyPatch: "edit",
  Bash: "execute",
  CodexExec: "execute",
  Grep: "search",
  Glob: "search",
  WebFetch: "fetch",
};

export const toolKind = (tool: string): ToolKind => KINDS[tool] ?? "other";

export const WAITING_TITLE = "Waiting for approval in the AnyCode window: ";

/** Tool-call events carry no turn-independent state, so mapping is a pure function of the event. */
export function eventToUpdates(event: SessionStreamEvent): SessionUpdate[] {
  switch (event.type) {
    case "text_delta":
      return [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text } }];
    case "reasoning_delta":
      return [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.text } }];
    case "tool_call":
      return [
        {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          title: event.title,
          kind: toolKind(event.tool),
          status: "pending",
          ...(event.paths?.length ? { locations: event.paths.map((path) => ({ path })) } : {}),
          ...(event.input !== undefined ? { rawInput: event.input } : {}),
        },
      ];
    case "tool_started":
      return [{ sessionUpdate: "tool_call_update", toolCallId: event.toolCallId, status: "in_progress" }];
    case "tool_result":
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: event.status === "ok" ? "completed" : "failed",
          content: event.text ? [{ type: "content", content: { type: "text", text: event.text } }] : [],
        },
      ];
    case "plan":
      return [{ sessionUpdate: "plan", entries: event.entries.map((entry) => ({ ...entry, priority: "medium" as const })) }];
    default:
      return [];
  }
}

export const stopReasonOf = (reason: Ev<"turn_end">["reason"]) =>
  reason === "completed" ? ("end_turn" as const) : reason === "max_turns" ? ("max_turn_requests" as const) : ("cancelled" as const);

export const RESET_NOTICE: SessionUpdate = {
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text: "(part of the output was skipped)" },
};
