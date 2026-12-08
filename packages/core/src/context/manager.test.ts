/**
 * ContextManager (design §2.6, task 1.2): microcompact, provider-authoritative
 * usage estimate, threshold + circuit breaker, and transactional LLM compaction.
 *
 * Central invariant under test (risk R2): the compaction boundary NEVER splits a
 * tool_call / tool_result pair — verified by a property test over randomly
 * generated valid histories — and every failure/abort path leaves the history
 * byte-for-byte unchanged (atomic swap).
 */

import { describe, expect, it } from "vitest";
import { COMPACTION_INSTRUCTION } from "../prompts/compaction.js";
import { ContextManager, MICROCOMPACT_CLEARED_TEXT } from "./manager.js";
import { ConversationHistory, estimateMessageTokens } from "./history.js";
import { HeuristicTokenizer } from "./tokenizer.js";
import {
  DEFAULT_CONTEXT_BUDGET,
  microcompactThresholdTokens,
  type ContextBudgetConfig,
} from "./budget.js";
import { IMAGE_TOKEN_ESTIMATE } from "../types/config.js";
import type { ModelPort, ModelRequest } from "../ports/model.js";
import type { ChatMessage } from "../types/history.js";
import type { ImageAttachment } from "../types/images.js";
import type { ModelStreamEvent } from "../types/events.js";

// ---------------------------------------------------------------------------
// Scripted model ports

/** Yields a fixed script; aborts (throws AbortError) if the linked signal fires. */
class ScriptedModelPort implements ModelPort {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly events: ModelStreamEvent[]) {}
  streamText(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const { events } = this;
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

const summaryScript = (text: string): ModelStreamEvent[] => [
  { type: "start" },
  { type: "text_delta", id: "t", text },
  { type: "finish", finishReason: "stop", usage: {} },
];

const errorScript = (): ModelStreamEvent[] => [
  { type: "start" },
  { type: "error", error: new Error("model exploded") },
];

const emptyScript = (): ModelStreamEvent[] => [
  { type: "start" },
  { type: "finish", finishReason: "stop", usage: {} },
];

// ---------------------------------------------------------------------------
// History builders

const LONG_TEXT = "x".repeat(1_200);

function userMsg(text: string): ChatMessage {
  return { role: "user", content: text };
}
function assistantToolCall(id: string, name = "Read"): ChatMessage {
  return { role: "assistant", content: [{ type: "tool_call", toolCallId: id, toolName: name, input: {} }] };
}
function toolResult(id: string, text: string, name = "Read"): ChatMessage {
  return {
    role: "tool",
    content: [{ type: "tool_result", toolCallId: id, toolName: name, text, status: "success" }],
  };
}

function buildHistory(messages: ChatMessage[]): ConversationHistory {
  const history = new ConversationHistory({ tokenizer: new HeuristicTokenizer() });
  for (const message of messages) {
    history.append(message);
  }
  return history;
}

function makeManager(
  history: ConversationHistory,
  modelPort: ModelPort,
  configOverrides: Partial<ContextBudgetConfig> = {},
): ContextManager {
  return new ContextManager({
    history,
    tokenizer: new HeuristicTokenizer(),
    modelPort,
    config: { ...DEFAULT_CONTEXT_BUDGET, ...configOverrides },
  });
}

/** Snapshot of history identity + content for "unchanged" assertions. */
function snapshot(history: ConversationHistory): string {
  return JSON.stringify(history.items.map((i) => ({ id: i.id, message: i.message, kind: i.kind })));
}

// ---------------------------------------------------------------------------
// Deterministic random valid-history generation (for the property test)

/** mulberry32 seeded PRNG for reproducible property runs. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a structurally valid history: a sequence of turns, each = a user
 * message followed by zero or more (assistant tool_call(s), tool result(s))
 * rounds and an optional assistant text message. By construction every
 * tool_call is answered before the next user/assistant message.
 */
function randomValidHistory(random: () => number): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let callSeq = 0;
  const turns = 1 + Math.floor(random() * 6);
  for (let t = 0; t < turns; t += 1) {
    messages.push(userMsg(`user turn ${t} ${"q".repeat(1 + Math.floor(random() * 30))}`));
    const rounds = Math.floor(random() * 4);
    for (let r = 0; r < rounds; r += 1) {
      const nCalls = 1 + Math.floor(random() * 2);
      const ids: string[] = [];
      const callParts = [];
      for (let c = 0; c < nCalls; c += 1) {
        const id = `call-${callSeq++}`;
        ids.push(id);
        callParts.push({ type: "tool_call" as const, toolCallId: id, toolName: "Read", input: {} });
      }
      messages.push({ role: "assistant", content: callParts });
      messages.push({
        role: "tool",
        content: ids.map((id) => ({
          type: "tool_result" as const,
          toolCallId: id,
          toolName: "Read",
          text: "r".repeat(1 + Math.floor(random() * 200)),
          status: "success" as const,
        })),
      });
    }
    if (random() < 0.6) {
      messages.push({ role: "assistant", content: [{ type: "text", text: `assistant reply ${t}` }] });
    }
  }
  return messages;
}

/** True when every tool_result in the history has a preceding tool_call for the same id. */
function noOrphanToolResults(history: ConversationHistory): boolean {
  const openCalls = new Set<string>();
  for (const item of history.items) {
    if (item.message.role === "assistant") {
      for (const part of item.message.content) {
        if (part.type === "tool_call") openCalls.add(part.toolCallId);
      }
    } else if (item.message.role === "tool") {
      for (const part of item.message.content) {
        if (!openCalls.has(part.toolCallId)) return false;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------

describe("compaction bounded tail regressions", () => {
  const config = { contextWindowTokens: 100_000, outputReserveTokens: 0, compactBufferTokens: 0, compactThresholdPercent: 80, keepRecentMessages: 10 };

  it("compacts a long chain after a summary and keeps valid pairs", async () => {
    const messages: ChatMessage[] = [userMsg("old summary"), userMsg("the request")];
    for (let i = 0; i < 40; i++) messages.push(assistantToolCall(`c${i}`), toolResult(`c${i}`, "x".repeat(20_000)));
    const history = buildHistory(messages);
    history.replaceAll(history.items.map((item, i) => i === 0 ? { ...item, kind: "compact_summary" } : item));
    const port = new ScriptedModelPort(summaryScript("chain substance"));
    const manager = makeManager(history, port, config);
    const result = await manager.runCompaction({});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.postTokens).toBeLessThan(20_000);
    expect(history.items.some((item) => item.message.role === "user" && item.message.content === "the request")).toBe(true);
    expect(noOrphanToolResults(history)).toBe(true);
    expect(history.unansweredToolCallIds()).toEqual([]);
    expect(manager.breakerTripped()).toBe(false);
  });

  it("sends large recent results to the summarizer and replaces them in the tail", async () => {
    const messages: ChatMessage[] = [userMsg("request"), userMsg("continue")];
    for (let i = 0; i < 5; i++) messages.push(assistantToolCall(`c${i}`), toolResult(`c${i}`, `unique-${i}` + "x".repeat(100_000)));
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(summaryScript("findings"));
    const result = await makeManager(history, port, config).runCompaction({});
    expect(result.ok).toBe(true);
    expect(JSON.stringify(port.requests[0]!.messages)).toContain("unique-4");
    expect(JSON.stringify(history.items)).not.toContain("x".repeat(10_000));
    expect(noOrphanToolResults(history)).toBe(true);
    expect(history.unansweredToolCallIds()).toEqual([]);
  });

  it("condenses user material over one quarter of the window", async () => {
    const paste = "large-paste-" + "x".repeat(120_000);
    const history = buildHistory([userMsg("old"), userMsg(paste), assistantToolCall("c"), toolResult("c", "ok")]);
    const port = new ScriptedModelPort(summaryScript("paste substance"));
    const result = await makeManager(history, port, { ...config, keepRecentMessages: 3 }).runCompaction({});
    expect(result.ok).toBe(true);
    expect(JSON.stringify(port.requests[0]!.messages)).toContain("large-paste-");
    expect(JSON.stringify(history.items)).not.toContain("x".repeat(10_000));
    expect(history.items.some((item) => item.kind === "compaction_redacted" && item.message.role === "user")).toBe(true);
  });

  it("preserves signed current-turn thinking and the latest tool call", async () => {
    const messages: ChatMessage[] = [userMsg("work")];
    for (let i = 0; i < 12; i++) messages.push(assistantToolCall(`old${i}`), toolResult(`old${i}`, "small"));
    const last: ChatMessage = { role: "assistant", content: [
      { type: "reasoning", text: "thinking ".repeat(1500), providerMetadata: { anthropic: { signature: "signed" } } },
      { type: "text", text: "answer ".repeat(12_000) },
      { type: "tool_call", toolCallId: "last", toolName: "Read", input: {} },
    ] };
    messages.push(last, toolResult("last", "fresh result"));
    const history = buildHistory(messages);
    expect((await makeManager(history, new ScriptedModelPort(summaryScript("summary")), config).runCompaction({})).ok).toBe(true);
    const restored = history.items.find((item) => item.message.role === "assistant" && item.message.content.some((part) => part.type === "tool_call" && part.toolCallId === "last"))!;
    expect(restored.message).toEqual(last);
    if (restored.message.role === "assistant") expect(restored.message.content[0]).toMatchObject({ type: "reasoning", providerMetadata: { anthropic: { signature: "signed" } } });
    expect(history.unansweredToolCallIds()).toEqual([]);
  });

  it("bounds the summarizer request near a full context window", async () => {
    const messages: ChatMessage[] = [userMsg("request")];
    for (let i = 0; i < 8; i++) messages.push(assistantToolCall(`c${i}`), toolResult(`c${i}`, "x".repeat(30_000)));
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(summaryScript("summary"));
    const cfg = { ...config, contextWindowTokens: 70_000, outputReserveTokens: 10_000 };
    const manager = makeManager(history, port, cfg);
    expect(manager.estimate().tokens).toBeGreaterThan(60_000);
    expect((await manager.runCompaction({})).ok).toBe(true);
    const tokenizer = new HeuristicTokenizer();
    const size = port.requests[0]!.messages.reduce((sum, msg) => sum + estimateMessageTokens(tokenizer, msg), 0);
    expect(size).toBeLessThanOrEqual(50_000);
  });

  it("trims a token-heavy tail even when results are small", async () => {
    const messages: ChatMessage[] = [userMsg("request")];
    for (let i = 0; i < 12; i++) messages.push({ role: "assistant", content: [{ type: "tool_call", toolCallId: `c${i}`, toolName: "Write", input: { content: "z".repeat(20_000) } }] }, toolResult(`c${i}`, "ok"));
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("summary")), config);
    const result = await manager.runCompaction({});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.postTokens).toBeLessThan(16_200);
    expect(history.unansweredToolCallIds()).toEqual([]);
    expect(noOrphanToolResults(history)).toBe(true);
  });

  it("keeps moderate fresh results intact when the tail fits", async () => {
    const text = "data".repeat(3000);
    const history = buildHistory([userMsg("old"), userMsg("new"), assistantToolCall("c"), toolResult("c", text)]);
    const result = await makeManager(history, new ScriptedModelPort(summaryScript("summary")), { ...config, keepRecentMessages: 3 }).runCompaction({});
    expect(result.ok).toBe(true);
    expect(JSON.stringify(history.items)).toContain(text);
  });

  it("shortens an older result before a larger fresh result", async () => {
    const old = "o".repeat(9_000), fresh = "f".repeat(13_000);
    const history = buildHistory([userMsg("old"), userMsg("current"), assistantToolCall("old"), toolResult("old", old), assistantToolCall("fresh"), toolResult("fresh", fresh)]);
    expect((await makeManager(history, new ScriptedModelPort(summaryScript("summary")), { ...config, contextWindowTokens: 35_000, keepRecentMessages: 4 }).runCompaction({})).ok).toBe(true);
    const text = JSON.stringify(history.items);
    expect(text).not.toContain(old);
    expect(text).toContain(fresh);
  });

  it("keeps a head and tail excerpt when the fresh result does not fit", async () => {
    const fresh = "FRESH_HEAD" + "x".repeat(100_000) + "FRESH_END";
    const history = buildHistory([userMsg("old"), userMsg("current"), assistantToolCall("fresh", "Bash"), toolResult("fresh", fresh, "Bash")]);
    expect((await makeManager(history, new ScriptedModelPort(summaryScript("summary")), { ...config, contextWindowTokens: 20_000, keepRecentMessages: 3 }).runCompaction({})).ok).toBe(true);
    const text = JSON.stringify(history.items);
    expect(text).toContain("FRESH_HEAD");
    expect(text).toContain("FRESH_END");
    expect(text).toContain("do not re-run unless needed");
    expect(text).not.toContain(fresh);
  });

  it("searches forward past a summary on a short pressured history", async () => {
    const history = buildHistory([userMsg("summary"), userMsg("request"), assistantToolCall("c"), toolResult("c", "x".repeat(20_000))]);
    history.replaceAll(history.items.map((item, i) => i === 0 ? { ...item, kind: "compact_summary" } : item));
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("summary")), { ...config, contextWindowTokens: 5_000 });
    expect(manager.shouldAutoCompact()).toBe(true);
    expect((await manager.runCompaction({})).ok).toBe(true);
  });

  it("trips the breaker on the next check if a successful auto swap left pressure", async () => {
    const history = buildHistory([userMsg("old"), userMsg("x".repeat(20_000)), assistantToolCall("c"), toolResult("c", "ok")]);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("s".repeat(15_000))), { ...config, contextWindowTokens: 5_000, keepRecentMessages: 2 });
    expect(manager.shouldAutoCompact()).toBe(true);
    const result = await manager.runCompaction({});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.postTokens).toBeGreaterThanOrEqual(4_000);
    expect(manager.shouldAutoCompact()).toBe(false);
    expect(manager.breakerTripped()).toBe(true);
    expect(manager.compactionStalled()).toBe(true);
  });
});

describe("ContextManager.estimate / noteUsage", () => {
  it("uses the pure local estimate before any provider usage is recorded", () => {
    const history = buildHistory([userMsg("hello there friend")]);
    const manager = makeManager(history, new ScriptedModelPort([]));
    const est = manager.estimate();
    expect(est.source).toBe("estimate");
    expect(est.tokens).toBe(history.totalTokenEstimate());
  });

  it("provider usage overrides the estimate and becomes the baseline", () => {
    const history = buildHistory([userMsg("hello there friend")]);
    const manager = makeManager(history, new ScriptedModelPort([]));

    manager.noteUsage({ inputTokens: 5_000 });
    const afterNote = manager.estimate();
    expect(afterNote.source).toBe("provider");
    expect(afterNote.tokens).toBe(5_000);

    // A new message adds only its estimated delta on top of the provider anchor.
    const item = history.append(userMsg("another message"));
    const afterAppend = manager.estimate();
    expect(afterAppend.source).toBe("provider");
    expect(afterAppend.tokens).toBe(5_000 + (item.tokenEstimate ?? 0));
  });

  it("ignores usage without a numeric inputTokens", () => {
    const history = buildHistory([userMsg("hello")]);
    const manager = makeManager(history, new ScriptedModelPort([]));
    manager.noteUsage({ outputTokens: 42 });
    expect(manager.estimate().source).toBe("estimate");
  });
});

describe("ContextManager.maybeMicrocompact", () => {
  it("keeps a read-heavy low-pressure history untouched across repeated calls", () => {
    const messages: ChatMessage[] = [userMsg("implement the requested slice")];
    for (let i = 0; i < 12; i += 1) {
      messages.push(assistantToolCall(`read-${i}`));
      messages.push(toolResult(`read-${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]));
    const before = snapshot(history);

    expect(manager.estimate().tokens).toBeLessThan(microcompactThresholdTokens(DEFAULT_CONTEXT_BUDGET));
    for (let i = 0; i < 100; i += 1) {
      expect(manager.maybeMicrocompact()).toBeNull();
    }
    expect(snapshot(history)).toBe(before);
  });

  it("clears tool results older than the most recent N and keeps structure intact", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 5,
      microcompactMinSavingsTokens: 256,
    });
    manager.noteUsage({ inputTokens: 150_000 });

    const before = history.items.length;
    const result = manager.maybeMicrocompact();

    expect(result).not.toBeNull();
    // 8 tool items, keep 5 -> clear the oldest 3.
    expect(result!.clearedToolResults).toBe(3);
    expect(result!.savedTokens).toBeGreaterThanOrEqual(256);

    // No messages deleted; pairs still intact.
    expect(history.items.length).toBe(before);
    expect(history.unansweredToolCallIds()).toEqual([]);

    const toolItems = history.items.filter((i) => i.message.role === "tool");
    const clearedTexts = toolItems.slice(0, 3);
    const keptTexts = toolItems.slice(3);
    for (const item of clearedTexts) {
      expect(item.kind).toBe("microcompact_cleared");
      expect((item.message as { content: Array<{ text: string }> }).content[0]!.text).toBe(
        MICROCOMPACT_CLEARED_TEXT,
      );
    }
    for (const item of keptTexts) {
      expect((item.message as { content: Array<{ text: string }> }).content[0]!.text).toBe(LONG_TEXT);
    }
  });

  it("is idempotent — a second pass finds nothing new to clear", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 5,
    });
    manager.noteUsage({ inputTokens: 150_000 });

    expect(manager.maybeMicrocompact()).not.toBeNull();
    expect(manager.maybeMicrocompact()).toBeNull();
  });

  it("returns null (history untouched) when there are too few tool results", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 4; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 5,
    });
    manager.noteUsage({ inputTokens: 150_000 });
    const before = snapshot(history);
    expect(manager.maybeMicrocompact()).toBeNull();
    expect(snapshot(history)).toBe(before);
  });

  it("returns null when clearing would not save the minimum tokens", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, "ok"));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 5,
      microcompactMinSavingsTokens: 256,
    });
    manager.noteUsage({ inputTokens: 150_000 });
    const before = snapshot(history);
    expect(manager.maybeMicrocompact()).toBeNull();
    expect(snapshot(history)).toBe(before);
  });

  it("strips the image payload of cleared tool results and counts it in savedTokens (design §2-C4/R9)", () => {
    const img = (): ImageAttachment => ({ mediaType: "image/png", data: "AAAA", sourcePath: "/x.png" });
    const imageToolResult = (id: string, text: string): ChatMessage => ({
      role: "tool",
      content: [
        { type: "tool_result", toolCallId: id, toolName: "Read", text, status: "success", images: [img(), img()] },
      ],
    });
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(imageToolResult(`c${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 5,
      microcompactMinSavingsTokens: 256,
    });
    manager.noteUsage({ inputTokens: 150_000 });

    const result = manager.maybeMicrocompact();
    expect(result).not.toBeNull();
    expect(result!.clearedToolResults).toBe(3);
    // 3 cleared items × 2 images each = 6 images freed, plus the text delta.
    expect(result!.savedTokens).toBeGreaterThanOrEqual(6 * IMAGE_TOKEN_ESTIMATE);

    const toolItems = history.items.filter((i) => i.message.role === "tool");
    const cleared = toolItems.slice(0, 3);
    const kept = toolItems.slice(3);
    for (const item of cleared) {
      // The images key must be structurally gone (destructuring exclusion, not spread-over).
      expect(JSON.stringify(item.message)).not.toContain("images");
      expect(item.kind).toBe("microcompact_cleared");
    }
    for (const item of kept) {
      expect(JSON.stringify(item.message)).toContain("images");
    }
  });

  it(
    "microcompact clears text and images but leaves `presentation` untouched " +
      "(slice S1 W3, CUT-S1 §3 W3 item 4)",
    () => {
      const img = (): ImageAttachment => ({ mediaType: "image/png", data: "AAAA", sourcePath: "/x.png" });
      const presentation = {
        subagent: {
          kind: "subagent" as const,
          version: 1 as const,
          target: { kind: "inline" as const },
          identity: { agentType: "explore", description: "d", model: null, engine: null },
          counters: { turns: 1, toolCalls: 1, lastTool: "Bash" },
          activity: { entries: [{ toolName: "Bash", summary: "echo hi" }], dropped: 0 },
          final: { status: "completed" as const, durationMs: 5 },
        },
      };
      const presentationToolResult = (id: string, text: string): ChatMessage => ({
        role: "tool",
        content: [
          {
            type: "tool_result",
            toolCallId: id,
            toolName: "Agent",
            text,
            status: "success",
            images: [img()],
            presentation,
          },
        ],
      });
      const messages: ChatMessage[] = [userMsg("go")];
      for (let i = 0; i < 8; i += 1) {
        messages.push(assistantToolCall(`c${i}`));
        messages.push(presentationToolResult(`c${i}`, LONG_TEXT));
      }
      const history = buildHistory(messages);
      const manager = makeManager(history, new ScriptedModelPort([]), {
        microcompactKeepRecentToolResults: 5,
        microcompactMinSavingsTokens: 256,
      });
      manager.noteUsage({ inputTokens: 150_000 });

      const result = manager.maybeMicrocompact();
      expect(result).not.toBeNull();
      expect(result!.clearedToolResults).toBe(3);

      const toolItems = history.items.filter((i) => i.message.role === "tool");
      const cleared = toolItems.slice(0, 3);
      const kept = toolItems.slice(3);
      for (const item of cleared) {
        const part = (item.message as unknown as { content: Array<Record<string, unknown>> }).content[0]!;
        expect(part.text).toBe(MICROCOMPACT_CLEARED_TEXT);
        expect("images" in part).toBe(false);
        // presentation is NOT cleared alongside text/images — the persisted
        // card survives a microcompact of its own paired tool_result.
        expect(part.presentation).toEqual(presentation);
        expect(item.kind).toBe("microcompact_cleared");
      }
      for (const item of kept) {
        const part = (item.message as unknown as { content: Array<Record<string, unknown>> }).content[0]!;
        expect(part.text).toBe(LONG_TEXT);
        expect(part.presentation).toEqual(presentation);
      }
    },
  );

  it("fires at the threshold and stays idle one token below it", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, LONG_TEXT));
    }
    const threshold = microcompactThresholdTokens(DEFAULT_CONTEXT_BUDGET);

    const atHistory = buildHistory(messages);
    const at = makeManager(atHistory, new ScriptedModelPort([]));
    at.noteUsage({ inputTokens: threshold });
    expect(at.maybeMicrocompact()).not.toBeNull();

    const belowHistory = buildHistory(messages);
    const below = makeManager(belowHistory, new ScriptedModelPort([]));
    below.noteUsage({ inputTokens: threshold - 1 });
    const before = snapshot(belowHistory);
    expect(below.maybeMicrocompact()).toBeNull();
    expect(snapshot(belowHistory)).toBe(before);
  });

  it("uses a replacement budget configuration on the next microcompact call", () => {
    const messages: ChatMessage[] = [userMsg("go")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`c${i}`));
      messages.push(toolResult(`c${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      contextWindowTokens: 200_000,
      outputReserveTokens: 0,
    });

    expect(manager.maybeMicrocompact()).toBeNull();
    manager.setBudgetConfig({
      ...DEFAULT_CONTEXT_BUDGET,
      contextWindowTokens: 1_000,
      outputReserveTokens: 0,
    });
    expect(manager.maybeMicrocompact()).not.toBeNull();
  });

  it("uses the pure local estimate after compaction resets the provider anchor", async () => {
    const messages: ChatMessage[] = [userMsg("old context")];
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`old-${i}`));
      messages.push(toolResult(`old-${i}`, LONG_TEXT));
    }
    messages.push(userMsg("recent context"));
    for (let i = 0; i < 8; i += 1) {
      messages.push(assistantToolCall(`recent-${i}`));
      messages.push(toolResult(`recent-${i}`, LONG_TEXT));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("summary")), {
      contextWindowTokens: 20_000,
      outputReserveTokens: 0,
      keepRecentMessages: 17,
    });
    manager.noteUsage({ inputTokens: 19_000 });

    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(manager.estimate().source).toBe("estimate");
    expect(manager.maybeMicrocompact()).toBeNull();

    for (let i = 0; i < 6; i += 1) {
      history.append(assistantToolCall(`new-${i}`));
      history.append(toolResult(`new-${i}`, LONG_TEXT));
    }
    history.append(userMsg("x".repeat(100_000)));
    expect(manager.maybeMicrocompact()).not.toBeNull();
  });
});

describe("reasoning parts under context pressure (GitHub #41)", () => {
  const source = { transport: "anthropic-messages", baseUrl: "http://z", model: "glm-5.3" };
  function thinkingCall(id: string, thought = LONG_TEXT): ChatMessage {
    return {
      role: "assistant",
      content: [
        { type: "reasoning", text: thought, providerMetadata: { anthropic: { signature: `sig-${id}` } }, source },
        { type: "tool_call", toolCallId: id, toolName: "Read", input: {} },
      ],
    };
  }

  it("microcompact strips old turns' reasoning but keeps the current turn's", () => {
    const messages: ChatMessage[] = [userMsg("old turn")];
    for (let i = 0; i < 6; i += 1) {
      messages.push(thinkingCall(`old${i}`));
      messages.push(toolResult(`old${i}`, LONG_TEXT));
    }
    messages.push(userMsg("current turn"));
    messages.push(thinkingCall("cur"));
    messages.push(toolResult("cur", "short"));
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort([]), {
      microcompactKeepRecentToolResults: 2,
      microcompactMinSavingsTokens: 256,
    });
    manager.noteUsage({ inputTokens: 150_000 });

    expect(manager.maybeMicrocompact()).not.toBeNull();

    const assistants = history.items.filter((item) => item.message.role === "assistant");
    const hasReasoning = assistants.map((item) =>
      item.message.role === "assistant" && item.message.content.some((part) => part.type === "reasoning"));
    expect(hasReasoning).toEqual([false, false, false, false, false, false, true]);
    expect(history.unansweredToolCallIds()).toEqual([]);
    // Estimates follow the rewrite.
    const stripped = assistants[0]!;
    expect(stripped.tokenEstimate).toBe(new HeuristicTokenizer().count("Read {}"));
  });

  it("compaction does not send old reasoning to the summarizer", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 4; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(thinkingCall(`c${t}`, `secret thought ${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const port = new ScriptedModelPort(summaryScript("CONDENSED"));
    const manager = makeManager(buildHistory(messages), port, { keepRecentMessages: 3 });

    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(JSON.stringify(port.requests[0]!.messages)).not.toContain("secret thought");
  });
});

describe("ContextManager.shouldAutoCompact", () => {
  const tightConfig: Partial<ContextBudgetConfig> = {
    contextWindowTokens: 1_000,
    outputReserveTokens: 0,
    compactThresholdPercent: 50,
    compactBufferTokens: 0,
  };
  // effectiveWindow = 1_000; threshold = 500.

  it("is false below the threshold and true at/above it", () => {
    const small = buildHistory([userMsg("short")]);
    expect(makeManager(small, new ScriptedModelPort([]), tightConfig).shouldAutoCompact()).toBe(false);

    const big = buildHistory([userMsg("x".repeat(4_000)), userMsg("tail")]);
    expect(makeManager(big, new ScriptedModelPort([]), { ...tightConfig, keepRecentMessages: 1 }).shouldAutoCompact()).toBe(true);
  });

  it("stays false once the circuit breaker has tripped", async () => {
    // Over threshold, but three consecutive failures disable compaction.
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      messages.push(userMsg("x".repeat(400)));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort(errorScript()), {
      ...tightConfig,
      keepRecentMessages: 2,
      maxConsecutiveCompactionFailures: 3,
    });

    expect(manager.shouldAutoCompact()).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      const res = await manager.runCompaction({});
      expect(res.ok).toBe(false);
    }
    expect(manager.shouldAutoCompact()).toBe(false);
  });
});

describe("ContextManager.runCompaction — success", () => {
  it("replaces the prefix with a compact_summary user item and keeps the tail", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    const originalIds = history.items.map((i) => i.id);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("CONDENSED")), {
      keepRecentMessages: 4,
    });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(true);
    const first = history.items[0]!;
    expect(first.kind).toBe("compact_summary");
    expect(first.message.role).toBe("user");
    expect((first.message as { content: string }).content).toContain("CONDENSED");

    // The tail after the summary is an exact suffix of the original history and
    // starts at a user or assistant block (never at a tool result).
    const tailIds = history.items.slice(1).map((i) => i.id);
    expect(tailIds).toEqual(originalIds.slice(originalIds.length - tailIds.length));
    expect(["user", "assistant"]).toContain(history.items[1]!.message.role);
    expect(history.unansweredToolCallIds()).toEqual([]);

    if (result.ok) {
      expect(result.postTokens).toBeLessThan(result.preTokens);
    }
  });

  it("reports what the swap left behind: the installed summary, its item id, the prompt and the model (GitHub #36)", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    const port = Object.assign(new ScriptedModelPort(summaryScript("CONDENSED")), { modelId: "glm-5.3" });
    const manager = makeManager(history, port, { keepRecentMessages: 4 });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The result describes the very item the swap installed — the durable link
    // a transcript row follows, not a second copy of the text that could drift.
    const installed = history.items[0]!;
    expect(installed.kind).toBe("compact_summary");
    expect(result.summaryItemId).toBe(installed.id);
    expect(result.summary).toBe(installed.message.content);
    expect(result.summary).toContain("CONDENSED");
    // The prompt is the instruction core actually sent, and the model id is the
    // constructed port's identity (not a provider claim about the response).
    expect(result.prompt).toBe(COMPACTION_INSTRUCTION);
    expect(port.requests[0]!.messages.at(-1)).toEqual({ role: "user", content: COMPACTION_INSTRUCTION });
    expect(result.model).toBe("glm-5.3");
  });

  it("a port with no model id leaves the model field off instead of inventing one (GitHub #36)", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("S")), { keepRecentMessages: 4 });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model).toBeUndefined();
  });

  it("a FAILED summarization call still names the model that was asked (GitHub #36 review)", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    // The port identifies itself before the call; a failed call must not lose
    // that fact — the row would otherwise show a duration and no model.
    const port = Object.assign(new ScriptedModelPort(errorScript()), { modelId: "glm-5.3" });
    const manager = makeManager(history, port, { keepRecentMessages: 4 });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ prompt: COMPACTION_INSTRUCTION, model: "glm-5.3" });
    expect("summary" in result).toBe(false);
  });

  it("a refused (skipped) compaction still reports the prompt it would have sent, and never a summary (GitHub #36)", async () => {
    const history = buildHistory([userMsg("only one turn")]);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("S")), { keepRecentMessages: 10 });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ prompt: COMPACTION_INSTRUCTION });
    expect("summary" in result).toBe(false);
  });

  it("skips (ok:false) without a breaker hit when the prefix is empty", async () => {    const history = buildHistory([userMsg("only one turn")]);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("S")), {
      keepRecentMessages: 10,
    });
    const before = snapshot(history);

    const result = await manager.runCompaction({});
    expect(result.ok).toBe(false);
    // UI audit v0.0.49 §C3: the reason is a plain sentence for a human, and the
    // outcome is marked as a structural no-op — consumers must not have to
    // parse the wording to tell it apart from a failed attempt.
    expect(result).toMatchObject({
      skipped: true,
      error: "Nothing to compact yet — the conversation is too short",
    });
    // History untouched and the model was never called.
    expect(snapshot(history)).toBe(before);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(0);
  });

  it("a single-steer session (only user item at index 0) compacts with the tail starting at an assistant item", async () => {
    const messages: ChatMessage[] = [userMsg("the one brief")];
    for (let t = 0; t < 8; t += 1) {
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t} ${"x".repeat(200)}`));
    }
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(summaryScript("CONDENSED"));
    const manager = makeManager(history, port, { keepRecentMessages: 4 });
    const before = history.items;

    const result = await manager.runCompaction({});

    // The old boundary rule found only the index-0 user item and returned a
    // skipped ok:false, so an auto compaction under pressure no-oped every turn.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(port.requests).toHaveLength(1);
    expect(port.requests[0]!.messages.at(-1)).toEqual({ role: "user", content: COMPACTION_INSTRUCTION });
    expect(history.items[0]!.kind).toBe("compact_summary");
    // The verbatim tail is an exact suffix of the old history and starts at an
    // assistant item, so its tool results stay with it.
    const tail = history.items.slice(1);
    expect(tail).toEqual([before[0], ...before.slice(13)]);
    expect(tail[1]!.message.role).toBe("assistant");
    expect(history.unansweredToolCallIds()).toEqual([]);
  });

  it("a structural skip under compaction pressure counts as a breaker failure", async () => {
    // A summary-only prefix (nothing new to summarize) on a history longer
    // than the keep-recent window, above the compaction threshold on a tight
    // window: the skip would repeat on every turn while nothing else shrinks
    // the context, so it counts toward the breaker instead of benignly
    // no-oping.
    const history = buildHistory([userMsg("seed")]);
    history.replaceAll(
      [0, 1, 2, 3].map((i) => ({
        id: globalThis.crypto.randomUUID(),
        createdAt: Date.now(),
        message: userMsg(`summary ${i} ${"x".repeat(2_000)}`),
        tokenEstimate: 600,
        kind: "compact_summary" as const,
      })),
    );
    const port = new ScriptedModelPort(summaryScript("SHOULD NOT RUN"));
    const manager = makeManager(history, port, {
      keepRecentMessages: 2,
      contextWindowTokens: 2_000,
      outputReserveTokens: 100,
      compactBufferTokens: 100,
    });

    for (let i = 0; i < 3; i += 1) {
      const result = await manager.runCompaction({});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        // Under pressure the skip is a real failure: no benign flag, a human
        // reason, and the model was never called.
        expect(result.skipped).toBeUndefined();
        expect(result.error).toBe("compaction skipped but the context is still above the compaction threshold");
      }
    }
    expect(port.requests).toHaveLength(0);
    expect(manager.breakerTripped()).toBe(true);
    expect(manager.shouldAutoCompact()).toBe(false);
  });

  it("a structural skip under pressure on a manual /compact stays benign and never feeds the breaker", async () => {
    // Same shape as the auto case above (summary-only prefix, above the
    // threshold), but the caller is the user's own /compact: a structural
    // no-op there must not trip the breaker — the user pressing it three
    // times would otherwise disable auto-compaction for the whole session.
    const history = buildHistory([userMsg("seed")]);
    history.replaceAll(
      [0, 1, 2, 3].map((i) => ({
        id: globalThis.crypto.randomUUID(),
        createdAt: Date.now(),
        message: userMsg(`summary ${i} ${"x".repeat(2_000)}`),
        tokenEstimate: 600,
        kind: "compact_summary" as const,
      })),
    );
    const port = new ScriptedModelPort(summaryScript("SHOULD NOT RUN"));
    const manager = makeManager(history, port, {
      keepRecentMessages: 2,
      contextWindowTokens: 2_000,
      outputReserveTokens: 100,
      compactBufferTokens: 100,
    });

    for (let i = 0; i < 3; i += 1) {
      const result = await manager.runCompaction({ trigger: "manual" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.skipped).toBe(true);
        expect(result.error).toBe("Nothing to compact yet — the earlier conversation is already summarized");
      }
    }
    expect(port.requests).toHaveLength(0);
    expect(manager.breakerTripped()).toBe(false);
    expect(manager.shouldAutoCompact()).toBe(true);
  });

  it("compacts a short history when token pressure exceeds the threshold", async () => {
    const history = buildHistory([
      userMsg("one brief"),
      assistantToolCall("c0"),
      toolResult("c0", "x".repeat(7_000)),
    ]);
    const port = new ScriptedModelPort(summaryScript("SHOULD NOT RUN"));
    const manager = makeManager(history, port, {
      contextWindowTokens: 2_000,
      outputReserveTokens: 100,
      compactBufferTokens: 100,
    });

    expect(manager.shouldAutoCompact()).toBe(true);
    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(port.requests).toHaveLength(1);
    expect(manager.breakerTripped()).toBe(false);
  });

  it("repeated compaction of a summary-only prefix skips the model call entirely", async () => {
    const messages: ChatMessage[] = [
      userMsg("turn 0"),
      assistantToolCall("c0"),
      toolResult("c0", "result 0"),
      userMsg("turn 1"),
      assistantToolCall("c1"),
      toolResult("c1", "result 1"),
      userMsg("turn 2"),
      assistantToolCall("c2"),
      toolResult("c2", "result 2"),
      userMsg("turn 3"),
    ];
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(summaryScript("CONDENSED"));
    const manager = makeManager(history, port, { keepRecentMessages: 4 });

    // First compaction produces the real post-compaction state: the history
    // starts with a genuine compact_summary item.
    const first = await manager.runCompaction({});
    expect(first.ok).toBe(true);
    expect(history.items[0]!.kind).toBe("compact_summary");
    const afterFirst = snapshot(history);

    // len=5, boundary=1 => the prefix is exactly [compact_summary]: a repeated
    // /compact must be a structural no-op, not a model call.
    for (let i = 0; i < 2; i += 1) {
      const result = await manager.runCompaction({});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("already summarized");
        // Structural no-op, same as the empty-prefix case (UI audit v0.0.49 §C3).
        expect(result.skipped).toBe(true);
      }
    }
    expect(port.requests.length).toBe(1);
    expect(snapshot(history)).toBe(afterFirst);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(0);
  });

  it("nonzero failure counter is preserved across repeated summary-only compaction no-ops", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 8; t += 1) {
      messages.push(userMsg(`q ${t} ${"x".repeat(120)}`));
      messages.push(userMsg(`r ${t} ${"x".repeat(120)}`));
    }
    const history = buildHistory(messages);
    const requests: ModelRequest[] = [];
    let calls = 0;
    const flakyPort: ModelPort = {
      streamText: (request: ModelRequest) => {
        requests.push(request);
        const events = calls < 2 ? errorScript() : summaryScript("SHOULD NOT RUN");
        calls += 1;
        const signal = request.abortSignal;
        return (async function* () {
          for (const event of events) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            yield event;
          }
        })();
      },
    };
    const manager = makeManager(history, flakyPort, { keepRecentMessages: 4 });

    // Seed a nonzero breaker counter with two real (failing) compactions; the
    // failures are atomic, so the history is untouched by them.
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(2);
    const beforeInstall = snapshot(history);

    // Install the summary-only prefix through the public history API: a third
    // (successful) compaction would reset the counter, so use replaceAll here.
    history.replaceAll([
      {
        id: globalThis.crypto.randomUUID(),
        createdAt: Date.now(),
        message: userMsg("Summary of earlier turns"),
        tokenEstimate: 20,
        kind: "compact_summary",
      },
      ...history.items.slice(-4),
    ]);
    const afterInstall = snapshot(history);
    expect(afterInstall).not.toBe(beforeInstall);

    // Repeated /compact no-ops must skip the model and NOT touch the failure
    // counter — a summary-only prefix skip is a no-op, not a breaker heal.
    for (let i = 0; i < 3; i += 1) {
      const result = await manager.runCompaction({});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("already summarized");
      }
    }
    expect(requests.length).toBe(2);
    expect(snapshot(history)).toBe(afterInstall);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(2);
  });

  it("a fresh prefix containing non-summary items still compacts (regression guard)", async () => {
    const messages: ChatMessage[] = [
      userMsg("turn 0"),
      assistantToolCall("c0"),
      toolResult("c0", "result 0"),
      userMsg("turn 1"),
      assistantToolCall("c1"),
      toolResult("c1", "result 1"),
      userMsg("turn 2"),
      assistantToolCall("c2"),
      toolResult("c2", "result 2"),
      userMsg("turn 3"),
    ];
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(summaryScript("CONDENSED"));
    const manager = makeManager(history, port, { keepRecentMessages: 4 });

    expect((await manager.runCompaction({})).ok).toBe(true);

    history.append(userMsg("new turn"));
    history.append({ role: "assistant", content: [{ type: "text", text: "new reply" }] });
    // One more user message moves the boundary past the old compact_summary so
    // the prefix is [summary, ...older tail items] — non-empty and mixed.
    history.append(userMsg("one more turn"));

    const result = await manager.runCompaction({});
    expect(result.ok).toBe(true);
    expect(port.requests.length).toBe(2);
    expect(history.items[0]!.kind).toBe("compact_summary");
  });
});

describe("ContextManager.runCompaction — atomic on failure/abort", () => {
  const longMessages = (): ChatMessage[] => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    return messages;
  };

  it("leaves history unchanged on a model error", async () => {
    const history = buildHistory(longMessages());
    const before = snapshot(history);
    const manager = makeManager(history, new ScriptedModelPort(errorScript()), {
      keepRecentMessages: 4,
    });

    const result = await manager.runCompaction({});
    expect(result.ok).toBe(false);
    expect(snapshot(history)).toBe(before);
  });

  it("redacts a compaction model error into a safe message — no secret reaches result.error/compaction_end.error (W7b-FIX #2)", async () => {
    const poisonedScript: ModelStreamEvent[] = [
      { type: "start" },
      { type: "error", error: new Error("HTTP 500 Authorization: Bearer sk-test") },
    ];
    const history = buildHistory(longMessages());
    const manager = makeManager(history, new ScriptedModelPort(poisonedScript), { keepRecentMessages: 4 });

    const result = await manager.runCompaction({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toContain("sk-test");
      expect(result.error).toBe("request failed");
    }
  });

  it("leaves history unchanged on an empty summary", async () => {
    const history = buildHistory(longMessages());
    const before = snapshot(history);
    const manager = makeManager(history, new ScriptedModelPort(emptyScript()), {
      keepRecentMessages: 4,
    });

    const result = await manager.runCompaction({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("empty");
    }
    expect(snapshot(history)).toBe(before);
  });

  it("leaves history unchanged when the turn signal aborts the compaction", async () => {
    const history = buildHistory(longMessages());
    const before = snapshot(history);
    // Port ignores the signal and would produce text; the manager must detect the
    // pre-aborted turn signal and refuse to apply the swap.
    const abortingPort: ModelPort = {
      streamText: () =>
        (async function* () {
          yield { type: "text_delta", id: "t", text: "half a summary" } as ModelStreamEvent;
        })(),
    };
    const controller = new AbortController();
    controller.abort();
    const manager = makeManager(history, abortingPort, { keepRecentMessages: 4 });

    const result = await manager.runCompaction({ signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(snapshot(history)).toBe(before);
  });

  it("resets the failure counter after a successful compaction", async () => {
    const history = buildHistory(longMessages());
    // Two failures, then a success -> breaker counter back to 0.
    let calls = 0;
    const flakyPort: ModelPort = {
      streamText: (request: ModelRequest) => {
        const events = calls < 2 ? errorScript() : summaryScript("OK");
        calls += 1;
        const signal = request.abortSignal;
        return (async function* () {
          for (const event of events) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            yield event;
          }
        })();
      },
    };
    const manager = makeManager(history, flakyPort, { keepRecentMessages: 4 });

    expect((await manager.runCompaction({})).ok).toBe(false);
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(2);
    expect((await manager.runCompaction({})).ok).toBe(true);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(0);
  });
});

describe("ContextManager.runCompaction — manual failures never feed the breaker", () => {
  // Six heavy turns on a tight window: every failure below is a real
  // summarizing attempt (no structural skip), the context sits ABOVE the
  // compaction threshold exactly as in the auto path (shouldAutoCompact true),
  // and the failure ceiling sits at the default 3.
  const tightWindow = {
    keepRecentMessages: 4,
    contextWindowTokens: 2_000,
    outputReserveTokens: 100,
    compactBufferTokens: 100,
  };
  const longMessages = (): ChatMessage[] => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, "x".repeat(1_200)));
    }
    return messages;
  };

  /** Port failing the first `failures` calls with `failingScript`, then summarizing successfully. */
  const flakyPort = (
    failures: number,
    failingScript: () => ModelStreamEvent[],
  ): { port: ModelPort; callsMade: () => number } => {
    let calls = 0;
    const port: ModelPort = {
      streamText: (request: ModelRequest) => {
        const events = calls < failures ? failingScript() : summaryScript("OK");
        calls += 1;
        const signal = request.abortSignal;
        return (async function* () {
          for (const event of events) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            yield event;
          }
        })();
      },
    };
    return { port, callsMade: () => calls };
  };

  const expectBreakerUntouched = (manager: ContextManager): void => {
    expect(manager.breakerTripped()).toBe(false);
    // Under pressure the auto path would still be allowed to try: only a
    // tripped breaker (or a drop below the threshold) answers false here.
    expect(manager.shouldAutoCompact()).toBe(true);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(0);
  };

  it("three manual runs failing on a provider error leave the breaker untripped and the next auto attempt runs", async () => {
    const { port, callsMade } = flakyPort(3, errorScript);
    const history = buildHistory(longMessages());
    const manager = makeManager(history, port, tightWindow);
    expect(manager.shouldAutoCompact()).toBe(true); // fixture precondition: real pressure

    for (let i = 0; i < 3; i += 1) {
      const result = await manager.runCompaction({ trigger: "manual" });
      expect(result.ok).toBe(false);
    }
    expectBreakerUntouched(manager);

    // The next AUTO attempt is neither blocked nor pre-failed: it reaches the
    // model (4th call) and compacts.
    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(callsMade()).toBe(4);
    expect(history.items[0]!.kind).toBe("compact_summary");
  });

  it("three cancelled manual runs leave the breaker untripped and the next auto attempt runs", async () => {
    const port = new ScriptedModelPort(summaryScript("CONDENSED"));
    const history = buildHistory(longMessages());
    const manager = makeManager(history, port, tightWindow);
    expect(manager.shouldAutoCompact()).toBe(true); // fixture precondition: real pressure

    for (let i = 0; i < 3; i += 1) {
      const controller = new AbortController();
      controller.abort();
      const result = await manager.runCompaction({ signal: controller.signal, trigger: "manual" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("compaction aborted");
      }
    }
    expectBreakerUntouched(manager);

    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(port.requests).toHaveLength(4);
    expect(history.items[0]!.kind).toBe("compact_summary");
  });

  it("three manual runs producing an empty summary leave the breaker untripped and the next auto attempt runs", async () => {
    const { port, callsMade } = flakyPort(3, emptyScript);
    const history = buildHistory(longMessages());
    const manager = makeManager(history, port, tightWindow);
    expect(manager.shouldAutoCompact()).toBe(true); // fixture precondition: real pressure

    for (let i = 0; i < 3; i += 1) {
      const result = await manager.runCompaction({ trigger: "manual" });
      expect(result.ok).toBe(false);
    }
    expectBreakerUntouched(manager);

    expect((await manager.runCompaction({})).ok).toBe(true);
    expect(callsMade()).toBe(4);
    expect(history.items[0]!.kind).toBe("compact_summary");
  });
});

describe("ContextManager.runCompaction — property: never splits a tool pair", () => {
  it("keeps every tool_call/tool_result pair intact across random valid histories", async () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = rng(seed * 7919);
      const messages = randomValidHistory(random);
      const history = buildHistory(messages);
      // The generator must itself be valid (guards the test).
      expect(history.unansweredToolCallIds()).toEqual([]);
      expect(noOrphanToolResults(history)).toBe(true);

      const keepRecentMessages = 1 + Math.floor(random() * 15);
      const manager = makeManager(history, new ScriptedModelPort(summaryScript("SUMMARY")), {
        keepRecentMessages,
      });

      const result = await manager.runCompaction({});

      // Whatever the outcome, the history is never left in an invalid state.
      expect(history.unansweredToolCallIds()).toEqual([]);
      expect(noOrphanToolResults(history)).toBe(true);

      if (result.ok) {
        // The compacted history starts with the summary; the tail starts at a
        // user item when one exists in range, else at an assistant item (a
        // single-steer session) — never a bare tool result, so no
        // tool_call is ever separated from its result.
        expect(history.items[0]!.kind).toBe("compact_summary");
        expect(["user", "assistant"]).toContain(history.items[1]!.message.role);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// slice 6.4: mid-session budget re-config (getBudgetConfig/setBudgetConfig) and
// the breakerTripped introspector.

describe("ContextManager.getBudgetConfig / setBudgetConfig (slice 6.4)", () => {
  const fullConfig = (overrides: Partial<ContextBudgetConfig> = {}): ContextBudgetConfig => ({
    ...DEFAULT_CONTEXT_BUDGET,
    ...overrides,
  });

  it("getBudgetConfig returns the live config the manager reads through", () => {
    const history = buildHistory([userMsg("hi")]);
    const manager = makeManager(history, new ScriptedModelPort([]));
    expect(manager.getBudgetConfig()).toEqual(DEFAULT_CONTEXT_BUDGET);
  });

  it("setBudgetConfig changes the outcome of shouldAutoCompact on the NEXT call", () => {
    // Estimate sits far below the default 200k threshold but above a tight window.
    const history = buildHistory([userMsg("x".repeat(4_000)), userMsg("tail")]);
    const manager = makeManager(history, new ScriptedModelPort([]), { keepRecentMessages: 1 });
    expect(manager.shouldAutoCompact()).toBe(false);

    // Swap to a tight window (ew=1_000, threshold=500) — the very next call flips.
    manager.setBudgetConfig(
      fullConfig({
        contextWindowTokens: 1_000,
        keepRecentMessages: 1,
        outputReserveTokens: 0,
        compactThresholdPercent: 50,
        compactBufferTokens: 0,
      }),
    );
    expect(manager.getBudgetConfig().contextWindowTokens).toBe(1_000);
    expect(manager.shouldAutoCompact()).toBe(true);

    // And back the other way on a subsequent swap — the read is always live.
    manager.setBudgetConfig(fullConfig());
    expect(manager.shouldAutoCompact()).toBe(false);
  });

  it("preserves providerTokens/baselineEstimate — estimate() is continuous across a swap (R5)", () => {
    const history = buildHistory([userMsg("hello there friend")]);
    const manager = makeManager(history, new ScriptedModelPort([]));
    manager.noteUsage({ inputTokens: 5_000 });
    history.append(userMsg("another message"));

    const before = manager.estimate();
    expect(before.source).toBe("provider");

    manager.setBudgetConfig(fullConfig({ contextWindowTokens: 128_000 }));

    // The provider anchor + local delta is window-independent: identical either side.
    const after = manager.estimate();
    expect(after).toEqual(before);
    expect(after.source).toBe("provider");
  });

  it("preserves consecutiveFailures — a tripped breaker stays tripped across a swap (R5)", async () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      messages.push(userMsg("x".repeat(400)));
    }
    const history = buildHistory(messages);
    const manager = makeManager(history, new ScriptedModelPort(errorScript()), {
      keepRecentMessages: 2,
      maxConsecutiveCompactionFailures: 2,
    });

    expect((await manager.runCompaction({})).ok).toBe(false);
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect(manager.breakerTripped()).toBe(true);

    // Swap the window but keep the same failure ceiling: the counter must survive.
    manager.setBudgetConfig(
      fullConfig({ contextWindowTokens: 128_000, keepRecentMessages: 2, maxConsecutiveCompactionFailures: 2 }),
    );
    expect(manager.breakerTripped()).toBe(true);
    expect((manager as unknown as { consecutiveFailures: number }).consecutiveFailures).toBe(2);
  });
});

describe("ContextManager.breakerTripped (slice 6.4)", () => {
  it("flips false->true at the failure threshold; manual runCompaction still works after the trip", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    // Fails the first two compactions, then succeeds (heals the breaker).
    let calls = 0;
    const flakyPort: ModelPort = {
      streamText: (request: ModelRequest) => {
        const events = calls < 2 ? errorScript() : summaryScript("OK");
        calls += 1;
        const signal = request.abortSignal;
        return (async function* () {
          for (const event of events) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            yield event;
          }
        })();
      },
    };
    const manager = makeManager(history, flakyPort, {
      keepRecentMessages: 4,
      maxConsecutiveCompactionFailures: 2,
    });

    expect(manager.breakerTripped()).toBe(false);
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect(manager.breakerTripped()).toBe(false); // 1 < 2
    expect((await manager.runCompaction({})).ok).toBe(false);
    expect(manager.breakerTripped()).toBe(true); // 2 >= 2

    // runCompaction never consults the breaker: a manual call still reaches the
    // model, and a success heals the failure counter.
    const healed = await manager.runCompaction({});
    expect(healed.ok).toBe(true);
    expect(manager.breakerTripped()).toBe(false);
  });
});

describe("runCompaction mid-stream replay (review)", () => {
  it("installs only the replayed summary when a stream_retry discards partial text", async () => {
    const messages: ChatMessage[] = [];
    for (let t = 0; t < 6; t += 1) {
      messages.push(userMsg(`turn ${t}`));
      messages.push(assistantToolCall(`c${t}`));
      messages.push(toolResult(`c${t}`, `result ${t}`));
    }
    const history = buildHistory(messages);
    const port = new ScriptedModelPort([
      { type: "start" },
      { type: "text_delta", id: "t", text: "STALE PARTIAL " },
      { type: "stream_retry", attempt: 1, maxAttempts: 8, delayMs: 0, reason: "connection reset" },
      { type: "start" },
      { type: "text_delta", id: "t", text: "CONDENSED" },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    const manager = makeManager(history, port, { keepRecentMessages: 4 });

    const result = await manager.runCompaction({});

    expect(result.ok).toBe(true);
    const content = (history.items[0]!.message as { content: string }).content;
    expect(content).toContain("CONDENSED");
    expect(content).not.toContain("STALE");
  });
});


describe("request overhead and model anchors", () => {
  it("uses live overhead only without an anchor and keeps history deltas across budget changes", () => {
    const history = buildHistory([]);
    let overhead = 120;
    const manager = new ContextManager({ history, tokenizer: new HeuristicTokenizer(), modelPort: new ScriptedModelPort([]), config: { ...DEFAULT_CONTEXT_BUDGET }, requestOverheadTokens: () => overhead });
    expect(manager.estimate()).toEqual({ tokens: 120, source: "estimate" });
    history.append(userMsg("hello world"));
    const baseline = history.totalTokenEstimate();
    expect(manager.estimate().tokens).toBe(baseline + 120);
    manager.noteUsage({ inputTokens: 500 });
    overhead = 200;
    history.append(userMsg("more history"));
    const delta = history.totalTokenEstimate() - baseline;
    manager.setBudgetConfig({ ...DEFAULT_CONTEXT_BUDGET, contextWindowTokens: 100_000 });
    expect(manager.estimate()).toEqual({ tokens: 500 + delta, source: "provider" });
    manager.invalidateProviderAnchor();
    expect(manager.estimate()).toEqual({ tokens: history.totalTokenEstimate() + 200, source: "estimate" });
    manager.noteUsage({ inputTokens: 900 });
    expect(manager.estimate()).toEqual({ tokens: 900, source: "provider" });
  });

  it("applies overhead to compaction pressure and the post-compaction estimate", async () => {
    const history = buildHistory([userMsg("first"), userMsg("second"), userMsg("third")]);
    const config = { ...DEFAULT_CONTEXT_BUDGET, contextWindowTokens: 1000, outputReserveTokens: 0, compactBufferTokens: 0, compactThresholdPercent: 50, keepRecentMessages: 1 };
    let overhead = 0;
    const manager = new ContextManager({ history, tokenizer: new HeuristicTokenizer(), modelPort: new ScriptedModelPort(summaryScript("summary")), config, requestOverheadTokens: () => overhead });
    expect(manager.shouldAutoCompact()).toBe(false);
    overhead = 600;
    expect(manager.shouldAutoCompact()).toBe(false);
    manager.noteUsage({ inputTokens: 900 });
    const result = await manager.runCompaction({ trigger: "manual" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.postTokens).toBe(history.totalTokenEstimate() + 600);
    expect(manager.estimate()).toEqual({ tokens: history.totalTokenEstimate() + 600, source: "estimate" });
  });

});

describe("reasoning replay context regressions", () => {
  it("counts reloaded OpenRouter encrypted details toward compaction", () => {
    const source = { transport: "openai-chat-completions", provider: "OpenRouter", baseUrl: "https://openrouter.ai", model: "test" };
    const make = (size: number) => {
      const history = buildHistory([userMsg("earlier"), { role: "assistant", content: [{ type: "reasoning", text: "", source, providerMetadata: { openrouter: { reasoningDetails: [{ type: "reasoning.encrypted", data: "A".repeat(size) }] } } }] }]);
      const reloaded = new ConversationHistory({ initial: JSON.parse(JSON.stringify(history.items)) });
      const port: ModelPort = { streamText: () => new ScriptedModelPort([]).streamText({ messages: [], tools: [] }), reasoningReplaySource: () => source };
      return makeManager(reloaded, port, { keepRecentMessages: 1, contextWindowTokens: 10000, outputReserveTokens: 0, compactThresholdPercent: 50, compactBufferTokens: 0 });
    };
    const small = make(100);
    const large = make(100_000);
    expect(large.estimate().tokens).toBeGreaterThan(small.estimate().tokens + 20_000);
    expect(small.shouldAutoCompact()).toBe(false);
    expect(large.shouldAutoCompact()).toBe(true);
  });
  const route = { transport: "anthropic-messages", provider: "Z.AI (GLM)", baseUrl: "https://z/", model: "one" };
  const thought = (id: string, text = LONG_TEXT): ChatMessage => ({ role: "assistant", content: [
    { type: "reasoning", text, source: route, providerMetadata: { anthropic: { signature: "sig" } } },
    { type: "tool_call", toolCallId: id, toolName: "Read", input: {} },
  ] });

  it("estimates only the route's replay after a model or endpoint switch", () => {
    const unsigned: ChatMessage = { role: "assistant", content: [
      { type: "reasoning", text: "x".repeat(8000), source: route },
      { type: "tool_call", toolCallId: "a", toolName: "Read", input: {} },
    ] };
    const history = buildHistory([userMsg("hello"), unsigned, toolResult("a", "ok")]);
    let current = { ...route, replayUnsigned: true };
    const port: ModelPort = { streamText: () => new ScriptedModelPort([]).streamText({ messages: [], tools: [] }), reasoningReplaySource: () => current };
    const manager = makeManager(history, port, { keepRecentMessages: 1, contextWindowTokens: 1000, outputReserveTokens: 0, compactThresholdPercent: 50, compactBufferTokens: 0 });
    expect(manager.shouldAutoCompact()).toBe(true);
    manager.noteUsage({ inputTokens: 3000 });
    current = { ...route, replayUnsigned: true, model: "two" };
    manager.invalidateProviderAnchor();
    expect(manager.estimate().tokens).toBeLessThan(500);
    expect(manager.shouldAutoCompact()).toBe(false);
    current = { ...route, replayUnsigned: true, baseUrl: "https://other" };
    expect(manager.estimate().tokens).toBeLessThan(500);
    current = { ...route, replayUnsigned: true, baseUrl: "https://z" };
    expect(manager.shouldAutoCompact()).toBe(true);
  });

  it("keeps the current turn's reasoning before steering and system frames", () => {
    const history = new ConversationHistory();
    history.append(userMsg("old"), { turnId: "old", step: 0 });
    history.append(thought("old"), { turnId: "old", step: 1 });
    history.append(toolResult("old", LONG_TEXT), { turnId: "old", step: 1 });
    history.append(userMsg("start"), { turnId: "current", step: 0 });
    history.append(thought("current"), { turnId: "current", step: 1 });
    history.append(toolResult("current", LONG_TEXT), { turnId: "current", step: 1 });
    history.append(userMsg("steer"), { turnId: "current", step: 1 });
    history.append(userMsg("host"), { origin: "system", turnId: "current", step: 1 });
    history.append(thought("latest"), { turnId: "current", step: 2 });
    history.append(toolResult("latest", "short"), { turnId: "current", step: 2 });
    const manager = makeManager(history, new ScriptedModelPort([]), { microcompactKeepRecentToolResults: 1, microcompactMinSavingsTokens: 1 });
    manager.noteUsage({ inputTokens: 150_000 });
    expect(manager.maybeMicrocompact("current")).not.toBeNull();
    const assistants = history.items.filter((item) => item.message.role === "assistant");
    expect(assistants.map((item) => item.message.role === "assistant" && item.message.content.some((part) => part.type === "reasoning"))).toEqual([false, true, true]);
  });

  it("does not rewrite reasoning when tool savings alone miss the minimum", () => {
    const history = buildHistory([userMsg("old"), thought("old", "x".repeat(20000)), toolResult("old", "x".repeat(400)), userMsg("new"), thought("new"), toolResult("new", "short")]);
    const manager = makeManager(history, new ScriptedModelPort([]), { microcompactKeepRecentToolResults: 1, microcompactMinSavingsTokens: 200 });
    manager.noteUsage({ inputTokens: 150_000 });
    const before = JSON.stringify(history.items);
    expect(manager.maybeMicrocompact()).toBeNull();
    expect(JSON.stringify(history.items)).toBe(before);
  });
});

describe("microcompact stall escalation (GitHub #127)", () => {
  // Window 30k, no reserve/buffer: microcompact threshold 18k, compaction 27.6k.
  // The provider anchor (24k) keeps the estimate between the two thresholds
  // however much microcompact clears, as in the issue.
  function fixture(events: ModelStreamEvent[] = summaryScript("summary"), overrides: Partial<ContextBudgetConfig> = {}) {
    const messages: ChatMessage[] = [userMsg("prompt")];
    for (let i = 0; i < 500; i++) messages.push(assistantToolCall(`${i}`), toolResult(`${i}`, "x".repeat(100)));
    const history = buildHistory(messages);
    const port = new ScriptedModelPort(events);
    const config = { contextWindowTokens: 30_000, outputReserveTokens: 0, compactBufferTokens: 0, keepRecentMessages: 4, microcompactMinSavingsTokens: 0, ...overrides };
    const manager = makeManager(history, port, config);
    manager.noteUsage({ inputTokens: 24_000 });
    return { history, port, manager };
  }
  /** Runs N no-relief passes; escalation must become due on the N-th, not before. */
  function stall(manager: ContextManager) {
    const steps = manager.getBudgetConfig().microcompactEscalateAfterSteps;
    for (let i = 0; i < steps; i++) {
      expect(manager.autoCompactionPressure()).toBeNull();
      manager.maybeMicrocompact();
    }
    expect(manager.autoCompactionPressure()).toBe("microcompact_stall");
    expect(manager.shouldAutoCompact()).toBe(true);
  }

  it("defaults the escalation to three no-relief passes", () => {
    expect(DEFAULT_CONTEXT_BUDGET.microcompactEscalateAfterSteps).toBe(3);
  });

  it("escalates after N passes that leave the estimate above the microcompact threshold", () => {
    const { manager, history } = fixture();
    stall(manager);
    // The first pass did clear (all but the newest five), it just did not relieve.
    expect(history.items.filter((item) => item.kind === "microcompact_cleared")).toHaveLength(495);
  });

  it("does not escalate when a pass relieves the pressure, and resets the count", () => {
    const { manager } = fixture();
    manager.maybeMicrocompact();
    manager.maybeMicrocompact();
    manager.noteUsage({ inputTokens: 1_000 });
    manager.maybeMicrocompact();
    manager.noteUsage({ inputTokens: 24_000 });
    manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("does not escalate a history too small to fold", () => {
    const history = buildHistory([userMsg("prompt"), assistantToolCall("a"), toolResult("a", "small")]);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("s")), { contextWindowTokens: 30_000, outputReserveTokens: 0, compactBufferTokens: 0 });
    manager.noteUsage({ inputTokens: 24_000 });
    for (let i = 0; i < 5; i++) manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("keeps the threshold path unchanged above the compaction threshold", () => {
    const { manager } = fixture();
    manager.noteUsage({ inputTokens: 28_000 });
    expect(manager.autoCompactionPressure()).toBe("threshold");
  });

  it("preserves fresh results when escalation is due and folds stubs in the summarizer input", async () => {
    const { manager, history, port } = fixture();
    stall(manager);
    expect(snapshot(history)).toContain(MICROCOMPACT_CLEARED_TEXT);
    history.append(assistantToolCall("new"));
    history.append(toolResult("new", LONG_TEXT));
    const before = snapshot(history);
    expect(manager.maybeMicrocompact()).toBeNull();
    expect(snapshot(history)).toBe(before);
    expect(manager.autoCompactionPressure()).toBe("microcompact_stall");
    const result = await manager.runCompaction({ pressure: "microcompact_stall" });
    expect(result.ok).toBe(true);
    const request = JSON.stringify(port.requests[0]!.messages);
    expect(request).not.toContain(MICROCOMPACT_CLEARED_TEXT);
    expect(request).toContain("495 earlier tool results were already cleared from context");
    // Successful relief resets the stall state.
    expect(manager.estimate().tokens).toBeLessThan(18_000);
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("blocks a failed escalation without feeding the breaker until pressure falls", async () => {
    const { manager } = fixture(errorScript(), { maxConsecutiveCompactionFailures: 1 });
    stall(manager);
    expect((await manager.runCompaction({ pressure: "microcompact_stall" })).ok).toBe(false);
    expect(manager.breakerTripped()).toBe(false);
    expect(manager.compactionStalled()).toBe(false);
    for (let i = 0; i < 4; i++) manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
    // Dropping below the microcompact threshold lifts the block ...
    manager.noteUsage({ inputTokens: 1 });
    manager.maybeMicrocompact();
    // ... and a renewed stall escalates again.
    manager.noteUsage({ inputTokens: 21_000 });
    stall(manager);
  });

  it("keeps the threshold breaker counting after a blocked escalation", async () => {
    const { manager } = fixture(errorScript(), { maxConsecutiveCompactionFailures: 1 });
    stall(manager);
    await manager.runCompaction({ pressure: "microcompact_stall" });
    manager.noteUsage({ inputTokens: 28_000 });
    expect(manager.autoCompactionPressure()).toBe("threshold");
    await manager.runCompaction({ pressure: "threshold" });
    expect(manager.breakerTripped()).toBe(true);
  });

  it("blocks a structurally skipped escalation without feeding the breaker", async () => {
    const { manager } = fixture(summaryScript("s"), { maxConsecutiveCompactionFailures: 1 });
    manager.setBudgetConfig({ ...manager.getBudgetConfig(), keepRecentMessages: 2000 });
    stall(manager);
    expect(await manager.runCompaction({ pressure: "microcompact_stall" })).toMatchObject({ ok: false, skipped: true });
    expect(manager.breakerTripped()).toBe(false);
    for (let i = 0; i < 4; i++) manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("keeps escalation available after a cancelled attempt", async () => {
    const { manager } = fixture();
    stall(manager);
    const controller = new AbortController();
    controller.abort();
    expect(await manager.runCompaction({ pressure: "microcompact_stall", signal: controller.signal })).toMatchObject({ ok: false });
    expect(manager.breakerTripped()).toBe(false);
    expect(manager.autoCompactionPressure()).toBe("microcompact_stall");
  });

  it("does not clear on the pass that makes the escalation due", () => {
    const { manager, history } = fixture();
    manager.maybeMicrocompact();
    manager.maybeMicrocompact();
    history.append(assistantToolCall("a"));
    history.append(toolResult("a", LONG_TEXT));
    history.append(assistantToolCall("b"));
    history.append(toolResult("b", LONG_TEXT));
    // One result now dropped out of the newest five; pass N must still keep it.
    const before = snapshot(history);
    expect(manager.maybeMicrocompact()).toBeNull();
    expect(snapshot(history)).toBe(before);
    expect(manager.autoCompactionPressure()).toBe("microcompact_stall");
  });

  it("measures the escalation tail budget against the microcompact threshold", () => {
    // 0.2 × 18k = 3.6k < history ≤ 0.2 × 27.6k = 5.52k: foldable only for the
    // microcompact-threshold budget.
    const history = buildHistory([userMsg("prompt")]);
    let i = 0;
    while (history.totalTokenEstimate() <= 4_500) {
      history.append(assistantToolCall(`${i}`));
      history.append(toolResult(`${i}`, "x".repeat(200)));
      i += 1;
    }
    expect(history.totalTokenEstimate()).toBeLessThan(5_520);
    const manager = makeManager(history, new ScriptedModelPort(summaryScript("s")), {
      contextWindowTokens: 30_000, outputReserveTokens: 0, compactBufferTokens: 0, microcompactMinSavingsTokens: 1_000_000,
    });
    manager.noteUsage({ inputTokens: 24_000 });
    stall(manager);
  });

  it("resets the count after a successful threshold compaction that lands between the thresholds", async () => {
    const { manager } = fixture(summaryScript("x".repeat(84_000)));
    manager.maybeMicrocompact();
    manager.maybeMicrocompact();
    manager.noteUsage({ inputTokens: 28_000 });
    expect(manager.autoCompactionPressure()).toBe("threshold");
    expect((await manager.runCompaction({ pressure: "threshold" })).ok).toBe(true);
    const tokens = manager.estimate().tokens;
    expect(tokens).toBeGreaterThanOrEqual(18_000);
    expect(tokens).toBeLessThan(27_600);
    // A fresh stall needs N new passes, not one.
    manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
    manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
    manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBe("microcompact_stall");
  });

  it("resets the count after a relieving escalation", async () => {
    const { manager, history } = fixture();
    stall(manager);
    expect((await manager.runCompaction({ pressure: "microcompact_stall" })).ok).toBe(true);
    // The history regrows past the tail budget and the pressure comes back.
    for (let i = 0; i < 40; i++) {
      history.append(assistantToolCall(`more${i}`));
      history.append(toolResult(`more${i}`, "y".repeat(400)));
    }
    manager.noteUsage({ inputTokens: 24_000 });
    manager.maybeMicrocompact();
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("blocks an escalation whose summary is empty without feeding the breaker", async () => {
    const { manager } = fixture(emptyScript(), { maxConsecutiveCompactionFailures: 1 });
    stall(manager);
    expect(await manager.runCompaction({ pressure: "microcompact_stall" })).toMatchObject({ ok: false, error: "compaction produced an empty summary" });
    expect(manager.breakerTripped()).toBe(false);
    for (let i = 0; i < 4; i++) {
      manager.maybeMicrocompact();
      expect(manager.autoCompactionPressure()).toBeNull();
    }
  });

  it("blocks an escalation that times out without a user cancel", async () => {
    const { history, manager } = fixture();
    const timingOut: ModelPort = {
      streamText() {
        return (async function* (): AsyncGenerator<ModelStreamEvent> {
          throw new DOMException("timed out", "TimeoutError");
        })();
      },
    };
    const timed = makeManager(history, timingOut, manager.getBudgetConfig());
    timed.noteUsage({ inputTokens: 24_000 });
    stall(timed);
    expect(await timed.runCompaction({ pressure: "microcompact_stall" })).toMatchObject({ ok: false, error: "compaction aborted" });
    expect(timed.breakerTripped()).toBe(false);
    for (let i = 0; i < 4; i++) {
      timed.maybeMicrocompact();
      expect(timed.autoCompactionPressure()).toBeNull();
    }
  });

  /** Two fresh results push two older ones out of the newest five, so a pass has something to clear. */
  function addFreshResults(history: ConversationHistory, tag: string) {
    for (const id of [`${tag}a`, `${tag}b`]) {
      history.append(assistantToolCall(id));
      history.append(toolResult(id, LONG_TEXT));
    }
  }

  it("keeps clearing at/above the compaction threshold with a full no-relief count", () => {
    const { manager, history } = fixture();
    for (let i = 0; i < manager.getBudgetConfig().microcompactEscalateAfterSteps - 1; i++) manager.maybeMicrocompact();
    manager.noteUsage({ inputTokens: 28_000 });
    addFreshResults(history, "hi");
    expect(manager.maybeMicrocompact()).toMatchObject({ clearedToolResults: 2 });
  });

  it("keeps clearing between the thresholds once the breaker has tripped", async () => {
    const { manager, history } = fixture(errorScript(), { maxConsecutiveCompactionFailures: 1 });
    manager.noteUsage({ inputTokens: 28_000 });
    await manager.runCompaction({ pressure: "threshold" });
    expect(manager.breakerTripped()).toBe(true);
    manager.noteUsage({ inputTokens: 24_000 });
    for (let i = 0; i < manager.getBudgetConfig().microcompactEscalateAfterSteps; i++) manager.maybeMicrocompact();
    addFreshResults(history, "late");
    expect(manager.maybeMicrocompact()).toMatchObject({ clearedToolResults: 2 });
    expect(manager.autoCompactionPressure()).toBeNull();
  });

  it("does not re-escalate after a successful escalation that left pressure", async () => {
    const { manager } = fixture(summaryScript("x".repeat(84_000)));
    stall(manager);
    expect((await manager.runCompaction({ pressure: "microcompact_stall" })).ok).toBe(true);
    expect(manager.estimate().tokens).toBeGreaterThanOrEqual(18_000);
    expect(manager.compactionStalled()).toBe(false);
    for (let i = 0; i < 4; i++) {
      manager.maybeMicrocompact();
      expect(manager.autoCompactionPressure()).toBeNull();
    }
  });
});
