import { ClientSideConnection, ndJsonStream, AgentSideConnection, PROTOCOL_VERSION, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from "@agentclientprotocol/sdk";
import { createAgent } from "../src/agent.js";
import type { Preferences } from "../src/options.js";
import { createSessionsClient } from "../src/sessions-client.js";
import type { FakeSessionsApi } from "./fake-sessions-api.js";

export interface Harness {
  client: ClientSideConnection;
  updates: SessionNotification[];
  permissions: RequestPermissionRequest[];
  logs: string[];
  /** Decides the IDE's answer to requestPermission. */
  respond: (request: RequestPermissionRequest) => RequestPermissionResponse | Promise<RequestPermissionResponse>;
  newSession(cwd?: string): ReturnType<ClientSideConnection["newSession"]>;
}

export function createHarness(fake: Pick<FakeSessionsApi, "discoveryPath">, preferences: Preferences = {}, discoveryPath = fake.discoveryPath): Harness {
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  const logs: string[] = [];
  const sessionsClient = createSessionsClient(discoveryPath);
  new AgentSideConnection((conn) => createAgent(conn, { client: sessionsClient, preferences, log: (m) => logs.push(m), waitMs: 200 }), ndJsonStream(a2c.writable, c2a.readable));
  const harness: Harness = {
    updates: [],
    permissions: [],
    logs,
    respond: () => ({ outcome: { outcome: "cancelled" } }),
    client: undefined as never,
    newSession: (cwd = "/work/project") => harness.client.newSession({ cwd, mcpServers: [] }),
  };
  harness.client = new ClientSideConnection(
    () => ({
      async sessionUpdate(params) { harness.updates.push(params); },
      async requestPermission(params) { harness.permissions.push(params); return harness.respond(params); },
    }),
    ndJsonStream(c2a.writable, a2c.readable),
  );
  return harness;
}

export const initialize = (h: Harness) => h.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });

export async function until(condition: () => boolean, label = "condition"): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
