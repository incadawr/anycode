import { realpathSync, statSync } from "node:fs";
import { createFileActivityIngress } from "../file-activity-ingress.js";
import { createSessionPeerAccess, type SessionPeerAccessDeps } from "../session-peer-access.js";
import { createSessionPeerDrain } from "../session-peer-drain.js";
import { createSessionPeerReplies } from "../session-peer-replies.js";
import { createSessionPeerReplyCoordinator } from "../session-peer-reply-coordinator.js";
import { createSessionPeersHandler, type PeerHost } from "../session-peers.js";
import type { CommunicationRecord } from "../communication-ledger.js";
import type { CommunicationController } from "../communication-controller.js";
import type { CreateSessionOutcome, CreateSessionRequest } from "../communication-server.js";
import type { CreatorAdmissionPolicy } from "../communication-creation-admission.js";
import type { TabHostManager, TabHostManagerDeps } from "../tabs.js";

export function createNativePeerRuntime(deps: {
  enabled: boolean;
  policy: SessionPeerAccessDeps["policy"];
  isTrusted: SessionPeerAccessDeps["isTrusted"];
  manager(): TabHostManager | null;
  communication(): CommunicationController | null;
  open(request: CreateSessionRequest, policy: Extract<CreatorAdmissionPolicy, { kind: "native" }>): Promise<CreateSessionOutcome>;
}) {
  const access = deps.enabled ? createSessionPeerAccess({ enabled: () => deps.enabled, policy: deps.policy, isTrusted: deps.isTrusted, realpathSync, statSync }) : undefined;
  const current = (id: string) => {
    const manager = deps.manager();
    const tab = manager?.listTabs().find(item => item.sessionId === id);
    return tab ? manager?.peerHost(tab.tabId) : undefined;
  };
  const activity = createFileActivityIngress(deps.enabled, id => deps.manager()?.peerHost(id));
  const snapshots = new WeakMap<object, { sender: PeerHost; recipient: PeerHost }>();
  let drain: ReturnType<typeof createSessionPeerDrain> | undefined;
  let replies: ReturnType<typeof createSessionPeerReplies> | undefined;
  let broker: Awaited<ReturnType<CommunicationController["broker"]>> | undefined;
  const prepare = async () => {};
  const handler = deps.enabled ? createSessionPeersHandler({
    open: deps.open, files: activity?.index, prepare, access: access!,
    current: id => deps.manager()?.peerHost(id),
    targets: () => (deps.manager()?.listTabs() ?? []).flatMap(tab => {
      const host = deps.manager()?.peerHost(tab.tabId); return host ? [host] : [];
    }),
    send: async (caller, input, authorize) => {
      const active = await deps.communication()!.broker(); broker = active;
      drain ??= createSessionPeerDrain({ lookup: id => active.ledger.messages.get(id), current, prepare, access: access! });
      const pin = (record: CommunicationRecord, sender: PeerHost, recipient: PeerHost) => {
        for (const pinned of [sender, recipient]) {
          const live = current(pinned.sessionId);
          if (!live?.live || !live.root || live.restricted || (pinned === sender && live.readOnly) ||
              live.proc !== pinned.proc || live.generation !== pinned.generation || live.tabId !== pinned.tabId ||
              live.workspace !== pinned.workspace || live.workspaceKey !== pinned.workspaceKey) throw new Error("Peer generation changed");
        }
        snapshots.set(record, { sender: { ...sender }, recipient: { ...recipient } });
      };
      if (!replies) {
        const notifyLifecycle = async (sender: PeerHost, source: CommunicationRecord, status: "worker_lost" | "request_rejected") => {
          const pinned = () => {
            const host = current(sender.sessionId);
            if (!host?.live || !host.root || host.restricted || host.readOnly ||
                host.proc !== sender.proc || host.generation !== sender.generation || host.tabId !== sender.tabId ||
                host.workspace !== sender.workspace || host.workspaceKey !== sender.workspaceKey) throw new Error("Peer requester changed");
            return host;
          };
          return active.send({ kind: "external" }, {
            sessionId: sender.sessionId, mode: "next_turn", kind: "task_result", replyTo: source.envelope.messageId,
            payload: JSON.stringify({ source: "peer_lifecycle", requestId: source.envelope.messageId,
              sessionId: source.envelope.recipientSessionId, terminalReason: "unknown", status }),
          }, async () => {
            if (!await access!.canAccessWorkspace(pinned(), sender.workspace, sender.workspaceKey, "send")) throw new Error("Peer access refused");
            const host = pinned();
            const tab = deps.manager()?.listTabs().find(item => item.sessionId === host.sessionId && item.tabId === host.tabId);
            if (!tab) throw new Error("Peer unavailable");
            return tab;
          }, undefined, undefined, pinned);
        };
        const coordinator = createSessionPeerReplyCoordinator(active, { current,
          // A vanished worker or a rejected queued delivery cannot author a peer
          // message. Only main may report it, using fixed metadata from the
          // original request and the same pinned permission checks.
          notifyLoss: (sender, source) => notifyLifecycle(sender, source, "worker_lost"),
          notifyRejected: (sender, source) => notifyLifecycle(sender, source, "request_rejected"),
          sendAuto: async (sender, source, payload, progress) => {
            await prepare();
            let recipient: PeerHost | undefined;
            return replies!.auto(sender, source, payload, async id => {
              const now = current(sender.sessionId), target = current(id);
              if (!now || now.proc !== sender.proc || now.generation !== sender.generation || now.workspace !== sender.workspace ||
                  now.workspaceKey !== sender.workspaceKey || !target || !await access!.canAccess(now, target, "send")) throw new Error("Peer access refused");
              if (current(sender.sessionId)?.proc !== sender.proc || current(id)?.proc !== target.proc) throw new Error("Peer generation changed");
              recipient = target;
              const tab = deps.manager()?.listTabs().find(item => item.sessionId === id && item.tabId === target.tabId);
              if (!tab) throw new Error("Peer unavailable");
              return tab;
            }, undefined, record => pin(record, sender, recipient!), progress);
          },
        });
        replies = createSessionPeerReplies(active, Date.now, coordinator);
      }
      let recipient: PeerHost | undefined;
      return replies.send(caller, input, async id => {
        const host = await authorize(id); recipient = host;
        const tab = deps.manager()?.listTabs().find(item => item.sessionId === id && item.tabId === host.tabId);
        if (!tab) throw new Error("Peer unavailable");
        return tab;
      }, undefined, record => pin(record, caller, recipient!));
    },
  }) : undefined;
  const registerDrain: TabHostManagerDeps["registerPeerDrain"] = deps.enabled ? (envelope, recipient) => {
    const record = broker?.ledger.messages.get(envelope.messageId);
    const pinned = record && snapshots.get(record);
    if (!record?.peer) return false;
    if (record.envelope !== envelope || !pinned || !recipient || pinned.recipient.proc !== recipient.proc || !drain?.register(record, pinned.sender, pinned.recipient)) throw new Error("Peer drain registration refused");
    return true;
  } : undefined;
  const requestDrain: TabHostManagerDeps["onSessionPeerDrain"] = deps.enabled ? async (proc, raw) => drain?.request(proc, raw) : undefined;
  const releaseDrain: TabHostManagerDeps["releasePeerDrain"] = deps.enabled ? (proc, raw) => { drain?.release(proc, raw); } : undefined;
  return { access, current, activity, handler, registerDrain, requestDrain, releaseDrain, dispose: () => { drain?.dispose(); activity?.dispose(); } };
}
