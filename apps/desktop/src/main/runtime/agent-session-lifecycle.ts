import { createSessionForAgent, type CreateSessionByAgentDeps } from "../create-session-by-agent.js";
import type { CreateSessionRequest } from "../communication-server.js";
import type { CreatorAdmissionPolicy } from "../communication-creation-admission.js";
import { AgentRootRegistry, type AgentRootRecord } from "./agent-root-registry.js";

/** Record creation intent before the first fork, then record the actual workspace. */
export async function createDurableAgentSession(
  request: CreateSessionRequest, deps: CreateSessionByAgentDeps, registry: AgentRootRegistry,
  policy: CreatorAdmissionPolicy = { kind: "external" },
) {
  let record: AgentRootRecord | undefined;
  const creatorDeps: CreateSessionByAgentDeps = {
    ...deps,
    randomUUID: () => {
      const sessionId = deps.randomUUID();
      record = { sessionId, workspace: deps.realpathSync(request.workspace),
        opener: policy.kind === "native" ? policy.openerSessionId : "authenticated-local-supervisor", open: true };
      registry.put(record);
      return sessionId;
    },
  };
  try {
    const outcome = await createSessionForAgent(request, creatorDeps, policy);
    if (record) {
      if (outcome.ok) {
        const tab = deps.manager()?.listTabs().find(item => item.sessionId === outcome.sessionId);
        if (!tab) throw new Error("Created session is unavailable");
        registry.put({ ...record, workspace: tab.workspace });
      } else registry.put({ ...record, open: false });
    }
    return outcome;
  } catch (error) {
    // An exception after a successful fork is an uncertain outcome. Preserve
    // open intent if the manager still owns the tab so startup can reconcile.
    if (record && !deps.manager()?.sessionOpenInTab(record.sessionId)) registry.put({ ...record, open: false });
    throw error;
  }
}

export function journalRootClose(registry: AgentRootRegistry, sessionId: string): void {
  const record = registry.list().find(item => item.sessionId === sessionId);
  if (record?.open) registry.put({ ...record, open: false });
}
