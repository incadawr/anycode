import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResultPresentation } from "@anycode/core";
import { createDesktopStore, type ToolCallBlock } from "../../../renderer/src/store.js";
import { ClaudeTurnTranslator } from "./event-translator.js";

// Renderer modules load at runtime so the host-only TypeScript project does
// not compile the renderer JSX graph (same posture as codex-orchestration.integration.test.ts).
// The DOM is a hand-installed JSDOM: core's node-only imports cannot load in
// the jsdom environment, and the host project has no DOM lib, hence the
// minimal structural types below.
type Button = { textContent: string | null; click(): void };
type Container = { querySelector(selector: string): Button | null; querySelectorAll(selector: string): Iterable<Button> };
const renderer = "../../../renderer/src/";
type Modules = {
  createRoot: typeof import("react-dom/client").createRoot;
  document: { createElement(tag: string): Container };
  ToolCallCard: (props: { block: ToolCallBlock }) => unknown;
  TabContext: import("react").Context<unknown>;
  tabRegistry: { sendToTab(tabId: string, message: unknown): void };
  useTabsStore: { setState(state: unknown): void; getState(): unknown };
  childRelationStore: { getState(): { registerChild(parent: string, spawn: string, tab: string, child: string): void; reset(): void } };
};
async function load(): Promise<Modules> {
  const { JSDOM } = await import("jsdom" as string);
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  // Sequential on purpose: parallel dynamic imports of one graph can
  // instantiate a shared module twice, leaving the spy on the wrong instance.
  const card = await import(renderer + "components/ToolCallCard.js");
  const context = await import(renderer + "tab-context.js");
  const registry = await import(renderer + "tab-registry.js");
  const tabs = await import(renderer + "tabs-store.js");
  const children = await import(renderer + "child-sessions.js");
  return { createRoot, document: dom.window.document, ToolCallCard: card.ToolCallCard, TabContext: context.TabContext, tabRegistry: registry.tabRegistry, useTabsStore: tabs.useTabsStore, childRelationStore: children.childRelationStore };
}

const MCP = "mcp__anycode__agent";
const CALLS = ["toolu_a", "toolu_b"];

afterEach(() => { vi.restoreAllMocks(); });

describe("Claude tab: move joined AnyCode bridge children to background", () => {
  it("shows both controls on MCP bridge cards, sends the moves, and renders the handoff as dispatched", async () => {
    const m = await load();
    const presentations = new Map<string, ToolResultPresentation>();
    const translator = new ClaudeTurnTranslator({ turn: 1, takePresentation: id => { const p = presentations.get(id); presentations.delete(id); return p; } });
    const store = createDesktopStore({ schedule: fn => fn() });
    const feed = (frame: unknown) => {
      for (const event of translator.onMessage(frame as never)) store.getState().applyHostMessage({ type: "agent_event", turnId: "turn", event: event as never });
    };
    const send = vi.spyOn(m.tabRegistry, "sendToTab").mockImplementation(() => {});
    m.useTabsStore.setState({ tabs: [{ tabId: "tab", sessionId: "parent" }] });
    const relations = m.childRelationStore.getState();
    relations.reset();
    const container = m.document.createElement("div");
    const root = m.createRoot(container as never);
    try {
      store.getState().applyHostMessage({ type: "turn_started", turnId: "turn", requestId: "request" });
      feed({ type: "assistant", message: { id: "msg", content: CALLS.map(id => ({ type: "tool_use", id, name: MCP, input: { agent_type: "executor", description: "work", prompt: "p", detach: false } })) } });
      CALLS.forEach((id, index) => relations.registerChild("parent", id, `child-tab-${index}`, `child-${index}`));
      const block = (id: string) => store.getState().transcript.find((b): b is ToolCallBlock => b.kind === "tool_call" && b.toolCallId === id)!;
      expect(block("toolu_a")).toMatchObject({ toolName: MCP, status: "running" });
      const render = () => act(async () => root.render(createElement(m.TabContext.Provider, { value: { tabId: "tab", store } }, createElement(m.ToolCallCard as never, { block: block("toolu_a") }))));
      await render();
      const buttons = [...container.querySelectorAll(".tool-call-card button")].filter(b => /background/i.test(b.textContent ?? ""));
      expect(buttons.map(b => b.textContent)).toEqual(["Move to background", "Move all to background"]);
      await act(async () => buttons[0]!.click());
      await act(async () => buttons[1]!.click());
      expect(send.mock.calls).toEqual([
        ["tab", { type: "background_agent_request", spawnToolCallIds: ["toolu_a"] }],
        ["tab", { type: "background_agent_request", spawnToolCallIds: CALLS }],
      ]);

      // The host hands both joins off; the bridge stamps the handoff presentation for each tool_use id.
      CALLS.forEach((id, index) => presentations.set(id, { subagentHandoff: { target: { kind: "session", childSessionId: `child-${index}`, parentSessionId: "parent", spawnToolCallId: id }, reason: "requested" } } as ToolResultPresentation));
      feed({ type: "user", uuid: "u1", message: { content: CALLS.map(id => ({ type: "tool_result", tool_use_id: id, content: "Agent: moved to background. The child is still running.", is_error: false })) } });
      for (const id of CALLS) expect(block(id)).toMatchObject({ toolName: MCP, status: "success", subagentDispatched: true });
      await render();
      expect(container.querySelector(".tool-call-status-badge")?.textContent).toBe("Dispatched");
      expect([...container.querySelectorAll("button")].filter(b => /background/i.test(b.textContent ?? ""))).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      relations.reset();
    }
  });
});
