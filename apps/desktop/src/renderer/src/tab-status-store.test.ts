/**
 * tab-status-store tests (slice-R10-cut §4.1): the cross-tab coarse-status
 * mirror's pure surface — the storm guard (a repeat tuple never changes the
 * map identity), the live-gate that suppresses phantom-attention on host
 * exit/respawn, the sticky-attention semantics, and the three total-function
 * projections (`isTurnCompletion`/`deriveCoarse`/`rowStatusKind`). Isolated
 * `createTabStatusStore()` per case, the same isolation discipline as
 * tabs-store.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  createTabStatusStore,
  deriveCoarse,
  isTurnCompletion,
  rowStatusKind,
  SETTLED_AT_FRESH_MS,
  type CoarseStatus,
  type TabStatus,
} from "./tab-status-store.js";
import { createDesktopStore, type DesktopState, type TurnState } from "./store.js";

/** Shorthand for a CoarseStatus tuple: `coarse(turn, needsApproval, live)`. */
function coarse(
  turn: TurnState["status"],
  needsApproval: boolean,
  live: boolean,
  backgroundAgents = 0,
  backgroundAgentsAbandoned = false,
  backgroundTasks = 0,
): CoarseStatus {
  return { turn, needsApproval, live, backgroundAgents, backgroundAgentsAbandoned, backgroundTasks };
}

/** Builds a deriveCoarse input (a slice of DesktopState) from primitives. `waitingSubagents` defaults to empty (regression: an ordinary tab with no children). */
function deriveInput(
  turn: TurnState["status"],
  connection: DesktopState["connection"],
  permission: DesktopState["permission"],
  waitingSubagents: ReadonlySet<string> = new Set(),
  engineBackgroundAgents: DesktopState["engineBackgroundAgents"] = { count: 0, abandoned: false },
  runningBackgroundChildren: DesktopState["runningBackgroundChildren"] = 0,
  runningBackgroundTasks: DesktopState["runningBackgroundTasks"] = 0,
): Pick<
  DesktopState,
  "turn" | "connection" | "permission" | "waitingSubagents" | "liveSubagents" | "backgroundChildren" | "engineBackgroundAgents" | "runningBackgroundChildren" | "runningBackgroundTasks"
> {
  return {
    turn: { status: turn, turnId: null, requestId: null },
    connection,
    permission,
    waitingSubagents,
    liveSubagents: new Set<string>(),
    backgroundChildren: [],
    engineBackgroundAgents,
    runningBackgroundChildren,
    runningBackgroundTasks,
  };
}

/** A stand-in non-null permission request — deriveCoarse only checks `!== null`. */
const SOME_PERMISSION = {} as unknown as NonNullable<DesktopState["permission"]>;

describe("tab-status-store — applyCoarse / clearAttention / remove", () => {
  it("1. seed: applies an all-false entry to an empty store and changes the map identity", () => {
    const store = createTabStatusStore();
    const before = store.getState().statuses;

    store.getState().applyCoarse("t1", coarse("idle", false, false), true);

    expect(store.getState().statuses.get("t1")).toEqual({ running: false, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
    expect(store.getState().statuses).not.toBe(before);
  });

  it("2. storm guard: a repeated identical coarse call leaves the map identity untouched", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, false), true);
    const afterSeed = store.getState().statuses;

    // Exact repeat of the seed → bail, same identity.
    store.getState().applyCoarse("t1", coarse("idle", false, false), true);
    expect(store.getState().statuses).toBe(afterSeed);

    // A real flip changes identity; repeating THAT flip bails again.
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    const afterFlip = store.getState().statuses;
    expect(afterFlip).not.toBe(afterSeed);
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    expect(store.getState().statuses).toBe(afterFlip);
  });

  it("3. running: a live running turn sets running:true with a new identity", () => {
    const store = createTabStatusStore();
    const before = store.getState().statuses;

    store.getState().applyCoarse("t1", coarse("running", false, true), false);

    expect(store.getState().statuses.get("t1")).toEqual({ running: true, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
    expect(store.getState().statuses).not.toBe(before);
  });

  it("4. co-occurrence: permission does not cancel running in the data; settling clears only needsApproval", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);

    store.getState().applyCoarse("t1", coarse("running", true, true), false);
    expect(store.getState().statuses.get("t1")).toEqual({ running: true, needsApproval: true, attention: false, backgroundAgents: 0, backgroundTasks: 0 });

    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    expect(store.getState().statuses.get("t1")).toEqual({ running: true, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("5. background completion sets attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);

    store.getState().applyCoarse("t1", coarse("idle", false, true), /* background */ true);

    expect(store.getState().statuses.get("t1")).toEqual({ running: false, needsApproval: false, attention: true, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("6. active completion does NOT set attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);

    store.getState().applyCoarse("t1", coarse("idle", false, true), /* background */ false);

    expect(store.getState().statuses.get("t1")).toEqual({ running: false, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("7. attention is sticky across a non-flip: an identical idle coarse bails and attention stays true", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    store.getState().applyCoarse("t1", coarse("idle", false, true), true);
    const withAttention = store.getState().statuses;
    expect(withAttention.get("t1")?.attention).toBe(true);

    store.getState().applyCoarse("t1", coarse("idle", false, true), true);
    expect(store.getState().statuses).toBe(withAttention);
    expect(store.getState().statuses.get("t1")?.attention).toBe(true);
  });

  it("8. a new turn clears attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    store.getState().applyCoarse("t1", coarse("idle", false, true), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(true);

    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    expect(store.getState().statuses.get("t1")).toEqual({ running: true, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("9. live gate: a host exit mid-turn writes running:false but mints no attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);

    // Host dies: turn.status frozen at "running", connection no longer ready.
    store.getState().applyCoarse("t1", coarse("running", false, /* live */ false), true);

    expect(store.getState().statuses.get("t1")).toEqual({ running: false, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("10. live gate: a respawn reset mints no attention and the ready re-settle bails", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    store.getState().applyCoarse("t1", coarse("running", false, false), true); // host exit
    store.getState().applyCoarse("t1", coarse("idle", false, false), true); // respawn reset (still not live)
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);

    const beforeReady = store.getState().statuses;
    store.getState().applyCoarse("t1", coarse("idle", false, true), true); // connection→ready, all-false already
    expect(store.getState().statuses).toBe(beforeReady);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("11. dead-host permission is masked in the data (live gate)", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", true, /* live */ false), false);
    expect(store.getState().statuses.get("t1")).toEqual({ running: false, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 });
  });

  it("12. clearAttention: clears when set, no-op when already clear, no-op for an unknown tabId", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    store.getState().applyCoarse("t1", coarse("idle", false, true), true);
    const withAttention = store.getState().statuses;
    expect(withAttention.get("t1")?.attention).toBe(true);

    store.getState().clearAttention("t1");
    expect(store.getState().statuses).not.toBe(withAttention);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);

    // Already clear → same identity.
    const cleared = store.getState().statuses;
    store.getState().clearAttention("t1");
    expect(store.getState().statuses).toBe(cleared);

    // Unknown tabId → same identity.
    store.getState().clearAttention("ghost");
    expect(store.getState().statuses).toBe(cleared);
  });

  it("13. remove: deletes the entry with a new identity, no-op for an unknown tabId", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    const before = store.getState().statuses;

    store.getState().remove("t1");
    expect(store.getState().statuses).not.toBe(before);
    expect(store.getState().statuses.has("t1")).toBe(false);

    const afterRemove = store.getState().statuses;
    store.getState().remove("ghost");
    expect(store.getState().statuses).toBe(afterRemove);
  });

  it("14. two tabs are independent: a flip on one never touches the other's entry", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true), false);
    store.getState().applyCoarse("t2", coarse("idle", false, true), false);
    const t2Entry = store.getState().statuses.get("t2");

    store.getState().applyCoarse("t1", coarse("running", false, true), false);
    expect(store.getState().statuses.get("t2")).toBe(t2Entry);

    const t1Entry = store.getState().statuses.get("t1");
    store.getState().applyCoarse("t2", coarse("running", false, true), false);
    expect(store.getState().statuses.get("t1")).toBe(t1Entry);
  });
});

describe("tab-status-store — pure projections", () => {
  it("15. isTurnCompletion: only running→idle is a completion", () => {
    expect(isTurnCompletion("running", "idle")).toBe(true);
    expect(isTurnCompletion("idle", "running")).toBe(false);
    expect(isTurnCompletion("idle", "idle")).toBe(false);
    expect(isTurnCompletion("running", "running")).toBe(false);
  });

  it("16. deriveCoarse: projects turn/permission/liveness from a DesktopState slice", () => {
    expect(deriveCoarse(deriveInput("running", "ready", SOME_PERMISSION))).toEqual({
      turn: "running",
      needsApproval: true,
      live: true,
      backgroundAgents: 0,
      backgroundAgentsAbandoned: false,
      backgroundTasks: 0,
    });
    expect(deriveCoarse(deriveInput("running", "host_exited", null)).live).toBe(false);
    expect(deriveCoarse(deriveInput("idle", "awaiting_host_ready", null)).live).toBe(false);
    expect(deriveCoarse(deriveInput("idle", "ready", null)).needsApproval).toBe(false);
  });

  it("shows activity after the parent finishes and marks completion only after the last child settles", () => {
    const store = createTabStatusStore();
    const idle = deriveInput("idle", "ready", null);
    const child = { childSessionId: "child", agentType: "test", description: "test", startedAt: 1 };
    for (const state of [
      { ...idle, liveSubagents: new Set(["native"]), backgroundChildren: [child] },
      { ...idle, backgroundChildren: [child] },
    ]) {
      store.getState().applyCoarse("tab", deriveCoarse(state), true);
      expect(store.getState().statuses.get("tab")).toMatchObject({ running: true, attention: false });
    }
    store.getState().applyCoarse("tab", deriveCoarse(idle), true);
    expect(store.getState().statuses.get("tab")).toMatchObject({ running: false, attention: true });
  });

  it("16b. S1: deriveCoarse.needsApproval is true from a waiting CHILD alone, with the tab's own permission null", () => {
    expect(deriveCoarse(deriveInput("running", "ready", null, new Set(["call-1"]))).needsApproval).toBe(true);
  });

  it("16c. S1: deriveCoarse.needsApproval goes false once the last waiting child clears (empty Set, not just non-null check)", () => {
    expect(deriveCoarse(deriveInput("idle", "ready", null, new Set())).needsApproval).toBe(false);
  });

  it("16d. S1 regression: a tab with no children (deriveInput's default empty Set) keeps the pre-existing own-permission-only projection", () => {
    expect(deriveCoarse(deriveInput("idle", "ready", SOME_PERMISSION)).needsApproval).toBe(true);
    expect(deriveCoarse(deriveInput("idle", "ready", null)).needsApproval).toBe(false);
  });

  it("17. rowStatusKind: precedence host-exited > permission > running > attention > null", () => {
    const fullTrue: TabStatus = { running: true, needsApproval: true, attention: true, backgroundAgents: 0, backgroundTasks: 0 };
    expect(rowStatusKind(fullTrue, true)).toBe("host-exited");
    expect(rowStatusKind({ running: true, needsApproval: true, attention: false, backgroundAgents: 0, backgroundTasks: 0 }, false)).toBe("permission");
    expect(rowStatusKind({ running: true, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 }, false)).toBe("running");
    expect(rowStatusKind({ running: false, needsApproval: false, attention: true, backgroundAgents: 0, backgroundTasks: 0 }, false)).toBe("attention");
    expect(rowStatusKind({ running: false, needsApproval: false, attention: false, backgroundAgents: 0, backgroundTasks: 0 }, false)).toBeNull();
    expect(rowStatusKind(undefined, true)).toBe("host-exited");
    expect(rowStatusKind(undefined, false)).toBeNull();
  });
});

describe("tab-status-store — background agents", () => {
  it("deriveCoarse sums Claude agents and running detached children", () => {
    const derived = deriveCoarse(
      deriveInput("idle", "ready", null, new Set(), { count: 2, abandoned: true }, 1),
    );
    expect(derived.backgroundAgents).toBe(3);
    expect(derived.backgroundAgentsAbandoned).toBe(true);
  });

  it("shows the count on a live host", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), true);
    expect(store.getState().statuses.get("t1")?.backgroundAgents).toBe(2);
  });

  it("shows 0 when the host is not live", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, false, 2), true);
    expect(store.getState().statuses.get("t1")?.backgroundAgents).toBe(0);
  });

  it("a drop to 0 on an unseen tab raises attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), true);
    store.getState().applyCoarse("t1", coarse("idle", false, true, 0), true);
    expect(store.getState().statuses.get("t1")).toEqual({
      running: false,
      needsApproval: false,
      attention: true,
      backgroundAgents: 0,
      backgroundTasks: 0,
    });
  });

  it("on the active tab it does not", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), false);
    store.getState().applyCoarse("t1", coarse("idle", false, true, 0), false);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("abandoned drop is not a completion", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), true);
    store.getState().applyCoarse("t1", coarse("idle", false, true, 0, true), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("a live tab with count going not-live raises no attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), true);
    store.getState().applyCoarse("t1", coarse("idle", false, false, 0), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("a stale abandoned flag does not swallow a later AnyCode child drop to 0", () => {
    const desktop = createDesktopStore();
    const mirror = createTabStatusStore();
    const send = (message: object) => desktop.getState().applyHostMessage(message as never);
    const apply = () => mirror.getState().applyCoarse("t1", deriveCoarse(desktop.getState()), true);
    send({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
    const child = { childSessionId: "c1" };
    send({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_background_agents", count: 2, abandoned: false } });
    send({ type: "background_children", children: [child] });
    apply();
    expect(mirror.getState().statuses.get("t1")?.backgroundAgents).toBe(3);
    send({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_background_agents", count: 0, abandoned: true } });
    apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundAgents: 1, attention: false });
    send({ type: "background_children", children: [] });
    apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundAgents: 0, attention: true });
  });

  it("agents settling during a running turn do not raise attention", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), true);
    store.getState().applyCoarse("t1", coarse("running", false, true, 0), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("a count change re-renders, an identical snapshot does not", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", coarse("idle", false, true, 1), false);
    const first = store.getState().statuses;
    store.getState().applyCoarse("t1", coarse("idle", false, true, 1), false);
    expect(store.getState().statuses).toBe(first);
    store.getState().applyCoarse("t1", coarse("idle", false, true, 2), false);
    expect(store.getState().statuses).not.toBe(first);
  });
});

describe("tab-status-store — background tasks", () => {
  const tasksCoarse = (agents: number, tasks: number, abandoned = false, turn: TurnState["status"] = "idle") =>
    coarse(turn, false, true, agents, abandoned, tasks);

  it("deriveCoarse carries the running task count", () => {
    expect(deriveCoarse(deriveInput("idle", "ready", null, new Set(), { count: 1, abandoned: false }, 0, 3)).backgroundTasks).toBe(3);
  });

  it("the mirror shows the count on a live host and 0 otherwise", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", tasksCoarse(0, 2), true);
    expect(store.getState().statuses.get("t1")?.backgroundTasks).toBe(2);
    store.getState().applyCoarse("t1", coarse("idle", false, false, 0, false, 2), true);
    expect(store.getState().statuses.get("t1")?.backgroundTasks).toBe(0);
  });

  it("Bash only 1 -> 0 on an unseen tab raises the dot", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", tasksCoarse(0, 1), true);
    store.getState().applyCoarse("t1", tasksCoarse(0, 0), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(true);
  });

  it("raises the dot only when the TOTAL reaches 0", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", tasksCoarse(1, 1), true);
    store.getState().applyCoarse("t1", tasksCoarse(1, 0), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
    store.getState().applyCoarse("t1", tasksCoarse(0, 0), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(true);
  });

  it("a running turn suppresses the dot", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", tasksCoarse(0, 1), true);
    store.getState().applyCoarse("t1", tasksCoarse(0, 0, false, "running"), true);
    expect(store.getState().statuses.get("t1")?.attention).toBe(false);
  });

  it("an abandon (running task -> unknown, flag set in the same snapshot) raises no dot; new work then its completion does", () => {
    const desktop = createDesktopStore();
    const mirror = createTabStatusStore();
    const send = (event: object) => desktop.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
    const apply = () => mirror.getState().applyCoarse("t1", deriveCoarse(desktop.getState()), true);
    const task = { type: "claude_background_task", kind: "bash", description: "x", startedAt: 1 };
    desktop.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
    desktop.setState({ engine: { id: "claude" } } as never);
    send({ ...task, taskId: "a", toolCallId: "ca", status: "running" });
    apply();
    expect(mirror.getState().statuses.get("t1")?.backgroundTasks).toBe(1);
    send({ ...task, taskId: "a", toolCallId: "ca", status: "unknown", abandoned: true });
    apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: false });
    send({ ...task, taskId: "b", toolCallId: "cb", status: "running" });
    apply();
    send({ ...task, taskId: "b", toolCallId: "cb", status: "completed" });
    apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: true });
  });
});

describe("tab-status-store — an abandon is tied to its own transition", () => {
  const at = (turn: TurnState["status"], agents: number, abandoned: boolean, tasks = 0, settledAt?: number): CoarseStatus =>
    ({ ...coarse(turn, false, true, agents, abandoned, tasks), ...(settledAt === undefined ? {} : { backgroundAgentsSettledAt: settledAt }) });
  const attention = (store: ReturnType<typeof createTabStatusStore>) => store.getState().statuses.get("t1")?.attention;

  it("raises no dot when the agents are abandoned and the cards that kept the tab busy leave a frame later", () => {
    const store = createTabStatusStore();
    const apply = (next: CoarseStatus) => store.getState().applyCoarse("t1", next, true);
    apply(at("running", 1, false));
    // The CLI went away: the count goes to 0 flagged as an abandon while the cards are still there ...
    apply(at("running", 0, true));
    expect(attention(store)).toBe(false);
    // ... and their cancelled ends then take the tab from busy to idle. That edge is the abandon's, not a completion.
    apply(at("idle", 0, true));
    expect(attention(store)).toBe(false);
  });

  it("raises no dot when the work is abandoned on an idle tab in one update", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at("idle", 0, false, 1), true);
    store.getState().applyCoarse("t1", at("idle", 0, true, 0), true);
    expect(attention(store)).toBe(false);
  });

  it("a turn that starts after an abandon makes it history: the turn's completion is real, though the flag is still set", () => {
    const store = createTabStatusStore();
    const apply = (next: CoarseStatus) => store.getState().applyCoarse("t1", next, true);
    apply(at("running", 1, false));
    apply(at("running", 0, true));
    apply(at("idle", 0, true));
    apply(at("running", 0, true));
    apply(at("idle", 0, true));
    expect(attention(store)).toBe(true);
  });

  it("new work makes it history too: the next completion of that work is real", () => {
    const store = createTabStatusStore();
    const apply = (next: CoarseStatus) => store.getState().applyCoarse("t1", next, true);
    apply(at("idle", 0, false, 1));
    apply(at("idle", 0, true, 0));
    expect(attention(store)).toBe(false);
    apply(at("idle", 0, true, 1));
    apply(at("idle", 0, false, 0));
    expect(attention(store)).toBe(true);
  });

  it("an abandon that waits for an edge that never comes does not swallow the completion of later work", () => {
    const store = createTabStatusStore();
    const apply = (next: CoarseStatus) => store.getState().applyCoarse("t1", next, true);
    apply(at("running", 1, false));
    apply(at("running", 0, true));   // marked, and the tab is still busy
    apply(at("running", 1, false));  // new work while still busy
    apply(at("idle", 1, false));     // busy ends, work goes on: nothing to raise
    apply(at("idle", 0, false));     // the work completes
    expect(attention(store)).toBe(true);
  });

  it("the flag alone, set while the tab had no work, marks nothing", () => {
    const store = createTabStatusStore();
    const apply = (next: CoarseStatus) => store.getState().applyCoarse("t1", next, true);
    apply(at("idle", 0, true));
    apply(at("running", 0, true));
    apply(at("idle", 0, true));
    expect(attention(store)).toBe(true);
  });

  it("is not applied on a host that is not live", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at("idle", 0, false, 1), true);
    store.getState().applyCoarse("t1", { ...at("idle", 0, true, 0), live: false }, true);
    expect(attention(store)).toBe(false);
  });

  it("remove and reset forget a pending mark", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at("running", 1, false), true);
    store.getState().applyCoarse("t1", at("running", 0, true), true);
    store.getState().remove("t1");
    store.getState().applyCoarse("t1", at("idle", 0, false, 0), true);
    store.getState().applyCoarse("t1", at("running", 0, false), true);
    store.getState().applyCoarse("t1", at("idle", 0, false), true);
    expect(attention(store)).toBe(true);
    store.getState().applyCoarse("t1", at("running", 1, false), true);
    store.getState().applyCoarse("t1", at("running", 0, true), true);
    store.getState().reset();
    store.getState().applyCoarse("t1", at("idle", 0, false), true);
    store.getState().applyCoarse("t1", at("running", 0, false), true);
    store.getState().applyCoarse("t1", at("idle", 0, false), true);
    expect(attention(store)).toBe(true);
  });
});

describe("tab-status-store — whether anyone was looking when the work ended", () => {
  const at = (settledAt: number | undefined, agents: number, tasks = 0, turn: TurnState["status"] = "idle"): CoarseStatus =>
    ({ ...coarse(turn, false, true, agents, false, tasks), ...(settledAt === undefined ? {} : { backgroundAgentsSettledAt: settledAt }) });
  const attention = (store: ReturnType<typeof createTabStatusStore>) => store.getState().statuses.get("t1")?.attention;

  it("a result that ended while the tab was on screen stays seen when the report comes after the user left", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at(undefined, 1), false);
    // The report arrives with the tab already in the background, but the work ended while it was visible.
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0), true, () => false);
    expect(attention(store)).toBe(false);
  });

  it("raises the dot when the tab was already in the background at that moment", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at(undefined, 1), true);
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0), true, () => true);
    expect(attention(store)).toBe(true);
  });

  it("asks about the moment the work ended, not the moment of the report", () => {
    const store = createTabStatusStore();
    const settledAt = Date.now() - 200;
    const asked: number[] = [];
    store.getState().applyCoarse("t1", at(undefined, 1), true);
    store.getState().applyCoarse("t1", at(settledAt, 0), true, (when) => { asked.push(when); return true; });
    expect(asked).toEqual([settledAt]);
  });

  it("an old settle time is not read: work that ends later, with no new report, uses the arrival", () => {
    const store = createTabStatusStore();
    const stale = Date.now() - SETTLED_AT_FRESH_MS - 1;
    store.getState().applyCoarse("t1", at(stale, 0, 1), true);
    store.getState().applyCoarse("t1", at(stale, 0, 0), true, () => false);
    expect(attention(store)).toBe(true);
  });

  it("a tab that was hidden when the work ended and is on screen by the time it is reported gets no dot", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at(undefined, 1), true);
    // The user visited the tab inside the hold: it is not in the background now, though it was when the work ended.
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0), false, () => true);
    expect(attention(store)).toBe(false);
  });

  it("reads the settle time only when the agents dropped in this update: a command that ends later is judged on arrival", () => {
    const store = createTabStatusStore();
    const settledAt = Date.now() - 100;
    store.getState().applyCoarse("t1", at(settledAt, 0, 1), true);
    const asked: number[] = [];
    // The agents were already at 0; the command ends now, in the background, with the agents' settle time still in the state.
    store.getState().applyCoarse("t1", at(settledAt, 0, 0), true, (when) => { asked.push(when); return false; });
    expect(asked).toEqual([]);
    expect(attention(store)).toBe(true);
  });

  it("asks nothing when the tab is on screen or the work did not end", () => {
    const store = createTabStatusStore();
    const asked: number[] = [];
    store.getState().applyCoarse("t1", at(undefined, 1), false);
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0), false, (when) => { asked.push(when); return true; });
    expect(asked).toEqual([]);
  });

  it("without a lookup the arrival decides, as before", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at(undefined, 1), false);
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0), false);
    expect(attention(store)).toBe(false);
    const other = createTabStatusStore();
    other.getState().applyCoarse("t1", at(undefined, 1), true);
    other.getState().applyCoarse("t1", at(Date.now() - 100, 0), true);
    expect(attention(other)).toBe(true);
  });

  it("does not touch a turn completion, which is decided on arrival", () => {
    const store = createTabStatusStore();
    store.getState().applyCoarse("t1", at(undefined, 0, 0, "running"), true);
    store.getState().applyCoarse("t1", at(Date.now() - 100, 0, 0, "idle"), true, () => false);
    expect(attention(store)).toBe(true);
  });

  it("deriveCoarse carries the time the engine's count really reached 0", () => {
    expect(deriveCoarse(deriveInput("idle", "ready", null, new Set(), { count: 0, abandoned: false, settledAt: 42 })).backgroundAgentsSettledAt).toBe(42);
    expect(deriveCoarse(deriveInput("idle", "ready", null, new Set(), { count: 1, abandoned: false })).backgroundAgentsSettledAt).toBeUndefined();
  });
});

describe("tab-status-store — one command settled as unknown among others", () => {
  function claudeTab() {
    const desktop = createDesktopStore();
    const mirror = createTabStatusStore();
    desktop.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
    desktop.setState({ engine: { id: "claude" } } as never);
    const task = { type: "claude_background_task", kind: "bash", description: "x", startedAt: 1 };
    const send = (taskId: string, status: string, abandoned?: true) => desktop.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { ...task, taskId, toolCallId: `c${taskId}`, status, abandoned } as never });
    const apply = () => mirror.getState().applyCoarse("t1", deriveCoarse(desktop.getState()), true);
    return { desktop, mirror, send, apply };
  }

  it.each(["idle", "running"] as const)("raises the unseen-result dot after a snapshot omits the last command on a %s tab", (turn) => {
    const { desktop, mirror, send, apply } = claudeTab();
    if (turn === "running") desktop.setState({ turn: { status: "running", turnId: "owner", requestId: null } });
    send("a", "running"); apply();
    send("a", "unknown"); apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: turn === "idle" });
    send("a", "completed"); apply();
    if (turn === "running") {
      expect(mirror.getState().statuses.get("t1")?.attention).toBe(false);
      desktop.getState().applyHostMessage({ type: "agent_event", turnId: "owner", event: { type: "loop_end", reason: "completed", turns: 1 } });
      apply();
    }
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: true });
  });

  it("a snapshot settling one of two commands does not swallow the completion of the other", () => {
    const { desktop, mirror, send, apply } = claudeTab();
    send("a", "running"); send("b", "running"); apply();
    expect(mirror.getState().statuses.get("t1")?.backgroundTasks).toBe(2);
    send("a", "unknown"); apply();
    expect(desktop.getState().engineBackgroundAgents.abandoned).toBe(false);
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 1, attention: false });
    send("b", "completed"); apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: true });
  });

  it("the CLI going away settles them all: the last one carries the abandon and raises no dot", () => {
    const { desktop, mirror, send, apply } = claudeTab();
    send("a", "running"); send("b", "running"); apply();
    send("a", "unknown", true); apply();
    send("b", "unknown", true); apply();
    expect(desktop.getState().engineBackgroundAgents.abandoned).toBe(true);
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: false });
  });

  it("suppresses attention when the connection ends after another command already completed", () => {
    const { mirror, send, apply } = claudeTab();
    send("a", "running"); send("b", "running"); apply();
    send("a", "completed"); apply();
    send("b", "unknown", true); apply();
    expect(mirror.getState().statuses.get("t1")).toMatchObject({ backgroundTasks: 0, attention: false });
  });
});
