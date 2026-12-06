import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { CreateSessionByAgentDeps } from "../create-session-by-agent.js";
import { AgentRootRegistry } from "./agent-root-registry.js";
import { createDurableAgentSession, journalRootClose } from "./agent-session-lifecycle.js";

vi.mock("../create-session-by-agent.js", () => ({
  createSessionForAgent: async (_request: unknown, deps: CreateSessionByAgentDeps) => {
    const sessionId = deps.randomUUID();
    return { ok: true, sessionId, tabId: "tab" };
  },
}));

it("records intent before creation and closes it durably", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-lifecycle-"));
  try {
    const path = join(dir, "roots.json"); const registry = new AgentRootRegistry(path);
    const deps = { randomUUID: () => "s", realpathSync: (p: string) => p,
      manager: () => ({ listTabs: () => {
        expect(new AgentRootRegistry(path).list()[0]?.open).toBe(true);
        return [{ sessionId: "s", workspace: "/actual" }];
      } }) } as unknown as CreateSessionByAgentDeps;
    await createDurableAgentSession({ workspace: "/requested" }, deps, registry);
    expect(new AgentRootRegistry(path).list()[0]).toMatchObject({ workspace: "/actual", open: true });
    journalRootClose(registry, "s");
    expect(new AgentRootRegistry(path).list()[0]?.open).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
