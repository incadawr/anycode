#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { closeSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const mode = process.env.ACP_FIXTURE_MODE;
let prompt, cancelled = false, prompts = 0;
const send = packet => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');
const update = text => send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    if (mode === 'eof') return process.exit(0);
    if (mode === 'timeout') return;
    return send({id:m.id,result:{protocolVersion:mode === 'version' ? 99 : 1,agentCapabilities:{loadSession:mode !== 'no-load' && mode !== 'resume-only', ...(mode === 'resume-only' ? {sessionCapabilities:{resume:{}}} : {})}}});
  }
  if (m.method === 'session/new') {
    if (mode === 'tree') {
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"], {stdio:['ignore','ignore','ignore','ipc']});
      child.once('message', () => { writeFileSync(process.env.ACP_PID_FILE, String(child.pid)); send({id:m.id,result:{sessionId:'session'}}); });
      return;
    }
    if (mode === 'auth') return send({id:m.id,error:{code:-32000,message:'Authentication required: private-marker'}});
    if (mode === 'other-error') return send({id:m.id,error:{code:-32000,message:'Other private-marker'}});
    send({id:m.id,result:{sessionId:'session'}});
    if (mode === 'stdout-eof') process.stdout.end();
    if (mode === 'stdin-closed') { process.stdin.pause(); closeSync(0); }
    if (mode === 'stdout-eof' || mode === 'stdin-closed') setInterval(() => {}, 1000);
    return;
  }
  if (m.method === 'session/load') {
    if (mode === 'second-disconnect') {
      for (const text of ['first', 'second']) {
        send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text}}}});
        if (text === 'first') update('answer');
      }
    } else if (mode === 'load-good' || mode === 'load-partial' || mode === 'load-error') {
      send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:'hello'}}}});
      update(mode === 'load-partial' ? 'before' : 'beforeafter');
      if (mode === 'load-error') return send({id:m.id,error:{code:-32603,message:'private-marker'}});
    } else update('replay');
    return send({id:m.id,result:{}});
  }
  if (m.method === 'session/resume') return send({id:m.id,result:{}});
  if (m.method === 'session/prompt') {
    prompts++;
    if (mode === 'second-disconnect') {
      if (prompts === 2) return process.exit(0);
      update('answer'); return send({id:m.id,result:{stopReason:'end_turn'}});
    }
    if (mode === 'exit-prompt') return process.exit(0);
    if (mode === 'cancel-next' && prompts === 1) { prompt = m.id; update('before'); return; }
    cancelled = false;
    if (mode === 'many') for (let i = 0; i < 80; i++) update('x');
    if (mode === 'malformed') process.stdout.write('private-marker-not-json\n');
    if (mode === 'rich') {
      send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'plan',entries:[{content:'Inspect',status:'pending',priority:'medium'}]}}});
      send({method:'session/update',params:{sessionId:'other',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'foreign'}}}});
      send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'tool_call',toolCallId:'one',title:'Read',status:'pending'}}});
      send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'tool_call_update',toolCallId:'one',status:'in_progress'}}});
      send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'tool_call_update',toolCallId:'one',status:'completed',content:[{type:'content',content:{type:'text',text:'result'}}]}}});
    }
    prompt=m.id; update('before');
    return send({id:42,method:'session/request_permission',params:{sessionId:'session',toolCall:{toolCallId:'tool',title:'write'},options:[{optionId:'original-allow',kind:'allow_once',name:'Allow'},{optionId:'original-deny',kind:'reject_once',name:'Deny'}]}});
  }
  if (m.method === 'session/cancel') { cancelled = true; if (mode === 'late-permission') send({id:43,method:'session/request_permission',params:{sessionId:'session',toolCall:{toolCallId:'late',title:'late'},options:[{optionId:'yes',kind:'allow_once',name:'Allow'},{optionId:'no',kind:'reject_once',name:'Deny'}]}}); if (mode === 'cancel-next') send({id:prompt,result:{stopReason:'cancelled'}}); return; }
  if (m.id === 42) { update('after'); const reply = () => send({id:prompt,result:{stopReason:m.result.outcome.outcome === 'selected' ? (m.result.outcome.optionId === 'original-allow' ? 'end_turn' : m.result.outcome.optionId === 'original-deny' ? 'refusal' : 'max_tokens') : cancelled ? 'cancelled' : 'end_turn'}}); if (mode === 'late-permission' && cancelled) return setTimeout(reply, 50); return reply(); }
});
