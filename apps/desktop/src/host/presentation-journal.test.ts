import { describe, expect, it } from "vitest";
import { PresentationJournal } from "./presentation-journal.js";
import { createDesktopStore } from "../renderer/src/store.js";

describe("presentation journal retention", () => {
  it("replays Bash exit details at the later turn that first recorded completion", () => {
    const journal = new PresentationJournal();
    const toolCallId = "bash";
    const terminal = { type: "claude_background_task", taskId: "task", toolCallId, kind: "bash",
      description: "work", startedAt: 1, status: "completed" } as const;
    journal.start("first", "r1", 1);
    journal.record("first", { type: "tool_call", toolCall: { id: toolCallId, name: "Bash", input: {} } });
    journal.start("second", "r2", 2);
    journal.record("second", terminal);
    journal.recordDetachedClaudeBash({ ...terminal, summary: "done (exit code 0)" });
    const store = createDesktopStore();
    store.getState().applyHostMessage({ type: "presentation_snapshot", ...journal.snapshot(), items: [], truncated: false, historyTracksTurns: false });
    expect(store.getState().transcript.find(block => block.kind === "tool_call")).toMatchObject({
      claudeBashOutcome: { status: "completed", summary: "done (exit code 0)" },
    });
  });

  it("bounds long sessions and restores their visible tail for all engine modes", () => {
    for (const historyTracksTurns of [true, false]) {
      const journal = new PresentationJournal(5, 10);
      for (let i = 0; i < 100; i++) {
        journal.start(`t${i}`, `r${i}`, i, `prompt ${i}`);
        journal.record(`t${i}`, { type: "loop_end", reason: "completed", turns: 0 }, 0, 0, i + 1);
      }
      const snapshot = journal.snapshot();
      expect(snapshot.turns).toHaveLength(5);
      expect(snapshot.coveredTurnIds).toHaveLength(15);
      const store = createDesktopStore({ schedule: (fn) => fn() });
      store.getState().applyHostMessage({ type: "presentation_snapshot", ...snapshot, items: [], truncated: false, historyTracksTurns });
      expect(store.getState().transcript.filter((b) => b.kind === "user_text").map((b) => b.kind === "user_text" && b.text)).toEqual(["prompt 95", "prompt 96", "prompt 97", "prompt 98", "prompt 99"]);
      expect(store.getState().transcript.filter((b) => b.kind === "loop_end")).toHaveLength(5);
    }
  });

  it("retains terminal events with 501 handed-off starts", () => {
    const journal = new PresentationJournal(1, 5000);
    journal.start("t", "r", 1);
    for (let i = 0; i < 501; i++) {
      const toolCallId = `call-${i}`;
      journal.record("t", { type: "subagent_start", toolCallId, agentType: "executor", description: "work" });
      journal.recordDetachedTerminal({ type: "subagent_end", toolCallId, status: "completed", turns: 2, toolCalls: 3, durationMs: 10 });
    }
    const events = journal.snapshot().turns[0]!.events;
    expect(events).toHaveLength(1002);
    expect(events[1]!.event).toMatchObject({ type: "subagent_end", toolCallId: "call-0", status: "completed" });
  });

  it("keeps only the latest detached progress per card so a long background run does not evict the launch turn", () => {
    const journal = new PresentationJournal(1, 50);
    journal.start("t", "r", 1, "prompt");
    journal.record("t", { type: "subagent_start", toolCallId: "a", agentType: "executor", description: "work" });
    journal.record("t", { type: "loop_end", reason: "completed", turns: 1 });
    journal.recordDetachedClaudeCard({ type: "subagent_progress", toolCallId: "a", turns: 0, toolCalls: 0, responseModel: "model-x" });
    for (let i = 1; i <= 1000; i++) {
      expect(journal.recordDetachedClaudeCard({ type: "subagent_progress", toolCallId: "a", turns: i, toolCalls: i })).toBe(true);
    }
    const events = journal.snapshot().turns[0]!.events.map((entry) => entry.event);
    expect(events.map((event) => event.type)).toEqual(["subagent_start", "subagent_progress", "loop_end"]);
    expect(events[1]).toMatchObject({ toolCalls: 1000, responseModel: "model-x" });
  });

  it("bounds events and prunes history as it advances", () => {
    const journal = new PresentationJournal(2, 3);
    const item = (i: number) => ({ id: `i${i}`, createdAt: i, tokenEstimate: 1, turnId: `t${i}`, step: 0, message: { role: "user" as const, content: `p${i}` } });
    for (let i = 0; i < 4; i++) {
      journal.start(`t${i}`, `r${i}`, i, `p${i}`);
      journal.observeHistory(Array.from({ length: i + 1 }, (_, n) => item(n)));
    }
    for (let i = 0; i < 10; i++) journal.record("t3", { type: "text_start", id: `${i}` });
    const snapshot = journal.snapshot();
    expect(snapshot.turns.map((turn) => turn.turnId)).toEqual(["t2", "t3"]);
    expect(snapshot.turns[1]!.events).toHaveLength(3);
    expect(snapshot.coveredTurnIds.length).toBeLessThanOrEqual(5);
  });

  it("keeps retained reasoning and text renderable at the event limit", () => {
    const journal = new PresentationJournal(1, 5);
    journal.start("t", "r", 1, "prompt");
    for (let i = 0; i < 3; i++) journal.record("t", { type: "text_end", id: `filler${i}` }, 1, 1);
    journal.record("t", { type: "reasoning_start", id: "reason" }, 1, 1);
    journal.record("t", { type: "reasoning_delta", id: "reason", text: "thinking" }, 1, 1);
    journal.record("t", { type: "text_start", id: "text" }, 1, 1);
    journal.record("t", { type: "text_delta", id: "text", text: "answer" }, 1, 1);
    const snapshot = journal.snapshot();
    expect(snapshot.turns[0]!.events).toHaveLength(5);
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "presentation_snapshot", ...snapshot, items: [], truncated: false, historyTracksTurns: true });
    expect(store.getState().transcript).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "reasoning", text: "thinking" }),
      expect.objectContaining({ kind: "assistant_text", text: "answer" }),
    ]));
  });

  it("retains and renders a steer and footer after old streams fill the limit", () => {
    const journal = new PresentationJournal(1, 4);
    journal.start("t", "r", 1, "prompt");
    for (const id of ["old1", "old2"]) {
      journal.record("t", { type: "text_start", id }, 1, 1);
      journal.record("t", { type: "text_delta", id, text: id }, 1, 1);
    }
    journal.record("t", { type: "user_injected", step: 1, text: "steer" }, 1, 1);
    journal.record("t", { type: "loop_end", reason: "completed", turns: 1 }, 1, 1);
    const snapshot = journal.snapshot();
    expect(snapshot.turns[0]!.events.map(({ event }) => event.type)).toEqual(["text_start", "text_delta", "user_injected", "loop_end"]);
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "presentation_snapshot", ...snapshot, items: [], truncated: false, historyTracksTurns: true });
    expect(store.getState().transcript).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "assistant_text", text: "old2" }),
      expect.objectContaining({ kind: "user_text", text: "steer" }),
      expect.objectContaining({ kind: "loop_end" }),
    ]));
  });

  it("recreates a start trimmed before its first delta arrives", () => {
    const journal = new PresentationJournal(1, 3);
    journal.start("t", "r", 1);
    journal.record("t", { type: "text_start", id: "s" });
    for (let i = 0; i < 3; i++) journal.record("t", { type: "text_end", id: `${i}` });
    journal.record("t", { type: "text_delta", id: "s", text: "late" });
    const snapshot = journal.snapshot();
    const store = createDesktopStore({ schedule: (fn) => fn() });
    store.getState().applyHostMessage({ type: "presentation_snapshot", ...snapshot, items: [], truncated: false, historyTracksTurns: true });
    expect(store.getState().transcript).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "assistant_text", text: "late" })]));
  });
});
