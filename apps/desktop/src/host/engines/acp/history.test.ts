import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '@anycode/core';
import { AcpHistory, AcpReplay, decodeAcpReference, encodeAcpReference, reconcileReplay, replayCoversLocal } from './history.js';
import type { SessionNotification } from '@agentclientprotocol/sdk';

const update = (value: unknown) => ({ sessionId: 'native', update: value }) as SessionNotification;
const message = (role: 'user' | 'assistant', text: string): HistoryItem => ({ id: role, createdAt: 1, message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }] } });

describe('ACP history projection', () => {
  it('binds opaque native identity to the known profile and completeness marker', () => {
    expect(decodeAcpReference(encodeAcpReference('opaque', true))).toEqual({ nativeId: 'opaque', complete: true });
    expect(decodeAcpReference('{"v":1,"profile":"other","nativeId":"x","complete":true}')).toBeUndefined();
    expect(decodeAcpReference('legacy')).toBeUndefined();
  });
  it('accumulates replay without mixing user, assistant, reasoning and tool frames', () => {
    const replay = new AcpReplay();
    replay.update(update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hel' } }));
    replay.update(update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'lo' } }));
    replay.update(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } }));
    replay.update(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } }));
    replay.update(update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'read', status: 'pending' }));
    replay.update(update({ sessionUpdate: 'tool_call_update', toolCallId: 't', title: 'updated', status: 'completed' }));
    const items = replay.finish();
    expect(items[0]?.message).toEqual({ role: 'user', content: 'hello' });
    expect(items[1]?.message).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] });
    expect(items[2]?.message).toEqual({ role: 'assistant', content: [{ type: 'reasoning', text: 'think' }] });
    expect(items[3]?.message).toMatchObject({ role: 'assistant', content: [{ type: 'tool_call', input: { title: 'updated' } }] });
    expect(items[4]?.message).toMatchObject({ role: 'tool', content: [{ status: 'success' }] });
  });
  it('rejects partial replay and snapshots without aliasing the live projection', () => {
    const local = [message('user', 'hello'), message('assistant', 'answer')];
    expect(replayCoversLocal(local, [message('user', 'hello')])).toBe(false);
    expect(replayCoversLocal(local, local)).toBe(true);
    const history = new AcpHistory(); history.user('hello'); const snapshot = history.snapshot(); history.user('!', undefined, true);
    expect(snapshot[0]?.message).toEqual({ role: 'user', content: 'hello' });
  });
  it('only extends an interrupted text block in its own turn, including after another turn and reopening', () => {
    const interrupted = { ...message('assistant', 'prefix'), acpInterruptedText: true as const };
    const local = [message('user', 'first'), interrupted, message('user', 'next'), message('assistant', 'done')];
    const replay = [message('user', 'first'), message('assistant', 'prefix extended'), message('user', 'next'), message('assistant', 'done')];
    const merged = reconcileReplay(local, replay)!;
    expect(merged[1]).toMatchObject({ acpInterruptedText: true, message: { content: [{ text: 'prefix extended' }] } });
    expect(reconcileReplay(merged, replay)).toBeDefined();
    for (const bad of ['pref', 'prefix substituted']) {
      const current = bad === 'pref' ? local : merged;
      expect(reconcileReplay(current, [replay[0]!, message('assistant', bad), ...replay.slice(2)])).toBeUndefined();
    }
    expect(reconcileReplay(local, [replay[0]!, message('assistant', 'wrong'), replay[1]!, ...replay.slice(2)])).toBeUndefined();
    expect(reconcileReplay(local, [replay[0]!, replay[2]!, replay[1]!, replay[3]!])).toBeUndefined();
    expect(reconcileReplay([message('user', 'first'), message('assistant', 'prefix')], replay.slice(0, 2))).toBeUndefined();
  });
  it('preserves local anchors while extending only interrupted reasoning of the same type', () => {
    const user = { ...message('user', 'first'), id: 'local-user', createdAt: 10, turnId: 'turn-one', step: 2 };
    const thought: HistoryItem & { acpInterruptedText: true } = { id: 'local-thought', createdAt: 11, turnId: 'turn-one', acpInterruptedText: true, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'prefix' }] } };
    const replayThought = (type: 'text' | 'reasoning', text: string): HistoryItem => ({ id: 'fresh', createdAt: 999, message: { role: 'assistant', content: [{ type, text }] } });
    const replay = [message('user', 'first'), replayThought('reasoning', 'prefix extended')];
    const merged = reconcileReplay([user, thought], replay)!;
    expect(merged[0]).toMatchObject({ id: 'local-user', createdAt: 10, turnId: 'turn-one', step: 2 });
    expect(merged[1]).toMatchObject({ id: 'local-thought', createdAt: 11, turnId: 'turn-one', acpInterruptedText: true, message: { content: [{ type: 'reasoning', text: 'prefix extended' }] } });
    expect(reconcileReplay(merged, replay)).toBeDefined();
    expect(reconcileReplay([user, thought], [replay[0]!, replayThought('text', 'prefix extended')])).toBeUndefined();
    expect(reconcileReplay([user, thought], [replay[0]!, replayThought('reasoning', 'pref')])).toBeUndefined();
    expect(reconcileReplay([user, thought], [replay[0]!, replayThought('reasoning', 'replacement')])).toBeUndefined();
  });
  it('retains a cancelled call when replay enriches it and reports failure, without matching another turn', () => {
    const call = (input: object): HistoryItem => ({ id: 'call', createdAt: 1, message: { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'reused', toolName: 'ACP', input }] } });
    const result = (status: 'cancelled' | 'error', text: string): HistoryItem => ({ id: 'result', createdAt: 1, message: { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'reused', toolName: 'ACP', status, text }] } });
    const local = [message('user', 'first'), call({ title: 'read' }), result('error', 'failed'), message('user', 'second'), call({ title: 'read' }), result('cancelled', 'Tool did not complete')];
    const replay = [message('user', 'first'), call({ title: 'read' }), result('error', 'failed'), message('user', 'second'), call({ title: 'read', content: ['extra'] }), result('error', 'failed')];
    const merged = reconcileReplay(local, replay);
    expect(merged?.slice(-2).map(item => item.message)).toEqual(local.slice(-2).map(item => item.message));
    expect(reconcileReplay(local, replay.slice(0, -1))).toBeUndefined();
    expect(reconcileReplay(local, [replay[0]!, replay[3]!, ...replay.slice(4)])).toBeUndefined();
    expect(reconcileReplay(local, [...replay.slice(0, 4), call({ title: 'different' }), replay[5]!])).toBeUndefined();
  });
});
