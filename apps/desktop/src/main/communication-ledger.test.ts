import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCommunicationLedger, StorageTimeoutError, writePrivateFile, type CommunicationRecord } from "./communication-ledger.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "communication-ledger-"));
  roots.push(root);
  return join(root, "communication.json.messages");
}
const record = (id: string, state: CommunicationRecord["state"] = "acknowledged"): CommunicationRecord => ({
  envelope: { messageId: id, sender: "authenticated-local-supervisor", recipientSessionId: "recipient", payload: "hello", mode: "next_turn", kind: "agent_message", createdAt: "2026-01-01T00:00:00.000Z" },
  state, detail: "transport accepted", idempotencyKey: `key-${id}`, workspace: "/workspace", hostPid: 42,
});

describe("communication ledger", () => {
  it("serializes two clients' snapshots behind the same durability barrier", async () => {
    const path = await fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const writer = vi.fn(async (file: string, text: string) => {
      if (JSON.parse(text).length === 1) { entered(); await held; }
      await writePrivateFile(file, text);
    });
    const ledger = await createCommunicationLedger(path, writer);
    const firstClient = ledger.persist;
    const secondClient = ledger.persist;
    ledger.messages.set("one", record("one"));
    const first = firstClient();
    await writing;
    ledger.messages.set("two", record("two"));
    const second = secondClient();
    let flushed = false;
    const flush = ledger.flush().then(() => { flushed = true; });
    try {
      await Promise.resolve();
      expect(writer).toHaveBeenCalledTimes(2); // initial empty ledger, then the held snapshot
      expect(flushed).toBe(false);
      expect(await readFile(path, "utf8")).toBe("[]");
    } finally { release(); }
    await Promise.all([first, second, flush]);
    expect(writer.mock.calls.map(([, text]) => JSON.parse(text).length)).toEqual([0, 1, 2]);
    expect(await readFile(path, "utf8")).toBe(JSON.stringify([record("one"), record("two")]));
  });

  it("rejects the acceptance barrier on write failure and lets later writes recover", async () => {
    const path = await fixture();
    const writer = vi.fn(writePrivateFile);
    const ledger = await createCommunicationLedger(path, writer);
    ledger.messages.set("one", record("one"));
    writer.mockRejectedValueOnce(new Error("disk unavailable"));
    const dispatch = vi.fn();
    await expect(ledger.persist().then(dispatch)).rejects.toThrow("disk unavailable");
    expect(dispatch).not.toHaveBeenCalled();
    await expect(ledger.flush()).rejects.toThrow("disk unavailable");
    expect(await readFile(path, "utf8")).toBe("[]");
    await ledger.persist();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([record("one")]);
  });

  it.each(["{broken", '{"not":"an array"}'])("does not overwrite malformed legacy input: %s", async (text) => {
    const path = await fixture();
    await writeFile(path, text);
    const writer = vi.fn(writePrivateFile);
    await expect(createCommunicationLedger(path, writer)).rejects.toThrow();
    expect(writer).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it("preserves legacy bytes and settled ACKs; only pending dispatch becomes unknown", async () => {
    const path = await fixture();
    const records = [record("ack"), record("reject", "rejected"), record("unknown", "unknown"), record("queue", "queued")];
    const text = JSON.stringify(records);
    await writeFile(path, text);
    const ledger = await createCommunicationLedger(path);
    expect(await readFile(path, "utf8")).toBe(text);
    expect(ledger.findByIdempotencyKey("key-ack", { kind: "external" })).toEqual(records[0]);
    expect(ledger.findByIdempotencyKey("missing", { kind: "external" })).toBeUndefined();
    ledger.messages.set("pending", { ...record("pending"), detail: "Dispatch pending" });
    await ledger.persist();
    const reopened = await createCommunicationLedger(path);
    expect(reopened.messages.get("pending")).toMatchObject({ state: "unknown", detail: "Host response unavailable; do not blindly resend" });
    expect([...reopened.messages.values()].slice(0, 4)).toEqual(records);
  });

  it("keeps the legacy capacity boundary without evicting settled records", async () => {
    const ledger = await createCommunicationLedger(await fixture());
    for (let i = 0; i < 9999; i++) ledger.messages.set(String(i), record(String(i)));
    expect(ledger.isFull()).toBe(false);
    ledger.messages.set("last", record("last"));
    expect(ledger.isFull()).toBe(true);
    expect(ledger.messages.get("0")).toEqual(record("0"));
  });
});

it("looks up idempotency keys only within the authenticated principal namespace", async () => {
  const ledger = await createCommunicationLedger(await fixture());
  const a = { kind: "session" as const, sessionId: "a:b", tabId: "c" };
  const b = { kind: "session" as const, sessionId: "a", tabId: "b:c" };
  const legacy = record("legacy");
  const first = { ...record("first"), idempotencyKey: legacy.idempotencyKey, principal: a };
  const second = { ...record("second"), idempotencyKey: legacy.idempotencyKey, principal: b };
  for (const value of [legacy, first, second]) ledger.messages.set(value.envelope.messageId, value);
  expect(ledger.findByIdempotencyKey(legacy.idempotencyKey!, a)).toBe(first);
  expect(ledger.findByIdempotencyKey(legacy.idempotencyKey!, b)).toBe(second);
  expect(ledger.findByIdempotencyKey(legacy.idempotencyKey!, { kind: "external" })).toBe(legacy);
});

describe("communication ledger write deadline", () => {
  /** A writer whose next call hangs until released. */
  async function stuckLedger() {
    const path = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let stuck = false;
    const writer = vi.fn(async (file: string, text: string) => {
      if (stuck) { stuck = false; await held; }
      await writePrivateFile(file, text);
    });
    // Wide enough for a real write on a loaded machine: the same deadline covers the writes after release.
    const ledger = await createCommunicationLedger(path, writer, { writeDeadlineMs: 250 });
    stuck = true;
    const ids = (text: string) => (JSON.parse(text) as CommunicationRecord[]).map(entry => entry.envelope.messageId);
    return { path, writer, ledger, release, ids, onDisk: async () => ids(await readFile(path, "utf8")) };
  }

  it("times out, keeps one active write, and writes the latest state once after release", async () => {
    const f = await stuckLedger();
    f.ledger.messages.set("dropped", record("dropped"));
    f.ledger.messages.set("one", record("one"));
    const first = f.ledger.persist();
    const queued = f.ledger.persist();
    const firstError = await first.catch(error => error);
    expect(firstError).toBeInstanceOf(StorageTimeoutError);
    expect(firstError).toMatchObject({ code: "storage_timeout" });
    await expect(queued).rejects.toThrow("storage_timeout");
    f.ledger.messages.delete("dropped");
    f.ledger.messages.set("two", record("two"));
    let settledAtOnce = false;
    const later = f.ledger.persist().catch(error => { settledAtOnce = true; return error; });
    await Promise.resolve(); await Promise.resolve();
    expect(settledAtOnce).toBe(true);
    expect(await later).toBeInstanceOf(StorageTimeoutError);
    await expect(f.ledger.flush()).rejects.toThrow("storage_timeout");
    expect(f.writer).toHaveBeenCalledTimes(2); // the initial write and the stuck one
    f.release();
    await f.ledger.flush();
    expect(f.writer).toHaveBeenCalledTimes(3);
    expect(f.ids(f.writer.mock.calls[2]![1])).toEqual(["one", "two"]);
    expect(await f.onDisk()).toEqual(["one", "two"]);
    await f.ledger.persist();
    expect(f.writer).toHaveBeenCalledTimes(4);
  });

  it("removes a deleted record that the late write put on disk", async () => {
    const f = await stuckLedger();
    f.ledger.messages.set("refused", record("refused"));
    await expect(f.ledger.persist()).rejects.toThrow("storage_timeout");
    f.ledger.messages.delete("refused");
    f.release();
    await vi.waitFor(async () => {
      expect(f.writer).toHaveBeenCalledTimes(3);
      expect(await f.onDisk()).toEqual([]);
    });
  });

  it("logs a failed follow-up write instead of rejecting anyone", async () => {
    const f = await stuckLedger();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(f.ledger.persist()).rejects.toThrow("storage_timeout");
      f.writer.mockRejectedValueOnce(new Error("disk unavailable"));
      f.release();
      await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
      await expect(f.ledger.flush()).resolves.toBeUndefined();
    } finally { logged.mockRestore(); }
  });

  it("does not rewrite on its own when every write is slow", async () => {
    const path = await fixture();
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const writer = vi.fn(async (file: string, text: string) => { await sleep(60); await writePrivateFile(file, text); });
    const ledger = await createCommunicationLedger(path, writer, { writeDeadlineMs: 20 });
    await sleep(200);
    expect(writer).toHaveBeenCalledTimes(1); // slow, but nobody was refused
    ledger.messages.set("one", record("one"));
    await expect(ledger.persist()).rejects.toThrow("storage_timeout");
    await vi.waitFor(() => expect(writer).toHaveBeenCalledTimes(3)); // the refused write and its follow-up
    await sleep(250);
    expect(writer).toHaveBeenCalledTimes(3);
  });
});
