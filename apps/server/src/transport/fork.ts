import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants } from "node:os";

export interface HostProcess {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  postMessage(message: unknown): void;
  on(event: "message", cb: (message: unknown) => void): this;
  on(event: "spawn", cb: () => void): this;
  once(event: "exit", cb: (code: number) => void): this;
  kill(): boolean;
}

export function forkHost(entry: string, args: string[], opts: {
  cwd: string; env: NodeJS.ProcessEnv; stdio?: "pipe" | "inherit" | ["ignore", "pipe", "pipe"]; serverInstanceId?: string;
}): HostProcess {
  if (opts.serverInstanceId !== undefined && !/^[A-Za-z0-9._:-]+$/.test(opts.serverInstanceId)) throw new Error("Invalid server instance ID");
  if (opts.serverInstanceId !== undefined && args.some(arg => arg === "--server-instance" || arg.startsWith("--server-instance="))) throw new Error("Duplicate server instance ID");
  const hostArgs = opts.serverInstanceId === undefined ? args : [...args, "--server-instance", opts.serverInstanceId];
  const child = fork(entry, hostArgs, {
    cwd: opts.cwd, env: opts.env,
    stdio: opts.stdio === "inherit" ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "pipe", "pipe", "ipc"],
  });
  const events = new EventEmitter();
  let exited = false;
  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    events.emit("exit", code);
  };
  child.on("spawn", () => events.emit("spawn"));
  child.on("message", (message) => events.emit("message", message));
  // Node reports an asynchronous spawn failure as error, without an exit event.
  child.on("error", () => { if (!child.pid) exit(1); });
  child.on("exit", (code, signal) => exit(code ?? (128 + (signal ? constants.signals[signal] ?? 0 : 0))));
  const host: HostProcess = {
    get pid() { return child.pid; },
    get stdout() { return child.stdout; },
    get stderr() { return child.stderr; },
    postMessage(message) {
      if (child.connected) child.send(message as Parameters<typeof child.send>[0], () => { /* disconnect races are handled by exit */ });
    },
    on(event: "message" | "spawn", cb: (...args: any[]) => void) { events.on(event, cb); return this; },
    once(event: "exit", cb: (code: number) => void) { events.once(event, cb); return this; },
    kill() { return child.kill(); },
  };
  return host;
}
