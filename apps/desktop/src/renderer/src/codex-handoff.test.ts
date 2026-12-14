import { describe, expect, it, vi } from "vitest";
import { createDesktopStore, type DesktopState } from "./store.js";
import { createTabsStore } from "./tabs-store.js";
import { handoffCodexTab, takeScrollSource } from "./codex-handoff.js";

function fixture() {
  const tabs = createTabsStore(null);
  const target = { tabId: "next", sessionId: "new-session" };
  const from = createDesktopStore();
  const to = createDesktopStore();
  const engine = { id: "codex" } as DesktopState["engine"];
  const image = { name: "shot.png", sizeBytes: 1, attachment: { mediaType: "image/png" as const, data: "AA==" } };
  const draft = { text: "draft", images: [image] };
  const queue = [{ id: "one", text: "first", images: [image] }, { id: "two", text: "second", images: [] }];
  from.setState({ connection: "ready", sessionId: "old", engine, restoredComposerDraft: draft,
    promptQueue: queue, queuePaused: true, queuePauseReason: "error", queueEditDraft: { id: "two", text: "editing" } });
  tabs.getState().addTab({ tabId: "source", workspace: "/ws" });
  const registry = {
    getStore: (id: string) => id === "source" ? from : to,
    disposeTab: vi.fn((id: string) => tabs.getState().removeTab(id)),
    listChildTabs: () => [],
    isClosed: () => false,
  };
  const close = vi.fn(async (_id: string) => ({ ok: true }));
  const move = () => handoffCodexTab(tabs, registry, "source", "old", target, 0, close);
  const register = () => {
    tabs.getState().addTab({ tabId: target.tabId, workspace: "/ws" });
    to.setState({ sessionId: target.sessionId, connection: "ready", engine });
  };
  return { tabs, from, to, queue, draft, registry, close, move, register };
}

describe("Codex handoff", () => {
  it("waits for history, moves the latest draft, images, edit and paused queue exactly once", async () => {
    const { tabs, from, to, queue, draft, close, move, register } = fixture();
    tabs.getState().addTab({ tabId: "neighbor", workspace: "/ws" });
    const result = move();
    register();
    expect(tabs.getState().activeTabId).toBe("source");
    expect(close).not.toHaveBeenCalled();
    const latest = { ...draft, text: "typed during boot" };
    from.setState({ restoredComposerDraft: latest });
    from.setState({ transcript: [{ kind: "user_text", id: "original", text: "question" }] });
    to.getState().applyHostMessage({
      type: "session_history", sessionId: "new-session", truncated: false,
      items: [{ id: "old-message", createdAt: 1, message: { role: "user", content: "question" } }],
    });
    expect(await result).toEqual({ ok: true });
    expect(to.getState().transcript).toMatchObject([{ kind: "user_text", text: "question" }]);
    expect(to.getState()).toMatchObject({ restoredComposerDraft: latest, promptQueue: queue, queuePaused: true,
      queuePauseReason: "error", queueEditDraft: { id: "two", text: "editing" } });
    expect(to.getState().takeQueueHead("would-send")).toBeNull();
    expect(from.getState()).toMatchObject({ restoredComposerDraft: null, promptQueue: [], queueEditDraft: null });
    expect(close).toHaveBeenCalledWith("source");
    expect(tabs.getState().activeTabId).toBe("next");
    expect(tabs.getState().tabs.map(t => t.tabId)).toEqual(["next", "neighbor"]);
    expect(takeScrollSource("next")).toBe("source");
    expect(takeScrollSource("next")).toBeUndefined();
  });

  it.each(["exit", "draft", "queue", "busy", "rebound", "selection", "pending image", "recovery"])(
    "preserves the source on %s", async reason => {
      const { tabs, from, to, queue, draft, close, move, register } = fixture();
      register();
      const result = move();
      if (reason === "selection") tabs.getState().openDraft("/other");
      if (reason === "exit") to.setState({ connection: "host_exited" });
      if (reason === "draft") to.setState({ restoredComposerDraft: { text: "unrelated", images: [] } });
      if (reason === "queue") to.setState({ promptQueue: queue });
      if (reason === "rebound") to.setState({ sessionId: "unrelated" });
      if (reason === "busy") from.setState({ turn: { status: "running", requestId: "req", turnId: "t" } });
      if (reason === "pending image") from.setState({ pendingComposerImages: [{ id: "p", name: "a" }] });
      if (reason === "recovery") from.setState({ promptQueue: [{ ...queue[0]!, requiresRestore: true }] });
      to.setState({ hostHistoryArrived: true });
      expect(await result).toMatchObject({ ok: false });
      expect(close).not.toHaveBeenCalled();
      expect(from.getState().restoredComposerDraft).toEqual(draft);
      expect(from.getState().promptQueue.length).toBeGreaterThan(0);
    });

  it("ignores a late history after a timeout", async () => {
    vi.useFakeTimers();
    try {
      const { from, to, queue, move, register, close } = fixture();
      register();
      const result = move();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject({ ok: false });
      to.setState({ hostHistoryArrived: true });
      expect(close).not.toHaveBeenCalled();
      expect(from.getState().promptQueue).toEqual(queue);
      expect(to.getState().promptQueue).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps a refused close visible without duplicating unsent work", async () => {
    const { tabs, from, to, queue, registry, close, move, register } = fixture();
    register();
    to.setState({ hostHistoryArrived: true });
    close.mockResolvedValue({ ok: false });
    expect(await move()).toMatchObject({ ok: true, warning: expect.any(String) });
    expect(registry.disposeTab).not.toHaveBeenCalled();
    expect(tabs.getState().tabs).toHaveLength(2);
    expect(to.getState().promptQueue).toEqual(queue);
    expect(from.getState().promptQueue).toEqual([]);
  });
});
