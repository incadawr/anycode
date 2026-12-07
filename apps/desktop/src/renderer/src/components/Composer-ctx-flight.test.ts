// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";
import { TabContext } from "../tab-context.js";
import { createDesktopStore } from "../store.js";
import { tabRegistry } from "../tab-registry.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The "Перелёт" through the REAL composer: the footer row promotes the dialog
 * to the two-column level and the ghost is what carries the row there. This is
 * the wiring the unit tests of `CtxPopover` alone cannot see — the flight only
 * starts when the level machine has the popover element (`popoverRef`), and a
 * missing ref made every level change snap with no animation at all.
 */
describe("ctx popover level 2 ↔ 3 through the composer", () => {
  it("flies the footer row into the usage column and leaves the dialog open on a collapse", async () => {
    vi.useFakeTimers();
    Object.defineProperty(window, "anycode", { configurable: true, value: { listSessions: async () => [] } });
    vi.spyOn(tabRegistry, "sendToTab").mockImplementation(() => {});
    const store = createDesktopStore();
    const step = { turnId: "t", step: 1, createdAt: 1, finishReason: "stop", transportRetries: 0, inputTokens: 6_700, cachedInputTokens: 6_400, outputTokens: 120, costUsd: 0.0021 };
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "s", contextUsage: { estimatedTokens: 25, budgetTokens: 100, source: "provider" } });
    store.getState().applyHostMessage({ type: "usage_audit", steps: [step], totals: { input: 6_700, output: 120, total: 6_820, stepsReported: 1, stepsWithCache: 1, costUsd: 0.0021 } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: "tab", store } }, createElement(Composer))));
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Context window usage"]')!;
      const popover = () => container.querySelector<HTMLElement>(".ctx-popover");
      const ghost = () => container.querySelector<HTMLElement>(".ctx-flight-ghost");
      const footer = () => container.querySelector<HTMLElement>('[data-ctx-usage="footer"]');
      const header = () => container.querySelector<HTMLElement>('[data-ctx-usage="header"]');

      // The dialog opens at level 2 with the collapsed "Session usage" row.
      act(() => trigger.click());
      expect(footer()).not.toBeNull();
      expect(header()).toBeNull();

      // Expand: the flight starts on the committed DOM, ghost in the air and
      // the real header hidden until it lands.
      act(() => footer()!.click());
      expect(popover()!.dataset.flight).toBe("expand");
      expect(ghost()!.dataset.run).toBe("1");
      expect(header()).not.toBeNull();
      expect(header()!.style.visibility).toBe("hidden");

      // After the swap the ghost is gone, the header is the real one, and the
      // popover stays at level 3 (no timer left to close it).
      act(() => vi.advanceTimersByTime(400));
      expect(ghost()!.dataset.run).toBe("0");
      expect(header()!.style.visibility).toBe("");
      expect(popover()!.dataset.flight).toBe("expand");

      // Collapse: level 2 again, and the pointer leaving the shrinking box must
      // NOT close it — levels 2/3 only close on an outside press, Escape or a
      // second click on the indicator.
      act(() => header()!.click());
      expect(popover()!.hasAttribute("data-wide")).toBe(false);
      expect(footer()).not.toBeNull();
      act(() => {
        container.querySelector(".ctx-popover-root")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        vi.advanceTimersByTime(400);
      });
      expect(popover()).not.toBeNull();
      expect(footer()).not.toBeNull();

      // A press outside is what closes it.
      act(() => {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(popover()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("dismisses on Escape from outside the trigger — level 3, after 3→2, and mid-flight", async () => {
    vi.useFakeTimers();
    Object.defineProperty(window, "anycode", { configurable: true, value: { listSessions: async () => [] } });
    vi.spyOn(tabRegistry, "sendToTab").mockImplementation(() => {});
    const store = createDesktopStore();
    const step = { turnId: "t", step: 1, createdAt: 1, finishReason: "stop", transportRetries: 0, inputTokens: 6_700, cachedInputTokens: 6_400, outputTokens: 120, costUsd: 0.0021 };
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "s", contextUsage: { estimatedTokens: 25, budgetTokens: 100, source: "provider" } });
    store.getState().applyHostMessage({ type: "usage_audit", steps: [step], totals: { input: 6_700, output: 120, total: 6_820, stepsReported: 1, stepsWithCache: 1, costUsd: 0.0021 } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: "tab", store } }, createElement(Composer))));
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Context window usage"]')!;
      const popover = () => container.querySelector<HTMLElement>(".ctx-popover");
      const ghost = () => container.querySelector<HTMLElement>(".ctx-flight-ghost");
      const footer = () => container.querySelector<HTMLElement>('[data-ctx-usage="footer"]');
      const header = () => container.querySelector<HTMLElement>('[data-ctx-usage="header"]');
      // The live case the document handler has to survive: clicking the row
      // unmounts it, leaving the focus on `<body>`, outside the root.
      const focusOutside = () => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        (document.activeElement as HTMLElement | null)?.blur?.();
        expect(document.activeElement).not.toBe(trigger);
      };
      const escape = () => act(() => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

      // Level 3: Escape closes the dialog AND keeps it closed — the focus the
      // handler returns to the trigger must not reopen it through `handleFocus`.
      act(() => trigger.click());
      act(() => footer()!.click());
      act(() => vi.advanceTimersByTime(900));
      expect(header()).not.toBeNull();
      focusOutside();
      escape();
      expect(popover()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      act(() => vi.advanceTimersByTime(2000));
      expect(popover()).toBeNull();

      // Same after a collapse (3 → 2) that left the dialog open.
      act(() => trigger.click());
      act(() => footer()!.click());
      act(() => vi.advanceTimersByTime(900));
      act(() => header()!.click());
      act(() => vi.advanceTimersByTime(900));
      expect(popover()).not.toBeNull();
      expect(footer()).not.toBeNull();
      focusOutside();
      escape();
      expect(popover()).toBeNull();
      act(() => vi.advanceTimersByTime(2000));
      expect(popover()).toBeNull();

      // Mid-flight: the timers that would ground the ghost are cancelled with
      // the flight, so nothing may be left hanging over the dialog.
      act(() => trigger.click());
      act(() => footer()!.click());
      expect(popover()!.dataset.flight).toBe("expand");
      expect(ghost()!.dataset.run).toBe("1");
      focusOutside();
      escape();
      expect(popover()).toBeNull();
      expect(ghost()).toBeNull();
      act(() => vi.advanceTimersByTime(2000));
      expect(popover()).toBeNull();
      expect(ghost()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
