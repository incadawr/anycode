import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AcpEngine } from './engines/acp/engine.js';
import { acpHistoryOnlyEngine } from './engines/acp/history-only.js';
import { createHarness } from './test-harness.js';
import { createDesktopStore } from '../renderer/src/store.js';

const executable = fileURLToPath(new URL('./engines/acp/fixtures/agent.mjs', import.meta.url));
function hydrate(messages: ReturnType<typeof createHarness>['received']) {
  const store = createDesktopStore({ schedule: fn => fn() });
  for (const message of messages) store.getState().applyHostMessage(message);
  return store.getState().transcript.flatMap(block => block.kind === 'user_text' || block.kind === 'assistant_text' ? [block.text] : []);
}

describe('ACP host hydration', () => {
  it('refuses unsupported rewind and manual compaction through the host', async () => {
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH });
    const h = createHarness({ steps: [], engine });
    try {
      h.send({ type: 'ui_ready' }); await h.waitUntil(() => h.received.some(m => m.type === 'host_ready'));
      h.send({ type: 'rewind_request', requestId: 'rewind', checkpointId: 'cp', scope: 'conversation' });
      h.send({ type: 'compact_request' });
      await h.waitUntil(() => h.received.some(m => m.type === 'rewind_result' && m.requestId === 'rewind' && !m.ok));
      await h.waitUntil(() => h.received.some(m => m.type === 'compact_rejected'));
      expect(h.received.some(m => m.type === 'turn_started')).toBe(false);
    } finally { h.close(); await engine.dispose('session-close'); }
  });
  it('does not duplicate an in-flight turn when the UI reconnects', async () => {
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'cancel-next' });
    const h = createHarness({ steps: [], engine });
    try {
      h.send({ type: 'ui_ready' }); await h.waitUntil(() => h.received.some(m => m.type === 'host_ready'));
      h.send({ type: 'user_message', requestId: 'live', text: 'live input' });
      await h.waitUntil(() => h.received.some(m => m.type === 'agent_event' && m.event.type === 'text_delta'));
      const before = h.received.length;
      h.send({ type: 'ui_ready' });
      await h.waitUntil(() => h.received.slice(before).some(m => m.type === 'presentation_replay_end'));
      const texts = hydrate(h.received.slice(before));
      expect(texts.filter(text => text === 'live input')).toHaveLength(1);
      expect(texts.filter(text => text === 'before')).toHaveLength(1);
      h.send({ type: 'cancel_turn' });
      await h.waitUntil(() => h.received.some(m => m.type === 'agent_event' && m.event.type === 'loop_end'));
    } finally { h.close(); await engine.dispose('session-close'); }
  });
  it('hydrates a completed turn once after the UI reconnects', async () => {
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH });
    const h = createHarness({ steps: [], engine });
    try {
      h.send({ type: 'ui_ready' }); await h.waitUntil(() => h.received.some(m => m.type === 'host_ready'));
      h.send({ type: 'user_message', requestId: 'one', text: 'hello' });
      await h.waitUntil(() => h.received.some(m => m.type === 'agent_event' && m.event.type === 'loop_end'));
      await h.waitUntil(() => !(h.session as unknown as { busy: boolean }).busy);
      const before = h.received.length;
      h.send({ type: 'ui_ready' });
      await h.waitUntil(() => h.received.slice(before).some(m => m.type === 'presentation_replay_end'));
      const texts = hydrate(h.received.slice(before));
      expect(texts.filter(text => text === 'hello')).toHaveLength(1);
      expect(texts.filter(text => text === 'beforeafter')).toHaveLength(1);
    } finally { h.close(); await engine.dispose('session-close'); }
  });
  it('shows retained history and rejects input if recovery failed', async () => {
    const history = [{ id: 'h', createdAt: 1, message: { role: 'user' as const, content: 'retained' } }];
    const engine = acpHistoryOnlyEngine(history);
    const h = createHarness({ steps: [], engine, bootHistory: history });
    try {
      h.send({ type: 'ui_ready' });
      await h.waitUntil(() => h.received.some(m => m.type === 'session_history'));
      expect(hydrate(h.received)).toContain('retained');
      expect(h.received.some(m => m.type === 'host_ready' && m.engine?.recovery === 'read_only')).toBe(true);
      h.send({ type: 'user_message', requestId: 'rejected', text: 'do not send' });
      await h.waitUntil(() => h.received.some(m => m.type === 'turn_rejected' && m.requestId === 'rejected'));
      expect(h.received.some(m => m.type === 'turn_started')).toBe(false);
    } finally { h.close(); }
  });
});
