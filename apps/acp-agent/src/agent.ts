import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  RequestError,
  type Agent,
  type AgentSideConnection,
  type AuthenticateRequest,
  type CancelNotification,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import type { SessionOptionsCatalog } from "@anycode/core/sessions-api-contract";
import { normalize, type Preferences, type SelectionField } from "./options.js";
import { explain, ShimSession, type ShimContext } from "./session.js";
import type { SessionsClient } from "./sessions-client.js";
import { AGENT_VERSION } from "./version.js";

export interface AgentOptions {
  client: SessionsClient;
  preferences: Preferences;
  log(message: string): void;
  waitMs?: number;
}

const SELECTABLE = new Set<string>(["engine", "connection", "model", "effort", "mode"]);

const sameFolder = async (a: string, b: string): Promise<boolean> => {
  const canon = (p: string) => realpath(p).catch(() => resolve(p));
  return (await canon(a)) === (await canon(b));
};

export function createAgent(conn: AgentSideConnection, options: AgentOptions): Agent {
  const sessions = new Map<string, ShimSession>();
  const ctx: ShimContext = { client: options.client, conn, log: options.log, waitMs: options.waitMs ?? 15_000 };

  const get = (id: string): ShimSession => {
    const session = sessions.get(id);
    if (!session) throw RequestError.invalidParams(undefined, `Unknown session ${id}`);
    return session;
  };

  return {
    // Always succeeds: "AnyCode is not running" is reported by session/new, where the IDE shows it.
    async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        agentInfo: { name: "anycode", title: "AnyCode", version: AGENT_VERSION },
        authMethods: [],
      };
    },

    async authenticate(_params: AuthenticateRequest) {
      return {};
    },

    async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
      let catalog: SessionOptionsCatalog;
      try {
        const projects = await options.client.call<{ projects: Array<{ workspace: string }> }>("list_agent_projects", {});
        let allowed = false;
        for (const project of projects.projects) {
          if (await sameFolder(project.workspace, params.cwd)) allowed = true;
        }
        if (!allowed) {
          throw new RequestError(-32000, `AnyCode has not enabled "Allow agents to open tasks here" for ${params.cwd} (sidebar project menu).`);
        }
        catalog = await options.client.call<SessionOptionsCatalog>("list_session_options", { workspace: params.cwd });
      } catch (error) {
        throw explain(error, params.cwd);
      }
      const session = new ShimSession(ctx, params.cwd, catalog, normalize(catalog, options.preferences));
      sessions.set(session.id, session);
      const { options: configOptions, modes } = session.config();
      return { sessionId: session.id, configOptions, modes };
    },

    async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
      const session = get(params.sessionId);
      if (!SELECTABLE.has(params.configId)) throw RequestError.invalidParams(undefined, `Unknown option ${params.configId}`);
      if (typeof params.value !== "string") throw RequestError.invalidParams(undefined, "Expected a string value");
      await session.setOption(params.configId as SelectionField, params.value);
      return { configOptions: session.config().options };
    },

    async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
      const session = get(params.sessionId);
      await session.setOption("mode", params.modeId);
      await conn.sessionUpdate({ sessionId: session.id, update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId } });
      return {};
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      const session = get(params.sessionId);
      const parts: string[] = [];
      for (const block of params.prompt) {
        if (block.type === "text") parts.push(block.text);
        else if (block.type === "resource_link") parts.push(`[${block.name}](${block.uri})`);
      }
      return { stopReason: await session.prompt(parts.join("\n\n")) };
    },

    async cancel(params: CancelNotification): Promise<void> {
      await sessions.get(params.sessionId)?.cancel();
    },
  };
}
