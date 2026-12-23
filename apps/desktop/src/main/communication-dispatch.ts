import { randomUUID } from "node:crypto";
import type { AgentDelivery, AgentEnvelope } from "../shared/communication.js";
import { applyDeliveryUpdate, deliveryExtras, StorageTimeoutError, type createCommunicationLedger, type CommunicationRecord } from "./communication-ledger.js";
import { withDeadline } from "../shared/deadline.js";

/** Main-owned identity, never decoded from tool arguments. */
export type CommunicationPrincipal = { kind: "external" } | { kind: "session"; sessionId: string; tabId: string };
export type CommunicationSendInput = Pick<AgentEnvelope, "payload" | "mode" | "kind" | "correlationId" | "replyTo"> & { sessionId: string; idempotencyKey?: string };
const unavailable = "Host response unavailable; do not blindly resend";
/** Only where it is proven that nothing with this key was or will be delivered. */
const notDelivered = () => new StorageTimeoutError("storage_timeout: AnyCode could not access its storage in time. The message was not delivered. You can retry with the same idempotencyKey. If this repeats, restart AnyCode.");
/** Before the key lookup an earlier attempt may have been delivered, and the record must not be read unauthorised. */
const nothingSent = () => new StorageTimeoutError("storage_timeout: AnyCode could not access its storage in time. This attempt did not send anything. The result of an earlier attempt with the same idempotencyKey is unknown. Retry with the same idempotencyKey. If this repeats, restart AnyCode.");
function projectResponse(raw: unknown): Pick<AgentDelivery, "state" | "detail" | "deliveryKind" | "reasonCode"> {
  if (!raw || typeof raw !== "object") return { state: "unknown", detail: unavailable };
  const { state, detail } = raw as Record<string, unknown>;
  if (!["queued", "acknowledged", "rejected", "unknown"].includes(state as string) || (detail !== undefined && typeof detail !== "string")) return { state: "unknown", detail: unavailable };
  return { state: state as AgentDelivery["state"], detail: detail === "Dispatch pending" ? unavailable : detail as string | undefined, ...deliveryExtras(raw) };
}

export function createCommunicationDispatch(options: {
  ledger: Awaited<ReturnType<typeof createCommunicationLedger>>;
  authorize: (sessionId: string) => Promise<{ workspace: string; projectRoot?: string; pid?: number | null }>;
  resolvePath: (path: string) => Promise<string>;
  post: (sessionId: string, envelope: AgentEnvelope, workspace: string) => Promise<unknown>;
  markLostGeneration: (record: CommunicationRecord) => Promise<unknown>;
  dispatchTimeoutMs?: number;
  /** Deadline for the side-effect-free checks before a message is reserved. */
  storageTimeoutMs?: number;
  nativeSessionsEnabled?: boolean;
}) {
  const { messages, persist } = options.ledger;
  // Exclude these records from display restoration until the real post settles,
  // even if the deadline has already rewritten their pending detail.
  const inFlight = new Set<string>();
  const pending = new Map<string, Promise<CommunicationRecord>>();
  const expiryTimers = new Map<string, NodeJS.Timeout>();
  const scheduleExpiry = (record: CommunicationRecord) => {
    const messageId = record.envelope.messageId;
    const due = Date.parse(record.envelope.createdAt) + (options.dispatchTimeoutMs ?? 20_000) - Date.now();
    const timer = setTimeout(() => {
      expiryTimers.delete(messageId);
      if (record.detail !== "Dispatch pending") return;
      record.state = "unknown"; record.detail = unavailable;
      void persist().catch(() => {});
    }, Math.max(0, due));
    timer.unref(); expiryTimers.set(messageId, timer);
  };
  const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error("Send aborted"); };
  const send = async (principal: CommunicationPrincipal, input: CommunicationSendInput, signal?: AbortSignal, authorize = options.authorize, admit?: (record: CommunicationRecord) => void, beforePost?: () => void): Promise<CommunicationRecord> => {
    checkAbort(signal);
    // No side effects in here, so an answer that arrives after the deadline can do nothing.
    const { recipient, workspace } = await withDeadline((async () => {
      const recipient = await authorize(input.sessionId);
      const workspace = await options.resolvePath(recipient.workspace);
      await authorize(input.sessionId);
      return { recipient, workspace };
    })(), options.storageTimeoutMs ?? 5_000, input.idempotencyKey ? nothingSent : notDelivered);
    checkAbort(signal);
    // Reservation is synchronous after authorization: a second caller sees the
    // first record before any disk or host await can open a duplicate dispatch.
    if (input.idempotencyKey) {
      const existing = options.ledger.findByIdempotencyKey(input.idempotencyKey, principal);
      if (existing) {
        const e = existing.envelope;
        if (e.recipientSessionId !== input.sessionId || e.payload !== input.payload || e.mode !== input.mode || e.kind !== input.kind || e.correlationId !== input.correlationId || e.replyTo !== input.replyTo) throw new Error("Idempotency key reused with different input");
        const record = await (pending.get(e.messageId) ?? existing);
        checkAbort(signal); return record;
      }
    }
    if (options.ledger.isFull()) throw new Error("Message ledger full; restart with a new discovery file after archiving ledger");
    const sender = principal.kind === "external" ? "authenticated-local-supervisor" : `session:${principal.sessionId}`;
    const envelope: AgentEnvelope = { messageId: randomUUID(), sender, recipientSessionId: input.sessionId, payload: input.payload, mode: input.mode, kind: input.kind, correlationId: input.correlationId, replyTo: input.replyTo, createdAt: new Date().toISOString() };
    if (options.nativeSessionsEnabled && principal.kind === "session") envelope.principal = { ...principal };
    const projectRoot = recipient.projectRoot;
    const record: CommunicationRecord = { envelope, state: "unknown", detail: "Dispatch pending", idempotencyKey: input.idempotencyKey, workspace, ...(projectRoot !== undefined && projectRoot !== workspace ? { projectRoot } : {}), hostPid: recipient.pid };
    if (principal.kind === "session") record.principal = { ...principal };
    admit?.(record); // Synchronous reservation shares the dedup boundary.
    messages.set(envelope.messageId, record);
    inFlight.add(envelope.messageId); scheduleExpiry(record);
    const delivery = (async () => {
      try {
        try { await persist(); } // Durable acceptance BEFORE any delivery side effect.
        catch (error) {
          // A timed-out write may still land; the ledger's follow-up write then removes the record.
          const timedOut = error instanceof StorageTimeoutError;
          if (record.peer || timedOut) {
            messages.delete(envelope.messageId);
            clearTimeout(expiryTimers.get(envelope.messageId)); expiryTimers.delete(envelope.messageId);
          }
          throw timedOut ? notDelivered() : error;
        }
        // The shared outcome belongs to the durable message; each caller
        // checks its own cancellation independently after joining it.
        if (signal?.aborted) return record;
        try {
          beforePost?.();
          const response = projectResponse(await options.post(input.sessionId, envelope, recipient.workspace));
          applyDeliveryUpdate(record, response);
        } catch { record.state = "unknown"; record.detail = unavailable; }
      } finally { inFlight.delete(envelope.messageId); }
      try {
        await options.markLostGeneration(record);
        await persist();
      } catch (error) {
        // The host already has the message, so report its actual state rather than "not delivered".
        if (!(error instanceof StorageTimeoutError)) throw error;
      }
      return record;
    })();
    pending.set(envelope.messageId, delivery);
    try { const result = await delivery; checkAbort(signal); return result; } finally { pending.delete(envelope.messageId); }
  };
  return { send, inFlight, dispose() { for (const timer of expiryTimers.values()) clearTimeout(timer); expiryTimers.clear(); } };
}
