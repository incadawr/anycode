import { describe, expect, it } from "vitest";
import { CodexResponseTooLargeError } from "./app-server-client.js";
import { projectCodexHistory, type CodexThreadRead } from "./history-projection.js";
import {
  CodexHistoryTooLargeError,
  isPagingUnsupported,
  listTurns,
  loadRecentThread,
  resumeThread,
  walkItemsNewestFirst,
  type CodexItemBatch,
} from "./thread-history.js";

type Params = Record<string, unknown>;
const LIMIT = 10 * 1024 * 1024;

function client(answer: (method: string, params: Params) => unknown) {
  const calls: Array<{ method: string; params: Params }> = [];
  return {
    calls,
    async request<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params: params as Params });
      return answer(method, params as Params) as T;
    },
  };
}

function fail(code: number, message: string): never {
  throw Object.assign(new Error(message), { code });
}
const unsupported = () => fail(-32601, "not supported yet");
const tooLarge = (method: string): never => { throw new CodexResponseTooLargeError(method, LIMIT); };

const message = (id: string) => ({ type: "agentMessage", id, text: id });
type Turn = { id: string; startedAt?: number; items: Array<{ type: string; id: string; text?: string }> };
const turn = (id: string, size: number): Turn => ({ id, startedAt: 1, items: Array.from({ length: size }, (_, i) => message(`${id}-${i}`)) });

/** Serves one page of `values`, using the start index as the cursor. */
function page(values: unknown[], params: Params) {
  const from = Number(params.cursor ?? 0);
  const to = from + Number(params.limit);
  return { data: values.slice(from, to), nextCursor: to < values.length ? String(to) : null };
}

/** `oversized` decides which single requests do not fit in one line. */
function history(turns: Turn[], mode: "paginated" | "legacy", oversized: (method: string, params: Params) => boolean = () => false) {
  return client((method, params) => {
    if (oversized(method, params)) tooLarge(method);
    if (method === "thread/items/list") {
      if (mode === "legacy") unsupported();
      return page(turns.flatMap((t) => t.items.map((item) => ({ turnId: t.id, item }))).reverse(), params);
    }
    if (method === "thread/turns/list") {
      const view = turns.map((t) => ({
        id: t.id,
        startedAt: t.startedAt,
        items: params.itemsView === "notLoaded" ? [] : params.itemsView === "summary" ? [t.items[0], t.items.at(-1)] : t.items,
      }));
      return page(params.sortDirection === "desc" ? view.reverse() : view, params);
    }
    throw new Error(`unexpected ${method}`);
  });
}

const loadedIds = (read: CodexThreadRead) => (read.thread.turns ?? []).map((t) => (t.items ?? []).map((i) => i.id));

async function collect(source: AsyncIterable<CodexItemBatch>): Promise<CodexItemBatch[]> {
  const batches: CodexItemBatch[] = [];
  for await (const batch of source) batches.push(batch);
  return batches;
}

describe("listTurns", () => {
  it("follows the cursor through several pages", async () => {
    const fake = history(Array.from({ length: 250 }, (_, i) => turn(`t${i}`, 1)), "paginated");
    const turns = await listTurns(fake, "thread", 1_000);
    expect(turns.map((t) => t.id)).toEqual(Array.from({ length: 250 }, (_, i) => `t${i}`));
    expect(fake.calls.map((c) => c.params.cursor)).toEqual([undefined, "100", "200"]);
    expect(fake.calls[0]!.params).toMatchObject({ itemsView: "notLoaded", sortDirection: "asc", limit: 100 });
  });

  it("rejects a repeated cursor and a duplicate id", async () => {
    const looping = client(() => ({ data: [], nextCursor: "same" }));
    await expect(listTurns(looping, "thread", 1_000)).rejects.toThrow(/repeated cursor/);
    expect(looping.calls).toHaveLength(2);
    await expect(listTurns(client(() => ({ data: [{ id: "a" }, { id: "a" }] })), "thread", 1_000)).rejects.toThrow(/invalid native turn identities/);
    await expect(listTurns(client(() => ({ data: [{ id: "" }] })), "thread", 1_000)).rejects.toThrow(/invalid native turn identities/);
  });

  it.each([
    [-32601, "Method not found"],
    [-32600, "thread/turns/list requires experimentalApi capability"],
    [-32600, "Invalid request: unknown variant `thread/turns/list`"],
  ])("falls back to the full read on %d %s", async (code, text) => {
    const fake = client((method) => method === "thread/read" ? { thread: { id: "thread", turns: [{ id: "a" }] } } : fail(code, text));
    expect((await listTurns(fake, "thread", 1_000)).map((t) => t.id)).toEqual(["a"]);
    expect(fake.calls.map((c) => c.method)).toEqual(["thread/turns/list", "thread/read"]);
  });

  it("does not fall back on a timeout or another -32600", async () => {
    for (const error of [new Error("app-server request timed out: thread/turns/list"), Object.assign(new Error("thread not found"), { code: -32600 })]) {
      expect(isPagingUnsupported(error)).toBe(false);
      const fake = client(() => { throw error; });
      await expect(listTurns(fake, "thread", 1_000)).rejects.toBe(error);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it("says the history is too large when the fallback does not fit", async () => {
    const fake = client((method) => method === "thread/read" ? tooLarge(method) : unsupported());
    await expect(listTurns(fake, "thread", 1_000)).rejects.toThrow(CodexHistoryTooLargeError);
    await expect(loadRecentThread(fake, "thread", 200, 1_000)).rejects.toThrow(
      "This Codex conversation's history is too large to load (one response is over 10 MiB). Update Codex CLI and try again.",
    );
  });
});

describe("resumeThread", () => {
  it("drops excludeTurns only when it is refused", async () => {
    const fake = client((_method, params) => params.excludeTurns ? fail(-32600, "thread/resume.excludeTurns requires experimentalApi capability") : { ok: true });
    await expect(resumeThread(fake, { threadId: "thread" }, 1_000)).resolves.toEqual({ ok: true });
    expect(fake.calls.map((c) => c.params.excludeTurns)).toEqual([true, undefined]);
    const broken = client(() => fail(-32600, "no rollout found"));
    await expect(resumeThread(broken, {}, 1_000)).rejects.toThrow("no rollout found");
    expect(broken.calls).toHaveLength(1);
  });

  it.each([
    [-32600, "thread/resume.dynamicTools requires experimentalApi capability"],
    [-32600, "Invalid request: unknown variant `external-sandbox`"],
    [-32601, "Method not found"],
  ])("returns %d %s after a single request", async (code, text) => {
    const fake = client(() => fail(code, text));
    await expect(resumeThread(fake, { threadId: "thread" }, 1_000)).rejects.toThrow(text);
    expect(fake.calls).toHaveLength(1);
  });
});

describe("loadRecentThread", () => {
  it.each(["paginated", "legacy"] as const)("stops on a turn boundary once past the cap (%s)", async (mode) => {
    const turns = [turn("a", 40), turn("b", 40), turn("c", 40), turn("d", 40)];
    const { read, truncated } = await loadRecentThread(history(turns, mode), "thread", 50, 1_000);
    expect(truncated).toBe(false);
    expect(loadedIds(read)).toEqual([[], [], turns[2]!.items.map((i) => i.id), turns[3]!.items.map((i) => i.id)]);
    expect(read.thread.turns!.map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
  });

  it.each(["paginated", "legacy"] as const)("loads a turn longer than the cap whole (%s)", async (mode) => {
    const turns = [turn("a", 5), turn("b", 120)];
    const { read } = await loadRecentThread(history(turns, mode), "thread", 50, 1_000);
    expect(loadedIds(read)).toEqual([[], turns[1]!.items.map((i) => i.id)]);
  });

  it("shrinks the page on the same cursor and keeps the smaller size", async () => {
    const fake = history([turn("a", 60)], "paginated", (method, params) => method === "thread/items/list" && Number(params.limit) > 1 && params.cursor === undefined);
    await loadRecentThread(fake, "thread", 200, 1_000);
    const items = fake.calls.filter((c) => c.method === "thread/items/list").map((c) => [c.params.cursor, c.params.limit]);
    expect(items.slice(0, 5)).toEqual([[undefined, 50], [undefined, 12], [undefined, 3], [undefined, 1], ["1", 1]]);
  });

  it("replaces an oversized legacy turn with its summary", async () => {
    const turns = [turn("a", 3), turn("big", 9), turn("c", 3)];
    const fake = history(turns, "legacy", (method, params) =>
      method === "thread/turns/list" && params.itemsView === "full" && params.cursor === (Number(params.limit) === 1 ? "1" : undefined));
    const { read, truncated } = await loadRecentThread(fake, "thread", 200, 1_000);
    expect(truncated).toBe(true);
    expect(loadedIds(read)).toEqual([["a-0", "a-1", "a-2"], ["big-0", "big-8"], ["c-0", "c-1", "c-2"]]);
  });

  it("drops a half-loaded turn when one item never fits, and rethrows with nothing loaded", async () => {
    const turns = [turn("a", 3), turn("b", 3)];
    // Newest first: offsets 0..2 are turn b, 3..5 turn a; offset 4 is the oversized item.
    const stuck = history(turns, "paginated", (method, params) =>
      (method === "thread/items/list" && Number(params.cursor ?? 0) + Number(params.limit) > 4)
      || (method === "thread/turns/list" && params.itemsView === "full" && params.cursor === "1"));
    const { read, truncated } = await loadRecentThread(stuck, "thread", 200, 1_000);
    expect(truncated).toBe(true);
    expect(loadedIds(read)).toEqual([[], ["b-0", "b-1", "b-2"]]);
    const half = history(turns, "paginated", (method, params) =>
      (method === "thread/items/list" && Number(params.cursor ?? 0) + Number(params.limit) > 2)
      || (method === "thread/turns/list" && params.itemsView === "full"));
    await expect(loadRecentThread(half, "thread", 200, 1_000)).rejects.toThrow(CodexHistoryTooLargeError);
    const nothing = history(turns, "paginated", (method) => method === "thread/items/list");
    await expect(loadRecentThread(nothing, "thread", 200, 1_000)).rejects.toThrow(CodexHistoryTooLargeError);
  });

  it.each([
    ["one newer turn", [turn("a", 3), turn("b", 3)], [[], ["b-0", "b-1", "b-2"]]],
    ["several newer turns", [turn("a", 3), turn("b", 2), turn("c", 2)], [[], ["b-0", "b-1"], ["c-0", "c-1"]]],
  ])("keeps the confirmed turn when the previous one fails on its first item (%s)", async (_name, turns, expected) => {
    // Newest first: every item newer than turn "a" loads, then its first one never fits.
    const newer = turns.slice(1).reduce((sum, t) => sum + t.items.length, 0);
    const fake = history(turns, "paginated", (method, params) =>
      method === "thread/items/list" && Number(params.cursor ?? 0) + Number(params.limit) > newer);
    const { read, truncated } = await loadRecentThread(fake, "thread", 200, 1_000);
    expect(truncated).toBe(true);
    expect(loadedIds(read)).toEqual(expected);
    const full = fake.calls.filter((c) => c.method === "thread/turns/list" && c.params.itemsView === "full");
    expect(full.map((c) => c.params.limit)).toEqual([1]);
  });

  it.each(["summary", "notLoaded"])("drops the unconfirmed fragment when the turn comes back as %s", async (itemsView) => {
    const paged = history([turn("a", 3), turn("b", 3), turn("c", 3)], "paginated", (method, params) =>
      method === "thread/items/list" && Number(params.cursor ?? 0) + Number(params.limit) > 4);
    const fake = client(async (method, params) => {
      const response = await paged.request<{ data: object[] }>(method, params);
      return method === "thread/turns/list" && params.itemsView === "full"
        ? { ...response, data: response.data.map((t) => ({ ...t, itemsView })) }
        : response;
    });
    const { read, truncated } = await loadRecentThread(fake, "thread", 200, 1_000);
    expect(truncated).toBe(true);
    expect(loadedIds(read)).toEqual([[], [], ["c-0", "c-1", "c-2"]]);
  });

  it("uses the full read unchanged when nothing is paged", async () => {
    const full = { thread: { id: "thread", turns: [turn("a", 2)] } };
    const fake = client((method) => method === "thread/read" ? full : unsupported());
    await expect(loadRecentThread(fake, "thread", 1, 1_000)).resolves.toEqual({ read: full, truncated: false });
    expect((await collect(walkItemsNewestFirst(fake, "thread", 1_000))).map((b) => [b.turnId, b.partial])).toEqual([["a", false]]);
  });

  it("lists whole turns when items come without their turn id", async () => {
    const turns = [turn("a", 2), turn("b", 2)];
    const paged = history(turns, "legacy");
    const fake = client((method, params) => method === "thread/items/list"
      ? { data: [message("b-1")], nextCursor: null }
      : paged.request(method, params));
    const { read } = await loadRecentThread(fake, "thread", 200, 1_000);
    expect(loadedIds(read)).toEqual([["a-0", "a-1"], ["b-0", "b-1"]]);
  });

  it("does not switch listings after the first page", async () => {
    const fake = client((method, params) => method === "thread/items/list" && params.cursor === undefined
      ? { data: [{ turnId: "a", item: message("x") }], nextCursor: "next" }
      : unsupported());
    await expect(collect(walkItemsNewestFirst(fake, "thread", 1_000))).rejects.toThrow("not supported yet");
    expect(fake.calls.map((c) => c.method)).toEqual(["thread/items/list", "thread/items/list"]);
  });
});

describe("projectCodexHistory truncated", () => {
  const read = { thread: { id: "thread", turns: [turn("a", 3)] } };
  const markers = (maxItems: number) => projectCodexHistory(read, [], { maxItems, truncated: true }).filter((item) => item.kind === "compact_summary");

  it("emits one leading marker whether or not the cap dropped anything", () => {
    expect(markers(200)).toHaveLength(1);
    expect(markers(2)).toHaveLength(1);
  });
});

describe("walkItemsNewestFirst completeness", () => {
  it.each(["notLoaded", "summary"])("flags a listed turn returned as %s", async (itemsView) => {
    const fake = client((method) => method === "thread/turns/list"
      ? { data: [{ id: "a", itemsView, items: [] }], nextCursor: null }
      : unsupported());
    expect((await collect(walkItemsNewestFirst(fake, "thread", 1_000))).map((b) => b.partial)).toEqual([true]);
  });
});
