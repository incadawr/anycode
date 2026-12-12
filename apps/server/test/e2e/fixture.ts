import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFakeModel } from '../stand/fake-model.mjs';

export const serverFile = resolve('apps/server/dist/server.js');
export const missingDist = !existsSync(serverFile);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function until<T>(label: string, fn: () => Promise<T | undefined | false>, timeout = 30000): Promise<T> {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try { const result = await fn(); if (result) return result; } catch (error) { if (error instanceof Error && error.message.startsWith('server exited:')) throw error; last = error; }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${String(last)}` : ''}`);
}
function git(cwd: string, ...args: string[]) { execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }); }
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
export class Fixture {
  root = ''; worktrees: string[] = []; discovery = ''; config = ''; log = '';
  model!: ReturnType<typeof createFakeModel>; modelUrl = ''; server?: ChildProcess; client?: Client;
  private sessionIds = new Set<string>(); private output = '';
  async setup() {
    this.root = await realpath(await mkdtemp(join(tmpdir(), 'anycode-server-e2e-')));
    const repo = join(this.root, 'repo'); await mkdir(repo);
    git(repo, 'init'); git(repo, 'config', 'user.email', 'e2e@example.invalid'); git(repo, 'config', 'user.name', 'E2E');
    await writeFile(join(repo, 'seed'), 'seed\n'); git(repo, 'add', 'seed'); git(repo, 'commit', '-m', 'seed');
    for (const name of ['a', 'b']) { const dir = join(this.root, name); git(repo, 'worktree', 'add', '-b', `e2e-${name}`, dir); this.worktrees.push(await realpath(dir)); }
    this.model = createFakeModel();
    await new Promise<void>((resolve, reject) => this.model.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    this.modelUrl = `http://127.0.0.1:${(this.model.server.address() as {port: number}).port}`;
    const dataDir = join(this.root, 'data'); await mkdir(dataDir);
    const settingsPath = join(this.root, 'settings.json');
    await writeFile(settingsPath, JSON.stringify({ version: 2, provider: { activeConnectionId: 'conn-e2e', connections: [{ id: 'conn-e2e', providerId: 'custom', model: 'fake', baseUrl: `${this.modelUrl}/v1`, transport: 'openai-chat-completions', authOptional: true }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: 'system' }, security: { allowWeakSecretStorage: false } }));
    await writeFile(join(dataDir, 'session-peer-policy.json'), JSON.stringify({ version: 1, off: [], grants: [this.worktrees] }));
    this.discovery = join(dataDir, 'communication.json'); this.log = join(dataDir, 'server.log'); this.config = join(this.root, 'server.json');
    await writeFile(this.config, JSON.stringify({ dataDir, settingsPath, dbPath: join(dataDir, 'sessions.db'), communication: { port: await freePort(), discoveryFile: this.discovery }, projects: this.worktrees.map(path => ({ path, trusted: true, agentsMayOpen: true })), approvals: { externalByDefault: true }, logFile: this.log }));
    await this.start();
  }
  async start() {
    // Remove stale discovery after SIGKILL; never connect with an old token.
    await rm(this.discovery, { force: true });
    const env = { ...process.env, HOME: this.root, ANYCODE_NATIVE_SESSIONS_ENABLED: '1' }; delete env.DISPLAY;
    // Exercise the command documented for a checkout root.
    this.server = spawn(process.execPath, ['apps/server/dist/server.js', '--config', this.config], { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.server.stdout!.on('data', chunk => { this.output += chunk; }); this.server.stderr!.on('data', chunk => { this.output += chunk; });
    const discovery = await until('server discovery', async () => {
      if (this.server?.exitCode !== null) throw new Error(`server exited: ${this.output}`);
      try { return JSON.parse(await readFile(this.discovery, 'utf8')); } catch { return undefined; }
    });
    this.client = new Client({ name: 'server-e2e', version: '1' });
    await this.client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
  }
  async stop(signal: NodeJS.Signals = 'SIGTERM') {
    const child = this.server; if (!child) return;
    await this.client?.close().catch(() => {}); this.client = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill(signal);
      await Promise.race([exited, delay(10000).then(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); })]);
    }
    this.server = undefined;
  }
  async call(name: string, args: Record<string, unknown> = {}) {
    const response = await this.client!.callTool({ name, arguments: args }, undefined, { timeout: 140000 });
    if (response.isError) throw new Error(`${name}: ${JSON.stringify(response.content)}`);
    const text = (response.content as Array<{ type: string; text?: string }>).find(x => x.type === 'text')?.text;
    if (!text) throw new Error(`${name}: missing text response`);
    return JSON.parse(text);
  }
  async create(index = 0) { const result = await this.call('create_session', { workspace: this.worktrees[index], engine: 'core' }); this.sessionIds.add(result.sessionId); return result.sessionId as string; }
  async send(sessionId: string, payload: string, key: string) { return this.call('send_message', { sessionId, payload, mode: 'next_turn', idempotencyKey: key }); }
  async wait(sessionId: string, messageId: string, timeoutMs = 30000) { return this.call('wait_for_result', { sessionId, messageId, timeoutMs }); }
  async script(steps: unknown[]) { const response = await fetch(`${this.modelUrl}/__script`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ steps }) }); if (!response.ok) throw new Error(`script: ${response.status}`); }
  async requests(): Promise<any[]> { return (await fetch(`${this.modelUrl}/__requests`)).json() as Promise<any[]>; }
  async approval(sessionId: string, tool: string) { return until(`${tool} approval`, async () => (await this.call('list_pending_approvals', { sessionId })).approvals.find((a: any) => a.tool === tool)); }
  async answer(sessionId: string, approval: any, decision: 'allow' | 'deny') { return this.call('answer_approval', { sessionId, approvalId: approval.approvalId, decision }); }
  hosts(sessionId: string): number[] {
    const lines = execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).split('\n');
    return lines.flatMap(line => { const match = line.trim().match(/^(\d+)\s+(.*)$/); if (!match) return []; const args = match[2]!; return args.includes(resolve('apps/server/dist/host.js')) && (args.includes(`--session ${sessionId}`) || args.includes(`--resume ${sessionId}`)) ? [Number(match[1])] : []; });
  }
  async host(sessionId: string) { return until('one host', async () => { const pids = this.hosts(sessionId); return pids.length === 1 ? pids[0] : undefined; }); }
  async dispose() {
    await this.stop().catch(() => {});
    for (const id of this.sessionIds) for (const pid of this.hosts(id)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (this.model) await this.model.close();
    if (this.root) await rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
