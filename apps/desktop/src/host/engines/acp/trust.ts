import type { WorkspaceTrustResult, WorkspaceTrustRecord } from '@anycode/core/workspace-trust';

/** A declaration-free folder still needs an explicit, matching trust record. */
export function isAcpWorkspaceTrusted(trust: WorkspaceTrustResult, record: WorkspaceTrustRecord | undefined): boolean {
  return trust.state === 'trusted' || (trust.state === 'none' && record?.decision === 'trusted' && record.hash === trust.hash);
}
