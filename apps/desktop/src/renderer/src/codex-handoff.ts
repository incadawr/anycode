import type { DesktopState } from "./store.js";
import type { DesktopStoreApi, TabRegistry } from "./tab-registry.js";
import type { TabsStoreApi } from "./tabs-store.js";

export type HandoffRegistry = Pick<TabRegistry, "getStore" | "disposeTab" | "listChildTabs" | "isClosed">;
type Target = { tabId: string; sessionId: string };
type Result = { ok: false; detail: string } | { ok: true; warning?: string };

// React unmounts the old list (saving its current anchor) before running the
// new list's layout effects. Only the matching new list consumes this handoff.
let scrollTransfer: { from: string; to: string } | undefined;
export function takeScrollSource(tabId: string): string | undefined {
  if (scrollTransfer?.to !== tabId) return undefined;
  const { from } = scrollTransfer;
  scrollTransfer = undefined;
  return from;
}

// IPC can finish before the MessagePort, host_ready or session_history.
// Never mount an empty target or let an old request steal focus later.
function waitForHistory(
  tabs: TabsStoreApi, registry: HandoffRegistry, target: Target, revision: number,
): Promise<DesktopStoreApi | undefined> {
  return new Promise(resolve => {
    let watched: DesktopStoreApi | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = (ready?: DesktopStoreApi) => {
      clearTimeout(timer);
      stopTabs();
      unsubscribe?.();
      resolve(ready);
    };
    const check = () => {
      const state = tabs.getState();
      if (state.selectionRevision !== revision || registry.isClosed(target.tabId)) return finish();
      const tab = state.tabs.find(t => t.tabId === target.tabId);
      if (!tab) return;
      if (tab.hostExited || (tab.sessionId && tab.sessionId !== target.sessionId)) return finish();
      const store = registry.getStore(target.tabId);
      if (!store) return;
      if (watched !== store) {
        unsubscribe?.();
        watched = store;
        unsubscribe = store.subscribe(check);
      }
      const next = store.getState();
      if (next.connection === "host_exited" || (next.sessionId && next.sessionId !== target.sessionId)) return finish();
      if (next.connection === "ready" && next.hostHistoryArrived && next.sessionId === target.sessionId) finish(store);
    };
    const timer = setTimeout(finish, 30_000);
    const stopTabs = tabs.subscribe(check);
    check();
  });
}

function hasDraft(state: DesktopState): boolean {
  const draft = state.restoredComposerDraft;
  return !!(draft?.text || draft?.images.length || draft?.initialPicks || draft?.orchestrate || draft?.deliveryRequestId);
}

function busy(state: DesktopState): boolean {
  return state.turn.status !== "idle" || !!state.queueInFlight || !!state.pendingPrompt || !!state.pendingEngineSwitch ||
    !!state.pendingSteers.length || !!state.uiSteerPending.length || !!state.pendingComposerImages.length ||
    !!state.completedComposerImages.length || !!state.composerRolePicker;
}

export async function handoffCodexTab(
  tabs: TabsStoreApi, registry: HandoffRegistry, sourceId: string, sourceSession: string,
  target: Target, revision: number, close: (id: string) => Promise<{ ok: boolean }>,
): Promise<Result> {
  const destination = await waitForHistory(tabs, registry, target, revision);
  const source = registry.getStore(sourceId);
  const current = tabs.getState();
  const from = source?.getState();
  const to = destination?.getState();
  const refuse = (detail: string): Result => ({ ok: false, detail });
  if (!current.tabs.some(t => t.tabId === sourceId) || !current.tabs.some(t => t.tabId === target.tabId) ||
      !source || !from || !destination || !to || source === destination ||
      current.activeTabId !== sourceId || current.selectionRevision !== revision ||
      registry.getStore(target.tabId) !== destination || from.sessionId !== sourceSession ||
      to.sessionId !== target.sessionId || from.connection !== "ready" || to.connection !== "ready" ||
      from.engine?.id !== "codex" || to.engine?.id !== "codex" || !to.hostHistoryArrived ||
      (from.transcript.length && !to.transcript.length)) {
    return refuse("Could not confirm the conversation on the other account. Your draft and queue stayed here.");
  }
  if (busy(from) || busy(to) || registry.listChildTabs().some(t => t.child.parentTabId === sourceId)) {
    return refuse("Wait for active work and attachments to finish before changing accounts.");
  }
  // Recovery and system reports are bound to the host that owns the delivery.
  if (from.restoredComposerDraft?.deliveryRequestId || from.promptQueue.some(item =>
    item.origin || item.retryOf || item.recoverySourceId || item.runtimeRecoveryTurnId || item.requiresRestore || item.trackDelivery)) {
    return refuse("Resolve pending reports or recoveries in this tab before changing accounts.");
  }
  if ((hasDraft(from) && hasDraft(to)) || (from.promptQueue.length && to.promptQueue.length)) {
    return refuse("Both tabs have unsent work. Review the other tab first. Nothing was replaced.");
  }

  // Read the latest input after boot. Install it before activation so the
  // keyed Composer initializes from the draft. Never drain on account change.
  destination.setState({
    ...(hasDraft(from) ? { restoredComposerDraft: from.restoredComposerDraft } : {}),
    ...(from.promptQueue.length ? {
      promptQueue: from.promptQueue, queueEditDraft: from.queueEditDraft,
      queuePaused: true, queuePauseReason: from.queuePauseReason,
    } : {}),
  });
  source.setState({ restoredComposerDraft: null, promptQueue: [], queuePaused: false, queueEditDraft: null });
  scrollTransfer = { from: sourceId, to: target.tabId };
  // Keep the account change in the same position in the open tab list.
  tabs.setState(state => {
    const next = state.tabs.find(tab => tab.tabId === target.tabId)!;
    const rows = state.tabs.filter(tab => tab !== next);
    rows.splice(rows.findIndex(tab => tab.tabId === sourceId), 0, next);
    return { tabs: rows };
  });
  tabs.getState().setActiveTab(target.tabId);
  // Normal close preserves the original session in history. If close is
  // refused the input already belongs to the target, so never duplicate it.
  try {
    if ((await close(sourceId)).ok) {
      registry.disposeTab(sourceId);
      return { ok: true };
    }
  } catch { /* The new tab is already active. */ }
  return { ok: true, warning: "The original tab could not be closed. Your unsent messages moved to this tab." };
}
