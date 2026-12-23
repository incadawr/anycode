/**
 * Reads a Codex thread's stored history in bounded pieces (issue #139).
 *
 * app-server answers every request with ONE JSON line, so a long thread's full
 * history does not fit the transport's line limit. Paging is detected by trying:
 * only a capability error falls back to the older, unpaged request.
 */

import { CodexResponseTooLargeError } from "./app-server-client.js";
import type { CodexClient } from "./codex-engine.js";
import type { CodexThreadRead, CodexThreadReadItem, CodexThreadReadTurn } from "./history-projection.js";

type HistoryClient = Pick<CodexClient, "request">;

const TURN_LIST_PAGE = 100;
const ITEM_PAGE = 50;
const FULL_TURN_PAGE = 4;

/** Even the smallest request for part of the history did not fit in one line. */
export class CodexHistoryTooLargeError extends Error {
  constructor(maxBytes: number) {
    const size = maxBytes >= 1024 * 1024 ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MiB` : `${Math.round(maxBytes / 1024)} KiB`;
    super(`This Codex conversation's history is too large to load (one response is over ${size}). Update Codex CLI and try again.`);
    this.name = "CodexHistoryTooLargeError";
  }
}

function historyError(error: unknown): unknown {
  return error instanceof CodexResponseTooLargeError ? new CodexHistoryTooLargeError(error.maxBytes) : error;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** True only for a refusal of a list method or its parameters; timeouts and every other failure are real errors. */
export function isPagingUnsupported(error: unknown): boolean {
  const value = record(error);
  if (value?.code === -32601) return true;
  return value?.code === -32600 && /requires experimentalApi capability|unknown variant/i.test(String(value.message));
}

/** A refusal of the `excludeTurns` field; anything else would fail the same way without it. */
function isExcludeTurnsRefused(error: unknown): boolean {
  const value = record(error);
  return value?.code === -32600 && String(value.message).includes("excludeTurns");
}

/** `thread/resume` without the turn history, or the plain request where `excludeTurns` is refused. */
export async function resumeThread<T>(client: HistoryClient, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
  try {
    try {
      return await client.request<T>("thread/resume", { ...params, excludeTurns: true }, { timeoutMs });
    } catch (error) {
      if (!isExcludeTurnsRefused(error)) throw error;
      return await client.request<T>("thread/resume", params, { timeoutMs });
    }
  } catch (error) {
    throw historyError(error);
  }
}

/** Page size (only ever shrinks) and the cursors already handed out, for one listing. */
interface PageState {
  limit: number;
  readonly seen: Set<string>;
}

async function requestPage(
  client: HistoryClient,
  method: string,
  params: Record<string, unknown>,
  cursor: string | null,
  state: PageState,
  timeoutMs: number,
): Promise<{ data: unknown[]; nextCursor: string | null }> {
  for (;;) {
    let response: unknown;
    try {
      response = await client.request<unknown>(
        method,
        { ...params, limit: state.limit, ...(cursor === null ? {} : { cursor }) },
        { timeoutMs },
      );
    } catch (error) {
      if (!(error instanceof CodexResponseTooLargeError) || state.limit <= 1) throw error;
      state.limit = Math.max(1, Math.floor(state.limit / 4));
      continue;
    }
    const page = record(response);
    const data = page?.data;
    if (!Array.isArray(data)) throw new Error(`Codex ${method} returned no data array`);
    const next = page?.nextCursor ?? null;
    if (next === null) return { data, nextCursor: null };
    if (typeof next !== "string" || state.seen.has(next)) throw new Error(`Codex ${method} returned an invalid or repeated cursor`);
    state.seen.add(next);
    return { data, nextCursor: next };
  }
}

/** The whole history in one response: the only `includeTurns` request, for Codex versions without paging. */
export async function readFullThread(client: HistoryClient, threadId: string, timeoutMs: number): Promise<unknown> {
  try {
    return await client.request<unknown>("thread/read", { threadId, includeTurns: true }, { timeoutMs });
  } catch (error) {
    throw historyError(error);
  }
}

/**
 * Defensively coerces a raw `thread/read` response into `CodexThreadRead`
 * (cut §2(l) tolerant-decoder convention — an unexpected shape degrades to
 * "no history", never a boot-time throw). `turns` on the raw value is used
 * verbatim when present and array-shaped; every item's own field access is
 * ALREADY duck-typed/optional in history-projection.ts.
 */
function asThreadRead(value: unknown, fallbackThreadId: string): CodexThreadRead {
  const thread = record(record(value)?.thread);
  const id = typeof thread?.id === "string" && thread.id.length > 0 ? thread.id : fallbackThreadId;
  const turns = Array.isArray(thread?.turns) ? (thread.turns as CodexThreadReadTurn[]) : [];
  return { thread: { id, turns } };
}

/** The turns of a raw full read, or null when it is not a history of this thread. */
function fullReadTurns(value: unknown, threadId: string): unknown[] | null {
  const thread = record(record(value)?.thread);
  return thread?.id === threadId && Array.isArray(thread.turns) ? (thread.turns as unknown[]) : null;
}

export interface CodexTurnRef {
  id: string;
  startedAt: number | null;
}

/** Ids must be usable as identities: non-empty strings, each seen once. */
function turnRefs(turns: unknown[], source: string): CodexTurnRef[] {
  const ids = new Set<string>();
  return turns.map((turn) => {
    const value = record(turn);
    const id = value?.id;
    if (typeof id !== "string" || !id.length || ids.has(id)) throw new Error(`Codex ${source} returned invalid native turn identities`);
    ids.add(id);
    return { id, startedAt: typeof value?.startedAt === "number" ? value.startedAt : null };
  });
}

/** Every turn without its items, or the raw full read where the listing is unsupported. */
async function listTurnsOrRead(
  client: HistoryClient,
  threadId: string,
  timeoutMs: number,
): Promise<{ turns: CodexTurnRef[] } | { full: unknown }> {
  const state: PageState = { limit: TURN_LIST_PAGE, seen: new Set() };
  const turns: unknown[] = [];
  let cursor: string | null = null;
  try {
    do {
      const page: { data: unknown[]; nextCursor: string | null } = await requestPage(
        client, "thread/turns/list", { threadId, sortDirection: "asc", itemsView: "notLoaded" }, cursor, state, timeoutMs,
      );
      turns.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor !== null);
  } catch (error) {
    if (turns.length === 0 && isPagingUnsupported(error)) return { full: await readFullThread(client, threadId, timeoutMs) };
    throw historyError(error);
  }
  return { turns: turnRefs(turns, "thread/turns/list") };
}

/** Every native turn's id and start time, oldest first. */
export async function listTurns(client: HistoryClient, threadId: string, timeoutMs: number): Promise<CodexTurnRef[]> {
  const listed = await listTurnsOrRead(client, threadId, timeoutMs);
  if ("turns" in listed) return listed.turns;
  const turns = fullReadTurns(listed.full, threadId);
  if (turns === null) throw new Error("Codex thread/read returned invalid compaction correlation history");
  return turnRefs(turns, "thread/read");
}

export interface CodexItemBatch {
  turnId: string;
  /** Chronological within the batch; a later batch of the same turn holds OLDER items. */
  items: CodexThreadReadItem[];
  /** The batch is a turn in one piece, so nothing older of this turn is still to come. */
  wholeTurn: boolean;
  /** Some of the turn's items are missing from what Codex returned. */
  partial: boolean;
}

function turnBatch(turn: unknown, source: string, partial = false): CodexItemBatch {
  const value = record(turn);
  if (typeof value?.id !== "string") throw new Error(`Codex ${source} returned a turn without an id`);
  const items = Array.isArray(value.items) ? (value.items as CodexThreadReadItem[]) : null;
  // Older Codex versions do not say how complete `items` is; a stated view other than "full" is not.
  const incomplete = items === null || (value.itemsView !== undefined && value.itemsView !== "full");
  return { turnId: value.id, items: items ?? [], wholeTurn: true, partial: partial || incomplete };
}

function isItemEntry(entry: unknown): boolean {
  const value = record(entry);
  return typeof value?.turnId === "string" && record(value.item) !== null;
}

/** `thread/items/list` entries are newest first; consecutive entries of one turn become one batch. */
function itemBatches(entries: unknown[]): CodexItemBatch[] {
  const batches: CodexItemBatch[] = [];
  for (const entry of entries) {
    if (!isItemEntry(entry)) throw new Error("Codex thread/items/list returned an invalid entry");
    const { turnId, item } = entry as { turnId: string; item: CodexThreadReadItem };
    const last = batches.at(-1);
    if (last?.turnId === turnId) last.items.unshift(item);
    else batches.push({ turnId, items: [item], wholeTurn: false, partial: false });
  }
  return batches;
}

/**
 * The thread's items, newest first. Uses `thread/items/list`, then whole turns
 * (legacy threads do not support the item listing, and the 0.144.3 schema lists
 * items without their turn id), then the full read.
 */
export async function* walkItemsNewestFirst(
  client: HistoryClient,
  threadId: string,
  timeoutMs: number,
): AsyncGenerator<CodexItemBatch, void, void> {
  try {
    let state: PageState = { limit: ITEM_PAGE, seen: new Set() };
    let cursor: string | null = null;
    let started = false;
    let attributed = true;
    try {
      do {
        const page: { data: unknown[]; nextCursor: string | null } = await requestPage(
          client, "thread/items/list", { threadId, sortDirection: "desc" }, cursor, state, timeoutMs,
        );
        // Items that do not say which turn they belong to are of no use here.
        if (!started && !page.data.every(isItemEntry)) {
          attributed = false;
          break;
        }
        started = true;
        cursor = page.nextCursor;
        yield* itemBatches(page.data);
      } while (cursor !== null);
      if (attributed) return;
    } catch (error) {
      if (started || !isPagingUnsupported(error)) throw error;
    }

    state = { limit: FULL_TURN_PAGE, seen: new Set() };
    cursor = null;
    started = false;
    try {
      do {
        const params = { threadId, sortDirection: "desc", itemsView: "full" };
        let page: { data: unknown[]; nextCursor: string | null };
        let partial = false;
        try {
          page = await requestPage(client, "thread/turns/list", params, cursor, state, timeoutMs);
        } catch (error) {
          // One turn alone does not fit: keep its user message and final answer.
          if (!(error instanceof CodexResponseTooLargeError)) throw error;
          page = await requestPage(client, "thread/turns/list", { ...params, itemsView: "summary" }, cursor, state, timeoutMs);
          partial = true;
        }
        started = true;
        cursor = page.nextCursor;
        for (const turn of page.data) yield turnBatch(turn, "thread/turns/list", partial);
      } while (cursor !== null);
      return;
    } catch (error) {
      if (started || !isPagingUnsupported(error)) throw error;
    }

    // Validated raw: absence of input must not be read out of a normalised empty history.
    const turns = fullReadTurns(await readFullThread(client, threadId, timeoutMs), threadId);
    if (turns === null) throw new Error("Codex thread/read returned an invalid history");
    for (let index = turns.length - 1; index >= 0; index -= 1) yield turnBatch(turns[index], "thread/read");
  } catch (error) {
    throw historyError(error);
  }
}

/**
 * All items of one turn, or null if Codex cannot return it whole. Newer turns
 * are passed by without their items, to reach the cursor in front of the turn.
 */
async function readWholeTurn(
  client: HistoryClient,
  threadId: string,
  turnId: string,
  timeoutMs: number,
): Promise<CodexThreadReadItem[] | null> {
  const state: PageState = { limit: 1, seen: new Set() };
  const request = (itemsView: string, cursor: string | null, pageState: PageState) =>
    requestPage(client, "thread/turns/list", { threadId, sortDirection: "desc", itemsView }, cursor, pageState, timeoutMs);
  let cursor: string | null = null;
  try {
    do {
      const page: { data: unknown[]; nextCursor: string | null } = await request("notLoaded", cursor, state);
      if (record(page.data[0])?.id === turnId) {
        const [turn] = (await request("full", cursor, { limit: 1, seen: new Set() })).data;
        if (record(turn)?.id !== turnId) return null;
        const batch = turnBatch(turn, "thread/turns/list");
        return batch.partial ? null : batch.items;
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return null;
  } catch (error) {
    if (error instanceof CodexResponseTooLargeError || isPagingUnsupported(error)) return null;
    throw error;
  }
}

/**
 * Enough of the newest history to fill the display cap. `turns` always lists
 * EVERY turn (the array index is the turn ordinal); turns outside the window
 * have `items: []`. Turns are loaded whole, because a shadow command's position
 * counts from the start of its turn.
 */
export async function loadRecentThread(
  client: HistoryClient,
  threadId: string,
  maxItems: number,
  timeoutMs: number,
): Promise<{ read: CodexThreadRead; truncated: boolean }> {
  const listed = await listTurnsOrRead(client, threadId, timeoutMs);
  if (!("turns" in listed)) return { read: asThreadRead(listed.full, threadId), truncated: false };

  // Insertion order is newest turn first.
  const loaded = new Map<string, CodexThreadReadItem[]>();
  let count = 0;
  let truncated = false;
  let open: string | null = null;
  try {
    for await (const batch of walkItemsNewestFirst(client, threadId, timeoutMs)) {
      // Strictly greater, so the projection cap drops something and marks it.
      if (count > maxItems && !loaded.has(batch.turnId)) break;
      loaded.set(batch.turnId, [...batch.items, ...(loaded.get(batch.turnId) ?? [])]);
      count += batch.items.filter((item) => item.type !== "reasoning").length;
      if (batch.partial) truncated = true;
      open = batch.wholeTurn ? null : batch.turnId;
    }
  } catch (error) {
    if (!(error instanceof CodexHistoryTooLargeError)) throw error;
    // The failed page may have been the first of an older turn, leaving `open`
    // complete: keep it only if Codex confirms the whole turn.
    if (open !== null) {
      const whole = await readWholeTurn(client, threadId, open, timeoutMs);
      if (whole === null) loaded.delete(open);
      else loaded.set(open, whole);
    }
    if (loaded.size === 0) throw error;
    truncated = true;
  }

  const listedIds = new Set(listed.turns.map((turn) => turn.id));
  const turns: CodexThreadReadTurn[] = [
    ...listed.turns.map((turn) => ({ id: turn.id, startedAt: turn.startedAt, items: loaded.get(turn.id) ?? [] })),
    ...[...loaded].reverse().filter(([id]) => !listedIds.has(id)).map(([id, items]) => ({ id, items })),
  ];
  return { read: { thread: { id: threadId, turns } }, truncated };
}
