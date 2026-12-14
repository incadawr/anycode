import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { IpcPermissionBroker } from '../../permission-broker.js';
import { requestAcpPermission } from './permissions.js';

const ask = (options = [
  { kind: 'allow_once', optionId: 'opaque-yes', name: 'Once' },
  { kind: 'reject_once', optionId: 'opaque-no', name: 'No' },
  { kind: 'allow_always', optionId: 'always', name: 'Always' },
]): RequestPermissionRequest => ({ sessionId: 'session', toolCall: { toolCallId: 'tool', title: 'Change file' }, options } as RequestPermissionRequest);

describe('ACP one-shot permissions', () => {
  it('ignores a matching saved rule and returns the original option id', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit, 1000, { matches: () => true });
    const answer = requestAcpPermission(ask(), broker);
    const request = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
    expect(request.toolName).toBe('ACP');
    expect(request.toolCallId).toBe('tool');
    expect(broker.isOneShot(request.requestId)).toBe(true);
    broker.handleResponse(request.requestId, 'allow');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-yes' } });
  });
  it('fails closed for missing or ambiguous safe options', async () => {
    const broker = new IpcPermissionBroker(vi.fn());
    expect(await requestAcpPermission(ask([{ kind: 'reject_once', optionId: 'no', name: 'No' }]), broker)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
    expect(await requestAcpPermission(ask([{ kind: 'allow_once', optionId: 'same', name: 'Yes' }, { kind: 'reject_once', optionId: 'same', name: 'No' }]), broker)).toEqual({ outcome: { outcome: 'cancelled' } });
  });
  it('shows a change beyond a long common prefix and permits a complete change', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const request = ask();
    request.toolCall.content = [{ type: 'diff', path: '/file', oldText: 'x'.repeat(20_000) + 'OLD', newText: 'x'.repeat(20_000) + 'NEW' }];
    const answer = requestAcpPermission(request, broker);
    const message = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
    expect(message.input.previewIncomplete).toBe(false);
    expect(message.input.previewTruncated).toBe(true);
    expect(message.input.content[0].oldText).toContain('OLD');
    expect(message.input.content[0].newText).toContain('NEW');
    broker.handleResponse(message.requestId, 'allow');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-yes' } });
  });
  it.each([
    { oldText: 'x'.repeat(700) + 'old', newText: 'x'.repeat(700) + 'new', truncated: false, incomplete: false },
    { oldText: 'x'.repeat(20_000) + 'old' + 'y'.repeat(20_000), newText: 'x'.repeat(20_000) + 'new' + 'y'.repeat(20_000), truncated: true, incomplete: false },
    { oldText: 'a'.repeat(17_000), newText: 'b'.repeat(17_000), truncated: true, incomplete: true },
  ])('preserves complete changes and refuses clipped changes', async ({ oldText, newText, truncated, incomplete }) => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const request = ask();
    request.toolCall.content = [{ type: 'diff', path: '/file', oldText, newText }];
    const answer = requestAcpPermission(request, broker);
    const message = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
    expect(message.input.previewTruncated).toBe(truncated);
    expect(message.input.previewIncomplete).toBe(incomplete);
    if (!truncated) expect(message.input.content[0]).toMatchObject({ oldText, newText });
    broker.handleResponse(message.requestId, 'allow');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: incomplete ? 'opaque-no' : 'opaque-yes' } });
  });
  it('allows a 700-character command and a complete 11.7 KB new file', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const request = ask();
    request.toolCall.title = 'c'.repeat(700);
    const newText = 'x'.repeat(11_700);
    request.toolCall.content = [{ type: 'diff', path: '/new', oldText: null, newText }];
    const answer = requestAcpPermission(request, broker);
    const message = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
    expect(message.input).toMatchObject({ title: request.toolCall.title, previewIncomplete: false, previewTruncated: false, content: [{ newText }] });
    broker.handleResponse(message.requestId, 'allow');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-yes' } });
  });
  it('bounds the aggregate preview and rejects a clipped decision even after allow', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const request = ask();
    request.toolCall.content = Array.from({ length: 5 }, () => ({ type: 'content' as const, content: { type: 'text' as const, text: 'x'.repeat(16_384) } }));
    const answer = requestAcpPermission(request, broker);
    const message = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
    expect(message.input.previewIncomplete).toBe(true);
    expect(message.input.previewTruncated).toBe(true);
    expect(message.input.content.reduce((n: number, item: { text: string }) => n + item.text.length, message.input.title.length)).toBeLessThanOrEqual(65_536);
    broker.handleResponse(message.requestId, 'allow');
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-no' } });
  });
  it('marks clipped lists, paths, unsupported content and missing descriptions incomplete', async () => {
    for (const change of [
      { locations: Array.from({ length: 41 }, () => ({ path: '/file' })) },
      { locations: [{ path: 'p'.repeat(1025) }] },
      { content: Array.from({ length: 21 }, () => ({ type: 'content', content: { type: 'text', text: 'a' } })) },
      { content: [{ type: 'content', content: { type: 'image', data: 'a', mimeType: 'image/png' } }] },
      { title: '' },
      { title: 'a'.repeat(20_001) },
    ]) {
      const emit = vi.fn();
      const broker = new IpcPermissionBroker(emit);
      const request = ask();
      Object.assign(request.toolCall, change);
      const answer = requestAcpPermission(request, broker);
      const message = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0];
      expect(message.input.previewIncomplete).toBe(true);
      expect(message.input.title.length).toBeLessThanOrEqual(16_384);
      broker.handleResponse(message.requestId, 'allow');
      expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-no' } });
    }
  });
  it('cancels every queued question and ignores a late click', async () => {
    const emit = vi.fn();
    const broker = new IpcPermissionBroker(emit);
    const a = requestAcpPermission(ask(), broker);
    const b = requestAcpPermission(ask(), broker);
    const id = emit.mock.calls.find(([m]) => m.type === 'permission_request')![0].requestId;
    broker.denyAll('cancelled', 'turn_cancelled');
    broker.handleResponse(id, 'allow');
    expect(await Promise.all([a, b])).toEqual([{ outcome: { outcome: 'cancelled' } }, { outcome: { outcome: 'cancelled' } }]);
  });
  it('denies on disconnect and timeout, and never offers retry approval', async () => {
    vi.useFakeTimers();
    try {
      const broker = new IpcPermissionBroker(vi.fn(), 10);
      const first = requestAcpPermission(ask(), broker);
      await vi.advanceTimersByTimeAsync(10);
      expect(await first).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-no' } });
      expect(broker.approvalState().expired?.canApproveOnce).toBe(false);
      expect(await requestAcpPermission(ask(), broker)).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-no' } });
      broker.noteHumanPresent();
      const second = requestAcpPermission(ask(), broker);
      broker.denyAll('disconnected', 'disconnect');
      expect(await second).toEqual({ outcome: { outcome: 'selected', optionId: 'opaque-no' } });
    } finally { vi.useRealTimers(); }
  });
});
