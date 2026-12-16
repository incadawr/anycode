import { describe, expect, it, vi } from "vitest";
import type { HostToUiMessage } from "../shared/protocol.js";
import { Outbound } from "./session.js";
import { SessionEventFeed, SESSION_EVENT_TEXT_LIMIT } from "./session-event-feed.js";

const agent = (turnId: string, event: unknown): HostToUiMessage => ({ type: "agent_event", turnId, event } as HostToUiMessage);
const started = (turnId: string, requestId: string): HostToUiMessage => ({ type: "turn_started", turnId, requestId, startedAt: 1 } as HostToUiMessage);
const text = (turnId: string, t: string) => agent(turnId, { type: "text_delta", id: "b", text: t });

describe("SessionEventFeed", () => {
  it("assigns monotonic seq and pages through a cursor", async () => {
    const feed = new SessionEventFeed();
    feed.record(started("t1", "r1"));
    feed.record(text("t1", "a"));
    feed.record(text("t1", "b"));
    const first = await feed.read({ limit: 2, waitMs: 0 });
    expect(first.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.reset).toBe(false);
    const second = await feed.read({ cursor: first.nextCursor, waitMs: 0 });
    expect(second.events.map((e) => e.seq)).toEqual([3]);
    const empty = await feed.read({ cursor: second.nextCursor, waitMs: 0 });
    expect(empty.events).toEqual([]);
    expect(empty.nextCursor).toBe(second.nextCursor);
  });

  it("tail returns nothing and positions at the end without waiting", async () => {
    const feed = new SessionEventFeed();
    feed.record(text("t1", "a"));
    const tail = await feed.read({ tail: true, waitMs: 25000 });
    expect(tail.events).toEqual([]);
    expect((await feed.read({ cursor: tail.nextCursor, waitMs: 0 })).events).toEqual([]);
    feed.record(text("t1", "b"));
    expect((await feed.read({ cursor: tail.nextCursor, waitMs: 0 })).events.map((e) => e.seq)).toEqual([2]);
  });

  it("a parked read wakes on the first new event and times out empty otherwise", async () => {
    vi.useFakeTimers();
    try {
      const feed = new SessionEventFeed();
      const { nextCursor } = await feed.read({ tail: true });
      const parked = feed.read({ cursor: nextCursor, waitMs: 5000 });
      await vi.advanceTimersByTimeAsync(1000);
      feed.record(text("t1", "hi"));
      expect((await parked).events).toMatchObject([{ type: "text_delta", text: "hi" }]);
      const idle = feed.read({ cursor: nextCursor.replace(/:\d+$/, ":1"), waitMs: 3000 });
      await vi.advanceTimersByTimeAsync(3000);
      expect((await idle).events).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("an abort signal releases a parked read", async () => {
    const feed = new SessionEventFeed();
    const controller = new AbortController();
    const parked = feed.read({ waitMs: 25000 }, controller.signal);
    controller.abort();
    expect((await parked).events).toEqual([]);
  });

  it("overflow and a foreign epoch answer reset with the oldest retained events", async () => {
    const feed = new SessionEventFeed(3);
    for (let i = 0; i < 5; i++) feed.record(text("t1", String(i)));
    const stale = await feed.read({ cursor: `${feed.epoch}:1`, waitMs: 0 });
    expect(stale.reset).toBe(true);
    expect(stale.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    const fresh = await feed.read({ cursor: `${feed.epoch}:2`, waitMs: 0 });
    expect(fresh.reset).toBe(false);
    const other = await feed.read({ cursor: "other:3", waitMs: 0 });
    expect(other.reset).toBe(true);
    expect((await feed.read({ cursor: "garbage", waitMs: 0 })).reset).toBe(true);
  });

  it("turn_end carries the requestId of turn_started and the error text", async () => {
    const feed = new SessionEventFeed();
    feed.record(started("t1", "req-1"));
    feed.record(agent("t1", { type: "loop_end", reason: "completed", turns: 1 }));
    feed.record(started("t2", "req-2"));
    feed.record(agent("t2", { type: "error", error: { name: "E", message: "boom" } }));
    feed.record(agent("t2", { type: "loop_end", reason: "error", turns: 1 }));
    const events = (await feed.read({ waitMs: 0 })).events.filter((e) => e.type === "turn_end");
    expect(events).toMatchObject([
      { turnId: "t1", requestId: "req-1", reason: "completed" },
      { turnId: "t2", requestId: "req-2", reason: "error", errorText: "boom" },
    ]);
  });

  it("projects tool lifecycle and truncates large payloads", async () => {
    const feed = new SessionEventFeed();
    feed.record(agent("t", { type: "tool_call", toolCall: { id: "c1", name: "Read", input: { file_path: "/a/b.ts" } } }));
    feed.record(agent("t", { type: "tool_call", toolCall: { id: "c2", name: "Bash", input: { command: "x".repeat(SESSION_EVENT_TEXT_LIMIT + 10) } } }));
    feed.record(agent("t", { type: "tool_execution_start", toolCallId: "c1", toolName: "Read", input: {} }));
    feed.record(agent("t", { type: "tool_result", outcome: { toolCallId: "c1", toolName: "Read", status: "success", modelText: "y".repeat(SESSION_EVENT_TEXT_LIMIT + 5), durationMs: 7 } }));
    feed.record(agent("t", { type: "tool_result", outcome: { toolCallId: "c2", toolName: "Bash", status: "denied", modelText: "no", durationMs: 1 } }));
    const events = (await feed.read({ waitMs: 0 })).events as any[];
    expect(events[0]).toMatchObject({ type: "tool_call", toolCallId: "c1", tool: "Read", paths: ["/a/b.ts"], input: { file_path: "/a/b.ts" } });
    expect(events[1].input).toBeUndefined();
    expect(events[1].title.length).toBeLessThanOrEqual(200);
    expect(events[2]).toMatchObject({ type: "tool_started", toolCallId: "c1" });
    expect(events[3]).toMatchObject({ status: "ok", truncated: true, durationMs: 7 });
    expect(events[3].text).toHaveLength(SESSION_EVENT_TEXT_LIMIT);
    expect(events[4]).toMatchObject({ status: "error", truncated: false, text: "no" });
  });

  it("TodoWrite also yields a plan event; plan_update drops priority", async () => {
    const feed = new SessionEventFeed();
    feed.record(agent("t", { type: "tool_call", toolCall: { id: "c", name: "TodoWrite", input: { todos: [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }] } } }));
    feed.record(agent("t", { type: "plan_update", planId: "p", entries: [{ content: "x", status: "completed", priority: "high" }] }));
    const events = (await feed.read({ waitMs: 0 })).events;
    expect(events.map((e) => e.type)).toEqual(["tool_call", "plan", "plan"]);
    expect(events[1]).toMatchObject({ entries: [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }] });
    expect((events[2] as any).entries[0]).toEqual({ content: "x", status: "completed" });
  });

  it("projects approvals and mode changes; skips internal events", async () => {
    const feed = new SessionEventFeed();
    feed.record({ type: "permission_request", requestId: "p1", toolName: "Bash", input: { command: "ls" }, mode: "ask", metadata: {} } as unknown as HostToUiMessage);
    feed.record({ type: "permission_request", requestId: "p2", toolName: "ExitPlanMode", input: {}, mode: "plan", metadata: {} } as unknown as HostToUiMessage);
    feed.record({ type: "permission_settled", requestId: "p1", behavior: "allow", origin: "ui" });
    feed.record({ type: "mode_changed", mode: "auto" } as HostToUiMessage);
    feed.record(agent("t", { type: "tool_input_delta", id: "x", delta: "{" }));
    feed.record(agent("t", { type: "subagent_start", toolCallId: "s" }));
    feed.record(agent("detached-subagent", { type: "text_delta", id: "b", text: "bg" }));
    feed.record({ type: "host_ready" } as unknown as HostToUiMessage);
    const events = (await feed.read({ waitMs: 0 })).events as any[];
    expect(events.map((e) => e.type)).toEqual(["approval_pending", "approval_pending", "approval_settled", "mode_changed"]);
    expect(events[0]).toMatchObject({ approvalId: "p1", tool: "Bash", description: "ls", answerable: true, externalApproval: false });
    expect(events[1].answerable).toBe(false);
    expect(events[2]).toMatchObject({ approvalId: "p1", behavior: "allow", origin: "ui" });
  });

  it("Outbound.emit feeds the session's event feed", async () => {
    const outbound = new Outbound();
    outbound.emit(started("t1", "r1"));
    outbound.emit(text("t1", "hello"));
    const page = await outbound.eventFeed.read({ waitMs: 0 });
    expect(page.events).toMatchObject([{ type: "turn_started", requestId: "r1" }, { type: "text_delta", text: "hello" }]);
  });
});
