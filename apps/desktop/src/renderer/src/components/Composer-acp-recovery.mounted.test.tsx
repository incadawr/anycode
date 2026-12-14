// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Composer } from './Composer.js';
import { TabContext } from '../tab-context.js';
import { createDesktopStore } from '../store.js';
import { useTabsStore } from '../tabs-store.js';
import { tabRegistry } from '../tab-registry.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows read-only history, blocks sending, and opens an explicit OpenCode draft', async () => {
  Object.defineProperty(window, 'anycode', { configurable: true, value: { listSessions: async () => [] } });
  const store = createDesktopStore();
  store.getState().applyHostMessage({ type: 'host_ready', workspace: '/project', mode: 'build', model: 'OpenCode', sessionId: 's', engine: { id: 'acp', capabilities: { supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false, supportsGitMutations: false, supportsContextUsage: false, supportsContextBreakdown: false, supportsInteractiveApprovals: false, costAccounting: false, supportsModelSelection: false, supportsReasoningEffort: false, supportsImages: false, supportsTasks: false, supportsFileSnapshots: false, supportsManualCompact: false }, recovery: 'read_only' } });
  const open = vi.spyOn(useTabsStore.getState(), 'openDraft').mockImplementation(() => {});
  const select = vi.spyOn(useTabsStore.getState(), 'setDraftEngine').mockImplementation(() => {});
  const send = vi.spyOn(tabRegistry, 'sendToTab').mockImplementation(() => {});
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(TabContext.Provider, { value: { tabId: 'tab', store } }, createElement(Composer))));
    expect(element.textContent).toContain('history is read-only');
    expect(element.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(true);
    expect(element.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.disabled).toBe(true);
    await act(async () => element.querySelector<HTMLTextAreaElement>('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(send).not.toHaveBeenCalledWith('tab', expect.objectContaining({ type: 'user_message' }));
    const button = [...element.querySelectorAll('button')].find(item => item.textContent?.includes('Start a new OpenCode session'))!;
    await act(async () => button.click());
    expect(open).toHaveBeenCalledWith('/project');
    expect(select).toHaveBeenCalledWith('acp');
    expect(send).not.toHaveBeenCalledWith('tab', expect.objectContaining({ type: 'user_message' }));
  } finally { await act(async () => root.unmount()); element.remove(); open.mockRestore(); select.mockRestore(); send.mockRestore(); }
});
