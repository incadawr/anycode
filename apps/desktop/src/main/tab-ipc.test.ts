/**
 * Unit tests for the tab-create control-plane logic (GUI-P1 §2F.4 / §6#6),
 * exercised as the exported `handleCreate` + `createTabRequestSchema` off FAKE
 * deps (no Electron ipcMain, no dialog, no host process — the no-Electron DI
 * idiom of settings-ipc.test.ts). Pins the additive optional `workspace`: schema
 * bounds, the dialog-skip vs legacy-dialog paths, the fail-closed no-op, and the
 * canSpawn -> atCapacity -> dialog/skip guard order.
 */

import { describe, expect, it, vi } from "vitest";
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
const ipcListeners = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => ipcHandlers.set(channel, handler), on: (channel: string, handler: (...args: any[]) => any) => ipcListeners.set(channel, handler) } }));
import { TAB_REBIND_CHANNEL, TAB_BOOTSTRAP_CHANNEL, TAB_SELECT_CHANNEL } from "../shared/tabs.js";
import { setIpcGuardMainWindow } from "./ipc-guard.js";

/** The guard serves only a trusted main-window top-frame invoke; rigs drive the captured wrappers with this event. */
const MAIN_SENDER = { mainFrame: { frame: "main" } };
const TRUSTED_EVENT = { sender: MAIN_SENDER, senderFrame: MAIN_SENDER.mainFrame };
import { EventEmitter } from "node:events";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { CreateTabRequest, SessionDeleteSummaryWire } from "../shared/tabs.js";
import { ENV_ENGINE } from "../shared/engines.js";
import {
  createTabRequestSchema,
  handleChildHistory,
  handleCreate,
  handleSessionDelete,
  handleSessionsDeleteOlder,
  handleSessionsList,
  handleTabRebind,
  registerTabIpc,
  handleWorkspacePick,
  sessionsListRequestSchema,
  tabRebindRequestSchema,
  toSummary,
  type ChildHistoryResult,
  type DialogLike,
  type TabIpcDeps,
} from "./tab-ipc.js";
import type { HistoryItem } from "@anycode/core";
import { SqlitePersistenceAdapter } from "@anycode/core";
import type { SessionMeta } from "@anycode/core";
import type { TabHost, TabHostManager } from "./tabs.js";

/** Fake TabHostManager honouring only the surface handleCreate's "new" branch touches. */
function makeManager(
  over: { canSpawn?: boolean; atCapacity?: boolean; createFails?: boolean } = {},
  order: string[] = [],
) {
  const canSpawn = vi.fn(() => {
    order.push("canSpawn");
    return over.canSpawn ?? true;
  });
  const atCapacity = vi.fn(() => {
    order.push("atCapacity");
    return over.atCapacity ?? false;
  });
  const createTab = vi.fn((params: { workspace: string; sessionId: string; resume: boolean }) => {
    order.push("createTab");
    if (over.createFails === true) {
      return { ok: false, reason: "max_tabs" };
    }
    // Echo the workspace back so callers can assert it flowed through verbatim.
    return { ok: true, tab: { tabId: "tab-1", workspace: params.workspace } };
  });
  const deliverTabPort = vi.fn(() => {
    order.push("deliverTabPort");
  });
  // GitHub #6: the new-session path awaits the deferred first fork, so the fake
  // routes it through the same createTab the order/assertions above inspect.
  const createTabAwaitingInitialSpawn = vi.fn(async (params: { workspace: string; sessionId: string; resume: boolean }) =>
    createTab(params),
  );
  const sessionOpenInTab = vi.fn(() => undefined);
  const manager = {
    canSpawn,
    atCapacity,
    createTab,
    createTabAwaitingInitialSpawn,
    deliverTabPort,
    sessionOpenInTab,
    completeCoreRebind: vi.fn(async () => true),
    publishPreparedTab: vi.fn(() => true),
    abortPreparedTab: vi.fn(async () => true),
  } as unknown as TabHostManager;
  return { manager, canSpawn, atCapacity, createTab, createTabAwaitingInitialSpawn, deliverTabPort };
}

/** Fake dialog.showOpenDialog with a configurable result. */
function makeDialog(result: { canceled: boolean; filePaths: string[] }, order: string[] = []) {
  const showOpenDialog = vi.fn(async () => {
    order.push("dialog");
    return result;
  });
  return { dialog: { showOpenDialog } as DialogLike, showOpenDialog };
}

/** Persistence stub — the "new" branch never touches it. */
const persistenceStub: TabIpcDeps["persistence"] = {
  getRootSession: async () => null,
  listRootSessions: async () => [],
  touchSession: async () => {},
  deleteSession: async () => ({
    deleted: [],
    removedIds: [],
    counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
  }),
  listSessionsOlderThan: async () => [],
  deleteSessions: async () => ({
    deleted: [],
    removedIds: [],
    counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
  }),
  getChildSession: async () => null,
  getSessionById: async () => null,
  loadHistory: async () => [],
};

/**
 * Mirrors the registered TAB_CREATE_CHANNEL handler (registerTabIpc): a request
 * main cannot parse is a fail-closed "cancelled" no-op; a valid one reaches
 * handleCreate. Modeled here because the real registration binds ipcMain.handle.
 */
async function runRegisteredCreate(deps: TabIpcDeps, raw: unknown) {
  const parsed = createTabRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "cancelled" } as const;
  }
  return handleCreate(deps, parsed.data);
}

describe("createTabRequestSchema — new-tab workspace matrix (§2F.4)", () => {
  it("fails closed for unknown ACP profiles and untrusted workspaces", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, dialog, persistence: persistenceStub, validateAcpWorkspace: async () => false };
    expect(await handleCreate(deps, { kind: "new", workspace: "/x", engine: "acp", acpProfileId: "unknown" })).toMatchObject({ ok: false });
    expect(await handleCreate(deps, { kind: "new", workspace: "/x", engine: "acp", acpProfileId: "opencode" })).toMatchObject({ ok: false });
    expect(createTab).not.toHaveBeenCalled();
  });
  it("creates a trusted ACP tab from the fixed profile without forwarding provider picks", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, dialog, persistence: persistenceStub, validateAcpWorkspace: async () => true };
    expect(await handleCreate(deps, { kind: "new", workspace: "/x", engine: "acp", acpProfileId: "opencode" })).toMatchObject({ ok: true });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ workspace: "/x", engine: "acp" }));
    expect(createTab.mock.calls[0]![0]).not.toHaveProperty("connectionId");
  });
  it("accepts { kind: 'new' } (workspace absent — legacy dialog path)", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new" }).success).toBe(true);
  });

  it("accepts { kind: 'new', workspace: '/x' } (preselected path)", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x" }).success).toBe(true);
  });

  it("accepts only reviewed engine identities for a new tab", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engine: "codex" }).success).toBe(true);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engine: "unreviewed" }).success).toBe(false);
  });

  it("rejects an empty-string workspace (min(1))", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "" }).success).toBe(false);
  });

  it("rejects a non-string workspace (type)", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: 123 }).success).toBe(false);
  });

  it("rejects a workspace longer than 4096 chars (max)", () => {
    const tooLong = "/".repeat(4097);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: tooLong }).success).toBe(false);
    // The 4096 boundary itself is accepted.
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/".repeat(4096) }).success).toBe(true);
  });

  it("accepts optional engineModel/enginePreset draft picks (W3 join)", () => {
    expect(
      createTabRequestSchema.safeParse({
        kind: "new",
        workspace: "/x",
        engine: "codex",
        engineModel: "gpt-5.6-mini",
        enginePreset: "workspace",
      }).success,
    ).toBe(true);
    // Both stay optional — a Core (or bare) draft omits them entirely.
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x" }).success).toBe(true);
  });

  it("accepts an optional replacementConnectionId on a resume request (W10-FIX F1)", () => {
    expect(
      createTabRequestSchema.safeParse({ kind: "resume", sessionId: "s", replacementConnectionId: "conn-x" }).success,
    ).toBe(true);
    // Optional — a normal resume omits it.
    expect(createTabRequestSchema.safeParse({ kind: "resume", sessionId: "s" }).success).toBe(true);
    // Bounds enforced (empty / oversized rejected).
    expect(
      createTabRequestSchema.safeParse({ kind: "resume", sessionId: "s", replacementConnectionId: "" }).success,
    ).toBe(false);
    expect(
      createTabRequestSchema.safeParse({ kind: "resume", sessionId: "s", replacementConnectionId: "x".repeat(129) })
        .success,
    ).toBe(false);
  });

  it("accepts an optional codexProfileId draft pick (codex-profiles W3-F); bounds enforced", () => {
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engine: "codex", codexProfileId: "work" })
        .success,
    ).toBe(true);
    // Optional — a Core (or system-default Codex) draft omits it entirely.
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x" }).success).toBe(true);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", codexProfileId: "" }).success).toBe(false);
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", codexProfileId: "x".repeat(129) }).success,
    ).toBe(false);
    // The 128 boundary itself is accepted.
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", codexProfileId: "x".repeat(128) }).success,
    ).toBe(true);
  });

  it("accepts an optional connectionId draft pick (cut-1 stage A); bounds enforced", () => {
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", connectionId: "conn-x" }).success,
    ).toBe(true);
    // Optional — a draft that never touched the picker omits it entirely.
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x" }).success).toBe(true);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", connectionId: "" }).success).toBe(false);
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", connectionId: "x".repeat(129) }).success,
    ).toBe(false);
    // The 128 boundary itself is accepted.
    expect(
      createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", connectionId: "x".repeat(128) }).success,
    ).toBe(true);
  });

  it("rejects an empty-string engineModel/enginePreset (min(1)) and a value over 128 chars (max)", () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engineModel: "" }).success).toBe(false);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", enginePreset: "" }).success).toBe(false);
    const tooLong = "x".repeat(129);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engineModel: tooLong }).success).toBe(false);
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", enginePreset: tooLong }).success).toBe(false);
    // The 128 boundary itself is accepted.
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engineModel: "x".repeat(128) }).success).toBe(true);
  });
});

describe("handleCreate — dialog skip vs legacy dialog (§2F.4 / §6#6)", () => {
  it("passes an explicit Codex engine through main only after its own readiness gate", async () => {
    const { manager, canSpawn, createTab } = makeManager();
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: [] });

    await expect(handleCreate({ manager, persistence: persistenceStub, dialog }, {
      kind: "new", workspace: "/x", engine: "codex",
    })).resolves.toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });

    // Codex-profiles S3-1: the gate is now keyed on the picked profile id; a
    // request with no pick threads `undefined` (the active profile answers).
    expect(canSpawn).toHaveBeenCalledWith("codex", undefined);
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ engine: "codex", workspace: "/x", resume: false }));
    expect(showOpenDialog).not.toHaveBeenCalled();
  });
  it("forwards engineModel/enginePreset verbatim to manager.createTab (W3 join); absent when the request never carried them", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    await handleCreate(deps, {
      kind: "new",
      workspace: "/x",
      engine: "codex",
      engineModel: "gpt-5.6-mini",
      enginePreset: "workspace",
    });
    expect(createTab).toHaveBeenLastCalledWith(
      expect.objectContaining({ engineModel: "gpt-5.6-mini", enginePreset: "workspace" }),
    );

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });
    const lastCallParams = createTab.mock.calls[createTab.mock.calls.length - 1]![0] as Record<string, unknown>;
    expect(lastCallParams).not.toHaveProperty("engineModel");
    expect(lastCallParams).not.toHaveProperty("enginePreset");
  });

  it("preselected workspace ⇒ dialog NOT called, createTab gets it verbatim", async () => {
    const { manager, createTab, deliverTabPort } = makeManager();
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/should/not/be/used"] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x" });

    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "/x", resume: false }),
    );
    expect(deliverTabPort).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
  });

  it("no workspace ⇒ dialog IS called (legacy path)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/picked/dir"] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new" });

    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    expect(showOpenDialog).toHaveBeenCalledWith({ properties: ["openDirectory"], defaultPath: homedir() });
    expect(createTab).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "/picked/dir", resume: false }),
    );
    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/picked/dir" });
  });

  it("dialog cancel ⇒ { ok: false, reason: 'cancelled' }, no spawn", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: true, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new" });

    expect(res).toEqual({ ok: false, reason: "cancelled" });
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe("handleCreate — persisted engine identity", () => {
  it("can throw while delivering the port after creating a resumed host", async () => {
    const {manager, createTab, deliverTabPort} = makeManager();
    deliverTabPort.mockImplementation(() => {throw new Error("synthetic delivery failure");});
    const {dialog} = makeDialog({canceled:false,filePaths:[]});
    const persistence: TabIpcDeps["persistence"] = {...persistenceStub, getRootSession:async()=>({id:"resume",workspace:"/fixture",model:"m",mode:"build",engineId:"codex",createdAt:1,updatedAt:1})};
    await expect(handleCreate({manager,persistence,dialog},{kind:"resume",sessionId:"resume"})).rejects.toThrow("synthetic delivery failure");
    expect(createTab).toHaveBeenCalledOnce();
    expect(deliverTabPort).toHaveBeenCalledOnce();
  });

  it("blocks resume when the authoritative worktree validator rejects registration or branch identity", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const workspace = process.cwd();
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => ({
        id: "worktree-session",
        workspace,
        projectRoot: workspace,
        worktree: {
          id: "task-5",
          path: workspace,
          branch: "anycode-wt/task-5",
          baseRef: "main",
          ownedByAnyCode: true,
        },
        model: "m",
        mode: "build",
        createdAt: 1,
        updatedAt: 1,
      }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const validateWorktreeResume = vi.fn(async () => false);

    await expect(handleCreate(
      { manager, persistence, dialog, validateWorktreeResume },
      { kind: "resume", sessionId: "worktree-session" },
    )).resolves.toEqual({ ok: false, reason: "worktree_unavailable", worktreePath: workspace });
    expect(validateWorktreeResume).toHaveBeenCalledOnce();
    expect(createTab).not.toHaveBeenCalled();
  });

  it("selects the resumed engine from SessionMeta, never from renderer input", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => ({
        id: "codex-session",
        workspace: "/project",
        model: "effective",
        mode: "build",
        createdAt: 1,
        updatedAt: 1,
        engineId: "codex",
      }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };

    await expect(handleCreate({ manager, persistence, dialog }, { kind: "resume", sessionId: "codex-session" })).resolves.toEqual({
      ok: true,
      tabId: "tab-1",
      workspace: "/project",
    });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ resume: true, engine: "codex" }));
  });

  it("fails closed for an unknown persisted engine", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => ({
        id: "unknown-session",
        workspace: "/project",
        model: "m",
        mode: "build",
        createdAt: 1,
        updatedAt: 1,
        engineId: "unreviewed-engine",
      }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };

    await expect(handleCreate({ manager, persistence, dialog }, { kind: "resume", sessionId: "unknown-session" })).resolves.toEqual({
      ok: false,
      reason: "not_ready",
    });
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe("handleCreate — imported-session model override (codex-profiles S4-1 arm 2, W4-F1)", () => {
  function importMeta(id = "s-import") {
    return { id, workspace: "/project", model: "m", mode: "build" as const, createdAt: 1, updatedAt: 1 };
  }
  const importPersistence = (id = "s-import"): TabIpcDeps["persistence"] => ({
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
    getRootSession: async () => importMeta(id),
    listRootSessions: async () => [],
    touchSession: async () => {},
  });

  /** Shared peek-then-confirm fake over one map: peek reads, consume burns once (mirrors registerCodexRolloutIpc). */
  function makeImportModelPlane(seed: Array<[string, string]>) {
    const pending = new Map<string, string>(seed);
    const peekPendingImportModel = vi.fn((sessionId: string) => pending.get(sessionId));
    const consumePendingImportModel = vi.fn((sessionId: string) => {
      const model = pending.get(sessionId);
      if (model !== undefined) pending.delete(sessionId);
      return model;
    });
    return { pending, peekPendingImportModel, consumePendingImportModel };
  }

  it("the FIRST resume of an imported session forwards the picked model as modelOverride; consume-once drops it on a repeat resume", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const { peekPendingImportModel, consumePendingImportModel } = makeImportModelPlane([["s-import", "pick-x"]]);
    const deps: TabIpcDeps = { manager, persistence: importPersistence(), dialog, peekPendingImportModel, consumePendingImportModel };

    await handleCreate(deps, { kind: "resume", sessionId: "s-import" });
    expect(createTab).toHaveBeenLastCalledWith(expect.objectContaining({ resume: true, modelOverride: "pick-x" }));

    // Second resume of the SAME session: the pick was consumed on the first
    // successful open ⇒ no override.
    await handleCreate(deps, { kind: "resume", sessionId: "s-import" });
    const lastParams = createTab.mock.calls[createTab.mock.calls.length - 1]![0] as Record<string, unknown>;
    expect("modelOverride" in lastParams).toBe(false);
    // consume fires once per SUCCESSFUL resume (both createTabs succeeded here).
    expect(consumePendingImportModel).toHaveBeenCalledTimes(2);
  });

  it("a createTab refusal (max_tabs) does NOT spend the pick: a later successful resume still boots on it (L4·1 peek-then-confirm)", async () => {
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const { pending, peekPendingImportModel, consumePendingImportModel } = makeImportModelPlane([["s-import", "pick-x"]]);

    // First resume: the tab table is full ⇒ createTab refuses `max_tabs`.
    const { manager: fullManager } = makeManager({ createFails: true });
    const failDeps: TabIpcDeps = { manager: fullManager, persistence: importPersistence(), dialog, peekPendingImportModel, consumePendingImportModel };
    const first = await handleCreate(failDeps, { kind: "resume", sessionId: "s-import" });
    expect(first).toEqual({ ok: false, reason: "max_tabs" });
    // The refusal never burned the pick — it is still pending for a retry.
    expect(consumePendingImportModel).not.toHaveBeenCalled();
    expect(pending.get("s-import")).toBe("pick-x");

    // A later resume (a tab was closed) succeeds and STILL carries the pick.
    const { manager: okManager, createTab: okCreate } = makeManager();
    const okDeps: TabIpcDeps = { manager: okManager, persistence: importPersistence(), dialog, peekPendingImportModel, consumePendingImportModel };
    await handleCreate(okDeps, { kind: "resume", sessionId: "s-import" });
    expect(okCreate).toHaveBeenLastCalledWith(expect.objectContaining({ resume: true, modelOverride: "pick-x" }));
    expect(consumePendingImportModel).toHaveBeenCalledTimes(1);
  });

  it("a resume with no pending import model omits modelOverride entirely (byte-as-today)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const consumePendingImportModel = vi.fn(() => undefined);
    await handleCreate(
      { manager, persistence: importPersistence(), dialog, consumePendingImportModel },
      { kind: "resume", sessionId: "s-import" },
    );
    const params = createTab.mock.calls[createTab.mock.calls.length - 1]![0] as Record<string, unknown>;
    expect("modelOverride" in params).toBe(false);
  });

  it("a NEW request never consults the import model plane", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const consumePendingImportModel = vi.fn(() => "pick-x");
    await handleCreate(
      { manager, persistence: persistenceStub, dialog, consumePendingImportModel },
      { kind: "new", workspace: "/x" },
    );
    expect(consumePendingImportModel).not.toHaveBeenCalled();
    const params = createTab.mock.calls[createTab.mock.calls.length - 1]![0] as Record<string, unknown>;
    expect("modelOverride" in params).toBe(false);
  });

  it("a missing-folder resume forks nothing, so the pick survives for the retry (GitHub #6)", async () => {
    // GitHub #6: a resume whose workspace folder is gone keeps its tab (so the
    // surface can show the error) and never forks. The pick must NOT be spent —
    // it belongs to the fork that has not happened yet.
    const { TabHostManager } = await import("./tabs.js");
    let missing = true;
    const forked: string[] = [];
    const manager = new TabHostManager({
      fork: ((entry: string) => {
        forked.push(entry);
        const child = Object.assign(new EventEmitter(), {
          pid: 4242,
          postMessage: () => {},
          kill: () => true,
        });
        return child;
      }) as unknown as import("./tabs.js").HostForkFn,
      hostEntry: "/fake/host.js",
      createChannel: () => ({ port1: {}, port2: {} }) as unknown as import("./tabs.js").TabChannel,
      getWindow: () => null,
      env: () => ({}),
      engineReady: () => true,
      workspaceMissing: () => missing,
    });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const { pending, peekPendingImportModel, consumePendingImportModel } = makeImportModelPlane([["s-import", "pick-x"]]);
    const deps: TabIpcDeps = { manager, persistence: importPersistence(), dialog, peekPendingImportModel, consumePendingImportModel };

    const first = await handleCreate(deps, { kind: "resume", sessionId: "s-import" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(forked).toHaveLength(0);
    // The regression: a successful-looking resume burned the pick even though no
    // host ever started, so restoring the folder and retrying lost the model.
    expect(consumePendingImportModel).not.toHaveBeenCalled();
    expect(pending.get("s-import")).toBe("pick-x");

    // The user closes the error tab and restores the folder, then retries.
    await manager.closeTab(first.tabId);
    missing = false;
    const retry = await handleCreate(deps, { kind: "resume", sessionId: "s-import" });
    expect(retry.ok).toBe(true);
    expect(forked).toHaveLength(1);
    expect(consumePendingImportModel).toHaveBeenCalledTimes(1);
    expect(pending.has("s-import")).toBe(false);
  });
});

describe("handleCreate — connection pinning + resume matrix (W10)", () => {
  function resumeMeta(over: Record<string, unknown> = {}) {
    return {
      id: "s-resume",
      workspace: "/project",
      model: "m",
      mode: "build" as const,
      createdAt: 1,
      updatedAt: 1,
      ...over,
    };
  }

  it("pins a NEW core tab to the active connection", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      activeConnectionId: () => "conn-active",
    };
    await handleCreate(deps, { kind: "new", workspace: "/x" });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-active", resume: false }));
  });

  it("does NOT pin a new codex tab to a core connection", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      activeConnectionId: () => "conn-active",
    };
    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ engine: "codex" }));
    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("connectionId" in call).toBe(false);
  });

  it("resume (alive): re-pins the tab to the session's stored connection", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveResumePin = vi.fn(async () => ({ ok: true as const, connectionId: "conn-x" }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-x" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });
    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/project" });
    expect(resolveResumePin).toHaveBeenCalledOnce();
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ resume: true, connectionId: "conn-x" }));
  });

  it("resume (deleted): refuses connection_missing and never spawns", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveResumePin = vi.fn(async () => ({ ok: false as const, connectionId: "conn-gone" }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-gone" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });
    expect(res).toEqual({ ok: false, reason: "connection_missing", connectionId: "conn-gone" });
    expect(createTab).not.toHaveBeenCalled();
  });

  it("resume (legacy, no connectionId): falls back to the current default with no pin", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveResumePin = vi.fn(async () => ({ ok: true as const }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta(), // no connectionId
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });
    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/project" });
    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("connectionId" in call).toBe(false);
  });

  it("resume (alive): releases the pin reservation after createTab succeeds (W10-FIX F3)", async () => {
    const { manager } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const release = vi.fn();
    const resolveResumePin = vi.fn(async () => ({ ok: true as const, connectionId: "conn-x", release }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-x" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });
    expect(res.ok).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it("resume: releases the pin reservation even when createTab FAILS (W10-FIX F3 finally)", async () => {
    const { manager } = makeManager({ createFails: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const release = vi.fn();
    const resolveResumePin = vi.fn(async () => ({ ok: true as const, connectionId: "conn-x", release }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-x" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });
    expect(res.ok).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["committed", "failed", "missing workspace"] as const)("resume: a replacement Core connection with %s", async (outcome) => {
    const committed = outcome === "committed";
    const { manager, createTab } = makeManager();
    if (outcome === "missing workspace") {
      createTab.mockReturnValueOnce({ ok: true, tab: { tabId: "tab-1", workspace: "/project", missingWorkspace: true } as TabHost });
    }
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const touchSession = vi.fn(async () => {});
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-dead" }),
      listRootSessions: async () => [],
      touchSession,
    };
    // The stored pin is dead; the replacement resolves.
    const resolveResumePin = vi.fn(async (m: { connectionId?: string }) =>
      m.connectionId === "conn-new"
        ? { ok: true as const, connectionId: "conn-new", release: () => {} }
        : { ok: false as const, connectionId: m.connectionId ?? "" },
    );
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    let finish!: (result: boolean) => void;
    vi.mocked(manager.completeCoreRebind).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const result = handleCreate(deps, {
      kind: "resume",
      sessionId: "s-resume",
      replacementConnectionId: "conn-new",
    });
    await vi.waitFor(() => expect(manager.completeCoreRebind).toHaveBeenCalled(), { timeout: 1000 });
    expect(manager.publishPreparedTab).not.toHaveBeenCalled();
    expect(manager.deliverTabPort).not.toHaveBeenCalled();
    finish(committed);
    expect(await result).toEqual(committed
      ? { ok: true, tabId: "tab-1", workspace: "/project" }
      : outcome === "missing workspace"
        ? { ok: false, reason: "folder_not_found", workspace: "/project" }
        : { ok: false, reason: "not_ready" });
    expect(committed ? manager.publishPreparedTab : manager.abortPreparedTab).toHaveBeenCalledWith("tab-1");
    expect(touchSession).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ resume: true, connectionId: "conn-new", resumeForkModel: "rebind", deferPublication: true }));
  });

  it("resume: a LIVE stored pin IGNORES a supplied replacement — never retarget a healthy pin (W10-FIX F1)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const touchSession = vi.fn(async () => {});
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-alive" }),
      listRootSessions: async () => [],
      touchSession,
    };
    const resolveResumePin = vi.fn(async (m: { connectionId?: string }) =>
      m.connectionId === "conn-alive"
        ? { ok: true as const, connectionId: "conn-alive", release: () => {} }
        : { ok: false as const, connectionId: m.connectionId ?? "" },
    );
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, {
      kind: "resume",
      sessionId: "s-resume",
      replacementConnectionId: "conn-new",
    });
    expect(res.ok).toBe(true);
    expect(touchSession).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-alive" }));
  });

  it("resume: a DEAD pin + a replacement that is ALSO gone refuses connection_missing and writes nothing (W10-FIX F1)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const touchSession = vi.fn(async () => {});
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-dead" }),
      listRootSessions: async () => [],
      touchSession,
    };
    // Neither the stored pin nor the replacement resolves.
    const resolveResumePin = vi.fn(async (m: { connectionId?: string }) => ({
      ok: false as const,
      connectionId: m.connectionId ?? "",
    }));
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };
    const res = await handleCreate(deps, {
      kind: "resume",
      sessionId: "s-resume",
      replacementConnectionId: "conn-also-gone",
    });
    expect(res).toEqual({ ok: false, reason: "connection_missing", connectionId: "conn-also-gone" });
    expect(touchSession).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });

  it("resume: a DEAD pin + a valid replacement whose preparation rejects releases the replacement reservation — no leak (M5)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const primeMcpSecrets = vi.fn(async () => { throw new Error("secret preparation failed"); });
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ connectionId: "conn-dead" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const release = vi.fn();
    const resolveResumePin = vi.fn(async (m: { connectionId?: string }) =>
      m.connectionId === "conn-new"
        ? { ok: true as const, connectionId: "conn-new", release }
        : { ok: false as const, connectionId: m.connectionId ?? "" },
    );
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin, primeMcpSecrets };

    await expect(
      handleCreate(deps, { kind: "resume", sessionId: "s-resume", replacementConnectionId: "conn-new" }),
    ).rejects.toThrow("secret preparation failed");

    // The replacement's reservation must be released even though preparation
    // rejected before createTab ever ran — otherwise it stays connectionInUse
    // forever (until an app restart).
    expect(release).toHaveBeenCalledOnce();
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe("handleCreate — New Session picker connectionId pin (cut-1 stage A)", () => {
  it("a known connectionId reaches manager.createTab verbatim, and activeConnectionId is never consulted", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn((id: string) => id === "conn-picked");
    const activeConnectionId = vi.fn(() => "conn-active");
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, connectionExists, activeConnectionId };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-picked" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-picked" }));
    expect(connectionExists).toHaveBeenCalledWith("conn-picked");
    // The picked connection wins outright — main never even reads the active
    // connection when an explicit pick is present.
    expect(activeConnectionId).not.toHaveBeenCalled();
  });

  it("an unknown connectionId refuses not_ready and never spawns or opens the folder dialog", async () => {
    const { manager, createTab } = makeManager();
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => false);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, connectionExists };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-deleted" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(connectionExists).toHaveBeenCalledWith("conn-deleted");
    expect(createTab).not.toHaveBeenCalled();
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it("no connectionExists dep wired (legacy wiring) + an explicit pick still refuses fail-closed, never trusts the id", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-x" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(createTab).not.toHaveBeenCalled();
  });

  it("no connectionId in the request ⇒ falls back to activeConnectionId, unchanged", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => true);
    const activeConnectionId = vi.fn(() => "conn-active");
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, connectionExists, activeConnectionId };

    await handleCreate(deps, { kind: "new", workspace: "/x" });

    expect(connectionExists).not.toHaveBeenCalled();
    expect(activeConnectionId).toHaveBeenCalledOnce();
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-active" }));
  });

  it("engine: 'codex' with a connectionId in the request ⇒ the field is never read, no refusal, no connectionId on createTab", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => false); // would refuse if consulted
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, connectionExists };

    const res = await handleCreate(deps, {
      kind: "new",
      workspace: "/x",
      engine: "codex",
      connectionId: "conn-x",
    });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
    expect(connectionExists).not.toHaveBeenCalled();
    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("connectionId" in call).toBe(false);
  });

  it("an explicit valid connectionId primes the fork env via ensureConnectionEnv BEFORE createTab (cut-1 review fix P1)", async () => {
    const order: string[] = [];
    const { manager, createTab } = makeManager({}, order);
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => true);
    const ensureConnectionEnv = vi.fn(async (id: string) => {
      order.push(`ensureConnectionEnv:${id}`);
    });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      connectionExists,
      ensureConnectionEnv,
    };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-picked" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
    expect(ensureConnectionEnv).toHaveBeenCalledWith("conn-picked");
    expect(order.indexOf("ensureConnectionEnv:conn-picked")).toBeLessThan(order.indexOf("createTab"));
  });

  it("ensureConnectionEnv throwing refuses not_ready and never reaches createTab", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => true);
    const ensureConnectionEnv = vi.fn(async () => {
      throw new Error("vault read failed");
    });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      connectionExists,
      ensureConnectionEnv,
    };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-picked" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(createTab).not.toHaveBeenCalled();
  });

  it("no ensureConnectionEnv dep wired (legacy wiring) ⇒ a known connectionId still reaches createTab, unchanged", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const connectionExists = vi.fn(() => true);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, connectionExists };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", connectionId: "conn-picked" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-picked" }));
  });
});

describe("handleCreate — Codex profile resolution (codex-profiles W3-F)", () => {
  function resumeMeta(over: Record<string, unknown> = {}) {
    return {
      id: "s-resume",
      workspace: "/project",
      model: "m",
      mode: "build" as const,
      createdAt: 1,
      updatedAt: 1,
      engineId: "codex",
      ...over,
    };
  }

  it("new: no codexProfileId ⇒ the default account is resolved and reaches createTab", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    // `undefined` is the DEFAULT account: main resolves `settings.codex.activeProfileId`.
    const resolveCodexProfile = vi.fn(async (profileId: string | undefined) => ({ ok: true as const, ...(profileId === undefined ? { codexProfile: { id: "account-b" } } : {}) }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });

    expect(resolveCodexProfile).toHaveBeenCalledWith(undefined);
    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.codexProfile).toEqual({ id: "account-b" });
  });

  it("new: no codexProfileId and a DEFAULT of `system` ⇒ no codexProfile key, the ambient spawn unchanged", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: true as const }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });

    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("codexProfile" in call).toBe(false);
  });

  it("new: a CORE tab with no codexProfileId never consults the Codex registry", async () => {
    const { manager } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: true as const }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "core" });

    expect(resolveCodexProfile).not.toHaveBeenCalled();
  });

  it("new: a codexProfileId with NO resolver wired refuses fail-closed (not_ready), never spawns", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, {
      kind: "new",
      workspace: "/x",
      engine: "codex",
      codexProfileId: "work",
    });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(createTab).not.toHaveBeenCalled();
  });

  it("new: the resolver refusing (deleted/invalid profile) refuses fail-closed (not_ready), never spawns", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: false as const }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    const res = await handleCreate(deps, {
      kind: "new",
      workspace: "/x",
      engine: "codex",
      codexProfileId: "deleted-profile",
    });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(resolveCodexProfile).toHaveBeenCalledWith("deleted-profile");
    expect(createTab).not.toHaveBeenCalled();
  });

  it("new: a resolved profile rides verbatim into manager.createTab's codexProfile param", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({
      ok: true as const,
      codexProfile: { id: "work", authLink: "/home/user/.codex/auth.json" },
    }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex", codexProfileId: "work" });

    expect(createTab).toHaveBeenCalledWith(
      expect.objectContaining({ codexProfile: { id: "work", authLink: "/home/user/.codex/auth.json" } }),
    );
  });

  it("new: the resolver's `system`-pseudo-profile result (ok:true, no codexProfile) omits the key entirely", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: true as const }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex", codexProfileId: "system" });

    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("codexProfile" in call).toBe(false);
  });

  it("resume: no persisted codexProfileId (legacy/system session) ⇒ resolveCodexProfile is never called", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: true as const }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta(),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(resolveCodexProfile).not.toHaveBeenCalled();
    const call = createTab.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("codexProfile" in call).toBe(false);
  });

  it("resume: a persisted codexProfileId with NO resolver wired refuses fail-closed (not_ready)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ codexProfileId: "work" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(createTab).not.toHaveBeenCalled();
  });

  it("resume: a persisted codexProfileId whose profile has since vanished refuses fail-closed — NEVER silently resumes on system", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async () => ({ ok: false as const }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ codexProfileId: "deleted-profile" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveCodexProfile };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(resolveCodexProfile).toHaveBeenCalledWith("deleted-profile");
    expect(createTab).not.toHaveBeenCalled();
  });

  it("resume: re-resolves the SAME profile the session was created under, rides it into createTab (cross-restart chain)", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ codexProfileId: "work" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveCodexProfile };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/project" });
    expect(resolveCodexProfile).toHaveBeenCalledWith("work");
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ codexProfile: { id: "work" } }));
  });
});

describe("handleCreate — readiness gate keys on the PICKED Codex profile (S3-1)", () => {
  function resumeMeta(over: Record<string, unknown> = {}) {
    return {
      id: "s-resume",
      workspace: "/project",
      model: "m",
      mode: "build" as const,
      createdAt: 1,
      updatedAt: 1,
      engineId: "codex",
      ...over,
    };
  }

  it("new: the gate is asked about the PICKED profile id before the folder dialog", async () => {
    const order: string[] = [];
    const { manager, canSpawn } = makeManager({}, order);
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const resolveCodexProfile = vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "new", engine: "codex", codexProfileId: "ready-x" });

    // Fix present: :169 threads req.codexProfileId. On the rollback canSpawn saw
    // only ("codex") ⇒ this tuple assertion is RED.
    expect(canSpawn).toHaveBeenCalledWith("codex", "ready-x");
    // The gate answers BEFORE the user is ever asked to pick a folder.
    expect(order.indexOf("canSpawn")).toBeLessThan(order.indexOf("dialog"));
  });

  it("resume: the gate is asked about the profile the session was CREATED under (meta.codexProfileId)", async () => {
    const { manager, canSpawn } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const resolveCodexProfile = vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } }));
    const persistence: TabIpcDeps["persistence"] = {
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
      getRootSession: async () => resumeMeta({ codexProfileId: "work" }),
      listRootSessions: async () => [],
      touchSession: async () => {},
    };
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveCodexProfile };

    await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(canSpawn).toHaveBeenCalledWith("codex", "work");
  });

  it("negative holds at :169: a PICK the gate reports NOT ready refuses not_ready before resolving the profile", async () => {
    const canSpawn = vi.fn((_engine: string, codexProfileId?: string) => codexProfileId === "ready-x");
    const createTab = vi.fn();
    const manager = {
      canSpawn,
      atCapacity: vi.fn(() => false),
      createTab,
      createTabAwaitingInitialSpawn: createTab,
      deliverTabPort: vi.fn(),
      sessionOpenInTab: vi.fn(() => undefined),
    } as unknown as TabHostManager;
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const resolveCodexProfile = vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } }));
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, resolveCodexProfile };

    const res = await handleCreate(deps, {
      kind: "new",
      workspace: "/x",
      engine: "codex",
      codexProfileId: "not-ready-y",
    });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(canSpawn).toHaveBeenCalledWith("codex", "not-ready-y");
    // Short-circuits at the gate — never resolves the profile nor creates a tab.
    expect(resolveCodexProfile).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe("handleCreate — guard order canSpawn -> atCapacity -> dialog/skip (R7)", () => {
  it("!canSpawn short-circuits before atCapacity and dialog", async () => {
    const order: string[] = [];
    const { manager, atCapacity } = makeManager({ canSpawn: false }, order);
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(order).toEqual(["canSpawn"]);
    expect(atCapacity).not.toHaveBeenCalled();
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it("atCapacity blocks before the dialog/skip", async () => {
    const order: string[] = [];
    const { manager, createTab } = makeManager({ atCapacity: true }, order);
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new" });

    expect(res).toEqual({ ok: false, reason: "max_tabs" });
    expect(order).toEqual(["canSpawn", "atCapacity"]);
    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });

  it("preselected success order = canSpawn, atCapacity, createTab, deliverTabPort (no dialog)", async () => {
    const order: string[] = [];
    const { manager } = makeManager({}, order);
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    await handleCreate(deps, { kind: "new", workspace: "/x" });

    expect(order).toEqual(["canSpawn", "atCapacity", "createTab", "deliverTabPort"]);
  });

  it("legacy success order interleaves the dialog between atCapacity and createTab", async () => {
    const order: string[] = [];
    const { manager } = makeManager({}, order);
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    await handleCreate(deps, { kind: "new" });

    expect(order).toEqual(["canSpawn", "atCapacity", "dialog", "createTab", "deliverTabPort"]);
  });
});

describe("handleWorkspacePick (slice P7.12 §4.4)", () => {
  it("returns the picked path", async () => {
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/picked/dir"] });
    const deps: TabIpcDeps = { manager: makeManager().manager, persistence: persistenceStub, dialog };

    const res = await handleWorkspacePick(deps);

    expect(showOpenDialog).toHaveBeenCalledWith({ properties: ["openDirectory"], defaultPath: homedir() });
    expect(res).toEqual({ workspace: "/picked/dir" });
  });

  it("returns the same canonical project identity used for the new tab", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anycode-pick-"));
    try {
      const link = join(dir, "project-link");
      symlinkSync(dir, link, "dir");
      const { dialog } = makeDialog({ canceled: false, filePaths: [link] });
      const deps: TabIpcDeps = { manager: makeManager().manager, persistence: persistenceStub, dialog };
      expect(await handleWorkspacePick(deps)).toEqual({ workspace: realpathSync(dir) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("cancel returns { workspace: null }", async () => {
    const { dialog } = makeDialog({ canceled: true, filePaths: [] });
    const deps: TabIpcDeps = { manager: makeManager().manager, persistence: persistenceStub, dialog };

    const res = await handleWorkspacePick(deps);

    expect(res).toEqual({ workspace: null });
  });
});

describe("registered handler — fail-closed on invalid workspace (§6#6)", () => {
  it("{ kind: 'new', workspace: 123 } ⇒ safeParse fail ⇒ cancelled no-op (no dialog, no spawn)", async () => {
    const { manager, canSpawn, createTab } = makeManager();
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await runRegisteredCreate(deps, { kind: "new", workspace: 123 } as unknown as CreateTabRequest);

    expect(res).toEqual({ ok: false, reason: "cancelled" });
    expect(canSpawn).not.toHaveBeenCalled();
    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });
});


describe("handleCreate — unknown-readiness hydration", () => {
  /**
   * A manager whose gate answer starts false and flips only if the rig says the
   * hydrated verdict is ready, paired with the deps-level engineReadyKnown /
   * hydrateEngineReady closures mirroring main/index.ts's codex wiring: UNKNOWN
   * before the first doctor snapshot, KNOWN after it (ready or not).
   */
  function makeHydrationRig(opts: { readyAfterHydrate: boolean; hydrateThrows?: boolean }) {
    let verdictKnown = false;
    let ready = false;
    const canSpawn = vi.fn(() => ready);
    const createTab = vi.fn((params: { workspace: string; sessionId: string; resume: boolean }) => ({
      ok: true,
      tab: { tabId: "tab-1", workspace: params.workspace },
    }));
    const manager = {
      canSpawn,
      atCapacity: vi.fn(() => false),
      createTab,
      createTabAwaitingInitialSpawn: async (params: { workspace: string; sessionId: string; resume: boolean }) => createTab(params),
      deliverTabPort: vi.fn(),
      sessionOpenInTab: vi.fn(() => undefined),
    } as unknown as TabHostManager;
    const engineReadyKnown = vi.fn(() => verdictKnown);
    const hydrateEngineReady = vi.fn(async () => {
      if (opts.hydrateThrows === true) {
        throw new Error("doctor failed");
      }
      verdictKnown = true;
      ready = opts.readyAfterHydrate;
    });
    return { manager, canSpawn, createTab, engineReadyKnown, hydrateEngineReady };
  }

  const codexMeta = (codexProfileId?: string) => ({
    id: "s-codex",
    workspace: "/project",
    model: "m",
    mode: "build" as const,
    createdAt: 1,
    updatedAt: 1,
    engineId: "codex",
    ...(codexProfileId !== undefined ? { codexProfileId } : {}),
  });
  const metaPersistence = (meta: ReturnType<typeof codexMeta>): TabIpcDeps["persistence"] => ({
      getChildSession: async () => null,
      getSessionById: async () => null,
      // stubs — the Pick grew three methods; these tests never call them.
      deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      listSessionsOlderThan: async () => [],
      deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
      loadHistory: async () => [],
    getRootSession: async () => meta,
    listRootSessions: async () => [],
    touchSession: async () => {},
  });

  it("opens a Claude history-only failure even when Claude is unavailable", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: false });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager: rig.manager, persistence: metaPersistence({ ...codexMeta(), engineId: "claude" }), dialog, engineReadyKnown: rig.engineReadyKnown, hydrateEngineReady: rig.hydrateEngineReady };
    expect(await handleCreate(deps, { kind: "resume", sessionId: "s-codex" })).toEqual({ ok: true, tabId: "tab-1", workspace: "/project" });
    expect(rig.createTab).toHaveBeenCalledWith(expect.objectContaining({ engine: "claude", historyOnly: true }));
    expect(rig.hydrateEngineReady).not.toHaveBeenCalled();
  });

  it("resume: an UNKNOWN verdict hydrates first — a ready profile opens instead of a false not_ready", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = {
      manager: rig.manager,
      persistence: metaPersistence(codexMeta("work")),
      dialog,
      resolveCodexProfile: vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } })),
      engineReadyKnown: rig.engineReadyKnown,
      hydrateEngineReady: rig.hydrateEngineReady,
    };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-codex" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/project" });
    // Hydration answered about the profile the session was CREATED under...
    expect(rig.hydrateEngineReady).toHaveBeenCalledWith("codex", "work");
    // ...and the re-read gate then let createTab through with that profile.
    expect(rig.createTab).toHaveBeenCalledWith(
      expect.objectContaining({ resume: true, engine: "codex", codexProfile: { id: "work" } }),
    );
  });

  it("resume: hydration landing a KNOWN not-ready still refuses (genuinely signed out)", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: false });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = {
      manager: rig.manager,
      persistence: metaPersistence(codexMeta("work")),
      dialog,
      resolveCodexProfile: vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } })),
      engineReadyKnown: rig.engineReadyKnown,
      hydrateEngineReady: rig.hydrateEngineReady,
    };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-codex" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(rig.hydrateEngineReady).toHaveBeenCalledOnce();
    expect(rig.createTab).not.toHaveBeenCalled();
  });

  it("a KNOWN not-ready refuses WITHOUT hydrating — no doctor run per click", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: true });
    rig.engineReadyKnown.mockReturnValue(true); // a verdict already landed this run
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = {
      manager: rig.manager,
      persistence: metaPersistence(codexMeta("work")),
      dialog,
      resolveCodexProfile: vi.fn(async (id: string) => ({ ok: true as const, codexProfile: { id } })),
      engineReadyKnown: rig.engineReadyKnown,
      hydrateEngineReady: rig.hydrateEngineReady,
    };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-codex" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(rig.hydrateEngineReady).not.toHaveBeenCalled();
    expect(rig.createTab).not.toHaveBeenCalled();
  });

  it("new: a codex draft opened before the boot recheck landed hydrates, then creates", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: true });
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager: rig.manager,
      persistence: persistenceStub,
      dialog,
      engineReadyKnown: rig.engineReadyKnown,
      hydrateEngineReady: rig.hydrateEngineReady,
    };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });

    expect(res).toEqual({ ok: true, tabId: "tab-1", workspace: "/x" });
    // No draft pick ⇒ hydration answers about the ACTIVE profile.
    expect(rig.hydrateEngineReady).toHaveBeenCalledWith("codex", undefined);
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it("a rejecting hydration leaves the gate fail-closed (not_ready, no spawn, no throw)", async () => {
    const rig = makeHydrationRig({ readyAfterHydrate: false, hydrateThrows: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager: rig.manager,
      persistence: persistenceStub,
      dialog,
      engineReadyKnown: rig.engineReadyKnown,
      hydrateEngineReady: rig.hydrateEngineReady,
    };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x", engine: "codex" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(rig.createTab).not.toHaveBeenCalled();
  });

  it("legacy wiring (no tri-state deps) keeps the single-sync-check refuse", async () => {
    const order: string[] = [];
    const { manager, canSpawn } = makeManager({ canSpawn: false }, order);
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] }, order);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await handleCreate(deps, { kind: "new", workspace: "/x" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(order).toEqual(["canSpawn"]);
    expect(canSpawn).toHaveBeenCalledOnce();
    expect(showOpenDialog).not.toHaveBeenCalled();
  });
});

describe("toSummary — engine projection to the picker", () => {
  const managerNoBinding = { sessionOpenInTab: vi.fn(() => undefined) } as unknown as TabHostManager;
  const baseMeta: SessionMeta = {
    id: "s1",
    workspace: "/project",
    model: "m",
    mode: "build",
    createdAt: 1,
    updatedAt: 2,
  };

  it("carries a codex session's engineId so the Sidebar can pick the engine-correct not_ready copy", () => {
    const summary = toSummary({ ...baseMeta, engineId: "codex" }, managerNoBinding);
    expect(summary.engineId).toBe("codex");
  });

  it("omits engineId for a legacy/core session (absent stays absent — historical copy)", () => {
    const summary = toSummary(baseMeta, managerNoBinding);
    expect("engineId" in summary).toBe(false);
  });
});

describe('e2e-negative: engine:"claude" is refused by spawnableWhenKnown, NOT by the schema (SLICE-CC A1, cut §1.2 DoD-3)', () => {
  it('the schema ACCEPTS engine: "claude" (widened by the cut\'s two-point tab-ipc.ts edit)', () => {
    expect(createTabRequestSchema.safeParse({ kind: "new", workspace: "/x", engine: "claude" }).success).toBe(true);
  });

  it("a full registered create request is refused not_ready at canSpawn — a schema-layer refusal would instead surface as the fail-closed \"cancelled\" no-op runRegisteredCreate uses for an UNPARSEABLE request, which this is not", async () => {
    const { manager, canSpawn, createTab } = makeManager({ canSpawn: false });
    const { dialog } = makeDialog({ canceled: true, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const res = await runRegisteredCreate(deps, { kind: "new", workspace: "/x", engine: "claude" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(canSpawn).toHaveBeenCalledWith("claude", undefined);
    expect(createTab).not.toHaveBeenCalled();
  });

  // SLICE-CC C5 (cut §1.4): CC-A's unconditional refusal is GONE — `bootClaude`
  // now exists in host/index.ts's boot() switch, so a claude spawn can no longer
  // land on the core boot path. What remains is the ordinary readiness gate, and
  // this replaces CC-A's assertion that the hard block was present.
  it("mirrors main/tabs.ts's REAL canSpawn: an UNREADY claude doctor still refuses not_ready, through the actual TabHostManager", async () => {
    const { TabHostManager } = await import("./tabs.js");
    const realManager = new TabHostManager({
      fork: (() => {
        throw new Error("must never fork for a refused claude request");
      }) as unknown as import("./tabs.js").HostForkFn,
      hostEntry: "/fake/host.js",
      createChannel: () => ({ port1: {}, port2: {} }) as unknown as import("./tabs.js").TabChannel,
      getWindow: () => null,
      env: () => ({}),
      // The doctor's verdict is now the whole gate for claude.
      engineReady: (engine) => engine !== "claude",
    });
    const { dialog } = makeDialog({ canceled: true, filePaths: [] });
    const deps: TabIpcDeps = { manager: realManager, persistence: persistenceStub, dialog };

    const res = await runRegisteredCreate(deps, { kind: "new", workspace: "/x", engine: "claude" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
  });

  it("a READY claude doctor now reaches the fork — the flip is observable end-to-end through tab-ipc", async () => {
    const { TabHostManager } = await import("./tabs.js");
    const forked: string[] = [];
    const realManager = new TabHostManager({
      fork: ((entry: string) => {
        forked.push(entry);
        return new (class {
          on(): void {}
          once(): void {}
          postMessage(): void {}
          kill(): boolean {
            return true;
          }
          pid = 4242;
        })();
      }) as unknown as import("./tabs.js").HostForkFn,
      hostEntry: "/fake/host.js",
      createChannel: () => ({ port1: {}, port2: {} }) as unknown as import("./tabs.js").TabChannel,
      getWindow: () => null,
      env: () => ({}),
      engineReady: () => true,
      // Mirrors production's own engineEnv (main/index.ts:1462), which always
      // stamps ANYCODE_ENGINE — required by the F4 gate-fix's fail-closed check.
      engineEnv: (engine) => ({ [ENV_ENGINE]: engine }),
    });
    const { dialog } = makeDialog({ canceled: true, filePaths: [] });
    const deps: TabIpcDeps = { manager: realManager, persistence: persistenceStub, dialog };

    const res = await runRegisteredCreate(deps, { kind: "new", workspace: "/x", engine: "claude" });

    expect(res.ok).toBe(true);
    expect(forked).toEqual(["/fake/host.js"]);
  });
});

/**
 * session hard-delete handlers. The persistence cascade itself is
 * pinned in core's sqlite-persistence.test.ts; here the gate is main's:
 * active sessions refuse, unknown ids refuse, bulk skips actives and a
 * dry-run deletes nothing.
 */
describe("handleSessionDelete", () => {
  function metaOf(id: string, workspace = "/proj"): SessionMeta {
    return { id, workspace, model: "m", mode: "build", createdAt: 1, updatedAt: 1 };
  }

  function makePersistence(over: Partial<TabIpcDeps["persistence"]> = {}) {
    const deletedWith: string[][] = [];
    const persistence: TabIpcDeps["persistence"] = {
      ...persistenceStub,
      deleteSession: async (id: string) => {
        deletedWith.push([id]);
        return { deleted: [id], removedIds: [id], counts: { historyItems: 1, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } };
      },
      ...over,
    };
    return { persistence, deletedWith };
  }

  function makeManagerWith(opts: { openInTab?: Record<string, string>; tabs?: Array<{ tabId: string; workspace: string; sessionId: string }> }) {
    const base = makeManager();
    const manager = {
      ...base.manager,
      sessionOpenInTab: (id: string) => opts.openInTab?.[id],
      listTabs: () =>
        (opts.tabs ?? []).map((t) => ({ tabId: t.tabId, workspace: t.workspace, sessionId: t.sessionId, state: "running", pid: 1 })),
    } as unknown as TabHostManager;
    return manager;
  }

  it("refuses an unknown session (not_found), persistence untouched", async () => {
    const { persistence, deletedWith } = makePersistence({ getRootSession: async () => null });
    const manager = makeManagerWith({});
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "nope");
    expect(res).toEqual({ ok: false, reason: "not_found" });
    expect(deletedWith).toEqual([]);
  });

  it("refuses a session open in a tab (active)", async () => {
    const { persistence, deletedWith } = makePersistence({ getRootSession: async () => metaOf("s1") });
    const manager = makeManagerWith({ openInTab: { s1: "tab-1" } });
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({ ok: false, reason: "active" });
    expect(deletedWith).toEqual([]);
  });

  it("refuses a session carried by a tab the openInTab index has not answered for yet (spawn-window race)", async () => {
    const { persistence, deletedWith } = makePersistence({ getRootSession: async () => metaOf("s1", "/proj") });
    const manager = makeManagerWith({ tabs: [{ tabId: "tab-9", workspace: "/proj", sessionId: "s1" }] });
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({ ok: false, reason: "active" });
    expect(deletedWith).toEqual([]);
  });

  // Live smoke 15.08 (defect 3): the gate used to refuse on ANY live tab of
  // the project, so one open session made every OTHER session there
  // undeletable — the state the app is normally in. A sibling is not a
  // conflict: roots only, and the cascade walks the target's own tree.
  it("deletes a session while a SIBLING session of the same project is open", async () => {
    const { persistence, deletedWith } = makePersistence({ getRootSession: async () => metaOf("s1", "/proj") });
    const manager = makeManagerWith({ tabs: [{ tabId: "tab-9", workspace: "/proj", sessionId: "other" }] });
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({ ok: true, summary: expect.objectContaining({ deleted: ["s1"] }) });
    expect(deletedWith).toEqual([["s1"]]);
  });

  it("refuses a worktree-relocated session whose live tab runs in the worktree (workspace ≠ projectRoot)", async () => {
    // The session groups under /proj (projectRoot) while its tab's workspace
    // is the worktree path: the gate matches on the session ID, so neither
    // key has to line up for the refusal to hold.
    const { persistence, deletedWith } = makePersistence({
      getRootSession: async () => ({ ...metaOf("s1", "/proj/.wt/x"), projectRoot: "/proj" }),
    });
    const manager = makeManagerWith({ tabs: [{ tabId: "tab-wt", workspace: "/proj/.wt/x", sessionId: "s1" }] });
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({ ok: false, reason: "active" });
    expect(deletedWith).toEqual([]);
  });

  it("deletes an idle session and returns the cascade summary", async () => {
    const { persistence } = makePersistence({ getRootSession: async () => metaOf("s1") });
    const manager = makeManagerWith({});
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({
      ok: true,
      summary: {
        deleted: ["s1"],
        skippedActive: [],
        removedIds: ["s1"],
        counts: { historyItems: 1, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
      },
    });
  });

  // a hard delete is the ONLY session-death point that
  // removes the session's artifact directory, and it must receive the CASCADE
  // (removedIds = root + children), not just the root id.
  it("removes artifacts for the whole cascade on a successful delete", async () => {
    const removed: string[][] = [];
    const removeSessionArtifacts = async (ids: readonly string[]) => {
      removed.push([...ids]);
    };
    const { persistence } = makePersistence({
      getRootSession: async () => metaOf("s1"),
      deleteSession: async (id: string) => ({
        deleted: [id],
        removedIds: [id, "child-1"],
        counts: { historyItems: 2, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
      }),
    });
    const manager = makeManagerWith({});
    const res = await handleSessionDelete(
      { manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog, removeSessionArtifacts },
      "s1",
    );
    expect(res).toEqual({ ok: true, summary: expect.objectContaining({ deleted: ["s1"] }) });
    expect(removed).toEqual([["s1", "child-1"]]);
  });

  it("not_found / active refusals never touch artifacts", async () => {
    const removed: string[][] = [];
    const removeSessionArtifacts = async (ids: readonly string[]) => {
      removed.push([...ids]);
    };
    const dialog = makeDialog({ canceled: true, filePaths: [] }).dialog;

    const notFound = makePersistence({ getRootSession: async () => null });
    const res1 = await handleSessionDelete(
      { manager: makeManagerWith({}), persistence: notFound.persistence, dialog, removeSessionArtifacts },
      "nope",
    );
    expect(res1).toEqual({ ok: false, reason: "not_found" });

    const active = makePersistence({ getRootSession: async () => metaOf("s1") });
    const res2 = await handleSessionDelete(
      { manager: makeManagerWith({ openInTab: { s1: "tab-1" } }), persistence: active.persistence, dialog, removeSessionArtifacts },
      "s1",
    );
    expect(res2).toEqual({ ok: false, reason: "active" });

    expect(removed).toEqual([]);
  });

  it("a throwing artifact callback never fails the delete", async () => {
    const { persistence } = makePersistence({ getRootSession: async () => metaOf("s1") });
    const manager = makeManagerWith({});
    const res = await handleSessionDelete(
      {
        manager,
        persistence,
        dialog: makeDialog({ canceled: true, filePaths: [] }).dialog,
        removeSessionArtifacts: async () => {
          throw new Error("boom");
        },
      },
      "s1",
    );
    expect(res).toEqual({ ok: true, summary: expect.objectContaining({ deleted: ["s1"] }) });
  });

  it("an absent artifact callback (legacy deps) still deletes", async () => {
    const { persistence } = makePersistence({ getRootSession: async () => metaOf("s1") });
    const manager = makeManagerWith({});
    const res = await handleSessionDelete({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, "s1");
    expect(res).toEqual({ ok: true, summary: expect.objectContaining({ deleted: ["s1"] }) });
  });
});

describe("handleSessionsDeleteOlder", () => {
  function metaOf(id: string, workspace = "/proj", updatedAt = 1): SessionMeta {
    return { id, workspace, model: "m", mode: "build", createdAt: updatedAt, updatedAt };
  }

  function makeBulkPersistence(candidates: SessionMeta[]) {
    const listArgs: Array<{ workspace: string; cutoff: number }> = [];
    const deletedIds: string[][] = [];
    const persistence: TabIpcDeps["persistence"] = {
      ...persistenceStub,
      listSessionsOlderThan: async (workspace: string, cutoff: number) => {
        listArgs.push({ workspace, cutoff });
        return candidates;
      },
      deleteSessions: async (ids: readonly string[]) => {
        deletedIds.push([...ids]);
        return {
          deleted: [...ids],
          removedIds: [...ids],
          counts: { historyItems: ids.length, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
        };
      },
    };
    return { persistence, listArgs, deletedIds };
  }

  const idleManager = () =>
    ({ ...makeManager().manager, listTabs: () => [] }) as unknown as TabHostManager;

  it("deletes candidates, skips actives, and reports both", async () => {
    const candidates = [metaOf("old-1"), metaOf("old-2"), metaOf("old-3")];
    const { persistence, deletedIds } = makeBulkPersistence(candidates);
    const manager = {
      ...makeManager().manager,
      sessionOpenInTab: (id: string) => (id === "old-2" ? "tab-7" : undefined),
      listTabs: () => [],
    } as unknown as TabHostManager;
    const res = await handleSessionsDeleteOlder({ manager, persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, {
      workspace: "/proj",
      olderThanDays: 30,
    });
    expect(deletedIds).toEqual([["old-1", "old-3"]]);
    expect(res).toEqual({
      ok: true,
      summary: expect.objectContaining({ deleted: ["old-1", "old-3"], skippedActive: ["old-2"] }),
    });
  });

  it("dryRun reports the exact selection and deletes NOTHING", async () => {
    const candidates = [metaOf("old-1"), metaOf("old-2")];
    const { persistence, deletedIds } = makeBulkPersistence(candidates);
    const res = await handleSessionsDeleteOlder({ manager: idleManager(), persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, {
      workspace: "/proj",
      olderThanDays: 30,
      dryRun: true,
    });
    expect(deletedIds).toEqual([]);
    expect(res).toEqual({
      ok: true,
      summary: expect.objectContaining({
        deleted: ["old-1", "old-2"],
        skippedActive: [],
        counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
      }),
    });
  });

  it("passes a cutoff of olderThanDays whole days", async () => {
    const { persistence, listArgs } = makeBulkPersistence([]);
    const before = Date.now();
    await handleSessionsDeleteOlder({ manager: idleManager(), persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog }, {
      workspace: "/proj",
      olderThanDays: 30,
      dryRun: true,
    });
    const after = Date.now();
    expect(listArgs).toHaveLength(1);
    expect(listArgs[0]!.workspace).toBe("/proj");
    expect(listArgs[0]!.cutoff).toBeGreaterThanOrEqual(before - 30 * 24 * 60 * 60 * 1000);
    expect(listArgs[0]!.cutoff).toBeLessThanOrEqual(after - 30 * 24 * 60 * 60 * 1000);
  });

  // the bulk delete receives the MERGED cascade of the
  // whole batch in ONE callback; a dry run removes nothing.
  it("non-dry-run removes artifacts once with the union of both summaries' removedIds", async () => {
    const candidates = [metaOf("old-1"), metaOf("old-2")];
    const removed: string[][] = [];
    const removeSessionArtifacts = async (ids: readonly string[]) => {
      removed.push([...ids]);
    };
    const { persistence } = makeBulkPersistence(candidates);
    // The stub's deleteSessions echoes ids as removedIds; override to prove the
    // MERGE of per-root cascades, not just the roots, reaches the callback.
    (persistence as { deleteSessions?: unknown }).deleteSessions = async (ids: readonly string[]) => ({
      deleted: [...ids],
      removedIds: [...ids, "child-of-batch"],
      counts: { historyItems: ids.length, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0 },
    });
    const res = await handleSessionsDeleteOlder(
      { manager: idleManager(), persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog, removeSessionArtifacts },
      { workspace: "/proj", olderThanDays: 30 },
    );
    expect(res).toEqual({ ok: true, summary: expect.objectContaining({ deleted: ["old-1", "old-2"] }) });
    expect(removed).toEqual([["old-1", "old-2", "child-of-batch"]]);
  });

  it("dryRun never removes artifacts", async () => {
    const candidates = [metaOf("old-1"), metaOf("old-2")];
    const removed: string[][] = [];
    const removeSessionArtifacts = async (ids: readonly string[]) => {
      removed.push([...ids]);
    };
    const { persistence, deletedIds } = makeBulkPersistence(candidates);
    await handleSessionsDeleteOlder(
      { manager: idleManager(), persistence, dialog: makeDialog({ canceled: true, filePaths: [] }).dialog, removeSessionArtifacts },
      { workspace: "/proj", olderThanDays: 30, dryRun: true },
    );
    expect(deletedIds).toEqual([]);
    expect(removed).toEqual([]);
  });
});

describe("handleSessionsList", () => {
  const rootMeta = (id: string, updatedAt: number): SessionMeta => ({ id, workspace: "/w", model: "m", mode: "build", createdAt: 1, updatedAt });
  function rig(listRootSessions: TabIpcDeps["persistence"]["listRootSessions"]) {
    return {
      manager: makeManager().manager,
      persistence: { ...persistenceStub, listRootSessions },
      dialog: makeDialog({ canceled: true, filePaths: [] }).dialog,
    };
  }
  it("without a limit reads the full root list and projects summaries in order (updatedAt = activity witness)", async () => {
    const metas = [rootMeta("newer", 30), rootMeta("older", 10)];
    const listRootSessions = vi.fn(async () => metas);
    const res = await handleSessionsList(rig(listRootSessions));
    expect(listRootSessions).toHaveBeenCalledWith(undefined);
    expect(res.map((s) => s.id)).toEqual(["newer", "older"]);
    expect(res[0]!.updatedAt).toBe(30); // the sidebar age label's source
  });
  it("forwards a valid limit as a per-project page ({ perWorkspaceLimit }) — the sidebar's capped default view", async () => {
    const listRootSessions = vi.fn(async () => []);
    await handleSessionsList(rig(listRootSessions), { limit: 51 });
    expect(listRootSessions).toHaveBeenCalledWith({ perWorkspaceLimit: 51 });
  });
  it("a malformed request fails open to the full list", async () => {
    const listRootSessions = vi.fn(async () => []);
    await handleSessionsList(rig(listRootSessions), { limit: "many" });
    expect(listRootSessions).toHaveBeenCalledWith(undefined);
  });
  it("sessionsListRequestSchema bounds: 1..1000 whole numbers only; absent is valid", () => {
    expect(sessionsListRequestSchema.safeParse({}).success).toBe(true);
    expect(sessionsListRequestSchema.safeParse({ limit: 50 }).success).toBe(true);
    expect(sessionsListRequestSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(sessionsListRequestSchema.safeParse({ limit: 1001 }).success).toBe(false);
    expect(sessionsListRequestSchema.safeParse({ limit: "50" }).success).toBe(false);
  });
});

describe("handleChildHistory — CHILD_HISTORY_CHANNEL (CUT-S2 §2.5/§10.8.1, slice S2c C4)", () => {
  const CHILD_META: SessionMeta = {
    id: "session-child-1",
    workspace: "/project",
    model: "m",
    mode: "build",
    createdAt: 1,
    updatedAt: 2,
    parentSessionId: "session-master",
    spawnToolCallId: "call-1",
  };

  const HISTORY_ITEM: HistoryItem = {
    id: "h1",
    createdAt: 1,
    tokenEstimate: 42,
    message: { role: "user", content: "hello from the child" },
  };

  /** A fake persistence whose two touched methods are `vi.fn()` call counters — lets tests assert a refused request never reaches either. */
  function makeFakePersistence(over: { child?: SessionMeta | null; history?: HistoryItem[] } = {}) {
    const getChildSession = vi.fn(async (_parent: string, _spawn: string) => over.child ?? null);
    const loadHistory = vi.fn(async (_id: string) => over.history ?? []);
    const deps: Pick<TabIpcDeps, "persistence"> = {
      persistence: { ...persistenceStub, getChildSession, loadHistory },
    };
    return { deps, getChildSession, loadHistory };
  }

  it("a follow-up card's own call id resolves through main's alias to the continued child, only while the row still names this parent", async () => {
    const loadHistory = vi.fn(async (_id: string) => [HISTORY_ITEM]);
    const getSessionById = vi.fn(async (id: string) => (id === CHILD_META.id ? CHILD_META : null));
    const followUpChildSessionId = vi.fn((parent: string, spawn: string) =>
      parent === "session-master" && spawn === "call-followup" ? CHILD_META.id : undefined,
    );
    const deps = {
      persistence: { ...persistenceStub, getChildSession: async () => null, getSessionById, loadHistory },
      manager: { followUpChildSessionId },
    };

    expect(await handleChildHistory(deps, { parentSessionId: "session-master", spawnToolCallId: "call-followup" })).toMatchObject({ ok: true });
    expect(loadHistory).toHaveBeenCalledWith(CHILD_META.id);
    expect(await handleChildHistory(deps, { parentSessionId: "session-master", spawnToolCallId: "call-other" })).toEqual({ ok: false, reason: "not_found" });

    followUpChildSessionId.mockReturnValue(CHILD_META.id);
    expect(await handleChildHistory(deps, { parentSessionId: "session-elsewhere", spawnToolCallId: "call-followup" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("§10.8.1 point 5: a malformed parentSessionId (fails isValidChildId — control character) is refused invalid_id, and persistence is NEVER touched (fail-closed BEFORE any query)", async () => {
    const { deps, getChildSession, loadHistory } = makeFakePersistence();

    const res = await handleChildHistory(deps, { parentSessionId: "bad\nid", spawnToolCallId: "call-1" });

    expect(res).toEqual({ ok: false, reason: "invalid_id" });
    expect(getChildSession).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it("a malformed spawnToolCallId (empty string) is ALSO refused invalid_id before touching persistence", async () => {
    const { deps, getChildSession, loadHistory } = makeFakePersistence();

    const res = await handleChildHistory(deps, { parentSessionId: "session-master", spawnToolCallId: "" });

    expect(res).toEqual({ ok: false, reason: "invalid_id" });
    expect(getChildSession).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it("a non-object / null / array payload is refused invalid_id without throwing, persistence untouched", async () => {
    const { deps, getChildSession } = makeFakePersistence();
    for (const raw of [null, undefined, "just a string", 42, ["a", "b"]]) {
      expect(await handleChildHistory(deps, raw)).toEqual({ ok: false, reason: "invalid_id" });
    }
    expect(getChildSession).not.toHaveBeenCalled();
  });

  it("a well-formed id pair naming a DIFFERENT parent (or a spawn that never happened) is refused not_found — getChildSession IS called (shape passed pre-flight), but loadHistory never runs", async () => {
    const { deps, getChildSession, loadHistory } = makeFakePersistence({ child: null });

    const res = await handleChildHistory(deps, { parentSessionId: "session-someone-else", spawnToolCallId: "call-1" });

    expect(res).toEqual({ ok: false, reason: "not_found" });
    expect(getChildSession).toHaveBeenCalledWith("session-someone-else", "call-1");
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it("an authorized (parentSessionId, spawnToolCallId) pair loads and projects the child's own history — tokenEstimate is dropped on the wire, kind/message pass through", async () => {
    const { deps, loadHistory } = makeFakePersistence({ child: CHILD_META, history: [HISTORY_ITEM] });

    const res = await handleChildHistory(deps, { parentSessionId: "session-master", spawnToolCallId: "call-1" });

    expect(loadHistory).toHaveBeenCalledWith("session-child-1");
    expect(res).toEqual({
      ok: true,
      items: [{ id: "h1", createdAt: 1, message: { role: "user", content: "hello from the child" } }],
    } satisfies ChildHistoryResult);
    // tokenEstimate must NOT survive onto the wire item.
    if (res.ok) {
      expect("tokenEstimate" in res.items[0]!).toBe(false);
    }
  });

  it("an authorized pair with an empty history projects an empty items array (ok:true) — distinct from a refusal", async () => {
    const { deps } = makeFakePersistence({ child: CHILD_META, history: [] });

    const res = await handleChildHistory(deps, { parentSessionId: "session-master", spawnToolCallId: "call-1" });

    expect(res).toEqual({ ok: true, items: [] });
  });

  describe("GitHub #132: per-engine transcript source (real SQLite)", () => {
    const item = (id: string, createdAt: number, message: HistoryItem["message"]): HistoryItem => ({ id, createdAt, message });
    const PROMPT = item("user:0", 1, { role: "user", content: "the parent's prompt" });
    const CALL = item("tool_call:t1", 2, { role: "assistant", content: [{ type: "tool_call", toolCallId: "t1", toolName: "Read", input: { path: "a.ts" } }] });
    const ANSWER = item("text:1", 3, { role: "assistant", content: [{ type: "text", text: "the child's final answer" }] });
    const ids = (res: ChildHistoryResult) => (res.ok ? res.items.map((wire) => wire.id) : []);

    async function rig(engineId: "claude" | "codex", ref: string) {
      const persistence = new SqlitePersistenceAdapter(":memory:");
      await persistence.createSession({ id: "session-master", workspace: "/project", model: "m", mode: "build" });
      await persistence.createSession({
        id: "session-child-1", workspace: "/project", model: "m", mode: "build", engineId, externalSessionRef: ref,
        parentSessionId: "session-master", spawnToolCallId: "call-1",
      });
      return persistence;
    }
    const request = { parentSessionId: "session-master", spawnToolCallId: "call-1" };

    it("a completed Claude child returns its claude_transcript_items (prompt, tool call, answer), not the lone prompt in history_items", async () => {
      const persistence = await rig("claude", "claude-ref-1");
      await persistence.appendHistory("session-child-1", [PROMPT]);
      // Written out of order on purpose: the projection orders by (turn, position) like tab restore.
      for (const [positionInTurn, data] of [[2, ANSWER], [0, PROMPT], [1, CALL]] as const) {
        await persistence.recordClaudeTranscriptItem("claude-ref-1", { itemId: data.id, turnOrdinal: 0, positionInTurn, data });
      }

      const res = await handleChildHistory({ persistence }, request);

      expect(ids(res)).toEqual(["user:0", "tool_call:t1", "text:1"]);
      expect(res).toMatchObject({ ok: true, items: [{}, { message: CALL.message }, { message: ANSWER.message }] });
      expect("running" in res).toBe(false);
      await persistence.close();
    });

    it("a Claude child with no mirror rows yet (first turn still running) falls back to history_items and is flagged running", async () => {
      const persistence = await rig("claude", "claude-ref-1");
      await persistence.appendHistory("session-child-1", [PROMPT]);
      const isChildSessionLive = vi.fn((id: string) => id === "session-child-1");

      const res = await handleChildHistory({ persistence, manager: { followUpChildSessionId: () => undefined, isChildSessionLive } }, request);

      expect(res).toMatchObject({ ok: true, running: true });
      expect(ids(res)).toEqual(["user:0"]);
      expect(isChildSessionLive).toHaveBeenCalledWith("session-child-1");
      await persistence.close();
    });

    it("a settled child (main holds no run for it) is not flagged running", async () => {
      const persistence = await rig("claude", "claude-ref-1");
      await persistence.appendHistory("session-child-1", [PROMPT]);

      const res = await handleChildHistory({ persistence, manager: { followUpChildSessionId: () => undefined, isChildSessionLive: () => false } }, request);

      expect(res).toEqual({ ok: true, items: [{ id: "user:0", createdAt: 1, message: PROMPT.message }] });
      await persistence.close();
    });

    it("a child opened while still starting (admitted run, no session row yet) reads as running, then shows its transcript on a later poll once the row exists and the run settled", async () => {
      const persistence = new SqlitePersistenceAdapter(":memory:");
      await persistence.createSession({ id: "session-master", workspace: "/project", model: "m", mode: "build" });
      let admitted = true;
      const hasAdmittedChildRun = vi.fn((parent: string, spawn: string) => admitted && parent === "session-master" && spawn === "call-1");
      const manager = { followUpChildSessionId: () => undefined, hasAdmittedChildRun, isChildSessionLive: () => admitted };

      expect(await handleChildHistory({ persistence, manager }, request)).toEqual({ ok: true, items: [], running: true });
      // An unrelated pair is still a plain miss, even while that run is admitted.
      expect(await handleChildHistory({ persistence, manager }, { parentSessionId: "session-master", spawnToolCallId: "call-2" })).toEqual({ ok: false, reason: "not_found" });

      // First system/init writes the row; the turn's mirror rows land; the run settles.
      await persistence.createSession({
        id: "session-child-1", workspace: "/project", model: "m", mode: "build", engineId: "claude", externalSessionRef: "claude-ref-1",
        parentSessionId: "session-master", spawnToolCallId: "call-1",
      });
      for (const [positionInTurn, data] of [[0, PROMPT], [1, ANSWER]] as const) {
        await persistence.recordClaudeTranscriptItem("claude-ref-1", { itemId: data.id, turnOrdinal: 0, positionInTurn, data });
      }
      admitted = false;

      const settled = await handleChildHistory({ persistence, manager }, request);
      expect(ids(settled)).toEqual(["user:0", "text:1"]);
      expect("running" in settled).toBe(false);
      await persistence.close();
    });

    it("a completed Codex child returns its full terminal snapshot from history_items (codex_thread_items only holds command rows)", async () => {
      const persistence = await rig("codex", "thread-1");
      // The child's terminal flush writes readTranscript() — the same projection Codex resume builds.
      await persistence.appendHistory("session-child-1", [PROMPT, CALL, ANSWER]);
      await persistence.recordCodexThreadItem("thread-1", { itemId: "cmd-1", turnOrdinal: 0, positionInTurn: 0, seqInTurn: 0, command: "ls", cwd: "/project", exitCode: 0, outputHead: "a.ts" });

      const res = await handleChildHistory({ persistence }, request);

      expect(ids(res)).toEqual(["user:0", "tool_call:t1", "text:1"]);
      await persistence.close();
    });
  });
});

// ── cut-2: handleTabRebind ────────────────────────────────────────

/**
 * Fake TabHostManager surface for the rebind path: `getTab` answers a
 * configurable TabHost-like record, `rebindTab` records the call (the real
 * manager's own mechanics are exercised in tabs.test.ts). All fields the
 * handler reads are plain data — no Electron involved.
 */
function makeRebindManager(tab: Record<string, unknown> | undefined, runningChildren = 0) {
  const getTab = vi.fn(() => tab);
  const rebindTab = vi.fn(async () => ({ ok: true as const }));
  // GitHub #33: the live-children count the running-children gate reads. The
  // real manager derives it from `childrenByParentTab` (tabs.test.ts covers
  // that); here it is the knob the gate is tested with.
  const runningChildCount = vi.fn(() => runningChildren);
  const manager = {
    getTab,
    rebindTab,
    runningChildCount,
    acquireRebind: () => true,
    releaseRebind: () => {},
  } as unknown as TabHostManager;
  return { manager, getTab, rebindTab, runningChildCount };
}

/** A running, root, core tab pinned to conn-old — the happy-path subject. */
function runningCoreTab(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tabId: "tab-1",
    sessionId: "session-1",
    engine: "core",
    state: "running",
    connectionId: "conn-old",
    childOf: undefined,
    ...over,
  };
}

/** Deps stub for the rebind path: persistence.touchSession spied, optional seams injectable. */
function makeRebindDeps(
  tab: Record<string, unknown> | undefined,
  over: {
    connectionExists?: (id: string) => boolean;
    ensureConnectionEnv?: (id: string) => Promise<void>;
    /** GitHub #33: the main-side writer for the target connection's model (absent = no writer wired). */
    writeConnectionModel?: (id: string, model: string) => Promise<boolean>;
    /** GitHub #33: how many live children the fake manager reports for the tab. */
    runningChildren?: number;
  } = {},
) {
  const touchSession = vi.fn(async () => {});
  const { manager, getTab, rebindTab, runningChildCount } = makeRebindManager(tab, over.runningChildren ?? 0);
  const deps: TabIpcDeps = {
    manager,
    persistence: { ...persistenceStub, touchSession },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as DialogLike,
    ...(over.connectionExists !== undefined ? { connectionExists: over.connectionExists } : {}),
    ...(over.ensureConnectionEnv !== undefined ? { ensureConnectionEnv: over.ensureConnectionEnv } : {}),
    ...(over.writeConnectionModel !== undefined ? { writeConnectionModel: over.writeConnectionModel } : {}),
  };
  return { deps, touchSession, getTab, rebindTab, runningChildCount };
}

describe("handleTabRebind — cut-2 (§D6 fail-closed order)", () => {
  it("forwards the prior effort through the registered IPC parser and switch handler", async () => {
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab(), { connectionExists: () => true });
    setIpcGuardMainWindow(() => MAIN_SENDER);
    registerTabIpc(deps);
    const handler = ipcHandlers.get(TAB_REBIND_CHANNEL)!;
    expect(await handler(TRUSTED_EVENT, { tabId: "tab-1", connectionId: "conn-new", priorEffort: "high" })).toEqual({ ok: true, connectionId: "conn-new" });
    expect(rebindTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: "tab-1" }), "conn-new", "high", { cancelChildren: false });
    expect(await handler(TRUSTED_EVENT, { tabId: "tab-1", connectionId: "conn-new", priorEffort: "invalid" })).toEqual({ ok: false, reason: "unknown_tab" });
    expect(rebindTab).toHaveBeenCalledTimes(1);
  });

  it("happy path: primes the env and leaves the actual destination selection to the booting host", async () => {
    const order: string[] = [];
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: (id) => id === "conn-new",
      ensureConnectionEnv: async (id) => {
        order.push(`ensure:${id}`);
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: true, connectionId: "conn-new" });
    expect(order).toEqual(["ensure:conn-new"]);
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: "tab-1" }), "conn-new", undefined, { cancelChildren: false });
  });

  it("a tab that does not exist refuses unknown_tab and touches nothing", async () => {
    const { deps, touchSession, rebindTab } = makeRebindDeps(undefined, {
      connectionExists: () => true,
    });

    const res = await handleTabRebind(deps, { tabId: "nope", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "unknown_tab" });
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a child session's tabId reads as unknown_tab (not externally addressable)", async () => {
    const { deps, rebindTab } = makeRebindDeps(
      runningCoreTab({ childOf: { parentTabId: "p", parentSessionId: "ps", spawnToolCallId: "c", requestId: "r" } }),
      { connectionExists: () => true },
    );

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "unknown_tab" });
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a non-running tab refuses busy", async () => {
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab({ state: "closing" }), {
      connectionExists: () => true,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "busy" });
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a non-core tab refuses non_core and never consults the connection seams", async () => {
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab({ engine: "codex" }), {
      connectionExists: () => true,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "non_core" });
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("re-binding to the SAME connection refuses same_connection (no-op refusal)", async () => {
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-old" });

    expect(res).toEqual({ ok: false, reason: "same_connection" });
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("an id absent from the live registry refuses connection_missing before any env work", async () => {
    const ensured: string[] = [];
    const { deps, touchSession } = makeRebindDeps(runningCoreTab(), {
      connectionExists: (id) => id !== "conn-dead",
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-dead" });

    expect(res).toEqual({ ok: false, reason: "connection_missing" });
    expect(ensured).toEqual([]);
    expect(touchSession).not.toHaveBeenCalled();
  });

  it("no connectionExists seam wired at all (legacy wiring) fails closed to connection_missing", async () => {
    const { deps } = makeRebindDeps(runningCoreTab());

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "connection_missing" });
  });

  it("ensureConnectionEnv throwing refuses not_ready and never touches the session row", async () => {
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async () => {
        throw new Error("vault read failed");
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("rebindTab refusing not_ready propagates the refusal", async () => {
    const tab = runningCoreTab();
    const touchSession = vi.fn(async () => {});
    const getTab = vi.fn(() => tab);
    const rebindTab = vi.fn(async () => ({ ok: false as const, reason: "not_ready" as const }));
    const deps: TabIpcDeps = {
      manager: { getTab, rebindTab, runningChildCount: () => 0, acquireRebind: () => true, releaseRebind: () => {} } as unknown as TabHostManager,
      persistence: { ...persistenceStub, touchSession },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as DialogLike,
      connectionExists: () => true,
    };

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "not_ready" });
    // The pin is durable state: a refused re-bind must not leave the row
    // naming the TARGET while the tab keeps running on the original
    // connection — that row is what a later resume would boot on, so the
    // switch would arrive silently, on a connection the user never got.
    expect(touchSession).not.toHaveBeenCalled();
  });

  it("a refused rebind writes NOTHING (the old pin stays)", async () => {
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async () => {
        throw new Error("vault read failed");
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    // Complements the not_ready-propagation test above by asserting the
    // session row too: a refused re-bind leaves the pin where the tab still
    // runs — the old connection is neither deleted nor deconfigured, and the
    // session row never names the target.
    expect(res).toEqual({ ok: false, reason: "not_ready" });
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });
});

// GitHub #33: a cross-connection switch cancels the tab's RUNNING children
// (background executors / session-tier subagents). That is the mechanism's
// design, but it must never happen because a model pick looked harmless while
// the parent turn was idle — the refusal exists so the renderer can ask.
describe("handleTabRebind — GitHub #33: running children are never cancelled silently", () => {
  it("a tab with live children refuses children_running with the live count, writing nothing and never rebinding", async () => {
    const ensured: string[] = [];
    const { deps, touchSession, rebindTab, runningChildCount } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
      runningChildren: 3,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" });

    expect(res).toEqual({ ok: false, reason: "children_running", runningChildren: 3 });
    expect(runningChildCount).toHaveBeenCalledWith("tab-1");
    // Fail-closed BEFORE any mutation: no env priming, no host teardown, no
    // durable pin. The tab keeps running on its original connection and its
    // three children keep working.
    expect(ensured).toEqual([]);
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("the explicit cancelChildren consent carries the switch through — the gate is the user's click, not the caller's", async () => {
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      runningChildren: 2,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", cancelChildren: true });

    expect(res).toEqual({ ok: true, connectionId: "conn-new" });
    // The consent travels all the way to the manager, which is the authority
    // that drains — the handler never decides the drain itself.
    expect(rebindTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: "tab-1" }), "conn-new", undefined, { cancelChildren: true });
    expect(touchSession).not.toHaveBeenCalled();
  });

  it("a dryRun answers children_running WITHOUT priming an env, rebinding, or touching the session row", async () => {
    const ensured: string[] = [];
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
      runningChildren: 3,
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", dryRun: true });

    expect(res).toEqual({ ok: false, reason: "children_running", runningChildren: 3 });
    expect(ensured).toEqual([]);
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a dryRun on a clear tab answers ok and mutates nothing", async () => {
    const ensured: string[] = [];
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", dryRun: true });

    expect(res).toEqual({ ok: true, connectionId: "conn-new" });
    expect(ensured).toEqual([]);
    expect(touchSession).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a dry run takes no rebind lock — a question never makes a concurrent real switch refuse", async () => {    const touchSession = vi.fn(async () => {});
    const manager = {
      getTab: () => runningCoreTab(),
      rebindTab: vi.fn(async () => ({ ok: true as const })),
      runningChildCount: () => 0,
      // A real rebind is already in flight for this tab.
      acquireRebind: () => false,
      releaseRebind: () => {},
    } as unknown as TabHostManager;
    const deps: TabIpcDeps = {
      manager,
      persistence: { ...persistenceStub, touchSession },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as DialogLike,
      connectionExists: () => true,
    };

    expect(await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", dryRun: true })).toEqual({
      ok: true,
      connectionId: "conn-new",
    });
    // ...while the real request still refuses, preserving the single-rebind
    // discipline the lock exists for.
    expect(await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" })).toEqual({
      ok: false,
      reason: "not_ready",
    });
  });
});

// GitHub #33 review round 2: the target connection's model is written by MAIN,
// inside the locked switch, AFTER the child gate. A declined switch therefore
// leaves no saved setting changed — and, because admission is refused for the
// whole rebind window, a child cannot appear between the gate and the drain.
describe("handleTabRebind — GitHub #33: the model write is part of the locked switch", () => {
  it("writes the target model after the child gate and before the fork env is primed", async () => {
    const order: string[] = [];
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      runningChildren: 1,
      writeConnectionModel: async (id, model) => {
        order.push(`write:${id}:${model}`);
        return true;
      },
      ensureConnectionEnv: async (id) => {
        order.push(`ensure:${id}`);
      },
    });

    const res = await handleTabRebind(deps, {
      tabId: "tab-1",
      connectionId: "conn-new",
      model: "glm-5.3-flash",
      cancelChildren: true,
    });

    expect(res).toEqual({ ok: true, connectionId: "conn-new" });
    // Primed AFTER the write: the env is built from the connection's saved
    // model, so a write that happened later would boot the host on the OLD one.
    expect(order).toEqual(["write:conn-new:glm-5.3-flash", "ensure:conn-new"]);
    expect(rebindTab).toHaveBeenCalledTimes(1);
  });

  it("a switch the child gate refuses writes NOTHING — declining must not leave a saved model behind", async () => {
    const write = vi.fn(async () => true);
    const ensured: string[] = [];
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      runningChildren: 3,
      writeConnectionModel: write,
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", model: "glm-5.3-flash" });

    expect(res).toEqual({ ok: false, reason: "children_running", runningChildren: 3 });
    expect(write).not.toHaveBeenCalled();
    expect(ensured).toEqual([]);
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a refused model write stops the switch before any env work or rebind", async () => {
    const ensured: string[] = [];
    const { deps, touchSession, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      writeConnectionModel: async () => false,
      ensureConnectionEnv: async (id) => {
        ensured.push(id);
      },
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", model: "glm-5.3-flash" });

    expect(res).toEqual({ ok: false, reason: "model_write_failed" });
    expect(ensured).toEqual([]);
    expect(rebindTab).not.toHaveBeenCalled();
    expect(touchSession).not.toHaveBeenCalled();
  });

  it("a model with no writer wired fails closed instead of booting the target on the old model", async () => {
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      ensureConnectionEnv: async () => {},
    });

    const res = await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new", model: "glm-5.3-flash" });

    expect(res).toEqual({ ok: false, reason: "model_write_failed" });
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("a dryRun never writes the model and never primes an env", async () => {
    const write = vi.fn(async () => true);
    const { deps, rebindTab } = makeRebindDeps(runningCoreTab(), {
      connectionExists: () => true,
      writeConnectionModel: write,
      ensureConnectionEnv: async () => {
        throw new Error("must not be primed by a question");
      },
    });

    const res = await handleTabRebind(deps, {
      tabId: "tab-1",
      connectionId: "conn-new",
      model: "glm-5.3-flash",
      dryRun: true,
    });

    expect(res).toEqual({ ok: true, connectionId: "conn-new" });
    expect(write).not.toHaveBeenCalled();
    expect(rebindTab).not.toHaveBeenCalled();
  });

  it("propagates a children_running refusal raised by the manager's own final check", async () => {
    // The manager re-checks synchronously right before the drain. A refusal
    // there (a child that was already admitted when the handler looked, or any
    // future caller of rebindTab) must reach the renderer with its count, and
    // must not be reported as a generic not_ready.
    const tab = runningCoreTab();
    const manager = {
      getTab: () => tab,
      runningChildCount: () => 0,
      rebindTab: vi.fn(async () => ({ ok: false as const, reason: "children_running" as const, runningChildren: 2 })),
      acquireRebind: () => true,
      releaseRebind: () => {},
    } as unknown as TabHostManager;
    const deps: TabIpcDeps = {
      manager,
      persistence: { ...persistenceStub, touchSession: vi.fn(async () => {}) },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as DialogLike,
      connectionExists: () => true,
    };

    expect(await handleTabRebind(deps, { tabId: "tab-1", connectionId: "conn-new" })).toEqual({
      ok: false,
      reason: "children_running",
      runningChildren: 2,
    });
  });
});

describe("tabRebindRequestSchema — bounds only (§D6)", () => {
  it("accepts a well-formed request and bounds both ids' length", () => {
    expect(tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new" }).success).toBe(true);
    expect(tabRebindRequestSchema.safeParse({ tabId: "", connectionId: "conn-new" }).success).toBe(false);
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "t".repeat(129), connectionId: "conn-new" }).success,
    ).toBe(false);
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "x".repeat(129) }).success,
    ).toBe(false);
  });

  it("GitHub #33: accepts the dryRun / cancelChildren booleans and nothing else for them", () => {
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new", dryRun: true, cancelChildren: true }).success,
    ).toBe(true);
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new", dryRun: "yes" }).success,
    ).toBe(false);
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new", cancelChildren: 1 }).success,
    ).toBe(false);
  });

  it("GitHub #33: accepts the picked model and bounds it", () => {
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new", model: "glm-5.3-flash" }).success,
    ).toBe(true);
    expect(
      tabRebindRequestSchema.safeParse({ tabId: "tab-1", connectionId: "conn-new", model: "" }).success,
    ).toBe(false);
  });
});

it("reports a missing model without blaming the configured key or prompting for a folder", async () => {
  const rig = makeManager({ canSpawn: false });
  const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
  const result = await handleCreate({ manager: rig.manager, persistence: persistenceStub, dialog,
    providerReadiness: async () => ({ apiKeyReady: true, modelReady: false, transportReady: true }),
  }, { kind: "new" });
  expect(result).toEqual({ ok: false, reason: "not_ready", notReadyReason: "model_missing" });
  expect(showOpenDialog).not.toHaveBeenCalled();
  expect(rig.createTab).not.toHaveBeenCalled();
});

// ── not_ready carries the doctor's exact verdict ──
describe("handleCreate — codex not_ready carries the doctor verdict", () => {
  type ReportLike = import("../shared/codex-doctor.js").CodexDoctorReport;
  function rig(report: ReportLike | undefined) {
    const { manager, createTab } = makeManager({ canSpawn: false });
    const { dialog, showOpenDialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const latestCodexReport = vi.fn(() => report);
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog, latestCodexReport };
    return { deps, createTab, showOpenDialog, latestCodexReport };
  }
  const req = { kind: "new" as const, workspace: "/x", engine: "codex" as const };

  it("signed_out maps to codex_signed_out", async () => {
    const r = rig({ status: "signed_out" });
    expect(await handleCreate(r.deps, { ...req, codexProfileId: "work" })).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_signed_out",
    });
    expect(r.latestCodexReport).toHaveBeenCalledWith("work");
  });

  it("update_required maps to codex_update_required and carries the version", async () => {
    const r = rig({ status: "update_required", version: "0.144.3" });
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_update_required",
      notReadyDetail: "0.144.3",
    });
  });

  it("not_installed maps to codex_not_installed", async () => {
    const r = rig({ status: "not_installed" });
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_not_installed",
    });
  });

  it("error with a structured trust refusal carries the binary path under codex_error", async () => {
    const r = rig({ status: "error", trustRefusal: { binaryPath: "/opt/codex/bin/codex", reason: "untrusted", staleConsent: false } });
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_error",
      notReadyBinaryPath: "/opt/codex/bin/codex",
    });
  });

  it("plain error maps to codex_error with no path", async () => {
    const r = rig({ status: "error" });
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_error",
    });
  });

  it("wired dependency returning undefined (no verdict yet) is the generic codex_error", async () => {
    const r = rig(undefined);
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_error",
    });
  });

  it("a ready report inconsistent with the spawn gate is the generic codex_error", async () => {
    const r = rig({ status: "ready" });
    expect(await handleCreate(r.deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_error",
    });
  });

  it("a throwing getter is caught and degrades to codex_error", async () => {
    const { manager } = makeManager({ canSpawn: false });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      latestCodexReport: () => {
        throw new Error("cache exploded");
      },
    };
    expect(await handleCreate(deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_error",
    });
  });

  it("absent dependency keeps the exact legacy plain refusal", async () => {
    const r = rig({ status: "signed_out" });
    const deps: TabIpcDeps = { manager: r.deps.manager, persistence: persistenceStub, dialog: r.deps.dialog };
    expect(await handleCreate(deps, req)).toEqual({ ok: false, reason: "not_ready" });
  });

  it("absent profile selects the active profile via undefined", async () => {
    const r = rig({ status: "not_installed" });
    await handleCreate(r.deps, req); // no codexProfileId on the request
    expect(r.latestCodexReport).toHaveBeenCalledWith(undefined);
  });

  it("core not_ready keeps its providerReadiness mapping (no codex reasons leak)", async () => {
    const { manager } = makeManager({ canSpawn: false });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      providerReadiness: async () => ({ apiKeyReady: false, modelReady: false, transportReady: true }),
      latestCodexReport: (): import("../shared/codex-doctor.js").CodexDoctorReport => ({ status: "signed_out" }),
    };
    expect(await handleCreate(deps, { kind: "new", workspace: "/x", engine: "core" })).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "credential_missing",
    });
  });

  it("resume: the persisted profile reaches the getter and its verdict reaches the refusal", async () => {
    const { manager } = makeManager({ canSpawn: false });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const latestCodexReport = vi.fn((): import("../shared/codex-doctor.js").CodexDoctorReport => ({ status: "signed_out" }));
    const deps: TabIpcDeps = {
      manager,
      persistence: metaPersistenceResume(codexMetaResume("work")),
      dialog,
      latestCodexReport,
    };
    expect(await handleCreate(deps, { kind: "resume", sessionId: "s-codex" })).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_signed_out",
    });
    expect(latestCodexReport).toHaveBeenCalledWith("work");
  });
});

/** Resume-path stubs for the describe (same shape as the codexMeta/metaPersistence rig). */
function codexMetaResume(codexProfileId?: string) {
  return {
    id: "s-codex",
    workspace: "/project",
    model: "m",
    mode: "build" as const,
    createdAt: 1,
    updatedAt: 1,
    engineId: "codex",
    ...(codexProfileId !== undefined ? { codexProfileId } : {}),
  };
}
function metaPersistenceResume(meta: ReturnType<typeof codexMetaResume>): TabIpcDeps["persistence"] {
  return {
    getChildSession: async () => null,
    getSessionById: async () => null,
    deleteSession: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
    listSessionsOlderThan: async () => [],
    deleteSessions: async () => ({ deleted: [], removedIds: [], counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 } }),
    loadHistory: async () => [],
    getRootSession: async () => meta,
    listRootSessions: async () => [],
    touchSession: async () => {},
  };
}

// ── codex spawn-freshness guard ──
describe("spawnableWhenKnown — codex spawn-freshness guard", () => {
  const req = { kind: "new" as const, workspace: "/x", engine: "codex" as const };

  it("a KNOWN-READY verdict is re-verified before the spawn: guard false -> not_ready carrying codex_update_required", async () => {
    const { manager, createTab } = makeManager({ canSpawn: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const verifyCodexSpawn = vi.fn(async () => false);
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      verifyCodexSpawn,
      latestCodexReport: () => ({ status: "update_required", version: "0.99.0" }),
    };
    expect(await handleCreate(deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_update_required",
      notReadyDetail: "0.99.0",
    });
    expect(createTab).not.toHaveBeenCalled();
    expect(verifyCodexSpawn).toHaveBeenCalledWith(undefined); // active profile
  });

  it("guard true -> the spawn proceeds (createTab called)", async () => {
    const { manager, createTab } = makeManager({ canSpawn: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      verifyCodexSpawn: async () => true,
    };
    expect((await handleCreate(deps, req)).ok).toBe(true);
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  it("absent guard is legacy: known-ready spawns without any async check", async () => {
    const { manager, createTab } = makeManager({ canSpawn: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };
    expect((await handleCreate(deps, req)).ok).toBe(true);
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  it("a throwing guard fails closed to not_ready", async () => {
    const { manager, createTab } = makeManager({ canSpawn: true });
    const { dialog } = makeDialog({ canceled: false, filePaths: ["/x"] });
    const deps: TabIpcDeps = {
      manager,
      persistence: persistenceStub,
      dialog,
      verifyCodexSpawn: async () => { throw new Error("stat exploded"); },
      latestCodexReport: () => ({ status: "update_required", version: "0.99.0" }),
    };
    expect(await handleCreate(deps, req)).toEqual({
      ok: false,
      reason: "not_ready",
      notReadyReason: "codex_update_required",
      notReadyDetail: "0.99.0",
    });
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe("handleCreate — re-pin matrix (dead pin → replacement, old connections untouched)", () => {
  // "continue on another connection without deleting
  // the old one". The mechanism is cut 2's — this matrix pins the
  // contract that keeps it true: the re-pin's entire durable footprint is ONE
  // touchSession (the session row); the old connection is never deleted,
  // deconfigured, or rewritten by the resume path.

  function resumeMeta(over: Record<string, unknown> = {}) {
    return {
      id: "s-resume",
      workspace: "/project",
      model: "m",
      mode: "build" as const,
      createdAt: 1,
      updatedAt: 1,
      ...over,
    };
  }

  it("dead pin + replacement re-pins WITHOUT deleting anything", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const persistence: TabIpcDeps["persistence"] = {
      ...persistenceStub,
      getRootSession: async () => resumeMeta({ connectionId: "conn-dead" }),
      touchSession: vi.fn(async () => {}),
    };
    const touchSession = persistence.touchSession as ReturnType<typeof vi.fn>;
    // Mirror of the W10-FIX F1 rig: the stored pin is dead, the replacement resolves.
    const resolveResumePin = vi.fn(async (meta: { connectionId?: string }) =>
      meta.connectionId === "conn-dead"
        ? { ok: false as const, connectionId: "conn-dead" }
        : { ok: true as const, connectionId: "conn-new", release: () => {} });
    // Read-only registry seam, spied: the contract is that the old
    // connection is only ever READ, never written or deleted.
    const connectionExists = vi.fn((id: string) => id === "conn-dead" || id === "conn-new");
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin, connectionExists };

    const res = await handleCreate(deps, {
      kind: "resume",
      sessionId: "s-resume",
      replacementConnectionId: "conn-new",
    });

    expect(res.ok).toBe(true);
    expect(persistence.touchSession).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ resume: true, connectionId: "conn-new" }));
    // contract: the ONLY connection ids the read-only seam ever saw
    // are the dead pin and the replacement — nothing else is even consulted,
    // and `connectionExists` is a pure read.
    const seenIds = connectionExists.mock.calls.map((c) => c[0]);
    expect(seenIds.every((id) => id === "conn-dead" || id === "conn-new")).toBe(true);
    expect(touchSession).not.toHaveBeenCalled();
  });

  // "live pin + replacement IGNORES the replacement" is already pinned by the
  // W10-FIX F1 test above ("resume: a LIVE stored pin IGNORES a supplied
  // replacement — never retarget a healthy pin") — deliberately not duplicated.

  it("resume on a LIVE-but-dead pin is NOT refused connection_missing", async () => {
    const { manager, createTab } = makeManager();
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const persistence: TabIpcDeps["persistence"] = {
      ...persistenceStub,
      getRootSession: async () => resumeMeta({ connectionId: "conn-dead" }),
      touchSession: vi.fn(async () => {}),
    };
    // The connection EXISTS but its key/quota is dead. `resolveResumePin`
    // (main/index.ts) only checks EXISTENCE — a configured-but-unusable pinned
    // connection resolves ok, so resume is not refused: the tab opens, and the
    // model-chip rebind (cut 2) is the escape. This pins today's law:
    // never strand the session in the picker over a live-but-dead pin.
    const resolveResumePin = vi.fn(async () => ({ ok: true as const, connectionId: "conn-dead", release: () => {} }));
    const deps: TabIpcDeps = { manager, persistence, dialog, resolveResumePin };

    const res = await handleCreate(deps, { kind: "resume", sessionId: "s-resume" });

    expect(res.ok).toBe(true);
    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ resume: true, connectionId: "conn-dead" }));
  });
});

describe("handleCreate — a deferred first fork (GitHub #6)", () => {
  /** A real manager whose first fork is parked in `waitForHostEnv` while `blocked()`. */
  async function deferredManager(
    blocked: () => boolean,
    pending: Promise<void>,
    opts: { missing?: () => boolean; onParked?: () => void } = {},
  ) {
    const { TabHostManager } = await import("./tabs.js");
    const forked: string[] = [];
    const manager = new TabHostManager({
      fork: ((entry: string) => {
        forked.push(entry);
        return Object.assign(new EventEmitter(), { pid: 4242, postMessage: () => {}, kill: () => true });
      }) as unknown as import("./tabs.js").HostForkFn,
      hostEntry: "/fake/host.js",
      createChannel: () => ({ port1: {}, port2: {} }) as unknown as import("./tabs.js").TabChannel,
      getWindow: () => null,
      env: () => (blocked() ? undefined : {}),
      waitForHostEnv: () => {
        if (!blocked()) return undefined;
        // The fork is parked from here on — the window the defect lives in.
        opts.onParked?.();
        return pending;
      },
      engineReady: () => true,
      workspaceMissing: () => opts.missing?.() ?? false,
    });
    return { manager, forked };
  }

  it("a new session whose folder vanishes during the provider refresh refuses folder_not_found and leaves no tab behind", async () => {
    // The start screen's create: main used to answer `{ok:true, deferred:true}`
    // here, so the renderer added a tab, queued the first prompt (and its
    // attachments) into a host that never booted and discarded the draft.
    let blocked = true;
    let missing = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let parked!: () => void;
    const parkedOnce = new Promise<void>((resolve) => { parked = resolve; });
    const { manager, forked } = await deferredManager(() => blocked, pending, {
      missing: () => missing,
      // The folder is there when createTab checks it and gone while the fork
      // waits for the provider refresh — the deferred race, not the sync one.
      onParked: () => { missing = true; parked(); },
    });
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    const call = handleCreate(deps, { kind: "new", workspace: "/ws/gone" });
    // Only once the first fork is actually parked may the refresh land.
    await parkedOnce;
    blocked = false;
    release();

    expect(await call).toEqual({ ok: false, reason: "folder_not_found", workspace: "/ws/gone" });
    // Nothing forked, no tab and no binding left behind: the draft is the user's.
    expect(forked).toHaveLength(0);
    expect(manager.listTabs()).toHaveLength(0);
  });

  it("the normal deferred case (folder present) still opens the tab and reports it once", async () => {
    let blocked = true;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { manager, forked } = await deferredManager(() => blocked, pending);
    const { dialog } = makeDialog({ canceled: false, filePaths: [] });
    const deps: TabIpcDeps = { manager, persistence: persistenceStub, dialog };

    let answered = false;
    const call = handleCreate(deps, { kind: "new", workspace: "/ws" }).then((result) => { answered = true; return result; });
    // Still parked: the start screen must not be told the session exists yet
    // (the tab is held internally but has no host).
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answered).toBe(false);
    expect(forked).toHaveLength(0);
    expect(manager.listTabs().every((tab) => tab.pid === null)).toBe(true);

    blocked = false;
    release();
    const result = await call;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(forked).toHaveLength(1);
    expect(manager.listTabs()).toHaveLength(1);
    expect(manager.getTab(result.tabId)?.proc).not.toBeNull();
  });
});


it("bootstraps the selected live root tab and excludes children and stale selections", () => {
  const tabs = [
    { tabId: "a", workspace: "/a" }, { tabId: "b", workspace: "/b" },
    { tabId: "child", workspace: "/a", childOf: { parentTabId: "a", requestId: "r" } },
  ];
  const manager = { listTabs: () => tabs } as unknown as TabHostManager;
  setIpcGuardMainWindow(() => MAIN_SENDER);
  registerTabIpc({ manager } as TabIpcDeps);
  ipcListeners.get(TAB_SELECT_CHANNEL)!(TRUSTED_EVENT, "b");
  ipcListeners.get(TAB_SELECT_CHANNEL)!(TRUSTED_EVENT, "child");
  expect(ipcHandlers.get(TAB_BOOTSTRAP_CHANNEL)!(TRUSTED_EVENT)).toEqual({ tabs: tabs.slice(0, 2), activeTabId: "b" });
  tabs.splice(1, 1);
  expect(ipcHandlers.get(TAB_BOOTSTRAP_CHANNEL)!(TRUSTED_EVENT)).toEqual({ tabs: [tabs[0]], activeTabId: null });
});


it.each([false, true])("publishes the manager launch flag for start intent: %s", async enabled => {
  const manager = { canSpawn: (engine: string) => engine === "claude", claudeOrchestrationIntentEnabled: () => enabled };
  setIpcGuardMainWindow(() => MAIN_SENDER);
  registerTabIpc({ manager } as unknown as TabIpcDeps);
  expect(await ipcHandlers.get("anycode:engines-list")!(TRUSTED_EVENT)).toEqual({ engineIds: ["claude"], claudeOrchestrateEnabled: enabled });
});

it.each([false, true])("lists ACP only when its CLI is available: %s", async available => {
  const canSpawn = vi.fn((engine: string) => engine === "core" || (engine === "acp" && available));
  const manager = { canSpawn, claudeOrchestrationIntentEnabled: () => false };
  setIpcGuardMainWindow(() => MAIN_SENDER);
  registerTabIpc({ manager } as unknown as TabIpcDeps);
  expect(await ipcHandlers.get("anycode:engines-list")!(TRUSTED_EVENT)).toEqual({ engineIds: available ? ["core", "acp"] : ["core"], claudeOrchestrateEnabled: false });
  expect(canSpawn).toHaveBeenCalledWith("acp");
});

it("reopens ACP history even without the CLI or a Core connection", async () => {
  const { manager, createTab } = makeManager({ canSpawn: false });
  const { dialog } = makeDialog({ canceled: false, filePaths: [] });
  const resolveResumePin = vi.fn(async () => ({ ok: false as const, connectionId: "missing" }));
  const primeMcpSecrets = vi.fn();
  const persistence = { ...persistenceStub, getRootSession: async () => ({ id: "s-resume", workspace: "/project", model: "OpenCode", mode: "build" as const, engineId: "acp", createdAt: 1, updatedAt: 1 }) };
  const result = await handleCreate({ manager, dialog, persistence, resolveResumePin, primeMcpSecrets }, { kind: "resume", sessionId: "s-resume" });
  expect(result).toMatchObject({ ok: true });
  expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ engine: "acp", resume: true, historyOnly: true }));
  expect(resolveResumePin).not.toHaveBeenCalled();
  expect(primeMcpSecrets).not.toHaveBeenCalled();
});

it("refuses managed history before reading a legacy row or priming a host", async () => {
  const { manager, createTab } = makeManager();
  manager.managedContinuationRefusal = () => ({ detail: "Start a new session", worktreePath: "/retained" });
  const getRootSession = vi.fn(async () => null), primeMcpSecrets = vi.fn();
  const { dialog } = makeDialog({ canceled: true, filePaths: [] });
  expect(await handleCreate({ manager, dialog, primeMcpSecrets, persistence: { ...persistenceStub, getRootSession } },
    { kind: "resume", sessionId: "managed" })).toMatchObject({ ok: false, reason: "worktree_unavailable", worktreePath: "/retained", detail: "Start a new session" });
  expect(getRootSession).not.toHaveBeenCalled(); expect(createTab).not.toHaveBeenCalled(); expect(primeMcpSecrets).not.toHaveBeenCalled();
});


it("focuses an already open managed session before consulting receipts or history", async () => {
  const { manager, createTab } = makeManager();
  manager.sessionOpenInTab = vi.fn(() => "live-tab");
  manager.managedContinuationRefusal = vi.fn(() => ({ detail: "Cannot resume" }));
  const getRootSession = vi.fn(async () => null);
  const { dialog } = makeDialog({ canceled: true, filePaths: [] });
  expect(await handleCreate({ manager, dialog, persistence: { ...persistenceStub, getRootSession } },
    { kind: "resume", sessionId: "managed" })).toEqual({ ok: false, reason: "already_open", focusTabId: "live-tab" });
  expect(manager.sessionOpenInTab).toHaveBeenCalledWith("managed", true);
  expect(manager.managedContinuationRefusal).not.toHaveBeenCalled();
  expect(getRootSession).not.toHaveBeenCalled(); expect(createTab).not.toHaveBeenCalled();
});

it("checks persisted workspace when a damaged receipt cannot identify its session", async () => {
  const { manager, createTab } = makeManager();
  manager.managedContinuationRefusal = vi.fn((_id: string, workspace?: string) => workspace === "/managed-checkout"
    ? { detail: "Receipt could not be verified" } : undefined);
  const getRootSession = vi.fn(async () => ({ sessionId: "tied", workspace: "/managed-checkout" }));
  const { dialog } = makeDialog({ canceled: true, filePaths: [] });
  expect(await handleCreate({ manager, dialog, persistence: { ...persistenceStub, getRootSession } } as never,
    { kind: "resume", sessionId: "tied" })).toMatchObject({ ok: false, reason: "worktree_unavailable", detail: "Receipt could not be verified" });
  expect(manager.managedContinuationRefusal).toHaveBeenCalledWith("tied", "/managed-checkout");
  expect(createTab).not.toHaveBeenCalled();
});

describe("handleSessionRename", () => {
  it("validates names and addresses only published root tabs", async () => {
    const { handleSessionRename } = await import("./tab-ipc.js");
    const write = vi.fn(() => true);
    const deps = { manager: { listTabs: () => [
      { tabId: "t", sessionId: "s", state: "running" },
      { tabId: "closed", sessionId: "c", state: "closing" },
      { tabId: "child", sessionId: "x", state: "running", childOf: {} },
    ] }, setSessionUserTitle: write } as unknown as TabIpcDeps;
    expect(handleSessionRename(deps, { kind: "tab", tabId: "t", title: "  Имя  " })).toEqual({ ok: true, sessionId: "s", tabId: "t", userTitle: "Имя" });
    expect(write).toHaveBeenCalledWith("s", "Имя", true);
    expect(handleSessionRename(deps, { kind: "tab", tabId: "t", title: " " })).toMatchObject({ ok: true, userTitle: null });
    expect(handleSessionRename(deps, { kind: "tab", tabId: "closed", title: "x" })).toEqual({ ok: false, reason: "not_found" });
    expect(handleSessionRename(deps, { kind: "tab", tabId: "child", title: "x" })).toEqual({ ok: false, reason: "not_found" });
    expect(handleSessionRename(deps, { kind: "session", sessionId: "s", title: "x".repeat(161) })).toEqual({ ok: false, reason: "invalid" });
    expect(handleSessionRename(deps, { kind: "session", sessionId: "s", title: "x\ny" })).toEqual({ ok: false, reason: "invalid" });
    for (const separator of ["\u2028", "\u2029"]) {
      expect(handleSessionRename(deps, { kind: "session", sessionId: "s", title: `x${separator}y` })).toEqual({ ok: false, reason: "invalid" });
    }
    write.mockImplementation(() => { throw new Error("db"); });
    expect(handleSessionRename(deps, { kind: "session", sessionId: "s", title: "x" })).toEqual({ ok: false, reason: "write_failed" });
  });
});
