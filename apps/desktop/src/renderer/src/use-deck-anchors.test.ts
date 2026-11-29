// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { TranscriptBlock } from "./store.js";
import { appendTranscriptBlock, reuseTranscriptToolCalls, transcriptToolCalls } from "./transcript-tool-calls.js";
import { isAbove, resolveAnchorElement } from "./use-deck-anchors.js";

const tool = (id: string, toolCallId: string): TranscriptBlock => ({ kind: "tool_call", id, toolCallId, toolName: "Bash", input: {}, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as TranscriptBlock);
const text = (id: string, t = "x"): TranscriptBlock => ({ kind: "assistant_text", id, text: t });

describe("transcriptToolCalls", () => {
  it("maps live and hydrated calls and takes the last block for a repeated call id", () => {
    const blocks = [tool("live1", "live1"), tool("live2", "toolu_x"), text("a"), tool("item9:2", "toolu_x")];
    const calls = transcriptToolCalls(blocks);
    expect([...calls.keys()]).toEqual(["live1", "toolu_x"]);
    expect(calls.get("toolu_x")?.id).toBe("item9:2");
    expect(transcriptToolCalls(blocks)).toBe(calls);
  });

  it("reuses an index through text updates and appends, and indexes a newly appended call", () => {
    const original = [tool("t", "t"), text("a")];
    const calls = transcriptToolCalls(original);
    const updated = reuseTranscriptToolCalls(original, [original[0]!, text("a", "updated")]);
    const appended = appendTranscriptBlock(updated, text("b"));
    expect(transcriptToolCalls(updated)).toBe(calls);
    expect(transcriptToolCalls(appended)).toBe(calls);
    expect([...transcriptToolCalls(appendTranscriptBlock(appended, tool("u", "u"))).keys()]).toEqual(["t", "u"]);
    expect(calls.has("u")).toBe(false);
  });

  it("reads new tool fields and drops removed calls after transcript replacement", () => {
    const original = [tool("t", "t"), tool("u", "u")];
    expect(transcriptToolCalls(original).size).toBe(2);
    const done = { ...original[0], status: "error" } as TranscriptBlock;
    const replaced = transcriptToolCalls([done, text("u")]);
    expect(replaced.get("t")).toBe(done);
    expect(replaced.has("u")).toBe(false);
  });
});

describe("isAbove", () => {
  it("becomes above at the collapsed bottom", () => {
    expect(isAbove(100, 100, false)).toBe(true);
    expect(isAbove(101, 100, false)).toBe(false);
  });
  it("stays above inside the hysteresis band and releases beyond it", () => {
    expect(isAbove(104, 100, true)).toBe(true);
    expect(isAbove(105, 100, true)).toBe(false);
  });
  it("honours a custom hysteresis", () => {
    expect(isAbove(110, 100, true, 10)).toBe(true);
    expect(isAbove(111, 100, true, 10)).toBe(false);
  });
});

describe("resolveAnchorElement", () => {
  const rects = (el: HTMLElement, laidOut: boolean) => {
    el.getClientRects = () => (laidOut ? [{}] : []) as unknown as DOMRectList;
    el.getBoundingClientRect = () => ({ top: 0, bottom: laidOut ? 10 : 0, width: laidOut ? 10 : 0, height: laidOut ? 10 : 0 }) as DOMRect;
  };
  it("is null for an unknown id", () => {
    const list = document.createElement("div");
    expect(resolveAnchorElement(list, "nope")).toBeNull();
  });
  it("returns the laid-out element", () => {
    const list = document.createElement("div");
    const el = document.createElement("div");
    el.setAttribute("data-block-id", "a");
    rects(el, true);
    list.append(el);
    expect(resolveAnchorElement(list, "a")).toBe(el);
  });
  it("falls back to the nearest laid-out ancestor for a hidden member", () => {
    const list = document.createElement("div");
    const stack = document.createElement("div");
    stack.setAttribute("data-block-id", "stack");
    rects(stack, true);
    const hidden = document.createElement("div");
    hidden.setAttribute("data-block-id", "member");
    rects(hidden, false);
    stack.append(hidden);
    list.append(stack);
    expect(resolveAnchorElement(list, "member")).toBe(stack);
  });
  it("is null when nothing is laid out", () => {
    const list = document.createElement("div");
    const hidden = document.createElement("div");
    hidden.setAttribute("data-block-id", "m");
    rects(hidden, false);
    list.append(hidden);
    expect(resolveAnchorElement(list, "m")).toBeNull();
  });
});
