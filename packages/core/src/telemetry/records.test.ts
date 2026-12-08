/**
 * records.test.ts (slice 6.6 B7): the whitelist theorem for
 * telemetryRecordFor, verified unit-by-unit. Every mapped AgentEvent variant
 * projects field-by-field; every unmapped variant (including a synthetic
 * future one) maps to null; and a sentinel string planted in EVERY
 * text-bearing carrier never survives into the serialized record
 * (compaction_end.error is presence-only on this port, so it is guarded too).
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEngineTelemetryTap, buildSubagentTelemetryTap, buildTelemetryTap, telemetryRecordFor } from "./records.js";
import { JsonlTelemetrySink } from "../adapters/node/node-telemetry.js";
import type { AgentEvent } from "../types/events.js";
import type { TelemetryPort, TelemetryRecord } from "../ports/telemetry.js";
import { aggregateProfileStats } from "./stats.js";

const SENTINEL = "LEAK_SENTINEL_7f3a9c";

it("oneReplRecordAndNoPayload", () => {
  const records: TelemetryRecord[] = [];
  const tap = buildTelemetryTap({
    record: (record) => { records.push(record); },
    status: () => ({ filePath: "", written: records.length, dropped: 0 }),
    flush: async () => {},
    dispose: async () => {},
  }, "session");
  const calls = (["Read", "Edit", "Bash"] as const).map((toolName, index) => ({
    toolName,
    callId: `parent.${index + 1}`,
    input: { fields: { file_path: SENTINEL } },
    status: "success" as const,
    durationMs: index + 1,
    outputPreview: SENTINEL,
  }));
  for (const { callId, toolName, input, ...rest } of calls) {
    tap({ type: "repl_call_start", toolCallId: "parent", callId, toolName, input });
    tap({ type: "repl_call_end", toolCallId: "parent", callId, outcome: { callId, toolName, input, ...rest } });
  }
  const parent = {
    toolCallId: "parent", toolName: "REPL", modelText: SENTINEL, status: "success" as const, durationMs: 42,
    result: {
      ok: true,
      output: { console: SENTINEL },
      presentation: { repl: { code: SENTINEL, calls } },
      replMetrics: { nestedCalls: 3, nestedByTool: { Read: 1, Edit: 1, Bash: 1, [SENTINEL]: 1 }, endReason: "ok" as const, activeJsMs: 9 },
    },
  };
  tap({ type: "tool_result", outcome: parent });
  expect(records).toMatchObject([
    { t: "tool", tool: "REPL", status: "success", durationMs: 42, nestedCalls: 3,
      nestedByTool: { Read: 1, Edit: 1, Bash: 1 }, endReason: "ok", activeJsMs: 9 },
  ]);
  const lines = records.map(record => JSON.stringify(record));
  expect(lines[0]).not.toContain(SENTINEL);
  expect(aggregateProfileStats([{ name: "session.jsonl", lines }], { now: Date.now() }).toolCalls).toBe(1);
  expect(JSON.stringify(telemetryRecordFor({ type: "tool_result", outcome: { ...parent, toolName: "Read" } })))
    .toBe('{"t":"tool","tool":"Read","status":"success","durationMs":42}');
});

describe("telemetryRecordFor — mapped variants (whitelist, field-by-field)", () => {
  it("turn_end", () => {
    const event: AgentEvent = { type: "turn_end", turn: 3, finishReason: "stop" };
    expect(telemetryRecordFor(event)).toEqual({ t: "turn_end", turn: 3, finishReason: "stop" });
  });

  it("finish -> usage", () => {
    const event: AgentEvent = {
      type: "finish",
      finishReason: "stop",
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "usage",
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
  });

  it("finish -> usage with partial fields", () => {
    const event: AgentEvent = {
      type: "finish",
      finishReason: "stop",
      usage: { inputTokens: 5 },
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "usage",
      inputTokens: 5,
      outputTokens: undefined,
      totalTokens: undefined,
    });
  });

  it("finish -> usage carries a reported cache figure, including an honest 0, and omits an unreported one", () => {
    const withCache = telemetryRecordFor({
      type: "finish",
      finishReason: "stop",
      usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020, cachedInputTokens: 900 },
    });
    expect(withCache).toMatchObject({ t: "usage", inputTokens: 1000, cachedInputTokens: 900 });
    const zero = telemetryRecordFor({
      type: "finish",
      finishReason: "stop",
      usage: { inputTokens: 1000, cachedInputTokens: 0 },
    });
    expect(zero).toMatchObject({ cachedInputTokens: 0 });
    const unreported = telemetryRecordFor({ type: "finish", finishReason: "stop", usage: { inputTokens: 1000 } });
    expect(unreported !== null && "cachedInputTokens" in unreported).toBe(false);
  });

  it("tool_result -> tool", () => {
    const event: AgentEvent = {
      type: "tool_result",
      outcome: {
        toolCallId: "call-1",
        toolName: "Bash",
        status: "success",
        modelText: SENTINEL,
        durationMs: 42,
      },
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "tool",
      tool: "Bash",
      status: "success",
      durationMs: 42,
    });
  });

  it("loop_end", () => {
    const event: AgentEvent = { type: "loop_end", reason: "completed", turns: 4 };
    expect(telemetryRecordFor(event)).toEqual({ t: "loop_end", reason: "completed", turns: 4 });
  });

  it("compaction_start", () => {
    const event: AgentEvent = { type: "compaction_start", trigger: "manual" };
    expect(telemetryRecordFor(event)).toEqual({ t: "compaction_start", trigger: "manual" });
    // GitHub #127: an escalated auto run says why it fired.
    expect(telemetryRecordFor({ type: "compaction_start", trigger: "auto", pressure: "microcompact_stall" }))
      .toEqual({ t: "compaction_start", trigger: "auto", pressure: "microcompact_stall" });
  });

  it("compaction_end carries error/skipped as presence flags only (no reason text)", () => {
    const event: AgentEvent = {
      type: "compaction_end",
      ok: false,
      preTokens: 1000,
      durationMs: 50,
      error: "request failed with a server error",
      skipped: true,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "compaction_end",
      ok: false,
      preTokens: 1000,
      durationMs: 50,
      error: true,
      skipped: true,
    });
  });

  it("compaction_end (no error/skipped -> the fields stay off)", () => {
    const event: AgentEvent = {
      type: "compaction_end",
      ok: true,
      preTokens: 1000,
      postTokens: 400,
      durationMs: 50,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "compaction_end",
      ok: true,
      preTokens: 1000,
      postTokens: 400,
      durationMs: 50,
    });
  });

  it("microcompact", () => {
    const event: AgentEvent = { type: "microcompact", clearedToolResults: 3, savedTokens: 900 };
    expect(telemetryRecordFor(event)).toEqual({
      t: "microcompact",
      clearedToolResults: 3,
      savedTokens: 900,
    });
  });

  it("context_usage", () => {
    const event: AgentEvent = {
      type: "context_usage",
      estimatedTokens: 5000,
      budgetTokens: 100000,
      source: "provider",
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "context_usage",
      estimatedTokens: 5000,
      budgetTokens: 100000,
      source: "provider",
    });
  });

  it("subagent_start (toolCallId + description dropped)", () => {
    const event: AgentEvent = {
      type: "subagent_start",
      toolCallId: "call-2",
      agentType: "sonnet",
      description: SENTINEL,
    };
    expect(telemetryRecordFor(event)).toEqual({ t: "subagent_start", agentType: "sonnet" });
  });

  it("subagent_start with route+fallbackReason (§3.10) copies both field-by-field", () => {
    const event: AgentEvent = {
      type: "subagent_start",
      toolCallId: "call-r",
      agentType: "executor",
      description: SENTINEL,
      route: "executor|codex|",
      fallbackReason: "quota",
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_start",
      agentType: "executor",
      route: "executor|codex|",
      fallbackReason: "quota",
    });
  });

  it("subagent_start route fields absent on a primary-entry run (no fallbackReason key)", () => {
    const event: AgentEvent = {
      type: "subagent_start",
      toolCallId: "call-r2",
      agentType: "executor",
      description: "d",
      route: "executor|codex|",
    };
    const record = telemetryRecordFor(event);
    expect(record).toMatchObject({ t: "subagent_start", route: "executor|codex|" });
    expect(record).not.toHaveProperty("fallbackReason");
  });

  it("subagent_start with model+engine (toolCallId + description still dropped)", () => {
    const event: AgentEvent = {
      type: "subagent_start",
      toolCallId: "call-2",
      agentType: "pb-glm-flash-builder",
      description: SENTINEL,
      model: "glm-5.3-flash",
      engine: "codex",
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_start",
      agentType: "pb-glm-flash-builder",
      model: "glm-5.3-flash",
      engine: "codex",
    });
  });

  it("subagent_end (toolCallId dropped)", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-2",
      status: "completed",
      turns: 2,
      durationMs: 300,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_end",
      status: "completed",
      turns: 2,
      durationMs: 300,
    });
  });

  // the child's ceiling ladder summary (numbers + the closed
  // refusal enum) is whitelisted onto subagent_end field-by-field — same
  // projection discipline as model/responseModel above; the ladder's own
  // free text (remaining/nextAction) never reaches this port.
  it("subagent_end with ceiling — carried field-by-field", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-3",
      status: "max_turns",
      turns: 3,
      durationMs: 500,
      ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_end",
      status: "max_turns",
      turns: 3,
      durationMs: 500,
      ceiling: { rounds: 1, grantedTurns: 1, lastRefusal: "stalled" },
    });
  });

  it("subagent_end with a ceiling that ended WITHOUT a refusal — lastRefusal key never fabricated", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-3",
      status: "completed",
      turns: 5,
      durationMs: 500,
      ceiling: { rounds: 2, grantedTurns: 3 },
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_end",
      status: "completed",
      turns: 5,
      durationMs: 500,
      ceiling: { rounds: 2, grantedTurns: 3 },
    });
    const rec = telemetryRecordFor(event);
    if (rec === null || !("ceiling" in rec) || rec.ceiling === undefined) {
      throw new Error("ceiling record missing");
    }
    expect("lastRefusal" in rec.ceiling).toBe(false);
  });

  // closes the gap where a completed child's model attribution
  // never reached telemetry at all — `model` (the REQUESTED id) and
  // `responseModel` (the provider's own claim) are now whitelisted onto
  // subagent_end, field-by-field, same as every other case in this file.
  it("subagent_end with model+responseModel (toolCallId still dropped, gap closed)", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-2",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "glm-5.3-flash",
      responseModel: "glm-5.3",
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_end",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "glm-5.3-flash",
      responseModel: "glm-5.3",
    });
  });

  it("subagent_end with model but no responseModel — a provider that reported nothing back never fabricates a claim", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-2",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "glm-5.3-flash",
    };
    const rec = telemetryRecordFor(event);
    expect(rec).toEqual({
      t: "subagent_end",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "glm-5.3-flash",
    });
    expect(rec && "responseModel" in rec).toBe(false);
  });

  it("subagent_end with model+responseModel+engine — all three whitelisted field-by-field", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-2",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "request-model",
      responseModel: "glm-5.3",
      engine: "codex",
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "subagent_end",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "request-model",
      responseModel: "glm-5.3",
      engine: "codex",
    });
  });

  it("subagent_end without engine — engine key stays absent", () => {
    const event: AgentEvent = {
      type: "subagent_end",
      toolCallId: "call-2",
      status: "completed",
      turns: 2,
      durationMs: 300,
      model: "glm-5.3-flash",
    };
    const rec = telemetryRecordFor(event);
    expect(rec && "engine" in rec).toBe(false);
  });

  it("workflow_end (toolCallId dropped)", () => {
    const event: AgentEvent = {
      type: "workflow_end",
      toolCallId: "call-3",
      status: "completed",
      completedSteps: 2,
      totalSteps: 2,
      durationMs: 500,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "workflow_end",
      status: "completed",
      completedSteps: 2,
      totalSteps: 2,
      durationMs: 500,
    });
  });

  it("workflow_step_end (toolCallId/stepId/failure/usage dropped, unlaunched copied when true, S4)", () => {
    const event: AgentEvent = {
      type: "workflow_step_end",
      toolCallId: "call-4",
      stepId: SENTINEL,
      status: "error",
      turns: 0,
      durationMs: 0,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      failure: { kind: "error", text: SENTINEL, truncated: true },
      unlaunched: true,
    };
    const rec = telemetryRecordFor(event);
    expect(rec).toEqual({
      t: "workflow_step_end",
      status: "error",
      turns: 0,
      durationMs: 0,
      unlaunched: true,
    });
    expect(rec && "stepId" in rec).toBe(false);
    expect(rec && "failure" in rec).toBe(false);
    expect(rec && "usage" in rec).toBe(false);
  });

  it("workflow_step_end without unlaunched -> key absent", () => {
    const event: AgentEvent = {
      type: "workflow_step_end",
      toolCallId: "call-5",
      stepId: "s1",
      status: "completed",
      turns: 3,
      durationMs: 500,
    };
    const rec = telemetryRecordFor(event);
    expect(rec).toEqual({ t: "workflow_step_end", status: "completed", turns: 3, durationMs: 500 });
    expect(rec && "unlaunched" in rec).toBe(false);
  });

  it("stream_retry (reason dropped)", () => {
    const event: AgentEvent = {
      type: "stream_retry",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 1000,
      reason: SENTINEL,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "stream_retry",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 1000,
    });
  });

  it("degeneration (channel/period/repeats/turn copied field-by-field)", () => {
    const event: AgentEvent = {
      type: "degeneration",
      channel: "text",
      period: 296,
      repeats: 341,
      turn: 7,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "degeneration",
      channel: "text",
      period: 296,
      repeats: 341,
      turn: 7,
    });
  });

  it("ceiling_refused (reason/turn/round copied exactly)", () => {
    const event: AgentEvent = {
      type: "ceiling_refused",
      reason: "rounds_exhausted",
      turn: 16,
      round: 4,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "ceiling_refused",
      reason: "rounds_exhausted",
      turn: 16,
      round: 4,
    });
  });

  it("ceiling_grant (numeric projection only — remaining/nextAction dropped)", () => {
    const event: AgentEvent = {
      type: "ceiling_grant",
      round: 2,
      granted: 2,
      totalGranted: 6,
      remaining: [SENTINEL],
      nextAction: SENTINEL,
    };
    const rec = telemetryRecordFor(event);
    expect(rec).toEqual({
      t: "ceiling_grant",
      round: 2,
      granted: 2,
      totalGranted: 6,
    });
    expect(rec && "remaining" in rec).toBe(false);
    expect(rec && "nextAction" in rec).toBe(false);
    expect(JSON.stringify(rec)).not.toContain(SENTINEL);
  });

  it("permission_auto_decided: classifier id, decision, latency and error PRESENCE only — reason/score/command never persisted", () => {
    const event: AgentEvent = {
      type: "permission_auto_decided",
      toolCallId: "call-1",
      toolName: "Bash",
      classifier: "command:da",
      decision: "allow",
      reason: SENTINEL,
      score: 0.9,
      latencyMs: 42,
      error: SENTINEL,
    };
    const rec = telemetryRecordFor(event);
    expect(rec).toEqual({
      t: "permission_auto_decided",
      classifier: "command:da",
      decision: "allow",
      latencyMs: 42,
      error: true,
    });
    expect(JSON.stringify(rec)).not.toContain(SENTINEL);
    expect(rec && "reason" in rec).toBe(false);
    expect(rec && "toolCallId" in rec).toBe(false);
  });

  it("permission_auto_decided without an error carries no error key", () => {
    const event: AgentEvent = {
      type: "permission_auto_decided",
      toolCallId: "call-2",
      toolName: "Bash",
      classifier: "command:da",
      decision: "ask",
      reason: "no",
      latencyMs: 3,
    };
    expect(telemetryRecordFor(event)).toEqual({
      t: "permission_auto_decided",
      classifier: "command:da",
      decision: "ask",
      latencyMs: 3,
    });
  });

  it("records classified Codex error text", () => {
    expect(telemetryRecordFor({ type: "error", error: new Error("private"), safe: { code: "codex_usage_limit", message: "Try again at 1:13 PM." } })).toEqual({ t: "error", message: "Try again at 1:13 PM." });
  });
  it("error (value dropped, presence-only)", () => {
    const event: AgentEvent = { type: "error", error: SENTINEL };
    expect(telemetryRecordFor(event)).toEqual({ t: "error" });
  });

  it("checkpoint_created (id/label dropped, presence-only)", () => {
    const event: AgentEvent = { type: "checkpoint_created", id: "chk-1", label: SENTINEL };
    expect(telemetryRecordFor(event)).toEqual({ t: "checkpoint_created" });
  });

  it("checkpoint_failed (reason dropped, presence-only)", () => {
    const event: AgentEvent = { type: "checkpoint_failed", reason: SENTINEL };
    expect(telemetryRecordFor(event)).toEqual({ t: "checkpoint_failed" });
  });
});

describe("telemetryRecordFor — unmapped variants -> null (fail-closed)", () => {
  const unmapped: AgentEvent[] = [
    { type: "start" },
    { type: "text_start", id: "1" },
    { type: "text_delta", id: "1", text: SENTINEL },
    { type: "text_end", id: "1" },
    { type: "reasoning_start", id: "1" },
    { type: "reasoning_delta", id: "1", text: SENTINEL },
    { type: "reasoning_end", id: "1" },
    { type: "tool_input_start", id: "1", toolName: "Bash" },
    { type: "tool_input_delta", id: "1", delta: SENTINEL },
    { type: "tool_input_end", id: "1" },
    { type: "tool_call", toolCall: { id: "1", name: "Bash", input: { cmd: SENTINEL } } },
    { type: "tool_execution_start", toolCallId: "1", toolName: "Bash", input: { cmd: SENTINEL } },
    { type: "turn_start", turn: 1 },
    { type: "subagent_progress", toolCallId: "1", turns: 1, toolCalls: 1, lastTool: SENTINEL },
    { type: "workflow_start", toolCallId: "1", workflow: SENTINEL, totalSteps: 2, steps: [] },
    { type: "workflow_step_start", toolCallId: "1", stepId: "s1", agentType: "sonnet" },
    {
      type: "workflow_step_progress",
      toolCallId: "1",
      stepId: "s1",
      turns: 1,
      toolCalls: 1,
      lastTool: SENTINEL,
    },
  ];

  it.each(unmapped.map((event) => [event.type, event] as const))("%s -> null", (_label, event) => {
    expect(telemetryRecordFor(event)).toBeNull();
  });

  it("a synthetic/future variant -> null (fail-closed default)", () => {
    const futureEvent = { type: "some_future_event_kind", data: SENTINEL } as unknown as AgentEvent;
    expect(telemetryRecordFor(futureEvent)).toBeNull();
  });
});

describe("telemetryRecordFor — sentinel-leak invariant across sentinel-guarded text carriers", () => {
  function assertNoLeak(event: AgentEvent): void {
    const rec = telemetryRecordFor(event);
    const serialized = JSON.stringify(rec);
    expect(serialized === undefined ? "null" : serialized).not.toContain(SENTINEL);
  }

  it("text_delta.text", () => assertNoLeak({ type: "text_delta", id: "1", text: SENTINEL }));
  it("reasoning_delta.text", () => assertNoLeak({ type: "reasoning_delta", id: "1", text: SENTINEL }));
  it("tool_execution_start.input", () =>
    assertNoLeak({ type: "tool_execution_start", toolCallId: "1", toolName: "Bash", input: SENTINEL }));
  it("tool_result.outcome.modelText", () =>
    assertNoLeak({
      type: "tool_result",
      outcome: {
        toolCallId: "1",
        toolName: "Bash",
        status: "success",
        modelText: SENTINEL,
        durationMs: 1,
      },
    }));
  it("compaction_end.error (presence-only: no engine tap transport text survives)", () =>
    assertNoLeak({
      type: "compaction_end",
      ok: false,
      preTokens: 1,
      durationMs: 1,
      error: SENTINEL,
    }));
  it("subagent_start.description", () =>
    assertNoLeak({ type: "subagent_start", toolCallId: "1", agentType: "clean-agent", description: SENTINEL }));
  it("subagent_start.description (with model+engine present)", () =>
    assertNoLeak({
      type: "subagent_start",
      toolCallId: "1",
      agentType: "clean-agent",
      description: SENTINEL,
      model: "sonnet",
      engine: "claude",
    }));
  it("checkpoint_created.label", () =>
    assertNoLeak({ type: "checkpoint_created", id: "chk-1", label: SENTINEL }));
  it("checkpoint_failed.reason", () => assertNoLeak({ type: "checkpoint_failed", reason: SENTINEL }));
  it("stream_retry.reason", () =>
    assertNoLeak({ type: "stream_retry", attempt: 1, maxAttempts: 3, delayMs: 100, reason: SENTINEL }));
  it("error.error", () => assertNoLeak({ type: "error", error: SENTINEL }));
  it("workflow_start.workflow (name)", () =>
    assertNoLeak({ type: "workflow_start", toolCallId: "1", workflow: SENTINEL, totalSteps: 1, steps: [] }));
  it("workflow_step_end.failure.text", () =>
    assertNoLeak({
      type: "workflow_step_end",
      toolCallId: "1",
      stepId: "s1",
      status: "error",
      turns: 1,
      durationMs: 10,
      failure: { kind: "error", text: SENTINEL, truncated: false },
    }));
  it("workflow_step_end.stepId", () =>
    assertNoLeak({
      type: "workflow_step_end",
      toolCallId: "1",
      stepId: SENTINEL,
      status: "completed",
      turns: 1,
      durationMs: 10,
    }));
});

describe("buildTelemetryTap", () => {
  function makeRecordingPort(): { port: TelemetryPort; records: TelemetryRecord[] } {
    const records: TelemetryRecord[] = [];
    const port: TelemetryPort = {
      record: (record) => {
        records.push(record);
      },
      status: () => ({ filePath: "/tmp/x.jsonl", written: records.length, dropped: 0 }),
      flush: async () => {},
      dispose: async () => {},
    };
    return { port, records };
  }

  it("forwards a mapped event to port.record with v/ts/session envelope + whitelist fields", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildTelemetryTap(port, "session-abc");
    tap({ type: "turn_end", turn: 1, finishReason: "stop" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ v: 1, session: "session-abc", t: "turn_end", turn: 1, finishReason: "stop" });
    expect(typeof records[0]!.ts).toBe("number");
  });

  it("does not call port.record for an unmapped event", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildTelemetryTap(port, "session-abc");
    tap({ type: "text_delta", id: "1", text: SENTINEL });
    expect(records).toHaveLength(0);
  });

  // the real writer boundary — a tap bound to a live JsonlTelemetrySink
  // lands the refusal and its paired loop_end as adjacent parseable JSONL lines.
  it("writes a ceiling_refused + paired loop_end to a real JsonlTelemetrySink file", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "anycode-telemetry-refusal-"));
    try {
      const sink = new JsonlTelemetrySink({ dir: tmpDir, fileName: "refusal.jsonl" });
      const tap = buildTelemetryTap(sink, "sess-1");
      tap({ type: "ceiling_refused", reason: "no_successful_tool_calls", turn: 3, round: 2 });
      tap({ type: "loop_end", reason: "max_turns", turns: 3 });
      await sink.dispose();

      const raw = await readFile(join(tmpDir, "refusal.jsonl"), "utf8");
      const lines = raw.split("\n").filter((l) => l.length > 0);
      expect(lines).toHaveLength(2);
      const refusal = JSON.parse(lines[0]!);
      const loopEnd = JSON.parse(lines[1]!);
      expect(refusal).toEqual({
        v: 1,
        session: "sess-1",
        t: "ceiling_refused",
        reason: "no_successful_tool_calls",
        turn: 3,
        round: 2,
        ts: expect.any(Number),
      });
      expect(typeof refusal.ts).toBe("number");
      expect(loopEnd).toMatchObject({ v: 1, session: "sess-1", t: "loop_end", reason: "max_turns", turns: 3 });
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("buildSubagentTelemetryTap", () => {
  function makeRecordingPort(): { port: TelemetryPort; records: TelemetryRecord[] } {
    const records: TelemetryRecord[] = [];
    const port: TelemetryPort = {
      record: (record) => {
        records.push(record);
      },
      status: () => ({ filePath: "/tmp/x.jsonl", written: records.length, dropped: 0 }),
      flush: async () => {},
      dispose: async () => {},
    };
    return { port, records };
  }

  it("stamps sub on a usage record", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildSubagentTelemetryTap(port, "parent-session", { agentType: "pb-glm-flash-builder" });
    tap({ type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      v: 1,
      session: "parent-session",
      sub: { agentType: "pb-glm-flash-builder" },
      t: "usage",
      totalTokens: 15,
    });
  });

  it("stamps sub on a tool record and includes model when the spawn overrode it", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildSubagentTelemetryTap(port, "parent-session", {
      agentType: "pb-claude-reviewer",
      model: "claude-sonnet5-high",
    });
    tap({
      type: "tool_result",
      outcome: { toolCallId: "c1", toolName: "Bash", status: "success", modelText: SENTINEL, durationMs: 7 },
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      sub: { agentType: "pb-claude-reviewer", model: "claude-sonnet5-high" },
      t: "tool",
      tool: "Bash",
    });
  });

  it("stamps sub on a turn_end record", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildSubagentTelemetryTap(port, "parent-session", { agentType: "explore" });
    tap({ type: "turn_end", turn: 2, finishReason: "stop" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ sub: { agentType: "explore" }, t: "turn_end", turn: 2 });
  });

  it("does not record (and so does not stamp sub) for a null-mapped event", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildSubagentTelemetryTap(port, "parent-session", { agentType: "explore" });
    tap({ type: "text_delta", id: "1", text: SENTINEL });
    expect(records).toHaveLength(0);
  });

  it("omits sub.model entirely when the spawn did not override the model", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildSubagentTelemetryTap(port, "parent-session", { agentType: "explore" });
    tap({ type: "turn_end", turn: 1, finishReason: "stop" });
    expect(records[0]).toEqual(
      expect.objectContaining({ sub: { agentType: "explore" } }),
    );
    expect((records[0] as { sub?: { model?: string } }).sub).not.toHaveProperty("model");
  });
});

describe("buildEngineTelemetryTap", () => {
  function makeRecordingPort(): { port: TelemetryPort; records: TelemetryRecord[] } {
    const records: TelemetryRecord[] = [];
    const port: TelemetryPort = {
      record: (record) => {
        records.push(record);
      },
      status: () => ({ filePath: "/tmp/x.jsonl", written: records.length, dropped: 0 }),
      flush: async () => {},
      dispose: async () => {},
    };
    return { port, records };
  }

  it("double-count pin: cumulative (100, 250) -> usage deltas (100, 150), sum 250 NOT 350 — input/output symmetric", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "engine_session_tokens", input: 80, output: 20, total: 100 });
    tap({ type: "engine_session_tokens", input: 200, output: 50, total: 250 });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100 });
    expect(records[1]).toMatchObject({ t: "usage", inputTokens: 120, outputTokens: 30, totalTokens: 150 });
    const sumTotal = records.reduce((acc, r) => acc + (r as { totalTokens?: number }).totalTokens!, 0);
    const sumInput = records.reduce((acc, r) => acc + (r as { inputTokens?: number }).inputTokens!, 0);
    const sumOutput = records.reduce((acc, r) => acc + (r as { outputTokens?: number }).outputTokens!, 0);
    expect(sumTotal).toBe(250);
    expect(sumTotal).not.toBe(350);
    expect(sumInput).toBe(200);
    expect(sumInput).not.toBe(280);
    expect(sumOutput).toBe(50);
    expect(sumOutput).not.toBe(70);
  });

  it("cache pin: cachedInput is a fourth cumulative counter recorded as a delta, never above the input delta", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "engine_session_tokens", input: 100, output: 10, total: 110, cachedInput: 60 });
    tap({ type: "engine_session_tokens", input: 300, output: 20, total: 320, cachedInput: 240 });
    tap({ type: "engine_session_tokens", input: 310, output: 30, total: 340 });
    expect(records[0]).toMatchObject({ inputTokens: 100, cachedInputTokens: 60 });
    expect(records[1]).toMatchObject({ inputTokens: 200, cachedInputTokens: 180 });
    expect("cachedInputTokens" in records[2]!).toBe(false);
    const resetOnlyCache = makeRecordingPort();
    const tap2 = buildEngineTelemetryTap(resetOnlyCache.port, "session-codex");
    tap2({ type: "engine_session_tokens", input: 100, output: 0, total: 100, cachedInput: 90 });
    tap2({ type: "engine_session_tokens", input: 110, output: 0, total: 110, cachedInput: 50 });
    expect(resetOnlyCache.records[1]).toMatchObject({ inputTokens: 10, cachedInputTokens: 10 });
  });

  it("reset pin: a symmetric drop (total 250->40, input 200->30, output 50->10) starts a new baseline for all three, none negative", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "engine_session_tokens", input: 200, output: 50, total: 250 });
    tap({ type: "engine_session_tokens", input: 30, output: 10, total: 40 });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 200, outputTokens: 50, totalTokens: 250 });
    expect(records[1]).toMatchObject({ t: "usage", inputTokens: 30, outputTokens: 10, totalTokens: 40 });
  });

  it("a compaction_end from an engine tap carries error/skipped as presence flags — the raw message never reaches the record", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({
      type: "compaction_end",
      ok: false,
      preTokens: 5_000,
      durationMs: 12,
      error: `thread/compact/start failed: ${SENTINEL}`,
    });
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records[0])).not.toContain(SENTINEL);
    expect(records[0]).toEqual({
      v: 1,
      ts: expect.any(Number),
      session: "session-codex",
      t: "compaction_end",
      ok: false,
      preTokens: 5_000,
      durationMs: 12,
      error: true,
    });
  });

  it("reset pin: total resets (250->40) while input does NOT (200->210) — each counter independent, none negative", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "engine_session_tokens", input: 200, output: 50, total: 250 });
    tap({ type: "engine_session_tokens", input: 210, output: 5, total: 40 });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 200, outputTokens: 50, totalTokens: 250 });
    // total reset (40 < 250) -> delta = 40; input NOT reset (210 >= 200) -> delta = 10; output reset (5 < 50) -> delta = 5.
    expect(records[1]).toMatchObject({ t: "usage", inputTokens: 10, outputTokens: 5, totalTokens: 40 });
    for (const r of records) {
      expect((r as { inputTokens?: number }).inputTokens).toBeGreaterThanOrEqual(0);
      expect((r as { outputTokens?: number }).outputTokens).toBeGreaterThanOrEqual(0);
      expect((r as { totalTokens?: number }).totalTokens).toBeGreaterThanOrEqual(0);
    }
  });

  it("skips a zero delta (no-op snapshot emits nothing, gated on total only)", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "engine_session_tokens", input: 80, output: 20, total: 100 });
    tap({ type: "engine_session_tokens", input: 80, output: 20, total: 100 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100 });
  });

  it("baselineFromFirstEvent:true — first snapshot emits nothing, second emits deltas for all three counters", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex-resume", { baselineFromFirstEvent: true });
    tap({ type: "engine_session_tokens", input: 800, output: 200, total: 1000 });
    expect(records).toHaveLength(0);
    tap({ type: "engine_session_tokens", input: 824, output: 206, total: 1030 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 24, outputTokens: 6, totalTokens: 30 });
  });

  it("baselineFromFirstEvent omitted (fresh boot) — first snapshot's deltas equal their totals for all three counters", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex-fresh");
    tap({ type: "engine_session_tokens", input: 40, output: 10, total: 50 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ t: "usage", inputTokens: 40, outputTokens: 10, totalTokens: 50 });
  });

  it("event carrying total without input/output -> record has totalTokens only, inputTokens/outputTokens keys absent", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    const malformed = { type: "engine_session_tokens", total: 100 } as unknown as AgentEvent;
    tap(malformed);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ t: "usage", totalTokens: 100 });
    expect(records[0]).not.toHaveProperty("inputTokens");
    expect(records[0]).not.toHaveProperty("outputTokens");
  });

  it("passes non-engine events through telemetryRecordFor unchanged, tagged with no sub", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "turn_end", turn: 1, finishReason: "stop" });
    tap({
      type: "tool_result",
      outcome: { toolCallId: "c1", toolName: "Bash", status: "success", modelText: SENTINEL, durationMs: 3 },
    });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ t: "turn_end", turn: 1 });
    expect(records[0]).not.toHaveProperty("sub");
    expect(records[1]).toMatchObject({ t: "tool", tool: "Bash" });
  });

  it("still fail-closed for an unmapped/unwhitelisted non-token event (e.g. a future variant)", () => {
    const { port, records } = makeRecordingPort();
    const tap = buildEngineTelemetryTap(port, "session-codex");
    tap({ type: "text_delta", id: "1", text: SENTINEL });
    expect(records).toHaveLength(0);
  });
});

it("records separate compactor usage and failure status without copying arbitrary fields", () => {
  const record = telemetryRecordFor({
    type: "context_usage", estimatedTokens: 100, budgetTokens: 1000, source: "provider",
    reasoningCompactorStatus: "failed",
    reasoningCompactorUsage: [{ inputTokens: 12, outputTokens: 3, totalTokens: 15 }],
  });
  expect(record).toMatchObject({
    t: "context_usage", reasoningCompactorStatus: "failed",
    reasoningCompactorUsage: [{ inputTokens: 12, outputTokens: 3, totalTokens: 15 }],
  });
});
