/**
 * Mounted behavior of the kit-Modal BinaryTrustDialog: Cancel armed, Esc as
 * decline, no backdrop close, the stale-consent copy, long path/reason text,
 * focus return, and the automation contract the facade reads (dialog class
 * token + dialog data attributes + consent button classes).
 */
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { BinaryTrustDialog } from "./BinaryTrustDialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = Parameters<typeof BinaryTrustDialog>[0];

const LONG_PATH = "/very/long/absolute/path/to/a/user/bin/directory/with/spaces and-punctuation/codex";
const REASON = "The binary's directory is world-writable (mode 0777)";

async function mount(initial: Partial<Props> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let props: Props = {
    open: true,
    binaryPath: LONG_PATH,
    reason: REASON,
    staleConsent: false,
    onAccept: () => {},
    onDecline: () => {},
    ...initial,
  };
  const render = (next: Props) => act(async () => root.render(createElement(BinaryTrustDialog, next)));
  await render(props);
  return {
    container,
    dialog: () => container.querySelector<HTMLDialogElement>("dialog"),
    facts: () => container.querySelector<HTMLElement>("dialog[data-binary-trust-dialog][open]"),
    decline: () => container.querySelector<HTMLButtonElement>(".consent-decline-button"),
    accept: () => container.querySelector<HTMLButtonElement>(".consent-accept-button"),
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("BinaryTrustDialog (mounted)", () => {
  it("renders the full path and reason with Cancel focused, and keeps the automation contract", async () => {
    const view = await mount();
    try {
      const dialog = view.dialog();
      expect(dialog).not.toBeNull();
      // Facade lookup: the Modal's own <dialog> carries the disambiguating class.
      expect(dialog!.matches("dialog.binary-trust-dialog")).toBe(true);
      expect(dialog!.className).toContain("consent-dialog");
      expect(dialog!.textContent).toContain("Trust this binary?");
      expect(dialog!.textContent).toContain(`AnyCode refused to run ${LONG_PATH}: ${REASON}`);
      expect(dialog!.textContent).toContain("Anyone who can write to that location");

      const facts = view.facts();
      expect(facts).toBe(dialog);
      expect(facts!.getAttribute("data-trust-binary-path")).toBe(LONG_PATH);
      expect(facts!.getAttribute("data-trust-reason")).toBe(REASON);
      expect(facts!.getAttribute("data-trust-stale-consent")).toBe("false");

      expect(document.activeElement).toBe(view.decline());
      expect(view.decline()!.textContent).toBe("Cancel");
      expect(view.accept()!.textContent).toBe("Trust this binary");
      expect(view.accept()).not.toBe(document.activeElement);
    } finally {
      await view.unmount();
    }
  });

  it("adds the drift warning only for a stale consent", async () => {
    const first = await mount({ staleConsent: false });
    try {
      expect(first.dialog()!.textContent).not.toContain("has changed since that grant");
    } finally {
      await first.unmount();
    }
    const stale = await mount({ staleConsent: true });
    try {
      expect(stale.dialog()!.textContent).toContain("has changed since that grant");
      expect(stale.facts()!.getAttribute("data-trust-stale-consent")).toBe("true");
    } finally {
      await stale.unmount();
    }
  });

  it("reports accept and decline from their own buttons", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const acceptView = await mount({ onAccept, onDecline });
    try {
      await act(async () => acceptView.accept()!.click());
      expect(onAccept).toHaveBeenCalledOnce();
      expect(onDecline).not.toHaveBeenCalled();
    } finally {
      await acceptView.unmount();
    }
    onAccept.mockClear();
    onDecline.mockClear();
    const declineView = await mount({ onAccept, onDecline });
    try {
      await act(async () => declineView.decline()!.click());
      expect(onDecline).toHaveBeenCalledOnce();
      expect(onAccept).not.toHaveBeenCalled();
    } finally {
      await declineView.unmount();
    }
  });

  it("treats Esc and the header close as decline, never a backdrop click", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const view = await mount({ onAccept, onDecline });
    try {
      view.dialog()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(onDecline).not.toHaveBeenCalled();

      await act(async () => view.dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
      expect(onDecline).toHaveBeenCalledOnce();
      expect(onAccept).not.toHaveBeenCalled();

      const close = view.container.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
      expect(close).not.toBeNull();
      await act(async () => close!.click());
      expect(onDecline).toHaveBeenCalledTimes(2);
      expect(onAccept).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("returns focus to the opener when it closes", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "review binary";
    document.body.append(trigger);
    trigger.focus();
    const view = await mount();
    try {
      expect(document.activeElement).toBe(view.decline());
      await view.unmount();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });
});
