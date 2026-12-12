import type { AgentRootRecord } from "./agent-root-registry.js";

/** Restore only validated open roots, after excluding any surviving old host. */
export async function restoreAgentRoots(deps: {
  records: readonly AgentRootRecord[];
  validate(record: AgentRootRecord): Promise<boolean>;
  ensurePreviousHostGone(record: AgentRootRecord): Promise<void>;
  resume(record: AgentRootRecord): Promise<boolean>;
  agentOpenedSessions: Set<string>;
  agentSessionOpeners: Map<string, string>;
}): Promise<void> {
  for (const record of deps.records) {
    // This must establish death, not merely send a signal: a concurrent old
    // host can still perform side effects or write the same SQLite session.
    await deps.ensurePreviousHostGone(record);
  }
  for (const record of deps.records) {
    if (!record.open) continue;
    if (!await deps.validate(record)) continue;
    if (!await deps.resume(record)) continue;
    deps.agentOpenedSessions.add(record.sessionId);
    deps.agentSessionOpeners.set(record.sessionId, record.opener);
  }
}
