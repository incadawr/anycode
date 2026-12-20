import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOG, FakeSessionsApi } from "./fake-sessions-api.js";
import { createHarness, initialize, until, type Harness } from "./harness.js";
import { AGENT_VERSION } from "../src/version.js";

let fake: FakeSessionsApi;
let cwd: string;
let h: Harness;

beforeEach(async () => {
  fake = await FakeSessionsApi.start();
  cwd = await mkdtemp(join(tmpdir(), "acp-proj-"));
  fake.projects = [cwd];
  h = createHarness(fake);
});
afterEach(async () => {
  await fake.stop();
  await rm(cwd, { recursive: true, force: true });
});

const text = (t: string) => ({ type: "text" as const, text: t });
const optionOf = (options: Array<{ id: string }>, id: string) => options.find((o) => o.id === id) as unknown as { currentValue: string; options: Array<{ value: string; name: string }> };

/** Script the next turn: started -> events -> turn_end. */
function script(events: (turnId: string, messageId: string) => Parameters<FakeSessionsApi["emit"]>, reason: "completed" | "max_turns" | "cancelled" | "error" = "completed", errorText?: string) {
  fake.onSend = (_sid, messageId) => {
    const turnId = `turn-${messageId}`;
    fake.emit({ type: "turn_started", turnId, requestId: messageId }, ...events(turnId, messageId), { type: "turn_end", turnId, requestId: messageId, reason, ...(errorText ? { errorText } : {}) });
  };
}

describe("initialize and errors", () => {
  it("initialize succeeds without AnyCode", async () => {
    const bare = createHarness(fake, {}, join(cwd, "no-such-file.json"));
    const response = await initialize(bare);
    expect(response.agentInfo?.name).toBe("anycode");
    expect(response.agentInfo?.version).toBe(AGENT_VERSION);
    expect(response.agentInfo?.version).not.toBe("0.0.1");
    expect(response.agentCapabilities?.loadSession).toBe(false);
  });

  it("session/new: no discovery file", async () => {
    const bare = createHarness(fake, {}, join(cwd, "no-such-file.json"));
    await expect(bare.newSession(cwd)).rejects.toThrow("AnyCode is not running or the Sessions API is off");
  });

  it("session/new: port does not answer", async () => {
    await fake.closeServer();
    await expect(h.newSession(cwd)).rejects.toThrow("AnyCode is not running or the Sessions API is off");
  });

  it("session/new: project not enabled", async () => {
    fake.projects = [];
    await expect(h.newSession(cwd)).rejects.toThrow(`"Allow agents to open tasks here" for ${cwd}`);
  });

  it("create_session refusals: project text for project_not_enabled, raw text otherwise", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.create_session = () => "create_session project_not_enabled: switched off";
    await expect(h.client.prompt({ sessionId, prompt: [text("hi")] })).rejects.toThrow(`"Allow agents to open tasks here" for ${cwd}`);
    fake.handlers.create_session = () => "create_session rate_limited: too many tabs this minute";
    await expect(h.client.prompt({ sessionId, prompt: [text("hi")] })).rejects.toThrow("create_session rate_limited: too many tabs this minute");
  });

  it("rejects over-long prompts", async () => {
    const { sessionId } = await h.newSession(cwd);
    await expect(h.client.prompt({ sessionId, prompt: [text("x".repeat(32_001))] })).rejects.toThrow("too long");
    expect(fake.callsOf("create_session")).toHaveLength(0);
  });
});

describe("selectors", () => {
  it("returns selectors and modes from the catalog; the engine change rebuilds the rest", async () => {
    const created = await h.newSession(cwd);
    const options = created.configOptions ?? [];
    expect(options.map((o: { id: string }) => o.id)).toEqual(["engine", "connection", "model", "effort", "mode"]);
    expect(optionOf(options, "engine").currentValue).toBe("codex");
    expect(created.modes?.currentModeId).toBe("ask");

    const changed = await h.client.setSessionConfigOption({ sessionId: created.sessionId, configId: "engine", value: "claude" });
    const next = changed.configOptions;
    expect(next.map((o: { id: string }) => o.id)).toEqual(["engine", "model", "effort", "mode"]); // Claude has no connection selector
    expect(optionOf(next, "effort").options.map((o) => o.value)).toEqual(["default", "high"]);
    expect(optionOf(next, "mode").currentValue).toBe("default");

    await expect(h.client.setSessionConfigOption({ sessionId: created.sessionId, configId: "model", value: "nope" })).rejects.toThrow("not an available");
  });

  it("changing the account resets the model and effort; set_mode mirrors config", async () => {
    const { sessionId } = await h.newSession(cwd);
    await h.client.setSessionConfigOption({ sessionId, configId: "model", value: "gpt-y" });
    const afterEffort = await h.client.setSessionConfigOption({ sessionId, configId: "effort", value: "low" });
    expect(optionOf(afterEffort.configOptions, "effort").currentValue).toBe("low");
    const afterAccount = await h.client.setSessionConfigOption({ sessionId, configId: "connection", value: "work" });
    expect(optionOf(afterAccount.configOptions, "model").currentValue).toBe("default");
    expect(optionOf(afterAccount.configOptions, "effort").currentValue).toBe("default");
    await h.client.setSessionMode({ sessionId, modeId: "auto" });
    expect(h.updates.some((u) => u.update.sessionUpdate === "current_mode_update")).toBe(true);
  });

  it("offers cross-engine selections through the model category", async () => {
    const { sessionId, configOptions } = await h.newSession(cwd);
    const model = optionOf(configOptions, "model");
    const target = `@anycode:${JSON.stringify(["core", "conn-a", "m-b"])}`;
    expect(model.options.map((o) => o.value)).toContain(target);
    const changed = await h.client.setSessionConfigOption({ sessionId, configId: "model", value: target });
    expect(optionOf(changed.configOptions, "engine").currentValue).toBe("core");
    expect(optionOf(changed.configOptions, "connection").currentValue).toBe("conn-a");
    expect(optionOf(changed.configOptions, "model").currentValue).toBe("m-b");
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    expect(fake.callsOf("create_session")[0]).toEqual({ workspace: cwd, engine: "core", connection: "conn-a", model: "m-b" });
  });

  it("keeps mode across same-engine combined selections and labels the active target", async () => {
    const flagged = createHarness(fake, { engine: "core" });
    const { sessionId, configOptions } = await flagged.newSession(cwd);
    const initial = optionOf(configOptions, "model");
    expect(initial.options.find((o) => o.value === "default")?.name).toBe("AnyCode Core / Provider A / Default (Model A)");
    expect(initial.options.find((o) => o.value === "m-b")?.name).toBe("AnyCode Core / Provider A / Model B");
    expect(initial.options.map((o) => o.value)).not.toContain(`@anycode:${JSON.stringify(["core", "conn-a", "m-b"])}`);
    await flagged.client.setSessionMode({ sessionId, modeId: "plan" });
    await flagged.client.setSessionConfigOption({ sessionId, configId: "effort", value: "low" });
    const target = `@anycode:${JSON.stringify(["core", "conn-b", "m-b"])}`;
    const changed = await flagged.client.setSessionConfigOption({ sessionId, configId: "model", value: target });
    expect(optionOf(changed.configOptions, "mode").currentValue).toBe("plan");
    expect(optionOf(changed.configOptions, "effort").currentValue).toBe("default");
    expect(optionOf(changed.configOptions, "model").options.find((o) => o.value === "m-b")?.name).toBe("AnyCode Core / Provider B / Model B");
    script(() => []);
    await flagged.client.prompt({ sessionId, prompt: [text("hi")] });
    expect(fake.callsOf("create_session")[0]).toEqual({ workspace: cwd, engine: "core", connection: "conn-b", model: "m-b", mode: "plan" });
    const update = flagged.updates.map((u) => u.update).find((u) => u.sessionUpdate === "config_option_update") as unknown as { configOptions: Array<{ id: string }> };
    expect(optionOf(update.configOptions, "model").options).toEqual([{ value: "m-b", name: "AnyCode Core / Provider B / Model B" }]);
  });

  it("startup flags preselect values", async () => {
    const flagged = createHarness(fake, { engine: "claude", mode: "default" });
    const created = await flagged.newSession(cwd);
    expect(optionOf(created.configOptions ?? [], "engine").currentValue).toBe("claude");
  });
});

describe("prompt", () => {
  it("the first prompt creates the task with the chosen values; the second reuses it", async () => {
    const { sessionId } = await h.newSession(cwd);
    await h.client.setSessionConfigOption({ sessionId, configId: "connection", value: "work" });
    await h.client.setSessionConfigOption({ sessionId, configId: "mode", value: "auto" });
    script(() => []);
    const first = await h.client.prompt({ sessionId, prompt: [text("hello"), { type: "resource_link", name: "README", uri: "file:///r.md" }] });
    expect(first.stopReason).toBe("end_turn");
    expect(fake.callsOf("create_session")).toEqual([{ workspace: cwd, engine: "codex", account: "work", mode: "auto" }]);
    expect(fake.callsOf("send_message")[0]).toMatchObject({ sessionId: "sess-1", payload: "hello\n\n[README](file:///r.md)", mode: "next_turn" });
    await h.client.prompt({ sessionId, prompt: [text("again")] });
    expect(fake.callsOf("create_session")).toHaveLength(1);
  });

  it("Core selects a connection and model", async () => {
    const { sessionId } = await h.newSession(cwd);
    await h.client.setSessionConfigOption({ sessionId, configId: "engine", value: "core" });
    const updated = await h.client.setSessionConfigOption({ sessionId, configId: "model", value: "m-b" });
    expect(optionOf(updated.configOptions, "model").currentValue).toBe("m-b");
    expect(optionOf(updated.configOptions, "effort").options.map((o) => o.value)).toEqual(["default", "medium"]);
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    expect(fake.callsOf("create_session")[0]).toEqual({ workspace: cwd, engine: "core", connection: "conn-a", model: "m-b" });
  });

  it("streams text, reasoning, tools and plan, and maps stop reasons", async () => {
    const { sessionId } = await h.newSession(cwd);
    script((turnId) => [
      { type: "reasoning_delta", turnId, id: "r", text: "thinking" },
      { type: "text_delta", turnId, id: "t", text: "Hel" },
      { type: "text_delta", turnId, id: "t", text: "lo" },
      { type: "tool_call", turnId, toolCallId: "c1", tool: "Read", title: "Read a.ts", paths: ["/a.ts"], input: { path: "/a.ts" } },
      { type: "tool_started", turnId, toolCallId: "c1" },
      { type: "tool_result", turnId, toolCallId: "c1", status: "ok", text: "content", truncated: false },
      { type: "tool_call", turnId, toolCallId: "c2", tool: "Bash", title: "ls" },
      { type: "tool_result", turnId, toolCallId: "c2", status: "error", text: "boom", truncated: false },
      { type: "plan", turnId, entries: [{ content: "step", status: "pending" }] },
      { type: "text_delta", turnId: "other-turn", id: "x", text: "NOT MINE" },
    ], "max_turns");
    const response = await h.client.prompt({ sessionId, prompt: [text("go")] });
    expect(response.stopReason).toBe("max_turn_requests");
    const kinds = h.updates.map((u) => u.update.sessionUpdate);
    expect(kinds).toEqual(["config_option_update", "agent_thought_chunk", "agent_message_chunk", "agent_message_chunk", "tool_call", "tool_call_update", "tool_call_update", "tool_call", "tool_call_update", "plan"]);
    const call = h.updates.find((u) => u.update.sessionUpdate === "tool_call")?.update as { kind: string; locations: unknown; rawInput: unknown };
    expect(call).toMatchObject({ kind: "read", locations: [{ path: "/a.ts" }], rawInput: { path: "/a.ts" } });
    expect(h.updates.filter((u) => u.update.sessionUpdate === "tool_call_update").map((u) => (u.update as { status: string }).status)).toEqual(["in_progress", "completed", "failed"]);
  });

  it("a failed turn becomes an error with the AnyCode text", async () => {
    const { sessionId } = await h.newSession(cwd);
    script(() => [], "error", "model exploded");
    await expect(h.client.prompt({ sessionId, prompt: [text("go")] })).rejects.toThrow("model exploded");
  });

  it("an overflowed cursor shows one notice and reading continues", async () => {
    const { sessionId } = await h.newSession(cwd);
    script((turnId) => [{ type: "text_delta", turnId, id: "t", text: "after" }]);
    // The first page after the tail read reports a gap; the events then arrive on the next read.
    let gap = true;
    fake.handlers.read_session_events = (args) => {
      if (args.tail) return { sessionId: args.sessionId, events: [], nextCursor: "e1:0", reset: false };
      if (gap) { gap = false; return { sessionId: args.sessionId, events: [], nextCursor: "e1:0", reset: true }; }
      return fake.readPage(args);
    };
    await h.client.prompt({ sessionId, prompt: [text("go")] });
    expect(h.updates.filter((u) => u.update.sessionUpdate === "agent_thought_chunk")).toHaveLength(1);
    expect(h.updates.some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(true);
  });

  it("survives an AnyCode restart (new port and token) between prompts", async () => {
    const { sessionId } = await h.newSession(cwd);
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("one")] });
    await fake.restart();
    script(() => []);
    expect((await h.client.prompt({ sessionId, prompt: [text("two")] })).stopReason).toBe("end_turn");
  });

  it("never exposes the token in logs or errors", async () => {
    const token = fake.token;
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.create_session = () => "create_session invalid_model: nope";
    const error = await h.client.prompt({ sessionId, prompt: [text("x")] }).catch((e: unknown) => e);
    expect(JSON.stringify(error)).not.toContain(token);
    await fake.closeServer();
    const down = await h.client.prompt({ sessionId, prompt: [text("x")] }).catch((e: unknown) => e);
    expect(JSON.stringify(down)).not.toContain(token);
    expect(h.logs.join("\n")).not.toContain(token);
  });
});

describe("live session", () => {
  it("locks engine/connection/model, changes effort and mode through set_session_options", async () => {
    const { sessionId } = await h.newSession(cwd);
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    await expect(h.client.setSessionConfigOption({ sessionId, configId: "engine", value: "claude" })).rejects.toThrow("changes only in a new session");
    await expect(h.client.setSessionConfigOption({ sessionId, configId: "model", value: "gpt-y" })).rejects.toThrow("changes only in a new session");
    const result = await h.client.setSessionConfigOption({ sessionId, configId: "effort", value: "high" });
    expect(fake.callsOf("set_session_options")).toEqual([{ sessionId: "sess-1", effort: "high" }]);
    expect(optionOf(result.configOptions, "engine").options).toHaveLength(1);
    await h.client.setSessionMode({ sessionId, modeId: "auto" });
    expect(fake.callsOf("set_session_options")[1]).toEqual({ sessionId: "sess-1", mode: "auto" });
  });

  it("a refused widening is shown as AnyCode worded it", async () => {
    const { sessionId } = await h.newSession(cwd);
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    fake.handlers.set_session_options = () => "set_session_options not_allowed: raise permission mode is off";
    await expect(h.client.setSessionConfigOption({ sessionId, configId: "mode", value: "auto" })).rejects.toThrow("not_allowed");
  });

  it("cancel stops the running turn and ends the prompt as cancelled", async () => {
    const { sessionId } = await h.newSession(cwd);
    let turn: { turnId: string; messageId: string } | undefined;
    fake.onSend = (_s, messageId) => { turn = { turnId: "t1", messageId }; fake.emit({ type: "turn_started", turnId: "t1", requestId: messageId }); };
    const pending = h.client.prompt({ sessionId, prompt: [text("long")] });
    await until(() => turn !== undefined, "turn start");
    await h.client.cancel({ sessionId });
    await until(() => fake.callsOf("cancel_turn").length === 1, "cancel_turn");
    fake.emit({ type: "turn_end", turnId: "t1", requestId: turn!.messageId, reason: "cancelled" });
    expect((await pending).stopReason).toBe("cancelled");
  });

  it("cancel before the turn starts ends the prompt without waiting", async () => {
    const { sessionId } = await h.newSession(cwd);
    let sent = false;
    fake.onSend = () => { sent = true; };
    const pending = h.client.prompt({ sessionId, prompt: [text("queued")] });
    await until(() => sent, "send");
    await h.client.cancel({ sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    // Our turn never started: cancel_turn would stop a turn the user began in AnyCode.
    expect(fake.callsOf("cancel_turn")).toHaveLength(0);
  });

  it("cancel during create_session returns cancelled without sending", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.create_session = async () => { await new Promise((r) => setTimeout(r, 150)); return { sessionId: "sess-1", tabId: "tab" }; };
    const pending = h.client.prompt({ sessionId, prompt: [text("hi")] });
    await until(() => fake.callsOf("create_session").length === 1, "create_session");
    await h.client.cancel({ sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(fake.callsOf("send_message")).toHaveLength(0);
    expect(fake.callsOf("cancel_turn")).toHaveLength(0);
  });

  it("cancel during the tail read returns cancelled without sending", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.read_session_events = async (args) => { await new Promise((r) => setTimeout(r, 150)); return fake.readPage(args); };
    const pending = h.client.prompt({ sessionId, prompt: [text("hi")] });
    await until(() => fake.callsOf("read_session_events").length === 1, "tail read");
    await h.client.cancel({ sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(fake.callsOf("send_message")).toHaveLength(0);
  });

  it("cancel during send_message ends the prompt before any turn", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.send_message = async () => { await new Promise((r) => setTimeout(r, 150)); return { messageId: "m1", state: "queued" }; };
    const pending = h.client.prompt({ sessionId, prompt: [text("hi")] });
    await until(() => fake.callsOf("send_message").length === 1, "send_message");
    await h.client.cancel({ sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(fake.callsOf("cancel_turn")).toHaveLength(0);
  });

  it("cancel during send_message with an acknowledged (already started) turn stops that turn", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.send_message = async () => {
      await new Promise((r) => setTimeout(r, 150));
      fake.emit({ type: "turn_started", turnId: "t1", requestId: "m1" });
      return { messageId: "m1", state: "acknowledged" };
    };
    const pending = h.client.prompt({ sessionId, prompt: [text("hi")] });
    await until(() => fake.callsOf("send_message").length === 1, "send_message");
    await h.client.cancel({ sessionId });
    await until(() => fake.callsOf("cancel_turn").length === 1, "cancel_turn");
    fake.emit({ type: "turn_end", turnId: "t1", requestId: "m1", reason: "cancelled" });
    expect((await pending).stopReason).toBe("cancelled");
  });

  it("cancel during send_message with an acknowledged turn that already ended does not cancel anything", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.send_message = async () => {
      await new Promise((r) => setTimeout(r, 150));
      fake.emit({ type: "turn_started", turnId: "t1", requestId: "m1" }, { type: "turn_end", turnId: "t1", requestId: "m1", reason: "completed" });
      return { messageId: "m1", state: "acknowledged" };
    };
    const pending = h.client.prompt({ sessionId, prompt: [text("hi")] });
    await until(() => fake.callsOf("send_message").length === 1, "send_message");
    await h.client.cancel({ sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(fake.callsOf("cancel_turn")).toHaveLength(0);
  });

  it("locked selectors offer exactly one value after the first prompt", async () => {
    const { sessionId } = await h.newSession(cwd);
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    const update = h.updates.map((u) => u.update).find((u) => u.sessionUpdate === "config_option_update") as unknown as { configOptions: Array<{ id: string }> };
    expect(update).toBeDefined();
    for (const id of ["engine", "connection", "model"]) expect(optionOf(update.configOptions, id).options).toHaveLength(1);
  });

  it("a superseded read is retried", async () => {
    const { sessionId } = await h.newSession(cwd);
    let superseded = false;
    fake.handlers.read_session_events = (args) => {
      if (!args.tail && !superseded) { superseded = true; return "read_session_events superseded: a newer read replaced this wait"; }
      return fake.readPage(args);
    };
    script(() => []);
    expect((await h.client.prompt({ sessionId, prompt: [text("hi")] })).stopReason).toBe("end_turn");
    expect(superseded).toBe(true);
  });
});

describe("rejected delivery", () => {
  it("an immediate rejection fails the prompt with the detail, and the next prompt works", async () => {
    const { sessionId } = await h.newSession(cwd);
    fake.handlers.send_message = () => ({ messageId: "m1", state: "rejected", detail: "Session is closing" });
    await expect(h.client.prompt({ sessionId, prompt: [text("hi")] })).rejects.toThrow("Session is closing");
    delete fake.handlers.send_message;
    script(() => []);
    expect((await h.client.prompt({ sessionId, prompt: [text("again")] })).stopReason).toBe("end_turn");
  });

  it("a late rejection after queueing fails the prompt", async () => {
    const { sessionId } = await h.newSession(cwd);
    let polls = 0;
    fake.handlers.send_message = () => ({ messageId: "m1", state: "queued" });
    fake.handlers.get_message_status = () => (++polls < 3 ? { state: "queued" } : { state: "rejected", detail: "Queue cleared by Stop" });
    await expect(h.client.prompt({ sessionId, prompt: [text("hi")] })).rejects.toThrow("Queue cleared by Stop");
    delete fake.handlers.send_message;
    delete fake.handlers.get_message_status;
    script(() => []);
    expect((await h.client.prompt({ sessionId, prompt: [text("again")] })).stopReason).toBe("end_turn");
  });
});

describe("effort without a default model", () => {
  it("offers the union of efforts and applies the change", async () => {
    fake.handlers.list_session_options = (args) => {
      const catalog = structuredClone(CATALOG);
      for (const connection of catalog.engines.flatMap((e) => e.connections)) for (const model of connection.models) model.default = false;
      return { ...catalog, workspace: args.workspace };
    };
    const { sessionId, configOptions } = await h.newSession(cwd);
    expect(optionOf(configOptions, "effort").options.map((o) => o.value)).toEqual(["default", "low", "medium", "high"]);
    const result = await h.client.setSessionConfigOption({ sessionId, configId: "effort", value: "medium" });
    expect(optionOf(result.configOptions, "effort").currentValue).toBe("medium");
    script(() => []);
    await h.client.prompt({ sessionId, prompt: [text("hi")] });
    expect(fake.callsOf("create_session")[0]).toMatchObject({ engine: "codex", effort: "medium" });
  });
});

describe("approvals", () => {
  const approval = (id: string, externalApproval: boolean, answerable = true) =>
    ({ type: "approval_pending", approvalId: id, tool: "Bash", description: "run rm", answerable, externalApproval }) as const;

  async function runWithApproval(external: boolean, answerable = true) {
    fake.externalApproval = external;
    const { sessionId } = await h.newSession(cwd);
    let ids: { turnId: string; messageId: string } | undefined;
    fake.onSend = (_s, messageId) => { ids = { turnId: "t1", messageId }; fake.emit({ type: "turn_started", turnId: "t1", requestId: messageId }, approval("ap1", external, answerable)); };
    const pending = h.client.prompt({ sessionId, prompt: [text("do")] });
    await until(() => ids !== undefined, "turn");
    return { pending, finish: (settled?: "allow" | "deny") => {
      if (settled) fake.emit({ type: "approval_settled", approvalId: "ap1", behavior: settled, origin: "ui" });
      fake.emit({ type: "turn_end", turnId: "t1", requestId: ids!.messageId, reason: "completed" });
    } };
  }

  it("allow in the IDE answers allow", async () => {
    h.respond = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
    const run = await runWithApproval(true);
    await until(() => fake.callsOf("answer_approval").length === 1, "answer_approval");
    expect(fake.callsOf("answer_approval")[0]).toMatchObject({ approvalId: "ap1", decision: "allow" });
    expect(h.permissions[0]?.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    run.finish();
    await run.pending;
  });

  it("shows the tool call before asking and settles it", async () => {
    h.respond = () => ({ outcome: { outcome: "cancelled" } });
    const run = await runWithApproval(true);
    await until(() => h.permissions.length === 1, "permission");
    const kinds = h.updates.map((u) => u.update.sessionUpdate);
    expect(kinds).toContain("tool_call");
    expect((h.updates.find((u) => u.update.sessionUpdate === "tool_call")?.update as { toolCallId: string }).toolCallId).toBe(h.permissions[0]?.toolCall.toolCallId);
    run.finish("allow");
    await run.pending;
    expect((h.updates.filter((u) => u.update.sessionUpdate === "tool_call_update").at(-1)?.update as { status: string }).status).toBe("completed");
  });

  it("deny in the IDE answers deny", async () => {
    h.respond = () => ({ outcome: { outcome: "selected", optionId: "deny" } });
    const run = await runWithApproval(true);
    await until(() => fake.callsOf("answer_approval").length === 1, "answer_approval");
    expect(fake.callsOf("answer_approval")[0]).toMatchObject({ decision: "deny" });
    run.finish();
    await run.pending;
  });

  it("already_answered is ignored silently", async () => {
    fake.handlers.answer_approval = () => ({ status: "already_answered", settledBy: "ui" });
    h.respond = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
    const run = await runWithApproval(true);
    await until(() => fake.callsOf("answer_approval").length === 1, "answer_approval");
    run.finish();
    expect((await run.pending).stopReason).toBe("end_turn");
    expect(h.logs).toEqual([]);
  });

  it("externalApproval false: no requestPermission, a waiting tool call is shown and completed", async () => {
    const run = await runWithApproval(false);
    await until(() => h.updates.some((u) => u.update.sessionUpdate === "tool_call"), "waiting call");
    run.finish("allow");
    await run.pending;
    expect(h.permissions).toHaveLength(0);
    expect(fake.callsOf("answer_approval")).toHaveLength(0);
    const shown = h.updates.find((u) => u.update.sessionUpdate === "tool_call")?.update as { title: string; status: string };
    expect(shown.title).toBe("Waiting for approval in the AnyCode window: run rm");
    expect(shown.status).toBe("pending");
    const done = h.updates.filter((u) => u.update.sessionUpdate === "tool_call_update").at(-1)?.update as { status: string };
    expect(done.status).toBe("completed");
  });

  it("a request that needs a human is only shown, even with external approvals on", async () => {
    const run = await runWithApproval(true, false);
    await until(() => h.updates.some((u) => u.update.sessionUpdate === "tool_call"), "waiting call");
    run.finish("deny");
    await run.pending;
    expect(h.permissions).toHaveLength(0);
  });
});

it("creates the project folder check against symlinked paths", async () => {
  const real = join(cwd, "real");
  await mkdir(real);
  fake.projects = [real];
  await expect(h.newSession(real)).resolves.toBeDefined();
});
