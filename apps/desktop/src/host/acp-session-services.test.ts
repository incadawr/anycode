import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SqlitePersistenceAdapter } from '@anycode/core';
import { acpSessionServices } from './acp-session-services.js';
import { AcpEngine } from './engines/acp/engine.js';
import { AcpSessionStore } from './engines/acp/history.js';
import { acpHistoryOnlyEngine } from './engines/acp/history-only.js';
import { createHarness } from './test-harness.js';
import type { Outbound } from './session.js';
import { createDesktopStore } from '../renderer/src/store.js';

const executable = fileURLToPath(new URL('./engines/acp/fixtures/agent.mjs', import.meta.url));
const dummyOutbound = {} as Outbound;

describe('ACP host services', () => {
  it.each(['live', 'read-only'] as const)('reports and serves real Git state for %s sessions while blocking mutations', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-git-'));
    const db = new SqlitePersistenceAdapter(':memory:');
    const controller = new AbortController();
    let engine: AcpEngine | undefined;
    try {
      execFileSync('git', ['init', '-q', dir]);
      await writeFile(join(dir, 'untracked.txt'), 'content');
      const shell = acpSessionServices(dir, dummyOutbound, controller.signal, db, 'local').shell;
      expect(shell).toEqual({ gitReadOnly: true, gitUserMutations: false, terminal: true });
      engine = mode === 'live' ? await AcpEngine.boot(executable, dir, { PATH: process.env.PATH }) : undefined;
      const h = createHarness({ steps: [], engine: engine ?? acpHistoryOnlyEngine([]), shell,
        git: outbound => acpSessionServices(dir, outbound, controller.signal, db, 'local').git });
      try {
        h.send({ type: 'ui_ready' });
        await h.waitUntil(() => h.received.some(m => m.type === 'git_status' && m.status?.untracked.includes('untracked.txt')));
        expect(h.received.some(m => m.type === 'host_ready' && m.shell?.gitReadOnly && !m.shell.gitUserMutations)).toBe(true);
        h.send({ type: 'git_command', requestId: 'diff', command: { op: 'diff', target: 'worktree' } });
        await h.waitUntil(() => h.received.some(m => m.type === 'git_result' && m.requestId === 'diff'));
        h.send({ type: 'git_command', requestId: 'stage', command: { op: 'stage_all' } });
        await h.flush();
        expect(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' })).toBe('');
      } finally { h.close(); }
    } finally { controller.abort(); await engine?.dispose('session-close'); await db.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it('disables Git capabilities outside a repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-no-git-'));
    const db = new SqlitePersistenceAdapter(':memory:');
    try { expect(acpSessionServices(dir, dummyOutbound, new AbortController().signal, db, 'local').shell).toEqual({ gitReadOnly: false, gitUserMutations: false, terminal: true }); }
    finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it('persists a safe uncertain delivery warning across reopening without resending', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-disconnect-'));
    const path = join(dir, 'history.sqlite');
    let db = new SqlitePersistenceAdapter(path);
    let engine: AcpEngine | undefined;
    try {
      let store = new AcpSessionStore(db, 'local', dir);
      engine = await AcpEngine.boot(executable, dir, { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'exit-prompt' }, undefined, undefined, undefined,
        (id, items, complete) => store.save(id, items, complete));
      await store.create(engine.nativeSessionId());
      const services = acpSessionServices(dir, dummyOutbound, new AbortController().signal, db, 'local');
      const h = createHarness({ steps: [], engine, saveTurnError: services.saveTurnError });
      try {
        h.send({ type: 'ui_ready' }); await h.waitUntil(() => h.received.some(m => m.type === 'host_ready'));
        h.send({ type: 'user_message', requestId: 'one', text: 'only once' });
        await h.waitUntil(() => h.received.some(m => m.type === 'agent_event' && m.event.type === 'loop_end'));
        await h.waitUntil(() => !(h.session as unknown as { busy: boolean }).busy);
        expect(h.received.filter(m => m.type === 'turn_started')).toHaveLength(1);
      } finally { h.close(); }
      await engine.dispose('session-close'); engine = undefined;
      await db.close(); db = new SqlitePersistenceAdapter(path);
      store = new AcpSessionStore(db, 'local', dir);
      const saved = await store.load();
      const errors = await db.loadTurnErrors('local');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error).toMatchObject({ code: 'acp_connection_lost', message: 'OpenCode disconnected. Delivery of the input is unknown; it will not be sent again.' });
      const resumed = createHarness({ steps: [], engine: acpHistoryOnlyEngine(saved.history), bootHistory: saved.history, bootTurnErrors: errors });
      try {
        resumed.send({ type: 'ui_ready' });
        await resumed.waitUntil(() => resumed.received.some(m => m.type === 'session_history'));
        const history = resumed.received.find(m => m.type === 'session_history');
        expect(history?.type === 'session_history' && history.items.some(item => item.kind === 'turn_error' && item.error?.code === 'acp_connection_lost')).toBe(true);
        const ui = createDesktopStore({ schedule: fn => fn() });
        for (const message of resumed.received) ui.getState().applyHostMessage(message);
        expect(ui.getState().transcript.some(block => block.kind === 'error' && block.error.code === 'acp_connection_lost')).toBe(true);
        resumed.send({ type: 'user_message', requestId: 'again', text: 'only once' });
        await resumed.waitUntil(() => resumed.received.some(m => m.type === 'turn_rejected' && m.requestId === 'again'));
        expect(resumed.received.some(m => m.type === 'turn_started')).toBe(false);
      } finally { resumed.close(); }
    } finally { await engine?.dispose('session-close'); await db.close(); await rm(dir, { recursive: true, force: true }); }
  });
  it('keeps the second turn warning in place after a successful load without resending', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-second-disconnect-'));
    const db = new SqlitePersistenceAdapter(':memory:');
    let engine: AcpEngine | undefined;
    try {
      const store = new AcpSessionStore(db, 'local', dir);
      const env = { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'second-disconnect' };
      engine = await AcpEngine.boot(executable, dir, env, undefined, undefined, undefined, (id, items, complete) => store.save(id, items, complete));
      await store.create(engine.nativeSessionId());
      const services = acpSessionServices(dir, dummyOutbound, new AbortController().signal, db, 'local');
      const h = createHarness({ steps: [], engine, saveTurnError: services.saveTurnError });
      try {
        h.send({ type: 'ui_ready' }); await h.waitUntil(() => h.received.some(m => m.type === 'host_ready'));
        h.send({ type: 'user_message', requestId: 'first', text: 'first' });
        await h.waitUntil(() => h.received.some(m => m.type === 'agent_event' && m.event.type === 'loop_end'));
        await h.waitUntil(() => !(h.session as unknown as { busy: boolean }).busy);
        h.send({ type: 'user_message', requestId: 'second', text: 'second' });
        await h.waitUntil(() => h.received.filter(m => m.type === 'agent_event' && m.event.type === 'loop_end').length === 2);
        await h.waitUntil(() => !(h.session as unknown as { busy: boolean }).busy);
        expect(h.received.filter(m => m.type === 'turn_started')).toHaveLength(2);
      } finally { h.close(); }
      await engine.dispose('session-close'); engine = undefined;
      const saved = await store.load();
      const errors = await db.loadTurnErrors('local');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error.code).toBe('acp_connection_lost');
      engine = await AcpEngine.boot(executable, dir, env, undefined, undefined, { nativeId: saved.reference!.nativeId, history: saved.history, complete: saved.reference!.complete }, (id, items, complete) => store.save(id, items, complete));
      const loaded = await store.load();
      const resumed = createHarness({ steps: [], engine, bootHistory: loaded.history, bootTurnErrors: errors });
      try {
        resumed.send({ type: 'ui_ready' });
        await resumed.waitUntil(() => resumed.received.some(m => m.type === 'session_history'));
        const history = resumed.received.find(m => m.type === 'session_history');
        if (history?.type !== 'session_history') throw new Error('missing history');
        expect(history.items.map(item => item.kind === 'turn_error' ? 'warning' : item.message.role === 'user' ? item.message.content : 'answer')).toEqual(['first', 'answer', 'second', 'warning']);
        expect(resumed.received.some(m => m.type === 'turn_started')).toBe(false);
      } finally { resumed.close(); }
    } finally { await engine?.dispose('session-close'); await db.close(); await rm(dir, { recursive: true, force: true }); }
  });

});
