// Real OpenCode ACP through a disposable development Electron profile.
// Run on macOS: env -u ANYCODE_SUBAGENT_MAX_TURNS node apps/desktop/scripts/acp-desktop-smoke.mjs /absolute/path/to/opencode
// The disposable folder's trust is seeded with the production trust-store functions. No ACP double is used.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs/promises';
import { createServer as createViteServer } from 'vite';
import { smokeElectronSwitches } from './smoke-electron-launch.mjs';
import { verifyCdpOwner, verifyCdpPeer, readCdpEndpoint } from './isolated-cdp.mjs';
import { verifiedAutomationRequest } from './verified-automation-http.mjs';
import { openVerifiedWebSocket } from './verified-websocket.mjs';

const executable = process.argv[2];
if (process.platform !== 'darwin' || !executable || !isAbsolute(executable)) throw Error('macOS and an absolute OpenCode executable path are required');
if (process.env.ANYCODE_SUBAGENT_MAX_TURNS !== undefined) throw Error('Unset ANYCODE_SUBAGENT_MAX_TURNS');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'anycode-acp-desktop-')));
const home = join(root, 'home'), workspace = join(root, 'workspace'), profile = join(root, 'profile');
for (const p of [home, workspace, profile, join(home, '.opencode'), join(home, '.opencode', 'bin')]) mkdirSync(p);
symlinkSync(realpathSync(executable), join(home, '.opencode', 'bin', 'opencode'));
const target = join(workspace, 'target.txt');
writeFileSync(target, 'original\n');
let action = 'text', requested = false, continuationSawHistory = false, fixtureError;
let interrupted = false;
process.once('SIGINT',()=>{interrupted=true;});
process.once('SIGTERM',()=>{interrupted=true;});
const server = createServer(async (req, res) => {
  try {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = JSON.parse(body), tools = data.tools ?? [];
    let delta, finish;
    if (!tools.length) { delta = {content: 'title'}; finish = 'stop'; }
    else if (action.startsWith('write') && !requested) {
      assert(tools.some(t => t.function?.name === 'write')); requested = true;
      delta = {tool_calls:[{index:0,id:'call_local',type:'function',function:{name:'write',arguments:JSON.stringify({path:target,content:action+'\n'})}}]}; finish = 'tool_calls';
    } else {
      if (action === 'continue') continuationSawHistory ||= JSON.stringify(data.messages).includes('marker-text');
      delta = {content:'marker-'+action}; finish = 'stop';
    }
    const frame = (d, f = null) => `data: ${JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta:d,finish_reason:f}]})}\n\n`;
    res.writeHead(200, {'content-type':'text/event-stream'}); res.end(frame({role:'assistant'}) + frame(delta) + frame({},finish) + 'data: [DONE]\n\n');
  } catch (error) { fixtureError = error; if (!res.headersSent) res.writeHead(500); res.end(); }
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (interrupted) throw Error('Smoke interrupted'); if (fixtureError) throw Error('Local provider fixture failed'); let value; try { value = await fn(); } catch (error) { if (error.status !== 503) throw error; } if (value) return value; await sleep(150); }
  throw Error(`Timed out: ${label}`);
}
const run = (file, args) => execFileSync(file, args, {encoding:'utf8',timeout:5000});
const parentOf = pid => Number(run('/bin/ps',['-o','ppid=','-p',String(pid)]).trim());
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const peer = (pid, port, localPort) => verifyCdpPeer({records:run('/usr/sbin/lsof',['-nP','-a',`-iTCP:${port}`,'-sTCP:ESTABLISHED','-Fpn']),browserPid:pid,port,localPort});
let app, ws, info, cdp, nextId = 0;
const pending = new Map(), observedPids = new Set();
function call(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); },10000);
    pending.set(id,{resolve,reject,timer}); ws.send(JSON.stringify({id,method,params,...(sessionId ? {sessionId} : {})}));
  });
}
async function evaluate(expression) {
  const result = await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},cdp);
  if (result.exceptionDetails) throw Error('Renderer evaluation failed');
  return result.result.value;
}
async function api(path, method = 'GET', body) {
  const result = await verifiedAutomationRequest({port:info.port,token:info.token,path,method,body,verifyPeer:port=>peer(info.pid,info.port,port)});
  if (!result.ok) { const error=Error(`Automation HTTP ${result.status}`); error.status=result.status; throw error; }
  return result.result;
}
async function actionApi(path, body = {}) { const result = await api(path,'POST',body); assert(result.ok, `${path} failed: ${result.reason ?? 'unknown'}`); return result; }
function processSnapshot() {
  const lines = run('/bin/ps',['-axo','pid=,ppid=,command=']).split('\n');
  const processes = lines.map(line => { const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/); return m && {pid:Number(m[1]),ppid:Number(m[2]),command:m[3]}; }).filter(Boolean);
  const descendants = new Set([app.pid]);
  for (let i=0;i<64;i++) { const size=descendants.size; for (const p of processes) if (descendants.has(p.ppid)) descendants.add(p.pid); if (size===descendants.size) break; }
  return processes.filter(p=>descendants.has(p.pid));
}
function recordChildren() {
  const processes = processSnapshot();
  for (const p of processes) if (p.command.includes('opencode') && /\bacp\b/.test(p.command)) observedPids.add(p.pid);
  return processes;
}
async function acpPidsForTab(tab) {
  const hostPid=(await api('/state')).tabs.find(t=>t.tabId===tab)?.pid;
  if (!Number.isSafeInteger(hostPid) || hostPid <= 0) return [];
  const processes=recordChildren(), descendants=new Set([hostPid]);
  for (let i=0;i<64;i++) {
    const size=descendants.size;
    for (const p of processes) if (descendants.has(p.ppid)) descendants.add(p.pid);
    if (size===descendants.size) break;
  }
  return processes.filter(p=>descendants.has(p.pid) && p.command.includes('opencode') && /\bacp\b/.test(p.command)).map(p=>p.pid);
}
async function start() {
  const unavailable = join(profile,'unavailable-engine'); writeFileSync(unavailable,'#!/bin/sh\nexit 1\n',{mode:0o700});
  const env = { PATH:`/usr/bin:/bin:/usr/sbin:/sbin:${dirname(process.execPath)}`, HOME:home, USER:process.env.USER, LOGNAME:process.env.LOGNAME, LANG:process.env.LANG, TMPDIR:home,
    XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache'),OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',
    ANYCODE_AUTOMATION:'1',REMOTE_DEBUGGING_PORT:'0',ANYCODE_USER_DATA_DIR:join(profile,'user-data'),ANYCODE_DB_PATH:join(profile,'db.sqlite'),
    ANYCODE_AUTOMATION_INFO:join(profile,'automation.json'),ANYCODE_SETTINGS_PATH:join(profile,'settings.json'),ANYCODE_SECRETS_PATH:join(profile,'secrets.json'),
    ANYCODE_SUBAGENTS_HOME:profile,ANYCODE_PROFILE_HOME:profile,ANYCODE_CODEX_PROFILES_HOME:profile,ANYCODE_MCP_IMPORT_HOME:profile,ANYCODE_SKILLS_IMPORT_HOME:profile,ANYCODE_TELEMETRY_DIR:join(profile,'telemetry'),
    ANYCODE_CODEX_BIN:unavailable,ANYCODE_CLAUDE_BIN:unavailable,CODEX_HOME:join(profile,'codex-home'),CLAUDE_CONFIG_DIR:join(profile,'claude-home')};
  const desktop = fileURLToPath(new URL('..', import.meta.url));
  app = spawn(process.execPath,[join(desktop,'node_modules/electron-vite/bin/electron-vite.js'),'dev','--',...smokeElectronSwitches()],{cwd:desktop,env,detached:true,stdio:['ignore','pipe','pipe']});
  app.on('error', () => {});
  app.stdout.resume(); app.stderr.resume();
  info = await wait(()=>{ try { const x=JSON.parse(readFileSync(join(profile,'automation.json'),'utf8')); return alive(x.pid) && x; } catch { return null; } },'automation discovery',90000);
  const endpoint = await wait(()=>{ for (const path of [join(profile,'user-data','DevToolsActivePort'),join(profile,'user-data','Session Storage','DevToolsActivePort')]) { try { return readCdpEndpoint(readFileSync(path,'utf8')); } catch {} } return null; },'debug endpoint',30000);
  verifyCdpOwner({listenerPids:run('/usr/sbin/lsof',['-nP',`-iTCP:${endpoint.port}`,'-sTCP:LISTEN','-t']),browserPid:info.pid,launcherPid:app.pid,parentOf});
  ws = await openVerifiedWebSocket({port:endpoint.port,path:endpoint.browserPath,verifyPeer:port=>peer(info.pid,endpoint.port,port)});
  ws.onmessage = ({data}) => { const msg=JSON.parse(data), p=pending.get(msg.id); if (!p) return; pending.delete(msg.id); clearTimeout(p.timer); msg.error ? p.reject(Error('CDP command failed')) : p.resolve(msg.result); };
  const page = await wait(async()=> (await call('Target.getTargets')).targetInfos.find(t=>t.type==='page' && !t.url.startsWith('devtools://')),'renderer');
  cdp = (await call('Target.attachToTarget',{targetId:page.targetId,flatten:true})).sessionId;
  await wait(()=>evaluate('typeof window.anycode?.createTab === "function"'),'preload');
  await wait(async()=>{ try { return await api('/state'); } catch { return null; } },'automation facade');
}
async function seedTrust() {
  const desktop = fileURLToPath(new URL('..', import.meta.url));
  const vite = await createViteServer({root:desktop,configFile:false,cacheDir:join(root,'vite-cache'),logLevel:'silent',optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true},appType:'custom'});
  try {
    const trust = await vite.ssrLoadModule('/@fs/' + join(desktop,'../../packages/core/src/trust/index.ts'));
    const adapter = {
      exists:async path=>{try {await fs.access(path);return true;} catch {return false;}},
      readFile:path=>fs.readFile(path,'utf8'),
      readdir:path=>fs.readdir(path),
      stat:async path=>{const s=await fs.stat(path);return {size:s.size,mtimeMs:s.mtimeMs,isFile:s.isFile(),isDirectory:s.isDirectory(),mode:s.mode};},
      writeFile:async (path,content,options)=>{await fs.mkdir(dirname(path),{recursive:true});await fs.writeFile(path,content,options);},
      rename:(from,to)=>fs.rename(from,to),
    };
    const storePath=trust.defaultTrustStorePath(profile);
    const result=await trust.resolveWorkspaceTrust(adapter,{workspace,home:profile,storePath,realpathSync});
    assert.equal(result.state,'none'); assert.equal(result.folder,workspace); assert.equal(result.items.length,0);
    await trust.writeTrustDecision(adapter,storePath,result.folder,'trusted',result.hash);
    const store=await trust.readTrustStore(adapter,storePath);
    assert.deepEqual(Object.keys(store.folders),[workspace]); assert.equal(store.folders[workspace].hash,result.hash);
  } finally { await vite.close(); }
}
async function stop() {
  // Cleanup must still wait for children after a termination signal.
  interrupted = false;
  if (app) { try { recordChildren(); } catch {} }
  if (ws) { try { await actionApi('/quit'); } catch {} ws.close(); ws=undefined; }
  if (app) { await sleep(1500); try { process.kill(-app.pid,'SIGTERM'); } catch {} await sleep(500); try { process.kill(-app.pid,'SIGKILL'); } catch {} app=undefined; }
  await wait(()=>[...observedPids].every(pid=>!alive(pid)),'OpenCode process exit',10000);
}
async function click(selector) { assert(await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return false; e.click(); return true; })()`), `Missing UI control: ${selector}`); }
async function send(text) {
  await wait(async()=>{
    const ui=await evaluate(`({readOnly:!!document.querySelector('.composer-history-read-only'),ready:!!document.querySelector('.composer-textarea:not(:disabled)')})`);
    if (ui.readOnly) throw Error('Restored ACP history is read-only; continuation unavailable');
    return ui.ready;
  },'composer ready',60000);
  await evaluate('document.querySelector(".composer-textarea").focus()');
  await call('Input.insertText',{text},cdp);
  try { await wait(()=>evaluate('!!document.querySelector(".composer-send:not(:disabled)")'),'send button enabled',30000); }
  catch (error) {
    try { console.error(JSON.stringify({stage:'composer',...(await evaluate(`(() => {const t=document.querySelector('.composer-textarea'), b=document.querySelector('.composer-send');return {textareaPresent:!!t,textareaDisabled:t?.disabled,textareaReadOnly:t?.readOnly,textLength:t?.value?.length,sendPresent:!!b,sendDisabled:b?.disabled,sendTitle:b?.title};})()`))})); } catch {}
    throw error;
  }
  await click('.composer-send');
}
async function state(tab) { return (await api(`/state/${tab}`)).snapshot.states[tab]; }
async function idle(tab) { return wait(async()=>{ const s=await state(tab); return s && s.turn.status==='idle' && !s.permission && s; },'turn completion',90000); }
async function ask(tab, decision) {
  await wait(async()=>{ const s=await state(tab); return s?.permission && await evaluate('!!document.querySelector(".permission-modal")'); },'permission dialog',90000);
  assert(await evaluate('document.querySelector(".permission-modal").textContent.includes("OpenCode")'),'OpenCode permission UI');
  assert(!(await evaluate('!!document.querySelector(".permission-remember")')),'ACP must not offer remembered approval');
  if (decision==='cancel') await click('.composer-stop'); else await click(decision==='allow' ? '.permission-allow-button' : '.permission-deny-button');
  await idle(tab);
}
try {
  const version = execFileSync(executable,['--version'],{encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:home,XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache'),TMPDIR:home}}).trim(); assert.equal(version,'opencode v2.3.0');
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  writeFileSync(join(workspace,'opencode.json'),JSON.stringify({model:'local/model',provider:{local:{npm:'@ai-sdk/openai-compatible',name:'Local',options:{baseURL:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local'},models:{model:{name:'Local'}}}},permission:{edit:'ask'}}));
  await seedTrust();
  await start();
  await actionApi('/start-screen/open',{workspace});
  await actionApi('/start-screen/engine',{engineId:'acp'});
  await wait(()=>evaluate('[...document.querySelectorAll(".start-engine-choice")].some(e => e.textContent.includes("OpenCode") && e.getAttribute("aria-pressed") === "true")'),'OpenCode picker');
  await actionApi('/start-screen/prompt',{text:'text marker'});
  await click('.start-screen .composer-send');
  const tab = await wait(async()=>{ const s=await api('/state'); return s.tabs.find(t=>t.workspace===workspace)?.tabId; },'trusted tab creation',60000);
  await wait(async()=>{ recordChildren(); const s=await state(tab); return s && JSON.stringify(s.transcript).includes('marker-text') && s.turn.status==='idle'; },'initial text',90000);
  assert(observedPids.size>0,'real OpenCode process observed');
  for (const pid of observedPids) {
    const processEnv=run('/bin/ps',['eww','-p',String(pid),'-o','command=']);
    assert(processEnv.includes(`HOME=${home}`) && processEnv.includes(`XDG_DATA_HOME=${join(home,'data')}`),'OpenCode home isolation');
    assert(!processEnv.includes('ANYCODE_API_KEY='),'OpenCode must not receive the Core provider key');
  }
  assert.equal((await state(tab)).engine?.id,'acp','selected ACP engine');
  assert(await evaluate('document.body.innerText.includes("marker-text")'),'rendered text');
  console.log('PASS text and ACP picker without Core provider');
  for (const [label,decision,expected] of [['deny','deny','original\n'],['allow','allow','write-allow\n'],['again','deny','write-allow\n'],['cancel','cancel','write-allow\n']]) {
    action='write-'+label; requested=false; await send('write '+label); await ask(tab,decision);
    if (label==='cancel') {
      assert.equal((await state(tab)).transcript.filter(b=>b.kind==='loop_end').at(-1)?.reason,'cancelled','Stop must produce cancelled');
      await sleep(1500);
      assert([...observedPids].some(alive),'Stop must leave the tab OpenCode process available');
    }
    assert(readFileSync(target).equals(Buffer.from(expected)),`file after ${label}`);
    assert(requested,`provider requested ${label}`); console.log(`PASS ${label}`);
  }
  const sessionId=(await api('/state')).tabs.find(t=>t.tabId===tab)?.sessionId; assert(sessionId,'local session ID');
  await stop();
  console.log('PASS app shutdown and OpenCode process exit');
  await start();
  const resumed=await actionApi('/tabs',{kind:'resume',sessionId});
  await actionApi(`/tabs/${resumed.tabId}/select`);
  await wait(async()=> (await api('/state')).snapshot.activeTabId === resumed.tabId,'resumed tab selected');
  await wait(()=>evaluate('document.body.innerText.includes("text marker") && document.body.innerText.includes("marker-text")'),'restored transcript',60000);
  assert.equal(await evaluate('[...document.querySelectorAll(".message-user")].filter(e => e.textContent.includes("text marker")).length'),1,'one restored user message');
  assert.equal(await evaluate('[...document.querySelectorAll(".message-assistant")].filter(e => e.textContent.includes("marker-text")).length'),1,'one restored assistant message');
  await wait(async()=> (await state(resumed.tabId))?.connection === 'ready','resumed host ready',60000);
  console.log('PASS restored transcript');
  action='continue'; continuationSawHistory=false; await send('continue marker');
  try {
    await wait(async()=>{recordChildren();const s=await state(resumed.tabId);return s && s.turn.status==='idle' && JSON.stringify(s.transcript).includes('marker-continue');},'continuation',90000);
  } catch (error) {
    try { const s=await state(resumed.tabId); console.error(JSON.stringify({stage:'continuation',connection:s?.connection,turn:s?.turn?.status,engine:s?.engine?.id,providerSawHistory:continuationSawHistory,answerVisible:JSON.stringify(s?.transcript).includes('marker-continue')})); } catch {}
    throw error;
  }
  assert(continuationSawHistory,'continuation must include previous answer');
  assert(await evaluate('document.body.innerText.includes("marker-continue")'),'rendered continuation');
  console.log('PASS restart, restored roles and continuation');
  const originalPids=await wait(async()=>{const p=await acpPidsForTab(resumed.tabId);return p.length===1 && p;},'resumed OpenCode process');
  // Keep another real ACP tab alive, so closing the resumed tab can prove
  // both targeted termination and non-interference with an unrelated process.
  const second=await evaluate(`window.anycode.createTab({kind:'new',workspace:${JSON.stringify(workspace)},engine:'acp',acpProfileId:'opencode'})`);
  assert(second?.ok,'second ACP tab creation');
  assert.notEqual(second.tabId,resumed.tabId,'distinct tabs');
  await actionApi(`/tabs/${second.tabId}/select`);
  await wait(async()=> (await api('/state')).snapshot.activeTabId===second.tabId && (await state(second.tabId))?.connection==='ready','second ACP tab ready');
  action='second'; await send('second marker');
  await wait(async()=>{const s=await state(second.tabId);return s && s.turn.status==='idle' && JSON.stringify(s.transcript).includes('marker-second');},'second ACP response',90000);
  const secondPids=await wait(async()=>{const p=await acpPidsForTab(second.tabId);return p.length===1 && p;},'second OpenCode process');
  assert.notEqual(originalPids[0],secondPids[0],'distinct OpenCode processes');
  assert(originalPids.every(alive) && secondPids.every(alive),'both OpenCode processes running');
  await actionApi(`/tabs/${resumed.tabId}/close`);
  await wait(()=>originalPids.every(pid=>!alive(pid)),'closed tab OpenCode process exit',10000);
  assert(secondPids.every(alive),'closing one tab must not terminate the other OpenCode process');
  action='survivor'; await send('surviving tab marker');
  await wait(async()=>{const s=await state(second.tabId);return s && s.turn.status==='idle' && JSON.stringify(s.transcript).includes('marker-survivor');},'surviving ACP response',90000);
  assert(secondPids.every(alive),'surviving OpenCode process remains available');
  console.log('PASS targeted tab close and surviving OpenCode turn');
  await stop(); console.log('PASS all observed OpenCode processes exited');
} catch (error) {
  const message=error instanceof Error ? error.message.split('\n')[0] : 'Unexpected failure';
  console.error(`FAIL: ${/^[\w .,;:()\-]+$/.test(message) ? message : 'Smoke check failed'}`);
  process.exitCode=1;
} finally {
  try { await stop(); } catch { console.error('FAIL process cleanup'); process.exitCode=1; }
  await new Promise(resolve=>server.close(resolve));
  rmSync(root,{recursive:true,force:true});
}
