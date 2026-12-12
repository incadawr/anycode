import http from 'node:http';
import { pathToFileURL } from 'node:url';

// POST /__script with {steps:[...]}; each completion consumes exactly one step.
export function createFakeModel() {
  let steps = [];
  const requests = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (req.method === 'POST' && req.url === '/__script') {
        if (!Array.isArray(body.steps)) throw new Error('steps must be an array');
        steps = [...body.steps]; requests.length = 0;
        res.writeHead(204).end(); return;
      }
      if (req.method === 'GET' && req.url === '/__requests') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(requests)); return;
      }
      if (req.method !== 'POST' || !/^\/(?:v1\/)?chat\/completions$/.test(req.url)) {
        res.writeHead(404).end(); return;
      }
      requests.push(body);
      // Titles are generated in a separate background completion; they must
      // not consume the scripted agent turn or its tool responses.
      const isTitle = JSON.stringify(body.messages ?? []).includes("come up with a short title for this coding session");
      const step = isTitle ? { content: 'Test session' } : steps.shift();
      if (!step) { res.writeHead(500).end('fake model script exhausted'); return; }
      if (step.type === 'hang') return;
      if (step.type === '503' || step.type === '429') {
        res.writeHead(Number(step.type), { 'content-type': 'application/json', ...(step.type === '429' ? { 'retry-after': String(step.retryAfter ?? 1) } : {}) });
        res.end(JSON.stringify({ error: { message: 'scripted failure', type: 'server_error' } })); return;
      }
      const id = `chatcmpl-fake-${requests.length}`;
      const base = { id, object: 'chat.completion.chunk', created: 1, model: body.model ?? 'fake' };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      emit({ role: 'assistant' });
      if (step.type === 'disconnect') { emit({ content: step.content ?? 'partial' }); res.socket?.destroy(); return; }
      if (step.toolCalls?.length) {
        emit({ tool_calls: step.toolCalls.map((call, index) => ({ index, id: call.id ?? `call_${index}`, type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) } })) });
        emit({}, 'tool_calls');
      } else {
        emit({ content: step.content ?? '' }); emit({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) { if (!res.headersSent) res.writeHead(400); res.end(String(error)); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return { server, close: () => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_MODEL_PORT ?? 11435);
  createFakeModel().server.listen(port, '127.0.0.1', () => console.log(`fake model listening on 127.0.0.1:${port}`));
}
