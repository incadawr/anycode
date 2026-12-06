import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve, dirname } from 'node:path';
import { z } from 'zod';

const path = z.string().min(1);
export const configSchema = z.strictObject({
  dataDir: path,
  settingsPath: path,
  dbPath: path,
  communication: z.strictObject({ port: z.number().int().min(1).max(65535), discoveryFile: path }),
  projects: z.array(z.strictObject({ path, trusted: z.boolean(), agentsMayOpen: z.boolean() })),
  approvals: z.strictObject({ externalByDefault: z.literal(true).default(true) }).default({ externalByDefault: true }),
  logFile: path,
});
export type ServerConfig = z.infer<typeof configSchema>;

/** Resolve paths relative to the config, not the service's working directory. */
export async function loadConfig(file: string): Promise<ServerConfig> {
  const absolute = resolve(file);
  const config = configSchema.parse(JSON.parse(await readFile(absolute, 'utf8')));
  const base = dirname(absolute);
  const full = (value: string) => isAbsolute(value) ? value : resolve(base, value);
  return { ...config, dataDir: full(config.dataDir), settingsPath: full(config.settingsPath), dbPath: full(config.dbPath), logFile: full(config.logFile), communication: { ...config.communication, discoveryFile: full(config.communication.discoveryFile) }, projects: config.projects.map(p => ({ ...p, path: full(p.path) })) };
}
