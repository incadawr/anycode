import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFile } from 'node:fs/promises';

// Integration fixture must start the built server with two trusted git worktrees,
// configure Core to use fake-model, and expose its discovery file. Until A/B/C1
// land, these scenarios are deliberately skipped rather than giving false green.
const reason = 'requires integrated A/B/C1 server, provider configuration and lifecycle fixture';
describe.skip(`headless Sessions API: ${reason}`, () => {
  async function connect() {
    const discovery = JSON.parse(await readFile(process.env.E2E_DISCOVERY!, 'utf8'));
    const client = new Client({ name: 'server-e2e', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
    return client;
  }
  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    const content = result.content as Array<{ type: string; text?: string }>;
    return JSON.parse(content.find(item => item.type === 'text')!.text!);
  }
  it('creates two separate roots, sends once with a stable key, waits and closes the last root', async () => {
    const client = await connect();
    try {
      const a = await call(client, 'create_session', { workspace: process.env.E2E_WORKTREE_A, engine: 'core' });
      const b = await call(client, 'create_session', { workspace: process.env.E2E_WORKTREE_B, engine: 'core' });
      expect(a.sessionId).not.toBe(b.sessionId);
      const args = { sessionId: a.sessionId, payload: 'Reply with the scripted answer.', mode: 'next_turn', idempotencyKey: 'e2e-first-turn' };
      const sent = await call(client, 'send_message', args);
      const retry = await call(client, 'send_message', args);
      expect(retry.envelope.messageId).toBe(sent.envelope.messageId);
      const result = await call(client, 'wait_for_result', { sessionId: a.sessionId, messageId: sent.envelope.messageId, timeoutMs: 120000 });
      expect(result.status).toBe('done');
      await call(client, 'close_session', { sessionId: a.sessionId });
      await call(client, 'close_session', { sessionId: b.sessionId });
    } finally { await client.close(); }
  });
  it.todo('native peer send between roots in distinct trusted git worktrees, asserting delivery at the recipient');
  it.todo('poll external approvals concurrently with wait; allow, deny and observe not_answerable');
  it.todo('kill host, observe replacement and resumed session through public API');
  it.todo('SIGTERM server, restart and verify restored roots and closed roots');
  it.todo('SIGKILL server during a turn, restart, assert exactly one host, accessible session and no repeated effect');
  it.todo('model gateway returns 503 while host remains alive; inspect status without replay');
});
