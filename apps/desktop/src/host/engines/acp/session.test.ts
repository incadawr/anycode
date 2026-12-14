import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { NodeFileSystemAdapter, SessionPermissionRules } from '@anycode/core';
import { AcpEngine } from './engine.js';
import { Outbound, Session } from '../../session.js';
import { IpcPermissionBroker } from '../../permission-broker.js';
import type { AgentEvent } from '@anycode/core';

const executable = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
class Port {
  listener?: (message: unknown) => void;
  closeListener?: () => void;
  messages: unknown[] = [];
  post(message: unknown) { this.messages.push(message); }
  onMessage(callback: (message: unknown) => void) { this.listener = callback; }
  onClose(callback: () => void) { this.closeListener = callback; }
  close() { this.closeListener?.(); }
  send(message: unknown) { this.listener?.(message); }
}
describe('ACP through Session', () => {
  it('settles an outstanding question on dispose', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH }, undefined, { broker, available: () => true });
    const turn = (async () => { for await (const _event of engine.runTurn('hello', { signal: new AbortController().signal })) { /* drain */ } })();
    await vi.waitFor(() => expect(broker.pendingCount).toBe(1));
    await engine.dispose('session-close');
    await turn;
    expect(broker.pendingCount).toBe(0);
    expect(emit.mock.calls.some(([m]) => m.type === 'permission_settled' && m.origin === 'shutdown')).toBe(true);
  });
  it.each(['allow', 'cancel', 'disconnect'] as const)('presents a one-shot question and handles %s through the session', async action => {
    const outbound = new Outbound();
    const broker = new IpcPermissionBroker(message => outbound.emit(message), 1000, { matches: () => true });
    let session: Session;
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'late-permission' }, undefined, { broker, available: () => session?.interactiveUiAvailable() ?? false });
    const events: AgentEvent[] = [];
    session = new Session({ outbound, engine, broker, rules: new SessionPermissionRules(), fs: new NodeFileSystemAdapter(), workspace: process.cwd(), model: 'OpenCode', sessionId: 'local', eventTap: event => events.push(event) });
    const port = new Port();
    try {
      session.bindPort(port as never);
      port.send({ type: 'ui_ready' }); port.send({ type: 'user_message', requestId: 'r1', text: 'hello' });
      await vi.waitFor(() => expect(port.messages.some((m: any) => m.type === 'permission_request')).toBe(true));
      const request = port.messages.find((m: any) => m.type === 'permission_request') as any;
      if (action === 'allow') port.send({ type: 'permission_response', requestId: request.requestId, behavior: 'allow', remember: {} });
      else if (action === 'cancel') port.send({ type: 'cancel_turn' });
      else port.close();
      await vi.waitFor(() => expect(events.some(event => event.type === 'loop_end')).toBe(true));
      expect(events.filter(event => event.type === 'loop_end')).toHaveLength(1);
      expect(broker.pendingCount).toBe(0);
      expect(port.messages.filter((m: any) => m.type === 'permission_request')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'loop_end', reason: action === 'cancel' ? 'cancelled' : 'completed' });
    } finally { await engine.dispose('session-close'); }
  });
  it('delivers one complete turn and never asks the UI for permission', async () => {
    const engine = await AcpEngine.boot(executable, process.cwd(), { PATH: process.env.PATH, ACP_FIXTURE_MODE: 'rich' });
    const outbound = new Outbound(); const events: AgentEvent[] = [];
    const session = new Session({ outbound, engine, broker: new IpcPermissionBroker(message => outbound.emit(message)), rules: new SessionPermissionRules(), fs: new NodeFileSystemAdapter(), workspace: process.cwd(), model: 'OpenCode', sessionId: 'local', eventTap: event => events.push(event) });
    const port = new Port();
    try {
      session.bindPort(port as never);
      port.send({ type: 'ui_ready' }); port.send({ type: 'user_message', requestId: 'r1', text: 'hello' });
      await vi.waitFor(() => expect(events.some(event => event.type === 'loop_end')).toBe(true));
      expect(events.filter(event => event.type === 'turn_start')).toHaveLength(1);
      expect(events.filter(event => event.type === 'turn_end')).toHaveLength(1);
      expect(events.filter(event => event.type === 'tool_result')).toHaveLength(1);
      expect(events.find(event => event.type === 'plan_update')).toMatchObject({ entries: [{ content: 'Inspect' }] });
      expect(JSON.stringify(events)).not.toContain('foreign');
      expect(JSON.stringify(port.messages)).not.toContain('permission_request');
    } finally { await engine.dispose('session-close'); }
  });
});
