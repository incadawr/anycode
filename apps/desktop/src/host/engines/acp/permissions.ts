import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { IpcPermissionBroker } from '../../permission-broker.js';

const cancelled = (): RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } });
const limit = (value: unknown, length: number) => typeof value === 'string' ? value.slice(0, length) : '';

/** ACP option identifiers are opaque, and must be unambiguous across the entire request. */
export async function requestAcpPermission(request: RequestPermissionRequest, broker: IpcPermissionBroker): Promise<RequestPermissionResponse> {
  const unique = (kind: 'allow_once' | 'reject_once') => {
    const matching = request.options.filter(option => option.kind === kind);
    const option = matching.length === 1 ? matching[0] : undefined;
    return option && request.options.filter(other => other.optionId === option.optionId).length === 1 ? option.optionId : undefined;
  };
  const allow = unique('allow_once');
  const reject = unique('reject_once');
  const denied = (): RequestPermissionResponse => reject === undefined ? cancelled() : { outcome: { outcome: 'selected', optionId: reject } };
  if (allow === undefined || reject === undefined || !request.toolCall.toolCallId) return denied();
  const call = request.toolCall;
  // Keep the full decision-relevant description or prevent approval. The broker's
  // 20,000-character wire clipping applies only to top-level string fields.
  let incomplete = false;
  let truncated = false;
  // Bound the aggregate visible payload as well as each field, in UTF-16 code units.
  let remaining = 65_536;
  const preview = (value: unknown, length: number, offset = 0): string => {
    if (typeof value !== 'string') return '';
    const available = Math.min(length, remaining);
    const result = value.slice(offset, offset + available);
    remaining -= result.length;
    if (value.length > available || offset > 0) { incomplete = true; truncated = true; }
    return result;
  };
  const locations = call.locations ?? [];
  const contents = call.content ?? [];
  if (locations.length > 40 || contents.length > 20) { incomplete = true; truncated = true; }
  const title = preview(call.title, 16_384);
  const kind = preview(call.kind, 128);
  const paths = locations.slice(0, 40).map(location => preview(location.path, 1024));
  const content = contents.slice(0, 20).map(item => {
    if (item.type === 'diff') {
      const oldText = item.oldText ?? '';
      const newText = item.newText;
      if (oldText.length <= 16_384 && newText.length <= 16_384) {
        return { type: 'diff', path: preview(item.path, 1024), oldText: preview(oldText, 16_384), newText: preview(newText, 16_384) };
      }
      let prefix = 0;
      while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++;
      let suffix = 0;
      while (suffix < oldText.length - prefix && suffix < newText.length - prefix && oldText[oldText.length - suffix - 1] === newText[newText.length - suffix - 1]) suffix++;
      const changeLength = Math.max(oldText.length - prefix - suffix, newText.length - prefix - suffix);
      const context = Math.max(0, Math.min(512, Math.floor((16_384 - changeLength) / 2)));
      const start = Math.max(0, prefix - context);
      const oldEnd = Math.min(oldText.length, oldText.length - suffix + context);
      const newEnd = Math.min(newText.length, newText.length - suffix + context);
      // Omitted prefix/suffix is identical on both sides. A clipped change is
      // different: never let the user approve that incomplete description.
      if (start > 0 || oldEnd < oldText.length || newEnd < newText.length) truncated = true;
      if (oldEnd - start > 16_384 || newEnd - start > 16_384) { incomplete = true; truncated = true; }
      return { type: 'diff', path: preview(item.path, 1024), oldText: preview(oldText.slice(start, oldEnd), 16_384), newText: preview(newText.slice(start, newEnd), 16_384) };
    }
    if (item.type === 'content' && item.content.type === 'text') return { type: 'text', text: preview(item.content.text, 16_384) };
    incomplete = true;
    return { type: item.type };
  });
  // An empty or unsupported description is not a basis for a decision.
  if (!title.trim() && !paths.some(path => path.trim()) && !content.some(item => ('text' in item && item.text?.trim()) || ('path' in item && item.path?.trim()) || ('oldText' in item && (item.oldText || item.newText)))) incomplete = true;
  const input = { profile: 'OpenCode (ACP)', title, kind, paths, content, previewTruncated: truncated, previewIncomplete: incomplete };
  const { decision, origin } = await broker.requestPermissionOnce({
    toolName: 'ACP', toolCallId: limit(call.toolCallId, 512), input, mode: 'build',
    metadata: { name: 'ACP', description: 'OpenCode requests permission', readOnly: false, destructive: false, concurrentSafe: false, riskLevel: 'high', sideEffectScope: 'process', needsApproval: true, mandatoryApproval: true, timeoutMs: 120000 },
  });
  if (origin === 'turn_cancelled') return cancelled();
  if (!incomplete && decision.behavior === 'allow' && (origin === 'ui' || origin === 'external')) return { outcome: { outcome: 'selected', optionId: allow } };
  return denied();
}
