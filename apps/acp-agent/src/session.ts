import { randomUUID } from "node:crypto";
import { RequestError, type AgentSideConnection, type SessionConfigOption, type SessionModeState, type StopReason } from "@agentclientprotocol/sdk";
import type { ReadSessionEventsInput, SessionEventsPage, SessionOptionsCatalog, SessionStreamEvent } from "@anycode/core/sessions-api-contract";
import { Approvals } from "./approvals.js";
import { NotRunningError } from "./discovery.js";
import { applyChange, buildConfig, DEFAULT_VALUE, toCreateParams, type Selection, type SelectionField } from "./options.js";
import { ToolError, type SessionsClient } from "./sessions-client.js";
import { eventToUpdates, RESET_NOTICE, stopReasonOf } from "./updates.js";

export const MAX_PROMPT_CHARS = 32_000;
const LOCKED_TEXT = "changes only in a new session";

export interface ShimContext {
  client: SessionsClient;
  conn: AgentSideConnection;
  log(message: string): void;
  /** Long-poll length for `read_session_events`. */
  waitMs: number;
}

/** User-facing text for a failure; a RequestError is what the IDE shows. */
export function explain(error: unknown, cwd: string): RequestError {
  if (error instanceof RequestError) return error;
  if (error instanceof NotRunningError) return new RequestError(-32000, error.message);
  if (error instanceof ToolError && (error.code === "project_not_enabled" || error.code === "not_trusted")) {
    return new RequestError(-32000, `AnyCode has not enabled "Allow agents to open tasks here" for ${cwd} (sidebar project menu), or the folder is not trusted.`);
  }
  return new RequestError(-32000, error instanceof Error ? error.message : "AnyCode request failed");
}

export class ShimSession {
  readonly id = randomUUID();
  private anycodeId: string | undefined;
  private cancelRequested = false;
  private pollAbort: AbortController | undefined;
  private turnStarted = false;
  private running = false;

  constructor(
    private readonly ctx: ShimContext,
    readonly cwd: string,
    private readonly catalog: SessionOptionsCatalog,
    private selection: Selection,
  ) {}

  get live(): boolean {
    return this.anycodeId !== undefined;
  }

  config(): { options: SessionConfigOption[]; modes: SessionModeState } {
    return buildConfig(this.catalog, this.selection, this.live);
  }

  async setOption(field: SelectionField, value: string): Promise<void> {
    if (!this.live) {
      const next = applyChange(this.catalog, this.selection, field, value);
      if (!next) throw RequestError.invalidParams(undefined, `"${value}" is not an available ${field} value`);
      this.selection = next;
      return;
    }
    if (field !== "effort" && field !== "mode") throw RequestError.invalidParams(undefined, `${field} ${LOCKED_TEXT}`);
    if (value === DEFAULT_VALUE && field === "effort") throw RequestError.invalidParams(undefined, "Pick an explicit effort; the default cannot be restored on a running task");
    const next = applyChange(this.catalog, this.selection, field, value);
    if (!next) throw RequestError.invalidParams(undefined, `"${value}" is not an available ${field} value`);
    try {
      await this.ctx.client.call("set_session_options", { sessionId: this.anycodeId, [field]: value });
    } catch (error) {
      throw explain(error, this.cwd);
    }
    this.selection = next;
  }

  async cancel(): Promise<void> {
    if (!this.running) return;
    this.cancelRequested = true;
    // Before our own turn starts cancel_turn would stop a turn the user started in AnyCode: just stop waiting.
    if (!this.turnStarted) {
      this.pollAbort?.abort();
      return;
    }
    await this.ctx.client.call("cancel_turn", { sessionId: this.anycodeId }).catch(() => this.ctx.log("cancel_turn failed"));
  }

  async prompt(text: string): Promise<StopReason> {
    if (this.running) throw RequestError.invalidRequest(undefined, "A prompt is already running in this session");
    if (text.length > MAX_PROMPT_CHARS) throw RequestError.invalidParams(undefined, `Prompt is too long (${text.length} characters; the limit is ${MAX_PROMPT_CHARS}).`);
    this.running = true;
    this.cancelRequested = false;
    this.turnStarted = false;
    try {
      return await this.runPrompt(text);
    } catch (error) {
      throw explain(error, this.cwd);
    } finally {
      this.running = false;
    }
  }

  private async ensureLive(): Promise<string> {
    if (this.anycodeId) return this.anycodeId;
    const created = await this.ctx.client.call<{ sessionId: string }>("create_session", { workspace: this.cwd, ...toCreateParams(this.catalog, this.selection) });
    this.anycodeId = created.sessionId;
    // The locked selectors must stop offering the other values.
    await this.ctx.conn.sessionUpdate({ sessionId: this.id, update: { sessionUpdate: "config_option_update", configOptions: this.config().options } }).catch(() => this.ctx.log("config_option_update failed"));
    return created.sessionId;
  }

  private read(input: ReadSessionEventsInput, signal?: AbortSignal): Promise<SessionEventsPage> {
    const wait = input.waitMs ?? 0;
    return this.ctx.client.call<SessionEventsPage>("read_session_events", { ...input }, { timeoutMs: wait + 15_000, ...(signal ? { signal } : {}) });
  }

  private async runPrompt(text: string): Promise<StopReason> {
    const sessionId = await this.ensureLive();
    const { conn, client, log } = this.ctx;
    const approvals = new Approvals({
      conn,
      acpSessionId: this.id,
      log,
      answer: (approvalId, decision) => client.call("answer_approval", { sessionId, approvalId, decision }),
    });
    const update = (u: Parameters<AgentSideConnection["sessionUpdate"]>[0]["update"]) => conn.sessionUpdate({ sessionId: this.id, update: u });

    if (this.cancelRequested) return "cancelled";
    let cursor = (await this.read({ sessionId, tail: true })).nextCursor;
    if (this.cancelRequested) return "cancelled";
    const sent = await client.call<{ messageId?: string; state?: string; detail?: string; envelope?: { messageId?: string } }>("send_message", {
      sessionId,
      payload: text,
      mode: "next_turn",
      idempotencyKey: randomUUID(),
    });
    const messageId = sent.messageId ?? sent.envelope?.messageId;
    if (!messageId) throw new RequestError(-32000, "AnyCode did not return a message id");
    if (sent.state === "rejected") throw new RequestError(-32000, sent.detail ?? "AnyCode rejected the message");

    // Stop arrived while send_message was in flight and the host already started our turn (acknowledged):
    // it is ours to stop. A queued message keeps the plain "stop waiting" behaviour.
    const startedAfterCancel = this.cancelRequested && sent.state === "acknowledged";
    if (startedAfterCancel) this.turnStarted = true;
    let cancelSent = false;
    let turnId: string | undefined;
    for (;;) {
      if (this.cancelRequested && !this.turnStarted) return "cancelled";
      this.pollAbort = new AbortController();
      let page: SessionEventsPage;
      try {
        page = await this.read({ sessionId, cursor, waitMs: this.ctx.waitMs }, this.pollAbort.signal);
      } catch (error) {
        if (this.cancelRequested && !this.turnStarted) return "cancelled";
        if (error instanceof ToolError && error.code === "superseded") continue;
        throw error;
      }
      cursor = page.nextCursor;
      if (page.reset) await update(RESET_NOTICE);
      for (const event of page.events) {
        const end = await this.handle(event, { messageId, turnId, approvals, update });
        if (end.turnId) {
          turnId = end.turnId;
          this.turnStarted = true;
        }
        if (end.result !== undefined) return startedAfterCancel ? "cancelled" : end.result;
      }
      if (startedAfterCancel && !cancelSent) {
        cancelSent = true;
        await client.call("cancel_turn", { sessionId }).catch(() => log("cancel_turn failed"));
      }
      // Our turn has not started: a late rejection (stopped by the user, queue cleared) would never produce events.
      if (!turnId && (page.events.length === 0 || page.reset)) {
        const rejected = await this.rejection(messageId);
        if (rejected) {
          if (this.cancelRequested) return "cancelled";
          throw new RequestError(-32000, rejected);
        }
      }
    }
  }

  /** Detail of a terminal rejection of the message, otherwise undefined. */
  private async rejection(messageId: string): Promise<string | undefined> {
    try {
      const status = await this.ctx.client.call<{ state?: string; detail?: string }>("get_message_status", { messageId });
      return status.state === "rejected" ? status.detail ?? "AnyCode rejected the message" : undefined;
    } catch {
      return undefined;
    }
  }

  private async handle(
    event: SessionStreamEvent,
    state: { messageId: string; turnId: string | undefined; approvals: Approvals; update: (u: Parameters<AgentSideConnection["sessionUpdate"]>[0]["update"]) => Promise<void> },
  ): Promise<{ turnId?: string; result?: StopReason }> {
    switch (event.type) {
      case "turn_started":
        return event.requestId === state.messageId ? { turnId: event.turnId } : {};
      case "turn_end":
        if (event.requestId !== state.messageId) return {};
        if (event.reason === "error") throw new RequestError(-32000, event.errorText ?? "The AnyCode turn failed");
        return { result: stopReasonOf(event.reason) };
      case "approval_pending":
        state.approvals.pending(event);
        return {};
      case "approval_settled":
        state.approvals.settled(event);
        return {};
      case "mode_changed": {
        const next = applyChange(this.catalog, this.selection, "mode", event.mode);
        if (next) this.selection = next;
        const { options } = this.config();
        await state.update({ sessionUpdate: "current_mode_update", currentModeId: event.mode });
        await state.update({ sessionUpdate: "config_option_update", configOptions: options });
        return {};
      }
      default:
        // Turn-scoped events of any other turn (a queued earlier one) are not ours.
        if ("turnId" in event && event.turnId !== state.turnId) return {};
        for (const u of eventToUpdates(event)) await state.update(u);
        return {};
    }
  }
}
