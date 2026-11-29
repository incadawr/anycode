// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabContext } from "../tab-context.js";
import { createDesktopStore, type TranscriptBlock } from "../store.js";
import { RunningDeckHost, resetFoldedDecks } from "./RunningDeckHost.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let roots: Root[] = [];
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  frames = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});
afterEach(() => { resetFoldedDecks(); roots.forEach(r => act(() => r.unmount())); roots = []; document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const flush = () => { const run = frames; frames = []; act(() => run.forEach(cb => cb(0))); };
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
const task = (id: string) => ({ type: "claude_background_task" as const, taskId: id, toolCallId: id, kind: "bash" as const, description: `job ${id}`, startedAt: 1000, status: "running" as const });

function setup(ids: string[], cardLeft: number, extraCardBottom?: number) {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(250);
  let list!: HTMLElement;
  const anchor = document.createElement("div");
  anchor.setAttribute("data-block-id", "x");
  anchor.getClientRects = () => [{}] as unknown as DOMRectList;
  const st = { bottom: 300 };
  anchor.getBoundingClientRect = () => rect(0, st.bottom - 10, 10, 10);
  const extraAnchor = document.createElement("div");
  extraAnchor.setAttribute("data-block-id", "y");
  extraAnchor.getClientRects = anchor.getClientRects;
  extraAnchor.getBoundingClientRect = () => rect(0, extraCardBottom! - 10, 10, 10);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === list) return rect(0, 0, 340, 250);
    if (this.classList.contains("todo-panel-card")) return rect(cardLeft, 12, 200, 88);
    if (this.classList.contains("running-deck-wrap")) return rect(16, 12, 280, 0);
    if (this.classList.contains("ak-runningstack__chip-only") || this.classList.contains("ak-runningstack__chip")) return rect(16, 12, (this.textContent ?? "").length * 10, 24);
    return rect(0, 0, 0, 0);
  });
  const store = createDesktopStore();
  const calls = extraCardBottom === undefined ? ["x"] : ["x", "y"];
  store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: ids.map(task), claudeTaskByToolCall: Object.fromEntries(calls.map(id => [id, task(id)])) } as never);
  const blocks = calls.map(id => ({ kind: "tool_call", id, toolCallId: id, toolName: "Bash", input: { command: "ls" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null })) as unknown as TranscriptBlock[];
  const listRef = { current: null as HTMLElement | null };
  const el: ReactElement = createElement(TabContext.Provider, { value: { tabId: "A", store } },
    createElement("div", { ref: (n: HTMLElement | null) => { listRef.current = n; if (n) { list = n; n.append(anchor); if (extraCardBottom !== undefined) n.append(extraAnchor); } } },
      createElement("div", { className: "todo-panel" }, createElement("div", { className: "todo-panel-card" })),
      createElement(RunningDeckHost, { listRef, blocks, onJumpToBlock: () => undefined })));
  const c = document.createElement("div"); document.body.append(c);
  const root = createRoot(c); roots.push(root); act(() => root.render(el));
  return { store, st, list: () => list };
}

const mk = () => { const s = createDesktopStore(); s.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [task("a")] } as never); return s; };

describe("RunningDeckHost chip placement", () => {
  it("updates the chip count when its own move puts another card above it, without a second scroll", () => {
    const h = setup([...Array.from({ length: 9 }, (_, i) => `a${i}`), "x", "y"], 106, 100);
    const chip = () => document.querySelector(".ak-runningstack__chip-only")?.textContent;
    flush(); flush();
    expect(chip()).toBe("9 running");
    h.st.bottom = 40;
    act(() => { h.list().dispatchEvent(new Event("scroll")); });
    // The first frame lowers the chip. The second must read anchors against its new bottom.
    flush();
    expect(chip()).toBe("10 running");
    expect(frames).toHaveLength(1);
    flush();
    expect(chip()).toBe("11 running");
    expect(frames).toHaveLength(0);
  });

  it("re-places the chip when its count grows without the row count changing (a card scrolls out of view)", () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "x"];
    const h = setup(ids, 106);
    flush(); flush();
    const chip = () => document.querySelector(".ak-runningstack__chip-only")?.textContent;
    const wrap = document.querySelector<HTMLElement>(".running-deck-wrap")!;
    h.st.bottom = 40;
    act(() => { h.list().dispatchEvent(new Event("scroll")); });
    flush();
    expect(chip()).toBe("10 running");
    expect(wrap.style.getPropertyValue("--deck-top")).toBe("108px");
  });

  it("measures the chip once it first renders, when the list mounted in the same commit", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(250);
    let list!: HTMLElement;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 0, 340, 250);
      if (this.classList.contains("todo-panel-card")) return rect(40, 12, 256, 88);
      if (this.classList.contains("running-deck-wrap")) return rect(16, 12, 280, 0);
      if (this.classList.contains("ak-runningstack__chip-only") || this.classList.contains("ak-runningstack__chip")) return rect(16, 12, (this.textContent ?? "").length * 10, 24);
      return rect(0, 0, 0, 0);
    });
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [task("a")] } as never);
    const listRef = { current: null as HTMLElement | null };
    const el: ReactElement = createElement(TabContext.Provider, { value: { tabId: "A", store } },
      createElement("div", { ref: (n: HTMLElement | null) => { listRef.current = n; if (n) list = n; } },
        createElement("div", { className: "todo-panel" }, createElement("div", { className: "todo-panel-card" })),
        createElement(RunningDeckHost, { listRef, blocks: [] as TranscriptBlock[], onJumpToBlock: () => undefined })));
    const c = document.createElement("div"); document.body.append(c);
    const root = createRoot(c); roots.push(root); act(() => root.render(el));
    flush();
    expect(document.querySelector(".ak-runningstack__chip-only")).not.toBeNull();
    const wrap = document.querySelector<HTMLElement>(".running-deck-wrap")!;
    expect(wrap.style.getPropertyValue("--deck-top")).toBe("108px");
  });
});

describe("RunningDeckHost folded flag", () => {
  it("keys the folded flag to the tab store, so a new store under a reused tab id starts open", () => {
    const list = document.createElement("div"); document.body.append(list);
    const host = (store: ReturnType<typeof mk>) => createElement(TabContext.Provider, { value: { tabId: "T", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [] as TranscriptBlock[], onJumpToBlock: () => undefined }));
    const c = document.createElement("div"); list.append(c);
    const root = createRoot(c); roots.push(root);
    act(() => root.render(host(mk())));
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    act(() => root.unmount()); roots = [];
    const c2 = document.createElement("div"); list.append(c2);
    const root2 = createRoot(c2); roots.push(root2);
    act(() => root2.render(host(mk())));
    expect(document.querySelector(".ak-runningstack__chip")).toBeNull();
  });

  it("starts open for a new run reusing a task ID while the tab was away, and stays folded for the same run", () => {
    const list = document.createElement("div"); document.body.append(list);
    const store = mk();
    const host = () => createElement(TabContext.Provider, { value: { tabId: "T", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [] as TranscriptBlock[], onJumpToBlock: () => undefined }));
    const mountHost = () => {
      const c = document.createElement("div"); list.append(c);
      const root = createRoot(c); roots.push(root);
      act(() => root.render(host()));
      return root;
    };
    let root = mountHost();
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    act(() => root.unmount()); roots = [];
    root = mountHost();
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    act(() => root.unmount()); roots = [];
    act(() => store.setState({ claudeBackgroundTasks: store.getState().claudeBackgroundTasks.map(item => ({ ...item, toolCallId: "new-call", description: "new run" })) }));
    mountHost();
    expect(document.querySelector(".ak-runningstack__chip")).toBeNull();
    expect(document.querySelectorAll(".ak-runningstack__row")).toHaveLength(1);
  });
});
