import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeModel } from './fake-model.mjs';

test('scripted SSE, tool calls and failure modes', async () => {
  const fake = createFakeModel();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${fake.server.address().port}`;
  const post = (path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await post('/__script', { steps: [
      { content: 'hello' }, { toolCalls: [{ name: 'write_file', arguments: { path: 'a', content: 'b' } }, { name: 'bash', arguments: { command: 'pwd' } }, { name: 'send_message', arguments: { sessionId: 'peer', payload: 'hi' } }] },
      { type: '503' }, { type: '429', retryAfter: 3 }, { type: 'disconnect' }, { type: 'hang' },
    ] });
    let r = await post('/v1/chat/completions', { stream: true });
    assert.match(await r.text(), /hello[\s\S]*\[DONE\]/);
    r = await post('/v1/chat/completions', { stream: true });
    const stream = await r.text();
    for (const name of ['write_file', 'bash', 'send_message']) assert.ok(stream.includes(name));
    assert.match(stream, /tool_calls/);
    assert.equal((await post('/v1/chat/completions', {})).status, 503);
    r = await post('/v1/chat/completions', {});
    assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '3');
    await assert.rejects(async () => { const response = await post('/v1/chat/completions', {}); await response.text(); });
    await assert.rejects(fetch(url + '/v1/chat/completions', { method: 'POST', body: '{}', signal: AbortSignal.timeout(100) }));
    assert.equal((await (await fetch(url + '/__requests')).json()).length, 6);
  } finally { await fake.close(); }
});

test('background title requests do not consume scripted agent turns', async () => {
  const fake = createFakeModel();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${fake.server.address().port}`;
  const post = (path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await post('/__script', { steps: [{ content: 'agent response' }] });
    const title = await post('/v1/chat/completions', { messages: [{ role: 'system', content: "come up with a short title for this coding session" }] });
    assert.match(await title.text(), /Test session/);
    const turn = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hello' }] });
    assert.match(await turn.text(), /agent response/);
  } finally { await fake.close(); }
});
