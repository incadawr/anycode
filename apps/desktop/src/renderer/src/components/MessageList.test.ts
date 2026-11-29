import { TabContext } from "../tab-context.js";
import { describe, expect, it } from "vitest";
import {
  aggregateStackStatus,
  compactionRowText,
  formatLoopEndLine,
  FOLLOW_THRESHOLD_PX,
  formatErrorRetrySuffix,
  formatStreamRetryLine,
  groupTranscriptBlocks,
  isAtBottom,
  isAtTranscriptBottom,
  isTerminalStatus,
  needsSnap,
  minimapSpyCandidate,
  nextFollow,
  restoreScrollTarget,
  showTryAgainButton,
  showContinueButton,
  showStandaloneRetry,
  shouldShowJumpButton,
  shouldShowTranscriptEmpty,
  stackBadgeText,
  stackHeaderLabel,
  stackLabel,
  stackStatusClass,
  STARTER_CHIPS,
  topmostVisibleUserIndex,
  findAnchorBlock,
  isLaidOut,
  shouldAdvanceScrollRef,
  type AnchorContainerLike,
  type AnchorElementLike,
} from "./MessageList.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageList } from "./MessageList.js";
import type { CodexContinueController } from "../codex-continue.js";
import { createDesktopStore, type ErrorRetryMeta, type RetryOffer, type ToolCallBlock, type TranscriptBlock } from "../store.js";
import { agentMessageText, type AgentEnvelope } from "../../../shared/communication.js";

it("offers a distinct restart action for an idle Claude exit", () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "claude_restart_state", available: true });
  const html = renderToStaticMarkup(createElement(TabContext.Provider, { value: { tabId: "stopped", store } },
    createElement(MessageList, {
      blocks: [{ kind: "error", id: "idle-error", error: { name: "ProviderError", message: "Claude exited while idle. Automatic resume failed." } }],
      turn: { status: "idle" } as never, workspace: null, connection: "ready", retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 1,
    })));
  expect(html).toContain(">Restart Claude</button>");
  expect(html).toContain("claude-restart-button");
  expect(html).not.toContain('class="retry-try-again-button"');
});

it("hides the persisted idle error action after reconnect to a running host", () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: "claude_restart_state", available: false });
  const html = renderToStaticMarkup(createElement(TabContext.Provider, { value: { tabId: "running", store } },
    createElement(MessageList, {
      blocks: [{ kind: "error", id: "persisted", error: { name: "Error", message: "Claude exited while idle." } }],
      turn: { status: "idle" } as never, workspace: null, connection: "ready", retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 1,
    })));
  expect(html).not.toContain("claude-restart-button");
});

it.each(["orchestrating", "recovered"])("hides restart when %s", mode => {
  const store = createDesktopStore();
  store.setState({ orchestrateActive: mode === "orchestrating", claudeRestartAvailable: true });
  const html = renderToStaticMarkup(createElement(TabContext.Provider, { value: { tabId: "stopped", store } },
    createElement(MessageList, {
      blocks: [{ kind: "error", id: "idle-error", restartResolved: mode === "recovered", error: { name: "Error", message: "Claude exited while idle." } }],
      turn: { status: "idle" } as never, workspace: null, connection: "ready", retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 1,
    })));
  expect(html).not.toContain("claude-restart-button");
});

describe("agent deliveries in the minimap", () => {
  it("renders restored agent deliveries in history order with labeled ticks and jump anchors", () => {
    const store = createDesktopStore();
    const first: AgentEnvelope = { messageId: "first", sender: "supervisor", recipientSessionId: "s", payload: "First task", kind: "agent_message", mode: "next_turn", createdAt: "2026-10-04" };
    const second: AgentEnvelope = { ...first, messageId: "second", payload: "Follow up" };
    store.getState().applyHostMessage({ type: "session_history", sessionId: "s", truncated: false, items: [
      { id: "first-history", createdAt: 1, origin: "system", message: { role: "user", content: agentMessageText(first) } },
      { id: "second-history", createdAt: 2, origin: "system", message: { role: "user", content: agentMessageText(second) } },
    ] });
    for (const envelope of [second, first]) {
      store.getState().applyHostMessage({ type: "agent_message", delivery: { envelope, state: "acknowledged" } });
    }
    const blocks = store.getState().transcript;
    expect(blocks.map((block) => block.id)).toEqual(["agent-message:first", "agent-message:second"]);
    const html = renderToStaticMarkup(createElement(MessageList, {
      blocks, turn: { status: "idle" } as never, workspace: null, connection: "ready", retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 0,
    }));
    // One mark per agent message survives grouping:
    // the rail projection reads BLOCKS, and each mark keeps its own label.
    expect(html).toContain('aria-label="Turn 1 · Agent: First task"');
    expect(html).toContain('aria-label="Turn 2 · Agent: Follow up"');
    // GitHub #19: the two ADJACENT deliveries now render as ONE collapsed
    // group — the head id on the root, the tail id on a zero-height anchor,
    // so both original block ids (and both minimap marks) still exist.
    expect(html).toContain('class="agent-message-stack minimap-turn"');
    expect(html).toContain('data-block-id="agent-message:first"');
    expect(html).toContain('class="agent-message-stack-anchor minimap-turn"');
    expect(html).toContain('data-block-id="agent-message:second"');
    expect(html).toContain("2 agent messages");
    expect(html).toContain(">Follow up</div>");
    // Collapsed: no member card body is mounted yet.
    expect(html).not.toContain("message-child-report");
  });
});

describe("agent-message grouping (GitHub #19)", () => {
  const agent = (id: string, payload: string): TranscriptBlock => ({
    kind: "user_text",
    id: `agent-message:${id}`,
    origin: "system",
    agentMessage: true,
    agentMessagePayload: payload,
    agentMessageState: "acknowledged",
    text: `[AnyCode authenticated agent message {"messageId":"${id}"}]\n${payload}\nDelivery: acknowledged`,
  });
  const human = (id: string): TranscriptBlock => ({ kind: "user_text", id, text: "human question" });
  const assistant = (id: string): TranscriptBlock => ({ kind: "assistant_text", id, text: "assistant answer" });
  const childReport = (id: string): TranscriptBlock => ({
    kind: "user_text",
    id,
    origin: "system",
    text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><status>completed</status><summary>done</summary></task-notification>",
  });
  const tool = (id: string): ToolCallBlock => ({
    kind: "tool_call",
    id,
    toolCallId: id,
    toolName: "Bash",
    input: { command: "ls" },
    status: "success",
    modelText: null,
    snapshots: { before: null, after: null },
    subagent: null,
    workflow: null,
  });
  const shape = (blocks: TranscriptBlock[]) =>
    groupTranscriptBlocks(blocks).map((item) =>
      item.kind === "single" ? item.block.id : `${item.kind}(${item.blocks.map((block) => block.id).join(",")})`,
    );

  it("consecutive agent messages form one previewed stack", () => {
    const blocks = [agent("a", "First task"), agent("b", "Second task"), agent("c", "Newest payload")];
    expect(shape(blocks)).toEqual(["agent_message_stack(agent-message:a,agent-message:b,agent-message:c)"]);
    const html = renderToStaticMarkup(createElement(MessageList, {
      blocks, turn: { status: "idle" } as never, workspace: null, connection: "ready", retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 0,
    }));
    expect(html).toContain("3 agent messages");
    // The collapsed preview is the MOST RECENT member's payload, one line.
    expect(html).toContain(">Newest payload</div>");
    expect(html).toContain('aria-expanded="false"');
  });

  it("a single agent message stays a single card, never a one-member group", () => {
    expect(shape([agent("a", "only")])).toEqual(["agent-message:a"]);
    expect(groupTranscriptBlocks([agent("a", "only")])[0]?.kind).toBe("single");
  });

  it("assistant human tool and child-report boundaries break agent stacks", () => {
    const blocks = [
      agent("a", "first run"),
      agent("b", "first run 2"),
      assistant("answer"),
      agent("c", "second run"),
      agent("d", "second run 2"),
      human("q1"),
      agent("e", "third run"),
      agent("f", "third run 2"),
      childReport("child"),
      agent("g", "fourth run"),
      agent("h", "fourth run 2"),
    ];
    expect(shape(blocks)).toEqual([
      "agent_message_stack(agent-message:a,agent-message:b)",
      "answer",
      "agent_message_stack(agent-message:c,agent-message:d)",
      "q1",
      "agent_message_stack(agent-message:e,agent-message:f)",
      "child",
      "agent_message_stack(agent-message:g,agent-message:h)",
    ]);
    // A terminal tool run is its own stack, and it breaks an agent run too.
    expect(shape([agent("a", "x"), agent("b", "y"), tool("t1"), tool("t2"), agent("c", "z"), agent("d", "w")])).toEqual([
      "agent_message_stack(agent-message:a,agent-message:b)",
      "tool_stack(t1,t2)",
      "agent_message_stack(agent-message:c,agent-message:d)",
    ]);
  });

  it("growing a group keeps its first key", () => {
    const two = groupTranscriptBlocks([agent("a", "one"), agent("b", "two")]);
    const three = groupTranscriptBlocks([agent("a", "one"), agent("b", "two"), agent("c", "three")]);
    expect(two).toHaveLength(1);
    expect(three).toHaveLength(1);
    expect(two[0]!.kind).toBe("agent_message_stack");
    expect(three[0]!.kind).toBe("agent_message_stack");
    if (two[0]!.kind === "agent_message_stack" && three[0]!.kind === "agent_message_stack") {
      // The render key is the FIRST member's id: React reuses the node, so an
      // open group stays open while the run grows.
      expect(two[0]!.blocks[0]!.id).toBe(three[0]!.blocks[0]!.id);
      expect(three[0]!.blocks).toHaveLength(3);
    }
  });
});

describe("Continue button DOM class (cross-review — must not share the Try-again probe's class)", () => {
  it("a Continue offer renders a button that is NOT counted by the Try-again probe selector", () => {
    const blocks = [{ kind: "loop_end", id: "loop_end:t1", reason: "max_turns", turns: 3 }] as unknown as TranscriptBlock[];
    const html = renderToStaticMarkup(
      createElement(MessageList, {
        blocks,
        turn: { status: "idle" } as never,
        workspace: null,
        connection: "ready",
        retry: null,
        onTryAgain: () => undefined,
        continueOffer: { loopEndBlockId: "loop_end:t1" },
        onContinue: () => undefined,
        promptQueueLength: 0,
      }),
    );
    expect(html).toContain(">Continue</button>");
    const continueTag = html.slice(0, html.indexOf(">Continue</button>"));
    expect(continueTag.slice(continueTag.lastIndexOf("<button"))).toContain('class="continue-button"');
    expect(html.match(/retry-try-again-button/g)).toBeNull();
  });
});

describe("shouldShowTranscriptEmpty (R11)", () => {
  it("shows only for a zero-block idle transcript", () => {
    expect(shouldShowTranscriptEmpty(0, false, false)).toBe(true);
  });

  it("hides while a turn runs (WorkingRow owns the zero-block running state)", () => {
    expect(shouldShowTranscriptEmpty(0, true, false)).toBe(false);
  });

  it("hides once any block exists", () => {
    expect(shouldShowTranscriptEmpty(1, false, false)).toBe(false);
    expect(shouldShowTranscriptEmpty(3, true, false)).toBe(false);
  });
});

describe("shouldShowTranscriptEmpty on a read-only surface", () => {
  it("(a) an empty idle read-only child feed suppresses the onboarding gate", () => {
    expect(shouldShowTranscriptEmpty(0, false, false, true)).toBe(false);
  });

  it("(b) an empty idle editable feed retains it — explicit false and the default agree", () => {
    expect(shouldShowTranscriptEmpty(0, false, false, false)).toBe(true);
    expect(shouldShowTranscriptEmpty(0, false, false)).toBe(true);
  });

  it("(c) GUARD: running/nonempty/replay states stay hidden on a read-only feed too", () => {
    expect(shouldShowTranscriptEmpty(0, true, false, true)).toBe(false);
    expect(shouldShowTranscriptEmpty(1, false, false, true)).toBe(false);
    expect(shouldShowTranscriptEmpty(0, false, true, true)).toBe(false);
  });
});

describe("shouldShowTranscriptEmpty on a replay surface (S14, §11 N1)", () => {
  it("(a) the opening frame of a film is BLANK — zero blocks under a replay draw nothing", () => {
    expect(shouldShowTranscriptEmpty(0, false, true)).toBe(false);
  });

  it("(b) GUARD: off replay the product's empty state is exactly what R11 fixed", () => {
    expect(shouldShowTranscriptEmpty(0, false, false)).toBe(true);
    expect(shouldShowTranscriptEmpty(0, true, false)).toBe(false);
    expect(shouldShowTranscriptEmpty(1, false, false)).toBe(false);
  });

  it("(c) GUARD: the replay term neither needs nor overrides the other two — it only ever hides", () => {
    expect(shouldShowTranscriptEmpty(0, true, true)).toBe(false);
    expect(shouldShowTranscriptEmpty(2, false, true)).toBe(false);
  });
});

describe("STARTER_CHIPS (R11 contract: static, exactly three, labels fixed)", () => {
  it("carries the three contract labels in order", () => {
    expect(STARTER_CHIPS.map((c) => c.label)).toEqual([
      "Explain this codebase",
      "Fix a failing test",
      "Review my latest diff",
    ]);
  });

  it("every chip inserts non-empty prompt text", () => {
    for (const chip of STARTER_CHIPS) {
      expect(chip.insert.length).toBeGreaterThan(0);
    }
  });
});

describe("isAtBottom (F17 sticky-follow)", () => {
  it("is true at the exact bottom (zero distance)", () => {
    expect(isAtBottom(500, 1000, 500)).toBe(true);
  });

  it("is true within the threshold band", () => {
    expect(isAtBottom(500 - FOLLOW_THRESHOLD_PX, 1000, 500)).toBe(true);
  });

  it("is false just beyond the threshold", () => {
    expect(isAtBottom(500 - FOLLOW_THRESHOLD_PX - 1, 1000, 500)).toBe(false);
  });

  it("is true for a non-overflowing container regardless of scrollTop", () => {
    expect(isAtBottom(0, 400, 500)).toBe(true);
  });

  it("clamps a negative distance (scrollHeight momentarily behind clientHeight) to at-bottom", () => {
    expect(isAtBottom(50, 400, 500)).toBe(true);
  });

  it("honors a custom threshold override", () => {
    expect(isAtBottom(0, 1000, 500, 0)).toBe(false);
    expect(isAtBottom(500, 1000, 500, 0)).toBe(true);
  });
});

describe("shouldShowJumpButton (F17 sticky-follow)", () => {
  it("hides while following, regardless of block count", () => {
    expect(shouldShowJumpButton(true, 0)).toBe(false);
    expect(shouldShowJumpButton(true, 10)).toBe(false);
  });

  it("hides when not following but the transcript is empty", () => {
    expect(shouldShowJumpButton(false, 0)).toBe(false);
  });

  it("shows when not following and blocks exist", () => {
    expect(shouldShowJumpButton(false, 1)).toBe(true);
    expect(shouldShowJumpButton(false, 42)).toBe(true);
  });
});

describe("needsSnap (F17 sticky-follow, codex P7.3-F finding 4 dedup helper)", () => {
  it("needs a snap when scrolled away from the exact bottom and nothing snapped yet this frame", () => {
    expect(needsSnap(400, 1000, 500, false)).toBe(true);
  });

  it("does not need a snap once already at the exact bottom", () => {
    expect(needsSnap(500, 1000, 500, false)).toBe(false);
  });

  it("does not need a snap for a non-overflowing container", () => {
    expect(needsSnap(0, 400, 500, false)).toBe(false);
  });

  it("skips a second caller in the same frame even if geometry alone would call for a snap", () => {
    expect(needsSnap(400, 1000, 500, true)).toBe(false);
  });

  it("is strict (zero threshold), unlike the looser isAtBottom used for the follow/jump-chip gate", () => {
    // Within FOLLOW_THRESHOLD_PX of the bottom but not exactly there: the
    // follow gate already reads this as "at bottom" (jump chip stays
    // hidden), but a snap write is still worth doing to close the gap.
    expect(isAtBottom(500 - FOLLOW_THRESHOLD_PX, 1000, 500)).toBe(true);
    expect(needsSnap(500 - FOLLOW_THRESHOLD_PX, 1000, 500, false)).toBe(true);
  });
});

describe("nextFollow (sticky-follow decision core)", () => {
  it("keeps following when the content grew under the viewport and scrollTop did not move", () => {
    // The bug: markdown/highlighting/images lay out AFTER the snap, the
    // bottom moves away, scrollTop stays put — the old "not at bottom →
    // stop following" reading mistook that growth for a manual scroll-up
    // and parked the transcript mid-history.
    expect(nextFollow(true, 500, 500, 1200, 500)).toBe(true);
  });

  it("stops following when the user really scrolled up", () => {
    expect(nextFollow(true, 500, 300, 1000, 500)).toBe(false);
  });

  it("follows again when the user is back at the bottom", () => {
    expect(nextFollow(false, 300, 500, 1000, 500)).toBe(true);
  });

  it("stays not-following when the content grew while not following", () => {
    expect(nextFollow(false, 300, 300, 1200, 500)).toBe(false);
  });

  it("ignores a sub-pixel jitter as a scroll-up", () => {
    // Fractional scroll offsets are normal; only a real move up counts.
    expect(nextFollow(true, 500, 499.5, 1200, 500)).toBe(true);
  });

  it("drops follow on a single whole-pixel step up", () => {
    // Slow wheel or keyboard nudges move one pixel at a time; each step
    // advances the reference, so a 1px step itself has to count.
    expect(nextFollow(true, 500, 499, 1200, 500)).toBe(false);
  });

  it("keeps following when the user scrolled down but the bottom is not reached", () => {
    expect(nextFollow(true, 300, 400, 1200, 500)).toBe(true);
  });
});

describe("restoreScrollTarget (per-tab scroll restore)", () => {
  it("scrolls by the difference between the anchor's current and its saved offset", () => {
    // The anchor sits 300px below the container top now, but it was 100px
    // below when the tab was left → scroll down by 200px.
    expect(restoreScrollTarget(0, 300, 100, 2000, 500)).toBe(200);
  });

  it("keeps the current scroll position when the anchor did not move", () => {
    expect(restoreScrollTarget(400, 120, 120, 2000, 500)).toBe(400);
  });

  it("clamps a negative target to the top of the list", () => {
    expect(restoreScrollTarget(0, -300, 100, 2000, 500)).toBe(0);
  });

  it("clamps a target beyond the scrollable range to the bottom", () => {
    expect(restoreScrollTarget(0, 5000, 100, 2000, 500)).toBe(1500);
  });

  it("returns 0 for a list that cannot scroll at all", () => {
    expect(restoreScrollTarget(0, 300, 100, 400, 500)).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The anchor helpers — plain stubs, no DOM (the node test env has none).
// ─────────────────────────────────────────────────────────────────────────

/** Stub block element for the anchor helpers. */
function stubNode(
  id: string,
  rect: { top: number; bottom: number; width: number; height: number },
  hidden = false,
): AnchorElementLike {
  return {
    getBoundingClientRect: () => rect,
    getClientRects: () => (hidden ? [] : [rect]),
    getAttribute: (name: string) => (name === "data-block-id" ? id : null),
  };
}

/** Stub scroll container for the anchor helpers. */
function stubContainer(top: number, nodes: AnchorElementLike[]): AnchorContainerLike {
  return {
    getBoundingClientRect: () => ({ top }),
    querySelectorAll: () => nodes,
  };
}

describe("isLaidOut (hidden anchors are not anchors)", () => {
  it("treats a display:none element (no client rects) as not laid out", () => {
    // A collapsed tool-call stack renders its anchor with display:none —
    // its rect is all zeros, so it must never be used as a scroll anchor.
    expect(isLaidOut(stubNode("hidden", { top: 0, bottom: 0, width: 0, height: 0 }, true))).toBe(false);
  });

  it("treats a zero-size element as not laid out", () => {
    expect(isLaidOut(stubNode("empty", { top: 10, bottom: 10, width: 0, height: 0 }))).toBe(false);
  });

  it("accepts a normal visible block", () => {
    expect(isLaidOut(stubNode("visible", { top: 10, bottom: 40, width: 300, height: 30 }))).toBe(true);
  });
});

describe("findAnchorBlock (the topmost visible block)", () => {
  it("skips a hidden first block and picks the next visible one", () => {
    const container = stubContainer(-10, [
      stubNode("hidden", { top: 0, bottom: 0, width: 0, height: 0 }, true),
      stubNode("visible", { top: 120, bottom: 160, width: 300, height: 40 }),
    ]);
    expect(findAnchorBlock(container)).toEqual({ id: "visible", offset: 130 });
  });

  it("returns null when every block is above the container top", () => {
    const container = stubContainer(100, [
      stubNode("a", { top: 0, bottom: 40, width: 300, height: 40 }),
      stubNode("b", { top: 50, bottom: 90, width: 300, height: 40 }),
    ]);
    expect(findAnchorBlock(container)).toBeNull();
  });

  it("reports a negative offset for a block that starts above the viewport", () => {
    const container = stubContainer(100, [
      stubNode("a", { top: 40, bottom: 200, width: 300, height: 160 }),
    ]);
    expect(findAnchorBlock(container)).toEqual({ id: "a", offset: -60 });
  });
});

describe("shouldAdvanceScrollRef (slow scroll-up must not be lost)", () => {
  it("does not advance the reference on a sub-pixel move without a follow edge", () => {
    expect(shouldAdvanceScrollRef(true, true, 499.6, 500)).toBe(false);
  });

  it("advances the reference on a real (>= 1px) move", () => {
    expect(shouldAdvanceScrollRef(true, true, 499, 500)).toBe(true);
  });

  it("advances the reference when the follow state flips", () => {
    expect(shouldAdvanceScrollRef(true, false, 499.6, 500)).toBe(true);
    expect(shouldAdvanceScrollRef(false, true, 500, 499.6)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Stack consecutive terminal tool-call cards (ANY mix of tool
// names — a single-tool run is the special case). Pure-logic tests for the
// grouping projection and its helpers (no DOM, no jsdom — same posture as the
// isAtBottom/needsSnap tests above).
// ─────────────────────────────────────────────────────────────────────────

/** Minimal tool_call block builder — only the fields the projection reads. */
function mkToolCall(overrides: Partial<ToolCallBlock> = {}): ToolCallBlock {
  return {
    kind: "tool_call",
    id: "tc-1",
    toolCallId: "tc-1",
    toolName: "Bash",
    input: { command: "ls" },
    status: "success",
    modelText: null,
    snapshots: { before: null, after: null },
    subagent: null,
    workflow: null,
    ...overrides,
  };
}

describe("isTerminalStatus", () => {
  it("returns true for every settled outcome", () => {
    for (const status of ["success", "error", "invalid_input", "denied", "timed_out", "cancelled"] as const) {
      expect(isTerminalStatus(status)).toBe(true);
    }
  });

  it("returns false for live statuses (proposed/running must stay visible)", () => {
    expect(isTerminalStatus("proposed")).toBe(false);
    expect(isTerminalStatus("running")).toBe(false);
  });
});

describe("aggregateStackStatus", () => {
  it("is success iff every member is success", () => {
    expect(aggregateStackStatus([mkToolCall({ status: "success" }), mkToolCall({ status: "success" })])).toBe(
      "success",
    );
  });

  it("is mixed when any member is not success", () => {
    expect(aggregateStackStatus([mkToolCall({ status: "success" }), mkToolCall({ status: "error" })])).toBe("mixed");
    expect(aggregateStackStatus([mkToolCall({ status: "error" }), mkToolCall({ status: "denied" })])).toBe("mixed");
  });
});

describe("stackBadgeText", () => {
  it("reports Success when no member failed", () => {
    expect(stackBadgeText([mkToolCall({ status: "success" }), mkToolCall({ status: "success" })])).toBe("Success");
  });

  it("reports Failed when every member failed", () => {
    expect(stackBadgeText([mkToolCall({ status: "error" }), mkToolCall({ status: "denied" })])).toBe("Failed");
  });

  it("reports the failed count for a mixed stack", () => {
    expect(
      stackBadgeText([
        mkToolCall({ status: "success" }),
        mkToolCall({ status: "error" }),
        mkToolCall({ status: "denied" }),
      ]),
    ).toBe("2 failed");
  });
});

describe("stackLabel", () => {
  it("pluralizes for a stack (≥2)", () => {
    expect(stackLabel(2)).toBe("2 calls");
    expect(stackLabel(3)).toBe("3 calls");
    expect(stackLabel(10)).toBe("10 calls");
  });

  it("uses the singular form at count 1 (defensive — a stack always holds ≥2)", () => {
    expect(stackLabel(1)).toBe("1 call");
  });
});

describe("stackHeaderLabel (never masquerade as one tool name)", () => {
  it("returns the single tool name for a one-type run", () => {
    expect(stackHeaderLabel([mkToolCall({ toolName: "Bash" }), mkToolCall({ toolName: "Bash" })])).toBe("Bash");
  });

  it("joins two distinct names with a comma (first-appearance order)", () => {
    expect(stackHeaderLabel([mkToolCall({ toolName: "Bash" }), mkToolCall({ toolName: "Read" })])).toBe("Bash, Read");
  });

  it("deduplicates repeated names within a two-type run", () => {
    expect(
      stackHeaderLabel([
        mkToolCall({ toolName: "Bash" }),
        mkToolCall({ toolName: "Read" }),
        mkToolCall({ toolName: "Bash" }),
      ]),
    ).toBe("Bash, Read");
  });

  it("collapses three distinct names to the first two + a count tail", () => {
    expect(
      stackHeaderLabel([
        mkToolCall({ toolName: "Bash" }),
        mkToolCall({ toolName: "Read" }),
        mkToolCall({ toolName: "Grep" }),
      ]),
    ).toBe("Bash, Read +1");
  });

  it("falls back to the neutral 'Tool calls' label for a run spanning 4+ distinct tools", () => {
    expect(
      stackHeaderLabel([
        mkToolCall({ toolName: "Bash" }),
        mkToolCall({ toolName: "Read" }),
        mkToolCall({ toolName: "Grep" }),
        mkToolCall({ toolName: "Glob" }),
      ]),
    ).toBe("Tool calls");
  });
});

describe("a stacked call whose agent did not complete", () => {
  const agent = (final: NonNullable<ToolCallBlock["subagent"]>["final"]): ToolCallBlock =>
    mkToolCall({
      toolName: "Agent",
      input: { prompt: "p" },
      subagent: { agentType: "explore", description: "d", model: null, engine: null, turns: 1, toolCalls: 1, lastTool: null, activity: [], activityDropped: 0, final },
    });

  it("counts as failed in the stack's badge and tint, though the call itself succeeded", () => {
    const stack = [mkToolCall(), agent({ status: "error", durationMs: 1 })];
    expect(aggregateStackStatus(stack)).toBe("mixed");
    expect(stackBadgeText(stack)).toBe("1 failed");
    expect(stackStatusClass(stack)).toBe("tool-call-status-error");
    expect(stackBadgeText([mkToolCall(), agent({ status: "cancelled", durationMs: -1 })])).toBe("1 failed");
  });

  it("an agent cut off by the output limit counts as failed", () => {
    const stack = [mkToolCall(), agent({ status: "completed", durationMs: 1, finalTurnFinishReason: "length" })];
    expect(aggregateStackStatus(stack)).toBe("mixed");
    expect(stackBadgeText(stack)).toBe("1 failed");
  });

  it("a background agent whose outcome was lost keeps the stack from reading Success", () => {
    const lost = mkToolCall({ toolName: "Agent", input: { prompt: "p", run_in_background: true }, subagent: null });
    const stack = [mkToolCall(), lost];
    expect(aggregateStackStatus(stack)).toBe("mixed");
    expect(stackBadgeText(stack)).toBe("1 unknown");
    expect(stackStatusClass(stack)).toBe("tool-call-status-unknown");
    // A failure outranks the unknown.
    const failed = [mkToolCall({ status: "error" }), lost];
    expect(stackBadgeText(failed)).toBe("1 failed");
    expect(stackStatusClass(failed)).toBe("tool-call-status-error");
  });

  it("an agent that completed keeps the stack a success", () => {
    const stack = [mkToolCall(), agent({ status: "completed", durationMs: 1 })];
    expect(aggregateStackStatus(stack)).toBe("success");
    expect(stackBadgeText(stack)).toBe("Success");
  });

  it("counts a recovered owner-ended promotion as unknown in the stack", () => {
    const lost = agent({ status: "cancelled", durationMs: -1, claudeProvisional: "owner-ended" });
    lost.status = "error";
    lost.subagent!.claudeBackgroundStartedAt = 1;
    const stack = [mkToolCall(), lost];
    expect(stackBadgeText(stack)).toBe("1 unknown");
    expect(stackStatusClass(stack)).toBe("tool-call-status-unknown");
  });
});

describe("stackStatusClass", () => {
  it("maps an all-success stack to the success tint", () => {
    expect(stackStatusClass([mkToolCall({ status: "success" }), mkToolCall({ status: "success" })])).toBe(
      "tool-call-status-success",
    );
  });

  it("maps a mixed or all-failed stack to the error tint", () => {
    expect(stackStatusClass([mkToolCall({ status: "success" }), mkToolCall({ status: "error" })])).toBe(
      "tool-call-status-error",
    );
    expect(stackStatusClass([mkToolCall({ status: "error" }), mkToolCall({ status: "denied" })])).toBe(
      "tool-call-status-error",
    );
  });
});

describe("groupTranscriptBlocks (any adjacent terminal tool calls stack)", () => {
  it("returns an empty array for no blocks", () => {
    expect(groupTranscriptBlocks([])).toEqual([]);
  });

  it("emits a single item for one tool_call", () => {
    const block = mkToolCall({ id: "a" });
    expect(groupTranscriptBlocks([block])).toEqual([{ kind: "single", block }]);
  });

  it("stacks two adjacent identical terminal tool calls (single-tool special case)", () => {
    const a = mkToolCall({ id: "a", toolCallId: "a" });
    const b = mkToolCall({ id: "b", toolCallId: "b" });
    const items = groupTranscriptBlocks([a, b]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool_stack", status: "success" });
    expect((items[0] as { blocks: ToolCallBlock[] }).blocks).toEqual([a, b]);
  });

  it("stacks two adjacent terminal tool calls with DIFFERENT tool names", () => {
    const a = mkToolCall({ id: "a", toolName: "Bash" });
    const b = mkToolCall({ id: "b", toolName: "Read" });
    const items = groupTranscriptBlocks([a, b]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool_stack" });
    expect((items[0] as { blocks: ToolCallBlock[] }).blocks).toEqual([a, b]);
  });

  it("stacks three adjacent mixed terminal tool calls and preserves order", () => {
    const a = mkToolCall({ id: "a", toolName: "Bash" });
    const b = mkToolCall({ id: "b", toolName: "Read" });
    const c = mkToolCall({ id: "c", toolName: "Grep" });
    const items = groupTranscriptBlocks([a, b, c]);
    expect(items).toHaveLength(1);
    const stack = items[0] as { kind: "tool_stack"; blocks: ToolCallBlock[] };
    expect(stack.blocks.map((blk) => blk.id)).toEqual(["a", "b", "c"]);
  });

  it("breaks a run when a different kind sits between terminal calls", () => {
    const a = mkToolCall({ id: "a" });
    const sep: TranscriptBlock = { kind: "assistant_text", id: "sep", text: "thinking..." };
    const b = mkToolCall({ id: "b" });
    expect(groupTranscriptBlocks([a, sep, b])).toEqual([
      { kind: "single", block: a },
      { kind: "single", block: sep },
      { kind: "single", block: b },
    ]);
  });

  it("does NOT stack a proposed/running card next to a terminal one (active work stays visible)", () => {
    const running = mkToolCall({ id: "r", status: "running" });
    const terminal = mkToolCall({ id: "t", status: "success" });
    expect(groupTranscriptBlocks([running, terminal])).toEqual([
      { kind: "single", block: running },
      { kind: "single", block: terminal },
    ]);
    expect(groupTranscriptBlocks([terminal, running])).toEqual([
      { kind: "single", block: terminal },
      { kind: "single", block: running },
    ]);
  });

  it("does NOT stack a settled Agent call whose background subagent is still running, until it ends", () => {
    const live: NonNullable<ToolCallBlock["subagent"]> = {
      agentType: "code-writer", description: "Implement the parser", model: null, engine: null,
      turns: 3, toolCalls: 3, lastTool: "Edit", activity: [], activityDropped: 0, final: null,
    };
    const write = mkToolCall({ id: "w", toolName: "Write" });
    const agent = mkToolCall({ id: "ag", toolName: "Agent", input: { run_in_background: true }, subagent: live });
    const bash = mkToolCall({ id: "b" });
    expect(groupTranscriptBlocks([write, agent, bash])).toEqual([
      { kind: "single", block: write },
      { kind: "single", block: agent },
      { kind: "single", block: bash },
    ]);
    const ended = { ...agent, subagent: { ...live, final: { status: "completed" as const, durationMs: 1000 } } };
    expect(groupTranscriptBlocks([write, ended, bash])).toEqual([
      { kind: "tool_stack", blocks: [write, ended, bash], status: "success" },
    ]);
  });

  it("aggregates a mixed-status stack as mixed with an honest failed count", () => {
    const a = mkToolCall({ id: "a", status: "success" });
    const b = mkToolCall({ id: "b", status: "error" });
    const items = groupTranscriptBlocks([a, b]);
    expect(items).toHaveLength(1);
    const stack = items[0] as { kind: "tool_stack"; status: string; blocks: ToolCallBlock[] };
    expect(stack.status).toBe("mixed");
    expect(stackBadgeText(stack.blocks)).toBe("1 failed");
  });

  it("never wraps a lone eligible card (minimum-2 invariant)", () => {
    const a = mkToolCall({ id: "a" });
    const sep: TranscriptBlock = { kind: "assistant_text", id: "sep", text: "x" };
    const b = mkToolCall({ id: "b" });
    // a and b are both terminal, but separated by a non-tool block → each is a lone single.
    const items = groupTranscriptBlocks([a, sep, b]);
    expect(items.every((it) => it.kind === "single")).toBe(true);
    expect(items.filter((it) => it.kind === "tool_stack")).toHaveLength(0);
  });

  it("preserves block order across a mix of stacks and singles", () => {
    const a = mkToolCall({ id: "a", toolName: "Bash" });
    const b = mkToolCall({ id: "b", toolName: "Read" });
    const sep: TranscriptBlock = { kind: "assistant_text", id: "sep", text: "x" };
    const c = mkToolCall({ id: "c", toolName: "Grep" });
    // a+b form a mixed-type stack; sep breaks the run; c is a lone single.
    const items = groupTranscriptBlocks([a, b, sep, c]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "tool_stack" });
    expect((items[0] as { blocks: ToolCallBlock[] }).blocks.map((blk) => blk.id)).toEqual(["a", "b"]);
    expect(items[1]).toMatchObject({ kind: "single", block: sep });
    expect(items[2]).toMatchObject({ kind: "single" });
  });

  it("starts a fresh run after a gap splits a sequence of terminal calls", () => {
    const a = mkToolCall({ id: "a" });
    const b = mkToolCall({ id: "b" });
    const sep: TranscriptBlock = { kind: "assistant_text", id: "sep", text: "x" };
    const c = mkToolCall({ id: "c" });
    const d = mkToolCall({ id: "d" });
    const items = groupTranscriptBlocks([a, b, sep, c, d]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "tool_stack" });
    expect(items[1]).toMatchObject({ kind: "single", block: sep });
    expect(items[2]).toMatchObject({ kind: "tool_stack" });
  });
});

function retryMeta(overrides: Partial<ErrorRetryMeta> = {}): ErrorRetryMeta {
  return { attemptsMade: 3, maxAttempts: 3, retryable: true, hadModelOutput: false, code: "connect_timeout", ...overrides };
}

describe("formatErrorRetrySuffix (W8 — mirrors cli/render.ts wording)", () => {
  it("is empty when the event carries no retry metadata (pre-W7b byte parity)", () => {
    expect(formatErrorRetrySuffix(undefined)).toBe("");
  });

  it("is empty when the turn never retried (attemptsMade === 0)", () => {
    expect(formatErrorRetrySuffix(retryMeta({ attemptsMade: 0 }))).toBe("");
  });

  it("uses the singular 'attempt' for exactly one retry", () => {
    expect(formatErrorRetrySuffix(retryMeta({ attemptsMade: 1 }))).toBe(" (after 1 automatic retry)");
  });

  it("uses the plural 'attempts' for more than one retry", () => {
    expect(formatErrorRetrySuffix(retryMeta({ attemptsMade: 3 }))).toBe(" (after 3 automatic retries)");
  });
  it("explains the output boundary after earlier automatic retries", () => {
    expect(formatErrorRetrySuffix({ ...retryMeta({ attemptsMade: 2 }), replayStopped: "output_started" })).toBe(" (after 2 automatic retries) Stream interrupted after output began; automatic retry stopped.");
  });

});

describe("formatStreamRetryLine (W8 — mirrors cli/render.ts's '[retry N/M in X s: reason]')", () => {
  it("formats attempt/limit/delay/reason, with the delay in seconds", () => {
    expect(formatStreamRetryLine(1, 3, 500, "connect refused")).toBe("Retry 1 in 0.5 s: connect refused");
    expect(formatStreamRetryLine(2, 3, 1000, "ECONNRESET")).toBe("Retry 2 in 1.0 s: ECONNRESET");
  });

  it("shows a raw float delay as one decimal of seconds, never ms noise", () => {
    expect(formatStreamRetryLine(1, 8, 791.1655902966864, "connect timeout")).toBe(
      "Retry 1 in 0.8 s: connect timeout",
    );
  });

  it("drops the total once the network budget runs past maxRetries (review: no 9/8)", () => {
    expect(formatStreamRetryLine(8, 8, 500, "network")).toBe("Retry 8 in 0.5 s: network");
    expect(formatStreamRetryLine(9, 8, 500, "network")).toBe("Retry 9 in 0.5 s: network");
  });

  // Review F5/F8(c): a retry after a recovered network wait fires at once —
  // the wait duration reads as "network back after N s", never as a pending
  // delay ("Retry 3 in 812.4 s" was the reported defect).
  it("renders a recovered wait as retry-now with the wait duration (4772 review F5)", () => {
    expect(formatStreamRetryLine(3, 8, 0, "connect timeout", 812_400)).toBe(
      "Retry 3 now (network back after 812.4 s): connect timeout",
    );
  });
});

describe("formatLoopEndLine (loop-end footer wording)", () => {
  // Audit D15: "2 TURNS · 2M 12S · 00:02" mixed a duration with a bare
  // clock-like field whose unit was unclear. The clock time is now named
  // ("at 00:02") and turns are sentence case.
  it("labels the wall-clock field with 'at' so its unit is unambiguous", () => {
    const endedAt = new Date(2026, 9, 30, 0, 2, 11).getTime();
    expect(
      formatLoopEndLine({ kind: "loop_end", id: "loop_end:t1", reason: "completed", turns: 2, durationMs: 132_000, at: endedAt }, endedAt + 1000),
    ).toMatch(/\(2 turns · 2m 12s · at .*00:02\)$/);
  });

  it("renders the same parts without the wall clock when the host sent no timestamp", () => {
    expect(
      formatLoopEndLine({ kind: "loop_end", id: "loop_end:t1", reason: "completed", turns: 2, durationMs: 132_000 }, 0),
    ).toBe("Turn ended: completed (2 turns · 2m 12s)");
  });

  it("keeps singular '1 turn' and drops the duration when the start time was never seen", () => {
    expect(
      formatLoopEndLine({ kind: "loop_end", id: "loop_end:t1", reason: "steered", turns: 1 }, 0),
    ).toBe("Turn ended: steered (1 turn)");
  });

  it("the max_turns stop keeps its own wording (turn-limit decision point)", () => {
    expect(
      formatLoopEndLine({ kind: "loop_end", id: "loop_end:t1", reason: "max_turns", turns: 3 }, 0),
    ).toBe("Stopped: turn limit reached (3 turns).");
  });
});

describe("showTryAgainButton (W8 button-visibility truth-table)", () => {
  const offer: RetryOffer = { loopEndBlockId: "loop_end:turn-1", text: "hello", images: [] };

  it("hidden when there is no armed offer at all (nonretryable / mid-stream — the store never arms `retry`)", () => {
    expect(showTryAgainButton(null, "loop_end:turn-1", "ready")).toBe(false);
  });

  it("shown on the SPECIFIC loop_end block the offer names, while connected", () => {
    expect(showTryAgainButton(offer, "loop_end:turn-1", "ready")).toBe(true);
  });

  it("hidden on any other block — an older failed turn's button never reappears once a newer turn supersedes it", () => {
    expect(showTryAgainButton(offer, "loop_end:turn-0", "ready")).toBe(false);
  });

  it("hidden while the connection is not ready (W8-FIX #1) — a click would silently drop the resend since setHostExited preserves the armed offer", () => {
    expect(showTryAgainButton(offer, "loop_end:turn-1", "host_exited")).toBe(false);
    expect(showTryAgainButton(offer, "loop_end:turn-1", "awaiting_port")).toBe(false);
    expect(showTryAgainButton(offer, "loop_end:turn-1", "awaiting_host_ready")).toBe(false);
  });
});

describe("showContinueButton (one-shot Continue on the max_turns loop_end row)", () => {
  const offer = { loopEndBlockId: "loop_end:turn-1" };

  it("shown when armed + matching block + ready connection + empty prompt queue", () => {
    expect(showContinueButton(offer, "loop_end:turn-1", "ready", 0)).toBe(true);
  });

  it("hidden while the prompt queue is non-empty — the held queue's Resume banner is the one-action continue then", () => {
    expect(showContinueButton(offer, "loop_end:turn-1", "ready", 1)).toBe(false);
    expect(showContinueButton(offer, "loop_end:turn-1", "ready", 3)).toBe(false);
  });

  it("hidden on any other block — the offer names its own max_turns row", () => {
    expect(showContinueButton(offer, "loop_end:turn-0", "ready", 0)).toBe(false);
  });

  it("hidden while the connection is not ready", () => {
    expect(showContinueButton(offer, "loop_end:turn-1", "host_exited", 0)).toBe(false);
    expect(showContinueButton(offer, "loop_end:turn-1", "awaiting_port", 0)).toBe(false);
    expect(showContinueButton(offer, "loop_end:turn-1", "awaiting_host_ready", 0)).toBe(false);
  });

  it("hidden when nothing is armed (one-shot consumed / never armed)", () => {
    expect(showContinueButton(null, "loop_end:turn-1", "ready", 0)).toBe(false);
  });
});

describe("showStandaloneRetry (FIX-A — fallback row visibility when the anchor is lost to respawn)", () => {
  const offer: RetryOffer = { loopEndBlockId: "loop_end:turn-1", text: "hello", images: [] };
  const anchorBlock: TranscriptBlock = { kind: "loop_end", id: "loop_end:turn-1", reason: "retryable", turns: 1 };
  // Hydration-shaped transcript (store.ts's projectHistoryToBlocks): ids are
  // `${item.id}:${partIdx}`, a namespace that can never contain a live-minted
  // `loop_end:${turnId}` — this is the exact post-respawn shape.
  const hydratedBlocks: TranscriptBlock[] = [
    { kind: "user_text", id: "abc-123:0", text: "hello" },
  ];

  it("hidden when there is no armed offer at all", () => {
    expect(showStandaloneRetry(null, hydratedBlocks, "ready")).toBe(false);
  });

  it("shown when armed + ready + no block in the transcript carries the anchor id (the respawn case)", () => {
    expect(showStandaloneRetry(offer, hydratedBlocks, "ready")).toBe(true);
  });

  it("hidden when the anchor block IS present — mutually exclusive with the anchored button, no double render", () => {
    expect(showStandaloneRetry(offer, [anchorBlock], "ready")).toBe(false);
  });

  it("hidden while the connection is not ready, even with the anchor absent", () => {
    expect(showStandaloneRetry(offer, hydratedBlocks, "host_exited")).toBe(false);
    expect(showStandaloneRetry(offer, hydratedBlocks, "awaiting_port")).toBe(false);
    expect(showStandaloneRetry(offer, hydratedBlocks, "awaiting_host_ready")).toBe(false);
  });

  it("discriminating pair: against a hydration-shaped transcript, showTryAgainButton is false for EVERY block while showStandaloneRetry is true — the unit-level encoding of the defect this fix closes", () => {
    for (const block of hydratedBlocks) {
      expect(showTryAgainButton(offer, block.id, "ready")).toBe(false);
    }
    expect(showStandaloneRetry(offer, hydratedBlocks, "ready")).toBe(true);
  });
});

describe("compactionRowText", () => {
  const card = (patch: Partial<Extract<TranscriptBlock, { kind: "compaction" }>>) =>
    ({ kind: "compaction", id: "compaction:0", status: "running", ...patch }) as Extract<
      TranscriptBlock,
      { kind: "compaction" }
    >;

  it("says WHICH compaction is running: the one you asked for reads differently from the one the window forced", () => {
    expect(compactionRowText(card({ trigger: "manual" }))).toBe("Compacting conversation…");
    expect(compactionRowText(card({ trigger: "auto" }))).toBe("Context window full — compacting conversation…");
    // A card whose start this tab never saw claims neither cause.
    expect(compactionRowText(card({}))).toBe("Compacting conversation…");
  });

  it("a finished compaction carries BOTH readings — the row exists to explain the meter's fall", () => {
    const text = compactionRowText(card({ status: "done", preTokens: 10_703, postTokens: 509 }));
    expect(text).toContain("10703");
    expect(text).toContain("509");
  });

  it("a post-swap reading the host declined to give prints \"?\", never an invented zero", () => {
    expect(compactionRowText(card({ status: "done", preTokens: 10_703 }))).toBe("Conversation compacted (before: 10703 tokens)");
    expect(compactionRowText(card({ status: "done", preTokens: 10_703 }))).not.toContain("0 tokens");
  });

  it("a not-ok compaction names its reason, and says so plainly when the host gave none", () => {
    expect(compactionRowText(card({ status: "failed", error: "model unreachable" }))).toBe(
      "Compaction not applied: model unreachable",
    );
    expect(compactionRowText(card({ status: "failed" }))).toBe("Compaction not applied: unknown error");
  });

  // Live smoke, 07.09: two turns of history and `/compact` returns a no-op —
  // core's empty-prefix return, whose own comment (context/manager.ts) reads
  // "nothing to compact. Not a failure." UI audit v0.0.49 §C3: the wire now says
  // WHICH outcome it was (`skipped`), so the row prints the host's plain
  // sentence verbatim instead of stacking a second verdict over it.
  it("a structural no-op prints the host's own sentence, with no second verdict on top", () => {
    const skipped = compactionRowText(
      card({
        status: "failed",
        skipped: true,
        error: "Nothing to compact yet — the conversation is too short",
      }),
    );
    expect(skipped).toBe("Nothing to compact yet — the conversation is too short");
    expect(skipped).not.toMatch(/^Compaction failed/);
    // The jargon this replaced: internal vocabulary, and the "compaction …
    // compaction" stutter — neither may come back.
    expect(skipped).not.toMatch(/compaction skipped/i);
    expect(skipped).not.toMatch(/keep-recent|prefix/i);
    expect((skipped.match(/compaction/gi) ?? []).length).toBe(0);
  });
});

describe("topmostVisibleUserIndex (minimap scroll-spy core, 4086 follow-up)", () => {
  const spy = (tops: readonly number[], top: number, height: number): number | null =>
    topmostVisibleUserIndex(tops.length, (i) => tops[i]!, top, height);

  it("reads only O(log n) tops (lazy layout reads, not one rect per bubble)", () => {
    const tops = Array.from({ length: 1024 }, (_, i) => i * 10);
    let reads = 0;
    const result = topmostVisibleUserIndex(tops.length, (i) => { reads += 1; return tops[i]!; }, 0, 5000);
    expect(result).toBe(250);
    expect(reads).toBeLessThanOrEqual(11);
  });

  // Container top 100, height 500 -> midpoint 350.
  const tops = [120, 240, 360, 480, 600];

  it("returns the last bubble whose top is above the container midpoint", () => {
    expect(spy(tops, 100, 500)).toBe(1); // 240 <= 350 < 360
  });

  it("a bubble exactly on the midpoint counts as visible", () => {
    expect(spy([100, 350, 500], 100, 500)).toBe(1);
  });

  it("all bubbles above the midpoint -> the last index", () => {
    expect(spy([110, 120, 130], 100, 500)).toBe(2);
  });

  it("all bubbles below the midpoint -> the first index still wins (caller clamps to turn 1)", () => {
    // Binary search yields null only when NO top <= midpoint; with tops
    // starting above the window the candidate stays null…
    expect(spy([400, 500, 600], 100, 500)).toBe(null);
    // …and MessageList's `candidate ?? (tops.length > 0 ? 0 : null)` maps
    // that to 0 so turn 1 is highlighted — nothing earlier exists.
  });

  it("an empty bubble list yields null", () => {
    expect(spy([], 100, 500)).toBe(null);
  });

  it("a single bubble above the midpoint is index 0", () => {
    expect(spy([200], 100, 500)).toBe(0);
    expect(spy([900], 100, 500)).toBe(null);
  });
});

describe("isAtTranscriptBottom (minimap scroll-spy bottom detector)", () => {
  it("is true at the exact bottom", () => {
    expect(isAtTranscriptBottom(1000, 1500, 500)).toBe(true);
  });

  it("tolerates 2px of slack but not 3px", () => {
    expect(isAtTranscriptBottom(998, 1500, 500)).toBe(true);
    expect(isAtTranscriptBottom(997, 1500, 500)).toBe(false);
  });

  it("handles sub-pixel offsets", () => {
    expect(isAtTranscriptBottom(999.5, 1500, 500)).toBe(true);
    expect(isAtTranscriptBottom(996.5, 1500, 500)).toBe(false);
  });

  it("is false in the middle of the transcript", () => {
    expect(isAtTranscriptBottom(0, 1500, 500)).toBe(false);
  });
});

describe("minimapSpyCandidate (the minimap bottom override, decided in one pure place)", () => {
  // Container top 100, clientHeight 500 -> midpoint 350.
  const CONTAINER_TOP = 100;
  const CLIENT_HEIGHT = 500;
  const candidate = (
    tops: readonly number[],
    scrollTop: number,
    scrollHeight: number,
  ): number | null =>
    minimapSpyCandidate(tops.length, (i) => tops[i]!, CONTAINER_TOP, CLIENT_HEIGHT, scrollTop, scrollHeight);
  const midpoint = (tops: readonly number[]): number | null =>
    topmostVisibleUserIndex(tops.length, (i) => tops[i]!, CONTAINER_TOP, CLIENT_HEIGHT);

  it("at the bottom of a scrolling transcript the last turn wins (short final turn)", () => {
    // The last bubble (top 480) is below the midpoint, so the midpoint rule
    // alone yields the second-to-last turn — at the bottom the last turn
    // must be the active one.
    const tops = [120, 240, 480];
    expect(midpoint(tops)).toBe(1);
    expect(candidate(tops, 1000, 1500)).toBe(2);
  });

  it("scrolled up, the midpoint rule decides", () => {
    const tops = [120, 240, 480];
    expect(candidate(tops, 600, 1500)).toBe(midpoint(tops));
  });

  it("at the bottom but the last bubble above the midpoint, the midpoint rule decides", () => {
    const tops = [120, 240, 300];
    expect(candidate(tops, 1000, 1500)).toBe(midpoint(tops));
  });

  it("a transcript that does not scroll is never overridden", () => {
    const tops = [120, 240, 480];
    expect(candidate(tops, 0, 500)).toBe(midpoint(tops));
  });

  it("an empty bubble list yields null", () => {
    expect(candidate([], 1000, 1500)).toBe(null);
  });
});

describe("usage limit — Codex account escape hatch", () => {
  const blocks = (): TranscriptBlock[] => [
    { kind: "usage_limit", id: "usage-1", notice: { kind: "usage_limit", code: 1308, resetAt: Date.UTC(2026, 10, 1, 0, 0, 0) } },
  ];
  const base = {
    blocks: blocks(),
    turn: { status: "idle" as const, turnId: null, requestId: null },
    workspace: null,
    connection: "ready" as const,
    retry: null,
    onTryAgain: () => {},
    continueOffer: null,
    onContinue: () => {},
    promptQueueLength: 0,
  };
  const controller = (): CodexContinueController => ({
    accounts: async () => [{ id: "work", label: "Work" }],
    continueOn: async () => ({ ok: true }),
  });

  it("offers the account picker instead of a dead-end hint", () => {
    const codexBlocks: TranscriptBlock[] = [{kind:"usage_limit",id:"codex",notice:{kind:"usage_limit",code:429,engine:"codex"}}];
    const html=renderToStaticMarkup(createElement(MessageList,{...base,blocks:codexBlocks,codexContinue:controller()}));
    // The banner's action is a real picker again, not a
    // sentence saying the feature does not exist.
    // Closed by default: the affordance is there, the list opens on click.
    expect(html).toContain("usage-limit-switch-account");
    expect(html).not.toContain("usage-limit-account-picker");
    expect(html).not.toContain("temporarily unavailable");
  });

  it("does not show the Codex notice for non-Codex quota errors", () => {
    const html=renderToStaticMarkup(createElement(MessageList,base));
    expect(html).not.toContain("temporarily unavailable");
  });

  it("a notice without a reset time renders without the \"Resets at\" clause (Codex 429 need not carry one)", () => {
    const html = renderToStaticMarkup(
      createElement(MessageList, {
        ...base,
        blocks: [
          { kind: "usage_limit", id: "usage-2", notice: { kind: "usage_limit", code: 429, engine: "codex" } },
        ],
      }),
    );
    expect(html).toContain("Provider quota is exhausted.");
    expect(html).not.toContain("Resets at");
  });
});
