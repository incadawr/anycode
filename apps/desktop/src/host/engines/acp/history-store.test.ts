import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { SqlitePersistenceAdapter, type HistoryItem } from '@anycode/core';
import { AcpSessionStore } from './history.js';

const items: HistoryItem[] = [
  { id: 'one', createdAt: 1, message: { role: 'user', content: 'hello' } },
  { id: 'two', createdAt: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
];

describe('ACP SQLite storage', () => {
  it('survives closing and reopening and binds the profile, cwd and local id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'acp-history-'));
    const path = join(dir, 'history.sqlite');
    let db = new SqlitePersistenceAdapter(path);
    try {
      let store = new AcpSessionStore(db, 'local', '/project');
      await store.create('native');
      await store.save('native', items, true);
      await db.close(); db = new SqlitePersistenceAdapter(path);
      store = new AcpSessionStore(db, 'local', '/project');
      const restored = await store.load();
      expect(restored.meta).toMatchObject({ id: 'local', engineId: 'acp', workspace: '/project' });
      expect(restored.reference).toEqual({ nativeId: 'native', complete: true });
      expect(restored.history).toEqual(items);
      await expect(new AcpSessionStore(db, 'local', '/different').load()).rejects.toThrow('identity mismatch');
      await db.createSession({ id: 'legacy', workspace: '/project', model: 'old', mode: 'build' });
      await expect(new AcpSessionStore(db, 'legacy', '/project').load()).rejects.toThrow('identity mismatch');
    } finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
  });
  it('marks a copy incomplete before replacement, retaining the old rows if replacement fails', async () => {
    const db = new SqlitePersistenceAdapter(':memory:');
    try {
      const store = new AcpSessionStore(db, 'local', '/project');
      await store.create('native'); await store.save('native', items, true);
      const failing = new AcpSessionStore({
        getRootSession: db.getRootSession.bind(db), createSession: db.createSession.bind(db), loadHistory: db.loadHistory.bind(db), touchSession: db.touchSession.bind(db),
        replaceHistory: async () => { throw new Error('injected failure'); },
      }, 'local', '/project');
      await expect(failing.save('native', [], true)).rejects.toThrow('injected failure');
      const restored = await store.load();
      expect(restored.reference).toEqual({ nativeId: 'native', complete: false });
      expect(restored.history).toEqual(items);
    } finally { await db.close(); }
  });
});

it('persists a real fixture turn, reopens SQLite and continues the loaded native session', async () => {
  const { fileURLToPath } = await import('node:url');
  const { AcpEngine } = await import('./engine.js');
  const executable = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'acp-roundtrip-'));
  const path = join(dir, 'history.sqlite');
  let db = new SqlitePersistenceAdapter(path);
  let engine: Awaited<ReturnType<typeof AcpEngine.boot>> | undefined;
  try {
    let store = new AcpSessionStore(db, 'local', process.cwd());
    engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH }, undefined, undefined, undefined, (id, history, complete) => store.save(id, history, complete));
    await store.create(engine.nativeSessionId());
    for await (const _event of engine.runTurn('hello', { signal: new AbortController().signal })) { /* drain */ }
    await engine.dispose('session-close'); engine = undefined;
    await db.close(); db = new SqlitePersistenceAdapter(path);
    store = new AcpSessionStore(db, 'local', process.cwd());
    const saved = await store.load();
    expect(saved.reference?.complete).toBe(true);
    expect((await db.listRootSessions({ workspace: process.cwd() })).some(row => row.id === 'local' && row.engineId === 'acp')).toBe(true);
    engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'load-good' }, undefined, undefined, { ...saved.reference!, history: saved.history }, (id, history, complete) => store.save(id, history, complete));
    for await (const _event of engine.runTurn('continued', { signal: new AbortController().signal })) { /* drain */ }
    const result = await store.load();
    expect(result.history.map(item => item.message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(result.reference?.complete).toBe(true);
  } finally { await engine?.dispose('session-close'); await db.close(); await rm(dir, { recursive: true, force: true }); }
});
