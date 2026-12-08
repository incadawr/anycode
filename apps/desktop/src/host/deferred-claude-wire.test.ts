import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@anycode/core/communication-mcp";
import { startCommunicationServer } from "../main/communication-server.js";
import { expect, it } from "vitest";
import { MessageChannel, type MessagePort as NodeMessagePort } from "node:worker_threads";
import { SessionPermissionRules } from "@anycode/core";
import type { HostToUiMessage, UiToHostMessage } from "../shared/protocol.js";
import { IpcPermissionBroker } from "./permission-broker.js";
import { Outbound, Session } from "./session.js";
import { ClaudeEngine, type ClaudeTransport } from "./engines/claude/claude-engine.js";
import { ClaudeModelCatalog } from "./engines/claude/models.js";
import { findClaudePreset } from "./engines/claude/presets.js";
import { ClaudeSettingsSeam } from "./engines/claude/settings-seam.js";
import type { ClaudeStreamMessage } from "./engines/claude/protocol.js";
import { MemFs, nodeWirePort } from "./test-harness.js";

class Transport implements ClaudeTransport {
  readonly inputs: Array<{ input: string | unknown[]; effort: string | undefined }> = [];
  readonly controls: Array<{ subtype: string; request?: Record<string, unknown> }> = [];
  readonly quotaRequests: Array<{ subtype: string; request?: Record<string, unknown> }> = [];
  effort: string | undefined;
  private pendingControls: Array<{ request?: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  private queue: ClaudeStreamMessage[] = [];
  private waiter: ((result: IteratorResult<ClaudeStreamMessage>) => void) | undefined;
  async initialize() { return { commands: [], models: [], account: { tokenSource: "oauth" } }; }
  controlRequest<T>(subtype: string, request?: Record<string, unknown>): Promise<T> {
    if (subtype === "get_usage") {
      this.quotaRequests.push({ subtype, request });
      // Keep quota pending throughout the test: settings acknowledgements and
      // the following user input must not depend on this background request.
      return new Promise<T>(() => {});
    }
    this.controls.push({ subtype, request });
    return new Promise((resolve, reject) => { this.pendingControls.push({ request, resolve: (value) => resolve(value as T), reject }); });
  }
  acceptControl(): void {
    const control = this.pendingControls.shift();
    if (!control) throw new Error("no control request");
    const settings = control.request?.settings as { effortLevel?: string } | undefined;
    if (settings?.effortLevel !== undefined) this.effort = settings.effortLevel;
    control.resolve({});
  }
  rejectControl(): void {
    const control = this.pendingControls.shift();
    if (!control) throw new Error("no control request");
    control.reject(new Error("rejected"));
  }
  async getContextUsage(): Promise<Record<string, unknown>> { return {}; }
  async interrupt() { return { stillQueued: [] }; }
  sendUserMessage(input: string | unknown[]): void { this.inputs.push({ input, effort: this.effort }); }
  finish(): void {
    const value = { type: "result", subtype: "success", terminal_reason: "completed" } as unknown as ClaudeStreamMessage;
    if (this.waiter) { const waiter = this.waiter; this.waiter = undefined; waiter({ value, done: false }); }
    else this.queue.push(value);
  }
  notifications(): AsyncIterable<ClaudeStreamMessage> {
    return { [Symbol.asyncIterator]: () => ({ next: () => {
      const value = this.queue.shift();
      return value ? Promise.resolve({ value, done: false }) : new Promise((resolve) => { this.waiter = resolve; });
    } }) };
  }
  async close(): Promise<void> {}
}

it("waits for Claude's acknowledged effort control before sending the next input", async () => {
  const transport = new Transport();
  const catalog = ClaudeModelCatalog.fromInitialize([
    { value: "model-a", supportsEffort: true, supportedEffortLevels: ["medium", "high", "xhigh"] },
    { value: "plain" },
  ]);
  const engine = new ClaudeEngine(transport, "session", undefined, { catalog, model: "model-a", preset: findClaudePreset("ask")!, effortsByModel: new Map(), notices: [] });
  const seam = new ClaudeSettingsSeam(engine);
  const channel = new MessageChannel();
  const received: HostToUiMessage[] = [];
  channel.port1.on("message", (message: HostToUiMessage) => received.push(message));
  channel.port1.start();
  const outbound = new Outbound();
  const session = new Session({ outbound, engine, engineSettings: seam, broker: new IpcPermissionBroker((message) => outbound.emit(message)), fs: new MemFs(), workspace: "/work", model: "model-a", sessionId: "session", rules: new SessionPermissionRules() });
  session.bindPort(nodeWirePort(channel.port2 as NodeMessagePort));
  const send = (message: UiToHostMessage) => channel.port1.postMessage(message);
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  try {
    send({ type: "ui_ready" });
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    send({ type: "set_engine_effort", effort: "high" });
    send({ type: "set_engine_effort", effort: "xhigh" });
    send({ type: "set_engine_effort", effort: "unsupported" });
    await settle();
    expect(transport.controls).toHaveLength(0);
    expect(received).toContainEqual(expect.objectContaining({ type: "mode_change_rejected" }));
    expect(received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "pending", effort: "xhigh" }));
    transport.finish();
    await settle();
    expect(transport.quotaRequests).toEqual([{ subtype: "get_usage", request: {} }]);
    expect(transport.controls).toEqual([{ subtype: "apply_flag_settings", request: { settings: { effortLevel: "xhigh" } } }]);
    send({ type: "ui_ready" });
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.inputs).toHaveLength(2);
    expect(transport.inputs[1]?.effort).toBe("xhigh");
    expect(received).toContainEqual(expect.objectContaining({ type: "engine_settings_changed", state: "applied", effort: "xhigh" }));
    transport.finish();
    await settle();
    send({ type: "set_model", model: "plain" });
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_model", request: { model: "plain" } });
    transport.acceptControl();
    await settle();
    send({ type: "user_message", requestId: "c", text: "third" });
    await settle();
    const controls = transport.controls.length;
    send({ type: "set_engine_effort", effort: "high" });
    await settle();
    expect(transport.controls).toHaveLength(controls);
    expect(received).toContainEqual(expect.objectContaining({ type: "mode_change_rejected", reason: expect.stringContaining("plain") }));
    transport.finish();
    await settle();
  } finally { channel.port1.close(); channel.port2.close(); await session.shutdown(); }
});

async function wireFixture() {
  const transport = new Transport();
  const catalog = ClaudeModelCatalog.fromInitialize([
    { value: "model-a", supportsEffort: true, supportedEffortLevels: ["medium", "high", "xhigh"] },
    { value: "model-b", supportsEffort: true, supportedEffortLevels: ["medium", "high", "xhigh"] },
  ]);
  const engine = new ClaudeEngine(transport, "session", undefined, { catalog, model: "model-a", preset: findClaudePreset("ask")!, effortsByModel: new Map(), notices: [] });
  const channel = new MessageChannel();
  const received: HostToUiMessage[] = [];
  channel.port1.on("message", (message: HostToUiMessage) => received.push(message));
  channel.port1.start();
  const outbound = new Outbound();
  const session = new Session({ outbound, engine, engineSettings: new ClaudeSettingsSeam(engine), broker: new IpcPermissionBroker((message) => outbound.emit(message)), fs: new MemFs(), workspace: "/work", model: "model-a", sessionId: "session", rules: new SessionPermissionRules() });
  session.bindPort(nodeWirePort(channel.port2 as NodeMessagePort));
  const send = (message: UiToHostMessage) => channel.port1.postMessage(message);
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  const close = async () => { channel.port1.close(); channel.port2.close(); await session.shutdown(); };
  send({ type: "ui_ready" });
  return { transport, received, send, settle, close, session };
}

it("holds the next Claude input until a deferred preset is acknowledged", async () => {
  const { transport, send, settle, close, session } = await wireFixture();
  try {
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    send({ type: "set_engine_preset", presetId: "workspace" });
    await settle();
    expect(session.communicationStatus()).toMatchObject({ mode: "ask", pendingMode: "workspace" });
    expect(transport.controls).toHaveLength(0);
    transport.finish();
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "acceptEdits" } });
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.inputs).toHaveLength(2);
    expect(session.communicationStatus().mode).toBe("workspace");
    transport.finish();
    await settle();
  } finally { await close(); }
});

it("rejects UI preset changes while the workspace is relocating", async () => {
  const { transport, send, settle, close, session, received } = await wireFixture();
  try {
    (session as unknown as { relocating: boolean }).relocating = true;
    send({ type: "set_engine_preset", presetId: "read-only" });
    await settle();
    expect(received).toContainEqual(expect.objectContaining({ type: "mode_change_rejected", reason: expect.stringContaining("relocation") }));
    expect(session.communicationStatus()).not.toHaveProperty("pendingMode");
    expect(transport.controls).toHaveLength(0);
  } finally { await close(); }
});

it("defers an MCP narrowing until the next Claude input", async () => {
  const { transport, send, settle, close, session } = await wireFixture();
  const dir = await mkdtemp(join(tmpdir(), "anycode-mcp-claude-"));
  const manager = { listTabs: () => [{ sessionId: "session", workspace: dir, state: "running", pid: 1 }], communicationRequest: async (_id: string, op: string, payload?: unknown) => op === "set_session_options" ? session.communicationSetOptions(payload as { mode?: unknown }) : session.communicationStatus() };
  const service = await startCommunicationServer({ manager, userData: dir, config: { workspaces: [dir], discoveryFile: join(dir, "endpoint.json") } });
  const discovery = JSON.parse(await readFile(service.discoveryFile, "utf8")) as { url: string; token: string };
  const client = new Client({ name: "native-options-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
  const set = (mode: string) => client.callTool({ name: "set_session_options", arguments: { sessionId: "session", mode } });
  const content = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;
  try {
    expect(content(await set("workspace"))).toContain("not_allowed");
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    expect(content(await set("workspace"))).toContain("not_allowed");
    expect(JSON.parse(content(await set("read-only")))).toMatchObject({ result: "pending", status: { mode: "ask", pendingMode: "read-only" } });
    expect(transport.controls).toHaveLength(0);
    transport.finish();
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "plan" } });
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.inputs).toHaveLength(2);
    expect(session.communicationStatus().mode).toBe("read-only");
    transport.finish();
    await settle();
  } finally { await client.close(); await service.close(); await rm(dir, { recursive: true, force: true }); await close(); }
});

it("only configures a broader first-turn Claude preset with project authorization", async () => {
  const { transport, settle, close, session } = await wireFixture();
  try {
    expect(await session.communicationSetMode("workspace")).toMatchObject({ ok: false, reason: "not_allowed" });
    const pending = session.communicationSetMode("workspace", true);
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "acceptEdits" } });
    transport.acceptControl();
    expect(await pending).toMatchObject({ ok: true, status: { mode: "workspace" } });
  } finally { await close(); }
});

it("permits authorized Claude widening idle and at the next turn boundary", async () => {
  const { transport, send, settle, close, session } = await wireFixture();
  try {
    expect(await session.communicationSetOptions({ mode: "workspace" })).toMatchObject({ ok: false, reason: "not_allowed" });
    const idle = session.communicationSetOptions({ mode: "workspace", allowEscalation: true });
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "acceptEdits" } });
    expect(await session.communicationSetOptions({ mode: "workspace", allowEscalation: true })).toMatchObject({ ok: false, reason: "not_ready" });
    transport.acceptControl();
    expect(await idle).toMatchObject({ ok: true, result: "applied", status: { mode: "workspace" } });
    const narrow = session.communicationSetOptions({ mode: "read-only" });
    await settle();
    transport.acceptControl();
    expect(await narrow).toMatchObject({ ok: true });
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    expect(await session.communicationSetOptions({ mode: "workspace", allowEscalation: true })).toMatchObject({ ok: true, result: "pending", status: { mode: "read-only", pendingMode: "workspace" } });
    transport.finish();
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "acceptEdits" } });
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.inputs).toHaveLength(2);
    expect(session.communicationStatus().mode).toBe("workspace");
    transport.finish();
    await settle();
  } finally { await close(); }
});

it("does not let MCP undo a queued UI narrowing during a turn", async () => {
  const { transport, send, settle, close, session } = await wireFixture();
  try {
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    send({ type: "set_engine_preset", presetId: "read-only" });
    await settle();
    expect(await session.communicationSetOptions({ mode: "ask" })).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(session.communicationStatus()).toMatchObject({ mode: "ask", pendingMode: "read-only" });
    transport.finish();
    await settle();
    expect(transport.controls.at(-1)).toEqual({ subtype: "set_permission_mode", request: { mode: "plan" } });
    transport.acceptControl();
    await settle();
  } finally { await close(); }
});

it("does not let MCP undo an unacknowledged idle UI narrowing", async () => {
  const { transport, send, settle, close, session } = await wireFixture();
  try {
    send({ type: "set_engine_preset", presetId: "read-only" });
    await settle();
    expect(await session.communicationSetOptions({ mode: "ask" })).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(transport.controls).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(session.communicationStatus().mode).toBe("read-only");
  } finally { await close(); }
});

it("hands out the session reference only for a known task of this Claude session", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  const task = { type: "claude_background_task" as const, taskId: "task", toolCallId: "tool", kind: "bash" as const, description: "fixture", startedAt: 1, status: "running" as const };
  try {
    session.emitDetachedSubagentEvent(task);
    send({ type: "claude_task_output_request", taskId: "unknown", requestId: "unknown" });
    send({ type: "claude_task_output_request", taskId: "task", requestId: "running" });
    await settle();
    expect(received).toContainEqual({ type: "claude_task_output", taskId: "unknown", requestId: "unknown" });
    expect(received).toContainEqual({ type: "claude_task_output", taskId: "task", requestId: "running", sessionRef: "session" });
    session.emitDetachedSubagentEvent({ ...task, status: "completed" });
    send({ type: "claude_task_output_request", taskId: "task", requestId: "completed" });
    await settle();
    expect(received).toContainEqual({ type: "claude_task_output", taskId: "task", requestId: "completed", sessionRef: "session" });
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(received).toContainEqual(expect.objectContaining({ type: "agent_event", event: expect.objectContaining({ taskId: "task", status: "completed" }) }));
    send({ type: "claude_task_output_request", taskId: "task", requestId: "after-reload" });
    await settle();
    expect(received).toContainEqual({ type: "claude_task_output", taskId: "task", requestId: "after-reload", sessionRef: "session" });
  } finally { await close(); }
});

it("waits for both deferred and subsequent idle effort acknowledgements", async () => {
  const { transport, send, settle, close } = await wireFixture();
  try {
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    send({ type: "set_engine_effort", effort: "high" });
    await settle();
    transport.finish();
    await settle();
    expect(transport.quotaRequests).toHaveLength(1);
    send({ type: "set_engine_effort", effort: "xhigh" });
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.controls).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.controls).toHaveLength(2);
    expect(transport.inputs).toHaveLength(1);
    transport.acceptControl();
    await settle();
    expect(transport.inputs[1]?.effort).toBe("xhigh");
    transport.finish();
    await settle();
  } finally { await close(); }
});

it.each([true, false])("waits for a pending model change before applying deferred effort (accepted: %s)", async (accepted) => {
  const { transport, received, send, settle, close } = await wireFixture();
  try {
    send({ type: "set_model", model: "model-b" });
    send({ type: "user_message", requestId: "a", text: "first" });
    await settle();
    send({ type: "set_engine_effort", effort: "high" });
    await settle();
    transport.finish();
    await settle();
    expect(transport.quotaRequests).toHaveLength(1);
    expect(transport.controls).toHaveLength(1);
    send({ type: "user_message", requestId: "b", text: "second" });
    await settle();
    expect(transport.inputs).toHaveLength(1);
    if (accepted) transport.acceptControl(); else transport.rejectControl();
    await settle();
    if (accepted) {
      expect(transport.controls.at(-1)).toEqual({ subtype: "apply_flag_settings", request: { settings: { effortLevel: "high" } } });
      expect(transport.inputs).toHaveLength(1);
      transport.acceptControl();
      await settle();
      expect(transport.inputs[1]?.effort).toBe("high");
    } else {
      expect(transport.controls).toHaveLength(1);
      expect(received).toContainEqual(expect.objectContaining({ type: "mode_change_rejected" }));
      expect(transport.inputs).toHaveLength(2);
    }
    transport.finish();
    await settle();
  } finally { await close(); }
});

it("answers a subagent transcript request from the Claude engine's own session folder, and 'unavailable' for other engines", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "wire-subagent-"));
  const { received, send, settle, close, session } = await wireFixture();
  try {
    const dir = join(root, "projects", "-work", "session", "subagents");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "agent-a1.meta.json"), JSON.stringify({ toolUseId: "toolu_x" }));
    await writeFile(join(dir, "agent-a1.jsonl"), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hello" }] } }) + "\n");
    const engine = (session as unknown as { engine: ClaudeEngine }).engine;
    engine.transcriptLocation = { roots: [join(root, "projects")], cwd: "/work", cache: new Map() };
    send({ type: "claude_subagent_transcript_request", requestId: "r1", toolCallId: "toolu_x" });
    send({ type: "claude_subagent_transcript_request", requestId: "r2", toolCallId: "toolu_missing" });
    await settle();
    expect(received).toContainEqual({ type: "claude_subagent_transcript", requestId: "r1", toolCallId: "toolu_x",
      result: { ok: true, droppedEntries: 0, truncatedHead: false, entries: [{ kind: "text", title: "", text: "hello" }] } });
    expect(received).toContainEqual({ type: "claude_subagent_transcript", requestId: "r2", toolCallId: "toolu_missing", result: { ok: false, reason: "not_found" } });
    (session as unknown as { engine: unknown }).engine = { id: "codex", capabilities: {} };
    send({ type: "claude_subagent_transcript_request", requestId: "r3", toolCallId: "toolu_x" });
    await settle();
    expect(received).toContainEqual({ type: "claude_subagent_transcript", requestId: "r3", toolCallId: "toolu_x", result: { ok: false, reason: "unavailable" } });
  } finally { await close(); await rm(root, { recursive: true, force: true }); }
});

const backgroundAgents = (count: number) => ({ type: "engine_background_agents" as const, count, abandoned: false });
const countEvents = (received: HostToUiMessage[]) => received.filter((m) => m.type === "agent_event" && m.event.type === "engine_background_agents");

it("delivers the count live outside the replay ring", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    await settle();
    received.length = 0;
    session.emitDetachedSubagentEvent(backgroundAgents(2));
    await settle();
    expect(countEvents(received)).toEqual([{ type: "agent_event", turnId: "detached-subagent", event: backgroundAgents(2) }]);
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    // one replayed copy (the remembered count), not a ring copy plus a replay
    expect(countEvents(received)).toHaveLength(1);
  } finally { await close(); }
});

it("ui_ready delivers exactly one count event and no history", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    for (const count of [1, 2, 1]) session.emitDetachedSubagentEvent(backgroundAgents(count));
    await settle();
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(countEvents(received)).toEqual([{ type: "agent_event", turnId: "detached-subagent", event: backgroundAgents(1) }]);
  } finally { await close(); }
});

it.each([[[0]], [[1, 0]]])("ui_ready sends no count event when the count is 0 (%j)", async (counts) => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    for (const count of counts) session.emitDetachedSubagentEvent(backgroundAgents(count));
    await settle();
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(countEvents(received)).toEqual([]);
  } finally { await close(); }
});

const detachedCommand = (status: "running" | "completed") => ({ type: "claude_background_task" as const, taskId: "cmd", toolCallId: "tool-cmd", kind: "bash" as const, description: "sleep 5", startedAt: 1, status });
const commandEvents = (received: HostToUiMessage[]) => received.filter((m) => m.type === "agent_event" && m.event.type === "claude_background_task");

it("delivers a detached command live outside the replay ring, so a reload sees only its latest state", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    await settle();
    received.length = 0;
    session.emitDetachedSubagentEvent(detachedCommand("running"));
    session.emitDetachedSubagentEvent(detachedCommand("completed"));
    await settle();
    // Live: both transitions reach a renderer that is attached.
    expect(commandEvents(received).map((m) => (m as { event: { status: string } }).event.status)).toEqual(["running", "completed"]);
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    // Reload: one copy, the remembered latest state. A ring copy would replay running and then completed, which a fresh renderer
    // reads as a command that finished while nobody looked.
    expect(commandEvents(received).map((m) => (m as { event: { status: string } }).event.status)).toEqual(["completed"]);
  } finally { await close(); }
});

it("a detached command that is still running replays once as running after a reload", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    session.emitDetachedSubagentEvent(detachedCommand("running"));
    await settle();
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(commandEvents(received).map((m) => (m as { event: { status: string } }).event.status)).toEqual(["running"]);
  } finally { await close(); }
});

it("does not replay a command started inside a turn from the ring: a reload sees only its latest state", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    await settle();
    // Started inside the owner's turn: it rides the ring with the turn's own id. It finishes later, outside any turn.
    session.emitAgentEvent(detachedCommand("running"));
    session.emitDetachedSubagentEvent(detachedCommand("running"));
    session.emitDetachedSubagentEvent(detachedCommand("completed"));
    await settle();
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(commandEvents(received).map((m) => (m as { event: { status: string } }).event.status)).toEqual(["completed"]);
  } finally { await close(); }
});

it("still replays the rest of the ring on reload", async () => {
  const { received, send, settle, close, session } = await wireFixture();
  try {
    await settle();
    session.emitAgentEvent({ type: "engine_notice", level: "info", message: "kept in the ring" } as never);
    await settle();
    received.length = 0;
    send({ type: "ui_ready" });
    await settle();
    expect(received.filter((m) => m.type === "agent_event" && m.event.type === "engine_notice")).toHaveLength(1);
  } finally { await close(); }
});
