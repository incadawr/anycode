export interface HostLiveness {
  listLiveHosts(instanceId: string): Promise<Array<{ pid: number; sessionId: string }>>;
  terminate(pid: number, expectedSessionId: string): Promise<void>;
}

/** Fence all previous hosts before creating any new generation. */
export async function fencePreviousHosts(liveness: HostLiveness, instanceId: string, options: {
  graceMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = now() + (options.graceMs ?? 10_000);
  let live = await liveness.listLiveHosts(instanceId);
  while (live.length && now() < deadline) {
    await sleep(Math.min(options.pollMs ?? 100, Math.max(0, deadline - now())));
    live = await liveness.listLiveHosts(instanceId);
  }
  for (const host of live) await liveness.terminate(host.pid, host.sessionId);
  if ((await liveness.listLiveHosts(instanceId)).length) throw new Error("Previous host processes are still alive");
}
