// @vitest-environment jsdom
/**
 * GitHub #132 review: the read-only child view re-reads a still-running
 * child every few seconds. A poll that returns the same transcript must not
 * withdraw and re-offer an armed replay's child target (which would reset its
 * cursor and pause state to frame zero).
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { WireHistoryItem } from "../../shared/protocol.js";
import type { ChildHistoryResult } from "./child-history.js";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("./port.js", () => ({ startConnectionManager: () => () => {} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); });

const ITEMS: WireHistoryItem[] = [
  { id: "u", createdAt: 1, message: { role: "user", content: "the prompt" } },
  { id: "a1", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "first step" }] } },
  { id: "a2", createdAt: 3, message: { role: "assistant", content: [{ type: "text", text: "second step" }] } },
];

it("a paused, non-zero child replay cursor survives two identical running polls", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const childHistory = vi.fn(async (): Promise<ChildHistoryResult> => ({ ok: true, items: ITEMS, running: true }));
  Object.defineProperty(window, "anycode", { configurable: true, value: { platform: "darwin", childHistory } });
  const { ChildHistoryContent } = await import("./App.js");
  const { TabContext } = await import("./tab-context.js");
  const { createDesktopStore } = await import("./store.js");
  const { replayStore } = await import("./replay.js");
  replayStore.getState().reset();
  expect(replayStore.getState().arm("root-tab", [])).toBe(true);

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(TabContext.Provider, { value: { tabId: "root-tab", store: createDesktopStore() } },
        createElement(ChildHistoryContent, { parentSessionId: "session-master", spawnToolCallId: "call-1" })));
    });
    expect(container.textContent).toContain("still running");
    const child = "call-1";
    expect(replayStore.getState().children.has(child)).toBe(true);
    replayStore.getState().seek(1, { child });
    replayStore.getState().pause({ child });
    const before = replayStore.getState().children.get(child)!;
    expect(before.cursor).toBe(1);

    for (let poll = 0; poll < 2; poll += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    }

    expect(childHistory).toHaveBeenCalledTimes(3);
    const after = replayStore.getState().children.get(child)!;
    expect(after).toBe(before);
    expect(after.cursor).toBe(1);
    expect(after.playing).toBe(false);
  } finally {
    await act(async () => root.unmount());
    replayStore.getState().reset();
    container.remove();
  }
});
