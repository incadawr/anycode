import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NodeExecutionAdapter, NodeGitAdapter, type TurnErrorRecord } from '@anycode/core';
import type { ShellCapabilitiesProjection } from '../shared/protocol.js';
import { GitBridge } from './git-bridge.js';
import type { Outbound } from './session.js';

/** Host-owned workspace services shared by live and history-only ACP sessions. */
export function acpSessionServices(workspace: string, outbound: Outbound, signal: AbortSignal,
  persistence: { appendTurnError(sessionId: string, record: TurnErrorRecord): Promise<void> }, sessionId: string) {
  const exec = new NodeExecutionAdapter();
  const gitEnabled = existsSync(join(workspace, '.git')) && typeof exec.runBinary === 'function';
  const git = new GitBridge({ git: gitEnabled ? new NodeGitAdapter({ exec, cwd: workspace, signal }) : null, outbound });
  const shell: ShellCapabilitiesProjection = { gitReadOnly: gitEnabled, gitUserMutations: false, terminal: true };
  return { git, shell, saveTurnError: (record: TurnErrorRecord) => persistence.appendTurnError(sessionId, record) };
}
