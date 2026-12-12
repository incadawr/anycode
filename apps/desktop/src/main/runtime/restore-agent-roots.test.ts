import { expect, it, vi } from "vitest";
import { restoreAgentRoots } from "./restore-agent-roots.js";

it("restores validated open roots only after the previous host is gone", async () => {
  const records = [
    { sessionId: "open", workspace: "/a", opener: "owner", open: true },
    { sessionId: "closed", workspace: "/b", opener: "owner", open: false },
    { sessionId: "invalid", workspace: "/c", opener: "owner", open: true },
  ];
  const events: string[] = [];
  const opened = new Set<string>(); const openers = new Map<string, string>();
  await restoreAgentRoots({ records, validate: async r => r.sessionId !== "invalid",
    ensurePreviousHostGone: async r => { events.push(`reap:${r.sessionId}`); },
    resume: async r => { events.push(`resume:${r.sessionId}`); return true; },
    agentOpenedSessions: opened, agentSessionOpeners: openers });
  expect(events).toEqual(["reap:open", "reap:closed", "reap:invalid", "resume:open"]);
  expect([...opened]).toEqual(["open"]); expect(openers.get("open")).toBe("owner");
});

it("fails closed when the old host cannot be excluded", async () => {
  const resume = vi.fn();
  await expect(restoreAgentRoots({ records: [{ sessionId: "s", workspace: "/a", opener: "o", open: true }],
    validate: async () => true, ensurePreviousHostGone: async () => { throw new Error("host still alive"); },
    resume, agentOpenedSessions: new Set(), agentSessionOpeners: new Map() })).rejects.toThrow("host still alive");
  expect(resume).not.toHaveBeenCalled();
});
