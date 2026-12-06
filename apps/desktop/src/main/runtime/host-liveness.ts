import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface HostLiveness {
  listLiveHosts(instanceId: string): Promise<Array<{ pid: number; sessionId: string }>>;
  terminate(pid: number, expectedSessionId: string): Promise<void>;
}

/** Stable across server restarts, so a new server can find the old hosts. */
export function serverInstanceId(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "server-instance-id");
  try { writeFileSync(file, randomUUID(), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const value = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new Error("Invalid server instance id");
  }
  return value;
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
