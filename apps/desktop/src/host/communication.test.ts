import { describe, expect, it, vi } from "vitest";
import { MessageChannel } from "node:worker_threads";
import {
  SessionPermissionRules,
  resolveEffortLevels,
  resolveReasoningEffort,
  type AgentEvent,
  type CatalogProviderEntry,
  type ReasoningEffort,
} from "@anycode/core";
import { createHarness, textStep, toolStep, finishStep, MemFs, nodeWirePort } from "./test-harness.js";
import type { SessionEngine } from "./engines/session-engine.js";
import { CORE_ENGINE_CAPABILITIES } from "./engines/session-engine.js";
import { IpcPermissionBroker } from "./permission-broker.js";
import { Outbound, Session, type EngineSettingsChange, type EngineSettingsSeam, type SessionOptions } from "./session.js";
import type { AgentEnvelope } from "../shared/communication.js";
import type { PermissionRequest } from "@anycode/core";
import type { HostToUiMessage } from "../shared/protocol.js";
const isHostReady = (m: HostToUiMessage): m is Extract<HostToUiMessage, { type: "host_ready" }> => m.type === "host_ready";
const isPermissionRequest = (m: HostToUiMessage): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request";
const isLoopEnd = (m: HostToUiMessage): m is Extract<HostToUiMessage, { type: "agent_event" }> => m.type === "agent_event" && m.event.type === "loop_end";
const isAgentDelivery = (m: HostToUiMessage): m is Extract<HostToUiMessage, { type: "agent_message" }> => m.type === "agent_message";
const envelope = (messageId: string, mode: "next_turn" | "steer" = "next_turn"): AgentEnvelope => ({ messageId, sender: "test-supervisor", recipientSessionId: "test-session", payload: "Follow this clarification", mode, kind: "agent_message", createdAt: new Date().toISOString() });
function fixture(saveTurnError?: SessionOptions["saveTurnError"]) {
  const inputs: string[] = []; const signals: AbortSignal[] = []; const finishes: Array<() => void> = [];
  const engine: SessionEngine = {
    id: "codex", capabilities: CORE_ENGINE_CAPABILITIES, mode: () => "build", reasoningEffort: () => undefined, setReasoningEffort: () => {}, historyItems: () => [], dispose: async () => {},
    steer: vi.fn(async () => ({ turnId: "native-turn" })),
    async *runTurn(input, options) { inputs.push(input); signals.push(options.signal); yield { type: "turn_start", turn: inputs.length }; await new Promise<void>((resolve) => { finishes.push(resolve); }); yield { type: "loop_end", reason: "completed", turns: 1 }; },
  };
  const h = createHarness({ steps: [], engine, saveTurnError });
  // Harness uses fixed session ID; retrieve it rather than guessing.
  const make = (id: string, mode: "next_turn" | "steer" = "next_turn") => ({ ...envelope(id, mode), recipientSessionId: h.session.communicationStatus().sessionId });
  return { h, engine, inputs, signals, finishes, make };
}
describe("authenticated session inbox", () => {
  it("replays display snapshots without delivery feedback, inbox entries or model history", async () => {
    const { h, inputs, make } = fixture();
    const observe = vi.fn();
    h.session.observeAgentDeliveries(observe);
    const card = { envelope: { ...make("display"), recipientSessionId: "other" }, state: "queued" as const, direction: "outgoing" as const };
    const displays = () => h.received.filter(m => m.type === "agent_message_display");
    try {
      h.session.restoreAgentDisplay([card]);
      h.session.restoreAgentDisplay([{ ...card, state: "acknowledged" }]);
      await h.waitUntil(() => displays().length === 2);
      for (let i = 0; i < 2; i++) {
        const before = displays().length;
        h.send({ type: "ui_ready" });
        await h.waitUntil(() => displays().length > before);
        expect(displays().at(-1)).toEqual({ type: "agent_message_display", cards: [{ ...card, state: "acknowledged" }] });
      }
      expect(h.session.agentMessageStatus("display")).toBeUndefined();
      expect(observe).not.toHaveBeenCalled();
      expect(inputs).toEqual([]);
      expect(JSON.stringify(h.received.filter(m => m.type === "session_history"))).not.toContain("Follow this clarification");
    } finally { h.close(); }
  });
  it("starts idle next-turn exactly once and drains a busy queue only after settlement", async () => {
    const { h, inputs, finishes, make } = fixture();
    try {
      expect((await h.session.receiveAgentMessage(make("one"))).state).toBe("acknowledged");
      expect((await h.session.receiveAgentMessage(make("two"))).state).toBe("queued");
      await h.session.receiveAgentMessage(make("two"));
      expect(inputs).toHaveLength(1);
      finishes.shift()!();
      await h.waitUntil(() => inputs.length === 2);
      expect(h.session.agentMessageStatus("two")?.state).toBe("acknowledged");
      expect(inputs[1]).toContain('"sender":"test-supervisor"');
      finishes.shift()!(); await h.flush();
      expect(inputs).toHaveLength(2);
    } finally { h.close(); }
  });
  it("steers without aborting the active turn, reports refusal, and does not retry as next-turn", async () => {
    const { h, engine, inputs, signals, finishes, make } = fixture();
    try {
      expect((await h.session.receiveAgentMessage(make("idle", "steer"))).state).toBe("rejected");
      await h.session.receiveAgentMessage(make("one"));
      expect((await h.session.receiveAgentMessage(make("steer", "steer"))).state).toBe("acknowledged");
      expect(signals[0]?.aborted).toBe(false);
      expect(inputs).toHaveLength(1);
      vi.mocked(engine.steer!).mockRejectedValueOnce(Object.assign(new Error("stale expectedTurnId"), { code: -32600 }));
      expect((await h.session.receiveAgentMessage(make("stale", "steer"))).state).toBe("rejected");
      expect(inputs).toHaveLength(1);
      finishes.shift()!(); await h.flush();
    } finally { h.close(); }
  });
  it("Stop rejects pending agent messages rather than opening another turn", async () => {
    const { h, inputs, finishes, signals, make } = fixture();
    try {
      await h.session.receiveAgentMessage(make("one")); await h.session.receiveAgentMessage(make("pending"));
      h.send({ type: "cancel_turn" }); await h.flush();
      expect(signals[0]?.aborted).toBe(true);
      expect(h.session.agentMessageStatus("pending")?.state).toBe("rejected");
      finishes.shift()!(); await h.flush(); expect(inputs).toHaveLength(1);
    } finally { h.close(); }
  });
  // GitHub #19: a renderer reload re-delivers the host's visible deliveries;
  // restoration must preserve each settled state/detail verbatim and never open
  // a model turn (no replay), no matter how many handshakes arrive.
  it("restored acknowledged, rejected and unknown deliveries keep their state across two ui_ready handshakes with zero model turns", async () => {
    const { h, inputs, make } = fixture();
    const agentDeliveries = (messageId: string) =>
      h.received
        .filter(isAgentDelivery)
        .filter((m) => m.delivery.envelope.messageId === messageId)
        .map((m) => m.delivery.state);
    try {
      h.session.restoreAgentMessages([
        { envelope: make("restored-acked"), state: "acknowledged", detail: "app-server accepted input for turn native-1; model application unverified" },
        { envelope: make("restored-rejected"), state: "rejected", detail: "Steering requires an active supported Codex turn; use next_turn" },
        { envelope: make("restored-unknown"), state: "unknown", detail: "Runtime restarted; no automatic replay to model" },
      ]);
      const expected = {
        "restored-acked": { state: "acknowledged", detail: "app-server accepted input for turn native-1; model application unverified" },
        "restored-rejected": { state: "rejected", detail: "Steering requires an active supported Codex turn; use next_turn" },
        "restored-unknown": { state: "unknown", detail: "Runtime restarted; no automatic replay to model" },
      } as const;
      for (let handshake = 1; handshake <= 2; handshake++) {
        h.send({ type: "ui_ready" });
        await h.waitFor(isHostReady);
        await h.waitUntil(() => agentDeliveries("restored-unknown").length >= handshake);
        for (const [messageId, delivery] of Object.entries(expected)) {
          expect(h.session.agentMessageStatus(messageId)).toMatchObject(delivery);
          expect(agentDeliveries(messageId)).toHaveLength(handshake);
          expect(agentDeliveries(messageId).every((state) => state === delivery.state)).toBe(true);
        }
      }
      // Restoring visible history never starts a turn and never touches the model.
      expect(inputs).toHaveLength(0);
    } finally { h.close(); }
  });
  it("a newer live acknowledged state is not replaced by an older queued restoration", async () => {
    const { h, inputs, finishes, make } = fixture();
    try {
      // The live delivery lands first (server observer), then a stale queued
      // restoration arrives from the ledger: the live state must win.
      expect((await h.session.receiveAgentMessage(make("racing"))).state).toBe("acknowledged");
      h.session.restoreAgentMessages([{ envelope: make("racing"), state: "queued" }]);
      expect(h.session.agentMessageStatus("racing")?.state).toBe("acknowledged");
      expect(inputs).toHaveLength(1);
      (await nextFinish(h, finishes))(); await settle(h);
    } finally { h.close(); }
  });
  it("rejects foreign session and closing inbox; restored envelopes never open model turns", async () => {
    const { h, inputs, finishes, make } = fixture();
    try {
      expect((await h.session.receiveAgentMessage({ ...envelope("foreign"), recipientSessionId: "another-session" })).state).toBe("rejected");
      h.session.restoreAgentMessages([{ envelope: make("old"), state: "unknown" }]);
      expect(inputs).toHaveLength(0);
      await h.session.receiveAgentMessage(make("one")); await h.session.receiveAgentMessage(make("queued"));
      h.session.closeAdmissions(); expect(h.session.agentMessageStatus("queued")?.state).toBe("rejected");
      finishes.shift()!(); await h.flush(); expect(inputs).toHaveLength(1);
    } finally { h.close(); }
  });

  // wire regression pin: main's ChildRunSend delivery
  // addresses the child with sender "parent-session:<id>" — that principal must
  // behave EXACTLY like the MCP supervisor principal above (queue while busy,
  // drain into a new turn on settle, agent_message envelope in the input).
  it("a parent-session sender behaves exactly like the supervisor principal: acknowledged when idle, queued while busy, drained on settle", async () => {
    const { h, inputs, finishes, make } = fixture();
    try {
      const fromParent = (id: string): AgentEnvelope => ({ ...make(id), sender: "parent-session:parent-session-1" });
      expect((await h.session.receiveAgentMessage(fromParent("p-one"))).state).toBe("acknowledged");
      expect((await h.session.receiveAgentMessage(fromParent("p-two"))).state).toBe("queued");
      expect(inputs).toHaveLength(1);
      finishes.shift()!();
      await h.waitUntil(() => inputs.length === 2);
      expect(h.session.agentMessageStatus("p-two")?.state).toBe("acknowledged");
      expect(inputs[1]).toContain('"sender":"parent-session:parent-session-1"');
      finishes.shift()!(); await h.flush();
      expect(inputs).toHaveLength(2);
    } finally { h.close(); }
  });
});


const settle = async (h: { flush(): Promise<void> }) => { for (let i = 0; i < 20; i++) await h.flush(); };
/** Waits until the scripted engine has opened a turn, then returns its finish trigger. */
const nextFinish = async (h: { flush(): Promise<void> }, finishes: Array<() => void>) => { for (let i = 0; i < 200 && finishes.length === 0; i++) await h.flush(); return finishes.shift()!; };
describe("public result retrieval", () => {
  it("returns only latest completed public assistant text with delivered-message correlation", async () => {
    const h = createHarness({ steps: [[
      { type: "reasoning_start", id: "private" }, { type: "reasoning_delta", id: "private", text: "PRIVATE_REASONING_SENTINEL" }, { type: "reasoning_end", id: "private" },
      { type: "text_start", id: "commentary" }, { type: "text_delta", id: "commentary", text: "OLDER_PUBLIC_COMMENTARY" }, { type: "text_end", id: "commentary" },
      ...textStep("PUBLIC_FINAL_ANSWER"),
    ]] });
    try {
      expect(h.session.communicationResult().availability).toBe("unavailable");
      await h.session.receiveAgentMessage({ ...envelope("result-request"), recipientSessionId: h.session.communicationStatus().sessionId });
      await h.waitUntil(() => h.session.communicationResult().latestResult?.terminalReason === "completed"); await h.flush();
      const result = h.session.communicationResult();
      expect(result.availability).toBe("available");
      expect(result.activeTurnId).toBeNull();
      expect(result.latestResult).toMatchObject({ publicAnswer: "PUBLIC_FINAL_ANSWER", source: "live_turn", requestId: "result-request", terminalReason: "completed", deliveredMessageIds: ["result-request"], correlationMeaning: "transport_delivery_only" });
      expect(result.latestResult?.turnId).toEqual(expect.any(String));
      expect(JSON.stringify(result)).not.toContain("PRIVATE_REASONING_SENTINEL");
      expect(JSON.stringify(result)).not.toContain("OLDER_PUBLIC_COMMENTARY");
    } finally { h.close(); }
  });
  it("does not publish an unfinished text stream while running", async () => {
    const f = fixture();
    f.engine.runTurn = async function* () {
      yield { type: "text_start", id: "answer" }; yield { type: "text_delta", id: "answer", text: "UNFINISHED_TEXT" };
      await new Promise<void>((resolve) => { f.finishes.push(resolve); });
      yield { type: "text_end", id: "answer" }; yield { type: "loop_end", reason: "completed", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("pending-result"));
      await f.h.waitUntil(() => f.finishes.length > 0);
      expect(f.h.session.communicationResult()).toMatchObject({ availability: "pending", latestResult: null });
      f.finishes.shift()!(); await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null);
      expect(f.h.session.communicationResult().latestResult?.publicAnswer).toBe("UNFINISHED_TEXT");
    } finally { f.h.close(); }
  });
  it.each(["codex", "core"] as const)("returns a safe error for a failed %s turn", async (id) => {
    const f = fixture();
    Object.defineProperty(f.engine, "id", { value: id });
    f.engine.runTurn = async function* () {
      yield { type: "error", error: new Error("private raw error"), safe: { code: "codex_usage_limit", message: "Try again at 1:13 PM." } };
      yield { type: "loop_end", reason: "error", turns: 1 };
    };
    try {
      f.h.send({ type: "ui_ready" });
      await f.h.waitFor(isHostReady);
      await f.h.session.receiveAgentMessage(f.make("failed"));
      await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null);
      expect(f.h.session.communicationResult().latestResult).toMatchObject({ terminalReason: "error", publicAnswer: "Try again at 1:13 PM." });
      await f.h.waitUntil(() => f.h.received.some((m) => m.type === "agent_event" && m.event.type === "error"));
      const wire = f.h.received.find((m) => m.type === "agent_event" && m.event.type === "error");
      expect(wire).toMatchObject({ event: { error: { message: "Try again at 1:13 PM." } } });
    } finally { f.h.close(); }
  });
  it("persists terminal errors and keeps the live error when storage fails", async () => {
    const save = vi.fn().mockRejectedValue(new Error("disk full"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture(save);
    f.engine.runTurn = async function* () {
      yield { type: "error", error: new Error("raw"), safe: { code: "network", message: "Network error" } };
      yield { type: "loop_end", reason: "error", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("failure"));
      await f.h.waitUntil(() => f.h.received.some(isLoopEnd));
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ kind: "turn_error", engine: "codex", turnId: expect.any(String), createdAt: expect.any(Number), error: expect.objectContaining({ code: "network", message: "Network error" }) }), expect.any(String));
      expect(f.h.session.communicationResult().latestResult?.publicAnswer).toBe("Network error");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("turn error persistence failed: disk full"));
    } finally { f.h.close(); log.mockRestore(); }
  });
  it("anchors a rejected Codex turn after the last live native turn", async () => {
    const saved: import("@anycode/core").TurnErrorRecord[] = [];
    const f = fixture(async (record) => { saved.push(record); });
    let native: string | undefined;
    let calls = 0;
    f.engine.historyItems = () => [{ id: "boot:old", createdAt: 1, message: { role: "user", content: "old" } }];
    f.engine.steeringStatus = () => ({ supported: true, ready: native !== undefined, ...(native ? { nativeTurnId: native } : {}) });
    f.engine.runTurn = async function* () {
      calls++;
      if (calls === 1) {
        native = "live-turn";
        yield* textStep("successful answer");
        yield { type: "loop_end", reason: "completed", turns: 1 };
        native = undefined;
      } else {
        yield { type: "error", error: new Error("rejected"), safe: { code: "network", message: "rejected" } };
        yield { type: "loop_end", reason: "error", turns: 1 };
      }
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("success"));
      await f.h.waitUntil(() => f.h.session.communicationStatus().state === "idle");
      await f.h.session.receiveAgentMessage(f.make("rejected"));
      await f.h.waitUntil(() => saved.length === 1);
      expect(saved[0]).toMatchObject({ afterNativeTurnId: "live-turn", afterItemId: "boot:old" });
      expect(saved[0]?.nativeTurnId).toBeUndefined();
      const resumed = createHarness({ steps: [], bootHistory: [{ id: "boot:old", createdAt: 1, message: { role: "user", content: "old" } }, { id: "live-turn:user", createdAt: 2, message: { role: "user", content: "new" } }, { id: "live-turn:answer", createdAt: 3, message: { role: "assistant", content: [{ type: "text", text: "successful answer" }] } }], bootTurnErrors: saved });
      try {
        resumed.send({ type: "ui_ready" });
        await resumed.waitUntil(() => resumed.received.some((m) => m.type === "session_history"));
        const history = resumed.received.find((m) => m.type === "session_history");
        expect(history?.type === "session_history" && history.items.map((item) => item.id)).toEqual(["boot:old", "live-turn:user", "live-turn:answer", saved[0]!.id]);
        expect(resumed.session.communicationResult().latestResult).toMatchObject({ terminalReason: "error", publicAnswer: "rejected" });
      } finally { resumed.close(); }
    } finally { f.h.close(); }
  });
  it("redacts credentials from a persisted terminal error", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const f = fixture(save);
    f.engine.runTurn = async function* () {
      yield { type: "error", error: new Error("sk-private123 Bearer secret-token"), safe: { code: "network", message: "Rejected sk-private123 and Bearer secret-token" } };
      yield { type: "loop_end", reason: "error", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("redaction"));
      await f.h.waitUntil(() => f.h.received.some(isLoopEnd));
      const record = save.mock.calls[0]![0];
      expect(JSON.stringify(record)).not.toContain("sk-private123");
      expect(JSON.stringify(record)).not.toContain("secret-token");
      expect(record.error.message).toBe("Rejected [redacted] and Bearer [redacted]");
    } finally { f.h.close(); }
  });
  it.each(["codex", "claude"] as const)("preserves a completed %s answer after an error", async (id) => {
    const f = fixture();
    Object.defineProperty(f.engine, "id", { value: id });
    f.engine.runTurn = async function* () {
      yield* textStep("COMPLETED_ANSWER");
      yield { type: "error", error: new Error("network"), safe: { code: "network", message: "Network error" } };
      yield { type: "loop_end", reason: "error", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("answer-before-error"));
      await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null);
      expect(f.h.session.communicationResult().latestResult).toMatchObject({ terminalReason: "error", publicAnswer: "COMPLETED_ANSWER" });
    } finally { f.h.close(); }
  });

  it("does not substitute an error for a non-Codex turn without an answer", async () => {
    const f = fixture();
    Object.defineProperty(f.engine, "id", { value: "claude" });
    f.engine.runTurn = async function* () {
      yield { type: "error", error: new Error("network"), safe: { code: "network", message: "Network error" } };
      yield { type: "loop_end", reason: "error", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("claude-error"));
      await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null);
      expect(f.h.session.communicationResult().latestResult?.publicAnswer).toBeNull();
    } finally { f.h.close(); }
  });
  it("get_session_status and get_session_result report the same state at one moment", async () => {
    const f = fixture();
    f.engine.runTurn = async function* () {
      yield { type: "text_start", id: "answer" }; yield { type: "text_delta", id: "answer", text: "DONE_TEXT" };
      await new Promise<void>((resolve) => { f.finishes.push(resolve); });
      yield { type: "text_end", id: "answer" }; yield { type: "loop_end", reason: "completed", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("state-agree"));
      await f.h.waitUntil(() => f.finishes.length > 0);
      expect(f.h.session.communicationStatus().state).toBe("running");
      expect(f.h.session.communicationResult()).toMatchObject({ state: "running", availability: "pending" });
      f.finishes.shift()!(); await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null); await f.h.flush();
      expect(f.h.session.communicationStatus().state).toBe("idle");
      expect(f.h.session.communicationResult()).toMatchObject({ state: "idle", availability: "available" });
    } finally { f.h.close(); }
  });
  it("keeps the prior result while another turn runs and carries live native identity without private data", async () => {
    const f = fixture();
    f.engine.steeringStatus = () => ({ supported: true, ready: true, nativeTurnId: "native-observed" });
    f.engine.runTurn = async function* () {
      yield { type: "text_start", id: "answer" }; yield { type: "text_delta", id: "answer", text: "FIRST_PUBLIC_RESULT" }; yield { type: "text_end", id: "answer" }; yield { type: "loop_end", reason: "completed", turns: 1 };
    };
    try {
      await f.h.session.receiveAgentMessage(f.make("first"));
      await f.h.waitUntil(() => f.h.session.communicationResult().latestResult !== null); await f.h.flush();
      expect(f.h.session.communicationResult().latestResult?.nativeTurnId).toBe("native-observed");
      f.engine.runTurn = async function* () {
        yield { type: "text_delta", id: "next", text: "NEXT_INCOMPLETE_TEXT" };
        await new Promise<void>((resolve) => { f.finishes.push(resolve); });
        yield { type: "text_end", id: "next" }; yield { type: "loop_end", reason: "cancelled", turns: 1 };
      };
      await f.h.session.receiveAgentMessage(f.make("second")); await f.h.waitUntil(() => f.finishes.length > 0);
      const pending = f.h.session.communicationResult();
      expect(pending.availability).toBe("pending"); expect(pending.activeTurnId).toEqual(expect.any(String));
      expect(pending.latestResult?.publicAnswer).toBe("FIRST_PUBLIC_RESULT");
      expect(JSON.stringify(pending)).not.toContain("NEXT_INCOMPLETE_TEXT");
      f.finishes.shift()!(); await f.h.waitUntil(() => f.h.session.communicationResult().latestResult?.terminalReason === "cancelled"); await f.h.flush();
      expect(f.h.session.communicationResult().activeTurnId).toBeNull();
      expect(f.h.session.communicationResult().latestResult?.terminalReason).toBe("cancelled");
    } finally { f.h.close(); }
  });
  it("recovers only public assistant text from history and does not invent terminal status or correlation", () => {
    const h = createHarness({ steps: [], bootHistory: [
      { id: "human", createdAt: 0, message: { role: "user", content: "PRIVATE_HUMAN_INPUT" } },
      { id: "answer", createdAt: 1, message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call", toolName: "Bash", input: { command: "PRIVATE_TOOL_INPUT" } }, { type: "text", text: "RECOVERED_PUBLIC_" }, { type: "reasoning", text: "PRIVATE_THINKING" }, { type: "text", text: "ANSWER" }] } },
      { id: "tool", createdAt: 2, message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call", toolName: "Bash", text: "PRIVATE_TOOL_OUTPUT", status: "success" }] } },
      { id: "internal-summary", createdAt: 3, kind: "compact_summary", message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_INTERNAL_COMPACT_SUMMARY" }] } },
    ] });
    try {
      const result = h.session.communicationResult();
      expect(result.availability).toBe("recovered_unverified");
      expect(result.latestResult).toMatchObject({ source: "history_recovery", terminalReason: "unknown", publicAnswer: "RECOVERED_PUBLIC_ANSWER", turnId: null, nativeTurnId: null, requestId: null, deliveredMessageIds: [] });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    } finally { h.close(); }
  });
  it("communicationMessageResult queued then running then done", async () => {
    const { h, finishes, make } = fixture();
    try {
      await h.session.receiveAgentMessage(make("one"));
      await h.session.receiveAgentMessage(make("two"));
      expect(h.session.communicationMessageResult("two")).toEqual({ state: "queued" });
      expect(h.session.communicationMessageResult("one")).toMatchObject({ state: "running" });
      finishes.shift()!(); await settle(h);
      expect(h.session.communicationMessageResult("one")).toMatchObject({ state: "done", latestResult: { terminalReason: "completed", correlationMeaning: "transport_delivery_only" } });
      expect(h.session.communicationMessageResult("two")).toMatchObject({ state: "running" });
      (await nextFinish(h, finishes))(); await settle(h);
      expect(h.session.communicationMessageResult("two")).toMatchObject({ state: "done" });
    } finally { h.close(); }
  });
  it("turnResults keeps the result of the first turn after a second turn completes", async () => {
    const { h, finishes, make } = fixture();
    try {
      await h.session.receiveAgentMessage(make("first"));
      (await nextFinish(h, finishes))(); await settle(h);
      await h.session.receiveAgentMessage(make("second"));
      (await nextFinish(h, finishes))(); await settle(h);
      const first = h.session.communicationMessageResult("first");
      const second = h.session.communicationMessageResult("second");
      expect(first.state).toBe("done"); expect(second.state).toBe("done");
      if (first.state === "done" && second.state === "done") expect(first.latestResult.turnId).not.toBe(second.latestResult.turnId);
      expect(h.session.communicationResult().latestResult?.turnId).toBe(second.state === "done" ? second.latestResult.turnId : null);
    } finally { h.close(); }
  });
  it("communicationMessageResult reports unknown and rejected messages", async () => {
    const { h, make } = fixture();
    try {
      expect(h.session.communicationMessageResult("never-seen")).toEqual({ state: "unknown_message" });
      expect(h.session.communicationMessageResult("idle-steer")).toEqual({ state: "unknown_message" });
      await h.session.receiveAgentMessage(make("idle-steer", "steer"));
      expect(h.session.communicationMessageResult("idle-steer")).toMatchObject({ state: "rejected" });
    } finally { h.close(); }
  });
  it("turnResults is bounded: the oldest turn result is evicted after 32 turns", async () => {
    const { h, finishes, make } = fixture();
    try {
      for (let i = 0; i < 33; i++) {
        await h.session.receiveAgentMessage(make(`m${i}`));
        (await nextFinish(h, finishes))(); await settle(h);
      }
      expect(h.session.communicationMessageResult("m32")).toMatchObject({ state: "done" });
      expect(h.session.communicationMessageResult("m0")).toMatchObject({ state: "unknown", detail: "Turn ended without a recorded result" });
    } finally { h.close(); }
  });
});

describe("Sessions API cancel_turn", () => {
  it("T1 cancel_turn while a turn runs aborts it, rejects queued inbox messages, and the running message ends done/cancelled", async () => {
    const { h, engine, signals, finishes, make } = fixture();
    engine.runTurn = async function* (_input, options) {
      signals.push(options.signal);
      yield { type: "turn_start", turn: 1 };
      await new Promise<void>((resolve) => { finishes.push(resolve); });
      yield { type: "loop_end", reason: options.signal.aborted ? "cancelled" : "completed", turns: 1 };
    };
    try {
      await h.session.receiveAgentMessage(make("one"));
      await h.session.receiveAgentMessage(make("queued"));
      expect(h.session.communicationCancelTurn()).toEqual({ cancelled: true, turnId: expect.any(String) });
      expect(signals[0]?.aborted).toBe(true);
      expect(h.session.agentMessageStatus("queued")).toMatchObject({ state: "rejected", detail: "Cancelled by Stop before queued delivery" });
      (await nextFinish(h, finishes))(); await settle(h);
      expect(h.session.communicationMessageResult("one")).toMatchObject({ state: "done", latestResult: { terminalReason: "cancelled" } });
    } finally { h.close(); }
  });
  it("T2 cancel_turn on an idle session reports idle, and a repeated call during one turn never throws", async () => {
    const { h, finishes, make } = fixture();
    try {
      expect(h.session.communicationCancelTurn()).toEqual({ cancelled: false, reason: "idle" });
      await h.session.receiveAgentMessage(make("one"));
      expect(h.session.communicationCancelTurn()).toMatchObject({ cancelled: true });
      let second: ReturnType<typeof h.session.communicationCancelTurn> | undefined;
      expect(() => { second = h.session.communicationCancelTurn(); }).not.toThrow();
      expect(second?.cancelled === true || second?.reason === "idle").toBe(true);
      (await nextFinish(h, finishes))(); await settle(h);
      expect(h.session.communicationCancelTurn()).toEqual({ cancelled: false, reason: "idle" });
    } finally { h.close(); }
  });
  it("T3 cancel_turn while shutting down reports closing, and while relocating reports relocating", async () => {
    const { h, make } = fixture();
    try {
      await h.session.receiveAgentMessage(make("one"));
      (h.session as unknown as { relocating: boolean }).relocating = true;
      expect(h.session.communicationCancelTurn()).toEqual({ cancelled: false, reason: "relocating" });
      (h.session as unknown as { relocating: boolean }).relocating = false;
      h.session.closeAdmissions();
      expect(h.session.communicationCancelTurn()).toEqual({ cancelled: false, reason: "closing" });
    } finally { h.close(); }
  });
  it("T4 cancel_turn denies a parked approval with origin turn_cancelled", async () => {
    const { h, finishes, make } = fixture();
    try {
      await h.session.receiveAgentMessage(make("one"));
      const decision = h.broker.requestPermission({
        toolName: "Bash", input: { command: "ls" }, mode: "build",
        metadata: { name: "Bash", description: "", readOnly: false, destructive: false, riskLevel: "high", sideEffectScope: "workspace" },
      } as unknown as Parameters<typeof h.broker.requestPermission>[0]);
      await settle(h);
      expect(h.received.some((m) => m.type === "permission_request")).toBe(true);
      h.session.communicationCancelTurn();
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      await settle(h);
      expect(h.received).toContainEqual(expect.objectContaining({ type: "permission_settled", behavior: "deny", origin: "turn_cancelled" }));
      (await nextFinish(h, finishes))(); await settle(h);
    } finally { h.close(); }
  });
});

describe("Sessions API approvals", () => {
  const askOf = (toolName: string, input: unknown): PermissionRequest => ({
    toolName, input, mode: "build",
    metadata: { name: toolName, description: "", readOnly: false, destructive: false, riskLevel: "high", sideEffectScope: "workspace" } as unknown as PermissionRequest["metadata"],
  });

  it("keeps status and result aligned through turns, queued asks, cancellation and shutdown", async () => {
    const { h, finishes, make } = fixture();
    let observed = "";
    h.session.observeActivity((activity) => { observed = activity; });
    const state = (expected: string) => {
      expect(observed).toBe(expected);
      expect(h.session.communicationStatus().state).toBe(expected);
      expect(h.session.communicationResult().state).toBe(expected);
    };
    try {
      state("idle");
      await h.session.receiveAgentMessage(make("activity"));
      await h.waitUntil(() => finishes.length > 0); state("running");
      const first = h.broker.requestPermission(askOf("Bash", { command: "ls" }));
      const second = h.broker.requestPermission(askOf("AskUserQuestion", { questions: [] }));
      state("waiting_approval");
      const id = h.session.communicationPendingApprovals()[0]!.approvalId;
      h.session.communicationAnswerApproval({ approvalId: id, decision: "allow" }); await first;
      state("waiting_approval");
      h.broker.denyAll("settled", "turn_cancelled"); await second; state("running");
      const third = h.broker.requestPermission(askOf("Bash", { command: "pwd" }));
      state("waiting_approval"); h.session.communicationCancelTurn(); await third; state("running");
      finishes.shift()!(); await h.waitUntil(() => h.session.communicationStatus().state === "idle"); state("idle");
      const pending = h.broker.requestPermission(askOf("AskUserQuestion", { questions: [] }));
      state("waiting_approval");
      const shutdown = h.session.shutdown(); state("closing"); await pending; await shutdown; state("closing");
    } finally { h.close(); }
  });

  it("T12 communicationPendingApprovals shows a description and never the input; ExitPlanMode and AskUserQuestion are not answerable; an inline child's ask is listed under the parent", () => {
    const { h } = fixture();
    void h.broker.requestPermission(askOf("Write", { file_path: "/workspace/big.txt", content: "X".repeat(100_000) }));
    void h.broker.requestPermission(askOf("ExitPlanMode", { plan: "step one" }));
    void h.broker.requestPermission(askOf("AskUserQuestion", { questions: [] }));
    void h.broker.requestPermission(askOf("Bash", { command: "echo from-inline-child" }));
    const list = h.session.communicationPendingApprovals();
    expect(list.map((a) => a.tool)).toEqual(["Write", "ExitPlanMode", "AskUserQuestion", "Bash"]);
    expect(list[0]).toEqual({ approvalId: expect.any(String), tool: "Write", description: "/workspace/big.txt", presented: true, expiresInMs: expect.any(Number), answerable: true });
    expect(list[0]).not.toHaveProperty("input");
    expect(JSON.stringify(list)).not.toContain("XXXXXXXX");
    expect(list[1]).toMatchObject({ presented: false, expiresInMs: null, answerable: false });
    expect(list[2]!.answerable).toBe(false);
    expect(list[3]).toMatchObject({ tool: "Bash", description: "echo from-inline-child", answerable: true });
  });

  it("T13 communicationAnswerApproval allow and deny settle the ask; not_answerable does NOT settle it", async () => {
    const { h } = fixture();
    const allowed = h.broker.requestPermission(askOf("Bash", { command: "ls" }));
    const allowId = h.session.communicationPendingApprovals()[0]!.approvalId;
    expect(h.session.communicationAnswerApproval({ approvalId: allowId, decision: "allow" })).toEqual({ result: "answered" });
    await expect(allowed).resolves.toEqual({ behavior: "allow" });

    const denied = h.broker.requestPermission(askOf("Bash", { command: "rm -rf x" }));
    const denyId = h.session.communicationPendingApprovals()[0]!.approvalId;
    expect(h.session.communicationAnswerApproval({ approvalId: denyId, decision: "deny" })).toEqual({ result: "answered" });
    await expect(denied).resolves.toEqual({ behavior: "deny", reason: "denied from the Sessions API" });

    const plan = h.broker.requestPermission(askOf("ExitPlanMode", { plan: "p" }));
    const planId = h.session.communicationPendingApprovals()[0]!.approvalId;
    expect(h.session.communicationAnswerApproval({ approvalId: planId, decision: "allow" })).toEqual({ result: "not_answerable" });
    expect(h.broker.pendingCount).toBe(1);
    expect(h.session.communicationPendingApprovals()).toEqual([expect.objectContaining({ approvalId: planId, answerable: false })]);
    h.broker.denyAll("test cleanup", "shutdown");
    await expect(plan).resolves.toMatchObject({ behavior: "deny" });
  });

  it("T14 communicationAnswerApproval rejects a malformed payload at the host boundary and settles nothing", () => {
    const { h } = fixture();
    void h.broker.requestPermission(askOf("Bash", { command: "ls" }));
    const approvalId = h.session.communicationPendingApprovals()[0]!.approvalId;
    expect(() => h.session.communicationAnswerApproval({ approvalId, decision: "always" })).toThrow();
    expect(() => h.session.communicationAnswerApproval({ decision: "allow" })).toThrow();
    expect(() => h.session.communicationAnswerApproval({ approvalId, decision: "allow", updatedInput: {} })).toThrow();
    expect(() => h.session.communicationAnswerApproval(null)).toThrow();
    expect(h.broker.pendingCount).toBe(1);
  });
});


// ── Session-wide reasoning effort (Sessions API `set_session_effort` + status) ──
//
// The effort an agent asks for at creation time must be configured on the REAL
// session before its first turn, and `get_session_status` must describe both the
// SELECTED pair and what is actually applied. These tests drive the host
// operation directly on a Session built with a native engine seam (the harness
// is core-only) and on the core harness for the core branch.
type SeamSnapshot = { model: string; activePresetId: string; effort?: string };

/**
 * A native engine + seam with the same two-phase contract the real ones have:
 * `selectEffort` validates against the model's OWN advertised levels, records
 * the choice, and sends nothing; the next `runTurn` is what applies it. The
 * effort the turn actually ran with is recorded, which is the only honest
 * evidence that the choice — not a default — reached the turn.
 */
class NativeEffortEngine implements SessionEngine, EngineSettingsSeam {
  readonly id = "codex" as const;
  readonly capabilities = { ...CORE_ENGINE_CAPABILITIES, supportsModelSelection: true };
  readonly turnEfforts: string[] = [];
  private applied: SeamSnapshot;
  private chosen: SeamSnapshot;
  private pending: SeamSnapshot | null = null;
  private readonly listeners = new Set<(snapshot: SeamSnapshot) => void>();
  private turns = 0;

  constructor(private readonly catalog: Array<{ id: string; label?: string; efforts?: string[] }>, appliedEffort?: string) {
    const model = catalog[0]!.id;
    this.applied = { model, activePresetId: "ask", ...(appliedEffort !== undefined ? { effort: appliedEffort } : {}) };
    this.chosen = { ...this.applied };
  }

  models() { return this.catalog.map((entry) => ({ id: entry.id, label: entry.label ?? entry.id, ...(entry.efforts !== undefined ? { efforts: [...entry.efforts] } : {}) })); }
  presets() { return [{ id: "ask", label: "Ask", description: "asks before acting" }, { id: "workspace", label: "Workspace", description: "workspace access" }]; }
  snapshot(): SeamSnapshot { return { ...this.applied }; }
  pendingSnapshot(): SeamSnapshot | null { return this.pending === null ? null : { ...this.pending }; }

  private markPending(): EngineSettingsChange {
    const differs =
      this.chosen.model !== this.applied.model ||
      this.chosen.activePresetId !== this.applied.activePresetId ||
      this.chosen.effort !== this.applied.effort;
    this.pending = differs ? { ...this.chosen } : null;
    return { ok: true, ...this.chosen };
  }

  selectModel(id: string): EngineSettingsChange {
    if (!this.catalog.some((entry) => entry.id === id)) return { ok: false, reason: `Codex model "${id}" is not available for this account.` };
    this.chosen = { ...this.chosen, model: id };
    return this.markPending();
  }

  selectPreset(id: string): EngineSettingsChange {
    if (id !== "ask" && id !== "workspace") return { ok: false, reason: `Unknown Codex permission preset "${id}".` };
    this.chosen = { ...this.chosen, activePresetId: id };
    return this.markPending();
  }

  selectEffort(effort: string): EngineSettingsChange {
    const entry = this.catalog.find((candidate) => candidate.id === this.chosen.model);
    if (entry?.efforts === undefined || !entry.efforts.includes(effort)) {
      return { ok: false, reason: `Codex effort "${effort}" is not available for model "${this.chosen.model}".` };
    }
    this.chosen = { ...this.chosen, effort };
    return this.markPending();
  }

  onSettingsApplied(listener: (snapshot: SeamSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  mode() { return "build" as const; }
  reasoningEffort(): undefined { return undefined; }
  setReasoningEffort(): void {}
  historyItems() { return [] as const; }
  dispose(): Promise<void> { return Promise.resolve(); }

  async *runTurn(): AsyncIterable<AgentEvent> {
    this.turns += 1;
    // The turn/start carries the CHOSEN effort.
    this.turnEfforts.push(this.chosen.effort ?? "default");
    yield { type: "turn_start", turn: this.turns };
    if (this.pending !== null) {
      const applied = this.pending;
      this.pending = null;
      this.applied = applied;
      for (const listener of this.listeners) listener({ ...applied });
    }
    yield { type: "loop_end", reason: "completed", turns: this.turns };
  }
}

/** A Session wired to a native engine seam, plus a bounded poll helper (no harness here — the harness is core-only). */
function nativeEffortSession(engine: NativeEffortEngine, sessionId = "native-session") {
  const channel = new MessageChannel();
  const session = new Session({
    outbound: new Outbound(),
    engine,
    engineSettings: engine,
    broker: new IpcPermissionBroker(() => {}),
    fs: new MemFs(),
    workspace: "/work",
    model: engine.snapshot().model,
    sessionId,
    rules: new SessionPermissionRules(),
  });
  session.bindPort(nodeWirePort(channel.port2));
  const envelopeFor = (messageId: string): AgentEnvelope => ({
    messageId,
    sender: "test-supervisor",
    recipientSessionId: sessionId,
    payload: "configured?",
    mode: "next_turn",
    kind: "agent_message",
    createdAt: new Date().toISOString(),
  });
  return {
    session,
    envelopeFor,
    async until(predicate: () => boolean, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error("condition not reached");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close() { channel.port1.close(); channel.port2.close(); },
  };
}

describe("session speed configuration", () => {
  it("rejects invalid payloads and unavailable session states", async () => {
    const engine = new NativeEffortEngine([{ id: "m" }]);
    const rig = nativeEffortSession(engine);
    expect(await rig.session.communicationSetFast("true")).toMatchObject({ ok: false, reason: "invalid_argument" });
    for (const key of ["shuttingDown", "relocating", "busy"] as const) {
      const state = rig.session as unknown as Record<string, unknown>;
      state[key] = true;
      expect(await rig.session.communicationSetFast(true)).toMatchObject({ ok: false, reason: "not_ready" });
      state[key] = false;
    }
    Object.assign(engine, { id: "core", selectFast: () => ({ ok: true }) });
    expect(await rig.session.communicationSetFast(true)).toMatchObject({ ok: false, reason: "not_ready" });
    rig.close();
  });
});

describe("session effort configuration and status", () => {
  it("applies idle options and queues busy options for the boundary", async () => {
    const h = createHarness({ steps: [toolStep("c1", "Write", { file_path: "/workspace/file", content: "x" }), finishStep()], reasoningSupported: true, availableEffortLevels: ["low", "high"], selectedEffort: "low" });
    try {
      expect(await h.session.communicationSetOptions({ effort: "high" })).toMatchObject({ ok: true, result: "applied" });
      h.send({ type: "user_message", requestId: "r1", text: "write" });
      const req = await h.waitFor((m): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request");
      h.send({ type: "set_reasoning_effort", effort: "high", requestId: "ui-effort" });
      await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_pending" }> => m.type === "reasoning_effort_pending" && m.effort === "high");
      expect((await h.session.receiveAgentMessage(envelope("queued"))).state).toBe("queued");
      expect(await h.session.communicationSetOptions({ mode: "plan", effort: "low" })).toMatchObject({ ok: true, result: "pending", status: { mode: "plan", effort: "low", effortPending: true } });
      await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_pending" }> => m.type === "reasoning_effort_pending" && m.effort === "low");
      h.send({ type: "permission_response", requestId: req.requestId, behavior: "deny" });
      const ack = await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_changed" }> => m.type === "reasoning_effort_changed" && m.effort === "low");
      expect(ack.requestId).toBeUndefined();
      await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_pending" }> => m.type === "reasoning_effort_pending" && m.effort === null);
      await h.waitUntil(() => h.session.communicationStatus().effortPending === false);
      expect(h.session.communicationStatus()).toMatchObject({ mode: "plan", effort: "low", effortPending: false });
    } finally { h.close(); }
  });
  it("clears the pending badge when a queued model lookup fails", async () => {
    const h = createHarness({ steps: [toolStep("c1", "Write", { file_path: "/workspace/file", content: "x" }), finishStep()], reasoningSupported: true, availableEffortLevels: ["low", "high"], selectedEffort: "low" });
    try {
      h.send({ type: "user_message", requestId: "r1", text: "write" });
      const request = await h.waitFor((m): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request");
      h.send({ type: "set_reasoning_effort", effort: "high" });
      await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_pending" }> => m.type === "reasoning_effort_pending" && m.effort === "high");
      const session = h.session as unknown as { pendingModel: string; coreEffortLevelsFor: () => never; pendingCoreEffortLevels: () => unknown };
      session.pendingModel = "unavailable";
      session.coreEffortLevelsFor = () => { throw new Error("model lookup failed"); };
      expect(session.pendingCoreEffortLevels()).toBeNull();
      await h.waitFor((m): m is Extract<HostToUiMessage, { type: "reasoning_effort_pending" }> => m.type === "reasoning_effort_pending" && m.effort === null);
      h.send({ type: "permission_response", requestId: request.requestId, behavior: "deny" });
    } finally { h.close(); }
  });
  it("permits explicitly authorized Core widening before and during a turn", async () => {
    const h = createHarness({ steps: [toolStep("c1", "Write", { file_path: "/workspace/file", content: "x" }), finishStep()] });
    try {
      expect(await h.session.communicationSetMode("yolo")).toMatchObject({ ok: false, reason: "not_allowed", detail: expect.stringContaining("Allow agents to raise permission mode") });
      expect(await h.session.communicationSetMode("yolo", true)).toMatchObject({ ok: true, status: { mode: "yolo" } });
      expect(await h.session.communicationSetOptions({ mode: "build", allowEscalation: true })).toMatchObject({ ok: true, result: "applied" });
      h.send({ type: "user_message", requestId: "r1", text: "write" });
      const req = await h.waitFor((m): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request");
      expect(await h.session.communicationSetOptions({ mode: "yolo" })).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await h.session.communicationSetOptions({ mode: "yolo", allowEscalation: true })).toMatchObject({ ok: true, result: "applied", status: { mode: "yolo" } });
      h.send({ type: "permission_response", requestId: req.requestId, behavior: "deny" });
    } finally { h.close(); }
  });
  it("validates mode ids and refuses a remote permission escalation", async () => {
    const h = createHarness({ steps: [] });
    try {
      expect(await h.session.communicationSetMode("unknown")).toMatchObject({ ok: false, reason: "invalid_mode", detail: expect.stringContaining('"plan"') });
      expect(await h.session.communicationSetMode("yolo")).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await h.session.communicationSetMode("plan")).toMatchObject({ ok: true, status: { mode: "plan" } });
    } finally { h.close(); }
  });
  it("configures native effort before the first agent turn", async () => {
    const engine = new NativeEffortEngine([{ id: "gpt-6.1-terra", label: "Terra", efforts: ["low", "medium", "high", "xhigh"] }], "medium");
    const f = nativeEffortSession(engine);
    try {
      expect(f.session.communicationStatus()).toMatchObject({
        model: "gpt-6.1-terra",
        effort: "medium",
        appliedEffort: "medium",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        effortPending: false,
      });

      const outcome = await f.session.communicationSetEffort({ effort: "xhigh" });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error("expected the effort to be accepted");
      // Selected for the next turn, honestly still pending.
      expect(outcome.status).toMatchObject({ effort: "xhigh", appliedEffort: "medium", effortPending: true });
      // Nothing was sent by the selection itself.
      expect(engine.turnEfforts).toHaveLength(0);

      expect((await f.session.receiveAgentMessage(f.envelopeFor("first"))).state).toBe("acknowledged");
      await f.until(() => engine.turnEfforts.length === 1);
      // The FIRST turn carried the configured choice, not the default.
      expect(engine.turnEfforts[0]).toBe("xhigh");
      await f.until(() => f.session.communicationStatus().appliedEffort === "xhigh");
      expect(f.session.communicationStatus()).toMatchObject({ effort: "xhigh", appliedEffort: "xhigh", effortPending: false });
    } finally { f.close(); }
  });

  it("reports model effort and supported levels in session status", async () => {
    // core: provider-declared levels, the selected tier applied by the engine,
    // nothing pending.
    const core = createHarness({ steps: [], reasoningSupported: true, availableEffortLevels: ["off", "low", "high"], selectedEffort: "high" });
    try {
      // The engine's OWN applied value is the authority (host boot applies the
      // resolved tier before the session exists); the selected tier alone is not.
      core.engine.setSelectedReasoningEffort?.("high");
      expect(core.session.communicationStatus()).toMatchObject({
        engine: "core",
        mode: core.engine.mode(),
        model: "scripted-model",
        effort: "high",
        appliedEffort: "high",
        supportedEfforts: ["off", "low", "high"],
        effortPending: false,
      });
    } finally { core.close(); }

    // codex: the engine's own vocabulary, verbatim.
    const codexEngine = new NativeEffortEngine([{ id: "gpt-6.1-terra", label: "Terra", efforts: ["low", "xhigh", "turbo-9"] }], "xhigh");
    const codex = nativeEffortSession(codexEngine, "codex-session");
    try {
      expect(codex.session.communicationStatus()).toMatchObject({
        engine: "codex",
        mode: "ask",
        model: "gpt-6.1-terra",
        effort: "xhigh",
        appliedEffort: "xhigh",
        supportedEfforts: ["low", "xhigh", "turbo-9"],
        effortPending: false,
      });
    } finally { codex.close(); }

    // claude: a pending pick is reported as SELECTED, never as applied.
    const claudeEngine = new NativeEffortEngine([{ id: "claude-1", label: "Claude", efforts: ["low", "medium", "high", "xhigh"] }], "high");
    Object.defineProperty(claudeEngine, "id", { value: "claude" });
    const claude = nativeEffortSession(claudeEngine, "claude-session");
    try {
      expect(claudeEngine.selectEffort("xhigh")).toMatchObject({ ok: true, effort: "xhigh" });
      expect(claudeEngine.selectPreset("workspace")).toMatchObject({ ok: true });
      expect(claude.session.communicationStatus()).toMatchObject({
        engine: "claude",
        mode: "ask",
        pendingMode: "workspace",
        model: "claude-1",
        effort: "xhigh",
        appliedEffort: "high",
        effortPending: true,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
      });
    } finally { claude.close(); }
  });

  it("refuses effort for a model without advertised levels", async () => {
    // A model the engine has no vocabulary for: every explicit effort must be
    // refused with the complete classified detail — never silently accepted as
    // "the engine default" and reported as success.
    const engine = new NativeEffortEngine([{ id: "plain-model", label: "Plain" }], "medium");
    const f = nativeEffortSession(engine, "no-levels");
    try {
      const outcome = await f.session.communicationSetEffort({ effort: "high" });
      expect(outcome).toEqual({
        ok: false,
        reason: "invalid_effort",
        detail: 'engine=codex; model="plain-model"; effort="high"; allowed=[]; reason=no_supported_levels',
      });
      // No mutation of any kind.
      expect(engine.pendingSnapshot()).toBeNull();
      expect(engine.snapshot().effort).toBe("medium");
      expect(engine.turnEfforts).toHaveLength(0);
    } finally { f.close(); }
  });

  it("applies a core effort through the existing engine setter", async () => {
    const h = createHarness({ steps: [], reasoningSupported: true, availableEffortLevels: ["off", "high", "max"], selectedEffort: "high" });
    const setSelected = vi.spyOn(h.engine as unknown as { setSelectedReasoningEffort(effort: string): void }, "setSelectedReasoningEffort");
    try {
      const accepted = await h.session.communicationSetEffort({ effort: "max" });
      expect(accepted.ok).toBe(true);
      expect(setSelected).toHaveBeenCalledTimes(1);
      expect(setSelected).toHaveBeenCalledWith("max", true);

      // A value the provider did not advertise never reaches core's setter.
      const refused = await h.session.communicationSetEffort({ effort: "turbo" });
      expect(refused).toEqual({
        ok: false,
        reason: "invalid_effort",
        detail: 'engine=core; model="scripted-model"; effort="turbo"; allowed=["off","high","max"]; reason=not_advertised',
      });
      expect(setSelected).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it("reports the effort core will actually carry, never a retained tier the selected model rejects", () => {
    // The model declares only `off`/`medium` and no explicit-off semantics.
    // The user's retained tier is `high` — core deliberately KEEPS that tier
    // across a model switch — but the next request carries nothing, so the
    // status must not name it as selected or applied.
    const entry = syntheticEntry([{ id: "scripted-model", reasoning: true, effortLevels: ["off", "medium"] }]);
    const h = createHarness({
      steps: [],
      reasoningSupported: true,
      availableEffortLevels: resolveEffortLevels("scripted-model", entry),
      selectedEffort: "high",
      effortResolution: coreEffortResolution(entry),
    });
    try {
      expect(h.session.communicationStatus()).toMatchObject({
        model: "scripted-model",
        effort: null,
        appliedEffort: null,
        effortPending: false,
        // `off` is advertised only where its semantics are known.
        supportedEfforts: ["medium"],
      });
      // And the same resolution decides what may be configured at all.
      const refused = h.session.communicationSetEffort({ effort: "high" });
      expect(refused).resolves.toEqual({
        ok: false,
        reason: "invalid_effort",
        detail: 'engine=core; model="scripted-model"; effort="high"; allowed=["medium"]; reason=not_advertised',
      });
    } finally { h.close(); }
  });

  it("rejects a queued model that disappears during a turn and lets the turn finish", async () => {
    let available = true;
    const h = createHarness({
      steps: [toolStep("c1", "Write", { file_path: "/workspace/a.txt", content: "NEW" }), textStep("done")],
      reasoningSupported: true,
      availableEffortLevels: ["high"],
      selectedEffort: "high",
      switchModel: id => ({ model: id, reasoningEffort: "high" }),
      effortResolution: {
        levels: model => {
          if (model === "queued-model" && !available) throw new Error("Queued route disappeared");
          return ["high"];
        },
        effective: () => "high",
      },
    });
    try {
      h.send({ type: "ui_ready" });
      await h.waitFor(isHostReady);
      expect(await h.session.communicationSetEffort({ effort: "high" })).toMatchObject({ ok: true });
      h.send({ type: "user_message", requestId: "r1", text: "write it" });
      const ask = await h.waitFor(isPermissionRequest);
      h.send({ type: "set_model", model: "queued-model" });
      await h.flush();
      expect(h.session.communicationStatus().model).toBe("queued-model");
      available = false;
      h.send({ type: "set_reasoning_effort", effort: "high" });
      await h.flush();
      await h.waitUntil(() => h.received.some(message => message.type === "agent_event" && message.event.type === "engine_notice" && message.event.message === "Queued route disappeared"));
      expect(h.session.communicationStatus()).toMatchObject({ model: "scripted-model", appliedEffort: "high" });
      h.send({ type: "permission_response", requestId: ask.requestId, behavior: "deny" });
      await h.waitFor(isLoopEnd);
    } finally { h.close(); }
  });

  it("reports a queued model change against the QUEUED model's vocabulary", async () => {
    const entry = syntheticEntry([
      { id: "scripted-model", reasoning: true, effortLevels: ["off", "high"] },
      { id: "queued-model", reasoning: true, effortLevels: ["medium"] },
    ]);
    const h = createHarness({
      steps: [toolStep("c1", "Write", { file_path: "/workspace/a.txt", content: "NEW" }), textStep("done")],
      reasoningSupported: true,
      availableEffortLevels: resolveEffortLevels("scripted-model", entry),
      selectedEffort: "high",
      switchModel: (id, selected) => ({
        model: id,
        reasoningEffort: resolveReasoningEffort(id, entry, selected) ?? "off",
        ...(resolveEffortLevels(id, entry) !== undefined ? { availableEffortLevels: resolveEffortLevels(id, entry) } : {}),
      }),
      effortResolution: coreEffortResolution(entry),
    });
    try {
      h.send({ type: "ui_ready" });
      await h.waitFor(isHostReady);
      h.send({ type: "set_reasoning_effort", effort: "high" });
      await h.flush();
      expect(h.session.communicationStatus()).toMatchObject({ model: "scripted-model", effort: "high", appliedEffort: "high", effortPending: false });

      // A turn parked on an approval keeps the session busy, so the model pick
      // is QUEUED — the live model, its vocabulary and its applied effort stay.
      h.send({ type: "user_message", requestId: "r1", text: "write it" });
      const ask = await h.waitFor(isPermissionRequest);
      h.send({ type: "set_model", model: "queued-model" });
      await h.flush();
      expect(h.session.communicationStatus()).toMatchObject({
        model: "queued-model",
        // The queued model has no `high`: the next turn carries nothing.
        effort: null,
        appliedEffort: "high",
        effortPending: true,
        supportedEfforts: ["medium"],
      });

      h.send({ type: "permission_response", requestId: ask.requestId, behavior: "deny" });
      await h.waitFor(isLoopEnd);
    } finally { h.close(); }
  });
});

// ── Session-wide model configuration (Sessions API `create_session` → `set_session_model`) ──
//
// A model named at creation time must be applied AND confirmed on the real
// session before it is published, and a value the session cannot run must be a
// structured `invalid_model` — never a quiet fall back to the engine's default.
// These tests drive the host operation directly on sessions built with a native
// engine seam (the harness is core-only).

/**
 * A Claude-shaped seam: `selectModel` applies over an ACKNOWLEDGED control
 * request (`selectModelAndWait`), and a requested id may be the CLI's FULL
 * `resolvedModel` rather than the catalog `value` that goes on the wire.
 * Modeled on the live Claude catalog's two-ids-per-model shape.
 */
class AcknowledgedModelEngine extends NativeEffortEngine {
  /** The CLI rejects the change even though validation passed. */
  refuseAck = false;
  /** The account's model list could not be read: nothing validates. */
  unreadableCatalog = false;
  private readonly aliases = new Map<string, string>();

  override models(): ReturnType<NativeEffortEngine["models"]> {
    return this.unreadableCatalog ? [] : super.models();
  }

  /** Names `value` (the wire id) by its full resolved id as well. */
  alias(fullId: string, value: string): this {
    this.aliases.set(fullId, value);
    return this;
  }

  resolveModelId(requested: string): string | null {
    const resolved = this.aliases.get(requested) ?? requested;
    return this.models().some((choice) => choice.id === resolved) ? resolved : null;
  }

  async selectModelAndWait(id: string): Promise<EngineSettingsChange> {
    // The real engine advances its record only AFTER the ack lands, so a
    // rejected change leaves the previous model in place.
    if (this.refuseAck) return { ok: false, reason: "Claude refused the model change." };
    return this.selectModel(id);
  }
}

describe("set_session_model — a requested model is applied and confirmed, never replaced by the default", () => {
  it("a full resolved id and its alias both configure the SAME model", async () => {
    const engine = new AcknowledgedModelEngine([{ id: "default" }, { id: "haiku" }]).alias("claude-haiku-5-5", "haiku");
    const f = nativeEffortSession(engine, "model-session");
    try {
      const full = await f.session.communicationSetModel({ model: "claude-haiku-5-5" });
      expect(full.ok).toBe(true);
      if (!full.ok) throw new Error("expected the full id to be accepted");
      expect(full.status.model).toBe("haiku");

      const alias = await f.session.communicationSetModel({ model: "haiku" });
      expect(alias.ok).toBe(true);
      if (!alias.ok) throw new Error("expected the alias to be accepted");
      expect(alias.status.model).toBe("haiku");
    } finally { f.close(); }
  });

  it("an id the account offers nothing for is an explicit invalid_model listing the available ids", async () => {
    const engine = new AcknowledgedModelEngine([{ id: "default" }, { id: "haiku" }]).alias("claude-haiku-5-5", "haiku");
    const f = nativeEffortSession(engine, "model-unknown");
    try {
      const outcome = await f.session.communicationSetModel({ model: "claude-imaginary-9" });
      expect(outcome).toEqual({
        ok: false,
        reason: "invalid_model",
        detail: 'engine=codex; model="claude-imaginary-9"; available=["default","haiku"]; reason=not_advertised',
      });
      // Refused WITHOUT touching anything: the previous model survives.
      expect(f.session.communicationStatus().model).toBe("default");
      expect(engine.pendingSnapshot()).toBeNull();
    } finally { f.close(); }
  });

  it("a malformed value and an unreadable catalog are classified, never guessed at", async () => {
    const engine = new AcknowledgedModelEngine([{ id: "default" }]);
    const f = nativeEffortSession(engine, "model-malformed");
    try {
      expect(await f.session.communicationSetModel({ model: "   " })).toMatchObject({ ok: false, reason: "invalid_model" });
      expect(await f.session.communicationSetModel({ model: 42 })).toMatchObject({
        ok: false,
        reason: "invalid_model",
        detail: expect.stringContaining("reason=invalid_type") as unknown as string,
      });
      expect(await f.session.communicationSetModel({})).toMatchObject({ ok: false, reason: "not_ready" });
    } finally { f.close(); }

    // A catalog that could not be read validates NOTHING (fail-closed).
    const empty = new AcknowledgedModelEngine([{ id: "default" }]);
    empty.unreadableCatalog = true;
    const g = nativeEffortSession(empty, "model-no-catalog");
    try {
      expect(await g.session.communicationSetModel({ model: "haiku" })).toMatchObject({
        ok: false,
        reason: "invalid_model",
        detail: 'engine=codex; model="haiku"; available=[]; reason=no_models',
      });
    } finally { g.close(); }
  });

  it("a rejected acknowledgement is not_ready — the model did not change and the default is never claimed", async () => {
    const engine = new AcknowledgedModelEngine([{ id: "default" }, { id: "haiku" }]).alias("claude-haiku-5-5", "haiku");
    engine.refuseAck = true;
    const f = nativeEffortSession(engine, "model-ack-refused");
    try {
      expect(await f.session.communicationSetModel({ model: "haiku" })).toEqual({
        ok: false,
        reason: "not_ready",
        detail: "Claude refused the model change.",
      });
      expect(f.session.communicationStatus().model).toBe("default");
    } finally { f.close(); }
  });

  it("a synchronous (codex-shaped) seam is accepted on membership and refuses an unknown id", async () => {
    const engine = new NativeEffortEngine([{ id: "gpt-6.1-terra" }, { id: "gpt-6.1-sol" }]);
    const f = nativeEffortSession(engine, "codex-model");
    try {
      const accepted = await f.session.communicationSetModel({ model: "gpt-6.1-sol" });
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) throw new Error("expected the selected model to be accepted");
      expect(accepted.status.model).toBe("gpt-6.1-sol");
      expect(await f.session.communicationSetModel({ model: "gpt-imaginary" })).toMatchObject({
        ok: false,
        reason: "invalid_model",
      });
    } finally { f.close(); }
  });

  it("the core engine has no engine model control (its model picks a connection instead)", async () => {
    const h = createHarness({ steps: [] });
    try {
      expect(await h.session.communicationSetModel({ model: "anything" })).toEqual({
        ok: false,
        reason: "not_ready",
        detail: "this engine has no model control",
      });
    } finally { h.close(); }
  });
});

/** A synthetic provider entry — the given models only, no catalog lookup. */
function syntheticEntry(models: Array<{ id: string; reasoning?: boolean; effortLevels?: ReasoningEffort[]; supportsExplicitOff?: boolean }>): CatalogProviderEntry {
  return { id: "synthetic", name: "Synthetic", baseUrl: "", models } as unknown as CatalogProviderEntry;
}

/** The composition root's own core effort resolution (host/index.ts), over one synthetic entry. */
function coreEffortResolution(entry: CatalogProviderEntry): NonNullable<SessionOptions["effortResolution"]> {
  return {
    levels: (id) => resolveEffortLevels(id, entry),
    effective: (id, tier) => resolveReasoningEffort(id, entry, tier),
  };
}


describe("peer turn publication", () => {
  it("publishes context before engine dispatch and pins public terminal to the consumed message", async () => {
    const events: import("../shared/session-peers.js").SessionPeerTurnPublication[] = [];
    const h = createHarness({ steps: [[
      { type: "reasoning_start", id: "secret" }, { type: "reasoning_delta", id: "secret", text: "PRIVATE_REASONING" }, { type: "reasoning_end", id: "secret" },
      ...textStep("PUBLIC_ANSWER"),
    ], textStep("LATER_ANSWER")] });
    const run = h.engine.runTurn.bind(h.engine);
    vi.spyOn(h.engine, "runTurn").mockImplementation((...args) => {
      expect(events.at(-1)?.type).toBe("session_peer_turn");
      return run(...args);
    });
    try {
      h.session.observePeerTurns(event => events.push(event));
      await h.session.receiveAgentMessage({ ...envelope("message"), recipientSessionId: h.session.communicationStatus().sessionId });
      await h.waitUntil(() => events.some(e => e.type === "session_peer_terminal"));
      const terminal = structuredClone(events.find(e => e.type === "session_peer_terminal"));
      expect(terminal).toMatchObject({ deliveredMessageIds: ["message"], result: { publicAnswer: "PUBLIC_ANSWER", requestId: "message", source: "live_turn" } });
      expect(events[0]).toMatchObject({ requestId: "message", turnId: terminal!.turnId, deliveredMessageIds: ["message"] });
      await h.waitUntil(() => !h.session.communicationResult().activeTurnId);
      h.send({ type: "user_message", requestId: "later", text: "next" });
      await h.waitUntil(() => events.filter(e => e.type === "session_peer_terminal").length === 2);
      expect(events.find(e => e.type === "session_peer_terminal")).toEqual(terminal);
      expect(JSON.stringify(events)).not.toContain("PRIVATE_REASONING");
    } finally { h.close(); }
  });
});


it("peer terminals exclude tool output and pre-tool commentary even on a quiet cancel", async () => {
  const { h, engine, make } = fixture();
  const events: import("../shared/session-peers.js").SessionPeerTurnPublication[] = [];
  vi.spyOn(engine, "runTurn").mockImplementation(async function* () {
    yield { type: "text_start", id: "comment" };
    yield { type: "text_delta", id: "comment", text: "PRIVATE_COMMENTARY" };
    yield { type: "text_end", id: "comment" };
    yield { type: "tool_execution_start", toolCallId: "call", toolName: "Read", input: { file_path: "/workspace/a" } };
    yield { type: "tool_result", outcome: { toolCallId: "call", toolName: "Read", status: "success", modelText: "PRIVATE_TOOL_OUTPUT", durationMs: 1 } };
    yield { type: "loop_end", reason: "cancelled", turns: 1 };
  });
  try {
    h.session.observePeerTurns(event => events.push(event));
    await h.session.receiveAgentMessage(make("quiet"));
    await h.waitUntil(() => events.some(e => e.type === "session_peer_terminal"));
    expect(events.at(-1)).toMatchObject({ result: { terminalReason: "cancelled", publicAnswer: null } });
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_COMMENTARY|PRIVATE_TOOL_OUTPUT/);
  } finally { h.close(); }
});


describe("registered peer drain admission", () => {
  function pending(f: ReturnType<typeof fixture>) {
    let resolve!: (value: import("../shared/session-peer-drain.js").SessionPeerDrainPermit | null) => void;
    const request = vi.fn((_messageId: string) => new Promise<import("../shared/session-peer-drain.js").SessionPeerDrainPermit | null>(r => { resolve = r; }));
    const port = { request, consume: vi.fn(() => true), discard: vi.fn(() => true) };
    f.h.session.configurePeerDrain(port);
    const permit = { type: "session_peer_drain_permit" as const, messageId: "peer", nonce: "n", recipientSessionId: f.make("peer").recipientSessionId, generation: 1 };
    return { port, finish: (allow = true) => resolve(allow ? { ...permit, messageId: request.mock.calls.at(-1)![0] } : null) };
  }
  it("rechecks a busy queued delivery after revoke without a new engine run", async () => {
    const f = fixture(), p = pending(f);
    try {
      await f.h.session.receiveAgentMessage(f.make("human"));
      await f.h.session.receiveAgentMessage(f.make("peer"), true);
      expect(p.port.request).not.toHaveBeenCalled();
      f.finishes.shift()!(); await f.h.waitUntil(() => p.port.request.mock.calls.length === 1);
      p.finish(false); await f.h.flush();
      expect(f.inputs).toHaveLength(1);
      expect(f.h.session.agentMessageStatus("peer")?.state).toBe("rejected");
    } finally { f.h.close(); }
  });
  it("single flights competing drains and consumes once immediately before admission", async () => {
    const f = fixture(), p = pending(f);
    try {
      await f.h.session.receiveAgentMessage(f.make("peer"), true);
      await f.h.session.receiveAgentMessage(f.make("peer"), true);
      expect(f.inputs).toHaveLength(0); expect(p.port.request).toHaveBeenCalledTimes(1);
      p.finish(); await f.h.waitUntil(() => f.inputs.length === 1);
      expect(p.port.consume).toHaveBeenCalledTimes(1);
      f.finishes.shift()!(); await f.h.flush(); expect(f.inputs).toHaveLength(1);
    } finally { f.h.close(); }
  });
  it.each(["busy", "currentTurn", "shuttingDown", "relocating", "childTerminalFinalized", "posture"] as const)("discards authorization if %s changes during await", async state => {
    const f = fixture(), p = pending(f);
    try {
      await f.h.session.receiveAgentMessage(f.make("peer"), true);
      const internals = f.h.session as unknown as Record<string, unknown>;
      const prior = internals[state];
      const posture = state === "posture" ? vi.spyOn(f.h.session as unknown as { postureBlocked(): boolean }, "postureBlocked").mockReturnValue(true) : undefined;
      if (!posture) internals[state] = true;
      p.finish(); await f.h.flush();
      expect(f.inputs).toHaveLength(0); expect(p.port.consume).not.toHaveBeenCalled();
      expect(p.port.discard).toHaveBeenCalledTimes(1);
      posture?.mockRestore();
      if (!posture) internals[state] = prior;
      if (state === "busy") {
        const drain = f.h.session as unknown as { drainAgentInbox(): boolean };
        drain.drainAgentInbox(); expect(p.port.request).toHaveBeenCalledTimes(2);
        p.finish(false); await f.h.flush();
      }
    } finally { f.h.close(); }
  });
});

it("exhaustion publishes one unknown/null terminal and releases main context before hydrate", async () => {
  const { createSessionPeerTurns } = await import("../main/session-peer-turns.js");
  const f = fixture(), turns = createSessionPeerTurns(), proc = {};
  const events: import("../shared/session-peers.js").SessionPeerTurnPublication[] = [];
  let release!: () => void;
  const hydrate = vi.fn(() => new Promise<void>(r => { release = r; }));
  vi.spyOn(f.engine, "runTurn").mockImplementation(async function* () {
    yield { type: "text_start", id: "x" }; yield { type: "text_delta", id: "x", text: "UNFINISHED" };
    yield { type: "text_end", id: "x" };
    yield { type: "reasoning_delta", id: "r", text: "PRIVATE_REASONING" };
    yield { type: "tool_execution_start", toolCallId: "call", toolName: "Read", input: { file_path: "/workspace/a" } };
    yield { type: "tool_result", outcome: { toolCallId: "call", toolName: "Read", status: "success", modelText: "PRIVATE_TOOL", durationMs: 1 } };
  (f.h.session as unknown as { runtimeHistory: unknown }).runtimeHistory = { hydrate, recoveries: () => [] };
  });
  turns.expectMessage(proc, "exhausted");
  f.h.session.observePeerTurns(event => {
    events.push(event); turns.accept({ proc, generation: 1 }, proc, { ...event, generation: 1 });
  });
  try {
    await f.h.session.receiveAgentMessage(f.make("exhausted"));
    await f.h.waitUntil(() => hydrate.mock.calls.length > 0);
    expect(events.filter(e => e.type === "session_peer_terminal")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ result: { terminalReason: "unknown", publicAnswer: null } });
    expect(turns.active(proc)).toBeUndefined(); expect(JSON.stringify(events)).not.toMatch(/UNFINISHED|PRIVATE_REASONING|PRIVATE_TOOL/);
    release(); await f.h.flush();
  } finally { release?.(); f.h.close(); }
});

it("terminal drain refusal releases the inbox head and admits the following peer", async () => {
  const f = fixture();
  let answer!: (value: import("../shared/session-peer-drain.js").SessionPeerDrainPermit | null) => void;
  const request = vi.fn((_id: string) => new Promise<import("../shared/session-peer-drain.js").SessionPeerDrainPermit | null>(r => { answer = r; }));
  f.h.session.configurePeerDrain({ request, consume: () => true, discard: () => true });
  try {
    await f.h.session.receiveAgentMessage(f.make("refused"), true);
    await f.h.session.receiveAgentMessage(f.make("allowed"), true);
    answer(null); await f.h.waitUntil(() => request.mock.calls.length === 2);
    expect(f.h.session.agentMessageStatus("refused")?.state).toBe("rejected");
    answer({ type: "session_peer_drain_permit", messageId: "allowed", nonce: "n", recipientSessionId: f.make("allowed").recipientSessionId, generation: 1 });
    await f.h.waitUntil(() => f.inputs.length === 1);
    expect(f.h.session.agentMessageStatus("allowed")?.state).toBe("acknowledged");
    f.finishes.shift()!(); await f.h.flush();
  } finally { f.h.close(); }
});


it.each([false, true])("settled real child rejects registered peers before latching its terminal (pending: %s)", async inFlight => {
  const f = fixture(), terminal = vi.fn();
  const child = new Session({ outbound: new Outbound(), engine: f.engine,
    broker: new IpcPermissionBroker(() => {}), fs: new MemFs(), workspace: "/workspace",
    projectRoot: "/workspace", model: "fixture", sessionId: "child-drain",
    bootHistory: [], rules: new SessionPermissionRules(),
    child: { onReady: () => {}, onProgress: () => {}, flushHistory: async () => {}, onTerminal: terminal },
  });
  let resolve!: (permit: import("../shared/session-peer-drain.js").SessionPeerDrainPermit) => void;
  const port = { request: vi.fn(() => new Promise<import("../shared/session-peer-drain.js").SessionPeerDrainPermit>(r => { resolve = r; })),
    consume: vi.fn(() => false), discard: vi.fn(() => true) };
  child.configurePeerDrain(port);
  try {
    if (inFlight) await child.receiveAgentMessage({ ...envelope("pending-peer"), recipientSessionId: "child-drain" }, true);
    expect(child.startProgrammaticTurn("initial")).toEqual({ ok: true });
    await f.h.waitUntil(() => f.inputs.length === 1);
    for (const id of ["first-peer", "second-peer"]) {
      expect((await child.receiveAgentMessage({ ...envelope(id), recipientSessionId: "child-drain" }, true)).state).toBe("queued");
    }
    f.finishes.shift()!();
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledTimes(1));
    for (const id of ["first-peer", "second-peer"]) expect(child.agentMessageStatus(id)?.state).toBe("rejected");
    expect((child as unknown as { childTerminalFinalized: boolean }).childTerminalFinalized).toBe(true);
    expect(f.inputs).toHaveLength(1);
    expect(port.request).toHaveBeenCalledTimes(inFlight ? 1 : 0); expect(port.consume).not.toHaveBeenCalled();
    if (inFlight) {
      expect(child.agentMessageStatus("pending-peer")?.state).toBe("rejected");
      resolve({ type: "session_peer_drain_permit", messageId: "pending-peer", nonce: "late", recipientSessionId: "child-drain", generation: 1 });
      await vi.waitFor(() => expect(port.discard).toHaveBeenCalledTimes(1));
      expect(f.inputs).toHaveLength(1);
    }
  } finally { await child.shutdown(); f.h.close(); }
});

it.each(["idle", "busy", "revoked"])("terminal auto delivery through the real Session drain: %s", async mode => {
  const { createCommunicationBroker } = await import("../main/communication-broker.js");
  const { createSessionPeerReplies } = await import("../main/session-peer-replies.js");
  const { createSessionPeerReplyCoordinator } = await import("../main/session-peer-reply-coordinator.js");
  const { createSessionPeerDrain } = await import("../main/session-peer-drain.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/terminal-drain-");
  const f = fixture(), id = f.make("x").recipientSessionId;
  const hosts = [id, "b"].map(sessionId => ({ sessionId, tabId: sessionId, proc: {}, generation: 1, workspace: dir,
    workspaceKey: dir, live: true, root: true, restricted: false, readOnly: false, engine: "core" as const, activity: "idle" as const }));
  const tabs = hosts.map(h => ({ sessionId: h.sessionId, workspace: dir, state: "running", pid: 1 }));
  let terminal!: (id: string, event: import("../shared/session-peers.js").SessionPeerTurnEvent) => void;
  let allowed = true;
  const broker = await createCommunicationBroker({ ledgerFile: `${dir}/ledger`, realpath: async path => path, manager: { listTabs: () => tabs,
    onSessionPeerTerminal: fn => { terminal = fn; return () => {}; }, communicationRequest: async (recipient, operation, payload) => {
      if (recipient === "b") return { state: "acknowledged" };
      const record = broker.ledger.messages.get((payload as AgentEnvelope).messageId)!;
      expect(registry.register(record, hosts[1]!, hosts[0]!)).toBe(true);
      return f.h.session.receiveAgentMessage(payload as AgentEnvelope, true);
    } } });
  const registry = createSessionPeerDrain({ lookup: key => broker.ledger.messages.get(key), current: key => hosts.find(h => h.sessionId === key),
    prepare: async () => {}, access: { canAccess: () => allowed } });
  f.h.session.configurePeerDrain({ request: messageId => registry.request(hosts[0]!.proc, { type: "session_peer_drain_request",
    messageId, nonce: "permit", recipientSessionId: id, generation: 1 }), consume: () => true, discard: () => true });
  const authorize = async (key: string) => tabs.find(t => t.sessionId === key)!;
  const coordinator = createSessionPeerReplyCoordinator(broker, { current: key => hosts.find(h => h.sessionId === key),
    sendAuto: (caller, source, payload) => replies.auto(caller, source, payload, authorize) });
  const replies = createSessionPeerReplies(broker, Date.now, coordinator);
  try {
    if (mode !== "idle") await f.h.session.receiveAgentMessage(f.make("human"));
    const source = await replies.send(hosts[0]!, { sessionId: "b", payload: "question", reply: "on_turn_end" }, authorize);
    const event = { type: "session_peer_terminal" as const, generation: 1, sequence: 1, turnId: "turn", requestId: source.envelope.messageId,
      deliveredMessageIds: [source.envelope.messageId], result: { source: "live_turn" as const, turnId: "turn", requestId: source.envelope.messageId,
        nativeTurnId: null, terminalReason: "completed" as const, publicAnswer: "answer", truncated: false, completedAt: 1 } };
    terminal("b", event); terminal("b", event);
    await vi.waitFor(() => expect([...broker.ledger.messages.values()].some(r => r.envelope.kind === "task_result" && r.detail !== "Dispatch pending")).toBe(true));
    const auto = [...broker.ledger.messages.values()].find(r => r.envelope.kind === "task_result")!;
    if (mode !== "idle") { allowed = mode !== "revoked"; f.finishes.shift()!(); }
    await vi.waitFor(() => expect(f.h.session.agentMessageStatus(auto.envelope.messageId)?.state).toBe(mode === "revoked" ? "rejected" : "acknowledged"));
    expect(f.inputs).toHaveLength(mode === "busy" ? 2 : 1);
    if (mode !== "revoked") f.finishes.shift()!();
    await f.h.flush();
  } finally { registry.dispose(); await broker.dispose(); f.h.close(); await rm(dir, { recursive: true, force: true }); }
});
