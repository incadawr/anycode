/**
 * cut §1.5 DoD-2 (transcript resume) / DoD-5 (sentinel-leak). `projectClaudeTurn`
 * is the write side of the shadow transcript mirror: it turns one turn's
 * already-translated `AgentEvent` stream into ready `HistoryItem` PROJECTIONS
 * (cut §1.5) — never raw wire bytes, which is what makes DoD-5 true by
 * construction rather than by redaction: `initialize`'s `account`
 * (email/tokens) and `get_context_usage.memoryFiles[]` (the 0-token home-path
 * metadata, C2) never reach `AgentEvent` at all, so `projectClaudeTurn` has
 * no way to persist either sentinel class even if fed a message that carries
 * them.
 *
 * `ClaudeShadowTranscriptEngine` is exercised against a scripted fake engine
 * (no real child process) — the same seam-testing style claude-engine.test.ts
 * uses for its own transport double.
 */

import { describe, expect, it, vi } from "vitest";
import { SqlitePersistenceAdapter } from "@anycode/core";
import type { AgentEvent, HistoryItem } from "@anycode/core";
import { isOutcomeLost, settledStatus } from "../../../renderer/src/child-layout.js";
import { createDesktopStore, projectHistoryToBlocks } from "../../../renderer/src/store.js";
import type { RunTurnOptions, SessionEngine } from "../session-engine.js";
import {
  ClaudeShadowTranscriptEngine,
  SqliteClaudeShadowTranscript,
  projectClaudeTurn,
  type ClaudeShadowTranscriptPort,
} from "./shadow-transcript.js";
import { ClaudeTurnTranslator } from "./event-translator.js";
import type { ClaudeSystemInitMessage } from "./protocol.js";

describe("checked Claude transcript mirror", () => {
  it("retains failed writes for a checked retry instead of reporting a partial snapshot as complete", async () => {
    const store = new SqlitePersistenceAdapter(":memory:");
    const sink = new SqliteClaudeShadowTranscript(store);
    const error = vi.spyOn(console,"error").mockImplementation(() => {});
    const write = vi.spyOn(store,"recordClaudeTranscriptItem").mockRejectedValue(new Error("disk failure"));
    sink.record("native",[{itemId:"1",turnOrdinal:0,positionInTurn:0,data:{id:"user",createdAt:1,message:{role:"user",content:"original"}}}]);
    await expect(sink.flushChecked()).rejects.toThrow("disk failure");
    expect(await sink.list("native")).toEqual([]);
    write.mockRestore();
    await sink.flushChecked();
    await sink.flushChecked();
    expect(await sink.list("native")).toHaveLength(1);
    error.mockRestore(); await store.close();
  });
});

function tick(): () => number {
  let n = 0;
  return () => n++;
}

describe("projectClaudeTurn (cut §1.5, shadow-transcript write side)", () => {
  it("projects the user input, streamed assistant text, and a tool_call/tool_result pair, in order", () => {
    const events: AgentEvent[] = [
      { type: "turn_start", turn: 1 },
      { type: "text_start", id: "m1:0" },
      { type: "text_delta", id: "m1:0", text: "Hel" },
      { type: "text_delta", id: "m1:0", text: "lo" },
      { type: "text_end", id: "m1:0" },
      { type: "tool_call", toolCall: { id: "call-1", name: "Bash", input: { command: "echo hi" } } },
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "Bash", input: { command: "echo hi" } },
      {
        type: "tool_result",
        outcome: { toolCallId: "call-1", toolName: "Bash", status: "success", modelText: "hi\n", durationMs: 5 },
      },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "loop_end", reason: "completed", turns: 1 },
    ];

    const items = projectClaudeTurn("remember: parusnik", events, tick());

    expect(items.map((item) => item.message)).toEqual([
      { role: "user", content: "remember: parusnik" },
      { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command: "echo hi" } }] },
      { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", toolName: "Bash", text: "hi\n", status: "success" }] },
    ]);
    // createdAt strictly increases — resume ordering (history-projection.ts)
    // depends on turnOrdinal/positionInTurn, not on this value, but a turn's
    // own items must never sort out of wire order on ties.
    const createdAts = items.map((item) => item.createdAt);
    expect(createdAts).toEqual([...createdAts].sort((a, b) => a - b));
    expect(new Set(createdAts).size).toBe(createdAts.length);
  });

  it("drops reasoning and engine-state events — core's ChatMessage has no assistant slot for thinking", () => {
    const events: AgentEvent[] = [
      { type: "reasoning_start", id: "r1" },
      { type: "reasoning_delta", id: "r1", text: "thinking..." },
      { type: "reasoning_end", id: "r1" },
      { type: "engine_notice", level: "info", message: "Claude is compacting the conversation context." },
      { type: "context_usage", estimatedTokens: 10, budgetTokens: 100, source: "provider" },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "loop_end", reason: "completed", turns: 1 },
    ];
    const items = projectClaudeTurn("hello", events, tick());
    expect(items).toHaveLength(1); // only the synthesized user item
    expect(items[0]!.message).toEqual({ role: "user", content: "hello" });
  });

  it("skips an empty final text buffer (a text_start/text_end pair with no delta)", () => {
    const events: AgentEvent[] = [
      { type: "text_start", id: "m1:0" },
      { type: "text_end", id: "m1:0" },
    ];
    const items = projectClaudeTurn("hi", events, tick());
    expect(items).toHaveLength(1);
  });

  it("DoD-5 sentinel-leak: a system/init frame carrying account/memory-path PII never reaches the projection", () => {
    // A raw system/init frame is turn-scoped and IS observed by the same
    // translator whose output feeds projectClaudeTurn — but see custody:
    // `onInit` never turns into an AgentEvent (event-translator.ts's onSystem
    // returns [] for the init subtype), so nothing derived from it can ever
    // reach the mirror.
    const initWithPii = {
      type: "system",
      subtype: "init",
      session_id: "s1",
      model: "claude-opus-5-5",
      permissionMode: "default",
      cwd: "/Users/testuser/projects/app",
      tools: [],
      mcp_servers: [],
      slash_commands: [],
      skills: [],
      capabilities: ["interrupt_receipt_v1"],
      claude_code_version: "2.1.212",
      account: { email: "owner@example.com", tokenSource: "keychain", subscriptionType: "max" },
      memory_paths: { auto: "/Users/testuser/.claude/projects/-Users-testuser-app/memory/" },
    } as unknown as ClaudeSystemInitMessage;

    const translator = new ClaudeTurnTranslator({ turn: 1 });
    const fromInit = translator.onMessage(initWithPii);
    expect(fromInit).toEqual([]);

    const events: AgentEvent[] = [
      ...fromInit,
      { type: "text_start", id: "m1:0" },
      { type: "text_delta", id: "m1:0", text: "ok" },
      { type: "text_end", id: "m1:0" },
    ];
    const items = projectClaudeTurn("hi", events, tick());
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("/Users/testuser");
    expect(serialized).not.toContain("-Users-testuser");
    expect(serialized).not.toContain("keychain");
  });
});

/** Minimal scripted engine double — no real child process, mirrors claude-engine.test.ts's transport-seam style. */
function fakeEngine(turnEvents: AgentEvent[][], resolved: { model: string | null; permissionMode: string | null }) {
  let call = 0;
  return {
    id: "claude" as const,
    capabilities: {
      supportsCorePermissions: false,
      supportsRewind: false,
      supportsWorkflow: false,
      supportsGitMutations: false,
      supportsContextUsage: true,
      supportsContextBreakdown: false,
      supportsInteractiveApprovals: false,
      costAccounting: true,
      supportsModelSelection: true,
      supportsReasoningEffort: true,
      supportsImages: false,
      supportsTasks: false,
      supportsFileSnapshots: false,
      // cross-review F1: the fake mirrors a ROOT engine spawn (slash
      // passthrough on) — the composition the wrapper actually ships in. The
      // pre-fix value (false) hid the wrapper/capability gap this block pins.
      supportsManualCompact: true,
    },
    mode: () => "build" as const,
    reasoningEffort: () => undefined,
    setReasoningEffort: () => {},
    historyItems: () => [] as readonly HistoryItem[],
    async *runTurn(_input: string, _options: RunTurnOptions): AsyncIterable<AgentEvent> {
      const events = turnEvents[call++] ?? [];
      for (const event of events) yield event;
    },
    dispose: async () => {},
    resolvedModel: () => resolved.model,
    resolvedPermissionMode: () => resolved.permissionMode,
  };
}

function fakeOptions(): RunTurnOptions {
  return { signal: new AbortController().signal };
}

async function drain(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

describe("ClaudeShadowTranscriptEngine (cut §1.5 D1/D2)", () => {
  it.each(["foreground", "detached"] as const)("restores a %s agent's actual outcome and activity", async mode => {
    const toolCallId = "agent-call";
    const start: AgentEvent = { type: "subagent_start", toolCallId, agentType: "Explore", description: "Read docs" };
    const activity: AgentEvent = { type: "subagent_activity", toolCallId, toolName: "Read", summary: "README.md" };
    const terminal: AgentEvent = { type: "subagent_end", toolCallId, status: "cancelled", turns: 1, toolCalls: 1, durationMs: -1 };
    // An initially foreground call may have moved to the background.
    const events: AgentEvent[] = [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Agent", input: {} } },
      start, ...(mode === "foreground" ? [activity, terminal] : []),
      { type: "tool_result", outcome: { toolCallId, toolName: "Agent", status: "success", modelText: "ack", durationMs: 1 } },
    ];
    const store = new SqlitePersistenceAdapter(":memory:");
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }),
        new SqliteClaudeShadowTranscript(store), "session", []);
      await drain(shadow.runTurn("read", fakeOptions()));
      const restore = async () => {
        const row = (await shadow.readTranscript()).find(item => item.message.role === "tool");
        if (row?.message.role !== "tool") throw new Error("Missing tool result");
        return row.message.content[0]?.presentation;
      };
      if (mode === "detached") {
        expect(await restore()).toEqual({ subagentOutcomePending: true });
        shadow.observeSubagent(activity);
        shadow.observeSubagent(terminal);
      }
      const card = await restore();
      expect(card?.subagent?.final).toMatchObject({ status: "cancelled", durationMs: -1 });
      expect(card?.subagent?.activity.entries).toEqual([{ toolName: "Read", summary: "README.md" }]);
    } finally {
      await store.close();
    }
  });

  it.each(["before", "after"] as const)("updates the same durable agent result when promotion arrives %s teardown", async timing => {
    const toolCallId = "agent-call";
    const start = { type: "subagent_start", toolCallId, agentType: "Explore", description: "Read docs" } as const;
    const promotion = { ...start, claudeBackground: { startedAt: 1, ...(timing === "after" ? { revived: true as const } : {}) } };
    const end = { type: "subagent_end", toolCallId, turns: 1, toolCalls: 1, durationMs: -1 } as const;
    const provisional = { ...end, status: "cancelled" as const, claudeProvisional: "owner-ended" as const };
    const store = new SqlitePersistenceAdapter(":memory:");
    const sink = new SqliteClaudeShadowTranscript(store);
    const record = vi.spyOn(sink, "record");
    try {
      const events: AgentEvent[] = [
        { type: "tool_call", toolCall: { id: toolCallId, name: "Agent", input: {} } },
        start, { type: "subagent_activity", toolCallId, toolName: "Read", summary: "README.md" },
        timing === "before" ? promotion : provisional,
        { type: "tool_result", outcome: { toolCallId, toolName: "Agent", status: "error", modelText: "Owner stopped", durationMs: 1 } },
      ];
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }), sink, "session", []);
      await drain(shadow.runTurn("read", fakeOptions()));
      const [initial] = (await shadow.readTranscript()).filter(item => item.message.role === "tool");
      const initialId = record.mock.calls[0]?.[1].find(item => (item.data as HistoryItem).id === initial?.id)?.itemId;
      expect(initialId).toBeDefined();
      if (timing === "after") shadow.observeSubagent(promotion);
      shadow.observeSubagent({ ...end, status: "completed" });
      const [result, duplicate] = (await shadow.readTranscript()).filter(item => item.message.role === "tool");
      expect(duplicate).toBeUndefined();
      expect(record.mock.calls.at(-1)?.[1].map(row => row.itemId)).toEqual([initialId]);
      expect(result?.message).toMatchObject({ content: [{ presentation: { subagent: {
        final: { status: "completed" }, activity: { entries: [{ toolName: "Read", summary: "README.md" }] },
      } } }] });
      const card = projectHistoryToBlocks(await shadow.readTranscript()).find(block => block.kind === "tool_call");
      if (!card) throw new Error("Missing restored agent card");
      expect(settledStatus(card)).toBe("success");
      expect(shadow["cards"].size).toBe(0);
    } finally {
      await store.close();
    }
  });

  it.each(["same host", "restarted host", "reattached host"] as const)("persists a late outcome after snapshot omission on the %s", async host => {
    const toolCallId = "agent-call";
    const start = { type: "subagent_start", toolCallId, agentType: "Explore", description: "Read docs" } as const;
    const promotion = { ...start, claudeBackground: { startedAt: 1, revived: true as const } };
    const end = { type: "subagent_end", toolCallId, status: "cancelled", turns: 1, toolCalls: 1, durationMs: -1 } as const;
    const events: AgentEvent[] = [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Agent", input: {} } },
      start, { ...end, claudeProvisional: "owner-ended" },
      { type: "tool_result", outcome: { toolCallId, toolName: "Agent", status: "error", modelText: "Owner stopped", durationMs: 1 } },
    ];
    const store = new SqlitePersistenceAdapter(":memory:");
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }),
        new SqliteClaudeShadowTranscript(store), "session", []);
      await drain(shadow.runTurn("read", fakeOptions()));
      await shadow.readTranscript();
      shadow.observeSubagent(promotion);
      shadow.observeSubagent({ ...end, claudeProvisional: "snapshot-omitted" });
      const restored = async (from = shadow) => {
        const card = projectHistoryToBlocks(await from.readTranscript()).find(block => block.kind === "tool_call");
        if (!card) throw new Error("Missing restored agent card");
        return card;
      };
      const omitted = await restored();
      expect(omitted.subagent?.final?.claudeProvisional).toBe("snapshot-omitted");
      expect(isOutcomeLost(omitted)).toBe(true);
      const receiver = host === "same host" ? shadow : new ClaudeShadowTranscriptEngine(
        fakeEngine([], { model: null, permissionMode: null }), new SqliteClaudeShadowTranscript(store), "session", await shadow.readTranscript(),
      );
      if (host === "reattached host") receiver.observeSubagent(start);
      receiver.observeSubagent({ ...end, status: "completed" });
      const completed = await restored(receiver);
      expect(isOutcomeLost(completed)).toBe(false);
      expect(settledStatus(completed)).toBe("success");
    } finally {
      await store.close();
    }
  });

  it.each(["explicit", "legacy"] as const)("revives the %s provisional card when only its history row was loaded", async format => {
    const toolCallId = "agent-call";
    const start = { type: "subagent_start", toolCallId, agentType: "Explore", description: "Read docs" } as const;
    const events: AgentEvent[] = [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Agent", input: {} } },
      start,
      { type: "subagent_end", toolCallId, status: "cancelled", turns: 1, durationMs: -1, claudeProvisional: "owner-ended" },
      { type: "tool_result", outcome: { toolCallId, toolName: "Agent", status: "error", modelText: "Owner stopped", durationMs: 1 } },
    ];
    const store = new SqlitePersistenceAdapter(":memory:");
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }),
        new SqliteClaudeShadowTranscript(store), "session", []);
      await drain(shadow.runTurn("read", fakeOptions()));
      const items = await shadow.readTranscript();
      if (format === "legacy") {
        const result = items.find(item => item.message.role === "tool")?.message;
        if (result?.role !== "tool") throw new Error("Missing owner result");
        const presentation = result.content[0]?.presentation;
        expect(presentation?.subagentOutcomePending).toBe(true);
        if (presentation?.subagent) delete presentation.subagent.final.claudeProvisional;
      }
      const renderer = createDesktopStore();
      renderer.setState({ transcript: projectHistoryToBlocks(items) });
      renderer.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent",
        event: { ...start, claudeBackground: { startedAt: 1, revived: true } } });
      expect(renderer.getState().transcript.find(block => block.kind === "tool_call"))
        .toMatchObject({ subagent: { final: null, claudeBackgroundStartedAt: 1 } });
      expect(renderer.getState().liveSubagents.has(toolCallId)).toBe(true);
    } finally {
      await store.close();
    }
  });

  it.each(["before", "after"] as const)("restores a still-running promotion as Unknown when it arrives %s the owner result is written", async timing => {
    const toolCallId = "agent-call";
    const start = { type: "subagent_start", toolCallId, agentType: "Explore", description: "Read docs" } as const;
    const promotion = { ...start, claudeBackground: { startedAt: 1, revived: true } } as const;
    const end = { type: "subagent_end", toolCallId, status: "cancelled", turns: 1, durationMs: -1, claudeProvisional: "owner-ended" } as const;
    const events: AgentEvent[] = [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Agent", input: {} } },
      start, end, ...(timing === "before" ? [promotion] : []),
      { type: "tool_result", outcome: { toolCallId, toolName: "Agent", status: "error", modelText: "Owner stopped", durationMs: 1 } },
    ];
    const store = new SqlitePersistenceAdapter(":memory:");
    const sink = new SqliteClaudeShadowTranscript(store);
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }), sink, "session", []);
      await drain(shadow.runTurn("read", fakeOptions()));
      if (timing === "after") {
        await shadow.readTranscript();
        shadow.observeSubagent(promotion);
      }
      await sink.flushChecked();
      const reopened = new ClaudeShadowTranscriptEngine(fakeEngine([], { model: null, permissionMode: null }),
        new SqliteClaudeShadowTranscript(store), "session", []);
      const card = projectHistoryToBlocks(await reopened.readTranscript()).find(block => block.kind === "tool_call");
      expect(card?.subagent?.claudeBackgroundStartedAt).toBe(1);
      expect(card && isOutcomeLost(card)).toBe(true);
      const renderer = createDesktopStore();
      if (card) renderer.setState({ transcript: [card] });
      renderer.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event: promotion });
      expect(renderer.getState().transcript[0]).toMatchObject({ subagent: { final: null } });
    } finally {
      await store.close();
    }
  });

  it.each(["before", "after", "ahead of the buffered call and before"] as const)("persists a Bash completion received %s the owner result is written", async timing => {
    const toolCallId = "bash-call";
    const completed = { type: "claude_background_task", taskId: "bash", toolCallId, kind: "bash", description: "work",
      startedAt: 1, status: "completed", summary: "done (exit code 0)" } as const;
    const events: AgentEvent[] = [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Bash", input: { command: "work" } } },
      { ...completed, status: "running", foreground: true },
      { ...completed, status: "running" },
      ...(timing === "before" ? [completed] : []),
      { type: "tool_result", outcome: { toolCallId, toolName: "Bash", status: "error", modelText: "Owner stopped", durationMs: 1 } },
    ];
    const store = new SqlitePersistenceAdapter(":memory:");
    const sink = new SqliteClaudeShadowTranscript(store);
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([events], { model: null, permissionMode: null }), sink, "session", []);
      if (timing === "ahead of the buffered call and before") {
        shadow.observeEvent(completed);
        expect(await shadow.readTranscript()).toEqual([]);
      }
      await drain(shadow.runTurn("work", fakeOptions()));
      if (timing === "after") {
        await shadow.readTranscript();
        shadow.observeEvent(completed);
      }
      await sink.flushChecked();
      const reopened = new ClaudeShadowTranscriptEngine(fakeEngine([], { model: null, permissionMode: null }),
        new SqliteClaudeShadowTranscript(store), "session", []);
      const items = await reopened.readTranscript();
      expect(items.filter(item => item.message.role === "tool")).toMatchObject([{
        message: { content: [{ status: "error", text: "Owner stopped",
          presentation: { claudeBashOutcome: { status: "completed", summary: "done (exit code 0)" } } }] },
      }]);
      const card = projectHistoryToBlocks(items).find(block => block.kind === "tool_call");
      expect(card && settledStatus(card)).toBe("success");
    } finally {
      await store.close();
    }
  });

  it("leaves an older Bash result untouched when a reused call finishes before its row", async () => {
    const toolCallId = "reused";
    const old = { type: "claude_background_task", taskId: "a", toolCallId, kind: "bash", description: "first",
      startedAt: 10, status: "failed", summary: "old failure" } as const;
    const fresh = { ...old, taskId: "b", status: "completed", summary: "new success" } as const;
    const call = (task: typeof old | typeof fresh, settled?: AgentEvent): AgentEvent[] => [
      { type: "tool_call", toolCall: { id: toolCallId, name: "Bash", input: { command: task.taskId } } },
      { ...task, status: "running" },
      ...(settled ? [settled] : []),
      { type: "tool_result", outcome: { toolCallId, toolName: "Bash", status: "error", modelText: task.taskId, durationMs: 1 } },
    ];
    const db = new SqlitePersistenceAdapter(":memory:");
    const sink = new SqliteClaudeShadowTranscript(db);
    try {
      const shadow = new ClaudeShadowTranscriptEngine(fakeEngine([call(old, old), call(fresh)], { model: null, permissionMode: null }), sink, "session", []);
      await drain(shadow.runTurn("first", fakeOptions()));
      shadow.observeEvent(fresh);
      const outcomes = async () => (await shadow.readTranscript()).flatMap(({ message }) =>
        message.role === "tool" ? message.content.map(part => part.presentation?.claudeBashOutcome) : []);
      expect(await outcomes()).toEqual([{ status: "failed", summary: "old failure" }]);
      await drain(shadow.runTurn("second", fakeOptions()));
      expect(await outcomes()).toEqual([{ status: "failed", summary: "old failure" }, { status: "completed", summary: "new success" }]);
    } finally { await db.close(); }
  });

  it("forwards every event unchanged and records the projected turn fire-and-forget", async () => {
    const turn1: AgentEvent[] = [
      { type: "turn_start", turn: 1 },
      { type: "text_start", id: "m1:0" },
      { type: "text_delta", id: "m1:0", text: "parusnik" },
      { type: "text_end", id: "m1:0" },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "loop_end", reason: "completed", turns: 1 },
    ];
    const engine = fakeEngine([turn1], { model: null, permissionMode: null });
    const recorded: { sessionRef: string; items: unknown }[] = [];
    const sink: ClaudeShadowTranscriptPort = {
      record: (sessionRef, items) => recorded.push({ sessionRef, items }),
      list: async () => [],
    };
    const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", [], 0, tick());

    const forwarded = await drain(wrapped.runTurn("remember: parusnik", fakeOptions()));
    expect(forwarded).toEqual(turn1);

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.sessionRef).toBe("session-ref-1");
    const items = recorded[0]!.items as { turnOrdinal: number; positionInTurn: number; itemId: string; data: HistoryItem }[];
    expect(items.map((i) => i.turnOrdinal)).toEqual([0, 0]);
    expect(items.map((i) => i.positionInTurn)).toEqual([0, 1]);
    expect(items.map((i) => i.itemId)).toEqual(["0:0", "0:1"]);
    expect(items[1]!.data.message).toEqual({ role: "assistant", content: [{ type: "text", text: "parusnik" }] });
  });

  it("historyItems() returns the boot-time mirror read, not the underlying (always-empty) engine's own", () => {
    const engine = fakeEngine([], { model: null, permissionMode: null });
    const sink: ClaudeShadowTranscriptPort = { record: () => {}, list: async () => [] };
    const bootHistory: HistoryItem[] = [{ id: "prior-turn", createdAt: 0, message: { role: "user", content: "earlier" } }];
    const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", bootHistory);
    expect(wrapped.historyItems()).toBe(bootHistory);
  });

  it("stamps projected items with the host turn identity", async () => {
    const engine = fakeEngine([[{ type: "loop_end", reason: "error", turns: 1 }]], { model: null, permissionMode: null });
    const recorded: HistoryItem[] = [];
    const sink: ClaudeShadowTranscriptPort = { record: (_ref, items) => recorded.push(...items.map((item) => item.data as HistoryItem)), list: async () => [] };
    const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "ref", [], 0, tick());
    await drain(wrapped.runTurn("failed prompt", { ...fakeOptions(), turnId: "host-turn" }));
    expect(recorded).toEqual([expect.objectContaining({ turnId: "host-turn", message: { role: "user", content: "failed prompt" } })]);
  });

  it("continues turnOrdinal from the resume-supplied starting value, never restarting at 0", async () => {
    const engine = fakeEngine([[{ type: "turn_end", turn: 1, finishReason: "stop" }, { type: "loop_end", reason: "completed", turns: 1 }]], {
      model: null,
      permissionMode: null,
    });
    const recorded: { turnOrdinal: number }[] = [];
    const sink: ClaudeShadowTranscriptPort = {
      record: (_ref, items) => recorded.push(...items.map((i) => ({ turnOrdinal: i.turnOrdinal }))),
      list: async () => [],
    };
    const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", [], 3, tick());
    await drain(wrapped.runTurn("next", fakeOptions()));
    expect(recorded.every((r) => r.turnOrdinal === 3)).toBe(true);
  });

  /**
   * The resume settle-patch this decorator used to carry (`onFirstTurnSettled`,
   * fired from the turn's `finally`) is gone. It settled at the END of the turn
   * that carried the init, and it handed the host RAW wire values — a resolved
   * model id the session row must never store. `ClaudeEngine.onFirstSystemInit`
   * replaces it, at the init itself; its tests live in claude-engine.test.ts.
   */
  it("projects a UNIQUE user item id per turn — a bare \"user\" collides across a multi-turn resume", async () => {
    const engine = fakeEngine(
      [
        [{ type: "turn_end", turn: 1, finishReason: "stop" }, { type: "loop_end", reason: "completed", turns: 1 }],
        [{ type: "turn_end", turn: 2, finishReason: "stop" }, { type: "loop_end", reason: "completed", turns: 1 }],
      ],
      { model: null, permissionMode: null },
    );
    const recorded: HistoryItem[] = [];
    const sink: ClaudeShadowTranscriptPort = {
      record: (_ref, items) => recorded.push(...items.map((i) => i.data as HistoryItem)),
      list: async () => [],
    };
    const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", [], 0, tick());

    await drain(wrapped.runTurn("first", fakeOptions()));
    await drain(wrapped.runTurn("second", fakeOptions()));

    const userIds = recorded.filter((item) => item.message.role === "user").map((item) => item.id);
    expect(userIds).toHaveLength(2);
    // The discriminator: an implementation hardcoding `id: "user"` produces
    // ["user","user"] here, which hydrates two transcript blocks under one id.
    expect(new Set(userIds).size).toBe(2);
    expect(userIds).toEqual(["user:0", "user:1"]);
  });

  // ── cross-review F1: the wrapper must not swallow compactNow ──────
  //
  // The real product path composes `ClaudeShadowTranscriptEngine` OVER a
  // `ClaudeEngine` (host/index.ts) and hands THAT to Session, whose
  // `compact_request` rail gates on `engine.compactNow === undefined`
  // (session.ts). A wrapper that forwards `capabilities` (advertising
  // `supportsManualCompact: true`, so the renderer shows an enabled Compact
  // row) but not the method itself makes the feature unreachable in the
  // shipped composition: every root Claude session would silently drop the
  // request. These tests pin the delegation through a STRUCTURAL host
  // interface (`ClaudeShadowTranscriptHost`) — never `instanceof` — so the
  // wrapper stays a decorator over anything engine-shaped.
  describe("restartStopped delegation", () => {
    it("exposes the restart action of the wrapped engine and stays absent when the host has none", async () => {
      const sink: ClaudeShadowTranscriptPort = { record: () => {}, list: async () => [] };
      const engine = fakeEngine([], { model: null, permissionMode: null }) as SessionEngine;
      expect(new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", []).restartStopped).toBeUndefined();
      let calls = 0;
      engine.restartStopped = async function (this: unknown) { calls += 1; expect(this).toBe(engine); return true; };
      const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", []);
      expect(wrapped.restartStopped).toBeDefined();
      await expect(wrapped.restartStopped!()).resolves.toBe(true);
      expect(calls).toBe(1);
    });
  });

  describe("compactNow delegation (cross-review F1)", () => {
    it("a wrapper over a compact-capable host EXPOSES compactNow — Session's engine gate sees the method through the composition", async () => {
      const engine = fakeEngine([], { model: null, permissionMode: null }) as SessionEngine & { compactNow?: unknown };
      engine.compactNow = async function* (options: { signal: AbortSignal }): AsyncIterable<AgentEvent> {
        expect(options.signal.aborted).toBe(false);
        yield { type: "compaction_start", trigger: "manual" };
        yield { type: "compaction_end", ok: true, preTokens: 12, durationMs: 3 };
      };
      const sink: ClaudeShadowTranscriptPort = { record: () => {}, list: async () => [] };
      const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", []);

      // The route()/onCompact gate itself, verbatim: method presence decides.
      expect(wrapped.capabilities.supportsManualCompact).toBe(true);
      expect(wrapped.compactNow).toBeDefined();
      expect(wrapped.compactNow === undefined).toBe(false);

      const events = await drain(wrapped.compactNow!({ signal: new AbortController().signal }));
      expect(events.map((event) => event.type)).toEqual(["compaction_start", "compaction_end"]);
      expect(events[1]).toMatchObject({ type: "compaction_end", ok: true, preTokens: 12 });
    });

    it("delegation is pass-through verbatim: inner aborts/cancellation surface unchanged, and a compaction records nothing in the mirror (no turn input to project)", async () => {
      const innerError = new Error("terminal transport death");
      const engine = fakeEngine([], { model: null, permissionMode: null }) as SessionEngine & { compactNow?: unknown };
      engine.compactNow = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "compaction_start", trigger: "manual" };
        throw innerError;
      };
      const recorded: { turnOrdinal: number }[] = [];
      const sink: ClaudeShadowTranscriptPort = {
        record: (_ref, items) => recorded.push(...items.map((i) => ({ turnOrdinal: i.turnOrdinal }))),
        list: async () => [],
      };
      const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", []);

      // The wrapper must not "protect" the caller: Session.onCompact's own
      // catch (a documented defensive net, session.ts) relies on a genuine
      // throw surfacing — and a wrapper that swallowed it would flip the
      // renderer's `compacting` status with no compaction_end either.
      const rejection = await drain(wrapped.compactNow!({ signal: new AbortController().signal })).then(
        () => null,
        (error: unknown) => error,
      );
      expect(rejection).toBe(innerError);
      // A manual compaction is not a runTurn — no turn ordinal is consumed and
      // nothing is projected into the mirror (compaction events have no
      // HistoryItem shape; see compactNow forwarding comment).
      expect(recorded).toEqual([]);
      expect(wrapped.historyItems()).toEqual([]);
    });

    it("a wrapper over a host WITHOUT compactNow (child-shaped engine) exposes none — the engine gate keeps failing closed", () => {
      const engine = fakeEngine([], { model: null, permissionMode: null });
      const sink: ClaudeShadowTranscriptPort = { record: () => {}, list: async () => [] };
      const wrapped = new ClaudeShadowTranscriptEngine(engine, sink, "session-ref-1", []);
      expect(wrapped.compactNow).toBeUndefined();
    });
  });
});
