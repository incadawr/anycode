/**
 * tab-registry tests (design phase-2.md §2.4/§4.3, task 2.1.4 criterion): two
 * fake ports with different tabIds land messages in their own store, an
 * unknown tabId auto-registers, a closed tabId is dropped, host-exited flips
 * only its own tab, dispose removes the entry AND its subscription (no
 * leaks), and switching the active tab doesn't stall a background tab's
 * delta accumulation.
 *
 * Slice 2.4 (design slice-2.4-cut.md §4, task 2.4.4) adds the "tab-registry —
 * terminal plane" suite below: term-port routing by tabId (and dropping an
 * unknown/closed tab), `term_opened.replay` reaching terminal-view.ts,
 * `markHostExited`/`disposeTab` tearing the terminal down (banner + no
 * leaks), and a respawned port resending `term_open` when the panel was left
 * open. Those tests inject a FAKE `TerminalView` (see `createFakeTerminalView`
 * below) instead of the real xterm-backed singleton — the xterm/DOM-reparent
 * mechanics are terminal-view.test.ts's job; this suite only asserts that
 * tab-registry.ts calls the right terminal-view method, with the right
 * tabId/args, at the right time.
 *
 * Every test builds its own `createTabsStore()`/`createTabRegistry()` pair
 * (not the app singletons) so registry/tabs-store state never leaks between
 * cases — same isolation discipline as store.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { createTabRegistry } from "./tab-registry.js";
import { createTabsStore } from "./tabs-store.js";
import { createTabStatusStore } from "./tab-status-store.js";
import { createDesktopStore, type FrameScheduler, type TranscriptBlock } from "./store.js";
import type { HostToUiMessage } from "../../shared/protocol.js";
import type { TermToHostMessage, TermToUiMessage } from "../../shared/terminal.js";
import type { TerminalDims, TerminalView } from "./terminal-view.js";
import { MODEL_IMAGE_ATTACH_BLOCKED_TEXT } from "./components/Composer.js";
import { childRelationKey, createChildRelationStore, spawnToolCallIdForChild } from "./child-sessions.js";
import type { PortEnvelope } from "../../shared/envelopes.js";

/** Typed lookup by transcript block kind (same helper as store.test.ts) so `.text`/etc. narrow correctly. */
function findBlock<K extends TranscriptBlock["kind"]>(
  blocks: TranscriptBlock[],
  kind: K,
): Extract<TranscriptBlock, { kind: K }> | undefined {
  return blocks.find((b): b is Extract<TranscriptBlock, { kind: K }> => b.kind === kind);
}

/** A FrameScheduler double that captures the flush callback instead of running it (same shape as store.test.ts's). */
function createManualScheduler(): { scheduler: FrameScheduler; runPending: () => void } {
  let pending: (() => void) | null = null;
  return {
    scheduler: {
      schedule(flush) {
        pending = flush;
      },
    },
    runPending(): void {
      const cb = pending;
      pending = null;
      cb?.();
    },
  };
}

/** A minimal MessagePort double: captures outgoing sends and lets tests push inbound messages via `.emit`. */
class FakeMessagePort {
  onmessage: ((event: MessageEvent<HostToUiMessage>) => void) | null = null;
  sent: unknown[] = [];
  private closeListeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === "close") this.closeListeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === "close") this.closeListeners.delete(listener);
  }

  close(): void {
    for (const listener of this.closeListeners) listener();
  }

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  emit(message: HostToUiMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<HostToUiMessage>);
  }
}

function asPort(fake: FakeMessagePort): MessagePort {
  return fake as unknown as MessagePort;
}

/** The term-channel twin of FakeMessagePort, typed for `TermToHostMessage`/`TermToUiMessage`. */
class FakeTerminalPort {
  onmessage: ((event: MessageEvent<TermToUiMessage>) => void) | null = null;
  sent: TermToHostMessage[] = [];

  postMessage(message: TermToHostMessage): void {
    this.sent.push(message);
  }

  emit(message: TermToUiMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<TermToUiMessage>);
  }
}

function asTerminalPort(fake: FakeTerminalPort): MessagePort {
  return fake as unknown as MessagePort;
}

const HOST_READY = (workspace: string, sessionId: string): Extract<HostToUiMessage, {type:"host_ready"}> => ({
  type: "host_ready",
  workspace,
  mode: "build",
  model: "m1",
  sessionId,
});

/**
 * A non-core (Codex-shaped) `host_ready` —effort/images dispatch-
 * gate fixtures need `engine.model.effort` (the boot model's resolved
 * effort, compared against a pending pick), `imageInput` (the boot model's
 * live vision verdict), and (slice D) `imageFallback` (a configured
 * recognizer fallback, which re-opens the same gate for a blind model) —
 * none of which the plain `HOST_READY` fixture above carries (legacy core
 * wire).
 */
function CODEX_HOST_READY(
  workspace: string,
  sessionId: string,
  options: { effort?: string; imageInput?: boolean; imageFallback?: boolean } = {},
): HostToUiMessage {
  return {
    type: "host_ready",
    workspace,
    mode: "build",
    model: "gpt-5",
    sessionId,
    ...(options.imageInput !== undefined ? { imageInput: options.imageInput } : {}),
    ...(options.imageFallback !== undefined ? { imageFallback: options.imageFallback } : {}),
    engine: {
      id: "codex",
      capabilities: {
        supportsCorePermissions: false,
        supportsRewind: false,
        supportsWorkflow: false,
        supportsGitMutations: false,
        supportsContextUsage: true,
        supportsContextBreakdown: false,
        supportsInteractiveApprovals: true,
        costAccounting: false,
        supportsModelSelection: true,
        supportsReasoningEffort: true,
        supportsImages: true,
        supportsTasks: false,
        supportsFileSnapshots: false,
        supportsManualCompact: false,
      },
      model: {
        current: "gpt-5",
        available: [{ id: "gpt-5", label: "GPT-5", efforts: ["low", "high"] }],
        ...(options.effort !== undefined ? { effort: options.effort } : {}),
      },
    },
  };
}

/**
 * A `TerminalView` double that just records every call (tabId + args) instead
 * of touching `@xterm/xterm` — terminal-view.test.ts already covers the real
 * xterm/DOM mechanics; this suite only cares whether tab-registry.ts calls
 * the right method with the right tabId at the right time.
 */
function createFakeTerminalView() {
  const opened: Array<{ tabId: string; replay: string }> = [];
  const written: Array<{ tabId: string; data: string }> = [];
  const deadMarks: Array<{ tabId: string; reason: string }> = [];
  const disposed: string[] = [];
  const dims = new Map<string, TerminalDims>();

  const view: TerminalView = {
    ensure: vi.fn(),
    attachHolder: vi.fn(),
    write: vi.fn((tabId: string, data: string) => written.push({ tabId, data })),
    markOpened: vi.fn((tabId: string, replay: string) => opened.push({ tabId, replay })),
    markDead: vi.fn((tabId: string, reason: string) => deadMarks.push({ tabId, reason })),
    fitNow: vi.fn(() => undefined),
    currentDims: vi.fn((tabId: string) => dims.get(tabId)),
    isDead: vi.fn(() => false),
    has: vi.fn(() => false),
    subscribeDead: vi.fn(() => () => {}),
    clear: vi.fn(),
    getSelection: vi.fn(() => ""),
    hasSelection: vi.fn(() => false),
    subscribeSelection: vi.fn(() => () => {}),
    dispose: vi.fn((tabId: string) => disposed.push(tabId)),
    reset: vi.fn(),
  };

  return { view, opened, written, deadMarks, disposed, setDims: (tabId: string, d: TerminalDims) => dims.set(tabId, d) };
}

/** Builds a registry whose stores use a manual (test-controlled) scheduler, tracking one scheduler per created tab store in creation order, plus a fake terminal-view. */
function createTestRegistry(tabsStore: ReturnType<typeof createTabsStore>) {
  const schedulers: ReturnType<typeof createManualScheduler>[] = [];
  const fakeTerminalView = createFakeTerminalView();
  const statusStore = createTabStatusStore();
  const childRelationStore = createChildRelationStore();
  const registry = createTabRegistry(
    tabsStore,
    () => {
      const manual = createManualScheduler();
      schedulers.push(manual);
      return createDesktopStore(manual.scheduler);
    },
    fakeTerminalView.view,
    statusStore,
    childRelationStore,
  );
  return { registry, schedulers, terminalView: fakeTerminalView, statusStore, childRelationStore };
}

/** A well-formed child-envelope field (CUT-S2 §2.5), one call site can tweak via spread. */
function childField(overrides: Partial<NonNullable<PortEnvelope["child"]>> = {}): NonNullable<PortEnvelope["child"]> {
  return {
    parentTabId: "root-1",
    parentSessionId: "sess-root",
    spawnToolCallId: "call-1",
    childSessionId: "sess-child",
    ...overrides,
  };
}

describe("tab-registry — routing by tabId", () => {
  it("delivers each port's messages only to its own tab's store", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    expect(registry.registerPort("tab-a", "/ws/a", asPort(portA))).toBe(true);
    expect(registry.registerPort("tab-b", "/ws/b", asPort(portB))).toBe(true);

    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));

    expect(registry.getStore("tab-a")?.getState().workspace).toBe("/ws/a");
    expect(registry.getStore("tab-b")?.getState().workspace).toBe("/ws/b");

    // sessionId lifted from host_ready lands on the RIGHT tab's tabs-store entry.
    const tabs = tabsStore.getState().tabs;
    expect(tabs.find((t) => t.tabId === "tab-a")?.sessionId).toBe("sess-a");
    expect(tabs.find((t) => t.tabId === "tab-b")?.sessionId).toBe("sess-b");

    // A turn/transcript event addressed to tab-a must not appear in tab-b's transcript.
    registry.getStore("tab-a")?.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    registry.getStore("tab-a")?.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "loop_end", reason: "completed", turns: 1 },
    });
    expect(registry.getStore("tab-a")?.getState().transcript).toHaveLength(1);
    expect(registry.getStore("tab-b")?.getState().transcript).toHaveLength(0);
  });

  it("records the tab-port envelope's pinned connection on the tab's store, and preserves it across respawn (W10-FIX F2)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-p", "/ws/p", asPort(port), { connectionId: "conn-A", providerId: "prov-A" });
    expect(registry.getStore("tab-p")?.getState().pinnedConnection).toEqual({
      connectionId: "conn-A",
      providerId: "prov-A",
    });

    // A respawn re-delivers the same envelope — the pin persists (idempotent).
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-p", "/ws/p", asPort(respawnPort), { connectionId: "conn-A", providerId: "prov-A" });
    expect(registry.getStore("tab-p")?.getState().pinnedConnection).toEqual({
      connectionId: "conn-A",
      providerId: "prov-A",
    });
  });

  it("leaves pinnedConnection null for an unpinned tab (no envelope pin) (W10-FIX F2)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    registry.registerPort("tab-u", "/ws/u", asPort(new FakeMessagePort()));
    expect(registry.getStore("tab-u")?.getState().pinnedConnection).toBeNull();
  });

  it("an anycode:port envelope with openedByAgent threads into the tab store's TabInfo", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-agent", "/ws/a", asPort(new FakeMessagePort()), undefined, undefined, true);
    registry.registerPort("tab-human", "/ws/h", asPort(new FakeMessagePort()));
    const tabs = tabsStore.getState().tabs;
    expect(tabs.find((t) => t.tabId === "tab-agent")?.openedByAgent).toBe(true);
    expect("openedByAgent" in tabs.find((t) => t.tabId === "tab-human")!).toBe(false);
  });

  it("auto-registers a tab on the first port for an unknown tabId (reload restoration, design §2.2)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    expect(tabsStore.getState().tabs).toHaveLength(0);
    const port = new FakeMessagePort();
    const attached = registry.registerPort("fresh-tab", "/ws/fresh", asPort(port));

    expect(attached).toBe(true);
    expect(tabsStore.getState().tabs.map((t) => t.tabId)).toEqual(["fresh-tab"]);
    // First-ever tab becomes active automatically.
    expect(tabsStore.getState().activeTabId).toBe("fresh-tab");
    expect(registry.getStore("fresh-tab")).toBeDefined();
    // The handshake fires immediately on attach.
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("drops a port for an already-closed tab instead of resurrecting it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.disposeTab("tab-a");
    expect(registry.isClosed("tab-a")).toBe(true);

    const latePort = new FakeMessagePort();
    const attached = registry.registerPort("tab-a", "/ws/a", asPort(latePort));

    expect(attached).toBe(false);
    expect(registry.getStore("tab-a")).toBeUndefined();
    expect(tabsStore.getState().tabs).toHaveLength(0);
  });

  it("markHostExited flips only its own tab's connection/banner state", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(portA));
    registry.registerPort("tab-b", "/ws/b", asPort(portB));
    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));

    registry.markHostExited("tab-a");

    expect(registry.getStore("tab-a")?.getState().connection).toBe("host_exited");
    expect(registry.getStore("tab-b")?.getState().connection).toBe("ready");

    const tabs = tabsStore.getState().tabs;
    expect(tabs.find((t) => t.tabId === "tab-a")?.hostExited).toBe(true);
    expect(tabs.find((t) => t.tabId === "tab-b")?.hostExited).toBe(false);

    // A respawn's fresh port clears the flag and reconnects (design §2.2: respawn = resume).
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("awaiting_host_ready");
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.hostExited).toBe(false);
  });

  it("sendToTab warns and drops when the tab has no live connection (e.g. mid-exit)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.markHostExited("tab-a");

    registry.sendToTab("tab-a", { type: "cancel_turn" });
    expect(warnSpy).toHaveBeenCalled();
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]); // no cancel_turn appended

    warnSpy.mockRestore();
  });

  it("dispose removes the entry AND its message subscription — no leaks", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    const staleStoreRef = registry.getStore("tab-a")!;
    expect(staleStoreRef.getState().connection).toBe("awaiting_host_ready");

    registry.disposeTab("tab-a");
    expect(registry.getStore("tab-a")).toBeUndefined();
    expect(tabsStore.getState().tabs).toHaveLength(0);

    // The port is still technically alive (its owner would tear it down
    // separately), but the registry's subscription to it is gone: a stray
    // message must not resurrect state on the old store instance.
    port.emit(HOST_READY("/ws/a", "sess-a"));
    expect(staleStoreRef.getState().connection).toBe("awaiting_host_ready");
    expect(staleStoreRef.getState().workspace).toBeNull();
  });

  it("lifts title_changed into the tabs-store's title, for the right tab only (Phase 4 slice 4.4-T, design §4)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(portA));
    registry.registerPort("tab-b", "/ws/b", asPort(portB));
    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));

    portA.emit({ type: "title_changed", title: "Fix the flaky test" });

    const tabs = tabsStore.getState().tabs;
    expect(tabs.find((t) => t.tabId === "tab-a")?.title).toBe("Fix the flaky test");
    expect(tabs.find((t) => t.tabId === "tab-b")?.title).toBeUndefined();

    // A later refinement overwrites the same tab's title (setTitle is a plain replace).
    portA.emit({ type: "title_changed", title: "Fix flaky node-execution test" });
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.title).toBe(
      "Fix flaky node-execution test",
    );
  });

  it("keeps an agent handle as title through the first turn and refinement", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("agent", "/ws/a", asPort(port), undefined, undefined, true, "worker-1");
    expect(tabsStore.getState().tabs[0]?.title).toBe("worker-1");
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "title_changed", title: "First message" });
    port.emit({ type: "title_changed", title: "Refined title" });
    expect(tabsStore.getState().tabs[0]?.title).toBe("worker-1");
  });

  it("a reconnect cascade rehydrates the visible title from the re-asserted title_changed (GitHub #19)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "title_changed", title: "Persisted plan title" });
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.title).toBe("Persisted plan title");

    // Forced renderer reload: a fresh port re-delivers the handshake and the
    // host re-asserts the persisted title on ui_ready (the GitHub #19 host
    // change); the existing title_changed lift restores the visible title.
    registry.markHostExited("tab-a");
    const respawn = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawn));
    respawn.emit(HOST_READY("/ws/a", "sess-a"));
    respawn.emit({ type: "title_changed", title: "Persisted plan title" });
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.title).toBe("Persisted plan title");
  });

  it("switching the active tab does not stall a background tab's delta accumulation", () => {
    const tabsStore = createTabsStore();
    const { registry, schedulers } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(portA)); // schedulers[0]
    registry.registerPort("tab-b", "/ws/b", asPort(portB)); // schedulers[1]
    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));

    // tab-a is the active/rendered tab...
    tabsStore.getState().setActiveTab("tab-a");
    expect(tabsStore.getState().activeTabId).toBe("tab-a");

    // ...but tab-b (backgrounded) keeps streaming: turn_started + text deltas
    // land in ITS store and flush via ITS own scheduler, unaffected by which
    // tab is "active" (that's a pure tabs-store selection with zero wire effect).
    portB.emit({ type: "turn_started", requestId: "r1", turnId: "bg-turn" });
    portB.emit({ type: "agent_event", turnId: "bg-turn", event: { type: "text_start", id: "s1" } });
    portB.emit({ type: "agent_event", turnId: "bg-turn", event: { type: "text_delta", id: "s1", text: "back" } });
    portB.emit({ type: "agent_event", turnId: "bg-turn", event: { type: "text_delta", id: "s1", text: "ground" } });

    // Still active tab-a, unchanged by tab-b's activity.
    expect(tabsStore.getState().activeTabId).toBe("tab-a");
    // Not yet flushed (batched) — but the flush IS scheduled on tab-b's own scheduler.
    const tabBTranscript = registry.getStore("tab-b")?.getState().transcript ?? [];
    expect(findBlock(tabBTranscript, "assistant_text")?.text).toBe("");

    schedulers[1]?.runPending();

    expect(findBlock(registry.getStore("tab-b")?.getState().transcript ?? [], "assistant_text")?.text).toBe(
      "background",
    );
    // tab-a's own store never saw any of this traffic.
    expect(registry.getStore("tab-a")?.getState().transcript).toHaveLength(0);
    // Active selection is still whatever the UI last chose — independent axis.
    expect(tabsStore.getState().activeTabId).toBe("tab-a");
  });
});

/**
 * CUT-S2 §2.5/§5.3, slice S2c C2: the child-registration branch of
 * `registerPort`/`markHostExited`. Every test here discriminates against the
 * pre-S2 facade CUT-S2 §5.3 names verbatim — `tab-registry.ts`'s old
 * `registerPort` took the SAME unconditional `addTab` path for every
 * delivered port, so a child session "worked" (its own store/connection came
 * up fine) but ALSO showed up in the Sidebar — violating the skip-hide
 * contract (design §0.4). Reverting the `kind === "child"` branch to always
 * take the root path (i.e. treating `child` as decoration only) fails every
 * test below.
 */
describe("tab-registry — child-session registration (CUT-S2 §2.5, slice S2c C2)", () => {
  it("keeps allocation metadata for visible and hidden children until disposal", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const worktree = { id: "allocation", path: "/ws/child", branch: "topic", baseRef: "main", ownedByAnyCode: false, parentSessionId: "sess-root" };
    for (const child of [undefined, childField()]) {
      const id = child ? "hidden" : "allocated";
      registry.registerPort(id, worktree.path, asPort(new FakeMessagePort()), undefined, child, undefined, undefined, worktree);
      expect(tabsStore.getState().childWorktrees[id]).toEqual(worktree);
      // a hidden child's only disposal point is markHostExited (its tabId never
      // reaches disposeTab in production); the visible tab goes through disposeTab.
      if (child) registry.markHostExited(id); else registry.disposeTab(id);
      expect(tabsStore.getState().childWorktrees[id]).toBeUndefined();
    }
  });

  it("a child port delivery does not add a tab to the root tabsStore, but DOES record the relation", () => {
    const tabsStore = createTabsStore();
    const { registry, childRelationStore } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    const attached = registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());

    expect(attached).toBe(true);
    // The facade this discriminates: an unconditional `addTab` would put
    // "child-1" in the tabs list and make it the auto-active tab.
    expect(tabsStore.getState().tabs).toHaveLength(0);
    expect(tabsStore.getState().activeTabId).toBeNull();
    // The child DOES get its own store, reachable by tabId — just not a
    // Sidebar/TabBar presence.
    expect(registry.getStore("child-1")).toBeDefined();
    // The relation-store is how C3's Open button/breadcrumb find it instead.
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")).toEqual({
      childTabId: "child-1",
      childSessionId: "sess-child",
      live: true,
    });
  });

  // the registration-time seam the panel projection follows — a
  // continue_session continuation registers a NEW spawn id for the SAME
  // childSessionId, and `spawnToolCallIdForChild` (latest wins, Map
  // insertion order) makes the continuation the effective id with no second
  // Open click.
  it("a continuation's port registration records BOTH relation keys; spawnToolCallIdForChild returns the latest spawn", () => {
    const tabsStore = createTabsStore();
    const { registry, childRelationStore } = createTestRegistry(tabsStore);

    registry.registerPort("tab-c1", "/ws/root", asPort(new FakeMessagePort()), undefined,
      childField({ spawnToolCallId: "spawn-1", childSessionId: "child-9", parentSessionId: "parent-1" }));
    registry.registerPort("tab-c2", "/ws/root", asPort(new FakeMessagePort()), undefined,
      childField({ spawnToolCallId: "spawn-2", childSessionId: "child-9", parentSessionId: "parent-1" }));

    const relations = childRelationStore.getState().relations;
    expect(relations.get(childRelationKey("parent-1", "spawn-1"))).toMatchObject({ childSessionId: "child-9" });
    expect(relations.get(childRelationKey("parent-1", "spawn-2"))).toMatchObject({ childSessionId: "child-9" });
    expect(spawnToolCallIdForChild(relations, "parent-1", "child-9")).toBe("spawn-2");
  });

  it("a root port delivery is unaffected by the new `child` parameter (omitted, as every existing call site does)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));

    expect(tabsStore.getState().tabs.map((t) => t.tabId)).toEqual(["root-1"]);
    expect(tabsStore.getState().activeTabId).toBe("root-1");
  });

  it("still sends ui_ready to a child port (the child host needs it to emit child-ready, §2.6.3)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());

    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  // `listChildTabs` is the enumeration seam the automation
  // snapshot's `childStates` reads — a child tab's store lives ONLY here.
  it("listChildTabs returns every live child with its relation meta, and drops it once the host exits", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));
    registry.registerPort("child-1", "/ws/root", asPort(new FakeMessagePort()), undefined, childField());

    expect(registry.listChildTabs()).toEqual([{ tabId: "child-1", child: childField() }]);

    // markHostExited deletes a child's entry entirely (no respawn), so the
    // child disappears from the enumeration the moment its host is gone.
    registry.markHostExited("child-1");
    expect(registry.listChildTabs()).toEqual([]);
  });

  it("disposing a child tab leaves the active root tab (and the tabs list) untouched", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));
    expect(tabsStore.getState().activeTabId).toBe("root-1");

    registry.registerPort("child-1", "/ws/root", asPort(new FakeMessagePort()), undefined, childField());
    registry.disposeTab("child-1");

    expect(tabsStore.getState().activeTabId).toBe("root-1");
    expect(tabsStore.getState().tabs.map((t) => t.tabId)).toEqual(["root-1"]);
    expect(registry.isClosed("child-1")).toBe(true);
    expect(registry.getStore("child-1")).toBeUndefined();
  });

  it("markHostExited on a child tab flips the relation to live:false and paints no root-tab banner", () => {
    const tabsStore = createTabsStore();
    const { registry, childRelationStore } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));
    registry.registerPort("child-1", "/ws/root", asPort(new FakeMessagePort()), undefined, childField());

    registry.markHostExited("child-1");

    // The discriminator: a facade that never calls `childRelationStore.markChildGone`
    // (e.g. one that just falls through to the root branch) leaves `live: true`.
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")?.live).toBe(false);
    // No root-tab banner anywhere: the sibling root tab is untouched, and no
    // phantom tabs-store entry was ever created for the child to paint one on.
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "root-1")?.hostExited).toBe(false);
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "child-1")).toBeUndefined();
    // CUT-S2 §10.10.2 (R2, O4/F3-R): the child's entry is torn down
    // right here, not retained — its own tabId can never reach `disposeTab`
    // (main's `closeTab` rejects a `childOf` tabId, `main/tabs.ts`), so this
    // is its only disposal point. Nothing reads the store after exit: C4
    // (`ChildHistoryPane`, App.tsx) resolves "Open completed" through the
    // durable `childHistory` IPC channel (App.tsx:704-705), never this
    // registry — only the LIVE branch (`ChildSessionPane`, gated
    // `relation.live` at App.tsx:500) calls `tabRegistry.getStore` at all
    // (App.tsx:611), and that branch never renders once `live` is false.
    expect(registry.getStore("child-1")).toBeUndefined();
  });

  it("clears finished notices for the parent when a user sends a message", () => {
    const { registry, childRelationStore } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("root-1", "/ws/root", asPort(port));
    port.emit(HOST_READY("/ws/root", "sess-root"));
    const relations = childRelationStore.getState();
    relations.registerChild("sess-root", "old", "old-tab", "child");
    relations.markChildGone("old-tab", true);
    relations.registerChild("other", "other", "other-tab", "other-child");
    relations.markChildGone("other-tab", true);
    registry.sendToTab("root-1", { type: "user_message", requestId: "message", text: "continue" });
    expect(port.sent).toContainEqual({ type: "user_message", requestId: "message", text: "continue" });
    expect(relations.getRelation("sess-root", "old")?.approvalExpired).toBe(false);
    expect(relations.getRelation("other", "other")?.approvalExpired).toBe(true);
  });

  it("clears finished notices on queued submission, not when the queue drains", () => {
    const { registry, childRelationStore } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("root-1", "/ws/root", asPort(port));
    port.emit(HOST_READY("/ws/root", "sess-root"));
    port.emit({ type: "turn_started", requestId: "running", turnId: "t1" });
    const relations = childRelationStore.getState();
    relations.registerChild("sess-root", "old", "old-tab", "child");
    relations.markChildGone("old-tab", true);
    const store = registry.getStore("root-1")!;
    const reportId = store.getState().enqueuePrompt({ text: "report", images: [], origin: "system" });
    expect(relations.getRelation("sess-root", "old")?.approvalExpired).toBe(true);
    store.getState().deleteQueuedPrompt(reportId);
    const image = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    store.getState().enqueuePrompt({ text: "continue", images: [image] });
    expect(relations.getRelation("sess-root", "old")?.approvalExpired).toBe(false);
    expect(port.sent.filter((message) => (message as { type: string }).type === "user_message")).toHaveLength(0);

    relations.registerChild("sess-root", "new", "new-tab", "child-2");
    relations.markChildGone("new-tab", true);
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(port.sent).toContainEqual(expect.objectContaining({ type: "user_message", text: "continue", images: [image.attachment] }));
    expect(relations.getRelation("sess-root", "new")?.approvalExpired).toBe(true);
  });

  it("retains a child expiry when the host exits immediately", () => {
    const { registry, childRelationStore } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());
    port.emit(HOST_READY("/ws/root", "sess-child"));
    port.emit({ type: "approval_state", unattended: true, pending: null });
    registry.markHostExited("child-1");
    expect(registry.getStore("child-1")).toBeUndefined();
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")).toMatchObject({ live: false, approvalExpired: true });
  });

  it("retains a child expiry delivered after host exit without retaining its store", () => {
    const { registry, childRelationStore } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());
    const staleStore = registry.getStore("child-1")!;
    registry.markHostExited("child-1");
    expect(registry.getStore("child-1")).toBeUndefined();
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")).toMatchObject({ live: false });
    port.emit({ type: "approval_state", unattended: true, pending: null });
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")).toMatchObject({ live: false, approvalExpired: true });
    expect(staleStore.getState().unattended).toBe(false);
  });

  it("stops listening for child expiry after the port closes", () => {
    const { registry, childRelationStore } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());
    registry.markHostExited("child-1");
    port.close();
    port.emit({ type: "approval_state", unattended: true, pending: null });
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")?.approvalExpired).toBeUndefined();
  });

  it("markHostExited on a child tab disposes its entry (CUT-S2 §10.10.2 R2): the store is dropped, the subscription is torn down, and the tabId is closed against a stray late port — while the relation survives for C4", () => {
    const tabsStore = createTabsStore();
    const { registry, childRelationStore } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));
    const port = new FakeMessagePort();
    registry.registerPort("child-1", "/ws/root", asPort(port), undefined, childField());
    const staleStoreRef = registry.getStore("child-1")!;

    registry.markHostExited("child-1");

    // entries.delete: no leaked store for the rest of the renderer process's
    // life (the bug this test discriminates — F3-R/O4 — is exactly a
    // `markHostExited` that flips the relation but forgets this).
    expect(registry.getStore("child-1")).toBeUndefined();
    // closedTabIds.add: fail-closed against a late/duplicate port delivery —
    // no legitimate respawn exists for a child (a terminated child host never
    // respawns, §0), so a stray delivery must be dropped, not resurrect a tab.
    expect(registry.isClosed("child-1")).toBe(true);
    const latePort = new FakeMessagePort();
    expect(registry.registerPort("child-1", "/ws/root", asPort(latePort), undefined, childField())).toBe(false);

    // unsubscribeMessages ran before the entry left the map — a stray message
    // on the old port must not resurrect state on the orphaned store instance.
    port.emit(HOST_READY("/ws/root", "sess-child"));
    expect(staleStoreRef.getState().workspace).toBeNull();

    // The relation is what survives disposal — C4 resolves Open through IT,
    // not the retained store — so it must outlive the entry, still `live: false`.
    expect(childRelationStore.getState().getRelation("sess-root", "call-1")).toEqual({
      childTabId: "child-1",
      childSessionId: "sess-child",
      live: false,
    });
  });

  it("isolates terminal reasons and clears them on a replacement port", () => {
    const { registry } = createTestRegistry(createTabsStore());
    registry.registerPort("one", "/ws", asPort(new FakeMessagePort()));
    registry.registerPort("two", "/ws", asPort(new FakeMessagePort()));
    const failure = { code: "per_tab_crash_loop" as const, message: "Stopped." };
    registry.markHostExited("one", undefined, failure);
    expect(registry.getStore("one")?.getState().hostFailure).toEqual(failure);
    expect(registry.getStore("two")?.getState().hostFailure).toBeNull();
    registry.registerPort("one", "/ws", asPort(new FakeMessagePort()));
    expect(registry.getStore("one")?.getState().hostFailure).toBeNull();
  });

  it("markHostExited on a ROOT tab still paints its banner as before (child branch doesn't leak into root)", () => {
    const tabsStore = createTabsStore();
    const { registry, childRelationStore } = createTestRegistry(tabsStore);

    registry.registerPort("root-1", "/ws/root", asPort(new FakeMessagePort()));
    registry.markHostExited("root-1");

    expect(tabsStore.getState().tabs.find((t) => t.tabId === "root-1")?.hostExited).toBe(true);
    // Nothing was ever registered in the child-relation store for a root tab.
    expect(childRelationStore.getState().relations.size).toBe(0);
  });
});

describe("tab-registry — queueInitialPrompt (slice P7.12 §4.2)", () => {
  it("restores Claude initial prompt attachments after rejection", () => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    const ready = CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: true });
    if (ready.type !== "host_ready" || !ready.engine) throw new Error("expected engine");
    port.emit({ ...ready, engine: { ...ready.engine, id: "claude" } });
    const image = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    registry.queueInitialPrompt("tab-a", "hello", undefined, undefined, undefined, [image]);
    const store = registry.getStore("tab-a")!;
    const pending = store.getState().pendingSteers[0]!;
    expect(pending.sentMessage.images).toEqual([image]);
    port.emit({ type: "turn_rejected", requestId: pending.requestId, reason: "not_ready" });
    expect(store.getState().orchestrationDeliveries).toMatchObject([{ status: "rejected", text: "hello", images: [image] }]);
    expect(store.getState().pendingSteers).toEqual([]);
  });

  it("shows omitted attachment warning after the host handshake", () => {
    const saved = JSON.stringify({ promptQueue: [{ id: "draft", text: "draft", images: [], attachmentsOmitted: true, requiresRestore: true }], orchestrationDeliveries: [] });
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => key.endsWith(":tab-a") ? saved : null, setItem: () => {}, removeItem: () => {} });
    try {
      const { registry } = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
      registry.registerPort("tab-a", "/ws/a", asPort(port));
      port.emit(HOST_READY("/ws/a", "sess-a"));
      expect(registry.getStore("tab-a")!.getState().notice).toMatchObject({ text: expect.stringContaining("Attachments were not saved") });
    } finally { vi.unstubAllGlobals(); }
  });
  it("keeps ordinary delivery alive but holds report acknowledgement until recovery commits", () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} });
    try {
      const { registry } = createTestRegistry(createTabsStore());
      const port = new FakeMessagePort();
      registry.registerPort("tab-a", "/ws/a", asPort(port));
      port.emit(HOST_READY("/ws/a", "sess-a"));
      registry.queueInitialPrompt("tab-a", "hello");
      registry.getStore("tab-a")!.getState().enqueuePrompt({ text: "recovered", images: [], trackDelivery: true });
      port.emit({ type: "child_report", id: "report", text: "result" });
      expect(port.sent).toContainEqual(expect.objectContaining({ type: "user_message", text: "hello" }));
      expect(port.sent).toContainEqual(expect.objectContaining({ type: "user_message", text: "recovered" }));
      expect(port.sent).not.toContainEqual({ type: "child_report_ack", id: "report" });
      expect(registry.getStore("tab-a")!.getState().promptQueue).toContainEqual(expect.objectContaining({ originId: "report" }));
      vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
      port.emit({ type: "child_report", id: "report", text: "result" });
      expect(port.sent).toContainEqual({ type: "child_report_ack", id: "report" });
      expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");
    } finally { vi.unstubAllGlobals(); }
  });
  it("dispatches immediately when the tab is already ready", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "hello there");

    const transcript = registry.getStore("tab-a")?.getState().transcript ?? [];
    expect(findBlock(transcript, "user_text")?.text).toBe("hello there");
    const sent = port.sent;
    expect(sent).toHaveLength(2); // ui_ready + user_message
    const userMessage = sent[1] as { type: string; requestId: string; text: string };
    expect(userMessage).toMatchObject({ type: "user_message", text: "hello there" });
    // The transcript block id and the wire requestId are the same generated id.
    expect(findBlock(transcript, "user_text")?.id).toBe(userMessage.requestId);
  });

  it("W8: records the dispatched text as lastSentMessage, so a later retryable failure can offer to replay it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));

    registry.queueInitialPrompt("tab-a", "hello there");

    expect(registry.getStore("tab-a")?.getState().lastSentMessage).toEqual({ text: "hello there", images: [] });
  });

  it("queues and dispatches exactly once when host_ready arrives after the call", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("awaiting_host_ready");

    registry.queueInitialPrompt("tab-a", "queued prompt");
    // Not dispatched yet — only the handshake went out.
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);

    port.emit(HOST_READY("/ws/a", "sess-a"));

    const transcript = registry.getStore("tab-a")?.getState().transcript ?? [];
    expect(findBlock(transcript, "user_text")?.text).toBe("queued prompt");
    expect(port.sent).toHaveLength(2);
    expect(port.sent[1]).toMatchObject({ type: "user_message", text: "queued prompt" });
  });

  it("a respawn's second host_ready does not re-send an already-dispatched prompt", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "only once");
    port.emit(HOST_READY("/ws/a", "sess-a"));
    expect(port.sent).toHaveLength(2);

    // Host crashes and respawns — a fresh port arrives for the same tabId.
    // (Its own host_ready resets the transcript per store.ts's respawn
    // semantics — unrelated to this feature; a real respawn's session_history
    // replay would follow on the same port. What matters here is the WIRE:
    // the queued prompt was consumed by the first dispatch and must not
    // re-fire on the second host_ready.)
    registry.markHostExited("tab-a");
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(HOST_READY("/ws/a", "sess-a2"));

    expect(respawnPort.sent.filter((m: unknown) => (m as { type: string }).type === "user_message")).toHaveLength(0);
  });

  it("queueInitialPrompt for an unknown/closed tabId is dropped silently", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    expect(() => registry.queueInitialPrompt("ghost", "hi")).not.toThrow();

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.disposeTab("tab-a");
    expect(() => registry.queueInitialPrompt("tab-a", "hi")).not.toThrow();
  });

  it("disposeTab clears any pending prompt — a stray host_ready after dispose cannot resurrect it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    const staleStoreRef = registry.getStore("tab-a")!;
    registry.queueInitialPrompt("tab-a", "never sent");

    registry.disposeTab("tab-a");
    // A stray host_ready on the now-unsubscribed port must not dispatch anything.
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(staleStoreRef.getState().transcript).toHaveLength(0);
  });
});

describe("tab-registry — queueInitialPrompt task-model seam (slice F5#1b, D3)", () => {
  /** Filters port.sent down to just the message `type`s, in send order. */
  function sentTypes(port: FakeMessagePort): string[] {
    return port.sent.map((m) => (m as { type: string }).type);
  }

  it("sends set_model BEFORE the initial user_message when the pick differs from the boot model", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", "gpt-5");
    expect(sentTypes(port)).toEqual(["ui_ready"]); // not dispatched yet

    port.emit(HOST_READY("/ws/a", "sess-a")); // boot model "m1" (see HOST_READY fixture)

    expect(sentTypes(port)).toEqual(["ui_ready", "set_model", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_model", model: "gpt-5" });
    expect(port.sent[2]).toMatchObject({ type: "user_message", text: "hello there" });
  });

  it("sends a selected mode before the first user_message", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "make a plan", undefined, "plan");
    port.emit(HOST_READY("/ws/a", "sess-a")); // boot mode is build

    expect(sentTypes(port)).toEqual(["ui_ready", "set_mode", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_mode", mode: "plan" });
  });

  it("orders mode, model, then the first user_message when both start picks differ", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "make a plan", "gpt-5", "plan");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "set_mode", "set_model", "user_message"]);
  });

  it("sends no set_model when the pending model equals the boot model", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", "m1"); // matches HOST_READY's model "m1"
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("sends no set_model when no model was passed (current behavior preserved)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("a respawn's second host_ready re-sends neither the prompt nor the model (delete-before-dispatch)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "only once", "gpt-5");
    port.emit(HOST_READY("/ws/a", "sess-a"));
    expect(sentTypes(port)).toEqual(["ui_ready", "set_model", "user_message"]);

    // Host crashes and respawns — a fresh port arrives for the same tabId.
    registry.markHostExited("tab-a");
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(HOST_READY("/ws/a", "sess-a2"));

    // The queued entry was consumed by the first dispatch; neither set_model
    // nor user_message re-fires on the respawn's host_ready.
    expect(sentTypes(respawnPort)).toEqual(["ui_ready"]);
  });

  it("already-ready shortcut: sends set_model BEFORE the initial user_message when the pick differs from the current model", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a")); // boot model "m1"
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "hello there", "gpt-5");

    expect(sentTypes(port)).toEqual(["ui_ready", "set_model", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_model", model: "gpt-5" });
    expect(port.sent[2]).toMatchObject({ type: "user_message", text: "hello there" });
  });

  it("already-ready shortcut: sends no set_model when the pick equals the tab's current model", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a")); // boot model "m1"

    registry.queueInitialPrompt("tab-a", "hello there", "m1"); // matches the tab's current model

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("already-ready shortcut: sends no set_model when no model was passed (current behavior preserved)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));

    registry.queueInitialPrompt("tab-a", "hello there");

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("already-ready shortcut: a model_changed after host_ready is the compare baseline (tracks the LIVE model, not the boot model)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a")); // boot model "m1"
    port.emit({ type: "model_changed", model: "gpt-5", reasoningEffort: "off" });
    expect(registry.getStore("tab-a")?.getState().model).toBe("gpt-5");

    // Picking the model the tab already switched TO is a no-op set_model.
    registry.queueInitialPrompt("tab-a", "hello there", "gpt-5");

    expect(sentTypes(port).filter((t) => t === "set_model")).toHaveLength(0);
  });
});

describe("tab-registry — queueInitialPrompt engine-effort seam", () => {
  /** Filters port.sent down to just the message `type`s, in send order. */
  function sentTypes(port: FakeMessagePort): string[] {
    return port.sent.map((m) => (m as { type: string }).type);
  }

  it("sends set_engine_effort BEFORE the initial user_message when the pick differs from the boot model's resolved effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, "high");
    expect(sentTypes(port)).toEqual(["ui_ready"]); // not dispatched yet

    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));

    expect(sentTypes(port)).toEqual(["ui_ready", "set_engine_effort", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_engine_effort", effort: "high" });
    expect(port.sent[2]).toMatchObject({ type: "user_message", text: "hello there" });
  });

  it("sends no set_engine_effort when the pick equals the boot model's resolved effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, "low");
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("sends no set_engine_effort when no effort was passed (core draft; current behavior preserved)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there");
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("orders mode, model, effort, then the first user_message when all three differ", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "make a plan", "gpt-5-alt", "plan", "high");
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" })); // boot model "gpt-5"

    expect(sentTypes(port)).toEqual(["ui_ready", "set_mode", "set_model", "set_engine_effort", "user_message"]);
  });

  it("a respawn's second host_ready does not re-send an already-dispatched effort (delete-before-dispatch)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "only once", undefined, undefined, "high");
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));
    expect(sentTypes(port)).toEqual(["ui_ready", "set_engine_effort", "user_message"]);

    registry.markHostExited("tab-a");
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(CODEX_HOST_READY("/ws/a", "sess-a2", { effort: "low" }));

    expect(sentTypes(respawnPort)).toEqual(["ui_ready"]);
  });

  it("already-ready shortcut: sends set_engine_effort when the pick differs from the current resolved effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, "high");

    expect(sentTypes(port)).toEqual(["ui_ready", "set_engine_effort", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_engine_effort", effort: "high" });
  });

  it("already-ready shortcut: sends no set_engine_effort when the pick equals the current resolved effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { effort: "low" }));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, "low");

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });
});

describe("tab-registry — queueInitialPrompt start-screen Orchestrate (atomic initial message)", () => {
  function sentTypes(port: FakeMessagePort): string[] {
    return port.sent.map((m) => (m as { type: string }).type);
  }

  it("host_ready path sends the intent with the first message after other picks", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "plan it", undefined, "plan", undefined, undefined, undefined, true);
    expect(sentTypes(port)).toEqual(["ui_ready"]); // not dispatched yet

    port.emit({ ...HOST_READY("/ws/a", "sess-a"), orchestration: { enabled: false, available: true }, orchestrationProtocol: { version: 1, hostIncarnation: "host", connectionId: "conn", atomicSubmit: true, correlatedToggle: true } });

    expect(sentTypes(port)).toEqual(["ui_ready", "set_mode", "user_message"]);
    expect(port.sent[2]).toEqual(expect.objectContaining({ type: "user_message", orchestrate: "enable", connectionId: "conn", text: "plan it" }));
  });

  it("reconciles an unavailable atomic submit once without treating it as rejection", () => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), orchestration: { enabled: false, available: true }, orchestrationProtocol: { version: 1, hostIncarnation: "host", connectionId: "conn", atomicSubmit: true, correlatedToggle: true } });
    registry.queueInitialPrompt("tab-a", "plan it", undefined, undefined, undefined, undefined, undefined, true);
    const request = port.sent.find((message) => (message as { type: string }).type === "user_message") as { requestId: string };
    port.emit({ type: "user_message_unavailable", requestId: request.requestId, reason: "orchestrate_unavailable" });
    expect(registry.getStore("tab-a")!.getState().orchestrationDeliveries).toMatchObject([{ requestId: request.requestId, status: "unknown" }]);
    expect(sentTypes(port)).toEqual(["ui_ready", "user_message", "ui_ready"]);
    port.emit({ type: "user_message_unavailable", requestId: request.requestId, reason: "orchestrate_unavailable" });
    expect(sentTypes(port)).toEqual(["ui_ready", "user_message", "ui_ready"]);
  });

  it("already-ready tab sends an atomic first message", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), orchestration: { enabled: false, available: true }, orchestrationProtocol: { version: 1, hostIncarnation: "host", connectionId: "conn", atomicSubmit: true, correlatedToggle: true } });

    registry.queueInitialPrompt("tab-a", "hi there", undefined, undefined, undefined, undefined, undefined, true);

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
    expect(port.sent[1]).toEqual(expect.objectContaining({ type: "user_message", orchestrate: "enable", connectionId: "conn" }));
  });

  it("no orchestrate flag: no set_orchestrate is sent (the ordinary first message is unchanged)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });
});

describe("tab-registry — queueInitialPrompt core reasoning-effort seam", () => {
  /** Filters port.sent down to just the message `type`s, in send order. */
  function sentTypes(port: FakeMessagePort): string[] {
    return port.sent.map((m) => (m as { type: string }).type);
  }

  it("sends set_reasoning_effort — core's OWN message, not set_engine_effort — before the initial user_message", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, undefined, undefined, "high");
    expect(sentTypes(port)).toEqual(["ui_ready"]); // not dispatched yet

    port.emit(HOST_READY("/ws/a", "sess-a")); // core wire: no reasoningEffort field ⇒ "off"

    expect(sentTypes(port)).toEqual(["ui_ready", "set_reasoning_effort", "user_message"]);
    expect(port.sent[1]).toEqual({ type: "set_reasoning_effort", effort: "high" });
  });

  it("sends it AFTER a model switch, so the host validates the level against the model actually active by then", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", "glm-5.2", "plan", undefined, undefined, "max");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "set_mode", "set_model", "set_reasoning_effort", "user_message"]);
  });

  it("sends explicit effort after a model change even when it equals the old model's boot effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "hello", "model-b", undefined, undefined, undefined, "high");
    port.emit({...HOST_READY("/ws/a", "sess-a"), reasoningEffort:"high"});
    expect(sentTypes(port)).toEqual(["ui_ready", "set_model", "set_reasoning_effort", "user_message"]);
  });

  it("sends nothing when the pick already equals the host's boot effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, undefined, undefined, "off");
    port.emit(HOST_READY("/ws/a", "sess-a")); // absent field ⇒ "off"

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("drops a level outside core's closed vocabulary instead of putting it on the wire", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there", undefined, undefined, undefined, undefined, "turbo");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);
  });

  it("already-ready shortcut: compares against the tab's live reasoning effort", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "reasoning_effort_changed", effort: "high" });
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "same level", undefined, undefined, undefined, undefined, "high");
    expect(sentTypes(port)).toEqual(["ui_ready", "user_message"]);

    registry.queueInitialPrompt("tab-a", "new level", undefined, undefined, undefined, undefined, "max");
    expect(sentTypes(port)).toEqual(["ui_ready", "user_message", "set_reasoning_effort", "user_message"]);
  });
});

describe("tab-registry — queueInitialPrompt images", () => {
  const IMAGE = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };

  it("holds an initial draft submitted after port close without posting or resending", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port));
    port.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    port.close();
    expect(registry.getStore("tab-a")!.getState().connection).not.toBe("ready");
    registry.queueInitialPrompt("tab-a","look",undefined,"plan",undefined,[IMAGE],undefined,true);
    expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
    expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],orchestrate:"enable",requiresRestore:true}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    replacement.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
  });

  it.each([true,false])("retains an initial message with attachment as unknown when close races its post (orchestrate=%s)", (orchestrate) => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port));
    port.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true, orchestration: { enabled: false, available: true }, orchestrationProtocol: { version: 1, hostIncarnation: "host", connectionId: "conn", atomicSubmit: true, correlatedToggle: true }});
    const post = port.postMessage.bind(port);
    vi.spyOn(port,"postMessage").mockImplementation(message => { post(message); if ((message as {type:string}).type === "user_message") port.close(); });
    registry.queueInitialPrompt("tab-a","look",undefined,undefined,undefined,[IMAGE],undefined,orchestrate);
    const state = registry.getStore("tab-a")!.getState();
    expect(state.connection).not.toBe("ready");
    expect(state.orchestrationDeliveries).toMatchObject([{text:"look",images:[IMAGE],status:"unknown",...(orchestrate ? {orchestrate:"enable"} : {})}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    replacement.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
    expect(registry.getStore("tab-a")!.getState().orchestrationDeliveries[0]?.status).toBe("unknown");
  });

  it("retains the initial draft as unknown when postMessage throws", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port));
    port.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    vi.spyOn(port,"postMessage").mockImplementation(message => { if ((message as {type:string}).type === "user_message") throw new Error("closed"); });
    expect(() => registry.queueInitialPrompt("tab-a","look",undefined,undefined,undefined,[IMAGE])).not.toThrow();
    const state = registry.getStore("tab-a")!.getState();
    expect(state.connection).not.toBe("ready");
    expect(state.orchestrationDeliveries).toMatchObject([{text:"look",images:[IMAGE],status:"unknown"}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    replacement.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
  });

  it("holds an initial draft if the port closes before host_ready", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port));
    registry.queueInitialPrompt("tab-a","look",undefined,undefined,undefined,[IMAGE]);
    port.close();
    expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],requiresRestore:true}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    replacement.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
  });

  it("holds a queued user prompt for explicit restore when its port closes during send", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port));
    port.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    const post = port.postMessage.bind(port);
    vi.spyOn(port,"postMessage").mockImplementation(message => {post(message); if ((message as {type:string}).type === "user_message") port.close();});
    const store = registry.getStore("tab-a")!;
    store.getState().enqueuePrompt({text:"queued",images:[IMAGE]});
    const sent = port.sent.find(message => (message as {type:string}).type === "user_message") as {requestId:string};
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"queued",images:[IMAGE],status:"unknown"}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    replacement.emit({...HOST_READY("/ws/a","sess-a"),imageInput:true});
    store.getState().resumeQueue();
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"queued",images:[IMAGE],status:"unknown"}]);
  });

  it("retains an unsupported orchestrated first message with its image and settings without sending text", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "look", undefined, "plan", undefined, [IMAGE], undefined, true);
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), imageInput: false });
    expect(port.sent.map(m => (m as {type:string}).type)).toEqual(["ui_ready"]);
    const state = registry.getStore("tab-a")!.getState();
    expect(state.promptQueue).toMatchObject([{text:"look",images:[IMAGE],orchestrate:"enable"}]);
    expect(state.takeQueueHead("retry")).toBeNull();
  });

  it.each([true, false, undefined])("waits for selected model image capability %s before dispatch", (accepts) => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "look", "selected", "plan", undefined, [IMAGE], "high");
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), imageInput: accepts === true ? false : true });
    const request = port.sent.find((m) => (m as {type:string}).type === "set_model") as {requestId:string};
    expect(request.requestId).toBeTruthy();
    expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
    port.emit({type:"model_changed",requestId:request.requestId,model:"selected",reasoningEffort:"off", ...(accepts === undefined ? {} : {imageInput:accepts})});
    if (accepts === true) {
      expect(port.sent).toContainEqual(expect.objectContaining({type:"user_message",text:"look",images:[IMAGE.attachment]}));
      expect(port.sent).toContainEqual(expect.objectContaining({type:"set_mode",mode:"plan"}));
      expect(port.sent).toContainEqual(expect.objectContaining({type:"set_reasoning_effort",effort:"high"}));
    } else {
      expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
      expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],requiresRestore:true,initialPicks:{model:"selected",mode:"plan",reasoningEffort:"high"}}]);
    }
  });

  it("cancels the staged initial prompt before a newer model choice and ignores the old ack", () => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "look", "model-a", "plan", "high", [IMAGE], "high");
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), imageInput:true });
    const first = port.sent[1] as {type:string;model:string;requestId:string};
    expect(first).toMatchObject({type:"set_model",model:"model-a"});
    registry.sendToTab("tab-a", {type:"set_model",model:"model-b",requestId:"b"});
    expect(port.sent[2]).toMatchObject({type:"set_model",model:"model-b",requestId:"b"});
    port.emit({type:"model_changed",requestId:first.requestId,model:"model-a",reasoningEffort:"off",imageInput:true});
    port.emit({type:"model_changed",requestId:"b",model:"model-b",reasoningEffort:"off",imageInput:true});
    expect(port.sent.map(m => (m as {type:string}).type)).toEqual(["ui_ready","set_model","set_model"]);
    expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],requiresRestore:true,initialPicks:{model:"model-a",mode:"plan",effort:"high",reasoningEffort:"high"}}]);
  });

  it("stages only model selection before an unsupported image verdict", () => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    registry.queueInitialPrompt("tab-a", "look", "selected", "plan", "high", [IMAGE], "high", true);
    port.emit({ ...HOST_READY("/ws/a", "sess-a"), imageInput:true, orchestration:{enabled:false,available:true,posture:"off"}, orchestrationProtocol:{version:1,hostIncarnation:"host",connectionId:"conn",atomicSubmit:true,correlatedToggle:true} });
    const request = port.sent[1] as {requestId:string};
    port.emit({type:"model_changed",requestId:request.requestId,model:"selected",reasoningEffort:"high",imageInput:false});
    expect(registry.getStore("tab-a")!.getState()).toMatchObject({model:"selected",reasoningEffort:"high",notice:{kind:"image_attach_rejected",text:expect.stringContaining("Model switched to selected; effective reasoning effort is high.")}});
    expect(port.sent.map(m => (m as {type:string}).type)).toEqual(["ui_ready","set_model"]);
    expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],orchestrate:"enable",initialPicks:{model:"selected",mode:"plan",effort:"high",reasoningEffort:"high"}}]);
  });

  it("retains the initial draft on model timeout and ignores a late acknowledgement", () => {
    vi.useFakeTimers();
    try {
      const { registry } = createTestRegistry(createTabsStore());
      const port = new FakeMessagePort();
      registry.registerPort("tab-a", "/ws/a", asPort(port));
      registry.queueInitialPrompt("tab-a", "look", "selected", "plan", undefined, [IMAGE], "high");
      port.emit({ ...HOST_READY("/ws/a", "sess-a"), imageInput:true });
      const request = port.sent.find((m) => (m as {type:string}).type === "set_model") as {requestId:string};
      vi.advanceTimersByTime(10_000);
      port.emit({type:"model_changed",requestId:request.requestId,model:"selected",reasoningEffort:"off",imageInput:true});
      expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
      expect(registry.getStore("tab-a")!.getState().promptQueue).toMatchObject([{text:"look",images:[IMAGE],requiresRestore:true,initialPicks:{model:"selected",mode:"plan",reasoningEffort:"high"}}]);
    } finally { vi.useRealTimers(); }
  });

  it("delivers images on the first user_message and records them via recordSentMessage when the boot model accepts them", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "look at this", undefined, undefined, undefined, [IMAGE]);
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: true }));

    const userMessage = port.sent[1] as { type: string; text: string; images?: unknown[] };
    expect(userMessage).toMatchObject({ type: "user_message", text: "look at this", images: [IMAGE.attachment] });
    expect(registry.getStore("tab-a")?.getState().lastSentMessage).toEqual({ text: "look at this", images: [IMAGE] });

    const transcript = registry.getStore("tab-a")?.getState().transcript ?? [];
    // the live echo carries the attachments on the
    // block (thumbnails render) — raw text, no "[1 image attached]" badge.
    expect(findBlock(transcript, "user_text")?.text).toBe("look at this");
    expect(findBlock(transcript, "user_text")?.images).toEqual([IMAGE.attachment]);
  });

  it("retains the whole initial draft when the boot model cannot accept images", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "look at this", undefined, undefined, undefined, [IMAGE]);
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: false }));

    expect(port.sent.map(m => (m as {type:string}).type)).toEqual(["ui_ready"]);
    expect(registry.getStore("tab-a")?.getState().promptQueue).toMatchObject([{text:"look at this",images:[IMAGE],requiresRestore:true}]);
    expect(registry.getStore("tab-a")?.getState().notice).toEqual({
      kind: "image_attach_rejected",
      text: MODEL_IMAGE_ATTACH_BLOCKED_TEXT,
    });

    const transcript = registry.getStore("tab-a")?.getState().transcript ?? [];
    expect(findBlock(transcript, "user_text")).toBeUndefined();
  });

  it("slice D: a configured recognizer fallback on the boot host_ready delivers images to a blind model instead of honestly blocking them", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "look at this", undefined, undefined, undefined, [IMAGE]);
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: false, imageFallback: true }));

    const userMessage = port.sent[1] as { type: string; text: string; images?: unknown[] };
    expect(userMessage).toMatchObject({ type: "user_message", text: "look at this", images: [IMAGE.attachment] });
    expect(registry.getStore("tab-a")?.getState().notice).toBeNull();
  });

  it("no images passed: user_message carries no images field (current behavior preserved)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    registry.queueInitialPrompt("tab-a", "hello there");
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: true }));

    const userMessage = port.sent[1] as { type: string; images?: unknown[] };
    expect(userMessage.images).toBeUndefined();
  });

  it("already-ready shortcut: honest block applies against the tab's LIVE imageInput field too", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: false }));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "look at this", undefined, undefined, undefined, [IMAGE]);

    expect(port.sent.map(m => (m as {type:string}).type)).toEqual(["ui_ready"]);
    expect(registry.getStore("tab-a")?.getState().promptQueue).toMatchObject([{text:"look at this",images:[IMAGE],requiresRestore:true}]);
    expect(registry.getStore("tab-a")?.getState().notice).toEqual({
      kind: "image_attach_rejected",
      text: MODEL_IMAGE_ATTACH_BLOCKED_TEXT,
    });
  });

  // slice D: mirrors the boot-time test above, but through the
  // already-ready shortcut, which reads the tab's LIVE store field
  // (`state.imageFallback`) rather than the host_ready message directly —
  // depends on store.ts carrying the `imageFallback` slot off `host_ready`
  // (slice D's store.ts half, gated separately).
  it("slice D: already-ready shortcut honors a configured recognizer fallback off the tab's LIVE state too", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(CODEX_HOST_READY("/ws/a", "sess-a", { imageInput: false, imageFallback: true }));
    expect(registry.getStore("tab-a")?.getState().connection).toBe("ready");

    registry.queueInitialPrompt("tab-a", "look at this", undefined, undefined, undefined, [IMAGE]);

    const userMessage = port.sent[1] as { type: string; text: string; images?: unknown[] };
    expect(userMessage).toMatchObject({ type: "user_message", text: "look at this", images: [IMAGE.attachment] });
    expect(registry.getStore("tab-a")?.getState().notice).toBeNull();
  });
});

describe("tab-registry — ready host connection identity", () => {
  it("rejects a closed port before a host-exit envelope and distinguishes a replacement", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const first = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(first));
    first.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    const initial = registry.getLiveHostConnection("tab-a",store);
    expect(initial).not.toBeNull();
    store.getState().recordSentMessage("task",[],"req-a","enable");
    first.close();
    expect(store.getState().orchestrationDeliveries[0]?.status).toBe("unknown");
    expect(registry.getLiveHostConnection("tab-a",store)).toBeNull();
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement));
    expect(registry.getLiveHostConnection("tab-a",store)).toBeNull();
    replacement.emit(HOST_READY("/ws/a","sess-a"));
    const current = registry.getLiveHostConnection("tab-a",store);
    expect(current).not.toBeNull();
    expect(current).not.toBe(initial);
  });
});

describe("tab-registry — prompt-queue drainer (slice P7.14 · F15)", () => {
  it("retains a recovery draft if its ancestor starts during dispatch before the post", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    store.setState({orchestrationDeliveries:[{requestId:"ancestor",text:"original",images:[],status:"unknown",restored:false,reviewed:true}]});
    let injected = false;
    const unsubscribe = store.subscribe(state => {
      if (!injected && state.queueInFlight?.item.recoverySourceId === "ancestor" && state.orchestrationDeliveries.some(item => item.parentRequestId === "ancestor" && item.status === "pending")) {
        injected = true; port.emit({type:"turn_started",requestId:"ancestor",turnId:"late"});
      }
    });
    try {
      store.getState().enqueuePrompt({text:"edited",images:[],trackDelivery:true,recoverySourceId:"ancestor",initialPicks:{}});
      expect(injected).toBe(true);
      expect(userMessages(port)).toHaveLength(0);
      expect(store.getState().promptQueue).toMatchObject([{text:"edited",recoverySourceId:"ancestor",requiresRestore:true}]);
      expect(store.getState().orchestrationDeliveries).toHaveLength(1);
      expect(store.getState().transcript.some(block => block.kind === "user_text" && block.text === "edited")).toBe(false);
    } finally {unsubscribe();}
  });

  it("cancels a system retry if another attempt conflicts during dispatch before the post", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    store.setState({orchestrationDeliveries:[{requestId:"old",text:"report",images:[],origin:"system",originId:"same",status:"rejected",restored:false,reviewed:false},{requestId:"selected",text:"report",images:[],origin:"system",originId:"same",status:"rejected",restored:false,reviewed:false}]});
    let injected = false;
    const unsubscribe = store.subscribe(state => {
      const pending = state.queueInFlight;
      if (!injected && pending?.item.retryOf === "selected" && state.transcript.some(block => block.kind === "user_text" && block.id === pending.requestId)) {
        injected = true; port.emit({type:"turn_started",requestId:"old",turnId:"late"});
      }
    });
    try {
      store.getState().retryRejectedSystemDelivery("selected");
      expect(injected).toBe(true); expect(userMessages(port)).toHaveLength(0);
      expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"conflict"});
      expect(store.getState().queueInFlight).toBeNull();
      expect(store.getState().transcript.some(block => block.kind === "user_text" && block.text === "report")).toBe(false);
    } finally {unsubscribe();}
  });

  it("blocks another attempt for the same report once an explicit retry starts", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    store.setState({orchestrationDeliveries:[{requestId:"old-a",text:"report",images:[],origin:"system",originId:"same",status:"rejected",restored:false,reviewed:false},{requestId:"old-b",text:"report",images:[],origin:"system",originId:"same",status:"rejected",restored:false,reviewed:false}]});
    store.getState().retryRejectedSystemDelivery("old-a");
    const sent = userMessages(port)[0]!;
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"old-a"},{requestId:"old-b"},{requestId:sent.requestId,originId:"same",status:"pending"}]);
    port.emit({type:"turn_started",requestId:sent.requestId,turnId:"started-retry"});
    store.getState().retryRejectedSystemDelivery("old-b");
    expect(store.getState().orchestrationDeliveries[2]).toMatchObject({requestId:sent.requestId,status:"started"});
    expect(store.getState().promptQueue).toEqual([]); expect(userMessages(port)).toHaveLength(1);
  });
  it("tracks a queued edited recovery as its own delivery after disconnect", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"turn_started",requestId:"running",turnId:"t1"});
    const image = {name:"retry.png",sizeBytes:1,attachment:{mediaType:"image/png" as const,data:"YQ=="}};
    store.getState().enqueuePrompt({text:"edited queued retry",images:[image],trackDelivery:true,initialPicks:{}});
    port.emit({type:"agent_event",turnId:"t1",event:{type:"loop_end",reason:"completed",turns:1}});
    const sent = userMessages(port)[0]!;
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"edited queued retry",images:[image],status:"pending"}]);
    store.getState().clearQueue();
    expect(store.getState().queueInFlight?.requestId).toBe(sent.requestId);
    port.close();
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"edited queued retry",images:[image],status:"unknown"}]);
    const replacement = new FakeMessagePort(); registry.registerPort("tab-a","/ws/a",asPort(replacement)); replacement.emit(HOST_READY("/ws/a","sess-a"));
    expect(userMessages(replacement)).toHaveLength(0);
  });

  it("clears a tracked queue slot on rejection without duplicating its delivery", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    store.getState().enqueuePrompt({text:"edited retry",images:[],trackDelivery:true,initialPicks:{}});
    const sent = userMessages(port)[0]!;
    port.emit({type:"turn_rejected",requestId:sent.requestId,reason:"busy"});
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"edited retry",status:"rejected"}]);
    expect(userMessages(port)).toHaveLength(1);
  });
  it("retries a system report after a posture refusal", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({ type: "child_report", id: "report-1", text: "report" });
    const first = userMessages(port)[0]!;
    port.emit({ type: "user_message_unavailable", requestId: first.requestId, reason: "posture_unavailable" });
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({ status: "rejected", origin: "system" });
    store.getState().retryRejectedSystemDelivery(first.requestId);
    expect(userMessages(port)).toHaveLength(2);
    expect(userMessages(port)[1]).toMatchObject({ text: "report", origin: "system" });
  });
  it("does not auto-retry a rejected system report and retries once only on explicit request", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"child_report",id:"report-1",text:"report"});
    const first = userMessages(port)[0]!;
    port.emit({type:"turn_rejected",requestId:first.requestId,reason:"busy"});
    expect(userMessages(port)).toHaveLength(1);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:first.requestId,origin:"system",originId:"report-1",status:"rejected"}]);
    port.emit({type:"child_report",id:"report-1",text:"report"});
    expect(userMessages(port)).toHaveLength(1);
    store.getState().retryRejectedSystemDelivery(first.requestId);
    store.getState().retryRejectedSystemDelivery(first.requestId);
    expect(userMessages(port)).toHaveLength(2);
    const second = userMessages(port)[1]!;
    expect(second).toMatchObject({text:"report",origin:"system"});
    expect(second.requestId).not.toBe(first.requestId);
    expect(store.getState().queueInFlight?.item.originId).toBe("report-1");
    port.emit({type:"turn_rejected",requestId:second.requestId,reason:"busy"});
    expect(userMessages(port)).toHaveLength(2);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:first.requestId,retryQueued:true},{requestId:second.requestId,originId:"report-1",status:"rejected"}]);
  });

  it("allows a different system report to proceed after a rejection", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    port.emit({type:"child_report",id:"report-1",text:"first"}); const first = userMessages(port)[0]!;
    port.emit({type:"turn_rejected",requestId:first.requestId,reason:"busy"});
    port.emit({type:"child_report",id:"report-2",text:"second"});
    expect(userMessages(port).map(message => message.text)).toEqual(["first","second"]);
    expect(registry.getStore("tab-a")!.getState().queueInFlight?.item.originId).toBe("report-2");
  });

  it("allows manual system retry after a late rejection, never for unknown delivery", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"child_report",id:"report-1",text:"report"});
    const first = userMessages(port)[0]!; port.close();
    const replacement = new FakeMessagePort(); registry.registerPort("tab-a","/ws/a",asPort(replacement)); replacement.emit(HOST_READY("/ws/a","sess-a"));
    store.getState().retryRejectedSystemDelivery(first.requestId);
    expect(userMessages(replacement)).toHaveLength(0);
    replacement.emit({type:"turn_rejected",requestId:first.requestId,reason:"busy"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({requestId:first.requestId,originId:"report-1",status:"rejected"});
    expect(userMessages(replacement)).toHaveLength(0);
    store.getState().retryRejectedSystemDelivery(first.requestId);
    expect(userMessages(replacement)).toMatchObject([{text:"report",origin:"system"}]);
    expect(store.getState().queueInFlight?.item.originId).toBe("report-1");
    const second = userMessages(replacement)[0]!;
    store.getState().clearQueue();
    expect(store.getState().queueInFlight?.requestId).toBe(second.requestId);
    replacement.close();
    expect(store.getState().orchestrationDeliveries[1]).toMatchObject({requestId:second.requestId,originId:"report-1",status:"unknown"});
    const next = new FakeMessagePort(); registry.registerPort("tab-a","/ws/a",asPort(next)); next.emit(HOST_READY("/ws/a","sess-a"));
    store.getState().retryRejectedSystemDelivery(second.requestId);
    expect(userMessages(next)).toHaveLength(0);
    next.emit({type:"turn_rejected",requestId:second.requestId,reason:"busy"});
    store.getState().retryRejectedSystemDelivery(second.requestId);
    expect(userMessages(next)).toMatchObject([{text:"report",origin:"system"}]);
  });

  it("cancels a queued system retry on late conflicting acceptance or disconnection", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"child_report",id:"report-1",text:"report"});
    const first = userMessages(port)[0]!; port.emit({type:"turn_rejected",requestId:first.requestId,reason:"busy"});
    port.emit({type:"turn_started",requestId:"other",turnId:"other-turn"});
    store.getState().retryRejectedSystemDelivery(first.requestId);
    expect(store.getState().promptQueue).toMatchObject([{retryOf:first.requestId,originId:"report-1"}]);
    port.emit({type:"turn_started",requestId:first.requestId,turnId:"late"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"conflict"});
    expect(store.getState().promptQueue).toEqual([]);
    port.emit({type:"agent_event",turnId:"late",event:{type:"loop_end",reason:"completed",turns:1}});
    expect(userMessages(port)).toHaveLength(1);
  });

  it("does not auto-send a requested system retry that was still queued at disconnect", () => {
    const {registry} = createTestRegistry(createTabsStore()); const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"child_report",id:"report-1",text:"report"}); const first = userMessages(port)[0]!;
    port.emit({type:"turn_rejected",requestId:first.requestId,reason:"busy"});
    port.emit({type:"turn_started",requestId:"other",turnId:"other-turn"});
    store.getState().retryRejectedSystemDelivery(first.requestId); port.close();
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"rejected",retryQueued:false});
    const replacement = new FakeMessagePort(); registry.registerPort("tab-a","/ws/a",asPort(replacement)); replacement.emit(HOST_READY("/ws/a","sess-a"));
    expect(userMessages(replacement)).toHaveLength(0);
  });
  it("drains a requeued steer with its original wire id and then advances to the next item", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"turn_started",requestId:"running",turnId:"t1"});
    store.getState().recordPendingSteer("steer-original","steer task",undefined,{text:"steer task",images:[]});
    store.getState().markUiSteer("steer-original");
    port.emit({type:"steer_requeued",requestId:"steer-original",text:"steer task",reason:"stopped"});
    store.getState().enqueuePrompt({text:"next task",images:[]});
    port.emit({type:"agent_event",turnId:"t1",event:{type:"loop_end",reason:"completed",turns:1}});
    expect(userMessages(port)).toMatchObject([{requestId:"steer-original",text:"steer task"}]);
    expect(store.getState().queueInFlight?.requestId).toBe("steer-original");
    port.emit({type:"turn_started",requestId:"steer-original",turnId:"t2"});
    port.emit({type:"agent_event",turnId:"t2",event:{type:"loop_end",reason:"completed",turns:1}});
    expect(userMessages(port).map(message => message.text)).toEqual(["steer task","next task"]);
  });

  it("does not redeliver an unknown system report on reconnect or child-report replay, while later reports proceed", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    port.emit({type:"child_report",id:"report-1",text:"first report"});
    const sent = userMessages(port)[0]!;
    expect(sent).toMatchObject({text:"first report",origin:"system"});
    port.close();
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,origin:"system",originId:"report-1",text:"first report",status:"unknown"}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement)); replacement.emit(HOST_READY("/ws/a","sess-a"));
    replacement.emit({type:"child_report",id:"report-1",text:"first report"});
    expect(userMessages(replacement)).toHaveLength(0);
    replacement.emit({type:"child_report",id:"report-2",text:"second report"});
    expect(userMessages(replacement)).toMatchObject([{text:"second report",origin:"system"}]);
    replacement.emit({type:"turn_started",requestId:sent.requestId,turnId:"late-report"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({requestId:sent.requestId,status:"started"});
  });

  it("correlates a late queued-user turn_started after disconnect and does not resend the task", () => {
    const {registry} = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(port)); port.emit(HOST_READY("/ws/a","sess-a"));
    const store = registry.getStore("tab-a")!;
    store.getState().enqueuePrompt({text:"queued user",images:[]});
    const sent = userMessages(port)[0]!;
    store.getState().enqueuePrompt({text:"next",images:[]});
    port.close();
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:sent.requestId,text:"queued user",status:"unknown"}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("tab-a","/ws/a",asPort(replacement)); replacement.emit(HOST_READY("/ws/a","sess-a"));
    replacement.emit({type:"turn_started",requestId:sent.requestId,turnId:"late-user"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({requestId:sent.requestId,status:"started"});
    expect(store.getState().promptQueue.map(item => item.text)).toEqual(["next"]);
    replacement.emit({type:"agent_event",turnId:"late-user",event:{type:"loop_end",reason:"completed",turns:1}});
    store.getState().resumeQueue();
    expect(userMessages(replacement).map(message => message.text)).toEqual(["next"]);
  });
  it("delivers system reports behind a held initial draft through the real subscriber", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;
    store.getState().enqueuePrompt({text:"held",images:[],requiresRestore:true});
    store.getState().enqueuePrompt({text:"report",images:[],origin:"system",originId:"report-id"});
    expect(port.sent).toContainEqual(expect.objectContaining({type:"user_message",text:"report",origin:"system"}));
    expect(store.getState().promptQueue).toMatchObject([{text:"held",requiresRestore:true}]);
  });
  it("holds an actively edited queue item but delivers system reports, then sends the saved edit", () => {
    const { registry } = createTestRegistry(createTabsStore());
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;
    store.setState({queuePaused:true});
    const id = store.getState().enqueuePrompt({text:"original",images:[]});
    store.setState({queueEditDraft:{id,text:"unsaved edit"},queuePaused:false});
    expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message"}));
    store.getState().enqueuePrompt({text:"system report",images:[],origin:"system",originId:"report"});
    expect(port.sent).toContainEqual(expect.objectContaining({type:"user_message",text:"system report"}));
    expect(store.getState().queueEditDraft).toEqual({id,text:"unsaved edit"});
    // Acknowledgement frees the in-flight system report; the edit still holds.
    const sent = port.sent.find(m => (m as {type:string}).type === "user_message") as {requestId:string};
    port.emit({type:"turn_started",turnId:"report-turn",requestId:sent.requestId});
    port.emit({type:"agent_event",turnId:"report-turn",event:{type:"loop_end",reason:"completed",turns:1}});
    expect(port.sent).not.toContainEqual(expect.objectContaining({type:"user_message",text:"original"}));
    store.getState().editQueuedPrompt(id,"saved edit");
    expect(port.sent).toContainEqual(expect.objectContaining({type:"user_message",text:"saved edit"}));
  });

  /** Filters port.sent down to the user_message drains (skips the ui_ready handshake). */
  function userMessages(port: FakeMessagePort): Array<{ requestId: string; text: string; images?: unknown[] }> {
    return port.sent.filter((m) => (m as { type: string }).type === "user_message") as Array<{
      requestId: string;
      text: string;
      images?: unknown[];
    }>;
  }

  it("drains exactly one queued prompt per turn-end, FIFO, gated by inFlight (re-entrancy safe)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    // A turn is running → enqueued prompts are held, not drained.
    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.getState().enqueuePrompt({ text: "b", images: [] });
    expect(userMessages(port)).toHaveLength(0);

    // Turn ends cleanly → the drainer dispatches exactly ONE (the head "a").
    // Two enqueued items, one turn-end, one dispatch — proves the inFlight gate.
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(userMessages(port).map((m) => m.text)).toEqual(["a"]);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["b"]);
    expect(store.getState().queueInFlight).not.toBeNull();
    // The drained item's transcript echo was appended (byte-parity with a normal send).
    expect(findBlock(store.getState().transcript, "user_text")?.text).toBe("a");

    // Host acks the drain (turn_started for ITS requestId) → inFlight clears; that
    // turn then ends → "b" drains. The wire requestId of the drain matches the echo.
    const drainReq = userMessages(port)[0]!.requestId;
    expect(findBlock(store.getState().transcript, "user_text")?.id).toBe(drainReq);
    port.emit({ type: "turn_started", requestId: drainReq, turnId: "t2" });
    expect(store.getState().queueInFlight).toBeNull();
    port.emit({ type: "agent_event", turnId: "t2", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(userMessages(port).map((m) => m.text)).toEqual(["a", "b"]);
    expect(store.getState().promptQueue).toHaveLength(0);
  });

  it("a manual compaction holds the queue exactly like a turn — the drain waits for compaction_end", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    // No turn is open — this is the between-turns window a manual compaction
    // runs in; the host tags it with its MANUAL_COMPACTION_TURN_ID sentinel.
    port.emit({
      type: "agent_event",
      turnId: "manual-compaction",
      event: { type: "compaction_start", trigger: "manual" },
    });
    expect(store.getState().turn.status).toBe("compacting");

    store.getState().enqueuePrompt({ text: "a", images: [] });
    expect(userMessages(port)).toHaveLength(0);

    port.emit({
      type: "agent_event",
      turnId: "manual-compaction",
      event: { type: "compaction_end", ok: true, preTokens: 100, postTokens: 20, durationMs: 5 },
    });
    expect(userMessages(port).map((m) => m.text)).toEqual(["a"]);
  });

  it("W8: records the drained item's text+images as lastSentMessage on dispatch", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;
    const image = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };

    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "with image", images: [image] });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    expect(store.getState().lastSentMessage).toEqual({ text: "with image", images: [image] });
  });

  // Regression (P7.14/F15 W1 fix): the drainer subscription fires SYNCHRONOUSLY
  // inside each store set(). A non-"completed" loop_end must flip the turn to
  // idle AND pause the queue in ONE atomic set(), or the drainer observes the
  // idle+unpaused intermediate and silently dispatches a queued prompt after a
  // cancelled/errored/max_turns end — the exact "don't send silently" anomaly.
  // (These assert on the drainer's reaction, which is why store.test.ts's
  // final-state assertions missed the two-set() bug: with one queued item the
  // premature drain empties the queue, so the pause branch never even runs and
  // queuePaused stays false while the item has already gone out on the wire.)
  for (const reason of ["cancelled", "error", "max_turns"] as const) {
    it(`does NOT drain and pauses when the turn ends "${reason}" with a queued prompt (anomalous end)`, () => {
      const tabsStore = createTabsStore();
      const { registry } = createTestRegistry(tabsStore);
      const port = new FakeMessagePort();
      registry.registerPort("tab-a", "/ws/a", asPort(port));
      port.emit(HOST_READY("/ws/a", "sess-a"));
      const store = registry.getStore("tab-a")!;

      // A user turn is running with exactly one prompt queued behind it and
      // no in-flight drain (the precise state the two-set() bug drained from).
      port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
      store.getState().enqueuePrompt({ text: "held", images: [] });
      expect(store.getState().queueInFlight).toBeNull();

      port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason, turns: 1 } });

      // The synchronous drainer never fired: no user_message went out, the
      // queue is paused, and the head is untouched (still at the front).
      expect(userMessages(port)).toHaveLength(0);
      expect(store.getState().queuePaused).toBe(true);
      expect(store.getState().queueInFlight).toBeNull();
      expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["held"]);

      // Resume re-enables the drainer, which now dispatches the held prompt.
      store.getState().resumeQueue();
      expect(userMessages(port).map((m) => m.text)).toEqual(["held"]);
    });
  }

  it('a "completed" turn-end with a queued prompt drains exactly one and does NOT pause', () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "go", images: [] });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    // Clean completion is the drain trigger: exactly one leaves, queue stays unpaused.
    expect(userMessages(port).map((m) => m.text)).toEqual(["go"]);
    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().queueInFlight).not.toBeNull();
  });

  it("an enqueue while the turn is already idle drains immediately (turn-end/enqueue race, §2.2b)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));

    registry.getStore("tab-a")!.getState().enqueuePrompt({ text: "now", images: [] });

    expect(userMessages(port).map((m) => m.text)).toEqual(["now"]);
  });

  // slice 1: a detached child's terminal report reaches the renderer
  // as a `child_report` HostToUiMessage (store.ts's applyHostMessage calls
  // enqueuePrompt for it) — proving end-to-end that an idle parent's own
  // EXISTING queue-drainer opens a brand-new turn for it, with no bespoke
  // turn-start path added anywhere in this stack.
  /** Filters port.sent down to child_report_ack sends. */
  function reportAcks(port: FakeMessagePort): Array<{ id: string }> {
    return (port.sent.filter((m) => (m as { type: string }).type === "child_report_ack") as Array<{ id: string }>).map(
      (m) => ({ id: m.id }),
    );
  }

  it("coalesces reports accumulated during a turn, retaining every id through reconnect", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key) ?? null, removeItem: (key: string) => data.delete(key) });
    try {
      const registry = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort();
      registry.registerPort("batch", "/ws", asPort(port));
      port.emit(HOST_READY("/ws", "sess"));
      port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
      for (const id of ["a", "b", "c"]) port.emit({ type: "child_report", id, text: `<task-notification>${id}</task-notification>` });
      expect(reportAcks(port)).toEqual([{id:"a"},{id:"b"},{id:"c"}]);
      port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
      expect(userMessages(port).map(item => item.text)).toEqual(["<task-notification>a</task-notification>\n\n<task-notification>b</task-notification>\n\n<task-notification>c</task-notification>"]);
      const sent = userMessages(port)[0]!;
      port.emit({ type: "turn_started", requestId: sent.requestId, turnId: "t2" });
      const restored = createTestRegistry(createTabsStore()).registry;
      const replacement = new FakeMessagePort();
      restored.registerPort("batch", "/ws", asPort(replacement));
      replacement.emit(HOST_READY("/ws", "sess"));
      for (const id of ["a", "b", "c"]) replacement.emit({ type: "child_report", id, text: id });
      expect(userMessages(replacement)).toHaveLength(0);
      expect(restored.getStore("batch")!.getState().promptQueue).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("does not coalesce across a human message", () => {
    const registry = createTestRegistry(createTabsStore()).registry;
    const port = new FakeMessagePort();
    registry.registerPort("ordering", "/ws", asPort(port));
    port.emit(HOST_READY("/ws", "sess"));
    port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
    port.emit({ type: "child_report", id: "a", text: "A" });
    registry.getStore("ordering")!.getState().enqueuePrompt({text:"human",images:[]});
    port.emit({ type: "child_report", id: "b", text: "B" });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(userMessages(port).map(item => item.text)).toEqual(["A"]);
    expect(registry.getStore("ordering")!.getState().promptQueue.map(item => item.text)).toEqual(["human", "B"]);
  });

  it("returns every original report when recovery storage fails before sending", () => {
    let fail = false;
    vi.stubGlobal("sessionStorage", { setItem: () => { if (fail) throw new Error("full"); }, getItem: () => null, removeItem: () => {} });
    try {
      const registry = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort();
      registry.registerPort("failure", "/ws", asPort(port));
      port.emit(HOST_READY("/ws", "sess"));
      port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
      port.emit({ type: "child_report", id: "a", text: "A" });
      port.emit({ type: "child_report", id: "b", text: "B" });
      fail = true;
      port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
      expect(userMessages(port)).toHaveLength(0);
      expect(registry.getStore("failure")!.getState().promptQueue.map(item => [item.originId, item.text])).toEqual([["a", "A"], ["b", "B"]]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("retains an ambiguous send as one unknown batch and deduplicates every report on reconnect", () => {
    const registry = createTestRegistry(createTabsStore()).registry;
    const port = new FakeMessagePort();
    registry.registerPort("unknown-batch", "/ws", asPort(port));
    port.emit(HOST_READY("/ws", "sess"));
    port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
    port.emit({ type: "child_report", id: "a", text: "A" });
    port.emit({ type: "child_report", id: "b", text: "B" });
    vi.spyOn(port, "postMessage").mockImplementation(message => {
      if ((message as {type:string}).type === "user_message") throw new Error("ambiguous transport failure");
    });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    const state = registry.getStore("unknown-batch")!.getState();
    expect(state.orchestrationDeliveries).toMatchObject([{status:"unknown", text:"A\n\nB", systemItems:[{originId:"a"},{originId:"b"}]}]);
    const replacement = new FakeMessagePort();
    registry.registerPort("unknown-batch", "/ws", asPort(replacement));
    replacement.emit(HOST_READY("/ws", "sess"));
    replacement.emit({ type: "child_report", id: "a", text: "A" });
    replacement.emit({ type: "child_report", id: "b", text: "B" });
    expect(userMessages(replacement)).toHaveLength(0);
    expect(state.promptQueue).toHaveLength(0);
  });

  it("retries a rejected batch as the same complete payload", () => {
    const registry = createTestRegistry(createTabsStore()).registry;
    const port = new FakeMessagePort();
    registry.registerPort("retry-batch", "/ws", asPort(port));
    port.emit(HOST_READY("/ws", "sess"));
    port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
    port.emit({ type: "child_report", id: "a", text: "A" });
    port.emit({ type: "child_report", id: "b", text: "B" });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    const first = userMessages(port)[0]!;
    port.emit({ type: "turn_rejected", requestId: first.requestId, reason: "busy" });
    expect(registry.getStore("retry-batch")!.getState().orchestrationDeliveries).toMatchObject([{status:"rejected", systemItems:[{originId:"a"},{originId:"b"}]}]);
    registry.getStore("retry-batch")!.getState().retryRejectedSystemDelivery(first.requestId);
    expect(userMessages(port).map(item => item.text)).toEqual(["A\n\nB", "A\n\nB"]);
    expect(registry.getStore("retry-batch")!.getState().queueInFlight?.item.systemItems?.map(item => item.originId)).toEqual(["a", "b"]);
  });

  it("continues to the queued user message after a rejected batch, then retries the whole batch", () => {
    const registry = createTestRegistry(createTabsStore()).registry;
    const port = new FakeMessagePort();
    registry.registerPort("rejected-batch-human", "/ws", asPort(port));
    port.emit(HOST_READY("/ws", "sess"));
    port.emit({type:"turn_started", requestId:"initial", turnId:"t1"});
    port.emit({type:"child_report", id:"a", text:"A"});
    port.emit({type:"child_report", id:"b", text:"B"});
    const store = registry.getStore("rejected-batch-human")!;
    store.getState().enqueuePrompt({text:"human", images:[]});
    port.emit({type:"agent_event", turnId:"t1", event:{type:"loop_end", reason:"completed", turns:1}});
    const batch = userMessages(port)[0]!;
    port.emit({type:"turn_rejected", requestId:batch.requestId, reason:"busy"});
    expect(store.getState().queuePaused).toBe(false);
    expect(userMessages(port).map(item => item.text)).toEqual(["A\n\nB", "human"]);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:batch.requestId,status:"rejected",systemItems:[{originId:"a"},{originId:"b"}]}]);
    port.emit({type:"child_report", id:"a", text:"replay"});
    port.emit({type:"child_report", id:"b", text:"replay"});
    expect(store.getState().promptQueue).toHaveLength(0);
    const human = userMessages(port)[1]!;
    port.emit({type:"turn_started", requestId:human.requestId, turnId:"t2"});
    port.emit({type:"agent_event", turnId:"t2", event:{type:"loop_end", reason:"completed", turns:1}});
    store.getState().retryRejectedSystemDelivery(batch.requestId);
    expect(userMessages(port).map(item => item.text)).toEqual(["A\n\nB", "human", "A\n\nB"]);
    expect(store.getState().queueInFlight?.item.systemItems?.map(item => item.originId)).toEqual(["a", "b"]);
  });

  it("keeps a rejected batch fenced if storage fails before its retry is sent", () => {
    let fail = false;
    vi.stubGlobal("sessionStorage", { setItem: () => { if (fail) throw new Error("full"); }, getItem: () => null, removeItem: () => {} });
    try {
      const registry = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort();
      registry.registerPort("retry-storage", "/ws", asPort(port));
      port.emit(HOST_READY("/ws", "sess"));
      port.emit({ type: "turn_started", requestId: "human", turnId: "t1" });
      port.emit({ type: "child_report", id: "a", text: "A" });
      port.emit({ type: "child_report", id: "b", text: "B" });
      port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
      const first = userMessages(port)[0]!;
      port.emit({ type: "turn_rejected", requestId: first.requestId, reason: "busy" });
      fail = true;
      registry.getStore("retry-storage")!.getState().retryRejectedSystemDelivery(first.requestId);
      const state = registry.getStore("retry-storage")!.getState();
      expect(userMessages(port)).toHaveLength(1);
      expect(state.promptQueue).toMatchObject([{retryOf:first.requestId, requiresRestore:true, systemItems:[{originId:"a"},{originId:"b"}]}]);
      expect(state.orchestrationDeliveries).toMatchObject([{requestId:first.requestId, status:"rejected", retryQueued:false}]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("a child_report on an IDLE parent is enqueued and drained immediately as a NEW user_message (slice 1: delivery when the parent is free)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));

    port.emit({ type: "child_report", id: "report-1", text: "<task-notification>...</task-notification>" });

    const messages = userMessages(port);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toBe("<task-notification>...</task-notification>");
    // slice 2: the wire user_message this drain sent carries the
    // system origin — host stamps the persisted HistoryItem with it.
    expect((messages[0] as { origin?: string }).origin).toBe("system");
  });

  it("acks a child_report the instant it is enqueued/deduped — BEFORE the queue actually drains it onto the wire (slice 2 §4 point 1)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));

    port.emit({ type: "child_report", id: "report-1", text: "hello" });

    expect(reportAcks(port)).toEqual([{ id: "report-1" }]);
  });

  it("a child_report while the parent is BUSY is queued, not dropped or force-started mid-turn — it drains on the existing turn-end trigger like any other queued prompt", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    port.emit({ type: "child_report", id: "report-1", text: "report while busy" });
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["report while busy"]);
    expect(userMessages(port)).toHaveLength(0);

    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(userMessages(port).map((m) => m.text)).toEqual(["report while busy"]);
  });

  it("a child_report delivered while queuePaused is true (a PRIOR turn ended anomalously) still drains — the pause is for human-typed prompts, not a background report (slice 2 §4 point 2)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    // A turn is already running when the human types ahead (so the prompt
    // PARKS instead of draining immediately); the turn then ends
    // non-"completed" — the existing anomaly-pause machinery arms `queuePaused`.
    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "typed before the anomaly", images: [] });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "error", turns: 1 } });
    expect(store.getState().queuePaused).toBe(true);
    expect(userMessages(port)).toHaveLength(0);

    port.emit({ type: "child_report", id: "report-1", text: "background report" });

    // The report drains despite the pause; the held human prompt does not.
    expect(userMessages(port).map((m) => m.text)).toEqual(["background report"]);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["typed before the anomaly"]);
    expect(store.getState().queuePaused).toBe(true);
  });

  it("a busy turn_rejected on the drain restores the head + pauses; Resume re-drains it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "x", images: [] });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    const drainReq = userMessages(port)[0]!.requestId;
    expect(userMessages(port)).toHaveLength(1);

    // Host raced us and rejected the drain as busy.
    port.emit({ type: "turn_rejected", requestId: drainReq, reason: "busy" });
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["x"]);
    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().queueInFlight).toBeNull();
    // Paused holds the drainer even though the turn is idle — no re-send yet.
    expect(userMessages(port)).toHaveLength(1);

    // Resume → the drainer fires again and re-dispatches "x".
    store.getState().resumeQueue();
    expect(userMessages(port).map((m) => m.text)).toEqual(["x", "x"]);
  });

  it("a respawn preserves the queue paused and does NOT drain onto the fresh connection", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "keep", images: [] });

    // Host crashes (pauses the queue) and respawns with a fresh port.
    registry.markHostExited("tab-a");
    expect(store.getState().queuePaused).toBe(true);
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(HOST_READY("/ws/a", "sess-a2"));

    // The typed-ahead prompt survived and stays paused — nothing auto-drains.
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["keep"]);
    expect(store.getState().queuePaused).toBe(true);
    expect(userMessages(respawnPort)).toHaveLength(0);
  });

  it("a crash retains a drained item as unknown without re-draining it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    // A user turn runs, one prompt queued behind it.
    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "boom", images: [] });
    // Turn ends cleanly → the drainer dispatches "boom" into queueInFlight; the
    // host's turn_started for THIS drain has not arrived yet (the in-flight
    // window). This is the precise state where the crash loses the prompt.
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(userMessages(port).map((m) => m.text)).toEqual(["boom"]);
    expect(store.getState().queueInFlight?.item.text).toBe("boom");
    expect(store.getState().promptQueue).toEqual([]);

    // Host crashes mid-flight (before acking the drain).
    registry.markHostExited("tab-a");
    const requestId = userMessages(port)[0]!.requestId;
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId,text:"boom",status:"unknown"}]);
    expect(store.getState().queueInFlight).toBeNull();

    // Respawn preserves the unknown delivery and never auto-drains it.
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(HOST_READY("/ws/a", "sess-a2"));
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId,text:"boom",status:"unknown"}]);
    expect(userMessages(respawnPort)).toHaveLength(0);

    store.getState().resumeQueue();
    expect(userMessages(respawnPort)).toHaveLength(0);
  });

  it("F5#1a non-intersection: a queued INITIAL prompt dispatches via dispatchInitialPrompt only — the drainer never races it", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    // The F5#1a path (queueInitialPrompt) is separate from the prompt queue.
    registry.queueInitialPrompt("tab-a", "first prompt");
    port.emit(HOST_READY("/ws/a", "sess-a"));

    const store = registry.getStore("tab-a")!;
    // The initial prompt went out exactly once, and never entered promptQueue.
    expect(userMessages(port).map((m) => m.text)).toEqual(["first prompt"]);
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().queueInFlight).toBeNull();
  });

  it("carries a queued prompt's image attachments onto the drained wire message", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    const attachment = { mediaType: "image/png" as const, data: "BASE64" };
    port.emit({ type: "turn_started", requestId: "user-1", turnId: "t1" });
    store.getState().enqueuePrompt({ text: "see this", images: [{ name: "s.png", sizeBytes: 9, attachment }] });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    const drained = userMessages(port)[0]!;
    expect(drained.text).toBe("see this");
    expect(drained.images).toEqual([attachment]);
    // the transcript echo carries the attachments on
    // the block (thumbnails render) — raw text, no badge line.
    expect(findBlock(store.getState().transcript, "user_text")?.text).toBe("see this");
    expect(findBlock(store.getState().transcript, "user_text")?.images).toEqual([attachment]);
  });

  // T6 (finding 1, PIN): the drainer does NOT
  // pre-gate on `state.imageInput` — this is a spoken decision (cut §3 W3(e)
  // + smoke-plan §5.2), not an oversight. The single authoritative gate is
  // the HOST's reject (session.ts:1147), which the restore-to-head test above
  // ("queued prompt with images, drained then rejected...", store.test.ts
  // ~2635) already covers end-to-end. This test PINs the drainer's OWN
  // decision in isolation, so a future "helpful" change adding a drainer-side
  // gate goes red against this ruling instead of silently changing P7.14
  // semantics. Reverting to a pre-gated drainer is exactly what should turn
  // this test red.
  it("PIN: an image-bearing head still drains onto the wire when imageInput:false — host-side reject stays the sole gate, by design (finding 1 NOT-A-BUG)", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const store = registry.getStore("tab-a")!;

    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });
    expect(store.getState().imageInput).toBe(false);

    const attachment = { mediaType: "image/png" as const, data: "BASE64" };
    store.getState().enqueuePrompt({ text: "look", images: [{ name: "a.png", sizeBytes: 9, attachment }] });

    const sent = userMessages(port);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.images).toEqual([attachment]);
    expect(store.getState().queueInFlight).not.toBeNull();
  });

  it("disposeTab unsubscribes the drainer — a late enqueue on the retained store cannot dispatch", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    const staleStore = registry.getStore("tab-a")!;

    registry.disposeTab("tab-a");
    staleStore.getState().enqueuePrompt({ text: "orphan", images: [] });

    // The drainer subscription is gone: nothing was dispatched to the old port.
    expect(userMessages(port)).toHaveLength(0);
  });
});

describe("tab-registry — terminal plane (design slice-2.4-cut.md §4)", () => {
  it("routes term-port messages to terminal-view.ts keyed by tabId", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));

    const termA = new FakeTerminalPort();
    const termB = new FakeTerminalPort();
    expect(registry.registerTerminalPort("tab-a", asTerminalPort(termA))).toBe(true);
    expect(registry.registerTerminalPort("tab-b", asTerminalPort(termB))).toBe(true);

    termA.emit({ type: "term_data", data: "from-a" });
    termB.emit({ type: "term_data", data: "from-b" });

    expect(terminalView.written).toEqual([
      { tabId: "tab-a", data: "from-a" },
      { tabId: "tab-b", data: "from-b" },
    ]);
  });

  it("drops a term-port for an unknown tabId (no paired UI port) instead of auto-registering it", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);

    const attached = registry.registerTerminalPort("never-registered", asTerminalPort(new FakeTerminalPort()));

    expect(attached).toBe(false);
    expect(terminalView.written).toEqual([]);
  });

  it("drops a term-port for an already-closed tab", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    registry.disposeTab("tab-a");

    const attached = registry.registerTerminalPort("tab-a", asTerminalPort(new FakeTerminalPort()));

    expect(attached).toBe(false);
  });

  it("term_opened.replay is forwarded to terminal-view.ts's markOpened", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    term.emit({ type: "term_opened", reattached: true, replay: "tail of the ring buffer" });

    expect(terminalView.opened).toEqual([{ tabId: "tab-a", replay: "tail of the ring buffer" }]);
  });

  it("term_exited/term_error mark the terminal dead with a descriptive reason", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    term.emit({ type: "term_exited", exitCode: 1, signal: 9 });

    expect(terminalView.deadMarks).toEqual([{ tabId: "tab-a", reason: "process exited (code 1, signal 9)" }]);
  });

  it("disposeTab tears the terminal down (unsubscribe + terminal-view dispose) — no leaks", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    registry.disposeTab("tab-a");

    expect(terminalView.disposed).toEqual(["tab-a"]);

    // A stray message on the now-orphaned port must not resurrect anything.
    term.emit({ type: "term_data", data: "late" });
    expect(terminalView.written).toEqual([]);
  });

  it("markHostExited marks the terminal dead and drops the dead connection", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    registry.markHostExited("tab-a");

    expect(terminalView.deadMarks).toEqual([{ tabId: "tab-a", reason: "host process exited" }]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    registry.sendToTerminal("tab-a", { type: "term_input", data: "x" });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("a respawned term-port resends term_open when the tab's panel was left open (reattach)", () => {
    const tabsStore = createTabsStore();
    const { registry, terminalView } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const firstTerm = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(firstTerm));
    registry.openTerminal("tab-a", { cols: 100, rows: 30 });
    expect(firstTerm.sent).toEqual([{ type: "term_open", cols: 100, rows: 30 }]);

    // Host respawns (or the page reloads): the old port dies, markHostExited
    // runs, and a brand new term-port is delivered for the same tabId.
    registry.markHostExited("tab-a");
    terminalView.setDims("tab-a", { cols: 100, rows: 30 });
    const respawnTerm = new FakeTerminalPort();
    const attached = registry.registerTerminalPort("tab-a", asTerminalPort(respawnTerm));

    expect(attached).toBe(true);
    // The panel's terminalOpen flag survived the host exit — reattach fires automatically.
    expect(respawnTerm.sent).toEqual([{ type: "term_open", cols: 100, rows: 30 }]);
  });

  it("a fresh term-port does NOT auto-send term_open when the tab's panel was never opened", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();

    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    expect(term.sent).toEqual([]);
  });

  it("openTerminal flips the tabs-store flag and sends term_open on the live connection", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const term = new FakeTerminalPort();
    registry.registerTerminalPort("tab-a", asTerminalPort(term));

    registry.openTerminal("tab-a", { cols: 80, rows: 24 });

    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.terminalOpen).toBe(true);
    expect(term.sent).toEqual([{ type: "term_open", cols: 80, rows: 24 }]);
  });

  it("openTerminal is safe to call with no live terminal connection yet — just sets the flag", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));

    expect(() => registry.openTerminal("tab-a", { cols: 80, rows: 24 })).not.toThrow();
    expect(tabsStore.getState().tabs.find((t) => t.tabId === "tab-a")?.terminalOpen).toBe(true);
  });

  it("sendToTerminal warns and drops when the tab has no live terminal connection", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    registry.sendToTerminal("tab-a", { type: "term_kill" });

    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("tab-registry — status mirror (slice-R10)", () => {
  const PERMISSION_REQUEST = (requestId: string): HostToUiMessage => ({
    type: "permission_request",
    requestId,
    toolName: "Bash",
    input: { command: "ls" },
    mode: "build",
    metadata: {
      name: "Bash",
      description: "run a command",
      readOnly: false,
      destructive: true,
      riskLevel: "high",
      sideEffectScope: "process",
    },
  });

  it("registerPort seeds an all-false mirror entry synchronously, before any message arrives", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));

    expect(statusStore.getState().statuses.get("tab-a")).toEqual({
      running: false,
      needsApproval: false,
      attention: false,
      backgroundAgents: 0,
      backgroundTasks: 0,
    });
  });

  it("coarse flips land but high-frequency deltas bail (map identity unchanged across a delta burst)", () => {
    const tabsStore = createTabsStore();
    const { registry, schedulers, statusStore } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); // schedulers[0]
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });

    expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ running: true, needsApproval: false });
    const identityAfterRunning = statusStore.getState().statuses;

    // Streaming deltas + a context_usage tick must never touch the mirror.
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "text_start", id: "s1" } });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "text_delta", id: "s1", text: "a" } });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "text_delta", id: "s1", text: "b" } });
    port.emit({
      type: "agent_event",
      turnId: "t1",
      event: { type: "context_usage", estimatedTokens: 42_000, budgetTokens: 176_000, source: "provider" },
    });
    schedulers[0]?.runPending();

    expect(statusStore.getState().statuses).toBe(identityAfterRunning);
  });

  it("a permission request mirrors needsApproval mid-turn; a ui settlement clears it", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });
    port.emit(PERMISSION_REQUEST("r1"));

    expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ running: true, needsApproval: true });

    port.emit({ type: "permission_settled", requestId: "r1", behavior: "allow", origin: "ui" });

    expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ running: true, needsApproval: false });
  });

  it("a background completion sets attention; visiting the tab clears it via the tabsStore subscription", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(portA)); // first tab → auto-active
    registry.registerPort("tab-b", "/ws/b", asPort(portB));
    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));
    tabsStore.getState().setActiveTab("tab-a");

    // tab-b completes a turn while backgrounded.
    portB.emit({ type: "turn_started", requestId: "r1", turnId: "bg-turn" });
    portB.emit({ type: "agent_event", turnId: "bg-turn", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(statusStore.getState().statuses.get("tab-b")).toMatchObject({ running: false, attention: true });

    // Visiting tab-b clears its attention — no component involved, the registry's
    // tabsStore subscription did it on the activeTabId flip.
    tabsStore.getState().setActiveTab("tab-b");
    expect(statusStore.getState().statuses.get("tab-b")?.attention).toBe(false);
  });

  it("a completion on the ACTIVE tab mints no attention", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); // first tab → auto-active
    port.emit(HOST_READY("/ws/a", "sess-a"));
    expect(tabsStore.getState().activeTabId).toBe("tab-a");

    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ running: false, attention: false });
  });

  describe("background work that ends while the user switches tabs", () => {
    const count = (n: number, settledAt?: number) =>
      ({ type: "agent_event" as const, turnId: "detached-subagent", event: { type: "engine_background_agents" as const, count: n, abandoned: false, ...(settledAt === undefined ? {} : { settledAt }) } });

    function twoTabs() {
      const tabsStore = createTabsStore();
      const { registry, statusStore } = createTestRegistry(tabsStore);
      const portA = new FakeMessagePort();
      const portB = new FakeMessagePort();
      registry.registerPort("tab-a", "/ws/a", asPort(portA)); // first tab → auto-active
      registry.registerPort("tab-b", "/ws/b", asPort(portB));
      portA.emit(HOST_READY("/ws/a", "sess-a"));
      portB.emit(HOST_READY("/ws/b", "sess-b"));
      tabsStore.getState().setActiveTab("tab-a");
      return { tabsStore, statusStore, portA, portB };
    }

    it("a result that ended while the tab was on screen stays seen: the host's held 0 reaches a tab the user just left", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const { tabsStore, statusStore, portA } = twoTabs();
        vi.setSystemTime(1_000_100);
        portA.emit(count(1));
        vi.setSystemTime(1_000_300);
        tabsStore.getState().setActiveTab("tab-b");
        // The work ended at 1_000_250, while tab-a was on screen; the held report arrives at 1_000_400, after the switch.
        vi.setSystemTime(1_000_400);
        portA.emit(count(0, 1_000_250));
        expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ backgroundAgents: 0, attention: false });
      } finally { vi.useRealTimers(); }
    });

    it("raises the dot when the work ended after the user had left", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const { tabsStore, statusStore, portA } = twoTabs();
        vi.setSystemTime(1_000_100);
        portA.emit(count(1));
        vi.setSystemTime(1_000_200);
        tabsStore.getState().setActiveTab("tab-b");
        vi.setSystemTime(1_000_400);
        portA.emit(count(0, 1_000_350));
        expect(statusStore.getState().statuses.get("tab-a")).toMatchObject({ backgroundAgents: 0, attention: true });
      } finally { vi.useRealTimers(); }
    });

    it("raises the dot for a tab that was in the background the whole time", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const { statusStore, portB } = twoTabs();
        vi.setSystemTime(1_000_100);
        portB.emit(count(1));
        vi.setSystemTime(1_000_400);
        portB.emit(count(0, 1_000_250));
        expect(statusStore.getState().statuses.get("tab-b")).toMatchObject({ backgroundAgents: 0, attention: true });
      } finally { vi.useRealTimers(); }
    });

    it("a tab that was hidden when the work ended and is visited inside the hold gets no dot on screen", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const { tabsStore, statusStore, portB } = twoTabs();
        vi.setSystemTime(1_000_100);
        portB.emit(count(1));
        vi.setSystemTime(1_000_300);
        tabsStore.getState().setActiveTab("tab-b");
        // The work ended at 1_000_250 while tab-b was hidden; the user opened it before the held report came.
        vi.setSystemTime(1_000_400);
        portB.emit(count(0, 1_000_250));
        expect(statusStore.getState().statuses.get("tab-b")).toMatchObject({ backgroundAgents: 0, attention: false });
      } finally { vi.useRealTimers(); }
    });

    it("a tab that comes back and leaves again is asked about its latest stay", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const { tabsStore, statusStore, portA } = twoTabs();
        vi.setSystemTime(1_000_100);
        portA.emit(count(1));
        vi.setSystemTime(1_000_200);
        tabsStore.getState().setActiveTab("tab-b");
        vi.setSystemTime(1_000_300);
        tabsStore.getState().setActiveTab("tab-a");
        vi.setSystemTime(1_000_500);
        tabsStore.getState().setActiveTab("tab-b");
        // Ended at 1_000_400, inside the latest stay on tab-a.
        vi.setSystemTime(1_000_650);
        portA.emit(count(0, 1_000_400));
        expect(statusStore.getState().statuses.get("tab-a")?.attention).toBe(false);
      } finally { vi.useRealTimers(); }
    });
  });

  it("a respawn does not double-subscribe the tab store; the mirror stays all-false (no phantom attention)", () => {
    const tabsStore = createTabsStore();
    const statusStore = createTabStatusStore();
    const fakeTerminalView = createFakeTerminalView();
    const subscribeSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const registry = createTabRegistry(
      tabsStore,
      () => {
        const store = createDesktopStore(createManualScheduler().scheduler);
        subscribeSpies.push(vi.spyOn(store, "subscribe"));
        return store;
      },
      fakeTerminalView.view,
      statusStore,
    );

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });

    // Host crashes and a fresh port arrives for the SAME tabId (respawn).
    registry.markHostExited("tab-a");
    const respawnPort = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(respawnPort));
    respawnPort.emit(HOST_READY("/ws/a", "sess-a2"));

    // Exactly one store was created and its `.subscribe` was called exactly
    // three times (recovery persistence, status mirror and queue drainer, all
    // store-lifetime) — the respawn reused the entry, it did not stack more
    // listeners (this would be 6 if the respawn re-subscribed).
    expect(subscribeSpies).toHaveLength(1);
    expect(subscribeSpies[0]).toHaveBeenCalledTimes(3);

    // The whole host-crash/respawn sequence never minted a phantom "finished" dot.
    expect(statusStore.getState().statuses.get("tab-a")).toEqual({
      running: false,
      needsApproval: false,
      attention: false,
      backgroundAgents: 0,
      backgroundTasks: 0,
    });
  });

  it("disposeTab removes the mirror entry and unsubscribes — a stale setState cannot resurrect it", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    const staleStoreRef = registry.getStore("tab-a")!;

    registry.disposeTab("tab-a");
    expect(statusStore.getState().statuses.has("tab-a")).toBe(false);

    // A setState on the retained store ref must not re-appear in the mirror.
    const before = statusStore.getState().statuses;
    staleStoreRef.getState().setHostExited();
    expect(statusStore.getState().statuses).toBe(before);
  });

  it("disposing the active tab activates a neighbor, whose attention is cleared by the visit path", () => {
    const tabsStore = createTabsStore();
    const { registry, statusStore } = createTestRegistry(tabsStore);

    const portA = new FakeMessagePort();
    const portB = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(portA)); // first tab → auto-active
    registry.registerPort("tab-b", "/ws/b", asPort(portB));
    portA.emit(HOST_READY("/ws/a", "sess-a"));
    portB.emit(HOST_READY("/ws/b", "sess-b"));

    // tab-b earns an attention dot while tab-a is active.
    portB.emit({ type: "turn_started", requestId: "r1", turnId: "bg-turn" });
    portB.emit({ type: "agent_event", turnId: "bg-turn", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(statusStore.getState().statuses.get("tab-b")?.attention).toBe(true);

    // Closing the active tab-a activates tab-b (removeTab neighbor path) → visit-clear.
    registry.disposeTab("tab-a");
    expect(tabsStore.getState().activeTabId).toBe("tab-b");
    expect(statusStore.getState().statuses.get("tab-b")?.attention).toBe(false);
  });
});

describe("tab-registry — provider-switch marker restore at the session_history boundary", () => {
  it("replays persisted switch markers at their recorded boundaries after host_ready and the hydrated history", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    // Seed sess-a's renderer-local switch log: a switch after history item h1.
    values.set(
      "anycode.provider-switches.v1:sess-a",
      JSON.stringify([{ id: "sw-1", fromLabel: "A", toLabel: "B", model: "m2", afterItemId: "h1" }]),
    );

    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));

    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({
      type: "session_history",
      sessionId: "sess-a",
      truncated: false,
      items: [
        { id: "h1", createdAt: 1, message: { role: "user", content: "hello" } },
        { id: "h2", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
      ],
    } as HostToUiMessage);

    const transcript = registry.getStore("tab-a")!.getState().transcript;
    expect(transcript.map((b) => b.id)).toEqual(["h1:0", "sw-1", "h2:0"]);
    const marker = findBlock(transcript, "connection_changed");
    expect(marker).toMatchObject({ fromLabel: "A", toLabel: "B", model: "m2" });

    vi.unstubAllGlobals();
  });
});


describe("tab-registry — GitHub #6 missing workspace", () => {
  it("surfaces a missing workspace as a stopped tab with an actionable error", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("missing", "/missing/folder", asPort(new FakeMessagePort()));
    registry.markHostExited("missing", "/missing/folder");
    const state = registry.getStore("missing")!.getState();
    expect(state.connection).toBe("host_exited");
    expect(state.lastFatal).toBe(
      "Workspace folder does not exist: /missing/folder. Close this tab and choose another folder.",
    );
  });

  it("leaves lastFatal alone for an ordinary host exit", () => {
    const tabsStore = createTabsStore();
    const { registry } = createTestRegistry(tabsStore);
    registry.registerPort("plain", "/ws", asPort(new FakeMessagePort()));
    registry.markHostExited("plain");
    const state = registry.getStore("plain")!.getState();
    expect(state.connection).toBe("host_exited");
    expect(state.lastFatal).toBeNull();
  });
});

describe("orchestration recovery across renderer reload", () => {
  it("restores an initial draft saved before the host connects without sending it", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key) ?? null, removeItem: (key: string) => data.delete(key) });
    try {
      const first = createTestRegistry(createTabsStore()).registry;
      first.queueInitialPrompt("pending-tab", "initial task", undefined, undefined, undefined, undefined, undefined, true);
      const second = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort();
      second.registerPort("pending-tab", "/ws", asPort(port));
      port.emit(HOST_READY("/ws", "sess"));
      expect(second.getStore("pending-tab")!.getState().promptQueue).toMatchObject([{ text: "initial task", orchestrate: "enable", requiresRestore: true }]);
      expect(port.sent.filter(message => (message as {type:string}).type === "user_message")).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });
  it("recognizes a previously started child report after reload", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key) ?? null, removeItem: (key: string) => data.delete(key) });
    try {
      const first = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort(); first.registerPort("report-tab", "/ws", asPort(port));
      port.emit(HOST_READY("/ws", "sess"));
      port.emit({ type: "child_report", id: "report", text: "result" });
      const sent = port.sent.find(message => (message as {type:string}).type === "user_message") as {requestId:string};
      port.emit({ type: "turn_started", requestId: sent.requestId, turnId: "turn" });
      const second = createTestRegistry(createTabsStore()).registry;
      const replacement = new FakeMessagePort(); second.registerPort("report-tab", "/ws", asPort(replacement));
      replacement.emit(HOST_READY("/ws", "sess"));
      replacement.emit({ type: "child_report", id: "report", text: "result" });
      expect(second.getStore("report-tab")!.getState().orchestrationDeliveries).toMatchObject([{ origin: "system", originId: "report", status: "started" }]);
      expect(replacement.sent.filter(message => (message as {type:string}).type === "user_message")).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });
  it("preserves the unknown atomic request and a held child report", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key) ?? null, removeItem: (key: string) => data.delete(key) });
    try {
      const first = createTestRegistry(createTabsStore()).registry;
      const port = new FakeMessagePort();
      first.registerPort("reload-tab", "/ws", asPort(port));
      const ready = { ...HOST_READY("/ws", "sess"), orchestration: { enabled: false, available: true, posture: "off" as const }, orchestrationProtocol: { version: 1 as const, hostIncarnation: "host", connectionId: "one", atomicSubmit: true, correlatedToggle: true } };
      port.emit(ready);
      first.queueInitialPrompt("reload-tab", "task", undefined, undefined, undefined, undefined, undefined, true);
      port.emit({ type: "child_report", id: "report", text: "result" });
      expect(port.sent.filter(message => (message as {type:string}).type === "user_message")).toHaveLength(1);
      expect(port.sent).toContainEqual({ type: "child_report_ack", id: "report" });
      const second = createTestRegistry(createTabsStore()).registry;
      const replacement = new FakeMessagePort();
      second.registerPort("reload-tab", "/ws", asPort(replacement));
      replacement.emit({ ...ready, orchestration: { enabled: false, available: false, posture: "quarantined" }, orchestrationProtocol: { ...ready.orchestrationProtocol, connectionId: "two" } });
      const state = second.getStore("reload-tab")!.getState();
      expect(state.orchestrationDeliveries).toMatchObject([{ text: "task", status: "unknown" }]);
      expect(state.promptQueue).toMatchObject([{ origin: "system", originId: "report", text: "result" }]);
      expect(replacement.sent.filter(message => (message as {type:string}).type === "user_message")).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });
});
