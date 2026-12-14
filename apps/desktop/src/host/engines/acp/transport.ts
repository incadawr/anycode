import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream, type Client, type InitializeResponse, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from '@agentclientprotocol/sdk';

type Hooks = {
  update(update: SessionNotification): Promise<void>;
  permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  process?(pid: number, exited: boolean): void;
};

/** A single-use ACP v1 process; callers own the session and permission policy. */
export class AcpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: ClientSideConnection;
  private readonly exited: Promise<void>;
  private readonly writeFailed: Promise<void>;
  private capabilities?: InitializeResponse['agentCapabilities'];
  private closePromise?: Promise<void>;
  private sessionId?: string;
  private onPromptWritten?: () => void;
  private readonly permissions = new Set<(value: RequestPermissionResponse) => void>();

  constructor(executable: string, cwd: string, env: NodeJS.ProcessEnv, hooks: Hooks, private readonly timeoutMs = 20_000, private readonly promptTimeoutMs?: number) {
    if (!isAbsolute(executable) || !isAbsolute(cwd)) throw new Error('ACP executable and cwd must be absolute');
    this.child = spawn(executable, ['acp'], { cwd, env, shell: false, detached: process.platform !== 'win32' });
    if (this.child.pid) {
      const pid = this.child.pid;
      try { hooks.process?.(pid, false); } catch {
        try { if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL'); else this.child.kill(); } catch { /* already exited */ }
      }
      this.child.once('close', () => { try { hooks.process?.(pid, true); } catch { /* host is shutting down */ } });
    }
    this.child.stderr.resume();
    let failWrite!: () => void;
    this.writeFailed = new Promise(resolve => { failWrite = resolve; });
    this.child.stdin.on('error', failWrite);
    this.exited = new Promise(resolve => {
      this.child.once('error', () => resolve());
      this.child.once('close', () => resolve());
    });
    const client: Client = {
      sessionUpdate: async update => { if (update.sessionId === this.sessionId) await hooks.update(update); },
      requestPermission: async request => {
        if (!this.sessionId || request.sessionId !== this.sessionId) return {outcome:{outcome:'cancelled'}};
        return new Promise(resolve => {
          let settled = false;
          const finish = (response: RequestPermissionResponse) => {
            if (settled) return;
            settled = true; this.permissions.delete(finish); resolve(response);
          };
          this.permissions.add(finish);
          Promise.resolve().then(() => hooks.permission(request)).then(response => {
            const outcome = response.outcome;
            const matching = outcome.outcome === 'selected' ? request.options.filter((o: {optionId: string}) => o.optionId === outcome.optionId) : [];
            const option = matching[0] as {kind: string} | undefined;
            const selected = matching.length === 1 && option && (option.kind === 'allow_once' || option.kind === 'reject_once') && request.options.filter((o: {kind: string}) => o.kind === option.kind).length === 1;
            finish(selected ? response : {outcome:{outcome:'cancelled'}});
          }, () => finish({outcome:{outcome:'cancelled'}}));
        });
      },
      // OpenCode sends $/cancel_request on cancellation. It is advisory here:
      // cancel() already resolves every pending permission as cancelled.
      extNotification: async () => {},
    };
    const stream = ndJsonStream(
      Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    );
    const writer = stream.writable.getWriter();
    this.connection = new ClientSideConnection(() => client, {
      readable: stream.readable,
      writable: new WritableStream({ write: async message => {
        try { await writer.write(message); } catch { failWrite(); throw new Error('ACP write failed'); }
        if ('method' in message && message.method === 'session/prompt') {
          try { this.onPromptWritten?.(); } catch { failWrite(); throw new Error('ACP dispatch tracking failed'); }
        }
      } }),
    });
  }

  private async request<T>(operation: Promise<T>, timeoutMs: number | null = this.timeoutMs): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        this.exited.then(() => { throw new Error('ACP process exited'); }),
        this.connection.closed.then(() => { throw new Error('ACP connection closed'); }),
        this.writeFailed.then(() => { throw new Error('ACP write failed'); }),
        ...(timeoutMs === null ? [] : [new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('ACP request timed out')), timeoutMs); })]),
      ]);
    } catch (error) {
      await this.close();
      throw error;
    } finally { if (timer) clearTimeout(timer); }
  }

  async initialize(): Promise<InitializeResponse> {
    const result = await this.request(this.connection.initialize({ protocolVersion: 1, clientCapabilities: {} }));
    if (result.protocolVersion !== 1) { await this.close(); throw new Error('Unsupported ACP protocol version'); }
    this.capabilities = result.agentCapabilities;
    return result;
  }

  async newSession(cwd: string) {
    if (!isAbsolute(cwd)) throw new Error('ACP cwd must be absolute');
    const result = await this.request(this.connection.newSession({ cwd, mcpServers: [] }));
    if (!result.sessionId) { await this.close(); throw new Error('Invalid ACP session ID'); }
    this.sessionId = result.sessionId;
    return result;
  }

  loadSession(cwd: string, sessionId: string) {
    if (!isAbsolute(cwd) || !sessionId) throw new Error('Invalid ACP session');
    if (!this.capabilities?.loadSession) throw new Error('ACP loadSession not supported');
    this.sessionId = sessionId;
    return this.request(this.connection.loadSession({ cwd, sessionId, mcpServers: [] }));
  }

  resumeSession(cwd: string, sessionId: string) {
    if (!isAbsolute(cwd) || !sessionId) throw new Error('Invalid ACP session');
    if (!this.capabilities?.sessionCapabilities?.resume) throw new Error('ACP resume not supported');
    this.sessionId = sessionId;
    return this.request(this.connection.unstable_resumeSession({ cwd, sessionId, mcpServers: [] }));
  }

  prompt(sessionId: string, text: string, onWritten?: () => void) {
    if (!sessionId || sessionId !== this.sessionId) throw new Error('Invalid ACP session');
    this.onPromptWritten = onWritten;
    return this.request(this.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] }), this.promptTimeoutMs ?? null).finally(() => { this.onPromptWritten = undefined; });
  }

  cancel(sessionId: string) {
    if (!sessionId || sessionId !== this.sessionId) throw new Error('Invalid ACP session');
    const sent = this.connection.cancel({ sessionId });
    for (const finish of this.permissions) finish({outcome:{outcome:'cancelled'}});
    return sent;
  }

  close(): Promise<void> {
    return this.closePromise ??= this.stop();
  }

  private async stop(): Promise<void> {
    for (const finish of this.permissions) finish({outcome:{outcome:'cancelled'}});
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (this.child.pid && process.platform !== 'win32') process.kill(-this.child.pid, signal);
        else if (this.child.pid && process.platform === 'win32') {
          const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
          if (systemRoot && isAbsolute(systemRoot)) {
            const killer = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(this.child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { try { this.child.kill(); } catch { /* already exited */ } });
            killer.unref();
          } else this.child.kill();
        } else this.child.kill(signal);
      } catch { /* already exited */ }
    };
    this.child.stdin.end();
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1_000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.exited, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('ACP process did not exit')), 3_000); })]);
    } finally {
      // The leader may exit before descendants that ignored SIGTERM.
      if (process.platform !== 'win32' && this.child.pid) kill('SIGKILL');
      clearTimeout(timer); if (deadline) clearTimeout(deadline);
    }
  }
}
