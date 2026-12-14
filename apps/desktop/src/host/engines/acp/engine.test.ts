import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { AcpEngine } from './engine.js';
import type { AgentEvent } from '@anycode/core';

const executable = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
const boot = (mode = '') => AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: mode });
async function collect(source: AsyncIterable<AgentEvent>) { const events: AgentEvent[] = []; for await (const event of source) events.push(event); return events; }

describe('ACP engine', () => {
  it('cleans up a missing executable and reports a safe boot failure', async () => {
    await expect(AcpEngine.boot('/nonexistent/anycode-test-opencode', process.cwd(), { PATH: process.env.PATH })).rejects.toThrow('OpenCode could not start');
  });
  it('distinguishes authentication from other -32000 failures without leaking details', async () => {
    await expect(boot('auth')).rejects.toThrow('opencode acp --login');
    try { await boot('other-error'); throw new Error('unexpected success'); }
    catch (error) { expect(String(error)).not.toContain('private-marker'); expect(String(error)).not.toContain('--login'); }
  });
  it('runs a full turn and rejects permission without a broker', async () => {
    const engine = await boot();
    let sent = 0, accepted = 0;
    try {
      const events = await collect(engine.runTurn('hello', { signal: new AbortController().signal, onInputDispatched: () => sent++, onInputAccepted: () => accepted++ }));
      expect(sent).toBe(1); expect(accepted).toBe(1);
      expect(events.map(e => e.type)).toEqual(['turn_start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'engine_notice', 'turn_end', 'loop_end']);
      expect(events.find(e => e.type === 'turn_end')).toMatchObject({ finishReason: 'content_filter' });
    } finally { await engine.dispose('session-close'); }
  });
  it('cancels a turn and starts another on the same transport', async () => {
    const engine = await boot('cancel-next');
    const controller = new AbortController();
    try {
      const events = await collect(engine.runTurn('first', { signal: controller.signal, onInputDispatched: () => controller.abort() }));
      expect(events.at(-1)).toMatchObject({ type: 'loop_end', reason: 'cancelled' });
      const next = await collect(engine.runTurn('second', { signal: new AbortController().signal }));
      expect(next.at(-1)).toMatchObject({ type: 'loop_end', reason: 'completed' });
    } finally { await engine.dispose('session-close'); }
  });
  it('persists the interrupted text marker before the cancellation finishes', async () => {
    let saved: readonly import('@anycode/core').HistoryItem[] = [];
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'cancel-next' }, undefined, undefined, undefined, async (_id, items) => { saved = structuredClone(items); });
    const controller = new AbortController();
    try {
      for await (const event of engine.runTurn('first', { signal: controller.signal })) {
        if (event.type === 'text_delta') controller.abort();
      }
      expect(saved).toContainEqual(expect.objectContaining({ acpInterruptedText: true, message: { role: 'assistant', content: [{ type: 'text', text: 'before' }] } }));
      await collect(engine.runTurn('second', { signal: new AbortController().signal }));
      expect(saved).toContainEqual(expect.objectContaining({ acpInterruptedText: true }));
    } finally { await engine.dispose('session-close'); }
  });
  it('rejects pre-aborted input without dispatch', async () => {
    const engine = await boot(); const controller = new AbortController(); controller.abort(); let notSent = 0;
    try { await collect(engine.runTurn('hello', { signal: controller.signal, onInputNotSent: () => notSent++ })); expect(notSent).toBe(1); }
    finally { await engine.dispose('session-close'); }
  });
  it('reports uncertain delivery after disconnect and never resends', async () => {
    const engine = await boot('exit-prompt'); let sent = 0, notSent = 0;
    try {
      const events = await collect(engine.runTurn('first', { signal: new AbortController().signal, onInputDispatched: () => sent++, onInputNotSent: () => notSent++ }));
      expect(sent).toBe(1); expect(notSent).toBe(0);
      expect(events.find(e => e.type === 'error')).toMatchObject({ safe: { code: 'acp_connection_lost' } });
      await collect(engine.runTurn('second', { signal: new AbortController().signal, onInputNotSent: () => notSent++ }));
      expect(notSent).toBe(1);
    } finally { await engine.dispose('session-close'); }
  });
});

describe('ACP durable recovery', () => {
  it('coalesces token updates and flushes once before the terminal event', async () => {
    let writes = 0;
    let saved: readonly import('@anycode/core').HistoryItem[] = [];
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'many' }, undefined, undefined, undefined, async (_id, items) => { writes++; saved = items; });
    try {
      const events = await collect(engine.runTurn('hello', { signal: new AbortController().signal }));
      expect(events.filter(event => event.type === 'text_delta').length).toBeGreaterThan(80);
      expect(writes).toBeLessThanOrEqual(4);
      expect(JSON.stringify(saved)).toContain('x'.repeat(80));
      expect(events.at(-1)).toMatchObject({ type: 'loop_end' });
    } finally { await engine.dispose('session-close'); }
  });
  it('reports a final flush failure with one terminal event and refuses later input', async () => {
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH }, undefined, undefined, undefined, async (_id, _items, complete) => { if (complete) throw new Error('private database detail'); });
    try {
      const events = await collect(engine.runTurn('hello', { signal: new AbortController().signal }));
      expect(events.filter(event => event.type === 'loop_end')).toEqual([{ type: 'loop_end', reason: 'error', turns: 1 }]);
      expect(events.filter(event => event.type === 'turn_end')).toHaveLength(1);
      expect(events.some(event => event.type === 'error' && event.safe?.code === 'acp_history_failed')).toBe(true);
      expect(JSON.stringify(events)).not.toContain('private database detail');
      let notSent = 0, sent = 0;
      await collect(engine.runTurn('never resend', { signal: new AbortController().signal, onInputNotSent: () => notSent++, onInputDispatched: () => sent++ }));
      expect(notSent).toBe(1); expect(sent).toBe(0);
    } finally { await engine.dispose('session-close').catch(() => {}); }
  });
  it('persists a turn, loads a complete replay atomically, and continues after reopening', async () => {
    let saved: import('@anycode/core').HistoryItem[] = [];
    let complete = true;
    const save = async (_id: string, items: readonly import('@anycode/core').HistoryItem[], value: boolean) => { saved = structuredClone([...items]); complete = value; };
    const first = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH }, undefined, undefined, undefined, save);
    const nativeId = first.nativeSessionId();
    await collect(first.runTurn('hello', { signal: new AbortController().signal, turnId: 'turn-one' }));
    await first.dispose('session-close');
    expect(complete).toBe(true);
    expect(saved.map(i => i.message.role)).toEqual(['user', 'assistant']);
    const second = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'load-good' }, undefined, undefined, { nativeId, history: saved, complete }, save);
    try {
      expect(second.historyItems().map(i => i.message.role)).toEqual(['user', 'assistant']);
      await collect(second.runTurn('again', { signal: new AbortController().signal, turnId: 'turn-two' }));
      expect(second.historyItems().map(i => i.message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(saved).toHaveLength(4);
    } finally { await second.dispose('session-close'); }
  });
  it.each(['load-partial', 'load-error'])('does not replace local history on %s', async mode => {
    const history: import('@anycode/core').HistoryItem[] = [
      { id: 'u', createdAt: 1, message: { role: 'user', content: 'hello' } },
      { id: 'a', createdAt: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'beforeafter' }] } },
    ];
    let writes = 0;
    await expect(AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: mode }, undefined, undefined, { nativeId: 'session', history, complete: true }, async () => { writes++; })).rejects.toThrow();
    expect(writes).toBe(0);
  });
  it('allows resume without replay only with a complete local copy', async () => {
    const env = { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'resume-only' };
    await expect(AcpEngine.boot(executable, process.cwd(), env, undefined, undefined, { nativeId: 'session', history: [], complete: false })).rejects.toThrow();
    const engine = await AcpEngine.boot(executable, process.cwd(), env, undefined, undefined, { nativeId: 'session', history: [], complete: true });
    try { expect((await collect(engine.runTurn('after', { signal: new AbortController().signal }))).at(-1)).toMatchObject({ type: 'loop_end' }); }
    finally { await engine.dispose('session-close'); }
  });
});
