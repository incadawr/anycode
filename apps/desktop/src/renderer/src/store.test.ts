import { contextWindowSettingsTarget } from "./components/Composer.js";
import { modelSettingsPick, modelSettingsWrites } from "./components/ModelPill.js";
import { agentMessageText, type AgentEnvelope } from "../../shared/communication.js";
import { TurnTranslator } from "../../host/engines/codex/event-translator.js";
import { CollabAgentCardIndex } from "../../host/engines/codex/collab-agent-index.js";
/**
 * Store reducer tests (design/phase-mvp.md §10, MVP.4 criterion): a fixture
 * sequence of HostToUiMessage -> expected transcript, fake-scheduler
 * "N deltas -> 1 flush" batching, a tool card walking
 * proposed -> running -> outcome, and turn_rejected/host_exited states.
 *
 * Every test builds its own store via `createDesktopStore` (not the
 * `useDesktopStore` singleton) with a manual FrameScheduler double, so the
 * buffered-delta state and flushScheduled flag never leak between cases.
 */
import { describe, expect, it, vi } from "vitest";
import { compactionRowText } from "./components/MessageList.js";
import {
  providerQuotaToWire,
  accumulateSessionTokens,
  buildConfirmedGitCommand,
  createDesktopStore,
  isSessionBusy,
  projectHistoryToBlocks,
  SUBAGENT_ACTIVITY_RING,
  WORKFLOW_ACTIVITY_RING,
  type FrameScheduler,
  type GitDestructiveIntent,
  type SubagentSubStatus,
  type TranscriptBlock,
  type WorkflowSubStatus,
} from "./store.js";
// the global settings-store singleton — provider_quota projects
// the observation onto its snapshot's matching connection lastQuota.
import { useSettingsStore } from "./settings-store.js";
import { createAutomationFacade, type AnycodeBridge } from "./automation.js";
// Pure formatter reused ONLY for assertion (slice S1 W5, CUT-S1 §3
// W5 test 9): NOT a component render — ToolCallCard.tsx itself is untouched
// by this slice. Same "pure function exported from a .tsx, imported by a
// .test.ts" precedent as ToolCallCard.test.ts's own import below it.
import { activityRows, childActionBadge, workflowStepKind } from "./components/ToolCallCard.js";
import { createTabRegistry } from "./tab-registry.js";
import { createTabsStore } from "./tabs-store.js";
import { loadConnectionSwitches } from "./provider-switch-log.js";
import type { ConnectionSwitchRecord } from "./provider-switch-log.js";
import type {
  HostToUiMessage,
  WireCheckpointMeta,
  WireContextBreakdown,
  WireEnvStatus,
  WireGitStatus,
  WireHistoryItem,
} from "../../shared/protocol.js";
import type {
  BackgroundTaskSnapshot,
  CodexRateLimitsWire,
  CommandHookDeclaration,
  GitBranchInfo,
  GitCommitInfo,
  LspServerStatus,
  McpServerStatus,
  SubagentCardSnapshotV1,
  WorkflowCardSnapshotV1,
} from "@anycode/core";
import type { AgentEvent } from "@anycode/core";
import type { WireAgentEvent } from "../../shared/protocol.js";
import type { CreateTabResult, CloseTabResult, SessionSummary } from "../../shared/tabs.js";

/** A FrameScheduler double that captures the flush callback instead of running it, so tests control frame timing explicitly. */
function createManualScheduler(): {
  scheduler: FrameScheduler;
  runPending: () => void;
  scheduleCallCount: () => number;
} {
  let pending: (() => void) | null = null;
  const schedule = vi.fn((cb: () => void) => {
    pending = cb;
  });
  return {
    scheduler: { schedule },
    runPending(): void {
      const cb = pending;
      pending = null;
      cb?.();
    },
    scheduleCallCount(): number {
      return schedule.mock.calls.length;
    },
  };
}

function findBlock<K extends TranscriptBlock["kind"]>(
  blocks: TranscriptBlock[],
  kind: K,
): Extract<TranscriptBlock, { kind: K }> | undefined {
  return blocks.find((b): b is Extract<TranscriptBlock, { kind: K }> => b.kind === kind);
}

describe("desktop store — connection lifecycle", () => {
  it("starts awaiting_port, tracks host_ready/setHostExited/setAwaitingPort transitions, preserves the transcript across the host_exited/awaiting_port gap, but resets it once the respawned host's host_ready lands (design F2)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    expect(store.getState().connection).toBe("awaiting_port");

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().connection).toBe("ready");
    expect(store.getState().workspace).toBe("/ws");
    expect(store.getState().mode).toBe("build");
    expect(store.getState().model).toBe("m1");

    // Simulate a user message landing in the transcript (Composer's job, not applyHostMessage).
    store.setState((state) => ({
      transcript: [...state.transcript, { kind: "user_text", id: "req-1", text: "hi" }],
    }));

    store.getState().setHostExited();
    expect(store.getState().connection).toBe("host_exited");
    // Not a reset yet — connection-phase transitions alone (host_exited/
    // awaiting_port) never touch the session slice.
    expect(store.getState().transcript).toHaveLength(1);

    store.getState().setAwaitingPort();
    expect(store.getState().connection).toBe("awaiting_port");
    expect(store.getState().transcript).toHaveLength(1);


    // respawn = resume, a new authoritative process) — it resets the session
    // slice BEFORE the session_history/replay that would follow on the real
    // port hydrates it from persisted truth. No session_history follows in
    // this fixture, so the honest result is an empty transcript (§8: the
    // dead host's live-rendered memory is really gone).
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().connection).toBe("ready");
    expect(store.getState().transcript).toHaveLength(0);
  });

  it("turn_rejected does not throw and leaves turn state untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const turnBefore = store.getState().turn;
    expect(() =>
      store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "busy" }),
    ).not.toThrow();
    expect(store.getState().turn).toEqual(turnBefore);

    expect(() =>
      store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "not_ready" }),
    ).not.toThrow();
    expect(store.getState().turn).toEqual(turnBefore);
  });

  it("stores an external engine projection and clears it when legacy core host_ready replaces the session", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "gpt-5.6-terra",
      sessionId: "codex-session",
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
          supportsModelSelection: false,
          supportsReasoningEffort: false,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
      },
    });
    expect(store.getState().engine?.id).toBe("codex");
    expect(store.getState().engine?.capabilities.supportsRewind).toBe(false);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "core-session" });
    expect(store.getState().engine).toBeNull();
  });

  it("stores a shell capability projection and clears it when legacy core host_ready replaces the session (design §2(f))", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "gpt-5.6-terra",
      sessionId: "codex-session",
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
          supportsModelSelection: false,
          supportsReasoningEffort: false,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
      },
      shell: { gitReadOnly: true, gitUserMutations: true, terminal: true },
    });
    expect(store.getState().shell).toEqual({ gitReadOnly: true, gitUserMutations: true, terminal: true });

    // A legacy core host_ready (no `shell` field at all) resets it to null,
    // NOT to a stale prior projection.
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "core-session" });
    expect(store.getState().shell).toBeNull();
  });

  it("defaults shell to null when host_ready carries an engine but omitted shell — consumers must treat null as every feature enabled, never as everything disabled", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "gpt-5.6-terra",
      sessionId: "codex-session",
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
          supportsModelSelection: false,
          supportsReasoningEffort: false,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
      },
    });
    expect(store.getState().shell).toBeNull();
  });

  it("host_ready and reasoning_effort_changed update available effort levels", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "glm-5.2",
      sessionId: "s1",
      reasoningEffort: "off",
      availableEffortLevels: ["off", "high", "max"],
    });
    expect(store.getState().reasoningEffort).toBe("off");
    store.getState().applyHostMessage({ type: "reasoning_effort_pending", effort: "max" });
    expect(store.getState().pendingReasoningEffort).toBe("max");
    store.getState().applyHostMessage({ type: "reasoning_effort_pending", effort: null });
    expect(store.getState().pendingReasoningEffort).toBeNull();
    expect(store.getState().availableEffortLevels).toEqual(["off", "high", "max"]);

    store.getState().applyHostMessage({
      type: "reasoning_effort_changed",
      effort: "max",
      availableEffortLevels: ["off", "high", "max"],
    });
    expect(store.getState().reasoningEffort).toBe("max");
    expect(store.getState().availableEffortLevels).toEqual(["off", "high", "max"]);
  });

  it("model_changed updates model + effort + levels in one shot (slice P7.15 · F14), ZERO new store slots", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "glm-5.2",
      sessionId: "s1",
      reasoningEffort: "high",
      availableEffortLevels: ["off", "high", "max"],
    });
    expect(store.getState().model).toBe("glm-5.2");

    // Switch to a NON-reasoning model: model updates, effort collapses to "off",
    // and levels become undefined (hides the effort segment of the pill).
    store.getState().applyHostMessage({
      type: "model_changed",
      model: "glm-4.6",
      reasoningEffort: "off",
    });
    expect(store.getState().model).toBe("glm-4.6");
    expect(store.getState().reasoningEffort).toBe("off");
    expect(store.getState().availableEffortLevels).toBeUndefined();

    // Switch back to a reasoning model: levels + effort return together.
    store.getState().applyHostMessage({
      type: "model_changed",
      model: "glm-5.2",
      reasoningEffort: "high",
      availableEffortLevels: ["off", "high", "max"],
    });
    expect(store.getState().model).toBe("glm-5.2");
    expect(store.getState().reasoningEffort).toBe("high");
    expect(store.getState().availableEffortLevels).toEqual(["off", "high", "max"]);
  });

  // W3 (renderer layer): these read `imageInput` straight off the
  // applied store state, so reverting the store's host_ready/model_changed
  // handlers (dropping the `imageInput: message.imageInput` assignment added
  // this wave) turns them red even with the W2 wire field still present on
  // the message — they discriminate the RENDERER integration, not the wire.
  it("host_ready carries the model image-input verdict into the store, both polarities", () => {
    const { scheduler } = createManualScheduler();
    const trueStore = createDesktopStore(scheduler);
    trueStore.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "claude-sonnet",
      sessionId: "s1",
      imageInput: true,
    });
    expect(trueStore.getState().imageInput).toBe(true);

    const falseStore = createDesktopStore(scheduler);
    falseStore.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "glm-5.2",
      sessionId: "s1",
      imageInput: false,
    });
    expect(falseStore.getState().imageInput).toBe(false);
  });

  it("host_ready without the imageInput field leaves the store slot undefined (legacy host, no gating — today's behavior)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().imageInput).toBeUndefined();
  });

  it("contextWindowAssumed follows host_ready and model_changed, undefined when the host omits it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().contextWindowAssumed).toBeUndefined();
    store.getState().applyHostMessage({ type: "model_changed", model: "ghost", reasoningEffort: "off", contextWindowAssumed: true });
    expect(store.getState().contextWindowAssumed).toBe(true);
    store.getState().applyHostMessage({ type: "model_changed", model: "glm-5.3", reasoningEffort: "off", contextWindowAssumed: false });
    expect(store.getState().contextWindowAssumed).toBe(false);
  });

  it("model_changed re-reads the verdict on a vision -> non-vision switch, and back", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "claude-sonnet",
      sessionId: "s1",
      imageInput: true,
    });
    expect(store.getState().imageInput).toBe(true);

    store.getState().applyHostMessage({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });
    expect(store.getState().model).toBe("glm-5.2");
    expect(store.getState().imageInput).toBe(false);

    store.getState().applyHostMessage({ type: "model_changed", model: "claude-sonnet", reasoningEffort: "off", imageInput: true });
    expect(store.getState().imageInput).toBe(true);
  });

  it("model_changed without imageInput resets the store slot to undefined (an engine session with no seam wired)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "claude-sonnet",
      sessionId: "s1",
      imageInput: true,
    });
    store.getState().applyHostMessage({ type: "model_changed", model: "other-model", reasoningEffort: "off" });
    expect(store.getState().imageInput).toBeUndefined();
  });
});

describe("desktop store — respawn-hydration reset (task 2.1.6, design F2)", () => {
  it("host_ready resets the session slice AND drains pending rAF delta buffers; a subsequent session_history then hydrates exactly the persisted items with zero duplicates", () => {
    const { scheduler, runPending, scheduleCallCount } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";

    // First "session": a live turn with an in-flight (un-flushed) delta, a
    // pending permission request, and a notice — everything host_ready must
    // discard on respawn.
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "text_start", id: "text-1" } });
    store
      .getState()
      .applyHostMessage({ type: "agent_event", turnId, event: { type: "text_delta", id: "text-1", text: "partial" } });
    store.getState().applyHostMessage({
      type: "permission_request",
      requestId: "perm-1",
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
    store.getState().setNotice({ kind: "turn_rejected", text: "boo" });

    // The delta is buffered, not yet flushed into the transcript.
    expect(scheduleCallCount()).toBe(1);
    expect(store.getState().transcript).toHaveLength(1);
    expect(store.getState().permission?.requestId).toBe("perm-1");
    expect(store.getState().notice?.kind).toBe("turn_rejected");
    expect(store.getState().turn.status).toBe("running");

    // Respawn: a new host_ready lands on this SAME store instance (design

    store.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "m1",
      sessionId: "s1",
    });

    expect(store.getState().transcript).toEqual([]);
    expect(store.getState().turn).toEqual({ status: "idle", turnId: null, requestId: null });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().notice).toBeNull();
    expect(store.getState().contextUsage).toBeNull();

    // The pre-reset scheduled flush firing late (its callback is stable
    // across the reset) must be a no-op: the buffers it would have drained
    // were cleared by the reset, not carried forward onto new blocks.
    runPending();
    expect(store.getState().transcript).toEqual([]);

    const items: WireHistoryItem[] = [
      { id: "h1", createdAt: 1, message: { role: "user", content: "hello" } },
      { id: "h2", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } },
    ];

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });
    expect(store.getState().transcript.map((b) => b.id)).toEqual(["h1:0", "h2:0"]);

    // A second identical session_history still doesn't duplicate (existing
    // per-block dedup, now composed with the reset rather than relied on
    // alone for respawn-safety).
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });
    expect(store.getState().transcript).toHaveLength(2);
  });

  it("a fresh session with no session_history is unaffected: host_ready on an already-empty slice is a no-op (page-load path unchanged)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    expect(store.getState().transcript).toEqual([]);
    expect(store.getState().turn).toEqual({ status: "idle", turnId: null, requestId: null });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().notice).toBeNull();
  });
});

describe("desktop store — waiting for network", () => {
  function runningStore() {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    return store;
  }
  const event = (store: ReturnType<typeof runningStore>, e: Record<string, unknown>) =>
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: e as never });

  it("waiting_for_network sets the flag; a recovery stream_retry clears it", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network" });
    expect(store.getState().waitingForNetwork).toBe(true);
    event(store, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 15000, reason: "connect timeout" });
    expect(store.getState().waitingForNetwork).toBe(false);
  });

  it("turn_end clears the flag", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network" });
    event(store, { type: "turn_end", turn: 1, finishReason: "error" });
    expect(store.getState().waitingForNetwork).toBe(false);
  });

  it("a waiting episode adds no transcript block and no error notice", () => {
    const store = runningStore();
    const before = store.getState().transcript.length;
    event(store, { type: "waiting_for_network" });
    expect(store.getState().transcript.length).toBe(before);
    expect(store.getState().notice).toBeNull();
  });

  // Review F3: the host dying ends any network wait by definition — the
  // banner must not render over "Host process exited" and Retry now must
  // not post network_retry_now into a dead port.
  it("setHostExited clears the flag (host gone ⇒ not waiting on the network)", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network" });
    expect(store.getState().waitingForNetwork).toBe(true);
    store.getState().setHostExited();
    expect(store.getState().waitingForNetwork).toBe(false);
    expect(store.getState().connection).toBe("host_exited");
  });

  // Review F5/F8(c): the recovery retry's wire event carries the wait
  // duration; the persisted line's data and the store notice must reflect it.
  it("a recovery stream_retry persists waitedMs on the transcript line (delayMs 0)", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network" });
    event(store, { type: "stream_retry", attempt: 3, maxAttempts: 8, delayMs: 0, waitedMs: 812_400, reason: "connect timeout" });
    expect(store.getState().waitingForNetwork).toBe(false);
    const line = store.getState().transcript.find((b) => b.kind === "stream_retry");
    expect(line).toMatchObject({ attempt: 3, delayMs: 0, waitedMs: 812_400, reason: "connect timeout" });
    expect(store.getState().notice?.text).toContain("Retry 3");
  });

  // Review F2: parent and inline-subagent children share one network, so both
  // can park at once. The banner must survive the FIRST recovery of a
  // simultaneous pair and clear on the second — not flicker away early.
  it("a subagent recovery does not clear the parent's banner (episode counting per source)", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network", waitSource: "parent" });
    event(store, { type: "waiting_for_network", waitSource: "subagent" });
    expect(store.getState().waitingForNetwork).toBe(true);
    // The child recovers first: the parent is still parked.
    event(store, { type: "network_wait_end", waitId: "c1", waitSource: "subagent", outcome: "recovered" });
    expect(store.getState().waitingForNetwork).toBe(true);
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 1, subagent: 0 });
    // Then the parent recovers: the banner clears.
    event(store, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, waitedMs: 6_000, waitSource: "parent", reason: "connect timeout" });
    expect(store.getState().waitingForNetwork).toBe(false);
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 0, subagent: 0 });
  });

  it("a subagent wait clears the banner on its network_wait_end (no recovery stream_retry is forwarded)", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network", waitSource: "subagent", waitId: "c1" });
    expect(store.getState().waitingForNetwork).toBe(true);
    event(store, { type: "network_wait_end", waitId: "c1", waitSource: "subagent", outcome: "recovered" });
    expect(store.getState().waitingForNetwork).toBe(false);
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 0, subagent: 0 });
  });

  it("a failed or cancelled subagent wait also closes its episode", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network", waitSource: "subagent", waitId: "c1" });
    event(store, { type: "network_wait_end", waitId: "c1", waitSource: "subagent", outcome: "failed" });
    expect(store.getState().waitingForNetwork).toBe(false);
  });

  it("overlapping parent and subagent waits keep the banner until both end", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network", waitSource: "parent", waitId: "p1" });
    event(store, { type: "waiting_for_network", waitSource: "subagent", waitId: "c1" });
    event(store, { type: "network_wait_end", waitId: "c1", waitSource: "subagent", outcome: "recovered" });
    expect(store.getState().waitingForNetwork).toBe(true);
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 1, subagent: 0 });
    event(store, { type: "network_wait_end", waitId: "p1", waitSource: "parent", outcome: "recovered" });
    // The parent's end event alone does not decrement; its recovery retry does.
    expect(store.getState().waitingForNetwork).toBe(true);
    event(store, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, waitedMs: 6_000, waitSource: "parent", reason: "connect timeout" });
    expect(store.getState().waitingForNetwork).toBe(false);
  });

  it("does not double-decrement: wait_end plus a labelled recovery retry closes one episode", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network", waitSource: "parent", waitId: "p1" });
    event(store, { type: "waiting_for_network", waitSource: "subagent", waitId: "c1" });
    event(store, { type: "waiting_for_network", waitSource: "subagent", waitId: "c2" });
    event(store, { type: "network_wait_end", waitId: "c1", waitSource: "subagent", outcome: "recovered" });
    event(store, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, waitedMs: 4_000, waitSource: "subagent", reason: "connect timeout" });
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 1, subagent: 1 });
    event(store, { type: "network_wait_end", waitId: "p1", outcome: "recovered" });
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 1, subagent: 1 });
    expect(store.getState().waitingForNetwork).toBe(true);
  });

  it("an unlabeled waiting event counts as the parent (legacy wire)", () => {
    const store = runningStore();
    event(store, { type: "waiting_for_network" });
    expect(store.getState().networkWaitEpisodes).toEqual({ parent: 1, subagent: 0 });
    event(store, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, waitedMs: 1_000, reason: "connect timeout" });
    expect(store.getState().waitingForNetwork).toBe(false);
  });
});

describe("desktop store — agent_event transcript accumulation", () => {
  it("surfaces finishReason=length as an output_truncated block", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "turn_end", turn: 1, finishReason: "length" } });
    expect(findBlock(store.getState().transcript, "output_truncated")).toBeDefined();
  });

  it("surfaces a degeneration AgentEvent as a degeneration block", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "degeneration", channel: "text", period: 296, repeats: 341, turn: 1 },
    });
    const block = findBlock(store.getState().transcript, "degeneration");
    expect(block).toBeDefined();
    expect(block).toMatchObject({ channel: "text", period: 296, repeats: 341 });
  });

  it("applies a full fixture sequence (text stream + tool call + loop_end) to the expected transcript, batching deltas via the injected scheduler", () => {
    const { scheduler, runPending, scheduleCallCount } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    expect(store.getState().turn).toMatchObject({ status: "running", turnId, requestId: "req-1" });

    const fixture: HostToUiMessage[] = [
      { type: "agent_event", turnId, event: { type: "turn_start", turn: 1 } },
      { type: "agent_event", turnId, event: { type: "text_start", id: "text-1" } },
      { type: "agent_event", turnId, event: { type: "text_delta", id: "text-1", text: "Hel" } },
      { type: "agent_event", turnId, event: { type: "text_delta", id: "text-1", text: "lo " } },
      { type: "agent_event", turnId, event: { type: "text_delta", id: "text-1", text: "world" } },
    ];
    for (const message of fixture) {
      store.getState().applyHostMessage(message);
    }

    // 3 deltas for the same block must coalesce into exactly one scheduled flush.
    expect(scheduleCallCount()).toBe(1);
    // Before the frame fires, the block exists but is still empty (batched, not yet applied).
    expect(findBlock(store.getState().transcript, "assistant_text")?.text).toBe("");

    runPending();
    expect(findBlock(store.getState().transcript, "assistant_text")?.text).toBe("Hello world");
    // Draining the buffer must not schedule another flush by itself.
    expect(scheduleCallCount()).toBe(1);

    store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "text_end", id: "text-1" } });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "tool_call", toolCall: { id: "call-1", name: "Bash", input: { command: "ls" } } },
    });
    let toolBlock = findBlock(store.getState().transcript, "tool_call");
    expect(toolBlock).toMatchObject({ toolCallId: "call-1", toolName: "Bash", status: "proposed", modelText: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "tool_execution_start", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } },
    });
    toolBlock = findBlock(store.getState().transcript, "tool_call");
    expect(toolBlock?.status).toBe("running");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: { toolCallId: "call-1", toolName: "Bash", status: "success", modelText: "ok", durationMs: 5 },
      },
    });
    toolBlock = findBlock(store.getState().transcript, "tool_call");
    expect(toolBlock?.status).toBe("success");
    expect(toolBlock?.modelText).toBe("ok");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "loop_end", reason: "completed", turns: 1 },
    });

    const loopEndBlock = findBlock(store.getState().transcript, "loop_end");
    expect(loopEndBlock).toMatchObject({ reason: "completed", turns: 1 });
    // loop_end must return the turn to idle so the composer/mode switch unblock.
    expect(store.getState().turn).toEqual({ status: "idle", turnId: null, requestId: null });

    const kinds = store.getState().transcript.map((b) => b.kind);
    expect(kinds).toEqual(["assistant_text", "tool_call", "loop_end"]);
  });

  it("batches reasoning_delta the same way as text_delta", () => {
    const { scheduler, runPending, scheduleCallCount } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });

    store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "reasoning_start", id: "r1" } });
    store
      .getState()
      .applyHostMessage({ type: "agent_event", turnId, event: { type: "reasoning_delta", id: "r1", text: "step " } });
    store
      .getState()
      .applyHostMessage({ type: "agent_event", turnId, event: { type: "reasoning_delta", id: "r1", text: "one" } });

    expect(scheduleCallCount()).toBe(1);
    expect(findBlock(store.getState().transcript, "reasoning")?.text).toBe("");
    runPending();
    expect(findBlock(store.getState().transcript, "reasoning")?.text).toBe("step one");
    expect(findBlock(store.getState().transcript, "reasoning")?.collapsed).toBe(false);
  });

  // Regression: the agent loop runs one streamText call per step, so the
  // AI-SDK stream-part id (event.id) is only unique *within* a step — thinking
  // is content-block index 0 every step, assistant text is index 1 every step.
  // The store must mint a turn-global block id so same-numbered stream parts
  // from different steps land on distinct transcript blocks; before that fix
  // the buffered delta for a re-used id was applied to EVERY block sharing it,
  // so the first block re-accumulated every later step's text (visible dup).
  it("keeps per-step reasoning blocks distinct when the SDK reuses content-block id \"0\" across steps", () => {
    const { scheduler, runPending } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    const send = (event: unknown) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId, event } as HostToUiMessage);

    // Three steps; each reuses reasoning stream id "0" (index restarts per step),
    // a tool call separating them so the loop really advances a step.
    const stepTexts = ["think one", "think two", "think three"];
    stepTexts.forEach((text, i) => {
      send({ type: "reasoning_start", id: "0" });
      send({ type: "reasoning_delta", id: "0", text });
      runPending();
      send({ type: "reasoning_end", id: "0" });
      send({ type: "tool_call", toolCall: { id: `call-${i}`, name: "Bash", input: { command: "ls" } } });
      send({ type: "tool_result", outcome: { toolCallId: `call-${i}`, toolName: "Bash", status: "success", modelText: "ok", durationMs: 1 } });
    });

    const reasoning = store
      .getState()
      .transcript.filter((b): b is Extract<TranscriptBlock, { kind: "reasoning" }> => b.kind === "reasoning");
    // One block per step, all with distinct ids…
    expect(reasoning).toHaveLength(3);
    expect(new Set(reasoning.map((b) => b.id)).size).toBe(3);
    // …and NO block accumulated another step's text (the exact bug: pre-fix
    // reasoning[0].text would be "think onethink twothink three").
    expect(reasoning.map((b) => b.text)).toEqual(stepTexts);
  });

  it("keeps per-step assistant_text blocks distinct when the SDK reuses content-block id \"1\" across steps", () => {
    const { scheduler, runPending } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    const send = (event: unknown) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId, event } as HostToUiMessage);

    const stepTexts = ["answer A", "answer B"];
    stepTexts.forEach((text, i) => {
      send({ type: "text_start", id: "1" });
      send({ type: "text_delta", id: "1", text });
      runPending();
      send({ type: "text_end", id: "1" });
      send({ type: "tool_call", toolCall: { id: `call-${i}`, name: "Bash", input: { command: "ls" } } });
      send({ type: "tool_result", outcome: { toolCallId: `call-${i}`, toolName: "Bash", status: "success", modelText: "ok", durationMs: 1 } });
    });

    const texts = store
      .getState()
      .transcript.filter((b): b is Extract<TranscriptBlock, { kind: "assistant_text" }> => b.kind === "assistant_text");
    expect(texts).toHaveLength(2);
    expect(new Set(texts.map((b) => b.id)).size).toBe(2);
    expect(texts.map((b) => b.text)).toEqual(stepTexts);
  });

  it("drops agent_event messages whose turnId no longer matches the active turn (late/cancelled-turn events)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "loop_end", reason: "cancelled", turns: 1 },
    });
    // Turn is idle (turnId: null) now; a stale event tagged with the old turnId must be discarded.
    const before = store.getState().transcript;
    store
      .getState()
      .applyHostMessage({ type: "agent_event", turnId, event: { type: "text_delta", id: "ghost", text: "boo" } });
    expect(store.getState().transcript).toBe(before);

    // Also verify a genuinely unknown/different turnId (e.g. a new turn already started) is dropped.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "turn-2" });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId, // stale turn-1 id, current turn is turn-2
      event: { type: "text_start", id: "should-not-appear" },
    });
    expect(findBlock(store.getState().transcript, "assistant_text")).toBeUndefined();
  });

  it("appends a dedicated error block for a mid-stream provider error (Wave-1 revision: error detail stays visible)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "error", error: { name: "ProviderError", message: "boom" } },
    });

    const errorBlock = findBlock(store.getState().transcript, "error");
    expect(errorBlock).toMatchObject({ error: { name: "ProviderError", message: "boom" } });

    // A second error in the same turn gets its own block with a distinct id.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "error", error: { name: "ProviderError", message: "boom again" } },
    });
    const errorBlocks = store.getState().transcript.filter((b) => b.kind === "error");
    expect(errorBlocks).toHaveLength(2);
    expect(new Set(errorBlocks.map((b) => b.id)).size).toBe(2);
  });

  it("renders a recognized provider quota failure as a UI-only usage-limit block from the wire notice (W7b-FIX #2 migration)", () => {
    const store = createDesktopStore();
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "glm-5.2", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    // The raw z.ai message is now redacted at the host; the numeric notice is
    // parsed host-side (sanitizeAgentEvent) and rides the wire event directly.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "error",
        error: { name: "ProviderError", message: "quota exhausted" },
        notice: { kind: "usage_limit", code: 1308, resetAt: Date.UTC(2026, 6, 12, 11, 7, 9) },
      },
    });

    expect(findBlock(store.getState().transcript, "usage_limit")).toMatchObject({
      notice: { kind: "usage_limit", code: 1308, resetAt: Date.UTC(2026, 6, 12, 11, 7, 9) },
    });
    expect(findBlock(store.getState().transcript, "error")).toBeUndefined();
  });
});

describe("desktop store — notice channel (Wave-1 revision)", () => {
  it("turn_rejected and mode_change_rejected raise a notice; setNotice(null) dismisses it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().notice).toBeNull();

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "busy" });
    expect(store.getState().notice?.kind).toBe("turn_rejected");

    store.getState().applyHostMessage({ type: "mode_change_rejected", reason: "cannot change mode during an active turn" });
    expect(store.getState().notice).toEqual({
      kind: "mode_change_rejected",
      text: "cannot change mode during an active turn",
    });

    store.getState().setNotice(null);
    expect(store.getState().notice).toBeNull();
  });

  it("permission_settled clears the modal always, and raises a notice only for non-ui origins", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const request = {
      type: "permission_request" as const,
      requestId: "perm-1",
      toolName: "Bash",
      input: { command: "ls" },
      mode: "build" as const,
      metadata: {
        name: "Bash",
        description: "run a command",
        readOnly: false,
        destructive: true,
        riskLevel: "high" as const,
        sideEffectScope: "process" as const,
      },
    };

    store.getState().applyHostMessage({ ...request, requestId: "newer" });
    store.getState().applyHostMessage({ type: "permission_settled", requestId: "older", behavior: "deny", origin: "timeout" });
    expect(store.getState().permission?.requestId).toBe("newer");
    store.getState().applyHostMessage({ type: "approval_state", unattended: true, pending: null });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().unattended).toBe(true);
    store.getState().applyHostMessage({ type: "approval_state", unattended: false, pending: null });
    store.setState({ notice: null });

    // UI-origin settlement: modal closes, no toast (the user just clicked).
    store.getState().applyHostMessage(request);
    expect(store.getState().permission?.requestId).toBe("perm-1");
    store.getState().applyHostMessage({ type: "permission_settled", requestId: "perm-1", behavior: "allow", origin: "ui" });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().notice).toBeNull();

    // Non-ui settlement: modal closes AND the reason surfaces as a notice.
    store.getState().applyHostMessage({ ...request, requestId: "perm-2" });
    store.getState().applyHostMessage({
      type: "permission_settled",
      requestId: "perm-2",
      behavior: "deny",
      origin: "timeout",
    });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().notice?.kind).toBe("permission_settled");
    expect(store.getState().notice?.text).toContain("timed out");
  });

  it("T31 permission_settled with origin external clears the modal and raises the Sessions API notice", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({
      type: "permission_request" as const,
      requestId: "perm-ext",
      toolName: "Bash",
      input: { command: "ls" },
      mode: "build" as const,
      metadata: { name: "Bash", description: "run a command", readOnly: false, destructive: true, riskLevel: "high" as const, sideEffectScope: "process" as const },
    });
    expect(store.getState().permission?.requestId).toBe("perm-ext");
    store.getState().applyHostMessage({ type: "permission_settled", requestId: "perm-ext", behavior: "allow", origin: "external" });
    expect(store.getState().permission).toBeNull();
    expect(store.getState().notice).toMatchObject({ kind: "permission_settled", text: "Answered from the Sessions API." });
  });
});

describe("desktop store — child_report enqueues through the P7.14 prompt queue (slice 1/2)", () => {
  it("replaces a queued stall when its terminal report arrives", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "child_report", id: "stall:child", text: "stalled" });
    store.getState().applyHostMessage({ type: "child_report", id: "child", text: "finished", childTerminal: { status: "completed", durationMs: 1 } });
    store.getState().applyHostMessage({ type: "child_report", id: "stall:child", text: "late replay" });
    store.getState().applyHostMessage({ type: "child_report", id: "child", text: "replayed terminal", childTerminal: { status: "completed", durationMs: 1 } });
    expect(store.getState().promptQueue.map(item => item.text)).toEqual(["finished"]);
  });
  it("removes a superseded stall from a retained retry batch without losing its other report", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const stall = {id:"s", text:"stalled", images:[], origin:"system" as const, originId:"stall:child"};
    const other = {id:"o", text:"other", images:[], origin:"system" as const, originId:"other"};
    store.setState({ promptQueue: [{...stall, id:"batch", text:"stalled\n\nother", systemItems:[stall, other], retryOf:"old", requiresRestore:true}], orchestrationDeliveries:[{requestId:"old", text:"stalled\n\nother", images:[], origin:"system", originId:"stall:child", systemItems:[stall, other], status:"rejected", restored:false, reviewed:false}] });
    store.getState().applyHostMessage({type:"child_report", id:"child", text:"done", childTerminal:{status:"completed",durationMs:1}});
    expect(store.getState().promptQueue.map(item => item.text)).toEqual(["other", "done"]);
    expect(store.getState().promptQueue[0]?.systemItems?.map(item => item.originId)).toEqual(["other"]);
  });
  it("enqueues the notification text verbatim, with no images, stamped origin:\"system\" and originId — the queue's own drainer (tab-registry.ts's maybeDrain) then decides WHEN to send it; see tab-registry.test.ts for the end-to-end idle-dispatch proof", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store
      .getState()
      .applyHostMessage({ type: "child_report", id: "report-1", text: "<task-notification>...</task-notification>" });

    expect(store.getState().promptQueue).toHaveLength(1);
    expect(store.getState().promptQueue[0]).toMatchObject({
      text: "<task-notification>...</task-notification>",
      images: [],
      origin: "system",
      originId: "report-1",
    });
  });

  it("does NOT touch turn/connection state directly — it is purely an enqueue, never a new-turn-start path of its own", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const turnBefore = store.getState().turn;

    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "report text" });

    expect(store.getState().turn).toEqual(turnBefore);
  });

  it("dedupes a re-delivered report already sitting in promptQueue — a second child_report with the SAME id is not enqueued twice (slice 2 §4 point 1: host resends an un-acked report on every ui_ready)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "first delivery" });
    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "resent (renderer never acked in time)" });

    expect(store.getState().promptQueue).toHaveLength(1);
    expect(store.getState().promptQueue[0]!.text).toBe("first delivery");
  });

  it("dedupes a re-delivered report that is currently in flight (already off promptQueue, wire-sent, turn_started not yet acked)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "first delivery" });
    const taken = store.getState().takeQueueHead("req-1");
    expect(taken).not.toBeNull();
    expect(store.getState().promptQueue).toHaveLength(0);

    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "resent" });

    expect(store.getState().promptQueue).toHaveLength(0);
  });

  it("a DIFFERENT report id is never treated as a duplicate — both are enqueued", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "one" });
    store.getState().applyHostMessage({ type: "child_report", id: "report-2", text: "two" });

    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["one", "two"]);
  });
});

describe("desktop store — takeQueueHead pause-bypass for a system report (slice 2 §4 point 2)", () => {
  it("lets a user message pass a retry held after a pre-send failure", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.setState({promptQueue:[
      {id:"held", text:"report", images:[], origin:"system", originId:"a", retryOf:"old", requiresRestore:true},
      {id:"human", text:"hello", images:[]},
    ]});
    expect(store.getState().takeQueueHead("next")?.text).toBe("hello");
    expect(store.getState().promptQueue.map(item => item.id)).toEqual(["held"]);
  });
  it("while paused, a system-origin item is still taken even though a HUMAN-typed item is ahead of it in the queue — FIFO among user items is preserved (the user item stays queued, untouched, in its original relative position)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().enqueuePrompt({ text: "held human prompt", images: [] });
    store.setState({ queuePaused: true });
    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "background report" });
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["held human prompt", "background report"]);

    const taken = store.getState().takeQueueHead("req-1");

    expect(taken?.text).toBe("background report");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["held human prompt"]);
    expect(store.getState().queuePaused).toBe(true);
  });

  it("while paused, a plain human-typed item is NOT taken (queuePaused still holds ordinary prompts)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().enqueuePrompt({ text: "held", images: [] });
    store.setState({ queuePaused: true });

    expect(store.getState().takeQueueHead("req-1")).toBeNull();
    expect(store.getState().promptQueue).toHaveLength(1);
  });

  it("while paused with NO system item present, takeQueueHead returns null (nothing eligible)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.getState().enqueuePrompt({ text: "b", images: [] });
    store.setState({ queuePaused: true });

    expect(store.getState().takeQueueHead("req-1")).toBeNull();
    expect(store.getState().promptQueue).toHaveLength(2);
  });

  it("while paused, adjacent system reports drain together in FIFO order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "first" });
    store.getState().applyHostMessage({ type: "child_report", id: "report-2", text: "second" });
    store.setState({ queuePaused: true });

    const first = store.getState().takeQueueHead("req-1");
    expect(first?.text).toBe("first\n\nsecond");
    expect(first?.systemItems?.map(item => item.originId)).toEqual(["report-1", "report-2"]);
    expect(store.getState().promptQueue).toHaveLength(0);
  });

  it("reentrancy: takeQueueHead returns null (not the item) while another drain is already in flight — a system report is never lost nor sent twice", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().enqueuePrompt({ text: "in-flight user prompt", images: [] });
    store.getState().takeQueueHead("req-1"); // req-1 now owns queueInFlight
    store.getState().applyHostMessage({ type: "child_report", id: "report-1", text: "arrives mid-drain" });

    // A second drain attempt racing the first (e.g. another maybeDrain fire)
    // must bail — the atomic double-guard is unconditional, regardless of pause.
    expect(store.getState().takeQueueHead("req-2")).toBeNull();
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["arrives mid-drain"]);

    // Once the first item's turn settles (queueInFlight cleared), the report
    // is taken exactly once — never duplicated, never dropped.
    store.setState({ queueInFlight: null });
    const taken = store.getState().takeQueueHead("req-3");
    expect(taken?.text).toBe("arrives mid-drain");
    expect(store.getState().promptQueue).toHaveLength(0);
  });
});

describe("isSessionBusy (the shared \"the session is occupied\" predicate)", () => {
  it("is false only at rest; both non-idle statuses are busy windows a cancel_turn can abort", () => {
    expect(isSessionBusy("idle")).toBe(false);
    expect(isSessionBusy("running")).toBe(true);
    expect(isSessionBusy("compacting")).toBe(true);
  });
});

describe("desktop store — Phase 1 context/retry events (task 1.9, design §2.12)", () => {
  function beginTurn(store: ReturnType<typeof createDesktopStore>, turnId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
  }

  it("stream_retry raises a notice mentioning retrying", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 500, reason: "429" },
    });

    expect(store.getState().notice?.kind).toBe("stream_retry");
    expect(store.getState().notice?.text.toLowerCase()).toContain("retry");
  });

  it("stream_retry past maxAttempts (network budget) shows the attempt without an impossible total (review)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "stream_retry", attempt: 9, maxAttempts: 8, delayMs: 500, reason: "network error" },
    });

    expect(store.getState().notice?.text).toBe("Retry 9 in 0.5 s: network error");
  });

  it("compaction_start and compaction_end (ok) raise notices; compaction_end (fail) surfaces the error", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "compaction_start", trigger: "auto" },
    });
    expect(store.getState().notice?.kind).toBe("compaction_start");
    // an AUTO compaction runs inside the turn that triggered it —
    // the turn still owns the status, and `loop_end` is what clears it.
    expect(store.getState().turn.status).toBe("running");
    expect(store.getState().turn.turnId).toBe(turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "compaction_end", ok: true, preTokens: 100_000, postTokens: 20_000, durationMs: 500 },
    });
    expect(store.getState().notice?.kind).toBe("compaction_end");
    expect(store.getState().notice?.text).toContain("100000");
    expect(store.getState().notice?.text).toContain("20000");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "compaction_end", ok: false, preTokens: 100_000, durationMs: 500, error: "model unreachable" },
    });
    expect(store.getState().notice?.kind).toBe("compaction_end");
    expect(store.getState().notice?.text).toContain("model unreachable");
  });

  it("compaction_start escalated from a stalled microcompact says so (GitHub #127)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    beginTurn(store, "turn-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: { type: "compaction_start", trigger: "auto", pressure: "microcompact_stall" },
    });
    expect(store.getState().notice?.text).toBe("Context cleanup stalled — compacting conversation…");
  });

  // ─────────────────────────────────────────────────────────────────────
  // manual compaction between turns
  // ─────────────────────────────────────────────────────────────────────

  /** The host's sentinel envelope id for manual compaction (host/session.ts's MANUAL_COMPACTION_TURN_ID); never a real turn. */
  const MANUAL_COMPACTION_TURN_ID = "manual-compaction";

  function readyStore(): ReturnType<typeof createDesktopStore> {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    return store;
  }

  it.each([
    { name: "renders Codex manual compact success and provider context usage on the sentinel", success: true },
    { name: "releases Codex manual compact state after cancellation without ending a chat turn", success: false },
  ])("$name", ({ success }) => {
    const store = readyStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "fixture", sessionId: "codex", engine: { id: "codex", capabilities: { supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false, supportsGitMutations: false, supportsContextUsage: true, supportsContextBreakdown: false, supportsInteractiveApprovals: false, costAccounting: false, supportsModelSelection: true, supportsReasoningEffort: true, supportsImages: true, supportsTasks: false, supportsFileSnapshots: false, supportsManualCompact: true } } });
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "compaction_start", trigger: "manual" } });
    expect(store.getState().turn.status).toBe("compacting");
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "compaction_end", ok: success, preTokens: 47000, ...(success ? { postTokens: 8000 } : { error: "cancelled" }), durationMs: 5 } });
    if (success) store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "context_usage", estimatedTokens: 8000, budgetTokens: 100000, source: "provider" } });
    expect(store.getState().turn.status).toBe("idle"); expect(store.getState().turn.turnId).toBeNull();
    if (success) expect(store.getState().contextUsage).toEqual({ estimatedTokens: 8000, budgetTokens: 100000, source: "provider" });
    else expect(store.getState().notice?.text).toContain("cancelled");
  });

  it("learns a mid-session manual-compact revocation from engine_capabilities_changed", () => {
    const store = readyStore();
    const codexCapabilities = { supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false, supportsGitMutations: false, supportsContextUsage: true, supportsContextBreakdown: false, supportsInteractiveApprovals: false, costAccounting: false, supportsModelSelection: true, supportsReasoningEffort: true, supportsImages: true, supportsTasks: false, supportsFileSnapshots: false, supportsManualCompact: true } as const;
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "fixture", sessionId: "codex", engine: { id: "codex", capabilities: codexCapabilities } });
    expect(store.getState().engine?.capabilities.supportsManualCompact).toBe(true);
    // The app-server refused thread/compact/start; the host re-advertises the
    // revoked capability so the Compact slash row disappears for this session.
    store.getState().applyHostMessage({ type: "engine_capabilities_changed", capabilities: { ...codexCapabilities, supportsManualCompact: false } });
    expect(store.getState().engine?.capabilities.supportsManualCompact).toBe(false);
    // A core session (no engine projection) ignores the push.
    const core = readyStore();
    core.getState().applyHostMessage({ type: "engine_capabilities_changed", capabilities: { ...codexCapabilities, supportsManualCompact: false } });
    expect(core.getState().engine).toBeNull();
  });

  it("accepts maintenance accounting and notices without accepting foreign turn events", () => {
    const store = readyStore();
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "engine_session_tokens", input: 100, output: 20, total: 120 } });
    expect(store.getState().sessionTokens).toMatchObject({ input: 100, output: 20, total: 120 });
    const quota = { primary: { usedPercent: 10, windowDurationMins: 60 }, observedAt: "2026-10-29T00:00:00.000Z" };
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "engine_quota", quota } });
    expect(store.getState().quota).toEqual(quota);
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "engine_notice", level: "warning", message: "Maintenance warning" } });
    expect(store.getState().notice?.text).toContain("Maintenance warning");
    store.getState().applyHostMessage({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: { type: "compaction_end", ok: true, postTokens: 8000, durationMs: 5 } });
    expect(store.getState().notice?.text).toContain("? → 8000");
  });

  it("a manual compaction between turns survives the turn-scoped drop guard and claims the session", () => {
    const store = readyStore();
    // Between turns there IS no active turn — the guard's `turnId` is null,
    // so without the exemption every event below would be dropped silently.
    expect(store.getState().turn.turnId).toBeNull();

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });

    expect(store.getState().notice?.kind).toBe("compaction_start");
    expect(store.getState().notice?.text).toBe("Compacting conversation…");
    expect(store.getState().turn.status).toBe("compacting");
    // No turn was opened: the sentinel is an envelope, never an id to match.
    expect(store.getState().turn.turnId).toBeNull();
    expect(store.getState().turn.requestId).toBeNull();
  });

  it("compaction_end releases the session and the following context_usage drops the meter", () => {
    const store = readyStore();
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    expect(store.getState().turn.status).toBe("compacting");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: true, preTokens: 100_000, postTokens: 20_000, durationMs: 500 },
    });
    expect(store.getState().notice?.kind).toBe("compaction_end");
    expect(store.getState().notice?.text).toContain("20000");
    expect(store.getState().turn.status).toBe("idle");
    expect(store.getState().turn.turnId).toBeNull();

    // The meter reading the core emits right after the swap (S1).
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "context_usage", estimatedTokens: 20_000, budgetTokens: 200_000, source: "estimate" },
    });
    expect(store.getState().contextUsage).toEqual({
      estimatedTokens: 20_000,
      budgetTokens: 200_000,
      source: "estimate",
    });
  });

  it("a FAILED manual compaction releases the session too — a refusal leaves it just as free", () => {
    const store = readyStore();
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: {
        type: "compaction_end",
        ok: false,
        preTokens: 1_000,
        durationMs: 3,
        skipped: true,
        error: "Nothing to compact yet — the conversation is too short",
      },
    });
    // UI audit v0.0.49 §C3: a structural no-op raises NO second surface — the
    // transcript row states it, and the "Compacting…" toast is left to expire
    // instead of being replaced by a near-identical refusal toast on top of the
    // composer.
    expect(store.getState().notice?.kind).toBe("compaction_start");
    const row = store.getState().transcript.find((block) => block.kind === "compaction");
    expect(row).toMatchObject({
      skipped: true,
      error: "Nothing to compact yet — the conversation is too short",
    });
    expect(store.getState().turn.status).toBe("idle");
  });

  it("cross-review F3: a fatal while compacting releases the session — no compaction_end will ever come", () => {
    // The host emits `fatal` exactly when Session.onCompact's defensive catch
    // fired (a compactNow contract violation) or the host died mid-compaction.
    // Pre-fix, the fatal handler only set lastFatal, so a tab that had seen
    // compaction_start kept turn.status "compacting" forever: Stop button
    // active, queue blocked, model picker disabled — nothing but a
    // compaction_end could clear it, and none would ever arrive.
    const store = readyStore();
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    expect(store.getState().turn.status).toBe("compacting");

    store.getState().applyHostMessage({ type: "fatal", message: "compaction failed: engine closed" });

    expect(store.getState().lastFatal).toBe("compaction failed: engine closed");
    expect(store.getState().turn.status).toBe("idle");
    expect(store.getState().turn.turnId).toBeNull();
    expect(store.getState().turn.requestId).toBeNull();
    // The fatal semantics are unchanged: an empty queue is never paused.
    expect(store.getState().queuePaused).toBe(false);
  });

  it("a compaction event whose id mismatches an ACTIVE turn raises its notice but never touches turn state", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "turn-1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID, // deliberately NOT "turn-1"
      event: { type: "compaction_end", ok: true, preTokens: 10, postTokens: 5, durationMs: 1 },
    });

    expect(store.getState().notice?.kind).toBe("compaction_end");
    // The running turn is untouched: only a session the compaction itself
    // claimed ("compacting") is ever released back to idle.
    expect(store.getState().turn.status).toBe("running");
    expect(store.getState().turn.turnId).toBe("turn-1");
  });

  // ─────────────────────────────────────────────────────────────────────
  // a compaction leaves a CARD, not only a vanishing toast
  // ─────────────────────────────────────────────────────────────────────

  /** Every compaction card currently in the transcript, in order. */
  function compactionCards(store: ReturnType<typeof createDesktopStore>) {
    return store.getState().transcript.filter((block) => block.kind === "compaction");
  }

  it("a compaction leaves ONE card — appended running, patched IN PLACE when it ends", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });

    const opened = compactionCards(store);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ status: "running", trigger: "manual" });
    const cardId = opened[0]?.id;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: true, preTokens: 10_703, postTokens: 509, durationMs: 1_200 },
    });

    // THE claim: one row, not two. The card the user watched spin is the card
    // that now carries the result — a second row would read as a second
    // compaction, and the meter's fall would still be unexplained.
    const closed = compactionCards(store);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.id).toBe(cardId);
    expect(closed[0]).toMatchObject({ status: "done", preTokens: 10_703, postTokens: 509 });
  });

  it("a failed compaction carries its reason on the card, which outlives the toast", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: false, preTokens: 10_703, durationMs: 40, error: "model unreachable" },
    });

    expect(compactionCards(store)).toHaveLength(1);
    expect(compactionCards(store)[0]).toMatchObject({ status: "failed", error: "model unreachable" });

    // Both surfaces report the SAME event, so they must not disagree about it:
    // the packaged 0.0.27 bundle shipped a toast reading "Compaction failed"
    // beside a row reading "Compaction not applied". `compaction_end` has one
    // `error` channel for a refusal and for a real failure, and the commonest
    // one is core's deliberate no-op — so neither surface claims a failure.
    expect(store.getState().notice?.text).toBe("Compaction not applied: model unreachable");
    expect(store.getState().notice?.text).toBe(
      compactionRowText(compactionCards(store)[0] as Parameters<typeof compactionRowText>[0]),
    );

    // The toast is one slot: the next compaction overwrites it and the reason
    // this one failed is gone from the screen. The card is not overwritten —
    // which is the whole point of the row.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    expect(store.getState().notice?.kind).toBe("compaction_start");
    expect(compactionCards(store)[0]).toMatchObject({ status: "failed", error: "model unreachable" });
  });

  it("a second compaction opens its own card and never rewrites the finished first one", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const compact = (pre: number, post: number): void => {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId: MANUAL_COMPACTION_TURN_ID,
        event: { type: "compaction_start", trigger: "manual" },
      });
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId: MANUAL_COMPACTION_TURN_ID,
        event: { type: "compaction_end", ok: true, preTokens: pre, postTokens: post, durationMs: 5 },
      });
    };
    compact(10_000, 500);
    compact(9_000, 400);

    const cards = compactionCards(store);
    expect(cards).toHaveLength(2);
    expect(cards[0]?.id).not.toBe(cards[1]?.id);
    // Each card keeps its own numbers: a closed card is never reopened by a
    // later outcome. (This says nothing about which direction the scan runs —
    // with the first card already closed both directions agree. The pin below
    // is the one that fixes the direction.)
    expect(cards[0]).toMatchObject({ preTokens: 10_000, postTokens: 500 });
    expect(cards[1]).toMatchObject({ preTokens: 9_000, postTokens: 400 });
  });

  it("with TWO cards open, an end closes the NEWEST — the scan runs from the end", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    // Two starts and no end between them: whatever produced the second one
    // (a duplicate event, a host that reported a start it then restarted),
    // the outcome belongs to the compaction that started LAST.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "auto" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: true, preTokens: 700, postTokens: 70, durationMs: 3 },
    });

    const cards = compactionCards(store);
    expect(cards).toHaveLength(2);
    // The OLDER card is the one left spinning; a forward scan would have
    // closed it and left the newer one running forever.
    expect(cards[0]).toMatchObject({ status: "running", trigger: "auto" });
    expect(cards[1]).toMatchObject({ status: "done", trigger: "manual", preTokens: 700, postTokens: 70 });
  });

  it("an end whose START this tab never saw still leaves a record, with the trigger left UNKNOWN", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    // A tab that reattached mid-compaction sees the end alone.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: true, preTokens: 800, postTokens: 90, durationMs: 7 },
    });

    const cards = compactionCards(store);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "done", preTokens: 800, postTokens: 90 });
    // Not guessed: this tab genuinely does not know who asked for it.
    expect(cards[0] && "trigger" in cards[0] ? cards[0].trigger : undefined).toBeUndefined();
  });

  it("GitHub #36: a finished card carries the summary, its history-item id, the prompt and the model — and a failed one carries the prompt but NO summary", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: {
        type: "compaction_end",
        ok: true,
        preTokens: 170_669,
        postTokens: 24_154,
        durationMs: 4_200,
        summary: "Session continued. Summary of the earlier conversation:\n\n- Goal: ship #36",
        summaryItemId: "summary-item-1",
        prompt: "Write a summary of this session…",
        model: "glm-5.3",
      },
    });

    expect(compactionCards(store)[0]).toMatchObject({
      status: "done",
      summary: "Session continued. Summary of the earlier conversation:\n\n- Goal: ship #36",
      summaryItemId: "summary-item-1",
      prompt: "Write a summary of this session…",
      model: "glm-5.3",
      durationMs: 4_200,
    });

    // A foreign engine (or an older host) sends none of it: the card must not
    // invent a summary — the expansion says so honestly instead.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_end", ok: false, preTokens: 900, durationMs: 30, error: "model unreachable", prompt: "Write a summary…" },
    });
    const failed = compactionCards(store)[1]!;
    expect(failed).toMatchObject({ status: "failed", error: "model unreachable", prompt: "Write a summary…" });
    expect(failed.summary).toBeUndefined();
  });

  it("GitHub #36: a reconnect replay of the same compaction patches the row hydration restored instead of adding a second one", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    // 1. Hydration projects the persisted state AND the durable record: a
    // RESTORED row sitting before the message that followed the compaction.
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        {
          id: "summary-item-1",
          createdAt: 10,
          kind: "compact_summary",
          message: { role: "user", content: "Session continued. Summary of the earlier conversation:\n\nold" },
        },
        { id: "u2", createdAt: 11, message: { role: "user", content: "next" } },
      ],
      compactions: [
        {
          id: "rec-1",
          createdAt: 10,
          ok: true,
          preTokens: 170_669,
          postTokens: 24_154,
          summary: "Session continued. Summary of the earlier conversation:\n\nold",
          summaryItemId: "summary-item-1",
        },
      ],
    });
    expect(compactionCards(store)).toHaveLength(1);
    expect(compactionCards(store)[0]).toMatchObject({ restored: true, summaryItemId: "summary-item-1", recordId: "rec-1" });

    // 2. The journal then replays the LIVE pair for that same compaction.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: { type: "compaction_start", trigger: "auto" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: {
        type: "compaction_end",
        ok: true,
        preTokens: 170_669,
        postTokens: 24_154,
        durationMs: 3_000,
        summary: "Session continued. Summary of the earlier conversation:\n\nold",
        summaryItemId: "summary-item-1",
        recordId: "rec-1",
      },
    });

    // ONE row for one compaction, and it is still the HYDRATED row (same id),
    // patched in place with the live readings — the replay's running card was
    // dropped rather than kept at the tail (which would move the row after the
    // message that followed it).
    const transcript = store.getState().transcript;
    const cards = compactionCards(store);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ id: "compaction-record:rec-1", status: "done", preTokens: 170_669, postTokens: 24_154 });
    expect(transcript.map((block) => block.kind)).toEqual(["compaction", "user_text"]);
    expect(transcript[0]).toMatchObject({ kind: "compaction", id: "compaction-record:rec-1" });
  });

  it("GitHub #36: REOPENING a session after several compactions — one of them failed — shows every row in its own place, with its own summary or reason", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    // The persisted state a real reopen sees after three compactions:
    //  - the FIRST summary item is gone (the second compaction folded it away);
    //  - the second compaction FAILED — it left no history item at all;
    //  - the third summary is the current history head, followed by the tail of
    //    messages that predate all three compactions.
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        {
          id: "summary-3",
          createdAt: 320,
          kind: "compact_summary",
          message: { role: "user", content: "Session continued. Summary of the earlier conversation:\n\nthird" },
        },
        { id: "tail-1", createdAt: 40, message: { role: "user", content: "a message from before all of it" } },
      ],
      compactions: [
        {
          id: "rec-1",
          createdAt: 100,
          ok: true,
          trigger: "manual",
          preTokens: 170_669,
          postTokens: 24_154,
          summary: "Session continued. Summary of the earlier conversation:\n\nfirst",
          summaryItemId: "summary-1",
          prompt: "instruction used the first time",
        },
        {
          id: "rec-2",
          createdAt: 200,
          ok: false,
          trigger: "manual",
          preTokens: 40_000,
          durationMs: 1_500,
          error: "model unreachable",
          prompt: "instruction used the second time",
          model: "glm-5.3",
        },
        {
          id: "rec-3",
          createdAt: 320,
          ok: true,
          trigger: "auto",
          preTokens: 60_000,
          postTokens: 9_000,
          summary: "Session continued. Summary of the earlier conversation:\n\nthird",
          summaryItemId: "summary-3",
          prompt: "instruction used the third time",
        },
      ],
    });

    const transcript = store.getState().transcript;
    expect(transcript.map((block) => block.kind)).toEqual(["compaction", "compaction", "compaction", "user_text"]);
    const cards = transcript.filter((block) => block.kind === "compaction");
    // Each row keeps ITS OWN summary/reason — no row borrows another's text.
    expect(cards[0]).toMatchObject({ status: "done", summary: expect.stringContaining("first"), recordId: "rec-1" });
    expect(cards[1]).toMatchObject({ status: "failed", error: "model unreachable", model: "glm-5.3", recordId: "rec-2" });
    expect(cards[1] && "summary" in cards[1] ? cards[1].summary : undefined).toBeUndefined();
    expect(cards[2]).toMatchObject({ status: "done", summary: expect.stringContaining("third"), summaryItemId: "summary-3" });
    // The surviving summary item is ONE row, not a row plus a bubble.
    expect(transcript.filter((block) => block.kind === "user_text")).toHaveLength(1);
    expect(transcript.at(-1)).toMatchObject({ kind: "user_text", text: "a message from before all of it" });
    // Record-backed summary rows (collapsed by default) — not the legacy
    // fallback that would open itself in the transcript. The FAILED row has no
    // summary at all, so it claims no origin.
    expect(cards.map((card) => card.summaryOrigin)).toEqual(["record", undefined, "record"]);
    // And the prompts are the recorded ones, not today's instruction.
    expect(cards.map((card) => card.prompt)).toEqual([
      "instruction used the first time",
      "instruction used the second time",
      "instruction used the third time",
    ]);
  });

  it("GitHub #36 review: when the retention bound drops an old record, a still-surviving summary keeps its row through the history fallback", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    // The store kept only the NEWEST record (the agreed bound). The older
    // compaction's summary item is still the history head, so its row is not
    // lost — it degrades to the history row, labelled as such (the card then
    // shows the CURRENT instruction rather than pretending to know the used
    // one), instead of vanishing or inventing an origin it cannot prove.
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        {
          id: "summary-old",
          createdAt: 10,
          kind: "compact_summary",
          message: { role: "user", content: "Session continued. Summary of the earlier conversation:\n\nold but still head" },
        },
        { id: "u2", createdAt: 20, message: { role: "user", content: "next" } },
      ],
      compactions: [],
    });

    const cards = compactionCards(store);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      summaryOrigin: "history",
      summary: expect.stringContaining("old but still head"),
    });
    expect(cards[0]?.recordId).toBeUndefined();
    // No record survived ⇒ no fabricated prompt provenance either.
    expect(cards[0]?.prompt).toBeUndefined();
  });

  it("GitHub #36: re-hydrating onto a live transcript does not add a restored twin of the compaction already on screen", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: { type: "compaction_start", trigger: "manual" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: MANUAL_COMPACTION_TURN_ID,
      event: {
        type: "compaction_end",
        ok: true,
        preTokens: 1_000,
        postTokens: 100,
        durationMs: 10,
        summary: "Session continued. Summary of the earlier conversation:\n\nonly one",
        summaryItemId: "summary-item-live",
      },
    });

    // A second `session_history` for the same session (the host resending an
    // identical snapshot — hydration is documented as idempotent).
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        {
          id: "summary-item-live",
          createdAt: 10,
          kind: "compact_summary",
          message: { role: "user", content: "Session continued. Summary of the earlier conversation:\n\nonly one" },
        },
      ],
    });

    const cards = compactionCards(store);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ id: "compaction:0", status: "done", preTokens: 1_000 });
  });

  it("microcompact raises a notice with the cleared-results/saved-tokens counts", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "microcompact", clearedToolResults: 4, savedTokens: 1200 },
    });

    expect(store.getState().notice?.kind).toBe("microcompact");
    expect(store.getState().notice?.text).toContain("4");
    expect(store.getState().notice?.text).toContain("1200");
  });

  it("context_usage updates the contextUsage status-bar field without touching the notice channel", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    expect(store.getState().contextUsage).toBeNull();

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "context_usage", estimatedTokens: 42_000, budgetTokens: 176_000, source: "provider" },
    });

    expect(store.getState().contextUsage).toEqual({
      estimatedTokens: 42_000,
      budgetTokens: 176_000,
      source: "provider",
    });
    // Purely a status-bar reading — must not raise a toast.
    expect(store.getState().notice).toBeNull();
  });

  it("an unrecognized/future event type is still a no-op (default-case tolerance preserved)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    const before = store.getState();

    // Simulates a message from a newer host the current renderer build doesn't know about yet.
    const futureMessage = {
      type: "agent_event",
      turnId,
      event: { type: "some_future_event", foo: "bar" },
    } as unknown as HostToUiMessage;

    expect(() => store.getState().applyHostMessage(futureMessage)).not.toThrow();

    expect(store.getState().transcript).toEqual(before.transcript);
    expect(store.getState().notice).toEqual(before.notice);
    expect(store.getState().contextUsage).toEqual(before.contextUsage);
  });
});

describe("desktop store — preview_console (slice 96-D, night-track wave-1 cut §2.4)", () => {
  it("appends a preview_console transcript block from a normal forwarded entry", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "preview-console",
      event: { type: "preview_console", previewId: "preview-1", level: "warn", message: "deprecated API used" },
    });

    const block = findBlock(store.getState().transcript, "preview_console");
    expect(block).toMatchObject({ previewId: "preview-1", level: "warn", message: "deprecated API used" });
    expect(block?.suppressed).toBeUndefined();
  });

  it("is EXEMPT from the turn-scoped drop guard — applies even while idle (turnId: null), unlike every other agent_event", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().turn.turnId).toBeNull();

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "preview-console",
      event: { type: "preview_console", previewId: "preview-1", level: "error", message: "boom" },
    });

    expect(findBlock(store.getState().transcript, "preview_console")).toBeDefined();
  });

  it("is EXEMPT even when its turnId mismatches an ACTIVE (different) turn — a preview window is not that turn's content", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "turn-1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "preview-console", // deliberately NOT "turn-1"
      event: { type: "preview_console", previewId: "preview-1", level: "warn", message: "hi" },
    });

    expect(findBlock(store.getState().transcript, "preview_console")).toBeDefined();
    // The mismatch never touched turn state itself — the active turn is unaffected.
    expect(store.getState().turn.turnId).toBe("turn-1");
  });

  it("shows a suppression summary in the console group", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "preview-console", event: { type: "preview_console", previewId: "p1", level: "log", message: "5 console messages suppressed", suppressed: 5 } });
    expect(findBlock(store.getState().transcript, "preview_console")?.entries[0]?.message).toBe("5 console messages suppressed");
  });

  it("bounds preview groups and counts discarded messages", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const send = (message: string) => store.getState().applyHostMessage({ type: "agent_event", turnId: "preview-console", event: { type: "preview_console", previewId: "p1", level: "warn", message } });
    send("first"); send("first");
    for (let i = 0; i < 201; i++) send(`message ${i}`);
    const block = findBlock(store.getState().transcript, "preview_console");
    expect(block?.entries).toHaveLength(200);
    expect(block?.entries[0]?.message).toBe("message 1");
    expect(block?.dropped).toBe(3);
  });

  it("filters logs and groups consecutive messages by preview with repeat counts", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const send = (previewId: string, level: "log" | "warn" | "error", message: string) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "preview-console", event: { type: "preview_console", previewId, level, message } });
    send("p1", "log", "ignored");
    expect(store.getState().transcript).toHaveLength(0);
    send("p1", "warn", "repeat"); send("p1", "warn", "repeat"); send("p1", "error", "failure"); send("p2", "warn", "other");
    const blocks = store.getState().transcript.filter((b) => b.kind === "preview_console");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.entries).toEqual([{ level: "warn", message: "repeat", count: 2 }, { level: "error", message: "failure", count: 1 }]);
  });

});

describe("desktop store — W8 retry visibility + Try-again", () => {
  function beginTurn(store: ReturnType<typeof createDesktopStore>, turnId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
  }

  /** Drives one `error` (with the given retry metadata) followed by the `loop_end(error)` that closes the turn. */
  function driveErrorThenLoopEnd(
    store: ReturnType<typeof createDesktopStore>,
    turnId: string,
    retry?: { attemptsMade: number; maxAttempts?: number; retryable: boolean; hadModelOutput: boolean; code: string },
  ): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "error",
        error: { name: "AI_APICallError", message: "Cannot connect to API: Connect Timeout Error" },
        ...(retry !== undefined ? { retry } : {}),
      },
    });
    store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "loop_end", reason: "error", turns: 1 } });
  }

  it("stream_retry ADDITIONALLY leaves a persisted transcript line per attempt, on top of the existing one-slot notice", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 500, reason: "connect refused" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "stream_retry", attempt: 2, maxAttempts: 3, delayMs: 1000, reason: "connect refused" },
    });

    const retryBlocks = store.getState().transcript.filter((b) => b.kind === "stream_retry");
    expect(retryBlocks).toHaveLength(2);
    expect(retryBlocks[0]).toMatchObject({ attempt: 1, maxAttempts: 3, delayMs: 500, reason: "connect refused" });
    expect(retryBlocks[1]).toMatchObject({ attempt: 2, maxAttempts: 3, delayMs: 1000, reason: "connect refused" });
    expect(new Set(retryBlocks.map((b) => b.id)).size).toBe(2);
    // The one-slot notice channel is untouched — still shows only the latest attempt.
    expect(store.getState().notice?.kind).toBe("stream_retry");
    expect(store.getState().notice?.text).toContain("Retry 2");
  });

  it("repeated stream_retry + the AI SDK's synthetic start between attempts never plants an empty content block (re-cut W8 note)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    for (let attempt = 1; attempt <= 3; attempt++) {
      // `{type:"start"}` is the AI SDK's synthetic per-attempt marker (fires
      // before any model output) — already a no-op in the reducer, asserted
      // here as a regression guard.
      store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "start" } });
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: { type: "stream_retry", attempt, maxAttempts: 3, delayMs: 100 * attempt, reason: "connect refused" },
      });
    }

    const kinds = store.getState().transcript.map((b) => b.kind);
    expect(kinds).toEqual(["stream_retry", "stream_retry", "stream_retry"]);
    expect(store.getState().transcript.some((b) => b.kind === "assistant_text" || b.kind === "reasoning")).toBe(false);
  });

  it("error event's retry metadata rides onto the transcript block unchanged and updates lastErrorRetry", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    const retry = { attemptsMade: 3, maxAttempts: 3, retryable: true, hadModelOutput: false, code: "connect_timeout" };
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "error", error: { name: "AI_APICallError", message: "Cannot connect to API: Connect Timeout Error" }, retry },
    });

    expect(findBlock(store.getState().transcript, "error")?.retry).toEqual(retry);
    expect(store.getState().lastErrorRetry).toEqual(retry);
  });

  it("a pre-W7b error carrying no retry field leaves the block's retry undefined and lastErrorRetry null (byte-identical fallback)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "error", error: { name: "ProviderError", message: "boom" } },
    });

    expect(findBlock(store.getState().transcript, "error")).not.toHaveProperty("retry");
    expect(store.getState().lastErrorRetry).toBeNull();
  });

  describe("loop_end Try-again arming — button-visibility truth-table", () => {
    it("retryable && !hadModelOutput ⇒ arms retry, keyed to the loop_end block, replaying the last-sent content", () => {
      const { scheduler } = createManualScheduler();
      const store = createDesktopStore(scheduler);
      const turnId = "turn-1";
      beginTurn(store, turnId);
      store.getState().recordSentMessage("hello", []);

      driveErrorThenLoopEnd(store, turnId, {
        attemptsMade: 3,
        maxAttempts: 3,
        retryable: true,
        hadModelOutput: false,
        code: "connect_timeout",
      });

      const loopEndBlock = findBlock(store.getState().transcript, "loop_end");
      expect(loopEndBlock).toBeDefined();
      expect(store.getState().retry).toEqual({ loopEndBlockId: loopEndBlock?.id, text: "hello", images: [] });
    });

    it("nonretryable (auth/400/quota) ⇒ no offer", () => {
      const { scheduler } = createManualScheduler();
      const store = createDesktopStore(scheduler);
      const turnId = "turn-1";
      beginTurn(store, turnId);
      store.getState().recordSentMessage("hello", []);

      driveErrorThenLoopEnd(store, turnId, { attemptsMade: 0, retryable: false, hadModelOutput: false, code: "auth" });

      expect(store.getState().retry).toBeNull();
    });

    it("mid-stream (hadModelOutput true) ⇒ no offer even when otherwise retryable", () => {
      const { scheduler } = createManualScheduler();
      const store = createDesktopStore(scheduler);
      const turnId = "turn-1";
      beginTurn(store, turnId);
      store.getState().recordSentMessage("hello", []);

      driveErrorThenLoopEnd(store, turnId, {
        attemptsMade: 1,
        maxAttempts: 3,
        retryable: true,
        hadModelOutput: true,
        code: "server",
      });

      expect(store.getState().retry).toBeNull();
    });

    it("a loop_end that did not end in error ⇒ no offer, even with retryable metadata lingering from an earlier turn", () => {
      const { scheduler } = createManualScheduler();
      const store = createDesktopStore(scheduler);
      const turnId = "turn-1";
      beginTurn(store, turnId);
      store.getState().recordSentMessage("hello", []);

      store.getState().applyHostMessage({ type: "agent_event", turnId, event: { type: "loop_end", reason: "cancelled", turns: 1 } });

      expect(store.getState().retry).toBeNull();
    });

    it("no lastSentMessage recorded ⇒ no offer even when otherwise eligible (nothing to replay)", () => {
      const { scheduler } = createManualScheduler();
      const store = createDesktopStore(scheduler);
      const turnId = "turn-1";
      beginTurn(store, turnId);
      // Deliberately no recordSentMessage call.

      driveErrorThenLoopEnd(store, turnId, {
        attemptsMade: 3,
        maxAttempts: 3,
        retryable: true,
        hadModelOutput: false,
        code: "connect_timeout",
      });

      expect(store.getState().retry).toBeNull();
    });
  });

  it("turn_started clears both lastErrorRetry and retry, so a stale offer never reappears on a later loop_end", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    store.getState().recordSentMessage("hello", []);
    driveErrorThenLoopEnd(store, turnId, {
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    expect(store.getState().retry).not.toBeNull();
    expect(store.getState().lastErrorRetry).not.toBeNull();

    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "turn-2" });

    expect(store.getState().retry).toBeNull();
    expect(store.getState().lastErrorRetry).toBeNull();
  });

  it("recordSentMessage snapshots text+images; consumeRetry is one-shot — returns the armed offer once, then null, clearing state.retry", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const image = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    const turnId = "turn-1";
    beginTurn(store, turnId);

    store.getState().recordSentMessage("draft", [image]);
    expect(store.getState().lastSentMessage).toEqual({ text: "draft", images: [image] });

    // Nothing armed yet — a stray click before any failure is a no-op.
    expect(store.getState().consumeRetry()).toBeNull();

    driveErrorThenLoopEnd(store, turnId, {
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });

    const armed = store.getState().retry;
    expect(armed).not.toBeNull();
    expect(store.getState().consumeRetry()).toEqual(armed);
    expect(store.getState().retry).toBeNull();
    // One-shot: a second (stale/double) click consumes nothing further.
    expect(store.getState().consumeRetry()).toBeNull();
  });

  it("performReset (host respawn) clears lastSentMessage/lastErrorRetry — part of the session slice — but PRESERVES an armed retry offer (W8-FIX #3: Try-again must survive a host restart, App.tsx:141-147)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    store.getState().recordSentMessage("hello", []);
    driveErrorThenLoopEnd(store, turnId, {
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    const armed = store.getState().retry;
    expect(armed).not.toBeNull();

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s2" });

    expect(store.getState().retry).toEqual(armed);
    expect(store.getState().lastErrorRetry).toBeNull();
    expect(store.getState().lastSentMessage).toBeNull();
  });

  it("an armed retry offer survives BOTH setHostExited AND the respawned host_ready that follows it (W8-FIX #3): the Try-again button must be able to return after a host crash+restart, not just during the disconnected gap", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    store.getState().recordSentMessage("hello", []);
    driveErrorThenLoopEnd(store, turnId, {
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    const armed = store.getState().retry;
    expect(armed).not.toBeNull();

    // setHostExited already preserves it (existing behavior) — assert that
    // still holds so a regression there isn't masked by the assertion below.
    store.getState().setHostExited();
    expect(store.getState().retry).toEqual(armed);

    // The respawned host's host_ready is where the offer used to be lost:
    // performReset() wipes the whole session slice, retry included.
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s2" });

    expect(store.getState().retry).toEqual(armed);
    expect(store.getState().connection).toBe("ready");
  });

  it("a public reset() (new-task / full reset) still clears an armed retry offer — only the host_ready respawn path preserves it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginTurn(store, turnId);
    store.getState().recordSentMessage("hello", []);
    driveErrorThenLoopEnd(store, turnId, {
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    expect(store.getState().retry).not.toBeNull();

    store.getState().reset();

    expect(store.getState().retry).toBeNull();
  });
});

describe("desktop store — Wave-1 revision actions", () => {
  it("appendUserText appends a user_text block and setAwaitingHostReady sets the handshake phase", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().setAwaitingHostReady();
    expect(store.getState().connection).toBe("awaiting_host_ready");

    store.getState().appendUserText("req-1", "hi there");
    expect(store.getState().transcript).toEqual([{ kind: "user_text", id: "req-1", text: "hi there", at: expect.any(Number) }]);
  });
});

describe("desktop store — file_snapshot (MVP.5)", () => {
  it("attaches before/after snapshots to the matching tool_call block by toolCallId, merging rather than clobbering", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });

    // Two concurrent-looking tool calls in the transcript (Phase 0's dispatch
    // is actually sequential, but the reducer must still key strictly off
    // toolCallId rather than "the most recent tool_call").
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "tool_call", toolCall: { id: "call-1", name: "Write", input: { file_path: "a.ts" } } },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "tool_call", toolCall: { id: "call-2", name: "Edit", input: { file_path: "b.ts" } } },
    });

    store.getState().applyHostMessage({
      type: "file_snapshot",
      toolCallId: "call-1",
      path: "a.ts",
      phase: "before",
      content: "",
      truncated: false,
    });

    const findByToolCallId = (id: string) =>
      store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

    const call1AfterBefore = findByToolCallId("call-1");
    expect(call1AfterBefore).toMatchObject({ snapshots: { before: { content: "", truncated: false }, after: null } });
    // The other tool_call block must be untouched.
    expect(findByToolCallId("call-2")).toMatchObject({ snapshots: { before: null, after: null } });

    store.getState().applyHostMessage({
      type: "file_snapshot",
      toolCallId: "call-1",
      path: "a.ts",
      phase: "after",
      content: "hello\n",
      truncated: false,
    });

    // Setting "after" must not clobber the "before" that arrived earlier.
    const call1AfterAfter = findByToolCallId("call-1");
    expect(call1AfterAfter).toMatchObject({
      snapshots: {
        before: { content: "", truncated: false },
        after: { content: "hello\n", truncated: false },
      },
    });
    expect(findByToolCallId("call-2")).toMatchObject({ snapshots: { before: null, after: null } });
  });

  it("is a no-op when the toolCallId doesn't match any tool_call block in the transcript", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const before = store.getState().transcript;
    expect(() =>
      store.getState().applyHostMessage({
        type: "file_snapshot",
        toolCallId: "unknown-call",
        path: "a.ts",
        phase: "before",
        content: "x",
        truncated: false,
      }),
    ).not.toThrow();
    expect(store.getState().transcript).toEqual(before);
  });

  it("attaches content:null (unreadable/oversize) snapshots as-is, truncated flag included", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "tool_call", toolCall: { id: "call-1", name: "Edit", input: { file_path: "big.bin" } } },
    });

    store.getState().applyHostMessage({
      type: "file_snapshot",
      toolCallId: "call-1",
      path: "big.bin",
      phase: "before",
      content: null,
      truncated: true,
    });

    const block = store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === "call-1");
    expect(block).toMatchObject({ snapshots: { before: { content: null, truncated: true }, after: null } });
  });
});

describe("desktop store — subagent sub-status (task 3.1.4, design §3.3/§4.2)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("applies detached continuation events after the parent turn without changing the earlier card", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    beginAgentToolCall(store, "turn-1", "call-a");
    const send = (event: any) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    send({ type: "subagent_start", toolCallId: "call-a", agentType: "executor", description: "first" });
    send({ type: "subagent_end", toolCallId: "call-a", status: "completed", turns: 1, toolCalls: 1, durationMs: 10 });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event: { type: "tool_call", toolCall: { id: "call-b", name: "Agent", input: { continue_session: "child" } } } });
    send({ type: "subagent_start", toolCallId: "call-b", agentType: "executor", description: "follow" });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event: { type: "tool_result", outcome: { toolCallId: "call-b", toolName: "Agent", status: "success", modelText: "started", durationMs: 1, result: { ok: true, output: {}, presentation: { subagentHandoff: { target: { kind: "session", childSessionId: "child", parentSessionId: "s1", spawnToolCallId: "call-b" }, reason: "requested" } } } } } });
    send({ type: "subagent_progress", toolCallId: "call-b", turns: 2, toolCalls: 3, lastTool: "Bash" });
    expect(findByToolCallId(store, "call-b")).toMatchObject({ subagent: { turns: 2, toolCalls: 3, final: null } });
    send({ type: "subagent_end", toolCallId: "call-b", status: "cancelled", turns: 2, toolCalls: 3, durationMs: 20 });
    expect(findByToolCallId(store, "call-b")).toMatchObject({ subagent: { turns: 2, toolCalls: 3, final: { status: "cancelled", durationMs: 20 } } });
    expect(findByToolCallId(store, "call-a")).toMatchObject({ subagent: { turns: 1, toolCalls: 1, final: { status: "completed", durationMs: 10 } } });
  });

  it("discards live starts after a disconnect with a missing end; rehydration never starts a spinner", () => {
    const store = createDesktopStore(createManualScheduler().scheduler);
    beginAgentToolCall(store, "turn-1", "call-a");
    const start = { type: "subagent_start", toolCallId: "call-a", agentType: "executor", description: "first" } as const;
    for (let i = 0; i < 2; i++) store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event: start });
    expect([...store.getState().liveSubagents]).toEqual(["call-a"]);
    store.getState().setPortClosed();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", truncated: false, items: [
      { id: "old", createdAt: 1, message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-a", toolName: "Agent", input: {} }] } },
    ] });
    expect(store.getState().liveSubagents.size).toBe(0);
  });

  it("applies a detached agent's activity rows after the parent turn (the Claude CLI's own background agents)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    beginAgentToolCall(store, "turn-1", "call-a");
    const send = (event: any) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    send({ type: "subagent_start", toolCallId: "call-a", agentType: "general-purpose", description: "scan" });
    send({ type: "subagent_activity", toolCallId: "call-a", toolName: "Read", summary: "/workspace/README.md" });
    expect(findByToolCallId(store, "call-a")).toMatchObject({ subagent: { activity: [{ toolName: "Read", summary: "/workspace/README.md" }], final: null } });
  });

  it("start seeds the sub-status (spinner state, final null), progress×N refreshes counters, end fills the terminal status — keyed by toolCallId", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    let block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "survey the repo" },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: {
        agentType: "explore",
        description: "survey the repo",
        engine: null,
        turns: 0,
        toolCalls: 0,
        lastTool: null,
        final: null,
      },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 1, toolCalls: 1, lastTool: "Read" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 2, toolCalls: 3, lastTool: "Grep" },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: { agentType: "explore", description: "survey the repo", turns: 2, toolCalls: 3, lastTool: "Grep", final: null },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 3, durationMs: 4200 },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: {
        agentType: "explore",
        description: "survey the repo",
        turns: 3,
        toolCalls: 3,
        lastTool: "Grep",
        final: { status: "completed", durationMs: 4200 },
      },
    });
  });

  it("a live progress responseModel lands on the card, is kept across later progress without it, and a post-settle progress is a no-op", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "general-purpose", description: "d", model: "opus" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 1, toolCalls: 0 },
    });
    expect(findByToolCallId(store, "call-1")).not.toHaveProperty("subagent.responseModel");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 2, toolCalls: 1, lastTool: "Read", responseModel: "glm-5.3" },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { responseModel: "glm-5.3", turns: 2 } });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 3, toolCalls: 2, lastTool: "Grep" },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { responseModel: "glm-5.3", turns: 3 } });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 3, durationMs: 9, responseModel: "glm-5.3-final" },
    });
    const settled = store.getState().transcript;
    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { final: { responseModel: "glm-5.3-final" } } });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 9, toolCalls: 9, responseModel: "late-claim" },
    });
    expect(store.getState().transcript).toEqual(settled);
  });

  it("R5: subagent_start with an engine field seeds SubagentSubStatus.engine; absent field defaults to null", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    // A second Agent tool_call in the SAME turn/session (no intervening
    // host_ready, which would performReset() and wipe call-1's block).
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: "call-2", name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_start",
        toolCallId: "call-1",
        agentType: "codex-builder",
        description: "run on codex",
        engine: "codex",
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-2", agentType: "explore", description: "in-process, no engine" },
    });

    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { engine: "codex" } });
    expect(findByToolCallId(store, "call-2")).toMatchObject({ subagent: { engine: null } });
  });

  it("ignores subagent_start/progress/end events carrying a foreign toolCallId (no matching tool_call block in the transcript)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    const before = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "foreign-call", agentType: "explore", description: "d" },
    });
    expect(store.getState().transcript).toEqual(before);

    // Seed call-1 for real, then send progress/end for the foreign id — call-1 must stay untouched.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });
    const seeded = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "foreign-call", turns: 9, toolCalls: 9, lastTool: "Bash" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "foreign-call", status: "error", turns: 9, durationMs: 1 },
    });
    expect(store.getState().transcript).toEqual(seeded);
  });

  it("subagent_progress/end for a toolCallId with no prior subagent_start is a no-op (defensive — matches patchFileSnapshot's posture)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    const before = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 1, toolCalls: 1, lastTool: "Bash" },
    });
    expect(store.getState().transcript).toEqual(before);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 1, durationMs: 10 },
    });
    expect(store.getState().transcript).toEqual(before);
  });

  it("subagent_stalled sets the exact stall fields on a matching seeded live card; cleared by progress, activity, and end", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "call-1",
        agentType: "explore",
        description: "d",
        silentMs: 240_000,
        lastActivity: "Read",
        waitingForApproval: false,
      },
    });
    let block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: {
        final: null,
        stalled: { silentMs: 240_000, lastActivity: "Read", waitingForApproval: false },
      },
    });

    // progress clears the stall (confirmed sign of life) and refreshes counters
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-1", turns: 1, toolCalls: 1, lastTool: "Bash" },
    });
    block = findByToolCallId(store, "call-1");
    expect(block?.kind === "tool_call" && block.subagent && "stalled" in block.subagent).toBe(false);

    // stalled again, then an activity row clears it too
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "call-1",
        agentType: "explore",
        description: "d",
        silentMs: 90_000,
        waitingForApproval: true,
      },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { stalled: { silentMs: 90_000, waitingForApproval: true } } });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Read", summary: "store.ts" },
    });
    block = findByToolCallId(store, "call-1");
    expect(block?.kind === "tool_call" && block.subagent && "stalled" in block.subagent).toBe(false);

    // stalled again, then end clears it as part of the settle
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "call-1",
        agentType: "explore",
        description: "d",
        silentMs: 30_000,
        waitingForApproval: false,
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 2, durationMs: 5_000 },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: { status: "completed", durationMs: 5_000 } } });
    expect(block?.kind === "tool_call" && block.subagent && "stalled" in block.subagent).toBe(false);
  });

  it("subagent_stalled is a no-op for a foreign toolCallId, an unseeded call, and after terminal completion", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    // unseeded: stall on a second Agent call that never received subagent_start
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: "call-2", name: "Agent", input: { description: "x", prompt: "y" } },
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "call-2",
        agentType: "explore",
        description: "x",
        silentMs: 240_000,
        waitingForApproval: false,
      },
    });
    expect(findByToolCallId(store, "call-2")).toMatchObject({ subagent: null });

    // foreign toolCallId: no matching block at all — full transcript unchanged
    const before = store.getState().transcript;
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "foreign-call",
        agentType: "explore",
        description: "d",
        silentMs: 240_000,
        waitingForApproval: false,
      },
    });
    expect(store.getState().transcript).toEqual(before);

    // terminal: settle call-1, then a late stall is a no-op
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 1, durationMs: 100 },
    });
    const settled = store.getState().transcript;
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_stalled",
        toolCallId: "call-1",
        agentType: "explore",
        description: "d",
        silentMs: 240_000,
        waitingForApproval: false,
      },
    });
    expect(store.getState().transcript).toEqual(settled);
  });

  it("a genuinely unknown AgentEvent variant near a subagent-bearing tool_call still hits the exhaustiveness default no-op (regression guard, same tolerance as the general 'unrecognized event' case above)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    const before = store.getState().transcript;
    // Simulates a message from a newer host the current renderer build doesn't know about yet.
    const futureMessage = {
      type: "agent_event",
      turnId,
      event: { type: "some_future_subagent_variant", toolCallId: "call-1" },
    } as unknown as HostToUiMessage;

    expect(() => store.getState().applyHostMessage(futureMessage)).not.toThrow();
    expect(store.getState().transcript).toEqual(before);
  });
});

// subagent_end.responseModel forwarding seam (slice C1): the ONLY
// consumer edit the wire needed on the desktop side (an inline subagent_end is
// a structured-clone passthrough) is this enumeration — patchSubagentEnd
// reading the field off the event and writing it onto SubagentSubStatus.final.
describe("desktop store — subagent_end.responseModel forwarding (slice C1)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("subagent_end carrying responseModel sets final.responseModel", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-1",
        status: "completed",
        turns: 1,
        durationMs: 100,
        responseModel: "glm-5.3",
      },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: { status: "completed", durationMs: 100, responseModel: "glm-5.3" } } });
  });

  it("subagent_end without responseModel leaves the key absent — never a fallback to the requested model", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 1, durationMs: 100 },
    });

    const block = findByToolCallId(store, "call-1");
    expect(
      block !== undefined &&
        block.kind === "tool_call" &&
        block.subagent !== null &&
        block.subagent.final !== null &&
        "responseModel" in block.subagent.final,
    ).toBe(false);
  });

  it("a duplicate subagent_end after settle stays a no-op, including for responseModel", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-1",
        status: "completed",
        turns: 1,
        durationMs: 100,
        responseModel: "glm-5.3",
      },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-1",
        status: "error",
        turns: 9,
        durationMs: 999,
        responseModel: "glm-nonexistent",
      },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: { status: "completed", durationMs: 100, responseModel: "glm-5.3" } } });
  });

  it("subagent_end with finalTurnFinishReason \"length\" sets final.finalTurnFinishReason", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-len");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-len", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-len",
        status: "completed",
        turns: 1,
        durationMs: 100,
        finalTurnFinishReason: "length",
      },
    });

    const block = findByToolCallId(store, "call-len");
    expect(block).toMatchObject({ subagent: { final: { status: "completed", durationMs: 100, finalTurnFinishReason: "length" } } });
  });

  // the child's ceiling ladder summary settles onto the card
  // verbatim (final.ceiling), and — like every terminal field — is frozen by
  // the existing settled-guard: a replayed end can never rewrite it.
  it("subagent_end with ceiling settles final.ceiling verbatim; a replayed end never overwrites it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-ceil");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-ceil", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-ceil",
        status: "max_turns",
        turns: 3,
        durationMs: 100,
        ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
      },
    });

    const block = findByToolCallId(store, "call-ceil");
    expect(block).toMatchObject({
      subagent: {
        final: {
          status: "max_turns",
          durationMs: 100,
          ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
        },
      },
    });

    // A second (replayed) end with DIFFERENT ceiling facts stays a no-op.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-ceil",
        status: "error",
        turns: 9,
        durationMs: 999,
        ceiling: { rounds: 7, grantedTurns: 7, lastRefusal: "ladder_disabled" },
      },
    });

    const settled = findByToolCallId(store, "call-ceil");
    expect(settled).toMatchObject({
      subagent: {
        final: {
          status: "max_turns",
          durationMs: 100,
          ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
        },
      },
    });
  });

  // A finished child's tool-call count must be the TERMINAL one: the session
  // tier's progress frames cross a leading-edge 1000 ms throttle (and inline
  // frames can equally predate the last call), so the card's own count could
  // stay one short forever once the run settled.
  it("subagent_end carrying toolCalls settles the exact count, overriding the last (throttled) progress count", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-tc");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-tc", agentType: "explore", description: "d" },
    });
    // The throttled stream's last word: one call.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-tc", turns: 1, toolCalls: 1, lastTool: "Bash" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-tc", status: "completed", turns: 1, durationMs: 100, toolCalls: 2 },
    });

    const block = findByToolCallId(store, "call-tc");
    expect(block).toMatchObject({ subagent: { turns: 1, toolCalls: 2, lastTool: "Bash", final: { status: "completed" } } });
  });

  it("subagent_end without toolCalls (legacy replay / no measurement) keeps the last progress count", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-tc-legacy");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-tc-legacy", agentType: "explore", description: "d" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_progress", toolCallId: "call-tc-legacy", turns: 1, toolCalls: 3 },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-tc-legacy", status: "completed", turns: 1, durationMs: 100 },
    });

    const block = findByToolCallId(store, "call-tc-legacy");
    expect(block).toMatchObject({ subagent: { toolCalls: 3, final: { status: "completed" } } });
  });

  it("subagent_end without ceiling leaves the key absent on final", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-noceil");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-noceil", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-noceil", status: "completed", turns: 1, durationMs: 100 },
    });

    const block = findByToolCallId(store, "call-noceil");
    expect(
      block !== undefined &&
        block.kind === "tool_call" &&
        block.subagent !== null &&
        block.subagent.final !== null &&
        "ceiling" in block.subagent.final,
    ).toBe(false);
  });

  it("marks a detached child error on its report", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    beginAgentToolCall(store, "turn-1", "spawn-error");
    store.getState().applyHostMessage({ type: "child_report", id: "spawn-error", text: "host failed to initialize: timeout", childTerminal: { status: "error", durationMs: 100, failureReason: "host failed to initialize: timeout" } });
    const block = findByToolCallId(store, "spawn-error");
    expect(block?.kind === "tool_call" && block.subagent?.final).toMatchObject({ status: "error", failureReason: "host failed to initialize: timeout" });
  });

  it("child_report with childTerminal.finalTurnFinishReason patches the matching Agent block (synthesizing the card when subagent was null, sessionChild set); without childTerminal the block is untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "spawn-9");
    // A detached child: NO subagent_start — the block's subagent stays null.

    store.getState().applyHostMessage({
      type: "child_report",
      id: "spawn-9",
      text: "report text",
      childTerminal: { status: "completed", durationMs: 1234, finalTurnFinishReason: "length" },
    });

    const block = findByToolCallId(store, "spawn-9");
    expect(block).toBeDefined();
    if (block === undefined || block.kind !== "tool_call") {
      throw new Error("block missing");
    }
    expect(block.subagent).not.toBeNull();
    expect(block.subagent?.final).toEqual({ status: "completed", durationMs: 1234, finalTurnFinishReason: "length" });
    expect(block.subagent?.agentType).toBe("general-purpose");
    // sessionChild lives ON the card (SubagentSubStatus), not the block —
    // that's what childActionBadge reads (ToolCallCard.tsx ~1040).
    expect(block.subagent?.sessionChild).toBe(true);
    expect("sessionChild" in block).toBe(false);
    // Real childActionBadge with NO relation (restart/Open gate) must observe
    // the truncation as error, not lose the badge to undefined.
    expect(childActionBadge(block.subagent, undefined)).toBe("error");

    // Without childTerminal the block is untouched.
    const { scheduler: scheduler2 } = createManualScheduler();
    const store2 = createDesktopStore(scheduler2);
    beginAgentToolCall(store2, turnId, "spawn-10");
    store2.getState().applyHostMessage({ type: "child_report", id: "spawn-10", text: "plain report" });
    const block2 = findByToolCallId(store2, "spawn-10");
    if (block2 === undefined || block2.kind !== "tool_call") {
      throw new Error("block2 missing");
    }
    expect(block2.subagent).toBeNull();
  });

  // cross-review F2: a detached child's ceiling summary must
  // reach its card (the budget line), not be dropped with the non-length path.
  it("child_report with childTerminal.ceiling (no length) patches the Agent block's final.ceiling (F2)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    beginAgentToolCall(store, "turn-1", "spawn-ceil");

    store.getState().applyHostMessage({
      type: "child_report",
      id: "spawn-ceil",
      text: "stopped",
      childTerminal: {
        status: "max_turns",
        durationMs: 500,
        ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
      },
    });

    const block = findByToolCallId(store, "spawn-ceil");
    expect(block?.kind === "tool_call" ? block.subagent?.final : undefined).toEqual({
      status: "max_turns",
      durationMs: 500,
      ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
    });
  });

  it("a length child_report CORRECTS an already-settled subagent.final (authoritative) and is idempotent", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "spawn-settled");
    // The admit turn settled the card as a plain completed run (a live
    // subagent_start/end pair — e.g. an ATTACHED session-tier child whose
    // wire settle arrived without the length fact).
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "spawn-settled", agentType: "explore", description: "d" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "spawn-settled", status: "completed", turns: 2, durationMs: 500 },
    });
    const settled = findByToolCallId(store, "spawn-settled");
    if (settled === undefined || settled.kind !== "tool_call") {
      throw new Error("settled block missing");
    }
    expect(settled.subagent?.final).toEqual({ status: "completed", durationMs: 500 });

    // The detached child's terminal report arrives WITH the length fact —
    // it must overwrite the settled final, not be skipped.
    store.getState().applyHostMessage({
      type: "child_report",
      id: "spawn-settled",
      text: "late truncated report",
      childTerminal: { status: "completed", durationMs: 900, finalTurnFinishReason: "length" },
    });
    const corrected = findByToolCallId(store, "spawn-settled");
    if (corrected === undefined || corrected.kind !== "tool_call") {
      throw new Error("corrected block missing");
    }
    expect(corrected.subagent?.final).toEqual({ status: "completed", durationMs: 900, finalTurnFinishReason: "length" });
    expect(corrected.subagent?.sessionChild).toBe(true);
    expect(childActionBadge(corrected.subagent, undefined)).toBe("error");

    // Idempotent: re-delivering the same report changes nothing.
    store.getState().applyHostMessage({
      type: "child_report",
      id: "spawn-settled",
      text: "late truncated report",
      childTerminal: { status: "completed", durationMs: 900, finalTurnFinishReason: "length" },
    });
    const again = findByToolCallId(store, "spawn-settled");
    if (again === undefined || again.kind !== "tool_call") {
      throw new Error("again block missing");
    }
    expect(again.subagent?.final).toEqual({ status: "completed", durationMs: 900, finalTurnFinishReason: "length" });
  });
});

// subagent_attention → SubagentSubStatus.waiting (CUT-S2 §2.5; the
// store case was pulled forward into S2a by CUT-S2 §10.1 — the variant is
// A4's, and the sequence contract is frozen in §2.5, so the case closes with
// its designed behavior rather than a stub). Only a session-tier child's
// permission broker ever emits the event.
// the terminal's own child-fact model/engine are authoritative for
// the live card's identity (they may differ from the start event's pre-boot
// accepted label); absent fields retain the start values; a duplicate end
// keeps the first terminal attribution.
describe("desktop store — subagent_end model/engine forwarding", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("differing start/end model: terminal model wins over the start's accepted label, engine forwarded, responseModel rides final", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-t219a");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-t219a", agentType: "explore", description: "d", model: "m" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "subagent_end",
        toolCallId: "call-t219a",
        status: "completed",
        turns: 1,
        durationMs: 100,
        model: "booted-model",
        responseModel: "booted-model",
        engine: "codex",
      },
    });
    const block = findByToolCallId(store, "call-t219a");
    // The card shows the terminal model and compares the provider claim
    // against IT — no false discrepancy against the start label "m".
    expect(block).toMatchObject({
      subagent: { model: "booted-model", engine: "codex", final: { responseModel: "booted-model" } },
    });
  });

  it("absent terminal model/engine retain the start values (legacy/inline compatibility)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-t219b");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-t219b", agentType: "explore", description: "d", model: "start-model", engine: "claude" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-t219b", status: "completed", turns: 1, durationMs: 100 },
    });
    const block = findByToolCallId(store, "call-t219b");
    expect(block).toMatchObject({ subagent: { model: "start-model", engine: "claude" } });
  });

  it("a duplicate subagent_end retains the FIRST terminal attribution", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-t219c");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-t219c", agentType: "explore", description: "d", model: "m" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-t219c", status: "completed", turns: 1, durationMs: 100, model: "booted-model" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-t219c", status: "error", turns: 9, durationMs: 999, model: "other-model" },
    });
    const block = findByToolCallId(store, "call-t219c");
    expect(block).toMatchObject({ subagent: { model: "booted-model", final: { status: "completed" } } });
  });
});

describe("desktop store — subagent_attention permission-wait flag (CUT-S2 §2.5/§10.1)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  function seedSubagent(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId, agentType: "general-purpose", description: "build X" },
    });
  }

  function attention(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string, waiting: boolean): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_attention", toolCallId, waiting },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("waiting:true raises the flag on a seeded, unsettled card; the matching waiting:false REMOVES it (presence-based encoding, review finding 2)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");

    attention(store, turnId, "call-1", true);
    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { waiting: true, final: null } });

    attention(store, turnId, "call-1", false);
    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: null } });
    expect(block !== undefined && block.kind === "tool_call" && block.subagent !== null && "waiting" in block.subagent).toBe(
      false,
    );
  });

  it("attention(false) removes the `waiting` key entirely — same encoding as the subagent_end settle (review finding 2: the two paths must agree, or a presence-based badge-priority reader would misread waiting:false as still-waiting)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");

    attention(store, turnId, "call-1", true);
    attention(store, turnId, "call-1", false);

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: null } });
    expect(block !== undefined && block.kind === "tool_call" && block.subagent !== null && "waiting" in block.subagent).toBe(
      false,
    );
  });

  it("an attention event AFTER the sub-status settled is a no-op — a terminal card never regresses to waiting (S1 terminal guard)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 2, durationMs: 500 },
    });

    const settled = store.getState().transcript;
    attention(store, turnId, "call-1", true);
    expect(store.getState().transcript).toEqual(settled);
  });

  it("subagent_end STRIPS a stale waiting:true in the same settle — a child cancelled mid-ask lands terminal, not 'waiting'", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");
    attention(store, turnId, "call-1", true);
    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: { waiting: true } });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "cancelled", turns: 1, durationMs: 100 },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { final: { status: "cancelled", durationMs: 100 } } });
    // Key present ⇒ the badge-priority VM (CUT-S2 §2.5, C1) would rank
    // waiting above the terminal badge — the settle must remove the key
    // entirely, not merely set it false.
    expect(block !== undefined && block.kind === "tool_call" && block.subagent !== null && "waiting" in block.subagent).toBe(
      false,
    );
  });

  it("attention for an unseeded or foreign toolCallId is a no-op (same posture as subagent_progress)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    // Unseeded: the Agent tool_call block exists but no subagent_start ran.
    const unseeded = store.getState().transcript;
    attention(store, turnId, "call-1", true);
    expect(store.getState().transcript).toEqual(unseeded);

    // Foreign toolCallId: seeded call-1 must stay untouched.
    seedSubagent(store, turnId, "call-1");
    const seeded = store.getState().transcript;
    attention(store, turnId, "foreign-call", true);
    expect(store.getState().transcript).toEqual(seeded);
    // Neither the unseeded nor the foreign attempt should have touched the
    // waitingSubagents Set (S1: same guard as the transcript patch).
    expect(store.getState().waitingSubagents.size).toBe(0);
  });
});

// S1: `DesktopState.waitingSubagents` — the Set a hidden child's
// permission-wait flag feeds into, so the PARENT row's sidebar indicator
// (tab-status-store.ts's deriveCoarse) can go true while a child is blocked
// on an ask the parent's own `permission` field knows nothing about.
describe("desktop store — waitingSubagents (S1: parent-row awareness of a blocked child)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  function addAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  function seedSubagent(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId, agentType: "general-purpose", description: "build X" },
    });
  }

  function attention(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string, waiting: boolean): void {
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_attention", toolCallId, waiting },
    });
  }

  it("waiting:true adds the toolCallId; the matching waiting:false removes it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");
    expect(store.getState().waitingSubagents.size).toBe(0);

    attention(store, turnId, "call-1", true);
    expect(store.getState().waitingSubagents).toEqual(new Set(["call-1"]));

    attention(store, turnId, "call-1", false);
    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it("a duplicate waiting:true for the same toolCallId is idempotent in the Set — ONE waiting:false still clears it (the main risk a counter would get wrong)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");

    attention(store, turnId, "call-1", true);
    attention(store, turnId, "call-1", true); // duplicate, e.g. a replayed event
    expect(store.getState().waitingSubagents).toEqual(new Set(["call-1"]));

    attention(store, turnId, "call-1", false);
    expect(store.getState().waitingSubagents.has("call-1")).toBe(false);
  });

  it("subagent_end removes the toolCallId even when waiting:false never arrived (a settle wins over a stale wait)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");
    attention(store, turnId, "call-1", true);
    expect(store.getState().waitingSubagents.has("call-1")).toBe(true);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "cancelled", turns: 1, durationMs: 100 },
    });

    expect(store.getState().waitingSubagents.has("call-1")).toBe(false);
  });

  it("two children waiting at once: settling one leaves the other's entry (the indicator stays up for the child still blocked)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    addAgentToolCall(store, turnId, "call-2");
    seedSubagent(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-2");

    attention(store, turnId, "call-1", true);
    attention(store, turnId, "call-2", true);
    expect(store.getState().waitingSubagents).toEqual(new Set(["call-1", "call-2"]));

    attention(store, turnId, "call-1", false);
    expect(store.getState().waitingSubagents).toEqual(new Set(["call-2"]));

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-2", status: "completed", turns: 4, durationMs: 900 },
    });
    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it("a host_ready respawn clears waitingSubagents along with the rest of the session slice — no phantom parent warning survives a respawn", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    seedSubagent(store, turnId, "call-1");
    attention(store, turnId, "call-1", true);
    expect(store.getState().waitingSubagents.size).toBe(1);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it("a tab with no children ever has an empty waitingSubagents Set (regression: an ordinary session is untouched)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().appendUserText("req-1", "hi there");
    expect(store.getState().waitingSubagents.size).toBe(0);
  });
});

describe("desktop store — subagent activity feed (slice P7.18/F16b, design/slice-P7.18-cut.md §4 W2)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("subagent_start seeds activity: [] and activityDropped: 0 alongside the existing counters", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "survey the repo" },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ subagent: { activity: [], activityDropped: 0 } });
  });

  it("subagent_activity appends {toolName, summary} rows to the seeded subagent's activity array, in arrival order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Bash", summary: "npm test" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Read", summary: "src/index.ts" },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: {
        activity: [
          { toolName: "Bash", summary: "npm test" },
          { toolName: "Read", summary: "src/index.ts" },
        ],
        activityDropped: 0,
      },
    });
  });

  it("rings the activity array at SUBAGENT_ACTIVITY_RING: past the cap the oldest row drops and activityDropped increments", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    for (let i = 0; i < SUBAGENT_ACTIVITY_RING + 5; i += 1) {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Bash", summary: `cmd ${i}` },
      });
    }

    const block = findByToolCallId(store, "call-1");
    expect(block?.kind).toBe("tool_call");
    if (block?.kind !== "tool_call" || !block.subagent) throw new Error("expected seeded subagent block");
    expect(block.subagent.activity).toHaveLength(SUBAGENT_ACTIVITY_RING);
    expect(block.subagent.activityDropped).toBe(5);
    // Ring keeps the newest rows — the oldest 5 (cmd 0..4) were dropped.
    expect(block.subagent.activity[0]).toEqual({ toolName: "Bash", summary: "cmd 5" });
    expect(block.subagent.activity[SUBAGENT_ACTIVITY_RING - 1]).toEqual({
      toolName: "Bash",
      summary: `cmd ${SUBAGENT_ACTIVITY_RING + 4}`,
    });
  });

  it("subagent_activity for a toolCallId with no prior subagent_start is a no-op (unseeded — same guard as patchSubagentProgress)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");

    const before = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Bash", summary: "npm test" },
    });

    expect(store.getState().transcript).toEqual(before);
  });

  it("subagent_activity carrying a foreign toolCallId is a no-op — the seeded subagent it doesn't belong to stays untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" },
    });

    const seeded = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "foreign-call", toolName: "Bash", summary: "npm test" },
    });

    expect(store.getState().transcript).toEqual(seeded);
  });
});

describe("desktop store — persisted subagent card (slice S1 W5, CUT-S1 §3 W5)", () => {
  function beginAgentToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  function requireSubagent(block: TranscriptBlock | undefined): SubagentSubStatus {
    if (block?.kind !== "tool_call" || !block.subagent) {
      throw new Error("expected a seeded/hydrated subagent block");
    }
    return block.subagent;
  }

  /** A valid persisted v1 snapshot (CUT-S1 §2.1), same shape the core W1-W3 writer produces. Callers override via structuredClone + assignment to keep each test's fixture independent. */
  function presentation(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      kind: "subagent" as const,
      version: 1 as const,
      target: { kind: "inline" as const },
      identity: { agentType: "explore", description: "survey the repo", model: "claude-sonnet", engine: "claude" as const },
      counters: { turns: 3, toolCalls: 4, lastTool: "Grep" },
      activity: {
        entries: [
          { toolName: "Read", summary: "src/index.ts" },
          { toolName: "Bash", summary: "npm test" },
        ],
        dropped: 1,
      },
      final: { status: "completed" as const, durationMs: 4200 },
      ...overrides,
    };
  }

  it("1. hydrates a FULL SubagentSubStatus (persona/model/engine/counters/activity/dropped/final) from a valid v1 presentation on the paired Agent tool_result", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Agent", text: "done", status: "success", presentation: { subagent: presentation() } }],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      status: "success",
      subagent: {
        agentType: "explore",
        description: "survey the repo",
        model: "claude-sonnet",
        engine: "claude",
        turns: 3,
        toolCalls: 4,
        lastTool: "Grep",
        activity: [
          { toolName: "Read", summary: "src/index.ts" },
          { toolName: "Bash", summary: "npm test" },
        ],
        activityDropped: 1,
        final: { status: "completed", durationMs: 4200 },
      },
    });
  });

  it("2. a legacy tool_result with no presentation field hydrates subagent:null, byte-identical to pre-S1 behavior", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Agent", text: "done", status: "success" }] },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ status: "success", modelText: "done", subagent: null });
  });

  it("3. a malformed/unknown-version presentation payload hydrates subagent:null without failing hydration of the rest of the session", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      { id: "u1", createdAt: 1, message: { role: "user", content: "hi" } },
      {
        id: "a1",
        createdAt: 2,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 3,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-1",
              toolName: "Agent",
              text: "done",
              status: "success",
              // A garbage/future-version blob — deliberately not shaped like
              // ToolResultPresentation (that's the point of this test), so
              // it's typed past the compiler the same way the "genuinely
              // unknown AgentEvent variant" fixture above does.
              presentation: { subagent: { kind: "subagent", version: 99, garbage: true } } as unknown as { subagent: SubagentCardSnapshotV1 },
            },
          ],
        },
      },
      { id: "u2", createdAt: 4, message: { role: "user", content: "next" } },
    ];

    expect(() =>
      store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false }),
    ).not.toThrow();

    expect(store.getState().transcript.map((b) => b.kind)).toEqual(["user_text", "tool_call", "user_text"]);
    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ status: "success", subagent: null });
  });

  it.each([false, true])("parallel Agent calls each restore their own snapshot (separate assistant items: %s)", split => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [
            { type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} },
            { type: "tool_call", toolCallId: "call-2", toolName: "Agent", input: {} },
          ],
        },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-1",
              toolName: "Agent",
              text: "d1",
              status: "success",
              presentation: { subagent: presentation({ identity: { agentType: "explore", description: "d1", model: null, engine: null } }) },
            },
            {
              type: "tool_result",
              toolCallId: "call-2",
              toolName: "Agent",
              text: "d2",
              status: "success",
              presentation: {
                subagent: presentation({ identity: { agentType: "codex-builder", description: "d2", model: "gpt-5", engine: "codex" } }),
              },
            },
          ],
        },
      },
    ];
    if (split && items[0]?.message.role === "assistant") {
      const second = items[0].message.content.splice(1);
      items.splice(1, 0, { id: "second-call", createdAt: 1, message: { role: "assistant", content: second } });
    }
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const b1 = requireSubagent(findByToolCallId(store, "call-1"));
    const b2 = requireSubagent(findByToolCallId(store, "call-2"));
    expect(b1).toMatchObject({ agentType: "explore", description: "d1", model: null, engine: null });
    expect(b2).toMatchObject({ agentType: "codex-builder", description: "d2", model: "gpt-5", engine: "codex" });
  });

  it("5. a subagent presentation planted on a non-Agent tool result is ignored (decode rejects on toolName mismatch)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Bash", text: "a.ts", status: "success", presentation: { subagent: presentation() } }],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ toolName: "Bash", status: "success", modelText: "a.ts", subagent: null });
  });

  it("6. a repeated identical session_history carrying an Agent tool_result presentation is idempotent (dedup by block id, no re-decoded duplicate)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Agent", text: "done", status: "success", presentation: { subagent: presentation() } }],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });
    const first = store.getState().transcript;
    expect(first).toHaveLength(1);

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });
    expect(store.getState().transcript).toHaveLength(1);
    expect(store.getState().transcript).toEqual(first);
  });

  it("7. hydration followed by a live replay of subagent_start/activity/end/tool_result for the SAME already-settled toolCallId does not duplicate the activity feed and keeps the terminal canon", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const snap = presentation();
    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Agent", text: "done", status: "success", presentation: { subagent: snap } }],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const hydrated = requireSubagent(findByToolCallId(store, "call-1"));
    expect(hydrated.final).toEqual({ status: "completed", durationMs: 4200 });

    // A resumed host might replay the same turn's now-stale coarse-progress
    // events for an id that is ALREADY terminal from persisted history.
    const turnId = "turn-1";
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "REPLAY-SHOULD-NOT-WIN", description: "d" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_activity", toolCallId: "call-1", toolName: "Bash", summary: "REPLAY-SHOULD-NOT-APPEND" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "subagent_end", toolCallId: "call-1", status: "error", turns: 99, durationMs: 1 },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: { toolCallId: "call-1", toolName: "Agent", status: "success", modelText: "done", durationMs: 1, result: { ok: true, presentation: { subagent: snap } } },
      },
    });

    expect(store.getState().liveSubagents.size).toBe(0);
    const after = requireSubagent(findByToolCallId(store, "call-1"));
    expect(after).toEqual(hydrated);

    // Pinning assert (CUT-S1 §9.2): exactly one tool_call block for call-1
    // survives this hydration+replay sequence. This does NOT cover replaying
    // a `tool_call` event for an already-hydrated toolCallId (which would
    // append a SECOND block — hydrateSessionHistory's dedup keys on the
    // history-item id, `appendBlock` on the live path does not dedup by
    // toolCallId at all). That sequence is not exercised here because the
    // wire cannot produce it: CUT-S1 §9.1 shows the boot `session_history`
    // snapshot and the post-boot replay ring are disjoint by construction —
    // `sessionHistory` freezes in the Session constructor from the
    // pre-process persisted state, a respawned host is a fresh process with
    // an empty ring, and every `host_ready` handshake runs the renderer's
    // `performReset()` (clearing the transcript) before hydration+replay
    // resume. So a `tool_call` for `call-1` never replays after it was
    // already hydrated. Idempotent append is therefore neither asserted nor
    // required by this test.
    expect(store.getState().transcript.filter((b) => b.kind === "tool_call" && b.toolCallId === "call-1")).toHaveLength(1);
  });

  it.each(["error", "cancelled"] as const)("clears live and waiting on an Agent %s without an end or snapshot", status => {
    const store = createDesktopStore(createManualScheduler().scheduler);
    beginAgentToolCall(store, "turn-1", "call");
    const send = (event: Extract<HostToUiMessage, { type: "agent_event" }>["event"]) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event });
    const start = { type: "subagent_start", toolCallId: "call", agentType: "explore", description: "scan" } as const;
    const attention = { type: "subagent_attention", toolCallId: "call", waiting: true } as const;
    send(start);
    send(attention);
    expect([...store.getState().waitingSubagents]).toEqual(["call"]);
    send({ type: "tool_result", outcome: { toolCallId: "call", toolName: "Agent", status, modelText: "spawn failed", durationMs: 1 } });
    send(start);
    send(attention);
    expect(store.getState().liveSubagents.size).toBe(0);
    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it.each([
    { status: "success", description: "a background spawn acknowledgement" },
    { status: "error", pending: true, description: "a failed Codex spawn with an observed child" },
    { status: "cancelled", pending: true, description: "an interrupted Codex spawn with an observed child" },
  ] as const)("keeps the child live after $description until its own end", row => {
    const store = createDesktopStore(createManualScheduler().scheduler);
    beginAgentToolCall(store, "turn-1", "call");
    const send = (event: Extract<HostToUiMessage, { type: "agent_event" }>["event"]) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event });
    send({ type: "subagent_start", toolCallId: "call", agentType: "explore", description: "scan" });
    send({ type: "tool_result", outcome: {
      toolCallId: "call", toolName: "Agent", status: row.status, modelText: "", durationMs: 1,
      ...("pending" in row ? { result: { ok: false, presentation: { subagentOutcomePending: true } } } : {}),
    } });
    expect([...store.getState().liveSubagents]).toEqual(["call"]);
    send({ type: "subagent_end", toolCallId: "call", status: "completed", turns: 1, durationMs: 2 });
    expect(store.getState().liveSubagents.size).toBe(0);
  });

  it("settles live activity and approval from the terminal tool result when subagent_end was lost", () => {
    const store = createDesktopStore(createManualScheduler().scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    const send = (event: Extract<HostToUiMessage, { type: "agent_event" }>["event"]) => store.getState().applyHostMessage({ type: "agent_event", turnId, event });
    send({ type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "scan" });
    send({ type: "subagent_attention", toolCallId: "call-1", waiting: true });
    expect(store.getState().liveSubagents.size).toBe(1);
    send({ type: "tool_result", outcome: { toolCallId: "call-1", toolName: "Agent", status: "success", modelText: "done", durationMs: 1,
      result: { ok: true, presentation: { subagent: presentation() } } } });
    expect(store.getState().liveSubagents.size).toBe(0);
    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it("8. a duplicate subagent_start delivered AFTER subagent_end does not reset the terminal snapshot (terminal guard); a duplicate progress/activity/end after settle are no-ops too", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    const send = (event: unknown) => store.getState().applyHostMessage({ type: "agent_event", turnId, event } as HostToUiMessage);

    send({ type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "original" });
    send({ type: "subagent_activity", toolCallId: "call-1", toolName: "Read", summary: "a.ts" });
    send({ type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 3, durationMs: 4200 });

    const settled = requireSubagent(findByToolCallId(store, "call-1"));
    expect(settled.final).toEqual({ status: "completed", durationMs: 4200 });

    send({ type: "subagent_start", toolCallId: "call-1", agentType: "REPLAY", description: "REPLAY" });
    send({ type: "subagent_progress", toolCallId: "call-1", turns: 999, toolCalls: 999, lastTool: "REPLAY" });
    send({ type: "subagent_activity", toolCallId: "call-1", toolName: "REPLAY", summary: "REPLAY" });
    send({ type: "subagent_end", toolCallId: "call-1", status: "error", turns: 1, durationMs: 1 });

    const after = requireSubagent(findByToolCallId(store, "call-1"));
    expect(after).toEqual(settled);
  });

  it("9. subagent_end{activitySuppressed} folds into activityDropped live, the canonical tool_result agrees, and '+N earlier' matches before/after a reload (CUT-S1 §0.5 honest activityDropped)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1");
    const send = (event: unknown) => store.getState().applyHostMessage({ type: "agent_event", turnId, event } as HostToUiMessage);

    send({ type: "subagent_start", toolCallId: "call-1", agentType: "explore", description: "d" });
    send({ type: "subagent_activity", toolCallId: "call-1", toolName: "Read", summary: "src/index.ts" });
    send({ type: "subagent_activity", toolCallId: "call-1", toolName: "Bash", summary: "npm test" });
    // No ring-cap evictions here (only 2 entries); the +7 is honestly the
    // runner's own activitySuppressed count (CUT-S1 §0.5), folded on settle.
    send({ type: "subagent_end", toolCallId: "call-1", status: "completed", turns: 3, durationMs: 4200, activitySuppressed: 7 });

    let live = requireSubagent(findByToolCallId(store, "call-1"));
    expect(live.activityDropped).toBe(7);
    const liveRows = activityRows(live);
    expect(liveRows[0]).toEqual({ key: "dropped", text: "+7 earlier", leading: true });

    // The paired tool_result now lands with the persisted canon carrying the SAME dropped count.
    const snap = presentation({
      identity: { agentType: "explore", description: "d", model: null, engine: null },
      counters: { turns: 3, toolCalls: 2, lastTool: "Bash" },
      activity: {
        entries: [
          { toolName: "Read", summary: "src/index.ts" },
          { toolName: "Bash", summary: "npm test" },
        ],
        dropped: 7,
      },
    });
    send({
      type: "tool_result",
      outcome: { toolCallId: "call-1", toolName: "Agent", status: "success", modelText: "done", durationMs: 1, result: { ok: true, presentation: { subagent: snap } } },
    });

    live = requireSubagent(findByToolCallId(store, "call-1"));
    expect(live.activityDropped).toBe(7);

    // Reload: a fresh store hydrates from the SAME persisted snapshot.
    const { scheduler: scheduler2 } = createManualScheduler();
    const freshStore = createDesktopStore(scheduler2);
    freshStore.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Agent", text: "done", status: "success", presentation: { subagent: snap } }] },
      },
    ];
    freshStore.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });
    const rehydrated = requireSubagent(freshStore.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === "call-1"));

    expect(rehydrated.activityDropped).toBe(7);
    expect(activityRows(rehydrated)).toEqual(liveRows);
  });

  it("10. a tool_result presentation lands on a tool_call block with NO live sub-status yet (e.g. events replayed after a tab reconnect) and the card gets its subagent from canon", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginAgentToolCall(store, turnId, "call-1"); // no subagent_start ever sent

    expect(findByToolCallId(store, "call-1")).toMatchObject({ subagent: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: { toolCallId: "call-1", toolName: "Agent", status: "success", modelText: "done", durationMs: 1, result: { ok: true, presentation: { subagent: presentation() } } },
      },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      subagent: { agentType: "explore", description: "survey the repo", final: { status: "completed", durationMs: 4200 } },
    });
  });

  it("11. documents the current pair-cut semantics at the SESSION_HISTORY_MAX_ITEMS tail boundary: an Agent tool_call whose paired tool_result was truncated away hydrates status:'proposed', subagent:null (NOT a fix — CUT-S1 §5 anti-facade #4)", () => {
    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Agent", input: { description: "explore", prompt: "look around" } }],
        },
      },
      // The paired tool-role item that WOULD carry the presentation was cut
      // by the host's own tail-500 (host/session.ts SESSION_HISTORY_MAX_ITEMS)
      // — simulated here simply by omitting it (same fixture shape as the
      // existing "leaves a tool_call part unpaired" test above).
    ];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([
      {
        kind: "tool_call",
        id: "a1:0",
        toolCallId: "call-1",
        toolName: "Agent",
        input: { description: "explore", prompt: "look around" },
        status: "proposed",
        modelText: null,
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
    ]);
  });
});

describe("desktop store — workflow sub-status (task 3.4.5, design/slice-3.4-cut.md §2.3/§6)", () => {
  function beginWorkflowToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Workflow", input: { name: "release-flow" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  it("start PREFILLS all N steps from the graph (slice S3) in DEFINITION order, not arrival order; step_start/step_running/step_progress×N patch fetch in place; step_end settles it; end fills the run-level terminal status — keyed by toolCallId/stepId", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    let block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ workflow: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 2,
        steps: [
          { id: "fetch", agentType: "explore" },
          { id: "build", agentType: "general-purpose", dependsOn: ["fetch"] },
        ],
      },
    });
    block = findByToolCallId(store, "call-1");
    // RED on old code: before this slice, workflow_start seeded `steps: []`
    // and a step only appeared once its own workflow_step_start landed —
    // this pin holds even before EITHER step has started.
    expect(block).toMatchObject({
      workflow: {
        workflow: "release-flow",
        totalSteps: 2,
        final: null,
        steps: [
          {
            stepId: "fetch",
            agentType: "explore",
            dependsOn: [],
            turns: 0,
            toolCalls: 0,
            lastTool: null,
            usage: null,
            started: false,
            running: false,
            final: null,
          },
          {
            stepId: "build",
            agentType: "general-purpose",
            dependsOn: ["fetch"],
            turns: 0,
            toolCalls: 0,
            lastTool: null,
            usage: null,
            started: false,
            running: false,
            final: null,
          },
        ],
      },
    });

    // "build" starts (and settles) FIRST on the wire, "fetch" second — proving
    // the array stays in DEFINITION order rather than reverting to arrival
    // order (store.ts's own note on WorkflowStepStatus, B6(a)).
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "build", agentType: "general-purpose" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_running", toolCallId: "call-1", stepId: "build" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "build", status: "completed", turns: 1, durationMs: 700 },
    });
    block = findByToolCallId(store, "call-1");
    expect((block as { workflow: { steps: { stepId: string }[] } }).workflow.steps.map((s) => s.stepId)).toEqual([
      "fetch",
      "build",
    ]);
    expect(block).toMatchObject({
      workflow: {
        steps: [
          { stepId: "fetch", started: false, running: false, final: null },
          { stepId: "build", started: true, running: true, final: { status: "completed", durationMs: 700 } },
        ],
      },
    });

    // Now "fetch": step_start marks it started but NOT running — honestly
    // "queued" (slice S3, §B7) until its own step_running lands.
    // `steps` holds BOTH entries from here on, so these assertions target
    // "fetch" directly rather than toMatchObject-ing the whole (length-
    // sensitive) array against a single-element expectation.
    const fetchStep = (): unknown =>
      (findByToolCallId(store, "call-1") as { workflow: { steps: { stepId: string }[] } }).workflow.steps.find(
        (s) => s.stepId === "fetch",
      );

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "fetch", agentType: "explore" },
    });
    expect(fetchStep()).toMatchObject({ stepId: "fetch", started: true, running: false, final: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_running", toolCallId: "call-1", stepId: "fetch" },
    });
    expect(fetchStep()).toMatchObject({ stepId: "fetch", started: true, running: true, final: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "fetch", turns: 1, toolCalls: 1, lastTool: "Read" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "fetch", turns: 2, toolCalls: 3, lastTool: "Grep" },
    });
    expect(fetchStep()).toMatchObject({
      stepId: "fetch",
      agentType: "explore",
      turns: 2,
      toolCalls: 3,
      lastTool: "Grep",
      final: null,
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "fetch", status: "completed", turns: 3, durationMs: 500 },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_end", toolCallId: "call-1", status: "completed", completedSteps: 2, totalSteps: 2, durationMs: 1200 },
    });
    block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      workflow: {
        workflow: "release-flow",
        totalSteps: 2,
        final: { status: "completed", completedSteps: 2, durationMs: 1200 },
        steps: [
          { stepId: "fetch", final: { status: "completed", durationMs: 500 } },
          { stepId: "build", final: { status: "completed", durationMs: 700 } },
        ],
      },
    });
  });

  // ── a failed step's own reason, and its "never launched" flag ──
  it("workflow_step_end carrying a failure/unlaunched record fills BOTH onto the matching step's final; a step_end with neither carries neither key", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 2,
        steps: [
          { id: "probe", agentType: "no-such-type-193" },
          { id: "after", agentType: "explore", dependsOn: ["probe"] },
        ],
      },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_step_end",
        toolCallId: "call-1",
        stepId: "probe",
        status: "error",
        turns: 0,
        durationMs: 0,
        failure: { kind: "error", text: 'Unknown agentType "no-such-type-193" (available: explore).', truncated: false },
        unlaunched: true,
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "after", status: "skipped", turns: 0, durationMs: 0 },
    });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      workflow: {
        steps: [
          {
            stepId: "probe",
            final: {
              status: "error",
              durationMs: 0,
              failure: { kind: "error", text: 'Unknown agentType "no-such-type-193" (available: explore).', truncated: false },
              unlaunched: true,
            },
          },
          { stepId: "after", final: { status: "skipped", durationMs: 0 } },
        ],
      },
    });
    const steps = (block as { workflow: { steps: { stepId: string; final: Record<string, unknown> | null }[] } }).workflow
      .steps;
    // A step_end with neither field must carry neither key at all — not `failure: undefined`.
    const after = steps.find((s) => s.stepId === "after");
    expect(after?.final && "failure" in after.final).toBe(false);
    expect(after?.final && "unlaunched" in after.final).toBe(false);
  });

  // ── slice S1: the run-wide activity lane ──
  it("workflow_step_activity appends stamped rows to ONE run-wide lane, interleaving concurrent steps in arrival order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 2,
        steps: [
          { id: "fetch", agentType: "explore" },
          { id: "build", agentType: "explore" },
        ],
      },
    });
    for (const stepId of ["fetch", "build"]) {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: { type: "workflow_step_start", toolCallId: "call-1", stepId, agentType: "explore" },
      });
    }

    // Interleaved on purpose: two steps of a DAG run at once, and the lane
    // must preserve the chronology BETWEEN them, not group by step.
    for (const [stepId, toolName, summary] of [
      ["fetch", "Bash", "git fetch"],
      ["build", "Read", "src/index.ts"],
      ["fetch", "Grep", "TODO"],
    ] as const) {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: { type: "workflow_step_activity", toolCallId: "call-1", stepId, toolName, summary },
      });
    }

    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: {
        activity: [
          { stepId: "fetch", toolName: "Bash", summary: "git fetch" },
          { stepId: "build", toolName: "Read", summary: "src/index.ts" },
          { stepId: "fetch", toolName: "Grep", summary: "TODO" },
        ],
        activityDropped: 0,
      },
    });
  });

  it("rings the workflow lane at WORKFLOW_ACTIVITY_RING: the oldest row drops and activityDropped counts it honestly", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "s1", agentType: "explore" }],
      },
    });

    for (let i = 0; i < WORKFLOW_ACTIVITY_RING + 5; i += 1) {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: { type: "workflow_step_activity", toolCallId: "call-1", stepId: "s1", toolName: "Bash", summary: `cmd ${i}` },
      });
    }

    const block = findByToolCallId(store, "call-1");
    const workflow = (block as { workflow: { activity: unknown[]; activityDropped: number } }).workflow;
    expect(workflow.activity).toHaveLength(WORKFLOW_ACTIVITY_RING);
    expect(workflow.activityDropped).toBe(5);
    expect(workflow.activity[0]).toEqual({ stepId: "s1", toolName: "Bash", summary: "cmd 5" });
  });

  it("appends a row whose stepId has no step_start yet — a reordering on the wire must not swallow real activity", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "known", agentType: "explore" }],
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_activity", toolCallId: "call-1", stepId: "unseen", toolName: "Read", summary: "a.ts" },
    });

    // "unseen" is outside the graph workflow_start prefilled entirely — the
    // activity lane appends it regardless (it never validates stepId), while
    // the prefilled "known" step is untouched by an activity row for someone
    // else's id.
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: {
        steps: [{ stepId: "known", started: false }],
        activity: [{ stepId: "unseen", toolName: "Read", summary: "a.ts" }],
      },
    });
  });

  it("workflow_step_progress REPLACES a step's usage rather than accumulating it (slice S2)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "fetch", agentType: "explore" }],
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "fetch", agentType: "explore" },
    });
    // A freshly started step has no numbers to show yet — null, not a zeroed
    // TokenUsage, so the card can distinguish "nothing reported" from "zero".
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: { steps: [{ stepId: "fetch", usage: null }] },
    });

    // The wire value is CUMULATIVE per step. Two events carrying overlapping
    // totals must leave the LAST one standing: summing them here would double
    // every number the child already counted once.
    for (const usage of [
      { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, totalTokens: 110 },
      { inputTokens: 300, cachedInputTokens: 100, outputTokens: 30, totalTokens: 330 },
    ]) {
      store.getState().applyHostMessage({
        type: "agent_event",
        turnId,
        event: {
          type: "workflow_step_progress",
          toolCallId: "call-1",
          stepId: "fetch",
          turns: 2,
          toolCalls: 3,
          lastTool: "Grep",
          usage,
        },
      });
    }
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: {
        steps: [{ stepId: "fetch", usage: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 30, totalTokens: 330 } }],
      },
    });

    // An event that omits usage leaves the last known number standing rather
    // than erasing it — silence is not a report of zero.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "fetch", turns: 3, toolCalls: 4, lastTool: "Read" },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: { steps: [{ stepId: "fetch", turns: 3, usage: { inputTokens: 300 } }] },
    });

    // step_end carries the step's FINAL number and replaces once more.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_step_end",
        toolCallId: "call-1",
        stepId: "fetch",
        status: "completed",
        turns: 4,
        durationMs: 500,
        usage: { inputTokens: 500, cachedInputTokens: 150, outputTokens: 50, totalTokens: 550 },
      },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: {
        steps: [{ stepId: "fetch", usage: { inputTokens: 500, cachedInputTokens: 150, outputTokens: 50, totalTokens: 550 } }],
      },
    });
  });

  it("drops a workflow_step_activity for a foreign toolCallId, for an unseeded workflow, and for a run already settled", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    // (a) no workflow_start yet — nothing to append into, nothing invented.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_activity", toolCallId: "call-1", stepId: "s1", toolName: "Read", summary: "early" },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({ workflow: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "s1", agentType: "explore" }],
      },
    });
    // (b) foreign toolCallId.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_activity", toolCallId: "foreign-call", stepId: "s1", toolName: "Read", summary: "foreign" },
    });
    // (c) settled run: a late/replayed row never reopens a finished lane.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_end", toolCallId: "call-1", status: "completed", completedSteps: 1, totalSteps: 1, durationMs: 10 },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_activity", toolCallId: "call-1", stepId: "s1", toolName: "Read", summary: "late" },
    });

    expect(findByToolCallId(store, "call-1")).toMatchObject({ workflow: { activity: [], activityDropped: 0 } });
  });

  it("ignores workflow_start/step_start/step_progress/step_end/end events carrying a foreign toolCallId (no matching tool_call block in the transcript)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    const before = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "foreign-call",
        workflow: "other",
        totalSteps: 1,
        steps: [{ id: "s1", agentType: "explore" }],
      },
    });
    expect(store.getState().transcript).toEqual(before);

    // Seed call-1 for real, then send the rest of the lifecycle for the foreign id — call-1 must stay untouched.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "s1", agentType: "explore" }],
      },
    });
    const seeded = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "foreign-call", stepId: "s1", agentType: "explore" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "foreign-call", stepId: "s1", turns: 9, toolCalls: 9, lastTool: "Bash" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "foreign-call", stepId: "s1", status: "error", turns: 9, durationMs: 1 },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_end", toolCallId: "foreign-call", status: "failed", completedSteps: 0, totalSteps: 1, durationMs: 1 },
    });
    expect(store.getState().transcript).toEqual(seeded);
  });

  it("workflow_step_start/step_progress/step_end/end for a toolCallId with no prior workflow_start is a no-op (defensive — matches patchSubagentProgress's posture)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    const before = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "s1", agentType: "explore" },
    });
    expect(store.getState().transcript).toEqual(before);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_end", toolCallId: "call-1", status: "completed", completedSteps: 0, totalSteps: 0, durationMs: 1 },
    });
    expect(store.getState().transcript).toEqual(before);
  });

  // slice S3: workflow_start now prefills the graph, so "no prior
  // workflow_step_start" is no longer one case — it splits into a genuinely
  // FOREIGN stepId (outside the graph entirely, still a no-op) and a KNOWN
  // stepId that simply hasn't started yet (now a real patch, since the entry
  // already exists to patch).
  it("workflow_step_progress/step_end for a stepId OUTSIDE the seeded graph is a no-op", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "known-step", agentType: "explore" }],
      },
    });

    const seeded = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "ghost-step", turns: 1, toolCalls: 1, lastTool: "Bash" },
    });
    expect(store.getState().transcript).toEqual(seeded);

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "ghost-step", status: "completed", turns: 1, durationMs: 10 },
    });
    expect(store.getState().transcript).toEqual(seeded);
  });

  it("workflow_step_progress/step_end for a KNOWN-but-not-yet-started stepId APPLIES (patches the prefilled entry)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "known-step", agentType: "explore" }],
      },
    });

    // No workflow_step_start was ever sent for "known-step" — production
    // ordering never does this (step_start always precedes step_progress for
    // the SAME step), but the reordering tolerance documented on
    // patchWorkflowStepActivity applies here too: a re-ordered wire must not
    // lose real data just because it arrived "early".
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "known-step", turns: 1, toolCalls: 1, lastTool: "Bash" },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: { steps: [{ stepId: "known-step", started: false, turns: 1, toolCalls: 1, lastTool: "Bash" }] },
    });

    // The never-started step can still receive a terminal — the fail-fast
    // "skipped" synthetic step_end (slice S3, engine.ts) is exactly
    // this shape: a step_end for a stepId that never got its own step_start.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "known-step", status: "skipped", turns: 0, durationMs: 0 },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: {
        steps: [{ stepId: "known-step", started: false, running: false, final: { status: "skipped", durationMs: 0 } }],
      },
    });
  });

  it("workflow_step_start for a stepId OUTSIDE the seeded graph is a no-op (mirrors the step_progress/step_end guard)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "known-step", agentType: "explore" }],
      },
    });
    const seeded = store.getState().transcript;

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "ghost-step", agentType: "explore" },
    });
    expect(store.getState().transcript).toEqual(seeded);
  });

  it("workflow_start with an EMPTY step list seeds an empty steps array without throwing", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_start", toolCallId: "call-1", workflow: "release-flow", totalSteps: 0, steps: [] },
    });
    expect(findByToolCallId(store, "call-1")).toMatchObject({
      workflow: { workflow: "release-flow", totalSteps: 0, steps: [], final: null },
    });
  });

  // A duplicate/late workflow_step_running arriving AFTER the step's own
  // terminal step_end cannot happen in production (the runner emits the
  // child's own "start" progress exactly once per tier — verified live), so
  // this is NOT a production guard to add; it pins that the RENDER-side read
  // (workflowStepKind) is safe regardless, matching its own "terminal always
  // wins" pure-function pin in ToolCallCard.test.ts, but exercised through
  // the real store reducer this time.
  it("a workflow_step_running that arrives AFTER the step's step_end does not un-settle it for rendering", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "fetch", agentType: "explore" }],
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "fetch", agentType: "explore" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_running", toolCallId: "call-1", stepId: "fetch" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_end", toolCallId: "call-1", stepId: "fetch", status: "completed", turns: 1, durationMs: 500 },
    });

    // Late/redundant signal after settle.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_running", toolCallId: "call-1", stepId: "fetch" },
    });

    const block = findByToolCallId(store, "call-1") as {
      workflow: { steps: Parameters<typeof workflowStepKind>[0][] };
    };
    const fetchStep = block.workflow.steps.find((s) => s.stepId === "fetch");
    expect(fetchStep).toMatchObject({ final: { status: "completed", durationMs: 500 } });
    if (!fetchStep) throw new Error("fetch step missing");
    expect(workflowStepKind(fetchStep)).toBe("completed");
  });
});

describe("desktop store — persisted workflow card (slice S5)", () => {
  function beginWorkflowToolCall(store: ReturnType<typeof createDesktopStore>, turnId: string, toolCallId: string): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_call",
        toolCall: { id: toolCallId, name: "Workflow", input: { name: "release-flow" } },
      },
    });
  }

  const findByToolCallId = (store: ReturnType<typeof createDesktopStore>, id: string) =>
    store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === id);

  function requireWorkflow(block: TranscriptBlock | undefined): WorkflowSubStatus {
    if (block?.kind !== "tool_call" || !block.workflow) {
      throw new Error("expected a seeded/hydrated workflow block");
    }
    return block.workflow;
  }

  /** A valid persisted v1 snapshot (workflow-card.ts's own decode contract), same shape core's finalizeWorkflowCard writer produces. Callers override via a shallow spread to keep each test's fixture independent. */
  function workflowPresentation(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      kind: "workflow" as const,
      version: 1 as const,
      workflow: "release-flow",
      totalSteps: 2,
      steps: [
        { id: "fetch", agentType: "explore", result: { status: "completed" as const, turns: 2, durationMs: 500 } },
        {
          id: "build",
          agentType: "general-purpose",
          dependsOn: ["fetch"],
          result: { status: "completed" as const, turns: 1, durationMs: 700 },
        },
      ],
      activity: {
        entries: [
          { stepId: "fetch", toolName: "Read", summary: "src/index.ts" },
          { stepId: "build", toolName: "Bash", summary: "npm test" },
        ],
        dropped: 1,
      },
      final: { status: "completed" as const, durationMs: 1200 },
      ...overrides,
    };
  }

  it("1. hydrates a FULL WorkflowSubStatus (name/totalSteps/steps/final) from a valid v1 presentation on the paired Workflow tool_result", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Workflow", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [
            { type: "tool_result", toolCallId: "call-1", toolName: "Workflow", text: "done", status: "success", presentation: { workflow: workflowPresentation() } },
          ],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      status: "success",
      workflow: {
        workflow: "release-flow",
        totalSteps: 2,
        steps: [
          { stepId: "fetch", agentType: "explore", final: { status: "completed", durationMs: 500 } },
          { stepId: "build", agentType: "general-purpose", dependsOn: ["fetch"], final: { status: "completed", durationMs: 700 } },
        ],
        final: { status: "completed", completedSteps: 2, durationMs: 1200 },
      },
    });
    const workflow = requireWorkflow(block);
    expect(workflow.final).not.toBeNull();
  });

  it("1b. hydrates a failed step's failure/unlaunched record from a valid v1 presentation (DoD #2: survives a restart)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const presentation = workflowPresentation({
      totalSteps: 1,
      steps: [
        {
          id: "probe",
          agentType: "no-such-type-193",
          result: {
            status: "error" as const,
            turns: 0,
            durationMs: 0,
            failure: {
              kind: "error" as const,
              text: 'Unknown agentType "no-such-type-193" (available: explore).',
              truncated: false,
            },
            unlaunched: true as const,
          },
        },
      ],
      final: { status: "failed" as const, durationMs: 5 },
    });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Workflow", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [
            { type: "tool_result", toolCallId: "call-1", toolName: "Workflow", text: "failed", status: "success", presentation: { workflow: presentation } },
          ],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({
      workflow: {
        steps: [
          {
            stepId: "probe",
            final: {
              status: "error",
              failure: { kind: "error", text: 'Unknown agentType "no-such-type-193" (available: explore).', truncated: false },
              unlaunched: true,
            },
          },
        ],
      },
    });
  });

  it("2. a legacy tool_result with no presentation field hydrates workflow:null, byte-identical to pre-S5 behavior", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Workflow", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Workflow", text: "done", status: "success" }] },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ status: "success", modelText: "done", workflow: null });
  });

  it("3. a structurally malformed presentation.workflow (wrong version, steps not an array) hydrates workflow:null without failing hydration of the rest of the session", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      { id: "u1", createdAt: 1, message: { role: "user", content: "hi" } },
      {
        id: "a1",
        createdAt: 2,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Workflow", input: {} }] },
      },
      {
        id: "a2",
        createdAt: 3,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-1",
              toolName: "Workflow",
              text: "done",
              status: "success",
              // Deliberately not shaped like ToolResultPresentation (wrong
              // version, `steps` not an array) — typed past the compiler the
              // same way the persisted-subagent-card suite's own garbage
              // fixture is.
              presentation: { workflow: { kind: "workflow", version: 2, steps: "nope" } } as unknown as { workflow: WorkflowCardSnapshotV1 },
            },
          ],
        },
      },
      { id: "u2", createdAt: 4, message: { role: "user", content: "next" } },
    ];

    expect(() =>
      store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false }),
    ).not.toThrow();

    expect(store.getState().transcript.map((b) => b.kind)).toEqual(["user_text", "tool_call", "user_text"]);
    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ status: "success", workflow: null });
  });

  it("4. a live settle: a tool_result agent_event carrying a valid presentation.workflow fills the matching tool_call's workflow", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    expect(findByToolCallId(store, "call-1")).toMatchObject({ workflow: null });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: {
          toolCallId: "call-1",
          toolName: "Workflow",
          status: "success",
          modelText: "done",
          durationMs: 1,
          result: { ok: true, presentation: { workflow: workflowPresentation() } },
        },
      },
    });

    const workflow = requireWorkflow(findByToolCallId(store, "call-1"));
    expect(workflow).toMatchObject({
      workflow: "release-flow",
      totalSteps: 2,
      final: { status: "completed", completedSteps: 2, durationMs: 1200 },
    });
  });

  it("4b. a live settle carrying a failed step's failure/unlaunched record fills them onto the matching step", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    const presentation = workflowPresentation({
      totalSteps: 1,
      steps: [
        {
          id: "probe",
          agentType: "no-such-type-193",
          result: {
            status: "error" as const,
            turns: 0,
            durationMs: 0,
            failure: {
              kind: "error" as const,
              text: 'Unknown agentType "no-such-type-193" (available: explore).',
              truncated: false,
            },
            unlaunched: true as const,
          },
        },
      ],
      final: { status: "failed" as const, durationMs: 5 },
    });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: {
          toolCallId: "call-1",
          toolName: "Workflow",
          status: "success",
          modelText: "failed",
          durationMs: 5,
          result: { ok: true, presentation: { workflow: presentation } },
        },
      },
    });

    const workflow = requireWorkflow(findByToolCallId(store, "call-1"));
    expect(workflow.steps).toMatchObject([
      {
        stepId: "probe",
        final: {
          status: "error",
          failure: { kind: "error", text: 'Unknown agentType "no-such-type-193" (available: explore).', truncated: false },
          unlaunched: true,
        },
      },
    ]);
  });

  it("5. a live settle with a missing/malformed presentation.workflow does NOT wipe the already-accumulated live workflow sub-status (the case a wholesale-replace-on-null bug would silently break)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const turnId = "turn-1";
    beginWorkflowToolCall(store, turnId, "call-1");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "workflow_start",
        toolCallId: "call-1",
        workflow: "release-flow",
        totalSteps: 1,
        steps: [{ id: "fetch", agentType: "explore" }],
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_start", toolCallId: "call-1", stepId: "fetch", agentType: "explore" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_running", toolCallId: "call-1", stepId: "fetch" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: { type: "workflow_step_progress", toolCallId: "call-1", stepId: "fetch", turns: 2, toolCalls: 3, lastTool: "Grep" },
    });

    const beforeSettle = requireWorkflow(findByToolCallId(store, "call-1"));
    expect(beforeSettle.final).toBeNull();

    // A missing presentation (e.g. a legacy/foreign result shape) reaches this
    // already-live card — same guard as the subagent side's "malformed
    // presentation leaves the live sub-status untouched" rule.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: { toolCallId: "call-1", toolName: "Workflow", status: "error", modelText: "boom", durationMs: 1, result: { ok: false } },
      },
    });

    const afterMissing = requireWorkflow(findByToolCallId(store, "call-1"));
    expect(afterMissing).toEqual(beforeSettle);

    // A structurally malformed presentation.workflow is equally inert.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId,
      event: {
        type: "tool_result",
        outcome: {
          toolCallId: "call-1",
          toolName: "Workflow",
          status: "error",
          modelText: "boom",
          durationMs: 1,
          result: { ok: false, presentation: { workflow: { kind: "workflow", version: 2 } } as unknown as { workflow: WorkflowCardSnapshotV1 } },
        },
      },
    });

    const afterMalformed = requireWorkflow(findByToolCallId(store, "call-1"));
    expect(afterMalformed).toEqual(beforeSettle);
  });

  it("6. a workflow presentation planted on a non-Workflow tool result is ignored (decode rejects on toolName mismatch)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } }] },
      },
      {
        id: "a2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Bash", text: "a.ts", status: "success", presentation: { workflow: workflowPresentation() } }],
        },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    const block = findByToolCallId(store, "call-1");
    expect(block).toMatchObject({ toolName: "Bash", status: "success", modelText: "a.ts", workflow: null });
  });
});

describe("desktop store — session_history hydration (task 2.1.5, design §3.3)", () => {
  /** A realistic resumed-session fixture: plain user turn, compact_summary user turn, and an assistant turn with a text part + a paired tool_call/tool_result. */
  const fixtureItems: WireHistoryItem[] = [
    { id: "h1", createdAt: 1, message: { role: "user", content: "hello" } },
    {
      id: "h2",
      createdAt: 2,
      kind: "compact_summary",
      message: { role: "user", content: "[compact summary] earlier conversation" },
    },
    {
      id: "h3",
      createdAt: 3,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } },
        ],
      },
    },
    {
      id: "h4",
      createdAt: 4,
      message: {
        role: "tool",
        content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Bash", text: "a.ts\nb.ts", status: "success" }],
      },
    },
  ];

  it("shows a restored terminal error as an error row", () => {
    const error = { name: "ProviderError", code: "network", message: "Network error" };
    expect(projectHistoryToBlocks([{ id: "e1", createdAt: 20, kind: "turn_error", error, message: { role: "assistant", content: [] } }])).toEqual([{ kind: "error", id: "e1:0", error }]);
  });

  it("does not restore a condensed user marker as a user message", () => {
    expect(projectHistoryToBlocks([{ id: "redacted", createdAt: 1, kind: "compaction_redacted", message: { role: "user", content: "[User message condensed; see summary.]" } }])).toEqual([]);
  });

  it("hides condensed assistant text and redacted tool output while preserving the tool card", () => {
    const blocks = projectHistoryToBlocks([
      { id: "a", createdAt: 1, kind: "compaction_redacted", message: { role: "assistant", content: [{ type: "text", text: "[assistant reply condensed; see summary]" }, { type: "tool_call", toolCallId: "c", toolName: "Read", input: {} }] } },
      { id: "t", createdAt: 2, kind: "compaction_redacted", message: { role: "tool", content: [{ type: "tool_result", toolCallId: "c", toolName: "Read", text: "[stub]", status: "success" }] } },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "tool_call", status: "success", modelText: null });
    expect(JSON.stringify(blocks)).not.toContain("[stub]");
  });

  it("projectHistoryToBlocks maps user/compact_summary/assistant-text/tool_call+result, pairing status+modelText and skipping the tool-role item", () => {
    const blocks = projectHistoryToBlocks(fixtureItems);

    expect(blocks).toEqual([
      { kind: "user_text", id: "h1:0", text: "hello", at: expect.any(Number) },
      // GitHub #36: the compacted prefix's summary is NOT rendered in the
      // human's voice any more — it becomes a `restored` compaction row that
      // carries the same text and can be opened for the full/copyable view.
      {
        kind: "compaction",
        id: "h2:0",
        status: "done",
        summary: "[compact summary] earlier conversation",
        summaryItemId: "h2",
        restored: true,
        summaryOrigin: "history",
      },
      { kind: "assistant_text", id: "h3:0", text: "Let me check." },
      {
        kind: "tool_call",
        id: "h3:1",
        toolCallId: "call-1",
        toolName: "Bash",
        input: { command: "ls" },
        status: "success",
        modelText: "a.ts\nb.ts",
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
    ]);
  });

  it("projectHistoryToBlocks shows stored reasoning as a collapsed block in place, never as assistant text (GitHub #41)", () => {
    const source = { transport: "anthropic-messages", baseUrl: "http://z", model: "glm-5.3" };
    const blocks = projectHistoryToBlocks([
      {
        id: "r1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "plan", providerMetadata: { anthropic: { signature: "s" } }, source },
            { type: "text", text: "Answer." },
            { type: "reasoning", text: "", providerMetadata: { anthropic: { redactedData: "x" } }, source },
          ],
        },
      },
    ]);
    expect(blocks).toEqual([
      { kind: "reasoning", id: "r1:0", text: "plan", collapsed: true },
      { kind: "assistant_text", id: "r1:1", text: "Answer." },
    ]);
  });

  it("preserves restored user image attachments for transcript rendering", () => {
    const images = [{ mediaType: "image/png" as const, data: "UE5H" }];
    expect(projectHistoryToBlocks([{ id: "image", createdAt: 1, message: { role: "user", content: "Look:", images } }])).toEqual([
      { kind: "user_text", id: "image:0", text: "Look:", images, at: expect.any(Number) },
    ]);
  });

  it("projectHistoryToBlocks strips a system-reminder block from a reloaded tool result", () => {
    const items: WireHistoryItem[] = [
      {
        id: "t1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-r", toolName: "Bash", input: { command: "ls" } }],
        },
      },
      {
        id: "t2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-r",
              toolName: "Bash",
              text: "ok\n\n<system-reminder>\nx\n</system-reminder>",
              status: "success",
            },
          ],
        },
      },
    ];

    const blocks = projectHistoryToBlocks(items);
    const toolBlock = blocks.find((b) => b.kind === "tool_call");
    // stripReminderBlocks consumes exactly ONE leading newline with the block
    // (its documented contract), so core's "\n\n<system-reminder>" separator
    // leaves a single trailing newline — the reminder itself is gone.
    expect(toolBlock).toMatchObject({ toolCallId: "call-r", modelText: "ok\n" });
  });

  /** A valid persisted v1 snapshot (CUT-S1 §2.1) with an overridable `target` — mirrors the S1 W5 describe block's own `presentation()` helper, kept local here since that one is scoped to its own describe. */
  function subagentPresentation(target: { kind: "inline" } | { kind: "session"; childSessionId: string; parentSessionId: string; spawnToolCallId: string }) {
    return {
      kind: "subagent" as const,
      version: 1 as const,
      target,
      identity: { agentType: "explore", description: "survey the repo", model: null, engine: null },
      counters: { turns: 1, toolCalls: 1, lastTool: "Read" },
      activity: { entries: [], dropped: 0 },
      final: { status: "completed" as const, durationMs: 100 },
    };
  }

  it("projectHistoryToBlocks discriminates sessionChild PER CARD (CUT-S2 §10.8.1 b): a session-target Agent card gets sessionChild:true, a sibling inline-target Agent card in the SAME history has no such key — not a global flag", () => {
    const items: WireHistoryItem[] = [
      {
        id: "s1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-session", toolName: "Agent", input: {} }],
        },
      },
      {
        id: "s2",
        createdAt: 2,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-session",
              toolName: "Agent",
              text: "done",
              status: "success",
              presentation: {
                subagent: subagentPresentation({
                  kind: "session",
                  childSessionId: "child-1",
                  parentSessionId: "parent-1",
                  spawnToolCallId: "call-session",
                }),
              },
            },
          ],
        },
      },
      {
        id: "s3",
        createdAt: 3,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-inline", toolName: "Agent", input: {} }],
        },
      },
      {
        id: "s4",
        createdAt: 4,
        message: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call-inline",
              toolName: "Agent",
              text: "done",
              status: "success",
              presentation: { subagent: subagentPresentation({ kind: "inline" }) },
            },
          ],
        },
      },
    ];

    const blocks = projectHistoryToBlocks(items);
    const sessionCard = blocks.find((b) => b.kind === "tool_call" && b.toolCallId === "call-session");
    const inlineCard = blocks.find((b) => b.kind === "tool_call" && b.toolCallId === "call-inline");
    if (sessionCard?.kind !== "tool_call" || inlineCard?.kind !== "tool_call") {
      throw new Error("expected both Agent cards to hydrate as tool_call blocks");
    }
    expect(sessionCard.subagent?.sessionChild).toBe(true);
    expect(inlineCard.subagent && "sessionChild" in inlineCard.subagent).toBe(false);
  });

  it("pairs multiple tool_call parts of one assistant item against the run of tool-role items that follow it, by toolCallId", () => {
    const items: WireHistoryItem[] = [
      {
        id: "a1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [
            { type: "tool_call", toolCallId: "call-1", toolName: "Read", input: { file_path: "a.ts" } },
            { type: "tool_call", toolCallId: "call-2", toolName: "Read", input: { file_path: "b.ts" } },
          ],
        },
      },
      {
        id: "a2",
        createdAt: 2,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Read", text: "contents-a", status: "success" }] },
      },
      {
        id: "a3",
        createdAt: 3,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-2", toolName: "Read", text: "denied", status: "denied" }] },
      },
    ];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([
      {
        kind: "tool_call",
        id: "a1:0",
        toolCallId: "call-1",
        toolName: "Read",
        input: { file_path: "a.ts" },
        status: "success",
        modelText: "contents-a",
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
      {
        kind: "tool_call",
        id: "a1:1",
        toolCallId: "call-2",
        toolName: "Read",
        input: { file_path: "b.ts" },
        status: "denied",
        modelText: "denied",
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
    ]);
  });

  it("leaves a tool_call part unpaired (status proposed, modelText null) when no matching tool-result item follows (truncated/defective history)", () => {
    const items: WireHistoryItem[] = [
      {
        id: "b1",
        createdAt: 1,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } }],
        },
      },
    ];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([
      {
        kind: "tool_call",
        id: "b1:0",
        toolCallId: "call-1",
        toolName: "Bash",
        input: { command: "ls" },
        status: "proposed",
        modelText: null,
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
    ]);
  });

  it("applyHostMessage(session_history) hydrates the transcript in one shot, in item order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: false });

    expect(store.getState().transcript.map((b) => b.kind)).toEqual([
      "user_text",
      // GitHub #36: the compact_summary item hydrates as a compaction row, not
      // as a second bubble in the human's voice.
      "compaction",
      "assistant_text",
      "tool_call",
    ]);
    expect(store.getState().notice).toBeNull();
  });

  it("truncated:true raises a notice on the one-slot channel (tail-of-history warning)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: true });

    expect(store.getState().notice?.kind).toBe("session_history_truncated");
    expect(store.getState().notice?.text.toLowerCase()).toContain("tail of history");
  });

  it("a second identical session_history on the same store instance does not duplicate blocks (idempotent re-hydration, e.g. a respawn re-sending the same boot snapshot)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: false });
    const afterFirst = store.getState().transcript;
    expect(afterFirst).toHaveLength(4);

    // Same message, resent verbatim (respawn re-sending the identical boot snapshot).
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: false });
    expect(store.getState().transcript).toHaveLength(4);
    expect(store.getState().transcript).toEqual(afterFirst);
  });

  it("a follow-up session_history with additional items only appends the new blocks, leaving previously-hydrated ones untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      items: fixtureItems.slice(0, 2),
      truncated: false,
    });
    expect(store.getState().transcript).toHaveLength(2);

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: false });
    expect(store.getState().transcript.map((b) => b.id)).toEqual(["h1:0", "h2:0", "h3:0", "h3:1"]);
  });

  it("a page reload (fresh store instance) hydrates cleanly with no special-casing needed — the empty transcript means nothing to dedupe against", () => {
    const { scheduler } = createManualScheduler();
    const freshStore = createDesktopStore(scheduler);
    expect(freshStore.getState().transcript).toHaveLength(0);

    freshStore.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    freshStore.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: fixtureItems, truncated: false });

    expect(freshStore.getState().transcript).toHaveLength(4);
  });

  it("projectHistoryToBlocks strips a system-reminder tail from a resumed user message (design slice-P7.9-cut.md)", () => {
    const items: WireHistoryItem[] = [
      {
        id: "r1",
        createdAt: 1,
        message: { role: "user", content: "please fix the bug\n<system-reminder>Background task update: done</system-reminder>" },
      },
    ];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([{ kind: "user_text", id: "r1:0", text: "please fix the bug", at: expect.any(Number) }]);
  });

  it("projectHistoryToBlocks emits zero blocks for a wholly-reminder user item, without disturbing neighbor id numbering", () => {
    const items: WireHistoryItem[] = [
      { id: "r1", createdAt: 1, message: { role: "user", content: "<system-reminder>Background task update: done</system-reminder>" } },
      { id: "r2", createdAt: 2, message: { role: "user", content: "hello" } },
    ];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([{ kind: "user_text", id: "r2:0", text: "hello", at: expect.any(Number) }]);
  });

  it("projectHistoryToBlocks leaves a reminder-free user message byte-identical (lock)", () => {
    const text = "just a normal message, nothing to strip.\nmultiline too.";
    const items: WireHistoryItem[] = [{ id: "r1", createdAt: 1, message: { role: "user", content: text } }];

    const blocks = projectHistoryToBlocks(items);
    expect(blocks).toEqual([{ kind: "user_text", id: "r1:0", text, at: expect.any(Number) }]);
  });

  it("applyHostMessage(session_history) hydrates a reminder-carrying resumed user item with the block stripped from the transcript", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    const items: WireHistoryItem[] = [
      {
        id: "r1",
        createdAt: 1,
        message: { role: "user", content: "please fix the bug\n<hook-context>some hook payload</hook-context>" },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: false });

    expect(store.getState().transcript).toEqual([{ kind: "user_text", id: "r1:0", text: "please fix the bug", at: expect.any(Number) }]);
  });
});

describe("desktop store — mcp_status (task 3.2.4, design slice-3.2-cut.md §3.5/§6)", () => {
  const SERVERS: McpServerStatus[] = [
    { name: "fixture", transport: "stdio", state: "connected", toolCount: 3, toolsTruncated: false },
    { name: "broken", transport: "http", state: "failed", toolCount: 0, toolsTruncated: false, error: "connect timed out" },
  ];

  it("mcp_status replaces the mcpServers slice with the host's snapshot verbatim", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().mcpServers).toEqual([]);

    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });
    expect(store.getState().mcpServers).toEqual(SERVERS);
  });

  it("a later mcp_status snapshot REPLACES (does not merge with) the previous one", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });

    const nextSnapshot: McpServerStatus[] = [
      { name: "fixture", transport: "stdio", state: "closed", toolCount: 3, toolsTruncated: false },
    ];
    store.getState().applyHostMessage({ type: "mcp_status", servers: nextSnapshot });
    expect(store.getState().mcpServers).toEqual(nextSnapshot);
  });

  it("regression: an unrelated message (turn_rejected) leaves mcpServers untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "busy" });
    expect(store.getState().mcpServers).toEqual(SERVERS);
  });

  it("regression: mcp_status leaves every other existing slice (transcript/turn/notice) untouched", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().appendUserText("req-1", "hi");
    const before = store.getState();

    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });

    expect(store.getState().transcript).toEqual(before.transcript);
    expect(store.getState().turn).toEqual(before.turn);
    expect(store.getState().notice).toEqual(before.notice);
  });

  it("a respawned host's host_ready resets mcpServers back to [] (design F2: respawn = a new, not-yet-reported process)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });
    expect(store.getState().mcpServers).toEqual(SERVERS);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().mcpServers).toEqual([]);
  });

  it("an unknown/future wire variant is still a no-op and does not disturb mcpServers (exhaustiveness default preserved)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "mcp_status", servers: SERVERS });

    const futureMessage = { type: "some_future_message", foo: "bar" } as unknown as HostToUiMessage;
    expect(() => store.getState().applyHostMessage(futureMessage)).not.toThrow();
    expect(store.getState().mcpServers).toEqual(SERVERS);
  });
});

describe("desktop store — lsp_status (renderer panels sub-slice A)", () => {
  const SERVERS: LspServerStatus[] = [
    { name: "typescript", state: "ready", pid: 1234, extensions: [".ts", ".tsx"], stderrTail: "" },
    { name: "python", state: "crashed", extensions: [".py"], stderrTail: "traceback" },
  ];

  it("lsp_status replaces the lspServers slice with the host's snapshot verbatim", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().lspServers).toEqual([]);

    store.getState().applyHostMessage({ type: "lsp_status", servers: SERVERS });
    expect(store.getState().lspServers).toEqual(SERVERS);
  });

  it("a later lsp_status snapshot replaces rather than merges", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "lsp_status", servers: SERVERS });

    const nextSnapshot: LspServerStatus[] = [{ name: "typescript", state: "disposed", extensions: [".ts"], stderrTail: "" }];
    store.getState().applyHostMessage({ type: "lsp_status", servers: nextSnapshot });
    expect(store.getState().lspServers).toEqual(nextSnapshot);
  });

  it("host_ready resets lspServers back to [] for a respawned host", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "lsp_status", servers: SERVERS });
    expect(store.getState().lspServers).toEqual(SERVERS);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().lspServers).toEqual([]);
  });
});

describe("desktop store — env_status (slice P7.8, design slice-P7.8-cut.md §3.4)", () => {
  const STATUS: WireEnvStatus = {
    telemetry: { filePath: "/ws/.anycode/telemetry/s1.jsonl", written: 4, dropped: 0 },
    repoMap: { fileCount: 12, includedCount: 10, truncated: false, maxTokens: 2000 },
  };

  it("env_status replaces the envStatus slice with the host's snapshot verbatim", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().envStatus).toBeNull();

    store.getState().applyHostMessage({ type: "env_status", status: STATUS });
    expect(store.getState().envStatus).toEqual(STATUS);
  });

  it("a later env_status snapshot replaces rather than merges (teardown re-push refreshes counters)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "env_status", status: STATUS });

    const nextSnapshot: WireEnvStatus = {
      telemetry: { filePath: STATUS.telemetry!.filePath, written: 9, dropped: 1, lastWriteError: "disk full" },
      repoMap: null,
    };
    store.getState().applyHostMessage({ type: "env_status", status: nextSnapshot });
    expect(store.getState().envStatus).toEqual(nextSnapshot);
  });

  it("host_ready resets envStatus back to null for a respawned host", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "env_status", status: STATUS });
    expect(store.getState().envStatus).toEqual(STATUS);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().envStatus).toBeNull();
  });
});

describe("desktop store — hooks_list (renderer panels sub-slice B)", () => {
  const HOOKS: CommandHookDeclaration[] = [
    { event: "PreToolUse", matcher: "Write|Edit", command: "./guard.sh", timeoutMs: 2500 },
    { event: "Stop", command: "./cleanup.sh" },
  ];

  it("hooks_list replaces the hookDeclarations slice with the host's static snapshot", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().hookDeclarations).toEqual([]);
    expect(store.getState().hookConfigError).toBeNull();

    store.getState().applyHostMessage({ type: "hooks_list", hooks: HOOKS });
    expect(store.getState().hookDeclarations).toEqual(HOOKS);
    expect(store.getState().hookConfigError).toBeNull();
  });

  it("workspace_trust_required holds the folder's pending question; decided (null) on a fresh tab", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().workspaceTrust).toBeNull();

    store.getState().applyHostMessage({
      type: "workspace_trust_required",
      state: "unknown",
      workspace: "/proj",
      items: [{ kind: "mcp", name: "lint", commandLine: "node lint.js", source: "/proj/.anycode/config.json", envKeys: ["TOKEN"] }],
    });
    expect(store.getState().workspaceTrust).toEqual({
      state: "unknown",
      workspace: "/proj",
      items: [{ kind: "mcp", name: "lint", commandLine: "node lint.js", source: "/proj/.anycode/config.json", envKeys: ["TOKEN"] }],
    });
  });

  it("stores and clears hook config errors based on later full snapshots", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "hooks_list", hooks: [], configError: "bad config" });
    expect(store.getState().hookConfigError).toBe("bad config");

    store.getState().applyHostMessage({ type: "hooks_list", hooks: HOOKS });
    expect(store.getState().hookDeclarations).toEqual(HOOKS);
    expect(store.getState().hookConfigError).toBeNull();
  });

  it("host_ready resets hook state for a respawned host", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "hooks_list", hooks: HOOKS, configError: "bad config" });

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().hookDeclarations).toEqual([]);
    expect(store.getState().hookConfigError).toBeNull();
  });
});

describe("desktop store — task_list/task_output (renderer panels sub-slice D)", () => {
  const TASK: BackgroundTaskSnapshot = {
    taskId: "task-1",
    command: "pnpm test",
    status: "running",
    exitCode: null,
    startedAt: 1,
    outputBytes: 6,
    outputTruncated: false,
  };

  it("task_list replaces backgroundTasks wholesale", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "task_list", tasks: [TASK] });
    expect(store.getState().backgroundTasks).toEqual([TASK]);

    const next = { ...TASK, taskId: "task-2", command: "sleep 10" };
    store.getState().applyHostMessage({ type: "task_list", tasks: [next] });
    expect(store.getState().backgroundTasks).toEqual([next]);
  });

  it("task_output appends new chunks and patches the task snapshot", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "task_list", tasks: [TASK] });

    store.getState().applyHostMessage({ type: "task_output", taskId: "task-1", snapshot: TASK, newOutput: "hello\n" });
    store.getState().applyHostMessage({
      type: "task_output",
      taskId: "task-1",
      snapshot: { ...TASK, outputBytes: 12 },
      newOutput: "world\n",
    });

    expect(store.getState().backgroundTaskOutput["task-1"]).toBe("hello\nworld\n");
    expect(store.getState().backgroundTasks[0]?.outputBytes).toBe(12);
  });

  it("host_ready resets task state for a respawned host", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "task_list", tasks: [TASK] });
    store.getState().applyHostMessage({ type: "task_output", taskId: "task-1", snapshot: TASK, newOutput: "hello\n" });

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().backgroundTasks).toEqual([]);
    expect(store.getState().backgroundTaskOutput).toEqual({});
  });

  it("a task that finished between turns changes status in the projection (discriminating test)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "task_list", tasks: [TASK] });
    expect(store.getState().backgroundTasks[0]?.status).toBe("running");

    store.getState().applyHostMessage({
      type: "task_output",
      taskId: "task-1",
      snapshot: { ...TASK, status: "completed", exitCode: 0, endedAt: 2_000 },
      newOutput: "done\n",
    });

    expect(store.getState().backgroundTasks[0]?.status).toBe("completed");
    expect(store.getState().backgroundTasks[0]?.exitCode).toBe(0);
    expect(store.getState().backgroundTaskOutput["task-1"]?.endsWith("done\n")).toBe(true);
  });

  it("task_output for an unknown task with snapshot:null changes nothing", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "task_list", tasks: [TASK] });

    store.getState().applyHostMessage({ type: "task_output", taskId: "ghost", snapshot: null, newOutput: "noise\n" });

    expect(store.getState().backgroundTasks).toEqual([TASK]);
    expect(store.getState().backgroundTaskOutput).toEqual({});
  });
});

// ─────────────────────────────────────────────────────────────────────────
// GUI-git slice (design slice-5.8-cut.md §2.5 + adversarial §6#6). Node-env,
// no DOM: exported pure helper + reducer/actions over HostToUiMessage.
// ─────────────────────────────────────────────────────────────────────────

const WIRE_STATUS: WireGitStatus = {
  head: { branch: "main", detached: false, sha: "abc1234", ahead: 0, behind: 0 },
  staged: [],
  unstaged: [],
  untracked: [],
  dirtyCount: 0,
  filesTruncated: false,
};

const BRANCHES: GitBranchInfo[] = [{ name: "main", current: true, sha: "abc1234" }];
const COMMITS: GitCommitInfo[] = [{ sha: "abc1234", authorName: "A", authorDate: 0, subject: "init" }];

function newGitStore() {
  const { scheduler } = createManualScheduler();
  return createDesktopStore(scheduler);
}

describe("git slice — buildConfirmedGitCommand (the SOLE destructive-command constructor, ruling R2 / §6#6)", () => {
  it("returns null for a null confirm (dispatch without the dialog is structurally impossible)", () => {
    expect(buildConfirmedGitCommand(null)).toBeNull();
  });

  it("maps each destructive intent to its confirmed:true wire command", () => {
    expect(buildConfirmedGitCommand({ op: "discard", paths: ["a.ts", "b.ts"] })).toEqual({
      op: "discard",
      paths: ["a.ts", "b.ts"],
      confirmed: true,
    });
    expect(buildConfirmedGitCommand({ op: "stash_pop" })).toEqual({ op: "stash_pop", confirmed: true });
    expect(buildConfirmedGitCommand({ op: "reset", mode: "mixed" })).toEqual({ op: "reset", mode: "mixed", confirmed: true });
    expect(buildConfirmedGitCommand({ op: "reset", mode: "hard" })).toEqual({ op: "reset", mode: "hard", confirmed: true });
  });

  it("carries stash_push message/includeUntracked only when present (no undefined keys on the wire)", () => {
    expect(buildConfirmedGitCommand({ op: "stash_push" })).toEqual({ op: "stash_push", confirmed: true });
    const full = buildConfirmedGitCommand({ op: "stash_push", message: "wip", includeUntracked: true });
    expect(full).toEqual({ op: "stash_push", message: "wip", includeUntracked: true, confirmed: true });
    // The optional keys are absent (not present-but-undefined) when unset.
    expect(Object.keys(buildConfirmedGitCommand({ op: "stash_push" }) as object).sort()).toEqual(["confirmed", "op"]);
  });
});

describe("git slice — gitStageConfirm gate (ruling R10 / §6#6)", () => {
  it("stages a destructive intent while idle and clears it on demand", () => {
    const store = newGitStore();
    const intent: GitDestructiveIntent = { op: "reset", mode: "hard" };
    expect(store.getState().gitStageConfirm(intent)).toBe(true);
    expect(store.getState().git.confirm).toEqual(intent);

    store.getState().gitClearConfirm();
    expect(store.getState().git.confirm).toBeNull();
  });

  it("REFUSES (returns false, no state change) while a turn is running", () => {
    const store = newGitStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    expect(store.getState().turn.status).toBe("running");

    const staged = store.getState().gitStageConfirm({ op: "discard", paths: ["a.ts"] });
    expect(staged).toBe(false);
    expect(store.getState().git.confirm).toBeNull();
  });
});

describe("git slice — git_status / git_result reducer", () => {
  it("git_status stores the payload and flips statusKnown (null = git unavailable)", () => {
    const store = newGitStore();
    expect(store.getState().git.statusKnown).toBe(false);
    expect(store.getState().git.status).toBeNull();

    store.getState().applyHostMessage({ type: "git_status", status: WIRE_STATUS });
    expect(store.getState().git.statusKnown).toBe(true);
    expect(store.getState().git.status).toEqual(WIRE_STATUS);

    store.getState().applyHostMessage({ type: "git_status", status: null });
    expect(store.getState().git.statusKnown).toBe(true);
    expect(store.getState().git.status).toBeNull();
  });

  it("routes branches/log results to their slices and retires the pending entry", () => {
    const store = newGitStore();
    store.getState().gitRequestStarted("r-b", { kind: "branches", label: "branches" });
    store.getState().gitRequestStarted("r-l", { kind: "log", label: "log" });

    store.getState().applyHostMessage({ type: "git_result", requestId: "r-b", outcome: { ok: true, kind: "branches", branches: BRANCHES } });
    store.getState().applyHostMessage({ type: "git_result", requestId: "r-l", outcome: { ok: true, kind: "log", commits: COMMITS } });

    expect(store.getState().git.branches).toEqual(BRANCHES);
    expect(store.getState().git.log).toEqual(COMMITS);
    expect(store.getState().git.pending).toEqual({});
  });

  it("a git_result for an unknown requestId is warn+ignored without throwing (reset race, ruling R9)", () => {
    const store = newGitStore();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = store.getState().git;

    expect(() =>
      store.getState().applyHostMessage({ type: "git_result", requestId: "ghost", outcome: { ok: true, kind: "unit" } }),
    ).not.toThrow();
    expect(store.getState().git).toBe(before); // no state change at all
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a successful mutation (unit) clears a stale in-panel error; any {ok:false} sets it (ruling R11)", () => {
    const store = newGitStore();
    // A failing op records the in-panel error under its label.
    store.getState().gitRequestStarted("r-fail", { kind: "mutation", label: "discard" });
    store.getState().applyHostMessage({ type: "git_result", requestId: "r-fail", outcome: { ok: false, reason: "boom" } });
    expect(store.getState().git.lastError).toEqual({ label: "discard", reason: "boom" });

    // A later successful mutation clears it.
    store.getState().gitRequestStarted("r-ok", { kind: "mutation", label: "stage" });
    store.getState().applyHostMessage({ type: "git_result", requestId: "r-ok", outcome: { ok: true, kind: "unit" } });
    expect(store.getState().git.lastError).toBeNull();
  });

  it("a host exit retires read-only pending requests without setting lastError (only branches keeps its list error)", () => {
    const store = newGitStore();
    store.getState().gitRequestStarted("r-refresh", { kind: "refresh", label: "refresh" });
    store.getState().gitRequestStarted("r-branches", { kind: "branches", label: "branches" });
    store.getState().gitRequestStarted("r-log", { kind: "log", label: "history" });
    store.getState().gitRequestStarted("r-diff", { kind: "diff", diff: { path: "a.ts", target: "worktree" }, label: "diff" });

    store.getState().setHostExited(false, { code: "spawn_refused", message: "Host stopped unexpectedly" });

    expect(store.getState().git.pending).toEqual({});
    expect(store.getState().git.lastError).toBeNull();
    expect(store.getState().git.branchesError).toBe("Host stopped unexpectedly");
  });

  it("a host exit still fails a pending mutation into lastError and retires it (picker onResult path)", () => {
    const store = newGitStore();
    store.getState().gitRequestStarted("r-switch", { kind: "mutation", label: "switch branch" });

    store.getState().setHostExited();

    expect(store.getState().git.pending).toEqual({});
    expect(store.getState().git.lastError).toEqual({ label: "switch branch", reason: "Host process exited" });
  });

  it("applies a diff result that matches the current request and drops a stale/superseded one (§6#6)", () => {
    const store = newGitStore();
    // Requesting a diff stamps git.diff with the desired {path,target} (loading).
    store.getState().gitRequestStarted("r1", { kind: "diff", diff: { path: "a.ts", target: "worktree" }, label: "diff" });
    store.getState().gitRequestStarted("r2", { kind: "diff", diff: { path: "b.ts", target: "worktree" }, label: "diff" });
    expect(store.getState().git.diff).toEqual({ path: "b.ts", target: "worktree", text: "", truncated: false });

    // The slow result for the SUPERSEDED request (a.ts) no longer matches git.diff -> dropped.
    store.getState().applyHostMessage({
      type: "git_result",
      requestId: "r1",
      outcome: { ok: true, kind: "diff", diff: "DIFF-A", truncated: false },
    });
    expect(store.getState().git.diff).toEqual({ path: "b.ts", target: "worktree", text: "", truncated: false });
    expect(store.getState().git.pending.r1).toBeUndefined(); // still retired

    // The result for the current request (b.ts) lands, honest truncation flag preserved.
    store.getState().applyHostMessage({
      type: "git_result",
      requestId: "r2",
      outcome: { ok: true, kind: "diff", diff: "DIFF-B", truncated: true },
    });
    expect(store.getState().git.diff).toEqual({ path: "b.ts", target: "worktree", text: "DIFF-B", truncated: true });
    expect(store.getState().git.pending).toEqual({});
  });
});

describe("git slice — panel state + reset semantics (ruling R9)", () => {
  it("gitSetPanelOpen / gitSetView drive the panel independently of session state", () => {
    const store = newGitStore();
    expect(store.getState().git.panelOpen).toBe(false);
    expect(store.getState().git.view).toBe("changes");

    store.getState().gitSetPanelOpen(true);
    store.getState().gitSetView("history");
    expect(store.getState().git.panelOpen).toBe(true);
    expect(store.getState().git.view).toBe("history");
  });

  it("reset() clears the entire git slice back to initial (respawn re-pushes git_status)", () => {
    const store = newGitStore();
    store.getState().applyHostMessage({ type: "git_status", status: WIRE_STATUS });
    store.getState().gitSetPanelOpen(true);
    store.getState().gitSetView("history");
    store.getState().gitStageConfirm({ op: "reset", mode: "hard" });
    store.getState().gitRequestStarted("r1", { kind: "mutation", label: "stage" });
    store.getState().applyHostMessage({ type: "git_result", requestId: "r-x", outcome: { ok: false, reason: "x" } });

    store.getState().reset();

    expect(store.getState().git).toEqual({
      status: null,
      statusKnown: false,
      panelOpen: false,
      view: "changes",
      branches: null,
      branchesError: null,
      log: null,
      diff: null,
      confirm: null,
      pending: {},
      lastError: null,
    });
  });
});

describe("git slice — automation /state non-leak (ruling R12, §6#6)", () => {
  /** Minimal MessagePort double (mirrors automation.test.ts). */
  class FakeMessagePort {
    onmessage: ((event: MessageEvent<HostToUiMessage>) => void) | null = null;
    postMessage(): void {}
    emit(message: HostToUiMessage): void {
      this.onmessage?.({ data: message } as MessageEvent<HostToUiMessage>);
    }
  }
  function stubBridge(): AnycodeBridge {
    return {
      createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: true, tabId: "t", workspace: "/ws" })),
      closeTab: vi.fn(async (): Promise<CloseTabResult> => ({ ok: true })),
      listSessions: vi.fn(async (): Promise<SessionSummary[]> => []),
    };
  }

  it("the populated git slice is projected into the TabStateSnapshot (slice 5.8-R8)", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws", port as unknown as MessagePort);
    port.emit({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });



    // git-UI smoke can read pill/panel/diff/confirm state back through /state.
    port.emit({ type: "git_status", status: WIRE_STATUS });
    expect(registry.getStore("tab-a")!.getState().git.statusKnown).toBe(true);

    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const projected = facade.snapshot().states["tab-a"]!;

    // git rides the projection as a reference copy of the live slice.
    expect("git" in projected).toBe(true);
    expect(projected.git).toEqual(registry.getStore("tab-a")!.getState().git);
    // Control: the other explicit projection fields are still carried.
    expect("turn" in projected).toBe(true);
    expect("transcript" in projected).toBe(true);
  });
});

describe("desktop store — prompt queue (slice P7.14 · F15)", () => {
  const HOST_READY = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;

  function readyStore() {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage(HOST_READY);
    return store;
  }

  it("blocks recovery across siblings, descendants, and queued copies while leaving unrelated trees usable", () => {
    const store = readyStore();
    store.setState({orchestrationDeliveries:[
      {requestId:"root",text:"root",images:[],status:"unknown",reviewed:true,restored:false},
      {requestId:"left",parentRequestId:"root",text:"left",images:[],status:"rejected",reviewed:false,restored:false},
      {requestId:"right",parentRequestId:"root",text:"right",images:[],status:"rejected",reviewed:false,restored:false},
      {requestId:"grandchild",parentRequestId:"right",text:"grandchild",images:[],status:"pending",reviewed:false,restored:false},
      {requestId:"unrelated",text:"other",images:[],status:"rejected",reviewed:false,restored:false},
    ]});
    expect(store.getState().claimRecoveryAttempt("left","blocked","left",[],{},{})).toBe(false);
    for (const status of ["started","unknown","conflict"] as const) {
      store.setState((state) => ({orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === "grandchild" ? {...item,status,reviewed:false} : item)}));
      expect(store.getState().claimRecoveryAttempt("left",`blocked-${status}`,"left",[],{},{})).toBe(false);
    }
    expect(store.getState().claimRecoveryAttempt("unrelated","allowed","other",[],{},{})).toBe(true);
    store.setState((state) => ({orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === "grandchild" ? {...item,status:"rejected"} : item),promptQueue:[{id:"queued",text:"retry",images:[],recoverySourceId:"right",trackDelivery:true}]}));
    expect(store.getState().claimRecoveryAttempt("left","blocked-by-queue","left",[],{},{})).toBe(false);
    expect(store.getState().orchestrationDeliveries.some(item => item.requestId === "blocked-by-queue")).toBe(false);
  });

  it("enqueue/edit/delete are pure FIFO mutations keyed by minted id", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "first", images: [] });
    store.getState().enqueuePrompt({ text: "second", images: [] });

    let queue = store.getState().promptQueue;
    expect(queue.map((p) => p.text)).toEqual(["first", "second"]);
    expect(new Set(queue.map((p) => p.id)).size).toBe(2); // distinct ids

    // Edit by id replaces only that item's text.
    store.getState().editQueuedPrompt(queue[1]!.id, "second-edited");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["first", "second-edited"]);
    // Edit of an unknown id is a no-op.
    store.getState().editQueuedPrompt("ghost", "nope");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["first", "second-edited"]);

    // Delete by id drops only that item.
    queue = store.getState().promptQueue;
    store.getState().deleteQueuedPrompt(queue[0]!.id);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["second-edited"]);
    // Delete of an unknown id is a no-op.
    store.getState().deleteQueuedPrompt("ghost");
    expect(store.getState().promptQueue).toHaveLength(1);
  });

  it("takeQueueHead atomically pops the head and constructs the sole inFlight; guards against empty/paused/already-inFlight", () => {
    const store = readyStore();

    // Empty queue → null, no inFlight.
    expect(store.getState().takeQueueHead("req-0")).toBeNull();
    expect(store.getState().queueInFlight).toBeNull();

    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.getState().enqueuePrompt({ text: "b", images: [] });

    const head = store.getState().takeQueueHead("req-1");
    expect(head?.text).toBe("a");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["b"]);
    expect(store.getState().queueInFlight).toEqual({ requestId: "req-1", item: head });

    // A second take while inFlight is non-null returns null and does NOT pop "b".
    expect(store.getState().takeQueueHead("req-2")).toBeNull();
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["b"]);
    expect(store.getState().queueInFlight?.requestId).toBe("req-1");

    // Clear removes unsent items but cannot cancel the already posted request.
    store.getState().clearQueue();
    expect(store.getState().queueInFlight?.requestId).toBe("req-1");
    store.getState().applyHostMessage({type:"turn_started",requestId:"req-1",turnId:"t1"});
    store.getState().enqueuePrompt({ text: "c", images: [] });
    store.setState({ queuePaused: true });
    expect(store.getState().takeQueueHead("req-3")).toBeNull();
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["c"]);
  });

  it("turn_started clears the inFlight slot only for a matching requestId (accepts the drain)", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.getState().takeQueueHead("req-1");
    expect(store.getState().queueInFlight?.requestId).toBe("req-1");

    // A turn_started for a DIFFERENT requestId does not clear it.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "other", turnId: "t0" });
    expect(store.getState().queueInFlight?.requestId).toBe("req-1");

    // The matching requestId officially accepts the item — inFlight clears.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().turn).toMatchObject({ status: "running", turnId: "t1", requestId: "req-1" });
  });

  it("keeps retry reconciliation when an input was not sent", () => {
    const store = readyStore();
    store.setState({ promptQueue: [{ id: "retry", text: "stale retry", images: [], retryOf: "missing" }] });
    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "unsent", reason: "input_not_sent" });
    expect(store.getState().promptQueue).toEqual([]);
  });

  it.each([false, true])("merges durable unsent recovery by turn id for queued input %s", queued => {
    const store = readyStore();
    const image = { name: "shot.png", sizeBytes: 42, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    if (queued) {
      store.getState().enqueuePrompt({ text: "draft", images: [image] });
      store.getState().takeQueueHead("request");
    } else {
      store.getState().recordSentMessage("draft", [image], "request");
      store.getState().appendUserText("request", "draft");
    }
    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "request", reason: "input_not_sent", runtimeRecoveryTurnId: "turn" });
    const recovery = { type: "runtime_input_recovery" as const, turnId: "turn", text: "draft", status: "pending" as const };
    store.getState().applyHostMessage(recovery);
    store.getState().applyHostMessage(recovery);
    expect(store.getState().promptQueue).toMatchObject([{ text: "draft", images: [image], requiresRestore: true, runtimeRecoveryTurnId: "turn" }]);
    expect(store.getState().queueInFlight).toBeNull();
    // Identical text from a different turn must remain independently recoverable.
    store.getState().applyHostMessage({ ...recovery, turnId: "another" });
    expect(store.getState().promptQueue).toHaveLength(2);
  });

  it("retires restart actions after successful recovery while preserving errors", () => {
    const store = readyStore();
    store.setState({ transcript: [{ kind: "error", id: "dead", error: { name: "Error", message: "Claude exited while idle." } }] });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "claude-restart", event: { type: "engine_notice", level: "info", message: "Claude restarted. Restore the saved message to send it." } });
    expect(store.getState().transcript[0]).toMatchObject({ kind: "error", restartResolved: true });
  });

  it("unsent Claude input keeps its images and requires restoration before retry", () => {
    const store = readyStore();
    const image = { name: "shot.png", sizeBytes: 42, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    store.getState().enqueuePrompt({ text: "preserve me", images: [image] });
    store.getState().takeQueueHead("req-unsent");
    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-unsent", reason: "input_not_sent" });
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().promptQueue).toMatchObject([{ text: "preserve me", images: [image], requiresRestore: true }]);
  });

  it("turn_rejected on the in-flight drain restores the item to the head and pauses (busy-race, §2.3)", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "drained", images: [] });
    store.getState().enqueuePrompt({ text: "waiting", images: [] });
    const drained = store.getState().takeQueueHead("req-1");
    expect(drained?.text).toBe("drained");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["waiting"]);

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "busy" });

    // Item goes back to the HEAD (FIFO preserved), queue pauses, inFlight clears.
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["drained", "waiting"]);
    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().notice?.kind).toBe("turn_rejected");
  });

  // W3(e): the cut requires this exact scenario covered — a queued
  // prompt carrying images, drained just as the model swings to a
  // non-vision one, hits the HOST-side backstop (session.ts:1146) and comes
  // back. P7.14's restore-to-head + pause behavior is asserted UNCHANGED;
  // the new part is that the image payload survives the round trip intact
  // (never dropped/mutated by the reject path).
  it("queued prompt with images, drained then rejected after a mid-flight model switch to non-vision: restores to the head with images intact", () => {
    const store = readyStore();
    const image = { name: "shot.png", sizeBytes: 42, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    store.getState().enqueuePrompt({ text: "look at this", images: [image] });
    store.getState().enqueuePrompt({ text: "next", images: [] });

    const drained = store.getState().takeQueueHead("req-1");
    expect(drained?.images).toEqual([image]);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["next"]);

    // The model switches to a non-vision one WHILE this item is in flight
    // (host/index.ts re-gates on the NEXT send with the closure's current
    // model; the renderer just mirrors the push here).
    store.getState().applyHostMessage({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });
    expect(store.getState().imageInput).toBe(false);

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "unsupported_images" });

    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["look at this", "next"]);
    expect(store.getState().promptQueue[0]?.images).toEqual([image]);
    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().notice).toEqual({
      kind: "turn_rejected",
      text: "Message rejected: the current model does not accept image attachments.",
    });
  });

  it("turn_rejected for a non-matching requestId leaves the queue untouched (still just a notice)", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.getState().takeQueueHead("req-1");

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "some-other", reason: "busy" });

    expect(store.getState().queueInFlight?.requestId).toBe("req-1");
    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().notice?.kind).toBe("turn_rejected");
  });

  it("loop_end with a non-\"completed\" reason pauses a non-empty queue; a clean completion does not", () => {
    for (const reason of ["cancelled", "error", "max_turns"] as const) {
      const store = readyStore();
      store.getState().enqueuePrompt({ text: "held", images: [] });
      store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
      store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason, turns: 1 } });
      expect(store.getState().queuePaused).toBe(true);
    }

    const clean = readyStore();
    clean.getState().enqueuePrompt({ text: "drain-me", images: [] });
    clean.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    clean.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(clean.getState().queuePaused).toBe(false);

    // An anomalous end with an EMPTY queue must not spuriously flip paused.
    const empty = readyStore();
    empty.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    empty.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "cancelled", turns: 1 } });
    expect(empty.getState().queuePaused).toBe(false);
  });

  it("fatal and setHostExited pause a non-empty queue (don't drain silently after an anomaly)", () => {
    const onFatal = readyStore();
    onFatal.getState().enqueuePrompt({ text: "a", images: [] });
    onFatal.getState().applyHostMessage({ type: "fatal", message: "sanitizer failure" });
    expect(onFatal.getState().queuePaused).toBe(true);

    const onExit = readyStore();
    onExit.getState().enqueuePrompt({ text: "a", images: [] });
    onExit.getState().setHostExited();
    expect(onExit.getState().queuePaused).toBe(true);

    // Empty queue: neither anomaly spuriously pauses.
    const emptyFatal = readyStore();
    emptyFatal.getState().applyHostMessage({ type: "fatal", message: "boom" });
    expect(emptyFatal.getState().queuePaused).toBe(false);
  });

  it("a respawn retains the mid-flight request as unknown and pauses remaining queued prompts", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "in-flight", images: [] });
    store.getState().enqueuePrompt({ text: "still-queued", images: [] });
    // Simulate a drain caught mid-air by the crash: head is in flight, the
    // rest still sits in the queue.
    store.getState().takeQueueHead("req-1");
    expect(store.getState().queueInFlight?.item.text).toBe("in-flight");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["still-queued"]);

    // Respawn: a fresh host_ready lands on the same store.
    store.getState().applyHostMessage(HOST_READY);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["still-queued"]);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-1",text:"in-flight",status:"unknown"}]);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().queuePaused).toBe(true);

    // A public reset() (a genuinely new session in the tab) drops them.
    store.getState().reset();
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().queueInFlight).toBeNull();
  });

  it("enqueuePrompt returns the minted id, matching the item it appended to the tail", () => {
    const store = readyStore();
    const idA = store.getState().enqueuePrompt({ text: "a", images: [] });
    const idB = store.getState().enqueuePrompt({ text: "b", images: [] });
    expect(idA).not.toBe(idB);
    const queue = store.getState().promptQueue;
    expect(queue.map((p) => ({ id: p.id, text: p.text }))).toEqual([
      { id: idA, text: "a" },
      { id: idB, text: "b" },
    ]);
  });

  it("setHostExited retains an in-flight request as unknown and pauses the remaining queue", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "drained", images: [] });
    store.getState().enqueuePrompt({ text: "behind", images: [] });
    store.getState().takeQueueHead("req-1");
    expect(store.getState().queueInFlight?.item.text).toBe("drained");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["behind"]);

    store.getState().setHostExited();

    expect(store.getState().connection).toBe("host_exited");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["behind"]);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-1",text:"drained",status:"unknown"}]);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().queuePaused).toBe(true);
  });

  it("setHostExited with a null queueInFlight leaves the queue exactly as-is (idempotent), pausing only a non-empty queue", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "held", images: [] });
    store.getState().setHostExited();
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["held"]);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().queuePaused).toBe(true);

    // Empty queue: no restore, no spurious pause.
    const empty = readyStore();
    empty.getState().setHostExited();
    expect(empty.getState().promptQueue).toEqual([]);
    expect(empty.getState().queuePaused).toBe(false);
  });

  it("host_ready preserves an unknown in-flight request without requeueing it", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "drained", images: [] });
    store.getState().enqueuePrompt({ text: "behind", images: [] });
    store.getState().takeQueueHead("req-1");

    // Crash path: setHostExited retains the unknown delivery, then host_ready lands.
    store.getState().setHostExited();
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["behind"]);
    expect(store.getState().queueInFlight).toBeNull();

    store.getState().applyHostMessage(HOST_READY);
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["behind"]);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-1",text:"drained",status:"unknown"}]);
    expect(store.getState().queueInFlight).toBeNull();
    expect(store.getState().queuePaused).toBe(true);
  });

  it("a respawn with an EMPTY queue neither pauses nor carries an inFlight (page-load-shaped path unaffected)", () => {
    const store = readyStore();
    store.getState().applyHostMessage(HOST_READY);
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().queueInFlight).toBeNull();
  });

  it("clearQueue and resumeQueue behave as their names say", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "a", images: [] });
    store.setState({ queuePaused: true });
    store.getState().resumeQueue();
    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().promptQueue).toHaveLength(1); // resume does not empty

    store.getState().takeQueueHead("req-1");
    store.getState().clearQueue();
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().queueInFlight?.requestId).toBe("req-1");
    expect(store.getState().queuePaused).toBe(false);
  });

  it("carries image attachments through the queued item unchanged", () => {
    const store = readyStore();
    const image = {
      name: "shot.png",
      sizeBytes: 1234,
      attachment: { mediaType: "image/png" as const, data: "BASE64", sourcePath: "shot.png" },
    };
    store.getState().enqueuePrompt({ text: "see this", images: [image] });
    const head = store.getState().takeQueueHead("req-1");
    expect(head?.images).toEqual([image]);
  });
});

describe("— max_turns end: Continue offer + held-queue reason", () => {
  const HOST_READY = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;

  function readyStore() {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage(HOST_READY);
    return store;
  }

  /** Starts a turn (t1) so the loop_end handler has a live turn to close. */
  function startTurn(store: ReturnType<typeof createDesktopStore>, turnId = "t1", requestId = "r1") {
    store.getState().applyHostMessage({ type: "turn_started", requestId, turnId });
  }

  it("loop_end max_turns with an EMPTY queue arms the one-shot Continue offer keyed to the new block; queue not paused", () => {
    const store = readyStore();
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 3 } });

    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().continueOffer).toEqual({ loopEndBlockId: "loop_end:t1" });
    // The block itself landed with the stop reason intact.
    const blocks = store.getState().transcript.filter((b) => b.kind === "loop_end");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ id: "loop_end:t1", reason: "max_turns", turns: 3 });
  });

  it("loop_end max_turns with a queued prompt holds the queue with reason max_turns and arms NO Continue (the Resume banner is the continue then)", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "held", images: [] });
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 2 } });

    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().queuePauseReason).toBe("max_turns");
    expect(store.getState().continueOffer).toBeNull();
  });

  it("held-queue reason follows the loop_end reason: error ⇒ error, cancelled ⇒ cancelled", () => {
    const errored = readyStore();
    errored.getState().enqueuePrompt({ text: "held", images: [] });
    startTurn(errored);
    errored.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "error", turns: 1 } });
    expect(errored.getState().queuePaused).toBe(true);
    expect(errored.getState().queuePauseReason).toBe("error");

    const cancelled = readyStore();
    cancelled.getState().enqueuePrompt({ text: "held", images: [] });
    startTurn(cancelled);
    cancelled.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "cancelled", turns: 1 } });
    expect(cancelled.getState().queuePaused).toBe(true);
    expect(cancelled.getState().queuePauseReason).toBe("cancelled");
  });

  it("loop_end completed with a queued prompt leaves the queue unpaused and arms no offer (regression guard for the drain path)", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "drain-me", images: [] });
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    expect(store.getState().queuePaused).toBe(false);
    expect(store.getState().continueOffer).toBeNull();
  });

  it("a subsequent turn_started clears the Continue offer (one-shot — a stale button never reappears)", () => {
    const store = readyStore();
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 2 } });
    expect(store.getState().continueOffer).not.toBeNull();

    store.getState().applyHostMessage({ type: "turn_started", requestId: "r2", turnId: "t2" });
    expect(store.getState().continueOffer).toBeNull();
  });

  it("turn_rejected restoring an in-flight item sets the held reason to rejected", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "drained", images: [] });
    store.getState().takeQueueHead("req-1");

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-1", reason: "busy" });

    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().queuePauseReason).toBe("rejected");
    expect(store.getState().promptQueue.map((p) => p.text)).toEqual(["drained"]);
  });

  describe.each([true, false])("returned message (queued=%s)", queued => {
    it.each([
      ["cancelled", "the turn was cancelled"],
      ["error", "the turn failed"],
      ["max_turns", "the turn hit the turn limit"],
    ] as const)("uses the %s reason in the notice and clears Continue", (reason, explanation) => {
      const store = readyStore();
      if (queued) {
        store.getState().enqueuePrompt({ text: "held", images: [] });
        store.getState().takeQueueHead("held-request");
      } else {
        store.getState().recordSentMessage("held", [], "held-request");
      }
      startTurn(store);
      store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason, turns: 2 } });
      if (reason === "max_turns") expect(store.getState().continueOffer).not.toBeNull();

      store.getState().applyHostMessage({ type: "turn_rejected", requestId: "held-request", reason: "not_ready", queuePauseReason: reason });

      expect(store.getState().promptQueue.map(item => item.text)).toEqual(["held"]);
      expect(store.getState().queuePaused).toBe(true);
      expect(store.getState().queuePauseReason).toBe(reason);
      expect(store.getState().notice).toEqual({ kind: "turn_rejected", text: `Message returned to the queue: ${explanation}.` });
      expect(store.getState().continueOffer).toBeNull();
      store.getState().clearQueue();
      expect(store.getState().continueOffer).toBeNull();
    });
  });

  it("a later fatal / host exit re-pause does NOT keep a stale max_turns reason", () => {
    const store = readyStore();
    store.getState().enqueuePrompt({ text: "held", images: [] });
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 2 } });
    expect(store.getState().queuePauseReason).toBe("max_turns");

    store.getState().applyHostMessage({ type: "fatal", message: "boom" });
    expect(store.getState().queuePauseReason).toBe("error");

    const exited = readyStore();
    exited.getState().enqueuePrompt({ text: "held", images: [] });
    startTurn(exited);
    exited.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 2 } });
    exited.getState().setHostExited();
    expect(exited.getState().queuePaused).toBe(true);
    expect(exited.getState().queuePauseReason).toBe("error");
  });

  it("consumeContinue returns the armed offer exactly once, then null", () => {
    const store = readyStore();
    startTurn(store);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "max_turns", turns: 2 } });

    expect(store.getState().consumeContinue()).toEqual({ loopEndBlockId: "loop_end:t1" });
    expect(store.getState().continueOffer).toBeNull();
    expect(store.getState().consumeContinue()).toBeNull();
  });
});

describe("desktop store — context_breakdown reducer (slice P7.17 · F12)", () => {
  it("stores the breakdown wholesale and clears it on a respawn host_ready reset", () => {
    const store = createDesktopStore();
    expect(store.getState().contextBreakdown).toBeNull();

    const breakdown: WireContextBreakdown = {
      messagesTokens: 900,
      systemToolsTokens: 60,
      mcpToolsTokens: 8,
      skillsTokens: 6,
      systemPromptTokens: 20,
      metaTokens: 6,
      totalEstimatedTokens: 1000,
    };
    store.getState().applyHostMessage({ type: "context_breakdown", breakdown });
    expect(store.getState().contextBreakdown).toEqual(breakdown);

    // A respawn host_ready resets the session slice — the stale breakdown clears.
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().contextBreakdown).toBeNull();
  });
});

describe("desktop store — checkpoint_list reducer (slice P7.26/R2)", () => {
  it("stores the checkpoint list wholesale and clears it on a respawn host_ready reset", () => {
    const store = createDesktopStore();
    expect(store.getState().checkpoints).toEqual([]);

    const checkpoints: WireCheckpointMeta[] = [
      { id: "cp-1", label: "turn 1", createdAt: 1000, reason: "auto" },
      { id: "cp-2", label: "before rewind", createdAt: 2000, reason: "pre-rewind" },
    ];
    store.getState().applyHostMessage({ type: "checkpoint_list", checkpoints });
    expect(store.getState().checkpoints).toEqual(checkpoints);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().checkpoints).toEqual([]);
  });
});

describe("desktop store — rewind_result reducer (slice P7.26/R2, design slice-P7.26-R2-ratification.md §1)", () => {
  it("ok + conversationRestored:true does a transcript-scoped clear and raises a restored toast naming the safety checkpoint", () => {
    const store = createDesktopStore();
    store.getState().appendUserText("req-1", "hi there");
    expect(store.getState().transcript).toHaveLength(1);

    store.getState().applyHostMessage({
      type: "rewind_result",
      requestId: "rw-1",
      ok: true,
      conversationRestored: true,
      restoredPaths: 3,
      safetyCheckpointId: "abcdef1234567890",
    });

    expect(store.getState().transcript).toEqual([]);
    expect(store.getState().lastRewindResult).toEqual({
      requestId: "rw-1",
      ok: true,
      conversationRestored: true,
      restoredPaths: 3,
      safetyCheckpointId: "abcdef1234567890",
    });
    expect(store.getState().notice).toEqual({ kind: "rewind_restored", text: "Restored — safety checkpoint abcdef12" });
  });

  it("S1: ok + conversationRestored:true also clears waitingSubagents — a rewound child block can't leave a phantom parent warning", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "turn-1" });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: {
        type: "tool_call",
        toolCall: { id: "call-1", name: "Agent", input: { description: "explore", prompt: "look around" } },
      },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: { type: "subagent_start", toolCallId: "call-1", agentType: "general-purpose", description: "build X" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "turn-1",
      event: { type: "subagent_attention", toolCallId: "call-1", waiting: true },
    });
    expect(store.getState().waitingSubagents.size).toBe(1);

    store.getState().applyHostMessage({
      type: "rewind_result",
      requestId: "rw-1",
      ok: true,
      conversationRestored: true,
      restoredPaths: 0,
      safetyCheckpointId: "cp-safety",
    });

    expect(store.getState().waitingSubagents.size).toBe(0);
  });

  it("ok + conversationRestored:false (files-only scope) leaves the transcript untouched", () => {
    const store = createDesktopStore();
    store.getState().appendUserText("req-1", "hi there");

    store.getState().applyHostMessage({
      type: "rewind_result",
      requestId: "rw-1",
      ok: true,
      conversationRestored: false,
      restoredPaths: 2,
      safetyCheckpointId: "abcdef1234567890",
    });

    expect(store.getState().transcript).toHaveLength(1);
    expect(store.getState().lastRewindResult?.conversationRestored).toBe(false);
    expect(store.getState().notice?.kind).toBe("rewind_restored");
  });

  it("ok:false surfaces the reason as a rejected toast and touches nothing else", () => {
    const store = createDesktopStore();
    store.getState().appendUserText("req-1", "hi there");

    store.getState().applyHostMessage({
      type: "rewind_result",
      requestId: "rw-1",
      ok: false,
      reason: "a turn is running",
      conversationRestored: false,
      restoredPaths: null,
    });

    expect(store.getState().transcript).toHaveLength(1);
    expect(store.getState().lastRewindResult).toEqual({
      requestId: "rw-1",
      ok: false,
      reason: "a turn is running",
      conversationRestored: false,
      restoredPaths: null,
    });
    expect(store.getState().notice).toEqual({ kind: "rewind_rejected", text: "a turn is running" });
  });

  it("clears lastRewindResult/checkpoints on a respawn host_ready reset", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({
      type: "rewind_result",
      requestId: "rw-1",
      ok: true,
      conversationRestored: true,
      restoredPaths: 0,
      safetyCheckpointId: "cp-safety",
    });
    expect(store.getState().lastRewindResult).not.toBeNull();

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().lastRewindResult).toBeNull();
  });
});

describe("desktop store — engine_settings_changed / pendingEngineChange (Codex-fixes, cut §2(k).3)", () => {
  function codexHostReady(overrides?: { model?: string; activePresetId?: string }): HostToUiMessage {
    return {
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "gpt-5.6-terra",
      sessionId: "codex-session",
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
          supportsReasoningEffort: false,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
        model: { current: overrides?.model ?? "gpt-5.6-terra", available: [{ id: "gpt-5.6-terra" }, { id: "gpt-5.6-mini" }] },
        permissions: {
          presets: [
            { id: "read-only", label: "Read-only", description: "read only" },
            { id: "ask", label: "Ask", description: "ask" },
            { id: "workspace", label: "Workspace", description: "workspace" },
          ],
          activePresetId: overrides?.activePresetId ?? "ask",
        },
      },
    };
  }

  it("updates pending attachment gating while retaining the applied native model", () => {
    const store = createDesktopStore(); const ready = codexHostReady();
    if (ready.type !== "host_ready") throw new Error("Expected host ready");
    store.getState().applyHostMessage({...ready,imageInput:true});
    store.getState().applyHostMessage({type:"engine_settings_changed",state:"pending",model:"gpt-5.6-mini",imageInput:false,imageFallback:false,appliesFrom:"next_turn"});
    expect(store.getState().imageInput).toBe(false);
    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-terra");
    store.getState().applyHostMessage({type:"engine_settings_changed",state:"applied",model:"gpt-5.6-mini",imageInput:true,appliesFrom:"next_turn"});
    expect(store.getState().imageInput).toBe(true);
  });

  it("keeps the server-reported speed until the next turn applies the choice", () => {
    const store = createDesktopStore();
    const ready = codexHostReady();
    if (ready.type !== "host_ready" || !ready.engine) throw new Error("missing engine");
    ready.engine.fast = true;
    store.getState().applyHostMessage(ready);
    expect(store.getState().engine?.fast).toBe(true);
    store.getState().applyHostMessage({ type: "engine_settings_changed", fast: false, state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().engine?.fast).toBe(true);
    expect(store.getState().pendingEngineChange?.fast).toBe(false);
    store.getState().applyHostMessage({ type: "engine_settings_changed", fast: false, state: "applied", appliesFrom: "next_turn" });
    expect(store.getState().engine?.fast).toBe(false);
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("clears speed from pending and applied snapshots when the model has no speed", () => {
    const store = createDesktopStore();
    const ready = codexHostReady();
    if (ready.type !== "host_ready" || !ready.engine) throw new Error("missing engine");
    ready.engine.fast = true;
    store.getState().applyHostMessage(ready);
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", fast: false, state: "pending", appliesFrom: "next_turn" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-mini", state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-mini" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-mini", state: "applied", appliesFrom: "next_turn" });
    expect(store.getState().engine?.fast).toBeUndefined();
    expect(store.getState().pendingEngineChange).toBeNull();
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", fast: false, state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-terra", fast: false });
  });

  it("reasserts newer effort after an older acknowledgement and rolls it back without losing other choices", () => {
    const store = createDesktopStore();
    const ready = codexHostReady();
    if (ready.type !== "host_ready" || !ready.engine?.model) throw new Error("missing engine model");
    ready.engine.model.effort = "medium";
    store.getState().applyHostMessage(ready);
    store.getState().applyHostMessage({ type: "engine_settings_changed", activePresetId: "workspace", state: "pending", appliesFrom: "next_turn" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", effort: "medium", deferredEffort: true, state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "workspace", effort: "medium" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", effort: "high", state: "applied", appliesFrom: "next_turn" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", activePresetId: "workspace", effort: "medium", deferredEffort: true, state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().engine?.model?.effort).toBe("high");
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "workspace", effort: "medium" });
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-terra", activePresetId: "workspace", effort: "high", state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "workspace" });
  });

  it("marks a preset change pending on engine_settings_changed{state:\"pending\"} and does NOT touch the displayed activePresetId yet", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });

    expect(store.getState().engine?.permissions?.activePresetId).toBe("ask");
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "read-only" });
  });

  it("does NOT fold a pending change on turn_started alone — turn_started only starts a turn, it is not the applied signal", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });

    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    expect(store.getState().engine?.permissions?.activePresetId).toBe("ask");
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "read-only" });
  });

  it("folds the pending preset into engine.permissions.activePresetId on state:\"applied\" (host/session.ts's onSettingsApplied), and clears pendingEngineChange", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "applied",
      appliesFrom: "next_turn",
    });

    expect(store.getState().engine?.permissions?.activePresetId).toBe("read-only");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("tracks model and preset pending changes independently, and applies each independently", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-mini", state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-mini" });

    store.getState().applyHostMessage({ type: "engine_settings_changed", activePresetId: "workspace", state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-mini", activePresetId: "workspace" });

    // Only the model's applied confirmation lands — the preset stays pending.
    store.getState().applyHostMessage({ type: "engine_settings_changed", model: "gpt-5.6-mini", state: "applied", appliesFrom: "next_turn" });
    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-mini");
    expect(store.getState().engine?.permissions?.activePresetId).toBe("ask");
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "workspace" });

    store.getState().applyHostMessage({ type: "engine_settings_changed", activePresetId: "workspace", state: "applied", appliesFrom: "next_turn" });
    expect(store.getState().engine?.permissions?.activePresetId).toBe("workspace");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("applies model and effort together without dropping the new model", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      model: "gpt-5.6-mini",
      effort: "medium",
      state: "pending",
      appliesFrom: "next_turn",
    });
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-mini", effort: "medium" });

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      model: "gpt-5.6-mini",
      effort: "medium",
      state: "applied",
      appliesFrom: "next_turn",
    });

    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-mini");
    expect(store.getState().engine?.model?.effort).toBe("medium");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("state:\"applied\" (or absent — a future engine with no pending phase) applies immediately even with no prior pending entry", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({ type: "engine_settings_changed", activePresetId: "workspace", appliesFrom: "next_turn" });

    expect(store.getState().engine?.permissions?.activePresetId).toBe("workspace");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("treats a resume-time reconcile echoing the ALREADY-active values as a no-op — never shows a phantom pending badge", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady({ activePresetId: "ask" }));

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "ask",
      state: "pending",
      appliesFrom: "next_turn",
    });

    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("clears a stale pending entry when the user picks back to the currently-active value before the next turn", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady({ activePresetId: "ask" }));
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "read-only" });

    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "ask",
      state: "pending",
      appliesFrom: "next_turn",
    });

    expect(store.getState().pendingEngineChange).toBeNull();
  });

  // W3-review: the renderer-reload cycle. The host emits, in this exact order
  // on a fresh ui_ready: host_ready (carrying the APPLIED snapshot), then
  // replay() of the ring, then the direct pending re-assert (host/session.ts's
  // `pushPendingEngineSettings`). Fed that, a FRESH store must show the OLD
  // values as active and the NEW ones as pending — never the reverse.
  it("a renderer reload holding a pending preset+model change shows the OLD values active and the NEW ones pending", () => {
    const store = createDesktopStore();

    // host_ready carries the applied (old) posture — NOT the chosen one.
    store.getState().applyHostMessage(codexHostReady({ model: "gpt-5.6-terra", activePresetId: "ask" }));
    // The replayed one-shot that announced the change...
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      model: "gpt-5.6-mini",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });
    // ...and the per-connect direct re-assert, which is byte-identical and must
    // therefore be idempotent (it is the SAME message type — zero wire delta).
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      model: "gpt-5.6-mini",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });

    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-terra");
    expect(store.getState().engine?.permissions?.activePresetId).toBe("ask");
    expect(store.getState().pendingEngineChange).toEqual({ model: "gpt-5.6-mini", activePresetId: "read-only" });
  });

  it("host_ready clears a stale pendingEngineChange (a host respawn under a surviving renderer has nothing pending until it says so)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    store.getState().applyHostMessage({
      type: "engine_settings_changed",
      activePresetId: "read-only",
      state: "pending",
      appliesFrom: "next_turn",
    });
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "read-only" });

    // A fresh host process: its own re-assert (if anything is still pending)
    // arrives right after this handshake, so the badge must not survive on its
    // own — a stale one would otherwise never clear.
    store.getState().applyHostMessage(codexHostReady());

    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("model_changed for an engine session is a legacy/core-only path — an engine's own catalog routes set_model through engine_settings_changed instead, per host/session.ts", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({ type: "model_changed", model: "gpt-5.6-mini", reasoningEffort: "off" });

    expect(store.getState().model).toBe("gpt-5.6-mini"); // the generic pill field still updates
    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-terra"); // the engine projection is untouched by this message
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("model_changed for a CORE session (engine null) is untouched — no pendingEngineChange concept applies", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "model_changed", model: "m2", reasoningEffort: "off" });

    expect(store.getState().model).toBe("m2");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("engine_notice surfaces on the one-slot notice/toast channel (cut §2(k).2 drift warning — surfaced, not swallowed)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "engine_notice", level: "warning", message: "Effective sandbox is weaker than the selected preset." },
    });

    expect(store.getState().notice).toEqual({
      kind: "engine_notice",
      text: "Effective sandbox is weaker than the selected preset.",
    });
  });

  // (review 23.08 narrowing): the in-session engine
  // swap reducers. engine_switched patches the identity chip in place (the
  // wire carries only ids; the full projection re-projects on the next
  // ui_ready); engine_switch_failed is a non-blocking refusal toast.
  it("engine_switched patches engine.id in place and clears any stale pendingEngineChange", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    // A pending change for the OLD engine that can never apply post-swap.
    store.getState().applyHostMessage({ type: "engine_settings_changed", activePresetId: "read-only", state: "pending", appliesFrom: "next_turn" });
    expect(store.getState().pendingEngineChange).toEqual({ activePresetId: "read-only" });

    store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw1", engine: "claude", previousEngine: "codex" });

    expect(store.getState().engine?.id).toBe("claude");
    // The rest of the projection is untouched here (host_ready re-projects it
    // on the next handshake — the switch message deliberately carries no
    // capabilities snapshot).
    expect(store.getState().engine?.model?.current).toBe("gpt-5.6-terra");
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  it("engine_switched on a core store (engine null) is a no-op — nothing to patch", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });

    store.getState().applyHostMessage({ type: "reasoning_effort_pending", effort: "high" });
    store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw2", engine: "codex", previousEngine: "core" });
    expect(store.getState().pendingReasoningEffort).toBeNull();

    expect(store.getState().engine).toBeNull();
    expect(store.getState().pendingEngineChange).toBeNull();
  });

  // cross-review (finding 2): the switch runs BETWEEN turns, so
  // the renderer's turn id is null while the host's announcement carries the
  // ENGINE_SWITCH_TURN_ID sentinel. Without the guard exemption the only
  // in-transcript signal that the engine changed was silently dropped.
  it("the engine-switch announcement survives the turn-scoped drop guard between turns", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    expect(store.getState().turn.turnId).toBeNull();

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "engine-switch",
      event: { type: "engine_notice", level: "info", message: 'Session switched from the "codex" engine to the "claude" engine.' },
    });

    expect(store.getState().notice).toEqual({
      kind: "engine_notice",
      text: 'Session switched from the "codex" engine to the "claude" engine.',
    });
  });

  it("a foreign engine_notice (a real turn's id, not the switch sentinel) is still turn-scoped", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "some-other-turn",
      event: { type: "engine_notice", level: "warning", message: "stale drift warning" },
    });
    expect(store.getState().notice).toBeNull();
  });

  it("engine_switch_failed pushes the refusal reason on the one-slot notice channel and changes nothing else", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReady());

    store.getState().applyHostMessage({ type: "engine_switch_failed", requestId: "sw3", reason: "codex not signed in" });

    expect(store.getState().notice).toEqual({ kind: "engine_switch_failed", text: "codex not signed in" });
    expect(store.getState().engine?.id).toBe("codex");
    expect(store.getState().pendingEngineChange).toBeNull();
  });
});

describe("desktop store — engine_quota / engine_session_tokens (cut §3.4/§5.3/§6, C-bug-1)", () => {
  const CODEX_CAPABILITIES = {
    supportsCorePermissions: false,
    supportsRewind: false,
    supportsWorkflow: false,
    supportsGitMutations: false,
    supportsContextUsage: true,
    supportsContextBreakdown: false,
    supportsInteractiveApprovals: true,
    costAccounting: false,
    supportsModelSelection: true,
    supportsReasoningEffort: false,
    supportsImages: false,
    supportsTasks: false,
    supportsFileSnapshots: false,
    supportsManualCompact: false,
  } as const;

  function codexHostReadyWithQuota(quota: CodexRateLimitsWire | undefined): HostToUiMessage {
    return {
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "gpt-5.6-terra",
      sessionId: "codex-session",
      engine: {
        id: "codex",
        capabilities: CODEX_CAPABILITIES,
        ...(quota !== undefined ? { quota } : {}),
      },
    };
  }

  it("seeds `quota` from host_ready's engine.quota", () => {
    const store = createDesktopStore();
    const bootQuota = {
      primary: { usedPercent: 35, windowDurationMins: 10_080, resetsAt: 1_784_791_993 },
      secondary: null,
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      planType: "plus",
      observedAt: "2026-07-16T00:00:00.000Z",
    };
    store.getState().applyHostMessage(codexHostReadyWithQuota(bootQuota));
    expect(store.getState().quota).toEqual(bootQuota);
  });

  it("`quota` stays null when host_ready carries no engine.quota (core, or an engine with no boot snapshot yet)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReadyWithQuota(undefined));
    expect(store.getState().quota).toBeNull();
  });

  it("accepts a detached quota update after the turn ends", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReadyWithQuota(undefined));
    const quota = { primary: { usedPercent: 30, windowDurationMins: 300 }, secondary: { usedPercent: 65, windowDurationMins: 10080 }, observedAt: "2026-07-16T00:00:00.000Z" };
    store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_quota", quota } });
    expect(store.getState().quota).toEqual(quota);
  });

  it("engine_quota REPLACES the whole quota snapshot — a field present in the FIRST push but absent from the SECOND must NOT survive (host already sparse-merged; the renderer must not re-merge)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReadyWithQuota(undefined));
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    const first = {
      primary: { usedPercent: 10, windowDurationMins: 10_080 },
      planType: "plus",
      credits: { hasCredits: true, unlimited: false, balance: "42" },
      observedAt: "2026-07-16T00:00:00.000Z",
    };
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "engine_quota", quota: first } });
    expect(store.getState().quota).toEqual(first);

    // Second push omits `planType`/`credits` — if the reducer merged instead
    // of replacing, they would leak forward from `first`.
    const second = {
      primary: { usedPercent: 41, windowDurationMins: 10_080 },
      observedAt: "2026-07-16T00:05:00.000Z",
    };
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "engine_quota", quota: second } });
    expect(store.getState().quota).toEqual(second);
  });

  it("RED-PROOF: engine_session_tokens REPLACES sessionTokens — a reducer that summed (accumulateSessionTokens) instead of replacing would fail this", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReadyWithQuota(undefined));
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "engine_session_tokens", input: 100, output: 20, total: 120 },
    });
    expect(store.getState().sessionTokens).toEqual({ input: 100, output: 20, total: 120 });

    // `thread/tokenUsage/updated.total` is already cumulative on the Codex
    // wire (cut §5.3) — this second reading must REPLACE, not add onto, the
    // first. Summing (the accumulateSessionTokens path `finish` uses) would
    // produce {input:250, output:50, total:300}; the correct REPLACE result
    // is exactly the second event's own numbers.
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "engine_session_tokens", input: 150, output: 30, total: 180 },
    });
    expect(store.getState().sessionTokens).toEqual({ input: 150, output: 30, total: 180 });
  });

  it("maps engine_session_tokens' cachedInput onto latestCacheRead/latestCacheInput", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(codexHostReadyWithQuota(undefined));
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "engine_session_tokens", input: 12_000, output: 1_495, total: 13_495, cachedInput: 9_000, reasoningOutput: 300 },
    });

    expect(store.getState().sessionTokens).toEqual({
      input: 12_000,
      output: 1_495,
      total: 13_495,
      latestCacheRead: 9_000,
      latestCacheInput: 12_000,
    });
  });
});

describe("accumulateSessionTokens (slice P7.17 · F12 W3)", () => {
  it("starts from a null previous total and copies the usage over 1:1", () => {
    expect(accumulateSessionTokens(null, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })).toEqual({
      input: 10,
      output: 5,
      total: 15,
    });
  });

  it("sums onto a non-null previous total", () => {
    const prev = { input: 10, output: 5, total: 15 };
    expect(accumulateSessionTokens(prev, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })).toEqual({
      input: 13,
      output: 7,
      total: 20,
    });
  });

  it("keeps the latest provider cache measurement with its own input denominator", () => {
    const first = accumulateSessionTokens(null, {
      inputTokens: 100,
      cachedInputTokens: 75,
      outputTokens: 20,
      totalTokens: 120,
    });
    expect(first).toEqual({ input: 100, output: 20, total: 120, latestCacheRead: 75, latestCacheInput: 100 });
    expect(accumulateSessionTokens(first, {
      inputTokens: 200,
      cachedInputTokens: 150,
      outputTokens: 10,
      totalTokens: 210,
    })).toEqual({ input: 300, output: 30, total: 330, latestCacheRead: 150, latestCacheInput: 200 });
  });

  it("treats missing TokenUsage fields as 0 and falls total back to input+output when absent", () => {
    expect(accumulateSessionTokens(null, {})).toEqual({ input: 0, output: 0, total: 0 });
    expect(accumulateSessionTokens(null, { inputTokens: 4, outputTokens: 6 })).toEqual({ input: 4, output: 6, total: 10 });
  });
});

describe("desktop store — sessionTokens accumulator (slice P7.17 · F12 W3)", () => {
  // agent_event's onAgentEvent drops events whose turnId no longer matches
  // the active turn (design §3 — late events from a cancelled/replaced turn
  // must not resurrect stale UI), so every fixture below opens a turn first,
  // exactly like the existing "surfaces finishReason=length" fixture above.
  const HOST_READY = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;

  function startTurn(store: ReturnType<typeof createDesktopStore>, turnId: string): void {
    store.getState().applyHostMessage({ type: "turn_started", requestId: `r-${turnId}`, turnId });
  }

  function finishMessage(turnId: string, usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number }): HostToUiMessage {
    return { type: "agent_event", turnId, event: { type: "finish", finishReason: "stop", usage } };
  }

  it("accumulates across multiple step-level finish events, not just the latest one", () => {
    const store = createDesktopStore();
    expect(store.getState().sessionTokens).toBeNull();
    startTurn(store, "t1");

    store.getState().applyHostMessage(finishMessage("t1", { inputTokens: 100, outputTokens: 20, totalTokens: 120 }));
    expect(store.getState().sessionTokens).toEqual({ input: 100, output: 20, total: 120 });

    // A second step-level finish (e.g. after a tool-call round-trip) SUMS onto
    // the running total rather than replacing it.
    store.getState().applyHostMessage(finishMessage("t1", { inputTokens: 50, outputTokens: 10, totalTokens: 60 }));
    expect(store.getState().sessionTokens).toEqual({ input: 150, output: 30, total: 180 });
  });

  it("retains the latest cache measurement for the context popover", () => {
    const store = createDesktopStore();
    startTurn(store, "t1");
    store.getState().applyHostMessage(finishMessage("t1", {
      inputTokens: 100,
      cachedInputTokens: 75,
      outputTokens: 20,
      totalTokens: 120,
    }));
    expect(store.getState().sessionTokens).toEqual({
      input: 100,
      output: 20,
      total: 120,
      latestCacheRead: 75,
      latestCacheInput: 100,
    });
  });

  it("defaults missing TokenUsage fields to 0 and falls total back to input+output when the provider omits it", () => {
    const store = createDesktopStore();
    startTurn(store, "t1");

    store.getState().applyHostMessage(finishMessage("t1", {}));
    expect(store.getState().sessionTokens).toEqual({ input: 0, output: 0, total: 0 });

    store.getState().applyHostMessage(finishMessage("t1", { inputTokens: 30, outputTokens: 5 }));
    expect(store.getState().sessionTokens).toEqual({ input: 30, output: 5, total: 35 });
  });

  it("clears on a public reset() and on a respawned host_ready, with no double-count from a later finish", () => {
    const store = createDesktopStore();
    startTurn(store, "t1");
    store.getState().applyHostMessage(finishMessage("t1", { inputTokens: 100, outputTokens: 20, totalTokens: 120 }));
    expect(store.getState().sessionTokens).toEqual({ input: 100, output: 20, total: 120 });

    store.getState().reset();
    expect(store.getState().sessionTokens).toBeNull();

    // Post-reset accumulation starts fresh — no leftover from the pre-reset
    // total, and a fresh turn must be opened again (reset() also clears turn.turnId).
    startTurn(store, "t2");
    store.getState().applyHostMessage(finishMessage("t2", { inputTokens: 5, outputTokens: 5, totalTokens: 10 }));
    expect(store.getState().sessionTokens).toEqual({ input: 5, output: 5, total: 10 });

    // A respawn host_ready also resets the session slice (same as contextBreakdown above).
    store.getState().applyHostMessage(HOST_READY);
    expect(store.getState().sessionTokens).toBeNull();
  });
});

describe("desktop store — covered-step finish applies exactly once (phase-1 defect 1)", () => {
  const HOST_READY = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;

  function agentEvent(turnId: string, step: number | undefined, event: WireAgentEvent): HostToUiMessage {
    return { type: "agent_event", turnId, ...(step !== undefined ? { step } : {}), event };
  }

  function userItem(turnId: string, text: string): WireHistoryItem {
    return { id: `u-${turnId}`, createdAt: 1, message: { role: "user", content: text } };
  }

  function assistantItem(turnId: string, step: number, text: string): WireHistoryItem {
    return { id: `a-${turnId}-${step}`, createdAt: 2, turnId, step, message: { role: "assistant", content: [{ type: "text", text }] } };
  }

  it("replayed covered finish applies its usage exactly once — not twice", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY as HostToUiMessage);
    // Hydration covers (turnA, 1): user frame + assistant step-1 item.
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      items: [userItem("turnA", "go"), assistantItem("turnA", 1, "answer")],
      truncated: false,
    } as HostToUiMessage);
    // The reconnect handshake re-asserts the (still or newly) running turn...
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    // ...then the ring replays turn A's step-1 events, finish INCLUDED.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "turn_start", turn: 1 }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 10, output: 4, total: 14 });
    // A duplicate replayed finish for the SAME covered step adds nothing.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 10, output: 4, total: 14 });
  });

  it("a genuinely NEW live finish after hydration applies exactly once on top", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY as HostToUiMessage);
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      items: [userItem("turnA", "go"), assistantItem("turnA", 1, "answer")],
      truncated: false,
    } as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    // A genuinely NEW live turn (unknown to the durable snapshot).
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r2", turnId: "turnB" });
    store.getState().applyHostMessage(agentEvent("turnB", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 7, output: 3, total: 10 });
  });
});

describe("desktop store — hydration re-derives the fold's engine identity from the handshake (phase hydration)", () => {
  // The engine discriminator belongs to host_ready (protocol.ts: "Present
  // only for a non-core engine"), NOT to session_history (which carries no
  // engine field at all). hydrateSessionHistory re-derives engagement from
  // the `engine` state slot the handshake set: null ⇔ core ⇔ fold engages;
  // a native EnginePresentation block ⇒ never — even when the native host's
  // FIXED boot snapshot carries {turnId, step} stamps.
  const HOST_READY_CORE = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;
  const NATIVE_CAPS = {
    supportsCorePermissions: false,
    supportsRewind: false,
    supportsWorkflow: false,
    supportsGitMutations: false,
    supportsContextUsage: false,
    supportsContextBreakdown: false,
    supportsInteractiveApprovals: false,
    costAccounting: false,
    supportsModelSelection: false,
    supportsReasoningEffort: false,
    supportsImages: false,
    supportsTasks: false,
    supportsFileSnapshots: false,
    supportsManualCompact: false,
  } as const;
  const HOST_READY_NATIVE = {
    type: "host_ready",
    workspace: "/ws",
    mode: "build",
    model: "gpt-5.6",
    sessionId: "s-native",
    engine: { id: "codex", capabilities: NATIVE_CAPS },
  } as const;

  function userItem(turnId: string, text: string): WireHistoryItem {
    return { id: `u-${turnId}`, createdAt: 1, turnId, step: 0, message: { role: "user", content: text } };
  }

  function assistantToolItem(turnId: string, step: number): WireHistoryItem {
    return {
      id: `a-${turnId}-${step}`,
      createdAt: 2,
      turnId,
      step,
      message: { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "echo hi" } }] },
    };
  }

  function toolItem(turnId: string, step: number, text: string): WireHistoryItem {
    return {
      id: `t-${turnId}-${step}`,
      createdAt: 3,
      turnId,
      step,
      message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Bash", status: "success", text }] },
    };
  }

  function agentEvent(turnId: string, step: number | undefined, event: WireAgentEvent): HostToUiMessage {
    return { type: "agent_event", turnId, ...(step !== undefined ? { step } : {}), event };
  }

  it("core handshake + stamped hydration engages the fold: a replayed covered tool_result is suppressed", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      items: [userItem("turnA", "go"), assistantToolItem("turnA", 1), toolItem("turnA", 1, "durable result")],
      truncated: false,
    } as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    const block = () => store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === "call-1");
    expect(block()).toMatchObject({ status: "success", modelText: "durable result" });
    // The ring replays the SAME covered step's tool_result — suppressed by
    // the fold (durable identity), leaving the hydrated text untouched.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "tool_result", outcome: { toolCallId: "call-1", toolName: "Bash", status: "success", modelText: "durable result", durationMs: 5 } }));
    expect(block()).toMatchObject({ status: "success", modelText: "durable result" });
  });

  it("native handshake + STAMPED boot hydration never engages the fold: a NEW tool_result with a colliding toolCallId lands", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY_NATIVE as HostToUiMessage);
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s-native",
      items: [userItem("turn-boot", "boot turn"), assistantToolItem("turn-boot", 1), toolItem("turn-boot", 1, "boot tool text")],
      truncated: false,
    } as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turn-boot" });
    const block = () => store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === "call-1");
    expect(block()).toMatchObject({ status: "success", modelText: "boot tool text" });
    // A genuinely NEW native result whose toolCallId COLLIDES with the boot
    // item's: the stamps registered NO durable identity for this engine, so
    // it must NOT be suppressed as "already durable".
    store.getState().applyHostMessage(agentEvent("turn-boot", 1, { type: "tool_result", outcome: { toolCallId: "call-1", toolName: "Bash", status: "success", modelText: "NEW native result", durationMs: 5 } }));
    expect(block()).toMatchObject({ modelText: "NEW native result" });
  });
});

describe("desktop store — session_checkpoint (control/accounting checkpoint)", () => {
  const HOST_READY_CORE = { type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as const;

  /** acceptance defect 1/2 regressions: synchronous-flush store (rAF deltas land immediately). */
  function flushStore(): ReturnType<typeof createDesktopStore> {
    return createDesktopStore({ schedule: (fn) => fn() });
  }

  function agentEvent(turnId: string, step: number | undefined, event: WireAgentEvent): HostToUiMessage {
    return { type: "agent_event", turnId, ...(step !== undefined ? { step } : {}), event };
  }

  it("REPLACE, never add: the checkpoint's exact totals overwrite the slot; a countedSteps finish replays (covered OR uncovered) WITHOUT re-adding; a NON-counted live finish applies exactly once on top", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });

    // Pre-checkpoint state: the live store already counted turnA:1 itself.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 10, output: 4, total: 14 });

    // The host's checkpoint carries the SAME cumulative value (it counted
    // the same emission) plus the exact key it includes.
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      sessionTokens: { input: 10, output: 4, total: 14 },
      countedSteps: ["turnA:1"],
    } as HostToUiMessage);
    expect(store.getState().sessionTokens).toEqual({ input: 10, output: 4, total: 14 });

    // A REPLAYED finish for the counted key — UNCOVERED (no session_history
    // ever registered turnA:1 as durable; the finish-yielded-before-append
    // window): coverage alone would re-add it; the exact key must not.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 10, output: 4, total: 14 });

    // A genuinely NEW step's finish (key NOT counted) applies exactly once.
    store.getState().applyHostMessage(agentEvent("turnA", 2, { type: "finish", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 17, output: 7, total: 24 });
    // ...and its replay is refused by its own once-guard, checkpoint or not.
    store.getState().applyHostMessage(agentEvent("turnA", 2, { type: "finish", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }));
    expect(store.getState().sessionTokens).toEqual({ input: 17, output: 7, total: 24 });
  });

  it("contextUsage and the parked permission re-assert REPLACE their slots; an absent permission field NEVER resurrects or clears anything", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    expect(store.getState().contextUsage).toBeNull();

    store.getState().applyHostMessage({
      type: "session_checkpoint",
      contextUsage: { estimatedTokens: 42_000, budgetTokens: 176_000, source: "provider" },
    } as HostToUiMessage);
    expect(store.getState().contextUsage).toEqual({ estimatedTokens: 42_000, budgetTokens: 176_000, source: "provider" });

    // Parked ask re-assert: the fresh store's permission slot is set.
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      permission: { requestId: "ask-1", toolName: "Write", input: { file_path: "/ws/a" }, mode: "build", metadata: { name: "Write", description: "", readOnly: false, destructive: false, riskLevel: "high", sideEffectScope: "filesystem" } },
    } as HostToUiMessage);
    expect(store.getState().permission?.requestId).toBe("ask-1");

    // The ask settles; a LATER checkpoint with no permission field must not
    // resurrect it (absent field = no change, never a clear nor a re-set).
    store.getState().applyHostMessage({ type: "permission_settled", requestId: "ask-1", behavior: "allow", origin: "ui" });
    expect(store.getState().permission).toBeNull();
    store.getState().applyHostMessage({ type: "session_checkpoint", contextUsage: { estimatedTokens: 43_000, budgetTokens: 176_000, source: "provider" } } as HostToUiMessage);
    expect(store.getState().permission).toBeNull();
    expect(store.getState().contextUsage).toEqual({ estimatedTokens: 43_000, budgetTokens: 176_000, source: "provider" });
  });

  it("a bare checkpoint (no fields) changes nothing — older-host compatibility", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "finish", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }));
    store.getState().applyHostMessage({ type: "session_checkpoint" } as HostToUiMessage);
    expect(store.getState().sessionTokens).toEqual({ input: 5, output: 2, total: 7 });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // acceptance defect 1 — session_checkpoint.streams re-opens the
  // partial and consumes the exact ring-replay budget.
  // ═════════════════════════════════════════════════════════════════════════
  it("streams: partial re-opens with the full body; replayed suffix (replayChars) is consumed; the live tail appends exactly once", () => {
    const store = flushStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });

    // Checkpoint carries the FULL partial (5 chars) and the ring still
    // holds only its LAST 3 chars ("bcd" — the ring evicted the front).
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      liveTurnId: "turnA",
      streams: [{ step: 1, streamId: "t1", kind: "text", text: "abcde", replayChars: 3 }],
    } as HostToUiMessage);
    // No text_start ever reached THIS store — the block exists only via the
    // checkpoint, carrying the whole partial.
    const blocks = () => store.getState().transcript.filter((b) => b.kind === "assistant_text");
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]?.kind === "assistant_text" ? (blocks()[0] as { text: string }).text : "").toBe("abcde");

    // Ring replay: the suffix deltas ("b", "cd") must be CONSUMED by the
    // budget, not re-appended...
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_delta", id: "t1", text: "b" }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_delta", id: "t1", text: "cd" }));
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]?.kind === "assistant_text" ? (blocks()[0] as { text: string }).text : "").toBe("abcde");

    // ...and the LIVE tail appends exactly once per delta.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_delta", id: "t1", text: "fg" }));
    expect(blocks()[0]?.kind === "assistant_text" ? (blocks()[0] as { text: string }).text : "").toBe("abcdefg");
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_end", id: "t1" }));
    expect(blocks()).toHaveLength(1);

    // A duplicate checkpoint for the same scope is idempotent (block
    // already open — no second twin).
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      liveTurnId: "turnA",
      streams: [{ step: 1, streamId: "t1", kind: "text", text: "abcdefg", replayChars: 0 }],
    } as HostToUiMessage);
    expect(blocks()).toHaveLength(1);
  });

  it("streams: a reasoning partial re-opens the same way and its replay budget consumes", () => {
    const store = flushStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      liveTurnId: "turnA",
      streams: [{ step: 1, streamId: "r1", kind: "reasoning", text: "think-", replayChars: 6 }],
    } as HostToUiMessage);
    const blocks = () => store.getState().transcript.filter((b) => b.kind === "reasoning");
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]?.kind === "reasoning" ? (blocks()[0] as { text: string }).text : "").toBe("think-");
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "reasoning_delta", id: "r1", text: "think-" }));
    expect(blocks()[0]?.kind === "reasoning" ? (blocks()[0] as { text: string }).text : "").toBe("think-");
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "reasoning_delta", id: "r1", text: "ing" }));
    expect(blocks()[0]?.kind === "reasoning" ? (blocks()[0] as { text: string }).text : "").toBe("think-ing");
  });

  // ═════════════════════════════════════════════════════════════════════════
  // acceptance defect 2 — truncated-history cut policy at the store.
  // ═════════════════════════════════════════════════════════════════════════
  it("truncated hydration: a tool item WITHOUT its assistant twin registers NO step coverage and NO result identity — the replayed assistant stream renders and its result settles the card; below-cut steps do not resurrect", () => {
    const store = flushStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });

    // Truncated snapshot: keeps ONLY turnA's tool item (step 1) — its
    // assistant twin was cut off below the boundary. No assistant item of
    // turnA step 1 exists in the snapshot.
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: true,
      items: [
        { id: "t-item", createdAt: 2, turnId: "turnA", step: 1, message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-9", toolName: "Read", status: "success", text: "kept tool output" }] } },
        { id: "u2", createdAt: 3, turnId: "turnB", step: 0, message: { role: "user", content: "kept turn" } },
      ],
    } as HostToUiMessage);

    // The replayed ASSISTANT stream of the straddling step (turnA:1 — the
    // orphan tool item must NOT have suppressed it) renders.
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_start", id: "t1" }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_delta", id: "t1", text: "straddling answer" }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_end", id: "t1" }));
    const textBlocks = store.getState().transcript.filter((b) => b.kind === "assistant_text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0]?.kind === "assistant_text" ? textBlocks[0].text : "").toBe("straddling answer");

    // Its replayed tool_call renders and the result SETTLES it (the orphan
    // tool item's identity was not registered — nothing suppressed the
    // replayed result into a void).
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "tool_call", toolCall: { id: "call-9", name: "Read", input: { file_path: "/ws/x" } } }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "tool_result", outcome: { toolCallId: "call-9", toolName: "Read", status: "success", modelText: "live tool output", durationMs: 1 } }));
    const card = store.getState().transcript.find((b) => b.kind === "tool_call" && b.toolCallId === "call-9");
    expect(card).toMatchObject({ status: "success", modelText: "live tool output" });

    // A BELOW-CUT turn's content (cutOld, step 0 — nothing of it survived)
    // does NOT resurrect from replay (content classes dropped), while its
    // CONTROL classes still apply (turn_started sets the running slot).
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r0", turnId: "cutOld" });
    store.getState().applyHostMessage(agentEvent("cutOld", 1, { type: "text_start", id: "t1" }));
    store.getState().applyHostMessage(agentEvent("cutOld", 1, { type: "text_delta", id: "t1", text: "resurrected?" }));
    store.getState().applyHostMessage(agentEvent("cutOld", 1, { type: "text_end", id: "t1" }));
    store.getState().applyHostMessage(agentEvent("cutOld", 1, { type: "tool_call", toolCall: { id: "call-old", name: "Read", input: {} } }));
    expect(store.getState().transcript.some((b) => (b.kind === "assistant_text" && b.text === "resurrected?") || (b.kind === "tool_call" && b.toolCallId === "call-old"))).toBe(false);
    // The hydrated kept content is intact.
    const texts = store.getState().transcript.map((b) => (b.kind === "user_text" ? b.text : null));
    expect(texts).toContain("kept turn");
  });

  it("untruncated hydration never arms the cut guard — ordinary replay renders regardless of steps", () => {
    const store = flushStore();
    store.getState().applyHostMessage(HOST_READY_CORE as HostToUiMessage);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "turnA" });
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        { id: "u1", createdAt: 1, turnId: "turnA", step: 0, message: { role: "user", content: "hello" } },
      ],
    } as HostToUiMessage);
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_start", id: "t1" }));
    store.getState().applyHostMessage(agentEvent("turnA", 1, { type: "text_delta", id: "t1", text: "renders" }));
    expect(store.getState().transcript.some((b) => b.kind === "assistant_text" && b.text === "renders")).toBe(true);
  });
});

describe("desktop store — pendingSteers (steer delivery at turn_started, not optimistic append)", () => {
  /** Synchronous-flush store (rAF deltas land immediately) like's. */
  function flushStore(): ReturnType<typeof createDesktopStore> {
    return createDesktopStore({ schedule: (fn) => fn() });
  }

  function ready(store: ReturnType<typeof createDesktopStore>): void {
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as HostToUiMessage);
  }

  /** kind/text outline of the transcript — user/assistant order only. */
  function outline(store: ReturnType<typeof createDesktopStore>): string[] {
    return store.getState().transcript.map((b) => (b.kind === "user_text" ? `user:${b.text}` : b.kind === "assistant_text" ? `assistant:${b.text}` : b.kind));
  }

  it("recordPendingSteer parks the entry and writes NOTHING to the transcript; an unrelated turn_started leaves all entries pending", () => {
    const store = flushStore();
    ready(store);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-old", turnId: "t-old" });
    store.getState().recordPendingSteer("req-a", "STEER-A [1 img]", undefined, { text: "STEER-A", images: [{ name: "a.png", sizeBytes: 1, attachment: { mediaType: "image/png" as const, data: "a" } }] });
    store.getState().recordPendingSteer("req-b", "STEER-B", undefined, { text: "STEER-B", images: [] });

    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["req-a", "req-b"]);
    expect(store.getState().transcript).toEqual([]);

    // An unrelated turn's start (e.g. a retry re-asserting an older requestId
    // or a different drain) must append nothing and retire nothing.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-other", turnId: "t-other" });
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["req-a", "req-b"]);
    expect(store.getState().transcript).toEqual([]);
  });

  it("matching turn_started appends the queued user_text AFTER the old turn's output, clears ONLY the matching entry, never duplicates on a repeated start, and restores lastSentMessage at delivery (not during queueing)", () => {
    const store = flushStore();
    ready(store);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-old", turnId: "t-old" });
    // Retry snapshot from the CURRENT turn lands first.
    store.getState().recordSentMessage("current-turn", []);

    store.getState().recordPendingSteer("req-a", "STEER-A", undefined, { text: "STEER-A", images: [{ name: "a.png", sizeBytes: 1, attachment: { mediaType: "image/png" as const, data: "a" } }] });
    store.getState().recordPendingSteer("req-b", "STEER-B", undefined, { text: "STEER-B", images: [] });
    // Queueing must NOT overwrite the current turn's retry snapshot.
    expect(store.getState().lastSentMessage?.text).toBe("current-turn");

    // Old turn finishes its assistant output.
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t-old", event: { type: "text_start", id: "x1" } });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t-old", event: { type: "text_delta", id: "x1", text: "old output" } });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t-old", event: { type: "text_end", id: "x1" } });

    // Delivery: the NEXT turn starts with the steer's requestId.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-a", turnId: "t-new" });
    const kinds = store.getState().transcript.map((b) => b.kind);
    expect(kinds).toEqual(["assistant_text", "user_text"]);
    expect(store.getState().transcript[1]).toMatchObject({ kind: "user_text", text: "STEER-A", id: "req-a" });
    // Only the matching entry retired; lastSentMessage now the steer's ORIGINAL content.
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["req-b"]);
    expect(store.getState().lastSentMessage).toEqual({ text: "STEER-A", images: [{ name: "a.png", sizeBytes: 1, attachment: { mediaType: "image/png", data: "a" } }] });

    // A repeated matching start (re-assert) must not duplicate.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-a", turnId: "t-new" });
    expect(store.getState().transcript.filter((b) => b.kind === "user_text")).toHaveLength(1);
    // ...and req-b still delivers on its own turn.
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-b", turnId: "t-new2" });
    expect(store.getState().transcript.map((b) => b.kind)).toEqual(["assistant_text", "user_text", "user_text"]);
    expect(store.getState().pendingSteers).toEqual([]);
  });

  it("live sequence go→answer + queued STEERED-OK→done matches the same ordered history when hydrated into a fresh store", () => {
    // ── Live store ──
    const live = flushStore();
    ready(live);
    live.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    live.getState().recordPendingSteer("req-1", "go", undefined, { text: "go", images: [] });
    live.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    live.getState().recordPendingSteer("req-2", "STEERED-OK", undefined, { text: "STEERED-OK", images: [] });
    // Turn 1 output
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "text_start", id: "a1" } });
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "text_delta", id: "a1", text: "answer" } });
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: { type: "text_end", id: "a1" } });
    // Turn 2 (the steer's turn) starts and delivers the queued text BEFORE its output.
    live.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "t2" });
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t2", event: { type: "text_start", id: "a2" } });
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t2", event: { type: "text_delta", id: "a2", text: "done" } });
    live.getState().applyHostMessage({ type: "agent_event", turnId: "t2", event: { type: "text_end", id: "a2" } });

    // ── Hydrated store: the same history as persisted truth ──
    const hydrated = flushStore();
    ready(hydrated);
    hydrated.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        { id: "h1", createdAt: 1, turnId: "t1", step: 0, message: { role: "user", content: "go" } },
        { id: "h2", createdAt: 2, turnId: "t1", step: 1, message: { role: "assistant", content: [{ type: "text", text: "answer" }] } },
        { id: "h3", createdAt: 3, turnId: "t2", step: 0, message: { role: "user", content: "STEERED-OK" } },
        { id: "h4", createdAt: 4, turnId: "t2", step: 1, message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
    } as HostToUiMessage);

    const messages = (store: ReturnType<typeof createDesktopStore>): string[] =>
      store.getState().transcript.filter((b) => b.kind === "user_text" || b.kind === "assistant_text").map((b) => `${b.kind}:${b.kind === "user_text" || b.kind === "assistant_text" ? b.text : ""}`);
    expect(messages(live)).toEqual(messages(hydrated));
    expect(messages(live)).toEqual(["user_text:go", "assistant_text:answer", "user_text:STEERED-OK", "assistant_text:done"]);
  });

  it("matching turn_rejected retires the pending entry WITHOUT appending user_text, keeps unrelated entries, and raises the notice; host_ready clears the session slice", () => {
    const store = flushStore();
    ready(store);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-old", turnId: "t-old" });
    store.getState().recordPendingSteer("req-a", "STEER-A", undefined, { text: "STEER-A", images: [] });
    store.getState().recordPendingSteer("req-b", "STEER-B", undefined, { text: "STEER-B", images: [] });

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "req-a", reason: "busy" });
    expect(store.getState().notice?.kind).toBe("turn_rejected");
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["req-b"]);
    expect(store.getState().transcript).toEqual([]);

    // A host respawn (host_ready) clears the whole session slice.
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as HostToUiMessage);
    expect(store.getState().pendingSteers).toEqual([]);
  });
});

describe("appendUserText/recordPendingSteer images (live echo carries thumbnails)", () => {
  const IMG = { mediaType: "image/png" as const, data: "AAEFAA==" };
  const QI = { name: "shot.png", sizeBytes: 5, attachment: IMG };

  /** Synchronous-flush store, same double as the pendingSteers suite above. */
  function flushStore(): ReturnType<typeof createDesktopStore> {
    return createDesktopStore({ schedule: (fn) => fn() });
  }

  it("appendUserText carries the attachments onto the user_text block — raw text, NO badge line", () => {
    const store = flushStore();
    store.getState().appendUserText("r1", "hi", [IMG]);
    expect(store.getState().transcript).toEqual([
      { kind: "user_text", id: "r1", text: "hi", images: [IMG], at: expect.any(Number) },
    ]);
    const echo = store.getState().transcript[0];
    expect(echo?.kind === "user_text" && echo.text.includes("[1 image attached]")).toBe(false);
  });

  it("appendUserText omits the images key entirely when no images (absent arg) or an empty array are passed", () => {
    const store = flushStore();
    store.getState().appendUserText("r1", "hi");
    const block = store.getState().transcript[0];
    expect(block).toMatchObject({ kind: "user_text", id: "r1", text: "hi" });
    expect("images" in (block as object)).toBe(false);

    const store2 = flushStore();
    store2.getState().appendUserText("r1", "hi", []);
    const block2 = store2.getState().transcript[0];
    expect(block2).toMatchObject({ kind: "user_text", id: "r1", text: "hi" });
    expect("images" in (block2 as object)).toBe(false);
  });

  it("a recorded steer flushes at turn_started WITH its images on the block, restores the recorded sentMessage, and empties pendingSteers", () => {
    const store = flushStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as HostToUiMessage);
    store.getState().recordPendingSteer("r1", "look", [IMG], { text: "look", images: [QI] });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });

    const block = store.getState().transcript[0];
    expect(block).toMatchObject({ kind: "user_text", id: "r1", text: "look" });
    expect(block?.kind === "user_text" && block.images).toEqual([IMG]);
    expect(store.getState().lastSentMessage).toEqual({ text: "look", images: [QI] });
    expect(store.getState().pendingSteers).toEqual([]);
  });

  it("a REJECTED steer (turn_rejected) drops the pending entry and appends NO user_text block — pinned with images present", () => {
    const store = flushStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" } as HostToUiMessage);
    store.getState().recordPendingSteer("r1", "look", [IMG], { text: "look", images: [QI] });

    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "r1", reason: "busy" });
    expect(store.getState().pendingSteers).toEqual([]);
    expect(store.getState().transcript).toEqual([]);
    expect(store.getState().lastSentMessage).toBe(null);
  });
});

describe("visible agent provenance", () => {
  it("does not infer authenticated provenance from a human's literal envelope-shaped text", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s", truncated: false, items: [{ id: "human", createdAt: 0, message: { role: "user", content: '[AnyCode authenticated agent message {"sender":"system"}]\nHuman pasted text' } }] });
    expect(store.getState().transcript[0]).toMatchObject({ kind: "user_text" });
    expect((store.getState().transcript[0] as { origin?: string }).origin).toBeUndefined();
  });
  it("keeps an agent delivery in transcript order when its status changes", () => {
    const store = createDesktopStore();
    const envelope: AgentEnvelope = { messageId: "agent-order", sender: "supervisor", recipientSessionId: "s", payload: "work", kind: "agent_message", mode: "steer", createdAt: "2026-10-04" };
    // A second delivery after the first keeps its own place when the first is updated.
    const second = { ...envelope, messageId: "agent-order-2", payload: "more work" };
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "queued" } });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope: second, state: "queued" } });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "acknowledged" } });
    expect(store.getState().transcript.map((block) => block.id)).toEqual(["agent-message:agent-order", "agent-message:agent-order-2"]);
  });
  it("an agent state update replaces one stable history-ordered block and retains payload (GitHub #19)", () => {
    const store = createDesktopStore();
    const envelope: AgentEnvelope = { messageId: "agent-state", sender: "authenticated-local-supervisor", recipientSessionId: "s", payload: "Please keep the child running", kind: "agent_message", mode: "next_turn", createdAt: "2026-10-04" };
    // Hydrated history row first (no state), then the live queued -> acknowledged
    // updates: ONE block, in its original position, carrying the newest state.
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s", truncated: false, items: [{ id: "native-user-item", createdAt: 0, message: { role: "user", content: agentMessageText(envelope) } }] });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "queued" } });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "acknowledged", detail: "transport accepted" } });
    const blocks = store.getState().transcript;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "user_text",
      id: "agent-message:agent-state",
      origin: "system",
      agentMessage: true,
      agentMessagePayload: "Please keep the child running",
      agentMessageState: "acknowledged",
      agentMessageDetail: "transport accepted",
    });
    // A replayed duplicate of the same event adds no second row and keeps order.
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "acknowledged", detail: "transport accepted" } });
    expect(store.getState().transcript.map((block) => block.id)).toEqual(["agent-message:agent-state"]);
  });
  it("updates one agent card and replaces native user-shaped history with authenticated delivery metadata", () => {
    const store = createDesktopStore();
    const envelope: AgentEnvelope = { messageId: "agent-1", sender: "authenticated-local-supervisor", recipientSessionId: "s", payload: "clarification", kind: "agent_message", mode: "steer", createdAt: "2026-10-04" };
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s", truncated: false, items: [{ id: "native-user-item", createdAt: 0, message: { role: "user", content: agentMessageText(envelope) } }] });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "queued" } });
    store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "acknowledged", detail: "model application unverified" } });
    const blocks = store.getState().transcript;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "user_text", origin: "system", agentMessage: true });
    expect((blocks[0] as { text: string }).text).toContain("Delivery: acknowledged");
    expect((blocks[0] as { text: string }).text).toContain("model application unverified");
  });
});

describe("desktop store — background_children (detached agents strip)", () => {
  const CHILD = { childSessionId: "child-1", agentType: "glm-lead", description: "fix it", startedAt: 1, turns: 0, toolCalls: 2, lastTool: "Write", waitingForApproval: true };

  it("background_children replaces the list wholesale, and an empty push clears it", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().backgroundChildren).toEqual([]);
    store.getState().applyHostMessage({ type: "background_children", children: [CHILD] });
    expect(store.getState().backgroundChildren).toEqual([CHILD]);
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    expect(store.getState().backgroundChildren).toEqual([]);
  });

  it("background_children keeps runningBackgroundChildren at the rows without endedAt or failureReason", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    expect(store.getState().runningBackgroundChildren).toBe(0);
    const ended = { ...CHILD, childSessionId: "child-2", endedAt: 5 };
    const failed = { ...CHILD, childSessionId: "child-3", failureReason: "boom" };
    store.getState().applyHostMessage({ type: "background_children", children: [CHILD, ended, failed] });
    expect(store.getState().runningBackgroundChildren).toBe(1);
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    expect(store.getState().runningBackgroundChildren).toBe(0);
  });

  it("a refused cancel surfaces a notice; an accepted one stays silent", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "background_child_cancel_result", requestId: "r1", ok: true });
    expect(store.getState().notice).toBeNull();
    store.getState().applyHostMessage({ type: "background_child_cancel_result", requestId: "r2", ok: false, reason: "already finished" });
    expect(store.getState().notice?.text).toContain("already finished");
  });
});

describe("desktop store — failed detached child rows", () => {
  const live = (n: number) => ({ childSessionId: `child-${n}`, spawnToolCallId: `spawn-${n}`, agentType: "worker", description: `task ${n}`, startedAt: 1_000 * n });
  const fail = (store: ReturnType<typeof createDesktopStore>, n: number, durationMs = 100) =>
    store.getState().applyHostMessage({ type: "child_report", id: `spawn-${n}`, text: `report ${n}`, childTerminal: { status: "error", durationMs, failureReason: `boom ${n}` } });
  const setup = () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    return store;
  };

  it("keeps the description of a delayed-start child whose terminal arrives after it left the live snapshot", () => {
    const store = setup();
    store.getState().applyHostMessage({ type: "background_children", children: [live(1), live(2)] });
    store.getState().applyHostMessage({ type: "background_children", children: [live(2)] });
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    fail(store, 1, 400);
    expect(store.getState().failedBackgroundChildren).toEqual([
      { ...live(1), failureReason: "boom 1", endedAt: 1_400 },
    ]);
  });

  it("a duplicate report does not reset endedAt and the report is still enqueued once", () => {
    const store = setup();
    store.getState().applyHostMessage({ type: "background_children", children: [live(1)] });
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    fail(store, 1, 400);
    fail(store, 1, 9_000);
    expect(store.getState().failedBackgroundChildren).toHaveLength(1);
    expect(store.getState().failedBackgroundChildren[0]?.endedAt).toBe(1_400);
    const reports = [
      ...store.getState().promptQueue.filter((prompt) => prompt.originId === "spawn-1"),
      ...(store.getState().queueInFlight?.item.originId === "spawn-1" ? [store.getState().queueInFlight!.item] : []),
    ];
    expect(reports).toHaveLength(1);
  });

  it("a report with no retained snapshot adds no row and keeps the report queued", () => {
    const store = setup();
    fail(store, 5);
    expect(store.getState().failedBackgroundChildren).toEqual([]);
    expect(store.getState().promptQueue.some((prompt) => prompt.originId === "spawn-5") || store.getState().queueInFlight?.item.originId === "spawn-5").toBe(true);
  });

  it("dismiss removes only the named row; a replayed report cannot resurrect it; a new failure stays visible", () => {
    const store = setup();
    store.getState().applyHostMessage({ type: "background_children", children: [live(1), live(2), live(3)] });
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    fail(store, 1);
    fail(store, 2);
    store.getState().dismissFailedBackgroundChild("child-1");
    expect(store.getState().failedBackgroundChildren.map((c) => c.childSessionId)).toEqual(["child-2"]);
    fail(store, 1);
    expect(store.getState().failedBackgroundChildren.map((c) => c.childSessionId)).toEqual(["child-2"]);
    fail(store, 3);
    expect(store.getState().failedBackgroundChildren.map((c) => c.childSessionId)).toEqual(["child-2", "child-3"]);
    store.getState().dismissFailedBackgroundChild("missing");
    expect(store.getState().failedBackgroundChildren).toHaveLength(2);
  });

  it("a parent turn does not clear failed rows or the dismissed set; reset() clears both", () => {
    const store = setup();
    store.getState().applyHostMessage({ type: "background_children", children: [live(1), live(2)] });
    store.getState().applyHostMessage({ type: "background_children", children: [] });
    fail(store, 1);
    fail(store, 2);
    store.getState().dismissFailedBackgroundChild("child-1");
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "turn-1" });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event: { type: "turn_end", turn: 1, finishReason: "stop" } });
    store.getState().applyHostMessage({ type: "agent_event", turnId: "turn-1", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(store.getState().turn.status).toBe("idle");
    expect(store.getState().failedBackgroundChildren.map((c) => c.childSessionId)).toEqual(["child-2"]);
    expect(store.getState().dismissedFailedChildReports).toEqual(["spawn-1"]);
    store.getState().reset();
    expect(store.getState().failedBackgroundChildren).toEqual([]);
    expect(store.getState().dismissedFailedChildReports).toEqual([]);
  });
});

describe("projectHistoryToBlocks createdAt -> at", () => {
  it("projects createdAt onto user_text.at", () => {
    const blocks = projectHistoryToBlocks([
      { id: "u1", createdAt: 1_700_000_000_000, message: { role: "user", content: "hi" } },
    ]);
    expect(blocks[0]).toMatchObject({ kind: "user_text", at: 1_700_000_000_000 });
  });
  it("omits at when createdAt is not a positive number", () => {
    const blocks = projectHistoryToBlocks([{ id: "u2", createdAt: 0, message: { role: "user", content: "hi" } }]);
    expect(blocks[0]).not.toHaveProperty("at");
  });
});

describe("desktop store — provider-switch marker staging/persistence/replay", () => {
  function historyItems(): WireHistoryItem[] {
    return [
      { id: "h1", createdAt: 1, message: { role: "user", content: "hello" } },
      { id: "h2", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } },
    ];
  }
  function markerBlock(store: ReturnType<typeof createDesktopStore>) {
    return store.getState().transcript.find((b) => b.kind === "connection_changed");
  }

  it("host_ready -> staged marker -> session_history: no premature marker, then placed after the hydrated tail with preserved effort and supplied id", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().appendConnectionChanged({ id: "sw-1", fromLabel: "A", toLabel: "B", model: "m2", effortResetTo: "high" });
    // Staged — not rendered before the hydrated history boundary.
    expect(store.getState().transcript).toEqual([]);
    expect(store.getState().pendingConnectionChanges).toHaveLength(1);

    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    expect(store.getState().transcript.map((b) => b.kind)).toEqual(["user_text", "assistant_text", "connection_changed"]);
    const marker = markerBlock(store);
    expect(marker).toMatchObject({ id: "sw-1", fromLabel: "A", toLabel: "B", model: "m2", effortResetTo: "high" });
    // Persisted under the session with the tail anchor.
    expect(loadConnectionSwitches("s1")).toEqual([
      { id: "sw-1", fromLabel: "A", toLabel: "B", model: "m2", effortResetTo: "high", afterItemId: "h2" },
    ]);
    vi.unstubAllGlobals();
  });

  it("history already arrived -> append lands as last block, persists the h2 anchor and the same id", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    store.getState().appendConnectionChanged({ id: "sw-2", fromLabel: "A", toLabel: "C", model: "m3" });
    const transcript = store.getState().transcript;
    expect(transcript[transcript.length - 1]).toMatchObject({ kind: "connection_changed", id: "sw-2" });
    expect(loadConnectionSwitches("s1")).toEqual([{ id: "sw-2", fromLabel: "A", toLabel: "C", model: "m3", afterItemId: "h2" }]);
    vi.unstubAllGlobals();
  });

  it("staged flush persists labels/model/effort/id and mints restart-safe ids when none supplied", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().appendConnectionChanged({ id: "sw-a", fromLabel: "A", toLabel: "B", model: "m", effortResetTo: "low" });
    store.getState().appendConnectionChanged({ fromLabel: "B", toLabel: "C", model: "m" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    const persisted = loadConnectionSwitches("s1");
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toMatchObject({ id: "sw-a", fromLabel: "A", toLabel: "B", model: "m", effortResetTo: "low", afterItemId: "h2" });
    expect(persisted[1]!.id).not.toBe("sw-a");
    expect(persisted[1]!.id).not.toMatch(/^connection-changed:/);
    vi.unstubAllGlobals();
  });

  it("fresh-store replay places the h1-anchored marker between h1 and h2, and a null-anchor marker at the head; repeat is idempotent", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    const records: ConnectionSwitchRecord[] = [
      { id: "r-null", fromLabel: "X", toLabel: "A", model: "m0", afterItemId: null },
      { id: "r-h1", fromLabel: "A", toLabel: "B", model: "m1", afterItemId: "h1" },
    ];
    store.getState().insertConnectionChangedAt(records);
    expect(store.getState().transcript.map((b) => b.id)).toEqual(["r-null", "h1:0", "r-h1", "h2:0"]);
    // Idempotent replay (already-present ids skipped).
    store.getState().insertConnectionChangedAt(records);
    expect(store.getState().transcript.map((b) => b.id)).toEqual(["r-null", "h1:0", "r-h1", "h2:0"]);
  });

  it("public reset drops staging", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().appendConnectionChanged({ id: "sw-1", fromLabel: "A", toLabel: "B", model: "m" });
    expect(store.getState().pendingConnectionChanges).toHaveLength(1);
    store.getState().reset();
    expect(store.getState().pendingConnectionChanges).toEqual([]);
    expect(store.getState().transcript).toEqual([]);
  });

  it("restart then another switch: GENERATED distinct ids, both preserved after a third replay, each ordered at its actual anchor", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const { scheduler } = createManualScheduler();
    // "First life": switch after h1 (no supplied id — the store mints one).
    const first = createDesktopStore(scheduler);
    first.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const firstItems: WireHistoryItem[] = [historyItems()[0]!];
    first.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: firstItems, truncated: false });
    first.getState().appendConnectionChanged({ fromLabel: "A", toLabel: "B", model: "m1" });
    const oldId = loadConnectionSwitches("s1")[0]!.id;
    expect(oldId).not.toMatch(/^connection-changed:/);

    // "Restart": fresh store replays, then a live switch (also no id).
    const second = createDesktopStore(scheduler);
    second.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    second.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    second.getState().insertConnectionChangedAt(loadConnectionSwitches("s1"));
    second.getState().appendConnectionChanged({ fromLabel: "B", toLabel: "C", model: "m2" });
    const persisted = loadConnectionSwitches("s1");
    expect(persisted.map((r) => r.afterItemId)).toEqual(["h1", "h2"]);
    const [persistedOld, persistedNew] = persisted.map((r) => r.id);
    // Restart-minted ids are distinct (a collision would replay as one marker).
    expect(persistedNew).not.toBe(persistedOld);

    // A third replay restores both at their actual anchors without duplicating.
    const third = createDesktopStore(scheduler);
    third.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    third.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    third.getState().insertConnectionChangedAt(loadConnectionSwitches("s1"));
    expect(third.getState().transcript.map((b) => b.id)).toEqual(["h1:0", persistedOld, "h2:0", persistedNew]);
    vi.unstubAllGlobals();
  });

  it("multiple same-boundary records replay in chronological order, including the newest live marker already present; null and missing anchors order first", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    // The newest marker already live at replay time (post-hydration switch).
    store.getState().appendConnectionChanged({ id: "live", fromLabel: "B", toLabel: "C", model: "m2" });
    store.getState().insertConnectionChangedAt([
      { id: "old-1", fromLabel: "X", toLabel: "A", model: "m0", afterItemId: null },
      { id: "old-2", fromLabel: "A", toLabel: "B", model: "m1", afterItemId: "h2" },
      { id: "old-3", fromLabel: "A", toLabel: "B", model: "m1b", afterItemId: "h2" },
      { id: "old-4", fromLabel: "?", toLabel: "?", model: "m", afterItemId: "nope" },
      { id: "live", fromLabel: "B", toLabel: "C", model: "m2", afterItemId: "h2" },
    ]);
    expect(store.getState().transcript.map((b) => b.id)).toEqual([
      "old-1",
      "old-4",
      "h1:0",
      "h2:0",
      "old-2",
      "old-3",
      "live",
    ]);
  });

  it("incremental same-boundary replay: a later replay's newer record lands AFTER an already-restored older record (h1 anchor)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    const a: ConnectionSwitchRecord = { id: "a", fromLabel: "X", toLabel: "A", model: "m", afterItemId: "h1" };
    const b: ConnectionSwitchRecord = { id: "b", fromLabel: "A", toLabel: "B", model: "m", afterItemId: "h1" };
    // First replay saw only the older record; the second learns about `b` too.
    store.getState().insertConnectionChangedAt([a]);
    expect(store.getState().transcript.map((r) => r.id)).toEqual(["h1:0", "a", "h2:0"]);
    store.getState().insertConnectionChangedAt([a, b]);
    expect(store.getState().transcript.map((r) => r.id)).toEqual(["h1:0", "a", "b", "h2:0"]);
    // Idempotent repeat.
    store.getState().insertConnectionChangedAt([a, b]);
    expect(store.getState().transcript.map((r) => r.id)).toEqual(["h1:0", "a", "b", "h2:0"]);
  });

  it("incremental same-boundary replay at the null (head) boundary keeps chronological order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    const a: ConnectionSwitchRecord = { id: "a", fromLabel: "X", toLabel: "A", model: "m", afterItemId: null };
    const b: ConnectionSwitchRecord = { id: "b", fromLabel: "A", toLabel: "B", model: "m", afterItemId: null };
    store.getState().insertConnectionChangedAt([a]);
    store.getState().insertConnectionChangedAt([a, b]);
    expect(store.getState().transcript.map((r) => r.id)).toEqual(["a", "b", "h1:0", "h2:0"]);
  });

  it("incremental same-boundary replay at a missing/truncated anchor (earliest visible boundary) keeps chronological order", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items: historyItems(), truncated: false });
    const a: ConnectionSwitchRecord = { id: "a", fromLabel: "X", toLabel: "A", model: "m", afterItemId: "h-cut" };
    const b: ConnectionSwitchRecord = { id: "b", fromLabel: "A", toLabel: "B", model: "m", afterItemId: "h-cut" };
    store.getState().insertConnectionChangedAt([a]);
    store.getState().insertConnectionChangedAt([a, b]);
    expect(store.getState().transcript.map((r) => r.id)).toEqual(["a", "b", "h1:0", "h2:0"]);
  });

  it("a non-rendering tool-item anchor resolves to the preceding visible boundary; a truncated (cut) anchor resolves to the earliest visible boundary", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    const items: WireHistoryItem[] = [
      { id: "h1", createdAt: 1, message: { role: "user", content: "hello" } },
      { id: "h2", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
      {
        id: "h3",
        createdAt: 3,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "c1", toolName: "Bash", input: {} }],
        },
      },
      {
        id: "h4",
        createdAt: 4,
        message: { role: "tool", content: [{ type: "tool_result", toolCallId: "c1", toolName: "Bash", status: "success", text: "" }] },
      },
    ];
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s1", items, truncated: true });
    // Anchored on the non-rendering tool item h4 -> after the nearest
    // preceding rendered boundary (h3's tool_call block).
    store.getState().insertConnectionChangedAt([{ id: "after-tool", fromLabel: "A", toLabel: "B", model: "m", afterItemId: "h4" }]);
    // Anchored on an item the truncated snapshot no longer contains -> earliest visible boundary.
    store.getState().insertConnectionChangedAt([{ id: "cut", fromLabel: "A", toLabel: "B", model: "m", afterItemId: "h-cut" }]);
    const ids = store.getState().transcript.map((b) => b.id);
    expect(ids[0]).toBe("cut");
    expect(ids.indexOf("after-tool")).toBe(ids.length - 1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// notification-to-feed: real translator-produced events fed through
// the production `agent_event` envelope. Proves the reducer accepts the new
// collab/generic vocabulary without weakening the foreign-turn guard.
// ───────────────────────────────────────────────────────────────────────────
describe("desktop store — Codex collab feed", () => {
  const THREAD = "codex-thread";
  const spawnItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: "collabAgentToolCall",
    id: "spawn-1",
    tool: "spawnAgent",
    senderThreadId: THREAD,
    receiverThreadIds: ["child-1"],
    status: "inProgress",
    agentsStates: { "child-1": { status: "running" } },
    prompt: "do work",
    model: "gpt-native",
    ...overrides,
  });
  const waitItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: "collabAgentToolCall",
    id: "wait-1",
    tool: "wait",
    senderThreadId: THREAD,
    receiverThreadIds: ["child-1"],
    status: "completed",
    agentsStates: { "child-1": { status: "completed", message: "done" } },
    ...overrides,
  });
  const startedN = (turnId: string, item: Record<string, unknown>) => ({ method: "item/started", params: { threadId: THREAD, turnId, item } });
  const completedN = (turnId: string, item: Record<string, unknown>) => ({ method: "item/completed", params: { threadId: THREAD, turnId, item } });

  function boot(turnId: string) {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId });
    return store;
  }
  function feed(store: ReturnType<typeof boot>, turnId: string, events: readonly unknown[]): void {
    for (const event of events) store.getState().applyHostMessage({ type: "agent_event", turnId, event } as never);
  }
  const cardBlocks = (store: ReturnType<typeof boot>, toolCallId: string) =>
    store.getState().transcript.filter((block) => block.kind === "tool_call" && block.toolCallId === toolCallId);
  const card = (store: ReturnType<typeof boot>, toolCallId: string) => {
    const block = cardBlocks(store, toolCallId)[0];
    if (block === undefined || block.kind !== "tool_call") throw new Error(`no tool_call block for ${toolCallId}`);
    return block;
  };

  it("reduces a spawn into ONE transcript Agent block with persona/description/requested model/engine and visible running activity; the outer tool_result leaves subagent.final null", () => {
    const store = boot("turn-1");
    const translator = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1 });
    feed(store, "turn-1", translator.onNotification(startedN("turn-1", spawnItem())));
    feed(store, "turn-1", translator.onNotification(completedN("turn-1", spawnItem({ status: "completed" }))));

    const block = card(store, "spawn-1");
    expect(block.toolName).toBe("Agent");
    expect(block.input).toEqual({ prompt: "do work", model: "gpt-native" });
    expect(block.subagent).toMatchObject({ agentType: "codex subagent", description: "do work", model: "gpt-native", engine: "codex", final: null });
    expect(block.subagent!.activity.length).toBeGreaterThan(0);
    expect(cardBlocks(store, "spawn-1")).toHaveLength(1);
  });

  it("restores sidebar activity when Codex first observes the child after the spawn call was interrupted", () => {
    const store = boot("turn-1");
    const collab = new CollabAgentCardIndex();
    const first = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1, collab });
    feed(store, "turn-1", first.onNotification(startedN("turn-1", spawnItem({ agentsStates: {} }))));
    feed(store, "turn-1", first.finishTerminal("cancelled"));
    expect(store.getState().liveSubagents.size).toBe(0);

    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "turn-2" });
    const next = new TurnTranslator({ threadId: THREAD, turnId: "turn-2", turn: 2, collab });
    feed(store, "turn-2", next.onNotification(startedN("turn-2", waitItem({
      status: "inProgress", agentsStates: { "child-1": { status: "running" } },
    }))));
    expect([...store.getState().liveSubagents]).toEqual(["spawn-1"]);
    feed(store, "turn-2", next.onNotification(completedN("turn-2", waitItem())));
    expect(store.getState().liveSubagents.size).toBe(0);
  });

  it("patches the ORIGINAL turn-1 Agent block from turn-2 wait events without duplicating it, and gives wait its own card (no foreign-turn exception)", () => {
    const index = new CollabAgentCardIndex();
    const store = boot("turn-1");
    const turn1 = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1, collab: index });
    feed(store, "turn-1", turn1.onNotification(startedN("turn-1", spawnItem())));
    feed(store, "turn-1", turn1.onNotification(completedN("turn-1", spawnItem({ status: "completed" }))));
    expect(card(store, "spawn-1").subagent).toMatchObject({ final: null });

    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "turn-2" });
    const turn2 = new TurnTranslator({ threadId: THREAD, turnId: "turn-2", turn: 2, collab: index });
    feed(store, "turn-2", turn2.onNotification(completedN("turn-2", waitItem())));

    const agentBlock = card(store, "spawn-1");
    expect(agentBlock.subagent).toMatchObject({ final: { status: "completed" }, model: "gpt-native" });
    expect(cardBlocks(store, "spawn-1")).toHaveLength(1);
    expect(card(store, "wait-1").toolName).toBe("codex:collab:wait");
  });

  it("does not admit a turn-2 observation under a stale envelope (guard preserved)", () => {
    const index = new CollabAgentCardIndex();
    const store = boot("turn-1");
    const turn1 = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1, collab: index });
    feed(store, "turn-1", turn1.onNotification(startedN("turn-1", spawnItem())));
    feed(store, "turn-1", turn1.onNotification(completedN("turn-1", spawnItem({ status: "completed" }))));
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "turn-2" });
    const turn2 = new TurnTranslator({ threadId: THREAD, turnId: "turn-2", turn: 2, collab: index });
    // Wrong envelope: the events are named for turn-2 but carry the turn-1 id.
    feed(store, "turn-1", turn2.onNotification(completedN("turn-2", waitItem())));
    expect(card(store, "spawn-1").subagent).toMatchObject({ final: null });
    expect(cardBlocks(store, "wait-1")).toHaveLength(0);
  });

  it("a failed spawn with no observed child ends the region honestly and a missing model stays absent", () => {
    const store = boot("turn-1");
    const translator = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1 });
    feed(store, "turn-1", translator.onNotification(startedN("turn-1", spawnItem({ prompt: "x", model: null, agentsStates: {} }))));
    feed(store, "turn-1", translator.onNotification(completedN("turn-1", spawnItem({ prompt: "x", model: null, status: "failed", agentsStates: {} }))));
    const block = card(store, "spawn-1");
    expect(block.subagent).toMatchObject({ final: { status: "error" }, model: null });
  });

  it("multi-receiver mixed states do not settle early in the feed", () => {
    const store = boot("turn-1");
    const translator = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1 });
    feed(store, "turn-1", translator.onNotification(startedN("turn-1", spawnItem({ receiverThreadIds: ["a", "b"], agentsStates: { a: { status: "running" } } }))));
    feed(store, "turn-1", translator.onNotification(completedN("turn-1", spawnItem({ receiverThreadIds: ["a", "b"], status: "completed", agentsStates: { a: { status: "completed" }, b: { status: "running" } } }))));
    expect(card(store, "spawn-1").subagent).toMatchObject({ final: null });
  });

  it("projected generic/unknown/image/sleep/unmapped events reach real blocks with actual input and completion text; bookkeeping does not", () => {
    const store = boot("turn-1");
    const translator = new TurnTranslator({ threadId: THREAD, turnId: "turn-1", turn: 1 });

    feed(store, "turn-1", translator.onNotification(completedN("turn-1", { type: "futureThing", id: "u1", text: "hello", status: "weird" })));
    const unknown = card(store, "u1");
    expect(unknown.toolName).toBe("codex:futureThing");
    expect(unknown.input).toEqual({ text: "hello", status: "weird" });
    expect(unknown.modelText).toContain("weird");

    feed(store, "turn-1", translator.onNotification(completedN("turn-1", { type: "sleep", id: "s1", durationMs: 1500 })));
    expect(card(store, "s1").input).toEqual({ durationMs: 1500 });

    feed(store, "turn-1", translator.onNotification(completedN("turn-1", { type: "imageView", id: "img-1", path: "/tmp/a.png" })));
    expect(card(store, "img-1").input).toEqual({ path: "/tmp/a.png" });

    feed(store, "turn-1", translator.onNotification(startedN("turn-1", { type: "subAgentActivity", id: "mark-1", agentThreadId: "ghost", agentPath: "/g", kind: "interacted" })));
    expect(card(store, "mark-1").toolName).toBe("codex:subAgentActivity");

    feed(store, "turn-1", translator.onNotification(startedN("turn-1", { type: "reasoning", id: "r1" })));
    feed(store, "turn-1", translator.onNotification(completedN("turn-1", { type: "reasoning", id: "r1", status: "completed" })));
    expect(cardBlocks(store, "r1")).toHaveLength(0);
  });
});

/**
 * the durable provider-usage audit slice. The
 * session_checkpoint.usageAudit field REPLACE-merges lastStep/totals/
 * totalSteps (list survives); the usage_audit reply sets the list; the
 * host_ready reset (performReset) restores the initial shape.
 */
describe("desktop store — provider usage audit", () => {
  const { scheduler } = { scheduler: { schedule: () => {} } as FrameScheduler };

  const auditStep = {
    turnId: "t1",
    step: 1,
    createdAt: 1000,
    model: "m1",
    reasoningEffort: "low",
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
    finishReason: "stop",
    transportRetries: 0,
  };

  const totals = { input: 10, output: 4, total: 14, stepsReported: 1, stepsWithCache: 0 };

  it("fresh store: usageAudit starts at the initial empty shape", () => {
    const store = createDesktopStore(scheduler);
    expect(store.getState().usageAudit).toEqual({ lastStep: null, totals: null, totalSteps: 0, list: null });
  });

  it("session_checkpoint with usageAudit REPLACEs lastStep/totals/totalSteps and keeps list", () => {
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "usage_audit", steps: [auditStep], totals });
    expect(store.getState().usageAudit.list).toEqual([auditStep]);
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      usageAudit: { lastStep: auditStep, totals, totalSteps: 1 },
    });
    expect(store.getState().usageAudit).toEqual({ lastStep: auditStep, totals, totalSteps: 1, list: [auditStep] });
  });

  it("session_checkpoint WITHOUT the field changes nothing", () => {
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "session_checkpoint" });
    expect(store.getState().usageAudit).toEqual({ lastStep: null, totals: null, totalSteps: 0, list: null });
  });

  it("usage_audit message sets the list newest-first as delivered; a null totals keeps the prior", () => {
    const store = createDesktopStore(scheduler);
    const newer = { ...auditStep, step: 2, createdAt: 2000 };
    store.getState().applyHostMessage({ type: "usage_audit", steps: [newer, auditStep], totals });
    expect(store.getState().usageAudit.list).toEqual([newer, auditStep]);
    expect(store.getState().usageAudit.lastStep).toEqual(newer); // the reply refreshes the stale checkpoint lastStep
    expect(store.getState().usageAudit.totals).toEqual(totals);
    store.getState().applyHostMessage({ type: "usage_audit", steps: [newer], totals: null });
    expect(store.getState().usageAudit.list).toEqual([newer]);
    expect(store.getState().usageAudit.totals).toEqual(totals); // kept
  });

  it("host_ready (performReset path) restores the initial shape", () => {
    const store = createDesktopStore(scheduler);
    store.getState().applyHostMessage({ type: "usage_audit", steps: [auditStep], totals });
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      usageAudit: { lastStep: auditStep, totals, totalSteps: 1 },
    });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(store.getState().usageAudit).toEqual({ lastStep: null, totals: null, totalSteps: 0, list: null });
  });
});

// ---------------------------------------------------------------------------
// (+ rework) — user_injected & the pendingSteer
// lifecycle: the injected frame renders as an ordinary user_text bubble
// (visually distinct from the queue pill), the OLDEST pendingSteer retires
// FIFO on delivery, and loop_end re-queues this tab's OWN undelivered UI
// steers into the prompt queue (never dropped) while CHILD-surface steers
// survive untouched (they deliver at their own next turn_started
// regression the rework must not reintroduce).

describe("— user_injected & pendingSteer lifecycle", () => {
  /** Synchronous-flush store, host_ready'd, with a RUNNING turn (turn guard admits events). */
  function runningStore(): ReturnType<typeof createDesktopStore> {
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    return store;
  }

  it("user_injected appends a user_text block and retires ONLY the matching UI-owned pending steer", () => {
    const store = runningStore();
    // r-child: a child-surface steer (not UI-owned) — must survive.
    store.getState().recordPendingSteer("r-child", "child-held", undefined, { text: "child-held", images: [] });
    store.getState().recordPendingSteer("r1", "STEER!", undefined, { text: "STEER!", images: [] });
    store.getState().markUiSteer("r1");
    store.getState().recordPendingSteer("r2", "held-second", undefined, { text: "held-second", images: [] });
    store.getState().markUiSteer("r2");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      step: 1,
      event: { type: "user_injected", step: 1, text: "STEER!" },
    });

    const tail = store.getState().transcript.at(-1);
    expect(tail).toMatchObject({ kind: "user_text", text: "STEER!" });
    expect((tail as { id?: string }).id).toContain("injected:");
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r-child", "r2"]);
    expect(store.getState().uiSteerPending).toEqual(["r2"]);
  });

  it("a user_injected with no matching UI steer (automation steerPrompt) renders but retires nothing", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "mine", undefined, { text: "mine", images: [] });
    store.getState().markUiSteer("r1");
    store.getState().applyHostMessage({
      type: "agent_event", turnId: "t1", step: 1,
      event: { type: "user_injected", step: 1, text: "from automation" },
    });
    expect(store.getState().transcript.at(-1)).toMatchObject({ kind: "user_text", text: "from automation" });
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r1"]);
  });

  it("FIFO: several user_injected events pop the pending steers in order", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "first", undefined, { text: "first", images: [] });
    store.getState().markUiSteer("r1");
    store.getState().recordPendingSteer("r2", "second", undefined, { text: "second", images: [] });
    store.getState().markUiSteer("r2");

    store.getState().applyHostMessage({
      type: "agent_event", turnId: "t1", step: 1,
      event: { type: "user_injected", step: 1, text: "first" },
    });
    store.getState().applyHostMessage({
      type: "agent_event", turnId: "t1", step: 1,
      event: { type: "user_injected", step: 1, text: "second" },
    });

    expect(store.getState().pendingSteers).toEqual([]);
    const texts = store.getState().transcript.filter((b) => b.kind === "user_text").map((b) => (b as { text: string }).text);
    expect(texts).toEqual(["first", "second"]);
  });

  it("loop_end re-queues ONLY this tab's own UI steers — child-surface steers survive (regression)", () => {
    const store = runningStore();
    // r-ui is a UI steer (steer_message on a core session); r-child belongs to
    // a child surface (user_message through the host steer queue — delivers at
    // its own next turn_started, NOT at this loop_end).
    store.getState().recordPendingSteer("r-ui", "held-ui", undefined, { text: "held-ui", images: [] });
    store.getState().markUiSteer("r-ui");
    store.getState().recordPendingSteer("r-child", "held-child", undefined, { text: "held-child", images: [] });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "loop_end", reason: "completed", turns: 1 },
    });

    expect(store.getState().turn.status).toBe("idle");
    // The UI steer was NOT dropped: it moved into the prompt queue.
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["held-ui"]);
    expect(store.getState().uiSteerPending).toEqual([]);
    // The child-surface steer is untouched — it still delivers at its own
    // next turn_started (the pre-4110 contract).
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r-child"]);
  });

  it("loop_end after delivery re-queues nothing (a delivered steer is fully retired)", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "held", undefined, { text: "held", images: [] });
    store.getState().markUiSteer("r1");
    store.getState().applyHostMessage({
      type: "agent_event", turnId: "t1", step: 1,
      event: { type: "user_injected", step: 1, text: "held" },
    });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "loop_end", reason: "completed", turns: 1 },
    });
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().pendingSteers).toEqual([]);
  });

  it("steer_requeued moves the pending UI steer into the queue head; unknown ids are no-ops", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "held", undefined, { text: "held", images: [] });
    store.getState().markUiSteer("r1");

    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r1", reason: "core turn ended before injection" });

    expect(store.getState().pendingSteers).toEqual([]);
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["held"]);
    expect(store.getState().notice?.kind).toBe("steer_requeued");

    // A duplicate for an already-re-queued id must not double-send.
    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r1", reason: "again" });
    expect(store.getState().promptQueue).toHaveLength(1);
  });

  it("a user_injected from a stale turnId is dropped by the existing turn guard — no block, no pop", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "held", undefined, { text: "held", images: [] });

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t-stale",
      step: 1,
      event: { type: "user_injected", step: 1, text: "GHOST" },
    });

    expect(store.getState().transcript.filter((b) => b.kind === "user_text")).toHaveLength(0);
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r1"]);
  });

  it("a steer_requeued arriving AFTER the next turn_started still re-queues (pre-loop race)", () => {
    const store = runningStore();
    store.getState().recordPendingSteer("r1", "early", undefined, { text: "early", images: [] });
    store.getState().markUiSteer("r1");
    // The host started the turn before it answered the steer (busy, loop not yet active).
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-2", turnId: "t2" });
    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r1", reason: "No active core turn" });
    expect(store.getState().pendingSteers).toEqual([]);
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["early"]);
  });

  it("a local-supervisor-ui agent_message (the Codex steer route) still renders its delivery block — codex unchanged", () => {
    const store = runningStore();
    store.getState().applyHostMessage({
      type: "agent_message",
      delivery: {
        envelope: { messageId: "r1", sender: "local-supervisor-ui", recipientSessionId: "s1", kind: "agent_message", payload: "MY STEER", mode: "steer", createdAt: "2026-01-01T00:00:00.000Z" },
        state: "acknowledged",
        detail: "app-server accepted input for turn x; model application unverified",
      },
    });
    const block = store.getState().transcript.find((b) => (b as { id?: string }).id === "agent-message:r1");
    expect((block as { text: string } | undefined)?.text).toContain("Delivery: acknowledged");
  });

  it("host_ready with steering sets the field; a legacy host_ready without it leaves steering null", () => {
    const withSteering = createDesktopStore({ schedule: (fn) => fn() });
    withSteering.getState().applyHostMessage({
      type: "host_ready",
      workspace: "/ws",
      mode: "build",
      model: "m1",
      sessionId: "s1",
      steering: { supported: true, ready: false },
    } as HostToUiMessage);
    expect(withSteering.getState().steering).toEqual({ supported: true, ready: false });

    const legacy = createDesktopStore({ schedule: (fn) => fn() });
    legacy.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    expect(legacy.getState().steering).toBeNull();
  });

  // ── cross-review F1/F2/F3/F4 (2026-10-24): reconnect/replay honesty ──

  it("F1: a ring-replayed user_injected whose step is durably covered does NOT duplicate the hydrated bubble", () => {
    // Reconnect shape: fresh store -> host_ready -> session_history carries the
    // injected frame as a durable user item stamped {turnId: t1, step: 1} (the
    // loop's seam stamps the frame with the SAME afterStep as the event) ->
    // replayed turn_started re-arms the turn -> the ring replays the
    // agent_event{user_injected} envelope (envelope step 2 — the FOLLOWING
    // model step; the event's own step is 1). The hydrated user_text block
    // owns the rendering; the replayed event must not append a twin.
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        { id: "u1", createdAt: 1, turnId: "t1", step: 0, message: { role: "user", content: "go" } },
        { id: "u2", createdAt: 2, turnId: "t1", step: 1, message: { role: "user", content: "STEER!" } },
      ] as WireHistoryItem[],
    });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      step: 2,
      event: { type: "user_injected", step: 1, text: "STEER!" },
    });
    const texts = store.getState().transcript.filter((b) => b.kind === "user_text").map((b) => (b as { text: string }).text);
    expect(texts.filter((t) => t === "STEER!")).toHaveLength(1);
  });

  it("F2: steer_requeued with text survives a renderer reload (unknown requestId after performReset)", () => {
    // The reload shape: a NEW store applies the reconnect cascade. The replay
    // ring re-fires steer_requeued for a steer whose pendingSteers entry died
    // with the old renderer. The message now carries the text (protocol fix),
    // so the text is recovered into the prompt queue — never lost.
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r-lost", reason: "core turn ended before injection", text: "PENDING STEER TEXT" });
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["PENDING STEER TEXT"]);
  });

  it("F2: a legacy steer_requeued without text on an unknown requestId stays a no-op (old-host compat)", () => {
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r-legacy", reason: "core turn ended before injection" });
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().notice).toBeNull();
  });

  it("F3: session_checkpoint pendingSteers restores the pending-steer rows on a reconnected store", () => {
    // The host ships this-tab's undelivered UI steers on every ui_ready (the
    // same per-connect discipline as pending_prompt). A reconnected renderer
    // re-renders its pending-steer rows instead of showing nothing until the
    // seam flushes.
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      liveTurnId: "t1",
      pendingSteers: [{ requestId: "r1", text: "held-1" }, { requestId: "r2", text: "held-2" }],
    } as HostToUiMessage);
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r1", "r2"]);
    expect(store.getState().uiSteerPending).toEqual(["r1", "r2"]);
    // Delivery still retires them in FIFO order (the restored rows ride the
    // same user_injected retire path as live-sent ones).
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      step: 1,
      event: { type: "user_injected", step: 1, text: "held-1" },
    });
    expect(store.getState().pendingSteers.map((s) => s.requestId)).toEqual(["r2"]);
    expect(store.getState().uiSteerPending).toEqual(["r2"]);
  });

  it("F1: a steer_requeued WITH text arriving after loop_end's re-queue does not enqueue twice (Stop race)", () => {
    // The Stop-race shape (host session.test.ts:1105): the turn ends before
    // the seam flushes, so loop_end re-queues the pending steer — and the
    // engine's steer promise rejects a microtask later, making the host emit
    // steer_requeued (now carrying text per F2) for the SAME requestId. The
    // recovery path must recognize the id as already re-queued (exactly one
    // queue item — never two next-turn sends of the same words).
    const store = runningStore();
    store.getState().recordPendingSteer("r-stop", "STOP-RACED", undefined, { text: "STOP-RACED", images: [] });
    store.getState().markUiSteer("r-stop");

    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      event: { type: "loop_end", reason: "cancelled", turns: 1 },
    });
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["STOP-RACED"]);

    store.getState().applyHostMessage({
      type: "steer_requeued",
      requestId: "r-stop",
      reason: "core turn ended before injection",
      text: "STOP-RACED",
    });

    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["STOP-RACED"]);
    expect(store.getState().pendingSteers).toEqual([]);
    expect(store.getState().uiSteerPending).toEqual([]);
  });

  it("F1: a steer_requeued WITH text arriving after steer_requeued's pending-entry re-queue does not enqueue twice", () => {
    // The same race through the OTHER re-queue site: the host answered the
    // steer first (steer_requeued without a pending-entry miss — the ordinary
    // path re-queues via requeuePendingSteer), and a replayed duplicate
    // carrying text must not add a second queue item.
    const store = runningStore();
    store.getState().recordPendingSteer("r-s", "ONCE-ONLY", undefined, { text: "ONCE-ONLY", images: [] });
    store.getState().markUiSteer("r-s");

    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r-s", reason: "No active core turn" });
    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["ONCE-ONLY"]);

    store.getState().applyHostMessage({
      type: "steer_requeued",
      requestId: "r-s",
      reason: "core turn ended before injection",
      text: "ONCE-ONLY",
    });

    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["ONCE-ONLY"]);
  });

  it("F2: LIVE user_injected renders when the injected step is covered ONLY by assistant/tool items (reload mid-step)", () => {
    // The reload-mid-step shape (opus2 F2): step 1's assistant+tool items are
    // already durable (the tool was running when the renderer reloaded), but
    // the seam never flushed — no durable user item at {turnId, step 1} — and
    // the seam NOW flushes live. durableSteps contains t1:1 (the assistant
    // item registered it), yet step coverage is NOT evidence the injected
    // USER frame itself is hydrated: suppressing the append would retire the
    // pending row while rendering NOTHING (the message vanishes until the
    // next reload). The bubble must render.
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({
      type: "session_history",
      sessionId: "s1",
      truncated: false,
      items: [
        { id: "u1", createdAt: 1, turnId: "t1", step: 0, message: { role: "user", content: "go" } },
        { id: "a1", createdAt: 2, turnId: "t1", step: 1, message: { role: "assistant", content: [{ type: "text", text: "working" }] } },
        { id: "tool1", createdAt: 3, turnId: "t1", step: 1, message: { role: "tool", content: [{ type: "tool_result", toolCallId: "c1", status: "ok", text: "" }] } },
      ] as WireHistoryItem[],
    });
    // The reconnecting store restored its pending steer from the checkpoint…
    store.getState().applyHostMessage({
      type: "session_checkpoint",
      liveTurnId: "t1",
      pendingSteers: [{ requestId: "r-live", text: "LIVE STEER" }],
    } as HostToUiMessage);
    // …the replayed turn_started re-arms the turn guard…
    store.getState().applyHostMessage({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    // …and the LIVE seam flush arrives (the frame only NOW becomes durable).
    store.getState().applyHostMessage({
      type: "agent_event",
      turnId: "t1",
      step: 2,
      event: { type: "user_injected", step: 1, text: "LIVE STEER" },
    });
    const texts = store.getState().transcript.filter((b) => b.kind === "user_text").map((b) => (b as { text: string }).text);
    expect(texts.filter((t) => t === "LIVE STEER")).toHaveLength(1);
    expect(store.getState().pendingSteers).toEqual([]);
  });

  it("F4: steer_requeued appends at the queue TAIL — an ordinary queued prompt typed earlier sends first", () => {
    const store = runningStore();
    // A was typed while running (queue); S was sent as a steer AFTER A.
    store.getState().enqueuePrompt({ text: "A-first", images: [] });
    store.getState().recordPendingSteer("r-s", "S-later", undefined, { text: "S-later", images: [] });
    store.getState().markUiSteer("r-s");

    store.getState().applyHostMessage({ type: "steer_requeued", requestId: "r-s", reason: "core turn ended before injection" });

    expect(store.getState().promptQueue.map((q) => q.text)).toEqual(["A-first", "S-later"]);
  });
});
// core-loop provider_quota — the REPLACE-semantics
// slot shared with engine_quota, plus the live projection onto the global
// settings-store snapshot's matching connection lastQuota.
describe("desktop store — provider_quota", () => {
  function quotaEvent(
    baseUrl: string,
    usedPercent: number,
    sources: string[] = ["x-ratelimit-requests-remaining"],
    primarySource: string | undefined = sources[0],
  ) {
    return {
      type: "agent_event" as const,
      turnId: "t1",
      event: {
        type: "provider_quota" as const,
        quota: { primary: { usedPercent }, primarySource, sources },
        baseUrl,
      },
    };
  }

  it("replaces state.quota from the provider_quota agent event", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    store.getState().applyHostMessage(quotaEvent("https://api.z.ai/api/anthropic", 80));
    const quota = store.getState().quota;
    expect(quota?.primary).toEqual({ usedPercent: 80 });
    expect(typeof quota?.observedAt).toBe("string");
  });

  it("updates the matching connection's lastQuota in the settings snapshot (exact unique baseUrl on an unpinned tab)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    // Seed the global settings store's snapshot with a matching connection.
    useSettingsStore.setState({
      snapshot: {
        settings: {
          version: 2,
          provider: {
            connections: [
              { id: "c1", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic", lastQuota: { usedPercent: 10, observedAt: "2026-10-20T00:00:00.000Z", source: "old" } },
              { id: "c2", providerId: "openai", baseUrl: "https://api.openai.com/v1" },
            ],
          },
        } as never,
        secrets: [],
        providerReady: true,
        envOverrides: [],
        readOnly: false,
      },
    });

    store.getState().applyHostMessage(quotaEvent("https://api.z.ai/api/anthropic/", 80));

    const connections = useSettingsStore.getState().snapshot?.settings.provider.connections;
    expect(connections?.[0]?.lastQuota?.usedPercent).toBe(80);
    expect(connections?.[0]?.lastQuota?.source).toBe("x-ratelimit-requests-remaining");
    // Sibling untouched.
    expect(connections?.[1]?.lastQuota).toBeUndefined();
  });

  // cross-review A1: the persisted source follows the PRIMARY
  // window's family, not the first family listed in `sources`.
  it("persists the primary window's header source, not sources[0] (requests listed first, tokens tightest)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    useSettingsStore.setState({
      snapshot: {
        settings: {
          version: 2,
          provider: { connections: [{ id: "c1", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" }] },
        } as never,
        secrets: [],
        providerReady: true,
        envOverrides: [],
        readOnly: false,
      },
    });
    store.getState().applyHostMessage(
      quotaEvent(
        "https://api.z.ai/api/anthropic",
        90,
        ["x-ratelimit-requests-limit", "x-ratelimit-requests-remaining", "x-ratelimit-tokens-limit", "x-ratelimit-tokens-remaining"],
        "x-ratelimit-tokens-limit",
      ),
    );
    const connections = useSettingsStore.getState().snapshot?.settings.provider.connections;
    expect(connections?.[0]?.lastQuota?.source).toBe("x-ratelimit-tokens-limit");
  });

  it("a pinned tab paints ITS connection only — never a sibling on the same host (two keys, one provider)", () => {
    const store = createDesktopStore();
    store.getState().setPinnedConnection({ connectionId: "c2", providerId: "zai" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    useSettingsStore.setState({
      snapshot: {
        settings: {
          version: 2,
          provider: {
            connections: [
              { id: "c1", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" },
              { id: "c2", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" },
            ],
          },
        } as never,
        secrets: [],
        providerReady: true,
        envOverrides: [],
        readOnly: false,
      },
    });
    store.getState().applyHostMessage(quotaEvent("https://api.z.ai/api/anthropic", 40));
    const connections = useSettingsStore.getState().snapshot?.settings.provider.connections;
    expect(connections?.[0]?.lastQuota).toBeUndefined();
    expect(connections?.[1]?.lastQuota?.usedPercent).toBe(40);
  });

  it("an unpinned tab with two connections on the same baseUrl paints neither (no guessing)", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    useSettingsStore.setState({
      snapshot: {
        settings: {
          version: 2,
          provider: {
            connections: [
              { id: "c1", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" },
              { id: "c2", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" },
            ],
          },
        } as never,
        secrets: [],
        providerReady: true,
        envOverrides: [],
        readOnly: false,
      },
    });
    store.getState().applyHostMessage(quotaEvent("https://api.z.ai/api/anthropic", 40));
    const connections = useSettingsStore.getState().snapshot?.settings.provider.connections;
    expect(connections?.every((c) => c.lastQuota === undefined)).toBe(true);
  });

  it("leaves connections untouched for an unknown provider base URL (defensive) but still sets quota", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    useSettingsStore.setState({
      snapshot: {
        settings: {
          version: 2,
          provider: { connections: [{ id: "c1", providerId: "zai", baseUrl: "https://api.z.ai/api/anthropic" }] },
        } as never,
        secrets: [],
        providerReady: true,
        envOverrides: [],
        readOnly: false,
      },
    });

    store.getState().applyHostMessage(quotaEvent("https://api.kimi.com/v1", 95));
    expect(store.getState().quota?.primary).toEqual({ usedPercent: 95 });
    expect(useSettingsStore.getState().snapshot?.settings.provider.connections[0]?.lastQuota).toBeUndefined();
  });

  // follow-up (brief step 3): the previous version of this test
  // simulated main's write by hand-writing a refreshed snapshot into the
  // store (`setState`) — it pinned nothing about the wiring that PRODUCES the
  // reload. This one drives the real chain end to end: main's post-write ping
  // arrives on the bridge's `onProviderQuotaChanged` channel,
  // `subscribeProviderQuota` turns it into a fresh `settings.get()`, and the
  // snapshot the bridge returns (built by main from the PERSISTED document)
  // replaces the live in-memory paint wholesale — same line, no flicker.
  //
  // The singleton store resolves its bridge lazily through
  // `globalThis.window` (settings-store.ts's `realBridge()`), so the fake is
  // seated there for the span of this test and restored in `finally` — the
  // exact injection point that lazy-resolution discipline exists for.
  it("main's post-write ping drives the snapshot reload that re-shows the persisted line (no flicker)", async () => {
    const store = createDesktopStore();
    store.getState().setPinnedConnection({ connectionId: "c1", providerId: "zai" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    const baseUrl = "https://api.z.ai/api/anthropic";
    const snapshotWithoutLine = () => ({
      settings: {
        version: 2,
        provider: { connections: [{ id: "c1", providerId: "zai", baseUrl }] },
      } as never,
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
    });
    // What main's `settings.get` returns AFTER its throttled write landed:
    // the persisted document, quota line included. It carries `resetsAt`,
    // which the live in-memory paint never had — so asserting it below proves
    // the reload really came from the persisted snapshot, not from the paint.
    const snapshotWithPersistedLine = () => ({
      settings: {
        version: 2,
        provider: {
          connections: [
            {
              id: "c1",
              providerId: "zai",
              baseUrl,
              lastQuota: {
                usedPercent: 80,
                resetsAt: 1_789_999_999,
                observedAt: "2026-10-24T00:00:00.000Z",
                source: "x-ratelimit-requests-remaining",
              },
            },
          ],
        },
      } as never,
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
    });

    let ping: (() => void) | undefined;
    const get = vi.fn().mockResolvedValueOnce(snapshotWithoutLine()).mockResolvedValueOnce(snapshotWithPersistedLine());
    const bridge = {
      get,
      onProviderQuotaChanged: vi.fn().mockImplementation((cb: () => void) => {
        ping = cb;
        return () => {};
      }),
    };
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { anycode: { settings: bridge } };
    try {
      // Initial load: the persisted document has no line yet.
      await useSettingsStore.getState().load();
      expect(get).toHaveBeenCalledTimes(1);
      const unsubscribe = useSettingsStore.getState().subscribeProviderQuota();
      expect(ping).toBeDefined();

      // Live observation paints in-memory (the renderer's own projection).
      store.getState().applyHostMessage(quotaEvent(baseUrl, 80));
      const painted = useSettingsStore.getState().snapshot?.settings.provider.connections[0]?.lastQuota;
      expect(painted?.usedPercent).toBe(80);
      expect(painted?.resetsAt).toBeUndefined(); // the paint only ever had the primary window

      // Main's throttled write lands and it fires the payload-less ping —
      // the renderer's ONLY signal (quota writes never fire onMutation).
      ping?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(get).toHaveBeenCalledTimes(2); // the ping drove a fresh settings.get
      const reloaded = useSettingsStore.getState().snapshot?.settings.provider.connections[0]?.lastQuota;
      expect(reloaded).toEqual({
        usedPercent: 80,
        resetsAt: 1_789_999_999,
        observedAt: "2026-10-24T00:00:00.000Z",
        source: "x-ratelimit-requests-remaining",
      });
      unsubscribe();
    } finally {
      (globalThis as { window?: unknown }).window = previousWindow;
      useSettingsStore.setState({ snapshot: null });
    }
  });
});

describe("compact_rejected (GitHub #14)", () => {
  it("shows a slash_command_rejected notice outside an active turn", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().applyHostMessage({
      type: "compact_rejected",
      reason: "Cannot compact while this session is busy. Try again after this turn.",
    });

    expect(store.getState().notice).toEqual({
      kind: "slash_command_rejected",
      text: "Cannot compact while this session is busy. Try again after this turn.",
    });
    // It is a top-level reply, not a turn-scoped agent event: no turn is
    // required and none is invented.
    expect(store.getState().turn.status).toBe("idle");
    expect(store.getState().transcript).toEqual([]);
  });

  it("still surfaces while a turn is running (never filtered by the turn guard)", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);

    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "s1" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    store.getState().applyHostMessage({
      type: "compact_rejected",
      reason: "Cannot compact while this session is busy. Try again after this turn.",
    });

    expect(store.getState().turn.status).toBe("running");
    expect(store.getState().notice).toEqual({
      kind: "slash_command_rejected",
      text: "Cannot compact while this session is busy. Try again after this turn.",
    });
  });
});

/**
 * GitHub #17 slice D: an Agent tool_result whose child was
 * DISPATCHED (explicit detach or a join-budget handoff) carries a
 * `subagentHandoff` marker instead of a terminal card. A live card remains
 * available for background progress, while reload keeps the dispatch text.
 */
describe("desktop store — Agent background handoff (GitHub #17 slice D)", () => {
  const HANDOFF_TARGET = {
    kind: "session" as const,
    childSessionId: "child-17",
    parentSessionId: "parent-17",
    spawnToolCallId: "call-17",
  };

  function agentStore() {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m1", sessionId: "parent-17" });
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r1", turnId: "t1" });
    const send = (event: Record<string, unknown>) =>
      store.getState().applyHostMessage({ type: "agent_event", turnId: "t1", event: event as never });
    send({ type: "tool_call", toolCall: { id: "call-17", name: "Agent", input: { description: "review", prompt: "go" } } });
    send({ type: "tool_execution_start", toolCallId: "call-17", toolName: "Agent", input: {} });
    // A live child card exists while the call is joining.
    send({
      type: "subagent_start",
      toolCallId: "call-17",
      agentType: "executor",
      description: "review",
      model: "glm-5.3",
    });
    return { store, send };
  }

  it("a valid handoff retains the live card and keeps the generic dispatch result", () => {
    const { store, send } = agentStore();
    expect(findBlock(store.getState().transcript, "tool_call")?.subagent).not.toBeNull();

    send({
      type: "tool_result",
      outcome: {
        toolCallId: "call-17",
        toolName: "Agent",
        status: "success",
        modelText: "Agent: the child is still running after 120 seconds; its report will arrive as a message.",
        durationMs: 120_000,
        result: { ok: true, output: {}, presentation: { subagentHandoff: { target: HANDOFF_TARGET, reason: "join_budget" } } },
      },
    });

    const block = findBlock(store.getState().transcript, "tool_call");
    expect(block?.status).toBe("success");
    expect(block?.subagentDispatched).toBe(true);
    expect(block?.subagent).toMatchObject({ agentType: "executor", final: null });
    expect(block?.modelText).toContain("still running");
  });

  it("a reloaded transcript renders the dispatched Agent card as generic, not completed and not spinning", () => {
    const blocks = projectHistoryToBlocks([
      {
        id: "i1",
        createdAt: 1,
        message: { role: "user", content: "run a review" },
      },
      {
        id: "i2",
        createdAt: 2,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "call-17", toolName: "Agent", input: { description: "review", prompt: "go" } }],
        },
      },
      {
        id: "i3",
        createdAt: 3,
        message: {
          role: "tool",
          content: [
            {
              toolCallId: "call-17",
              status: "success",
              text: "Agent: child session child-17 started in the background.",
              presentation: { subagentHandoff: { target: HANDOFF_TARGET, reason: "requested" } },
            },
          ],
        },
      },
    ] as never);

    const block = blocks.find((b) => b.kind === "tool_call");
    expect(block?.kind === "tool_call" && block.subagent).toBeNull();
    expect(block?.kind === "tool_call" && block.status).toBe("success");
    expect(block?.kind === "tool_call" && block.subagentDispatched).toBe(true);
    expect(block?.kind === "tool_call" && block.subagentOutcomeUnknown).toBe(true);
  });
});


it("switches the model, assumption and budget atomically before another response", () => {
  const store = createDesktopStore(createManualScheduler().scheduler);
  store.setState({contextUsage:{estimatedTokens:15500, budgetTokens:104000, source:"provider"}});
  const seen: Array<{assumed:boolean | undefined; budget:number | undefined}> = [];
  const unsubscribe = store.subscribe((state) => seen.push({assumed:state.contextWindowAssumed, budget:state.contextUsage?.budgetTokens}));
  store.getState().applyHostMessage({type:"model_changed", model:"unknown", reasoningEffort:"off", contextWindowAssumed:true, contextUsage:{estimatedTokens:15500, budgetTokens:2048, source:"estimate"}});
  unsubscribe();
  expect(seen).toEqual([{assumed:true, budget:2048}]);
  const first = store.getState().modelSelectionAck;
  store.getState().applyHostMessage({type:"model_changed", model:"unknown", reasoningEffort:"off"});
  expect(store.getState().contextUsage).toBeNull();
  expect(store.getState().modelSelectionAck).not.toBe(first);
});


it("keeps the host connection identity when the active connection changes", () => {
  const store = createDesktopStore(createManualScheduler().scheduler);
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "a", sessionId: "s", modelSettingsConnectionId: "original" });
  expect(store.getState().pinnedConnection).toBeNull();
  const connections = [{ id: "original", providerId: "custom" }, { id: "new-active", providerId: "custom" }];
  expect(contextWindowSettingsTarget(connections, "a", store.getState().modelSettingsConnectionId, undefined)).toEqual({ connection: connections[0], model: "a" });
  const pending = { model: modelSettingsPick("model", "b", store.getState().modelSettingsConnectionId, undefined, "new-active", "m"), effort: modelSettingsPick("effort", "max", store.getState().modelSettingsConnectionId, undefined, "new-active", "e") };
  expect(modelSettingsWrites(pending, { kind: "model", model: "b", effort: "max", requestId: "m", effortRequestId: "e" })).toEqual([{ id: "original", model: "b", modelOverrideModel: "b", reasoningEffort: "max" }]);
  store.getState().applyHostMessage({ type: "model_changed", model: "b", reasoningEffort: "off" });
  expect(store.getState().modelSettingsConnectionId).toBe("original");
});


describe("reasoning replay ownership", () => {
  it("removes flushed and pending abandoned blocks, preserves prior steps, and reopens reused ids", () => {
    const clock = createManualScheduler();
    const store = createDesktopStore(clock.scheduler);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t" });
    const send = (step: number, attempt: number, event: WireAgentEvent) => store.getState().applyHostMessage({ type: "agent_event", turnId: "t", step, attempt, event });
    send(1, 0, { type: "reasoning_start", id: "r" });
    send(1, 0, { type: "reasoning_delta", id: "r", text: "previous" });
    clock.runPending();
    send(2, 0, { type: "reasoning_start", id: "a" });
    send(2, 0, { type: "reasoning_delta", id: "a", text: "flushed" });
    send(2, 0, { type: "reasoning_end", id: "a" });
    clock.runPending();
    send(2, 0, { type: "reasoning_start", id: "r" });
    send(2, 0, { type: "reasoning_delta", id: "r", text: "pending" });
    send(2, 0, { type: "reasoning_end", id: "r" });
    send(2, 1, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 1, reason: "network" });
    send(2, 1, { type: "reasoning_start", id: "r" });
    send(2, 1, { type: "reasoning_delta", id: "r", text: "winner" });
    clock.runPending();
    send(3, 1, { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 1, reason: "network" });
    const reasons = store.getState().transcript.filter(b => b.kind === "reasoning");
    expect(reasons.map(b => b.text)).toEqual(["previous", "winner"]);
    expect(store.getState().transcript.filter(b => b.kind === "stream_retry").map(b => b.id)).toHaveLength(2);
    expect(new Set(store.getState().transcript.filter(b => b.kind === "stream_retry").map(b => b.id)).size).toBe(2);
  });
});


it("acknowledges an adjusted queued choice and persists its resolved destination level", () => {
  const store = createDesktopStore(createManualScheduler().scheduler);
  const pending = { effort: modelSettingsPick("effort", "off", "original", undefined, "other", "e") };
  store.getState().applyHostMessage({ type: "model_changed", model: "glm-5.3", reasoningEffort: "low", selectedReasoningEffort: "low", requestedReasoningEffort: "off", effortRequestId: "e", availableEffortLevels: ["low", "high"], effortAdjustment: {from: "off", to: "low"} });
  const state = store.getState();
  expect(state).toMatchObject({model:"glm-5.3", reasoningEffort:"low", availableEffortLevels:["low", "high"], notice:{text:"glm-5.3 reasoning effort adjusted to low."}});
  expect(modelSettingsWrites(pending, {...state.modelSelectionAck!, model: "glm-5.3"})).toEqual([{id:"original", modelOverrideModel:"glm-5.3", reasoningEffort:"low"}]);
  expect(pending.effort).toBeUndefined();
});

it("does not consume a newer model choice on an older acknowledgement of the same value", () => {
  const pending = { model: modelSettingsPick("model", "b", "c", undefined, undefined, "new") };
  expect(modelSettingsWrites(pending, {kind:"model", model:"b", effort:"low", requestId:"old"})).toEqual([]);
  expect(pending.model).toBeDefined();
  expect(modelSettingsWrites(pending, {kind:"model", model:"b", effort:"low", requestId:"new"})).toEqual([{id:"c", model:"b"}]);
});

it("does not consume a pending effort on an unrelated model acknowledgement", () => {
  const pending = { effort: modelSettingsPick("effort", "low", "c", undefined, undefined, "e") };
  expect(modelSettingsWrites(pending, {kind:"model", model:"b", effort:"low"})).toEqual([]);
  expect(pending.effort).toBeDefined();
});


it("shows the adjustment notice received on a destination host handshake", () => {
  const store = createDesktopStore(createManualScheduler().scheduler);
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "glm-5.3", sessionId: "s", reasoningEffort: "low", effortAdjustment: { from: "off", to: "low" } });
  expect(store.getState().notice).toEqual({ kind: "engine_notice", text: "glm-5.3 reasoning effort adjusted to low." });
});

it.each(["effort-first", "model-first"])("retains both acknowledgement kinds until the picker observes them (%s)", (order) => {
  const store = createDesktopStore(createManualScheduler().scheduler);
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "a", sessionId: "s" });
  const effort = () => store.getState().applyHostMessage({ type: "reasoning_effort_changed", effort: "high" });
  const model = () => store.getState().applyHostMessage({ type: "model_changed", model: "b", reasoningEffort: "low" });
  if (order === "effort-first") { effort(); model(); } else { model(); effort(); }
  expect(store.getState().effortSelectionAck).toMatchObject({ kind: "effort", effort: "high", model: order === "effort-first" ? "a" : "b" });
  expect(store.getState().modelSelectionAck).toMatchObject({ kind: "model", model: "b", effort: "low" });
});


describe("turn timing", () => {
  it("retains the host start time when a fresh store reconnects to a background turn", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const original = createDesktopStore();
      original.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
      original.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t", startedAt: 10_000 });
      vi.setSystemTime(35_000);
      const restored = createDesktopStore();
      restored.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
      restored.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t", startedAt: 10_000 });
      restored.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t", startedAt: 10_000 });
      expect(restored.getState().turn.startedAt).toBe(original.getState().turn.startedAt);
      restored.getState().applyHostMessage({ type: "agent_event", turnId: "t", event: { type: "loop_end", reason: "completed", turns: 1 } });
      expect(restored.getState().transcript.find((block) => block.kind === "loop_end")).toMatchObject({ durationMs: 25_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the host start time through repeated announcements and clears it at completion", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t", startedAt: 1234 });
    expect(store.getState().turn.startedAt).toBe(1234);
    store.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t", startedAt: 5678 });
    expect(store.getState().turn.startedAt).toBe(1234);
    store.getState().applyHostMessage({ type: "agent_event", turnId: "t", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(store.getState().turn.startedAt).toBeUndefined();
  });
});

describe("direct refusal recovery by request identity", () => {
  it("retains a rejected direct orchestration draft with images while another queued request is in flight", () => {
    const { scheduler } = createManualScheduler();
    const store = createDesktopStore(scheduler);
    const images = [{name:"a.png",sizeBytes:3,attachment:{mediaType:"image/png" as const,data:"YWJj"}}];
    store.getState().enqueuePrompt({text:"queued",images:[]});
    store.getState().takeQueueHead("other-id");
    store.getState().recordSentMessage("direct", images, "direct-id", "enable");
    store.getState().applyHostMessage({type:"turn_rejected",requestId:"direct-id",reason:"busy"});
    expect(store.getState().queueInFlight?.requestId).toBe("other-id");
    expect(store.getState().promptQueue).toHaveLength(0);
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"direct-id",text:"direct",images,orchestrate:"enable",status:"rejected"}]);
  });
});


describe("direct orchestration delivery reconciliation", () => {
  it("retains the exact payload through host exit and reconnect and correlates only its request ID", () => {
    const store = createDesktopStore();
    const ready = {type:"host_ready" as const,workspace:"/ws",mode:"build" as const,model:"m",sessionId:"s"};
    store.getState().applyHostMessage(ready);
    const images = [{name:"a.png",sizeBytes:3,attachment:{mediaType:"image/png" as const,data:"YWJj"}}];
    store.getState().recordSentMessage("original task",images,"req-a","enable");
    store.setState({restoredComposerDraft:{text:"new edit",images:[]}});
    store.getState().setHostExited();
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-a",text:"original task",images,orchestrate:"enable",status:"unknown"}]);
    store.getState().setAwaitingHostReady();
    store.getState().applyHostMessage(ready);
    store.getState().applyHostMessage({type:"turn_started",requestId:"other",turnId:"other-turn"});
    expect(store.getState().orchestrationDeliveries[0]?.status).toBe("unknown");
    expect(store.getState().restoredComposerDraft?.text).toBe("new edit");
    store.getState().applyHostMessage({type:"turn_started",requestId:"req-a",turnId:"turn-a"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"conflict",turnId:"turn-a",images});
    expect(store.getState().turn).toMatchObject({status:"running",requestId:"other",turnId:"other-turn"});
    store.getState().applyHostMessage({type:"turn_rejected",requestId:"req-a",reason:"busy"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"conflict",reviewed:false});
    expect(store.getState().promptQueue).toEqual([]);
    expect(store.getState().restoredComposerDraft?.text).toBe("new edit");
  });

  it("keeps an unresolved request across an explicit session reset and never infers success", () => {
    const store = createDesktopStore();
    store.getState().applyHostMessage({type:"host_ready",workspace:"/ws",mode:"build",model:"m",sessionId:"s"});
    store.getState().recordSentMessage("task",[],"req-reset","enable");
    store.getState().reset();
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-reset",text:"task",orchestrate:"enable",status:"unknown"}]);
    store.getState().applyHostMessage({type:"host_ready",workspace:"/other",mode:"build",model:"m",sessionId:"other"});
    expect(store.getState().orchestrationDeliveries[0]?.status).toBe("unknown");
    expect(store.getState().promptQueue).toEqual([]);
  });

  it("treats rejection then a late start as conflict and keeps unrelated requests independent", () => {
    const store = createDesktopStore();
    store.getState().recordSentMessage("first",[],"req-a","enable");
    store.getState().recordSentMessage("second",[],"req-b","enable");
    store.getState().applyHostMessage({type:"turn_rejected",requestId:"req-a",reason:"busy"});
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-a",status:"rejected"},{requestId:"req-b",status:"unknown"}]);
    store.getState().applyHostMessage({type:"turn_started",requestId:"req-a",turnId:"late-turn"});
    expect(store.getState().orchestrationDeliveries).toMatchObject([{requestId:"req-a",status:"conflict"},{requestId:"req-b",status:"unknown"}]);
    store.setState((state) => ({orchestrationDeliveries:state.orchestrationDeliveries.map(item => item.requestId === "req-a" ? {...item,reviewed:true} : item)}));
    store.getState().applyHostMessage({type:"turn_rejected",requestId:"req-a",reason:"busy"});
    expect(store.getState().orchestrationDeliveries[0]).toMatchObject({status:"conflict",reviewed:true});
    expect(store.getState().promptQueue).toEqual([]);
  });
});

 it("carries the HTTP quota family to the popover formatter", async () => {
  const { formatQuotaWindowLine } = await import("./components/Composer.js");
  const quota = providerQuotaToWire({ primary: { usedPercent: 1, family: "tokens" }, sources: ["x-ratelimit-limit-tokens"] });
  expect(formatQuotaWindowLine(quota.primary, quota.limitName, 0)).toBe("tokens · 99% left");
});


describe("Claude ordinary pending echoes", () => {
  function pendingEcho() {
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" } as NonNullable<ReturnType<typeof store.getState>["engine"]> });
    store.getState().recordSentMessage("hello", [], "ordinary");
    store.getState().appendUserText("ordinary", "hello");
    return store;
  }

  it("does not create a steer delivery on ordinary turn_started", () => {
    const store = pendingEcho();
    store.getState().applyHostMessage({ type: "turn_started", requestId: "ordinary", turnId: "turn" });
    expect(store.getState().orchestrationDeliveries).toEqual([]);
  });

  it("automatically returns an ordinary rejected echo to the paused queue", () => {
    const store = pendingEcho();
    store.getState().applyHostMessage({ type: "turn_rejected", requestId: "ordinary", reason: "not_ready" });
    expect(store.getState().promptQueue).toMatchObject([{ id: "ordinary", text: "hello" }]);
    expect(store.getState().queuePaused).toBe(true);
    expect(store.getState().pendingSteers).toEqual([]);
    expect(store.getState().orchestrationDeliveries).toEqual([]);
  });
});

it("notifies a git result observer exactly once for its own request", () => {
  const store = createDesktopStore();
  const observer = vi.fn();
  store.getState().gitRequestStarted("own", { kind: "mutation", label: "switch branch", onResult: observer });
  store.getState().applyHostMessage({ type: "git_result", requestId: "foreign", outcome: { ok: true, kind: "unit" } });
  expect(observer).not.toHaveBeenCalled();
  const outcome = { ok: false as const, reason: "refused" };
  store.getState().applyHostMessage({ type: "git_result", requestId: "own", outcome });
  store.getState().applyHostMessage({ type: "git_result", requestId: "own", outcome });
  expect(observer).toHaveBeenCalledExactlyOnceWith(outcome);
});

it("tracks detached Claude task updates while ignoring unrelated stale turns", () => {
  const store = createDesktopStore();
  const task = { type: "claude_background_task" as const, taskId: "task", toolCallId: "call", kind: "bash" as const, description: "build", startedAt: 1, status: "running" as const };
  store.getState().applyHostMessage({ type: "agent_event", turnId: "stale", event: task });
  expect(store.getState().claudeBackgroundTasks).toEqual([]);
  store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: task });
  store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { ...task, status: "completed", summary: "done" } });
  expect(store.getState().claudeBackgroundTasks).toMatchObject([{ taskId: "task", status: "completed", summary: "done" }]);
});

it("keeps the expired ask through count-only approval_state updates, and drops it once approvals are back", () => {
  const store = createDesktopStore();
  const expired = { requestId: "r1", toolName: "Write", input: { file_path: "/w/a" }, mode: "build" as const, metadata: {} as never, expiredAt: 1, canApproveOnce: true };
  const send = (message: object) => store.getState().applyHostMessage(message as never);
  send({ type: "approval_state", unattended: true, pending: null, expired });
  send({ type: "approval_state", unattended: true, pending: null, deniedWhileUnattended: 3 });
  expect(store.getState().expiredApproval?.requestId).toBe("r1");
  expect(store.getState().deniedWhileUnattended).toBe(3);
  send({ type: "approval_state", unattended: false, pending: null });
  expect(store.getState().expiredApproval).toBeNull();
  expect(store.getState().deniedWhileUnattended).toBe(0);
});

it("keeps the last answer to approval_retry across later approval_state updates", () => {
  const store = createDesktopStore();
  const send = (message: object) => store.getState().applyHostMessage(message as never);
  send({ type: "approval_state", unattended: false, pending: null, retry: { requestId: "r1", approved: true } });
  send({ type: "approval_state", unattended: false, pending: null });
  expect(store.getState().approvalRetry).toEqual({ requestId: "r1", approved: true });
});

it("a detached engine_background_agents event sets engineBackgroundAgents with no active turn", () => {
  const store = createDesktopStore();
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: false });
  store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_background_agents", count: 2, abandoned: false } });
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 2, abandoned: false });
});

it("keeps the waiting agents of an engine_background_agents event, and drops them with the next one without", () => {
  const store = createDesktopStore();
  const waiting = [{ toolCallId: "a", agentType: "agent", description: "restarter", startedAt: 5 }];
  const send = (event: object) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
  send({ type: "engine_background_agents", count: 1, abandoned: false, waiting });
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 1, abandoned: false, waiting });
  const kept = store.getState().engineBackgroundAgents;
  send({ type: "engine_background_agents", count: 1, abandoned: false, waiting: waiting.map(agent => ({ ...agent })) });
  expect(store.getState().engineBackgroundAgents).toBe(kept);
  send({ type: "engine_background_agents", count: 1, abandoned: false });
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 1, abandoned: false });
});

it("a detached engine_background_agents event sets engineBackgroundAgents during another turn", () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
  store.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t" });
  store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_background_agents", count: 0, abandoned: true } });
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: true });
  store.getState().applyHostMessage({ type: "agent_event", turnId: "stale", event: { type: "engine_background_agents", count: 5, abandoned: false } });
  expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: true });
});

it("never lists a foreground-tracked task, and lists it once the CLI moves it to the background", () => {
  const store = createDesktopStore();
  const task = { type: "claude_background_task" as const, taskId: "fg", toolCallId: "call", kind: "bash" as const, description: "sleep 6", startedAt: 1, status: "running" as const };
  const send = (event: object) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
  send({ ...task, foreground: true });
  expect(store.getState().claudeBackgroundTasks).toEqual([]);
  send({ ...task, status: "completed", foreground: true });
  expect(store.getState().claudeBackgroundTasks).toEqual([]);
  send({ ...task, taskId: "moved", foreground: true });
  send({ ...task, taskId: "moved" });
  expect(store.getState().claudeBackgroundTasks).toMatchObject([{ taskId: "moved", status: "running" }]);
});

it("keeps the last state per launching tool call beyond the popover list cap", () => {
  const store = createDesktopStore();
  const send = (event: object) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
  for (let index = 0; index < 8; index += 1) send({ type: "claude_background_task", taskId: `t${index}`, toolCallId: `c${index}`, kind: "bash", description: "x", startedAt: 1, status: "failed", summary: "failed with exit code 2" });
  expect(store.getState().claudeBackgroundTasks).toHaveLength(5);
  expect(store.getState().claudeTaskByToolCall.c0).toMatchObject({ status: "failed" });
  send({ type: "claude_background_task", taskId: "fg", toolCallId: "cfg", kind: "bash", description: "x", startedAt: 1, status: "running", foreground: true });
  expect(store.getState().claudeTaskByToolCall.cfg).toBeUndefined();
});

describe("runningBackgroundTasks", () => {
  const sendTask = (store: ReturnType<typeof createDesktopStore>, event: object) =>
    store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: { type: "claude_background_task", kind: "bash", description: "x", startedAt: 1, toolCallId: "c", ...event } as never });

  /** The engine decides which list counts, and a store with none is a core store: Claude's commands need the Claude engine. */
  const claudeStore = () => {
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" } } as never);
    return store;
  };

  it("counts running tasks only, never foreground or settled ones", () => {
    const store = claudeStore();
    expect(store.getState().runningBackgroundTasks).toBe(0);
    sendTask(store, { taskId: "a", toolCallId: "ca", status: "running" });
    expect(store.getState().runningBackgroundTasks).toBe(1);
    sendTask(store, { taskId: "b", toolCallId: "cb", kind: "monitor", status: "running" });
    expect(store.getState().runningBackgroundTasks).toBe(2);
    sendTask(store, { taskId: "fg", toolCallId: "cfg", status: "running", foreground: true });
    expect(store.getState().runningBackgroundTasks).toBe(2);
    for (const status of ["completed", "failed", "stopped", "unknown"]) {
      sendTask(store, { taskId: "a", toolCallId: "ca", status });
      expect(store.getState().runningBackgroundTasks).toBe(1);
      sendTask(store, { taskId: "a", toolCallId: "ca", status: "running" });
      expect(store.getState().runningBackgroundTasks).toBe(2);
    }
  });

  it("drops a running task that is reclassified as foreground", () => {
    const store = createDesktopStore();
    sendTask(store, { taskId: "a", status: "running" });
    sendTask(store, { taskId: "a", status: "running", foreground: true });
    expect(store.getState().runningBackgroundTasks).toBe(0);
  });

  it("resets on host_ready like the other session fields", () => {
    const store = createDesktopStore();
    sendTask(store, { taskId: "a", status: "running" });
    store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
    expect(store.getState().runningBackgroundTasks).toBe(0);
  });

  describe("core tasks (the engine DeepSeek and other providers run on)", () => {
    const coreTask = (taskId: string, status: string) => ({ taskId, command: "sleep 30", status, exitCode: null, startedAt: 1, outputBytes: 0, outputTruncated: false });

    it("counts the running tasks of core's own list, from the snapshot and from live updates", () => {
      const store = createDesktopStore();
      store.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "running"), coreTask("b", "completed")] as never });
      expect(store.getState().runningBackgroundTasks).toBe(1);
      store.getState().applyHostMessage({ type: "task_output", taskId: "c", snapshot: coreTask("c", "running") as never, newOutput: "" });
      expect(store.getState().runningBackgroundTasks).toBe(2);
      store.getState().applyHostMessage({ type: "task_output", taskId: "a", snapshot: coreTask("a", "completed") as never, newOutput: "done" });
      expect(store.getState().runningBackgroundTasks).toBe(1);
    });

    it("reads a tab with no engine as core: its own list counts and a Claude command does not", () => {
      const store = createDesktopStore();
      store.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "running")] as never });
      sendTask(store, { taskId: "x", toolCallId: "cx", status: "running" });
      expect(store.getState().runningBackgroundTasks).toBe(1);
    });

    it("counts only the live engine's list when both hold a running command", () => {
      const claude = claudeStore();
      claude.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "running")] as never });
      sendTask(claude, { taskId: "x", toolCallId: "cx", status: "running" });
      expect(claude.getState().runningBackgroundTasks).toBe(1);
      const core = createDesktopStore();
      core.setState({ engine: { id: "core" } } as never);
      core.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "running")] as never });
      sendTask(core, { taskId: "x", toolCallId: "cx", status: "running" });
      expect(core.getState().runningBackgroundTasks).toBe(1);
    });

    it("leaving core drops its running commands from the count and flags the abandon, so no completion follows", () => {
      const store = createDesktopStore();
      store.setState({ engine: { id: "core" } } as never);
      store.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "running")] as never });
      expect(store.getState().runningBackgroundTasks).toBe(1);
      store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "claude", previousEngine: "core" });
      expect(store.getState().runningBackgroundTasks).toBe(0);
      expect(store.getState().engineBackgroundAgents.abandoned).toBe(true);
    });

    it("clears an abandon when core starts a command, from a snapshot or a live update, so the next completion is real", () => {
      const abandoned = () => {
        const store = createDesktopStore();
        store.setState({ engine: { id: "core" }, engineBackgroundAgents: { count: 0, abandoned: true } } as never);
        return store;
      };
      const fromSnapshot = abandoned();
      fromSnapshot.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("b", "running")] as never });
      expect(fromSnapshot.getState().runningBackgroundTasks).toBe(1);
      expect(fromSnapshot.getState().engineBackgroundAgents.abandoned).toBe(false);
      const fromUpdate = abandoned();
      fromUpdate.getState().applyHostMessage({ type: "task_output", taskId: "c", snapshot: coreTask("c", "running") as never, newOutput: "" });
      expect(fromUpdate.getState().engineBackgroundAgents.abandoned).toBe(false);
    });

    it("a switch that brings running commands back clears a pending abandon: the pill rises, so it is new work", () => {
      const store = createDesktopStore();
      store.setState({
        engine: { id: "claude" },
        backgroundTasks: [coreTask("a", "running")] as never,
        runningBackgroundTasks: 0,
        engineBackgroundAgents: { count: 0, abandoned: true },
      } as never);
      store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "core", previousEngine: "claude" });
      expect(store.getState().runningBackgroundTasks).toBe(1);
      expect(store.getState().engineBackgroundAgents.abandoned).toBe(false);
    });

    it("keeps an abandon while nothing new runs: a snapshot of settled or unchanged work does not clear it", () => {
      const store = createDesktopStore();
      store.setState({ engine: { id: "core" }, engineBackgroundAgents: { count: 0, abandoned: true } } as never);
      store.getState().applyHostMessage({ type: "task_list", tasks: [coreTask("a", "completed")] as never });
      expect(store.getState().engineBackgroundAgents.abandoned).toBe(true);
    });
  });

  describe("leaving the Claude engine", () => {
    it("settles the commands the CLI was still running, drops them from the count and flags an abandon", () => {
      const store = claudeStore();
      sendTask(store, { taskId: "a", toolCallId: "ca", status: "running" });
      sendTask(store, { taskId: "b", toolCallId: "cb", status: "running" });
      expect(store.getState().runningBackgroundTasks).toBe(2);

      store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "core", previousEngine: "claude" });

      expect(store.getState().runningBackgroundTasks).toBe(0);
      expect(store.getState().claudeBackgroundTasks.every((task) => task.status === "unknown")).toBe(true);
      expect(store.getState().claudeTaskByToolCall.ca?.status).toBe("unknown");
      expect(store.getState().engineBackgroundAgents.abandoned).toBe(true);
    });

    it("drops the agents waiting on their own command with the engine that ran them", () => {
      const store = createDesktopStore();
      sendTask(store, { taskId: "a", toolCallId: "ca", status: "running" });
      store.setState({ engineBackgroundAgents: { count: 1, abandoned: false, waiting: [{ toolCallId: "agent", agentType: "agent", description: "restarter", startedAt: 1 }] } } as never);
      store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "core", previousEngine: "claude" });
      expect(store.getState().engineBackgroundAgents).toEqual({ count: 1, abandoned: true });
    });

    it("does not touch anything when switching to Claude, or when nothing was running", () => {
      const store = createDesktopStore();
      sendTask(store, { taskId: "a", toolCallId: "ca", status: "running" });
      store.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "claude", previousEngine: "core" });
      expect(store.getState().runningBackgroundTasks).toBe(1);
      expect(store.getState().engineBackgroundAgents.abandoned).toBe(false);

      const idle = createDesktopStore();
      idle.getState().applyHostMessage({ type: "engine_switched", requestId: "sw", engine: "core", previousEngine: "claude" });
      expect(idle.getState().engineBackgroundAgents.abandoned).toBe(false);
    });
  });

  it("keeps the time a count of 0 really happened, and drops it with the next count", () => {
    const store = createDesktopStore();
    const send = (event: object) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: event as never });
    send({ type: "engine_background_agents", count: 1, abandoned: false });
    send({ type: "engine_background_agents", count: 0, abandoned: false, settledAt: 1234 });
    expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: false, settledAt: 1234 });
    send({ type: "engine_background_agents", count: 1, abandoned: false });
    expect(store.getState().engineBackgroundAgents).toEqual({ count: 1, abandoned: false });
  });

  it("flags the engine abandon when the connection ends, and clears it when new work starts", () => {
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" } } as never);
    sendTask(store, { taskId: "a", status: "running" });
    expect(store.getState().engineBackgroundAgents.abandoned).toBe(false);
    sendTask(store, { taskId: "a", status: "completed" });
    expect(store.getState().engineBackgroundAgents.abandoned).toBe(false);
    sendTask(store, { taskId: "b", toolCallId: "cb", status: "running" });
    sendTask(store, { taskId: "b", toolCallId: "cb", status: "unknown", abandoned: true });
    expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: true });
    expect(store.getState().runningBackgroundTasks).toBe(0);
    sendTask(store, { taskId: "c", toolCallId: "cc", status: "running" });
    expect(store.getState().engineBackgroundAgents).toEqual({ count: 0, abandoned: false });
  });
});

it("keeps provisional Claude content out of the transcript and clears it", () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "host_ready", workspace: "/ws", mode: "build", model: "m", sessionId: "s" });
  store.getState().applyHostMessage({ type: "turn_started", requestId: "r", turnId: "t" });
  const preview = { text: "unassigned live text", tools: [{ id: "c", name: "Bash", status: "requested" as const }] };
  store.getState().applyHostMessage({ type: "agent_event", turnId: "t", event: { type: "claude_turn_preview", preview } });
  expect(store.getState().claudeTurnPreview).toEqual(preview);
  expect(JSON.stringify(store.getState().transcript)).not.toContain("unassigned live text");
  store.getState().applyHostMessage({ type: "agent_event", turnId: "stale", event: { type: "claude_turn_preview", preview: null } });
  expect(store.getState().claudeTurnPreview).toEqual(preview);
  store.getState().applyHostMessage({ type: "agent_event", turnId: "t", event: { type: "claude_turn_preview", preview: null } });
  expect(store.getState().claudeTurnPreview).toBeNull();
});
