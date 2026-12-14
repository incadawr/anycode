import { expect, it } from 'vitest';
import { createDesktopStore } from './store.js';

it('retains queued drafts when a recovered ACP session is read-only', () => {
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: 'host_ready', workspace: '/project', mode: 'build', model: 'OpenCode', sessionId: 's', engine: { id: 'acp', capabilities: { supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false, supportsGitMutations: false, supportsContextUsage: false, supportsContextBreakdown: false, supportsInteractiveApprovals: false, costAccounting: false, supportsModelSelection: false, supportsReasoningEffort: false, supportsImages: false, supportsTasks: false, supportsFileSnapshots: false, supportsManualCompact: false }, recovery: 'read_only' } });
  store.getState().enqueuePrompt({ text: 'keep this', images: [] });
  expect(store.getState().takeQueueHead('request')).toBeNull();
  expect(store.getState().promptQueue[0]?.text).toBe('keep this');
});
