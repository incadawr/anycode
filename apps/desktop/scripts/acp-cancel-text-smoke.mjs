// Real OpenCode, local streaming provider, actual host engine and recovery.
// env -u ANYCODE_SUBAGENT_MAX_TURNS node apps/desktop/scripts/acp-cancel-text-smoke.mjs /absolute/path/to/opencode
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer as createViteServer } from 'vite';

const executable = process.argv[2];
if (!executable || !isAbsolute(executable)) throw Error('Provide absolute OpenCode executable path');
const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-cancel-text-')));
const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const partType = process.argv[3] === 'reasoning' ? 'reasoning' : 'text';
let action = 'stream';
const server = createServer(async (req, res) => {
  try {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, finish = null) => `data: ${JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta,finish_reason:finish}]})}\n\n`;
    res.write(frame({ role: 'assistant' }));
    if (!data.tools?.length) res.write(frame({ content: 'title' }));
    else if (action === 'stream') {
      for (let i = 0; i < 100 && !res.destroyed; i++) {
        res.write(frame({ [partType === 'reasoning' ? 'reasoning_content' : 'content']: String(i % 10).repeat(4) }));
        await new Promise(resolve => setTimeout(resolve, 40));
      }
    } else res.write(frame({ content: 'ordinary-answer' }));
    if (!res.destroyed) res.end(frame({}, 'stop') + 'data: [DONE]\n\n');
  } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
});
let vite, engine;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cwd = join(root, 'work'), home = join(root, 'home'); await mkdir(cwd); await mkdir(home);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({ model:'local/model', provider:{local:{npm:'@ai-sdk/openai-compatible',name:'Local',options:{baseURL:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local'},models:{model:{name:'Local'}}}} }));
  const env = { PATH:process.env.PATH, HOME:home, XDG_DATA_HOME:join(home,'data'), XDG_CONFIG_HOME:join(home,'config'), XDG_CACHE_HOME:join(home,'cache'), TMPDIR:home, NO_COLOR:'1', OPENCODE_DISABLE_AUTOUPDATE:'true', OPENCODE_DISABLE_MODELS_FETCH:'true' };
  vite = await createViteServer({ root:desktop, configFile:false, server:{middlewareMode:true}, appType:'custom', logLevel:'silent' });
  const { AcpEngine } = await vite.ssrLoadModule('/src/host/engines/acp/engine.ts');
  let saved = [], complete = false;
  const save = async (_id, items, value) => { saved = structuredClone(items); complete = value; };
  const collect = async source => { const events = []; for await (const event of source) events.push(event); return events; };
  engine = await AcpEngine.boot(executable, cwd, env, undefined, undefined, undefined, save);
  const nativeId = engine.nativeSessionId(), controller = new AbortController();
  let timer;
  const events = await collect(engine.runTurn('stream ' + partType, { signal:controller.signal, onInputDispatched:() => { timer = setTimeout(() => controller.abort(), 700); } }));
  clearTimeout(timer); assert.equal(events.at(-1)?.reason, 'cancelled');
  const text = items => items.filter(i => i.message.role === 'assistant').flatMap(i => i.message.content).filter(p => p.type === partType).map(p => p.text);
  const prefix = text(saved)[0]; assert(prefix?.length > 0); assert(saved.some(i => i.acpInterruptedText));
  action = 'normal'; await collect(engine.runTurn('ordinary turn', { signal:new AbortController().signal }));
  await engine.dispose('session-close'); engine = undefined;
  engine = await AcpEngine.boot(executable, cwd, env, undefined, undefined, {nativeId, history:saved, complete}, save);
  const recovered = text(saved); assert(recovered[0].startsWith(prefix)); assert(saved.some(i => i.message.role === 'assistant' && i.message.content.some(p => p.type === 'text' && p.text === 'ordinary-answer')));
  console.log(`${partType} cancelled local=${prefix.length}, replay=${recovered[0].length}, next turn and first reopen passed`);
  await engine.dispose('session-close'); engine = undefined;
  engine = await AcpEngine.boot(executable, cwd, env, undefined, undefined, {nativeId, history:saved, complete}, save);
  assert.deepEqual(text(saved), recovered);
  console.log('second reopen passed');
} finally {
  await engine?.dispose('session-close').catch(() => {});
  await vite?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(root, {recursive:true, force:true});
}
