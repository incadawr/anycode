/**
 * The Claude CLI's own subagents (its `Agent` tool), projected onto the
 * existing subagent_* events. Driven by the committed captures of a real
 * background agent (w0-19) and a real foreground agent (w0-20).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@anycode/core";
import { createDesktopStore } from "../../../renderer/src/store.js";
import type { ClaudeStreamMessage } from "./protocol.js";
import { BACKGROUND_AGENTS_ZERO_HOLD_MS, WAITING_AGENT_REMOVAL_HOLD_MS, ClaudeSubagentTasks, isClaudeSubagentFrame } from "./subagent-tasks.js";

const FIXTURES_DIR = join(new URL(".", import.meta.url).pathname, "contract", "fixtures");

function frames(file: string): ClaudeStreamMessage[] {
  return readFileSync(join(FIXTURES_DIR, file), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ClaudeStreamMessage);
}

function replay(file: string): AgentEvent[] {
  const tasks = new ClaudeSubagentTasks();
  return frames(file).flatMap((frame) => tasks.onFrame(frame));
}

function system(subtype: string, fields: Record<string, unknown>): ClaudeStreamMessage {
  return { type: "system", subtype, ...fields } as ClaudeStreamMessage;
}

const BACKGROUND_TOOL = "toolu_01AJKBpVVvTVqpg8nKBashrq";
const FOREGROUND_TOOL = "toolu_01RDu83vHyAmThJmAAheTCUb";

it("keeps the two nested w0-22 runs live after the parent card ends", () => {
  const store = createDesktopStore();
  const deliver = (event: AgentEvent) => {
    if (event.type === "subagent_start" || event.type === "subagent_end") {
      store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event });
    }
  };
  const tasks = new ClaudeSubagentTasks(deliver);
  try {
    for (const frame of frames("w0-22-nested-background-agents.jsonl")) {
      const events = tasks.onFrame(frame);
      events.forEach(deliver);
      if (events.some(event => event.type === "subagent_end")) break;
    }
    expect([...store.getState().liveClaudeAgents.values()].map(agent => agent.description)).toEqual(["Run sleep 12 echo A", "Run sleep 18 echo B"]);
  } finally { tasks.dispose(); }
});

describe("ClaudeSubagentTasks — a real background agent (w0-19)", () => {
  const events = replay("w0-19-background-agent.jsonl");

  it("recognizes only the live agent run before consuming its notification", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "agent", run_id: "run", tool_use_id: "tool", task_type: "local_agent" }));
    const done = system("task_notification", { task_id: "agent", run_id: "run", tool_use_id: "tool", status: "completed" });
    expect(tasks.knowsNotification(system("task_notification", { task_id: "agent", run_id: "old", tool_use_id: "tool" }))).toBe(false);
    expect(tasks.knowsNotification(done)).toBe(true);
    tasks.onFrame(done);
    expect(tasks.knowsNotification(done)).toBe(false);
  });

  it("emits start, an activity row per child tool call, a progress per task_progress, then one end, in wire order", () => {
    expect(events.map((event) => event.type)).toEqual([
      "subagent_start",
      "subagent_activity", "subagent_progress",
      "subagent_activity", "subagent_progress",
      "subagent_activity", "subagent_progress",
      "subagent_end",
    ]);
  });

  it("keys every event to the parent Agent tool_use id", () => {
    for (const event of events) expect(event).toMatchObject({ toolCallId: BACKGROUND_TOOL });
  });

  it("starts with the subagent type and the Agent call's description", () => {
    expect(events[0]).toEqual({
      type: "subagent_start",
      toolCallId: BACKGROUND_TOOL,
      agentType: "general-purpose",
      description: "Summarize anycode docs",
      claudeBackground: { startedAt: expect.any(Number) },
    });
  });

  it("reports the child's own tool calls as activity (the shared summarizer's subject), and the CLI's counters as progress", () => {
    expect(events[1]).toEqual({ type: "subagent_activity", toolCallId: BACKGROUND_TOOL, toolName: "Read", summary: "/workspace/README.md" });
    expect(events[2]).toEqual({ type: "subagent_progress", toolCallId: BACKGROUND_TOOL, turns: 1, toolCalls: 1, lastTool: "Read" });
    expect(events[5]).toEqual({ type: "subagent_activity", toolCallId: BACKGROUND_TOOL, toolName: "Read", summary: "/workspace/AGENTS.md" });
  });

  it("ends with the notification's status and usage; turns are the child's distinct model responses", () => {
    // Three Read calls arrive as three assistant frames of ONE response
    // (same message.id), then a final text response: two model rounds.
    expect(events.at(-1)).toEqual({
      type: "subagent_end",
      toolCallId: BACKGROUND_TOOL,
      status: "completed",
      turns: 2,
      toolCalls: 3,
      durationMs: 4010,
    });
  });
});

describe("ClaudeSubagentTasks — a real foreground agent (w0-20)", () => {
  const events = replay("w0-20-foreground-agent.jsonl");

  it("produces the same lifecycle for an agent that runs inside the parent turn", () => {
    expect(events.map((event) => event.type)).toEqual([
      "subagent_start",
      "subagent_progress", "subagent_activity",
      "subagent_progress", "subagent_activity",
      "subagent_end",
    ]);
    expect(events[2]).toEqual({ type: "subagent_activity", toolCallId: FOREGROUND_TOOL, toolName: "Read", summary: "/workspace/AGENTS.md" });
    expect(events.at(-1)).toMatchObject({ toolCallId: FOREGROUND_TOOL, status: "completed", turns: 1, toolCalls: 2, durationMs: 3574 });
  });

  it("never reports turn 0 once the child has used a tool (a tool call implies a model response)", () => {
    // Here the first task_progress arrives BEFORE the child's assistant frame.
    expect(events[1]).toMatchObject({ type: "subagent_progress", turns: 1, toolCalls: 1 });
  });
});

describe("ClaudeSubagentTasks — edge cases", () => {
  it("ignores tasks that are not agents (a background Bash command keeps its own card)", () => {
    const tasks = new ClaudeSubagentTasks();
    const events = [
      system("task_started", { task_id: "b1", tool_use_id: "toolu_bash", description: "npm test", task_type: "local_bash" }),
      system("task_progress", { task_id: "b1", tool_use_id: "toolu_bash", description: "running", usage: { tool_uses: 0 } }),
      system("task_notification", { task_id: "b1", tool_use_id: "toolu_bash", status: "completed" }),
    ].flatMap((frame) => tasks.onFrame(frame));
    expect(events).toEqual([]);
  });

  it("ignores progress and notifications for a task it never saw start", () => {
    const tasks = new ClaudeSubagentTasks();
    expect(tasks.onFrame(system("task_progress", { task_id: "x", tool_use_id: "toolu_x", description: "Reading", last_tool_name: "Read" }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "x", tool_use_id: "toolu_x", status: "completed" }))).toEqual([]);
  });

  it.each([
    ["completed", "completed"],
    ["failed", "error"],
    ["stopped", "cancelled"],
    ["killed", "cancelled"],
  ] as const)("maps notification status %s to %s", (wire, status) => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a", subagent_type: "Explore", description: "look", task_type: "local_agent" }));
    expect(tasks.onFrame(system("task_notification", { task_id: "a1", tool_use_id: "toolu_a", status: wire }))).toEqual([
      { type: "subagent_end", toolCallId: "toolu_a", status, turns: 0, toolCalls: 0, durationMs: -1 },
    ]);
  });

  it("keeps an Agent card open on a non-terminal report and accepts its real end", () => {
    const tasks = new ClaudeSubagentTasks();
    const identity = { task_id: "a1", tool_use_id: "toolu_a", task_type: "local_agent" };
    tasks.onFrame(system("task_started", identity));
    expect(tasks.onFrame(system("task_notification", { ...identity, status: "event" }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { ...identity, status: "completed" })))
      .toMatchObject([{ type: "subagent_end", status: "completed" }]);
  });

  it("task_progress yields counters only; its prose description is not turned into an activity row", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a", description: "look" }));
    expect(tasks.onFrame(system("task_progress", { task_id: "a1", tool_use_id: "toolu_a", description: "Reading a.ts", usage: { tool_uses: 0 } }))).toEqual([
      { type: "subagent_progress", toolCallId: "toolu_a", turns: 0, toolCalls: 0 },
    ]);
  });

  it("one activity row per child tool_use, once even if a frame is repeated; none for a child it cannot attach", () => {
    const tasks = new ClaudeSubagentTasks();
    const child = (parent: string, blocks: unknown[]): ClaudeStreamMessage =>
      ({ type: "assistant", parent_tool_use_id: parent, message: { id: "msg_1", model: "m", content: blocks } }) as ClaudeStreamMessage;
    const call = { type: "tool_use", id: "toolu_c1", name: "Bash", input: { command: "npm test\nmore" } };
    expect(tasks.onFrame(child("toolu_a", [call]))).toEqual([]);
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a" }));
    expect(tasks.onFrame(child("toolu_a", [{ type: "text", text: "thinking" }, call]))).toEqual([
      { type: "subagent_activity", toolCallId: "toolu_a", toolName: "Bash", summary: "npm test" },
    ]);
    expect(tasks.onFrame(child("toolu_a", [call]))).toEqual([]);
    expect(tasks.onFrame(child("toolu_a", [{ type: "tool_use", id: "toolu_c2", name: "mcp__x__y", input: {} }]))).toEqual([
      { type: "subagent_activity", toolCallId: "toolu_a", toolName: "mcp__x__y", summary: "" },
    ]);
  });

  it("settles a task once: a repeated notification is dropped", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a", description: "look" }));
    expect(tasks.onFrame(system("task_notification", { task_id: "a1", tool_use_id: "toolu_a", status: "completed" }))).toHaveLength(1);
    expect(tasks.onFrame(system("task_notification", { task_id: "a1", tool_use_id: "toolu_a", status: "completed" }))).toEqual([]);
  });

  it("falls back to a generic agent type when the CLI names none", () => {
    const tasks = new ClaudeSubagentTasks();
    expect(tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a" }))).toEqual([
      { type: "subagent_start", toolCallId: "toolu_a", agentType: "agent", description: "", claudeBackground: { startedAt: expect.any(Number) } },
    ]);
  });

  it("drops a task_started without a tool_use_id (nothing to attach it to)", () => {
    const tasks = new ClaudeSubagentTasks();
    expect(tasks.onFrame(system("task_started", { task_id: "a1", description: "look" }))).toEqual([]);
  });

  it("abandonAll settles every live task as cancelled, once", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a" }));
    tasks.onFrame(system("task_started", { task_id: "a2", tool_use_id: "toolu_b" }));
    tasks.onFrame(system("task_progress", { task_id: "a2", usage: { tool_uses: 2 } }));
    tasks.onFrame(system("task_notification", { task_id: "a1", status: "completed" }));
    expect(tasks.abandonAll()).toEqual([
      { type: "subagent_end", toolCallId: "toolu_b", status: "cancelled", turns: 1, toolCalls: 2, durationMs: -1 },
    ]);
    expect(tasks.abandonAll()).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "a2", status: "completed" }))).toEqual([]);
  });

  it("after detachLive a running task reports only to the detach sink; a task started later stays with its turn", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a" }));
    tasks.detachLive();
    expect(tasks.onFrame(system("task_progress", { task_id: "a1", usage: { tool_uses: 1 } }))).toEqual([]);
    expect(tasks.onFrame(system("task_started", { task_id: "a2", tool_use_id: "toolu_b" }))).toHaveLength(1);
    expect(tasks.onFrame(system("task_notification", { task_id: "a1", status: "completed" }))).toEqual([]);
    expect(detached).toEqual([
      { type: "subagent_progress", toolCallId: "toolu_a", turns: 1, toolCalls: 1 },
      { type: "subagent_end", toolCallId: "toolu_a", status: "completed", turns: 1, toolCalls: 1, durationMs: -1 },
    ]);
  });

  it("detachLive settles a foreground agent its turn left running as cancelled; a background one stays live", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "fg", tool_use_id: "toolu_fg", is_backgrounded: false }));
    tasks.onFrame(system("task_progress", { task_id: "fg", usage: { tool_uses: 2 } }));
    tasks.onFrame(system("task_started", { task_id: "bg", tool_use_id: "toolu_bg", is_backgrounded: true }));
    tasks.detachLive();
    expect(detached).toEqual([
      { type: "subagent_end", toolCallId: "toolu_fg", status: "cancelled", turns: 1, toolCalls: 2, durationMs: -1, claudeProvisional: "owner-ended" },
    ]);
    // The interrupted agent's late notification is not reported again.
    expect(tasks.onFrame(system("task_notification", { task_id: "fg", status: "stopped" }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "bg", status: "completed" }))).toEqual([]);
    expect(detached.at(-1)).toMatchObject({ type: "subagent_end", toolCallId: "toolu_bg", status: "completed" });
    expect(detached).toHaveLength(2);
  });

  it("a foreground agent the CLI later moves to the background (task_updated) stays live past its turn", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "t", run_id: "r", tool_use_id: "toolu_fg", is_backgrounded: false }));
    // Wire shape: task_updated names the task and run, never the tool call.
    expect(tasks.onFrame(system("task_updated", { task_id: "t", run_id: "r", patch: { is_backgrounded: true } })))
      .toMatchObject([{ type: "subagent_start", toolCallId: "toolu_fg", claudeBackground: { startedAt: expect.any(Number) } }]);
    tasks.detachLive();
    expect(detached).toEqual([]);
    tasks.onFrame(system("task_notification", { task_id: "t", run_id: "r", status: "completed" }));
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "toolu_fg", status: "completed" }]);
  });

  it("bounds the census after repeated owner interruptions without terminal frames", () => {
    const tasks = new ClaudeSubagentTasks();
    for (let i = 0; i < 700; i += 1) {
      tasks.onFrame(system("task_started", { task_id: `fg-${i}`, tool_use_id: `call-${i}`, is_backgrounded: false }));
      tasks.detachLive();
    }
    expect(tasks["census"].size).toBeLessThanOrEqual(500);
    expect([...tasks["census"].values()].every(entry => !entry.running)).toBe(true);
  });

  it("retires a foreground child with a missing parent and preserves one with a live background ancestor", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks(event => detached.push(event));
    const start = (id: string, parent?: string) => tasks.onFrame(system("task_started", {
      task_id: id, tool_use_id: `call-${id}`, parent_task_id: parent, is_backgrounded: parent === undefined ? true : false,
    }));
    start("orphan", "missed");
    start("background");
    start("child", "background");
    start("grandchild", "child");
    tasks.detachLive();
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "call-orphan", status: "cancelled" }]);
    expect(tasks["census"].get("orphan")?.running).toBe(false);
    expect([...tasks["tasks"].keys()]).toEqual(["background", "child", "grandchild"]);
  });

  it.each(["before", "after"])("counts a foreground agent moved to the background %s owner teardown", (timing) => {
    const updates: { count: number; abandoned: boolean }[] = [];
    const tasks = new ClaudeSubagentTasks(undefined, update => updates.push(update));
    const move = system("task_updated", { task_id: "a", run_id: "r", patch: { is_backgrounded: true } });
    tasks.onFrame(system("task_started", { task_id: "a", run_id: "r", tool_use_id: "call-a", is_backgrounded: false }));
    if (timing === "before") tasks.onFrame(move);
    tasks.detachLive();
    if (timing === "after") tasks.onFrame(move);
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    tasks.abandonAll();
  });

  it("restores an owner-retired agent that a later snapshot lists as running", () => {
    const updates: { count: number; abandoned: boolean }[] = [];
    const tasks = new ClaudeSubagentTasks(undefined, update => updates.push(update));
    tasks.onFrame(system("task_started", { task_id: "a", run_id: "r", tool_use_id: "call-a", is_backgrounded: false }));
    tasks.detachLive();
    tasks.onFrame(system("background_tasks_changed", { tasks: [{ task_id: "a", run_id: "r", task_type: "local_agent" }] }));
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
  });

  it.each(["before", "after", "snapshot"] as const)("counts the parent's live foreground children when the parent backgrounds %s teardown", (timing) => {
    const updates: { count: number }[] = [];
    const tasks = new ClaudeSubagentTasks(undefined, update => updates.push(update));
    const start = (id: string, parent?: string) => tasks.onFrame(system("task_started", {
      task_id: id, run_id: `run-${id}`, tool_use_id: `call-${id}`, parent_task_id: parent, is_backgrounded: false,
    }));
    start("parent");
    start("left", "parent");
    start("right", "parent");
    start("ended", "parent");
    if (timing !== "before") tasks.detachLive();
    tasks.onFrame(system("task_updated", { task_id: "ended", run_id: "run-ended", patch: { status: "completed" } }));
    tasks.onFrame(timing === "snapshot"
      ? system("background_tasks_changed", { tasks: [{ task_id: "parent", run_id: "run-parent", task_type: "local_agent" }] })
      : system("task_updated", { task_id: "parent", run_id: "run-parent", patch: { is_backgrounded: true } }));
    if (timing === "before") tasks.detachLive();
    expect(updates.at(-1)).toMatchObject({ count: 2 });
    expect(["left", "right", "ended"].map(id => tasks["census"].get(id)?.running)).toEqual([true, true, false]);
  });

  it("does not revive an old foreground child under a new run of its parent", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "old", tool_use_id: "first", is_backgrounded: false }));
    tasks.onFrame(system("task_started", { task_id: "child", parent_task_id: "p", tool_use_id: "child-call", is_backgrounded: false }));
    tasks.detachLive();
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "new", tool_use_id: "second", is_backgrounded: false }));
    tasks.onFrame(system("task_updated", { task_id: "p", run_id: "new", patch: { is_backgrounded: true } }));
    expect(tasks["census"].get("child")?.running).toBe(false);
    expect(tasks["tasks"].has("child")).toBe(false);
  });

  it("resumes an older agent with its original activity parent and cumulative tool baseline", () => {
    const tasks = new ClaudeSubagentTasks();
    for (let i = 0; i <= 500; i += 1) {
      tasks.onFrame(system("task_started", { task_id: `agent-${i}`, tool_use_id: `call-${i}` }));
      tasks.onFrame(system("task_notification", { task_id: `agent-${i}`, status: "completed", usage: { tool_uses: 3 } }));
    }
    tasks.onFrame(system("task_started", { task_id: "agent-0", tool_use_id: "resume-call" }));
    expect(tasks.onFrame({
      type: "assistant", parent_tool_use_id: "call-0",
      message: { id: "response", content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "README.md" } }] },
    } as unknown as ClaudeStreamMessage)).toMatchObject([{ type: "subagent_activity", toolCallId: "resume-call", toolName: "Read" }]);
    expect(tasks.onFrame(system("task_notification", { task_id: "agent-0", status: "completed", usage: { tool_uses: 4 } })))
      .toMatchObject([{ type: "subagent_end", toolCallId: "resume-call", toolCalls: 1 }]);
  });

  it("does not revive an owner-retired agent after an explicit terminal frame", () => {
    const updates: { count: number }[] = [];
    const tasks = new ClaudeSubagentTasks(undefined, update => updates.push(update));
    for (const terminal of [
      system("task_updated", { task_id: "a", patch: { status: "stopped" } }),
      system("task_notification", { task_id: "a", status: "stopped" }),
    ]) {
      tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "call-a", is_backgrounded: false }));
      tasks.detachLive();
      tasks.onFrame(terminal);
      tasks.onFrame(system("task_updated", { task_id: "a", patch: { is_backgrounded: true } }));
    }
    expect(updates).toEqual([]);
  });

  it("a task_updated of an earlier run does not background the current one", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "t", run_id: "r2", tool_use_id: "toolu_fg", is_backgrounded: false }));
    tasks.onFrame(system("task_updated", { task_id: "t", run_id: "r1", patch: { is_backgrounded: true } }));
    tasks.detachLive();
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "toolu_fg", status: "cancelled" }]);
  });

  it("an agent resumed after abandonAll counts its tools from the last cumulative count", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "t", tool_use_id: "toolu_a" }));
    tasks.onFrame(system("task_progress", { task_id: "t", usage: { tool_uses: 3 } }));
    tasks.abandonAll();
    tasks.onFrame(system("task_started", { task_id: "t", tool_use_id: "toolu_send" }));
    expect(tasks.onFrame(system("task_notification", { task_id: "t", status: "completed", usage: { tool_uses: 5 } }))).toMatchObject([
      { type: "subagent_end", toolCallId: "toolu_send", toolCalls: 2 },
    ]);
  });
});

/**
 * A task the tracker first sees outside an owner turn has no card in any turn:
 * its frames may later arrive inside an unrelated owner turn's stream, which
 * must not adopt them (w0-21: a background parent's foreground children start
 * while idle; w0-23: a nested agent restarts under a parent that already settled).
 */
describe("ClaudeSubagentTasks — tasks born detached", () => {
  it("a task started outside an owner turn is born detached", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    expect(tasks.onFrame(system("task_started", { task_id: "a1", tool_use_id: "toolu_a", is_backgrounded: false }), { detached: true })).toEqual([]);
    // Its later frames, inside an owner turn (default options), still go to the sink.
    expect(tasks.onFrame(system("task_progress", { task_id: "a1", usage: { tool_uses: 1 } }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "a1", status: "completed" }))).toEqual([]);
    expect(detached).toEqual([
      { type: "subagent_start", toolCallId: "toolu_a", agentType: "agent", description: "" },
      { type: "subagent_progress", toolCallId: "toolu_a", turns: 1, toolCalls: 1 },
      { type: "subagent_end", toolCallId: "toolu_a", status: "completed", turns: 1, toolCalls: 1, durationMs: -1 },
    ]);
  });

  it("a task whose parent is detached is born detached", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    tasks.detachLive();
    expect(tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }))).toEqual([]);
    expect(detached).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_c", agentType: "agent", description: "", claudeBackground: { startedAt: expect.any(Number) } }]);
  });

  it("a task whose parent is live and attached stays with the owner turn", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    expect(tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }))).toHaveLength(1);
  });

  it("a task whose live parent is known only to the census stays with the owner turn", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks(event => detached.push(event));
    tasks.onFrame(system("background_tasks_changed", { tasks: [{ task_id: "p", run_id: "rp", task_type: "local_agent" }] }));
    const child = system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false });
    expect(tasks.onFrame(child)).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_c" }]);
    expect(detached).toEqual([]);
  });

  it("a restart whose parent already settled is born detached", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    // w0-23's shape: the nested agent ends its run to wait on its own command;
    // its parent settles meanwhile; the CLI restarts it under the same task_id.
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc1", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: true }));
    tasks.onFrame(system("task_updated", { task_id: "p", run_id: "rp", patch: { status: "completed" } }));
    tasks.onFrame(system("task_notification", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", status: "completed" }));
    tasks.onFrame(system("task_updated", { task_id: "c", run_id: "rc1", patch: { status: "completed" } }));
    tasks.onFrame(system("task_notification", { task_id: "c", run_id: "rc1", tool_use_id: "toolu_c", status: "completed" }));
    expect(detached).toEqual([]);
    expect(tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc2", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: true }))).toEqual([]);
    expect(detached).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_c", agentType: "agent", description: "", claudeBackground: { startedAt: expect.any(Number) } }]);
  });

  it("detachLive keeps a born-detached foreground child of a live background agent running", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }), { detached: true });
    tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }), { detached: true });
    detached.length = 0;
    tasks.detachLive();
    expect(detached).toEqual([]);
    tasks.onFrame(system("task_notification", { task_id: "c", run_id: "rc", status: "completed" }));
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "toolu_c", status: "completed" }]);
  });

  it("detachLive still cancels a detached foreground child whose background parent was stopped meanwhile", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }));
    tasks.detachLive();
    tasks.onFrame(system("task_notification", { task_id: "p", run_id: "rp", status: "stopped" }));
    detached.length = 0;
    tasks.detachLive();
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "toolu_c", status: "cancelled" }]);
  });

  it("a child started under a parent that already settled is born detached", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    tasks.onFrame(system("task_notification", { task_id: "p", run_id: "rp", status: "completed" }));
    detached.length = 0;
    expect(tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }))).toEqual([]);
    expect(detached).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_c" }]);
  });

  it("a restart of a settled agent stays with the owner turn, and goes to the detached sink when idle", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    const start = (run: string, call: string, outsideTurn = false) => tasks.onFrame(
      system("task_started", { task_id: "a", run_id: run, tool_use_id: call, task_type: "local_agent", is_backgrounded: true }),
      { detached: outsideTurn },
    );
    start("r1", "toolu_a");
    tasks.onFrame(system("task_notification", { task_id: "a", run_id: "r1", status: "completed" }));
    expect(start("r2", "toolu_a")).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_a" }]);
    expect(detached).toEqual([]);

    tasks.onFrame(system("task_notification", { task_id: "a", run_id: "r2", status: "completed" }));
    expect(start("r3", "toolu_a", true)).toEqual([]);
    expect(detached).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_a" }]);
    tasks.onFrame(system("task_notification", { task_id: "a", run_id: "r3", status: "completed" }));
    detached.length = 0;
    expect(start("r4", "toolu_resume")).toMatchObject([{ type: "subagent_start", toolCallId: "toolu_resume" }]);
    expect(detached).toEqual([]);
  });

  it("detachLive does not cancel a foreground child of a live background agent", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: true }));
    tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }));
    tasks.detachLive();
    expect(detached).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", status: "completed" }))).toEqual([]);
    expect(detached).toMatchObject([{ type: "subagent_end", toolCallId: "toolu_c", status: "completed" }]);
  });

  it("detachLive still cancels a foreground child whose parent is foreground too", () => {
    const detached: AgentEvent[] = [];
    const tasks = new ClaudeSubagentTasks((event) => detached.push(event));
    tasks.onFrame(system("task_started", { task_id: "p", run_id: "rp", tool_use_id: "toolu_p", task_type: "local_agent", is_backgrounded: false }));
    tasks.onFrame(system("task_started", { task_id: "c", run_id: "rc", tool_use_id: "toolu_c", parent_task_id: "p", task_type: "local_agent", is_backgrounded: false }));
    tasks.detachLive();
    expect(detached).toMatchObject([
      { type: "subagent_end", toolCallId: "toolu_p", status: "cancelled" },
      { type: "subagent_end", toolCallId: "toolu_c", status: "cancelled" },
    ]);
  });
});

describe("ClaudeSubagentTasks — an agent resumed by SendMessage", () => {
  // Wire shape captured from claude 2.1.325: the resumed run reuses the task_id,
  // its task_* frames carry the SendMessage call's tool_use_id, and the child's
  // own frames still name the original Agent call as their parent.
  const AGENT_CALL = "toolu_agent";
  const SEND_CALL = "toolu_send";
  const child = (id: string, blocks: unknown[]): ClaudeStreamMessage =>
    ({ type: "assistant", parent_tool_use_id: AGENT_CALL, message: { id, model: "m", content: blocks } }) as ClaudeStreamMessage;

  function firstRun(tasks: ClaudeSubagentTasks): void {
    tasks.onFrame(system("task_started", { task_id: "t1", tool_use_id: AGENT_CALL, task_type: "local_agent", subagent_type: "general-purpose", description: "Read README" }));
    tasks.onFrame(child("msg_1", [{ type: "tool_use", id: "toolu_r1", name: "Read", input: { file_path: "/w/README.md" } }]));
    tasks.onFrame(system("task_progress", { task_id: "t1", tool_use_id: AGENT_CALL, usage: { tool_uses: 1 } }));
    tasks.onFrame(child("msg_2", [{ type: "text", text: "done" }]));
    tasks.onFrame(system("task_notification", { task_id: "t1", tool_use_id: AGENT_CALL, status: "completed", usage: { tool_uses: 1, duration_ms: 900 } }));
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the resumed run on the SendMessage call, with the child's own tool calls as its activity", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const tasks = new ClaudeSubagentTasks();
    firstRun(tasks);
    vi.setSystemTime(20_000);
    const events = [
      system("task_started", { task_id: "t1", tool_use_id: SEND_CALL, task_type: "local_agent", subagent_type: "general-purpose", description: "Read README" }),
      child("msg_3", [{ type: "tool_use", id: "toolu_r2", name: "Read", input: { file_path: "/w/AGENTS.md" } }]),
      system("task_progress", { task_id: "t1", tool_use_id: SEND_CALL, usage: { tool_uses: 2 }, last_tool_name: "Read" }),
      child("msg_4", [{ type: "text", text: "done" }]),
    ].flatMap((frame) => tasks.onFrame(frame));
    vi.setSystemTime(20_800);
    // The CLI's duration_ms runs from the agent's FIRST start (idle time included):
    // the resumed run's own duration is measured from its task_started.
    events.push(...tasks.onFrame(system("task_notification", { task_id: "t1", tool_use_id: SEND_CALL, status: "completed", usage: { tool_uses: 2, duration_ms: 10_700 } })));

    expect(events).toEqual([
      { type: "subagent_start", toolCallId: SEND_CALL, agentType: "general-purpose", description: "Read README", claudeBackground: { startedAt: 20_000 } },
      { type: "subagent_activity", toolCallId: SEND_CALL, toolName: "Read", summary: "/w/AGENTS.md" },
      { type: "subagent_progress", toolCallId: SEND_CALL, turns: 1, toolCalls: 1, lastTool: "Read" },
      { type: "subagent_end", toolCallId: SEND_CALL, status: "completed", turns: 2, toolCalls: 1, durationMs: 800 },
    ]);
  });

  it("matches a run's frames by run_id: the previous run's late frames never touch the resumed run, which counts from the last cumulative count", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "t1", run_id: "r1", tool_use_id: AGENT_CALL }));
    tasks.onFrame(system("task_progress", { task_id: "t1", run_id: "r1", tool_use_id: AGENT_CALL, usage: { tool_uses: 3 } }));
    tasks.onFrame(system("task_started", { task_id: "t1", run_id: "r2", tool_use_id: SEND_CALL }));
    expect(tasks.onFrame(system("task_progress", { task_id: "t1", run_id: "r1", tool_use_id: AGENT_CALL, usage: { tool_uses: 3 } }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "t1", run_id: "r1", tool_use_id: AGENT_CALL, status: "completed", usage: { tool_uses: 3 } }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "t1", run_id: "r2", tool_use_id: SEND_CALL, status: "completed", usage: { tool_uses: 4 } }))).toEqual([
      { type: "subagent_end", toolCallId: SEND_CALL, status: "completed", turns: 1, toolCalls: 1, durationMs: expect.any(Number) },
    ]);
  });

  it("without a run_id a run's frames are matched by their tool_use_id", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "t1", tool_use_id: AGENT_CALL }));
    tasks.onFrame(system("task_started", { task_id: "t1", tool_use_id: SEND_CALL }));
    expect(tasks.onFrame(system("task_notification", { task_id: "t1", tool_use_id: AGENT_CALL, status: "completed" }))).toEqual([]);
    expect(tasks.onFrame(system("task_notification", { task_id: "t1", tool_use_id: SEND_CALL, status: "completed" }))).toMatchObject([
      { type: "subagent_end", toolCallId: SEND_CALL, status: "completed" },
    ]);
  });

  it("an agent resumed while its first run is still tracked (no notification yet) moves to the new call", () => {
    const tasks = new ClaudeSubagentTasks();
    tasks.onFrame(system("task_started", { task_id: "t1", tool_use_id: AGENT_CALL }));
    expect(tasks.onFrame(system("task_started", { task_id: "t1", tool_use_id: SEND_CALL }))).toEqual([
      { type: "subagent_end", toolCallId: AGENT_CALL, status: "completed", turns: 0, toolCalls: 0, durationMs: -1 },
      { type: "subagent_start", toolCallId: SEND_CALL, agentType: "agent", description: "", claudeBackground: { startedAt: expect.any(Number) } },
    ]);
    expect(tasks.onFrame(child("msg_5", [{ type: "tool_use", id: "toolu_r3", name: "Read", input: {} }]))).toEqual([
      { type: "subagent_activity", toolCallId: SEND_CALL, toolName: "Read", summary: "" },
    ]);
  });
});

describe("ClaudeSubagentTasks — background agent count", () => {
  type Update = { count: number; abandoned: boolean; settledAt?: number; waiting?: { toolCallId: string; agentType: string; description: string; startedAt: number }[] };
  function tracker(): { tasks: ClaudeSubagentTasks; updates: Update[] } {
    const updates: Update[] = [];
    return { tasks: new ClaudeSubagentTasks(() => {}, (update) => updates.push(update)), updates };
  }
  const feed = (tasks: ClaudeSubagentTasks, file: string, end?: number): void => {
    for (const frame of frames(file).slice(0, end)) tasks.onFrame(frame);
  };
  const started = (taskId: string): ClaudeStreamMessage => system("task_started", { task_id: taskId, tool_use_id: `toolu_${taskId}`, task_type: "local_agent" });
  const settled = (taskId: string): ClaudeStreamMessage => system("task_updated", { task_id: taskId, patch: { status: "completed" } });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("w0-19 reports one background agent, then none once the zero hold ends", () => {
    const { tasks, updates } = tracker();
    feed(tasks, "w0-19-background-agent.jsonl");
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    vi.advanceTimersByTime(BACKGROUND_AGENTS_ZERO_HOLD_MS);
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 0, abandoned: false, settledAt: expect.any(Number) }]);
  });

  it("w0-20 (a foreground agent) reports nothing", () => {
    const { tasks, updates } = tracker();
    feed(tasks, "w0-20-foreground-agent.jsonl");
    vi.runAllTimers();
    expect(updates).toEqual([]);
  });

  it("w0-21 reports 1, 2, 1, 0 as the nested foreground children come and go", () => {
    const { tasks, updates } = tracker();
    feed(tasks, "w0-21-nested-foreground-agents.jsonl");
    vi.runAllTimers();
    expect(updates.map((update) => update.count)).toEqual([1, 2, 1, 0]);
    expect(updates.every((update) => !update.abandoned)).toBe(true);
  });

  it("w0-23 publishes no 0 while the nested agent waits on its Bash or restarts, only the final one", () => {
    const { tasks, updates } = tracker();
    const list = frames("w0-23-agent-restarted-by-own-task.jsonl");
    const restart = list.findIndex((frame, index) => index > 0 && (frame as { subtype?: string; run_id?: string }).subtype === "task_started" && (frame as { run_id?: string }).run_id === "0mwuleame-d87af27b");
    expect(restart).toBeGreaterThan(0);
    for (const frame of list.slice(0, restart)) tasks.onFrame(frame);
    // The CLI restarts the agent ~15 ms after its command ends.
    vi.advanceTimersByTime(15);
    for (const frame of list.slice(restart)) tasks.onFrame(frame);
    // The waiting row is added at once and its removal is held.
    expect(updates.map((update) => update.count)).toEqual([1, 2, 1, 1]);
    vi.advanceTimersByTime(BACKGROUND_AGENTS_ZERO_HOLD_MS);
    expect(updates).toEqual([
      { count: 1, abandoned: false },
      { count: 2, abandoned: false },
      { count: 1, abandoned: false },
      // The agent ended its run and waits on its own command: counted, and listed for the deck.
      { count: 1, abandoned: false, waiting: [{ toolCallId: expect.any(String), agentType: "general-purpose", description: "Run delayed echo command", startedAt: expect.any(Number) }] },
      // It restarted and finished within the hold of its row: the 0 clears the list.
      { count: 0, abandoned: false, settledAt: expect.any(Number) },
    ]);
  });

  it("lists an agent that ended its run while its own background command runs, until it restarts", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "toolu_a", task_type: "local_agent", is_backgrounded: true, description: "restarter" }));
    tasks.onFrame(system("task_started", { task_id: "c", tool_use_id: "toolu_c", task_type: "local_bash", is_backgrounded: true, parent_task_id: "a" }));
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    tasks.onFrame(system("task_notification", { task_id: "a", tool_use_id: "toolu_a", status: "completed" }));
    const waiting = { toolCallId: "toolu_a", agentType: "agent", description: "restarter", startedAt: expect.any(Number) };
    expect(updates.at(-1)).toEqual({ count: 1, abandoned: false, waiting: [waiting] });
    // Nothing else changed: no repeat.
    tasks.onFrame(system("task_progress", { task_id: "c", description: "still running" }));
    expect(updates).toHaveLength(2);
    // The command ends and the CLI restarts the agent: the row goes, the count stays.
    tasks.onFrame(system("task_notification", { task_id: "c", tool_use_id: "toolu_c", status: "completed" }));
    tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "toolu_a", task_type: "local_agent", is_backgrounded: true, description: "restarter" }));
    // The row is held, so the restart's start event can reach the deck first.
    expect(updates.at(-1)).toEqual({ count: 1, abandoned: false, waiting: [waiting] });
    vi.advanceTimersByTime(WAITING_AGENT_REMOVAL_HOLD_MS - 1);
    expect(updates.at(-1)).toEqual({ count: 1, abandoned: false, waiting: [waiting] });
    vi.advanceTimersByTime(1);
    expect(updates.at(-1)).toEqual({ count: 1, abandoned: false });
    tasks.onFrame(system("task_notification", { task_id: "a", tool_use_id: "toolu_a", status: "completed" }));
    vi.runAllTimers();
    expect(updates.at(-1)).toEqual({ count: 0, abandoned: false, settledAt: expect.any(Number) });
  });

  it("publishes a waiting row before the card's end reaches the deck", () => {
    const log: string[] = [];
    const tasks = new ClaudeSubagentTasks((event) => log.push(event.type), (update) => log.push(update.waiting ? "waiting" : `count ${update.count}`));
    const detached = { detached: true };
    tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "toolu_a", task_type: "local_agent", is_backgrounded: true, description: "restarter" }), detached);
    tasks.onFrame(system("task_started", { task_id: "c", tool_use_id: "toolu_c", task_type: "local_bash", is_backgrounded: true, parent_task_id: "a" }), detached);
    log.length = 0;
    tasks.onFrame(system("task_notification", { task_id: "a", tool_use_id: "toolu_a", status: "completed" }), detached);
    expect(log).toEqual(["waiting", "subagent_end"]);
  });

  it("drops the row of an agent whose command ended without a restart, after the hold", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "toolu_a", task_type: "local_agent", is_backgrounded: true, description: "restarter" }));
    tasks.onFrame(system("task_started", { task_id: "c", tool_use_id: "toolu_c", task_type: "local_bash", is_backgrounded: true, parent_task_id: "a" }));
    tasks.onFrame(system("task_started", { task_id: "b", tool_use_id: "toolu_b", task_type: "local_agent", is_backgrounded: true, description: "other" }));
    tasks.onFrame(system("task_notification", { task_id: "a", tool_use_id: "toolu_a", status: "completed" }));
    expect(updates.at(-1)).toMatchObject({ count: 2, waiting: [{ description: "restarter" }] });
    tasks.onFrame(system("task_notification", { task_id: "c", tool_use_id: "toolu_c", status: "killed" }));
    // The count drops with the agent, and the row is held for the hold.
    expect(updates.at(-1)).toMatchObject({ count: 1, waiting: [{ description: "restarter" }] });
    vi.advanceTimersByTime(WAITING_AGENT_REMOVAL_HOLD_MS);
    expect(updates.at(-1)).toEqual({ count: 1, abandoned: false });
  });

  it("drops the waiting list with the abandon", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(system("task_started", { task_id: "a", tool_use_id: "toolu_a", task_type: "local_agent", is_backgrounded: true, description: "restarter" }));
    tasks.onFrame(system("task_started", { task_id: "c", tool_use_id: "toolu_c", task_type: "local_bash", is_backgrounded: true, parent_task_id: "a" }));
    tasks.onFrame(system("task_notification", { task_id: "a", tool_use_id: "toolu_a", status: "completed" }));
    tasks.abandonAll();
    expect(updates.at(-1)).toEqual({ count: 0, abandoned: true });
  });

  it("publishes a real drop to 0 only after the hold", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(started("a"));
    tasks.onFrame(settled("a"));
    vi.advanceTimersByTime(BACKGROUND_AGENTS_ZERO_HOLD_MS - 1);
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    vi.advanceTimersByTime(1);
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 0, abandoned: false, settledAt: expect.any(Number) }]);
    vi.runAllTimers();
    expect(updates).toHaveLength(2);
  });

  it("a rise during the hold cancels it, publishing only a count that differs from the last one", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(started("a"));
    tasks.onFrame(settled("a"));
    tasks.onFrame(started("b"));
    vi.runAllTimers();
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    tasks.onFrame(settled("b"));
    tasks.onFrame(started("c"));
    tasks.onFrame(started("d"));
    vi.runAllTimers();
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 2, abandoned: false }]);
  });

  it("abandonAll reports 0 abandoned", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(frames("w0-19-background-agent.jsonl").find((frame) => (frame as { subtype?: string }).subtype === "task_started")!);
    tasks.abandonAll();
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 0, abandoned: true }]);
  });

  it("abandonAll during the hold, after the agents finished, reports 0 at once as not abandoned and cancels the hold", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(started("a"));
    tasks.onFrame(settled("a"));
    tasks.abandonAll();
    // The agents had finished: only their 0 was still unreported, so the tab may still raise its completion dot.
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 0, abandoned: false }]);
    vi.runAllTimers();
    expect(updates).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("abandonAll with nothing counted reports nothing", () => {
    const { tasks, updates } = tracker();
    tasks.abandonAll();
    expect(updates).toEqual([]);
  });

  it("dispose cancels a pending hold", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(started("a"));
    tasks.onFrame(settled("a"));
    expect(vi.getTimerCount()).toBe(1);
    tasks.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
  });

  it("counts again after an abandon", () => {
    const { tasks, updates } = tracker();
    const start = frames("w0-19-background-agent.jsonl").find((frame) => (frame as { subtype?: string }).subtype === "task_started")!;
    tasks.onFrame(start);
    tasks.abandonAll();
    updates.length = 0;
    feed(tasks, "w0-19-background-agent.jsonl");
    vi.runAllTimers();
    expect(updates).toEqual([{ count: 1, abandoned: false }, { count: 0, abandoned: false, settledAt: expect.any(Number) }]);
  });

  it("reports when the held 0 really happened, not when the hold ended", () => {
    const { tasks, updates } = tracker();
    vi.setSystemTime(10_000);
    tasks.onFrame(started("a"));
    vi.setSystemTime(20_000);
    tasks.onFrame(settled("a"));
    vi.advanceTimersByTime(BACKGROUND_AGENTS_ZERO_HOLD_MS);
    expect(updates.at(-1)).toEqual({ count: 0, abandoned: false, settledAt: 20_000 });
    expect(Date.now()).toBe(20_000 + BACKGROUND_AGENTS_ZERO_HOLD_MS);
  });

  it("a non-zero count and an abandon carry no settle time", () => {
    const { tasks, updates } = tracker();
    tasks.onFrame(started("a"));
    expect(updates).toEqual([{ count: 1, abandoned: false }]);
    tasks.abandonAll();
    expect(updates.at(-1)).toEqual({ count: 0, abandoned: true });
  });

  it("detachLive does not change the count", () => {
    const { tasks, updates } = tracker();
    feed(tasks, "w0-21-nested-foreground-agents.jsonl", 19);
    expect(updates.at(-1)).toEqual({ count: 2, abandoned: false });
    const before = updates.length;
    tasks.detachLive();
    vi.runAllTimers();
    expect(updates).toHaveLength(before);
  });
});

describe("isClaudeSubagentFrame", () => {
  it("is true for a child's own frames and for the task lifecycle frames", () => {
    expect(isClaudeSubagentFrame({ type: "assistant", parent_tool_use_id: "toolu_a", message: { model: "m", content: [] } })).toBe(true);
    expect(isClaudeSubagentFrame({ type: "user", parent_tool_use_id: "toolu_a", message: { role: "user", content: [] } })).toBe(true);
    for (const subtype of ["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"]) {
      expect(isClaudeSubagentFrame(system(subtype, {}))).toBe(true);
    }
  });

  it("is false for the parent's own frames", () => {
    expect(isClaudeSubagentFrame({ type: "assistant", parent_tool_use_id: null, message: { model: "m", content: [] } })).toBe(false);
    expect(isClaudeSubagentFrame(system("init", {}))).toBe(false);
    expect(isClaudeSubagentFrame(system("status", {}))).toBe(false);
  });
});
