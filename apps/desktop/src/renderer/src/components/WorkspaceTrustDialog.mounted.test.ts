/**
 * Mounted behavior of the kit-Modal WorkspaceTrustDialog: Don't trust armed,
 * Esc dismisses without a decision, no backdrop close, each button sends
 * exactly `{ tabId, decision }`, long command lines stay visible, and focus
 * returns to the opener.
 */
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceTrustDialog } from "./WorkspaceTrustDialog.js";
import type { WorkspaceTrustRequest } from "../store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The dialog under test takes everything through props; only the sibling
// `WorkspaceTrustPrompt` wrapper needs the tab store, and stubbing it keeps
// this test from pulling the whole app graph (xterm/store) into jsdom.
vi.mock("../tab-context.js", () => ({
  useTabStore: () => null,
  useTabStoreApi: () => ({ setState: () => {} }),
}));

type Props = Parameters<typeof WorkspaceTrustDialog>[0];

const REQUEST: WorkspaceTrustRequest = {
  state: "unknown",
  workspace: "/very/long/absolute/project/folder/with/a/deep/nested/layout",
  items: [
    {
      kind: "mcp",
      name: "lint",
      commandLine: "node /very/long/absolute/project/folder/with/a/deep/nested/layout/scripts/lint.js --strict --all",
      source: "/proj/.anycode/config.json",
      envKeys: ["TOKEN", "REGION"],
    },
    { kind: "hook", name: "PreToolUse", commandLine: "echo guard", source: "/proj/.anycode/config.json", envKeys: [] },
  ],
};

async function mount(initial: Partial<Props> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let props: Props = { tabId: "tab-7", request: REQUEST, onDone: () => {}, ...initial };
  const render = (next: Props) => act(async () => root.render(createElement(WorkspaceTrustDialog, next)));
  await render(props);
  return {
    container,
    dialog: () => container.querySelector<HTMLDialogElement>("dialog"),
    button: (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".ak-modal__foot button")].find((b) => b.textContent === label),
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

function installBridge() {
  const decide = vi.fn(async () => ({ ok: true }));
  const previous = (window as unknown as { anycode?: unknown }).anycode;
  (window as unknown as { anycode: unknown }).anycode = { workspaceTrust: { decide } };
  return {
    decide,
    restore() {
      (window as unknown as { anycode?: unknown }).anycode = previous;
    },
  };
}

describe("WorkspaceTrustDialog (mounted)", () => {
  it("renders nothing for a null request", async () => {
    const view = await mount({ request: null });
    try {
      expect(view.dialog()).toBeNull();
      expect(view.container.textContent).toBe("");
    } finally {
      await view.unmount();
    }
  });

  it("lists every declaration with its full command line and arms Don't trust", async () => {
    const view = await mount();
    try {
      const dialog = view.dialog();
      expect(dialog).not.toBeNull();
      expect(dialog!.className).toContain("workspace-trust-dialog");
      expect(dialog!.textContent).toContain("Trust this project's configuration?");
      expect(dialog!.textContent).toContain(REQUEST.workspace);
      expect(dialog!.textContent).toContain(REQUEST.items[0]!.commandLine);
      expect(dialog!.textContent).toContain("(env: TOKEN, REGION)");
      expect([...view.container.querySelectorAll(".ak-modal__foot button")].map((b) => b.textContent)).toEqual([
        "Don't trust",
        "Trust once",
        "Trust",
      ]);
      expect(document.activeElement).toBe(view.button("Don't trust"));
      expect(view.button("Trust")).not.toBe(document.activeElement);

      const marker = view.container.querySelector("dialog[data-workspace-trust-dialog][open]");
      expect(marker?.getAttribute("data-trust-state")).toBe("unknown");
    } finally {
      await view.unmount();
    }
  });

  it("sends exactly the tab and the chosen decision, then reports done", async () => {
    const bridge = installBridge();
    try {
      for (const [label, decision] of [
        ["Don't trust", "deny"],
        ["Trust once", "once"],
        ["Trust", "trust"],
      ] as const) {
        const onDone = vi.fn();
        const view = await mount({ onDone });
        try {
          await act(async () => view.button(label)!.click());
          expect(bridge.decide).toHaveBeenLastCalledWith({ tabId: "tab-7", decision });
          expect(onDone).toHaveBeenCalledOnce();
        } finally {
          await view.unmount();
        }
      }
      expect(bridge.decide).toHaveBeenCalledTimes(3);
    } finally {
      bridge.restore();
    }
  });

  it("Esc dismisses without a decision, and a backdrop click does nothing", async () => {
    const bridge = installBridge();
    const onDone = vi.fn();
    const view = await mount({ onDone });
    try {
      view.dialog()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(onDone).not.toHaveBeenCalled();

      await act(async () => view.dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
      expect(onDone).toHaveBeenCalledOnce();
      expect(bridge.decide).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      bridge.restore();
    }
  });

  it("returns focus to the opener once the question is cleared", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open trust";
    document.body.append(trigger);
    trigger.focus();
    const view = await mount();
    try {
      expect(document.activeElement).toBe(view.button("Don't trust"));
      await view.update({ request: null });
      expect(view.dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      await view.unmount();
      trigger.remove();
    }
  });
});
