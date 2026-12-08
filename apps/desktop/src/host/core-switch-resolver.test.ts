import { chmod, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it,expect,vi } from "vitest";
import { SqlitePersistenceAdapter,SessionPermissionRules,executeToolCall,type AgentLoopConfig,type PreviewPort } from "@anycode/core";
import { createProductionCoreResolver } from "./core-switch-resolver.js";
import { createSwitchEngineFactory } from "./engine-switch-factory.js";
import { IpcPermissionBroker } from "./permission-broker.js";
import { createChildSessionPort } from "./child-session-port.js";
import { bindRuntimeOrchestration } from "./runtime-orchestration.js";
import { RoleHealthCache } from "./role-route.js";
import { ScriptedModelPort,textStep } from "./test-harness.js";

describe("production core switch resolver",() => {
  it.each([undefined, false, true])("loads workspace instructions, model-specific children and replay overrides (shell=%s)",async shellReplay => {
    const dir=await mkdtemp(join(tmpdir(),"core-resolver-"));
    const workspace=join(dir,"workspace"),home=join(dir,"home"),settingsPath=join(dir,"settings.json");
    const database=new SqlitePersistenceAdapter(":memory:");
    const broker=new IpcPermissionBroker(() => {});
    const routing=createChildSessionPort({parentSessionId:"logical",send:() => {},subscribe:() => () => {},getPermissionMode:() => "plan"});
    const cleanup=vi.fn();
    const preview:PreviewPort={open:vi.fn(async () => ({ok:false as const,error:"unused"})),screenshot:vi.fn(async () => ({ok:false as const,error:"unused"})),
      read:vi.fn(async () => ({ok:true as const,value:{previewId:"preview",url:"http://localhost",text:"browser from candidate"}}))};
    const endpoints=new Map<string,{providerName?:string;preserveReasoning?:boolean}>();
    const ports=new Map<string,ScriptedModelPort>();
    let config:AgentLoopConfig | undefined;
    let runtime:import("./session.js").SwitchRuntime | import("./engines/session-engine.js").SessionEngine | undefined;
    try {
      await mkdir(join(workspace,".anycode","skills","project-skill"),{recursive:true});
      await mkdir(join(workspace,".anycode","workflows"),{recursive:true});
      await mkdir(join(workspace,".anycode","agents"),{recursive:true});
      await mkdir(join(home,".anycode"),{recursive:true});
      await writeFile(join(workspace,"AGENTS.md"),"Project instruction: always keep the lighthouse marker.\n");
      await writeFile(join(home,"AGENTS.md"),"User instruction: preserve the compass marker.\n");
      await writeFile(join(workspace,".anycode","skills","project-skill","SKILL.md"),"---\nname: project-skill\ndescription: Project skill for this workspace\n---\nProject skill body from disk.\n");
      await writeFile(join(workspace,".anycode","agents","workspace-reader.md"),"---\nname: workspace-reader\ndescription: Read project details\ntools: [Read]\n---\nRead the lighthouse instructions.\n");
      await writeFile(join(workspace,".anycode","workflows","project-flow.json"),JSON.stringify({name:"project-flow",description:"Project workflow",steps:[{id:"read",agentType:"general-purpose",promptTemplate:"Read ${input}"}]}));
      await writeFile(settingsPath,JSON.stringify({version:2,provider:{activeConnectionId:"pinned",connections:[{id:"pinned",providerId:"",model:"parent-model",models:["parent-model","child-model"],
        modelOverrides:{"parent-model":{contextWindowTokens:64000,preserveReasoning:false,reasoningSupported:true,effortLevels:["low","high"]},"child-model":{contextWindowTokens:32000,reasoningReplayRejection:{reason:"provider-rejected",baseUrl:"https://api.anthropic.com"},reasoningSupported:true,effortLevels:["low","high"]}}}]},
        tools:{direnv:true},permissions:{alwaysAllow:[]},ui:{theme:"system"},security:{allowWeakSecretStorage:false}}));
      if (process.platform !== "win32") {
        await writeFile(join(workspace,"direnv"), "#!/bin/sh\nprintf '%s' '{\"SWITCH_DIRENV\":\"loaded\"}'\n");
        await chmod(join(workspace,"direnv"),0o755);
      }
      await database.createSession({id:"logical",workspace,model:"parent-model",mode:"plan",connectionId:"pinned"});
      const source = database.ensureRuntimeSession("logical");
      if (shellReplay === undefined) {
        const core = { model: "parent-model", mode: "plan", effort: "low" };
        database.updateRuntimeSettings("logical", source.activeSegmentId, core, core);
        const payload = "history";
        database.commitRuntimeSwitch("logical", "core", {
          expectedRevision: source.revision, sourceSegmentId: source.activeSegmentId, sourceItems: [],
          segment: { id: "native", engine: "claude", selected: { model: "opus", mode: "read-only" }, applied: { model: "opus", mode: "read-only" },
            startedAt: Date.now(), accountScope: "", nativeState: "fresh", coverage: "available_history" },
          boundary: { id: "native", segmentId: "native", text: "Switched to Claude", createdAt: Date.now() },
          handoff: { id: "native", segmentId: "native", sourceWatermark: null, payload,
            digest: createHash("sha256").update(payload).digest("hex"), state: "pending" },
        });
      }
      const runtimeId = database.loadRuntimeSession("logical")!.activeSegmentId;
      const resolver=createProductionCoreResolver({workspace,home,sessionId:"logical",runtimeId,connectionId:"pinned",database,broker,rules:new SessionPermissionRules(),
        sourceEnv:{ANYCODE_MODEL:"parent-model",ANYCODE_API_KEY:"fixture-key",ANYCODE_BASE_URL:"https://api.anthropic.com",ANYCODE_SETTINGS_PATH:settingsPath,
          ANYCODE_REASONING_HISTORY:"none", ANYCODE_PRESERVE_REASONING:String(shellReplay ?? false), ...(shellReplay === undefined ? {ANYCODE_PRESERVE_REASONING_FROM_SETTINGS:"1"} : {}),
          ANYCODE_CHILD_MODELS:JSON.stringify(["parent-model","child-model"]),ANYCODE_REASONING_EFFORT:"high"},
        projectTrusted:true,health:new RoleHealthCache(),preview,fullBrowserAccess:() => false,mcpSecrets:() => undefined,
        createRouting:async () => ({port:routing,cleanup,configure:next => {bindRuntimeOrchestration(next.engine,{ownerSessionId:"logical",port:routing,baseMode:() => next.engine.mode()});}}),
        ownsRuntime:() => true,notifyModeChanged:() => {},refreshModelSettings:() => {},sendProviderEvent:() => {},
        createModelPort:endpoint => {endpoints.set(endpoint.model,endpoint);const port=new ScriptedModelPort([textStep("candidate answer"),textStep("workflow answer"),textStep("other answer")]);ports.set(endpoint.model,port);return port;},
      });
      const factory=createSwitchEngineFactory({engineSwitchEnabled:true,workspace,sessionId:"logical",resolveCore:async request => {
        const resolved=await resolver(request);config=resolved?.options.config;return resolved;
      },resolveCodex:async () => undefined,resolveClaude:async () => undefined})!;
      runtime=await factory("core","parent-model");
      if (!("engine" in runtime) || !config) throw new Error("Core resolver did not prepare a runtime");
      if (process.platform !== "win32") {
        const result=await config.ports.exec.run({command:'printf "%s" "$SWITCH_DIRENV"',cwd:workspace,bashTool:true,timeoutMs:5000,env:{PATH:workspace}});
        expect(result).toMatchObject({status:"completed",stdout:"loaded"});
      }
      for await (const _ of runtime.engine.runTurn("verify project context",{signal:new AbortController().signal})) { /* drain */ }
      const request=ports.get("parent-model")!.requests[0]!;
      expect(request.reasoningEffort).toBe(shellReplay === undefined ? "low" : "high");
      for (const marker of ["lighthouse marker","compass marker","project-skill","project-flow","workspace-reader","BrowserRead"]) expect(request.system).toContain(marker);
      const dispatch={...config,askClassifier:undefined};
      const skill=await executeToolCall(dispatch,{id:"skill",name:"Skill",input:{name:"project-skill"}});
      expect(skill.status).toBe("success");expect(skill.modelText).toContain("Project skill body from disk");
      const browser=await executeToolCall(dispatch,{id:"browser",name:"BrowserRead",input:{}});
      expect(browser.status).toBe("success");expect(browser.modelText).toContain("browser from candidate");expect(preview.read).toHaveBeenCalledOnce();
      expect(config.workflows!.list().some(flow => flow.name === "project-flow")).toBe(true);
      const workflow=await executeToolCall(dispatch,{id:"workflow",name:"Workflow",input:{name:"project-flow",input:"workspace"}});
      expect(workflow.status).toBe("success");
      const child=await config.subagents!.run({agentType:"general-purpose",description:"Use explicit child model",prompt:"read instructions",model:"child-model"},{});
      expect(child.status).toBe("completed");
      const childRequest=ports.get("child-model")!.requests[0]!;
      expect(childRequest.system).toContain("lighthouse marker");
      expect(childRequest.reasoningEffort).toBe(shellReplay === undefined ? "low" : "high");
      expect(endpoints.get("parent-model")).toMatchObject({providerName:"Anthropic",reasoningHistory:"none",preserveReasoning:shellReplay ?? false});
      expect(endpoints.get("child-model")).toMatchObject({providerName:"Anthropic",reasoningHistory:"none",preserveReasoning:shellReplay,reasoningReplayRejected:true});
      expect(config.registry.list()).toEqual(expect.arrayContaining(["BrowserOpen","BrowserRead","BrowserScreenshot","BrowserClick","BrowserEval","Skill","Workflow","ListConnections"]));
      await expect(config.subagents!.run({agentType:"general-purpose",description:"Unknown child model",prompt:"read",model:"foreign-model"},{})).resolves.toMatchObject({status:"error"});
    } finally {
      if (runtime && "engine" in runtime) await runtime.engine.dispose("session-close");
      await database.close();await rm(dir,{recursive:true,force:true});
    }
    expect(cleanup).toHaveBeenCalledOnce();
  }, 15000);
  it.each([
    { name: "a saved Go effort declared only by the fetched route", model: "deepseek-v4.1-flash", go: true, effort: "medium" as const },
    { name: "a catalog model alongside manual entries", model: "glm-5.4", go: false, effort: "high" as const },
  ])("restores $name after a Claude round trip", async ({ model, go, effort }) => {
    const dir = await mkdtemp(join(tmpdir(), "core-resolver-round-trip-"));
    const database = new SqlitePersistenceAdapter(":memory:");
    const connectionId = "pinned";
    const settingsPath = join(dir, "settings.json");
    const routing = createChildSessionPort({ parentSessionId: "logical", send: () => {}, subscribe: () => () => {}, getPermissionMode: () => "plan" });
    let runtime: import("./session.js").SwitchRuntime | import("./engines/session-engine.js").SessionEngine | undefined;
    try {
      await writeFile(settingsPath, JSON.stringify({ version: 2, provider: { activeConnectionId: connectionId, connections: [{
        id: connectionId, ...(go ? { providerId: "opencode", model, modelRoutes: {
          version: 1, fetchedAt: "2026-10-01T00:00:00.000Z", models: { [model]: { kind: "route", route: {
            transport: "openai-chat-completions", baseUrl: "https://opencode.ai/inference/go/openai/v1",
            metadata: { capabilities: { reasoning: { supported: true, effort: ["low", "medium", "high"], default: { type: "effort", value: "low" } } } },
          } } },
        } } : { providerId: "z-ai", model: "glm-5.3", models: ["x"] }),
      }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false } }));
      await database.createSession({ id: "logical", workspace: dir, model, mode: "plan", connectionId });
      const source = database.ensureRuntimeSession("logical");
      database.saveCoreSessionSelection("logical", { model, connectionId, effort });
      const payload = "history";
      database.commitRuntimeSwitch("logical", "core", {
        expectedRevision: source.revision, sourceSegmentId: source.activeSegmentId, sourceItems: [],
        segment: { id: "native", engine: "claude", selected: { model: "opus", mode: "read-only" },
          applied: { model: "opus", mode: "read-only" }, startedAt: Date.now(), accountScope: "",
          nativeState: "fresh", coverage: "available_history" },
        boundary: { id: "native", segmentId: "native", text: "Switched to Claude", createdAt: Date.now() },
        handoff: { id: "native", segmentId: "native", sourceWatermark: null, payload,
          digest: createHash("sha256").update(payload).digest("hex"), state: "pending" },
      });
      const port = new ScriptedModelPort([textStep("done")]);
      const resolver = createProductionCoreResolver({
        workspace: dir, home: dir, sessionId: "logical", runtimeId: "native", connectionId, database,
        broker: new IpcPermissionBroker(() => {}), rules: new SessionPermissionRules(),
        sourceEnv: {
          ANYCODE_MODEL: model, ANYCODE_PROVIDER_ID: go ? "opencode" : "z-ai",
          ...(go ? { ANYCODE_AUTOMATIC_MODEL_ROUTING: "1" } : {}),
          ANYCODE_BASE_URL: go ? "https://opencode.ai/inference/go/anthropic/v1" : "https://api.z.ai/api/anthropic",
          ANYCODE_API_KEY: "fixture-key", ANYCODE_SETTINGS_PATH: settingsPath,
        },
        projectTrusted: true, health: new RoleHealthCache(),
        preview: { open: async () => ({ ok: false, error: "unused" }), screenshot: async () => ({ ok: false, error: "unused" }),
          read: async () => ({ ok: false, error: "unused" }) },
        fullBrowserAccess: () => false, mcpSecrets: () => undefined,
        createRouting: async () => ({ port: routing, cleanup: () => {}, configure: () => {} }),
        ownsRuntime: () => true, notifyModeChanged: () => {}, refreshModelSettings: () => {}, sendProviderEvent: () => {},
        createModelPort: () => port,
      });
      const factory = createSwitchEngineFactory({ engineSwitchEnabled: true, workspace: dir, sessionId: "logical",
        resolveCore: resolver, resolveCodex: async () => undefined, resolveClaude: async () => undefined })!;
      runtime = await factory("core", model);
      if (!("engine" in runtime)) throw new Error("Core resolver did not prepare a runtime");
      if (go) expect(runtime.callbacks?.effortResolution?.levels(model)).toEqual(["low", "medium", "high"]);
      for await (const _ of runtime.engine.runTurn("Check the switched model's effort.", { signal: new AbortController().signal })) { /* drain */ }
      expect(port.requests[0]?.reasoningEffort).toBe(effort);
      if (!go) expect(runtime.engine.switchModel?.("glm-5.3-flash", "high", true)).toMatchObject({
        model: "glm-5.3-flash", reasoningEffort: "high",
      });
    } finally {
      if (runtime && "engine" in runtime) await runtime.engine.dispose("session-close");
      await database.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);

});
