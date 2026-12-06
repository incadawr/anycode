import { access } from "node:fs/promises";
import { SqlitePersistenceAdapter } from "@anycode/core/persistence";
import { NodeExecutionAdapter } from "@anycode/core/node-execution";
import { NodeGitAdapter } from "@anycode/core/node-git";
import { runWorktreeJanitor } from "../worktree-janitor.js";

/** Open and migrate the database before any host is forked. */
export async function openSessionPersistence(dbPath: string): Promise<SqlitePersistenceAdapter> {
  const persistence = new SqlitePersistenceAdapter(dbPath);
  try {
    await persistence.listSessionsForMaintenance({ limit: 1 });
    return persistence;
  } catch (error) {
    await persistence.close().catch(() => {});
    throw error;
  }
}

/** Clean only worktrees backed by durable cleanup records. */
export async function sweepManagedWorktrees(persistence: SqlitePersistenceAdapter, log: (message: string) => void): Promise<void> {
  try {
    const exec = new NodeExecutionAdapter();
    const result = await runWorktreeJanitor({
      persistence,
      gitForWorkspace: cwd => new NodeGitAdapter({ exec, cwd }),
      exists: async target => {
        try { await access(target); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      },
      log,
    });
    if (result.examined > 0) log(`[main] worktree janitor complete: examined=${result.examined} cleaned=${result.cleaned} retained=${result.retained}`);
  } catch (error) {
    log(`[main] worktree janitor skipped: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
