/**
 * Mounted behavior of the kit-Modal ConsentDialog: the fail-closed answer
 * (Cancel armed), Esc/close as decline, no backdrop close, the busy guard
 * (no answer may change while the retry is in flight), and focus return.
 */
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ConsentDialog } from "./ConsentDialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = Parameters<typeof ConsentDialog>[0];

async function mount(initial: Partial<Props> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let props: Props = { open: true, onAccept: () => {}, onDecline: () => {}, ...initial };
  const render = (next: Props) => act(async () => root.render(createElement(ConsentDialog, next)));
  await render(props);
  return {
    container,
    dialog: () => container.querySelector<HTMLDialogElement>("dialog"),
    decline: () => container.querySelector<HTMLButtonElement>(".consent-decline-button"),
    accept: () => container.querySelector<HTMLButtonElement>(".consent-accept-button"),
    async update(next: Partial<Props>) {
      props = { ...props, ...next };
      await render(props);
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("ConsentDialog (mounted)", () => {
  it("renders nothing while closed", async () => {
    const view = await mount({ open: false });
    try {
      expect(view.dialog()).toBeNull();
      expect(view.container.textContent).toBe("");
    } finally {
      await view.unmount();
    }
  });

  it("opens as the kit modal with Cancel focused, the full warning and both actions", async () => {
    const view = await mount();
    try {
      const dialog = view.dialog();
      expect(dialog).not.toBeNull();
      expect(dialog!.className).toContain("ak-modal--md");
      expect(dialog!.className).toContain("consent-dialog");
      expect(dialog!.getAttribute("aria-labelledby")).toBeTruthy();
      expect(dialog!.textContent).toContain("Store your API key without a keychain?");
      expect(dialog!.textContent).toContain("~/.anycode/secrets.json");
      expect(dialog!.textContent).toContain("ANYCODE_API_KEY");
      expect(document.activeElement).toBe(view.decline());
      expect(view.decline()!.textContent).toBe("Cancel");
      expect(view.accept()!.textContent).toBe("Store anyway");
      expect(view.accept()).not.toBe(document.activeElement);
    } finally {
      await view.unmount();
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

  it("treats Esc and the header close as decline, and never closes on a backdrop click", async () => {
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

  it("cannot change the answer while busy: disabled actions and ignored Esc/close", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const view = await mount({ busy: true, onAccept, onDecline });
    try {
      expect(view.decline()!.disabled).toBe(true);
      expect(view.accept()!.disabled).toBe(true);
      expect(view.accept()!.textContent).toBe("Saving…");

      await act(async () => view.dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
      const close = view.container.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
      await act(async () => close!.click());
      await act(async () => view.decline()!.click());
      await act(async () => view.accept()!.click());
      expect(onDecline).not.toHaveBeenCalled();
      expect(onAccept).not.toHaveBeenCalled();
      expect(view.container.querySelector("dialog")).not.toBeNull();

      // The retry has landed: the same controls answer again.
      await view.update({ busy: false });
      expect(view.accept()!.disabled).toBe(false);
      expect(view.accept()!.textContent).toBe("Store anyway");
      await act(async () => view.dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
      expect(onDecline).toHaveBeenCalledOnce();
    } finally {
      await view.unmount();
    }
  });

  it("returns focus to the opener when it closes", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open consent";
    document.body.append(trigger);
    trigger.focus();
    const view = await mount();
    try {
      expect(document.activeElement).toBe(view.decline());
      await view.update({ open: false });
      expect(view.dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      await view.unmount();
      trigger.remove();
    }
  });
});
