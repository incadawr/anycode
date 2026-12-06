import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createSessionAccessStore, defaultSessionAccessFromSettingsFile } from "../communication-sessions.js";
import { createAgentProjectsStore } from "../communication-agent-projects.js";
import { createBrowserAccessStore, defaultBrowserFullAccessFromSettingsFile } from "../browser-access.js";
import { createSessionPeerPolicyStore } from "../session-peer-policy.js";

export function createSessionStores(dataDir: string, settingsPath: string, options: { externalApprovalsDefault?: boolean } = {}) {
  return {
    sessions: createSessionAccessStore({
      file: join(dataDir, "communication-sessions.json"),
      defaultOn: () => defaultSessionAccessFromSettingsFile(settingsPath),
      handlesFile: join(dataDir, "communication-handles.json"),
      titleConfirmationsFile: join(dataDir, "communication-agent-titles.json"),
    }),
    approvals: createSessionAccessStore({ file: join(dataDir, "communication-approvals.json"), defaultOn: () => options.externalApprovalsDefault === true }),
    projects: createAgentProjectsStore({ file: join(dataDir, "communication-agent-projects.json"), realpathSync }),
    browser: createBrowserAccessStore({ file: join(dataDir, "browser-access.json"), defaultOn: () => defaultBrowserFullAccessFromSettingsFile(settingsPath) }),
    peerPolicy: createSessionPeerPolicyStore({ file: join(dataDir, "session-peer-policy.json") }),
  };
}
