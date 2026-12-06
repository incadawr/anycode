import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/main.js';
import { createProjectPolicy } from '../src/project-policy.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'anycode-server-')); dirs.push(dir);
  const file = join(dir, 'config.json');
  await mkdir(join(dir, 'project'));
  const raw = { dataDir: 'data', settingsPath: 'data/settings.json', dbPath: 'data/db.sqlite', communication: { port: 4321, discoveryFile: 'data/discovery.json' }, projects: [{ path: 'project', trusted: true, agentsMayOpen: true }], logFile: 'data/server.log' };
  await writeFile(file, JSON.stringify(raw));
  return { dir, file, raw };
}
describe('server', () => {
  it('validates policy and resolves paths relative to config', async () => {
    const { dir, file, raw } = await fixture();
    const config = await loadConfig(file);
    expect(config.projects[0]?.path).toBe(join(dir, 'project'));
    expect(config.approvals.externalByDefault).toBe(true);
    await writeFile(file, JSON.stringify({ ...raw, approvals: { externalByDefault: false } }));
    await expect(loadConfig(file)).rejects.toThrow();
    await writeFile(file, JSON.stringify({ ...raw, communication: { ...raw.communication, port: 0 } }));
    await expect(loadConfig(file)).rejects.toThrow();
  });
  it('denies untrusted and unknown projects and rejects duplicates', async () => {
    const { dir } = await fixture(); const project = join(dir, 'project');
    const policy = await createProjectPolicy([{ path: project, trusted: false, agentsMayOpen: true }]);
    expect(policy.isTrusted(project)).toBe(false); expect(policy.agentsMayOpen(project)).toBe(false);
    expect(policy.allowedWorkspaces).toEqual([]);
    await expect(createProjectPolicy([{ path: project, trusted: true, agentsMayOpen: true }, { path: project, trusted: false, agentsMayOpen: false }])).rejects.toThrow('Duplicate project');
  });
  it('starts once with policy and shuts down once', async () => {
    const { file } = await fixture(); const config = await loadConfig(file); const events: string[] = [];
    const shutdown = vi.fn(async () => { events.push('shutdown'); });
    const fork = vi.fn();
    const server = await startServer(config, { version: 'test', hostEntry: '/host.js', fork, createRuntime: deps => {
      events.push('factory'); expect(deps.serverConfig).toEqual(config); expect(deps.projectPolicy.agentsMayOpen(config.projects[0]!.path)).toBe(true); expect(deps.projectPolicy.isTrusted('/missing')).toBe(false); expect(deps.vault.tier()).toBe('unavailable'); deps.fork('/host', ['--session', 'abc', '--server-instance', 'runtime-id'], { cwd: '/', env: {} }); expect(deps.closeLastRootAllowed).toBe(true);
      return { manager: null, communication: null, start: async () => { events.push('start'); }, shutdown };
    } });
    await Promise.all([server.shutdown(), server.shutdown()]);
    expect(events).toEqual(['factory', 'start', 'shutdown']);
    expect(fork).toHaveBeenCalledWith('/host', ['--session', 'abc', '--server-instance', config.instanceId], { cwd: '/', env: {} });
    expect((await stat(config.logFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(config.logFile, 'utf8')).toBe('');
  });
  it('cleans up a runtime whose startup fails', async () => {
    const { file } = await fixture(); const shutdown = vi.fn(async () => {});
    await expect(startServer(await loadConfig(file), { version: 'test', hostEntry: '/host', fork: vi.fn(), createRuntime: () => ({ manager: null, communication: null, start: async () => { throw new Error('startup failed'); }, shutdown }) })).rejects.toThrow('startup failed');
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
