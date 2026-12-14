import { describe, expect, it } from 'vitest';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import { AcpEvents } from './events.js';
const update = (value: unknown) => ({ sessionId: 's', update: value }) as SessionNotification;

describe('ACP event projection', () => {
  it('closes text and reasoning blocks in order and ignores user echo', () => {
    const p = new AcpEvents(1, 'plan');
    const events = [
      ...p.update(update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'a'}})),
      ...p.update(update({sessionUpdate:'user_message_chunk',content:{type:'text',text:'echo'}})),
      ...p.update(update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'b'}})),
      ...p.finish('end_turn'),
    ];
    expect(events.map(e => e.type)).toEqual(['text_start','text_delta','text_end','reasoning_start','reasoning_delta','reasoning_end','turn_end','loop_end']);
    expect(p.finish('error')).toEqual([]);
  });
  it('merges parallel tools, preserves pending, and settles each only once', () => {
    const p = new AcpEvents(1, 'plan');
    const first = p.update(update({sessionUpdate:'tool_call',toolCallId:'a',title:'read',status:'pending'}));
    expect(first.map(e => e.type)).toEqual(['tool_call']);
    const events = [
      ...p.update(update({sessionUpdate:'tool_call_update',toolCallId:'b',status:'in_progress',title:'other'})),
      ...p.update(update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'in_progress'})),
      ...p.update(update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'completed',content:[{type:'content',content:{type:'text',text:'done'}}]})),
      ...p.update(update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'failed'})),
      ...p.finish('cancelled'),
    ];
    expect(events.filter(e => e.type === 'tool_execution_start')).toHaveLength(2);
    expect(events.filter(e => e.type === 'tool_result')).toHaveLength(2);
    expect(events.filter(e => e.type === 'tool_result').map(e => e.outcome.status)).toEqual(['success','cancelled']);
  });
  it('replaces plans, including empty lists, under one identity', () => {
    const p = new AcpEvents(1, 'plan');
    expect(p.update(update({sessionUpdate:'plan',entries:[{content:'one',status:'pending',priority:'high'}]}))).toMatchObject([{type:'plan_update',planId:'plan',entries:[{content:'one'}]}]);
    expect(p.update(update({sessionUpdate:'plan',entries:[]}))).toEqual([{type:'plan_update',planId:'plan',entries:[]}]);
  });
  it('preserves large text and ignores unknown updates', () => {
    const p = new AcpEvents(1, 'plan');
    const output = p.update(update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'x'.repeat(100000)}}));
    expect(output[1]).toMatchObject({ type: 'text_delta', text: 'x'.repeat(100000) });
    expect(p.update(update({sessionUpdate:'unknown_extension',data:'secret'}))).toEqual([]);
  });
  it.each([['end_turn','stop','completed'],['max_tokens','length','completed'],['max_turn_requests','other','max_turns'],['refusal','content_filter','completed'],['cancelled','other','cancelled'],['error','error','error']] as const)('maps %s', (stop, finishReason, reason) => {
    expect(new AcpEvents(1,'p').finish(stop).slice(-2)).toEqual([{type:'turn_end',turn:1,finishReason},{type:'loop_end',reason,turns:1}]);
  });
});
