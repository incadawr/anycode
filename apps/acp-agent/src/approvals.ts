import type { AgentSideConnection, SessionUpdate } from "@agentclientprotocol/sdk";
import type { SessionStreamEvent } from "@anycode/core/sessions-api-contract";
import { WAITING_TITLE } from "./updates.js";

type Pending = Extract<SessionStreamEvent, { type: "approval_pending" }>;
type Settled = Extract<SessionStreamEvent, { type: "approval_settled" }>;

export interface ApprovalDeps {
  conn: Pick<AgentSideConnection, "requestPermission" | "sessionUpdate">;
  acpSessionId: string;
  /** `answer_approval`; resolves to the tool status ("answered", "already_answered", ...). */
  answer(approvalId: string, decision: "allow" | "deny"): Promise<unknown>;
  log(message: string): void;
}

const callId = (approvalId: string) => `approval-${approvalId}`;

/**
 * Surfaces AnyCode approvals in the IDE. It never flips External approvals: when the task does not
 * accept outside answers the request is only shown, and the human answers in the AnyCode window.
 */
export class Approvals {
  private readonly shown = new Set<string>();
  private readonly asked = new Set<string>();

  constructor(private readonly deps: ApprovalDeps) {}

  pending(event: Pending): void {
    const { conn, acpSessionId } = this.deps;
    if (event.answerable && event.externalApproval) {
      this.asked.add(event.approvalId);
      const title = event.description || event.tool;
      // Show the call first so the IDE can attach the permission dialog to a known tool call.
      void this.update({ sessionUpdate: "tool_call", toolCallId: callId(event.approvalId), title, kind: "other", status: "pending" });
      // Not awaited: an open IDE dialog must not block the event stream.
      void conn
        .requestPermission({
          sessionId: acpSessionId,
          toolCall: { toolCallId: callId(event.approvalId), title, kind: "other", status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })
        .then(async (response) => {
          if (response.outcome.outcome !== "selected") return;
          await this.deps.answer(event.approvalId, response.outcome.optionId === "allow" ? "allow" : "deny");
        })
        .catch(() => this.deps.log("approval answer failed"));
      return;
    }
    this.shown.add(event.approvalId);
    void this.update({
      sessionUpdate: "tool_call",
      toolCallId: callId(event.approvalId),
      title: `${WAITING_TITLE}${event.description || event.tool}`,
      kind: "other",
      status: "pending",
    });
  }

  settled(event: Settled): void {
    if (!this.shown.delete(event.approvalId) && !this.asked.delete(event.approvalId)) return;
    void this.update({
      sessionUpdate: "tool_call_update",
      toolCallId: callId(event.approvalId),
      status: event.behavior === "allow" ? "completed" : "failed",
    });
  }

  private update(update: SessionUpdate): Promise<void> {
    return this.deps.conn.sessionUpdate({ sessionId: this.deps.acpSessionId, update }).catch(() => this.deps.log("session update failed"));
  }
}
