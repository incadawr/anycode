import type { ResumePinResult } from "../session-pin.js";

/** Reserve synchronously before priming, and release on every failure. */
export async function resolveResumePin(meta: { connectionId?: string }, deps: {
  exists(id: string): boolean;
  reserve(id: string): void;
  release(id: string): void;
  ensurePinnedEnv(id: string): Promise<void>;
}): Promise<ResumePinResult> {
  const id = meta.connectionId;
  if (id === undefined) return { ok: true, release: () => {} };
  if (!deps.exists(id)) return { ok: false, connectionId: id };
  deps.reserve(id);
  try { await deps.ensurePinnedEnv(id); }
  catch (error) { deps.release(id); throw error; }
  if (!deps.exists(id)) {
    deps.release(id);
    return { ok: false, connectionId: id };
  }
  return { ok: true, connectionId: id, release: () => deps.release(id) };
}
