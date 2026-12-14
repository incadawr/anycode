// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MessageList } from "./MessageList.js";
import { TabContext } from "../tab-context.js";
import { createDesktopStore, type DesktopState } from "../store.js";
import { createTabsStore } from "../tabs-store.js";
import { handoffCodexTab } from "../codex-handoff.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([true, false])("restores the reading position on a keyed remount (stable ids: %s)", async stable => {
  const tabs = createTabsStore(null);
  const stores = [createDesktopStore(), createDesktopStore()];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const registry = {
    getStore: (id: string) => stores[Number(id)],
    listChildTabs: () => [], isClosed: () => false,
    disposeTab: (id: string) => tabs.getState().removeTab(id),
  };
  for (const [i, store] of stores.entries()) {
    tabs.getState().addTab({ tabId: String(i), workspace: "/ws" });
    store.setState({ sessionId: String(i), engine: { id: "codex" } as DesktopState["engine"],
      connection: "ready", hostHistoryArrived: true });
  }
  function view() {
    const tabId = tabs.getState().activeTabId!;
    const store = registry.getStore(tabId)!;
    return createElement(TabContext.Provider, { value: { tabId, store } },
      createElement(MessageList, {
        key: tabId, blocks: [{ kind: "user_text", id: stable ? "same" : tabId, text: "question" }],
        turn: store.getState().turn, workspace: "/ws", connection: "ready", retry: null, onTryAgain() {},
        continueOffer: null, onContinue() {}, promptQueueLength: 0,
      }));
  }
  const element = () => container.querySelector<HTMLElement>(".message-list")!;
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1200);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([new DOMRect(0,0,100,100)] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this: Element) {
    const list = this.closest(".message-list");
    const top = list?.getAttribute("data-tab-id") === "1" ? 350 : 300;
    return new DOMRect(0, this.hasAttribute("data-block-id") ? top - (list?.scrollTop ?? 0) : 0, 100, 100);
  });
  try {
    await act(async () => root.render(view()));
    await act(async () => {
      element().scrollTop = 320;
      element().dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      const result = await handoffCodexTab(tabs, registry, "0", "0", { tabId: "1", sessionId: "1" }, 0, async () => ({ ok: true }));
      expect(result.ok).toBe(true);
      root.render(view());
    });
    expect(element().scrollTop).toBe(stable ? 370 : 320);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
