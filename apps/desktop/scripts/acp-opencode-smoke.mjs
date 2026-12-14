// Real OpenCode ACP with a deterministic, local OpenAI-compatible model.
// Run: env -u ANYCODE_SUBAGENT_MAX_TURNS node apps/desktop/scripts/acp-opencode-smoke.mjs /absolute/path/to/opencode
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

// Compile the actual host transport without creating build artifacts.
const transportSource = await readFile(new URL('../src/host/engines/acp/transport.ts', import.meta.url), 'utf8');
const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk');
const js = ts.transpileModule(transportSource, {compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText.replace(/['"]@agentclientprotocol\/sdk['"]/g, JSON.stringify(sdkUrl));
const {AcpTransport} = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const executable = process.argv[2];
if (!executable || !isAbsolute(executable)) throw Error('Provide absolute OpenCode executable path');
let action = 'text', requested = false, target, continuationSawHistory = false;
const server = createServer(async (req, res) => {
 try {
  let body = ''; for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  const tools = data.tools ?? [];
  if (!tools.length) {
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({id:'title',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta:{content:'title'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    return;
  }
  if (action === 'continue') continuationSawHistory = JSON.stringify(data.messages).includes('marker-text');
  const write = tools.find(t => t.function?.name === 'write');
  let delta, finish;
  if (action.startsWith('write') && !requested) {
    assert(write, 'write tool missing'); requested = true;
    delta = {tool_calls:[{index:0,id:'call_local',type:'function',function:{name:'write',arguments:JSON.stringify({path:target,content:action+'\n'})}}]}; finish = 'tool_calls';
  } else { delta = {content: 'marker-'+action}; finish = 'stop'; }
  res.writeHead(200, {'content-type':'text/event-stream'});
  const frame = (d, f = null) => `data: ${JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta:d,finish_reason:f}]})}\n\n`;
  res.end(frame({role:'assistant'}) + frame(delta) + frame({},finish) + 'data: [DONE]\n\n');
 } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const port = server.address().port;
const root = await realpath(await mkdtemp(join(tmpdir(),'anycode-acp-smoke-')));
const children = new Set();
function client(cwd, home) {
  const env = {PATH:process.env.PATH,HOME:home,XDG_DATA_HOME:join(home,'data'),XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),TMPDIR:home,NO_COLOR:'1',OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true'};
  const updates = [];
  let onPermission = () => { throw Error('unexpected permission'); };
  const transport = new AcpTransport(executable,cwd,env,{
    update: async u => { updates.push(u); },
    permission: async request => ({outcome: await onPermission(request)}),
  },30000,30000);
  children.add(transport);
  return {updates, setPermission:fn=>onPermission=fn,
    initialize:()=>transport.initialize(), newSession:()=>transport.newSession(cwd),
    load:id=>transport.loadSession(cwd,id), prompt:(id,text)=>transport.prompt(id,text),
    cancel:id=>transport.cancel(id),
    async close(){await transport.close();children.delete(transport);}};
}
async function scenario(index) {
  const cwd=join(root,'work'+index), home=join(root,'home'+index); await mkdir(cwd); await mkdir(home);
  const version = execFileSync(executable,['--version'],{env:{PATH:process.env.PATH,HOME:home,XDG_DATA_HOME:join(home,'data'),XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),TMPDIR:home},encoding:'utf8'}).trim();
  assert.equal(version, 'opencode v2.3.0');
  target=join(cwd,'target.txt'); await writeFile(target,'original\n');
  const config={model:'local/model',provider:{local:{npm:'@ai-sdk/openai-compatible',name:'Local',options:{baseURL:`http://127.0.0.1:${port}/v1`,apiKey:'local'},models:{model:{name:'Local'}}}},permission:{edit:'ask'}};
  await writeFile(join(cwd,'opencode.json'),JSON.stringify(config));
  let c=client(cwd,home);
  const init=await c.initialize(); assert.equal(init.protocolVersion,1); assert.equal(init.agentCapabilities.loadSession,true);
  const {sessionId}=await c.newSession();
  const prompt = text => c.prompt(sessionId,text);
  action='text';requested=false; await prompt('text marker'); assert(c.updates.some(u=>JSON.stringify(u).includes('marker-text'))); console.log('text ok');
  async function write(label, decision) {
    action='write-'+label; requested=false; let questions=0;
    c.setPermission(async p=>{questions++; const option=p.options.filter(o=>o.kind===decision);assert.equal(option.length,1);return {outcome:'selected',optionId:option[0].optionId};});
    await prompt('write '+label); assert.equal(questions,1);
  }
  await write('deny','reject_once');assert((await readFile(target)).equals(Buffer.from('original\n')));console.log('deny ok');
  await write('allow','allow_once');assert((await readFile(target)).equals(Buffer.from('write-allow\n')));console.log('allow once ok');
  await write('again','reject_once');assert((await readFile(target)).equals(Buffer.from('write-allow\n')));console.log('new question ok');
  action='write-cancel';requested=false;let questions=0;
  c.setPermission(async()=>{questions++;await c.cancel(sessionId);return {outcome:'cancelled'};});
  const cancelled=await prompt('write cancel');assert.equal(questions,1);assert.equal(cancelled.stopReason,'cancelled');await new Promise(r=>setTimeout(r,1500));assert((await readFile(target)).equals(Buffer.from('write-allow\n')));console.log('cancel ok');
  await c.close(); c=client(cwd,home);
  await c.initialize();await c.load(sessionId);
  assert(c.updates.some(u=>u.update?.sessionUpdate==='user_message_chunk' && JSON.stringify(u.update).includes('text marker')));
  assert(c.updates.some(u=>u.update?.sessionUpdate==='agent_message_chunk' && JSON.stringify(u.update).includes('marker-text')));
  action='continue';requested=false;continuationSawHistory=false;await prompt('continue marker');assert(JSON.stringify(c.updates).includes('marker-continue'));assert(continuationSawHistory, 'continued model request omitted previous marker');console.log('restart replay continuation ok');
  await c.close();
}
try { await scenario(1); await scenario(2); console.log('ACP smoke passed twice'); }
finally { await Promise.allSettled([...children].map(child=>child.close())); await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true}); }
