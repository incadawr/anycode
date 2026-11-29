/**
 * Cross-tab coarse-status mirror (ui-roadmap §4-R10, slice-R10-cut §2.1).
 * One tiny zustand store the Sidebar subscribes to INSTEAD of subscribing to
 * every background tab's full DesktopStore: tab-registry.ts pipes each tab
 * store's coarse status (turn running / permission pending / connection
 * liveness, background agent count) through `applyCoarse`, which writes the map ONLY when the tuple
 * actually flips — a transcript delta, a context_usage tick, or any other
 * high-frequency setState on a tab store bails here without touching the map,
 * so the map's identity (and therefore Sidebar's re-render cadence) moves at
 * human speed: turn start/stop, permission open/settle, visit, host lifecycle.
 *
 * Deliberately a SEPARATE store, not fields on tabs-store's `TabInfo`:
 * (1) Sidebar refetches the persisted-session index (an IPC `listSessions()`)
 *     whenever the `tabs` array identity changes — putting running/permission
 *     on TabInfo would fire that IPC on every turn boundary of every tab;
 * (2) automation.ts's `snapshot()` projects `TabInfo[]` + per-tab
 *     `DesktopState` — a separate store is structurally invisible to the
 *     byte-snapshot contract (slice-R10-cut §2.5 hard invariant).
 *
 * The background agent count rides along: it flips at human speed (an agent
 * starts or settles), and its drop to 0 on an unseen tab raises attention too.
 *
 * Attention ("unseen completion") semantics — the R8 pairing:
 * `isTurnCompletion` below is the ONE shared atom (running→idle edge) that
 * both R8's OS notification (window-level unseen: hidden/unfocused) and R10's
 * sidebar dot (tab-level unseen: not the active tab) consume. The two gates
 * are different "unseen" conditions and are deliberately NOT unified.
 *
 * Factory-plus-singleton, mirroring tabs-store.ts: `createTabStatusStore`
 * for test isolation, `useTabStatusStore` for the app. Pure renderer module:
 * imports zustand, store.ts TYPES and the pure background-children.js only — safe in the node test env, safe to
 * import from Sidebar.tsx (which must never import tab-registry.ts and its
 * port/xterm graph).
 */
import { create } from "zustand";
import type { DesktopState, TurnState } from "./store.js";

/** One tab's mirrored coarse status — the exact roadmap tuple. */
export interface TabStatus {
  /** Turn running on a live (`connection === "ready"`) host. */
  running: boolean;
  /** Permission pending on a live host — the agent is blocked on the user. */
  needsApproval: boolean;
  /** Turn completed while the tab was backgrounded; cleared on visit or on the next turn start. */
  attention: boolean;
  /** Background agents working on a live host: the Claude CLI's plus our own running detached children. */
  backgroundAgents: number;
  /** Background Bash commands and monitors running on a live host (the composer's background-task list). */
  backgroundTasks: number;
}

/**
 * A `settledAt` older than this is not read: background work that ended long ago says nothing about who was looking now (a command
 * that finishes later with no engine report carries the stale time of an earlier drop). The host holds a drop to 0 for 250 ms, so a
 * second is room for the report to arrive.
 */
export const SETTLED_AT_FRESH_MS = 1000;

/**
 * Whether the end of background work went unseen. Normally that is `background`, the arrival of the update. The host reports a drop of
 * the engine's agents to 0 a quarter of a second after it happened, and `backgroundAt(settledAt)` says whether the tab was in the
 * background when it really did. Both must say "background": a tab that was hidden at the time and has been visited since is on
 * screen now, and a dot on the tab being looked at would stay until the next visit. The settle time belongs to the agents' drop, so
 * it is read only when the agents dropped in this very update (a command that ends later is judged on arrival), and only while fresh.
 */
function workEndedUnseen(
  next: CoarseStatus,
  prev: TabStatus | undefined,
  backgroundAgents: number,
  background: boolean,
  backgroundAt: ((at: number) => boolean) | undefined,
): boolean {
  const settledAt = next.backgroundAgentsSettledAt;
  if (!background || backgroundAt === undefined || settledAt === undefined) return background;
  if (prev === undefined || prev.backgroundAgents <= backgroundAgents || Date.now() - settledAt > SETTLED_AT_FRESH_MS) return background;
  return backgroundAt(settledAt);
}

/**
 * Raw coarse projection of one tab store's state (input to `applyCoarse`).
 * `live` gates BOTH rendering (a dead/handshaking host neither "runs" nor
 * "needs approval" — host_exited already has its own danger channel via
 * TabInfo.hostExited) AND completion detection (a running→idle edge caused by
 * a host exit or a respawn's `host_ready` session reset is NOT a completion —
 * without this gate every background crash/respawn would mint a phantom
 * attention dot).
 */
export interface CoarseStatus {
  turn: TurnState["status"];
  needsApproval: boolean;
  live: boolean;
  /** The engine's background agents (Claude CLI today) plus running detached children, regardless of liveness (`applyCoarse` gates it). */
  backgroundAgents: number;
  /** The session ended with the engine's work unsettled: the drop to 0 that comes with it, and the turn edge that follows, are not completions. */
  backgroundAgentsAbandoned: boolean;
  /** When the engine's count really dropped to 0; the report of it is later (the host holds a drop back). Absent for any other change. */
  backgroundAgentsSettledAt?: number;
  /** Running background Bash/monitor tasks, regardless of liveness (`applyCoarse` gates it). */
  backgroundTasks: number;
}

/**
 * The shared "turn completed" edge — R8's OS notification and R10's attention
 * dot agree on this one definition (ui-roadmap §4-R10: "one pure helper").
 * Consumers add their own "unseen" gate on top: R8 = window hidden/unfocused,
 * R10 = tab not active.
 */
export function isTurnCompletion(prev: TurnState["status"], next: TurnState["status"]): boolean {
  return prev === "running" && next === "idle";
}

/**
 * Dumb projection DesktopState → CoarseStatus; all transition semantics live
 * in `applyCoarse`. `needsApproval` is true on the tab's OWN pending
 * permission ask OR on any live child waiting on ITS OWN permission ask
 * (S1) — children are hidden from the sidebar entirely, so without
 * this the parent row never surfaces a blocked child. Reads
 * `state.waitingSubagents.size` (a Set maintained incrementally by
 * `patchSubagentAttention`/`patchSubagentEnd`, store.ts) rather than scanning
 * the transcript: this function runs on EVERY setState of every tab store
 * (tab-registry.ts's per-tab mirror subscription), including high-frequency
 * stream deltas, so it must stay O(1) — the running detached-children count is
 * kept in `runningBackgroundChildren` rather than recomputed here.
 */
export function deriveCoarse(
  state: Pick<DesktopState, "turn" | "connection" | "permission" | "waitingSubagents" | "liveSubagents" | "backgroundChildren" | "engineBackgroundAgents" | "runningBackgroundChildren" | "runningBackgroundTasks">,
): CoarseStatus {
  return {
    turn: state.liveSubagents.size || state.backgroundChildren.length ? "running" : state.turn.status,
    needsApproval: state.permission !== null || state.waitingSubagents.size > 0,
    live: state.connection === "ready",
    backgroundAgents: state.engineBackgroundAgents.count + state.runningBackgroundChildren,
    backgroundAgentsAbandoned: state.engineBackgroundAgents.abandoned,
    ...(state.engineBackgroundAgents.settledAt === undefined ? {} : { backgroundAgentsSettledAt: state.engineBackgroundAgents.settledAt }),
    backgroundTasks: state.runningBackgroundTasks,
  };
}

/** The one indicator kind an open sidebar row shows (slice-R10-cut §2.4 precedence). */
export type RowStatusKind = "host-exited" | "permission" | "running" | "attention";

/**
 * Row-indicator precedence — urgency-to-act descending (slice-R10-cut §3.1):
 * dead session (danger) > blocked on you (warning) > working (quiet motion) >
 * unseen result (accent invitation) > nothing. `hostExited` comes from
 * TabInfo (the rare-flip mirror that already exists); `status` from this
 * store; `undefined` status = tab not (yet) mirrored → only hostExited can
 * apply. Exactly one kind (or null) — a row never stacks indicators.
 */
export function rowStatusKind(status: TabStatus | undefined, hostExited: boolean): RowStatusKind | null {
  if (hostExited) {
    return "host-exited";
  }
  if (status === undefined) {
    return null;
  }
  if (status.needsApproval) {
    return "permission";
  }
  if (status.running) {
    return "running";
  }
  if (status.attention) {
    return "attention";
  }
  return null;
}

export interface TabStatusState {
  /** tabId → coarse status. REPLACED (new Map) on every real flip; never mutated in place. */
  statuses: ReadonlyMap<string, TabStatus>;

  /**
   * Applies one coarse snapshot for `tabId`. THE STORM GUARD LIVES HERE
   * (slice-R10-cut §2.2): the stored entry is the last-written tuple; if the
   * derived {running, needsApproval, attention, backgroundAgents, backgroundTasks} equals it field-by-field,
   * return WITHOUT calling set() — no zustand notification, no Sidebar
   * re-render. tab-registry.ts calls this on EVERY setState of every tab
   * store; the per-call cost on the bail path is one Map.get plus at most
   * three boolean compares and one number compare.
   *
   * Transition semantics:
   *  - running       = next.live && next.turn === "running"
   *  - needsApproval = next.live && next.needsApproval
   *  - completion    = stored.running && next.live && isTurnCompletion(...)
   *    (the `next.live` gate suppresses host-exit / respawn-reset edges)
   *  - backgroundAgents = next.live ? next.backgroundAgents : 0
   *  - backgroundTasks  = next.live ? next.backgroundTasks : 0
   *  - agentsCompleted  = stored total (agents + tasks) > 0 && shown total === 0 && next.live
   *    && next.turn !== "running" (work settling mid-turn is not a completion)
   *  - abandon       = the engine flagged `backgroundAgentsAbandoned` while the stored tab had work. It is tied to THAT transition, not
   *    to the flag: the work ends, and the next completion edge, if any (the turn the work kept alive going idle, which can arrive
   *    a frame later), is not a completion either. The mark is cleared by the next edge it swallows, by a turn that starts, and by
   *    new work, so it never outlives the transition it belongs to. The flag alone stays set until new work starts and is not read.
   *  - attention     = running ? false            // a new turn clears it
   *                  : completion ? background    // set only when unseen
   *                  : agentsCompleted ? backgroundAtSettle  // set only when unseen at the moment the work ended
   *                  : stored.attention           // otherwise sticky
   * `background` (activeTabId !== tabId) is read by the CALLER at event time —
   * the completion moment decides, not registration order. The one exception
   * is the end of background work: the host reports a drop to 0 a quarter of a
   * second late, so `backgroundAt(settledAt)` asks whether the tab was in the
   * background when the work really ended, which is how a result seen on screen
   * stays seen when the user switches tabs inside that quarter second.
   */
  applyCoarse(tabId: string, next: CoarseStatus, background: boolean, backgroundAt?: (at: number) => boolean): void;

  /** Marks a visit: clears `attention` for `tabId`. No-op (no set, same map identity) when nothing to clear. */
  clearAttention(tabId: string): void;

  /** Removes the tab's entry entirely (disposeTab teardown). No-op for an unknown tabId. */
  remove(tabId: string): void;

  /** Test-only escape hatch, mirroring tab-registry's own `reset()`. Production code never calls this. */
  reset(): void;
}

/** Builds a tab-status store instance; the factory exists so tests get an isolated store instead of sharing the singleton. */
export function createTabStatusStore() {
  /**
   * Per tab: the work it had just ended by abandon (see `applyCoarse`). Outside the state on purpose: it is bookkeeping for the next
   * completion edge, not something the sidebar draws, and a write to it must not notify anyone.
   */
  const abandonMark = new Map<string, boolean>();
  return create<TabStatusState>()((set, get) => ({
    statuses: new Map<string, TabStatus>(),

    applyCoarse(tabId, next, background, backgroundAt): void {
      const prev = get().statuses.get(tabId);
      const running = next.live && next.turn === "running";
      const needsApproval = next.live && next.needsApproval;
      const turnEdge = prev !== undefined && next.live && isTurnCompletion(prev.running ? "running" : "idle", next.turn);
      const backgroundAgents = next.live ? next.backgroundAgents : 0;
      const backgroundTasks = next.live ? next.backgroundTasks : 0;
      const hadWork = prev !== undefined && prev.backgroundAgents + prev.backgroundTasks > 0;
      const hasWork = backgroundAgents + backgroundTasks > 0;
      const workEdge = hadWork && !hasWork && next.live && next.turn !== "running";
      // Agent cards can take the tab from busy to idle before the commands are abandoned.
      const agentsAbandonedWhileBusy = running && backgroundAgents === 0 && (prev?.backgroundAgents ?? 0) > 0 && backgroundTasks > 0;
      const abandonNow = next.live && next.backgroundAgentsAbandoned && ((hadWork && !hasWork) || agentsAbandonedWhileBusy);
      // A turn that starts or new work makes an earlier mark history.
      const startedWork = (running && prev?.running !== true) || (!hadWork && hasWork);
      const marked = abandonNow || (abandonMark.get(tabId) === true && !startedWork);
      const completed = turnEdge && !marked;
      const agentsCompleted = workEdge && !marked;
      // An edge swallows the mark; until one comes it waits.
      const keepMark = marked && !(turnEdge || workEdge);
      if (keepMark) abandonMark.set(tabId, true);
      else if (abandonMark.size > 0) abandonMark.delete(tabId);
      const attention = running ? false : completed ? background : agentsCompleted ? workEndedUnseen(next, prev, backgroundAgents, background, backgroundAt) : (prev?.attention ?? false);
      if (
        prev !== undefined &&
        prev.running === running &&
        prev.needsApproval === needsApproval &&
        prev.attention === attention &&
        prev.backgroundAgents === backgroundAgents &&
        prev.backgroundTasks === backgroundTasks
      ) {
        return;
      }
      const statuses = new Map(get().statuses);
      statuses.set(tabId, { running, needsApproval, attention, backgroundAgents, backgroundTasks });
      set({ statuses });
    },

    clearAttention(tabId): void {
      const prev = get().statuses.get(tabId);
      if (prev === undefined || !prev.attention) {
        return;
      }
      const statuses = new Map(get().statuses);
      statuses.set(tabId, { ...prev, attention: false });
      set({ statuses });
    },

    remove(tabId): void {
      abandonMark.delete(tabId);
      if (!get().statuses.has(tabId)) {
        return;
      }
      const statuses = new Map(get().statuses);
      statuses.delete(tabId);
      set({ statuses });
    },

    reset(): void {
      abandonMark.clear();
      set({ statuses: new Map<string, TabStatus>() });
    },
  }));
}

export type TabStatusStoreApi = ReturnType<typeof createTabStatusStore>;

/** The app's single tab-status store (mirrors tabs-store.ts's `useTabsStore`). */
export const useTabStatusStore = createTabStatusStore();
