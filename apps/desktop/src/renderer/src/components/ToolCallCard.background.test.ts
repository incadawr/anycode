// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { act } from "react";
import { createElement as h, mount } from "../ui/ui.test-utils.js";
import { TabContext } from "../tab-context.js";
import { createDesktopStore, type ToolCallBlock } from "../store.js";
import type { WireAgentEvent } from "../../../shared/protocol.js";
import { ToolCallCard } from "./ToolCallCard.js";
import { stackBadgeText } from "./MessageList.js";

const block: ToolCallBlock = { kind: "tool_call", id: "b1", toolCallId: "call", toolName: "Bash", input: { command: "sleep 60", run_in_background: true }, status: "success", modelText: "Command running in background", snapshots: { before: null, after: null }, subagent: null, workflow: null };
const task = { type: "claude_background_task" as const, taskId: "t", toolCallId: "call", kind: "bash" as const, description: "sleep 60", startedAt: 1, status: "running" as const };

describe("Bash card linked to its background task", () => {
  it("shows running in background, then the final result with the exit code", () => {
    const store = createDesktopStore();
    const send = (event: object) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block })));
    const badge = () => view.container.querySelector(".tool-call-status-badge")?.textContent;
    expect(badge()).toBe("Success");
    act(() => send(task));
    expect(badge()).toBe("Running in background");
    expect(view.container.querySelector(".tool-call-card")?.className).toContain("tool-call-status-running");
    act(() => send({ ...task, status: "completed", summary: 'Background command "sleep 60" completed (exit code 0)' }));
    expect(badge()).toBe("Completed (exit 0)");
    expect(view.container.querySelector(".tool-call-card")?.className).toContain("tool-call-status-success");
    act(() => send({ ...task, status: "failed", summary: "failed with exit code 3" }));
    expect(badge()).toBe("Failed (exit 3)");
  });

  it.each(["error", "cancelled"] as const)("shows the real outcome of a promoted Bash after its owner returns %s", status => {
    const store = createDesktopStore();
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block: { ...block, status } })));
    const send = (event: Extract<WireAgentEvent, { type: "claude_background_task" }>) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    const badge = () => view.container.querySelector(".tool-call-status-badge")?.textContent;
    const card = () => view.container.querySelector(".tool-call-card")?.className;
    act(() => send(task));
    expect(badge()).toBe("Running in background");
    expect(card()).toContain("tool-call-status-running");
    act(() => send({ ...task, status: "completed", summary: "done (exit code 0)" }));
    expect(badge()).toBe("Completed (exit 0)");
    expect(card()).toContain("tool-call-status-success");
  });

  it.each(["evicted", "restored"] as const)("shows the completed Bash card and stack badge with the task cache %s", mode => {
    const store = createDesktopStore();
    const outcome = { status: "completed", summary: "done (exit code 0)" } as const;
    store.getState().applyHostMessage({ type: "session_history", sessionId: "session", truncated: false, items: [
      { id: "tool", createdAt: 1, message: { role: "assistant", content: [
        { type: "tool_call", toolCallId: "call", toolName: "Bash", input: { command: "work" } },
      ] } },
      { id: "result", createdAt: 2, message: { role: "tool", content: [
        { type: "tool_result", toolCallId: "call", toolName: "Bash", text: "Owner stopped", status: "error",
          ...(mode === "restored" ? { presentation: { claudeBashOutcome: outcome } } : {}) },
      ] } },
    ] });
    if (mode === "evicted") {
      const send = (event: Extract<WireAgentEvent, { type: "claude_background_task" }>) =>
        store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
      send(task);
      send({ ...task, ...outcome });
      for (let i = 0; i < 100; i++) send({ ...task, taskId: `other-${i}`, toolCallId: `call-${i}` });
    }
    expect(store.getState().claudeTaskByToolCall.call).toBeUndefined();
    const bash = store.getState().transcript.find(row => row.kind === "tool_call");
    if (!bash) throw new Error("Missing Bash card");
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block: bash })));
    expect(view.container.querySelector(".tool-call-status-badge")?.textContent).toBe("Completed (exit 0)");
    expect(stackBadgeText([bash, { ...block, toolName: "Read" }])).toBe("Success");
  });

  it("leaves a card whose task is foreground-tracked or absent untouched", () => {
    const store = createDesktopStore();
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block })));
    act(() => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { ...task, foreground: true } as never }));
    expect(view.container.querySelector(".tool-call-status-badge")?.textContent).toBe("Success");
  });

  it("agrees on an Unknown Bash outcome in the live card and stack, and later shows its completion", () => {
    const store = createDesktopStore();
    store.setState({ transcript: [{ ...block, status: "error" }] });
    const send = (event: Extract<WireAgentEvent, { type: "claude_background_task" }>) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    send({ ...task, status: "unknown" });
    const row = store.getState().transcript[0] as ToolCallBlock;
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block: row })));
    expect(view.container.querySelector(".tool-call-status-badge")?.textContent).toBe("Unknown");
    const read = { ...block, toolName: "Read" };
    expect(stackBadgeText([row, read])).toBe("1 unknown");
    act(() => send({ ...task, status: "completed" }));
    expect(stackBadgeText([store.getState().transcript[0] as ToolCallBlock, read])).toBe("Success");
  });

  it("shows a new running Bash instead of the previous outcome for its reused call", () => {
    const store = createDesktopStore();
    store.setState({ transcript: [{ ...block, status: "error", claudeBashOutcome: { status: "completed" } }] });
    const send = (event: Extract<WireAgentEvent, { type: "claude_background_task" }>) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    send({ ...task, status: "completed" });
    send({ ...task, startedAt: task.startedAt + 1, status: "running" });
    const row = store.getState().transcript[0] as ToolCallBlock;
    const view = mount(h(TabContext.Provider, { value: { tabId: "tab", store } }, h(ToolCallCard, { block: row })));
    expect(view.container.querySelector(".tool-call-status-badge")?.textContent).toBe("Running in background");
  });

  it("keeps the transcript array when a Bash terminal has no matching card", () => {
    const store = createDesktopStore();
    store.setState({ transcript: [block] });
    const original = store.getState().transcript;
    store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent",
      event: { ...task, toolCallId: "unrelated", status: "completed" } });
    expect(store.getState().transcript).toBe(original);
  });
});
