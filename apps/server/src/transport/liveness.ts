import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const idPattern = /^[A-Za-z0-9._:-]+$/;
type Snapshot = { pid: number; sessionId: string; instanceId: string; command: string; start?: string };
export interface HostLiveness {
  listLiveHosts(instanceId: string): Promise<Array<{ pid: number; sessionId: string }>>;
  terminate(pid: number, expectedSessionId: string): Promise<void>;
}

// Only unambiguous markers are accepted. IDs containing whitespace cannot be
// reconstructed reliably from macOS ps output and are never emitted by forkHost.
function identity(args: string[]): { sessionId: string; instanceId: string } | undefined {
  const instances: string[] = [], sessions: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--server-instance" || arg === "--session" || arg === "--resume") {
      const value = args[++i];
      if (!value) return;
      (arg === "--server-instance" ? instances : sessions).push(value);
    } else if (arg.startsWith("--server-instance=")) instances.push(arg.slice(18));
    else if (arg.startsWith("--session=")) sessions.push(arg.slice(10));
    else if (arg.startsWith("--resume=")) sessions.push(arg.slice(9));
  }
  if (instances.length !== 1 || sessions.length !== 1 || !idPattern.test(instances[0]!) || !idPattern.test(sessions[0]!)) return;
  return { instanceId: instances[0]!, sessionId: sessions[0]! };
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH"; }
async function linuxSnapshot(pid: number, strict = false): Promise<Snapshot | undefined> {
  try {
    const [cmd, stat] = await Promise.all([readFile(`/proc/${pid}/cmdline`), readFile(`/proc/${pid}/stat`, "utf8")]);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || !cmd.length) return;
    const command = cmd.toString();
    const id = identity(command.split("\0").filter(Boolean));
    if (!id && strict) throw new Error(`Host identity changed for pid ${pid}`);
    return id ? { pid, ...id, command, start: fields[19] } : undefined;
  } catch (error) { if (missing(error)) return; throw error; }
}
async function macSnapshots(strictPid?: number): Promise<Snapshot[]> {
  const { stdout } = await exec("ps", ["-ww", "-axo", "pid=,lstart=,command="], { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", LANG: "C" } });
  const result: Snapshot[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const start = match[2]!;
    const command = match[3]!;
    const id = identity(command.split(/\s+/));
    if (!id && Number(match[1]) === strictPid) throw new Error(`Host identity changed for pid ${strictPid}`);
    if (id) result.push({ pid: Number(match[1]), ...id, command, start });
  }
  return result;
}
async function snapshots(): Promise<Snapshot[]> {
  if (process.platform === "darwin") return macSnapshots();
  if (process.platform !== "linux") throw new Error(`Unsupported host liveness platform: ${process.platform}`);
  return scanLinuxProcesses(await readdir("/proc"), process.getuid!(), async pid => (await stat(`/proc/${pid}`)).uid, linuxSnapshot);
}
export async function scanLinuxProcesses<T>(names: string[], uid: number, owner: (pid: number) => Promise<number>, snapshot: (pid: number) => Promise<T | undefined>): Promise<T[]> {
  const pids = names.filter(name => /^\d+$/.test(name));
  const result: T[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(16, pids.length) }, async () => {
    while (next < pids.length) {
      const pid = Number(pids[next++]!);
      try {
        if (await owner(pid) !== uid) continue;
        const item = await snapshot(pid);
        if (item) result.push(item);
      } catch (error) {
        if (missing(error) || ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
    }
  }));
  return result;
}
async function current(pid: number): Promise<Snapshot | undefined> {
  return process.platform === "linux" ? linuxSnapshot(pid, true) : (await macSnapshots(pid)).find(item => item.pid === pid);
}
function same(a: Snapshot, b: Snapshot): boolean {
  return a.pid === b.pid && a.command === b.command && a.start === b.start && a.sessionId === b.sessionId && a.instanceId === b.instanceId;
}
export function createHostLiveness(options: { graceMs?: number; pollMs?: number } = {}): HostLiveness {
  const seen = new Map<number, Snapshot>();
  const graceMs = options.graceMs ?? 10_000, pollMs = options.pollMs ?? 100;
  return {
    async listLiveHosts(instanceId) {
      if (!idPattern.test(instanceId)) throw new Error("Invalid server instance ID");
      const hosts = (await snapshots()).filter(item => item.instanceId === instanceId && item.pid !== process.pid);
      for (const host of hosts) seen.set(host.pid, host);
      return hosts.map(({ pid, sessionId }) => ({ pid, sessionId }));
    },
    async terminate(pid, expectedSessionId) {
      const expected = seen.get(pid);
      if (!expected || expected.sessionId !== expectedSessionId || pid === process.pid) throw new Error("Host identity was not observed");
      const verified = async () => {
        const found = await current(pid);
        if (!found) return false;
        if (!same(expected, found)) throw new Error(`Host identity changed for pid ${pid}`);
        return true;
      };
      const signal = async (sig: NodeJS.Signals) => {
        if (!await verified()) return false;
        try { process.kill(pid, sig); } catch (error) { if (missing(error)) return false; throw error; }
        return true;
      };
      if (!await signal("SIGTERM")) return;
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline) {
        if (!await verified()) return;
        await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
      }
      if (!await signal("SIGKILL")) return;
      const killDeadline = Date.now() + 10_000;
      while (Date.now() < killDeadline) {
        if (!await verified()) return;
        await new Promise(resolve => setTimeout(resolve, pollMs));
      }
      throw new Error(`Host ${pid} did not exit after SIGKILL`);
    },
  };
}
