/**
 * Tests for the presentational ConfirmDialog, now a kit `Modal` (`sm`) with
 * `Button` actions. Two layers:
 *  - static markup via `react-dom/server` (structure, a11y wiring, copy);
 *  - a jsdom mount that drives the real semantics the callers rely on:
 *    Cancel armed first, click/Esc/backdrop report Cancel, Confirm alone
 *    reports Confirm, a fresh request re-arms Cancel, focus returns to the
 *    opener, and nothing is reported for a null request.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmDialog, isBackdropClick, runDialogCancel, type ConfirmDialogRequest } from "./ConfirmDialog.js";

vi.mock("../preview/overlay-flag.js", () => ({
  useOverlayFlag: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request: ConfirmDialogRequest = {
  title: "Delete task",
  body: "Delete “Fix login” permanently? This cannot be undone.",
  confirmLabel: "Delete",
};

function renderDialog(props: Partial<Parameters<typeof ConfirmDialog>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(ConfirmDialog, {
      request,
      onConfirm: () => {},
      onCancel: () => {},
      ...props,
    }),
  );
}

describe("ConfirmDialog (static markup)", () => {
  it("renders nothing for a null request", () => {
    expect(renderDialog({ request: null })).toBe("");
  });

  it("renders the kit modal with the title, body, accessible name and both actions", () => {
    const html = renderDialog();
    expect(html).toContain("ak-modal ak-modal--sm");
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("aria-labelledby=");
    expect(html).toContain(">Delete task</h2>");
    expect(html).toContain("Delete “Fix login” permanently? This cannot be undone.");
    expect(html).toContain("ak-btn--danger");
    expect(html).toContain(">Cancel<");
    expect(html).toContain(">Delete<");
    // The legacy hand-rolled dialog markup is gone.
    expect(html).not.toContain("git-confirm-dialog");
    expect(html).not.toContain("git-confirm-actions");
  });

  // GitHub #33: "Wait" names declining better than "Cancel" when the action is
  // only postponed — the optional label must not change any other caller.
  it("lets the request name the declining button, defaulting to Cancel", () => {
    expect(renderDialog({ request: { ...request, cancelLabel: "Wait" } })).toContain(">Wait<");
    expect(renderDialog()).not.toContain(">Wait<");
  });
});

describe("runDialogCancel", () => {
  it("prevents default and reports cancel exactly once", () => {
    const preventDefault = vi.fn();
    const onCancel = vi.fn();
    runDialogCancel({ preventDefault }, onCancel);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("isBackdropClick", () => {
  it("is true only when the target is the dialog itself", () => {
    const dialog = { id: "dialog" };
    expect(isBackdropClick(dialog, dialog)).toBe(true);
    expect(isBackdropClick(dialog, { id: "child" })).toBe(false);
    expect(isBackdropClick(null, null)).toBe(false);
    expect(isBackdropClick(null, dialog)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Mounted wiring: the real Modal/Button event paths.

interface Mounted {
  container: HTMLDivElement;
  dialog: HTMLDialogElement;
  cancel: HTMLButtonElement;
  confirm: HTMLButtonElement;
  rerender(next: Partial<Parameters<typeof ConfirmDialog>[0]>): Promise<void>;
  unmount(): Promise<void>;
}

async function mount(initial: Partial<Parameters<typeof ConfirmDialog>[0]> = {}): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let props: Parameters<typeof ConfirmDialog>[0] = {
    request,
    onConfirm: () => {},
    onCancel: () => {},
    ...initial,
  };
  const render = (next: typeof props) => act(async () => root.render(createElement(ConfirmDialog, next)));
  await render(props);
  const dialog = container.querySelector("dialog");
  const cancel = container.querySelector<HTMLButtonElement>(".ak-modal__foot button");
  const confirm = [...container.querySelectorAll<HTMLButtonElement>(".ak-modal__foot button")].at(-1);
  if (!dialog || !cancel || !confirm) {
    throw new Error("confirm dialog did not render its kit modal actions");
  }
  return {
    container,
    dialog,
    cancel,
    confirm,
    async rerender(next) {
      props = { ...props, ...next };
      await render(props);
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("ConfirmDialog behavior (mounted)", () => {
  it("arms Cancel first and never the destructive action", async () => {
    const onConfirm = vi.fn();
    const view = await mount({ onConfirm });
    try {
      expect(document.activeElement).toBe(view.cancel);
      expect(view.cancel.textContent).toBe("Cancel");
      expect(view.confirm.textContent).toBe("Delete");
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("reports Confirm once from the danger button and never Cancel", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = await mount({ onConfirm, onCancel });
    try {
      await act(async () => view.confirm.click());
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("reports Cancel once from the declining button and Esc, and never Confirm", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = await mount({ onConfirm, onCancel });
    try {
      await act(async () => view.cancel.click());
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();

      await act(async () => view.dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
      expect(onCancel).toHaveBeenCalledTimes(2);
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("treats a backdrop click as Cancel but ignores clicks that bubbled from the body", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = await mount({ onConfirm, onCancel });
    try {
      const body = view.container.querySelector(".ak-modal__body");
      expect(body).not.toBeNull();
      body!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(onCancel).not.toHaveBeenCalled();

      view.dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("re-arms Cancel and shows fresh copy when the request changes", async () => {
    const onCancel = vi.fn();
    const view = await mount({ onCancel });
    try {
      view.confirm.focus();
      expect(document.activeElement).toBe(view.confirm);

      await view.rerender({
        request: {
          title: "Close tab",
          body: "A turn is still running.",
          confirmLabel: "Close anyway",
          cancelLabel: "Wait",
        },
      });

      expect(document.activeElement).toBe(view.cancel);
      expect(view.cancel.textContent).toBe("Wait");
      expect(view.confirm.textContent).toBe("Close anyway");
      expect(view.container.textContent).toContain("A turn is still running.");
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("returns focus to the opener once the request is cleared", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open";
    document.body.append(trigger);
    trigger.focus();
    const view = await mount();
    try {
      expect(document.activeElement).toBe(view.cancel);
      await view.rerender({ request: null });
      expect(view.container.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      await view.unmount();
      trigger.remove();
    }
  });
});
