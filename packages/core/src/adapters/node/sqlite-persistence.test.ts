import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { SqlitePersistenceAdapter, WriteBehindHistorySink, type HistorySinkLogger } from "./sqlite-persistence.js";
import type { CheckpointRecord } from "../../ports/checkpoints.js";
import type {
  ContinuationClaim,
  CreateSessionFromSourceResult,
  PersistencePort,
  SessionDeleteSummary,
  SessionMeta,
} from "../../ports/persistence.js";
import { COMPACTION_RECORD_MAX_PER_SESSION } from "../../types/compaction.js";
import type { HistoryItem } from "../../types/history.js";
import { ConversationHistory } from "../../context/history.js";
import { toSdkMessages } from "../../provider/sdk-mapping.js";

function makeItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
  return {
    id: "item-1",
    createdAt: 0,
    message: { role: "user", content: "hello" },
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: "cp-1",
    sessionId: "s1",
    commitHash: "hash-1",
    createdAt: 1,
    reason: "auto",
    label: "a turn",
    historyJson: "[]",
    ...overrides,
  };
}

describe("SqlitePersistenceAdapter", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rechecks the migration version after another adapter wins the write lock", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-migration-race-"));
    const path = join(tmpDir, "test.sqlite");
    const setup = new SqlitePersistenceAdapter(path);
    await setup.createSession({ id: "s", workspace: "/w", model: "m", mode: "build" });
    await setup.close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TRIGGER IF EXISTS sync_active_core_selection; DROP TRIGGER IF EXISTS sync_core_segment_selection; ALTER TABLE sessions DROP COLUMN core_pending_selection_json; ALTER TABLE sessions DROP COLUMN core_reasoning_effort_json; DELETE FROM schema_migrations WHERE version >= 37");
    raw.close();

    const first = new SqlitePersistenceAdapter(path);
    const second = new SqlitePersistenceAdapter(path);
    const originalExec = DatabaseSync.prototype.exec;
    let competitor: Promise<SessionMeta | null> | undefined;
    let injected = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE" && !injected) {
        injected = true;
        competitor = second.getRootSession("s");
      }
      return originalExec.call(this, sql);
    });
    try {
      expect(await first.getRootSession("s")).toMatchObject({ id: "s" });
      expect(injected).toBe(true);
      expect(await competitor).toMatchObject({ id: "s" });
      const verify = new DatabaseSync(path, { readOnly: true });
      try { expect(verify.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 37").get()).toMatchObject({ n: 1 }); }
      finally { verify.close(); }
    } finally {
      spy.mockRestore();
      await first.close();
      await second.close();
    }
  });

  it("persists independent user titles before and after session creation", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-user-title-"));
    const path = join(tmpDir, "test.sqlite");
    const adapter = new SqlitePersistenceAdapter(path);
    expect(adapter.setSessionUserTitle("s1", "Custom", true)).toBe(true);
    expect(adapter.setSessionUserTitle("missing", "No", false)).toBe(false);
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build", title: "Base" });
    const before = await adapter.getRootSession("s1");
    expect(before).toMatchObject({ title: "Base", userTitle: "Custom" });
    expect((await adapter.listRootSessions({ perWorkspaceLimit: 5 }))[0]).toMatchObject({ userTitle: "Custom" });
    expect((await adapter.listRootSessions())[0]).toMatchObject({ userTitle: "Custom" });
    adapter.clearUnmaterializedSessionUserTitle("s1");
    await adapter.close();
    const reopened = new SqlitePersistenceAdapter(path);
    expect(reopened.readSessionTitles("s1")).toEqual({ title: "Base", userTitle: "Custom" });
    expect(reopened.setSessionUserTitle("s1", null, false)).toBe(true);
    expect(await reopened.getRootSession("s1")).toMatchObject({ title: "Base", updatedAt: before?.updatedAt });
    await reopened.close();
  });

  it("isolates user titles across connections and cleans them on delete", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-user-title-cleanup-"));
    const path = join(tmpDir, "test.sqlite");
    const a = new SqlitePersistenceAdapter(path); const b = new SqlitePersistenceAdapter(path);
    await a.createSession({ id: "root", workspace: "/w", model: "m", mode: "build", title: "Original" });
    await a.createSession({ id: "child", workspace: "/w", model: "m", mode: "build", parentSessionId: "root", spawnToolCallId: "call" });
    expect(a.setSessionUserTitle("child", "Denied", true)).toBe(false);
    expect(a.setSessionUserTitle("root", "User", false)).toBe(true);
    await b.touchSession("root", { title: "New base" });
    expect(a.readSessionTitles("root")).toEqual({ title: "New base", userTitle: "User" });
    await a.deleteSession("root");
    expect(b.readSessionTitles("root").userTitle).toBeNull();
    expect(a.setSessionUserTitle("pending", "Temporary", true)).toBe(true);
    a.clearUnmaterializedSessionUserTitle("pending");
    expect(a.readSessionTitles("pending").userTitle).toBeNull();
    await a.close(); await b.close();
    const strict = new SqlitePersistenceAdapter(path, { strictSessionSchema: true });
    expect(await strict.getRootSession("root")).toBeNull(); await strict.close();
  });

  it("quarantines the adapter when rollback fails instead of accepting a lost write", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-rollback-quarantine-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build",title:"before"});
    const originalExec = DatabaseSync.prototype.exec;
    const exec = vi.spyOn(DatabaseSync.prototype,"exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "ROLLBACK") throw new Error("synthetic rollback failure");
      return originalExec.call(this,sql);
    });
    try {
      await expect(adapter.replaceHistory("s1",[makeItem({id:"dup"}),makeItem({id:"dup"})])).rejects.toThrow("synthetic rollback failure");
      await expect(adapter.touchSession("s1",{title:"must not succeed"})).rejects.toThrow(/quarantin/i);
      await expect(adapter.loadHistory("s1")).rejects.toThrow(/quarantin/i);
      await expect(adapter.appendHistory("s1",[])).rejects.toThrow(/quarantin/i);
      await expect(adapter.discardCompactionRecords("s1",[])).rejects.toThrow(/quarantin/i);
      await expect(adapter.deleteSessions([])).rejects.toThrow(/quarantin/i);
      const sink = new WriteBehindHistorySink(adapter,"s1",{logger:{error:vi.fn()}});
      sink.append([makeItem({id:"after-quarantine"})]);
      await expect(sink.flush()).resolves.toBeUndefined();
      await expect(sink.flushChecked()).rejects.toThrow("persistence failed");
      await adapter.close();
      await expect(adapter.touchSession("s1",{title:"still blocked"})).rejects.toThrow(/quarantin/i);
    } finally { exec.mockRestore(); await adapter.close(); }
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBe("before"); expect(await verify.loadHistory("s1")).toEqual([]); }
    finally { await verify.close(); }
  });

  it("quarantines when a rollback error only claims no transaction is active", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-ambiguous-rollback-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build",title:"before"});
    const originalExec = DatabaseSync.prototype.exec;
    const exec = vi.spyOn(DatabaseSync.prototype,"exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      // Synthetic fault: the SQL is deliberately not executed.
      if (sql === "ROLLBACK") throw new Error("cannot rollback - no transaction is active");
      return originalExec.call(this,sql);
    });
    try {
      await expect(adapter.replaceHistory("s1",[makeItem({id:"dup"}),makeItem({id:"dup"})])).rejects.toThrow("UNIQUE constraint failed");
      await expect(adapter.touchSession("s1",{title:"must not succeed"})).rejects.toThrow(/quarantin/i);
    } finally { exec.mockRestore(); await adapter.close(); }
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBe("before"); expect(await verify.loadHistory("s1")).toEqual([]); }
    finally { await verify.close(); }
  });

  it("quarantines after public close fails and allows cleanup retry", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-public-close-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build",title:"before"});
    const close = vi.spyOn(DatabaseSync.prototype,"close").mockImplementationOnce(() => {throw new Error("synthetic close failure");});
    try {
      await expect(adapter.close()).rejects.toThrow("synthetic close failure");
      await expect(adapter.touchSession("s1",{title:"blocked"})).rejects.toThrow(/quarantin/i);
      await expect(adapter.close()).resolves.toBeUndefined();
      await expect(adapter.getRootSession("s1")).rejects.toThrow(/quarantin/i);
    } finally { close.mockRestore(); await adapter.close(); }
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBe("before"); } finally { await verify.close(); }
  });

  it.each(["ABORT", "ROLLBACK"])("handles SQLite %s conservatively after rollback", async (action) => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-safe-rollback-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build",title:"before"});
    await adapter.appendHistory("s1",[makeItem({id:"existing"})]);
    await adapter.close();
    const db = new DatabaseSync(dbPath);
    try { db.exec(`CREATE TRIGGER synthetic_abort BEFORE DELETE ON history_items BEGIN SELECT RAISE(${action}, 'synthetic failure'); END`); }
    finally { db.close(); }
    try {
      await expect(adapter.replaceHistory("s1",[])).rejects.toThrow("synthetic failure");
      if (action === "ABORT") {
        await expect(adapter.touchSession("s1",{title:"committed"})).resolves.toBeUndefined();
        expect((await adapter.getRootSession("s1"))?.title).toBe("committed");
      } else {
        await expect(adapter.touchSession("s1",{title:"blocked"})).rejects.toThrow(/quarantin/i);
      }
    } finally { await adapter.close(); }
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBe(action === "ABORT" ? "committed" : "before"); expect(await verify.loadHistory("s1")).toHaveLength(1); }
    finally { await verify.close(); }
  });

  it("quarantines the worktree claim path when its rollback fails", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-claim-quarantine-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build",title:"before"});
    await adapter.close();
    const db = new DatabaseSync(dbPath);
    try { db.exec("CREATE TRIGGER reject_claim BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic claim failure'); END"); }
    finally { db.close(); }
    const originalExec = DatabaseSync.prototype.exec;
    const exec = vi.spyOn(DatabaseSync.prototype,"exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "ROLLBACK") throw new Error("synthetic rollback failure");
      return originalExec.call(this,sql);
    });
    try {
      await expect(adapter.claimWorktree("s1","/w/new",{worktreeCleanup:{path:"/w/new",mode:"auto",ownedByAnyCode:true}})).rejects.toThrow("synthetic rollback failure");
      await expect(adapter.touchSession("s1",{title:"must not succeed"})).rejects.toThrow(/quarantin/i);
    } finally { exec.mockRestore(); await adapter.close(); }
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBe("before"); } finally { await verify.close(); }
  });

  it("stays quarantined when closing the broken connection fails, and permits cleanup retry", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-close-quarantine-"));
    const dbPath = join(tmpDir,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.createSession({id:"s1",workspace:"/w",model:"m",mode:"build"});
    const originalExec = DatabaseSync.prototype.exec;
    const exec = vi.spyOn(DatabaseSync.prototype,"exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "ROLLBACK") throw new Error("synthetic rollback failure");
      return originalExec.call(this,sql);
    });
    const close = vi.spyOn(DatabaseSync.prototype,"close").mockImplementationOnce(() => { throw new Error("synthetic close failure"); });
    try {
      await expect(adapter.replaceHistory("s1",[makeItem({id:"dup"}),makeItem({id:"dup"})])).rejects.toThrow("synthetic close failure");
      await expect(adapter.touchSession("s1",{title:"blocked"})).rejects.toThrow(/quarantin/i);
    } finally { exec.mockRestore(); close.mockRestore(); }
    await expect(adapter.close()).resolves.toBeUndefined();
    await expect(adapter.listRootSessions()).rejects.toThrow(/quarantin/i);
    const verify = new SqlitePersistenceAdapter(dbPath);
    try { expect((await verify.getRootSession("s1"))?.title).toBeUndefined(); expect(await verify.loadHistory("s1")).toEqual([]); }
    finally { await verify.close(); }
  });

  describe("session CRUD", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("creates and fetches a session (:memory:)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({
        id: "s1",
        workspace: "/workspace",
        model: "glm-5.2",
        mode: "build",
      });
      expect(created).toEqual({
        id: "s1",
        workspace: "/workspace",
        model: "glm-5.2",
        mode: "build",
        createdAt: 1_000,
        updatedAt: 1_000,
      });

      const fetched = await adapter.getRootSession("s1");
      expect(fetched).toEqual(created);
    });

    it("persists both explicit Codex speed choices", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "speed", workspace: "/w", model: "m", mode: "build" });
      expect((await adapter.getRootSession("speed"))?.codexFast).toBeUndefined();
      await adapter.touchSession("speed", { codexFast: true });
      expect((await adapter.getRootSession("speed"))?.codexFast).toBe(true);
      await adapter.touchSession("speed", { codexFast: false });
      expect((await adapter.getRootSession("speed"))?.codexFast).toBe(false);
      await adapter.touchSession("speed", { codexFast: null });
      expect((await adapter.getRootSession("speed"))?.codexFast).toBeUndefined();
    });

    it("getSession returns null for an unknown id", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      expect(await adapter.getRootSession("missing")).toBeNull();
    });

    it("listSessions filters by workspace, respects limit, and orders by updatedAt desc", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "a", workspace: "/w1", model: "m", mode: "build" });
      vi.setSystemTime(2_000);
      await adapter.createSession({ id: "b", workspace: "/w1", model: "m", mode: "build" });
      vi.setSystemTime(3_000);
      await adapter.createSession({ id: "c", workspace: "/w2", model: "m", mode: "build" });

      const w1Sessions = await adapter.listRootSessions({ workspace: "/w1" });
      expect(w1Sessions.map((s) => s.id)).toEqual(["b", "a"]);

      const limited = await adapter.listRootSessions({ limit: 1 });
      expect(limited.map((s) => s.id)).toEqual(["c"]);
    });

    it("perWorkspaceLimit caps WITHIN each project — a busy project cannot push another project's sessions out of the page", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      for (let i = 0; i < 60; i++) {
        vi.setSystemTime(10_000 + i);
        await adapter.createSession({ id: `a${i}`, workspace: "/a", model: "m", mode: "build" });
      }
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(1_000 + i);
        await adapter.createSession({ id: `b${i}`, workspace: "/b", model: "m", mode: "build" });
      }

      const page = await adapter.listRootSessions({ perWorkspaceLimit: 51 });
      const aRows = page.filter((s) => s.workspace === "/a");
      const bRows = page.filter((s) => s.workspace === "/b");
      expect(aRows).toHaveLength(51); // the probe slice (LIMIT+1), recency-ordered
      expect(aRows[0]!.id).toBe("a59");
      expect(bRows.map((s) => s.id)).toEqual(["b2", "b1", "b0"]); // the old project survives whole
      expect(page.map((s) => s.id)).toEqual([
        ...Array.from({ length: 51 }, (_, i) => `a${59 - i}`),
        "b2",
        "b1",
        "b0",
      ]);

      // the global limit keeps its meaning on top of the per-project slice
      const limited = await adapter.listRootSessions({ perWorkspaceLimit: 51, limit: 1 });
      expect(limited.map((s) => s.id)).toEqual(["a59"]);
    });

    it("touchSession patches title/mode/model and bumps updatedAt", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m1", mode: "build" });

      vi.setSystemTime(5_000);
      await adapter.touchSession("s1", { title: "My session", mode: "plan", model: "m2" });

      const updated = await adapter.getRootSession("s1");
      expect(updated).toEqual({
        id: "s1",
        workspace: "/w",
        model: "m2",
        mode: "plan",
        title: "My session",
        createdAt: 1_000,
        updatedAt: 5_000,
      });
    });

    it("touchSession with no patch still bumps updatedAt", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m1", mode: "build" });
      vi.setSystemTime(9_000);
      await adapter.touchSession("s1");
      expect((await adapter.getRootSession("s1"))?.updatedAt).toBe(9_000);
    });

    it("persists generic external-engine metadata without interpreting it", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({
        id: "s1",
        workspace: "/w",
        model: "effective-model",
        mode: "build",
        engineId: "codex",
        externalSessionRef: "native-thread-opaque",
      });

      vi.setSystemTime(5_000);
      await adapter.touchSession("s1", { externalSessionRef: "native-thread-resumed" });

      expect(await adapter.getRootSession("s1")).toMatchObject({
        engineId: "codex",
        externalSessionRef: "native-thread-resumed",
        updatedAt: 5_000,
      });
    });

    it("round-trips project/worktree metadata and a pending rehost through create/get/list", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const input = {
        id: "s-wt",
        workspace: "/repo/.anycode/worktrees/task-5",
        projectRoot: "/repo",
        worktree: {
          id: "task-5",
          path: "/repo/.anycode/worktrees/task-5",
          branch: "anycode/task-5",
          baseRef: "main",
          ownedByAnyCode: true,
        },
        continuationPending: true,
        worktreeExitNoticePending: true,
        worktreeTransition: {
          origin: "tool" as const,
          kind: "enter_worktree" as const,
          projectRoot: "/repo",
          fromWorkspace: "/repo",
          toWorkspace: "/repo/.anycode/worktrees/task-5",
          worktree: {
            id: "task-5",
            path: "/repo/.anycode/worktrees/task-5",
            branch: "anycode/task-5",
            baseRef: "main",
            ownedByAnyCode: true,
          },
          toolCallId: "call-1",
        },
        model: "m",
        mode: "build" as const,
      };

      const created = await adapter.createSession(input);
      expect(created).toEqual({ ...input, createdAt: 1_000, updatedAt: 1_000 });
      expect(await adapter.getRootSession("s-wt")).toEqual(created);
      expect(await adapter.listRootSessions({ workspace: input.workspace })).toEqual([created]);

      await adapter.touchSession("s-wt", { worktreeExitNoticePending: false });
      expect((await adapter.getRootSession("s-wt"))?.worktreeExitNoticePending).toBeUndefined();
    });

    it("round-trips the exact cleanup branch through create/get/list", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const input = {
        id: "s-cleanup-branch",
        workspace: "/repo",
        continuationPending: true,
        continuationMode: "none" as const,
        worktreeCleanup: {
          path: "/repo/.anycode/worktrees/task-5",
          mode: "auto" as const,
          ownedByAnyCode: true,
          branch: "anycode-wt/task-5",
        },
        model: "m",
        mode: "build" as const,
      };

      const created = await adapter.createSession(input);

      expect(created).toEqual({ ...input, createdAt: 1_000, updatedAt: 1_000 });
      expect(await adapter.getRootSession(input.id)).toEqual(created);
      expect(await adapter.listRootSessions({ workspace: input.workspace })).toEqual([created]);

      vi.setSystemTime(2_000);
      await adapter.touchSession(input.id, {
        worktreeCleanup: {
          path: input.worktreeCleanup.path,
          mode: input.worktreeCleanup.mode,
          ownedByAnyCode: input.worktreeCleanup.ownedByAnyCode,
        },
      });
      expect((await adapter.getRootSession(input.id))?.worktreeCleanup).toEqual({
        path: input.worktreeCleanup.path,
        mode: input.worktreeCleanup.mode,
        ownedByAnyCode: input.worktreeCleanup.ownedByAnyCode,
      });
    });

    it("round-trips a pinned connectionId through create/get/list (W10)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({
        id: "s-conn",
        workspace: "/repo",
        model: "m",
        mode: "build",
        connectionId: "conn-abc",
      });
      expect(created.connectionId).toBe("conn-abc");
      expect((await adapter.getRootSession("s-conn"))?.connectionId).toBe("conn-abc");
      expect((await adapter.listRootSessions({ workspace: "/repo" }))[0]?.connectionId).toBe("conn-abc");
    });

    it("omits connectionId entirely for a session created without one (legacy metadata)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({ id: "s-legacy", workspace: "/repo", model: "m", mode: "build" });
      expect("connectionId" in created).toBe(false);
      expect("connectionId" in ((await adapter.getRootSession("s-legacy")) ?? {})).toBe(false);
    });

    it("patches connectionId through touchSession", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s-touch", workspace: "/repo", model: "m", mode: "build" });
      await adapter.touchSession("s-touch", { connectionId: "conn-xyz" });
      expect((await adapter.getRootSession("s-touch"))?.connectionId).toBe("conn-xyz");
    });

    it("round-trips a codexProfileId through create/get/list (codex-profiles W3-F)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({
        id: "s-profile",
        workspace: "/repo",
        model: "m",
        mode: "build",
        codexProfileId: "work",
      });
      expect(created.codexProfileId).toBe("work");
      expect((await adapter.getRootSession("s-profile"))?.codexProfileId).toBe("work");
      expect((await adapter.listRootSessions({ workspace: "/repo" }))[0]?.codexProfileId).toBe("work");
    });

    it("omits codexProfileId entirely for a session created without one (legacy/system metadata)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({ id: "s-legacy-profile", workspace: "/repo", model: "m", mode: "build" });
      expect("codexProfileId" in created).toBe(false);
      expect("codexProfileId" in ((await adapter.getRootSession("s-legacy-profile")) ?? {})).toBe(false);
    });

    it("patches codexProfileId through touchSession", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s-touch-profile", workspace: "/repo", model: "m", mode: "build" });
      await adapter.touchSession("s-touch-profile", { codexProfileId: "personal" });
      expect((await adapter.getRootSession("s-touch-profile"))?.codexProfileId).toBe("personal");
    });

    it("round-trips parentSessionId/spawnToolCallId through create/get (S2a A1)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-1", workspace: "/repo", model: "m", mode: "build" });
      const created = await adapter.createSession({
        id: "child-1",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "parent-1",
        spawnToolCallId: "call-1",
      });
      expect(created.parentSessionId).toBe("parent-1");
      expect(created.spawnToolCallId).toBe("call-1");
      // getRootSession must NOT see a child (that is A2's contract, pinned
      // here too since the row already carries a parent at this point).
      expect(await adapter.getRootSession("child-1")).toBeNull();
      const fetched = await adapter.getSessionById("child-1");
      expect(fetched?.parentSessionId).toBe("parent-1");
      expect(fetched?.spawnToolCallId).toBe("call-1");
    });

    it("omits parentSessionId/spawnToolCallId entirely for a root session (legacy-equivalent shape)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({ id: "root-1", workspace: "/repo", model: "m", mode: "build" });
      expect("parentSessionId" in created).toBe(false);
      expect("spawnToolCallId" in created).toBe(false);
      const fetched = await adapter.getRootSession("root-1");
      expect(fetched !== null && "parentSessionId" in fetched).toBe(false);
      expect(fetched !== null && "spawnToolCallId" in fetched).toBe(false);
    });

    it("rejects a second child session with the same (parentSessionId, spawnToolCallId) — unique index (migration v13)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-1", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child-1",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "parent-1",
        spawnToolCallId: "call-1",
      });

      await expect(
        adapter.createSession({
          id: "child-2",
          workspace: "/repo",
          model: "m",
          mode: "build",
          parentSessionId: "parent-1",
          spawnToolCallId: "call-1",
        }),
      ).rejects.toThrow();

      // A DIFFERENT parent may reuse the same spawnToolCallId — the unique
      // index is on the (parent, spawn) PAIR, not spawnToolCallId alone.
      await adapter.createSession({ id: "parent-2", workspace: "/repo", model: "m", mode: "build" });
      await expect(
        adapter.createSession({
          id: "child-3",
          workspace: "/repo",
          model: "m",
          mode: "build",
          parentSessionId: "parent-2",
          spawnToolCallId: "call-1",
        }),
      ).resolves.toBeTruthy();

      // Any number of root sessions (parentSessionId absent -> NULL) stay
      // unaffected: the unique index is scoped to `WHERE parent_session_id
      // IS NOT NULL`, and SQLite excludes NULL from a UNIQUE constraint.
      await expect(
        adapter.createSession({ id: "root-x", workspace: "/repo", model: "m", mode: "build" }),
      ).resolves.toBeTruthy();
      await expect(
        adapter.createSession({ id: "root-y", workspace: "/repo", model: "m", mode: "build" }),
      ).resolves.toBeTruthy();
    });

    it("rejects a one-sided (parentSessionId, spawnToolCallId) pair in EITHER direction — CHECK constraint (S2 review MAJOR, opus+Luna)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-1", workspace: "/repo", model: "m", mode: "build" });

      // parentSessionId without spawnToolCallId is legal TypeScript
      // (spawnToolCallId is optional on SessionMeta) but structurally
      // meaningless: the row would be invisible to listRootSessions/
      // getRootSession AND unreachable via getChildSession (which requires an
      // exact spawnToolCallId match), while the partial unique index never
      // catches it (a NULL spawnToolCallId never collides with another NULL).
      await expect(
        adapter.createSession({
          id: "half-child-1", workspace: "/repo", model: "m", mode: "build",
          parentSessionId: "parent-1",
        }),
      ).rejects.toThrow(/CHECK constraint failed/);

      // Mirror direction: spawnToolCallId without parentSessionId would leak
      // the row into listRootSessions/getRootSession as an ordinary root.
      await expect(
        adapter.createSession({
          id: "half-child-2", workspace: "/repo", model: "m", mode: "build",
          spawnToolCallId: "call-orphan",
        }),
      ).rejects.toThrow(/CHECK constraint failed/);
    });

    it("normalizes an empty-string parentSessionId/spawnToolCallId to the same NULL pair an absent one gets — an empty string is NOT NULL in SQL (excluded from listRootSessions) but read back as root by rowToSessionMeta's length>0 guard; createSession must not let that pair ever reach the row", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const created = await adapter.createSession({
        id: "empty-strings", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "", spawnToolCallId: "",
      });
      expect("parentSessionId" in created).toBe(false);
      expect("spawnToolCallId" in created).toBe(false);

      // SQL and the projection must agree: an empty-string pair is a root
      // everywhere, never a child hidden from listRootSessions/getRootSession
      // by the WHERE clause while still looking rootlike in the projection.
      expect((await adapter.listRootSessions()).map((s) => s.id)).toContain("empty-strings");
      expect(await adapter.getRootSession("empty-strings")).not.toBeNull();
    });

    it("atomically enters and exits a worktree, clearing false/default metadata on exit", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/repo", model: "m", mode: "build" });

      vi.setSystemTime(2_000);
      await adapter.touchSession("s1", {
        workspace: "/repo/.anycode/worktrees/task-5",
        projectRoot: "/repo",
        worktree: {
          id: "task-5",
          path: "/repo/.anycode/worktrees/task-5",
          branch: "anycode/task-5",
          baseRef: "main",
          ownedByAnyCode: false,
        },
        continuationPending: true,
      });
      expect(await adapter.getRootSession("s1")).toEqual({
        id: "s1",
        workspace: "/repo/.anycode/worktrees/task-5",
        projectRoot: "/repo",
        worktree: {
          id: "task-5",
          path: "/repo/.anycode/worktrees/task-5",
          branch: "anycode/task-5",
          baseRef: "main",
          ownedByAnyCode: false,
        },
        continuationPending: true,
        model: "m",
        mode: "build",
        createdAt: 1_000,
        updatedAt: 2_000,
      });

      vi.setSystemTime(3_000);
      await adapter.touchSession("s1", {
        workspace: "/repo",
        projectRoot: "/repo",
        worktree: null,
        continuationPending: true,
        worktreeCleanup: {
          path: "/repo/.anycode/worktrees/task-5",
          mode: "auto",
          ownedByAnyCode: true,
          branch: "anycode-wt/task-5",
        },
      });
      expect(await adapter.getRootSession("s1")).toEqual({
        id: "s1",
        workspace: "/repo",
        continuationPending: true,
        worktreeCleanup: {
          path: "/repo/.anycode/worktrees/task-5",
          mode: "auto",
          ownedByAnyCode: true,
          branch: "anycode-wt/task-5",
        },
        model: "m",
        mode: "build",
        createdAt: 1_000,
        updatedAt: 3_000,
      });

      vi.setSystemTime(4_000);
      await adapter.touchSession("s1", { continuationPending: false, worktreeCleanup: null });
      expect(await adapter.getRootSession("s1")).toEqual({
        id: "s1",
        workspace: "/repo",
        model: "m",
        mode: "build",
        createdAt: 1_000,
        updatedAt: 4_000,
      });
    });

    it("atomically grants a canonical worktree path to only one session", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "claim-a", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({ id: "claim-b", workspace: "/repo", model: "m", mode: "build" });
      const target = "/repo/.anycode/worktrees/shared";
      const claim = (id: string) => adapter.claimWorktree(id, target, {
        workspace: target,
        projectRoot: "/repo",
        worktree: {
          id: "shared",
          path: target,
          branch: "anycode-wt/shared",
          baseRef: "main",
          ownedByAnyCode: true,
        },
        continuationPending: true,
      });

      const outcomes = await Promise.all([claim("claim-a"), claim("claim-b")]);

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      const sessions = await adapter.listRootSessions();
      expect(sessions.filter((meta) => meta.worktree?.path === target)).toHaveLength(1);

      const reserved = "/repo/.anycode/worktrees/reserved";
      const reserve = (id: string) => adapter.claimWorktree(id, reserved, {
        projectRoot: "/repo",
        continuationPending: true,
        continuationMode: "none",
        worktreeCleanup: {
          path: reserved,
          mode: "auto",
          ownedByAnyCode: true,
          branch: "anycode-wt/reserved",
        },
      });
      const reservations = await Promise.all([reserve("claim-a"), reserve("claim-b")]);
      expect(reservations.filter(Boolean)).toHaveLength(1);
      expect((await adapter.listRootSessions()).filter((meta) => meta.worktreeCleanup?.path === reserved)).toEqual([
        expect.objectContaining({
          worktreeCleanup: {
            path: reserved,
            mode: "auto",
            ownedByAnyCode: true,
            branch: "anycode-wt/reserved",
          },
        }),
      ]);
    });

    it("does not let one session overwrite its own pending cleanup ledger with a retry", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "self", workspace: "/repo", model: "m", mode: "build" });
      const first = "/repo/.anycode/worktrees/first";
      const second = "/repo/.anycode/worktrees/second";
      const reserve = (target: string) => adapter.claimWorktree("self", target, {
        projectRoot: "/repo",
        continuationPending: true,
        continuationMode: "none",
        worktreeCleanup: {
          path: target,
          mode: "auto",
          ownedByAnyCode: true,
          branch: `anycode-wt/${target.endsWith("first") ? "first" : "second"}`,
        },
      });

      await expect(reserve(first)).resolves.toBe(true);
      await expect(reserve(second)).resolves.toBe(false);
      expect((await adapter.getRootSession("self"))?.worktreeCleanup).toEqual({
        path: first,
        mode: "auto",
        ownedByAnyCode: true,
        branch: "anycode-wt/first",
      });

      // The intended same-target creation-intent -> active transition remains
      // legal and atomically clears that exact cleanup reservation.
      await expect(adapter.claimWorktree("self", first, {
        workspace: first,
        projectRoot: "/repo",
        worktree: {
          id: "first",
          path: first,
          branch: "anycode-wt/first",
          baseRef: "HEAD",
          ownedByAnyCode: true,
        },
        continuationPending: true,
        worktreeCleanup: null,
      })).resolves.toBe(true);
      expect((await adapter.getRootSession("self"))?.worktree).toMatchObject({ path: first, branch: "anycode-wt/first" });
      expect((await adapter.getRootSession("self"))?.worktreeCleanup).toBeUndefined();
    });

    it("treats an unconfirmed exit transition as an atomic path claim", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const target = "/repo/.anycode/worktrees/pending-exit";
      const worktree = {
        id: "pending-exit",
        path: target,
        branch: "anycode-wt/pending-exit",
        baseRef: "HEAD",
        ownedByAnyCode: true,
      };
      await adapter.createSession({
        id: "exiting",
        workspace: "/repo",
        projectRoot: "/repo",
        continuationPending: true,
        continuationMode: "none",
        worktreeTransition: {
          origin: "chrome",
          kind: "exit_worktree",
          projectRoot: "/repo",
          fromWorkspace: target,
          toWorkspace: "/repo",
          worktree,
          cleanup: "keep",
        },
        model: "m",
        mode: "build",
      });
      await adapter.createSession({ id: "contender", workspace: "/repo", model: "m", mode: "build" });

      await expect(adapter.claimWorktree("contender", target, {
        workspace: target,
        projectRoot: "/repo",
        worktree,
        continuationPending: true,
      })).resolves.toBe(false);
      expect((await adapter.getRootSession("contender"))?.worktree).toBeUndefined();
    });
  });

  it("fails closed for partial or malformed persisted worktree columns", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-malformed-worktree-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const seed = new SqlitePersistenceAdapter(dbPath);
    await seed.createSession({ id: "partial", workspace: "/wt-partial", model: "m", mode: "build" });
    await seed.createSession({ id: "malformed", workspace: "/wt-malformed", model: "m", mode: "build" });
    await seed.close();

    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE sessions SET project_root = ?, worktree_id = ? WHERE id = ?").run(
      "/repo",
      "partial",
      "partial",
    );
    raw.prepare(
      `UPDATE sessions SET project_root = ?, worktree_id = ?, worktree_path = ?, worktree_branch = ?,
         worktree_base_ref = ?, worktree_owned_by_anycode = ? WHERE id = ?`,
    ).run("/repo", "bad", "/wt-malformed", "branch", "main", 7, "malformed");
    raw.close();

    const adapter = new SqlitePersistenceAdapter(dbPath);
    for (const id of ["partial", "malformed"]) {
      const session = await adapter.getRootSession(id);
      expect(session).toMatchObject({ id, projectRoot: "/repo" });
      expect(session?.worktree).toBeUndefined();
    }
    await adapter.close();
  });

  it("rolls back every relocation field together when enter or exit persistence fails", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-atomic-relocation-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const worktree = {
      id: "task-5",
      path: "/repo/.anycode/worktrees/task-5",
      branch: "anycode/task-5",
      baseRef: "main",
      ownedByAnyCode: true,
    };

    const seed = new SqlitePersistenceAdapter(dbPath);
    const original = await seed.createSession({ id: "s1", workspace: "/repo", model: "m", mode: "build" });
    await seed.close();

    let raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TRIGGER reject_enter BEFORE UPDATE ON sessions
      WHEN NEW.continuation_pending = 1
      BEGIN SELECT RAISE(ABORT, 'reject enter'); END`);
    raw.close();

    let adapter = new SqlitePersistenceAdapter(dbPath);
    await expect(
      adapter.touchSession("s1", {
        workspace: worktree.path,
        projectRoot: "/repo",
        worktree,
        continuationPending: true,
      }),
    ).rejects.toThrow("reject enter");
    expect(await adapter.getRootSession("s1")).toEqual(original);
    await adapter.close();

    raw = new DatabaseSync(dbPath);
    raw.exec("DROP TRIGGER reject_enter");
    raw.close();
    adapter = new SqlitePersistenceAdapter(dbPath);
    await adapter.touchSession("s1", {
      workspace: worktree.path,
      projectRoot: "/repo",
      worktree,
      continuationPending: true,
    });
    const entered = await adapter.getRootSession("s1");
    await adapter.close();

    raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TRIGGER reject_exit BEFORE UPDATE ON sessions
      WHEN OLD.continuation_pending = 1 AND NEW.continuation_pending = 0
      BEGIN SELECT RAISE(ABORT, 'reject exit'); END`);
    raw.close();

    adapter = new SqlitePersistenceAdapter(dbPath);
    await expect(
      adapter.touchSession("s1", {
        workspace: "/repo",
        projectRoot: "/repo",
        worktree: null,
        continuationPending: false,
      }),
    ).rejects.toThrow("reject exit");
    expect(await adapter.getRootSession("s1")).toEqual(entered);
    await adapter.close();
  });

  it("migrates v5 sessions through worktree/notice/cleanup-branch schema v9 and is idempotent across opens", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v5-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1), (2, 2), (3, 3), (4, 4), (5, 5);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT
      );
      INSERT INTO sessions VALUES ('legacy-v5', '/repo', 'm', 'build', 1, 2, NULL, NULL, NULL);
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    for (let open = 0; open < 2; open += 1) {
      const adapter = new SqlitePersistenceAdapter(dbPath);
      expect(await adapter.getRootSession("legacy-v5")).toEqual({
        id: "legacy-v5",
        workspace: "/repo",
        model: "m",
        mode: "build",
        createdAt: 1,
        updatedAt: 2,
      });
      await adapter.close();
    }

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    expect(
      migrated.prepare(
        `SELECT project_root, continuation_pending, worktree_exit_notice_pending, worktree_cleanup_branch
         FROM sessions WHERE id = ?`,
      ).get("legacy-v5"),
    ).toEqual({
      project_root: "/repo",
      continuation_pending: 0,
      worktree_exit_notice_pending: 0,
      worktree_cleanup_branch: null,
    });
    expect(
      (migrated.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map(({ name }) => name),
    ).toEqual(
      expect.arrayContaining([
        "project_root",
        "worktree_id",
        "worktree_path",
        "worktree_branch",
        "worktree_base_ref",
        "worktree_owned_by_anycode",
        "continuation_pending",
        "worktree_transition_json",
      ]),
    );
    migrated.close();
  });

  it("migrates a pre-connectionId (v9) database to v10 adding connection_id and is idempotent across opens (W10)", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v9-conn-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_cleanup_branch TEXT, worktree_transition_json TEXT
      );
      INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, project_root)
        VALUES ('legacy-v9', '/repo', 'm', 'build', 1, 2, '/repo');
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    // Opening the pre-migration DB must not crash, must migrate to v10, and a
    // legacy row (no connection_id) reads back with NO connectionId field.
    for (let open = 0; open < 2; open += 1) {
      const adapter = new SqlitePersistenceAdapter(dbPath);
      const legacy = await adapter.getRootSession("legacy-v9");
      expect(legacy?.id).toBe("legacy-v9");
      expect(legacy !== null && "connectionId" in legacy).toBe(false);
      await adapter.close();
    }

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    expect(
      (migrated.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["connection_id"]));
    expect(migrated.prepare("SELECT connection_id FROM sessions WHERE id = ?").get("legacy-v9")).toEqual({
      connection_id: null,
    });
    migrated.close();
  });

  it("migrates a pre-codexProfileId (v10) database to v11 adding codex_profile_id and is idempotent across opens (codex-profiles W3-F)", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v10-profile-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_cleanup_branch TEXT, worktree_transition_json TEXT,
        connection_id TEXT
      );
      INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, project_root)
        VALUES ('legacy-v10', '/repo', 'm', 'build', 1, 2, '/repo');
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    // Opening the pre-migration DB must not crash, must migrate to v11, and a
    // legacy row (no codex_profile_id) reads back with NO codexProfileId field.
    for (let open = 0; open < 2; open += 1) {
      const adapter = new SqlitePersistenceAdapter(dbPath);
      const legacy = await adapter.getRootSession("legacy-v10");
      expect(legacy?.id).toBe("legacy-v10");
      expect(legacy !== null && "codexProfileId" in legacy).toBe(false);
      await adapter.close();
    }

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    expect(
      (migrated.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["codex_profile_id"]));
    expect(migrated.prepare("SELECT codex_profile_id FROM sessions WHERE id = ?").get("legacy-v10")).toEqual({
      codex_profile_id: null,
    });
    migrated.close();
  });

  // found by the owner's live run on a real development database.
  // A migration version is a claim on a namespace shared by every branch that
  // ever opened this database, and the runner skips anything <= the recorded
  // MAX. A database carrying a HIGHER max than our own migration therefore
  // skips it silently and forever: the columns never appear and the host dies
  // on first insert with "table sessions has no column named
  // parent_session_id". Every other migration test above seeds a max BELOW
  // ours, so none of them can observe this — which is precisely why it reached
  // a real machine. Seeds the shape a real dev database had: v12 columns, but
  // 13/14/15 already recorded by an unmerged branch's own migrations.
  it("applies the child-session migration on a database whose recorded max version is HIGHER than v12 (foreign branch took 13-15)", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-foreign-max-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at)
        VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10),(11,11),(12,12),(13,13),(14,14),(15,15);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_cleanup_branch TEXT, worktree_transition_json TEXT,
        connection_id TEXT, codex_profile_id TEXT
      );
      CREATE TABLE claude_transcript_items (
        session_ref TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (session_ref, item_id)
      );
      INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, project_root)
        VALUES ('root-foreign', '/repo', 'm', 'build', 1, 2, '/repo');
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    const adapter = new SqlitePersistenceAdapter(dbPath);
    // The load-bearing assertion: creating a CHILD session is the exact
    // operation that died on the owner's machine. It exercises the columns
    // through the production write path, so it fails if the migration was
    // skipped — a PRAGMA check alone would only prove the DDL, not that the
    // adapter can use it.
    await adapter.createSession({
      id: "child-foreign",
      workspace: "/repo",
      model: "m",
      mode: "build",
      parentSessionId: "root-foreign",
      spawnToolCallId: "call-foreign",
    });
    const child = await adapter.getChildSession("root-foreign", "call-foreign");
    expect(child?.id).toBe("child-foreign");
    expect(child?.parentSessionId).toBe("root-foreign");
    await adapter.close();

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    migrated.close();
  });

  it("migrates a pre-child-session (v12) database to v16 adding parent_session_id/spawn_tool_call_id and is idempotent across opens (S2a A1, REAL adapter not a mock)", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v12-child-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10),(11,11),(12,12);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_cleanup_branch TEXT, worktree_transition_json TEXT,
        connection_id TEXT, codex_profile_id TEXT
      );
      CREATE TABLE claude_transcript_items (
        session_ref TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (session_ref, item_id)
      );
      INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, project_root)
        VALUES ('legacy-v12', '/repo', 'm', 'build', 1, 2, '/repo');
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    // Opening the pre-migration DB must not crash, must migrate to v16, and a
    // legacy row (NULL parent_session_id) reads back as a ROOT session — no
    // parentSessionId/spawnToolCallId field at all (the same "absence, not a
    // false flag" discipline every other additive column above follows).
    for (let open = 0; open < 2; open += 1) {
      const adapter = new SqlitePersistenceAdapter(dbPath);
      const legacy = await adapter.getRootSession("legacy-v12");
      expect(legacy?.id).toBe("legacy-v12");
      expect(legacy !== null && "parentSessionId" in legacy).toBe(false);
      expect(legacy !== null && "spawnToolCallId" in legacy).toBe(false);
      await adapter.close();
    }

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    expect(
      (migrated.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["parent_session_id", "spawn_tool_call_id"]));
    expect(
      migrated.prepare("SELECT parent_session_id, spawn_tool_call_id FROM sessions WHERE id = ?").get("legacy-v12"),
    ).toEqual({ parent_session_id: null, spawn_tool_call_id: null });

    // The unique partial index is live post-migration, on the REAL database
    // (not a mock): two children of the same parent sharing a spawn call id
    // collide; a root row (NULL parent) never does.
    migrated.prepare(
      `INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, parent_session_id, spawn_tool_call_id)
       VALUES (?, '/repo', 'm', 'build', 3, 3, ?, ?)`,
    ).run("child-a", "legacy-v12", "call-1");
    expect(() =>
      migrated.prepare(
        `INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, parent_session_id, spawn_tool_call_id)
         VALUES (?, '/repo', 'm', 'build', 4, 4, ?, ?)`,
      ).run("child-b", "legacy-v12", "call-1"),
    ).toThrow();
    migrated.close();
  });

  it("backfills a v8 cleanup branch only from an exact path-matching AnyCode transition", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v8-cleanup-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (8, 8);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_transition_json TEXT
      );
    `);
    const target = "/repo/.anycode/worktrees/legacy";
    const transition = (branch: string, worktreePath = target) => JSON.stringify({
      origin: "tool",
      kind: "exit_worktree",
      projectRoot: "/repo",
      fromWorkspace: worktreePath,
      toWorkspace: "/repo",
      worktree: {
        id: "legacy",
        path: worktreePath,
        branch,
        baseRef: "HEAD",
        ownedByAnyCode: true,
      },
      cleanup: "auto",
      toolCallId: "exit-v8",
    });
    const insert = old.prepare(
      `INSERT INTO sessions (
         id, workspace, model, mode, created_at, updated_at, project_root,
         continuation_pending, continuation_mode, worktree_cleanup_path,
         worktree_cleanup_mode, worktree_cleanup_owned_by_anycode, worktree_transition_json
       ) VALUES (?, '/repo', 'm', 'build', 1, 2, '/repo', 1, 'none', ?, 'auto', 1, ?)`,
    );
    insert.run("exact", target, transition("anycode-wt/legacy"));
    insert.run("foreign", target, transition("user/precious"));
    insert.run("mismatch", target, transition("anycode-wt/other", "/repo/.anycode/worktrees/other"));
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    const adapter = new SqlitePersistenceAdapter(dbPath);
    expect((await adapter.getRootSession("exact"))?.worktreeCleanup?.branch).toBe("anycode-wt/legacy");
    expect((await adapter.getRootSession("foreign"))?.worktreeCleanup?.branch).toBeUndefined();
    expect((await adapter.getRootSession("mismatch"))?.worktreeCleanup?.branch).toBeUndefined();
    await adapter.close();
  });

  it("migrates a pre-engine database and preserves its implicit core metadata", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-old-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1), (2, 2);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT
      );
      INSERT INTO sessions VALUES ('legacy', '/w', 'm', 'build', 1, 1, NULL);
    `);
    // v1 always created history_items; the v17 backfill reads it, so a
    // fixture claiming v1 is applied has to carry the table too.
    old.exec(
      `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
    );
    old.close();

    const adapter = new SqlitePersistenceAdapter(dbPath);
    await expect(adapter.getRootSession("legacy")).resolves.toMatchObject({
      id: "legacy",
      workspace: "/w",
      model: "m",
      mode: "build",
    });
    const legacy = await adapter.getRootSession("legacy");
    expect(legacy?.engineId).toBeUndefined();
    expect(legacy?.externalSessionRef).toBeUndefined();
    await adapter.close();
  });

  it("round-trips appended HistoryItems exactly through JSON serialization (:memory:)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const items: HistoryItem[] = [
      makeItem({ id: "u1", createdAt: 10, message: { role: "user", content: "hi there" } }),
      makeItem({
        id: "a1",
        createdAt: 11,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "let me check" },
            {
              type: "tool_call",
              toolCallId: "tc1",
              toolName: "Read",
              input: { path: "/a.ts", nested: { n: 1, list: [1, 2, 3] } },
            },
          ],
        },
        tokenEstimate: 42,
      }),
      makeItem({
        id: "t1",
        createdAt: 12,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "tc1", toolName: "Read", text: "file contents", status: "success" }],
        },
        kind: "normal",
      }),
    ];

    await adapter.appendHistory(session.id, items);
    const loaded = await adapter.loadHistory(session.id);

    expect(loaded).toEqual(items);
  });

  it("retains terminal errors when conversation history is replaced", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const error = { kind: "turn_error" as const, id: "e1", createdAt: 20, turnId: "t1", engine: "core", model: "m", error: { name: "ProviderError", message: "Failed", code: "network" } };
    await adapter.appendTurnError("s1", error);
    await adapter.replaceHistory("s1", [makeItem({ id: "u1" })]);
    expect(await adapter.loadTurnErrors("s1")).toEqual([error]);
    expect((await adapter.loadHistory("s1")).map((item) => item.id)).toEqual(["u1"]);
    adapter.close();
  });

  it("keeps compacted errors but removes later errors when restoring a legacy checkpoint", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const error = (id: string, createdAt: number) => ({ kind: "turn_error" as const, id, createdAt, turnId: id, engine: "core", model: "m", error: { name: "Error", message: id } });
    const old = error("old", 10);
    const discarded = error("discarded", 30);
    await adapter.appendTurnError("s1", old);
    await adapter.appendTurnError("s1", discarded);
    const summary = makeItem({ id: "summary", kind: "compact_summary", createdAt: 20 });
    expect(await adapter.restoreHistoryAndTurnErrors("s1", [summary])).toEqual(["discarded"]);
    expect(await adapter.loadTurnErrors("s1")).toEqual([old]);
    adapter.close();
  });

  it("builds the same model messages after storing a terminal error", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.appendHistory("s1", [makeItem({ id: "u1" })]);
    const build = (items: HistoryItem[]) => toSdkMessages(new ConversationHistory({ initial: items }).toMessages(), "openai-chat-completions");
    const before = build(await adapter.loadHistory("s1"));
    await adapter.appendTurnError("s1", { kind: "turn_error", id: "e1", createdAt: 20, turnId: "t1", engine: "core", model: "m", error: { name: "ProviderError", message: "not model context" } });
    expect(build(await adapter.loadHistory("s1"))).toEqual(before);
    expect(build((await adapter.loadCliCoreRootSnapshot("s1"))!.history)).toEqual(before);
    await adapter.close();
  });

  it("round-trips assistant reasoning parts with provider metadata and source, in order (GitHub #41)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const source = { transport: "anthropic-messages", provider: "Z.AI (GLM)", baseUrl: "https://api.z.ai/api/anthropic", model: "glm-5.3" };
    const items: HistoryItem[] = [
      makeItem({ id: "u1", createdAt: 10, message: { role: "user", content: "hi" } }),
      makeItem({
        id: "a1",
        createdAt: 11,
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "plan first", providerMetadata: { anthropic: { signature: "sig-1" } }, source },
            { type: "text", text: "checking" },
            { type: "reasoning", text: "", providerMetadata: { anthropic: { redactedData: "opaque" } }, source },
            { type: "reasoning", text: "", providerMetadata: { openrouter: { reasoningDetails: [] } }, source: { transport: "openai-chat-completions", provider: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "test" } },
            { type: "tool_call", toolCallId: "tc1", toolName: "Read", input: { path: "/a.ts" } },
          ],
        },
      }),
    ];

    await adapter.appendHistory(session.id, items);
    expect(await adapter.loadHistory(session.id)).toEqual(items);

    const reloaded = await adapter.loadHistory(session.id);
    expect(toSdkMessages(reloaded.map((item) => item.message), "openai-chat-completions", {
      transport: "openai-chat-completions", provider: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "test",
    })[1]).toMatchObject({ providerOptions: { openaiCompatible: { reasoning_details: [] } } });

    // The compaction path (replaceHistory) keeps the same shape.
    await adapter.replaceHistory(session.id, items);
    expect(await adapter.loadHistory(session.id)).toEqual(items);
    await adapter.close();
  });

  it("round-trips appended HistoryItems exactly through JSON serialization (tmp-file DB)", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const items: HistoryItem[] = [
      makeItem({ id: "u1", createdAt: 1 }),
      makeItem({ id: "u2", createdAt: 2, message: { role: "user", content: "second" } }),
    ];
    await adapter.appendHistory(session.id, items);
    await adapter.close();

    // Re-open a fresh adapter instance against the same file to confirm durability.
    const reopened = new SqlitePersistenceAdapter(dbPath);
    const loaded = await reopened.loadHistory(session.id);
    expect(loaded).toEqual(items);
    await reopened.close();
  });

  it(
    "advances updated_at to the newest appended item, so row order and the age label stop " +
      "reading a metadata-only column",
    async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-activity-"));
      const dbPath = join(tmpDir, "anycode.sqlite");
      const first = new SqlitePersistenceAdapter(dbPath);
      const session = await first.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await first.close();

      // Backdate the row four days: a session that has spoken since but whose
      // metadata was never edited again — exactly the shape that mis-sorted the
      // live sidebar. createSession stamps Date.now(), so without this the
      // append below could not be the newer of the two.
      const stale = session.createdAt - 4 * 24 * 60 * 60 * 1000;
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(stale, "s1");
      raw.close();

      const adapter = new SqlitePersistenceAdapter(dbPath);
      const newest = session.createdAt + 5_000;
      await adapter.appendHistory("s1", [
        makeItem({ id: "u1", createdAt: newest - 1_000 }),
        makeItem({ id: "u2", createdAt: newest }),
      ]);
      expect((await adapter.getRootSession("s1"))?.updatedAt).toBe(newest);

      // A rewrite of the same conversation (compaction) keeps the stamp: the
      // items carry their original clocks, so the newest one is unchanged.
      await adapter.replaceHistory("s1", [makeItem({ id: "c1", createdAt: newest })]);
      expect((await adapter.getRootSession("s1"))?.updatedAt).toBe(newest);
      await adapter.close();
    },
  );

  it("never walks updated_at backwards — an item older than the row's stamp leaves it alone", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-activity-back-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    // A late metadata edit (title change) legitimately stamps a time after the
    // last message. Replaying an older item must not undo it, or a compaction
    // that drops the tail would make a session look stale.
    await adapter.appendHistory("s1", [makeItem({ id: "u1", createdAt: session.updatedAt - 10_000 })]);

    expect((await adapter.getRootSession("s1"))?.updatedAt).toBe(session.updatedAt);
    await adapter.close();
  });

  it("migrates a v16 database to v17, backfilling updated_at from history and leaving a historyless row alone", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-v16-activity-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES
        (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10),(11,11),(12,12),(13,13),(14,14),(15,15),(16,16);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT,
        engine_id TEXT, external_session_ref TEXT, project_root TEXT,
        worktree_id TEXT, worktree_path TEXT, worktree_branch TEXT, worktree_base_ref TEXT,
        worktree_owned_by_anycode INTEGER, continuation_pending INTEGER NOT NULL DEFAULT 0,
        continuation_mode TEXT, worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0,
        worktree_cleanup_path TEXT, worktree_cleanup_mode TEXT,
        worktree_cleanup_owned_by_anycode INTEGER, worktree_cleanup_branch TEXT, worktree_transition_json TEXT,
        connection_id TEXT, codex_profile_id TEXT, parent_session_id TEXT, spawn_tool_call_id TEXT
      );
      CREATE TABLE history_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id)
      );
      INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, project_root)
        VALUES ('talked', '/repo', 'm', 'build', 1000, 1000, '/repo'),
               ('silent', '/repo', 'm', 'build', 2000, 2000, '/repo');
    `);
    const insert = old.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
    insert.run("talked", "h1", JSON.stringify(makeItem({ id: "h1", createdAt: 50_000 })));
    insert.run("talked", "h2", JSON.stringify(makeItem({ id: "h2", createdAt: 90_000 })));
    old.close();

    // Twice: the backfill is a migration, so the second open must find version
    // 17 already recorded and change nothing.
    for (let open = 0; open < 2; open += 1) {
      const adapter = new SqlitePersistenceAdapter(dbPath);
      expect((await adapter.getRootSession("talked"))?.updatedAt).toBe(90_000);
      // No history at all: the subquery is NULL, the row keeps its own stamp
      // rather than being zeroed by a naive UPDATE.
      expect((await adapter.getRootSession("silent"))?.updatedAt).toBe(2_000);
      await adapter.close();
    }

    const migrated = new DatabaseSync(dbPath);
    expect(
      (migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        ({ version }) => version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    migrated.close();
  });

  it(
    "round-trips a ToolResultPart.presentation (subagent card) exactly through " +
      "appendHistory/loadHistory AND replaceHistory/loadHistory (slice S1 W3, " +
      "CUT-S1 §3 W3 item 5 — the REAL adapter, not a mock sink)",
    async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

      const presentation = {
        subagent: {
          kind: "subagent" as const,
          version: 1 as const,
          target: { kind: "inline" as const },
          identity: { agentType: "explore", description: "look around", model: "glm-4.6", engine: "codex" as const },
          counters: { turns: 3, toolCalls: 5, lastTool: "Bash" },
          activity: {
            entries: [
              { toolName: "Bash", summary: "echo hi" },
              { toolName: "Read", summary: "/a.ts" },
            ],
            dropped: 12,
          },
          final: { status: "max_turns" as const, durationMs: 4321 },
        },
      };

      const items: HistoryItem[] = [
        makeItem({
          id: "t1",
          createdAt: 12,
          message: {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "call-agent-1",
                toolName: "Agent",
                text: "child result text",
                status: "max_turns",
                presentation,
              },
            ],
          },
        }),
      ];

      await adapter.appendHistory(session.id, items);
      const appended = await adapter.loadHistory(session.id);
      expect(appended).toEqual(items);
      expect(
        (appended[0]!.message as { content: Array<{ presentation?: unknown }> }).content[0]!.presentation,
      ).toEqual(presentation);

      // replaceHistory (compaction path) round-trips the same shape.
      await adapter.replaceHistory(session.id, items);
      const replaced = await adapter.loadHistory(session.id);
      expect(replaced).toEqual(items);

      await adapter.close();
    },
  );

  it("preserves append order across multiple calls", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    await adapter.appendHistory(session.id, [makeItem({ id: "1" })]);
    await adapter.appendHistory(session.id, [makeItem({ id: "2" }), makeItem({ id: "3" })]);

    const loaded = await adapter.loadHistory(session.id);
    expect(loaded.map((i) => i.id)).toEqual(["1", "2", "3"]);
  });

  it("replaceHistory atomically swaps the whole history", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.appendHistory(session.id, [makeItem({ id: "old-1" }), makeItem({ id: "old-2" })]);

    const replacement = [makeItem({ id: "new-1", kind: "compact_summary" })];
    await adapter.replaceHistory(session.id, replacement);

    const loaded = await adapter.loadHistory(session.id);
    expect(loaded).toEqual(replacement);
  });

  it("compaction records SURVIVE replaceHistory — a later compaction must not erase the rows of the earlier ones (GitHub #36)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    await adapter.appendCompactionRecord(session.id, {
      id: "rec-1",
      createdAt: 100,
      ok: true,
      summary: "first summary",
      summaryItemId: "item-1",
      prompt: "prompt one",
    });
    // A failed compaction leaves nothing in the history...
    await adapter.appendCompactionRecord(session.id, {
      id: "rec-2",
      createdAt: 200,
      ok: false,
      error: "model unavailable",
      prompt: "prompt two",
    });
    // ...and the next successful one REPLACES the history, deleting item-1.
    await adapter.replaceHistory(session.id, [makeItem({ id: "item-2", kind: "compact_summary" })]);

    expect(await adapter.loadHistory(session.id)).toHaveLength(1);
    const records = await adapter.listCompactionRecords(session.id);
    expect(records.map((record) => record.id)).toEqual(["rec-1", "rec-2"]);
    expect(records[0]).toMatchObject({ ok: true, summary: "first summary", summaryItemId: "item-1" });
    expect(records[1]).toMatchObject({ ok: false, error: "model unavailable" });
    // Prompt recorded at the time, not reconstructed from today's constant.
    expect(records.map((record) => record.prompt)).toEqual(["prompt one", "prompt two"]);
  });

  it("discardCompactionRecords drops exactly the named rows and keeps the rest (GitHub #36 review)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    for (const [id, createdAt] of [["kept", 100], ["discarded-a", 300], ["discarded-b", 400]] as const) {
      await adapter.appendCompactionRecord(session.id, { id, createdAt, ok: true, summary: `summary of ${id}` });
    }

    await adapter.discardCompactionRecords(session.id, ["discarded-a", "discarded-b"]);

    expect((await adapter.listCompactionRecords(session.id)).map((record) => record.id)).toEqual(["kept"]);
    // An empty id list is a no-op, not a full-table delete.
    await adapter.discardCompactionRecords(session.id, []);
    expect((await adapter.listCompactionRecords(session.id)).map((record) => record.id)).toEqual(["kept"]);
  });

  it("a truncation is DURABLE — a reopened database does not resurrect the rewound-away records", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-compaction-rewind-"));
    const dbPath = join(tmpDir, "anycode.sqlite");

    const first = new SqlitePersistenceAdapter(dbPath);
    await first.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await first.appendCompactionRecord("s1", { id: "kept", createdAt: 100, ok: true, summary: "kept summary" });
    await first.appendCompactionRecord("s1", { id: "rewound", createdAt: 300, ok: true, summary: "discarded summary" });
    await first.discardCompactionRecords("s1", ["rewound"]);
    await first.close();

    const reopened = new SqlitePersistenceAdapter(dbPath);
    // This is what a REOPEN reads — the row (and the summary text inside it)
    // must not come back.
    expect((await reopened.listCompactionRecords("s1")).map((record) => record.id)).toEqual(["kept"]);
    await reopened.close();
  });

  it("a session's records never leak to another session's truncate", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const one = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const two = await adapter.createSession({ id: "s2", workspace: "/w", model: "m", mode: "build" });
    await adapter.appendCompactionRecord(one.id, { id: "a", createdAt: 100, ok: true });
    await adapter.appendCompactionRecord(two.id, { id: "b", createdAt: 300, ok: true });

    await adapter.discardCompactionRecords(one.id, ["a"]);

    expect(await adapter.listCompactionRecords(one.id)).toEqual([]);
    expect((await adapter.listCompactionRecords(two.id)).map((record) => record.id)).toEqual(["b"]);
  });

  it("compaction records are idempotent per id and bounded per session", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const record = { id: "rec-x", createdAt: 5, ok: true, summary: "once" };
    await adapter.appendCompactionRecord(session.id, record);
    await adapter.appendCompactionRecord(session.id, { ...record, summary: "once, retried" });

    const written = await adapter.listCompactionRecords(session.id);
    expect(written).toHaveLength(1);
    expect(written[0]!.summary).toBe("once, retried");

    for (let i = 0; i < COMPACTION_RECORD_MAX_PER_SESSION + 5; i += 1) {
      await adapter.appendCompactionRecord(session.id, { id: `bulk-${i}`, createdAt: 1_000 + i, ok: true });
    }
    const bounded = await adapter.listCompactionRecords(session.id);
    expect(bounded).toHaveLength(COMPACTION_RECORD_MAX_PER_SESSION);
    // The OLDEST rolled off; the newest is kept.
    expect(bounded.some((entry) => entry.id === "rec-x")).toBe(false);
    expect(bounded.at(-1)?.id).toBe(`bulk-${COMPACTION_RECORD_MAX_PER_SESSION + 4}`);
  });

  it("replaceHistory rolls back atomically on a mid-transaction error, leaving old history intact", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const original = [makeItem({ id: "keep" })];
    await adapter.appendHistory(session.id, original);

    // Two items sharing the same id violate the UNIQUE(session_id, item_id)
    // constraint on the *second* insert — after the DELETE and first INSERT
    // already ran inside the transaction — forcing a ROLLBACK.
    const dup = makeItem({ id: "dup" });
    await expect(adapter.replaceHistory(session.id, [dup, dup])).rejects.toThrow();

    const loaded = await adapter.loadHistory(session.id);
    expect(loaded).toEqual(original);
  });

  it("migrates a fresh database from empty and is idempotent across repeated opens", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
    const dbPath = join(tmpDir, "nested", "dir", "anycode.sqlite");

    const adapter = new SqlitePersistenceAdapter(dbPath);
    const session = await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    expect(session.id).toBe("s1");
    await adapter.close();

    // Reopening an already-migrated database must not fail or re-apply migration 1.
    const reopened = new SqlitePersistenceAdapter(dbPath);
    expect(await reopened.getRootSession("s1")).toEqual(session);
    await reopened.createSession({ id: "s2", workspace: "/w", model: "m", mode: "build" });
    expect((await reopened.listRootSessions()).map((s) => s.id).sort()).toEqual(["s1", "s2"]);
    await reopened.close();
  });

  it("close() does not throw and is safe to call multiple times", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await expect(adapter.close()).resolves.toBeUndefined();
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  describe("root-only vs maintenance visibility (S2a A2, contract suite)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("listRootSessions hides child sessions, both with and without a workspace filter", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root-1", workspace: "/w1", model: "m", mode: "build" });
      vi.setSystemTime(2_000);
      const child = await adapter.createSession({
        id: "child-1",
        workspace: "/w1",
        model: "m",
        mode: "build",
        parentSessionId: "root-1",
        spawnToolCallId: "call-1",
      });
      vi.setSystemTime(3_000);
      await adapter.createSession({ id: "root-2", workspace: "/w2", model: "m", mode: "build" });

      // A child row never carries a title at creation (CUT-S2 §5.14: the
      // child has no name; the host-side title-no-op is B4's test, the data
      // value is pinned here — the projection always spells the key with an
      // undefined value, same as every untitled root).
      expect(child.title).toBeUndefined();

      expect((await adapter.listRootSessions()).map((s) => s.id)).toEqual(["root-2", "root-1"]);
      expect((await adapter.listRootSessions({ workspace: "/w1" })).map((s) => s.id)).toEqual(["root-1"]);
    });

    it("LIMIT applies AFTER the root filter in SQL — ten fresher children plus one old root at limit:1 still return the ROOT (anti-facade CUT-S2 §5.6)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "old-root", workspace: "/w1", model: "m", mode: "build" });
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(2_000 + i * 100);
        await adapter.createSession({
          id: `child-${i}`,
          workspace: "/w1",
          model: "m",
          mode: "build",
          parentSessionId: "old-root",
          spawnToolCallId: `call-${i}`,
        });
      }

      // Every child row is fresher than the root: a post-query JS filter
      // over a LIMIT-first page would return [] here (the page holds only
      // the freshest child), and a filterless list would return a child.
      const limited = await adapter.listRootSessions({ limit: 1 });
      expect(limited.map((s) => s.id)).toEqual(["old-root"]);

      const limitedScoped = await adapter.listRootSessions({ workspace: "/w1", limit: 1 });
      expect(limitedScoped.map((s) => s.id)).toEqual(["old-root"]);
    });

    it("listSessionsForMaintenance sees EVERY row including children, with their parent linkage intact (REAL adapter)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root-1", workspace: "/w1", model: "m", mode: "build" });
      vi.setSystemTime(2_000);
      await adapter.createSession({
        id: "child-1",
        workspace: "/w1",
        model: "m",
        mode: "build",
        parentSessionId: "root-1",
        spawnToolCallId: "call-1",
      });
      vi.setSystemTime(3_000);
      await adapter.createSession({ id: "root-2", workspace: "/w2", model: "m", mode: "build" });

      const all = await adapter.listSessionsForMaintenance();
      expect(all.map((s) => s.id).sort()).toEqual(["child-1", "root-1", "root-2"]);
      const childRow = all.find((s) => s.id === "child-1");
      expect(childRow).toMatchObject({ parentSessionId: "root-1", spawnToolCallId: "call-1" });
    });

    it("listSessionsForMaintenance accepts an optional limit — a cheap startup probe does not have to pull every row to force migrate(S2 review MINOR, opus)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root-1", workspace: "/w1", model: "m", mode: "build" });
      vi.setSystemTime(2_000);
      await adapter.createSession({
        id: "child-1", workspace: "/w1", model: "m", mode: "build",
        parentSessionId: "root-1", spawnToolCallId: "call-1",
      });
      vi.setSystemTime(3_000);
      await adapter.createSession({ id: "root-2", workspace: "/w2", model: "m", mode: "build" });

      // Omitting limit keeps the existing "sees everyone" contract every
      // maintenance consumer (janitor, worktree-ownership) relies on.
      expect((await adapter.listSessionsForMaintenance()).length).toBe(3);
      // A caller that only needs proof the schema is open+migrated (main's
      // startup probe) can ask for a single row instead of paying for the
      // full table every launch.
      expect((await adapter.listSessionsForMaintenance({ limit: 1 })).length).toBe(1);
    });

    // the janitor's window is only a safety bound if the STORE selects
    // the N most recent rows — a mock that slices an already-ordered array cannot
    // prove that. Insert in an order that CONTRADICTS recency (newest first,
    // oldest last) so an insertion-order/rowid implementation picks the wrong
    // rows, and include the oldest row on an unreachable removable-volume path
    // (the TCC-prompt source the window must exclude).
    it("listSessionsForMaintenance({limit}) selects the N most recent by updated_at DESC regardless of insertion order, leaving the oldest unreachable-path row out", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const STALE = "/Volumes/External/repo";
      vi.setSystemTime(5_000);
      await adapter.createSession({ id: "s-newest", workspace: "/recent", model: "m", mode: "build" });
      vi.setSystemTime(4_000);
      await adapter.createSession({ id: "s-mid", workspace: "/recent", model: "m", mode: "build" });
      vi.setSystemTime(3_000);
      await adapter.createSession({ id: "s-old-2", workspace: "/older", model: "m", mode: "build" });
      vi.setSystemTime(1_000);
      await adapter.createSession({
        id: "s-oldest-unreachable",
        workspace: STALE,
        projectRoot: STALE,
        model: "m",
        mode: "build",
      });

      // Only `updated_at` can produce this: the two most recent rows were the
      // two inserted FIRST, so insertion order would have picked the wrong pair.
      const limited = await adapter.listSessionsForMaintenance({ limit: 2 });
      expect(limited.map((s) => s.id)).toEqual(["s-newest", "s-mid"]);
      // The oldest row — the unreachable-volume one — is exactly what the window
      // excludes, so the janitor never probes it.
      expect(limited.some((s) => s.workspace.startsWith("/Volumes/"))).toBe(false);

      const three = await adapter.listSessionsForMaintenance({ limit: 3 });
      expect(three.map((s) => s.id)).toEqual(["s-newest", "s-mid", "s-old-2"]);
      // Unbounded selection still sees everyone, threshold row included.
      expect((await adapter.listSessionsForMaintenance()).map((s) => s.id)).toEqual([
        "s-newest",
        "s-mid",
        "s-old-2",
        "s-oldest-unreachable",
      ]);
    });

    it("listWorktreeClaims returns claim-bearing rows of any age (worktree, cleanup, transition) and nothing else", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      // An OLD claim-bearing row (age must not matter) and a fresh claim-free one.
      await adapter.createSession({
        id: "old-worktree",
        workspace: "/repo",
        model: "m",
        mode: "build",
        worktree: {
          id: "task-1",
          path: "/repo/.anycode/worktrees/task-1",
          branch: "anycode-wt/task-1",
          baseRef: "main",
          ownedByAnyCode: true,
        },
      });
      vi.setSystemTime(2_000);
      await adapter.createSession({
        id: "old-cleanup",
        workspace: "/repo",
        model: "m",
        mode: "build",
        worktreeCleanup: {
          path: "/repo/.anycode/worktrees/task-2",
          mode: "auto",
          ownedByAnyCode: true,
          branch: "anycode-wt/task-2",
        },
      });
      vi.setSystemTime(3_000);
      await adapter.createSession({
        id: "old-transition",
        workspace: "/repo",
        model: "m",
        mode: "build",
        worktreeTransition: {
          origin: "tool",
          kind: "enter_worktree",
          projectRoot: "/repo",
          fromWorkspace: "/repo",
          toWorkspace: "/repo/.anycode/worktrees/task-3",
          worktree: {
            id: "task-3",
            path: "/repo/.anycode/worktrees/task-3",
            branch: "anycode-wt/task-3",
            baseRef: "main",
            ownedByAnyCode: true,
          },
          toolCallId: "call-3",
        },
      });
      vi.setSystemTime(4_000);
      await adapter.createSession({ id: "fresh-clean", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "fresh-child-clean",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "fresh-clean",
        spawnToolCallId: "call-x",
      });
      // review: an OLD CHILD claimant — the janitor's claim map must see
      // it even though the recency window never iterates it, or a live child's
      // worktree could be reaped. Age and child-ness must not matter here.
      await adapter.createSession({
        id: "old-child-claimant",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "old-worktree",
        spawnToolCallId: "call-child",
        worktree: {
          id: "task-1",
          path: "/repo/.anycode/worktrees/task-1",
          branch: "anycode-wt/task-1",
          baseRef: "main",
          ownedByAnyCode: true,
        },
      });

      const claims = await adapter.listWorktreeClaims();
      expect(claims.map((s) => s.id).sort()).toEqual([
        "old-child-claimant",
        "old-cleanup",
        "old-transition",
        "old-worktree",
      ]);
      // The claim facts survive intact (the janitor's buildClaims reads them).
      expect(claims.find((s) => s.id === "old-worktree")?.worktree?.path).toBe("/repo/.anycode/worktrees/task-1");
      expect(claims.find((s) => s.id === "old-cleanup")?.worktreeCleanup?.path).toBe("/repo/.anycode/worktrees/task-2");
      expect(claims.find((s) => s.id === "old-transition")?.worktreeTransition?.worktree.path).toBe(
        "/repo/.anycode/worktrees/task-3",
      );
      // ...and the old child still knows its parent, so the janitor can tell a
      // live child's claim from a stale root's.
      expect(claims.find((s) => s.id === "old-child-claimant")?.parentSessionId).toBe("old-worktree");
      // The metadata-only scan never touches the filesystem: it returns rows
      // whose paths are pure strings, an undecidable path included.
      await adapter.createSession({
        id: "unreachable-claimant",
        workspace: "/Volumes/External/repo",
        projectRoot: "/Volumes/External/repo",
        model: "m",
        mode: "build",
        worktreeCleanup: {
          path: "/Volumes/External/elsewhere",
          mode: "auto",
          ownedByAnyCode: true,
          branch: "b",
        },
      });
      const withUnreachable = await adapter.listWorktreeClaims();
      expect(withUnreachable.map((s) => s.id)).toContain("unreachable-claimant");
    });
  });

  describe("child sessions — authorized access + cascade delete (S2a A3)", () => {
    it("getChildSession returns the child ONLY for the exact (parentSessionId, spawnToolCallId) pair", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-a", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({ id: "parent-b", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child-1",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "parent-a",
        spawnToolCallId: "call-1",
      });

      const found = await adapter.getChildSession("parent-a", "call-1");
      expect(found?.id).toBe("child-1");
    });

    it("getChildSession with a WRONG parent returns null — authorization, not a bare id lookup", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-a", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({ id: "parent-b", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child-1",
        workspace: "/repo",
        model: "m",
        mode: "build",
        parentSessionId: "parent-a",
        spawnToolCallId: "call-1",
      });

      // Right spawnToolCallId, WRONG parent — must fail closed to null, never
      // fall through to a bare-id lookup that ignores the claimed parent.
      expect(await adapter.getChildSession("parent-b", "call-1")).toBeNull();
      // Unknown spawnToolCallId under the right parent.
      expect(await adapter.getChildSession("parent-a", "call-unknown")).toBeNull();
      // Unknown parent entirely.
      expect(await adapter.getChildSession("parent-unknown", "call-1")).toBeNull();
    });

    it("listChildSessions returns only that parent's children, never a root or a sibling's children", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "parent-a", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({ id: "parent-b", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({ id: "root-standalone", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "a-child-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "parent-a", spawnToolCallId: "call-1",
      });
      await adapter.createSession({
        id: "a-child-2", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "parent-a", spawnToolCallId: "call-2",
      });
      await adapter.createSession({
        id: "b-child-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "parent-b", spawnToolCallId: "call-1",
      });

      const aChildren = await adapter.listChildSessions("parent-a");
      expect(aChildren.map((s) => s.id).sort()).toEqual(["a-child-1", "a-child-2"]);
      expect(await adapter.listChildSessions("root-standalone")).toEqual([]);
      expect(await adapter.listChildSessions("parent-unknown")).toEqual([]);
    });

    it("deleteSessionTree cascades to descendants + their history/checkpoints/shadow-table rows, leaving a sibling root untouched", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({
        id: "root-1", workspace: "/repo", model: "m", mode: "build",
        engineId: "codex", externalSessionRef: "codex-thread-root-1",
      });
      await adapter.createSession({
        id: "child-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "root-1", spawnToolCallId: "call-1",
      });
      await adapter.createSession({
        id: "child-2", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "root-1", spawnToolCallId: "call-2",
        engineId: "claude", externalSessionRef: "claude-session-child-2",
      });
      // A sibling root, structurally unrelated — must survive untouched.
      await adapter.createSession({ id: "root-2", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "root-2-child", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "root-2", spawnToolCallId: "call-1",
      });

      await adapter.appendHistory("root-1", [makeItem({ id: "h-root-1" })]);
      await adapter.appendHistory("child-1", [makeItem({ id: "h-child-1" })]);
      await adapter.appendHistory("child-2", [makeItem({ id: "h-child-2" })]);
      await adapter.appendHistory("root-2", [makeItem({ id: "h-root-2" })]);
      await adapter.saveCheckpoint(makeCheckpoint({ id: "cp-root-1", sessionId: "root-1" }));
      await adapter.saveCheckpoint(makeCheckpoint({ id: "cp-child-1", sessionId: "child-1" }));
      await adapter.saveCheckpoint(makeCheckpoint({ id: "cp-root-2", sessionId: "root-2" }));
      await adapter.recordCodexThreadItem("codex-thread-root-1", {
        itemId: "exec-1", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo hi",
      });
      await adapter.recordClaudeTranscriptItem("claude-session-child-2", {
        itemId: "0:0", turnOrdinal: 0, positionInTurn: 0,
        data: { id: "a", createdAt: 0, message: { role: "user", content: "hi" } },
      });

      const result = await adapter.deleteSessionTree("root-1");

      expect(result.deletedSessionIds.sort()).toEqual(["child-1", "child-2", "root-1"]);
      expect(result.externalSessionRefs.sort()).toEqual(["claude-session-child-2", "codex-thread-root-1"]);

      // Every row of the deleted tree is gone — sessions AND every dependent table.
      expect(await adapter.getSessionById("root-1")).toBeNull();
      expect(await adapter.getSessionById("child-1")).toBeNull();
      expect(await adapter.getSessionById("child-2")).toBeNull();
      expect(await adapter.loadHistory("root-1")).toEqual([]);
      expect(await adapter.loadHistory("child-1")).toEqual([]);
      expect(await adapter.loadHistory("child-2")).toEqual([]);
      expect(await adapter.listCheckpoints("root-1")).toEqual([]);
      expect(await adapter.listCheckpoints("child-1")).toEqual([]);
      expect(await adapter.listCodexThreadItems("codex-thread-root-1")).toEqual([]);
      expect(await adapter.listClaudeTranscriptItems("claude-session-child-2")).toEqual([]);

      // The sibling root and ITS child and history/checkpoints are untouched.
      expect(await adapter.getSessionById("root-2")).not.toBeNull();
      expect(await adapter.getSessionById("root-2-child")).not.toBeNull();
      expect(await adapter.loadHistory("root-2")).toHaveLength(1);
      expect(await adapter.listCheckpoints("root-2")).toHaveLength(1);
    });

    it("deleteSessionTree never wipes a SURVIVING sibling's shadow history when a deleted session's externalSessionRef collides with the sibling's own ref in the OTHER engine's table (S2 review BLOCKER, Luna)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      // Two unrelated roots that happen to carry the SAME literal
      // externalSessionRef string, one on each engine — collision is
      // possible because the two shadow tables are keyed independently
      // (codex_thread_items.thread_id vs claude_transcript_items.session_ref)
      // and nothing enforces global uniqueness of that opaque native id
      // across engines.
      await adapter.createSession({
        id: "root-codex", workspace: "/repo", model: "m", mode: "build",
        engineId: "codex", externalSessionRef: "same-ref",
      });
      await adapter.createSession({
        id: "root-claude", workspace: "/repo", model: "m", mode: "build",
        engineId: "claude", externalSessionRef: "same-ref",
      });
      await adapter.recordCodexThreadItem("same-ref", {
        itemId: "exec-1", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo hi",
      });
      await adapter.recordClaudeTranscriptItem("same-ref", {
        itemId: "0:0", turnOrdinal: 0, positionInTurn: 0,
        data: { id: "a", createdAt: 0, message: { role: "user", content: "hi" } },
      });

      const result = await adapter.deleteSessionTree("root-codex");

      expect(result.deletedSessionIds).toEqual(["root-codex"]);
      expect(await adapter.getSessionById("root-codex")).toBeNull();
      // The deleted (codex) session's own shadow row is gone.
      expect(await adapter.listCodexThreadItems("same-ref")).toEqual([]);

      // The SURVIVING claude sibling and its shadow history under the SAME
      // ref string must be untouched — a blind "try both tables for every
      // ref" delete would wipe this even though root-claude was never part
      // of the deleted tree.
      expect(await adapter.getSessionById("root-claude")).not.toBeNull();
      expect(await adapter.listClaudeTranscriptItems("same-ref")).toHaveLength(1);
    });

    it("deleteSessionTree walks the recursive CTE past a grandchild — the schema itself does not forbid a child's child, so the cascade must not silently stop at depth 1", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root-1", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "root-1", spawnToolCallId: "call-1",
      });
      await adapter.createSession({
        id: "grandchild-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "child-1", spawnToolCallId: "call-1",
      });
      await adapter.appendHistory("grandchild-1", [makeItem({ id: "h-grandchild-1" })]);
      await adapter.saveCheckpoint(makeCheckpoint({ id: "cp-grandchild-1", sessionId: "grandchild-1" }));

      const result = await adapter.deleteSessionTree("root-1");

      expect(result.deletedSessionIds.sort()).toEqual(["child-1", "grandchild-1", "root-1"]);
      expect(await adapter.getSessionById("grandchild-1")).toBeNull();
      expect(await adapter.loadHistory("grandchild-1")).toEqual([]);
      expect(await adapter.listCheckpoints("grandchild-1")).toEqual([]);
    });

    it("deleteSessionTree terminates when parent_session_id forms a cycle (a row referencing itself) — no CHECK forbids this today, and a recursive UNION ALL CTE would spin the same id forever instead of erroring (S2 review MAJOR, opus)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      // Nothing in the schema or createSession rejects a row naming itself as
      // its own parent — the collision is legal by construction today, so the
      // cascade itself must not assume an acyclic parent_session_id graph.
      await adapter.createSession({
        id: "cyclic-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "cyclic-1", spawnToolCallId: "call-self",
      });

      const result = await adapter.deleteSessionTree("cyclic-1");

      expect(result.deletedSessionIds).toEqual(["cyclic-1"]);
      expect(await adapter.getSessionById("cyclic-1")).toBeNull();
    });

    it("deleteSessionTree of an unknown id is a no-op returning empty arrays", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root-1", workspace: "/repo", model: "m", mode: "build" });
      const result = await adapter.deleteSessionTree("does-not-exist");
      expect(result).toEqual({ deletedSessionIds: [], externalSessionRefs: [] });
      expect(await adapter.getSessionById("root-1")).not.toBeNull();
    });

    it("deleteSessionTree is fully transactional — a mid-transaction failure ROLLS BACK every table, not just sessions", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-delete-tree-rollback-"));
      const dbPath = join(tmpDir, "anycode.sqlite");
      const adapter = new SqlitePersistenceAdapter(dbPath);
      await adapter.createSession({ id: "root-1", workspace: "/repo", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child-1", workspace: "/repo", model: "m", mode: "build",
        parentSessionId: "root-1", spawnToolCallId: "call-1",
      });
      await adapter.appendHistory("root-1", [makeItem({ id: "h-root-1" })]);
      await adapter.appendHistory("child-1", [makeItem({ id: "h-child-1" })]);
      await adapter.saveCheckpoint(makeCheckpoint({ id: "cp-root-1", sessionId: "root-1" }));
      await adapter.close();

      // Inject a failure partway through the cascade: a trigger that aborts
      // any DELETE against `sessions` — history_items/checkpoints deletes
      // (which run BEFORE the sessions delete in the implementation) succeed
      // first, so this pins that even a LATE failure unwinds everything
      // already done earlier in the SAME transaction.
      const raw = new DatabaseSync(dbPath);
      raw.exec(`CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions
        WHEN OLD.id = 'root-1'
        BEGIN SELECT RAISE(ABORT, 'injected mid-transaction failure'); END`);
      raw.close();

      const reopened = new SqlitePersistenceAdapter(dbPath);
      await expect(reopened.deleteSessionTree("root-1")).rejects.toThrow(/injected mid-transaction failure/);

      // NOTHING moved: not the sessions, not the history, not the checkpoints.
      expect(await reopened.getSessionById("root-1")).not.toBeNull();
      expect(await reopened.getSessionById("child-1")).not.toBeNull();
      expect(await reopened.loadHistory("root-1")).toHaveLength(1);
      expect(await reopened.loadHistory("child-1")).toHaveLength(1);
      expect(await reopened.listCheckpoints("root-1")).toHaveLength(1);
      await reopened.close();
    });
  });

  describe("checkpoints (CheckpointStore, migration v2)", () => {
    it("saves, lists newest-first without historyJson, and gets a full record (:memory:)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

      await adapter.saveCheckpoint(
        makeCheckpoint({ id: "c1", commitHash: "h1", createdAt: 10, label: "first", historyJson: JSON.stringify([{ id: "x" }]) }),
      );
      await adapter.saveCheckpoint(
        makeCheckpoint({ id: "c2", commitHash: "h2", createdAt: 20, reason: "pre-rewind", label: "second" }),
      );

      const list = await adapter.listCheckpoints("s1");
      expect(list.map((c) => c.id)).toEqual(["c2", "c1"]);
      expect(list[0]).toEqual({
        id: "c2",
        sessionId: "s1",
        commitHash: "h2",
        createdAt: 20,
        reason: "pre-rewind",
        label: "second",
      });
      expect(list[0]).not.toHaveProperty("historyJson");

      const rec = await adapter.getCheckpoint("c1");
      expect(rec).toEqual({
        id: "c1",
        sessionId: "s1",
        commitHash: "h1",
        createdAt: 10,
        reason: "auto",
        label: "first",
        historyJson: JSON.stringify([{ id: "x" }]),
      });
      expect(await adapter.getCheckpoint("missing")).toBeNull();
    });

    it("listCheckpoints respects the limit", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      for (let i = 0; i < 4; i += 1) {
        await adapter.saveCheckpoint(makeCheckpoint({ id: `c${i}`, createdAt: i }));
      }
      const list = await adapter.listCheckpoints("s1", { limit: 2 });
      expect(list.map((c) => c.id)).toEqual(["c3", "c2"]);
    });

    it("prunes to keepPerSession within saveCheckpoint, retaining the newest", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      for (let i = 0; i < 5; i += 1) {
        await adapter.saveCheckpoint(makeCheckpoint({ id: `c${i}`, createdAt: i }), { keepPerSession: 3 });
      }
      const list = await adapter.listCheckpoints("s1");
      expect(list.map((c) => c.id)).toEqual(["c4", "c3", "c2"]);
      expect(await adapter.getCheckpoint("c0")).toBeNull();
      expect(await adapter.getCheckpoint("c1")).toBeNull();
    });

    it("prune only affects the target session", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await adapter.createSession({ id: "s2", workspace: "/w", model: "m", mode: "build" });

      await adapter.saveCheckpoint(makeCheckpoint({ id: "a1", sessionId: "s1", createdAt: 1 }), { keepPerSession: 1 });
      await adapter.saveCheckpoint(makeCheckpoint({ id: "b1", sessionId: "s2", createdAt: 1 }), { keepPerSession: 1 });
      await adapter.saveCheckpoint(makeCheckpoint({ id: "a2", sessionId: "s1", createdAt: 2 }), { keepPerSession: 1 });

      expect((await adapter.listCheckpoints("s1")).map((c) => c.id)).toEqual(["a2"]);
      expect((await adapter.listCheckpoints("s2")).map((c) => c.id)).toEqual(["b1"]);
    });

    it("migration v2 runs on a fresh database", async () => {
      // Using the checkpoints table at all proves the v2 migration applied.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await adapter.saveCheckpoint(makeCheckpoint({ id: "c1" }));
      expect((await adapter.getCheckpoint("c1"))?.id).toBe("c1");
    });

    it("applies the v2 checkpoints migration on top of an existing v1 database", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
      const dbPath = join(tmpDir, "v1.sqlite");

      // Seed a database at schema v1 ONLY (as an older build would have left it):
      // v1 tables + schema_migrations at version 1, no checkpoints table.
      const seed = new DatabaseSync(dbPath);
      seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec(
        `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`,
      );
      seed.exec(
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT)`,
      );
      seed.exec(
        `CREATE TABLE history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id), item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
      );
      seed.exec("CREATE INDEX idx_history_items_session ON history_items (session_id, seq)");
      seed.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0)").run();
      seed
        .prepare(
          "INSERT INTO sessions (id, workspace, model, mode, created_at, updated_at, title) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("s1", "/w", "m", "build", 0, 0, null);
      seed.close();

      // Opening with the current adapter must apply v2 and make checkpoints usable,
      // while the pre-existing v1 session data survives untouched.
      const adapter = new SqlitePersistenceAdapter(dbPath);
      expect((await adapter.getRootSession("s1"))?.id).toBe("s1");
      await adapter.saveCheckpoint(makeCheckpoint({ id: "c1", sessionId: "s1", commitHash: "abc", createdAt: 5 }));
      expect(await adapter.getCheckpoint("c1")).toEqual(
        makeCheckpoint({ id: "c1", sessionId: "s1", commitHash: "abc", createdAt: 5 }),
      );
      await adapter.close();
    });
  });

  describe("codex shadow command log (migration v4 + v5)", () => {
    it("records and lists items ordered by (turnOrdinal, positionInTurn), not insertion order", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-b",
        turnOrdinal: 0,
        positionInTurn: 2,
        seqInTurn: 3,
        command: "echo b",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        cwd: "/repo",
        exitCode: 0,
        outputHead: "a\n",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-c",
        turnOrdinal: 1,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo c",
        exitCode: 1,
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items.map((i) => i.itemId)).toEqual(["exec-a", "exec-b", "exec-c"]);
      expect(items[0]).toEqual({
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        cwd: "/repo",
        exitCode: 0,
        outputHead: "a\n",
      });
      expect(items[1]).toEqual({ itemId: "exec-b", turnOrdinal: 0, positionInTurn: 2, seqInTurn: 3, command: "echo b" });
    });

    it("scopes items to their own thread", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", { itemId: "x", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo x" });
      await adapter.recordCodexThreadItem("thread-2", { itemId: "y", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo y" });

      expect((await adapter.listCodexThreadItems("thread-1")).map((i) => i.itemId)).toEqual(["x"]);
      expect((await adapter.listCodexThreadItems("thread-2")).map((i) => i.itemId)).toEqual(["y"]);
      expect(await adapter.listCodexThreadItems("thread-missing")).toEqual([]);
    });

    it("a repeated write for the same (threadId, itemId) is idempotent — no duplicate row, AND enriches a sparse row with the later rich payload (W8 MEDIUM-1)", async () => {
      // Pre-fix (W7's INSERT OR IGNORE): the second write is a total no-op —
      // the row stays sparse forever, silently losing exitCode/outputHead
      // even though a later, more complete notification for the same item
      // DID arrive. A row-count assertion alone can't see this (the "basic
      // shape" this test used to be named for) — asserting the payload is
      // the point.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", { itemId: "exec-a", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo a" });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        exitCode: 0,
        outputHead: "a\n",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        exitCode: 0,
        outputHead: "a\n",
      });
    });

    it("a rich-then-sparse redelivery never erases an already-recorded exitCode/outputHead (downgrade guard, W8 MEDIUM-1)", async () => {
      // The mirror case of the enrichment test above: a later write for the
      // SAME (threadId, itemId) that carries NO exitCode/outputHead (e.g. a
      // stale re-delivery of an earlier sparse snapshot arriving out of
      // order) must never null out data a previous write already recorded —
      // payload is enriched, never degraded.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        cwd: "/repo",
        exitCode: 0,
        outputHead: "a\n",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        cwd: "/repo",
        exitCode: 0,
        outputHead: "a\n",
      });
    });

    it("a conflicting non-null redelivery never overwrites the recorded command, exitCode, or output (W9 MEDIUM — supersedes W8-1(b)'s COALESCE(excluded.col, col))", async () => {
      // W8's COALESCE(excluded.col, col) treats ANY non-null incoming value as
      // "enrichment", including a conflicting one. A re-delivery that carries
      // a DIFFERENT command string, a different exitCode, and an EMPTY (but
      // non-null!) outputHead must not touch a single one of those columns —
      // `command` is immutable once recorded, and exitCode/outputHead are
      // already-known facts this redelivery does not actually improve on.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        exitCode: 0,
        outputHead: "all passed\n",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "rm -rf tmp",
        exitCode: 137,
        outputHead: "",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        exitCode: 0,
        outputHead: "all passed\n",
      });
    });

    it("a later EMPTY outputHead never blanks an already-recorded non-empty output (W9 MEDIUM — the W8 hole: an empty string is not NULL)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        exitCode: 0,
        outputHead: "all passed\n",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        outputHead: "",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ exitCode: 0, outputHead: "all passed\n" });
    });

    it("a sparse first delivery with an EMPTY (non-null) outputHead can still be enriched by a later rich delivery (W9 shield — a naive COALESCE(col, excluded.col) 'fill only a NULL hole' rule fails this)", async () => {
      // The reviewer-proposed mirror-image fix to W8-1(b) — fill a column only
      // when it is currently NULL — looks safe but is ALSO wrong: a sparse
      // first delivery's outputHead is "" (empty, non-null), so that rule
      // would consider the hole already "filled" and permanently refuse a
      // later, richer delivery for the same item. Enrichment must still win
      // here.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        outputHead: "",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        exitCode: 0,
        outputHead: "all passed\n",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "pnpm test",
        exitCode: 0,
        outputHead: "all passed\n",
      });
    });

    it("a repeated write for the same (threadId, itemId) never lets a conflicting second write move the FIRST write's anchor (W7 HIGH-2 — first-write-wins, not last-write-wins)", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 1,
        seqInTurn: 1,
        command: "echo a",
        exitCode: 0,
        outputHead: "a\n",
      });
      // A conflicting second write for the SAME (threadId, itemId) — different
      // positionInTurn/seqInTurn, exactly what a re-delivered terminal
      // notification racing a later turn would carry (codex-engine.ts's own
      // per-turn dedupe Set is a separate, host-side belt; this is the
      // persistence-layer suspenders). It must never win the anchor.
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 2,
        seqInTurn: 3,
        command: "echo a",
        exitCode: 0,
        outputHead: "a\n",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ positionInTurn: 1, seqInTurn: 1 });
    });

    it("a NUL byte inside outputHead no longer defeats monotonic growth (W10 — SQLite's length(TEXT) is NUL-terminated AND node:sqlite truncates TEXT on read)", async () => {
      // codex-cli's aggregatedOutput can legitimately contain a NUL byte (a
      // valid JSON string escape that JSON.parse preserves). Pre-W10, two
      // independent hazards conspire against this: SQLite's length(TEXT) is
      // NUL-terminated (length('a\0') == length('a\0b')), so the W9
      // monotonic-growth comparison silently refuses to grow past the first
      // NUL; and separately, node:sqlite's TEXT-column read truncates the JS
      // string at the first NUL even though the full bytes made it into
      // storage. A NUL-sanitizing write is the only fix that makes BOTH
      // layers correct at once.
      const NUL = "\u0000";
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "printf 'head\\0tail'",
        outputHead: `head${NUL}tail`,
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "printf 'head\\0tail'",
        outputHead: `head${NUL}tail-more`,
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ outputHead: "head\uFFFDtail-more" });
    });

    it("a NUL byte inside an already-recorded outputHead still cannot be shrunk by a later redelivery (W10 shrink-shield)", async () => {
      const NUL = "\u0000";
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "printf 'head\\0tail'",
        outputHead: `head${NUL}tail`,
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "printf 'head\\0tail'",
        outputHead: "x",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ outputHead: "head\uFFFDtail" });
    });

    it("output_head growth is measured in UTF-8 BYTES, not JS string length \u2014 a 1-char/2-byte value survives a 2-char/2-byte redelivery (W10 byte-length KEEP, catches a revert to length(TEXT))", async () => {
      // "\u00E9" (e-acute, precomposed) is 1 UTF-16 code unit but 2 UTF-8
      // bytes. A code-unit-count comparison (the pre-W10 `length(TEXT)`)
      // would see "ab" (2 chars) as strictly longer than "\u00E9" (1 char)
      // and wrongly let the redelivery overwrite it, even though both are 2
      // bytes \u2014 no growth actually occurred.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        outputHead: "\u00E9",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        outputHead: "ab",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ outputHead: "\u00E9" });
    });

    it("output_head growth is measured in UTF-8 BYTES, not JS string length \u2014 a 2-char/4-byte redelivery still replaces an equal-char-count 2-byte value (W10 byte-length REPLACE, catches a revert to length(TEXT))", async () => {
      // Mirror of the KEEP case above: "ab" (2 chars, 2 bytes) is already
      // recorded, then "\u00E9\u00E9" (2 chars, 4 bytes) arrives. A
      // code-unit-count comparison sees 2 vs 2 \u2014 not strictly greater \u2014 and
      // would wrongly keep the stale "ab" instead of growing to the
      // byte-longer value.
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        outputHead: "ab",
      });
      await adapter.recordCodexThreadItem("thread-1", {
        itemId: "exec-a",
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "echo a",
        outputHead: "\u00E9\u00E9",
      });

      const items = await adapter.listCodexThreadItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ outputHead: "\u00E9\u00E9" });
    });

    it("migration v4 runs on top of an existing v3 database", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
      const dbPath = join(tmpDir, "v3.sqlite");

      const seed = new DatabaseSync(dbPath);
      seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
      seed.exec(
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT, engine_id TEXT, external_session_ref TEXT)`,
      );
      seed.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0), (2, 0), (3, 0)").run();
      // v1 always created history_items; the v17 backfill reads it, so a
      // fixture claiming v1 is applied has to carry the table too.
      seed.exec(
        `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
      );
      seed.close();

      const adapter = new SqlitePersistenceAdapter(dbPath);
      // Using the table at all proves the v4 migration applied on top of v3
      // (v5 also runs in the same open() call — it is additive and this is a
      // fresh v3 database with no pre-existing codex_thread_items rows).
      await adapter.recordCodexThreadItem("thread-1", { itemId: "exec-a", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo a" });
      expect((await adapter.listCodexThreadItems("thread-1")).map((i) => i.itemId)).toEqual(["exec-a"]);
      await adapter.close();
    });

    it("migration v5 runs on top of an existing v4 database and is idempotent across repeated opens", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
      const dbPath = join(tmpDir, "v4.sqlite");

      const seed = new DatabaseSync(dbPath);
      seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
      seed.exec(
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT, engine_id TEXT, external_session_ref TEXT)`,
      );
      seed.exec(`CREATE TABLE codex_thread_items (
        thread_id TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT, exit_code INTEGER, output_head TEXT,
        created_at INTEGER NOT NULL, PRIMARY KEY (thread_id, item_id)
      )`);
      seed.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0), (2, 0), (3, 0), (4, 0)").run();
      // v1 always created history_items; the v17 backfill reads it, so a
      // fixture claiming v1 is applied has to carry the table too.
      seed.exec(
        `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
      );
      seed.close();

      const adapter = new SqlitePersistenceAdapter(dbPath);
      // Using the table with a seqInTurn value at all proves the v5 migration
      // (ADD COLUMN seq_in_turn) applied on top of v4.
      await adapter.recordCodexThreadItem("thread-1", { itemId: "exec-a", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 7, command: "echo a" });
      expect(await adapter.listCodexThreadItems("thread-1")).toEqual([
        { itemId: "exec-a", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 7, command: "echo a" },
      ]);
      await adapter.close();

      // Reopening an already-v5-migrated database must not fail or re-apply v5.
      const reopened = new SqlitePersistenceAdapter(dbPath);
      expect((await reopened.listCodexThreadItems("thread-1")).map((i) => i.itemId)).toEqual(["exec-a"]);
      await reopened.close();
    });

    it("migration v5 DELETES every pre-existing codex_thread_items row (wrong-coordinate-space v4 data cannot be converted)", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
      const dbPath = join(tmpDir, "v4-with-rows.sqlite");

      const seed = new DatabaseSync(dbPath);
      seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
      seed.exec(
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT, engine_id TEXT, external_session_ref TEXT)`,
      );
      seed.exec(`CREATE TABLE codex_thread_items (
        thread_id TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT, exit_code INTEGER, output_head TEXT,
        created_at INTEGER NOT NULL, PRIMARY KEY (thread_id, item_id)
      )`);
      seed
        .prepare(
          `INSERT INTO codex_thread_items (thread_id, turn_ordinal, position_in_turn, item_id, command, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("thread-1", 0, 3, "exec-old", "echo old", 0);
      seed.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0), (2, 0), (3, 0), (4, 0)").run();
      // v1 always created history_items; the v17 backfill reads it, so a
      // fixture claiming v1 is applied has to carry the table too.
      seed.exec(
        `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
      );
      seed.close();

      const adapter = new SqlitePersistenceAdapter(dbPath);
      // migrate() (including v5's DELETE) runs lazily on this first call.
      expect(await adapter.listCodexThreadItems("thread-1")).toEqual([]);
      await adapter.close();
    });

    it("migration v5 rolls back atomically on a mid-migration error, leaving schema_migrations NOT claiming 5 and the earlier DELETE undone", async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-"));
      const dbPath = join(tmpDir, "v5-poison.sqlite");

      const seed = new DatabaseSync(dbPath);
      seed.exec("PRAGMA journal_mode = WAL;");
      seed.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
      seed.exec(
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, title TEXT, engine_id TEXT, external_session_ref TEXT)`,
      );
      seed.exec(`CREATE TABLE codex_thread_items (
        thread_id TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT, exit_code INTEGER, output_head TEXT,
        created_at INTEGER NOT NULL, PRIMARY KEY (thread_id, item_id)
      )`);
      seed
        .prepare(
          `INSERT INTO codex_thread_items (thread_id, turn_ordinal, position_in_turn, item_id, command, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("thread-1", 0, 0, "exec-a", "echo a", 0);
      seed.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0), (2, 0), (3, 0), (4, 0)").run();
      // Poisons v5's SECOND statement (ALTER TABLE ... ADD COLUMN seq_in_turn)
      // by pre-creating that exact column — SQLite rejects a duplicate column
      // name. v5's FIRST statement (the DELETE) still runs, inside the SAME
      // migration transaction, before the poisoned ALTER throws.
      seed.exec(`ALTER TABLE codex_thread_items ADD COLUMN seq_in_turn INTEGER`);
      // v1 always created history_items; the v17 backfill reads it, so a
      // fixture claiming v1 is applied has to carry the table too.
      seed.exec(
        `CREATE TABLE IF NOT EXISTS history_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session_id, item_id))`,
      );
      seed.close();

      const adapter = new SqlitePersistenceAdapter(dbPath);
      // migrate() runs lazily on first use, inside this call.
      await expect(
        adapter.recordCodexThreadItem("thread-2", { itemId: "exec-z", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "echo z" }),
      ).rejects.toThrow();
      await adapter.close();

      const raw = new DatabaseSync(dbPath);
      const versions = (raw.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
        (row) => row.version,
      );
      expect(versions).toEqual([1, 2, 3, 4]); // v5 never committed
      // The DELETE that ran as v5's first statement was rolled back along
      // with the failed ALTER — the pre-existing row survives untouched.
      const rows = raw.prepare("SELECT item_id FROM codex_thread_items").all() as { item_id: string }[];
      expect(rows.map((row) => row.item_id)).toEqual(["exec-a"]);
      raw.close();
    });
  });

  describe("claude shadow transcript mirror (migration v12, SLICE-CC D-min cut §1.5)", () => {
    it("records and lists items ordered by (turnOrdinal, positionInTurn), not insertion order", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordClaudeTranscriptItem("session-1", {
        itemId: "1:0",
        turnOrdinal: 1,
        positionInTurn: 0,
        data: { id: "b", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "b" }] } },
      });
      await adapter.recordClaudeTranscriptItem("session-1", {
        itemId: "0:0",
        turnOrdinal: 0,
        positionInTurn: 0,
        data: { id: "a", createdAt: 1, message: { role: "user", content: "a" } },
      });

      const items = await adapter.listClaudeTranscriptItems("session-1");
      expect(items.map((i) => i.itemId)).toEqual(["0:0", "1:0"]);
      expect(items[0]).toEqual({
        itemId: "0:0",
        turnOrdinal: 0,
        positionInTurn: 0,
        data: { id: "a", createdAt: 1, message: { role: "user", content: "a" } },
      });
    });

    it("enriches a pending background card intact, keeping JSON nulls inside its snapshot", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const row = (presentation: Record<string, unknown>) => ({
        itemId: "1:0",
        turnOrdinal: 1,
        positionInTurn: 0,
        data: { id: "r", createdAt: 1, message: { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", presentation }] } },
      });
      const snapshot = (status: string) => ({
        kind: "subagent",
        identity: { model: null, name: "researcher" },
        counters: { turns: 2, lastTool: null },
        final: { status },
      });
      const presentation = async () =>
        ((await adapter.listClaudeTranscriptItems("s"))[0]!.data as {
          message: { content: { presentation: Record<string, unknown> }[] };
        }).message.content[0]!.presentation;

      await adapter.recordClaudeTranscriptItem("s", row({ kind: "agent", subagentOutcomePending: true }));
      // Provisional cancellation, outcome still pending.
      await adapter.recordClaudeTranscriptItem("s", row({ kind: "agent", subagent: snapshot("cancelled"), subagentOutcomePending: true }));
      expect(await presentation()).toEqual({ kind: "agent", subagent: snapshot("cancelled"), subagentOutcomePending: true });
      // Real outcome: nulls survive and the pending flag is cleared.
      await adapter.recordClaudeTranscriptItem("s", row({ kind: "agent", subagent: snapshot("completed") }));
      expect(await presentation()).toEqual({ kind: "agent", subagent: snapshot("completed") });
      // Settled rows stay first-write-wins.
      await adapter.recordClaudeTranscriptItem("s", row({ kind: "agent", subagent: snapshot("error") }));
      expect(await presentation()).toEqual({ kind: "agent", subagent: snapshot("completed") });
    });

    it("scopes items to their own session_ref", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.recordClaudeTranscriptItem("session-1", {
        itemId: "0:0",
        turnOrdinal: 0,
        positionInTurn: 0,
        data: { id: "x", createdAt: 0, message: { role: "user", content: "x" } },
      });
      await adapter.recordClaudeTranscriptItem("session-2", {
        itemId: "0:0",
        turnOrdinal: 0,
        positionInTurn: 0,
        data: { id: "y", createdAt: 0, message: { role: "user", content: "y" } },
      });

      expect((await adapter.listClaudeTranscriptItems("session-1")).map((i) => (i.data as { id: string }).id)).toEqual(["x"]);
      expect((await adapter.listClaudeTranscriptItems("session-2")).map((i) => (i.data as { id: string }).id)).toEqual(["y"]);
      expect(await adapter.listClaudeTranscriptItems("session-missing")).toEqual([]);
    });

    it("a repeated write for the same (session_ref, item_id) is a no-op — first-write-wins, no duplicate row", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const first = { id: "a", createdAt: 0, message: { role: "user" as const, content: "first" } };
      const second = { id: "a", createdAt: 0, message: { role: "user" as const, content: "second" } };
      await adapter.recordClaudeTranscriptItem("session-1", { itemId: "0:0", turnOrdinal: 0, positionInTurn: 0, data: first });
      await adapter.recordClaudeTranscriptItem("session-1", { itemId: "0:0", turnOrdinal: 0, positionInTurn: 0, data: second });

      const items = await adapter.listClaudeTranscriptItems("session-1");
      expect(items).toHaveLength(1);
      expect(items[0]!.data).toEqual(first);
    });
  });
});

describe("SqlitePersistenceAdapter — reserveImageRef (plan §2, slice B1)", () => {
  it("hands out 1, 2, 3, ... in order for one session and surfaces nextImageRef only once reserved", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    // Untouched session: the counter column defaults to 1, and rowToSessionMeta
    // hides it — same "absence, not a false baseline" discipline as every
    // other NOT-NULL-DEFAULT bookkeeping column on SessionMeta.
    const fresh = await adapter.getRootSession("s1");
    expect(fresh !== null && "nextImageRef" in fresh).toBe(false);

    expect(await adapter.reserveImageRef("s1")).toBe(1);
    expect(await adapter.reserveImageRef("s1")).toBe(2);
    expect(await adapter.reserveImageRef("s1")).toBe(3);

    const touched = await adapter.getRootSession("s1");
    expect(touched?.nextImageRef).toBe(4);

    await adapter.close();
  });

  it("keeps two sessions' counters fully independent", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "a", workspace: "/w", model: "m", mode: "build" });
    await adapter.createSession({ id: "b", workspace: "/w", model: "m", mode: "build" });

    expect(await adapter.reserveImageRef("a")).toBe(1);
    expect(await adapter.reserveImageRef("a")).toBe(2);
    expect(await adapter.reserveImageRef("b")).toBe(1);

    await adapter.close();
  });

  it("survives a compaction (replaceHistory) that drops the highest-ref item, and a restart — the number is never reused (plan §2 finding, pin against a max(ref)+1 scan)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-reserve-"));
    const dbPath = join(tmpDir, "anycode.sqlite");
    try {
      let adapter = new SqlitePersistenceAdapter(dbPath);
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

      const firstRef = await adapter.reserveImageRef("s1"); // 1
      await adapter.appendHistory("s1", [
        makeItem({ id: "img-1", message: { role: "user", content: "look", images: [{ mediaType: "image/png", data: "AA", ref: firstRef }] } }),
      ]);

      // Compaction drops the ONLY item carrying a ref — a history scan for
      // max(ref) would now see nothing at all and could restart numbering at 1.
      await adapter.replaceHistory("s1", [
        makeItem({ id: "summary", message: { role: "user", content: "Session continued. Summary." } }),
      ]);
      expect(await adapter.loadHistory("s1")).toHaveLength(1);

      const secondRef = await adapter.reserveImageRef("s1");
      expect(secondRef).toBe(2); // not 1 — the counter, not a scan, is authoritative

      await adapter.close();

      // Restart: a fresh adapter instance over the SAME file must resume
      // exactly where the counter left off.
      adapter = new SqlitePersistenceAdapter(dbPath);
      const thirdRef = await adapter.reserveImageRef("s1");
      expect(thirdRef).toBe(3);
      await adapter.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("hands out distinct, gapless numbers under concurrent reservation (no duplicates)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const refs = await Promise.all(Array.from({ length: 20 }, () => adapter.reserveImageRef("s1")));
    const sorted = [...refs].sort((a, b) => a - b);
    expect(new Set(refs).size).toBe(20); // no two calls ever got the same number
    expect(sorted).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    await adapter.close();
  });

  it("throws for an unknown session id instead of silently returning a number", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await expect(adapter.reserveImageRef("does-not-exist")).rejects.toThrow();
    await adapter.close();
  });
});

/**
 * A separate real OS thread (`node:worker_threads`) that opens its OWN
 * `DatabaseSync` connection to the same file, takes an immediate write lock,
 * signals the main thread, holds the lock synchronously (`Atomics.wait`,
 * blocks only the worker's own thread) for `holdMs`, then commits. Simulates
 * a second concurrently-forked child's writer racing this adapter's
 * `open()`/`createSession` against the same on-disk file — the exact
 * collision the S2d live smoke caught (CUT-S2 §10.15.2).
 */
const BUSY_LOCK_WORKER_SRC = `
  const { parentPort, workerData } = require("node:worker_threads");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(workerData.dbPath);
  db.exec("BEGIN IMMEDIATE");
  parentPort.postMessage("locked");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
  db.exec("COMMIT");
  db.close();
  parentPort.postMessage("done");
`;

describe("SqlitePersistenceAdapter — concurrent writers (CUT-S2 §10.15.2)", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("waits out a concurrent writer's BEGIN IMMEDIATE window instead of failing with 'database is locked'", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "anycode-sqlite-busy-timeout-"));
    const dbPath = join(tmpDir, "anycode.sqlite");

    // Seed the schema first (mirrors production: by the time concurrently
    // forked children boot, the schema is already migrated) so the worker's
    // BEGIN IMMEDIATE below contends on an already-provisioned file, the same
    // as `migrate()`'s own write-lock acquisition on a fresh `open()` does.
    const seed = new SqlitePersistenceAdapter(dbPath);
    await seed.createSession({ id: "seed", workspace: "/seed", model: "m", mode: "build" });
    await seed.close();

    const holdMs = 250;
    const worker = new Worker(BUSY_LOCK_WORKER_SRC, { eval: true, workerData: { dbPath, holdMs } });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("error", reject);
        worker.on("message", (msg: string) => {
          if (msg === "locked") resolve();
        });
      });

      const adapter = new SqlitePersistenceAdapter(dbPath);
      const start = Date.now();
      const created = await adapter.createSession({ id: "concurrent", workspace: "/w2", model: "m", mode: "build" });
      const elapsed = Date.now() - start;

      expect(created.id).toBe("concurrent");
      // Proves the adapter actually WAITED for the worker's commit rather than
      // winning the lock by luck on an already-released window.
      expect(elapsed).toBeGreaterThanOrEqual(holdMs / 2);

      await adapter.close();
    } finally {
      // The worker exits on its own once its script finishes (COMMIT+close);
      // wait for it so no dangling thread handle leaks past this test.
      await new Promise<void>((resolve) => worker.once("exit", () => resolve()));
    }
  });
});

describe("WriteBehindHistorySink", () => {
  it("persists the captured replace prefix before a later append", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/test", model: "test", mode: "build" });
    const sink = new WriteBehindHistorySink(adapter, "s1", { logger: { error: () => {} } });
    const history = new ConversationHistory({ sink });
    const first = makeItem({ id: "first", message: { role: "user", content: "first" } });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const actualReplace = adapter.replaceHistory.bind(adapter);
    const writes: { operation: string; ids: string[] }[] = [];
    vi.spyOn(adapter, "replaceHistory").mockImplementation(async (id, items) => {
      entered(); await gate;
      writes.push({ operation: "replace", ids: items.map(item => item.id) });
      await actualReplace(id, items);
    });
    const actualAppend = adapter.appendHistory.bind(adapter);
    vi.spyOn(adapter, "appendHistory").mockImplementation(async (id, items) => {
      writes.push({ operation: "append", ids: items.map(item => item.id) });
      await actualAppend(id, items);
    });
    try {
      history.replaceAll([first]);
      await started;
      const later = history.append({ role: "user", content: "later" });
      release();
      await sink.flushChecked();
      expect(writes).toEqual([{ operation: "replace", ids: ["first"] }, { operation: "append", ids: [later.id] }]);
      expect((await adapter.loadHistory("s1")).map(item => item.message)).toEqual([
        { role: "user", content: "first" }, { role: "user", content: "later" },
      ]);
    } finally { release(); await sink.flush(); await adapter.close(); }
  });
  class RecordingPersistence implements PersistencePort {
    readonly calls: { op: "append" | "replaceHistory"; items: readonly HistoryItem[] }[] = [];
    rejectNextAppend = false;
    rejectNextReplace = false;
    private readonly delaysMs: number[];

    constructor(delaysMs: number[] = []) {
      this.delaysMs = [...delaysMs];
    }

    private async settle(): Promise<void> {
      const ms = this.delaysMs.shift() ?? 0;
      if (ms > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      }
    }

    async appendHistory(_sessionId: string, items: readonly HistoryItem[]): Promise<void> {
      await this.settle();
      this.calls.push({ op: "append", items });
      if (this.rejectNextAppend) {
        this.rejectNextAppend = false;
        throw new Error("boom: append failed");
      }
    }

    async replaceHistory(_sessionId: string, items: readonly HistoryItem[]): Promise<void> {
      await this.settle();
      this.calls.push({ op: "replaceHistory", items });
      if (this.rejectNextReplace) {
        this.rejectNextReplace = false;
        throw new Error("boom: replace failed");
      }
    }

    createSession(): Promise<SessionMeta> {
      throw new Error("not used in this test");
    }
    createSessionFromSource(): Promise<CreateSessionFromSourceResult> {
      throw new Error("not used in this test");
    }
    claimContinuation(): Promise<ContinuationClaim> {
      throw new Error("not used in this test");
    }
    holdsContinuation(): Promise<boolean> {
      throw new Error("not used in this test");
    }
    releaseContinuation(): Promise<void> {
      throw new Error("not used in this test");
    }
    getRootSession(): Promise<SessionMeta | null> {
      throw new Error("not used in this test");
    }
    listRootSessions(): Promise<SessionMeta[]> {
      throw new Error("not used in this test");
    }
    listSessionsForMaintenance(): Promise<SessionMeta[]> {
      throw new Error("not used in this test");
    }
    listWorktreeClaims(): Promise<SessionMeta[]> {
      throw new Error("not used in this test");
    }
    getSessionById(): Promise<SessionMeta | null> {
      throw new Error("not used in this test");
    }
    getChildSession(): Promise<SessionMeta | null> {
      throw new Error("not used in this test");
    }
    listChildSessions(): Promise<SessionMeta[]> {
      throw new Error("not used in this test");
    }
    deleteSessionTree(): Promise<{ deletedSessionIds: string[]; externalSessionRefs: string[] }> {
      throw new Error("not used in this test");
    }
    touchSession(): Promise<void> {
      throw new Error("not used in this test");
    }
    loadHistory(): Promise<HistoryItem[]> {
      throw new Error("not used in this test");
    }
    deleteSession(): Promise<SessionDeleteSummary> {
      throw new Error("not used in this test");
    }
    listSessionsOlderThan(): Promise<SessionMeta[]> {
      throw new Error("not used in this test");
    }
    deleteSessions(): Promise<SessionDeleteSummary> {
      throw new Error("not used in this test");
    }
    reserveImageRef(): Promise<number> {
      throw new Error("not used in this test");
    }
    close(): Promise<void> {
      throw new Error("not used in this test");
    }
  }

  it("preserves operation order across interleaved append/replaceAll calls", async () => {
    const persistence = new RecordingPersistence([15, 5, 0]);
    const sink = new WriteBehindHistorySink(persistence, "s1");
    const item1 = makeItem({ id: "1" });
    const item2 = makeItem({ id: "2" });
    const item3 = makeItem({ id: "3" });

    sink.append([item1]);
    sink.replaceAll([item2]);
    sink.append([item3]);

    await sink.flush();

    expect(persistence.calls).toEqual([
      { op: "append", items: [item1] },
      { op: "replaceHistory", items: [item2] },
      { op: "append", items: [item3] },
    ]);
  });

  it("captures nested append and replace data before later mutations", async () => {
    const persistence = new RecordingPersistence();
    const sink = new WriteBehindHistorySink(persistence, "s1");
    const input = { nested: { values: ["original"] } };
    const item = makeItem({ id: "call", message: { role: "assistant", content: [
      { type: "tool_call", toolCallId: "c1", toolName: "tool", input },
    ] } });
    const items = [item];
    sink.replaceAll(items);
    sink.append(items);
    input.nested.values.push("later");
    item.id = "changed";
    items.push(makeItem({ id: "extra" }));
    await sink.flushChecked();
    for (const call of persistence.calls) {
      expect(call.items).toEqual([makeItem({ id: "call", message: { role: "assistant", content: [
        { type: "tool_call", toolCallId: "c1", toolName: "tool", input: { nested: { values: ["original"] } } },
      ] } })]);
    }
    expect(persistence.calls.map(call => call.op)).toEqual(["replaceHistory", "append"]);
  });

  it("queues serialization errors without throwing and continues later writes", async () => {
    const persistence = new RecordingPersistence();
    const errors: unknown[] = [];
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger: { error: (_message, error) => errors.push(error) } });
    const invalid = makeItem({ message: { role: "assistant", content: [
      { type: "tool_call", toolCallId: "c1", toolName: "tool", input: { value: 1n } },
    ] } });
    expect(() => sink.replaceAll([invalid])).not.toThrow();
    sink.append([makeItem({ id: "valid" })]);
    await expect(sink.flushChecked()).rejects.toThrow("persistence failed");
    expect(errors).toHaveLength(1);
    expect(persistence.calls.map(call => call.items.map(item => item.id))).toEqual([["valid"]]);
    await expect(sink.flushChecked()).resolves.toBeUndefined();
  });

  it("replaceAll cannot overtake a queued append even when append is slower", async () => {
    const persistence = new RecordingPersistence([50, 0]);
    const sink = new WriteBehindHistorySink(persistence, "s1");
    const appended = makeItem({ id: "slow-append" });
    const replaced = makeItem({ id: "fast-replace" });

    sink.append([appended]);
    sink.replaceAll([replaced]);

    await sink.flush();

    expect(persistence.calls.map((c) => c.op)).toEqual(["append", "replaceHistory"]);
  });

  it("does not throw outward and logs the error when the adapter rejects", async () => {
    const persistence = new RecordingPersistence();
    persistence.rejectNextAppend = true;
    const errors: unknown[] = [];
    const logger: HistorySinkLogger = { error: (_message, error) => errors.push(error) };
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger });

    expect(() => sink.append([makeItem({ id: "fail" })])).not.toThrow();
    await expect(sink.flush()).resolves.toBeUndefined();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("boom: append failed");
  });

  it("continues processing subsequent operations after a prior failure", async () => {
    const persistence = new RecordingPersistence();
    persistence.rejectNextAppend = true;
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger: { error: () => {} } });

    sink.append([makeItem({ id: "fails" })]);
    sink.append([makeItem({ id: "still-runs" })]);

    await sink.flush();

    expect(persistence.calls.map((c) => c.items[0]?.id)).toEqual(["fails", "still-runs"]);
  });

  it("a broken logger does not poison the queue for subsequent writes", async () => {
    const persistence = new RecordingPersistence();
    persistence.rejectNextAppend = true;
    const throwingLogger: HistorySinkLogger = {
      error: () => {
        throw new Error("logger is broken");
      },
    };
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger: throwingLogger });

    sink.append([makeItem({ id: "fails" })]);
    sink.append([makeItem({ id: "still-runs" })]);

    await sink.flush();

    expect(persistence.calls.map((c) => c.items[0]?.id)).toEqual(["fails", "still-runs"]);
  });

  it("flush() resolves only after all queued writes have settled", async () => {
    const persistence = new RecordingPersistence([20]);
    const sink = new WriteBehindHistorySink(persistence, "s1");

    sink.append([makeItem()]);
    expect(persistence.calls).toHaveLength(0);

    await sink.flush();
    expect(persistence.calls).toHaveLength(1);
  });

  it("flush() on an idle sink resolves immediately", async () => {
    const persistence = new RecordingPersistence();
    const sink = new WriteBehindHistorySink(persistence, "s1");
    await expect(sink.flush()).resolves.toBeUndefined();
  });

  it("flushChecked() detects a swallowed queued failure even after legacy flush()", async () => {
    const persistence = new RecordingPersistence();
    persistence.rejectNextAppend = true;
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger: { error: () => {} } });

    sink.append([makeItem({ id: "fails" })]);
    await expect(sink.flush()).resolves.toBeUndefined();
    await expect(sink.flushChecked()).rejects.toMatchObject({
      message: "WriteBehindHistorySink: persistence failed for session s1",
      cause: expect.objectContaining({ message: "boom: append failed" }),
    });
  });

  it("flushChecked() resets its failure window between checked barriers", async () => {
    const persistence = new RecordingPersistence();
    persistence.rejectNextAppend = true;
    const sink = new WriteBehindHistorySink(persistence, "s1", { logger: { error: () => {} } });

    sink.append([makeItem({ id: "append-fails" })]);
    await expect(sink.flushChecked()).rejects.toThrow("persistence failed");
    await expect(sink.flushChecked()).resolves.toBeUndefined();

    persistence.rejectNextReplace = true;
    sink.replaceAll([makeItem({ id: "replace-fails" })]);
    await expect(sink.flushChecked()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "boom: replace failed" }),
    });
    await expect(sink.flushChecked()).resolves.toBeUndefined();
  });

  it("flushChecked() preserves queue ordering and waits through its captured barrier", async () => {
    const persistence = new RecordingPersistence([20, 0, 0]);
    const sink = new WriteBehindHistorySink(persistence, "s1");
    const first = makeItem({ id: "first" });
    const replacement = makeItem({ id: "replacement" });
    const last = makeItem({ id: "last" });

    sink.append([first]);
    sink.replaceAll([replacement]);
    sink.append([last]);
    await sink.flushChecked();

    expect(persistence.calls).toEqual([
      { op: "append", items: [first] },
      { op: "replaceHistory", items: [replacement] },
      { op: "append", items: [last] },
    ]);
  });
});

/**
 * session hard-delete cascade. All tests run on :memory: databases
 * only — the owner's live DB (~/.anycode/anycode.sqlite) is never opened.
 */
describe("SqlitePersistenceAdapter — session delete", () => {
  let deleteTmpDir: string | undefined;

  beforeEach(() => {
    // Sibling describes fake system time and their useRealTimers lands in
    // THEIR afterEach — after our test has already run under a frozen clock
    // (vitest hooks are scoped per-describe). The delete cutoff is wall-clock,
    // so re-arm the real clock at the head of every test in this block.
    vi.useRealTimers();
  });

  afterEach(async () => {
    if (deleteTmpDir !== undefined) {
      await rm(deleteTmpDir, { recursive: true, force: true });
      deleteTmpDir = undefined;
    }
  });

  /** Counts the rows of `table` still pointing at any of `ids` via `column`. */
  function orphanCount(dbPath: string, table: string, column: string, ids: readonly string[]): number {
    const db = new DatabaseSync(dbPath);
    try {
      const placeholders = ids.map(() => "?").join(",");
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${placeholders})`).get(...ids) as { n: number };
      return row.n;
    } finally {
      db.close();
    }
  }

  /**
   * Seeds a session with a history row, a checkpoint, and ONE shadow-mirror
   * row in the table its engine actually writes (a codex session mirrors to
   * codex_thread_items, a claude session to claude_transcript_items — the
   * engine-scoped reality deleteSessionTree's ref deletes are built for).
   */
  async function seedFullSession(
    adapter: SqlitePersistenceAdapter,
    id: string,
    ref: string,
    engine: "codex" | "claude" = "codex",
  ): Promise<void> {
    await adapter.createSession({
      id,
      workspace: "/w",
      model: "m",
      mode: "build",
      engineId: engine,
      externalSessionRef: ref,
    });
    await adapter.appendHistory(id, [makeItem({ id: `${id}-h1` })]);
    await adapter.saveCheckpoint(makeCheckpoint({ id: `${id}-c1`, sessionId: id }));
    if (engine === "codex") {
      await adapter.recordCodexThreadItem(ref, {
        itemId: `${id}-cx1`,
        turnOrdinal: 0,
        positionInTurn: 0,
        seqInTurn: 0,
        command: "ls",
      });
    } else {
      await adapter.recordClaudeTranscriptItem(ref, {
        itemId: `${id}-cl1`,
        turnOrdinal: 0,
        positionInTurn: 0,
        data: makeItem({ id: `${id}-cl1` }),
      });
    }
  }

  it.each(["codex", "claude"] as const)("preserves shared %s shadow rows until the final owner is deleted", async (engine) => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "first", "shared-ref", engine);
    await seedFullSession(adapter, "last", "shared-ref", engine);
    const list = () => engine === "codex" ? adapter.listCodexThreadItems("shared-ref") : adapter.listClaudeTranscriptItems("shared-ref");
    expect(await list()).toHaveLength(2);
    const first = await adapter.deleteSession("first");
    expect(engine === "codex" ? first.counts.codexThreadItems : first.counts.claudeTranscriptItems).toBe(0);
    expect(await list()).toHaveLength(2);
    const last = await adapter.deleteSession("last");
    expect(engine === "codex" ? last.counts.codexThreadItems : last.counts.claudeTranscriptItems).toBe(2);
    expect(await list()).toHaveLength(0);
    await adapter.close();
  });

  it.each(["codex", "claude"] as const)("atomically registers a successor only for the unchanged %s source", async (engine) => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "source", "original-ref", engine);
    expect(adapter.setSessionUserTitle("source", "Custom task", false)).toBe(true);
    const successor = {id:"successor",workspace:"/w",model:"m",mode:"build" as const,engineId:engine,externalSessionRef:"original-ref"};
    expect(await adapter.createSessionFromSource("missing", successor)).toEqual({ ok: false, reason: "source_missing" });
    expect(await adapter.createSessionFromSource("source", {...successor,externalSessionRef:"changed-ref"})).toEqual({ ok: false, reason: "source_changed" });
    expect(await adapter.createSessionFromSource("source", {...successor,engineId:engine === "codex" ? "claude" : "codex"})).toEqual({ ok: false, reason: "source_changed" });
    const made = await adapter.createSessionFromSource("source", successor);
    expect(made.ok && made.session.id).toBe("successor");
    expect(made.ok && made.session.userTitle).toBe("Custom task");
    expect((await adapter.getRootSession("successor"))?.userTitle).toBe("Custom task");
    expect(adapter.setSessionUserTitle("source", null, false)).toBe(true);
    expect((await adapter.getRootSession("successor"))?.userTitle).toBe("Custom task");
    const first = await adapter.deleteSession("source");
    expect(engine === "codex" ? first.counts.codexThreadItems : first.counts.claudeTranscriptItems).toBe(0);
    const last = await adapter.deleteSession("successor");
    expect(engine === "codex" ? last.counts.codexThreadItems : last.counts.claudeTranscriptItems).toBe(1);
    expect(await adapter.createSessionFromSource("source", successor)).toEqual({ ok: false, reason: "source_missing" });
    await adapter.close();
  });

  it("cannot register a stale successor while another process deletes its source", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "source-race-"));
    deleteTmpDir = tmp;
    const dbPath = join(tmp, "test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await seedFullSession(adapter, "source", "racing-ref");
    const script = `const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE; DELETE FROM history_items WHERE session_id='source'; DELETE FROM checkpoints WHERE session_id='source'; DELETE FROM codex_thread_items WHERE thread_id='racing-ref'; DELETE FROM sessions WHERE id='source';"); process.stdout.write("locked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500); db.exec("COMMIT"); db.close();`;
    const child = spawn(process.execPath, ["--no-warnings", "-e", script, dbPath], {env:{PATH:"/usr/bin:/bin"},stdio:["ignore","pipe","inherit"]});
    const done = new Promise<number | null>((resolve, reject) => {child.once("error",reject); child.once("exit",resolve);});
    try {
      await new Promise<void>((resolve,reject) => { child.stdout.once("data",()=>resolve()); child.once("error",reject); child.once("exit",()=>reject(new Error("fixture exited before lock"))); });
      const successor = {id:"successor",workspace:"/w",model:"m",mode:"build" as const,engineId:"codex" as const,externalSessionRef:"racing-ref"};
      // The immediate transaction waits for the competing commit before reading.
      expect(await adapter.createSessionFromSource("source", successor)).toEqual({ ok: false, reason: "source_missing" });
      expect(await done).toBe(0);
      expect(await adapter.createSessionFromSource("source", successor)).toEqual({ ok: false, reason: "source_missing" });
      expect(await adapter.getSessionById("successor")).toBeNull();
      expect(await adapter.listCodexThreadItems("racing-ref")).toHaveLength(0);
    } finally {child.kill(); await adapter.close();}
  }, 15000);

  it("waits for a competing writer before registering an unchanged source", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "source-writer-"));
    deleteTmpDir = tmp;
    const dbPath = join(tmp,"test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await seedFullSession(adapter,"source","writer-ref");
    const worker = new Worker(BUSY_LOCK_WORKER_SRC, {eval:true,workerData:{dbPath,holdMs:350}});
    const exited = new Promise<number>(resolve => worker.once("exit",resolve));
    try {
      await new Promise<void>((resolve,reject)=>{worker.once("error",reject);worker.on("message",msg=>{if(msg === "locked") resolve();});});
      const start=Date.now();
      const created=await adapter.createSessionFromSource("source",{id:"successor",workspace:"/w",model:"m",mode:"build",engineId:"codex",externalSessionRef:"writer-ref"});
      expect(created.ok && created.session.id).toBe("successor");
      expect(Date.now()-start).toBeGreaterThanOrEqual(100);
      expect(await exited).toBe(0);
      expect((await adapter.deleteSession("source")).counts.codexThreadItems).toBe(0);
      expect(await adapter.listCodexThreadItems("writer-ref")).toHaveLength(1);
    } finally {await worker.terminate(); await adapter.close();}
  }, 15000);

  it("retains a shared thread when deleting a subtree and cleans it after the surviving root", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "outside", "shared-tree");
    await adapter.createSession({id:"root",workspace:"/w",model:"m",mode:"build",engineId:"codex",externalSessionRef:"shared-tree"});
    await adapter.createSession({id:"child",workspace:"/w",model:"m",mode:"build",engineId:"codex",externalSessionRef:"shared-tree",parentSessionId:"root",spawnToolCallId:"spawn"});
    const removed = await adapter.deleteSessionTree("root");
    expect(removed.deletedSessionIds.sort()).toEqual(["child", "root"]);
    expect(await adapter.listCodexThreadItems("shared-tree")).toHaveLength(1);
    expect((await adapter.deleteSession("outside")).counts.codexThreadItems).toBe(1);
    expect(await adapter.listCodexThreadItems("shared-tree")).toHaveLength(0);
    await adapter.close();
  });

  it("deletes shared shadow rows once when all owners are removed in one batch", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "a", "shared-batch");
    await seedFullSession(adapter, "b", "shared-batch");
    const result = await adapter.deleteSessions(["a", "b"]);
    expect(result.counts.codexThreadItems).toBe(2);
    expect(await adapter.listCodexThreadItems("shared-batch")).toHaveLength(0);
    await adapter.close();
  });

  it("rolls back a contended delete and retains shared rows until a successful retry", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "shared-delete-"));
    deleteTmpDir = tmp;
    const dbPath = join(tmp, "test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await seedFullSession(adapter, "a", "shared-locked");
    await seedFullSession(adapter, "b", "shared-locked");
    const writer = new DatabaseSync(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("UPDATE sessions SET title = ? WHERE id = ?").run("concurrent change", "b");
    try {
      await expect(adapter.deleteSession("a")).rejects.toThrow();
    } finally { writer.exec("COMMIT"); writer.close(); }
    expect((await adapter.getSessionById("b"))?.title).toBe("concurrent change");
    expect(await adapter.getSessionById("a")).not.toBeNull();
    expect(await adapter.listCodexThreadItems("shared-locked")).toHaveLength(2);
    expect((await adapter.deleteSession("a")).counts.codexThreadItems).toBe(0);
    expect(await adapter.listCodexThreadItems("shared-locked")).toHaveLength(2);
    await adapter.close();
  }, 15000);

  it("cascades through all four linked tables in one delete, leaving a sibling untouched", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "anycode-del-"));
    deleteTmpDir = tmp;
    const dbPath = join(tmp, "test.sqlite");
    const adapter = new SqlitePersistenceAdapter(dbPath);
    await seedFullSession(adapter, "victim", "ref-victim");
    await seedFullSession(adapter, "keeper", "ref-keeper");

    const summary = await adapter.deleteSession("victim");
    expect(summary.deleted).toEqual(["victim"]);
    expect(summary.removedIds).toEqual(["victim"]);
    expect(summary.counts).toEqual({
      historyItems: 1,
      checkpoints: 1,
      // Engine-scoped: the codex-seeded victim's claude count is 0 and vice
      // versa — deleteSessionTree scopes each shadow delete to the deleted
      // row's own engine (S2 review BLOCKER, Luna).
      claudeTranscriptItems: 0,
      codexThreadItems: 1,
      providerUsage: 0,
    });

    // Zero orphan rows for the deleted session in every linked table.
    expect(orphanCount(dbPath, "history_items", "session_id", ["victim"])).toBe(0);
    expect(orphanCount(dbPath, "checkpoints", "session_id", ["victim"])).toBe(0);
    expect(orphanCount(dbPath, "codex_thread_items", "thread_id", ["ref-victim"])).toBe(0);
    expect(await adapter.getSessionById("victim")).toBeNull();

    // The sibling session keeps every row.
    expect(await adapter.getSessionById("keeper")).not.toBeNull();
    expect(orphanCount(dbPath, "history_items", "session_id", ["keeper"])).toBe(1);
    expect(orphanCount(dbPath, "checkpoints", "session_id", ["keeper"])).toBe(1);
    expect(orphanCount(dbPath, "codex_thread_items", "thread_id", ["ref-keeper"])).toBe(1);
    await adapter.close();
  });

  it("is a no-op for an unknown id (no throw, zero counts)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const summary = await adapter.deleteSession("missing");
    expect(summary.deleted).toEqual([]);
    expect(summary.counts).toEqual({ historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 });
    expect(await adapter.getSessionById("s1")).not.toBeNull();
  });

  it("deleteSessions aggregates multiple roots in one transaction", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "a", "ref-a", "codex");
    await seedFullSession(adapter, "b", "ref-b", "claude");
    const summary = await adapter.deleteSessions(["a", "b", "missing"]);
    expect(summary.deleted).toEqual(["a", "b"]);
    expect(summary.counts).toEqual({ historyItems: 2, checkpoints: 2, claudeTranscriptItems: 1, codexThreadItems: 1, providerUsage: 0 });
    expect(await adapter.listRootSessions()).toEqual([]);
  });

  it("listSessionsOlderThan matches the sidebar grouping key and the updatedAt cutoff", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    await adapter.createSession({ id: "old", workspace: "/w", projectRoot: "/w", model: "m", mode: "build" });
    await adapter.createSession({ id: "old-relocated", workspace: "/w/.wt/x", projectRoot: "/w", model: "m", mode: "build" });
    // The sibling lives in another project — the /w query must not see it.
    await adapter.createSession({ id: "other", workspace: "/other", model: "m", mode: "build" });
    const candidates = await adapter.listSessionsOlderThan("/w", now - 30 * dayMs);
    // created just now → nothing is older than 30 days yet
    expect(candidates).toEqual([]);
    const everything = await adapter.listSessionsOlderThan("/w", now + 1000);
    // The worktree-relocated session groups under /w via projectRoot; the
    // /other project is out of scope even though it is just as old. (Cutoff
    // is now+1s, never a bare `now` — node:sqlite binds JS numbers at ms
    // magnitude as REAL, so an INTEGER column compares EQUAL at the boundary:
    // cutoff must clear the write timestamp visibly.)
    expect(everything.map((s) => s.id).sort()).toEqual(["old", "old-relocated"]);
    expect((await adapter.listSessionsOlderThan("/other", now + 1000)).map((s) => s.id)).toEqual(["other"]);
  });

  describe("with child sessions (native parent_session_id columns)", () => {
    it("deleting a parent cascades to children AND grandchildren", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root", workspace: "/w", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child", workspace: "/w", model: "m", mode: "build",
        parentSessionId: "root", spawnToolCallId: "spawn-child",
      });
      await adapter.createSession({
        id: "grandchild", workspace: "/w", model: "m", mode: "build",
        parentSessionId: "child", spawnToolCallId: "spawn-grandchild",
      });
      await adapter.appendHistory("child", [makeItem({ id: "child-h" })]);

      const summary = await adapter.deleteSession("root");
      expect(summary.deleted).toEqual(["root"]);
      expect(summary.removedIds.sort()).toEqual(["child", "grandchild", "root"]);
      expect(summary.counts.historyItems).toBe(1);
      expect(await adapter.listRootSessions()).toEqual([]);
    });

    it("deleting a child removes only its own subtree; the parent survives", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root", workspace: "/w", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child", workspace: "/w", model: "m", mode: "build",
        parentSessionId: "root", spawnToolCallId: "spawn-child",
      });
      await adapter.createSession({
        id: "grandchild", workspace: "/w", model: "m", mode: "build",
        parentSessionId: "child", spawnToolCallId: "spawn-grandchild",
      });

      const summary = await adapter.deleteSession("child");
      expect(summary.removedIds.sort()).toEqual(["child", "grandchild"]);
      expect((await adapter.listRootSessions()).map((s) => s.id)).toEqual(["root"]);
    });

    it("listSessionsOlderThan excludes children — they leave with their root", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await adapter.createSession({ id: "root", workspace: "/w", model: "m", mode: "build" });
      await adapter.createSession({
        id: "child", workspace: "/w", model: "m", mode: "build",
        parentSessionId: "root", spawnToolCallId: "spawn-child",
      });
      const candidates = await adapter.listSessionsOlderThan("/w", Date.now() + 1);
      expect(candidates.map((s) => s.id)).toEqual(["root"]);
    });

    it("REVIEW 15.08 d2: age follows the LAST history record, not a stale updated_at", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      const backdate = (id: string, ms: number): void => {
        (adapter as unknown as { db: DatabaseSync }).db!
          .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
          .run(now - ms, id);
      };
      // "stale": updated_at is old (never touched again), but its last history
      // record is FRESH — must NOT be offered under a 7-day filter.
      await adapter.createSession({ id: "stale", workspace: "/w", model: "m", mode: "build" });
      backdate("stale", 40 * 864e5);
      await adapter.appendHistory("stale", [makeItem({ id: "h-fresh", createdAt: now - 1 * 864e5 })]);
      // "quiet": no history at all — updated_at is its only witness (fallback).
      await adapter.createSession({ id: "quiet", workspace: "/w", model: "m", mode: "build" });
      backdate("quiet", 40 * 864e5);
      // "gone": both witnesses old — a genuine candidate.
      await adapter.createSession({ id: "gone", workspace: "/w", model: "m", mode: "build" });
      backdate("gone", 40 * 864e5);
      await adapter.appendHistory("gone", [makeItem({ id: "h-old", createdAt: now - 30 * 864e5 })]);

      const candidates = await adapter.listSessionsOlderThan("/w", now - 7 * 864e5);
      expect(candidates.map((s) => s.id).sort()).toEqual(["gone", "quiet"]);
    });
  });

  describe("— one activity rule shared by listRootSessions and listSessionsOlderThan", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const backdate = (adapter: SqlitePersistenceAdapter, id: string, ms: number): void => {
      (adapter as unknown as { db: DatabaseSync }).db!
        .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .run(ms, id);
    };

    // Fixture: "hist" — last history record is FRESH, row stamp backdated.
    // "meta" — last history record is OLD, then a metadata touchSession stamped
    // the row NOW (the case where monotonic updated_at ≠ COALESCE(history)).
    async function seed(adapter: SqlitePersistenceAdapter, now: number) {
      await adapter.createSession({ id: "hist", workspace: "/w", model: "m", mode: "build" });
      backdate(adapter, "hist", now - 40 * dayMs);
      await adapter.appendHistory("hist", [makeItem({ id: "h1", createdAt: now - 1 * dayMs })]);
      await adapter.createSession({ id: "meta", workspace: "/w", model: "m", mode: "build" });
      backdate(adapter, "meta", now - 40 * dayMs);
      await adapter.appendHistory("meta", [makeItem({ id: "m1", createdAt: now - 30 * dayMs })]);
      await adapter.touchSession("meta", { title: "renamed later" }); // stamps updated_at = now
    }

    it("root list orders by last history record and projects it as updatedAt — a later metadata stamp does not float the row", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await seed(adapter, now);
      const list = await adapter.listRootSessions();
      expect(list.map((s) => s.id)).toEqual(["hist", "meta"]);
      expect(list[1]!.updatedAt).toBe(now - 30 * dayMs); // age label reads the history witness
      await adapter.close();
    });

    it("a session with NO history falls back to updated_at — its only activity witness", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await adapter.createSession({ id: "quiet", workspace: "/w", model: "m", mode: "build" });
      backdate(adapter, "quiet", now - 10 * dayMs);
      await seed(adapter, now); // hist is newer by history
      const list = await adapter.listRootSessions();
      expect(list.map((s) => s.id)).toEqual(["hist", "quiet", "meta"]);
      expect(list[1]!.updatedAt).toBe(now - 10 * dayMs);
      await adapter.close();
    });

    it("the cap lands AFTER the activity ordering — a metadata-newer row cannot starve the true-most-active out of a LIMIT page", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await seed(adapter, Date.now());
      expect((await adapter.listRootSessions({ limit: 1 })).map((s) => s.id)).toEqual(["hist"]);
      await adapter.close();
    });

    it("the SAME rule governs the deletion cutoff: metadata-newer-than-history is still a candidate, history-fresh is not", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await seed(adapter, now);
      const candidates = await adapter.listSessionsOlderThan("/w", now - 7 * dayMs);
      expect(candidates.map((s) => s.id)).toEqual(["meta"]); // history witness, not the fresh touchSession stamp
      // …and the sidebar read of the same row agrees (one rule, both directions):
      expect((await adapter.listRootSessions()).find((s) => s.id === "meta")!.updatedAt).toBe(now - 30 * dayMs);
      await adapter.close();
    });
  });

  describe("— stored last history activity (GitHub #134)", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const rawDb = (adapter: SqlitePersistenceAdapter): DatabaseSync => (adapter as unknown as { db: DatabaseSync }).db!;
    // The pre-#134 rule, evaluated directly: the oracle the stored value must equal.
    const legacyActivity = (db: DatabaseSync): Record<string, number> => Object.fromEntries(
      (db.prepare(`SELECT s.id, COALESCE((SELECT MAX(json_extract(h.data, '$.createdAt')) FROM history_items h WHERE h.session_id = s.id), s.updated_at) AS a
        FROM sessions s`).all() as Array<{ id: string; a: number }>).map((row) => [row.id, row.a]));
    const storedActivity = (db: DatabaseSync): Record<string, number> => Object.fromEntries(
      (db.prepare(`SELECT s.id, COALESCE((SELECT last_item_at FROM session_history_activity a WHERE a.session_id = s.id), s.updated_at) AS a
        FROM sessions s`).all() as Array<{ id: string; a: number }>).map((row) => [row.id, row.a]));
    const turnError = (id: string, createdAt: number) => ({
      kind: "turn_error" as const, id, createdAt, turnId: `t-${id}`, engine: "core", model: "m", error: { name: "E", message: "x" },
    });

    // Every history writer path, each leaving last activity ≠ updated_at, and
    // the two shapes where "createdAt of the highest seq row" is NOT the max:
    // a compaction whose summary is newer than the kept tail, and a turn error
    // newer than history rewritten after it.
    async function seed(adapter: SqlitePersistenceAdapter, now: number): Promise<void> {
      const backdate = (id: string): void => { rawDb(adapter).prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now - 60 * dayMs, id); };
      const at = (days: number): number => now - days * dayMs;
      for (const [id, workspace] of [["appended", "/a"], ["compacted", "/a"], ["errored", "/a"], ["rewound", "/b"], ["meta", "/b"], ["quiet", "/b"]] as const) {
        await adapter.createSession({ id, workspace, model: "m", mode: "build" });
        backdate(id);
      }
      await adapter.appendHistory("appended", [makeItem({ id: "a1", createdAt: at(5) }), makeItem({ id: "a2", createdAt: at(4) })]);
      await adapter.appendHistory("compacted", [makeItem({ id: "c1", createdAt: at(9) }), makeItem({ id: "c2", createdAt: at(8) })]);
      await adapter.replaceHistory("compacted", [makeItem({ id: "sum", kind: "compact_summary", createdAt: at(3) } as Partial<HistoryItem>), makeItem({ id: "c2", createdAt: at(8) })]);
      await adapter.appendHistory("errored", [makeItem({ id: "e1", createdAt: at(10) })]);
      await adapter.appendTurnError("errored", turnError("err", at(2)));
      await adapter.replaceHistory("errored", [makeItem({ id: "e1", createdAt: at(10) })]);
      await adapter.appendHistory("rewound", [makeItem({ id: "r1", createdAt: at(7) }), makeItem({ id: "r2", createdAt: at(1) })]);
      await adapter.restoreHistoryAndTurnErrors("rewound", [makeItem({ id: "r1", createdAt: at(7) })]);
      await adapter.appendHistory("meta", [makeItem({ id: "m1", createdAt: at(6) })]);
      await adapter.touchSession("meta", { title: "renamed now" });
      rawDb(adapter).prepare("UPDATE sessions SET updated_at = ? WHERE id = 'quiet'").run(at(4.5));
    }

    it("the stored value equals the full history scan after every writer path", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await seed(adapter, now);
      expect(storedActivity(rawDb(adapter))).toEqual(legacyActivity(rawDb(adapter)));
      // A raw INSERT (fixture, or an older build sharing the file) is covered by
      // the trigger; a row with no createdAt or non-JSON data neither fails nor counts.
      const insert = rawDb(adapter).prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
      insert.run("quiet", "raw", JSON.stringify(makeItem({ id: "raw", createdAt: now - dayMs / 2 })));
      insert.run("meta", "no-time", JSON.stringify({ id: "no-time", message: { role: "user", content: "x" } }));
      insert.run("rewound", "garbage", "not json");
      expect(storedActivity(rawDb(adapter)).quiet).toBe(now - dayMs / 2);
      rawDb(adapter).prepare("DELETE FROM history_items WHERE item_id = 'garbage'").run(); // the oracle cannot parse it
      expect(storedActivity(rawDb(adapter))).toEqual(legacyActivity(rawDb(adapter)));
      await adapter.close();
    });

    it("listRootSessions order and updatedAt are unchanged, with and without perWorkspaceLimit", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await seed(adapter, now);
      const expected = ["errored", "compacted", "appended", "quiet", "meta", "rewound"];
      const list = await adapter.listRootSessions();
      expect(list.map((s) => s.id)).toEqual(expected);
      const legacy = legacyActivity(rawDb(adapter));
      for (const session of list) expect(session.updatedAt).toBe(legacy[session.id]);
      expect((await adapter.listRootSessions({ perWorkspaceLimit: 2 })).map((s) => s.id)).toEqual(["errored", "compacted", "quiet", "meta"]);
      expect((await adapter.listRootSessions({ perWorkspaceLimit: 2, limit: 3 })).map((s) => s.id)).toEqual(["errored", "compacted", "quiet"]);
      expect((await adapter.listSessionsOlderThan("/b", now - 5 * dayMs)).map((s) => s.id)).toEqual(["meta", "rewound"]);
      await adapter.close();
    });

    it("listRootSessions never reads history_items", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      await seed(adapter, Date.now());
      const prepared: string[] = [];
      const original = DatabaseSync.prototype.prepare;
      const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        prepared.push(sql);
        return original.call(this, sql);
      });
      try {
        await adapter.listRootSessions();
        await adapter.listRootSessions({ perWorkspaceLimit: 2 });
        await adapter.listSessionsOlderThan("/a", Date.now());
      } finally {
        spy.mockRestore();
      }
      expect(prepared.length).toBe(3);
      for (const sql of prepared) {
        expect(sql).not.toMatch(/history_items|json_extract/);
        // One indexed lookup of the activity row per query, never a correlated re-search.
        const plan = (rawDb(adapter).prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail);
        expect(plan.filter((detail) => /session_history_activity/.test(detail))).toHaveLength(1);
        expect(plan.join("\n")).not.toMatch(/CORRELATED.*session_history_activity|session_history_activity[^\n]*CORRELATED/);
      }
      await adapter.close();
    });

    it("an old build's runtime switch (all history deleted, no refresh) falls back to updated_at like the scan did", async () => {
      const adapter = new SqlitePersistenceAdapter(":memory:");
      const now = Date.now();
      await adapter.createSession({ id: "switched", workspace: "/w", model: "m", mode: "build" });
      await adapter.appendHistory("switched", [makeItem({ id: "old", createdAt: now - 90 * dayMs })]);
      // What a v39 commitRuntimeSwitch / empty replaceHistory does, without refreshHistoryActivity:
      rawDb(adapter).prepare("DELETE FROM history_items WHERE session_id = ? AND COALESCE(json_extract(data,'$.kind'),'') != 'turn_error'").run("switched");
      rawDb(adapter).prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now - dayMs, "switched");
      expect(storedActivity(rawDb(adapter))).toEqual(legacyActivity(rawDb(adapter)));
      expect((await adapter.listRootSessions()).find((s) => s.id === "switched")!.updatedAt).toBe(now - dayMs);
      expect(await adapter.listSessionsOlderThan("/w", now - 7 * dayMs)).toEqual([]);
      await adapter.close();
    });

    it("migration 40 skips malformed and timeless rows and rebuilds a stale table from scratch", async () => {
      const dir = await mkdtemp(join(tmpdir(), "anycode-activity-"));
      const path = join(dir, "test.sqlite");
      const setup = new SqlitePersistenceAdapter(path);
      for (const id of ["mixed", "timeless", "empty"]) await setup.createSession({ id, workspace: "/w", model: "m", mode: "build" });
      await setup.createSession({ id: "child", workspace: "/w", model: "m", mode: "build", parentSessionId: "mixed", spawnToolCallId: "spawn" });
      await setup.close();
      const raw = new DatabaseSync(path);
      const insert = raw.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
      insert.run("mixed", "v1", JSON.stringify(makeItem({ id: "v1", createdAt: 1000 })));
      insert.run("mixed", "v2", JSON.stringify(makeItem({ id: "v2", createdAt: 3000 })));
      insert.run("mixed", "bad", "not json");
      insert.run("mixed", "nt", JSON.stringify({ id: "nt", message: { role: "user", content: "x" } }));
      insert.run("timeless", "bad", "{broken");
      insert.run("timeless", "nt", JSON.stringify({ id: "nt", message: { role: "user", content: "x" } }));
      insert.run("child", "bad", "not json");
      raw.prepare("UPDATE sessions SET updated_at = 500").run();
      // Back to v39 with a STALE derived row left behind: the rerun must drop it.
      raw.exec("DROP TRIGGER raise_session_history_activity; DROP TRIGGER clear_session_history_activity; DROP TRIGGER delete_session_history_activity; DELETE FROM schema_migrations WHERE version = 40");
      raw.prepare("INSERT OR REPLACE INTO session_history_activity (session_id, last_item_at) VALUES ('timeless', 9999), ('empty', 9999)").run();
      raw.close();
      const adapter = new SqlitePersistenceAdapter(path);
      const list = await adapter.listRootSessions();
      expect(Object.fromEntries(list.map((s) => [s.id, s.updatedAt]))).toEqual({ mixed: 3000, timeless: 500, empty: 500 });
      expect(rawDb(adapter).prepare("SELECT session_id, last_item_at FROM session_history_activity ORDER BY session_id").all())
        .toEqual([{ session_id: "mixed", last_item_at: 3000 }]);
      await adapter.close();
      await rm(dir, { recursive: true, force: true });
    });

    it("migration 40 backfills the stored value from existing history, and deleting a session drops its row", async () => {
      const dir = await mkdtemp(join(tmpdir(), "anycode-activity-"));
      const path = join(dir, "test.sqlite");
      const setup = new SqlitePersistenceAdapter(path);
      await seed(setup, Date.now());
      await setup.close();
      const raw = new DatabaseSync(path);
      raw.exec("DROP TRIGGER delete_session_history_activity; DROP TRIGGER raise_session_history_activity; DROP TRIGGER clear_session_history_activity; DROP TABLE session_history_activity; DELETE FROM schema_migrations WHERE version = 40");
      raw.close();
      const adapter = new SqlitePersistenceAdapter(path);
      await adapter.listRootSessions();
      expect(storedActivity(rawDb(adapter))).toEqual(legacyActivity(rawDb(adapter)));
      await adapter.deleteSession("appended");
      expect(rawDb(adapter).prepare("SELECT COUNT(*) AS n FROM session_history_activity WHERE session_id = 'appended'").get()).toMatchObject({ n: 0 });
      await adapter.close();
      await rm(dir, { recursive: true, force: true });
    });
  });

  it("deleteSessionTree engine parity: deleteSession's summary mirrors the reviewed cascade", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await seedFullSession(adapter, "root", "ref-root");
    await adapter.createSession({
      id: "child", workspace: "/w", model: "m", mode: "build",
      parentSessionId: "root", spawnToolCallId: "spawn-child",
      engineId: "claude", externalSessionRef: "ref-child",
    });
    await adapter.recordClaudeTranscriptItem("ref-child", {
      itemId: "child-cl1", turnOrdinal: 0, positionInTurn: 0,
      data: makeItem({ id: "child-cl1" }),
    });

    const summary = await adapter.deleteSession("root");
    expect(summary.deleted).toEqual(["root"]);
    expect(summary.removedIds.sort()).toEqual(["child", "root"]);
    expect(summary.counts).toEqual({ historyItems: 1, checkpoints: 1, claudeTranscriptItems: 1, codexThreadItems: 1, providerUsage: 0 });
    expect(await adapter.listRootSessions()).toEqual([]);
  });
});

/**
 * the provider_usage audit (migration v19). One row
 * per completed core model step, append-only, idempotent per
 * (session, turn, step). All tests run on :memory: or tmp-dir databases only.
 */
describe("SqlitePersistenceAdapter — provider_usage audit", () => {
  function makeUsage(overrides: Partial<Parameters<SqlitePersistenceAdapter["recordProviderUsage"]>[0]> = {}) {
    return {
      sessionId: "s1",
      turnId: "t1",
      step: 1,
      createdAt: 1000,
      model: "m1",
      reasoningEffort: "medium",
      inputTokens: 100,
      cachedInputTokens: 90,
      outputTokens: 10,
      totalTokens: 110,
      finishReason: "stop",
      transportRetries: 2,
      ...overrides,
    };
  }


  it("migrates existing usage rows and persists optional timing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usage-timing-"));
    const path = join(dir, "db.sqlite");
    try {
      const first = new SqlitePersistenceAdapter(path);
      await first.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await first.recordProviderUsage(makeUsage());
      await first.close();
      const raw = new DatabaseSync(path);
      raw.exec("ALTER TABLE provider_usage DROP COLUMN generation_duration_ms; ALTER TABLE provider_usage DROP COLUMN time_to_first_token_ms; ALTER TABLE sessions DROP COLUMN codex_fast; DROP TABLE runtime_inputs; DROP TABLE runtime_handoffs; DROP TABLE runtime_boundaries; DROP TABLE runtime_transcript; DROP TRIGGER IF EXISTS sync_core_segment_selection; DROP TABLE runtime_segments; ALTER TABLE sessions DROP COLUMN active_runtime_segment; ALTER TABLE sessions DROP COLUMN runtime_revision; ALTER TABLE sessions DROP COLUMN core_pending_selection_json; ALTER TABLE sessions DROP COLUMN core_reasoning_effort_json; DELETE FROM schema_migrations WHERE version >= 30");
      raw.close();
      const reopened = new SqlitePersistenceAdapter(path);
      expect((await reopened.listProviderUsage("s1"))[0]).not.toHaveProperty("generationDurationMs");
      await reopened.recordProviderUsage(makeUsage({ step: 2, generationDurationMs: 1250, timeToFirstEventMs: 250 }));
      expect((await reopened.listProviderUsage("s1"))[1]).toMatchObject({ generationDurationMs: 1250, timeToFirstEventMs: 250 });
      await reopened.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("round-trips a full record field-for-field", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    const full = makeUsage({ costUsd: 0.123, cacheSavingsUsd: 0.045, priceBasisId: "snapshot-v1", subagentId: "child-1" });
    await adapter.recordProviderUsage(full);
    expect(await adapter.listProviderUsage("s1")).toEqual([full]);
    await adapter.close();
  });

  it("round-trips an optional-absent record with undefined (not 0) token fields", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.recordProviderUsage(
      makeUsage({ model: undefined, reasoningEffort: undefined, inputTokens: undefined, cachedInputTokens: undefined, outputTokens: undefined, totalTokens: undefined }),
    );
    const rows = await adapter.listProviderUsage("s1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.model).toBeUndefined();
    expect(rows[0]!.reasoningEffort).toBeUndefined();
    expect(rows[0]!.inputTokens).toBeUndefined();
    expect(rows[0]!.cachedInputTokens).toBeUndefined();
    expect(rows[0]!.outputTokens).toBeUndefined();
    expect(rows[0]!.totalTokens).toBeUndefined();
    expect(rows[0]!.finishReason).toBe("stop");
    expect(rows[0]!.transportRetries).toBe(2);
    await adapter.close();
  });

  it("is idempotent per (session, turn, step): a conflicting second write is ignored, first wins", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.recordProviderUsage(makeUsage({ inputTokens: 100, outputTokens: 10 }));
    await adapter.recordProviderUsage(makeUsage({ createdAt: 2000, inputTokens: 999, outputTokens: 888, finishReason: "length" }));
    const rows = await adapter.listProviderUsage("s1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.inputTokens).toBe(100);
    expect(rows[0]!.outputTokens).toBe(10);
    expect(rows[0]!.finishReason).toBe("stop");
    expect(rows[0]!.createdAt).toBe(1000);
    await adapter.close();
  });

  it("orders by created_at ASC (step ASC tiebreak) across interleaved turns", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.recordProviderUsage(makeUsage({ turnId: "t2", step: 1, createdAt: 3000 }));
    await adapter.recordProviderUsage(makeUsage({ turnId: "t1", step: 2, createdAt: 2000 }));
    await adapter.recordProviderUsage(makeUsage({ turnId: "t1", step: 1, createdAt: 1000 }));
    const rows = await adapter.listProviderUsage("s1");
    expect(rows.map((r) => [r.turnId, r.step])).toEqual([
      ["t1", 1],
      ["t1", 2],
      ["t2", 1],
    ]);
    await adapter.close();
  });

  it("keeps a missing cached_input_tokens column NULL on disk (undefined, never 0)", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "anycode-usage-"));
    try {
      const dbPath = join(tmp, "usage.sqlite");
      const adapter = new SqlitePersistenceAdapter(dbPath);
      await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await adapter.recordProviderUsage(makeUsage({ cachedInputTokens: undefined }));
      await adapter.close();
      const raw = new DatabaseSync(dbPath);
      try {
        const row = raw.prepare("SELECT cached_input_tokens FROM provider_usage WHERE session_id = 's1'").get() as { cached_input_tokens: number | null };
        expect(row.cached_input_tokens).toBeNull();
      } finally {
        raw.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("survives a close/reopen cycle (restart/resume evidence)", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "anycode-usage-"));
    try {
      const dbPath = join(tmp, "usage.sqlite");
      const first = new SqlitePersistenceAdapter(dbPath);
      await first.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await first.recordProviderUsage(makeUsage());
      await first.close();
      const second = new SqlitePersistenceAdapter(dbPath);
      const rows = await second.listProviderUsage("s1");
      expect(rows).toEqual([makeUsage()]);
      await second.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("cascades with deleteSessionTree: counts.providerUsage and an empty list after", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.recordProviderUsage(makeUsage({ step: 1 }));
    await adapter.recordProviderUsage(makeUsage({ step: 2, createdAt: 2000 }));
    const summary = await adapter.deleteSession("s1");
    expect(summary.counts.providerUsage).toBe(2);
    expect(await adapter.listProviderUsage("s1")).toEqual([]);
    await adapter.close();
  });
});

describe("pending child reports durability", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("migration v20 applied: save then load round-trips the snapshot; save(null) clears it back to null", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });

    const json = '{"reports":[],"droppedSinceNotice":0}';
    await adapter.savePendingChildReports("s1", json);
    expect(await adapter.loadPendingChildReports("s1")).toBe(json);

    await adapter.savePendingChildReports("s1", null);
    expect(await adapter.loadPendingChildReports("s1")).toBeNull();

    await adapter.close();
  });

  it("unknown id: load returns null and save does not throw", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    expect(await adapter.loadPendingChildReports("nope")).toBeNull();
    await expect(adapter.savePendingChildReports("nope", "x")).resolves.toBeUndefined();
    await adapter.close();
  });

  it("savePendingChildReports does NOT bump updated_at — sidebar last-activity order is untouched (touchSession contrast)", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    expect((await adapter.getRootSession("s1"))!.updatedAt).toBe(1_000);

    vi.setSystemTime(5_000);
    await adapter.savePendingChildReports("s1", '{"reports":[],"droppedSinceNotice":0}');
    // The durability write is bookkeeping, not activity: updatedAt must stay at create time.
    expect((await adapter.getRootSession("s1"))!.updatedAt).toBe(1_000);

    // Contrast: a real activity touch at the same t=5000 DOES move it — proves the read above is live.
    await adapter.touchSession("s1", { title: "renamed" });
    expect((await adapter.getRootSession("s1"))!.updatedAt).toBe(5_000);

    await adapter.close();
  });

  it("deleteSessionTree removes the row — loadPendingChildReports returns null afterwards", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await adapter.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
    await adapter.savePendingChildReports("s1", '{"reports":[{"id":"r1","text":"hello"}],"droppedSinceNotice":0}');
    expect(await adapter.loadPendingChildReports("s1")).not.toBeNull();

    await adapter.deleteSessionTree("s1");
    expect(await adapter.loadPendingChildReports("s1")).toBeNull();

    await adapter.close();
  });
});


describe("context snapshot bookkeeping", () => {
  it("survives reopen without changing activity or usage rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "context-db-"));
    const path = join(dir, "db.sqlite");
    const first = new SqlitePersistenceAdapter(path);
    try {
      await first.createSession({ id: "s1", workspace: "/w", model: "m", mode: "build" });
      await first.recordProviderUsage({ sessionId: "s1", turnId: "t", step: 1, createdAt: 1, finishReason: "stop", transportRetries: 0 });
      const updated = (await first.getRootSession("s1"))!.updatedAt;
      const json = JSON.stringify({ engine: "core", model: "m", estimatedTokens: 0, budgetTokens: 100, source: "estimate" });
      await first.saveContextUsage("s1", json);
      expect((await first.getRootSession("s1"))!.updatedAt).toBe(updated);
      await first.close();
      const second = new SqlitePersistenceAdapter(path);
      expect(await second.loadContextUsage("s1")).toBe(json);
      expect(await second.listProviderUsage("s1")).toHaveLength(1);
      await second.close();
    } finally { await first.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe("SqlitePersistenceAdapter — continuation claims", () => {
  const TTL = 60_000;

  it("grants a fresh claim, then holds it against a second claimant", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    expect(await adapter.claimContinuation("thread-1", "account-b", TTL)).toMatchObject({ status: "claimed" });
    expect(await adapter.claimContinuation("thread-1", "account-b", TTL)).toEqual({ status: "held", token: null });
    // A different account is a different transfer and must not be blocked.
    expect(await adapter.claimContinuation("thread-1", "account-c", TTL)).toMatchObject({ status: "claimed" });
    await adapter.close();
  });

  it("releases a claim so the same pair can be claimed again", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const held = await adapter.claimContinuation("thread-1", "account-b", TTL);
    await adapter.releaseContinuation("thread-1", "account-b", held.token!);
    expect(await adapter.claimContinuation("thread-1", "account-b", TTL)).toMatchObject({ status: "claimed" });
    await adapter.close();
  });

  it("takes over an EXPIRED claim and says so, instead of reporting it as fresh", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    expect(await adapter.claimContinuation("thread-1", "account-b", -1)).toMatchObject({ status: "claimed" });
    expect(await adapter.claimContinuation("thread-1", "account-b", TTL)).toMatchObject({ status: "taken_over" });
    // ...and the takeover is now a live claim like any other.
    expect(await adapter.claimContinuation("thread-1", "account-b", TTL)).toEqual({ status: "held", token: null });
    await adapter.close();
  });

  it("treats releasing an absent claim as a no-op", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    await expect(adapter.releaseContinuation("never", "account-b", "no-token")).resolves.toBeUndefined();
    await adapter.close();
  });

  it("keeps claims in the database (a second adapter on the same file sees the first one's claim)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claims-"));
    const file = join(dir, "claims.sqlite");
    const first = new SqlitePersistenceAdapter(file);
    expect(await first.claimContinuation("thread-1", "account-b", TTL)).toMatchObject({ status: "claimed" });
    // The point of the claim: the in-process `isThreadOpen` guard cannot see
    // another host process, so the guard has to live in the shared file.
    const second = new SqlitePersistenceAdapter(file);
    expect(await second.claimContinuation("thread-1", "account-b", TTL)).toEqual({ status: "held", token: null });
    await first.close();
    await second.close();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("SqlitePersistenceAdapter — claim ownership across an expiry", () => {
  it("a superseded holder cannot release its successor's claim, so a third claimant is refused", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    // A claims with a TTL that is already over: it dies mid-transfer.
    const a = await adapter.claimContinuation("thread-1", "account-b", -1);
    expect(a).toMatchObject({ status: "claimed" });
    // B takes over the expired claim.
    const b = await adapter.claimContinuation("thread-1", "account-b", 60_000);
    expect(b).toMatchObject({ status: "taken_over" });
    expect(b.token).not.toBe(a.token);
    // A finally reaches its `finally` block. By token, this must be a no-op:
    // without ownership, A would free the pair and C could start while B works.
    await adapter.releaseContinuation("thread-1", "account-b", a.token!);
    expect(await adapter.claimContinuation("thread-1", "account-b", 60_000)).toEqual({ status: "held", token: null });
    expect(await adapter.holdsContinuation("thread-1", "account-b", b.token!)).toBe(true);
    expect(await adapter.holdsContinuation("thread-1", "account-b", a.token!)).toBe(false);
    await adapter.close();
  });

  it("reports a dead claim as not held even before anyone takes it over", async () => {
    const adapter = new SqlitePersistenceAdapter(":memory:");
    const dead = await adapter.claimContinuation("thread-1", "account-b", -1);
    expect(await adapter.holdsContinuation("thread-1", "account-b", dead.token!)).toBe(false);
    await adapter.close();
  });
});
