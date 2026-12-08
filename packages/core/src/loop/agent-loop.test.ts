/**
 * Scenario tests for the agent loop driven by a scripted MockModelPort.
 * The model port, registry, hooks, permission engine and broker are all mocked;
 * the real dispatcher (executeToolCall) runs against the fake registry, so these
 * tests exercise loop + dispatch integration end-to-end without the SDK.
 *
 * toToolDeclarations is mocked away since the loop only forwards its result to
 * the (mocked) model port; the fake registry lacks real zod schemas anyway.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../tools/to-model-tools.js", () => ({
  // vi.fn (not a plain arrow) so the contextBreakdown() describe block below can
  // override the declarations per-test via mockReturnValueOnce; every runTurn
  // test above never touches the mock's return value, so this stays the exact
  // same "[]" default they were written against.
  toToolDeclarations: vi.fn(() => []),
}));

import { z } from "zod";
import { APICallError } from "ai";
import { AgentLoop, type AgentLoopConfig, type ContextBreakdown } from "./agent-loop.js";
import { COMPACTION_INSTRUCTION } from "../prompts/compaction.js";
import { MICROCOMPACT_CLEARED_TEXT, type ContextManager } from "../context/manager.js";
import type { ContextBudgetConfig } from "../context/budget.js";
import { toToolDeclarations } from "../tools/to-model-tools.js";
import type { Tokenizer } from "../context/tokenizer.js";
import type { AgentEvent, ModelStreamEvent } from "../types/events.js";
import type { ModelPort, ModelRequest, CorePorts } from "../ports/index.js";
import type {
  CheckpointCaptureResult,
  CheckpointCapturer,
  TurnCheckpointRequest,
} from "../ports/checkpoints.js";
import type { AnyToolDefinition, ToolContext, ToolMetadata, ToolResult } from "../types/tools.js";
import type { ImageAttachment } from "../types/images.js";
import type { MediaCapabilityPort } from "../ports/media.js";
import type { HookRunner, AggregatedPreToolUseResult } from "../types/hooks.js";
import type {
  PermissionBroker,
  PermissionEngine,
  PermissionMode,
  PermissionRequest,
  PermissionRuling,
} from "../types/permissions.js";
import { ModePermissionEngine } from "../permissions/index.js";
import { InMemoryHookRunner } from "../dispatch/hook-runner.js";
import { createAgentTool } from "../tools/agent.js";
import { createInspectImageTool } from "../tools/inspect-image.js";
import { exitPlanModeTool } from "../tools/exit-plan-mode.js";
import { todoWriteTool } from "../tools/todo-write.js";
import { InMemoryTodoStore } from "../tools/todo-store.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { WorkspaceTransition } from "../ports/worktrees.js";
import { CEILING_VERDICT_DECLARATION } from "./ceiling.js";
import { DEGENERATION_CHECK_STRIDE_CHARS, DEGENERATION_MIN_RUN_CHARS, MAX_CEILING_ROUNDS } from "../types/config.js";
import { createMediaProjectionPort } from "../provider/media-projection.js";
import { SqlitePersistenceAdapter, WriteBehindHistorySink } from "../adapters/node/sqlite-persistence.js";
import { ConversationHistory } from "../context/history.js";
import type { RecognizerEndpoint } from "../vision/index.js";
import { formatForegroundJoin } from "../subagents/foreground-runs.js";

// ---------------------------------------------------------------------------
// Mock model port: replays scripted stream events, one step per streamText call.

class MockModelPort implements ModelPort {
  step = 0;
  /** Every ModelRequest received, in call order (for asserting request shape). */
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly steps: ModelStreamEvent[][],
    private readonly fallback?: ModelStreamEvent[],
  ) {}

  streamText(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const events = this.steps[this.step] ?? this.fallback ?? [];
    this.step += 1;
    const signal = request.abortSignal;
    return (async function* () {
      for (const event of events) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        yield event;
      }
    })();
  }
}

// ---------------------------------------------------------------------------
// Registry / permission mocks

const baseMetadata: ToolMetadata = {
  name: "Mock",
  description: "mock tool",
  readOnly: false,
  destructive: false,
  concurrentSafe: false,
  riskLevel: "low",
  sideEffectScope: "none",
  needsApproval: false,
  timeoutMs: 1_000,
};

function makeTool(overrides: Partial<AnyToolDefinition> = {}): AnyToolDefinition {
  return {
    metadata: baseMetadata,
    inputSchema: z.object({ value: z.string() }),
    handler: async () => ({ ok: true, output: { result: "ok" } }),
    ...overrides,
  };
}

function makeRegistry(tools: Record<string, AnyToolDefinition>): ToolRegistry {
  return { get: (name: string) => tools[name] } as unknown as ToolRegistry;
}

function makeHooks(result: AggregatedPreToolUseResult = {}): HookRunner {
  return {
    register: () => {},
    runPreToolUse: async () => result,
    runUserPromptSubmit: async () => ({}),
    runObservers: async () => {},
  } as unknown as HookRunner;
}

function makeEngine(ruling: PermissionRuling): PermissionEngine {
  return { check: () => ruling };
}

const denyBroker: PermissionBroker = {
  requestPermission: async () => ({ behavior: "deny", reason: "no client" }),
};

function makeLoop(overrides: Partial<AgentLoopConfig>): AgentLoop {
  const config: AgentLoopConfig = {
    modelPort: new MockModelPort([]),
    registry: makeRegistry({ Mock: makeTool() }),
    hooks: makeHooks(),
    permissionEngine: makeEngine({ decision: "allow" }),
    permissionBroker: denyBroker,
    mode: "build",
    ports: {} as CorePorts,
    cwd: "/work",
    ...overrides,
  };
  return new AgentLoop(config);
}

/** Deterministic 1-char-1-token stub (design slice-P7.17-cut.md tests): makes
 * contextBreakdown()'s subtraction/split arithmetic exact instead of pinned to
 * HeuristicTokenizer's CJK-weighted heuristic. */
const lengthTokenizer: Tokenizer = { count: (text: string) => text.length };

/**
 * Deliberately SUB-ADDITIVE stub (P7.17/F12 W1-FIX P2): every call to count()
 * pays a flat +1 "per-call overhead" on top of the word count, so tokenizing
 * N pieces independently always costs strictly more than tokenizing their
 * concatenation once — e.g. count("a")+count("b")+count("c") = 2+2+2 = 6 but
 * count("a b c") = 4. lengthTokenizer (used by the tests above) is near-
 * additive (character counts just add up across a concatenation), which is
 * exactly why it never exposed the non-additive-tokenization overcount codex
 * found in contextBreakdown(): independently tokenizing each category and
 * summing the results legitimately overshoots a single whole-prompt/whole-
 * history estimate once per-call overhead is in play.
 */
const subAdditiveTokenizer: Tokenizer = {
  count: (text: string) => text.split(/\s+/).filter(Boolean).length + 1,
};

async function collect(iter: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iter) {
    events.push(event);
  }
  return events;
}

const types = (events: AgentEvent[]): string[] => events.map((e) => e.type);

it("reports a bounded terminal produced during the park as a system frame", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (value: import("../ports/subagent.js").SubagentOutcome) => void;
    const agent = makeTool({ handler: async (_input, ctx) => {
      ctx.foregroundRuns!.start(() => new Promise((resolve) => { finish = resolve; }), () => undefined);
      return { ok: true, output: "pending" };
    } });
    const modelPort = new MockModelPort([
      [{ type: "tool_call", toolCall: { id: "a", name: "Mock", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "finish", finishReason: "stop", usage: {} }],
      [{ type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: agent }) });
    const run = collect(loop.runTurn("go", { turnId: "turn" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(modelPort.requests).toHaveLength(2);
    finish({ status: "completed", finalText: "result ".repeat(20_000), truncated: false, turns: 1, toolCalls: 0, durationMs: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect((await run).at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    const frame = loop.history.items.find((item) => item.origin === "system" && typeof item.message.content === "string" && item.message.content.includes("Foreground work finished"))!;
    expect(frame).toMatchObject({ origin: "system", turnId: "turn", step: 2 });
    expect(String(frame.message.content)).toContain('"truncated":true');
    expect(Buffer.byteLength(String(frame.message.content))).toBeLessThan(101_000);
    expect(JSON.stringify(modelPort.requests[2]!.messages)).toContain("Foreground work finished during the wait");
  } finally { vi.useRealTimers(); }
});

it.each(["max_turns", "error"] as const)("closes a live lease on %s exit", async (exit) => {
  let childSignal!: AbortSignal;
  const agent = makeTool({ handler: async (_input, ctx) => {
    ctx.foregroundRuns!.start((signal) => { childSignal = signal; return new Promise(() => {}); }, () => undefined);
    return { ok: true, output: "pending" };
  } });
  const first: ModelStreamEvent[] = [{ type: "tool_call", toolCall: { id: "a", name: "Mock", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }];
  const modelPort: ModelPort = exit === "max_turns" ? new MockModelPort([first]) : {
    streamText: (() => { let step = 0; return () => (async function* () {
      if (step++ === 0) { for (const event of first) yield event; return; }
      throw new Error("scripted failure");
    })(); })(),
  };
  const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: agent }), ...(exit === "max_turns" ? { maxTurns: 1 } : {}) });
  const events = await collect(loop.runTurn("go"));
  expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: exit });
  expect(childSignal.aborted).toBe(true);
});

it("bounds foreground parking even for a supervised root", async () => {
  vi.useFakeTimers();
  try {
    let childSignal!: AbortSignal;
    const agent = makeTool({ handler: async (_input, ctx) => {
      ctx.foregroundRuns!.start((signal) => { childSignal = signal; return new Promise(() => {}); }, () => undefined);
      return { ok: true, output: "pending" };
    } });
    const modelPort = new MockModelPort([[{ type: "tool_call", toolCall: { id: "a", name: "Mock", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }]], [{ type: "finish", finishReason: "stop", usage: {} }]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: agent }), ceiling: { supervisedRoot: () => true } });
    const running = collect(loop.runTurn("go"));
    await vi.advanceTimersByTimeAsync(46_000);
    const events = await running;
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
    expect(events).toContainEqual(expect.objectContaining({ type: "error", safe: expect.objectContaining({ message: expect.stringContaining("waiting limit") }) }));
    expect(childSignal.aborted).toBe(true);
    expect(modelPort.requests).toHaveLength(5);
  } finally { vi.useRealTimers(); }
});

it("pairs two pending agents, read, delayed bash, a barrier and an invalid call before the next request", async () => {
  vi.useFakeTimers();
  try {
    let releaseSibling!: () => void;
    const childSignals: AbortSignal[] = [];
    const barrier = vi.fn(async () => ({ ok: true, output: "barrier" }));
    const sibling = new Promise<void>((resolve) => { releaseSibling = resolve; });
    const agent = makeTool({
      metadata: { ...baseMetadata, name: "Agent", readOnly: true, concurrentSafe: true, sideEffectScope: "none", timeoutMs: 60_000 },
      handler: async (_input, ctx) => {
        const runs = ctx.foregroundRuns!;
        const handle = runs.start((signal) => { childSignals.push(signal); return new Promise(() => {}); }, () => undefined);
        return { ok: true, output: formatForegroundJoin(await runs.join(handle)) };
      },
    });
    const slow = makeTool({
      metadata: { ...baseMetadata, name: "Bash", readOnly: true, concurrentSafe: true, timeoutMs: 60_000 },
      handler: async () => { await sibling; return { ok: true, output: "read" }; },
    });
    const modelPort = new MockModelPort([
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "a", name: "Agent", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "a2", name: "Agent", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "r", name: "Read", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "b", name: "Bash", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "barrier", name: "Barrier", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "bad", name: "Read", input: {}, invalid: { reason: "invalid input" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const controller = new AbortController();
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Agent: agent, Read: makeTool({ metadata: { ...baseMetadata, name: "Read", concurrentSafe: true } }), Bash: slow, Barrier: makeTool({ metadata: { ...baseMetadata, name: "Barrier" }, handler: barrier }) }) });
    const run = collect(loop.runTurn("go", { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(15_001);
    expect(modelPort.requests).toHaveLength(1);
    expect(barrier).not.toHaveBeenCalled();
    releaseSibling();
    await vi.advanceTimersByTimeAsync(1);
    expect(modelPort.requests).toHaveLength(2);
    const results = modelPort.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(results.flatMap((m) => Array.isArray(m.content) ? m.content.map((p) => "toolCallId" in p ? p.toolCallId : "") : [])).toEqual(["a", "a2", "r", "b", "barrier", "bad"]);
    expect(JSON.stringify(results)).toContain("invalid_input");
    expect(barrier).toHaveBeenCalledOnce();
    expect(JSON.stringify(results)).toContain("pending_foreground");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(modelPort.requests).toHaveLength(3);
    expect(JSON.stringify(modelPort.requests[2]!.messages)).toContain("Foreground work is still owned");
    controller.abort();
    await vi.advanceTimersByTimeAsync(1);
    const events = await run;
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "cancelled" });
    expect(childSignals).toHaveLength(2);
    expect(childSignals.every((signal) => signal.aborted)).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("joins a held child once across model requests and preserves paired results after compaction and reload", async () => {
  vi.useFakeTimers();
  const db = new SqlitePersistenceAdapter(":memory:");
  try {
    await db.createSession({ id: "foreground", workspace: "/work", model: "m", mode: "build" });
    const sink = new WriteBehindHistorySink(db, "foreground");
    const history = new ConversationHistory({ sink });
    history.append({ role: "user", content: "old conversation" });
    history.append({ role: "assistant", content: [{ type: "text", text: "old answer" }] });
    let handle = "";
    let finish!: (outcome: import("../ports/subagent.js").SubagentOutcome) => void;
    const launch = vi.fn(() => new Promise<import("../ports/subagent.js").SubagentOutcome>((resolve) => { finish = resolve; }));
    const agent = makeTool({
      metadata: { ...baseMetadata, name: "Agent", timeoutMs: 60_000 },
      handler: async (input, ctx) => {
        const runs = ctx.foregroundRuns!;
        if ((input as { value: string }).value === "spawn") handle = runs.start(launch, () => undefined);
        return { ok: true, output: formatForegroundJoin(await runs.join(handle)) };
      },
    });
    const modelPort = new MockModelPort([
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "spawn", name: "Agent", input: { value: "spawn" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "join", name: "Agent", input: { value: "join" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [{ type: "text_delta", id: "summary", text: "Earlier conversation." }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort, history, registry: makeRegistry({ Agent: agent }), context: { keepRecentMessages: 4 } });
    const running = collect(loop.runTurn("delegate"));
    await vi.advanceTimersByTimeAsync(15_001);
    expect(modelPort.requests).toHaveLength(2);
    expect(JSON.stringify(modelPort.requests[1]!.messages)).toContain("pending_foreground");
    finish({ status: "completed", finalText: "unique terminal", truncated: false, turns: 1, toolCalls: 0, durationMs: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect((await running).at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    expect(launch).toHaveBeenCalledOnce();
    const before = history.toMessages().filter((m) => m.role === "tool");
    expect(JSON.stringify(before).match(/unique terminal/g)).toHaveLength(1);
    expect(JSON.stringify(before[0])).toContain("pending_foreground");
    await collect(loop.compactNow());
    await sink.flushChecked();
    const reloaded = new ConversationHistory({ initial: await db.loadHistory("foreground") });
    expect(reloaded.unansweredToolCallIds()).toEqual([]);
    const after = reloaded.toMessages().filter((m) => m.role === "tool");
    expect(after).toEqual(before);
  } finally {
    await db.close();
    vi.useRealTimers();
  }
});

it("builds the same model request with a stored turn error", async () => {
  const db = new SqlitePersistenceAdapter(":memory:");
  await db.createSession({ id: "s1", workspace: "/work", model: "m", mode: "build" });
  await db.appendHistory("s1", [{ id: "u1", createdAt: 1, message: { role: "user", content: "previous" } }]);
  const request = async () => {
    const modelPort = new MockModelPort([[{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }]]);
    const loop = makeLoop({ modelPort, history: new ConversationHistory({ initial: await db.loadHistory("s1") }) });
    await collect(loop.runTurn("next"));
    const { abortSignal: _signal, ...rest } = modelPort.requests[0]!;
    return rest;
  };
  const before = await request();
  await db.appendTurnError("s1", { kind: "turn_error", id: "e1", createdAt: 2, turnId: "t1", engine: "core", model: "m", error: { name: "ProviderError", message: "not context" } });
  expect(await request()).toEqual(before);
  await db.close();
});

// ---------------------------------------------------------------------------

describe("AgentLoop.runTurn — tool call then completion", () => {
  it("runs a tool step, appends the outcome, then completes on a tool-free step", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "working" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t2", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("please act"));

    expect(types(events)).toEqual([
      "turn_start",
      "start",
      "text_delta",
      "tool_call",
      "finish",
      "context_usage",
      "tool_execution_start",
      "tool_result",
      "todo_reminder_state",
      "turn_end",
      "turn_start",
      "start",
      "text_delta",
      "finish",
      "context_usage",
      "turn_end",
      "loop_end",
    ]);

    const loopEnd = events.at(-1);
    expect(loopEnd).toEqual({ type: "loop_end", reason: "completed", turns: 2 });

    const toolResult = events.find((e) => e.type === "tool_result");
    expect(toolResult).toMatchObject({ outcome: { status: "success", toolName: "Mock" } });

    // History: user, assistant(with tool_call), tool(result), assistant("done").
    const messages = loop.history.toMessages();
    expect(messages).toHaveLength(4);
    const [user, assistant, toolMsg, assistant2] = messages;
    expect(user).toEqual({ role: "user", content: "please act" });

    expect(assistant?.role).toBe("assistant");
    expect(Array.isArray(assistant?.content)).toBe(true);
    const assistantParts = assistant?.content as unknown as Array<Record<string, unknown>>;
    expect(assistantParts).toContainEqual({ type: "text", text: "working" });
    expect(assistantParts).toContainEqual({
      type: "tool_call",
      toolCallId: "c1",
      toolName: "Mock",
      input: { value: "x" },
    });

    expect(toolMsg?.role).toBe("tool");
    const toolParts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect(toolParts[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "c1",
      toolName: "Mock",
      text: '{"result":"ok"}',
      status: "success",
    });

    expect(assistant2).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    });

    // Every proposed tool_call is answered — the §2.10 integrity invariant.
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
    // HistoryItem envelope: stable ids and cached token estimates on every item.
    for (const item of loop.history.items) {
      expect(item.id).toBeTruthy();
      expect(item.tokenEstimate).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("AgentLoop — workspace terminal control", () => {
  const transition: WorkspaceTransition = {
    kind: "enter_worktree",
    projectRoot: "/work",
    fromWorkspace: "/work",
    toWorkspace: "/work/.anycode/worktrees/task-5",
    worktree: {
      id: "task-5",
      path: "/work/.anycode/worktrees/task-5",
      branch: "anycode-wt/task-5",
      baseRef: "HEAD",
      ownedByAnyCode: true,
    },
  };

  it("pairs later proposals, emits the transition, and ends before another model step", async () => {
    let laterRuns = 0;
    const modelPort = new MockModelPort([
      [
        { type: "tool_call", toolCall: { id: "enter", name: "EnterWorktree", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "later", name: "Later", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const terminal = makeTool({
      metadata: { ...baseMetadata, name: "EnterWorktree", terminalControl: true },
      handler: async () => ({
        ok: true,
        control: { type: "workspace_transition", transition },
      }),
    });
    const later = makeTool({
      metadata: { ...baseMetadata, name: "Later" },
      handler: async () => {
        laterRuns += 1;
        return { ok: true };
      },
    });
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ EnterWorktree: terminal, Later: later }),
    });

    const events = await collect(loop.runTurn("isolate this task"));

    expect(modelPort.requests).toHaveLength(1);
    expect(laterRuns).toBe(0);
    expect(events.find((event) => event.type === "workspace_transition")).toEqual({
      type: "workspace_transition",
      transition,
    });
    expect(events.at(-1)).toEqual({
      type: "loop_end",
      reason: "workspace_transition",
      turns: 1,
    });
    expect(
      events
        .filter((event) => event.type === "tool_result")
        .map((event) => event.outcome.status),
    ).toEqual(["success", "cancelled"]);
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
  });

  it("continueTurn starts from persisted history without hooks or a fake user message", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "text_delta", id: "continued", text: "resumed" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const userHook = vi.fn(async () => ({ additionalContext: "must not run" }));
    const hooks = {
      register: () => {},
      runPreToolUse: async () => ({}),
      runUserPromptSubmit: userHook,
      runObservers: async () => {},
    } as unknown as HookRunner;
    const loop = makeLoop({ modelPort, hooks });

    const events = await collect(loop.continueTurn());

    expect(userHook).not.toHaveBeenCalled();
    expect(modelPort.requests).toHaveLength(1);
    expect(modelPort.requests[0]?.messages).toEqual([]);
    expect(loop.history.toMessages()).toEqual([
      { role: "assistant", content: [{ type: "text", text: "resumed" }] },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 1 });
  });
});

describe("AgentLoop.runTurn — image attachments (design slice-6.2-cut.md §2-C1)", () => {
  const img: ImageAttachment = { mediaType: "image/png", data: "AAAA", sourcePath: "/x.png" };
  const completeStep: ModelStreamEvent[] = [
    { type: "start" },
    { type: "text_delta", id: "t", text: "seen" },
    { type: "finish", finishReason: "stop", usage: {} },
  ];

  it("attaches options.attachments onto the user message", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]) });
    await collect(loop.runTurn("look at this", { attachments: [img] }));
    const [user] = loop.history.toMessages();
    expect(user).toEqual({ role: "user", content: "look at this", images: [img] });
  });

  it("does NOT create an images key when no attachments are passed (byte-lock)", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]) });
    await collect(loop.runTurn("plain text"));
    const [user] = loop.history.toMessages();
    expect(user).toEqual({ role: "user", content: "plain text" });
    expect(Object.keys(user!)).toEqual(["role", "content"]);
  });

  it("does NOT create an images key for an empty attachments array (byte-lock)", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]) });
    await collect(loop.runTurn("empty", { attachments: [] }));
    const [user] = loop.history.toMessages();
    expect(Object.keys(user!)).toEqual(["role", "content"]);
  });

  it("slice 2: options.origin stamps the appended user HistoryItem's origin, never the message itself (role/content stay byte-identical either way)", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]) });
    await collect(loop.runTurn("background report", { origin: "system" }));
    const [item] = loop.history.items;
    expect(item!.origin).toBe("system");
    expect(item!.message).toEqual({ role: "user", content: "background report" });
  });

  it("slice 2: origin is absent by default (an ordinary runTurn call never stamps it)", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]) });
    await collect(loop.runTurn("plain text"));
    const [item] = loop.history.items;
    expect(item!.origin).toBeUndefined();
  });

  it("carries a tool result's images from outcome.result into the tool message", async () => {
    const imageTool = makeTool({
      handler: async () => ({ ok: true, output: { result: "ok" }, images: [img] }),
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: imageTool }) });
    await collect(loop.runTurn("read the image"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect(parts[0]).toMatchObject({ type: "tool_result", images: [img] });
  });

  it("does NOT create an images key on a tool result without images (byte-lock)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort });
    await collect(loop.runTurn("plain tool"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect("images" in parts[0]!).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // presentation (slice S1 W3, CUT-S1 §3 W3): same carry-through
  // precedent as images just above — a handler result's `presentation` rides
  // ToolCallOutcome.result into the ToolResultPart via buildToolResultMessage.

  it("carries a tool result's presentation from outcome.result into the tool message", async () => {
    const presentation = {
      subagent: {
        kind: "subagent" as const,
        version: 1 as const,
        target: { kind: "inline" as const },
        identity: { agentType: "explore", description: "d", model: null, engine: null },
        counters: { turns: 1, toolCalls: 0, lastTool: null },
        activity: { entries: [], dropped: 0 },
        final: { status: "completed" as const, durationMs: 5 },
      },
    };
    const presentationTool = makeTool({
      handler: async () => ({ ok: true, output: { result: "ok" }, presentation }),
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: presentationTool }) });
    await collect(loop.runTurn("spawn a subagent"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect(parts[0]).toMatchObject({ type: "tool_result", presentation });
  });

  it("does NOT create a presentation key on a tool result without one (byte-lock)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort });
    await collect(loop.runTurn("plain tool"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect("presentation" in parts[0]!).toBe(false);
  });

  it("threads AgentLoopConfig.media into the dispatched tool ctx", async () => {
    const media: MediaCapabilityPort = { imageInputEnabled: () => true };
    let seen: MediaCapabilityPort | undefined;
    const captureTool = makeTool({
      handler: async (_input, ctx: ToolContext) => {
        seen = ctx.media;
        return { ok: true, output: { result: "ok" } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: captureTool }), media });
    await collect(loop.runTurn("go"));
    expect(seen).toBe(media);
  });
});

describe("AgentLoop.runTurn — vision fallback (plan §1/§2/§3, slice B1)", () => {
  const img: ImageAttachment = { mediaType: "image/png", data: "AAAA", sourcePath: "/shot.png" };
  const completeStep: ModelStreamEvent[] = [
    { type: "start" },
    { type: "text_delta", id: "t", text: "seen" },
    { type: "finish", finishReason: "stop", usage: {} },
  ];
  const recognizerEndpoint: RecognizerEndpoint = {
    transport: "anthropic-messages",
    baseUrl: "https://recognizer.test",
    model: "vision-model",
  };
  const blindMedia: MediaCapabilityPort = { imageInputEnabled: () => false };
  const sightedMedia: MediaCapabilityPort = { imageInputEnabled: () => true };

  /** Sequential reserveRef stub — never a history scan (plan §2). */
  function makeReserve(start = 1): { reserveRef: () => Promise<number>; calls: number[] } {
    const calls: number[] = [];
    let next = start;
    return {
      calls,
      reserveRef: async () => {
        const ref = next;
        next += 1;
        calls.push(ref);
        return ref;
      },
    };
  }

  /** One-step fake ModelPort for ask()'s portFactory test seam (vision/recognizer.ts). */
  function fakeAskPort(behavior: { text?: string; error?: string }): ModelPort {
    return {
      streamText: () =>
        (async function* () {
          if (behavior.error !== undefined) {
            yield { type: "error", error: new Error(behavior.error) } as ModelStreamEvent;
            return;
          }
          yield { type: "text_delta", id: "a", text: behavior.text ?? "" } as ModelStreamEvent;
          yield { type: "finish", finishReason: "stop", usage: {} } as ModelStreamEvent;
        })(),
    };
  }

  it("does NOT reserve a ref or touch the attachment when config.recognizer is absent (byte-lock)", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]), media: blindMedia });
    await collect(loop.runTurn("look at this", { attachments: [img] }));
    const [user] = loop.history.toMessages();
    expect(user).toEqual({ role: "user", content: "look at this", images: [img] });
  });

  it("a blind model with NO configured recognizer is today's exact behaviour — no ref, no stub", async () => {
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]), media: blindMedia });
    await collect(loop.runTurn("look", { attachments: [img] }));
    const [user] = loop.history.toMessages() as { images?: ImageAttachment[] }[];
    expect(user?.images?.[0]?.ref).toBeUndefined();
  });

  it("reserves a ref for a user-attached image even for a SIGHTED model (assigned always, plan §2)", async () => {
    const reserve = makeReserve(1);
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: sightedMedia,
      recognizer: reserve,
    });
    await collect(loop.runTurn("look", { attachments: [img] }));
    const [user] = loop.history.toMessages() as { images?: ImageAttachment[] }[];
    expect(user?.images?.[0]?.ref).toBe(1);
    expect(reserve.calls).toEqual([1]);
  });

  it("does not add a stub/overview line for a sighted model even with recognizer configured", async () => {
    const reserve = makeReserve(1);
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: sightedMedia,
      recognizer: { ...reserve, endpoint: recognizerEndpoint },
    });
    await collect(loop.runTurn("look at this", { attachments: [img] }));
    const [user] = loop.history.toMessages() as { content: string }[];
    expect(user?.content).toBe("look at this");
  });

  it("appends a stub + overview caption to persisted text for a blind model with a configured recognizer", async () => {
    const reserve = makeReserve(1);
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: blindMedia,
      recognizer: {
        ...reserve,
        endpoint: recognizerEndpoint,
        portFactory: () => fakeAskPort({ text: "a screenshot of a login form" }),
      },
    });
    await collect(loop.runTurn("why is this broken?", { attachments: [img] }));
    const [user] = loop.history.toMessages() as { content: string; images?: ImageAttachment[] }[];
    expect(user?.images?.[0]?.ref).toBe(1);
    expect(user?.content).toContain("why is this broken?");
    expect(user?.content).toContain("#1");
    expect(user?.content).toContain("overview: a screenshot of a login form");
    // Plan §11.1's supporting pin: the model must be told the tool's exact name.
    expect(user?.content).toContain("InspectImage(");
  });

  // Real PNG magic bytes + IHDR-shaped payload (1280x800) so imageDimensions()
  // actually parses — "AAAA" (the shared `img` above) decodes to 3 zero bytes
  // and never parses, so buildPrompt's whole `scale` block would be skipped
  // regardless of cssSize, hiding what these two tests exist to pin.
  const PNG_BASE64 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 5, 0, 0, 0, 3, 0x20,
  ]).toString("base64");
  const pngImg: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64, sourcePath: "/shot.png" };

  /** Records every ModelRequest ask() sends, so a test can inspect the built prompt text. */
  function capturingAskPort(text: string, sink: ModelRequest[]): ModelPort {
    return {
      streamText: (request: ModelRequest) => {
        sink.push(request);
        return (async function* () {
          yield { type: "text_delta", id: "a", text } as ModelStreamEvent;
          yield { type: "finish", finishReason: "stop", usage: {} } as ModelStreamEvent;
        })();
      },
    };
  }

  it("uses the live recognizer window for overview and subsequent InspectImage requests", async () => {
    const liveEndpoint = { ...recognizerEndpoint, contextWindowTokens: 8192 };
    const requests: ModelRequest[] = [];
    const endpointModels: string[] = [];
    const portFactory = (endpoint: RecognizerEndpoint) => { endpointModels.push(endpoint.model); return capturingAskPort("fixture answer", requests); };
    const loop = makeLoop({ modelPort: new MockModelPort([completeStep]), media: blindMedia, recognizer: { ...makeReserve(1), endpoint: liveEndpoint, portFactory } });
    await collect(loop.runTurn("look", { attachments: [pngImg] }));
    expect(loop.history.toMessages()[0]?.content).toContain("overview: fixture answer");
    expect(requests[0]?.maxOutputTokens).toBe(2048);
    const tool = createInspectImageTool({ recognizer: { endpoint: liveEndpoint, portFactory } });
    const ctx = { toolCallId: "call", abortSignal: new AbortController().signal, cwd: "/work", ports: {}, images: { resolve: (ref: number) => ref === 1 ? pngImg : undefined } } as ToolContext;
    const longQuestion = "older ".repeat(3000);
    expect((await tool.handler({ image: "#1", question: longQuestion }, ctx)).ok).toBe(true);
    liveEndpoint.contextWindowTokens = 4096;
    expect((await tool.handler({ image: "#1", question: "follow up" }, ctx)).ok).toBe(true);
    expect(requests[2]?.maxOutputTokens).toBe(1024);
    expect(requests[2]?.messages[0]?.content).toContain("follow up");
    expect(requests[2]?.messages[0]?.content).not.toContain("older older");
    expect(endpointModels).toEqual(["vision-model", "vision-model", "vision-model"]);
  });

  it("slice G: forwards a user-attached image's cssSize into the overview caption's Viewport CSS size prompt line", async () => {
    const reserve = makeReserve(1);
    const requests: ModelRequest[] = [];
    const imgWithCss: ImageAttachment = { ...pngImg, cssSize: { width: 550, height: 400 } };
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: blindMedia,
      recognizer: {
        ...reserve,
        endpoint: recognizerEndpoint,
        portFactory: () => capturingAskPort("a screenshot", requests),
      },
    });
    await collect(loop.runTurn("why is this broken?", { attachments: [imgWithCss] }));
    expect(requests).toHaveLength(1);
    const prompt = requests[0]!.messages[0]!.content as string;
    expect(prompt).toContain("Image pixel size: 1280x800px.");
    expect(prompt).toContain("Viewport CSS size: 550x400px");
  });

  it("slice G additivity pin: a user-attached image with no cssSize omits the Viewport CSS size line from the overview caption prompt (byte-identical to pre-slice behaviour)", async () => {
    const reserve = makeReserve(1);
    const requests: ModelRequest[] = [];
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: blindMedia,
      recognizer: {
        ...reserve,
        endpoint: recognizerEndpoint,
        portFactory: () => capturingAskPort("a screenshot", requests),
      },
    });
    await collect(loop.runTurn("why is this broken?", { attachments: [pngImg] }));
    expect(requests).toHaveLength(1);
    const prompt = requests[0]!.messages[0]!.content as string;
    expect(prompt).toContain("Image pixel size: 1280x800px.");
    expect(prompt).not.toContain("Viewport CSS size");
  });

  it("degrades to a bare stub (no overview line) when ask() fails, without dropping the turn", async () => {
    const reserve = makeReserve(1);
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep]),
      media: blindMedia,
      recognizer: {
        ...reserve,
        endpoint: recognizerEndpoint,
        portFactory: () => fakeAskPort({ error: "boom" }),
      },
    });
    const events = await collect(loop.runTurn("what is this", { attachments: [img] }));
    const [user] = loop.history.toMessages() as { content: string }[];
    expect(user?.content).toContain("InspectImage(");
    expect(user?.content).not.toContain("overview:");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("runs overview captions at concurrency exactly CAPTIONS_CONCURRENCY (2), never 1 or 4 (plan §11 budget/concurrency)", async () => {
    vi.useFakeTimers();
    try {
      const state = { inFlight: 0, peak: 0, releases: [] as Array<() => void> };
      const controlledPort = (): ModelPort => ({
        streamText: () =>
          (async function* () {
            state.inFlight += 1;
            state.peak = Math.max(state.peak, state.inFlight);
            await new Promise<void>((resolve) => state.releases.push(resolve));
            state.inFlight -= 1;
            yield { type: "text_delta", id: "a", text: "note" } as ModelStreamEvent;
            yield { type: "finish", finishReason: "stop", usage: {} } as ModelStreamEvent;
          })(),
      });
      const images: ImageAttachment[] = Array.from({ length: 4 }, (_, i) => ({
        mediaType: "image/png",
        data: `AAAA${i}`,
      }));
      const reserve = makeReserve(1);
      const loop = makeLoop({
        modelPort: new MockModelPort([completeStep]),
        media: blindMedia,
        recognizer: { ...reserve, endpoint: recognizerEndpoint, portFactory: controlledPort },
      });

      const eventsPromise = collect(loop.runTurn("look", { attachments: images }));
      await vi.advanceTimersByTimeAsync(0);
      // Exactly two of the four calls have claimed a slot — a sequential
      // implementation would show 1 here, a Promise.all-over-everything
      // implementation would show 4.
      expect(state.inFlight).toBe(2);

      while (state.releases.length > 0) {
        state.releases.shift()!();
        await vi.advanceTimersByTimeAsync(0);
      }
      await eventsPromise;

      expect(state.peak).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps ALL of a turn's overview captions under ONE shared CAPTIONS_TURN_BUDGET_MS deadline, not N x per-image timeouts", async () => {
    vi.useFakeTimers();
    try {
      const neverRespondingPort = (): ModelPort => ({
        streamText: (request: ModelRequest) =>
          (async function* (): AsyncGenerator<ModelStreamEvent> {
            const signal = request.abortSignal;
            await new Promise<never>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
                once: true,
              });
            });
          })(),
      });
      const images: ImageAttachment[] = Array.from({ length: 3 }, (_, i) => ({
        mediaType: "image/png",
        data: `AAAA${i}`,
      }));
      const reserve = makeReserve(1);
      const loop = makeLoop({
        modelPort: new MockModelPort([completeStep]),
        media: blindMedia,
        recognizer: { ...reserve, endpoint: recognizerEndpoint, portFactory: neverRespondingPort },
      });

      const eventsPromise = collect(loop.runTurn("look", { attachments: images }));
      await vi.advanceTimersByTimeAsync(30_000); // CAPTIONS_TURN_BUDGET_MS, exactly
      const events = await eventsPromise;

      const [user] = loop.history.toMessages() as { content: string }[];
      // All three degrade to the bare stub within the ONE shared budget — a
      // sequential per-image-20s implementation only finishes the first
      // image by t=30s and leaves the second still hanging past it.
      expect(user?.content).not.toContain("overview:");
      expect((user?.content.match(/InspectImage\(/g) ?? []).length).toBe(3);
      expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves attachment order in the assembled captions even when captions complete out of order (concurrency-2 race pin)", async () => {
    vi.useFakeTimers();
    try {
      let callCount = 0;
      const releases: Array<() => void> = [];
      const orderedPort = (): ModelPort => {
        const myCall = callCount;
        callCount += 1;
        return {
          streamText: () =>
            (async function* () {
              await new Promise<void>((resolve) => {
                releases[myCall] = resolve;
              });
              yield { type: "text_delta", id: "a", text: `caption-${myCall}` } as ModelStreamEvent;
              yield { type: "finish", finishReason: "stop", usage: {} } as ModelStreamEvent;
            })(),
        };
      };
      const images: ImageAttachment[] = Array.from({ length: 3 }, (_, i) => ({
        mediaType: "image/png",
        data: `AAAA${i}`,
      }));
      const reserve = makeReserve(1);
      const loop = makeLoop({
        modelPort: new MockModelPort([completeStep]),
        media: blindMedia,
        recognizer: { ...reserve, endpoint: recognizerEndpoint, portFactory: orderedPort },
      });

      const eventsPromise = collect(loop.runTurn("look", { attachments: images }));
      await vi.advanceTimersByTimeAsync(0); // calls 0 and 1 claim the two worker slots

      // Resolve out of array order: 1, then 0 (freeing a slot for call 2), then 2.
      releases[1]!();
      await vi.advanceTimersByTimeAsync(0);
      releases[0]!();
      await vi.advanceTimersByTimeAsync(0);
      releases[2]!();
      await vi.advanceTimersByTimeAsync(0);

      await eventsPromise;
      const [user] = loop.history.toMessages() as { content: string }[];
      const content = user?.content ?? "";
      expect(content.indexOf("caption-0")).toBeLessThan(content.indexOf("caption-1"));
      expect(content.indexOf("caption-1")).toBeLessThan(content.indexOf("caption-2"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves a ref for tool-result images and appends a stub to the tool message's text when blind+configured", async () => {
    const reserve = makeReserve(5);
    const imageTool = makeTool({
      handler: async () => ({ ok: true, output: { result: "ok" }, images: [img] }),
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Mock: imageTool }),
      media: blindMedia,
      recognizer: { ...reserve, endpoint: recognizerEndpoint, portFactory: () => fakeAskPort({ text: "x" }) },
    });
    await collect(loop.runTurn("read the image"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<{ text: string; images?: ImageAttachment[] }>;
    expect(parts[0]?.images?.[0]?.ref).toBe(5);
    expect(parts[0]?.text).toContain("#5");
    // Owner decision (plan §3): no ask() overview for tool-result images.
    expect(parts[0]?.text).not.toContain("overview:");
  });

  it("does not touch a tool result without images even with recognizer configured (byte-lock)", async () => {
    const reserve = makeReserve(1);
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({ modelPort, media: blindMedia, recognizer: { ...reserve, endpoint: recognizerEndpoint } });
    await collect(loop.runTurn("plain tool"));
    const toolMsg = loop.history.toMessages().find((m) => m.role === "tool");
    const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
    expect("images" in parts[0]!).toBe(false);
  });

  it("ref numbering is monotonic THROUGH a full compaction that drops the highest-ref image — pin against a max(ref)+1 history scan", async () => {
    // A scan-based reimplementation would see NOTHING numbered in current
    // history right after compaction (the only image is gone) and would
    // restart at 1 — reusing the number handed out below. The counter here
    // starts at an arbitrary, non-1 value that no scan of local history
    // could ever guess, so a scan-based implementation fails loudly instead
    // of by coincidence.
    const reserve = makeReserve(7);
    const summaryFallback: ModelStreamEvent[] = [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const loop = makeLoop({
      modelPort: new MockModelPort([completeStep, completeStep], summaryFallback),
      context: { keepRecentMessages: 0 },
      recognizer: reserve,
    });

    // Two full turns so a keepRecentMessages:0 compaction boundary lands
    // AFTER the image turn, putting the ref-7 item in the compacted-away
    // prefix (context/manager.ts's compactionBoundary walks back to the
    // nearest user item at or before len-keepRecentMessages).
    await collect(loop.runTurn("first image", { attachments: [img] }));
    await collect(loop.runTurn("a plain follow-up"));
    expect(reserve.calls).toEqual([7]);

    const compactionEvents = await collect(loop.compactNow());
    // compactNow's last event is the post-swap context_usage, so the
    // compaction outcome is located by type rather than by position.
    expect(compactionEvents.find((e) => e.type === "compaction_end")).toMatchObject({
      type: "compaction_end",
      ok: true,
    });
    expect(loop.history.toMessages().some((m) => m.role === "user" && m.images !== undefined)).toBe(false);

    await collect(loop.runTurn("second image", { attachments: [img] }));
    const withImages = loop.history
      .toMessages()
      .filter(
        (m): m is { role: "user"; content: string; images: ImageAttachment[] } =>
          m.role === "user" && m.images !== undefined,
      );
    expect(withImages).toHaveLength(1);
    expect(withImages[0]?.images[0]?.ref).toBe(8); // continues the counter — never reuses 7
    expect(reserve.calls).toEqual([7, 8]);
  });

  it("ref numbering also survives microcompact clearing the OLDEST tool-result images (AgentLoop microcompact pressure gate fixture, plan §2)", async () => {
    // Microcompact only clears the OLDEST kept-back tool results (never the
    // most recent), so — unlike the full-compaction case above — a naive
    // scan would coincidentally survive this particular shape too: the
    // guarantee under test here is that the SAME reserveRef closure keeps
    // being the sole source of numbers across a microcompact event, not a
    // distinguishing adversarial pin.
    const reserve = makeReserve(50);
    const readOutput = "r".repeat(4_000);
    const toolCalls = Array.from({ length: 8 }, (_, i) => ({
      id: `read-${i}`,
      name: "Mock",
      input: { value: `${i}` },
    }));
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        ...toolCalls.map((toolCall) => ({ type: "tool_call" as const, toolCall })),
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "text_delta", id: "done", text: "done" }, { type: "finish", finishReason: "stop", usage: {} }],
      completeStep,
    ]);
    const imageReadTool = makeTool({
      handler: async () => ({ ok: true, output: { result: readOutput }, images: [img] }),
    });
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Mock: imageReadTool }),
      context: { contextWindowTokens: 10_000, outputReserveTokens: 0 },
      recognizer: reserve,
    });

    const events = await collect(loop.runTurn("read several images"));
    expect(events.find((event) => event.type === "microcompact")).toMatchObject({ clearedToolResults: 3 });
    expect(reserve.calls).toEqual([50, 51, 52, 53, 54, 55, 56, 57]); // 8 unique, sequential refs

    await collect(loop.runTurn("one more image", { attachments: [img] }));
    expect(reserve.calls.at(-1)).toBe(58); // continues past the pre-microcompact batch
  });

  it("REQUIRED: forced compaction under a blind model sends ZERO image bytes to the wire (media-projection decorator over the loop's own modelPort)", async () => {
    const recordingPort = new MockModelPort([], [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const decoratedPort = createMediaProjectionPort(recordingPort, () => false);
    const loop = makeLoop({
      modelPort: decoratedPort,
      context: { keepRecentMessages: 0 },
    });
    loop.history.append({ role: "user", content: "u1", images: [img] });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a1" }] });
    loop.history.append({ role: "user", content: "u2" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a2" }] });

    await collect(loop.compactNow());

    expect(recordingPort.requests).toHaveLength(1);
    for (const message of recordingPort.requests[0]!.messages) {
      expect(message).not.toHaveProperty("images");
    }
  });

  it("threads ctx.images resolving a live ref back to its attachment (plan §2 ImageLookupPort)", async () => {
    const reserve = makeReserve(1);
    let seen: ImageAttachment | undefined;
    const captureTool = makeTool({
      handler: async (_input, ctx: ToolContext) => {
        seen = ctx.images?.resolve(1);
        return { ok: true, output: { result: "ok" } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      completeStep,
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Mock: captureTool }),
      media: sightedMedia,
      recognizer: reserve,
    });
    // One turn: the image is attached and stamped with a ref, then the
    // SAME turn's tool call resolves it — proves ctx.images reads the ref
    // moments after stampImageRefs set it, on a sighted model.
    const events = await collect(loop.runTurn("look and check", { attachments: [img] }));
    expect(seen?.mediaType).toBe("image/png");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("ctx.images.resolve returns undefined for an unknown ref, and undefined again once the image was cleared by compaction", async () => {
    const reserve = makeReserve(1);
    let unknownResult: ImageAttachment | undefined;
    let seenBefore: ImageAttachment | undefined;
    let seenAfter: ImageAttachment | undefined;
    let probeCalls = 0;
    const probeTool = makeTool({
      handler: async (_input, ctx: ToolContext) => {
        probeCalls += 1;
        if (probeCalls === 1) {
          unknownResult = ctx.images?.resolve(999);
          seenBefore = ctx.images?.resolve(1);
        } else {
          seenAfter = ctx.images?.resolve(1);
        }
        return { ok: true, output: { result: "ok" } };
      },
    });
    const toolStep: ModelStreamEvent[] = [
      { type: "start" },
      { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
    const summaryStep: ModelStreamEvent[] = [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    // Explicit, exhaustive script — no fallback: a fallback that kept
    // proposing tool calls would run the probe an unbounded number of times.
    const modelPort = new MockModelPort([
      toolStep, // turn 1 iter 1: probe call #1 (BEFORE compaction)
      completeStep, // turn 1 iter 2: ends turn 1
      completeStep, // turn 2 (plain "another turn"): ends immediately
      summaryStep, // compactNow's own model call
      toolStep, // turn 3 iter 1: probe call #2 (AFTER compaction)
      completeStep, // turn 3 iter 2: ends turn 3
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Mock: probeTool }),
      media: sightedMedia,
      recognizer: reserve,
      context: { keepRecentMessages: 0 },
    });

    await collect(loop.runTurn("look", { attachments: [img] }));
    expect(unknownResult).toBeUndefined();
    expect(seenBefore?.mediaType).toBe("image/png");

    // A second, plain turn so a keepRecentMessages:0 compaction boundary
    // (context/manager.ts's compactionBoundary) lands AFTER the image turn,
    // putting the ref-1 item in the compacted-away prefix.
    await collect(loop.runTurn("another turn"));
    const compactionEvents = await collect(loop.compactNow());
    // compactNow's last event is the post-swap context_usage, so the
    // compaction outcome is located by type rather than by position.
    expect(compactionEvents.find((e) => e.type === "compaction_end")).toMatchObject({
      type: "compaction_end",
      ok: true,
    });

    await collect(loop.runTurn("probe again"));
    expect(seenAfter).toBeUndefined();
  });
});

describe("AgentLoop.runTurn — max turns", () => {
  it("runs past the former default limit when no turn budget is set", async () => {
    const steps: ModelStreamEvent[][] = Array.from({ length: 405 }, (_, i) => [
      { type: "tool_call", toolCall: { id: `call-${i}`, name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ]);
    steps.push([{ type: "finish", finishReason: "stop", usage: {} }]);
    const modelPort = new MockModelPort(steps);
    const loop = makeLoop({ modelPort, context: { contextWindowTokens: 10_000_000 } });
    const events = await collect(loop.runTurn("go"));
    expect(modelPort.requests).toHaveLength(406);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    expect(events.some(e => e.type === "ceiling_grant")).toBe(false);
  });

  it("stops with max_turns when the model keeps requesting tools", async () => {
    const toolStep: ModelStreamEvent[] = [
      { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
    // No explicit steps: every streamText call falls back to a tool-call step.
    const modelPort = new MockModelPort([], toolStep);
    const loop = makeLoop({ modelPort, maxTurns: 2 });

    const events = await collect(loop.runTurn("go"));
    const loopEnd = events.at(-1);
    expect(loopEnd).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });

    // Two full turns executed before the budget cut off the third.
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(3);
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
  });
});

describe("AgentLoop.runTurn — wall-clock deadline (§3)", () => {
  /**
   * A model port that advances the (faked) clock past `deadlineAt` once it has
   * served `afterCalls` steps, so the deadline is crossed by work the loop
   * itself did rather than by a timer racing the test.
   */
  class ClockAdvancingPort implements ModelPort {
    calls = 0;
    constructor(
      private readonly afterCalls: number,
      private readonly advanceTo: number,
    ) {}

    streamText(): AsyncIterable<ModelStreamEvent> {
      this.calls += 1;
      if (this.calls === this.afterCalls) {
        vi.setSystemTime(this.advanceTo);
      }
      return (async function* () {
        yield { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } } as ModelStreamEvent;
        yield { type: "finish", finishReason: "tool_calls", usage: {} } as ModelStreamEvent;
      })();
    }
  }

  const BASE = 1_700_000_000_000;

  it("ends with max_turns at the deadline, short of the turn budget", async () => {
    // Only Date is faked: the dispatcher's own timers must stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    try {
      const modelPort = new ClockAdvancingPort(3, BASE + 60_000);
      const loop = makeLoop({ modelPort, maxTurns: 10, deadlineAt: BASE + 30_000 });

      const events = await collect(loop.runTurn("go"));

      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
      // Three turns ran; the fourth iteration exited before calling the model.
      expect(modelPort.calls).toBe(3);
      expect(events.filter((e) => e.type === "turn_start")).toHaveLength(4);
      expect(events.filter((e) => e.type === "tool_result")).toHaveLength(3);
      // The history is balanced — the cut-off turn never started a tool call.
      expect(loop.history.unansweredToolCallIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without deadlineAt the same script runs the full turn budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    try {
      const modelPort = new ClockAdvancingPort(3, BASE + 60_000);
      // This test's concern is the deadline/turn-budget interaction (
      // §3), not the ceiling ladder (covered separately in its own
      // describe block below) — disabled explicitly so `modelPort.calls` keeps
      // meaning exactly "one call per loop turn".
      const loop = makeLoop({ modelPort, maxTurns: 10, ceiling: { enabled: false } });

      const events = await collect(loop.runTurn("go"));

      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 10 });
      expect(modelPort.calls).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a deadline already in the past ends the turn before the first model call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    try {
      const modelPort = new ClockAdvancingPort(99, BASE);
      const loop = makeLoop({ modelPort, maxTurns: 10, deadlineAt: BASE - 1 });

      const events = await collect(loop.runTurn("go"));

      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 0 });
      expect(modelPort.calls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AgentLoop.runTurn — ceiling decision ladder (cut-1)", () => {
  /** One successful `Mock` tool-call turn — the loop's normal per-turn step. */
  function toolTurnStep(id: string): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** One failing tool-call turn (status "error", never counted as progress). */
  function failingTurnStep(id: string): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name: "Fail", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** A tool-free completion turn — ends the loop with reason "completed". */
  function completionStep(): ModelStreamEvent[] {
    return [
      { type: "text_delta", id: "t", text: "done" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
  }

  /** One clean `ceiling_verdict` call — the ONLY way a grant can be produced. */
  function verdictStep(
    remaining: string[],
    opts?: { done?: boolean; nextAction?: string },
  ): ModelStreamEvent[] {
    const input: Record<string, unknown> = { done: opts?.done ?? false, remaining };
    if (opts?.nextAction !== undefined) input.next_action = opts.nextAction;
    return [
      { type: "tool_call", toolCall: { id: `v${Math.random()}`, name: "ceiling_verdict", input } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  const failTool = makeTool({ handler: async () => ({ ok: false, error: "boom" }) });
  const registry = makeRegistry({ Mock: makeTool(), Fail: failTool });

  const grantEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_grant" }> => e.type === "ceiling_grant");

  // every refused round emits exactly one ceiling_refused immediately
  // before its paired loop_end.
  const refusedEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_refused" }> => e.type === "ceiling_refused");


  it("round 1: grants, is visible as one event, and the loop resumes with the SAME history — no trace of the decision call", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["finish the thing"]), // round 1: no progress/shortening gate
      completionStep(),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1,
        totalGranted: 1,
        remaining: ["finish the thing"],
        mode: "ladder",
        progress: { successfulToolCalls: 2, productiveToolCalls: 2 },
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });
    // turn_start fires once per turn (1,2,3) — the grant happens INSIDE turn 3's
    // iteration, it does not restart turn numbering or announce a new turn.
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(3);

    // Exactly 4 model calls: 2 normal turns, 1 ceiling decision, 1 resumed turn.
    expect(modelPort.requests).toHaveLength(4);
    // The decision call declares EXACTLY the one verdict tool; every other call
    // gets the loop's own (mocked) declarations.
    expect(modelPort.requests[2]!.tools).toEqual([CEILING_VERDICT_DECLARATION]);
    expect(modelPort.requests[0]!.tools).toEqual([]);
    expect(modelPort.requests[3]!.tools).toEqual([]);

    // Read-only: the loop's persisted history carries only the two real tool
    // round-trips plus the resumed turn's text — never the decision prompt or
    // the ceiling_verdict call itself.
    const serialized = JSON.stringify(loop.history.toMessages());
    expect(serialized).not.toContain("ceiling_verdict");
    expect(serialized).not.toContain("reached the configured turn limit");
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
  });

  it("a readable verdict done:true ends with declaredDoneAtCeiling:true and no grant", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      verdictStep([], { done: true }),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toHaveLength(0);
    expect(events.at(-1)).toEqual({
      type: "loop_end",
      reason: "max_turns",
      turns: 1,
      declaredDoneAtCeiling: true,
    });
  });

  it("a round with zero successful tool calls since the last grant is refused WITHOUT a model call, whatever the verdict would have said", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["a", "b"]), // round 1 grants (no progress gate yet)
      failingTurnStep("c3"), // consumes the grant but earns no "success"
      // No 5th step: round 2 must refuse BEFORE ever calling the model.
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toHaveLength(1); // only round 1
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(4);
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(3);
    // The cheap gate refused round 2 before spending a call on it.
    expect(modelPort.requests).toHaveLength(4);
  });

  describe("fail-closed: every kind of unreadable decision refuses like a plain max_turns", () => {
    it("no tool_call at all", async () => {
      const modelPort = new MockModelPort([
        toolTurnStep("c1"),
        [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      ]);
      const loop = makeLoop({ modelPort, maxTurns: 1, registry });

      const events = await collect(loop.runTurn("go"));

      expect(grantEvents(events)).toHaveLength(0);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    });

    it("arguments that fail the structural schema", async () => {
      const modelPort = new MockModelPort([
        toolTurnStep("c1"),
        [{ type: "tool_call", toolCall: { id: "v1", name: "ceiling_verdict", input: { done: "nope" } } }],
      ]);
      const loop = makeLoop({ modelPort, maxTurns: 1, registry });

      const events = await collect(loop.runTurn("go"));

      expect(grantEvents(events)).toHaveLength(0);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    });

    it("a wrong-tool call (nothing else is offered, but the model called something else)", async () => {
      const modelPort = new MockModelPort([toolTurnStep("c1"), toolTurnStep("c2")]);
      const loop = makeLoop({ modelPort, maxTurns: 1, registry });

      const events = await collect(loop.runTurn("go"));

      expect(grantEvents(events)).toHaveLength(0);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    });

    it("the decision call throws mid-stream", async () => {
      class ThrowOnSecondCallPort implements ModelPort {
        calls = 0;
        streamText(): AsyncIterable<ModelStreamEvent> {
          this.calls += 1;
          if (this.calls === 1) {
            const events = toolTurnStep("c1");
            return (async function* () {
              for (const e of events) yield e;
            })();
          }
          return (async function* (): AsyncGenerator<ModelStreamEvent> {
            yield { type: "start" };
            throw new Error("ceiling decision boom");
          })();
        }
      }
      const modelPort = new ThrowOnSecondCallPort();
      const loop = makeLoop({ modelPort, maxTurns: 1, registry });

      const events = await collect(loop.runTurn("go"));

      expect(grantEvents(events)).toHaveLength(0);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
      expect(modelPort.calls).toBe(2); // the throw was swallowed, not retried
    });

    it("the decision call times out (never responds within its window)", async () => {
      vi.useFakeTimers();
      try {
        class HangOnSecondCallPort implements ModelPort {
          calls = 0;
          streamText(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
            this.calls += 1;
            const isFirst = this.calls === 1;
            const signal = request.abortSignal;
            if (isFirst) {
              const events = toolTurnStep("c1");
              return (async function* () {
                for (const e of events) yield e;
              })();
            }
            return (async function* (): AsyncGenerator<ModelStreamEvent> {
              await new Promise<never>((_resolve, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            })();
          }
        }
        const modelPort = new HangOnSecondCallPort();
        const loop = makeLoop({ modelPort, maxTurns: 1, registry });

        const eventsPromise = collect(loop.runTurn("go"));
        await vi.advanceTimersByTimeAsync(30_000); // CEILING_DECISION_TIMEOUT_MS
        const events = await eventsPromise;

        expect(grantEvents(events)).toHaveLength(0);
        expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("{ enabled: false } restores the wall — no decision call is ever attempted", async () => {
    const modelPort = new MockModelPort([toolTurnStep("c1"), toolTurnStep("c2")]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry, ceiling: { enabled: false } });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    expect(modelPort.requests).toHaveLength(1); // only the one real turn — no second call at all
  });

  it("the wall-clock deadline pre-empts the ladder: no decision call when both fire on the same turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const BASE = 1_700_000_000_000;
    vi.setSystemTime(BASE);
    try {
      class ClockAdvancingOnFirstCallPort implements ModelPort {
        calls = 0;
        streamText(): AsyncIterable<ModelStreamEvent> {
          this.calls += 1;
          vi.setSystemTime(BASE + 10_000); // crosses deadlineAt during turn 1
          const events = toolTurnStep("c1");
          return (async function* () {
            for (const e of events) yield e;
          })();
        }
      }
      const modelPort = new ClockAdvancingOnFirstCallPort();
      // Both walls line up on turn 2: turn(2) > maxTurns(1) AND deadlineAt has
      // just passed. Per §1.8 the deadline branch is checked FIRST.
      const loop = makeLoop({ modelPort, maxTurns: 1, deadlineAt: BASE + 5_000, registry });

      const events = await collect(loop.runTurn("go"));

      expect(grantEvents(events)).toHaveLength(0);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
      // Only the one real turn ran; turn 2 never reached the ceiling branch.
      expect(modelPort.calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("seam: ceiling -> grant -> same history continues -> smaller grant -> continues -> third round refused (stricter gate) -> stop", async () => {
    const N = 8;
    const modelPort = new MockModelPort([
      // Turns 1-8: the original budget.
      toolTurnStep("t1"),
      toolTurnStep("t2"),
      toolTurnStep("t3"),
      toolTurnStep("t4"),
      toolTurnStep("t5"),
      toolTurnStep("t6"),
      toolTurnStep("t7"),
      toolTurnStep("t8"),
      // Round 1 (turn 9 > 8): no progress/shortening gate yet.
      verdictStep(["a", "b", "c"]),
      // Turns 9-12: the round-1 grant (floor(8/2) = 4).
      toolTurnStep("t9"),
      toolTurnStep("t10"),
      toolTurnStep("t11"),
      toolTurnStep("t12"),
      // Round 2 (turn 13 > 12): progress (4 successes) + strictly shorter remaining.
      verdictStep(["a", "b"]),
      // Turns 13-14: the round-2 grant (floor(8/4) = 2).
      toolTurnStep("t13"),
      toolTurnStep("t14"),
      // Round 3 (turn 15 > 14): progress + shorter remaining are both true, but
      // next_action is missing — round 3's extra gate refuses it.
      verdictStep(["a"]),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: N, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 4,
        totalGranted: 4,
        remaining: ["a", "b", "c"],
        mode: "ladder",
        progress: { successfulToolCalls: 8, productiveToolCalls: 8 },
      },
      {
        type: "ceiling_grant",
        round: 2,
        granted: 2,
        totalGranted: 6,
        remaining: ["a", "b"],
        mode: "ladder",
        progress: { successfulToolCalls: 4, productiveToolCalls: 4 },
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 14 });
    // 8 + 4 + 2 real turns = 14 tool round-trips, plus the two decision calls
    // and the refused round-3 attempt = 17 model calls total.
    expect(modelPort.requests).toHaveLength(17);
    expect(modelPort.requests.filter((r) => r.tools.length === 1 && r.tools[0]!.name === "ceiling_verdict")).toHaveLength(3);

    // The whole run is one continuous history: 1 user message + 14 (assistant,
    // tool) pairs, balanced, and never touched by the decision machinery.
    expect(loop.history.toMessages()).toHaveLength(1 + 14 * 2);
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
    const serialized = JSON.stringify(loop.history.toMessages());
    expect(serialized).not.toContain("ceiling_verdict");
  });

  it("seam: refused ceiling → loop_end max_turns → a NEW user turn continues on the same history with a fresh turn counter", async () => {
    // Run 1: two tool turns trip the cap; the decision stream carries no
    // verdict tool call, so the round is refused (unreadable_verdict) and the
    // run ends max_turns — the desktop's Continue offer / CLI's "send a
    // message" pointer both assume the seam this test pins.
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }], // unreadable verdict
      // Run 2's first turn: a plain tool-free completion.
      completionStep(),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events1 = await collect(loop.runTurn("go"));

    // (a) run 1 ends refused: exactly one ceiling_refused (unreadable_verdict)
    // immediately before the max_turns loop_end, and no grant ever fired.
    expect(grantEvents(events1)).toHaveLength(0);
    expect(refusedEvents(events1)).toEqual([
      { type: "ceiling_refused", reason: "unreadable_verdict", turn: 2, round: 1 },
    ]);
    expect(events1.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
    // The loop's history is non-empty: "go" + 2 (assistant, tool) pairs.
    expect(loop.history.toMessages()).toHaveLength(1 + 2 * 2);

    // (b) run 2 on the SAME loop, a new user prompt: the turn counter is
    // per-run, so turn 1 starts fresh; the run completes before tripping the
    // cap (no ceiling call at all — see (c)); and the history carries run 1's
    // frames plus the new ones — nothing lost, nothing reset.
    const events2 = await collect(loop.runTurn("continue please"));

    expect(events2[0]).toEqual({ type: "turn_start", turn: 1 });
    expect(events2.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 1 });
    // 5 messages from run 1 + this run's user message + final assistant text.
    expect(loop.history.toMessages()).toHaveLength(5 + 2);
    const messages2 = loop.history.toMessages();
    expect(messages2.filter((m) => m.role === "assistant")).toHaveLength(3); // 2 tool turns + 1 final
    expect(messages2.at(-2)).toMatchObject({ role: "user" });
    expect(messages2.at(-1)).toMatchObject({ role: "assistant" });

    // (c) run 2 completed before tripping the ceiling — no second refusal.
    expect(refusedEvents(events2)).toHaveLength(0);
    expect(grantEvents(events2)).toHaveLength(0);
  });

  it("MAX_CEILING_ROUNDS is a hard cap: a 4th round is refused with no model call, and the grant sum never exceeds maxTurns", async () => {
    const N = 8;
    const modelPort = new MockModelPort([
      toolTurnStep("t1"),
      toolTurnStep("t2"),
      toolTurnStep("t3"),
      toolTurnStep("t4"),
      toolTurnStep("t5"),
      toolTurnStep("t6"),
      toolTurnStep("t7"),
      toolTurnStep("t8"),
      verdictStep(["a", "b", "c"]), // round 1 -> grants 4
      toolTurnStep("t9"),
      toolTurnStep("t10"),
      toolTurnStep("t11"),
      toolTurnStep("t12"),
      verdictStep(["a", "b"]), // round 2 -> grants 2
      toolTurnStep("t13"),
      toolTurnStep("t14"),
      // Round 3 this time SUCCEEDS: shorter remaining + a real next_action.
      verdictStep(["a"], { nextAction: "finish it" }),
      toolTurnStep("t15"),
      toolTurnStep("t16"),
      // No further step: round 4 must be refused before ever calling the model.
    ]);
    const loop = makeLoop({ modelPort, maxTurns: N, registry });

    const events = await collect(loop.runTurn("go"));

    const grants = grantEvents(events);
    expect(grants).toHaveLength(MAX_CEILING_ROUNDS);
    expect(grants.map((g) => g.round)).toEqual([1, 2, 3]);
    expect(grants.map((g) => g.granted)).toEqual([4, 2, 2]); // round 3's raw 5 is clamped to the 2 left of N=8
    const totalGranted = grants.at(-1)!.totalGranted;
    expect(totalGranted).toBeLessThanOrEqual(N); // spec: sum of grants never exceeds N
    expect(totalGranted).toBe(8);

    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 16 });
    // 8 + 4 + 2 + 2 = 16 real turns + 3 decision calls = 19; the 4th attempt
    // never reaches the model (MAX_CEILING_ROUNDS gate is cheap).
    expect(modelPort.requests).toHaveLength(19);

    // the refused 4th round announces itself exactly once, with the
    // completed-turn count (16) and the would-be round number (MAX+1 = 4).
    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "rounds_exhausted", turn: 16, round: 4 },
    ]);
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
  });
});

describe("AgentLoop.runTurn — ceiling_refused events", () => {
  /** One successful `Mock` tool-call turn — the loop's normal per-turn step. */
  function toolTurnStep(id: string): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** One failing tool-call turn (status "error", never counted as progress). */
  function failingTurnStep(id: string): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name: "Fail", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** One clean `ceiling_verdict` call — the ONLY way a grant can be produced. */
  function verdictStep(
    remaining: string[],
    opts?: { done?: boolean; nextAction?: string },
  ): ModelStreamEvent[] {
    const input: Record<string, unknown> = { done: opts?.done ?? false, remaining };
    if (opts?.nextAction !== undefined) input.next_action = opts.nextAction;
    return [
      { type: "tool_call", toolCall: { id: `v${Math.random()}`, name: "ceiling_verdict", input } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  const failTool = makeTool({ handler: async () => ({ ok: false, error: "boom" }) });
  const registry = makeRegistry({ Mock: makeTool(), Fail: failTool });

  const grantEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_grant" }> => e.type === "ceiling_grant");
  const refusedEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_refused" }> => e.type === "ceiling_refused");

  it("ladder_disabled: one refusal, one request, zero grants", async () => {
    const modelPort = new MockModelPort([toolTurnStep("c1")]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry, ceiling: { enabled: false } });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "ladder_disabled", turn: 1, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    expect(modelPort.requests).toHaveLength(1);
    expect(grantEvents(events)).toHaveLength(0);
  });

  it("no_successful_tool_calls: round 2 after a round-1 grant and only a failing turn refuses cheaply", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["a", "b"]), // round 1 grants (no progress gate yet)
      failingTurnStep("c3"), // consumes the grant but earns no "success"
      // No 5th step: round 2 must refuse BEFORE ever calling the model.
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "no_successful_tool_calls", turn: 3, round: 2 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    // 2 real turns + 1 decision call + 1 failing turn = 4 requests; the round-2
    // gate refused before spending a 5th.
    expect(modelPort.requests).toHaveLength(4);
    // Exactly one earlier grant (round 1), none in the refused round.
    expect(grantEvents(events)).toHaveLength(1);
  });

  it("grant_budget_exhausted: maxGrantedTurns spent, the next round refuses before the decision call", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("t1"),
      toolTurnStep("t2"),
      toolTurnStep("t3"),
      toolTurnStep("t4"),
      toolTurnStep("t5"),
      toolTurnStep("t6"),
      toolTurnStep("t7"),
      toolTurnStep("t8"),
      verdictStep(["a", "b"]), // round 1 -> grants floor(8/2)=4, clamped to budget 1
      toolTurnStep("t9"), // consumes the single granted turn
      // No further step: round 2 must refuse before ever calling the model.
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 8, registry, ceiling: { maxGrantedTurns: 1 } });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1,
        totalGranted: 1,
        remaining: ["a", "b"],
        mode: "ladder",
        progress: { successfulToolCalls: 8, productiveToolCalls: 8 },
      },
    ]);
    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "grant_budget_exhausted", turn: 9, round: 2 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 9 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    // 9 real turns + 1 decision call = 10; the refused round-2 gate is cheap.
    expect(modelPort.requests).toHaveLength(10);
  });

  it("window_collapsed: the decision is skipped without a model call when the deadline leaves no window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const BASE = 1_700_000_000_000;
    vi.setSystemTime(BASE);
    try {
      class ClockAdvancingOnFirstCallPort implements ModelPort {
        calls = 0;
        streamText(): AsyncIterable<ModelStreamEvent> {
          this.calls += 1;
          vi.setSystemTime(BASE + 3_000); // advances past the deadline during turn 1
          const events = toolTurnStep("c1");
          return (async function* () {
            for (const e of events) yield e;
          })();
        }
      }
      const modelPort = new ClockAdvancingOnFirstCallPort();
      // Turn 2 trips the cap with BASE+9000 left — below CEILING_MIN_WINDOW_MS
      // (10_000), so ceilingWindowMs returns null and the call is never made.
      const loop = makeLoop({
        modelPort,
        maxTurns: 1,
        registry,
        ceiling: { outcomeDeadlineAt: BASE + 12_000 },
      });

      const events = await collect(loop.runTurn("go"));

      expect(refusedEvents(events)).toEqual([
        { type: "ceiling_refused", reason: "window_collapsed", turn: 1, round: 1 },
      ]);
      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
      expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
      expect(modelPort.calls).toBe(1); // only the real turn — no verdict call
      expect(grantEvents(events)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unreadable_verdict: a decision stream with no verdict tool call refuses", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "unreadable_verdict", turn: 1, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    expect(grantEvents(events)).toHaveLength(0);
  });

  it("verdict_rejected: a readable done:false verdict with an empty remaining list is refused", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      verdictStep([]), // readable, but nothing to grant turns for
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "verdict_rejected", turn: 1, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 1 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    expect(grantEvents(events)).toHaveLength(0);
  });

  it("done guard: a readable done:true verdict emits no refusal at all", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      verdictStep([], { done: true }),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 1, registry });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toHaveLength(0);
    expect(grantEvents(events)).toHaveLength(0);
    expect(events.at(-1)).toEqual({
      type: "loop_end",
      reason: "max_turns",
      turns: 1,
      declaredDoneAtCeiling: true,
    });
  });
});

describe("AgentLoop.runTurn — adaptive budget", () => {
  /** One successful tool-call turn with a PARAMETERIZED tool name. */
  function toolTurnStep(id: string, name = "Mock"): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name, input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /**
   * ONE model step (one turn) emitting SEVERAL tool calls in parallel — the
   * granted round's activity measure is per-ROUND, so a read and a write in
   * the same turn must land in the same step.
   */
  function multiToolTurnStep(calls: Array<[id: string, name: string]>): ModelStreamEvent[] {
    return [
      ...calls.map(([id, name]) => ({ type: "tool_call", toolCall: { id, name, input: { value: "x" } } }) as ModelStreamEvent),
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** A tool-free completion turn — ends the loop with reason "completed". */
  function completionStep(): ModelStreamEvent[] {
    return [
      { type: "text_delta", id: "t", text: "done" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
  }

  /** One clean `ceiling_verdict` call — the ONLY way a grant can be produced. */
  function verdictStep(
    remaining: string[],
    opts?: { done?: boolean; nextAction?: string },
  ): ModelStreamEvent[] {
    const input: Record<string, unknown> = { done: opts?.done ?? false, remaining };
    if (opts?.nextAction !== undefined) input.next_action = opts.nextAction;
    return [
      { type: "tool_call", toolCall: { id: `v${Math.random()}`, name: "ceiling_verdict", input } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  // Registry: Mock (non-read-only, as today) + Reader (read-only) + Planner
  // (TodoWrite-LIKE: readOnly per the real TodoWrite, checkpoint-eligible).
  const readerTool = makeTool({
    metadata: { ...baseMetadata, name: "Reader", readOnly: true, sideEffectScope: "none" },
  });
  const plannerTool = makeTool({
    metadata: { ...baseMetadata, name: "Planner", readOnly: true, sideEffectScope: "none" },
  });
  const registry = makeRegistry({ Mock: makeTool(), Reader: readerTool, Planner: plannerTool });

  it.each([["Write", 2], ["Read", 0]] as const)("counts nested %s calls as productive only when they mutate", async (nestedName, expected) => {
    const repl = makeTool({
      metadata: { ...baseMetadata, name: "REPL", readOnly: true, sideEffectScope: "none" },
      handler: async () => ({ ok: true, presentation: { repl: { code: "", calls: [{ callId: "r.1", toolName: nestedName, status: "success", durationMs: 1, input: { fields: {} } }] } } } as unknown as ToolResult),
    });
    const modelPort = new MockModelPort([toolTurnStep("c1", "REPL"), toolTurnStep("c2", "REPL"), verdictStep(["a"]), completionStep()]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry: makeRegistry({ Write: makeTool(), Read: readerTool, REPL: repl }), ceiling: { adaptive: true } });
    const events = await collect(loop.runTurn("go"));
    expect(events.find(event => event.type === "ceiling_grant")?.progress?.productiveToolCalls).toBe(expected);
  });

  const grantEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_grant" }> => e.type === "ceiling_grant");
  const refusedEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_refused" }> => e.type === "ceiling_refused");

  it("continuation is the SAME child: one adaptive grant, then the loop completes with a continuous history", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["a"]), // round 1: no progress gate yet
      completionStep(),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { adaptive: true } });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        // adaptiveGrantForRound(1, 2) = ceil(2*0.5) = 1
        granted: 1,
        totalGranted: 1,
        remaining: ["a"],
        mode: "adaptive",
        progress: { successfulToolCalls: 2, productiveToolCalls: 2 },
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });
    // One continuous history: 1 user message + 3 (assistant, tool) pairs for
    // the two tool turns, and the final tool-free turn's assistant message.
    const messages = loop.history.toMessages();
    expect(messages).toHaveLength(1 + 2 * 2 + 1);
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("ceiling_verdict");
  });

  it("reads are not progress: a read-only round's readable verdict refuses as stalled", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1", "Reader"),
      toolTurnStep("c2", "Reader"),
      verdictStep(["a"]), // round 1 grants (no progress gate) — reads included
      toolTurnStep("c3", "Reader"), // consumes the grant: successful, not productive
      verdictStep(["a"]), // round 2: readable verdict, but productiveToolCalls === 0
      // No further step: nothing may run after the stalled refusal.
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { adaptive: true } });

    const events = await collect(loop.runTurn("go"));

    // Round 1 granted with honest counters: successes yes, productive none.
    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1, // adaptiveGrantForRound(1, 2) = ceil(2 * 0.5)
        totalGranted: 1,
        remaining: ["a"],
        mode: "adaptive",
        progress: { successfulToolCalls: 2, productiveToolCalls: 0 },
      },
    ]);
    // Round 2: the cheap gate passes (successful calls exist — a done:true
    // report must stay reachable), the verdict IS readable, and the refusal
    // names the actual cause: no productive work in the round.
    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "stalled", turn: 3, round: 2 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    // 3 real turns + 2 decision calls; nothing after the stalled verdict.
    expect(modelPort.requests).toHaveLength(5);
  });

  it("a round-1 read-only verdict with an empty remaining list is verdict_rejected, not stalled", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1", "Reader"),
      toolTurnStep("c2", "Reader"),
      verdictStep([]), // not done, nothing remaining: a bad verdict, not a stall
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { adaptive: true } });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "verdict_rejected", turn: 2, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
  });

  it("a stalled round with a productive MIX still refuses stalled only when nothing productive happened; productive progress without shortening grants", async () => {
    // Round 2 with productive work and an UNSHORTENED remaining list: the
    // adaptive gate must grant (the old ladder's strict-shortening would not).
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["a", "b", "c"]), // round 1 grants
      // ONE model step = ONE granted turn emitting both calls: a read AND a
      // productive write (successful 2, productive 1 for the round).
      multiToolTurnStep([
        ["c3", "Reader"],
        ["c4", "Mock"],
      ]),
      verdictStep(["a", "b", "c"]), // SAME length as round 1 — adaptive grants
      completionStep(),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { adaptive: true } });

    const events = await collect(loop.runTurn("go"));

    const grants = grantEvents(events);
    expect(grants.map((g) => g.round)).toEqual([1, 2]);
    expect(grants[1]).toMatchObject({
      mode: "adaptive",
      progress: { successfulToolCalls: 2, productiveToolCalls: 1 },
    });
    expect(refusedEvents(events)).toHaveLength(0);
    // turns: 2 base + 1 granted (both calls in one turn) + 1 completion.
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 4 });
  });

  it("TodoWrite counts as productive: a shrinking plan list earns round 2", async () => {
    // Planner mirrors the real TodoWrite (readOnly, output {count}): the
    // checkpoint signal — a shrinking count — is the productive progress.
    let todoCount = 3;
    // Registered under the REAL name: the loop's checkpoint signal is
    // structural (toolName === "TodoWrite" + numeric ok-result count), so the
    // fake must look exactly like tools/todo-write.ts on the wire.
    const shrinkingTodoWrite = makeTool({
      metadata: { ...baseMetadata, name: "TodoWrite", readOnly: true, sideEffectScope: "none" },
      handler: async () => {
        todoCount -= 1;
        return { ok: true, output: { count: todoCount } };
      },
    });
    const plannerRegistry = makeRegistry({ Mock: makeTool(), TodoWrite: shrinkingTodoWrite });
    const modelPort = new MockModelPort([
      toolTurnStep("p1", "TodoWrite"), // count 3 -> 2: baseline set, no increment
      verdictStep(["a"]), // round 1 grants (adaptiveGrantForRound(1, 1) = 1)
      toolTurnStep("p2", "TodoWrite"), // count 2 -> 1: SHRANK — checkpoint progress
      verdictStep(["a"]), // round 2: productive via the checkpoint
      completionStep(),
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 1,
      registry: plannerRegistry,
      ceiling: { adaptive: true, maxGrantedTurns: 2 },
    });

    const events = await collect(loop.runTurn("go"));

    const grants = grantEvents(events);
    expect(grants.map((g) => g.round)).toEqual([1, 2]);
    expect(grants[1]).toMatchObject({
      mode: "adaptive",
      progress: { successfulToolCalls: 1, productiveToolCalls: 1 },
    });
    // Grant sums stay under the configured total budget (maxGrantedTurns = 2).
    const total = grants.at(-1)!.totalGranted;
    expect(total).toBeLessThanOrEqual(2);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });
  });

  it("No-Extension finish: adaptive grants flow until maxGrantedTurns is spent, then exactly one refusal", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("t1"),
      toolTurnStep("t2"),
      toolTurnStep("t3"),
      toolTurnStep("t4"),
      verdictStep(["a", "b"]), // round 1: ceil(8*0.5)=4, clamped to budget 1
      toolTurnStep("t5"), // consumes the single granted turn
      // No further step: round 2 must refuse before ever calling the model.
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 4,
      registry,
      ceiling: { adaptive: true, maxGrantedTurns: 1 },
    });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1,
        totalGranted: 1,
        remaining: ["a", "b"],
        mode: "adaptive",
        progress: { successfulToolCalls: 4, productiveToolCalls: 4 },
      },
    ]);
    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "grant_budget_exhausted", turn: 5, round: 2 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 5 });
    expect(events.at(-2)).toEqual(refusedEvents(events)[0]);
    expect(modelPort.requests).toHaveLength(6);
  });

  it("hard limit: maxTurnsCeiling === maxTurns leaves room 0 — the FIRST trip refuses before any verdict call", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      // No 3rd step: the ceiling trip must refuse cheaply.
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 2,
      registry,
      ceiling: { adaptive: true, maxTurnsCeiling: 2 },
    });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "grant_budget_exhausted", turn: 2, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
    expect(modelPort.requests).toHaveLength(2); // the two real turns, no verdict
    expect(grantEvents(events)).toHaveLength(0);
  });

  it("decision error: a garbage verdict step refuses unreadable and fails closed", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"), // wrong tool name inside the decision slot — not a verdict
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { adaptive: true } });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "unreadable_verdict", turn: 2, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
    expect(grantEvents(events)).toHaveLength(0);
  });

  it("off by default: the same script without the flag uses the ladder grant and mode ladder", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      verdictStep(["a"]),
      completionStep(),
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1, // grantForRound(1, 2) = floor(2/2) = 1 — the ladder's math
        totalGranted: 1,
        remaining: ["a"],
        mode: "ladder",
        progress: { successfulToolCalls: 2, productiveToolCalls: 2 }, // both Mock
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });
  });

  it("unlimited root: adaptive mode emits no ceiling events", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      toolTurnStep("c3"), // no configured turn budget
      completionStep(),
    ]);
    const loop = makeLoop({
      modelPort,
      registry,
      ceiling: { adaptive: true, supervisedRoot: () => true },
    });

    const events = await collect(loop.runTurn("go"));

    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 4 });
    expect(grantEvents(events)).toHaveLength(0);
    expect(refusedEvents(events)).toHaveLength(0);
    expect(modelPort.requests).toHaveLength(4);
  });

  // -------------------------------------------------------------------------
  // follow-up: the dispatch allowlist. Agent and Workflow are
  // readOnly (the flag is load-bearing for permissions and stays as-is), but
  // a SUCCESSFUL dispatch is an orchestrator's work — without the allowlist a
  // dispatch-only session counted 0 productive calls every round and was
  // refused as "stalled" from round 2 on.

  /** Mirrors tools/agent.ts's real declaration: readOnly, concurrentSafe. */
  const agentDispatchTool = makeTool({
    metadata: { ...baseMetadata, name: "Agent", readOnly: true, concurrentSafe: true, sideEffectScope: "process" },
    handler: async () => ({ ok: true, output: { report: "child done" } }),
  });

  /** A dispatch tool whose child FAILS — ok:false, an error outcome, not success. */
  const failingAgentDispatchTool = makeTool({
    metadata: { ...baseMetadata, name: "Agent", readOnly: true, concurrentSafe: true, sideEffectScope: "process" },
    handler: async () => ({ ok: false, error: "child crashed" }),
  });

  it("4055: an orchestrator that only dispatches Agents earns round 2 — a successful dispatch is productive progress", async () => {
    const dispatchRegistry = makeRegistry({ Agent: agentDispatchTool });
    const modelPort = new MockModelPort([
      toolTurnStep("d1", "Agent"), // turn 1: dispatch only
      toolTurnStep("d2", "Agent"), // turn 2: dispatch only
      verdictStep(["a", "b"]), // round 1: no progress gate yet
      toolTurnStep("d3", "Agent"), // consumes the grant: STILL dispatch-only
      verdictStep(["a", "b"]), // round 2: SAME remaining, but productive via the allowlist
      completionStep(),
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 2,
      registry: dispatchRegistry,
      ceiling: { adaptive: true },
    });

    const events = await collect(loop.runTurn("go"));

    // Round 1: successful 2, productive 2 — the allowlist counts dispatches.
    expect(grantEvents(events)[0]).toMatchObject({
      round: 1,
      mode: "adaptive",
      progress: { successfulToolCalls: 2, productiveToolCalls: 2 },
    });
    // Round 2 granted despite the UNSHORTENED remaining list (adaptive gates
    // on progress) and despite both tools being readOnly (allowlist) — the
    // pre-fix behaviour here was a "stalled" refusal.
    const grants = grantEvents(events);
    expect(grants.map((g) => g.round)).toEqual([1, 2]);
    expect(grants[1]).toMatchObject({
      mode: "adaptive",
      progress: { successfulToolCalls: 1, productiveToolCalls: 1 },
    });
    expect(refusedEvents(events)).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 4 });
  });

  it("4055: a FAILED Agent dispatch does not count — a failed-dispatch round refuses as stalled", async () => {
    const dispatchRegistry = makeRegistry({ Agent: failingAgentDispatchTool });
    const modelPort = new MockModelPort([
      toolTurnStep("f1", "Agent"), // fails: ok:false -> outcome status "error"
      toolTurnStep("f2", "Agent"), // fails again (2 turns to reach the cap)
      verdictStep(["a"]), // round 1 grants (no progress gate; success count is 0)
      toolTurnStep("f3", "Agent"), // consumes the grant: still failing
      verdictStep(["a"]), // round 2: zero productive -> stalled
      // No further step: nothing may run after the stalled refusal.
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 2,
      registry: dispatchRegistry,
      ceiling: { adaptive: true },
    });

    const events = await collect(loop.runTurn("go"));

    // Round 1 granted with HONEST counters: no success, no productivity.
    expect(grantEvents(events)).toEqual([
      {
        type: "ceiling_grant",
        round: 1,
        granted: 1, // adaptiveGrantForRound(1, 2) = ceil(2 * 0.5)
        totalGranted: 1,
        remaining: ["a"],
        mode: "adaptive",
        progress: { successfulToolCalls: 0, productiveToolCalls: 0 },
      },
    ]);
    // Round 2: the cheap any-success gate refuses first — a failed dispatch
    // established nothing, allowlist or not.
    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "no_successful_tool_calls", turn: 3, round: 2 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
    // 3 real turns + 1 decision call (round 2 refused cheaply, no verdict).
    expect(modelPort.requests).toHaveLength(4);
  });

  it("4055: dispatches do not lift the caps — maxTurnsCeiling and maxGrantedTurns still clamp dispatch-only rounds", async () => {
    const dispatchRegistry = makeRegistry({ Agent: agentDispatchTool });
    // maxTurnsCeiling === maxTurns: ZERO headroom, so the very first trip
    // must refuse BEFORE any verdict call even though every round was full
    // of successful dispatches.
    const modelPort = new MockModelPort([
      toolTurnStep("d1", "Agent"),
      toolTurnStep("d2", "Agent"),
      // No 3rd step: the ceiling trip must refuse cheaply.
    ]);
    const loop = makeLoop({
      modelPort,
      maxTurns: 2,
      registry: dispatchRegistry,
      ceiling: { adaptive: true, maxTurnsCeiling: 2 },
    });

    const events = await collect(loop.runTurn("go"));

    expect(refusedEvents(events)).toEqual([
      { type: "ceiling_refused", reason: "grant_budget_exhausted", turn: 2, round: 1 },
    ]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
    expect(modelPort.requests).toHaveLength(2); // the two real turns, no verdict call
    expect(grantEvents(events)).toHaveLength(0);
  });
});

describe("AgentLoop.runTurn — supervised and unattended turn budgets", () => {
  /** One successful `Mock` tool-call turn — the loop's normal per-turn step. */
  function toolTurnStep(id: string): ModelStreamEvent[] {
    return [
      { type: "tool_call", toolCall: { id, name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** A tool-free completion turn — ends the loop with reason "completed". */
  function completionStep(): ModelStreamEvent[] {
    return [
      { type: "text_delta", id: "t", text: "done" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
  }

  /** One clean `ceiling_verdict` call — the ONLY way a grant can be produced. */
  function verdictStep(remaining: string[]): ModelStreamEvent[] {
    return [
      {
        type: "tool_call",
        toolCall: { id: `v${Math.random()}`, name: "ceiling_verdict", input: { done: false, remaining } },
      },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  const registry = makeRegistry({ Mock: makeTool() });

  const grantEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: "ceiling_grant" }> => e.type === "ceiling_grant");
  const decisionCalls = (port: MockModelPort) =>
    port.requests.filter((r) => r.tools.length === 1 && r.tools[0]!.name === "ceiling_verdict");

  it.each([true, false])("a supervised root bypasses the configured limit with ladder enabled=%s", async (enabled) => {
    const modelPort = new MockModelPort([toolTurnStep("c1"), toolTurnStep("c2"), toolTurnStep("c3"), completionStep()]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { enabled, supervisedRoot: () => true } });
    const events = await collect(loop.runTurn("go"));
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 4 });
    expect(grantEvents(events)).toHaveLength(0);
    expect(decisionCalls(modelPort)).toHaveLength(0);
  });

  it("an unattended root applies a configured budget and ladder", async () => {
    const modelPort = new MockModelPort([toolTurnStep("c1"), toolTurnStep("c2"), verdictStep(["finish"]), completionStep()]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry, ceiling: { supervisedRoot: () => false } });
    const events = await collect(loop.runTurn("go"));
    expect(decisionCalls(modelPort)).toHaveLength(1);
    expect(grantEvents(events)).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });
  });

  it("rechecks supervision when it changes during the run", async () => {
    let supervised = true;
    const flip = makeTool({ handler: async () => { supervised = false; return { ok: true, output: "ok" }; } });
    const port = new MockModelPort([
      toolTurnStep("c1"), toolTurnStep("c2"),
      [{ type: "tool_call", toolCall: { id: "flip", name: "Flip", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      verdictStep(["finish"]), completionStep(),
    ]);
    const loop = makeLoop({ modelPort: port, maxTurns: 2, registry: makeRegistry({ Mock: makeTool(), Flip: flip }), ceiling: { supervisedRoot: () => supervised } });
    const events = await collect(loop.runTurn("go"));
    expect(decisionCalls(port)).toHaveLength(1);
    expect(grantEvents(events)).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 4 });
  });

  it("no predicate at all (plain child-style config): ladder applies, unchanged", async () => {
    const modelPort = new MockModelPort([
      toolTurnStep("c1"),
      toolTurnStep("c2"),
      toolTurnStep("c3"), // consumed as the (refused) decision call — a normal tool_call is not a verdict
    ]);
    const loop = makeLoop({ modelPort, maxTurns: 2, registry });

    const events = await collect(loop.runTurn("go"));

    expect(grantEvents(events)).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 2 });
  });

  it("deadlineAt still ends a supervised loop — supervision removes the turn ceiling, not the wall clock", async () => {
    class ClockAdvancingPort implements ModelPort {
      calls = 0;
      constructor(
        private readonly afterCalls: number,
        private readonly advanceTo: number,
      ) {}
      streamText(): AsyncIterable<ModelStreamEvent> {
        this.calls += 1;
        if (this.calls === this.afterCalls) {
          vi.setSystemTime(this.advanceTo);
        }
        return (async function* () {
          yield { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } } as ModelStreamEvent;
          yield { type: "finish", finishReason: "tool_calls", usage: {} } as ModelStreamEvent;
        })();
      }
    }
    const BASE = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    try {
      const modelPort = new ClockAdvancingPort(3, BASE + 60_000);
      const loop = makeLoop({
        modelPort,
        maxTurns: 10,
        registry,
        deadlineAt: BASE + 30_000,
        ceiling: { supervisedRoot: () => true },
      });

      const events = await collect(loop.runTurn("go"));

      expect(events.at(-1)).toEqual({ type: "loop_end", reason: "max_turns", turns: 3 });
      expect(modelPort.calls).toBe(3);
      expect(grantEvents(events)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AgentLoop.runTurn — cancellation", () => {
  it("cancels mid-stream and preserves already-emitted events", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "partial" },
        { type: "text_delta", id: "t1", text: "-more" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });
    const controller = new AbortController();

    const events: AgentEvent[] = [];
    for await (const event of loop.runTurn("hi", { signal: controller.signal })) {
      events.push(event);
      if (event.type === "text_delta") {
        controller.abort();
      }
    }

    // The first text_delta was delivered before the abort took effect.
    expect(types(events)).toContain("text_delta");
    const loopEnd = events.at(-1);
    expect(loopEnd).toMatchObject({ type: "loop_end", reason: "cancelled" });
    // No completion event slipped through.
    expect(events.some((e) => e.type === "loop_end" && e.reason === "completed")).toBe(false);
  });

  it("cancels mid-tool-execution and emits the cancelled outcome then loop_end", async () => {
    const controller = new AbortController();
    const tool = makeTool({
      handler: (_input, ctx: ToolContext) =>
        new Promise<ToolResult>((_, reject) => {
          // Simulate the turn being aborted while the handler is in flight.
          controller.abort("user-cancel");
          if (ctx.abortSignal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          ctx.abortSignal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    });
    const modelPort = new MockModelPort([
      [
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: tool }) });

    const events = await collect(loop.runTurn("act", { signal: controller.signal }));

    const toolResult = events.find((e) => e.type === "tool_result");
    expect(toolResult).toMatchObject({ outcome: { status: "cancelled" } });
    const loopEnd = events.at(-1);
    expect(loopEnd).toMatchObject({ type: "loop_end", reason: "cancelled" });
  });

  it("ends cancelled without any model call when the signal is pre-aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const modelPort = new MockModelPort([[{ type: "start" }]]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi", { signal: controller.signal }));
    expect(events).toEqual([{ type: "loop_end", reason: "cancelled", turns: 0 }]);
    expect(modelPort.step).toBe(0);
  });
});

describe("AgentLoop.runTurn — stream errors", () => {
  it("ends with error on an in-stream error event", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "error", error: new Error("boom") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("error");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("ends with error when the stream iterator throws (non-abort)", async () => {
    const throwingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "start" } as ModelStreamEvent;
          throw new Error("network dead");
        })(),
    };
    const loop = makeLoop({ modelPort: throwingPort });

    const events = await collect(loop.runTurn("hi"));
    // The throw path must surface the real provider failure as a visible
    // {type:"error"} event before loop_end (DoD-c), never swallowed.
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toMatchObject({ type: "error", error: { message: "network dead" } });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("attaches a redacted `safe` descriptor to the terminal error while keeping the raw error in-process (W7b-FIX #2 / DoD-c)", async () => {
    const poisoned = new APICallError({
      message: "HTTP 500 Authorization: Bearer sk-test",
      url: "https://api.example.com/v1",
      requestBodyValues: { apiKey: "sk-test" },
      statusCode: 500,
      responseHeaders: { authorization: "Bearer sk-test" },
      cause: new Error("cause sk-test"),
      isRetryable: false,
      data: undefined,
    });
    const throwingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "start" } as ModelStreamEvent;
          throw poisoned;
        })(),
    };
    const loop = makeLoop({ modelPort: throwingPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = events.find((e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error");
    expect(errorEvent).toBeDefined();
    // The whitelist-derived descriptor carries no secret; every trust boundary
    // renders from it, never from `error`.
    expect(errorEvent?.safe).toEqual({ code: "server", message: "server error", statusCode: 500 });
    expect(JSON.stringify(errorEvent?.safe)).not.toContain("sk-test");
    // Host-local diagnosability (DoD-c): the RAW error still rides the
    // in-process event so session.ts's process log keeps the original text.
    expect((errorEvent?.error as Error).message).toContain("sk-test");
  });

  it("ends cancelled (not error) when the consumer aborts synchronously upon receiving the yielded error event from a stream throw", async () => {
    const controller = new AbortController();
    const throwingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "start" } as ModelStreamEvent;
          throw new Error("network dead");
        })(),
    };
    const loop = makeLoop({ modelPort: throwingPort });

    const events: AgentEvent[] = [];
    for await (const event of loop.runTurn("hi", { signal: controller.signal })) {
      events.push(event);
      if (event.type === "error") {
        controller.abort();
      }
    }

    expect(types(events)).toContain("error");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "cancelled" });
    expect(events.some((e) => e.type === "loop_end" && e.reason === "error")).toBe(false);
  });

  it("does not forgive an in-stream error when the only finish is a synthetic finishReason:\"error\" (finish-gate hole)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "error", error: new Error("boom") },
        { type: "finish", finishReason: "error", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("error");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("forgives an in-stream error when finish still arrives (finish-gate)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "error", error: new Error("transient artifact") },
        { type: "text_delta", id: "t1", text: "hello" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("error");
    expect(events.some((e) => e.type === "loop_end" && e.reason === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });

    const messages = loop.history.toMessages();
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant).toEqual({ role: "assistant", content: [{ type: "text", text: "hello" }] });
  });

  it("forgives an in-stream error and continues into tool dispatch when finish arrives", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "error", error: new Error("transient artifact") },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("act"));
    expect(events.some((e) => e.type === "tool_result")).toBe(true);
    expect(events.some((e) => e.type === "loop_end" && e.reason === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("forgives a trailing in-stream error that arrives after finish", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "hello" },
        { type: "finish", finishReason: "stop", usage: {} },
        { type: "error", error: new Error("trailing artifact") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("error");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("resets both the error and finish flags on stream_retry so a stuck sawFinish from a forgiven pre-retry attempt cannot forgive the final attempt's real error", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t0", text: "pre-retry" },
        { type: "finish", finishReason: "stop", usage: {} },
        { type: "error", error: new Error("pre-retry trailing error") },
        {
          type: "stream_retry",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 0,
          reason: "stream stalled: no events for 90000ms",
        },
        { type: "error", error: new Error("final attempt error") },
        { type: "finish", finishReason: "error", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("stream_retry");
    expect(events.filter((e) => e.type === "loop_end")).toHaveLength(1);
    // If stream_retry failed to reset sawFinish, the pre-retry attempt's real
    // "stop" finish would still be set, and the final attempt's error would be
    // wrongly forgiven as "completed" instead of failing the turn.
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });
});

describe("AgentLoop.runTurn — stream_retry resets step accumulators (design slice-2.3-cut.md, tail 4)", () => {
  it("keeps only the final attempt's text and tool calls after a mid-step stream_retry", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "partial-before-retry" },
        { type: "tool_call", toolCall: { id: "stale", name: "Mock", input: { value: "stale" } } },
        {
          type: "stream_retry",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 0,
          reason: "stream stalled: no events for 90000ms",
        },
        { type: "text_delta", id: "t2", text: "final" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    expect(types(events)).toContain("stream_retry");
    // The stale pre-retry tool call must never reach dispatch.
    expect(events.some((e) => e.type === "tool_execution_start")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });

    const messages = loop.history.toMessages();
    const assistant = messages.find((m) => m.role === "assistant");
    // Only the final attempt's text; no duplication and no stale tool_call part.
    expect(assistant).toEqual({ role: "assistant", content: [{ type: "text", text: "final" }] });
  });
});

describe("AgentLoop.runTurn — discardable partial output", () => {
  it("asks the port to replay partial steps only when configured, and drops the discarded text", async () => {
    const script = [
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "partial" },
        { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, discardedOutput: true, reason: "Stream interrupted" },
        { type: "text_delta", id: "t2", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ] as ModelStreamEvent[][];
    const on = new MockModelPort(script);
    const loopOn = makeLoop({ modelPort: on, discardPartialOutputOnRetry: true });
    const events = await collect(loopOn.runTurn("hi"));
    expect(on.requests[0]?.discardablePartialOutput).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    expect(loopOn.history.toMessages().find((m) => m.role === "assistant")).toEqual({ role: "assistant", content: [{ type: "text", text: "done" }] });

    const off = new MockModelPort(script);
    await collect(makeLoop({ modelPort: off }).runTurn("hi"));
    expect(off.requests[0]?.discardablePartialOutput).toBeUndefined();
  });

  it("does not stamp replayStopped on a terminal error after text in discard mode", async () => {
    const script = [[
      { type: "start" },
      { type: "text_delta", id: "t1", text: "partial" },
      { type: "error", error: new Error("boom") },
    ]] as ModelStreamEvent[][];
    const findErrorEvent = (events: AgentEvent[]) => events.find((e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error");
    const on = await collect(makeLoop({ modelPort: new MockModelPort(script), discardPartialOutputOnRetry: true }).runTurn("hi"));
    expect(findErrorEvent(on)?.retry?.replayStopped).toBeUndefined();
    const off = await collect(makeLoop({ modelPort: new MockModelPort(script) }).runTurn("hi"));
    expect(findErrorEvent(off)?.retry?.replayStopped).toBe("output_started");
  });
});

describe("AgentLoop.runTurn — terminal retry metadata (W7b)", () => {
  function findErrorEvent(events: AgentEvent[]): Extract<AgentEvent, { type: "error" }> | undefined {
    return events.find((e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error");
  }

  it("carries attemptsMade:0 and no maxAttempts on a same-attempt terminal error (no stream_retry this turn)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "error", error: Object.assign(new Error("invalid api key"), { statusCode: 401 }) },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 0,
      retryable: false,
      hadModelOutput: false,
      code: "auth",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("counts attemptsMade across every stream_retry seen this turn and reports it on the terminal error", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 0, reason: "reset" },
        { type: "stream_retry", attempt: 2, maxAttempts: 3, delayMs: 0, reason: "reset" },
        { type: "stream_retry", attempt: 3, maxAttempts: 3, delayMs: 0, reason: "reset" },
        { type: "error", error: new Error("Cannot connect to API: Connect Timeout Error") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("reports hadModelOutput:true when text already streamed before the (unforgiven) terminal error", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "partial" },
        { type: "error", error: new Error("mid-stream boom") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 0,
      retryable: false,
      hadModelOutput: true,
      replayStopped: "output_started",
      code: "unknown",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("reports the output boundary after reasoning retries and does not dispatch failed tools", async () => {
    const modelPort = new MockModelPort([[{ type: "reasoning_delta", id: "r", text: "discard" },
      { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, reason: "network" },
      { type: "tool_call", toolCall: { id: "call", name: "Mock", input: {} } },
      { type: "error", error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }]]);
    const events = await collect(makeLoop({ modelPort }).runTurn("hi"));
    expect(findErrorEvent(events)?.retry).toMatchObject({ attemptsMade: 1, replayStopped: "output_started", hadModelOutput: true });
    expect(events.some(e => e.type === "tool_execution_start")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("quota-coherence: retried on every attempt but offers no button — 3 stream_retry, terminal retry {attemptsMade:3, retryable:false, code:quota} (W7b-FIX #2)", async () => {
    // Proves "we auto-retried but do NOT offer the manual button" is a coherent
    // terminal state: a before-content quota-429 auto-retries (429 is retryable)
    // yet a manual Try-again can never succeed.
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 0, reason: "quota" },
        { type: "stream_retry", attempt: 2, maxAttempts: 3, delayMs: 0, reason: "quota" },
        { type: "stream_retry", attempt: 3, maxAttempts: 3, delayMs: 0, reason: "quota" },
        {
          type: "error",
          error: Object.assign(new Error("Insufficient quota for this account (code 1308)"), { statusCode: 429 }),
        },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(events.filter((e) => e.type === "stream_retry")).toHaveLength(3);
    expect(errorEvent?.retry).toEqual({
      attemptsMade: 3,
      maxAttempts: 3,
      retryable: false,
      hadModelOutput: false,
      code: "quota",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("plain-connect-coherence: a thrown plain connect-Error offers the button — 0 stream_retry, terminal retry {attemptsMade:0, retryable:true, code:connect_timeout} (W7b-FIX #2)", async () => {
    // Complement: no auto-retry happened (the shapeless Error gives the port
    // nothing to act on), yet the class is transient so the manual button is
    // offered — no maxAttempts key because the turn never retried.
    const throwingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "start" } as ModelStreamEvent;
          throw new Error("Cannot connect to API: Connect Timeout Error");
        })(),
    };
    const loop = makeLoop({ modelPort: throwingPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(events.some((e) => e.type === "stream_retry")).toBe(false);
    expect(errorEvent?.retry).toEqual({
      attemptsMade: 0,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("preserves hadModelOutput:true across a stall stream_retry that fired after model output (W7b-FIX #3)", async () => {
    // The STALL retry path (model-port.ts) deliberately permits a stream_retry
    // AFTER model output has already reached the consumer. Once output was
    // delivered this turn, hadModelOutput must STAY true across the retry — a
    // reset would make the terminal metadata claim no output was delivered and
    // W8 would offer Try-again on a step whose re-send risks double-dispatch
    // (invariant #1).
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "partial answer" },
        {
          type: "stream_retry",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 0,
          reason: "stream stalled: no events for 90000ms",
        },
        { type: "error", error: new Error("boom after stall") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 1,
      maxAttempts: 3,
      retryable: false,
      hadModelOutput: true,
      code: "unknown",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("keeps hadModelOutput:false when no output preceded the failure even after stream_retry (connect class stays green)", async () => {
    // Complement to the fix: with no model output before the failure, the flag
    // must remain false so a genuinely no-output connect failure still offers
    // Try-again (retryable && !hadModelOutput).
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        {
          type: "stream_retry",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 0,
          reason: "stream stalled: no events for 90000ms",
        },
        { type: "error", error: new Error("Cannot connect to API: Connect Timeout Error") },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 1,
      maxAttempts: 3,
      retryable: true,
      hadModelOutput: false,
      code: "connect_timeout",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });

  it("enriches the catch-throw error path (stream iterator threw) the same way as an in-stream error event", async () => {
    const throwingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "start" } as ModelStreamEvent;
          throw Object.assign(new Error("server blew up"), { statusCode: 503 });
        })(),
    };
    const loop = makeLoop({ modelPort: throwingPort });

    const events = await collect(loop.runTurn("hi"));
    const errorEvent = findErrorEvent(events);

    expect(errorEvent?.retry).toEqual({
      attemptsMade: 0,
      retryable: true,
      hadModelOutput: false,
      code: "server",
    });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
  });
});

describe("AgentLoop.compactNow — manual compaction (design slice-2.3-cut.md, tail 3)", () => {
  function seedFourItemHistory(loop: AgentLoop): void {
    loop.history.append({ role: "user", content: "u1" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a1" }] });
    loop.history.append({ role: "user", content: "u2" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a2" }] });
  }

  it("emits manual compaction_start/end and replaces history with [compact_summary, tail]", async () => {
    const modelPort = new MockModelPort([], [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const loop = makeLoop({ modelPort, context: { keepRecentMessages: 0 } });
    seedFourItemHistory(loop);

    const events = await collect(loop.compactNow());
    expect(types(events)).toEqual(["compaction_start", "compaction_end", "context_usage"]);
    expect(events[0]).toEqual({ type: "compaction_start", trigger: "manual" });
    expect(events[1]).toMatchObject({ type: "compaction_end", ok: true });
    // GitHub #36: the event a transcript row expands carries the evidence —
    // the summary that replaced the prefix (the installed item's own text), the
    // item id, and the instruction the summarizing model was given.
    const end = events[1] as Extract<(typeof events)[number], { type: "compaction_end" }>;
    const summaryItem = loop.history.items[0]!;
    expect(end.summaryItemId).toBe(summaryItem.id);
    expect(end.summary).toBe(summaryItem.message.content);
    expect(end.summary).toContain("Summary of the earlier conversation.");
    expect(end.prompt).toBe(COMPACTION_INSTRUCTION);

    const messages = loop.history.toMessages();
    expect(messages).toHaveLength(3); // [compact_summary, u2, a2]
    expect(messages[0]).toMatchObject({
      role: "user",
      content: expect.stringContaining("Summary of the earlier conversation."),
    });
    expect(messages[1]).toEqual({ role: "user", content: "u2" });
    expect(messages[2]).toEqual({ role: "assistant", content: [{ type: "text", text: "a2" }] });
  });

  it("reports the post-swap context_usage on success — no following model step would refresh the meter", async () => {
    const modelPort = new MockModelPort([], [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const loop = makeLoop({ modelPort, context: { keepRecentMessages: 0 } });
    // A prefix far heavier than the summary that replaces it, so the reported
    // drop is a real one and not an artifact of a two-character seed.
    loop.history.append({ role: "user", content: "filler ".repeat(2000) });
    loop.history.append({
      role: "assistant",
      content: [{ type: "text", text: "filler ".repeat(2000) }],
    });
    loop.history.append({ role: "user", content: "u2" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a2" }] });

    const events = await collect(loop.compactNow());
    expect(types(events)).toEqual(["compaction_start", "compaction_end", "context_usage"]);

    // Both are present by the assertion above; `!` keeps the reads below plain.
    const end = events.find(
      (e): e is Extract<AgentEvent, { type: "compaction_end" }> => e.type === "compaction_end",
    )!;
    const usage = events.find(
      (e): e is Extract<AgentEvent, { type: "context_usage" }> => e.type === "context_usage",
    )!;
    expect(end.ok).toBe(true);
    // The reading is the POST-swap one: identical to compaction_end's own
    // postTokens and strictly below the number the meter had been showing.
    expect(usage.estimatedTokens).toBe(end.postTokens);
    expect(usage.estimatedTokens).toBeLessThan(end.preTokens!);
    // runCompaction dropped the now-stale provider baseline before returning,
    // so the reading is the local estimate, not a provider count.
    expect(usage.source).toBe("estimate");
    expect(usage.budgetTokens).toBeGreaterThan(0);
  });

  it("a failed manual compaction does not feed the breaker and the next call still reaches the model", async () => {
    const modelPort = new MockModelPort([
      [{ type: "finish", finishReason: "stop", usage: {} }], // empty summary -> 1st attempt fails
      [
        { type: "text_delta", id: "s", text: "Summary." },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({
      modelPort,
      context: { keepRecentMessages: 0, maxConsecutiveCompactionFailures: 1 },
    });
    seedFourItemHistory(loop);

    const firstRun = await collect(loop.compactNow());
    expect(firstRun.at(-1)).toMatchObject({ type: "compaction_end", ok: false });
    expect(modelPort.step).toBe(1);

    // A manual failure never increments the breaker counter (runCompaction
    // feeds the breaker on the auto trigger only): the user's failed /compact
    // must not disable the session's auto-compaction — maxConsecutive-
    // CompactionFailures: 1 means a single counted failure would trip it.
    expect(loop.contextInfo().breakerTripped).toBe(false);

    const secondRun = await collect(loop.compactNow());
    expect(secondRun.find((e) => e.type === "compaction_end")).toMatchObject({
      type: "compaction_end",
      ok: true,
    });
    expect(modelPort.step).toBe(2);
  });

  it("emits compaction_end{ok:false} without touching the model on an empty prefix", async () => {
    const modelPort = new MockModelPort([]);
    const loop = makeLoop({ modelPort });
    loop.history.append({ role: "user", content: "just one message" });

    const events = await collect(loop.compactNow());
    // No swap happened, so the last reported reading still holds: a failed
    // cycle reports no context_usage.
    expect(types(events)).toEqual(["compaction_start", "compaction_end"]);
    expect(events[0]).toEqual({ type: "compaction_start", trigger: "manual" });
    expect(events[1]).toMatchObject({
      type: "compaction_end",
      ok: false,
      // UI audit v0.0.49 §C3: the no-op is flagged as such and its reason is a
      // plain sentence — the desktop row and the CLI line both print it as-is.
      skipped: true,
      error: "Nothing to compact yet — the conversation is too short",
    });
    expect(modelPort.step).toBe(0);
  });

  it("leaves the history untouched when the signal is already aborted", async () => {
    const modelPort = new MockModelPort([], [
      { type: "text_delta", id: "s", text: "Summary" },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const loop = makeLoop({ modelPort, context: { keepRecentMessages: 0 } });
    seedFourItemHistory(loop);
    const before = loop.history.toMessages();

    const controller = new AbortController();
    controller.abort();
    const events = await collect(loop.compactNow({ signal: controller.signal }));
    // An aborted cycle left the history untouched, so it reports no
    // context_usage either.
    expect(types(events)).toEqual(["compaction_start", "compaction_end"]);
    expect(events.at(-1)).toMatchObject({ type: "compaction_end", ok: false });
    expect(loop.history.toMessages()).toEqual(before);
  });
});

describe("AgentLoop.runTurn — auto compaction under pressure (single-steer sessions)", () => {
  // Tight window: the compact threshold lands at 1748 tokens, so a few heavy
  // steps push the single-steer history over it mid-turn.
  const tightWindow = {
    keepRecentMessages: 4,
    contextWindowTokens: 2_000,
    outputReserveTokens: 100,
    compactBufferTokens: 100,
  };

  const heavyToolStep = (n: number): ModelStreamEvent[] => [
    { type: "start" },
    { type: "text_delta", id: `t${n}`, text: "x".repeat(1_200) },
    { type: "tool_call", toolCall: { id: `c${n}`, name: "Mock", input: { value: "x" } } },
    { type: "finish", finishReason: "tool_calls", usage: {} },
  ];

  const failingSummary: ModelStreamEvent[] = [
    { type: "start" },
    { type: "error", error: new Error("provider down") },
  ];

  const completionStep: ModelStreamEvent[] = [
    { type: "start" },
    { type: "text_delta", id: "done", text: "done" },
    { type: "finish", finishReason: "stop", usage: {} },
  ];

  const summarizerCallsOf = (port: MockModelPort): ModelRequest[] =>
    port.requests.filter(
      (r) => r.messages.at(-1)?.role === "user" && r.messages.at(-1)?.content === COMPACTION_INSTRUCTION,
    );

  const compactionEnds = (events: AgentEvent[]): Extract<AgentEvent, { type: "compaction_end" }>[] =>
    events.filter((e): e is Extract<AgentEvent, { type: "compaction_end" }> => e.type === "compaction_end");

  // GitHub #127: a long tool chain pinned between the microcompact (18k) and
  // compaction (27.6k) thresholds by the provider count.
  const stalledLoop = (modelPort: MockModelPort, context: Partial<ContextBudgetConfig> = {}) => {
    const loop = makeLoop({ modelPort, context: { contextWindowTokens: 30_000, outputReserveTokens: 0, compactBufferTokens: 0, ...context } });
    loop.history.append({ role: "user", content: "original prompt" });
    for (let i = 0; i < 500; i++) {
      loop.history.append({ role: "assistant", content: [{ type: "tool_call", toolCallId: `old${i}`, toolName: "Mock", input: { value: "x" } }] });
      loop.history.append({ role: "tool", content: [{ type: "tool_result", toolCallId: `old${i}`, toolName: "Mock", text: "r".repeat(100), status: "success" }] });
    }
    // Provider usage can exceed the local estimate, as in the original issue.
    (loop as unknown as { context: ContextManager }).context.noteUsage({ inputTokens: 24_000 });
    return loop;
  };

  it("escalates a stalled microcompact to compaction within N steps instead of another clearing pass", async () => {
    const modelPort = new MockModelPort([
      heavyToolStep(1),
      heavyToolStep(2),
      [
        { type: "start" },
        { type: "text_delta", id: "s", text: "CONDENSED" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
      completionStep,
    ]);
    // No savings floor: every pass that may clear does, so the escalating
    // pass must hold back on its own.
    const loop = stalledLoop(modelPort, { microcompactMinSavingsTokens: 0 });
    const events = await collect(loop.runTurn("continue"));
    const starts = events.flatMap((event, index) => event.type === "compaction_start" ? [{ event, index }] : []);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.event).toEqual({ type: "compaction_start", trigger: "auto", pressure: "microcompact_stall" });
    // Two model steps ran before it (the third pass escalated), and the step
    // that escalated did not clear anything first.
    const before = events.slice(0, starts[0]!.index);
    expect(before.filter((event) => event.type === "finish")).toHaveLength(2);
    expect(before.at(-1)?.type).not.toBe("microcompact");
    expect(before.filter((event) => event.type === "microcompact").length).toBeGreaterThan(0);
    expect(events.slice(starts[0]!.index).some((event) => event.type === "microcompact")).toBe(false);
    expect(compactionEnds(events)).toEqual([expect.objectContaining({ ok: true })]);
    expect(loop.history.items[0]!.kind).toBe("compact_summary");
    // The summarizer saw the cleared stubs folded, not the stub text hundreds of times.
    const summarizer = JSON.stringify(summarizerCallsOf(modelPort)[0]!.messages);
    expect(summarizer).not.toContain(MICROCOMPACT_CLEARED_TEXT);
    expect(summarizer).toMatch(/\d+ earlier tool results were already cleared from context/);
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("does not trip the breaker or stop the turn when the escalated compaction fails", async () => {
    const modelPort = new MockModelPort([heavyToolStep(1), heavyToolStep(2), failingSummary, completionStep]);
    const loop = stalledLoop(modelPort, { maxConsecutiveCompactionFailures: 1 });
    const events = await collect(loop.runTurn("continue"));
    expect(events.filter((event) => event.type === "compaction_start")).toEqual([{ type: "compaction_start", trigger: "auto", pressure: "microcompact_stall" }]);
    expect(compactionEnds(events)).toEqual([expect.objectContaining({ ok: false })]);
    expect(loop.contextInfo().breakerTripped).toBe(false);
    expect(events.find((event) => event.type === "error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("does not repeatedly compact small histories pressured by request overhead", async () => {
    const modelPort = new MockModelPort([heavyToolStep(1), heavyToolStep(2), heavyToolStep(3), heavyToolStep(4), heavyToolStep(5), completionStep]);
    const loop = makeLoop({ modelPort, systemPrompt: "s".repeat(110_000), context: { contextWindowTokens: 32_000, outputReserveTokens: 0, compactBufferTokens: 0 } });
    const events = await collect(loop.runTurn("hi"));
    expect(summarizerCallsOf(modelPort).length).toBeLessThanOrEqual(1);
    expect(compactionEnds(events)).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("does not emit a skipped compaction for one prompt under overhead pressure", async () => {
    const modelPort = new MockModelPort([completionStep]);
    const loop = makeLoop({ modelPort, systemPrompt: "s".repeat(110_000), context: { contextWindowTokens: 32_000, outputReserveTokens: 0, compactBufferTokens: 0 } });
    const events = await collect(loop.runTurn("hi"));
    expect(events.filter((e) => e.type === "compaction_start" || e.type === "compaction_end")).toHaveLength(0);
  });

  it("compacts a single-steer history once and then reaches the model instead of skipping every turn", async () => {
    const modelPort = new MockModelPort([
      heavyToolStep(1),
      heavyToolStep(2),
      heavyToolStep(3),
      heavyToolStep(4),
      heavyToolStep(5),
      heavyToolStep(6),
      [
        { type: "start" },
        { type: "text_delta", id: "s", text: "CONDENSED" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
      completionStep,
    ]);
    const loop = makeLoop({ modelPort, context: tightWindow });

    const events = await collect(loop.runTurn("please act"));

    // Exactly one auto compaction, and it succeeded: the old rule returned a
    // skipped ok:false here every turn while the context kept growing.
    const ends = compactionEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ ok: true });
    expect(loop.history.items[0]!.kind).toBe("compact_summary");
    // The summarizer was called exactly once, on the prefix: the original
    // brief first, the compaction instruction last. The verbatim tail starts
    // at an assistant item, so no tool_call is split from its result.
    const summarizerCalls = summarizerCallsOf(modelPort);
    expect(summarizerCalls).toHaveLength(1);
    expect(summarizerCalls[0]!.messages[0]).toMatchObject({ role: "user", content: "please act" });
    expect(loop.history.items[1]!.message.role).toBe("user");
    expect(loop.history.items[2]!.message.role).toBe("assistant");
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
    // The turn itself still reached the model and completed normally.
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("stops the turn with an error once auto-compaction has failed three times in a row", async () => {
    const modelPort = new MockModelPort([
      heavyToolStep(1),
      heavyToolStep(2),
      heavyToolStep(3),
      heavyToolStep(4),
      heavyToolStep(5),
      failingSummary, // compaction failure 1 (breaker 1/3)
      heavyToolStep(6),
      failingSummary, // compaction failure 2 (breaker 2/3)
      heavyToolStep(7),
      failingSummary, // compaction failure 3 -> breaker trips, turn stops
      completionStep, // never reached: no 4th model step, no 4th compaction
    ]);
    const loop = makeLoop({ modelPort, context: tightWindow });

    const events = await collect(loop.runTurn("please act"));

    const ends = compactionEnds(events);
    expect(ends).toHaveLength(3);
    expect(ends.every((e) => e.ok === false)).toBe(true);
    expect(events.filter((e) => e.type === "compaction_start")).toHaveLength(3);
    // The failure surfaces with a fixed safe message before loop_end; the raw
    // provider error stays in-process.
    const errorIndex = events.findIndex((e) => e.type === "error");
    const errorEvent = events[errorIndex] as Extract<AgentEvent, { type: "error" }> | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.safe).toMatchObject({ code: "unknown" });
    expect(errorEvent!.safe?.message).toMatch(/auto-compaction failed 3 times in a row/i);
    expect(errorIndex).toBeGreaterThan(events.map((e) => e.type).lastIndexOf("compaction_end"));
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
    expect(modelPort.step).toBe(10);
  });

  it("a second prompt after the breaker tripped stops again instead of growing the context", async () => {
    const modelPort = new MockModelPort([
      heavyToolStep(1),
      heavyToolStep(2),
      heavyToolStep(3),
      heavyToolStep(4),
      heavyToolStep(5),
      failingSummary, // compaction failure 1 (breaker 1/3)
      heavyToolStep(6),
      failingSummary, // compaction failure 2 (breaker 2/3)
      heavyToolStep(7),
      failingSummary, // compaction failure 3 -> breaker trips, first turn stops
      completionStep, // never reached
    ]);
    const loop = makeLoop({ modelPort, context: tightWindow });

    const first = await collect(loop.runTurn("please act"));
    expect(first.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
    expect(modelPort.step).toBe(10);

    // The breaker disables shouldAutoCompact() for the rest of the session,
    // so the trip-turn guard can never fire again: the next prompt must stop
    // BEFORE the model call instead of silently growing the history until the
    // provider rejects an overflowed request.
    const second = await collect(loop.runTurn("keep going anyway"));
    const error = second.find((e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error");
    expect(error).toBeDefined();
    expect(error!.safe?.message).toMatch(/auto-compaction failed 3 times in a row/i);
    expect(second.some((e) => e.type === "compaction_start")).toBe(false);
    expect(second.some((e) => e.type === "text_delta")).toBe(false);
    expect(second.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
    // No model step was consumed on the second prompt.
    expect(modelPort.step).toBe(10);
  });
});

describe("AgentLoop.runTurn — system prompt", () => {
  it("passes the system prompt out-of-band on every step and keeps it out of history", async () => {
    const completedStep: ModelStreamEvent[] = [
      { type: "text_delta", id: "t", text: "hi" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const modelPort = new MockModelPort([completedStep, completedStep]);
    const loop = makeLoop({ modelPort, systemPrompt: "you are a helper" });

    await collect(loop.runTurn("first"));
    await collect(loop.runTurn("second"));

    // Every model request carries the system prompt as ModelRequest.system.
    expect(modelPort.requests).toHaveLength(2);
    for (const request of modelPort.requests) {
      expect(request.system).toBe("you are a helper");
      expect(request.messages.every((m) => ["user", "assistant", "tool"].includes(m.role))).toBe(
        true,
      );
    }

    // History stays pure user/assistant/tool: (user, assistant) * 2.
    const messages = loop.history.toMessages();
    expect(messages[0]).toEqual({ role: "user", content: "first" });
    expect(messages).toHaveLength(4);
  });

  it("adds ephemeral system context to one run without changing user history or later runs", async () => {
    const completedStep: ModelStreamEvent[] = [
      { type: "start" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const modelPort = new MockModelPort([completedStep, completedStep]);
    const loop = makeLoop({ modelPort, systemPrompt: "base system" });

    await collect(loop.runTurn("first", { systemContext: "workspace changed" }));
    await collect(loop.runTurn("second"));

    expect(modelPort.requests[0]?.system).toBe("base system\n\nworkspace changed");
    expect(modelPort.requests[1]?.system).toBe("base system");
    expect(modelPort.requests[0]?.messages[0]).toEqual({ role: "user", content: "first" });
    expect(loop.history.toMessages().filter((message) => message.role === "user")).toEqual([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Plan-mode exit arc (design slice-4.3-cut.md §2.3/§5.2 item 1). The real
// ModePermissionEngine drives rulings so the mid-turn mode flip is observable
// through what the broker is asked to approve; a recording allow-broker stands
// in for the human, and the real exitPlanModeTool is registered alongside a
// non-readOnly "Write" mock.

function recordingAllowBroker(seen: PermissionRequest[]): PermissionBroker {
  return {
    requestPermission: async (request: PermissionRequest) => {
      seen.push(request);
      return { behavior: "allow" };
    },
  };
}

function toolResult(events: AgentEvent[], toolName: string) {
  for (const event of events) {
    if (event.type === "tool_result" && event.outcome.toolName === toolName) {
      return event.outcome;
    }
  }
  return undefined;
}

const writeMock = makeTool({
  metadata: { ...baseMetadata, name: "Write" },
  handler: async () => ({ ok: true, output: { written: true } }),
});

function makePlanLoop(overrides: {
  modelPort: MockModelPort;
  seen: PermissionRequest[];
  mode: PermissionMode;
  planExitMode?: "build" | "edit" | "auto";
  onModeChange?: (mode: PermissionMode) => void;
}): AgentLoop {
  return makeLoop({
    modelPort: overrides.modelPort,
    registry: makeRegistry({ ExitPlanMode: exitPlanModeTool, Write: writeMock }),
    permissionEngine: new ModePermissionEngine(),
    permissionBroker: recordingAllowBroker(overrides.seen),
    mode: overrides.mode,
    ...(overrides.planExitMode !== undefined ? { planExitMode: overrides.planExitMode } : {}),
    ...(overrides.onModeChange !== undefined ? { onModeChange: overrides.onModeChange } : {}),
  });
}

describe("AgentLoop.runTurn — plan-mode exit arc (design §2.3)", () => {
  it("refuses a forced plan exit while orchestrating and hides its declaration", async () => {
    const onModeChange = vi.fn();
    const seen: PermissionRequest[] = [];
    const declarations = [{ name: "ExitPlanMode", description: "exit", inputJsonSchema: {} }, { name: "Write", description: "write", inputJsonSchema: {} }];
    vi.mocked(toToolDeclarations).mockReturnValue(declarations);
    const steps: ModelStreamEvent[][] = [
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "plan" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ];
    const modelPort = new MockModelPort(steps);
    const loop = makeLoop({ modelPort, registry: makeRegistry({ ExitPlanMode: exitPlanModeTool, Write: writeMock }),
      permissionEngine: new ModePermissionEngine(), permissionBroker: recordingAllowBroker(seen),
      mode: "plan", orchestrate: true, planExitMode: "build", onModeChange });
    let events: AgentEvent[];
    try {
      events = await collect(loop.runTurn("plan"));
    } finally {
      vi.mocked(toToolDeclarations).mockReturnValue([]);
    }
    expect(modelPort.requests[0]!.tools?.map((tool) => tool.name)).toEqual(["Write"]);
    expect(toolResult(events, "ExitPlanMode")?.modelText).toContain('delegate planning to the planner role');
    expect(onModeChange).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
    steps.push(
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    );
    await collect(loop.runTurn("continue"));
    expect(seen[0]).toMatchObject({ toolName: "Write", mode: "plan", orchestrate: true });
  });

  it("uses live orchestration state after a mid-turn mode switch", async () => {
    let loop: AgentLoop;
    const seen: PermissionRequest[] = [];
    const declarations = [{ name: "ExitPlanMode", description: "exit", inputJsonSchema: {} }, { name: "Write", description: "write", inputJsonSchema: {} }];
    vi.mocked(toToolDeclarations).mockReturnValue(declarations);
    const switcher = makeTool({ metadata: { ...baseMetadata, name: "Switcher", readOnly: true }, handler: async () => {
      config.orchestrate = false;
      loop.setMode("yolo");
      return { ok: true, output: {} };
    } });
    const modelPort = new MockModelPort([
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "s1", name: "Switcher", input: { value: "x" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "x" } } }, { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "plan" } } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const config: AgentLoopConfig = { modelPort, registry: makeRegistry({ Switcher: switcher, Write: writeMock, ExitPlanMode: exitPlanModeTool }),
      hooks: makeHooks(), permissionEngine: { check: (request) => { seen.push(request); return new ModePermissionEngine().check(request); } },
      permissionBroker: denyBroker, mode: "plan", orchestrate: true, planExitMode: "build", ports: {} as CorePorts, cwd: "/work" };
    loop = new AgentLoop(config);
    try {
      const events = await collect(loop.runTurn("switch"));
      expect(modelPort.requests[0]!.tools?.map((tool) => tool.name)).toEqual(["Write"]);
      expect(modelPort.requests[1]!.tools?.map((tool) => tool.name)).toEqual(["ExitPlanMode", "Write"]);
      expect(seen.find((request) => request.toolName === "Write")).toMatchObject({ mode: "yolo" });
      expect(seen.find((request) => request.toolName === "Write")?.orchestrate).toBeUndefined();
      expect(toolResult(events, "Write")?.status).toBe("success");
      expect(toolResult(events, "ExitPlanMode")?.modelText).toContain("not in plan mode");
    } finally { vi.mocked(toToolDeclarations).mockReturnValue([]); }
  });

  it("an approved ExitPlanMode escalates a LATER same-turn Write into build (ask), not plan (deny)", async () => {
    const seen: PermissionRequest[] = [];
    const onModeChange = vi.fn();
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "do the thing" } } },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makePlanLoop({ modelPort, seen, mode: "plan", planExitMode: "build", onModeChange });

    const events = await collect(loop.runTurn("please plan"));

    // The plan approval succeeded and told the model it may proceed.
    const exit = toolResult(events, "ExitPlanMode");
    expect(exit?.status).toBe("success");
    expect(exit?.modelText).toContain("Plan approved");

    // The arc fired exactly once, advancing to build.
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("build");

    // The mid-turn proof: the Write's PermissionRequest was built in BUILD mode
    // (had the flip not happened it would have been a plan-deny before the broker).
    const writeRequest = seen.find((request) => request.toolName === "Write");
    expect(writeRequest?.mode).toBe("build");
    expect(toolResult(events, "Write")?.status).toBe("success");
  });

  it("advances config.mode so a subsequent turn's Write is build (ask), not plan (deny)", async () => {
    const seen: PermissionRequest[] = [];
    const onModeChange = vi.fn();
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "the plan" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makePlanLoop({ modelPort, seen, mode: "plan", planExitMode: "build", onModeChange });

    await collect(loop.runTurn("plan it"));
    const secondTurn = await collect(loop.runTurn("now write"));

    expect(onModeChange).toHaveBeenCalledTimes(1);
    const writeRequest = seen.find((request) => request.toolName === "Write");
    expect(writeRequest?.mode).toBe("build");
    expect(toolResult(secondTurn, "Write")?.status).toBe("success");
  });

  it("exitPlan is a null no-op when the turn is not in plan mode (zero mutations)", async () => {
    const seen: PermissionRequest[] = [];
    const onModeChange = vi.fn();
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "the plan" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makePlanLoop({ modelPort, seen, mode: "build", planExitMode: "build", onModeChange });

    const events = await collect(loop.runTurn("try to exit"));

    const exit = toolResult(events, "ExitPlanMode");
    expect(exit?.status).toBe("error");
    expect(exit?.modelText).toContain("not in plan mode (current mode: build)");
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("fails closed as 'unavailable' when planExitMode is unset (no control is built)", async () => {
    const seen: PermissionRequest[] = [];
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "the plan" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makePlanLoop({ modelPort, seen, mode: "plan" });

    const events = await collect(loop.runTurn("try to exit"));

    const exit = toolResult(events, "ExitPlanMode");
    expect(exit?.status).toBe("error");
    expect(exit?.modelText).toContain("unavailable");
  });

  it("still honours the per-turn options.mode override (snapshotted at entry)", async () => {
    const seen: PermissionRequest[] = [];
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makePlanLoop({ modelPort, seen, mode: "plan", planExitMode: "build" });

    // config.mode is plan, but the per-turn override says build: the Write must be
    // evaluated in build (ask -> broker), proving the snapshot uses options.mode.
    const events = await collect(loop.runTurn("write it", { mode: "build" }));

    const writeRequest = seen.find((request) => request.toolName === "Write");
    expect(writeRequest?.mode).toBe("build");
    expect(toolResult(events, "Write")?.status).toBe("success");
  });
});

// ---------------------------------------------------------------------------
// Auto-checkpoint arc (design slice-4.7-cut.md §2.4). The loop threads a
// promise-memoized TurnCheckpointControl into the DispatchContext when
// config.checkpoints is set; the first write-effect tool of the turn captures
// exactly once. `writeMock` (readOnly:false) trips checkpointRequired; a
// concurrentSafe process-scope "Agent" mock drives the parallel-batch race.

interface CapturerProbe {
  port: CheckpointCapturer;
  calls: TurnCheckpointRequest[];
}

function makeCapturer(result: CheckpointCaptureResult, opts?: { delayMs?: number }): CapturerProbe {
  const calls: TurnCheckpointRequest[] = [];
  return {
    calls,
    port: {
      capture: async (req: TurnCheckpointRequest) => {
        calls.push(req);
        if (opts?.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
        }
        return result;
      },
    },
  };
}

// Agent-shaped mock: readOnly:true + process-scope (trips checkpointRequired via
// the process branch) + concurrentSafe (two calls batch in parallel).
const agentLikeConcurrent = makeTool({
  metadata: {
    ...baseMetadata,
    name: "Agent",
    readOnly: true,
    sideEffectScope: "process",
    concurrentSafe: true,
  },
  handler: async () => ({ ok: true, output: { spawned: true } }),
});

const createdResult: CheckpointCaptureResult = {
  kind: "created",
  id: "cp-abcdef123456",
  label: "do the write",
};

function writeStep(...ids: string[]): ModelStreamEvent[] {
  return [
    ...ids.map(
      (id): ModelStreamEvent => ({
        type: "tool_call",
        toolCall: { id, name: "Write", input: { value: id } },
      }),
    ),
    { type: "finish", finishReason: "tool_calls", usage: {} },
  ];
}

const stopStep: ModelStreamEvent[] = [{ type: "finish", finishReason: "stop", usage: {} }];

describe("AgentLoop.runTurn — auto-checkpoint arc (design slice-4.7-cut.md §2.4)", () => {
  it("never invokes the capturer on a read-only turn (laziness — zero git, zero disk)", async () => {
    const cap = makeCapturer(createdResult);
    // The only tool is the default read-only-none Mock; no write effect all turn.
    const readOnlyMock = makeTool({
      metadata: { ...baseMetadata, name: "Reader", readOnly: true, sideEffectScope: "none" },
    });
    const modelPort = new MockModelPort([
      [
        { type: "tool_call", toolCall: { id: "r1", name: "Reader", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      stopStep,
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Reader: readOnlyMock }),
      checkpoints: cap.port,
    });

    const events = await collect(loop.runTurn("just read"));

    expect(cap.calls).toHaveLength(0);
    expect(events.some((e) => e.type.startsWith("checkpoint_"))).toBe(false);
  });

  it("captures exactly once for a turn with two sequential write tools", async () => {
    const cap = makeCapturer(createdResult);
    const modelPort = new MockModelPort([writeStep("w1", "w2"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      checkpoints: cap.port,
    });

    const events = await collect(loop.runTurn("do the write"));

    // One capture for the whole turn even though two writes trip the predicate.
    expect(cap.calls).toHaveLength(1);
    // And exactly one announcement event (the second write's ensure() returns null).
    expect(events.filter((e) => e.type === "checkpoint_created")).toHaveLength(1);
  });

  it("captures exactly once for a PARALLEL concurrentSafe batch (promise-memoization, A7/A3)", async () => {
    // delayMs keeps the capture in flight while BOTH parallel ensure() calls run:
    // a flag-set-after-await memoization would double-capture here; the
    // promise-memoized `pending ??= capture(...)` resolves both to one in-flight call.
    const cap = makeCapturer(createdResult, { delayMs: 15 });
    const modelPort = new MockModelPort([
      [
        { type: "tool_call", toolCall: { id: "a1", name: "Agent", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "a2", name: "Agent", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      stopStep,
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Agent: agentLikeConcurrent }),
      checkpoints: cap.port,
    });

    const events = await collect(loop.runTurn("spawn two agents"));

    expect(cap.calls).toHaveLength(1);
    expect(events.filter((e) => e.type === "checkpoint_created")).toHaveLength(1);
    // Both Agent calls still produced their outcomes.
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
  });

  it("emits checkpoint_created in-stream BEFORE the triggering tool's tool_result", async () => {
    const cap = makeCapturer(createdResult);
    const modelPort = new MockModelPort([writeStep("w1"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      checkpoints: cap.port,
    });

    const events = await collect(loop.runTurn("do the write"));

    const createdIdx = events.findIndex((e) => e.type === "checkpoint_created");
    const resultIdx = events.findIndex(
      (e) => e.type === "tool_result" && e.outcome.toolName === "Write",
    );
    expect(createdIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBeGreaterThan(createdIdx);
    const created = events[createdIdx];
    expect(created).toEqual({ type: "checkpoint_created", id: "cp-abcdef123456", label: "do the write" });
  });

  it("emits a single checkpoint_failed when the capturer reports failure", async () => {
    const cap = makeCapturer({ kind: "failed", reason: "git binary not found" });
    const modelPort = new MockModelPort([writeStep("w1", "w2"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      checkpoints: cap.port,
    });

    const events = await collect(loop.runTurn("do the write"));

    const failures = events.filter((e) => e.type === "checkpoint_failed");
    expect(failures).toEqual([{ type: "checkpoint_failed", reason: "git binary not found" }]);
    expect(cap.calls).toHaveLength(1);
  });

  it("snapshots pre-turn history: historySnapshot excludes the current turn's user message", async () => {
    const cap = makeCapturer(createdResult);
    const modelPort = new MockModelPort([writeStep("w1"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      checkpoints: cap.port,
    });
    // Two pre-existing items from an earlier turn.
    loop.history.append({ role: "user", content: "earlier" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "ack" }] });

    await collect(loop.runTurn("do the write"));

    expect(cap.calls).toHaveLength(1);
    // The snapshot is exactly the pre-append state (2 items), NOT 3.
    expect(cap.calls[0]?.historySnapshot).toHaveLength(2);
    expect(cap.calls[0]?.userInput).toBe("do the write");
  });

  it("samples the compaction boundary at TURN START, not at the lazy capture — the fix the rewind cutoff rests on (GitHub #36 review 4)", async () => {
    const cap = makeCapturer(createdResult);
    // The recorded sequence grows DURING the turn — exactly what an automatic
    // compaction of this turn does: it records an outcome after the turn-start
    // snapshot, before the first write-effect tool asks for a checkpoint. The
    // bump therefore happens where such a compaction would, INSIDE the turn and
    // strictly BEFORE `capture` is called; sampling at capture time would hand
    // the checkpoint a boundary that already covers that compaction, and a
    // rewind to it would keep a row it must discard.
    let recorded = 3;
    const order: string[] = [];
    const inner = new MockModelPort([writeStep("w1"), stopStep]);
    const bumpingPort: ModelPort = {
      streamText(request) {
        const stream = inner.streamText(request);
        return (async function* () {
          for await (const event of stream) {
            if (event.type === "tool_call" && event.toolCall.name === "Write") {
              recorded = 4;
              order.push("bump");
            }
            yield event;
          }
        })();
      },
    };
    const capturing: CapturerProbe["port"] = {
      capture: async (req) => {
        order.push("capture");
        return cap.port.capture(req);
      },
    };
    const loop = makeLoop({
      modelPort: bumpingPort,
      registry: makeRegistry({ Write: writeMock }),
      checkpoints: capturing,
      compactionBoundary: () => recorded,
      turnErrorBoundary: async () => ["earlier-error"],
    });
    loop.history.append({ role: "user", content: "earlier" });

    await collect(loop.runTurn("do the write"));

    // The bump really did happen before the capture (otherwise the assertion
    // below would be vacuous)...
    expect(order).toEqual(["bump", "capture"]);
    expect(recorded).toBe(4);
    // ...and the checkpoint still carries the value read at TURN START.
    expect(cap.calls).toHaveLength(1);
    expect(cap.calls[0]?.compactionSeq).toBe(3);
    expect(cap.calls[0]?.turnErrorIds).toEqual(["earlier-error"]);
  });

  it("hands the capturer the RAW userInput, not the hook-augmented prompt", async () => {
    const cap = makeCapturer(createdResult);
    const hooks = {
      register: () => {},
      runPreToolUse: async () => ({}),
      runUserPromptSubmit: async () => ({ additionalContext: "INJECTED-CONTEXT" }),
      runObservers: async () => {},
    } as unknown as HookRunner;
    const modelPort = new MockModelPort([writeStep("w1"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      hooks,
      checkpoints: cap.port,
    });

    await collect(loop.runTurn("raw prompt"));

    expect(cap.calls[0]?.userInput).toBe("raw prompt");
    // The augmented prompt (with <hook-context>) went to history, not the capturer.
    const userMessage = loop.history.toMessages().find((m) => m.role === "user");
    expect(userMessage?.content).toContain("INJECTED-CONTEXT");
  });

  it("byte-identical when checkpoints is unset: no checkpoint events on a write turn (L2)", async () => {
    const modelPort = new MockModelPort([writeStep("w1"), stopStep]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      // no checkpoints config
    });

    const events = await collect(loop.runTurn("do the write"));

    expect(events.some((e) => e.type.startsWith("checkpoint_"))).toBe(false);
    expect(toolResult(events, "Write")?.status).toBe("success");
  });
});

// ---------------------------------------------------------------------------
// Microcompact is pressure-gated in ContextManager. These loop-level cases
// retain the event path when a small window fills, while proving ordinary
// default-window turns do not emit a destructive clear notice.

describe("AgentLoop microcompact pressure gate", () => {
  const readOutput = "r".repeat(4_000);
  const toolCalls = Array.from({ length: 8 }, (_, i) => ({
    id: `read-${i}`,
    name: "Mock",
    input: { value: `${i}` },
  }));
  const steps = (): ModelStreamEvent[][] => [
    [
      { type: "start" },
      ...toolCalls.map((toolCall) => ({ type: "tool_call" as const, toolCall })),
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ],
    [
      { type: "start" },
      { type: "text_delta", id: "done", text: "done" },
      { type: "finish", finishReason: "stop", usage: {} },
    ],
  ];
  const readTool = (): AnyToolDefinition =>
    makeTool({
      handler: async () => ({ ok: true, output: { result: readOutput } }),
    });

  it("still emits microcompact mid-session when a low window is under pressure", async () => {
    const loop = makeLoop({
      modelPort: new MockModelPort(steps()),
      registry: makeRegistry({ Mock: readTool() }),
      context: { contextWindowTokens: 10_000, outputReserveTokens: 0 },
    });

    const events = await collect(loop.runTurn("read several files"));

    expect(events.find((event) => event.type === "microcompact")).toMatchObject({
      clearedToolResults: 3,
    });
  });

  it("does not emit microcompact for the same small history on the default window", async () => {
    const loop = makeLoop({
      modelPort: new MockModelPort(steps()),
      registry: makeRegistry({ Mock: readTool() }),
    });

    const events = await collect(loop.runTurn("read several files"));

    expect(events.some((event) => event.type === "microcompact")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// slice 6.4: contextInfo() introspection snapshot + setContextWindow re-budget.
// contextInfo is a pure read (no event, no history touch); setContextWindow
// re-resolves the window over the current budget so BOTH the context_usage
// denominator and the manager's compaction threshold follow the new window.

describe("AgentLoop.contextInfo / setContextWindow (slice 6.4)", () => {
  it("reads the full prompt and declarations live and discards only the model anchor", async () => {
    const declarations = [{ name: "tool", description: "help", inputJsonSchema: {} }];
    const declarationTokens = JSON.stringify({ name: "tool", description: "help", inputSchema: {} }).length;
    const modelPort = new MockModelPort([[{ type: "finish", finishReason: "stop", usage: { inputTokens: 5000 } }]]);
    const loop = makeLoop({ tokenizer: lengthTokenizer, systemPrompt: "prompt", modelPort });
    const config = (loop as unknown as { config: AgentLoopConfig }).config;
    vi.mocked(toToolDeclarations).mockImplementation(() => declarations);
    try {
      expect(loop.contextInfo().estimatedTokens).toBe(6 + declarationTokens);
      config.systemPrompt = "new prompt";
      expect(loop.contextInfo().estimatedTokens).toBe(10 + declarationTokens);
      declarations.length = 0;
      expect(loop.contextInfo().estimatedTokens).toBe(10);
      await collect(loop.runTurn("hello"));
      const anchored = loop.contextInfo();
      expect(anchored.source).toBe("provider");
      loop.setContextWindow(100_000);
      expect(loop.contextInfo().estimatedTokens).toBe(anchored.estimatedTokens);
      loop.invalidateProviderAnchor();
      expect(loop.contextInfo()).toMatchObject({ source: "estimate", estimatedTokens: loop.history.totalTokenEstimate() + 10 });
    } finally { vi.mocked(toToolDeclarations).mockImplementation(() => []); }
  });

  it("reports an estimate-source virgin snapshot with the default budget", () => {
    const loop = makeLoop({});
    const info = loop.contextInfo();
    expect(info.estimatedTokens).toBe(0);
    expect(info.source).toBe("estimate");
    expect(info.contextWindowTokens).toBe(200_000);
    expect(info.outputReserveTokens).toBe(24_000);
    expect(info.effectiveWindowTokens).toBe(176_000);
    expect(info.compactThresholdTokens).toBe(161_920);
    expect(info.breakerTripped).toBe(false);
  });

  it("switches source to 'provider' after a finish carrying provider usage", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t", text: "hi" },
        { type: "finish", finishReason: "stop", usage: { inputTokens: 5_000 } },
      ],
    ]);
    const loop = makeLoop({ modelPort });
    expect(loop.contextInfo().source).toBe("estimate");

    await collect(loop.runTurn("go"));

    const info = loop.contextInfo();
    expect(info.source).toBe("provider");
    expect(info.estimatedTokens).toBeGreaterThanOrEqual(5_000);
  });

  it("re-budgets so the SMALL window fires auto-compaction where the large window did not", async () => {
    const fallback: ModelStreamEvent[] = [
      { type: "start" },
      { type: "text_delta", id: "s", text: "condensed summary" },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const modelPort = new MockModelPort([], fallback);
    const loop = makeLoop({ modelPort, context: { keepRecentMessages: 2 } });
    // A fat history: above a tight window's threshold, far below the default's.
    for (let i = 0; i < 8; i += 1) {
      loop.history.append({ role: "user", content: "x".repeat(4_000) });
      loop.history.append({ role: "assistant", content: [{ type: "text", text: `a${i}` }] });
    }

    const estimate = loop.contextInfo().estimatedTokens;
    expect(estimate).toBeGreaterThan(2_760);
    expect(estimate).toBeLessThan(161_920);

    // Turn 1 on the DEFAULT (200k) window: no auto-compaction; denominator 176 000.
    const largeEvents = await collect(loop.runTurn("large window turn"));
    expect(largeEvents.some((e) => e.type === "compaction_start")).toBe(false);
    expect(largeEvents.find((e) => e.type === "context_usage")).toMatchObject({
      budgetTokens: 176_000,
    });

    // Re-budget to a tight window: ew=3_000, threshold=2_760. The manager's
    // compaction threshold follows the new window (not just the denominator).
    loop.setContextWindow(4_000);
    expect(loop.contextInfo().effectiveWindowTokens).toBe(3_000);
    expect(loop.contextInfo().compactThresholdTokens).toBe(2_760);

    // Turn 2 now trips auto-compaction, and context_usage carries the new budget.
    const smallEvents = await collect(loop.runTurn("small window turn"));
    expect(smallEvents.some((e) => e.type === "compaction_start")).toBe(true);
    expect(smallEvents.find((e) => e.type === "context_usage")).toMatchObject({
      budgetTokens: 3_000,
    });
  });
});

// ---------------------------------------------------------------------------
// slice P7.17 W1: contextBreakdown() — the ctx-meter hover popover's per-
// category token source. Pure read mirroring contextInfo's contract; every
// test below pins a lengthTokenizer so the subtraction/split arithmetic is
// exact rather than tied to HeuristicTokenizer's CJK-weighted heuristic.

describe("AgentLoop.contextBreakdown (design slice-P7.17-cut.md §2.1)", () => {
  it("collapses the whole systemPrompt into systemPromptTokens when systemPromptComponents is absent (backward-compat)", () => {
    const loop = makeLoop({ tokenizer: lengthTokenizer, systemPrompt: "0123456789" });
    // The local total includes both history and the full prompt.
    loop.history.append({ role: "user", content: "h".repeat(40) });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.skillsTokens).toBe(0);
    expect(breakdown.metaTokens).toBe(0);
    expect(breakdown.systemToolsTokens).toBe(0);
    expect(breakdown.mcpToolsTokens).toBe(0);
    expect(breakdown.messagesTokens).toBe(40);
    expect(breakdown.systemPromptTokens).toBe(10);
    expect(breakdown.totalEstimatedTokens).toBe(50);
    expect(breakdown.totalEstimatedTokens).toBe(loop.contextInfo().estimatedTokens);
  });

  it("treats an absent config.systemPrompt as an empty base (0 tokens, never throws)", () => {
    const loop = makeLoop({ tokenizer: lengthTokenizer });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.systemPromptTokens).toBe(0);
    expect(breakdown.totalEstimatedTokens).toBe(0);
  });

  it("an \"mcp\" component counts into metaTokens exactly like \"profiles\" (not skills, not base)", () => {
    const build = (kind: "profiles" | "mcp") => {
      const base = "x".repeat(20);
      const section = "q".repeat(9);
      const loop = makeLoop({
        tokenizer: lengthTokenizer,
        systemPrompt: base + section,
        systemPromptComponents: [{ kind, text: section }],
      });
      loop.history.append({ role: "user", content: "h".repeat(50) });
      return loop.contextBreakdown();
    };
    const asProfiles = build("profiles");
    const asMcp = build("mcp");
    expect(asMcp.metaTokens).toBe(asProfiles.metaTokens);
    expect(asMcp.skillsTokens).toBe(asProfiles.skillsTokens);
    expect(asMcp.systemPromptTokens).toBe(asProfiles.systemPromptTokens);
    expect(asMcp.metaTokens).toBeGreaterThan(0);
  });

  it("splits systemPromptComponents by kind (skills vs memory/workflows/profiles/repoMap => meta) and derives the base by subtraction", () => {
    const base = "x".repeat(20);
    const memory = "m".repeat(5);
    const skills = "s".repeat(7);
    const workflows = "w".repeat(4);
    const profiles = "p".repeat(3);
    const repoMap = "r".repeat(6);
    const loop = makeLoop({
      tokenizer: lengthTokenizer,
      systemPrompt: base + memory + skills + workflows + profiles + repoMap,
      systemPromptComponents: [
        { kind: "memory", text: memory },
        { kind: "skills", text: skills },
        { kind: "workflows", text: workflows },
        { kind: "profiles", text: profiles },
        { kind: "repoMap", text: repoMap },
      ],
    });
    // The full local total is 50 history tokens plus 45 prompt tokens.
    loop.history.append({ role: "user", content: "h".repeat(50) });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.skillsTokens).toBe(7);
    expect(breakdown.metaTokens).toBe(18);
    expect(breakdown.systemPromptTokens).toBe(20);
    expect(breakdown.messagesTokens).toBe(50);
    expect(breakdown.totalEstimatedTokens).toBe(95);
    expect(breakdown.totalEstimatedTokens).toBe(
      breakdown.messagesTokens +
        breakdown.systemToolsTokens +
        breakdown.mcpToolsTokens +
        breakdown.skillsTokens +
        breakdown.systemPromptTokens +
        breakdown.metaTokens,
    );
    expect(breakdown.totalEstimatedTokens).toBe(loop.contextInfo().estimatedTokens);
  });

  it("clamps the base to 0 rather than going negative when component texts outweigh the full systemPrompt (concatenation drift)", () => {
    const loop = makeLoop({
      tokenizer: lengthTokenizer,
      systemPrompt: "short",
      systemPromptComponents: [{ kind: "memory", text: "this text is way longer than the full prompt" }],
    });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.systemPromptTokens).toBe(0);
    expect(breakdown.totalEstimatedTokens).toBeGreaterThanOrEqual(0);
  });

  it("messagesTokens mirrors history.totalTokenEstimate() exactly", () => {
    const loop = makeLoop({ tokenizer: lengthTokenizer });
    loop.history.append({ role: "user", content: "hello there" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "hi" }] });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.messagesTokens).toBe(loop.history.totalTokenEstimate());
    expect(breakdown.messagesTokens).toBeGreaterThan(0);
  });

  it("splits tool declarations into systemToolsTokens vs mcpToolsTokens by the mcp__ name prefix", async () => {
    const decl1 = { name: "Read", description: "reads a file", inputJsonSchema: {} };
    const decl2 = { name: "mcp__srv__tool", description: "bridged tool", inputJsonSchema: {} };
    const expectedSystem = JSON.stringify({
      name: decl1.name,
      description: decl1.description,
      inputSchema: decl1.inputJsonSchema,
    }).length; // 61
    const expectedMcp = JSON.stringify({
      name: decl2.name,
      description: decl2.description,
      inputSchema: decl2.inputJsonSchema,
    }).length; // 71

    // Anchor the turn's provider usage to EXACTLY the raw total (messages "go"
    // = 2, systemTools = 61, mcpTools = 71 => 134) so the anchor-scale factor
    // is 1 and the split's raw numbers survive untouched — isolates the
    // mcp__-prefix split from the anchor-rescale this fix introduces. The
    // scripted finish carries no text_delta, so the assistant reply is empty
    // (0 tokens under lengthTokenizer) and the provider number anchors exactly.
    const modelPort = new MockModelPort([
      [{ type: "finish", finishReason: "stop", usage: { inputTokens: 134 } }],
    ]);
    const loop = makeLoop({ tokenizer: lengthTokenizer, modelPort });
    await collect(loop.runTurn("go"));

    vi.mocked(toToolDeclarations).mockReturnValueOnce([decl1, decl2]);
    const breakdown = loop.contextBreakdown();
    expect(breakdown.systemToolsTokens).toBe(expectedSystem);
    expect(breakdown.mcpToolsTokens).toBe(expectedMcp);
    expect(breakdown.messagesTokens).toBe(2);
    expect(breakdown.totalEstimatedTokens).toBe(loop.contextInfo().estimatedTokens);
  });

  it("reads the tool registry live on every call — a late-connected MCP tool shows up without loop reconstruction", () => {
    const loop = makeLoop({ tokenizer: lengthTokenizer });
    // A nonzero history anchor is needed so a nonzero mcpToolsTokens raw share
    // actually survives the anchor-scale rather than being multiplied by an
    // anchor=0 factor (P7.17/F12 W1-FIX P2) — the anchor itself doesn't depend
    // on the registry, only on this appended message.
    loop.history.append({ role: "user", content: "keeps the anchor nonzero" });
    vi.mocked(toToolDeclarations).mockReturnValueOnce([]);
    expect(loop.contextBreakdown().mcpToolsTokens).toBe(0);
    vi.mocked(toToolDeclarations).mockReturnValueOnce([
      { name: "mcp__srv__tool", description: "d", inputJsonSchema: {} },
    ]);
    expect(loop.contextBreakdown().mcpToolsTokens).toBeGreaterThan(0);
  });

  it("is a pure read: never appends to history and is safe to call repeatedly / mid-turn", () => {
    const loop = makeLoop({ tokenizer: lengthTokenizer, systemPrompt: "prompt text" });
    const before = loop.history.items.length;
    const first: ContextBreakdown = loop.contextBreakdown();
    const second: ContextBreakdown = loop.contextBreakdown();
    expect(loop.history.items.length).toBe(before);
    expect(second).toEqual(first);
  });
});

// ---------------------------------------------------------------------------
// P7.17/F12 W1-FIX P2: codex found that contextBreakdown() independently
// tokenized each category and summed the raw estimates as the total — but
// tokenization is NOT additive (count(a)+count(b)+count(c) != count(a+b+c)),
// so the categories could sum to more than the measured whole, desyncing the
// popover from the ctx-ring's total. The fix anchors totalEstimatedTokens to
// contextInfo().estimatedTokens and proportionally rescales the six raw
// per-category estimates to sum to that anchor exactly. lengthTokenizer
// (near-additive: character counts just add) never exposed this, so every
// test below pins subAdditiveTokenizer, whose flat per-call overhead makes
// summing independently-tokenized parts strictly overshoot tokenizing their
// concatenation once.

describe("AgentLoop.contextBreakdown proportional anchor invariant (P7.17/F12 W1-FIX P2)", () => {
  it("keeps the six categories summing exactly to totalEstimatedTokens under a sub-additive tokenizer", () => {
    const loop = makeLoop({
      tokenizer: subAdditiveTokenizer,
      systemPrompt: "alpha beta gamma delta",
      systemPromptComponents: [
        { kind: "skills", text: "alpha beta" },
        { kind: "memory", text: "gamma" },
        { kind: "workflows", text: "delta" },
      ],
    });
    loop.history.append({ role: "user", content: "one two three" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "four five" }] });
    const breakdown = loop.contextBreakdown();
    const partsSum =
      breakdown.messagesTokens +
      breakdown.systemToolsTokens +
      breakdown.mcpToolsTokens +
      breakdown.skillsTokens +
      breakdown.systemPromptTokens +
      breakdown.metaTokens;
    expect(partsSum).toBe(breakdown.totalEstimatedTokens);
  });

  it("anchors totalEstimatedTokens to contextInfo().estimatedTokens exactly, not to an independent raw category sum", () => {
    const loop = makeLoop({
      tokenizer: subAdditiveTokenizer,
      systemPrompt: "alpha beta gamma",
      systemPromptComponents: [{ kind: "skills", text: "alpha beta" }],
    });
    loop.history.append({ role: "user", content: "hello world" });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.totalEstimatedTokens).toBe(loop.contextInfo().estimatedTokens);
  });

  it("keeps every category within [0, total] even under sub-additive tokenization", () => {
    const loop = makeLoop({
      tokenizer: subAdditiveTokenizer,
      systemPrompt: "alpha beta gamma delta",
      systemPromptComponents: [
        { kind: "skills", text: "alpha beta" },
        { kind: "memory", text: "gamma" },
        { kind: "workflows", text: "delta" },
      ],
    });
    loop.history.append({ role: "user", content: "one two three four five" });
    const breakdown = loop.contextBreakdown();
    for (const value of [
      breakdown.messagesTokens,
      breakdown.systemToolsTokens,
      breakdown.mcpToolsTokens,
      breakdown.skillsTokens,
      breakdown.systemPromptTokens,
      breakdown.metaTokens,
    ]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(breakdown.totalEstimatedTokens);
    }
  });

  it("with provider usage recorded, totalEstimatedTokens tracks the PROVIDER number, not the tiny raw local category sum", async () => {
    const modelPort = new MockModelPort([
      [{ type: "finish", finishReason: "stop", usage: { inputTokens: 50_000 } }],
    ]);
    const loop = makeLoop({
      tokenizer: subAdditiveTokenizer,
      modelPort,
      systemPrompt: "alpha beta gamma",
    });
    await collect(loop.runTurn("go"));
    const breakdown = loop.contextBreakdown();
    const info = loop.contextInfo();
    expect(info.source).toBe("provider");
    expect(breakdown.totalEstimatedTokens).toBe(info.estimatedTokens);
    // The raw local sum here (messages + systemPrompt, all tiny word counts
    // under subAdditiveTokenizer) is nowhere near 10k; only the provider
    // anchor explains a total this large.
    expect(breakdown.totalEstimatedTokens).toBeGreaterThan(10_000);
  });

  it("guards rawTotal===0 (empty systemPrompt, no components, no history, no tools) without dividing by zero — every category 0", () => {
    // lengthTokenizer here deliberately, not subAdditiveTokenizer: the
    // sub-additive counter's flat "+1" per-call floor makes even "" count as
    // 1 token, which would never let rawTotal reach exactly 0. This test
    // isolates the div-by-0 guard itself, not the sub-additive-rounding
    // invariant covered by the tests above.
    const loop = makeLoop({ tokenizer: lengthTokenizer });
    const breakdown = loop.contextBreakdown();
    expect(breakdown.messagesTokens).toBe(0);
    expect(breakdown.systemToolsTokens).toBe(0);
    expect(breakdown.mcpToolsTokens).toBe(0);
    expect(breakdown.skillsTokens).toBe(0);
    expect(breakdown.systemPromptTokens).toBe(0);
    expect(breakdown.metaTokens).toBe(0);
    expect(breakdown.totalEstimatedTokens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// slice 6.6: the generic eventTap observer seam. runTurn/compactNow delegate to
// private *Inner generators; when config.eventTap is set the public wrappers
// invoke it exactly once per event immediately before yielding. Absent eventTap
// is the byte-identical delegation path — EVERY describe above runs with no
// eventTap and is the live lock proving the default path is unchanged.

describe("AgentLoop eventTap seam (slice 6.6)", () => {
  it("taps every yielded event in the exact consumer order", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "working" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t2", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const tapped: AgentEvent[] = [];
    const loop = makeLoop({ modelPort, eventTap: (event) => tapped.push(event) });

    const consumed = await collect(loop.runTurn("please act"));

    // Same objects, same order: the tap sees exactly what the consumer sees.
    expect(tapped).toEqual(consumed);
    expect(tapped.length).toBeGreaterThan(0);
    expect(tapped.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("a throwing tap leaves the event stream and turn outcome identical to a no-tap run", async () => {
    const steps = (): ModelStreamEvent[][] => [
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ];

    const plain = makeLoop({ modelPort: new MockModelPort(steps()) });
    const baseline = await collect(plain.runTurn("act"));

    const observed = makeLoop({
      modelPort: new MockModelPort(steps()),
      eventTap: () => {
        throw new Error("observer boom");
      },
    });
    const withTap = await collect(observed.runTurn("act"));

    // The event-type sequence and the terminal outcome are identical: the
    // observer's exception is swallowed and never perturbs the turn.
    expect(types(withTap)).toEqual(types(baseline));
    expect(withTap.at(-1)).toEqual(baseline.at(-1));
    // The persisted conversation is byte-identical too — the observer changed nothing.
    expect(observed.history.toMessages()).toEqual(plain.history.toMessages());
  });

  it("routes compactNow (manual /compact) events through the tap", async () => {
    const modelPort = new MockModelPort([], [
      { type: "text_delta", id: "s", text: "Summary of the earlier conversation." },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const tapped: AgentEvent[] = [];
    const loop = makeLoop({
      modelPort,
      context: { keepRecentMessages: 0 },
      eventTap: (event) => tapped.push(event),
    });
    loop.history.append({ role: "user", content: "u1" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a1" }] });
    loop.history.append({ role: "user", content: "u2" });
    loop.history.append({ role: "assistant", content: [{ type: "text", text: "a2" }] });

    const consumed = await collect(loop.compactNow());

    expect(tapped).toEqual(consumed);
    expect(types(tapped)).toEqual(["compaction_start", "compaction_end", "context_usage"]);
  });

  it("stops tapping once the consumer breaks out of the for-await (generator return)", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "working" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t2", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const tapped: AgentEvent[] = [];
    const loop = makeLoop({ modelPort, eventTap: (event) => tapped.push(event) });

    for await (const event of loop.runTurn("please act")) {
      // Break on the very first event; the public wrapper is suspended at
      // `yield event`, so its .return() unwinds the inner for-await and no
      // further event is ever tapped.
      if (event.type === "turn_start") {
        break;
      }
    }

    expect(tapped).toEqual([{ type: "turn_start", turn: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// AgentLoop.setMode (CUT-S3 §6a): the user-initiated mid-turn
// permission-mode change. Reuses MockModelPort/makeLoop/makeTool/makeRegistry/
// collect/toolResult/ModePermissionEngine and the recordingAllowBroker/
// writeMock/makePlanLoop conventions from the plan-exit arc above. Where a
// tool handler must call loop.setMode, the loop variable is declared before
// the tool/loop are built and assigned once construction completes, so the
// handler's closure reaches the live instance.

describe("AgentLoop.setMode — mid-turn permission-mode change", () => {
  it("ML1: mid-turn switch lands on the very next check", async () => {
    let loop: AgentLoop;
    const modes: PermissionMode[] = [];
    const engine: PermissionEngine = {
      check: (request) => {
        modes.push(request.mode);
        return { decision: "allow" };
      },
    };
    const switcherTool = makeTool({
      metadata: { ...baseMetadata, name: "Switcher" },
      handler: async () => {
        loop.setMode("yolo");
        return { ok: true, output: { switched: true } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "s1", name: "Switcher", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "w2", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w3", name: "Write", input: { value: "z" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Switcher: switcherTool, Write: writeMock }),
      permissionEngine: engine,
      mode: "build",
    });

    const firstTurn = await collect(loop.runTurn("switch mid-turn"));

    expect(modes).toEqual(["build", "yolo"]);
    expect(toolResult(firstTurn, "Switcher")?.status).toBe("success");
    expect(toolResult(firstTurn, "Write")?.status).toBe("success");
    expect(firstTurn.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });

    // Post-turn config.mode is "yolo": a follow-up scripted turn's first check
    // (no options.mode override) is recorded as "yolo".
    const secondTurn = await collect(loop.runTurn("confirm persisted mode"));
    expect(modes.at(-1)).toBe("yolo");
    expect(toolResult(secondTurn, "Write")?.status).toBe("success");
  });

  it("ML2: switching into plan makes the very next check a deny; the turn continues", async () => {
    let loop: AgentLoop;
    const seen: PermissionRequest[] = [];
    const switcherTool = makeTool({
      metadata: { ...baseMetadata, name: "Switcher" },
      handler: async () => {
        loop.setMode("plan");
        return { ok: true, output: { switched: true } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "s1", name: "Switcher", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "w2", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Switcher: switcherTool, Write: writeMock }),
      permissionEngine: new ModePermissionEngine(),
      permissionBroker: recordingAllowBroker(seen),
      mode: "build",
    });

    const events = await collect(loop.runTurn("switch to plan mid-turn"));

    const writeOutcome = toolResult(events, "Write");
    expect(writeOutcome?.status).toBe("denied");
    expect(writeOutcome?.modelText).toContain("plan");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("ML3: an already-open ask keeps its snapshotted mode, in both directions (DV-1)", async () => {
    let loop: AgentLoop;
    let brokerCalls = 0;
    const recordedModes: PermissionMode[] = [];
    const broker: PermissionBroker = {
      requestPermission: async (request) => {
        brokerCalls += 1;
        recordedModes.push(request.mode);
        if (brokerCalls === 1) {
          loop.setMode("yolo");
        }
        return { behavior: "allow" };
      },
    };
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "a" } } },
        { type: "tool_call", toolCall: { id: "w2", name: "Write", input: { value: "b" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      permissionEngine: new ModePermissionEngine(),
      permissionBroker: broker,
      mode: "build",
    });

    const events = await collect(loop.runTurn("open ask then switch"));

    // The second check auto-allowed under yolo, never escalated to the broker.
    expect(brokerCalls).toBe(1);
    expect(recordedModes).toEqual(["build"]);

    const outcomes = events
      .filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result")
      .map((event) => event.outcome);
    expect(outcomes.find((o) => o.toolCallId === "w1")?.status).toBe("success");
    expect(outcomes.find((o) => o.toolCallId === "w2")?.status).toBe("success");
  });

  it("ML4: setMode between turns mutates only config; the next turn's first check sees it", async () => {
    const modes: PermissionMode[] = [];
    const engine: PermissionEngine = {
      check: (request) => {
        modes.push(request.mode);
        return { decision: "allow" };
      },
    };
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "a" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Write: writeMock }),
      permissionEngine: engine,
      mode: "build",
    });

    loop.setMode("plan");
    const events = await collect(loop.runTurn("first check after between-turns switch"));

    expect(modes).toEqual(["plan"]);
    expect(toolResult(events, "Write")?.status).toBe("success");
  });

  it("ML5: setMode never fires onModeChange, mid-turn or between turns", async () => {
    let loop: AgentLoop;
    const onModeChange = vi.fn();
    const switcherTool = makeTool({
      metadata: { ...baseMetadata, name: "Switcher" },
      handler: async () => {
        loop.setMode("yolo");
        return { ok: true, output: { switched: true } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "s1", name: "Switcher", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Switcher: switcherTool }),
      permissionEngine: makeEngine({ decision: "allow" }),
      onModeChange,
      mode: "build",
    });

    await collect(loop.runTurn("switch mid-turn"));
    loop.setMode("plan");

    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("ML6: user's setMode wins a race against a concurrent ExitPlanMode approval", async () => {
    let loop: AgentLoop;
    const onModeChange = vi.fn();
    const realEngine = new ModePermissionEngine();
    const recordedModes: PermissionMode[] = [];
    const engine: PermissionEngine = {
      check: (request) => {
        recordedModes.push(request.mode);
        return realEngine.check(request);
      },
    };
    const broker: PermissionBroker = {
      requestPermission: async () => {
        loop.setMode("auto");
        return { behavior: "allow" };
      },
    };
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "p1", name: "ExitPlanMode", input: { plan: "the plan" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ ExitPlanMode: exitPlanModeTool, Write: writeMock }),
      permissionEngine: engine,
      permissionBroker: broker,
      mode: "plan",
      planExitMode: "build",
      onModeChange,
    });

    const firstTurn = await collect(loop.runTurn("try to exit while switching"));

    const exit = toolResult(firstTurn, "ExitPlanMode");
    expect(exit?.status).toBe("error");
    expect(exit?.modelText).toContain("not in plan mode (current mode: auto)");
    expect(onModeChange).not.toHaveBeenCalled();

    // The turn's later checks (here: the next turn's, since this turn proposed
    // nothing further) see "auto".
    const secondTurn = await collect(loop.runTurn("later check sees auto"));
    expect(toolResult(secondTurn, "Write")?.status).toBe("success");
    expect(recordedModes.at(-1)).toBe("auto");
  });

  it("ML7: setMode overrides a per-turn options.mode snapshot too", async () => {
    let loop: AgentLoop;
    const modes: PermissionMode[] = [];
    const engine: PermissionEngine = {
      check: (request) => {
        modes.push(request.mode);
        return { decision: "allow" };
      },
    };
    const switcherTool = makeTool({
      metadata: { ...baseMetadata, name: "Switcher" },
      handler: async () => {
        loop.setMode("yolo");
        return { ok: true, output: { switched: true } };
      },
    });
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "s1", name: "Switcher", input: { value: "x" } } },
        { type: "tool_call", toolCall: { id: "w2", name: "Write", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "w3", name: "Write", input: { value: "z" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    loop = makeLoop({
      modelPort,
      registry: makeRegistry({ Switcher: switcherTool, Write: writeMock }),
      permissionEngine: engine,
      mode: "build",
    });

    const firstTurn = await collect(loop.runTurn("override then switch", { mode: "plan" }));
    expect(modes).toEqual(["plan", "yolo"]);
    expect(toolResult(firstTurn, "Write")?.status).toBe("success");

    // config.mode is "yolo" afterwards: the next (non-overridden) turn's first
    // check is recorded as "yolo".
    await collect(loop.runTurn("confirm config.mode persisted"));
    expect(modes.at(-1)).toBe("yolo");
  });
});

// ---------------------------------------------------------------------------
// fix wave 1 (ARBITRATION-S3-W1 D-S3-16): the prologue hook-await
// window. A setMode() landing while runTurn's UserPromptSubmit await is
// pending must gate the turn it lands in, not be silently lost for the whole
// turn (wave-1 BLOCKER B1). The real InMemoryHookRunner is used — the same
// class the desktop host registers command hooks into — and the hook is held
// open on an explicit gate promise, so the interleaving is deterministic
// (no wall-clock timing).

describe("AgentLoop.setMode — prologue hook-await window (W1, H-series)", () => {
  function gatedUserPromptHooks(): { hooks: InMemoryHookRunner; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hooks = new InMemoryHookRunner();
    hooks.register({
      event: "UserPromptSubmit",
      hook: async () => {
        await gate;
        return {};
      },
    });
    return { hooks, release };
  }

  it("H1: a setMode landing during the UserPromptSubmit await gates the whole turn (B1 pin)", async () => {
    const { hooks, release } = gatedUserPromptHooks();
    const seen: PermissionRequest[] = [];
    const loop = makeLoop({
      modelPort: new MockModelPort([
        [
          { type: "start" },
          { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "x" } } },
          { type: "finish", finishReason: "tool_calls", usage: {} },
        ],
        [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      ]),
      registry: makeRegistry({ Write: writeMock }),
      permissionEngine: new ModePermissionEngine(),
      permissionBroker: recordingAllowBroker(seen),
      mode: "build",
      hooks,
    });

    // Starting the collection begins the generator body, which parks inside
    // the pending UserPromptSubmit await.
    const pending = collect(loop.runTurn("write under the hook window"));
    // One macrotask boundary — the shape an IPC-delivered set_mode has — then
    // the switch lands while the hook is still pending.
    await new Promise((resolve) => setTimeout(resolve, 0));
    loop.setMode("plan");
    release();
    const events = await pending;

    const writeOutcome = toolResult(events, "Write");
    expect(writeOutcome?.status).toBe("denied");
    expect(writeOutcome?.modelText).toContain("plan");
    // The broker was never consulted: the turn gated under plan from its very
    // first check — nothing asked under the stale build snapshot.
    expect(seen).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("H2: an options.mode override wins over a hook-window setMode for THIS turn; the config half persists (RES-10 pin)", async () => {
    const { hooks, release } = gatedUserPromptHooks();
    const modes: PermissionMode[] = [];
    const engine: PermissionEngine = {
      check: (request) => {
        modes.push(request.mode);
        return { decision: "allow" };
      },
    };
    const loop = makeLoop({
      modelPort: new MockModelPort([
        [
          { type: "start" },
          { type: "tool_call", toolCall: { id: "w1", name: "Write", input: { value: "x" } } },
          { type: "finish", finishReason: "tool_calls", usage: {} },
        ],
        [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
        [
          { type: "start" },
          { type: "tool_call", toolCall: { id: "w2", name: "Write", input: { value: "y" } } },
          { type: "finish", finishReason: "tool_calls", usage: {} },
        ],
        [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
      ]),
      registry: makeRegistry({ Write: writeMock }),
      permissionEngine: engine,
      mode: "build",
      hooks,
    });

    const pending = collect(loop.runTurn("override then hook-window switch", { mode: "plan" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    loop.setMode("yolo");
    release();
    await pending;

    // The explicit per-turn override took the turn's first check. Documented
    // carve-out (RESIDUALS-S3.md#RES-10) — pinned so any change is conscious,
    // not endorsed as reachable: no production caller passes options.mode.
    expect(modes).toEqual(["plan"]);

    // The setMode's config half persisted: the next (non-overridden) turn's
    // first check gates under yolo.
    await collect(loop.runTurn("confirm config half persisted"));
    expect(modes.at(-1)).toBe("yolo");
  });
});

// ---------------------------------------------------------------------------
// degenerate-generation guard

describe("AgentLoop.runTurn — degenerate-generation guard", () => {
  const registry = makeRegistry({ Mock: makeTool() });
  const LOOP_PHRASE = "Запускаю тест. Прогон. ФИНАЛЬНО. Погнали. ";

  /**
   * Enough repeats of LOOP_PHRASE to clear DEGENERATION_MIN_RUN_CHARS with
   * the same STRIDE-driven detection-lag margin degeneration-detector.test.ts
   * uses (the periodicity check only runs every STRIDE fed chars, so a
   * stream that merely clears MIN_RUN with no slack can end before the last
   * checkpoint sees the full buffer), split into chunkSize-char pieces the
   * way a real provider streams text.
   */
  function loopingChunks(chunkSize: number): string[] {
    const target = DEGENERATION_MIN_RUN_CHARS + DEGENERATION_CHECK_STRIDE_CHARS + 256;
    const times = Math.ceil(target / LOOP_PHRASE.length) + 3;
    const text = LOOP_PHRASE.repeat(times);
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      chunks.push(text.slice(i, i + chunkSize));
    }
    return chunks;
  }

  function findDegeneration(events: AgentEvent[]) {
    return events.find((e): e is Extract<AgentEvent, { type: "degeneration" }> => e.type === "degeneration");
  }

  it("cuts the stream, discards tool calls, ends the turn with finishReason degenerate", async () => {
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      // A real proposal that must never reach dispatch once the loop below is caught.
      { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
      ...loopingChunks(100).map((text): ModelStreamEvent => ({ type: "text_delta", id: "t1", text })),
    ];
    const modelPort = new MockModelPort([steps]);
    const loop = makeLoop({ modelPort, registry });

    const events = await collect(loop.runTurn("go"));

    const degeneration = findDegeneration(events);
    expect(degeneration).toBeDefined();
    expect(degeneration).toMatchObject({ channel: "text", turn: 1 });
    expect(degeneration!.repeats).toBeGreaterThanOrEqual(3);
    expect(degeneration!.period).toBeGreaterThan(0);

    expect(events.some((e) => e.type === "tool_execution_start")).toBe(false);
    expect(events.find((e) => e.type === "turn_end")).toMatchObject({ finishReason: "degenerate" });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });

    // Proof the money stopped: the request's OWN abort signal was fired, not
    // just the loop moving on internally (agent-loop.ts:766 in the plan).
    expect(modelPort.requests[0]!.abortSignal?.aborted).toBe(true);
  });

  it("supervised root is exempt: the loop is inert and the real tool call runs to completion", async () => {
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      ...loopingChunks(100).map((text): ModelStreamEvent => ({ type: "text_delta", id: "t1", text })),
      { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
    const modelPort = new MockModelPort([
      steps,
      [{ type: "start" }, { type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort, registry, ceiling: { supervisedRoot: () => true } });

    const events = await collect(loop.runTurn("go"));

    expect(findDegeneration(events)).toBeUndefined();
    expect(events.some((e) => e.type === "tool_execution_start")).toBe(true);
    expect(events.some((e) => e.type === "tool_result")).toBe(true);
    expect(modelPort.requests[0]!.abortSignal?.aborted).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("degenerationGuard {enabled:false} disables the guard", async () => {
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      ...loopingChunks(100).map((text): ModelStreamEvent => ({ type: "text_delta", id: "t1", text })),
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const modelPort = new MockModelPort([steps]);
    const loop = makeLoop({ modelPort, registry, degenerationGuard: { enabled: false } });

    const events = await collect(loop.runTurn("go"));

    expect(findDegeneration(events)).toBeUndefined();
    expect(modelPort.requests[0]!.abortSignal?.aborted).toBe(false);
    expect(events.find((e) => e.type === "turn_end")).toMatchObject({ finishReason: "stop" });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("a reasoning-channel loop is cut too", async () => {
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      ...loopingChunks(100).map((text): ModelStreamEvent => ({ type: "reasoning_delta", id: "r1", text })),
    ];
    const modelPort = new MockModelPort([steps]);
    const loop = makeLoop({ modelPort, registry });

    const events = await collect(loop.runTurn("go"));

    const degeneration = findDegeneration(events);
    expect(degeneration).toBeDefined();
    expect(degeneration).toMatchObject({ channel: "reasoning" });
    expect(events.find((e) => e.type === "turn_end")).toMatchObject({ finishReason: "degenerate" });
    expect(modelPort.requests[0]!.abortSignal?.aborted).toBe(true);
  });

  it("a forgiven in-stream error earlier in the SAME attempt does not steal the classification from a later degeneration cutoff (codex review finding)", async () => {
    // Mirrors the W7b "forgives an in-stream error and continues" fixture
    // shape, but the attempt never reaches a real `finish` — the guard cuts
    // it first. Without `degenerationVerdict` in the fail-closed gate's
    // condition, `streamErrored && !sawFinish` would be true here (the error
    // set streamErrored, and no finish ever arrives because the stream was
    // aborted) and the turn would be wrongly reported as loop_end "error"
    // instead of the more precise "the guard caught a loop" diagnosis.
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      { type: "error", error: new Error("transient artifact before the loop") },
      ...loopingChunks(100).map((text): ModelStreamEvent => ({ type: "text_delta", id: "t1", text })),
    ];
    const modelPort = new MockModelPort([steps]);
    const loop = makeLoop({ modelPort, registry });

    const events = await collect(loop.runTurn("go"));

    // The error is still visible (never swallowed)...
    expect(types(events)).toContain("error");
    // ...but degeneration wins the terminal classification.
    expect(findDegeneration(events)).toBeDefined();
    expect(events.find((e) => e.type === "turn_end")).toMatchObject({ finishReason: "degenerate" });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    expect(events.some((e) => e.type === "loop_end" && e.reason === "error")).toBe(false);
  });

  it("stream_retry resets detector state: three replayed attempts of the same payload never trip the guard", async () => {
    // Each attempt alone stays under DEGENERATION_MIN_RUN_CHARS, so this
    // proves nothing about the check itself firing on real content — its
    // only job is to prove reset() actually runs. Without it, the three
    // identical attempts would concatenate into one honest tandem repeat
    // (period = payload.length, repeats = 3) and false-positive.
    const payload = LOOP_PHRASE.repeat(25); // ~1,050 chars, well under MIN_RUN_CHARS (2,048) alone
    expect(payload.length).toBeLessThan(DEGENERATION_MIN_RUN_CHARS);
    const steps: ModelStreamEvent[] = [
      { type: "start" },
      { type: "text_delta", id: "t1", text: payload },
      { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 0, reason: "stream stalled" },
      { type: "text_delta", id: "t2", text: payload },
      { type: "stream_retry", attempt: 2, maxAttempts: 3, delayMs: 0, reason: "stream stalled" },
      { type: "text_delta", id: "t3", text: payload },
      { type: "finish", finishReason: "stop", usage: {} },
    ];
    const modelPort = new MockModelPort([steps]);
    const loop = makeLoop({ modelPort, registry });

    const events = await collect(loop.runTurn("go"));

    expect(findDegeneration(events)).toBeUndefined();
    expect(events.find((e) => e.type === "turn_end")).toMatchObject({ finishReason: "stop" });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });
});

// ---------------------------------------------------------------------------
// stale todo plan reminder.

describe("AgentLoop.runTurn — stale todo reminder", () => {
  function todoStep(...items: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>): ModelStreamEvent[] {
    return [
      { type: "start" },
      {
        type: "tool_call",
        toolCall: { id: `tw-${items.length}-${items[0]?.content ?? "empty"}`, name: "TodoWrite", input: { todos: items } },
      },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  function mockStep(id: string): ModelStreamEvent[] {
    return [
      { type: "start" },
      { type: "tool_call", toolCall: { id, name: "Edit", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  /** One step proposing THREE Mock calls in parallel (multi-call step). */
  function multiMockStep(...ids: string[]): ModelStreamEvent[] {
    return [
      { type: "start" },
      ...ids.map<ModelStreamEvent>((id) => ({ type: "tool_call", toolCall: { id, name: "Edit", input: { value: "x" } } })),
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
  }

  const stopStep: ModelStreamEvent[] = [
    { type: "start" },
    { type: "text_delta", id: "t-done", text: "done" },
    { type: "finish", finishReason: "stop", usage: {} },
  ];

  const openPlan = [
    { content: "a", status: "pending" as const },
    { content: "b", status: "pending" as const },
  ];

  function makeReminderLoop(steps: ModelStreamEvent[][], todoReminder: AgentLoopConfig["todoReminder"]): AgentLoop {
    return makeLoop({
      modelPort: new MockModelPort(steps),
      registry: makeRegistry({ Edit: { ...makeTool(), metadata: { ...baseMetadata, name: "Edit" } }, Read: { ...makeTool(), metadata: { ...baseMetadata, name: "Read" } }, TodoWrite: todoWriteTool }),
      ports: { todos: new InMemoryTodoStore() } as unknown as CorePorts,
      todoReminder,
    });
  }

  /** Texts of every tool-role history message, in order. */
  function toolTexts(loop: AgentLoop): string[] {
    return loop.history.items
      .filter((i) => i.message.role === "tool")
      .map((i) => (i.message.content[0] as { text: string }).text);
  }

  function mockToolResultEvents(events: AgentEvent[]): Array<Extract<AgentEvent, { type: "tool_result" }>> {
    return events.filter(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result" && e.outcome.toolName === "Edit",
    );
  }

  it("ignores read-heavy work, synchronizes snapshots, and applies a switched threshold", async () => {
    const readSteps: ModelStreamEvent[][] = Array.from({ length: 25 }, (_, i) => [
      { type: "start" },
      { type: "tool_call", toolCall: { id: `read-${i}`, name: "Read", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ]);
    const loop = makeReminderLoop([todoStep(...openPlan), ...readSteps, mockStep("m1"), stopStep], { everyToolCalls: 20 });
    const events = await collect(loop.runTurn("go"));
    expect(toolTexts(loop).every((text) => !text.includes("<system-reminder>"))).toBe(true);
    expect(events.filter((event) => event.type === "todo_reminder_state").at(-1)).toEqual({
      type: "todo_reminder_state", count: 1, threshold: 20,
    });
    loop.setTodoReminderEvery(undefined);
    expect(loop.todoReminderSnapshot()).toEqual({ count: 1, threshold: 10 });
  });

  it("fires on the last tool result of the due step; earlier results and the yielded event stay clean", async () => {
    const loop = makeReminderLoop(
      [todoStep(...openPlan), mockStep("m1"), mockStep("m2"), mockStep("m3"), stopStep],
      { everyToolCalls: 3 },
    );

    const events = await collect(loop.runTurn("go"));

    const texts = toolTexts(loop);
    expect(texts).toHaveLength(4); // TodoWrite + 3 Mock
    // The TodoWrite result and the first two Mock results carry no reminder.
    expect(texts[0]).not.toContain("<system-reminder>");
    expect(texts[1]).not.toContain("<system-reminder>");
    expect(texts[2]).not.toContain("<system-reminder>");
    // The 3rd Mock result (4th tool message) ends with the reminder block.
    expect(texts[3]?.endsWith("</system-reminder>")).toBe(true);
    // The yielded tool_result EVENT for the 3rd Mock keeps the original text.
    const mockResults = mockToolResultEvents(events);
    expect(mockResults).toHaveLength(3);
    for (const e of mockResults) {
      expect(e.outcome.modelText).not.toContain("<system-reminder>");
    }
  });

  it("multi-call step: only the LAST tool message of the step carries the reminder", async () => {
    const loop = makeReminderLoop(
      [todoStep(...openPlan), multiMockStep("m1", "m2", "m3"), stopStep],
      { everyToolCalls: 3 },
    );

    await collect(loop.runTurn("go"));

    const texts = toolTexts(loop);
    expect(texts).toHaveLength(4); // TodoWrite + 3 Mock from ONE step
    expect(texts[0]).not.toContain("<system-reminder>");
    expect(texts[1]).not.toContain("<system-reminder>");
    expect(texts[2]).not.toContain("<system-reminder>");
    expect(texts[3]).toContain("<system-reminder>");
    expect(texts[3]).toContain("3 mutating tool calls");
  });

  it("no plan in this loop's store: never fires", async () => {
    const loop = makeReminderLoop(
      [mockStep("m1"), mockStep("m2"), mockStep("m3"), mockStep("m4"), stopStep],
      { everyToolCalls: 3 },
    );

    await collect(loop.runTurn("go"));

    for (const text of toolTexts(loop)) {
      expect(text).not.toContain("<system-reminder>");
    }
  });

  it("all items completed: never fires", async () => {
    const loop = makeReminderLoop(
      [
        todoStep(
          { content: "a", status: "completed" },
          { content: "b", status: "completed" },
        ),
        mockStep("m1"),
        mockStep("m2"),
        mockStep("m3"),
        mockStep("m4"),
        stopStep,
      ],
      { everyToolCalls: 3 },
    );

    await collect(loop.runTurn("go"));

    for (const text of toolTexts(loop)) {
      expect(text).not.toContain("<system-reminder>");
    }
  });

  it("enabled:false disables the reminder", async () => {
    const loop = makeReminderLoop(
      [todoStep(...openPlan), mockStep("m1"), mockStep("m2"), mockStep("m3"), mockStep("m4"), stopStep],
      { enabled: false },
    );

    await collect(loop.runTurn("go"));

    for (const text of toolTexts(loop)) {
      expect(text).not.toContain("<system-reminder>");
    }
  });

  it("default period is 10 tool calls; fires exactly once on the 10th", async () => {
    const steps: ModelStreamEvent[][] = [todoStep(...openPlan)];
    for (let i = 1; i <= 10; i += 1) steps.push(mockStep(`m${i}`));
    steps.push(stopStep);
    const loop = makeReminderLoop(steps, undefined);

    await collect(loop.runTurn("go"));

    const texts = toolTexts(loop);
    expect(texts).toHaveLength(11); // TodoWrite + 10 Mock
    const withReminder = texts.filter((t) => t.includes("<system-reminder>"));
    expect(withReminder).toHaveLength(1);
    expect(withReminder[0]).toBe(texts[10]); // the 10th Mock result
    expect(withReminder[0]).toContain("10 mutating tool calls");
  });
});

// the deferred-injection slot — queueInjection from
// outside a RUNNING generator, flushed at the single legal seam (all of step
// N's tool results appended, loop continuing). Script: step1 proposes a tool
// whose handler parks on a test-controlled deferred, step2 proposes another,
// step3 finishes text-only.

describe("AgentLoop.queueInjection", () => {
  /** A tool handler that parks until the test releases it (resolve captured). */
  function makeParkingTool(): { tool: AnyToolDefinition; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tool = makeTool({
      handler: async () => {
        await gate;
        return { ok: true, output: { result: "ok" } };
      },
    });
    return { tool, release };
  }

  function steerScript(): ModelStreamEvent[][] {
    return [
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c2", name: "Mock", input: { value: "y" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t3", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ];
  }

  it("injection lands between steps, in the SAME turn, with valid history", async () => {
    const modelPort = new MockModelPort(steerScript());
    const parking = makeParkingTool();
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: parking.tool }) });

    const events: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go")) {
        events.push(event);
      }
    })();

    // Queue the steer while step1's tool call is parked mid-dispatch.
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (events.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    expect(loop.queueInjection("STEER!")).toBe(true);
    parking.release();
    await run;

    // ONE turn on the wire's own bookkeeping, three steps, monotonic ordinals.
    const turnStarts = events.filter((e) => e.type === "turn_start");
    expect(turnStarts.map((e) => (e as { turn: number }).turn)).toEqual([1, 2, 3]);
    expect(events.at(-1)).toEqual({ type: "loop_end", reason: "completed", turns: 3 });

    // The injected event sits AFTER turn_start(2) (every exit gate of step 2
    // passed) and BEFORE step 2's model output — the frame is flushed only
    // when the very next model request is certain to carry it.
    const injected = events.find((e) => e.type === "user_injected");
    expect(injected).toEqual({ type: "user_injected", step: 1, text: "STEER!" });
    const idx = (predicate: (e: AgentEvent) => boolean): number =>
      events.findIndex(predicate);
    expect(idx((e) => e.type === "user_injected")).toBeGreaterThan(
      idx((e) => e.type === "turn_start" && (e as { turn: number }).turn === 2),
    );

    // Seam slice: the exact event-type sequence around the injection point.
    expect(types(events).slice(4, 14)).toEqual([
      "context_usage",
      "tool_execution_start",
      "tool_result",      // c1 result appended...
      "todo_reminder_state",
      "turn_end",         // step1 ends
      "turn_start",       // step2 begins, its exit gates pass...
      "user_injected",    // ...then the frame is flushed, right before the request
      "start",
      "tool_call",
      "finish",
    ]);

    // The second model request ends with the injected user frame, immediately
    // after the c1 tool result — never between a tool_call and its result.
    const second = modelPort.requests[1];
    expect(second?.messages.at(-1)).toEqual({ role: "user", content: "STEER!" });
    expect(second?.messages.at(-2)?.role).toBe("tool");

    // History: user, assistant(c1), tool(c1), user(STEER!), assistant(c2), tool(c2), assistant(final).
    const messages = loop.history.toMessages();
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(messages[3]).toEqual({ role: "user", content: "STEER!" });
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
  });

  it("injected frame carries the outer turnId/step stamps", async () => {
    const modelPort = new MockModelPort(steerScript());
    const parking = makeParkingTool();
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: parking.tool }) });

    const seen: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go", { turnId: "t-outer" })) {
        seen.push(event);
      }
    })();
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (seen.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    loop.queueInjection("STEER!");
    parking.release();
    await run;

    const injectedItem = loop.history.items.find(
      (item) => item.message.role === "user" && item.message.content === "STEER!",
    );
    expect(injectedItem?.turnId).toBe("t-outer");
    expect(injectedItem?.step).toBe(1);
  });

  it("FIFO: several sends within one step are ALL delivered, in order, as separate frames (4110 rework)", async () => {
    const modelPort = new MockModelPort(steerScript());
    const parking = makeParkingTool();
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: parking.tool }) });

    const seen: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go")) {
        seen.push(event);
      }
    })();
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (seen.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    const deliveredSteps: number[] = [];
    loop.queueInjection("A", (step) => deliveredSteps.push(step));
    loop.queueInjection("B", (step) => deliveredSteps.push(step));
    parking.release();
    await run;

    // BOTH frames landed, in send order, one user_injected each.
    const injectedEvents = seen.filter((e) => e.type === "user_injected");
    expect(injectedEvents).toEqual([
      { type: "user_injected", step: 1, text: "A" },
      { type: "user_injected", step: 1, text: "B" },
    ]);
    expect(deliveredSteps).toEqual([1, 1]);
    expect(
      loop.history.items.filter((item) => item.message.role === "user").map((i) => i.message.content),
    ).toEqual(["go", "A", "B"]);
    // The second model request carries both frames after the c1 tool result.
    const second = modelPort.requests[1];
    expect(second?.messages.at(-1)).toEqual({ role: "user", content: "B" });
    expect(second?.messages.at(-2)).toEqual({ role: "user", content: "A" });
    expect(second?.messages.at(-3)?.role).toBe("tool");
  });

  it("an injection queued during the FINAL text-only step never flushes and is reported undelivered via takeUndeliveredInjections", async () => {
    // Step 1 runs a tool; step 2 is the text-only finish. The steer is queued
    // while step 2's stream is PARKED mid-delta — the sentinel exit returns
    // before any seam could flush, so the frame must come back undelivered.
    let releaseFinal!: () => void;
    const finalGate = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });
    const steps: ModelStreamEvent[][] = [
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
      [
        { type: "start" },
        { type: "text_delta", id: "t2", text: "done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ];
    const port = new (class implements ModelPort {
      step = 0;
      readonly requests: ModelRequest[] = [];
      /** Resolves once the FINAL step's stream is parked after its first delta. */
      parked!: () => void;
      readonly parkedFinal = new Promise<void>((resolve) => {
        this.parked = resolve;
      });
      async *streamText(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        this.requests.push(request);
        const events = steps[this.step] ?? [];
        const isFinalStep = this.step === 1;
        this.step += 1;
        let index = 0;
        for (const event of events) {
          yield event;
          if (isFinalStep && index === 1) {
            // Park INSIDE the final step's stream, after its first delta.
            this.parked();
            await finalGate;
          }
          index += 1;
        }
      }
    })();
    const parking = makeParkingTool();
    const loop = makeLoop({ modelPort: port, registry: makeRegistry({ Mock: parking.tool }) });

    const seen: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go")) {
        seen.push(event);
      }
    })();
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (seen.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    // Step1's tool is parked mid-dispatch — release it so the final step runs.
    parking.release();
    // Wait until the FINAL step's stream delivered its first delta and parked.
    await port.parkedFinal;
    const deliveredSteps: number[] = [];
    expect(loop.queueInjection("LATE", (step) => deliveredSteps.push(step))).toBe(true);
    releaseFinal();
    await run;

    expect(seen.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
    expect(seen.some((e) => e.type === "user_injected")).toBe(false);
    expect(
      loop.history.items.filter((item) => item.message.role === "user").map((i) => i.message.content),
    ).toEqual(["go"]);
    // The waiter was told -1 and the frame is recoverable for next-turn delivery.
    expect(deliveredSteps).toEqual([-1]);
  });

  it("a steer pending when the turn ceiling refuses the next step is never appended and reports -1 (4110 rework)", async () => {
    // maxTurns: 1 — step 1 runs a tool (the steer is queued mid-dispatch),
    // then the ceiling check at iteration 2 REFUSES the continuation. The
    // seam sits after that gate, so the frame is never appended: the waiter
    // is told -1 and the UI re-queues the text as the next turn.
    const steps: ModelStreamEvent[][] = [
      [
        { type: "start" },
        { type: "tool_call", toolCall: { id: "c1", name: "Mock", input: { value: "x" } } },
        { type: "finish", finishReason: "tool_calls", usage: {} },
      ],
    ];
    const parking = makeParkingTool();
    const loop = makeLoop({
      modelPort: new MockModelPort(steps),
      registry: makeRegistry({ Mock: parking.tool }),
      maxTurns: 1,
    });

    const seen: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go")) {
        seen.push(event);
      }
    })();
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (seen.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    const deliveredSteps: number[] = [];
    loop.queueInjection("ANSWER ME", (step) => deliveredSteps.push(step));
    parking.release();
    await run;

    // The ceiling refused the continuation BEFORE the seam: the frame never
    // entered history (no user_injected), so reporting -1 (the host re-queues
    // it) cannot double-send it.
    expect(seen.some((e) => e.type === "user_injected")).toBe(false);
    expect(
      loop.history.items.filter((item) => item.message.role === "user").map((i) => i.message.content),
    ).toEqual(["go"]);
    expect(seen.at(-1)).toMatchObject({ type: "loop_end", reason: "max_turns", turns: 1 });
    expect(deliveredSteps).toEqual([-1]);
  });

  it("no flush on the sentinel exit: queueInjection after the loop settled returns false and nothing lands", async () => {
    const modelPort = new MockModelPort([
      [
        { type: "start" },
        { type: "text_delta", id: "t1", text: "all done" },
        { type: "finish", finishReason: "stop", usage: {} },
      ],
    ]);
    const loop = makeLoop({ modelPort });

    const events = await collect(loop.runTurn("go"));

    expect(loop.hasActiveTurn()).toBe(false);
    expect(loop.queueInjection("late")).toBe(false);
    expect(events.some((e) => e.type === "user_injected")).toBe(false);
    expect(loop.history.items.filter((item) => item.message.role === "user")).toHaveLength(1);
  });

  it("a pending slot dies with a cancelled turn: no user_injected, no extra user frame, waiter told -1", async () => {
    const controller = new AbortController();
    const parking = makeParkingTool();
    const modelPort = new MockModelPort(steerScript());
    const loop = makeLoop({ modelPort, registry: makeRegistry({ Mock: parking.tool }) });

    const seen: AgentEvent[] = [];
    const run = (async () => {
      for await (const event of loop.runTurn("go", { signal: controller.signal })) {
        seen.push(event);
      }
    })();
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (seen.some((e) => e.type === "tool_execution_start")) {
          resolve();
        } else {
          setTimeout(check, 0);
        }
      };
      check();
    });
    const deliveredSteps: number[] = [];
    expect(loop.queueInjection("STEER!", (step) => deliveredSteps.push(step))).toBe(true);
    controller.abort();
    parking.release();
    await run;

    expect(seen.at(-1)).toMatchObject({ type: "loop_end", reason: "cancelled" });
    expect(seen.some((e) => e.type === "user_injected")).toBe(false);
    expect(loop.history.items.filter((item) => item.message.role === "user")).toHaveLength(1);
    expect(deliveredSteps).toEqual([-1]);
  });

  it("queueInjection before any turn returns false", () => {
    const loop = makeLoop({ modelPort: new MockModelPort([]) });
    expect(loop.hasActiveTurn()).toBe(false);
    expect(loop.queueInjection("x")).toBe(false);
  });
});
// provider_quota is pure transport telemetry — the
// loop forwards it verbatim, neither accumulating it into the step state nor
// resetting anything on its account, and a stream_retry around it changes
// nothing about that.
describe("AgentLoop.runTurn — provider_quota forwarding", () => {
  it("forwards a provider_quota event verbatim between finish and turn_end", async () => {
    const quotaEvent: ModelStreamEvent = {
      type: "provider_quota",
      quota: { primary: { usedPercent: 80, resetsAt: 1_789_999_999 }, sources: ["x-ratelimit-requests-remaining"] },
      baseUrl: "https://api.example.com",
    };
    const loop = makeLoop({
      modelPort: new MockModelPort([
        [
          { type: "start" },
          { type: "text_start", id: "t1" },
          { type: "text_delta", id: "t1", text: "hi" },
          { type: "text_end", id: "t1" },
          { type: "finish", finishReason: "stop", usage: {} },
          quotaEvent,
        ],
      ]),
    });
    const events = await collect(loop.runTurn("hello"));

    const forwarded = events.find((e) => e.type === "provider_quota");
    expect(forwarded).toEqual(quotaEvent);
    // No accumulation side effects: exactly one instance, and the turn's
    // terminal shape is the ordinary clean completion (no error, no retry).
    expect(events.filter((e) => e.type === "provider_quota")).toHaveLength(1);
    expect(types(events).filter((t) => t === "stream_retry" || t === "error")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("forwards provider_quota after a stream_retry without resetting or duplicating anything", async () => {
    const secondQuota: ModelStreamEvent = {
      type: "provider_quota",
      quota: { primary: { usedPercent: 95 }, sources: ["x-ratelimit-requests-limit", "x-ratelimit-requests-remaining"] },
      baseUrl: "https://api.example.com",
    };
    // MockModelPort serves one streamText call per runTurn step: the retry
    // cycle rides INSIDE the single scripted array (the port-level replay
    // collapsed into the stream the loop consumes).
    const loop = makeLoop({
      modelPort: new MockModelPort([
        [
          { type: "start" },
          { type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 1, reason: "reset" },
          { type: "finish", finishReason: "stop", usage: {} },
          secondQuota,
        ],
      ]),
    });
    const events = await collect(loop.runTurn("hello"));

    // The winning attempt's quota crossed verbatim — forwarded
    // transparently, retry untouched.
    const quotaEvents = events.filter((e) => e.type === "provider_quota");
    expect(quotaEvents).toEqual([secondQuota]);
    expect(types(events)).toContain("stream_retry");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });
});

describe("reasoning compactor failure persistence", () => {
  it.each(["failed", "cancelled"] as const)("replays the full original only on %s compaction", async mode => {
    const { compactReasoningParts } = await import("../provider/reasoning-compactor.js");
    const { toSdkMessages } = await import("../provider/sdk-mapping.js");
    const { telemetryRecordFor } = await import("../telemetry/records.js");
    const controller = new AbortController();
    const source = { transport: "openai-chat-completions" as const, baseUrl: "http://fake.invalid", model: "fake", replayFactual: true };
    const raw = new MockModelPort([[
      { type: "reasoning_start", id: "r" },
      { type: "reasoning_delta", id: "r", text: "abc😀extra" },
      { type: "reasoning_end", id: "r", source },
      { type: "finish", finishReason: "stop", usage: {} },
    ]]);
    const modelPort: ModelPort = {
      streamText: request => raw.streamText(request),
      reasoningReplaySource: () => source,
      compactReasoning: parts => compactReasoningParts(parts, 1, "fake", async () => {
        if (mode === "cancelled") controller.abort();
        return { text: "", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } };
      }),
    };
    const records: unknown[] = [];
    const loop = makeLoop({ modelPort, eventTap: event => { records.push(telemetryRecordFor(event)); } });
    await collect(loop.runTurn("go", { signal: controller.signal }));
    const messages = loop.history.toMessages();
    const mapped = JSON.stringify(toSdkMessages(messages, source.transport, source));
    if (mode === "failed") {
      expect(mapped).toContain("abc😀extra");
      expect(messages[1]).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ text: "abc😀extra", factualSummary: expect.objectContaining({ text: "abc😀extra", tokenCap: 1 }) })]) });
    } else {
      expect(mapped).not.toContain("abc");
      expect(messages[1]).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ text: "abc😀extra" })]) });
      expect(JSON.stringify(messages[1])).not.toContain("factualSummary");
    }
    expect(records).toContainEqual(expect.objectContaining({
      t: "context_usage", reasoningCompactorStatus: mode,
      reasoningCompactorUsage: [{ inputTokens: 12, outputTokens: 3, totalTokens: 15 }],
    }));
  });

  it.each(["failed", "cancelled", "empty"] as const)("persists completed response on %s compaction", async mode => {
    const { ReasoningCompactionError } = await import("../provider/reasoning-compactor.js");
    const controller = new AbortController();
    const source = { transport: "openai-chat-completions", baseUrl: "http://fake.invalid", model: "fake" };
    const raw = new MockModelPort([[
      { type: "reasoning_start", id: "r" },
      { type: "reasoning_delta", id: "r", text: "original reasoning" },
      { type: "reasoning_end", id: "r", source },
      { type: "text_delta", id: "t", text: "answer" },
      { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ], [{ type: "finish", finishReason: "stop", usage: {} }]]);
    const modelPort: ModelPort = {
      streamText: request => raw.streamText(request),
      compactReasoning: async () => {
        if (mode === "cancelled") controller.abort();
        if (mode === "empty") throw new ReasoningCompactionError({ inputTokens: 12, outputTokens: 3 });
        throw new Error("fake compactor failure");
      },
    };
    const loop = makeLoop({ modelPort });
    const events = await collect(loop.runTurn("go", { signal: controller.signal }));
    const assistant = loop.history.toMessages().find(message => message.role === "assistant");
    expect(assistant).toMatchObject({ content: [
      { type: "reasoning", text: "original reasoning" },
      { type: "text", text: "answer" },
      { type: "tool_call", toolCallId: "c" },
    ] });
    expect(events).toContainEqual(expect.objectContaining({
      type: "context_usage", reasoningCompactorStatus: mode === "cancelled" ? "cancelled" : "failed",
      ...(mode === "empty" ? { reasoningCompactorUsage: [{ inputTokens: 12, outputTokens: 3 }] } : {}),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "loop_end", reason: mode === "cancelled" ? "cancelled" : "completed",
    }));
    expect(loop.history.unansweredToolCallIds()).toEqual([]);
  });
});

it("reports no compactor usage when short reasoning is replayed as is", async () => {
  const { compactReasoningParts } = await import("../provider/reasoning-compactor.js");
  const source = { transport: "openai-chat-completions" as const, baseUrl: "http://fake.invalid", model: "fake", replayFactual: true };
  const raw = new MockModelPort([[
    { type: "reasoning_start", id: "r" },
    { type: "reasoning_delta", id: "r", text: "short reasoning" },
    { type: "reasoning_end", id: "r", source },
    { type: "finish", finishReason: "stop", usage: {} },
  ]]);
  const generate = vi.fn();
  const modelPort: ModelPort = {
    streamText: request => raw.streamText(request),
    reasoningReplaySource: () => source,
    compactReasoning: parts => compactReasoningParts(parts, 500, "fake", generate),
  };
  const loop = makeLoop({ modelPort });
  const events = await collect(loop.runTurn("go"));
  expect(generate).not.toHaveBeenCalled();
  const usage = events.find(event => event.type === "context_usage");
  expect(usage).toBeDefined();
  expect(usage).not.toHaveProperty("reasoningCompactorUsage");
  expect(usage).not.toHaveProperty("reasoningCompactorStatus");
});

it("persists and traces a factual summary through the CLI wrapper chain", async () => {
  const { SwitchableModelPort } = await import("../cli/model.js");
  const { compactReasoningParts } = await import("../provider/reasoning-compactor.js");
  const { telemetryRecordFor } = await import("../telemetry/records.js");
  const summary = [
    "Goal/stage: fix.", "Verified facts: none.", "Decision/constraints: stay local.",
    "Unverified hypotheses: none.", "Next intended action: read.",
  ].join("\n");
  const source = {
    transport: "openai-chat-completions", baseUrl: "http://fake.invalid",
    model: "fake", replayFactual: true,
  };
  // Longer than the cap, so the compactor is actually called.
  const reasoning = "original reasoning " + "step detail ".repeat(400);
  const raw = new MockModelPort([[
    { type: "reasoning_start", id: "r" },
    { type: "reasoning_delta", id: "r", text: reasoning },
    { type: "reasoning_end", id: "r", source },
    { type: "text_delta", id: "t", text: "answer" },
    { type: "finish", finishReason: "stop", usage: {} },
  ]]);
  const compactReasoning = vi.fn(async parts => compactReasoningParts(
    parts, 500, "fake", async () => ({
      text: summary, usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    }),
  ));
  const modelPort = createMediaProjectionPort(new SwitchableModelPort({
    streamText: request => raw.streamText(request), compactReasoning,
  }), () => false);
  const records: unknown[] = [];
  const loop = makeLoop({
    modelPort, eventTap: event => { records.push(telemetryRecordFor(event)); },
  });
  await collect(loop.runTurn("go"));
  expect(compactReasoning).toHaveBeenCalledTimes(1);
  expect(loop.history.toMessages()[1]).toMatchObject({ content: [
    { type: "reasoning", text: reasoning, factualSummary: { text: summary } },
    { type: "text", text: "answer" },
  ] });
  expect(records).toContainEqual(expect.objectContaining({
    t: "context_usage",
    reasoningCompactorUsage: [expect.objectContaining({ inputTokens: 12, outputTokens: 3, totalTokens: 15 })],
  }));
});

it("persists a finished response when cancellation arrives before compaction starts", async () => {
  const controller = new AbortController();
  const modelPort: ModelPort = {
    async *streamText() {
      yield { type: "text_delta", id: "t", text: "completed answer" };
      yield { type: "finish", finishReason: "stop", usage: {} };
      controller.abort();
    },
    reasoningReplaySource: () => ({
      transport: "openai-chat-completions", baseUrl: "http://fake.invalid",
      model: "fake", replayFactual: true,
    }),
    compactReasoning: vi.fn(async parts => parts),
  };
  const loop = makeLoop({ modelPort });
  const events = await collect(loop.runTurn("go", { signal: controller.signal }));
  expect(loop.history.toMessages()[1]).toEqual({
    role: "assistant", content: [{ type: "text", text: "completed answer" }],
  });
  expect(modelPort.compactReasoning).not.toHaveBeenCalled();
  expect(events).toContainEqual(expect.objectContaining({ type: "loop_end", reason: "cancelled" }));
});

it("keeps baseline history and later requests when unset mode is cancelled after finish", async () => {
  const controller = new AbortController();
  const requests: ModelRequest[] = [];
  const modelPort: ModelPort = {
    async *streamText(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: "text_delta", id: "t", text: "completed answer" };
        yield { type: "tool_call", toolCall: { id: "c", name: "Mock", input: { value: "x" } } };
        yield { type: "finish", finishReason: "tool_calls", usage: {} };
        controller.abort();
      } else {
        yield { type: "finish", finishReason: "stop", usage: {} };
      }
    },
    compactReasoning: vi.fn(async parts => parts),
  };
  const { SwitchableModelPort } = await import("../cli/model.js");
  const loop = makeLoop({
    modelPort: createMediaProjectionPort(new SwitchableModelPort(modelPort), () => false),
  });
  const events = await collect(loop.runTurn("first", { signal: controller.signal }));
  expect(loop.history.toMessages()).toEqual([{ role: "user", content: "first" }]);
  expect(events.some(event => event.type === "tool_result")).toBe(false);
  expect(modelPort.compactReasoning).not.toHaveBeenCalled();
  await collect(loop.runTurn("second"));
  expect(requests[1]!.messages).toEqual([
    { role: "user", content: "first" }, { role: "user", content: "second" },
  ]);
});

// Empty model output may finish a step without creating a visible text part.
describe("assistant text history", () => {
  it.each(["", " \n\t", " \nAnswer"])("persists only visible text, preserving its whitespace: %j", async text => {
    const loop = makeLoop({modelPort: new MockModelPort([[
      {type:"start"}, {type:"text_start",id:"t"}, {type:"text_delta",id:"t",text},
      {type:"text_end",id:"t"}, {type:"finish",finishReason:"stop",usage:{}},
    ]])});
    const events = await collect(loop.runTurn("hi"));
    expect(events.find(event => event.type === "loop_end")).toMatchObject({ reason: "completed" });
    expect(loop.history.items.filter(item => item.message.role === "assistant")).toHaveLength(text.trim() ? 1 : 0);
    const parts = loop.history.items.flatMap(item => item.message.role === "assistant" ? item.message.content : []);
    expect(parts.filter(part => part.type === "text")).toEqual(text.trim() ? [{type:"text",text}] : []);
  });
});


it("limits fresh Agent calls across steps and resets on the next turn", async () => {
  const calls = Array.from({ length: 5 }, (_, i) => ({ type: "tool_call" as const, toolCall: { id: `agent-${i}`, name: "Agent", input: { description: "d", prompt: "p" } } }));
  const modelPort = new MockModelPort([
    [...calls.slice(0, 2), { type: "finish", finishReason: "tool_calls", usage: {} }],
    [...calls.slice(2), { type: "finish", finishReason: "tool_calls", usage: {} }],
    [{ type: "finish", finishReason: "stop", usage: {} }],
    [{ ...calls[0]!, toolCall: { ...calls[0]!.toolCall, id: "next-turn" } }, { type: "finish", finishReason: "tool_calls", usage: {} }],
    [{ type: "finish", finishReason: "stop", usage: {} }],
  ]);
  const run = vi.fn(async () => ({ status: "completed" as const, finalText: "done", truncated: false, turns: 1, toolCalls: 0, durationMs: 1 }));
  const loop = makeLoop({ modelPort, registry: makeRegistry({ Agent: createAgentTool() }), subagents: { run } });
  await collect(loop.runTurn("first"));
  expect(run).toHaveBeenCalledTimes(4);
  await collect(loop.runTurn("second"));
  expect(run).toHaveBeenCalledTimes(5);
});

// A step cut off by the provider's output-token ceiling did not choose to
// stop: the loop must not report the turn as "completed" right away.
describe("output-token cutoff (finishReason length)", () => {
  it("continues after a replayed step reaches the output limit without retaining discarded text", async () => {
    const modelPort = new MockModelPort([
      [{ type: "text_delta", id: "t", text: "discard me" },
       { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, discardedOutput: true, reason: "Stream interrupted" },
       { type: "text_delta", id: "t", text: "keep me" },
       { type: "finish", finishReason: "length", usage: {} }],
      [{ type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const events = await collect(makeLoop({ modelPort, discardPartialOutputOnRetry: true }).runTurn("go"));
    expect(modelPort.requests).toHaveLength(2);
    const history = JSON.stringify(modelPort.requests[1]!.messages);
    expect(history).toContain("keep me");
    expect(history).not.toContain("discard me");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });
  it("continues the turn once instead of ending it", async () => {
    const modelPort = new MockModelPort([
      [{ type: "finish", finishReason: "length", usage: {} }],
      [{ type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort });
    const events = await collect(loop.runTurn("go"));
    expect(modelPort.requests).toHaveLength(2);
    expect(JSON.stringify(modelPort.requests[1]!.messages)).toContain("cut off by the output token limit");
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("resets the continuation limit after tool calls", async () => {
    const cut: ModelStreamEvent[] = [{ type: "finish", finishReason: "length", usage: {} }];
    const tool = (id: string): ModelStreamEvent[] => [
      { type: "tool_call", toolCall: { id, name: "Mock", input: { value: "x" } } },
      { type: "finish", finishReason: "tool_calls", usage: {} },
    ];
    const modelPort = new MockModelPort([cut, tool("a"), cut, tool("b"), cut, [{ type: "finish", finishReason: "stop", usage: {} }]]);
    const events = await collect(makeLoop({ modelPort }).runTurn("go"));
    expect(modelPort.requests).toHaveLength(6);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });

  it("bounds the continuations and then ends the turn", async () => {
    const modelPort = new MockModelPort([
      [{ type: "finish", finishReason: "length", usage: {} }],
      [{ type: "finish", finishReason: "length", usage: {} }],
      [{ type: "finish", finishReason: "length", usage: {} }],
      [{ type: "finish", finishReason: "stop", usage: {} }],
    ]);
    const loop = makeLoop({ modelPort });
    const events = await collect(loop.runTurn("go"));
    expect(modelPort.requests).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "error" });
    expect(events.filter(e => e.type === "turn_end").at(-1)).toMatchObject({ finishReason: "length" });
  });

  it("still ends the turn after a single step that stopped on its own", async () => {
    const modelPort = new MockModelPort([[{ type: "finish", finishReason: "stop", usage: {} }]]);
    const loop = makeLoop({ modelPort });
    const events = await collect(loop.runTurn("go"));
    expect(modelPort.requests).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "completed" });
  });
});
