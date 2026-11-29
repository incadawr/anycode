import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { SqlitePersistenceAdapter } from "@anycode/core";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { AgentEnvelope } from "../shared/communication.js";
import { WORKTREE_TRANSITION_MESSAGE_TYPE, type WorktreeTransitionMessage } from "../shared/worktrees.js";
import { bootHostInTempProfile, PROXY_ENV_KEYS, type HostParent } from "./boot-test-env.js";

class FakePort extends EventEmitter {
  messages: any[] = [];
  postMessage(message: unknown) { this.messages.push(message); }
  start() {}
  send(message: unknown) { this.emit("message", { data: message }); }
}

it.each([
  { model: "deepseek-v4.1-flash", defaultEffort: "low", effort: "high" },
  { model: "deepseek-v4-pro", defaultEffort: "high", effort: "max", queuedModel: "deepseek-v4.1-flash", queuedEffort: "high" },
])("restores Core settings after entering and exiting a worktree on $model", async ({ model, defaultEffort, effort, queuedModel, queuedEffort }) => {
  const sessionId = "effort-session";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "anycode-effort-rehost-")));
  const workspace = join(root, "project");
  const settings = {
    version: 2,
    provider: { activeConnectionId: "go", connections: [{
      id: "go", providerId: "opencode", model: "deepseek-v4.1-flash", reasoningEffort: "low",
    }] },
    tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
  };
  const extraEnv = {
    ANYCODE_MODEL: model, ANYCODE_PROVIDER_ID: "opencode", ANYCODE_AUTOMATIC_MODEL_ROUTING: "1",
    ANYCODE_API_KEY: "test", ANYCODE_CONNECTION_ID: "go", ANYCODE_DB_PATH: join(root, "anycode.sqlite"),
    ANYCODE_ENGINE_SWITCH_ENABLED: "0",
    ANYCODE_EFFORT_LEVELS: JSON.stringify(["off", "low", "medium", "high", "max"]),
  };
  const bootAt = (cwd: string, flag: "--session" | "--resume") => async () => {
    vi.resetModules();
    process.chdir(cwd);
    process.argv = [process.execPath, "host", flag, sessionId];
    writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify(settings));
    await import("./index.js");
  };
  const requests: Record<string, unknown>[] = [];
  const oldArgv = process.argv;
  let releaseEnter: () => void = () => {};
  const waitForPicker = new Promise<void>(resolve => { releaseEnter = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const entering = requests.length === 1;
    if (entering && queuedModel !== undefined) await waitForPicker;
    const delta = entering ? {
      role: "assistant",
      tool_calls: [{ index: 0, id: "enter", type: "function", function: { name: "EnterWorktree", arguments: '{"name":"effort"}' } }],
    } : { role: "assistant", content: "done" };
    const base = { id: "fixture", object: "chat.completion.chunk", created: 0, model: body.model };
    return new Response([
      { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: entering ? "tool_calls" : "stop" }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  }));
  try {
    mkdirSync(workspace);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, timeout: 5000, stdio: "pipe" });
    git("init", "--template=");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "Fixture");
    const applied = { model, effort, appliedEffort: effort, effortPending: false };
    const resumedModel = queuedModel ?? model;
    const resumedEffort = queuedEffort ?? effort;
    const resumedState = { model: resumedModel, effort: resumedEffort, appliedEffort: resumedEffort, effortPending: false };
    let transition: WorktreeTransitionMessage | undefined;
    let exitTransition: WorktreeTransitionMessage | undefined;
    let savedAtHandoff: ReturnType<SqlitePersistenceAdapter["getSessionById"]> | undefined;
    const source = await bootHostInTempProfile(async ({ parent }) => {
      const call = effortRequests(parent, (message) => {
        transition = message;
        const reader = new SqlitePersistenceAdapter(extraEnv.ANYCODE_DB_PATH);
        savedAtHandoff = reader.getSessionById(sessionId).finally(() => reader.close());
      });
      expect(await call("get_session_status")).toMatchObject({ model, effort: defaultEffort, appliedEffort: defaultEffort });
      expect(await call("set_session_effort", { effort: "medium" })).toMatchObject({ ok: false, reason: "invalid_effort" });
      expect(await call("set_session_effort", { effort })).toMatchObject({ ok: true, status: applied });
      const reader = new SqlitePersistenceAdapter(extraEnv.ANYCODE_DB_PATH);
      try { expect((await reader.getSessionById(sessionId))?.coreReasoningEffort).toEqual({ model, effort, connectionId: "go" }); }
      finally { await reader.close(); }
      expect(await call("set_agent_title", "Worktree fixture")).toEqual({});
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
      port.send({ type: "ui_ready" });
      expect(await call("send_message", {
        messageId: "first", sender: "external:test", recipientSessionId: sessionId,
        kind: "agent_message", mode: "next_turn", payload: "Enter a worktree for this session.", createdAt: new Date().toISOString(),
      } satisfies AgentEnvelope)).toMatchObject({ state: "acknowledged" });
      if (queuedModel !== undefined) {
        try {
          await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 });
          port.send({ type: "set_model", model: queuedModel });
          port.send({ type: "set_reasoning_effort", effort: queuedEffort });
          expect(await call("get_session_status")).toMatchObject({ model: queuedModel, effort: queuedEffort, appliedEffort: effort, effortPending: true });
        } finally { releaseEnter(); }
      }
      await vi.waitFor(() => expect(transition ?? port.messages.find((m) =>
        m.type === "permission_request" || (m.type === "agent_event" && m.event?.type === "loop_end"),
      )).toBeDefined(), { timeout: 15000 });
      const approval = port.messages.find((m) => m.type === "permission_request");
      if (approval) {
        port.send({ type: "permission_response", requestId: approval.requestId, behavior: "allow" });
        await vi.waitFor(() => expect(transition).toBeDefined(), { timeout: 15000 });
      }
      expect(requests[0]).toMatchObject({ model, reasoning_effort: effort });
      expect(await savedAtHandoff).toMatchObject({ model: resumedModel, coreReasoningEffort: { effort: resumedEffort } });
    }, { extraEnv, boot: bootAt(workspace, "--session") });
    if (source.error !== null) throw source.error;
    if (transition === undefined) throw new Error("The worktree handoff did not arrive");

    const resumed = await bootHostInTempProfile(async ({ parent }) => {
      const call = effortRequests(parent, (message) => { exitTransition = message; });
      expect(await call("get_session_status")).toMatchObject(resumedState);
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
      port.send({ type: "ui_ready" });
      await vi.waitFor(() => expect(port.messages.some((m) => m.type === "agent_event" && m.event?.type === "loop_end")).toBe(true), { timeout: 15000 });
      expect(requests[1]).toMatchObject({ model: resumedModel, reasoning_effort: resumedEffort });
      expect(await call("get_session_status")).toMatchObject(resumedState);
      port.send({ type: "set_reasoning_effort", effort: "max" });
      await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({ type: "reasoning_effort_changed", effort: "max" })), { timeout: 5000 });
      port.send({ type: "exit_worktree", cleanup: "keep" });
      await vi.waitFor(() => expect(exitTransition).toMatchObject({ toWorkspace: workspace }), { timeout: 5000 });
    }, {
      extraEnv,
      boot: bootAt(transition.toWorkspace, "--resume"),
    });
    if (resumed.error !== null) throw resumed.error;

    const returned = await bootHostInTempProfile(async ({ parent }) => {
      expect(await effortRequests(parent)("get_session_status")).toMatchObject({
        model: resumedModel, effort: "max", appliedEffort: "max", effortPending: false,
      });
    }, { extraEnv, boot: bootAt(workspace, "--resume") });
    if (returned.error !== null) throw returned.error;
  } finally {
    releaseEnter();
    vi.unstubAllGlobals();
    process.argv = oldArgv;
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

function effortRequests(parent: HostParent, onTransition?: (message: WorktreeTransitionMessage) => void) {
  const responses = new Map<string, unknown>();
  const post = parent.postMessage.bind(parent);
  parent.postMessage = (value) => {
    const message = value as WorktreeTransitionMessage | { type: "communication_response"; requestId: string; result: unknown };
    if (message.type === WORKTREE_TRANSITION_MESSAGE_TYPE) onTransition?.(message);
    else if (message.type === "communication_response") responses.set(message.requestId, message.result);
    else post(value);
  };
  let requestId = 0;
  return async (operation: string, payload?: unknown) => {
    const id = String(++requestId);
    parent.emit("message", { ports: [], data: { type: "communication_request", requestId: id, operation, payload } });
    await vi.waitFor(() => expect(responses.has(id)).toBe(true), { timeout: 15000 });
    return responses.get(id);
  };
}

function anthropicResponse(model: string): Response {
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: model, stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

it("restores confirmed and queued Core choices across restart, including their first provider requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "anycode-effort-resume-"));
  const sessionId = "resumed-choice";
  const oldArgv = process.argv;
  const savedModel = "selected-model";
  const baseModel = "base-model";
  const levels = ["low", "medium", "high"];
  const crashSnapshot = join(dir, "crash.sqlite");
  const extraEnv = {
    ANYCODE_MODEL: baseModel, ANYCODE_BASE_URL: "https://anthropic.example.test", ANYCODE_API_KEY: "test",
    ANYCODE_CONNECTION_ID: "custom", ANYCODE_DB_PATH: join(dir, "db.sqlite"), ANYCODE_ENGINE_SWITCH_ENABLED: "0",
  };
  const boot = (flag: "--session" | "--resume") => async () => {
    vi.resetModules();
    process.argv = [process.execPath, "host", flag, sessionId];
    process.chdir(dir);
    writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify({
      version: 2, provider: { activeConnectionId: "custom", connections: [{ id: "custom", providerId: "", model: baseModel, models: [baseModel, savedModel],
        modelOverrides: { [savedModel]: { reasoningSupported: true, effortLevels: levels } } }] },
      tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
    }));
    await import("./index.js");
  };
  const requests: unknown[] = [];
  let releaseTurn: () => void = () => {};
  const runningTurn = new Promise<void>(resolve => { releaseTurn = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    if (requests.length === 1) await runningTurn;
    return anthropicResponse(request.model);
  }));
  try {
    for (const phase of ["new", "respawn", "resume", "narrowed", "settings-only"] as const) {
      const currentLevels = phase === "narrowed" ? ["low", "high"] : levels;
      const result = await bootHostInTempProfile(async ({ parent }) => {
        const call = effortRequests(parent);
        const port = new FakePort();
        parent.emit("message", { ports: [port], data: {} });
        await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 5000 });
        port.send({ type: "ui_ready" });
        if (phase === "new") {
          port.send({ type: "set_model", model: savedModel });
          await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({ type: "model_changed", model: savedModel })), { timeout: 5000 });
          expect(await call("set_session_effort", { effort: "medium" })).toMatchObject({ ok: true, status: { appliedEffort: "medium" } });
          expect(await call("set_agent_title", "Restart fixture")).toEqual({});
          port.send({ type: "user_message", requestId: "running", text: "Keep the turn open for the pending pick." });
          await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 });
          port.send({ type: "set_model", model: baseModel });
          port.send({ type: "set_reasoning_effort", effort: "high" });
          expect(await call("get_session_status")).toMatchObject({
            model: baseModel, appliedEffort: "medium", effort: "high", effortPending: true,
          });
          expect(requests[0]).toMatchObject({ model: savedModel, output_config: { effort: "medium" } });
          // Snapshot while the provider call is still blocked and the pick is queued.
          const snapshot = new DatabaseSync(extraEnv.ANYCODE_DB_PATH);
          try { snapshot.prepare("VACUUM INTO ?").run(crashSnapshot); }
          finally { snapshot.close(); releaseTurn(); }
          await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({ type: "model_changed", model: baseModel, reasoningEffort: "high" })), { timeout: 5000 });
          port.send({ type: "set_model", model: savedModel, requestId: "restore-original" });
          await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({ type: "model_changed", model: savedModel, requestId: "restore-original" })), { timeout: 5000 });
          expect(await call("set_session_effort", { effort: "medium" })).toMatchObject({ ok: true });
          return;
        }
        const effort = phase === "narrowed" ? "low" : phase === "respawn" ? "high" : "medium";
        const restoredModel = phase === "respawn" ? baseModel : savedModel;
        expect(await call("get_session_status")).toMatchObject({ model: restoredModel, effort, appliedEffort: effort, supportedEfforts: currentLevels, effortPending: false });
        const ready = port.messages.find(m => m.type === "host_ready");
        expect(ready).toMatchObject({ model: restoredModel, reasoningEffort: effort, availableEffortLevels: currentLevels });
        expect(ready.effortAdjustment).toEqual(phase === "narrowed" ? { from: "medium", to: "low" } : undefined);
        port.send({ type: "user_message", requestId: phase, text: "Confirm the resumed selection." });
        await vi.waitFor(() => expect(port.messages.some(m => m.type === "agent_event" && m.event?.type === "loop_end")).toBe(true), { timeout: 5000 });
        if (phase === "settings-only") {
          expect(requests.at(-1)).toMatchObject({ model: restoredModel, thinking: { type: "enabled" } });
          expect(requests.at(-1)).not.toHaveProperty("output_config.effort");
        } else {
          expect(requests.at(-1)).toMatchObject({ model: restoredModel, output_config: { effort } });
        }
      }, {
        extraEnv: { ...extraEnv, ...(phase === "respawn" ? { ANYCODE_DB_PATH: crashSnapshot } : {}), ...(phase === "settings-only" ? {} : { ANYCODE_EFFORT_LEVELS: JSON.stringify(currentLevels) }) },
        boot: boot(phase === "new" ? "--session" : "--resume"),
      });
      if (result.error !== null) throw result.error;
    }
  } finally {
    releaseTurn();
    process.argv = oldArgv;
    vi.resetModules();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

it.each([
  { name: "removed pinned model", pin: "destination", fallback: true },
  { name: "removed model from an unpinned legacy row", pin: undefined, fallback: true },
  { name: "catalog model alongside manual and fetched entries", pin: "destination", catalogModel: true, models: ["x"] },
  { name: "catalog model on an unpinned legacy row with an empty list", pin: undefined, catalogModel: true, models: [] },
  { name: "curated custom model", pin: "destination", customModel: true },
  { name: "visible custom model", pin: "destination", customModel: true, visible: true },
  { name: "rebind with a different fork model without a stale-model notice", pin: "deleted", rebind: true },
  { name: "rebind with no declared effort vocabulary", pin: "deleted", rebind: true, customModel: true, noVocabulary: true },
  { name: "selection confirmed by an older runtime writer", pin: "destination", olderWriter: "segment" },
  { name: "newer v37 selection in the session row", pin: "destination", olderWriter: "row" },
  { name: "queued effort superseded by a confirmed model", pin: "destination", queuedEffort: true },
  { name: "queued catalog model alongside manual entries", pin: "destination", queuedCatalogModel: true },
  { name: "Core rebind failure retaining the old queued selection", pin: "deleted", writeFails: true, rebind: true },
])("resolves a Core resume with $name", async ({ pin, fallback, catalogModel, customModel, visible, models, rebind, noVocabulary, olderWriter, queuedEffort, queuedCatalogModel, writeFails }) => {
  const dir = mkdtempSync(join(tmpdir(), "anycode-resume-selection-"));
  const dbPath = join(dir, "sessions.sqlite");
  const oldArgv = process.argv;
  const model = customModel ? "custom-default" : "glm-5.3";
  const savedModel = customModel ? "custom-selected" : olderWriter || queuedEffort || queuedCatalogModel ? model : catalogModel ? "glm-5.4" : "retired-model";
  const forkModel = rebind && !customModel ? "glm-5.3-flash" : model;
  const db = new SqlitePersistenceAdapter(dbPath);
  try {
    await db.createSession({ id: "resume", workspace: dir, model: savedModel, mode: "build", connectionId: pin });
    db.saveCoreSessionSelection("resume", { model: savedModel, effort: "high", connectionId: pin ?? "destination" });
    if (queuedCatalogModel) db.saveCorePendingSelection("resume", { model: "glm-5.4", effort: "high", connectionId: pin });
    if (queuedEffort) {
      db.saveCorePendingSelection("resume", { sourceModel: model, effort: "low", connectionId: pin });
      expect((await db.getSessionById("resume"))?.corePendingSelection).toMatchObject({ effort: "low" });
      const raw = new DatabaseSync(dbPath);
      try {
        raw.prepare("UPDATE sessions SET model=?,core_reasoning_effort_json=? WHERE id=?")
          .run("glm-5.3-flash", JSON.stringify({ model: "glm-5.3-flash", effort: "high", connectionId: pin }), "resume");
      } finally { raw.close(); }
    }
    if (olderWriter) {
      const state = db.ensureRuntimeSession("resume");
      const raw = new DatabaseSync(dbPath);
      const settings = JSON.stringify({ model, mode: "build", effort: "low" });
      try {
        raw.prepare("UPDATE runtime_segments SET selected_json=?,applied_json=? WHERE session_id=? AND segment_id=?")
          .run(settings, settings, "resume", state.activeSegmentId);
        if (olderWriter === "row") {
          raw.exec("DROP TRIGGER sync_active_core_selection; DROP TRIGGER sync_core_segment_selection; ALTER TABLE sessions DROP COLUMN core_pending_selection_json; DELETE FROM schema_migrations WHERE version>=38");
          raw.prepare("UPDATE sessions SET core_reasoning_effort_json=? WHERE id=?")
            .run(JSON.stringify({ model, effort: "high", connectionId: pin }), "resume");
        }
      } finally { raw.close(); }
    }
    if (writeFails) {
      db.saveCorePendingSelection("resume", { sourceModel: savedModel, effort: "low", connectionId: pin });
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`CREATE TRIGGER fail_core_save BEFORE UPDATE OF core_reasoning_effort_json ON sessions
          BEGIN SELECT RAISE(ABORT, 'selection write unavailable'); END;`);
      } finally { raw.close(); }
    }
    let ack: string | undefined;
    const result = await bootHostInTempProfile(async ({ parent }) => {
      const port = new FakePort();
      const call = effortRequests(parent);
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 5000 });
      port.send({ type: "ui_ready" });
      const effort = olderWriter === "segment" ? "low" : olderWriter || rebind || queuedEffort || queuedCatalogModel || catalogModel || customModel ? "high" : "max";
      const chosenModel = queuedEffort ? "glm-5.3-flash" : queuedCatalogModel ? "glm-5.4" : catalogModel || customModel && !rebind ? savedModel : forkModel;
      expect(await call("get_session_status")).toMatchObject({ model: chosenModel, appliedEffort: noVocabulary ? null : effort, effortPending: false });
      if (rebind) expect(ack).toBe(writeFails ? "core_rebind_failed" : "core_rebind_committed");
      if (fallback) {
        await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({
          type: "agent_event",
          event: expect.objectContaining({ type: "engine_notice", message: expect.stringContaining("unavailable") }),
        })), { timeout: 5000 });
        port.send({ type: "set_mode", mode: "plan" });
        await vi.waitFor(async () => expect((await db.getSessionById("resume"))?.mode).toBe("plan"), { timeout: 5000 });
      }
      const row = await db.getSessionById("resume");
      if (rebind && !writeFails) {
        expect(row).toMatchObject({ connectionId: "destination", model: forkModel,
          coreReasoningEffort: { connectionId: "destination", model: forkModel, effort: "high" } });
        expect(port.messages).not.toContainEqual(expect.objectContaining({
          type: "agent_event",
          event: expect.objectContaining({ type: "engine_notice", message: expect.stringContaining("Saved model") }),
        }));
        if (noVocabulary) expect(port.messages.find(m => m.type === "host_ready")?.effortAdjustment).toBeUndefined();
      } else if (queuedEffort || queuedCatalogModel) {
        expect(row).toMatchObject({ model: chosenModel, coreReasoningEffort: { model: chosenModel, effort: "high" } });
        expect(row?.corePendingSelection).toBeUndefined();
      } else {
        expect(row).toMatchObject({ model: savedModel, coreReasoningEffort: { model: savedModel, effort: olderWriter === "segment" ? "low" : "high" } });
      }
      if (writeFails) {
        expect(row?.connectionId).toBe(pin);
        expect(row?.corePendingSelection).toMatchObject({ sourceModel: savedModel, effort: "low" });
        expect(await call("set_session_effort", { effort: "max" })).toMatchObject({ ok: false, reason: "not_ready" });
      }
      if (olderWriter === "row") {
        const current = () => db.loadRuntimeSession("resume")?.segments[0];
        expect(current()).toMatchObject({ selected: { model, effort: "high" }, applied: { model, effort: "high" } });
        const raw = new DatabaseSync(dbPath);
        try {
          raw.prepare("UPDATE sessions SET core_reasoning_effort_json=? WHERE id=?")
            .run(JSON.stringify({ model, effort: "max", connectionId: pin }), "resume");
        } finally { raw.close(); }
        expect(current()).toMatchObject({ selected: { model, effort: "max" }, applied: { model, effort: "max" } });
      }
    }, {
      extraEnv: {
        ANYCODE_MODEL: forkModel, ANYCODE_BASE_URL: customModel ? "https://custom.example.test/v1" : "https://api.z.ai/api/anthropic", ANYCODE_API_KEY: "test",
        ...(customModel ? { ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions" } : {}),
        ANYCODE_DB_PATH: dbPath, ANYCODE_ENGINE_SWITCH_ENABLED: fallback ? "1" : "0",
        ANYCODE_MODEL_SETTINGS_CONNECTION_ID: "destination",
        ANYCODE_CONNECTION_ID: "destination",
        ...(rebind ? { ANYCODE_CORE_RESUME_FORK_MODEL: "rebind" } :
          fallback ? { ANYCODE_CORE_RESUME_DEFAULT_MODEL: model, ANYCODE_MODEL: savedModel } : {}),
      },
      boot: async () => {
        vi.resetModules();
        const parent = (process as unknown as { parentPort: HostParent }).parentPort;
        parent.postMessage = value => {
          const type = (value as {type?: string}).type;
          if (type === "core_rebind_failed" || type === "core_rebind_committed") ack = type;
        };
        process.chdir(dir);
        process.argv = [process.execPath, "host", "--resume", "resume"];
        writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify({
          version: 2, provider: { activeConnectionId: "destination", connections: [{
            id: "destination", providerId: customModel ? "custom:fixture" : "z-ai", model, models: models ?? ["x"],
            ...(visible ? { visibleModels: [savedModel] } : {}),
            ...(catalogModel ? { modelCapabilities: { x: { reasoning: false } } } : {}),
            ...(rebind ? { modelOverrides: { [forkModel]: { reasoningEffort: "max" } } } :
              customModel ? { modelOverrides: { [savedModel]: { reasoningSupported: true, effortLevels: ["low", "high"] } } } : {}),
          }], ...(customModel ? { custom: [{ id: "custom:fixture", name: "Fixture", baseUrl: "https://custom.example.test/v1", kind: "openai-compatible", models: visible ? [model] : [model, savedModel] }] } : {}) },
          tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
        }));
        await import("./index.js");
      },
    });
    if (result.error !== null) throw result.error;
  } finally {
    await db.close();
    process.argv = oldArgv;
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);


it.each([
  { providerId: "deepseek", model: "deepseek-v4-pro", url: "https://api.deepseek.com/anthropic" },
  { providerId: "xiaomi-mimo-api", model: "mimo-v2.6-pro", url: "https://api.xiaomimimo.com/anthropic" },
  { providerId: "z-ai", model: "glm-5.3", url: "https://api.z.ai/api/anthropic", levels: ["low", "medium", "max"] },
])("sends high for a saved legacy medium on $model", async ({ providerId, model, url, levels }) => {
  const requests: unknown[] = [];
  const argv = process.argv;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return anthropicResponse(model);
  }));
  try {
    const result = await bootHostInTempProfile(async ({ parent }) => {
      const call = effortRequests(parent);
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 5000 });
      port.send({ type: "ui_ready" });
      expect(await call("get_session_status")).toMatchObject({ appliedEffort: "high", effortPending: false });
      expect(port.messages.find(m => m.type === "host_ready")).toMatchObject({
        reasoningEffort: "high", effortAdjustment: { from: "medium", to: "high" },
      });
      expect(await call("set_session_effort", { effort: "medium" })).toMatchObject({ ok: false, reason: "invalid_effort" });
      port.send({ type: "user_message", requestId: "legacy", text: "Run on the restored tier." });
      await vi.waitFor(() => expect(requests[0]).toMatchObject({ model, output_config: { effort: "high" } }), { timeout: 5000 });
    }, {
      extraEnv: {
        ANYCODE_MODEL: model, ANYCODE_PROVIDER_ID: providerId, ANYCODE_BASE_URL: url, ANYCODE_API_KEY: "test",
        ANYCODE_CONNECTION_ID: "legacy", ANYCODE_PROVIDER_TRANSPORT: "anthropic-messages",
      },
      boot: async () => {
        vi.resetModules();
        process.argv = [process.execPath, "host", "--resume", "legacy"];
        if (levels) writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify({
          version: 2, provider: { activeConnectionId: "legacy", connections: [{
            id: "legacy", providerId, model, modelOverrides: { [model]: { effortLevels: levels } },
          }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
        }));
        const db = new SqlitePersistenceAdapter(process.env.ANYCODE_DB_PATH!);
        try {
          await db.createSession({ id: "legacy", workspace: process.cwd(), model, mode: "build", connectionId: "legacy" });
          db.saveCoreSessionSelection("legacy", { model, effort: "medium", connectionId: "legacy" });
        } finally { await db.close(); }
        await import("./index.js");
      },
    });
    if (result.error !== null) throw result.error;
  } finally {
    vi.unstubAllGlobals();
    process.argv = argv;
    vi.resetModules();
  }
}, 30000);

it("sends the legacy GLM medium budget on a child turn", async () => {
  const model = "glm-5.3";
  const argv = process.argv;
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return anthropicResponse(model);
  }));
  try {
    const result = await bootHostInTempProfile(async ({ parent }) => {
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 5000 });
      port.send({ type: "ui_ready" });
      port.send({ type: "user_message", requestId: "child", text: "Run on the selected tier." });
      await vi.waitFor(() => expect(requests[0]).toMatchObject({
        model, output_config: { effort: "high" }, thinking: { type: "enabled", budget_tokens: 16_000 },
      }), { timeout: 5000 });
    }, {
      extraEnv: {
        ANYCODE_MODEL: model, ANYCODE_PROVIDER_ID: "z-ai", ANYCODE_BASE_URL: "https://api.z.ai/api/anthropic",
        ANYCODE_API_KEY: "test", ANYCODE_PROVIDER_TRANSPORT: "anthropic-messages",
        ANYCODE_EFFORT_LEVELS: JSON.stringify(["low", "medium", "high", "max"]), ANYCODE_REASONING_EFFORT: "medium",
      },
      boot: async () => {
        vi.resetModules();
        process.argv = [process.execPath, "host", "--session", "child", "--child-parent", "parent", "--child-spawn-call", "call", "--child-mode", "build"];
        await import("./index.js");
      },
    });
    if (result.error !== null) throw result.error;
  } finally {
    vi.unstubAllGlobals();
    process.argv = argv;
    vi.resetModules();
  }
}, 30000);

it("round-trips a saved legacy off tier through boot, the picker and the API", async () => {
  const argv = process.argv;
  const model = "custom-model";
  const result = await bootHostInTempProfile(async ({ parent }) => {
    const call = effortRequests(parent);
    const port = new FakePort();
    parent.emit("message", { ports: [port], data: {} });
    await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 5000 });
    port.send({ type: "ui_ready" });
    expect(await call("get_session_status")).toMatchObject({ appliedEffort: "off", supportedEfforts: ["off", "medium"] });
    expect(port.messages.find(m => m.type === "host_ready")).toMatchObject({ reasoningEffort: "off", availableEffortLevels: ["off", "medium"] });
    expect(await call("set_session_effort", { effort: "medium" })).toMatchObject({ ok: true });
    port.send({ type: "set_reasoning_effort", effort: "off" });
    await vi.waitFor(() => expect(port.messages).toContainEqual(expect.objectContaining({ type: "reasoning_effort_changed", effort: "off" })), { timeout: 5000 });
    expect(await call("set_session_effort", { effort: "off" })).toMatchObject({ ok: true, status: { appliedEffort: "off" } });
  }, {
    extraEnv: {
      ANYCODE_MODEL: model, ANYCODE_BASE_URL: "https://custom.example.test/v1", ANYCODE_API_KEY: "test",
      ANYCODE_CONNECTION_ID: "custom", ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions",
      ANYCODE_EFFORT_LEVELS: JSON.stringify(["off", "medium"]),
    },
    boot: async () => {
      vi.resetModules();
      process.argv = [process.execPath, "host", "--resume", "legacy-off"];
      const db = new SqlitePersistenceAdapter(process.env.ANYCODE_DB_PATH!);
      try {
        await db.createSession({ id: "legacy-off", workspace: process.cwd(), model, mode: "build", connectionId: "custom" });
        db.saveCoreSessionSelection("legacy-off", { model, effort: "off", connectionId: "custom" });
      } finally { await db.close(); }
      await import("./index.js");
    },
  }).finally(() => { process.argv = argv; vi.resetModules(); });
  if (result.error !== null) throw result.error;
}, 30000);


describe("host boot effort selection", () => {
  it("adjusts an unbound off override when switching from GLM-5.2 to GLM-5.3", async () => {
    // The profile inputs the fork must NOT see, captured for the cleanup checks.
    const ambient = {
      home: process.env.HOME,
      sessionId: process.env.ANYCODE_SESSION_ID,
      sessionWorkspace: process.env.ANYCODE_SESSION_WORKSPACE,
      proxy: Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, process.env[key]])),
    };
    let stampedSessionId: string | undefined;
    const result = await bootHostInTempProfile(
      async ({ parent, profile, requestShutdown, waitForStopped }) => {
        const port = new FakePort();
        parent.emit("message", { ports: [port], data: {} });
        await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
        port.send({ type: "ui_ready" });
        await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
        expect(port.messages.find((m) => m.type === "host_ready").reasoningEffort).toBe("off");
        expect(port.messages.find((m) => m.type === "host_ready")).not.toHaveProperty("reasoningEffortDefault");
        port.send({ type: "set_model", model: "glm-5.3" });
        await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed")).toBe(true));
        expect(port.messages.find((m) => m.type === "model_changed")).toMatchObject({ reasoningEffort: "low", effortAdjustment: { from: "off", to: "low" } });
        expect(port.messages.find((m) => m.type === "model_changed")).not.toHaveProperty("reasoningEffortDefault");
        // What the fork stamped into its own environment on this bare boot.
        stampedSessionId = process.env.ANYCODE_SESSION_ID;
        requestShutdown();
        expect(await waitForStopped(15000)).toBe(true);
        // Guard: the host wrote its session into the TEMP database (proves it never
        // fell back to the developer's real ~/.anycode/anycode.sqlite).
        expect(existsSync(profile.dbPath)).toBe(true);
        expect(statSync(profile.dbPath).size).toBeGreaterThan(0);
      },
      {
        tempPrefix: "anycode-effort-test-",
        extraEnv: {
          ANYCODE_MODEL: "glm-5.2",
          ANYCODE_BASE_URL: "https://api.z.ai/api/anthropic",
          ANYCODE_API_KEY: "test",
          ANYCODE_REASONING_EFFORT: "off",
        },
      },
    );

    if (result.error !== null) throw result.error;
    // The fork read the throwaway profile through the end of its teardown: the
    // scaffolding stops it before restoring anything, so a boot that outlives a
    // timed-out wait cannot be handed the developer's real environment.
    expect(result.stopped).toBe(true);
    expect(result.restored).toBe(true);
    expect(result.homeAtStop).toBe(result.profile.dir);
    // The session pair the fork created is gone again (this is the case that
    // matters: both keys are absent from the ambient environment).
    expect(stampedSessionId).toBeTruthy();
    expect(process.env.ANYCODE_SESSION_ID).toBe(ambient.sessionId);
    expect(process.env.ANYCODE_SESSION_WORKSPACE).toBe(ambient.sessionWorkspace);
    // The shell's environment is back, and nothing of the throwaway profile is left.
    expect(process.env.HOME).toBe(ambient.home);
    for (const key of PROXY_ENV_KEYS) expect(process.env[key]).toBe(ambient.proxy[key]);
    expect(existsSync(result.profile.dir)).toBe(false);
  }, 45_000);
});


it("pins an unpinned legacy host's live model settings to the connection that supplied its fork env", async () => {
  const settings = {
    version:2, provider:{activeConnectionId:"conn-source", connections:[{id:"conn-source", providerId:"z-ai", model:"glm-5.2", modelOverrides:{
      "glm-5.2":{contextWindowTokens:128000, reasoningEffort:"high"},
      "glm-5.3":{contextWindowTokens:64000, reasoningEffort:"low"},
    }}]}, tools:{}, permissions:{alwaysAllow:[]}, ui:{theme:"system"}, security:{allowWeakSecretStorage:false},
  };
  const result = await bootHostInTempProfile(async ({parent, profile}) => {
    const port = new FakePort();
    parent.emit("message", {ports:[port], data:{}});
    await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), {timeout:15000});
    port.send({type:"ui_ready"});
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
    expect(port.messages.find((m) => m.type === "host_ready").modelSettingsConnectionId).toBe("conn-source");
    settings.provider.activeConnectionId = "other-connection";
    writeFileSync(profile.settingsPath, JSON.stringify(settings));
    port.send({type:"set_model", model:"glm-5.3"});
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed")).toBe(true));
    expect(port.messages.find((m) => m.type === "model_changed")).toMatchObject({reasoningEffort:"low", contextUsage:{budgetTokens:48000}});
    settings.provider.connections[0]!.modelOverrides["glm-5.2"] = {contextWindowTokens:96000, reasoningEffort:"max"};
    writeFileSync(profile.settingsPath, JSON.stringify(settings));
    port.send({type:"set_model", model:"glm-5.2"});
    await vi.waitFor(() => expect(port.messages.filter((m) => m.type === "model_changed")).toHaveLength(2));
    expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({reasoningEffort:"max", contextUsage:{budgetTokens:72000}});
  }, {
    extraEnv:{ANYCODE_MODEL:"glm-5.2", ANYCODE_BASE_URL:"https://api.z.ai/api/anthropic", ANYCODE_API_KEY:"test",
      ANYCODE_MODEL_SETTINGS_CONNECTION_ID:"conn-source", ANYCODE_CONTEXT_WINDOW:"128000", ANYCODE_CONTEXT_WINDOW_MODEL:"glm-5.2", ANYCODE_CONTEXT_WINDOW_FROM_SETTINGS:"1",
      ANYCODE_REASONING_EFFORT:"high", ANYCODE_REASONING_EFFORT_MODEL:"glm-5.2"},
    boot:async () => { vi.resetModules(); writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify(settings)); await import("./index.js"); },
  });
  if (result.error !== null) throw result.error;
  expect(result.stopped).toBe(true);
}, 45000);


it.each([
  { model: "glm-5.3-flash", carried: "high", saved: undefined, expected: "high", adjustment: undefined },
  { model: "glm-5.3", carried: "high", saved: undefined, expected: "high", adjustment: undefined },
  { model: "glm-5.3", carried: "xhigh", saved: undefined, expected: "max", adjustment: { from: "xhigh", to: "max" } },
  { model: "glm-5.3", carried: "high", saved: "off", expected: "high", adjustment: undefined },
  { model: "glm-5.3", carried: "xhigh", saved: "low", expected: "low", adjustment: { from: "xhigh", to: "low" } },
])("resolves destination effort on $model with carried $carried and saved $saved", async ({ model, carried, saved, expected, adjustment }) => {
  const result = await bootHostInTempProfile(async ({ parent }) => {
    const port = new FakePort();
    parent.emit("message", { ports: [port], data: {} });
    await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
    port.send({ type: "ui_ready" });
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
    const ready = port.messages.find((m) => m.type === "host_ready");
    expect(ready.reasoningEffort).toBe(expected);
    expect(ready.availableEffortLevels).toContain(expected);
    expect(ready.effortAdjustment).toEqual(adjustment);
  }, {
    extraEnv: { ANYCODE_MODEL: model, ANYCODE_BASE_URL: "https://api.z.ai/api/anthropic", ANYCODE_API_KEY: "test", ANYCODE_MODEL_SETTINGS_CONNECTION_ID: "destination", ANYCODE_SWITCH_PRIOR_EFFORT: carried },
    boot: async () => {
      vi.resetModules();
      writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify({
        version: 2, provider: { activeConnectionId: "destination", connections: [{ id: "destination", providerId: "z-ai", model, ...(saved ? { modelOverrides: { [model]: { reasoningEffort: saved } } } : {}) }] },
        tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
      }));
      await import("./index.js");
    },
  });
  if (result.error !== null) throw result.error;
  expect(result.stopped).toBe(true);
}, 45000);

it("carries a selected high tier across a connection switch to Flash", async () => {
  let priorEffort: string | undefined;
  const source = await bootHostInTempProfile(async ({ parent }) => {
    const port = new FakePort();
    parent.emit("message", { ports: [port], data: {} });
    await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
    port.send({ type: "ui_ready" });
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
    port.send({ type: "set_reasoning_effort", effort: "high" });
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "reasoning_effort_changed" && m.effort === "high")).toBe(true));
    priorEffort = port.messages.filter((m) => m.type === "reasoning_effort_changed").at(-1).effort;
  }, { extraEnv: { ANYCODE_MODEL: "glm-5.2", ANYCODE_BASE_URL: "https://api.z.ai/api/anthropic", ANYCODE_API_KEY: "test" }, boot: async () => { vi.resetModules(); await import("./index.js"); } });
  if (source.error !== null) throw source.error;
  expect(priorEffort).toBe("high");
  if (priorEffort === undefined) throw new Error("source effort was not acknowledged");
  const destination = await bootHostInTempProfile(async ({ parent }) => {
    const port = new FakePort();
    parent.emit("message", { ports: [port], data: {} });
    await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
    port.send({ type: "ui_ready" });
    await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
    expect(port.messages.find((m) => m.type === "host_ready")).toMatchObject({ model: "glm-5.3-flash", reasoningEffort: "high" });
  }, { extraEnv: { ANYCODE_MODEL: "glm-5.3-flash", ANYCODE_BASE_URL: "https://api.z.ai/api/anthropic", ANYCODE_API_KEY: "test", ANYCODE_SWITCH_PRIOR_EFFORT: priorEffort }, boot: async () => { vi.resetModules(); await import("./index.js"); } });
  if (destination.error !== null) throw destination.error;
  expect(destination.stopped).toBe(true);
}, 45000);
for (const [resumed, initialModel] of [[false, "both"], [false, "onlyMax"], [true, "both"]] as const) {
  it(`resolves child effort across ${resumed ? "durable resume" : "fresh boot"} on ${initialModel}, switches and settings refresh`, async () => {
    const requests: any[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const input = JSON.parse(body);
        // Title generation runs concurrently and has no turn effort. Keep it
        // out of the turn request sequence regardless of scheduling order.
        if (input.max_tokens !== 32) requests.push(input);
        const base = { id: "fixture", object: "chat.completion.chunk", created: 0, model: input.model };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No fixture address");
    const settings = { version: 2, provider: { activeConnectionId: "conn", connections: [{ id: "conn", providerId: "custom:fixture", model: "both", modelCapabilities: {
      both: { reasoning: true, effortLevels: ["xhigh", "max"] }, onlyMax: { reasoning: true, effortLevels: ["max"] },
    } }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false } };
    const oldArgv = process.argv;
    try {
      process.argv = [process.execPath, "host", ...(resumed ? ["--resume", "effort-child"] : ["--session", "effort-child", "--child-parent", "parent", "--child-spawn-call", "call", "--child-mode", "build"])];
      const result = await bootHostInTempProfile(async ({ parent, profile }) => {
        const port = new FakePort();
        parent.emit("message", { ports: [port], data: {} });
        await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
        port.send({ type: "ui_ready" });
        await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
        expect(port.messages.find((m) => m.type === "host_ready").reasoningEffort).toBe(initialModel === "both" ? "xhigh" : "max");
        if (!resumed) {
          port.send({ type: "set_model", model: "both" });
          await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed" && m.model === "both")).toBe(true));
          expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "xhigh" });
          port.send({ type: "set_model", model: "onlyMax" });
          await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed" && m.model === "onlyMax")).toBe(true));
          expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "max" });
          settings.provider.connections[0]!.modelCapabilities.onlyMax.effortLevels = ["xhigh", "max"];
          writeFileSync(profile.settingsPath, JSON.stringify(settings));
          port.send({ type: "user_message", requestId: "refresh", text: "hello" });
          await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 15000 });
          expect(requests.at(-1).reasoning_effort).toBe("xhigh");
          expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "xhigh" });
          return;
        }
        port.send({ type: "user_message", requestId: "one", text: "hello" });
        await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1), { timeout: 15000 });
        expect(requests[0].reasoning_effort).toBe("xhigh");
        await vi.waitFor(() => expect(port.messages.some((m) => m.type === "agent_event" && m.event?.type === "loop_end")).toBe(true), { timeout: 15000 });
        port.send({ type: "set_model", model: "onlyMax" });
        await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed" && m.model === "onlyMax")).toBe(true));
        expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "max" });
        const beforeSecond = requests.length;
        port.send({ type: "user_message", requestId: "two", text: "hello again" });
        await vi.waitFor(() => expect(requests.length).toBeGreaterThan(beforeSecond), { timeout: 15000 });
        expect(requests.at(-1).reasoning_effort).toBe("max");
        settings.provider.connections[0]!.modelCapabilities.onlyMax.effortLevels = ["xhigh", "max"];
        writeFileSync(profile.settingsPath, JSON.stringify(settings));
        await vi.waitFor(() => expect(port.messages.filter((m) => m.type === "agent_event" && m.event?.type === "loop_end").length).toBeGreaterThanOrEqual(2), { timeout: 15000 });
        const beforeThird = requests.length;
        port.send({ type: "user_message", requestId: "three", text: "refresh" });
        await vi.waitFor(() => expect(requests.length).toBeGreaterThan(beforeThird), { timeout: 15000 });
        expect(requests.at(-1).reasoning_effort).toBe("xhigh");
        expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "xhigh" });
      }, {
        extraEnv: { ANYCODE_MODEL: initialModel, ANYCODE_BASE_URL: `http://127.0.0.1:${address.port}/v1`, ANYCODE_API_KEY: "test", ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions", ANYCODE_MODEL_SETTINGS_CONNECTION_ID: "conn", ANYCODE_REASONING_EFFORT: "xhigh" },
        boot: async () => {
          vi.resetModules();
          writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify(settings));
          if (resumed) {
            const db = new SqlitePersistenceAdapter(process.env.ANYCODE_DB_PATH!);
            await db.createSession({ id: "effort-child", workspace: process.cwd(), model: "both", mode: "build", parentSessionId: "parent", spawnToolCallId: "call" });
            await db.close();
          }
          await import("./index.js");
        },
      });
      if (result.error !== null) throw result.error;
      expect(result.stopped).toBe(true);
    } finally {
      process.argv = oldArgv;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60000);
}

it("uses declared child effort levels over live capabilities at boot, switch, and refresh", async () => {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const input = JSON.parse(body);
      if (input.max_tokens !== 32) requests.push(input);
      const base = { id: "fixture", object: "chat.completion.chunk", created: 0, model: input.model };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  const settings = {
    version: 2, provider: { activeConnectionId: "conn", connections: [{
      id: "conn", providerId: "custom:fixture", model: "both",
      modelCapabilities: {
        both: { reasoning: true, effortLevels: ["max"] },
        onlyMax: { reasoning: true, effortLevels: ["xhigh", "max"] },
      },
      modelOverrides: {
        both: { effortLevels: ["xhigh", "max"] },
        onlyMax: { effortLevels: ["max"] },
      },
    }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
  };
  const oldArgv = process.argv;
  try {
    process.argv = [process.execPath, "host", "--resume", "declared-child"];
    const result = await bootHostInTempProfile(async ({ parent, profile }) => {
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
      port.send({ type: "ui_ready" });
      await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
      expect(port.messages.find((m) => m.type === "host_ready").reasoningEffort).toBe("xhigh");

      const beforeBoot = requests.length;
      port.send({ type: "user_message", requestId: "boot", text: "hello" });
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(beforeBoot), { timeout: 15000 });
      expect(requests.at(-1)).toMatchObject({ model: "both", reasoning_effort: "xhigh" });
      await vi.waitFor(() => expect(port.messages.filter((m) => m.type === "agent_event" && m.event?.type === "loop_end").length).toBeGreaterThanOrEqual(1), { timeout: 15000 });

      port.send({ type: "set_model", model: "onlyMax" });
      await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed" && m.model === "onlyMax")).toBe(true));
      expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "max" });
      const beforeSwitch = requests.length;
      port.send({ type: "user_message", requestId: "switch", text: "hello again" });
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(beforeSwitch), { timeout: 15000 });
      expect(requests.at(-1)).toMatchObject({ model: "onlyMax", reasoning_effort: "max" });
      await vi.waitFor(() => expect(port.messages.filter((m) => m.type === "agent_event" && m.event?.type === "loop_end").length).toBeGreaterThanOrEqual(2), { timeout: 15000 });

      settings.provider.connections[0]!.modelOverrides.onlyMax.effortLevels = ["xhigh", "max"];
      settings.provider.connections[0]!.modelCapabilities.onlyMax.effortLevels = ["max"];
      writeFileSync(profile.settingsPath, JSON.stringify(settings));
      const beforeRefresh = requests.length;
      port.send({ type: "user_message", requestId: "refresh", text: "refresh" });
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(beforeRefresh), { timeout: 15000 });
      expect(requests.at(-1)).toMatchObject({ model: "onlyMax", reasoning_effort: "xhigh" });
      expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ selectedReasoningEffort: "xhigh", reasoningEffort: "xhigh" });
    }, {
      extraEnv: { ANYCODE_MODEL: "both", ANYCODE_BASE_URL: `http://127.0.0.1:${address.port}/v1`, ANYCODE_API_KEY: "test", ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions", ANYCODE_MODEL_SETTINGS_CONNECTION_ID: "conn", ANYCODE_REASONING_EFFORT: "xhigh" },
      boot: async () => {
        vi.resetModules();
        writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify(settings));
        const db = new SqlitePersistenceAdapter(process.env.ANYCODE_DB_PATH!);
        await db.createSession({ id: "declared-child", workspace: process.cwd(), model: "both", mode: "build", parentSessionId: "parent", spawnToolCallId: "call" });
        await db.close();
        await import("./index.js");
      },
    });
    if (result.error !== null) throw result.error;
    expect(result.stopped).toBe(true);
  } finally {
    process.argv = oldArgv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);

it("refreshes declared effort levels before a child switches models", async () => {
  const settings = {
    version: 2, provider: { activeConnectionId: "conn", connections: [{
      id: "conn", providerId: "custom:fixture", model: "source",
      modelOverrides: {
        source: { effortLevels: ["xhigh", "max"] },
        destination: { effortLevels: ["max"] },
      },
    }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false },
  };
  const oldArgv = process.argv;
  try {
    process.argv = [process.execPath, "host", "--session", "switch-child", "--child-parent", "parent", "--child-spawn-call", "call", "--child-mode", "build"];
    const result = await bootHostInTempProfile(async ({ parent, profile }) => {
      const port = new FakePort();
      parent.emit("message", { ports: [port], data: {} });
      await vi.waitFor(() => expect(port.listenerCount("message")).toBeGreaterThan(0), { timeout: 15000 });
      port.send({ type: "ui_ready" });
      await vi.waitFor(() => expect(port.messages.some((m) => m.type === "host_ready")).toBe(true));
      expect(port.messages.find((m) => m.type === "host_ready").reasoningEffort).toBe("xhigh");
      settings.provider.connections[0]!.modelOverrides.destination.effortLevels = ["xhigh", "max"];
      writeFileSync(profile.settingsPath, JSON.stringify(settings));
      port.send({ type: "set_model", model: "destination" });
      await vi.waitFor(() => expect(port.messages.some((m) => m.type === "model_changed" && m.model === "destination")).toBe(true));
      expect(port.messages.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({
        selectedReasoningEffort: "xhigh", reasoningEffort: "xhigh", availableEffortLevels: ["xhigh", "max"],
      });
    }, {
      extraEnv: { ANYCODE_MODEL: "source", ANYCODE_BASE_URL: "http://127.0.0.1:12345/v1", ANYCODE_API_KEY: "test", ANYCODE_PROVIDER_TRANSPORT: "openai-chat-completions", ANYCODE_MODEL_SETTINGS_CONNECTION_ID: "conn", ANYCODE_REASONING_EFFORT: "xhigh" },
      boot: async () => {
        vi.resetModules();
        writeFileSync(process.env.ANYCODE_SETTINGS_PATH!, JSON.stringify(settings));
        await import("./index.js");
      },
    });
    if (result.error !== null) throw result.error;
    expect(result.stopped).toBe(true);
  } finally {
    process.argv = oldArgv;
  }
}, 45000);
