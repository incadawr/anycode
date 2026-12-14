import type { HistoryItem } from '@anycode/core';
import type { SessionEngine } from '../session-engine.js';
import { ACP_CAPABILITIES } from './engine.js';

export const ACP_RECOVERY_NOTICE = 'OpenCode could not restore this conversation. History is read-only; delivery of an interrupted input may be unknown. Start a new session to continue.';

export function acpHistoryOnlyEngine(history: readonly HistoryItem[]): SessionEngine {
  return {
    id: 'acp', capabilities: ACP_CAPABILITIES, recovery: 'read_only',
    mode: () => 'build', reasoningEffort: () => undefined, setReasoningEffort: () => {},
    historyItems: () => history,
    async *runTurn(_input, options) {
      options.onInputNotSent?.();
      yield { type: 'error', error: new Error(ACP_RECOVERY_NOTICE), safe: { code: 'history_only', message: ACP_RECOVERY_NOTICE } };
      yield { type: 'loop_end', reason: 'error', turns: 0 };
    },
    dispose: async () => {},
  };
}
