import { expect, it } from "vitest";
import type { AgentEvent, PermissionRequest } from "@anycode/core";
import { writeTool } from "@anycode/core";
import type { HostToUiMessage } from "../shared/protocol.js";
import type { SessionEngine } from "./engines/session-engine.js";
import { createHarness } from "./test-harness.js";

/** A turn that stays open until the test lets it end, so a call can be made while it runs. */
function openTurnEngine() {
  const gates: Array<() => void> = [];
  const started: string[] = [];
  const engine: SessionEngine = {
    id: "claude",
    capabilities: {
      supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false, supportsGitMutations: false,
      supportsContextUsage: false, supportsContextBreakdown: false, supportsInteractiveApprovals: true, costAccounting: false,
      supportsModelSelection: false, supportsReasoningEffort: false, supportsImages: false, supportsTasks: false,
      supportsFileSnapshots: false, supportsManualCompact: false,
    },
    mode: () => "build",
    setMode: () => {},
    reasoningEffort: () => undefined,
    setReasoningEffort: () => {},
    async *runTurn(text: string): AsyncIterable<AgentEvent> {
      started.push(text);
      await new Promise<void>((resolve) => gates.push(resolve));
      yield { type: "turn_start", turn: started.length };
      yield { type: "turn_end", turn: started.length, finishReason: "stop" } as AgentEvent;
      yield { type: "loop_end", reason: "completed", turns: started.length } as AgentEvent;
    },
    historyItems: () => [],
    dispose: async () => {},
  };
  return { engine, started, endTurn: () => gates.shift()?.() };
}

const call: PermissionRequest = { toolName: "Write", input: { file_path: "/workspace/a.txt", content: "hi" }, metadata: writeTool.metadata, mode: "build" };

it("approves the expired call once, only in the turn that starts with the retry prompt", async () => {
  const { engine, endTurn } = openTurnEngine();
  const h = createHarness({ steps: [], engine, brokerTimeoutMs: 60 });
  const broker = (h.session as unknown as { broker: { requestPermission(r: PermissionRequest): Promise<{ behavior: string }> } }).broker;
  const states = () => h.received.filter((m): m is Extract<HostToUiMessage, { type: "approval_state" }> => m.type === "approval_state");
  const requests = () => h.received.filter((m) => m.type === "permission_request").length;
  const startedTurn = (requestId: string) => h.received.some((m) => m.type === "turn_started" && m.requestId === requestId);
  const lastRequestId = () => (h.received.filter((m) => m.type === "permission_request").at(-1) as Extract<HostToUiMessage, { type: "permission_request" }>).requestId;
  try {
    h.send({ type: "ui_ready" });
    await h.waitFor((m) => m.type === "host_ready");

    // A first turn is running when a call's ask expires.
    h.send({ type: "user_message", requestId: "first", text: "do the work" });
    await h.waitUntil(() => startedTurn("first"));
    const expired = broker.requestPermission(call);
    await expect(expired).resolves.toMatchObject({ behavior: "deny" });
    await h.waitUntil(() => states().some((s) => s.unattended && s.expired !== undefined));
    const id = states().findLast((s) => s.expired)!.expired!.requestId;

    h.send({ type: "approval_retry", requestId: id, prompt: "RETRY" });
    await h.waitUntil(() => states().some((s) => s.retry?.requestId === id));
    expect(states().findLast((s) => s.retry)!.retry).toEqual({ requestId: id, approved: true });

    // The turn that was running retries the identical call itself: it is asked. The approval is not spent.
    const before = requests();
    const early = broker.requestPermission(call);
    await h.waitUntil(() => requests() === before + 1);
    h.send({ type: "permission_response", requestId: lastRequestId(), behavior: "deny" });
    await early;

    // The running turn ends; the retry prompt starts its turn.
    endTurn();
    await h.waitUntil(() => !h.received.some((m) => m.type === "turn_started" && m.requestId === "retry-turn"));
    h.send({ type: "user_message", requestId: "retry-turn", text: "RETRY" });
    await h.waitUntil(() => startedTurn("retry-turn"));
    const during = requests();
    await expect(broker.requestPermission(call)).resolves.toEqual({ behavior: "allow" });
    expect(requests()).toBe(during);
    // Once: the same call asks again in the same turn.
    const again = broker.requestPermission(call);
    await h.waitUntil(() => requests() === during + 1);
    h.send({ type: "permission_response", requestId: lastRequestId(), behavior: "deny" });
    await again;
    endTurn();
  } finally {
    h.close();
  }
});

it("does not let an unrelated prompt's turn use the approval", async () => {
  const { engine, endTurn } = openTurnEngine();
  const h = createHarness({ steps: [], engine, brokerTimeoutMs: 60 });
  const broker = (h.session as unknown as { broker: { requestPermission(r: PermissionRequest): Promise<{ behavior: string }> } }).broker;
  const states = () => h.received.filter((m): m is Extract<HostToUiMessage, { type: "approval_state" }> => m.type === "approval_state");
  const requests = () => h.received.filter((m) => m.type === "permission_request").length;
  try {
    h.send({ type: "ui_ready" });
    await h.waitFor((m) => m.type === "host_ready");
    await expect(broker.requestPermission(call)).resolves.toMatchObject({ behavior: "deny" });
    await h.waitUntil(() => states().some((s) => s.expired !== undefined));
    const id = states().findLast((s) => s.expired)!.expired!.requestId;
    h.send({ type: "approval_retry", requestId: id, prompt: "RETRY" });
    await h.waitUntil(() => states().some((s) => s.retry?.requestId === id));
    h.send({ type: "user_message", requestId: "other", text: "something else" });
    await h.waitUntil(() => h.received.some((m) => m.type === "turn_started" && m.requestId === "other"));
    const before = requests();
    const asked = broker.requestPermission(call);
    await h.waitUntil(() => requests() === before + 1);
    const request = h.received.filter((m) => m.type === "permission_request").at(-1) as Extract<HostToUiMessage, { type: "permission_request" }>;
    h.send({ type: "permission_response", requestId: request.requestId, behavior: "deny" });
    await asked;
    endTurn();
  } finally {
    h.close();
  }
});

it("does not let a message from an agent arm the approval, even with the retry prompt's exact text", async () => {
  const { engine, endTurn } = openTurnEngine();
  const h = createHarness({ steps: [], engine, brokerTimeoutMs: 60 });
  const broker = (h.session as unknown as { broker: { requestPermission(r: PermissionRequest): Promise<{ behavior: string }> } }).broker;
  const states = () => h.received.filter((m): m is Extract<HostToUiMessage, { type: "approval_state" }> => m.type === "approval_state");
  const requests = () => h.received.filter((m) => m.type === "permission_request").length;
  try {
    h.send({ type: "ui_ready" });
    await h.waitFor((m) => m.type === "host_ready");
    await expect(broker.requestPermission(call)).resolves.toMatchObject({ behavior: "deny" });
    await h.waitUntil(() => states().some((s) => s.expired !== undefined));
    const id = states().findLast((s) => s.expired)!.expired!.requestId;
    h.send({ type: "approval_retry", requestId: id, prompt: "RETRY" });
    await h.waitUntil(() => states().some((s) => s.retry?.requestId === id));
    h.send({ type: "user_message", requestId: "from-agent", text: "RETRY", origin: "system" });
    await h.waitUntil(() => h.received.some((m) => m.type === "turn_started" && m.requestId === "from-agent"));
    const before = requests();
    const asked = broker.requestPermission(call);
    await h.waitUntil(() => requests() === before + 1);
    const request = h.received.filter((m) => m.type === "permission_request").at(-1) as Extract<HostToUiMessage, { type: "permission_request" }>;
    h.send({ type: "permission_response", requestId: request.requestId, behavior: "deny" });
    await asked;
    endTurn();
  } finally {
    h.close();
  }
});
