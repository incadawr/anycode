import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** SQLite's OS lock is released by the kernel even when the owner crashes. */
export async function acquireInstanceLock(instanceId: string): Promise<() => void> {
  const dir = join(homedir(), '.anycode', 'server-locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = createHash('sha256').update(instanceId).digest('hex');
  const db = new DatabaseSync(join(dir, `${name}.sqlite`));
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch (error) { db.close(); throw new Error(`Server instance is already locked: ${instanceId}`, { cause: error }); }
  return () => { try { db.exec('ROLLBACK'); } finally { db.close(); } };
}
