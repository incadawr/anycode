import { afterEach, expect, it, vi } from "vitest";
import { MessageChannel, type MessagePort as NodeMessagePort } from "node:worker_threads";
import { SessionPermissionRules, SqlitePersistenceAdapter } from "@anycode/core";
import type { HostToUiMessage, UiToHostMessage } from "../shared/protocol.js";
import { IpcPermissionBroker } from "./permission-broker.js";
import { Outbound, Session } from "./session.js";
import { createNativeCodexSession, resumeNativeCodexSession, type CodexEngine } from "./engines/codex/codex-engine.js";
import { FakeAppServer } from "./engines/codex/test-app-server.js";
import { RuntimeSessionHistory } from "./runtime-session-history.js";
import { MemFs, nodeWirePort } from "./test-harness.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function bind(engine: CodexEngine, database?: SqlitePersistenceAdapter) {
  const channel = new MessageChannel();
  const received: HostToUiMessage[] = [];
  channel.port1.on("message", (value: HostToUiMessage) => received.push(value));
  channel.port1.start();
  const outbound = new Outbound();
  const session = new Session({ outbound, engine, engineSettings: engine,
    broker: new IpcPermissionBroker(message => outbound.emit(message)), fs: new MemFs(),
    workspace: "/work", model: "gpt-5.6-sol", sessionId: "speed", rules: new SessionPermissionRules(),
    ...(database ? { persistence: { touch: (patch) => database.touchSession("speed", patch) }, runtimeHistory: new RuntimeSessionHistory(database, "speed") } : {}) });
  session.bindPort(nodeWirePort(channel.port2 as NodeMessagePort));
  cleanup.push(() => { channel.port1.close(); channel.port2.close(); });
  const send = (message: UiToHostMessage) => channel.port1.postMessage(message);
  return { session, received, send };
}

async function start(server: FakeAppServer) {
  server.threadEcho.model = "gpt-5.6-sol";
  const connected = await createNativeCodexSession(server, "/work");
  server.threadId = connected.engine.threadId;
  return connected.engine;
}

function initialize(database: SqlitePersistenceAdapter, engine: CodexEngine) {
  const state = database.ensureRuntimeSession("speed");
  const snapshot = engine.snapshot();
  const settings = { model: snapshot.model, mode: snapshot.activePresetId,
    ...(snapshot.effort !== undefined ? { effort: snapshot.effort } : {}),
    ...(snapshot.fast !== undefined ? { fast: snapshot.fast } : {}) };
  database.updateRuntimeSettings("speed", state.activeSegmentId, settings, settings, false, null);
}

it("applies a mid-turn speed choice before an automatically queued next turn and acknowledges it", async () => {
  const server = new FakeAppServer();
  server.threadEcho.serviceTier = "default";
  const engine = await start(server);
  const ui = bind(engine);
  ui.send({ type: "ui_ready" });
  ui.send({ type: "user_message", requestId: "a", text: "first" });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(1));
  ui.send({ type: "set_engine_fast", fast: true });
  await vi.waitFor(() => expect(ui.received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "pending", fast: true })));
  ui.send({ type: "user_message", requestId: "b", text: "next", fromQueue: true });
  ui.send({ type: "ui_ready" });
  await vi.waitFor(() => expect(ui.received.filter(message => message.type === "host_ready")).toHaveLength(2));
  expect(server.turnStartParams()[0]).not.toHaveProperty("serviceTier");
  server.completeTurn("completed");
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(2));
  expect(server.turnStartParams()[1]).toHaveProperty("serviceTier", "fast");
  await vi.waitFor(() => expect(ui.received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "applied", fast: true })));
  expect(engine.pendingSnapshot()).toBeNull();
  server.completeTurn("completed");
  await ui.session.shutdown();
});

it.each(["flex", undefined])("double toggle cancels the pending override for tier %s", async tier => {
  const server = new FakeAppServer();
  server.threadEcho.serviceTier = tier;
  const engine = await start(server);
  const database = new SqlitePersistenceAdapter(":memory:");
  await database.createSession({ id: "speed", workspace: "/work", model: "gpt-5.6-sol", mode: "build", engineId: "codex" });
  initialize(database, engine);
  const ui = bind(engine, database);
  ui.send({ type: "ui_ready" });
  ui.send({ type: "user_message", requestId: "a", text: "first" });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(1));
  ui.send({ type: "set_engine_fast", fast: true });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBe(true));
  ui.send({ type: "set_engine_fast", fast: false });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBeUndefined());
  server.completeTurn("completed");
  ui.send({ type: "user_message", requestId: "b", text: "next", fromQueue: true });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(2));
  expect(server.turnStartParams()[1]).not.toHaveProperty("serviceTier");
  server.completeTurn("completed");
  await ui.session.shutdown();
  await database.close();
});

it.each([true, false])("restores a pending Fast choice %s after host restart", async fast => {
  const server = new FakeAppServer();
  server.threadEcho.serviceTier = fast ? "default" : "priority";
  const engine = await start(server);
  const database = new SqlitePersistenceAdapter(":memory:");
  await database.createSession({ id: "speed", workspace: "/work", model: "gpt-5.6-sol", mode: "build", engineId: "codex" });
  initialize(database, engine);
  const ui = bind(engine, database);
  ui.send({ type: "ui_ready" });
  ui.send({ type: "user_message", requestId: "a", text: "first" });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(1));
  ui.send({ type: "set_engine_fast", fast });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBe(fast));
  const state = database.loadRuntimeSession("speed")!;
  const active = state.segments.find(segment => segment.id === state.activeSegmentId)!;
  expect(active.selected.fast).toBe(fast);
  expect(active.applied.fast).toBe(!fast);
  ui.session.closeAdmissions();
  await engine.dispose("session-close");
  await ui.session.shutdown();
  const row = (await database.getRootSession("speed"))!;
  const restartedServer = new FakeAppServer();
  restartedServer.threadEcho.model = "gpt-5.6-sol";
  restartedServer.threadEcho.serviceTier = server.threadEcho.serviceTier;
  const resumed = await resumeNativeCodexSession(restartedServer, "/work", "persisted-thread", undefined, undefined,
    { model: row.model, fast: row.codexFast, origin: "persisted" });
  resumed.engine.restoreAppliedSettings(active.applied);
  restartedServer.threadId = resumed.engine.threadId;
  const resumedUi = bind(resumed.engine, database);
  resumedUi.send({ type: "ui_ready" });
  resumedUi.send({ type: "user_message", requestId: "resume", text: "next" });
  await vi.waitFor(() => expect(restartedServer.turnStartParams()).toHaveLength(1));
  expect(restartedServer.turnStartParams()[0]).toHaveProperty("serviceTier", fast ? "fast" : "default");
  restartedServer.completeTurn("completed");
  await resumedUi.session.shutdown();
  await database.close();
});

it("does not persist a cancelled full-access selection when Fast changes mid-turn", async () => {
  const server = new FakeAppServer();
  server.threadEcho.serviceTier = "default";
  const engine = await start(server);
  const database = new SqlitePersistenceAdapter(":memory:");
  await database.createSession({ id: "speed", workspace: "/work", model: "gpt-5.6-sol", mode: "build", engineId: "codex" });
  initialize(database, engine);
  const ui = bind(engine, database);
  ui.send({ type: "ui_ready" });
  ui.send({ type: "user_message", requestId: "a", text: "first" });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(1));
  ui.send({ type: "set_engine_preset", presetId: "full-access" });
  await vi.waitFor(() => expect(ui.received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "pending", activePresetId: "full-access" })));
  ui.send({ type: "set_engine_effort", effort: "medium" });
  await vi.waitFor(() => expect(ui.received.at(-1)).toMatchObject({ type: "engine_settings_changed", state: "pending", effort: "medium" }));
  ui.send({ type: "set_engine_fast", fast: true });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBe(true));
  ui.send({ type: "set_engine_preset", presetId: "ask" });
  await vi.waitFor(() => expect(ui.received.at(-1)).toMatchObject({ type: "engine_settings_changed", state: "pending", activePresetId: "ask", fast: true }));
  ui.session.closeAdmissions();
  await engine.dispose("session-close");
  await ui.session.shutdown();
  const row = (await database.getRootSession("speed"))!;
  expect(row.mode).toBe("ask");
  const state = database.loadRuntimeSession("speed")!;
  const active = state.segments.find(segment => segment.id === state.activeSegmentId)!;
  expect(active.selected.mode).toBe("ask");
  expect(active.selected.effort).toBe("high");
  const next = new FakeAppServer();
  next.threadEcho.model = "gpt-5.6-sol";
  next.threadEcho.serviceTier = "default";
  const resumed = await resumeNativeCodexSession(next, "/work", "persisted-thread", undefined, undefined,
    { model: row.model, presetId: row.mode, fast: row.codexFast, origin: "persisted" });
  resumed.engine.restoreAppliedSettings(active.applied);
  next.threadId = resumed.engine.threadId;
  const resumedUi = bind(resumed.engine, database);
  resumedUi.send({ type: "ui_ready" });
  resumedUi.send({ type: "user_message", requestId: "resume", text: "next" });
  await vi.waitFor(() => expect(next.turnStartParams()).toHaveLength(1));
  expect(next.turnStartParams()[0]).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" }, serviceTier: "fast" });
  next.completeTurn("completed");
  await resumedUi.session.shutdown();
  await database.close();
});

it.each(["default", "priority"])("keeps inherited %s unpinned after cancellation, runtime write and restart", async tier => {
  const server = new FakeAppServer();
  server.threadEcho.serviceTier = tier;
  const engine = await start(server);
  const database = new SqlitePersistenceAdapter(":memory:");
  await database.createSession({ id: "speed", workspace: "/work", model: "gpt-5.6-sol", mode: "build", engineId: "codex" });
  initialize(database, engine);
  const ui = bind(engine, database);
  ui.send({ type: "ui_ready" });
  ui.send({ type: "user_message", requestId: "a", text: "first" });
  await vi.waitFor(() => expect(server.turnStartParams()).toHaveLength(1));
  const inherited = tier === "priority";
  ui.send({ type: "set_engine_fast", fast: !inherited });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBe(!inherited));
  ui.send({ type: "set_engine_fast", fast: inherited });
  await vi.waitFor(async () => expect((await database.getRootSession("speed"))?.codexFast).toBeUndefined());
  server.completeTurn("completed");
  await vi.waitFor(() => expect(ui.received).toContainEqual(expect.objectContaining({ type: "agent_event", event: expect.objectContaining({ type: "loop_end" }) })));
  ui.send({ type: "set_engine_effort", effort: "medium" });
  await vi.waitFor(() => expect(ui.received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "pending", effort: "medium" })));
  expect((await database.getRootSession("speed"))?.codexFast).toBeUndefined();
  await ui.session.shutdown();
  const row = (await database.getRootSession("speed"))!;
  expect(row.codexFast).toBeUndefined();
  const state = database.loadRuntimeSession("speed")!;
  const active = state.segments.find(segment => segment.id === state.activeSegmentId)!;
  const next = new FakeAppServer();
  next.threadEcho.model = "gpt-5.6-sol";
  next.threadEcho.serviceTier = tier;
  const resumed = await resumeNativeCodexSession(next, "/work", "persisted-thread", undefined, undefined,
    { model: row.model, presetId: row.mode, origin: "persisted" });
  resumed.engine.restoreAppliedSettings(active.applied);
  next.threadId = resumed.engine.threadId;
  const resumedUi = bind(resumed.engine, database);
  resumedUi.send({ type: "ui_ready" });
  resumedUi.send({ type: "user_message", requestId: "resume", text: "next" });
  await vi.waitFor(() => expect(next.turnStartParams()).toHaveLength(1));
  expect(next.turnStartParams()[0]).not.toHaveProperty("serviceTier");
  next.completeTurn("completed");
  await resumedUi.session.shutdown();
  await database.close();
});
