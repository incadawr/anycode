import type { ToolCallBlock, TranscriptBlock } from "./store.js";

const indexes = new WeakMap<readonly TranscriptBlock[], ReadonlyMap<string, ToolCallBlock>>();

/** The last block for each tool call. Arbitrary transcript replacements get a fresh index. */
export function transcriptToolCalls(blocks: readonly TranscriptBlock[]): ReadonlyMap<string, ToolCallBlock> {
  const cached = indexes.get(blocks);
  if (cached !== undefined) return cached;
  const calls = new Map<string, ToolCallBlock>();
  for (const block of blocks) {
    if (block.kind === "tool_call") calls.set(block.toolCallId, block);
  }
  indexes.set(blocks, calls);
  return calls;
}

/** Carry an already-requested index through an edit that changes only text or reasoning. */
export function reuseTranscriptToolCalls(previous: readonly TranscriptBlock[], next: TranscriptBlock[]): TranscriptBlock[] {
  const cached = indexes.get(previous);
  if (cached !== undefined) indexes.set(next, cached);
  return next;
}

export function appendTranscriptBlock(previous: readonly TranscriptBlock[], block: TranscriptBlock): TranscriptBlock[] {
  const next = [...previous, block];
  if (block.kind !== "tool_call") return reuseTranscriptToolCalls(previous, next);
  const cached = indexes.get(previous);
  if (cached !== undefined) indexes.set(next, new Map(cached).set(block.toolCallId, block));
  return next;
}
