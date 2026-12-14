import type { CommunicationBroker } from "./communication-broker.js";
import type { CommunicationRecord } from "./communication-ledger.js";
import type { PeerHost } from "./session-peers.js";
import { parseSessionPeerTurnEvent, type SessionPeerTurnEvent } from "../shared/session-peers.js";

/** Runtime custody is never reconstructed from disk. Only authenticated terminal pushes enter here. */
export function createSessionPeerReplyCoordinator(broker: CommunicationBroker, deps: {
  current(id: string): PeerHost | undefined;
  sendAuto(caller: PeerHost, source: CommunicationRecord, payload: string, progress?: boolean): Promise<CommunicationRecord>;
  notifyLoss?(sender: PeerHost, source: CommunicationRecord): Promise<unknown>;
  notifyRejected?(sender: PeerHost, source: CommunicationRecord): Promise<unknown>;
  clock?: () => number;
}) {
  type Entry = { source: CommunicationRecord; host: PeerHost; sender: PeerHost; terminal?: SessionPeerTurnEvent; sending?: boolean; waitingSince?: number; notified?: boolean; reporting?: boolean };
  const entries = new Map<string, Entry>();
  const current = (host: PeerHost) => {
    const now = deps.current(host.sessionId);
    return now?.live && now.proc === host.proc && now.tabId === host.tabId && now.generation === host.generation &&
      now.workspaceKey === host.workspaceKey && now.workspace === host.workspace;
  };
  const live = (e: Entry) => current(e.host) && current(e.sender);
  const unknown = (e: Entry) => {
    if (e.source.subscription?.state === "pending") e.source.subscription.state = "unknown";
    entries.delete(e.source.envelope.messageId);
  };
  const lost = (e: Entry) => {
    const wake = e.source.subscription?.state === "pending" && current(e.sender) && !current(e.host);
    unknown(e);
    if (wake) return deps.notifyLoss?.(e.sender, e.source).catch(() => {});
  };
  // Reuse the broker's lifecycle tick. Only the authenticated receiving turn
  // can report progress, never a different turn that happened to be busy.
  const network = async (e: Entry) => {
    if (e.reporting || e.terminal || e.source.subscription?.state !== "pending") return;
    const host = deps.current(e.host.sessionId);
    if (!host?.turnContext?.deliveredMessageIds.includes(e.source.envelope.messageId)) return;
    const waiting = host.activity === "waiting_network";
    if (waiting) {
      const now = (deps.clock ?? Date.now)();
      e.waitingSince ??= now;
      if (e.notified || now - e.waitingSince < 60_000) return;
    } else {
      e.waitingSince = undefined;
      if (!e.notified || host.activity !== "running") return;
    }
    e.reporting = true;
    e.notified = waiting;
    try {
      await deps.sendAuto({ ...host, turnContext: undefined }, e.source, JSON.stringify({
        source: "peer_activity", requestId: e.source.envelope.messageId, turnId: host.turnContext.turnId,
        status: waiting ? "waiting_for_network" : "resumed", terminal: false,
      }), true);
    } catch { /* A progress failure must leave the terminal subscription intact. */ }
    finally { e.reporting = false; }
  };
  const deliver = (e: Entry) => {
    if (!e.terminal || e.terminal.type !== "session_peer_terminal" || e.sending || e.source.subscription?.state !== "pending") return;
    if (!live(e)) { void lost(e); void broker.ledger.persist().catch(() => {}); return; }
    const r = e.terminal.result;
    // Leave ample JSON escaping overhead below the broker's payload boundary.
    const answer = r.publicAnswer?.slice(0, 4000) ?? null;
    const payload = JSON.stringify({ source: r.source, turnId: r.turnId, requestId: r.requestId,
      nativeTurnId: r.nativeTurnId, terminalReason: r.terminalReason, publicAnswer: answer,
      truncated: r.truncated || answer !== r.publicAnswer, completedAt: r.completedAt });
    e.sending = true;
    void deps.sendAuto({ ...e.host, turnContext: undefined }, e.source, payload).catch(() => {
      void lost(e); return broker.ledger.persist();
    }).catch(() => {}).finally(() => { entries.delete(e.source.envelope.messageId); });
  };
  const stopDelivery = broker.onPeerDelivery();
  const unsubscribe = broker.onPeerTerminal((id, raw) => {
    const event = parseSessionPeerTurnEvent(raw);
    if (event?.type !== "session_peer_terminal") return;
    for (const messageId of event.deliveredMessageIds) {
      const e = entries.get(messageId);
      if (!e || e.host.sessionId !== id || e.host.generation !== event.generation || !live(e)) continue;
      e.terminal = event; deliver(e);
    }
  });
  broker.lifecycle({
    async reconcile() {
      let changed = false;
      const updates = [];
      for (const e of entries.values()) {
        if (!live(e)) { updates.push(lost(e)); changed = true; }
        else if (e.source.state === "rejected") {
          const wake = e.source.subscription?.state === "pending" && e.source.everQueued === true && current(e.sender);
          unknown(e); changed = true;
          if (wake) updates.push(deps.notifyRejected?.(e.sender, e.source).catch(() => {}));
        }
        else updates.push(network(e));
      }
      await Promise.all(updates);
      if (changed) await broker.ledger.persist();
    },
    dispose() {
      unsubscribe(); stopDelivery(); for (const e of entries.values()) unknown(e);
      return broker.ledger.persist();
    },
  });
  return {
    subscribe(record: CommunicationRecord, target: string) {
      const host = deps.current(target);
      const sender = record.principal?.kind === "session" ? deps.current(record.principal.sessionId) : undefined;
      if (!host?.live || !host.proc || !sender?.live || !sender.proc) throw new Error("Reply recipient unavailable");
      record.subscription = { state: "pending" };
      entries.set(record.envelope.messageId, { source: record, host: { ...host }, sender: { ...sender } });
    },
    reserve(source: CommunicationRecord, record: CommunicationRecord, automatic: boolean) {
      if (!source.subscription) return;
      const entry = entries.get(source.envelope.messageId);
      if (!entry || !live(entry) || source.subscription.state !== "pending") throw new Error("Reply already reserved");
      source.subscription = { state: automatic ? "auto" : "explicit", messageId: record.envelope.messageId };
    },
    failed(record: CommunicationRecord | undefined, source?: CommunicationRecord) {
      if (record && !broker.ledger.messages.has(record.envelope.messageId)) {
        entries.delete(record.envelope.messageId);
        if (source?.subscription?.messageId === record.envelope.messageId) {
          source.subscription = { state: "pending" };
          const e = entries.get(source.envelope.messageId); if (e) deliver(e);
        }
      }
    },
  };
}
export type SessionPeerReplyCoordinator = ReturnType<typeof createSessionPeerReplyCoordinator>;
