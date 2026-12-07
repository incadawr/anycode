// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";
import { TabContext } from "../tab-context.js";
import { createDesktopStore } from "../store.js";
import { tabRegistry } from "../tab-registry.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("context popover interaction", () => {
  it("opens the hint on hover intent, promotes it to the dialog on focus and delays closing across the pointer gap", async () => {
    vi.useFakeTimers();
    Object.defineProperty(window, "anycode", { configurable: true, value: { listSessions: async () => [] } });
    vi.spyOn(tabRegistry, "sendToTab").mockImplementation(() => {});
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "s", contextUsage: { estimatedTokens: 25, budgetTokens: 100, source: "provider" } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: "tab", store } }, createElement(Composer))));
      const area = container.querySelector<HTMLElement>(".ctx-popover-root")!;
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Context window usage"]')!;
      /** Level 1: the non-interactive hover hint. */
      const hint = () => container.querySelector('[role="tooltip"][aria-label="Context window usage"]');
      /** Level 2: the click dialog. */
      const dialog = () => container.querySelector('[role="dialog"][aria-label="Context window breakdown"]');
      const mouse = (type: string) => area.dispatchEvent(new MouseEvent(type, { bubbles: true }));

      // Hover intent: nothing before the delay, and then the hint — not the dialog.
      act(() => mouse("mouseover"));
      expect(hint()).toBeNull();
      act(() => vi.advanceTimersByTime(149));
      expect(hint()).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(hint()).not.toBeNull();
      expect(dialog()).toBeNull();
      act(() => { mouse("mouseout"); vi.advanceTimersByTime(300); });
      expect(hint()).toBeNull();

      // Crossing the pointer gap: focus within the close delay promotes the
      // hint to the dialog and keeps it (the focus clears the pending close).
      act(() => mouse("mouseover"));
      act(() => vi.advanceTimersByTime(150));
      act(() => { mouse("mouseout"); vi.advanceTimersByTime(100); trigger.focus(); vi.advanceTimersByTime(300); });
      expect(document.activeElement).toBe(trigger);
      expect(dialog()).not.toBeNull();
      expect(hint()).toBeNull();

      // Focus is what holds it open: blurring and leaving closes it after the gap.
      act(() => trigger.blur());
      expect(dialog()).toBeNull();
      act(() => { mouse("mouseover"); vi.advanceTimersByTime(150); });
      expect(hint()).not.toBeNull();
      act(() => { mouse("mouseout"); vi.advanceTimersByTime(300); });
      expect(hint()).toBeNull();

      // A press inside the dialog must not move focus off the trigger.
      act(() => trigger.focus());
      expect(dialog()).not.toBeNull();
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      act(() => dialog()!.querySelector(".ctx-popover-header")!.dispatchEvent(down));
      expect(down.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(trigger);
      expect(dialog()).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
