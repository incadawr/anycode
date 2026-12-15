/**
 * Agent MCP-bridge core logic (slice S1). Covers the three pieces
 * agent-bridge.ts adds on top of the moved projection helpers (already
 * proven byte-identical by tools/agent.test.ts and tools/agent-session.test.ts,
 * which stay green unmodified — see this file's own parity block below):
 * the catalog->tool-declaration projection (§3.1), the shared session-tier
 * request builder (§3.2), and the call handler `runAgentBridgeCall` (§3.4)
 * that a claude-CLI child eventually reaches through the host's control-
 * channel glue (slice S3, out of this file's scope).
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  buildAgentBridgeToolDecl,
  buildSessionSubagentRequest,
  decodeAgentBridgeCallInput,
  runAgentBridgeCall,
  type AgentBridgeCatalogEntry,
} from "./agent-bridge.js";
import { createAgentTool } from "../tools/agent.js";
import type { ToolContext } from "../types/tools.js";
import type { CorePorts } from "../ports/index.js";
import type {
  SessionSubagentOutcome,
  SessionSubagentPort,
  SessionSubagentRequest,
} from "../ports/session-subagent.js";
import type { EngineProfileInfo, SubagentPort, SubagentRunOptions } from "../ports/subagent.js";
import type { SubagentCardEvent } from "./card-snapshot.js";
import type { RoleRouteName, RoleRouteResolution } from "./role-route.js";

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    toolCallId: "call-1",
    abortSignal: new AbortController().signal,
    cwd: "/work",
    ports: {} as CorePorts,
    ...overrides,
  };
}

const BASE_OUTCOME: SessionSubagentOutcome = {
  status: "completed",
  finalText: "child session done",
  truncated: false,
  turns: 2,
  toolCalls: 3,
  durationMs: 500,
  childSessionId: "child-1",
  parentSessionId: "parent-1",
  spawnToolCallId: "toolu_bridge_1",
};

describe("bridge explicit provider contract", () => {
  const entry: AgentBridgeCatalogEntry = { name: "worker", description: "work", systemPrompt: "body" };
  const args = { agent_type: "worker", description: "d", prompt: "p", provider: " second connection " };
  const makeDeps = (profile = entry) => {
    const run = vi.fn(async (_request: SessionSubagentRequest) => BASE_OUTCOME);
    const port: SessionSubagentPort = { run, send: async () => ({ ok: false, reason: "unavailable", message: "unused" }) };
    return { catalog: [profile], port, spawnToolCallId: "call", run };
  };

  it("declares an optional nonempty provider", () => {
    const schema = buildAgentBridgeToolDecl([entry])!.inputSchema as { required: string[]; properties: Record<string, { type: string; minLength: number }> };
    expect(schema.required).not.toContain("provider");
    expect(schema.properties.provider).toMatchObject({ type: "string", minLength: 1 });
  });

  it("preserves the selector through decode and run", async () => {
    const input = decodeAgentBridgeCallInput(args)!;
    expect(input).toEqual(args);
    const deps = makeDeps();
    const result = await runAgentBridgeCall(input, deps);
    expect(result.isError).toBe(false);
    expect(deps.run.mock.calls[0]![0]).toMatchObject({ provider: args.provider });
  });

  it("carries provider through the common request builder", () => {
    expect(buildSessionSubagentRequest({ agentType: "worker", description: "d", prompt: "p", spawnToolCallId: "call", provider: args.provider })).toHaveProperty("provider", args.provider);
  });

  it.each(["", "   ", 42, null, {}, []].map(provider => ({ provider })))("refuses malformed provider $provider at decode", ({ provider }) => {
    expect(decodeAgentBridgeCallInput({ ...args, provider })).toBeNull();
  });

  it.each([
    { connection: "pinned" }, { provider: "pinned" },
    { engine: "claude" as const }, { engine: "codex" as const },
  ])("rejects profile routing conflict %j without a spawn", async (routing) => {
    const deps = makeDeps({ ...entry, ...routing });
    const result = await runAgentBridgeCall(args, deps);
    expect(result).toMatchObject({ isError: true, errorKind: "invalid_input" });
    expect(result.text).toMatch(/provider/);
    expect(result.text).toMatch(/omit|new call/);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it("rejects provider on a continued child without a spawn", async () => {
    const deps = makeDeps();
    const result = await runAgentBridgeCall({ ...args, continue_session: "child" }, deps);
    expect(result).toMatchObject({ isError: true, errorKind: "invalid_input" });
    expect(result.text).toMatch(/keeps the connection/);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it.each([
    { entries: [{ connection: "configured" }], skipped: [] },
    { entries: [{ engine: "codex" as const }], skipped: [] },
    { entries: [], skipped: [{ entry: { provider: "configured" }, reason: "unhealthy" }] },
  ])("rejects configured role routes and exhausted fallbacks without a spawn", async (route) => {
    const deps = makeDeps({ ...entry, name: "reviewer" });
    const result = await runAgentBridgeCall({ ...args, agent_type: "reviewer" }, { ...deps, policy: { resolveRoleRoute: () => route } });
    expect(result).toMatchObject({ isError: true, errorKind: "invalid_input" });
    expect(deps.run).not.toHaveBeenCalled();
  });

  it("allows a role without a configured route to carry an explicit provider", async () => {
    const deps = makeDeps({ ...entry, name: "reviewer" });
    const result = await runAgentBridgeCall({ ...args, agent_type: "reviewer" }, { ...deps, policy: { resolveRoleRoute: () => undefined } });
    expect(result.isError).toBe(false);
    expect(deps.run.mock.calls[0]![0]).toHaveProperty("provider", args.provider);
  });

  it("preserves omission and profile routing when provider is absent", async () => {
    const deps = makeDeps({ ...entry, connection: "pinned" });
    const input = decodeAgentBridgeCallInput({ agent_type: "worker", description: "d", prompt: "p" })!;
    expect(input).not.toHaveProperty("provider");
    await runAgentBridgeCall(input, deps);
    expect(deps.run.mock.calls[0]![0]).toMatchObject({ connectionId: "pinned" });
    expect(deps.run.mock.calls[0]![0]).not.toHaveProperty("provider");
  });

  it("keeps restrictions and model overrides on an explicit core route", async () => {
    const restrictions = { tools: ["Read"], readOnly: true };
    const deps = makeDeps({ ...entry, restrictions, model: "default-model" });
    await runAgentBridgeCall({ ...args, model: "chosen-model" }, deps);
    expect(deps.run.mock.calls[0]![0]).toMatchObject({ provider: args.provider, model: "chosen-model", restrictions, nativeRestrictionsUnsupported: true });
    expect(deps.run.mock.calls[0]![0]).not.toHaveProperty("engine");
  });
});

describe("bridge role routing policy", () => {
  const catalog: AgentBridgeCatalogEntry[] = ["planner", "executor", "reviewer", "explore"].map((name) => ({
    name, description: name, systemPrompt: `body ${name}`, engine: "claude", model: "old-model", effort: "low",
    connection: "old-connection", maxTurns: 99,
  }));
  const routes: Record<RoleRouteName, RoleRouteResolution> = {
    planner: { entries: [{ connection: "plan-conn", model: "plan-model", effort: "high" }], skipped: [], turnBudget: 30 },
    executor: { entries: [{ engine: "codex", model: "exec-model", effort: "medium" }], skipped: [], turnBudget: 80 },
    reviewer: { entries: [{ provider: "review-provider", model: "review-model" }], skipped: [], turnBudget: 40 },
    explore: { entries: [{ connection: "explore-conn", model: "explore-model" }], skipped: [] },
  };
  const resolveRoleRoute = vi.fn((role: RoleRouteName) => routes[role]);
  const run = vi.fn(async (_request: SessionSubagentRequest) => BASE_OUTCOME);
  const port: SessionSubagentPort = { run, send: async () => ({ ok: false, reason: "unavailable", message: "unused" }) };
  const deps = { catalog, port, spawnToolCallId: "toolu_bridge_1", policy: { resolveRoleRoute, defaultDetach: true } };

  it.each([
    ["planner", { connectionId: "plan-conn", model: "plan-model", effort: "high", maxTurns: 99 }],
    ["executor", { engine: "codex", model: "exec-model", effort: "medium", maxTurns: 99 }],
    ["reviewer", { provider: "review-provider", model: "review-model", maxTurns: 99 }],
    ["explore", { connectionId: "explore-conn", model: "explore-model", maxTurns: 99 }],
  ])("stamps %s route instead of profile routing", async (name, expected) => {
    run.mockClear();
    await runAgentBridgeCall({ agent_type: name, description: "d", prompt: "p" }, deps);
    const request = run.mock.calls[0]![0];
    expect(request).toMatchObject({ ...expected, routeStamped: true, detach: true, prompt: `body ${name}\n\n---\n\np` });
    expect(request.connectionId).not.toBe("old-connection");
    expect(request.engine).not.toBe("claude");
  });

  it("explicit model suppresses route model and effort; explicit false overrides detach", async () => {
    run.mockClear();
    await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p", model: "chosen", detach: false }, deps);
    expect(run.mock.calls[0]![0]).toMatchObject({ connectionId: "plan-conn", model: "chosen" });
    expect(run.mock.calls[0]![0]).not.toHaveProperty("effort");
    expect(run.mock.calls[0]![0]).not.toHaveProperty("detach");
    expect(run.mock.calls[0]![0]).not.toHaveProperty("routeStamped");
  });

  it("a joining call opts in to background handoff and settles a handoff as dispatched", async () => {
    run.mockClear();
    run.mockResolvedValueOnce({ ...BASE_OUTCOME, finalText: "Agent: moved to background.", spawnToolCallId: "toolu_bridge_1", background: { reason: "requested" } });
    const result = await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p", detach: false }, deps);
    expect(run.mock.calls[0]![0]).toMatchObject({ allowBackgroundHandoff: true });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("moved to background");
    expect(result.presentation).toEqual({ subagentHandoff: { target: expect.objectContaining({ kind: "session", spawnToolCallId: "toolu_bridge_1" }), reason: "requested" } });
    run.mockClear();
    await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p" }, deps);
    expect(run.mock.calls[0]![0]).not.toHaveProperty("allowBackgroundHandoff");
  });

  it.each(["codex", "claude"] as const)("keeps the %s route engine with an explicit model", async (engine) => {
    run.mockClear();
    const resolve = () => ({ entries: [{ engine, model: "route-model", effort: "high" as const }], skipped: [] });
    await runAgentBridgeCall(
      { agent_type: "executor", description: "d", prompt: "p", model: "chosen" },
      { ...deps, policy: { resolveRoleRoute: resolve } },
    );
    expect(run.mock.calls[0]![0]).toMatchObject({ engine, model: "chosen" });
    expect(run.mock.calls[0]![0]).not.toHaveProperty("effort");
    expect(run.mock.calls[0]![0]).not.toHaveProperty("routeStamped");
  });

  it("preserves explicit detach and continues without resolving current role settings", async () => {
    run.mockClear(); resolveRoleRoute.mockClear();
    await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p", model: "ignored", detach: true, continue_session: "child" }, deps);
    expect(resolveRoleRoute).not.toHaveBeenCalled();
    expect(run.mock.calls[0]![0]).toEqual({ agentType: "planner", description: "d", prompt: "p", spawnToolCallId: "toolu_bridge_1", detach: true, resumeChildSessionId: "child" });
  });

  it("rejects missing and exhausted routes and unknown roles before spawning", async () => {
    run.mockClear();
    for (const route of [undefined, { entries: [], skipped: [] }]) {
      const result = await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p" }, { ...deps, policy: { resolveRoleRoute: () => route } });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/no usable route/);
    }
    expect((await runAgentBridgeCall({ agent_type: "unknown", description: "d", prompt: "p" }, deps)).isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not permit native routes to bypass profile restrictions", async () => {
    run.mockClear();
    const restricted = [{ ...catalog[1]!, restrictions: { tools: [], readOnly: true } }];
    const result = await runAgentBridgeCall({ agent_type: "executor", description: "d", prompt: "p" }, { ...deps, catalog: restricted });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/cannot enforce/);
    expect(result.text).toContain("executor");
    expect(result.text).toContain("codex");
    expect(run).not.toHaveBeenCalled();
    const override = await runAgentBridgeCall({ agent_type: "executor", description: "d", prompt: "p", model: "chosen" }, { ...deps, catalog: restricted });
    expect(override.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("points a claimed role's engine refusal at its profile file instead of Settings", async () => {
    run.mockClear();
    const restricted = [{ ...catalog[1]!, restrictions: { tools: [], readOnly: true } }];
    const result = await runAgentBridgeCall({ agent_type: "executor", description: "d", prompt: "p" }, { ...deps, catalog: restricted, claimedRoles: new Set(["executor"]) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("profile file");
    expect(result.text).not.toContain("Settings");
    expect(run).not.toHaveBeenCalled();
    const exhausted = await runAgentBridgeCall({ agent_type: "executor", description: "d", prompt: "p" }, { ...deps, catalog: restricted, claimedRoles: new Set(["executor"]), policy: { resolveRoleRoute: () => ({ entries: [], skipped: [{ entry: { engine: "codex" }, reason: "cooling down" }] }) } });
    expect(exhausted.isError).toBe(true);
    expect(exhausted.text).toContain("profile file");
    expect(exhausted.text).not.toContain("Settings");
    expect(run).not.toHaveBeenCalled();
  });

  it("stamps the role budget for core profiles", async () => {
    run.mockClear();
    const core = [{ name: "planner", description: "plan", systemPrompt: "body" }];
    await runAgentBridgeCall({ agent_type: "planner", description: "d", prompt: "p" }, { ...deps, catalog: core });
    expect(run.mock.calls[0]![0]).toMatchObject({ maxTurns: 30, connectionId: "plan-conn", routeStamped: true });
  });
});

// ---------------------------------------------------------------------------
// §3.1 — buildAgentBridgeToolDecl

describe("buildAgentBridgeToolDecl (§3.1)", () => {
  const CATALOG: AgentBridgeCatalogEntry[] = [
    { name: "codex-worker", description: "Runs codex tasks", engine: "codex", model: "gpt-5.6", systemPrompt: "P1" },
    { name: "reviewer", description: "Reviews diffs", systemPrompt: "P2" },
  ];

  it("enum is exactly the catalog's names, in catalog order", () => {
    const decl = buildAgentBridgeToolDecl(CATALOG);
    expect(decl).not.toBeNull();
    const schema = decl?.inputSchema as { properties?: { agent_type?: { enum?: string[] } } };
    expect(schema.properties?.agent_type?.enum).toEqual(["codex-worker", "reviewer"]);
  });

  it("description names the tool's purpose and one line per profile with engine/model", () => {
    const decl = buildAgentBridgeToolDecl(CATALOG);
    expect(decl?.name).toBe("agent");
    expect(decl?.description).toContain("codex-worker (codex, model gpt-5.6): Runs codex tasks");
    expect(decl?.description).toContain("reviewer (core, model inherited): Reviews diffs");
  });

  it("empty catalog => null (the tool is not announced, no fabricated placeholder enum)", () => {
    expect(buildAgentBridgeToolDecl([])).toBeNull();
  });

  it("declared schema requires description/prompt/agent_type and accepts an optional model", () => {
    const decl = buildAgentBridgeToolDecl(CATALOG);
    const schema = decl?.inputSchema as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(schema.required).toEqual(expect.arrayContaining(["description", "prompt", "agent_type"]));
    expect(schema.required).not.toContain("model");
    expect(Object.keys(schema.properties ?? {})).toEqual(
      expect.arrayContaining(["description", "prompt", "agent_type", "model"]),
    );
  });
});

describe("buildAgentBridgeToolDecl — detach option (orchestration loop)", () => {
  const CATALOG: AgentBridgeCatalogEntry[] = [{ name: "glm-lead", description: "Leads", systemPrompt: "P" }];

  it("is not declared unless the door opts in", () => {
    const schema = buildAgentBridgeToolDecl(CATALOG)?.inputSchema as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).not.toContain("detach");
  });

  it("opted in: an optional boolean whose description tells the caller to end its turn instead of polling", () => {
    const schema = buildAgentBridgeToolDecl(CATALOG, { detach: true })?.inputSchema as {
      required?: string[];
      properties?: Record<string, { type?: string; description?: string }>;
    };
    expect(schema.properties?.detach?.type).toBe("boolean");
    expect(schema.required).not.toContain("detach");
    expect(schema.properties?.detach?.description).toMatch(/end your turn/);
    expect(schema.properties?.detach?.description).toMatch(/do not wait, poll/);
  });
});

// ---------------------------------------------------------------------------
// §3.2 — buildSessionSubagentRequest

describe("buildSessionSubagentRequest (§3.2)", () => {
  it("engine profile: prompt is systemPrompt + separator + prompt, engine is stamped, model falls back to the profile's own", () => {
    const profile: EngineProfileInfo = { engine: "codex", systemPrompt: "PERSONA BODY", model: "profile-model" };
    const request = buildSessionSubagentRequest({
      agentType: "codex-worker",
      description: "d",
      prompt: "do the task",
      spawnToolCallId: "toolu_1",
      profile,
    });
    expect(request.prompt).toBe("PERSONA BODY\n\n---\n\ndo the task");
    expect(request.engine).toBe("codex");
    expect(request.model).toBe("profile-model");
    expect(request.spawnToolCallId).toBe("toolu_1");
    expect(request.provider).toBeUndefined();
    expect(request.detach).toBeUndefined();
  });

  it("an explicit model argument outranks the profile's own model default", () => {
    const profile: EngineProfileInfo = { engine: "codex", systemPrompt: "PERSONA BODY", model: "profile-model" };
    const request = buildSessionSubagentRequest({
      agentType: "codex-worker",
      description: "d",
      prompt: "p",
      model: "explicit-model",
      spawnToolCallId: "toolu_1",
      profile,
    });
    expect(request.model).toBe("explicit-model");
  });

  it("core profile (no `profile` argument): prompt rides as-is, no `engine` key on the request", () => {
    const request = buildSessionSubagentRequest({
      agentType: "reviewer",
      description: "d",
      prompt: "review this",
      spawnToolCallId: "toolu_2",
    });
    expect(request.prompt).toBe("review this");
    expect(request.engine).toBeUndefined();
  });

  it("core and engine children preserve xhigh", () => {
    // Core children retain the declared tier.
    const coreRequest = buildSessionSubagentRequest({
      agentType: "planner",
      description: "d",
      prompt: "p",
      spawnToolCallId: "toolu_x1",
      effort: "xhigh",
    });
    expect(coreRequest.engine).toBeUndefined();
    expect(coreRequest.effort).toBe("xhigh");

    // Engine profiles (claude/codex) carry xhigh verbatim.
    for (const engine of ["claude", "codex"] as const) {
      const profile: EngineProfileInfo = { engine, systemPrompt: "PERSONA BODY" };
      const request = buildSessionSubagentRequest({
        agentType: `${engine}-worker`,
        description: "d",
        prompt: "p",
        spawnToolCallId: "toolu_x2",
        profile,
        effort: "xhigh",
      });
      expect(request.effort).toBe("xhigh");
    }
  });

  it("no model anywhere => the model key is entirely absent (no `undefined` riding the wire)", () => {
    const request = buildSessionSubagentRequest({
      agentType: "reviewer",
      description: "d",
      prompt: "p",
      spawnToolCallId: "toolu_3",
    });
    expect("model" in request).toBe(false);
  });

  // Parity pin (S1 DoD): the shared builder must reproduce EXACTLY the request
  // tools/agent.ts's runSessionTier builds for the same inputs, on three
  // fixtures spanning an engine profile with an override, an engine profile
  // without one, and a plain core session-tier call. Exercised through the
  // real createAgentTool factory (runSessionTier is module-private) with a
  // fake port that captures the request it received.
  describe("parity: byte-identical to what tools/agent.ts's runSessionTier builds", () => {
    function enginePort(agentType: string, profile: EngineProfileInfo): SubagentPort {
      return {
        listAgentTypes: () => [agentType],
        engineProfile: (t) => (t === agentType ? profile : null),
        run: async () => {
          throw new Error("inline subagents.run must not be reached");
        },
      };
    }

    async function capturedRequest(
      input: Parameters<ReturnType<typeof createAgentTool>["handler"]>[0],
      ctxOverrides: Partial<ToolContext>,
    ): Promise<SessionSubagentRequest> {
      let seen: SessionSubagentRequest | undefined;
      const port: SessionSubagentPort = {
        run: async (req) => {
          seen = req;
          return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
        },
        send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
      };
      const full = createAgentTool({ sessionTier: true });
      await full.handler(input, makeCtx({ sessionSubagents: port, ...ctxOverrides }));
      if (seen === undefined) {
        throw new Error("the port was never called");
      }
      return seen;
    }

    it("fixture 1: engine profile, explicit model override", async () => {
      const profile: EngineProfileInfo = { engine: "claude", systemPrompt: "PERSONA A", model: "profile-model-a" };
      const seen = await capturedRequest(
        { description: "d1", prompt: "task one", agent_type: "claude-worker", model: "override-model" },
        { toolCallId: "call-fx-1", subagents: enginePort("claude-worker", profile) },
      );
      const built = buildSessionSubagentRequest({
        agentType: "claude-worker",
        description: "d1",
        prompt: "task one",
        model: "override-model",
        spawnToolCallId: "call-fx-1",
        profile,
      });
      // GitHub #17 slice C: the NATIVE Agent tool defaults an
      // engine-profile session call to background; the bridge builder keeps
      // its explicit-detach contract, so the native request is the builder's
      // shape PLUS the default detach flag.
      expect(seen).toEqual({ ...built, detach: true });
    });

    it("fixture 2: engine profile, no override (falls back to the profile's own model)", async () => {
      const profile: EngineProfileInfo = { engine: "codex", systemPrompt: "PERSONA B", model: "profile-model-b" };
      const seen = await capturedRequest(
        { description: "d2", prompt: "task two", agent_type: "codex-worker" },
        { toolCallId: "call-fx-2", subagents: enginePort("codex-worker", profile) },
      );
      const built = buildSessionSubagentRequest({
        agentType: "codex-worker",
        description: "d2",
        prompt: "task two",
        spawnToolCallId: "call-fx-2",
        profile,
      });
      // GitHub #17 slice C: native engine-profile calls detach by default.
      expect(seen).toEqual({ ...built, detach: true });
    });

    it("fixture 3: plain core session-tier call (no engine profile) plus provider/detach", async () => {
      const seen = await capturedRequest(
        {
          description: "d3",
          prompt: "task three",
          agent_type: "general-purpose",
          tier: "session",
          provider: "anthropic-2",
          detach: true,
        },
        { toolCallId: "call-fx-3" },
      );
      const built = {
        ...buildSessionSubagentRequest({
          agentType: "general-purpose",
          description: "d3",
          prompt: "task three",
          spawnToolCallId: "call-fx-3",
        }),
        provider: "anthropic-2",
        detach: true,
      };
      expect(seen).toEqual(built);
    });
  });
});

// ---------------------------------------------------------------------------
// §3.4 — runAgentBridgeCall

describe("runAgentBridgeCall (§3.4)", () => {
  const CORE_ENTRY: AgentBridgeCatalogEntry = { name: "reviewer", description: "Reviews diffs", systemPrompt: "P" };
  const ENGINE_ENTRY: AgentBridgeCatalogEntry = {
    name: "codex-worker",
    description: "Runs codex tasks",
    engine: "codex",
    model: "profile-model",
    systemPrompt: "PERSONA BODY",
  };

  function portReturning(outcome: SessionSubagentOutcome): SessionSubagentPort {
    return { run: async () => outcome, send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }) };
  }

  it("unknown agent_type => isError with the exact list-bearing message, no port call", async () => {
    const port: SessionSubagentPort = {
      run: async () => {
        throw new Error("must not be reached for an unknown agent_type");
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const result = await runAgentBridgeCall(
      { agent_type: "ghost", description: "d", prompt: "p" },
      { catalog: [CORE_ENTRY, ENGINE_ENTRY], port, spawnToolCallId: "toolu_1" },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toBe('Unknown agent_type "ghost". Available agent types: reviewer, codex-worker. See the using-subagents skill.');
  });

  it("completed outcome => isError false, text is the finalText, presentation targets the session", async () => {
    const result = await runAgentBridgeCall(
      { agent_type: "codex-worker", description: "d", prompt: "p" },
      {
        catalog: [ENGINE_ENTRY],
        port: portReturning(BASE_OUTCOME),
        spawnToolCallId: BASE_OUTCOME.spawnToolCallId,
      },
    );
    expect(result.isError).toBe(false);
    // successful session outcomes append the follow-up note —
    // this BASE_OUTCOME carries a childSessionId, so the note rides along.
    expect(result.text).toBe(
      "child session done\n\n[Child session id: child-1. Pass it as continue_session in a later agent call to send a follow-up to this same child in its existing conversation.]",
    );
  });

  it("engine entry: request carries the composed prompt/engine/model (proves runAgentBridgeCall routes through buildSessionSubagentRequest)", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "codex-worker", description: "d", prompt: "do it" },
      { catalog: [ENGINE_ENTRY], port, spawnToolCallId: "toolu_2" },
    );
    expect(seen?.prompt).toBe("PERSONA BODY\n\n---\n\ndo it");
    expect(seen?.engine).toBe("codex");
    expect(seen?.model).toBe("profile-model");
    expect(seen?.spawnToolCallId).toBe("toolu_2");
  });

  it("core entry: profile body and model default reach the session child without an engine override", async () => {
    let seen: SessionSubagentRequest | undefined;
    const coreWithModel: AgentBridgeCatalogEntry = { ...CORE_ENTRY, model: "core-default-model", systemPrompt: "Привет\n\n---\n\ninside" };
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "review" },
      { catalog: [coreWithModel], port, spawnToolCallId: "toolu_3" },
    );
    expect(seen?.prompt).toBe("Привет\n\n---\n\ninside\n\n---\n\nreview");
    expect(seen?.engine).toBeUndefined();
    expect(seen?.model).toBe("core-default-model");
  });

  it("max_turns outcome => text carries the incomplete-result marker (same wording outcomeToResult produces)", async () => {
    const result = await runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "p" },
      {
        catalog: [CORE_ENTRY],
        port: portReturning({ ...BASE_OUTCOME, status: "max_turns", finalText: "partial work", turns: 4 }),
        spawnToolCallId: "toolu_4",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("INCOMPLETE SUBAGENT RESULT");
    expect(result.text).toContain("partial work");
    expect(result.text).toContain("4 turns");
  });

  it("max_turns outcome with declaredDoneAtCeiling => honest final-answer text, no incomplete marker", async () => {
    const result = await runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "p" },
      {
        catalog: [CORE_ENTRY],
        port: portReturning({
          ...BASE_OUTCOME,
          status: "max_turns",
          declaredDoneAtCeiling: true,
          finalText: "partial work",
          turns: 4,
        }),
        spawnToolCallId: "toolu_4b",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("reported the work finished");
    expect(result.text).toContain("partial work");
    expect(result.text).toContain("4 turns");
    expect(result.text).not.toContain("INCOMPLETE SUBAGENT RESULT");
  });

  it("onEvent receives start/progress/end, each stamped with the passed spawnToolCallId", async () => {
    const events: SubagentCardEvent[] = [];
    const port: SessionSubagentPort = {
      run: async (req, opts: SubagentRunOptions) => {
        opts.onProgress?.({ kind: "start", agentType: "reviewer", description: "d" });
        opts.onProgress?.({ kind: "progress", turns: 1, toolCalls: 1 });
        opts.onProgress?.({ kind: "end", status: "completed", turns: 1, durationMs: 10 });
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "p" },
      { catalog: [CORE_ENTRY], port, spawnToolCallId: "toolu_events", onEvent: (ev) => events.push(ev) },
    );
    expect(events.map((ev) => ev.type)).toEqual(["subagent_start", "subagent_progress", "subagent_end"]);
    for (const ev of events) {
      expect(ev.toolCallId).toBe("toolu_events");
    }
  });

  it("forwards a live progress responseModel onto subagent_progress, and omits the key when absent", async () => {
    const events: SubagentCardEvent[] = [];
    const port: SessionSubagentPort = {
      run: async (req, opts: SubagentRunOptions) => {
        opts.onProgress?.({ kind: "progress", turns: 1, toolCalls: 0 });
        opts.onProgress?.({ kind: "progress", turns: 2, toolCalls: 1, responseModel: "glm-5.3" });
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "p" },
      { catalog: [CORE_ENTRY], port, spawnToolCallId: "toolu_live_rm", onEvent: (ev) => events.push(ev) },
    );
    const progress = events.filter((ev) => ev.type === "subagent_progress");
    expect(progress).toHaveLength(2);
    expect("responseModel" in progress[0]!).toBe(false);
    expect(progress[1]).toMatchObject({ type: "subagent_progress", responseModel: "glm-5.3" });
  });

  it("caller-supplied signal.abort() propagates into the port's own signal, and a resulting `cancelled` outcome reads as cancelled (not the wall message)", async () => {
    const controller = new AbortController();
    let observedAbort = false;
    const port: SessionSubagentPort = {
      run: (req, opts) =>
        new Promise((resolve) => {
          opts.signal?.addEventListener("abort", () => {
            observedAbort = true;
            resolve({ ...BASE_OUTCOME, status: "cancelled", finalText: "", spawnToolCallId: req.spawnToolCallId });
          });
        }),
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const promise = runAgentBridgeCall(
      { agent_type: "reviewer", description: "d", prompt: "p" },
      { catalog: [CORE_ENTRY], port, spawnToolCallId: "toolu_5", signal: controller.signal },
    );
    controller.abort();
    const result = await promise;
    expect(observedAbort).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.text).toBe("Agent: the subagent was cancelled.");
  });

  it("wall timeout: the call is aborted and reported as `error` with the exact wall message, not the port's own outcome", async () => {
    vi.useFakeTimers();
    try {
      const port: SessionSubagentPort = {
        run: (req, opts) =>
          new Promise((resolve) => {
            opts.signal?.addEventListener("abort", () => {
              resolve({ ...BASE_OUTCOME, status: "cancelled", finalText: "", spawnToolCallId: req.spawnToolCallId });
            });
          }),
        send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
      };
      const promise = runAgentBridgeCall(
        { agent_type: "reviewer", description: "d", prompt: "p" },
        { catalog: [CORE_ENTRY], port, spawnToolCallId: "toolu_6", wallMs: 10 },
      );
      await vi.advanceTimersByTimeAsync(10);
      const result = await promise;
      expect(result.isError).toBe(true);
      expect(result.text).toBe("Agent: the child session exceeded the 10ms wall and was cancelled.");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runAgentBridgeCall — detach", () => {
  const ENTRY: AgentBridgeCatalogEntry = { name: "glm-lead", description: "Leads", model: "glm-5.3", systemPrompt: "LEAD BODY" };

  it("detach:true rides the request; the admit text is returned and no card is fabricated", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        // The host port's detached admit: status completed, background text, no subagent_start.
        return {
          status: "completed",
          finalText: "Agent: child session child-9 started in the background.",
          truncated: false,
          turns: 0,
          toolCalls: 0,
          durationMs: 3,
          childSessionId: "child-9",
          parentSessionId: "parent-1",
          spawnToolCallId: req.spawnToolCallId,
        };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const result = await runAgentBridgeCall(
      { agent_type: "glm-lead", description: "d", prompt: "do it", detach: true },
      { catalog: [ENTRY], port, spawnToolCallId: "call_7" },
    );
    expect(seen?.detach).toBe(true);
    expect(seen?.prompt).toBe("LEAD BODY\n\n---\n\ndo it");
    // the detached admit passthrough now also carries the
    // follow-up note (off the OUTPUT childSessionId — no card is fabricated).
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Agent: child session child-9 started in the background.");
    expect(result.text).toContain("[Child session id: child-9");
    expect(result.text).toContain("continue_session");
  });

  it("no detach => the request carries no detach key at all (sync join, unchanged)", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { status: "completed", finalText: "ok", truncated: false, turns: 1, toolCalls: 0, durationMs: 1, childSessionId: "c", parentSessionId: "p", spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall({ agent_type: "glm-lead", description: "d", prompt: "p" }, { catalog: [ENTRY], port, spawnToolCallId: "call_8" });
    expect(seen !== undefined && "detach" in seen).toBe(false);
  });
});

describe("runAgentBridgeCall — continue_session (follow-up to a finished child)", () => {
  const ENTRY: AgentBridgeCatalogEntry = { name: "glm-lead", description: "Leads", model: "glm-5.3", systemPrompt: "LEAD BODY" };
  const ENGINE_ENTRY: AgentBridgeCatalogEntry = { name: "codex-worker", description: "W", engine: "codex", systemPrompt: "B" };

  function capturingPort(): { port: SessionSubagentPort; seen: () => SessionSubagentRequest | undefined } {
    let seen: SessionSubagentRequest | undefined;
    return {
      seen: () => seen,
      port: {
        run: async (req) => {
          seen = req;
          return { status: "completed", finalText: "ok", truncated: false, turns: 0, toolCalls: 0, durationMs: 1, childSessionId: "child-9", parentSessionId: "p", spawnToolCallId: req.spawnToolCallId };
        },
        send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
      },
    };
  }

  it("names the child to resume and sends ONLY the follow-up: no profile body again, no model override", async () => {
    const { port, seen } = capturingPort();
    await runAgentBridgeCall(
      { agent_type: "glm-lead", description: "d", prompt: "fix defect 1", model: "glm-other", detach: true, continue_session: "child-9" },
      { catalog: [ENTRY], port, spawnToolCallId: "call_9" },
    );
    expect(seen()).toMatchObject({ resumeChildSessionId: "child-9", prompt: "fix defect 1", detach: true });
    expect(seen() !== undefined && "model" in seen()!).toBe(false);
  });

  it("an engine profile cannot be continued — refused before the port is called", async () => {
    const { port, seen } = capturingPort();
    const result = await runAgentBridgeCall(
      { agent_type: "codex-worker", description: "d", prompt: "p", continue_session: "child-9" },
      { catalog: [ENGINE_ENTRY], port, spawnToolCallId: "call_10" },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/continue_session is supported only/);
    expect(seen()).toBeUndefined();
  });

  it("is declared only when the door opts in, and decodes as a non-empty string", () => {
    const plain = buildAgentBridgeToolDecl([ENTRY])?.inputSchema as { properties?: Record<string, unknown> };
    expect(Object.keys(plain.properties ?? {})).not.toContain("continue_session");
    const opted = buildAgentBridgeToolDecl([ENTRY], { continueSession: true })?.inputSchema as {
      required?: string[];
      properties?: Record<string, { type?: string }>;
    };
    expect(opted.properties?.continue_session?.type).toBe("string");
    expect(opted.required).not.toContain("continue_session");
    expect(decodeAgentBridgeCallInput({ agent_type: "a", description: "d", prompt: "p", continue_session: "c-1" })).toEqual({
      agent_type: "a", description: "d", prompt: "p", continue_session: "c-1",
    });
    expect(decodeAgentBridgeCallInput({ agent_type: "a", description: "d", prompt: "p", continue_session: "" })).toBeNull();
    expect(decodeAgentBridgeCallInput({ agent_type: "a", description: "d", prompt: "p", continue_session: 7 })).toBeNull();
  });

  it("decl copy: continue_session names where the id comes from; detach mentions continue_session", () => {
    const opted = buildAgentBridgeToolDecl([ENTRY], { continueSession: true, detach: true })?.inputSchema as {
      properties?: Record<string, { description?: string }>;
    };
    expect(opted?.properties?.continue_session?.description).toMatch(/stated in that call's result/);
    expect(opted?.properties?.continue_session?.description).toMatch(/<agent-id>/);
    expect(opted?.properties?.detach?.description).toContain("continue_session");
  });
});

describe("runAgentBridgeCall — childSessionId discoverability", () => {
  const ENTRY: AgentBridgeCatalogEntry = { name: "glm-lead", description: "Leads", model: "glm-5.3", systemPrompt: "LEAD BODY" };

  it("sync call: the result text carries the child session id and the continue_session hint (with progress)", async () => {
    const port: SessionSubagentPort = {
      run: async (_req, opts) => {
        opts.onProgress?.({ kind: "start", agentType: "glm-lead", description: "d" });
        return {
          status: "completed",
          finalText: "all done",
          truncated: false,
          turns: 1,
          toolCalls: 2,
          durationMs: 5,
          childSessionId: "child-9",
          parentSessionId: "parent-1",
          spawnToolCallId: "call_x",
        };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const result = await runAgentBridgeCall(
      { agent_type: "glm-lead", description: "d", prompt: "p" },
      { catalog: [ENTRY], port, spawnToolCallId: "call_x" },
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("all done");
    expect(result.text).toContain("child-9");
    expect(result.text).toContain("continue_session");
  });

  it("sync call with NO progress: the hint still rides (output-id seam, no card required)", async () => {
    const port: SessionSubagentPort = {
      run: async (req) => ({
        status: "completed",
        finalText: "done quietly",
        truncated: false,
        turns: 0,
        toolCalls: 0,
        durationMs: 1,
        childSessionId: "child-9",
        parentSessionId: "p",
        spawnToolCallId: req.spawnToolCallId,
      }),
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const result = await runAgentBridgeCall(
      { agent_type: "glm-lead", description: "d", prompt: "p" },
      { catalog: [ENTRY], port, spawnToolCallId: "call_y" },
    );
    expect(result.text).toContain("[Child session id: child-9");
    expect(result.text).toContain("continue_session");
  });

  it("detach: the admit passthrough carries id + hint", async () => {
    const port: SessionSubagentPort = {
      run: async (req) => ({
        status: "completed",
        finalText: "Agent: child session child-9 started in the background.",
        truncated: false,
        turns: 0,
        toolCalls: 0,
        durationMs: 3,
        childSessionId: "child-9",
        parentSessionId: "parent-1",
        spawnToolCallId: req.spawnToolCallId,
      }),
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    const result = await runAgentBridgeCall(
      { agent_type: "glm-lead", description: "d", prompt: "p", detach: true },
      { catalog: [ENTRY], port, spawnToolCallId: "call_z" },
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("child-9");
    expect(result.text).toContain("continue_session");
  });
});

describe("decodeAgentBridgeCallInput (slice S4)", () => {
  it("a well-formed args object decodes verbatim, including the optional model", () => {
    expect(
      decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", model: "opus" }),
    ).toEqual({ agent_type: "reviewer", description: "d", prompt: "p", model: "opus" });
  });

  it("model is omitted from the result when the wire args omit it", () => {
    expect(decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", detach: true })).toEqual({
      agent_type: "reviewer",
      description: "d",
      prompt: "p",
      detach: true,
    });
    // An explicit false overrides an orchestrator's default detach policy.
    expect(decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", detach: false })).toEqual({
      agent_type: "reviewer",
      description: "d",
      prompt: "p",
      detach: false,
    });
    expect(decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", detach: "yes" })).toBeNull();
    expect(decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p" })).toEqual({
      agent_type: "reviewer",
      description: "d",
      prompt: "p",
    });
  });

  for (const field of ["agent_type", "description", "prompt"] as const) {
    it(`missing "${field}" decodes to null`, () => {
      const args: Record<string, unknown> = { agent_type: "reviewer", description: "d", prompt: "p" };
      delete args[field];
      expect(decodeAgentBridgeCallInput(args)).toBeNull();
    });

    it(`a non-string "${field}" decodes to null`, () => {
      expect(
        decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", [field]: 42 }),
      ).toBeNull();
    });

    it(`an empty-string "${field}" decodes to null`, () => {
      expect(
        decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", [field]: "" }),
      ).toBeNull();
    });
  }

  it("a non-string, present model decodes to null", () => {
    expect(
      decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", model: 7 }),
    ).toBeNull();
  });

  it("an empty-string model decodes to null", () => {
    expect(
      decodeAgentBridgeCallInput({ agent_type: "reviewer", description: "d", prompt: "p", model: "" }),
    ).toBeNull();
  });
});

describe("runAgentBridgeCall — profile effort", () => {
  const PLANNER: AgentBridgeCatalogEntry = { name: "glm-planner", description: "Plans", model: "glm-5.3", effort: "high", systemPrompt: "PLAN BODY" };

  function capture(): { port: SessionSubagentPort; seen: () => SessionSubagentRequest | undefined } {
    let seen: SessionSubagentRequest | undefined;
    return {
      seen: () => seen,
      port: {
        run: async (req) => {
          seen = req;
          return { status: "completed", finalText: "ok", truncated: false, turns: 0, toolCalls: 0, durationMs: 1, childSessionId: "c", parentSessionId: "p", spawnToolCallId: req.spawnToolCallId };
        },
        send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
      },
    };
  }

  it("a fresh call carries the profile's effort on the request", async () => {
    const { port, seen } = capture();
    await runAgentBridgeCall({ agent_type: "glm-planner", description: "d", prompt: "plan it" }, { catalog: [PLANNER], port, spawnToolCallId: "call_1" });
    expect(seen()?.effort).toBe("high");
  });

  it("a continued child keeps its own tier — no effort rides the follow-up", async () => {
    const { port, seen } = capture();
    await runAgentBridgeCall(
      { agent_type: "glm-planner", description: "d", prompt: "again", continue_session: "child-1" },
      { catalog: [PLANNER], port, spawnToolCallId: "call_2" },
    );
    expect(seen() !== undefined && "effort" in seen()!).toBe(false);
  });

  it("a profile without effort puts no effort key on the wire", async () => {
    const { port, seen } = capture();
    await runAgentBridgeCall(
      { agent_type: "plain", description: "d", prompt: "p" },
      { catalog: [{ name: "plain", description: "P", systemPrompt: "B" }], port, spawnToolCallId: "call_3" },
    );
    expect(seen() !== undefined && "effort" in seen()!).toBe(false);
  });

  it("the tool description names the profile's effort", () => {
    expect(buildAgentBridgeToolDecl([PLANNER])?.description).toContain("- glm-planner (core, model glm-5.3, effort high): Plans");
  });
});

// ---------------------------------------------------------------------------
// profile turn budget (maxTurns) on the session-tier request.

describe("buildSessionSubagentRequest — maxTurns", () => {
  it("forwards a defined maxTurns onto the request", () => {
    const request = buildSessionSubagentRequest({
      agentType: "reviewer",
      description: "d",
      prompt: "p",
      spawnToolCallId: "toolu_mt_1",
      maxTurns: 12,
    });
    expect(request.maxTurns).toBe(12);
  });

  it("omits the maxTurns key entirely when absent (no undefined riding the wire)", () => {
    const request = buildSessionSubagentRequest({
      agentType: "reviewer",
      description: "d",
      prompt: "p",
      spawnToolCallId: "toolu_mt_2",
    });
    expect("maxTurns" in request).toBe(false);
  });
});

describe("runAgentBridgeCall — catalog maxTurns", () => {
  it("a fresh bridge call forwards the catalog entry's budget onto the request", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "budgeted", description: "d", prompt: "p" },
      { catalog: [{ name: "budgeted", description: "B", systemPrompt: "S", maxTurns: 7 }], port, spawnToolCallId: "toolu_mt_3" },
    );
    expect(seen?.maxTurns).toBe(7);
  });

  it("a fresh bridge call without a catalog budget puts no maxTurns key on the request", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "plain", description: "d", prompt: "p" },
      { catalog: [{ name: "plain", description: "B", systemPrompt: "S" }], port, spawnToolCallId: "toolu_mt_4" },
    );
    expect(seen !== undefined && "maxTurns" in seen!).toBe(false);
  });

  it("continue_session omits the budget (a continued child keeps its session's own)", async () => {
    let seen: SessionSubagentRequest | undefined;
    const port: SessionSubagentPort = {
      run: async (req) => {
        seen = req;
        return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
      },
      send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
    };
    await runAgentBridgeCall(
      { agent_type: "budgeted", description: "d", prompt: "again", continue_session: "child-9" },
      { catalog: [{ name: "budgeted", description: "B", systemPrompt: "S", maxTurns: 7 }], port, spawnToolCallId: "toolu_mt_5" },
    );
    expect(seen !== undefined && "maxTurns" in seen!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// profile connection routing on the bridge path (the codex
// supervisor bridge and the Claude MCP bridge share runAgentBridgeCall). A
// routed catalog entry's declared target rides the CREATING spawn only; a
// continuation keeps the child's original connection. The tool description
// surfaces the route as a `[connection: …]` / `[provider: …]` marker.

describe("runAgentBridgeCall — profile connection routing", () => {
  function capturePort(): { port: SessionSubagentPort; seen: () => SessionSubagentRequest | undefined } {
    let seen: SessionSubagentRequest | undefined;
    return {
      seen: () => seen,
      port: {
        run: async (req) => {
          seen = req;
          return { ...BASE_OUTCOME, spawnToolCallId: req.spawnToolCallId };
        },
        send: async () => ({ ok: false, reason: "unavailable", message: "fake port: send is not exercised by this test" }),
      },
    };
  }

  it("a connection-routed entry => the creating spawn carries connectionId, no provider", async () => {
    const { port, seen } = capturePort();
    await runAgentBridgeCall(
      { agent_type: "glm-planner", description: "d", prompt: "p" },
      {
        catalog: [{ name: "glm-planner", description: "Plans", systemPrompt: "S", connection: "conn-glm" }],
        port,
        spawnToolCallId: "toolu_r1",
      },
    );
    expect(seen()?.connectionId).toBe("conn-glm");
    expect(seen() !== undefined && "provider" in seen()!).toBe(false);
  });

  it("a provider-routed entry => the creating spawn carries provider, no connectionId", async () => {
    const { port, seen } = capturePort();
    await runAgentBridgeCall(
      { agent_type: "ds-executor", description: "d", prompt: "p" },
      {
        catalog: [{ name: "ds-executor", description: "Exec", systemPrompt: "S", provider: "deepseek" }],
        port,
        spawnToolCallId: "toolu_r2",
      },
    );
    expect(seen()?.provider).toBe("deepseek");
    expect(seen() !== undefined && "connectionId" in seen()!).toBe(false);
  });

  it("continue_session on a routed entry => neither routing key rides the resume", async () => {
    const { port, seen } = capturePort();
    await runAgentBridgeCall(
      { agent_type: "glm-planner", description: "d", prompt: "again", continue_session: "child-9" },
      {
        catalog: [{ name: "glm-planner", description: "Plans", systemPrompt: "S", connection: "conn-glm" }],
        port,
        spawnToolCallId: "toolu_r3",
      },
    );
    expect(seen()?.resumeChildSessionId).toBe("child-9");
    expect(seen() !== undefined && "connectionId" in seen()!).toBe(false);
    expect(seen() !== undefined && "provider" in seen()!).toBe(false);
  });

  it("buildAgentBridgeToolDecl marks the route with [connection: …] / [provider: …]", () => {
    const decl = buildAgentBridgeToolDecl([
      { name: "glm-planner", description: "Plans", systemPrompt: "S", connection: "conn-glm" },
      { name: "ds-executor", description: "Exec", systemPrompt: "S", provider: "deepseek" },
    ]);
    expect(decl?.description).toContain("[connection: conn-glm]");
    expect(decl?.description).toContain("[provider: deepseek]");
  });
});
