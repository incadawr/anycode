import { expect, it } from 'vitest';
import type { WorkspaceTrustResult } from '@anycode/core/workspace-trust';
import { isAcpWorkspaceTrusted } from './trust.js';
it('requires explicit matching trust on the host even when there are no declarations', () => {
  const trust: WorkspaceTrustResult = { state: 'none', hash: 'hash', items: [], projectTrusted: true, folder: '/folder' };
  expect(isAcpWorkspaceTrusted(trust, undefined)).toBe(false);
  expect(isAcpWorkspaceTrusted(trust, { decision: 'denied', hash: 'hash', decidedAt: '' })).toBe(false);
  expect(isAcpWorkspaceTrusted(trust, { decision: 'trusted', hash: 'other', decidedAt: '' })).toBe(false);
  expect(isAcpWorkspaceTrusted(trust, { decision: 'trusted', hash: 'hash', decidedAt: '' })).toBe(true);
  expect(isAcpWorkspaceTrusted({ ...trust, state: 'changed' }, { decision: 'trusted', hash: 'hash', decidedAt: '' })).toBe(false);
  expect(isAcpWorkspaceTrusted({ ...trust, state: 'trusted' }, undefined)).toBe(true);
});
