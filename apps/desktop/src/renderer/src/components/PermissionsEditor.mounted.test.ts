// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SettingsMutationResult, SettingsSnapshot } from "../../../shared/settings.js";
import { createSettingsStore } from "../settings-store.js";
import { BrowserAccessDefaultSection } from "./BrowserAccessDefaultSection.js";
import { PermissionsEditor } from "./PermissionsEditor.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

function render(enabled: boolean, readOnly = false, configured = true) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = createSettingsStore();
  const classifier = { enabled, kind: "command", command: "/opt/classify", timeoutMs: 2000 };
  const permissions = { alwaysAllow: [], classifier: configured ? classifier : undefined };
  const snapshot = { settings: { permissions }, readOnly } as unknown as SettingsSnapshot;
  const setPatch = vi.fn(async (): Promise<SettingsMutationResult> => ({ ok: true, snapshot }));
  store.setState({ snapshot, setPatch });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanups.push(() => { act(() => root.unmount()); container.remove(); });
  act(() => root.render(h("div", null, h(PermissionsEditor, { store }), h(BrowserAccessDefaultSection, { store }))));
  const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
  expect(switches).toHaveLength(2);
  return { store, container, switches, control: switches[0]!, setPatch, classifier };
}

it("shares labelled, described switch rows and asks for Save before activating", async () => {
  const { switches, control, container, setPatch } = render(false);
  for (const button of switches) {
    expect(button.closest(".ak-switch__field")).not.toBeNull();
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
  }
  const label = document.getElementById(control.getAttribute("aria-labelledby")!)!;
  expect(label.textContent).toBe("Let a classifier approve commands");
  await act(async () => label.click());
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(setPatch).not.toHaveBeenCalled();
  await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Save & enable")!.click());
  expect(setPatch).toHaveBeenCalledWith({ permissions: { alwaysAllow: [], classifier: { enabled: true, kind: "command", command: "/opt/classify" } } });
});

it("persists disabling an active classifier without deleting its configuration", async () => {
  const { control, setPatch, classifier } = render(true);
  await act(async () => control.click());
  expect(setPatch).toHaveBeenCalledWith({ permissions: { alwaysAllow: [], classifier: { ...classifier, enabled: false } } });
  expect(control.getAttribute("aria-checked")).toBe("false");
});

it("leaves both switches disabled for read-only settings", () => {
  expect(render(true, true).switches.every(button => button.disabled)).toBe(true);
});

it("keeps the active classifier visible when the settings write fails", async () => {
  const { control, setPatch, container } = render(true);
  setPatch.mockResolvedValue({ ok: false, reason: "read_only" });
  await act(async () => control.click());
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.disabled).toBe(false);
  await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Remove")!.click());
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(container.querySelector("input[aria-label='Classifier command']")).not.toBeNull();
});

it("reports a rejected settings request without hiding the active classifier", async () => {
  const { control, setPatch, store } = render(true);
  setPatch.mockRejectedValueOnce(new Error("bridge unavailable"));
  await act(async () => control.click());
  expect(store.getState().notice).toContain("Could not save classifier settings");
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.disabled).toBe(false);
});

it("only offers removal for a saved classifier and keeps new command activation explicit", async () => {
  const { control, container, setPatch } = render(false, false, false);
  await act(async () => control.click());
  const actions = [...container.querySelectorAll("button")];
  expect(actions.some(b => b.textContent === "Remove")).toBe(false);
  const enable = actions.find(b => b.textContent === "Save & enable")!;
  expect(enable.disabled).toBe(true);
  const kind = container.querySelector<HTMLSelectElement>('[aria-label="Classifier kind"]')!;
  await act(async () => {
    kind.value = "model";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(enable.disabled).toBe(false);
  expect(setPatch).not.toHaveBeenCalled();
  await act(async () => enable.click());
  expect(setPatch).toHaveBeenCalledWith({ permissions: { alwaysAllow: [], classifier: { enabled: true, kind: "model" } } });
});
