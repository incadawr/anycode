// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createDesktopStore } from "../store.js";
import { TabContext } from "../tab-context.js";
import { tabRegistry } from "../tab-registry.js";
import { ApprovalExpiredBanner } from "./ApprovalExpiredBanner.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.spyOn(document, "hasFocus").mockReturnValue(true);
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };

const meta = { name: "Write", description: "write", readOnly: false, destructive: false, riskLevel: "high", sideEffectScope: "filesystem" } as const;
const expired = { requestId: "r1", toolCallId: "call", toolName: "Write", input: { file_path: "/w/notes.txt", content: "hello" }, mode: "build" as const, metadata: meta, expiredAt: Date.UTC(2026, 11, 2, 10, 6), canApproveOnce: true };

const sent: unknown[] = [];
vi.spyOn(tabRegistry, "sendToTab").mockImplementation((_tab, message) => { sent.push(message); });

function setup(state: Record<string, unknown> = {}) {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "s" });
  store.getState().applyHostMessage({ type: "approval_state", unattended: true, pending: null, expired, ...state } as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const mount = () => act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: "tab", store } }, createElement(ApprovalExpiredBanner))));
  return { store, container, root, mount };
}
const buttons = (container: HTMLElement) => [...container.querySelectorAll("button")];
const byText = (container: HTMLElement, text: string) => buttons(container).find((button) => button.textContent === text)!;

afterEach(() => { sent.length = 0; document.body.innerHTML = ""; });

it("names the request that expired and how many were denied after it", async () => {
  const { container, mount, root } = setup({ deniedWhileUnattended: 2 });
  await mount();
  expect(container.textContent).toContain("Write /w/notes.txt was denied");
  expect(container.textContent).toContain("expired unanswered at");
  expect(container.textContent).toContain("2 more requests were denied without asking");
  expect(buttons(container).map((button) => button.textContent)).toEqual(["Review again", "Retry, ask me first", "Resume approvals"]);
  await act(async () => root.unmount());
});

it("shows nothing once approvals are back", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => store.getState().applyHostMessage({ type: "approval_state", unattended: false, pending: null }));
  expect(container.textContent).toBe("");
  await act(async () => root.unmount());
});

it("Resume approvals only resumes, and says that nothing was retried", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Resume approvals").click());
  expect(sent).toEqual([{ type: "approval_recover" }]);
  expect(store.getState().promptQueue).toHaveLength(0);
  expect(store.getState().notice).toMatchObject({ kind: "approvals_resumed", text: expect.stringContaining("Write /w/notes.txt was not retried") });
  await act(async () => root.unmount());
});

const ack = (store: ReturnType<typeof createDesktopStore>, approved: boolean, requestId = "r1") =>
  store.getState().applyHostMessage({ type: "approval_state", unattended: !approved, pending: null, ...(approved ? {} : { expired }), retry: { requestId, approved } } as never);

it("Retry, ask me first resumes and sends the agent back without approving anything", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Retry, ask me first").click());
  expect(sent).toEqual([{ type: "approval_recover" }]);
  const queued = store.getState().promptQueue;
  expect(queued).toHaveLength(1);
  expect(queued[0]!.text).toContain("`Write`");
  expect(queued[0]!.text).not.toContain("notes.txt");
  expect(queued[0]!.text).toContain("the user will be asked again");
  await act(async () => root.unmount());
});

it("a second click while the first is under way queues nothing more", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  const button = byText(container, "Retry, ask me first");
  await act(async () => { button.click(); button.click(); });
  expect(sent).toEqual([{ type: "approval_recover" }]);
  expect(store.getState().promptQueue).toHaveLength(1);
  expect(buttons(container).every((b) => b.disabled)).toBe(true);
  await act(async () => root.unmount());
});

it("says that the retry waits when the prompt queue is paused", async () => {
  const { store, container, mount, root } = setup();
  store.setState({ queuePaused: true } as never);
  await mount();
  await act(async () => byText(container, "Retry, ask me first").click());
  expect(store.getState().notice?.text).toContain("paused");
  await act(async () => root.unmount());
});

it("Review again shows the same request without a countdown or Always allow; Deny closes it and changes nothing", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Review again").click());
  const dialog = document.querySelector<HTMLDialogElement>("dialog.permission-modal")!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("/w/notes.txt");
  expect(dialog.textContent).toContain("Expired request");
  expect(dialog.textContent).not.toContain("Automatically denied in");
  expect(dialog.querySelector(".permission-remember")).toBeNull();
  await act(async () => dialog.querySelector<HTMLButtonElement>(".permission-deny-button")!.click());
  expect(document.querySelector("dialog.permission-modal")).toBeNull();
  expect(sent).toEqual([]);
  expect(store.getState().promptQueue).toHaveLength(0);
  expect(store.getState().unattended).toBe(true);
  await act(async () => root.unmount());
});

it("Review again, Allow: approves that call once and sends the agent back only after the host says it is approved", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Review again").click());
  await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
  expect(sent).toEqual([{ type: "approval_retry", requestId: "r1", prompt: expect.stringContaining("approved that exact call once") }]);
  expect(document.querySelector("dialog.permission-modal")).toBeNull();
  // Nothing is queued until the host answers.
  expect(store.getState().promptQueue).toHaveLength(0);
  await act(async () => ack(store, true));
  const queued = store.getState().promptQueue;
  expect(queued).toHaveLength(1);
  // The host arms the approval by this exact text.
  expect(queued[0]!.text).toBe((sent[0] as { prompt: string }).prompt);
  expect(queued[0]!.text).toContain("approved that exact call once");
  expect(queued[0]!.text).toContain("`Write`");
  await act(async () => root.unmount());
});

it("does not tell the agent it is approved when the host says it was not", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Review again").click());
  await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
  await act(async () => ack(store, false));
  expect(store.getState().promptQueue).toHaveLength(0);
  expect(store.getState().notice?.text).toContain("nothing was approved");
  // The banner is usable again.
  expect(byText(container, "Review again").disabled).toBe(false);
  await act(async () => root.unmount());
});

it("gives the buttons back when the host is slow, and still sends the agent when the approval arrives late", async () => {
  vi.useFakeTimers();
  try {
    const { store, container, mount, root } = setup();
    await mount();
    await act(async () => byText(container, "Review again").click());
    await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(4001); });
    expect(store.getState().promptQueue).toHaveLength(0);
    expect(store.getState().notice?.text).toContain("has not answered yet");
    expect(byText(container, "Review again").disabled).toBe(false);
    await act(async () => ack(store, true));
    expect(store.getState().promptQueue).toHaveLength(1);
    await act(async () => root.unmount());
  } finally { vi.useRealTimers(); }
});

it("a refused retry does not answer the next click with its old answer", async () => {
  const { store, container, mount, root } = setup();
  await mount();
  await act(async () => byText(container, "Review again").click());
  await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
  await act(async () => ack(store, false));
  expect(byText(container, "Review again").disabled).toBe(false);
  await act(async () => byText(container, "Review again").click());
  await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
  // An unrelated store update must not be taken for the answer to the second click.
  await act(async () => store.getState().applyHostMessage({ type: "approval_state", unattended: true, pending: null, expired, deniedWhileUnattended: 1 } as never));
  expect(byText(container, "Review again").disabled).toBe(true);
  await act(async () => ack(store, true));
  expect(store.getState().promptQueue).toHaveLength(1);
  await act(async () => root.unmount());
});

it("closes an open review when the tab changes to another expired request", async () => {
  const first = setup();
  await first.mount();
  await act(async () => byText(first.container, "Review again").click());
  expect(document.querySelector("dialog.permission-modal")).not.toBeNull();
  const second = createDesktopStore();
  second.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "s2" });
  second.getState().applyHostMessage({ type: "approval_state", unattended: true, pending: null, expired: { ...expired, requestId: "r2" } } as never);
  await act(async () => first.root.render(createElement(TabContext.Provider, { value: { tabId: "other-tab", store: second } }, createElement(ApprovalExpiredBanner))));
  expect(document.querySelector("dialog.permission-modal")).toBeNull();
  await act(async () => first.root.unmount());
});

it("offers no one-time approval for a request that always needs a fresh one, and says so", async () => {
  const { container, mount, root } = setup({ expired: { ...expired, canApproveOnce: false } });
  await mount();
  expect(byText(container, "Review again").disabled).toBe(true);
  expect(container.textContent).toContain("Review again is not available for this request");
  await act(async () => root.unmount());
});

it("keeps a plain Resume for a host that does not report the expired request", async () => {
  const { container, mount, root } = setup({ expired: undefined });
  await mount();
  expect(container.textContent).toContain("An unanswered request expired");
  expect(buttons(container).map((button) => button.textContent)).toEqual(["Resume approvals"]);
  await act(async () => root.unmount());
});

it("says 1 more request was denied in the singular", async () => {
  const { container, mount, root } = setup({ deniedWhileUnattended: 1 });
  await mount();
  expect(container.textContent).toContain("1 more request was denied without asking");
  await act(async () => root.unmount());
});

it("a late approval does not queue a retry once the user chose something else", async () => {
  vi.useFakeTimers();
  try {
    const { store, container, mount, root } = setup();
    await mount();
    await act(async () => byText(container, "Review again").click());
    await act(async () => document.querySelector<HTMLButtonElement>(".permission-allow-button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(4001); });
    await act(async () => byText(container, "Resume approvals").click());
    await act(async () => ack(store, true));
    expect(store.getState().promptQueue).toHaveLength(0);
    await act(async () => root.unmount());
  } finally { vi.useRealTimers(); }
});

it("a child pane keeps the old single button, with no retry options", async () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/w", mode: "build", model: "m", sessionId: "child" });
  store.getState().applyHostMessage({ type: "approval_state", unattended: true, pending: null, expired } as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: "child-tab", store } }, createElement(ApprovalExpiredBanner, { legacy: true }))));
  expect(container.textContent).toContain("An unanswered request expired. New approval requests are being denied automatically.");
  expect(buttons(container).map((button) => button.textContent)).toEqual(["Ask me again"]);
  await act(async () => buttons(container)[0]!.click());
  expect(sent).toEqual([{ type: "approval_recover" }]);
  expect(store.getState().promptQueue).toHaveLength(0);
  await act(async () => root.unmount());
});
