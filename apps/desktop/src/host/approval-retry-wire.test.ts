import { MessageChannel, type MessagePort } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { SessionPermissionRules } from "@anycode/core";
import type { HostToUiMessage, UiToHostMessage } from "../shared/protocol.js";
import { createDesktopStore } from "../renderer/src/store.js";
import { IpcPermissionBroker } from "./permission-broker.js";
import { Outbound, Session } from "./session.js";
import { MemFs, nodeWirePort } from "./test-harness.js";
import { ClaudeApprovalBridge } from "./engines/claude/approval-bridge.js";
import { ClaudeEngine, type ClaudeTransport } from "./engines/claude/claude-engine.js";

/** An ask that expired reaches the UI, survives a reconnect, and its retry is answered over the real wire. */
it.each([
  { toolName: "Write", input: { file_path: "/workspace/a.txt", content: "hi" }, canApproveOnce: true },
  { toolName: "Bash", input: { command: "ls" }, canApproveOnce: false },
])("reports retry eligibility for an expired Claude $toolName ask over the wire", async ({ toolName, input, canApproveOnce }) => {
  const outbound = new Outbound();
  const broker = new IpcPermissionBroker((message) => outbound.emit(message), 100);
  const claude = new ClaudeApprovalBridge({ broker, activePresetId: () => "ask" });
  const stream = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) };
  const engine = new ClaudeEngine({ notifications: () => stream, close: async () => {} } as unknown as ClaudeTransport, "native", claude);
  const channel = new MessageChannel();
  const messages: HostToUiMessage[] = [];
  channel.port1.on("message", (message: HostToUiMessage) => messages.push(message));
  channel.port1.start();
  const session = new Session({ outbound, engine, broker, fs: new MemFs(), workspace: "/workspace", model: "native", sessionId: "session", rules: new SessionPermissionRules() });
  session.bindPort(nodeWirePort(channel.port2 as MessagePort));
  const send = (message: UiToHostMessage) => channel.port1.postMessage(message);
  const wait = async (predicate: () => boolean) => {
    const until = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > until) throw new Error("timed out waiting for host message");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const outcomes: Array<{ success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> }> = [];
  const ask = () => {
    const reply = { success: vi.fn(), error: vi.fn() };
    outcomes.push(reply);
    return claude.handle({ requestId: `control-${outcomes.length}`, subtype: "can_use_tool", request: { tool_name: toolName, tool_use_id: `tool-${outcomes.length}`, input }, signal: new AbortController().signal }, reply);
  };
  const requests = () => messages.filter((message) => message.type === "permission_request").length;
  const lastState = () => [...messages].reverse().find((message) => message.type === "approval_state") as Extract<HostToUiMessage, { type: "approval_state" }>;
  try {
    send({ type: "ui_ready" });
    await wait(() => messages.some((message) => message.type === "host_ready"));
    await ask();
    await wait(() => messages.some((message) => message.type === "approval_state" && message.unattended && message.expired !== undefined));
    const expired = lastState().expired!;
    expect(expired).toMatchObject({ toolName, input, canApproveOnce });

    // A reconnect shows the same expired ask to a fresh renderer.
    const before = messages.length;
    send({ type: "ui_ready" });
    await wait(() => messages.slice(before).some((message) => message.type === "approval_state"));
    const fresh = createDesktopStore();
    for (const message of messages.slice(before)) fresh.getState().applyHostMessage(message);
    expect(fresh.getState().unattended).toBe(true);
    expect(fresh.getState().expiredApproval).toMatchObject({ requestId: expired.requestId, toolName, canApproveOnce });

    // A stale request id grants nothing.
    send({ type: "approval_retry", requestId: "stale", prompt: "retry" });
    await wait(() => lastState().retry?.requestId === "stale");
    expect(lastState().retry).toEqual({ requestId: "stale", approved: false });
    expect(lastState().unattended).toBe(true);

    send({ type: "approval_retry", requestId: expired.requestId, prompt: "retry" });
    await wait(() => lastState().retry?.requestId === expired.requestId);
    expect(lastState().retry).toEqual({ requestId: expired.requestId, approved: canApproveOnce });
    expect(lastState().unattended).toBe(!canApproveOnce);
    expect(lastState().expired).toEqual(canApproveOnce ? undefined : expired);
    // The approval itself is exercised against a running turn in approval-retry-turn.test.ts.
  } finally {
    channel.port1.close(); channel.port2.close();
    await session.shutdown();
  }
});
