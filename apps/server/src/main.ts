import { mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionRuntime } from '../../desktop/src/main/runtime/create-session-runtime.js';
import { createHostLiveness } from './transport/liveness.js';
import { Vault } from '../../desktop/src/main/vault.js';
import { forkHost } from './transport/fork.js';
import { createProjectPolicy } from './project-policy.js';
import { loadConfig, type ServerConfig } from './config.js';
import { plaintextStorage, type RuntimeFactory, type SessionRuntime, type SessionRuntimeDeps } from './runtime.js';
import { acquireInstanceLock } from './instance-lock.js';

export interface ServerAdapters { createRuntime: RuntimeFactory; fork: SessionRuntimeDeps['fork']; hostEntry: string; version: string }

/** The runtime owns settings, env scrubbing, vault, migration, stores and HTTP startup, in that order. */
export async function startServer(config: ServerConfig, adapters: ServerAdapters): Promise<{ runtime: SessionRuntime; shutdown: () => Promise<void> }> {
  const releaseLock = await acquireInstanceLock(config.instanceId);
  try {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
  const logFile = await open(config.logFile, 'a', 0o600);
  await logFile.chmod(0o600);
  const log = (line: string) => { void logFile.write(`${new Date().toISOString()} ${line}\n`).catch(() => {}); };
  let runtime: SessionRuntime | undefined;
  try {
    const projectPolicy = await createProjectPolicy(config.projects);
    const vault = new Vault({ safeStorage: plaintextStorage, secretsPath: join(dirname(config.settingsPath), 'secrets.json') });
    const fork: SessionRuntimeDeps['fork'] = (entry, args, opts) => {
      const normalized: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--server-instance') { i++; continue; }
        if (args[i]!.startsWith('--server-instance=')) continue;
        normalized.push(args[i]!);
      }
      return adapters.fork(entry, [...normalized, '--server-instance', config.instanceId], opts);
    };
    runtime = adapters.createRuntime({ dataDir: config.dataDir, settingsPath: config.settingsPath, dbPath: config.dbPath,
      hostEntry: adapters.hostEntry, fork, vault, projectPolicy, safeStorage: plaintextStorage, getWindow: () => null,
      appVersion: adapters.version, isPackaged: false, closeLastRootAllowed: true, log, serverConfig: config });
    await runtime.start();
  } catch (error) {
    try { await runtime?.shutdown(); } finally { await logFile.close(); }
    throw error;
  }
  const active = runtime;
  let stopping: Promise<void> | undefined;
  return { runtime: active, shutdown: () => stopping ??= (async () => { try { await active.shutdown(); } finally { try { await logFile.close(); } finally { releaseLock(); } } })() };
  } catch (error) { releaseLock(); throw error; }
}

export async function runCli(args: string[], adapters: ServerAdapters): Promise<void> {
  if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new Error('Usage: anycode-server --config <path>');
  const server = await startServer(await loadConfig(args[1]), adapters);
  const stop = () => { void server.shutdown().then(() => { process.exitCode = 0; }, error => { console.error(error); process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// B currently owns Vault and trust stores internally. Adapt its fencing identity
// to the configured instance used on the fork command line.
const createRuntime: RuntimeFactory = deps => {
  const liveness = createHostLiveness();
  return createSessionRuntime({
    ...deps,
    hostLiveness: {
      listLiveHosts: () => liveness.listLiveHosts(deps.serverConfig.instanceId),
      terminate: (pid, sessionId) => liveness.terminate(pid, sessionId),
    },
  });
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2), { createRuntime, fork: forkHost, hostEntry: fileURLToPath(new URL('./host.js', import.meta.url)), version: '0.0.120' }).catch(error => { console.error(error); process.exitCode = 1; });
}
