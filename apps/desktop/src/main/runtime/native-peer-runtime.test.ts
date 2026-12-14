import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createCommunicationBroker } from "../communication-broker.js";
import type { PeerHost } from "../session-peers.js";
import { createNativePeerRuntime } from "./native-peer-runtime.js";

it.each(["live", "replaced", "revoked"])("reports a lost worker only to a still authorized requester (%s)", async scenario => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "peer-loss-")));
  const hosts: PeerHost[] = ["a", "b"].map(id => ({
    sessionId: id, tabId: id, proc: {}, generation: 1, workspace, workspaceKey: workspace,
    live: true, root: true, restricted: false, readOnly: false, engine: "core", activity: "idle",
  }));
  const post = vi.fn(async (_id: string, _operation: string) => ({ state: "acknowledged" }));
  const manager = {
    listTabs: () => hosts.map(h => ({ sessionId: h.sessionId, tabId: h.tabId, workspace, state: "running", pid: 1 })),
    peerHost: (id: string) => hosts.find(h => h.tabId === id),
    communicationRequest: post,
  };
  let trusted = true;
  const broker = await createCommunicationBroker({ ledgerFile: join(workspace, "ledger"), manager, nativeSessionsEnabled: true });
  const runtime = createNativePeerRuntime({
    enabled: true, policy: { isNativeEnabled: () => true } as never,
    isTrusted: () => trusted, manager: () => manager as never,
    communication: () => ({ broker: async () => broker }) as never,
    open: async () => { throw new Error("unexpected open"); },
  });
  try {
    const sent = await runtime.handler!("a", hosts[0]!.proc!, {
      requestId: "send", operation: "send", input: { sessionId: "b", payload: "private task", reply: "on_turn_end" },
    });
    if (sent?.status !== "sent") throw new Error("send failed");
    expect(sent.automaticWakeup).toBe(true);
    hosts[1]!.live = false;
    if (scenario === "replaced") hosts[0]!.proc = {};
    if (scenario === "revoked") trusted = false;
    await broker.reconcile();
    await broker.reconcile();
    expect(post.mock.calls.filter(([, operation]) => operation === "send_message")).toHaveLength(scenario === "live" ? 2 : 1);
    if (scenario === "live") {
      const notice = [...broker.ledger.messages.values()][1]!.envelope;
      expect(notice).toMatchObject({ sender: "authenticated-local-supervisor", recipientSessionId: "a", replyTo: sent.messageId });
      expect(JSON.parse(notice.payload)).toEqual({ source: "peer_lifecycle", sessionId: "b", requestId: sent.messageId,
        terminalReason: "unknown", status: "worker_lost" });
    }
  } finally {
    runtime.dispose();
    await broker.dispose();
    await rm(workspace, { recursive: true, force: true });
  }
});
