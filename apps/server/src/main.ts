import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type ServerConfig } from './config.js';
import { plaintextStorage, type RuntimeFactory, type SessionRuntime, type SessionRuntimeDeps } from './runtime.js';

export interface ServerAdapters { createRuntime: RuntimeFactory; fork: SessionRuntimeDeps['fork']; hostEntry: string; version: string }

/** The runtime owns settings, env scrubbing, vault, migration, stores and HTTP startup, in that order. */
export async function startServer(config: ServerConfig, adapters: ServerAdapters): Promise<{ runtime: SessionRuntime; shutdown: () => Promise<void> }> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
  const logFile = await open(config.logFile, 'a', 0o600);
  await logFile.chmod(0o600);
  const log = (line: string) => { void logFile.write(`${new Date().toISOString()} ${line}\n`).catch(() => {}); };
  let runtime: SessionRuntime | undefined;
  try {
    runtime = adapters.createRuntime({ dataDir: config.dataDir, settingsPath: config.settingsPath, dbPath: config.dbPath,
      hostEntry: adapters.hostEntry, fork: adapters.fork, safeStorage: plaintextStorage, getWindow: () => null,
      appVersion: adapters.version, isPackaged: false, closeLastRootAllowed: true, log, serverConfig: config });
    await runtime.start();
  } catch (error) {
    try { await runtime?.shutdown(); } finally { await logFile.close(); }
    throw error;
  }
  const active = runtime;
  let stopping: Promise<void> | undefined;
  return { runtime: active, shutdown: () => stopping ??= (async () => { try { await active.shutdown(); } finally { await logFile.close(); } })() };
}

export async function runCli(args: string[], adapters: ServerAdapters): Promise<void> {
  if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new Error('Usage: anycode-server --config <path>');
  const server = await startServer(await loadConfig(args[1]), adapters);
  const stop = () => { void server.shutdown().then(() => { process.exitCode = 0; }, error => { console.error(error); process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// TODO integration: import A forkHost and B createSessionRuntime here once their contracts exist.
const unavailable = (): never => { throw new Error('Server runtime and host transport are not integrated yet (tracks A and B)'); };
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2), { createRuntime: unavailable, fork: unavailable, hostEntry: fileURLToPath(new URL('./host.js', import.meta.url)), version: '0.0.120' }).catch(error => { console.error(error); process.exitCode = 1; });
}
