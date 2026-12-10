/** Coalesce concurrent preparation requests for the same connection. */
export function singleFlightPinnedEnv(build: (id: string) => Promise<void>): (id: string) => Promise<void> {
  const inFlight = new Map<string, Promise<void>>();
  return (id) => {
    const existing = inFlight.get(id);
    if (existing) return existing;
    const pending = build(id).finally(() => {
      if (inFlight.get(id) === pending) inFlight.delete(id);
    });
    inFlight.set(id, pending);
    return pending;
  };
}

/** Wait for the global env only when stale, and prime a missing live pin. */
export function waitForPinnedHostEnv(deps: {
  globalStale: () => boolean;
  waitForGlobal: () => Promise<void>;
  connectionExists: (id: string) => boolean;
  envAvailable: (id: string) => boolean;
  ensurePinnedEnv: (id: string) => Promise<void>;
}, connectionId?: string): Promise<void> | undefined {
  if (!deps.globalStale() && !(connectionId !== undefined && deps.connectionExists(connectionId) && !deps.envAvailable(connectionId))) return undefined;
  return (async () => {
    while (deps.globalStale()) await deps.waitForGlobal();
    if (connectionId !== undefined && deps.connectionExists(connectionId) && !deps.envAvailable(connectionId)) {
      await deps.ensurePinnedEnv(connectionId);
    }
  })();
}
