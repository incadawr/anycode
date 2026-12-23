import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { withDeadline } from "../shared/deadline.js";
import type { CommunicationPrincipal } from "./communication-dispatch.js";
import type { AgentDelivery } from "../shared/communication.js";

const namespace = (principal: CommunicationPrincipal) => principal.kind === "external" ? "external" : JSON.stringify([principal.sessionId, principal.tabId]);

export interface PeerMessageBudget { chainId: string; startedAt: number; hop: number; acceptedAt: number; senderWorkspace: string }

export type CommunicationRecord = AgentDelivery & { subscription?: { state: "pending" | "explicit" | "auto" | "unknown"; messageId?: string }; peer?: PeerMessageBudget; everQueued?: boolean; idempotencyKey?: string; principal?: CommunicationPrincipal; workspace?: string; projectRoot?: string; hostPid?: number | null };

const DELIVERY_KINDS = ["core_seam", "next_turn", "native_input"];
const REASON_CODES = ["core_seam_inactive"];
/** Optional, additive delivery fields from a host reply; unknown values (older/newer hosts) are dropped. */
export function deliveryExtras(raw: unknown): Pick<AgentDelivery, "deliveryKind" | "reasonCode"> {
  const { deliveryKind, reasonCode } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    ...(DELIVERY_KINDS.includes(deliveryKind as string) ? { deliveryKind: deliveryKind as AgentDelivery["deliveryKind"] } : {}),
    ...(REASON_CODES.includes(reasonCode as string) ? { reasonCode: reasonCode as AgentDelivery["reasonCode"] } : {}),
  };
}
/** Copies a host-reported delivery observation onto the ledger record; absent optional fields clear stale ones. */
export function applyDeliveryUpdate(record: CommunicationRecord, current: Pick<AgentDelivery, "state" | "detail"> & Partial<Pick<AgentDelivery, "deliveryKind" | "reasonCode">>): void {
  if (current.state === "queued" || record.state === "queued") record.everQueued = true;
  record.state = current.state; record.detail = current.detail;
  delete record.deliveryKind; delete record.reasonCode;
  Object.assign(record, deliveryExtras(current));
}

/** Atomic private write (mode 0600, temp file + rename); the default ledger and discovery writer. */
export async function writePrivateFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** A ledger write (or another storage step of a send) did not finish in time. It may still finish later. */
export class StorageTimeoutError extends Error {
  readonly code = "storage_timeout";
  constructor(message = "storage_timeout: the message ledger write did not finish in time") {
    super(message);
    this.name = "StorageTimeoutError";
  }
}

/** One legacy record store and write queue, shared by its callers. */
export async function createCommunicationLedger(
  ledgerFile: string,
  writeLedger: (path: string, text: string) => Promise<void> = writePrivateFile,
  { writeDeadlineMs = 5_000 }: { writeDeadlineMs?: number } = {},
) {
  const messages = new Map<string, CommunicationRecord>();
  try {
    const prior = JSON.parse(await readFile(ledgerFile, "utf8")) as CommunicationRecord[];
    for (const record of prior) {
      // GitHub #19: a renderer reload never restarts this server, and an app
      // restart must NOT downgrade a settled delivery merely because the
      // runtime restarted — acknowledged/rejected/unknown (and their detail)
      // survive unchanged. Only a LOST host generation downgrades a still-
      // queued record later, in `reconcile` (no automatic model replay).
      if (record.envelope?.messageId) {
        if (record.detail === "Dispatch pending") { record.state = "unknown"; record.detail = "Host response unavailable; do not blindly resend"; }
        if (record.subscription?.state === "pending") record.subscription.state = "unknown";
        messages.set(record.envelope.messageId, record);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dirname(ledgerFile), { recursive: true, mode: 0o700 });
  // One chain of real writes: a second concurrent write could let a late rename replace a newer file.
  let writes: Promise<void> = Promise.resolve();
  /** The active write is past its deadline; nothing new is queued behind it. */
  let overdue = false;
  /** A caller was refused, so the current state has to be written again. A merely slow write does not set it. */
  let dirty = false;
  let followUpQueued = false;
  const snapshot = () => [...messages.values()].map(record => ({ id: record.envelope.messageId, text: JSON.stringify(record) }));
  const write = async (entries: ReturnType<typeof snapshot>) => {
    const timer = setTimeout(() => { overdue = true; }, writeDeadlineMs);
    timer.unref();
    try {
      // Preserve snapshot ordering; omit reservations deleted because their acceptance failed.
      const retained = entries.filter(entry => messages.has(entry.id));
      await writeLedger(ledgerFile, `[${retained.map(entry => {
        const record = JSON.parse(entry.text) as CommunicationRecord;
        if (record.subscription?.messageId && !messages.has(record.subscription.messageId)) record.subscription = { state: "pending" };
        return JSON.stringify(record);
      }).join(",")}]`);
    } finally {
      clearTimeout(timer);
      overdue = false;
      if (dirty) queueFollowUp();
    }
  };
  function queueFollowUp() {
    if (followUpQueued) return;
    followUpQueued = true;
    writes = writes.catch(() => {}).then(() => {
      followUpQueued = false;
      dirty = false;
      return write(snapshot());
    }).catch(error => console.error("[communication] ledger follow-up write failed", error));
  }
  const bounded = (work: Promise<void>, onExpire: () => void = () => {}) =>
    withDeadline(work, writeDeadlineMs, () => { onExpire(); return new StorageTimeoutError(); });
  const persist = () => {
    if (overdue) { dirty = true; return Promise.reject(new StorageTimeoutError()); }
    const entries = snapshot();
    let abandoned = false;
    let running = false;
    // An abandoned write that has not started is left to the follow-up.
    writes = writes.catch(() => {}).then(() => {
      if (abandoned) return;
      running = true;
      return write(entries).finally(() => { running = false; });
    });
    // The caller's timer was armed just before the write's own, so it has to mark a running write overdue itself.
    return bounded(writes, () => { abandoned = true; dirty = true; if (running) overdue = true; });
  };
  /** Waits for the queued writes, follow-up included, and reports a real write error. */
  const drain = async () => {
    let tail: Promise<void>;
    do { tail = writes; await tail; } while (tail !== writes);
  };
  // Creation settles only with its first write: an instance abandoned earlier could later
  // overwrite what a second instance on the same path accepted. Callers bound their own wait.
  writes = write(snapshot());
  await writes;
  return {
    messages,
    persist,
    flush: () => bounded(drain()),
    findByIdempotencyKey: (key: string, principal: CommunicationPrincipal) => [...messages.values()].find((record) => record.idempotencyKey === key && namespace(record.principal ?? { kind: "external" }) === namespace(principal)),
    isFull: () => messages.size >= 10000,
  };
}
