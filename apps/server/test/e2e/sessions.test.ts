import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Fixture, missingDist, until } from './fixture.js';

// A built but broken server fails: only absence of the build permits a skip.
describe.skipIf(missingDist)('headless Sessions API (skipped only when apps/server/dist/server.js is missing)', () => {
  let f: Fixture;
  beforeEach(async () => { f = new Fixture(); await f.setup(); });
  afterEach(async () => { await f?.dispose(); });
  const tool = (name: string, args: object) => ({ toolCalls: [{ name, arguments: args }] });
  const done = (content = 'finished') => ({ content });
  async function sendAndWait(id: string, payload: string, key: string) {
    const sent = await f.send(id, payload, key);
    expect(sent.envelope.messageId).toBeTruthy();
    const result = await f.wait(id, sent.envelope.messageId);
    expect(result.status).toBe('done');
    return sent;
  }
  it('creates two worktree roots separately, deduplicates the first turn and closes the last root', async () => {
    await f.script([done('first answer')]);
    const a = await f.create(0); const b = await f.create(1);
    expect(a).not.toBe(b);
    const sent = await sendAndWait(a, 'first task', 'stable-first-key');
    // A title-generation request may accompany the turn. Compare model traffic
    // before and after the idempotent retry rather than assuming one request.
    await new Promise(resolve => setTimeout(resolve, 500));
    const beforeRetry = (await f.requests()).length;
    const retry = await f.send(a, 'first task', 'stable-first-key');
    expect(retry.envelope.messageId).toBe(sent.envelope.messageId);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await f.requests()).toHaveLength(beforeRetry);
    await f.call('close_session', { sessionId: a });
    await f.call('close_session', { sessionId: b });
    expect((await f.call('list_sessions')).sessions.map((s: any) => s.sessionId)).not.toContain(b);
  });
  it('sends a native peer message across the two trusted worktrees', async () => {
    const a = await f.create(0); const b = await f.create(1);
    const payload = `peer-proof-${Date.now()}`;
    await f.script([tool('SessionSend', { sessionId: b, payload, mode: 'next_turn', idempotencyKey: 'peer-key' }), done('sender finished'), done('recipient finished')]);
    const sent = await f.send(a, 'Send the scripted peer message.', 'peer-task');
    const approval = await f.approval(a, 'SessionSend');
    expect(approval.answerable).toBe(true);
    expect((await f.answer(a, approval, 'allow')).status).toBe('answered');
    expect((await f.wait(a, sent.envelope.messageId)).status).toBe('done');
    await until('recipient model request containing peer payload', async () => (await f.requests()).some(r => r.messages?.some((m: any) => m.role === 'user' && JSON.stringify(m.content).includes(payload))));
    expect((await f.call('list_sessions')).sessions.map((s: any) => s.sessionId)).toContain(b);
  });
  it('answers allow and deny approvals over MCP while a turn is running', async () => {
    const id = await f.create(); const allowed = join(f.worktrees[0]!, 'allowed.txt'); const denied = join(f.worktrees[0]!, 'denied.txt');
    await f.script([tool('Write', { file_path: allowed, content: 'allowed' }), done(), tool('Write', { file_path: denied, content: 'denied' }), done()]);
    const first = await f.send(id, 'Write allowed file.', 'approval-allow');
    const firstWait = f.wait(id, first.envelope.messageId);
    const ask = await f.approval(id, 'Write'); expect(ask.answerable).toBe(true);
    expect((await f.answer(id, ask, 'allow')).status).toBe('answered');
    expect((await firstWait).status).toBe('done'); expect(await readFile(allowed, 'utf8')).toBe('allowed');
    const second = await f.send(id, 'Write denied file.', 'approval-deny');
    const deny = await f.approval(id, 'Write'); expect(deny.answerable).toBe(true);
    expect((await f.answer(id, deny, 'deny')).status).toBe('answered');
    expect((await f.wait(id, second.envelope.messageId)).status).toBe('done');
    await expect(readFile(denied, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('replaces a killed host and continues the same session', async () => {
    const id = await f.create(); await f.script([done('before crash')]);
    await sendAndWait(id, 'before crash', 'host-before');
    const old = await f.host(id); process.kill(old, 'SIGKILL');
    const replacement = await until('replacement host', async () => { const pids = f.hosts(id); return pids.length === 1 && pids[0] !== old ? pids[0] : undefined; });
    expect(replacement).not.toBe(old);
    await until('recovered session', async () => f.call('get_session_status', { sessionId: id }));
    await f.script([done('after crash')]); await sendAndWait(id, 'after crash', 'host-after');
    await f.call('close_session', { sessionId: id });
  });
  it('restores open roots after SIGTERM and does not restore a closed root', async () => {
    const a = await f.create(0); const b = await f.create(1);
    await f.call('close_session', { sessionId: b }); await f.stop('SIGTERM'); await f.start();
    await until('restored root', async () => (await f.call('list_sessions')).sessions.some((s: any) => s.sessionId === a));
    expect((await f.call('list_sessions')).sessions.map((s: any) => s.sessionId)).not.toContain(b);
    expect(f.hosts(a)).toHaveLength(1); await f.call('close_session', { sessionId: a });
  });
  it('kills the server mid-turn, restores one host, and never repeats a side effect', async () => {
    const id = await f.create(); const effect = join(f.worktrees[0]!, 'effect.txt');
    await f.script([tool('Bash', { command: `printf 'once\\n' >> '${effect}'` }), { type: 'hang' }]);
    const sent = await f.send(id, 'Append exactly once.', 'crash-stable-key');
    const approval = await f.approval(id, 'Bash'); expect((await f.answer(id, approval, 'allow')).status).toBe('answered');
    await until('effect before server kill', async () => (await readFile(effect, 'utf8').catch(() => '')) === 'once\n');
    await until('model hangs mid-turn', async () => (await f.requests()).length >= 2);
    const old = await f.host(id); await f.stop('SIGKILL'); await f.start();
    await until('restored root', async () => (await f.call('list_sessions')).sessions.some((s: any) => s.sessionId === id));
    const replacement = await until('single replacement', async () => { const pids = f.hosts(id); return pids.length === 1 && pids[0] !== old ? pids[0] : undefined; });
    expect(replacement).not.toBe(old);
    const retry = await f.send(id, 'Append exactly once.', 'crash-stable-key');
    expect(retry.envelope.messageId).toBe(sent.envelope.messageId);
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(f.hosts(id)).toEqual([replacement]); expect(await readFile(effect, 'utf8')).toBe('once\n');
    await f.call('get_session_status', { sessionId: id }); await f.call('close_session', { sessionId: id });
  });
  for (const mode of ['503', '429', 'hang', 'disconnect'] as const) {
    it(`observes ${mode} from the model while the host remains alive`, async () => {
      const id = await f.create(); const pid = await f.host(id);
      // Repeated failures accommodate provider retries; hang keeps the request in flight.
      await f.script(Array.from({ length: 20 }, () => ({ type: mode, retryAfter: 1 })));
      const sent = await f.send(id, `exercise ${mode}`, `failure-${mode}`);
      await until(`${mode} request`, async () => (await f.requests()).length > 0);
      expect(f.hosts(id)).toEqual([pid]);
      const status = await f.call('get_session_status', { sessionId: id }); expect(status.sessionId).toBe(id);
      expect((await f.call('get_message_status', { messageId: sent.envelope.messageId })).envelope.messageId).toBe(sent.envelope.messageId);
      expect(f.hosts(id)).toEqual([pid]);
      await f.call('cancel_turn', { sessionId: id });
    });
  }
});
