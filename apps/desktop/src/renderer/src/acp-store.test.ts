import { expect, it } from 'vitest';
import { createDesktopStore } from './store.js';
it('replaces ACP plan entries and merges updates into a single tool card', () => {
  const store = createDesktopStore();
  const send = store.getState().applyHostMessage;
  send({type:'host_ready',workspace:'/ws',mode:'build',model:'OpenCode',sessionId:'s'});
  send({type:'turn_started',requestId:'r',turnId:'turn'});
  send({type:'agent_event',turnId:'turn',event:{type:'plan_update',planId:'p',entries:[{content:'first',status:'pending',priority:'medium'}]}});
  send({type:'agent_event',turnId:'turn',event:{type:'plan_update',planId:'p',entries:[]}});
  send({type:'agent_event',turnId:'turn',event:{type:'tool_call',toolCall:{id:'t',name:'ACP',input:{title:'first'}}}});
  send({type:'agent_event',turnId:'turn',event:{type:'acp_tool_update',toolCallId:'t',input:{title:'updated'}}});
  expect(store.getState().transcript.filter(b => b.kind === 'acp_plan')).toMatchObject([{id:'p',entries:[]}]);
  expect(store.getState().transcript.filter(b => b.kind === 'tool_call')).toMatchObject([{toolCallId:'t',input:{title:'updated'},status:'proposed'}]);
});
