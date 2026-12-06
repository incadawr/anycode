import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AgentRootRecord {
  sessionId: string;
  workspace: string;
  opener: string;
  open: boolean;
}

/** Durable intent journal. Corruption is an error, never an empty registry. */
export class AgentRootRegistry {
  private records: Map<string, AgentRootRecord>;

  constructor(private readonly path: string) {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      raw = [];
    }
    if (!Array.isArray(raw)) throw new Error("Invalid agent root registry");
    this.records = new Map();
    for (const value of raw) {
      if (!value || typeof value !== "object" || typeof value.sessionId !== "string" || !value.sessionId ||
          typeof value.workspace !== "string" || !value.workspace || typeof value.opener !== "string" || !value.opener ||
          typeof value.open !== "boolean" || this.records.has(value.sessionId)) {
        throw new Error("Invalid agent root registry entry");
      }
      this.records.set(value.sessionId, { sessionId: value.sessionId, workspace: value.workspace, opener: value.opener, open: value.open });
    }
  }

  list(): AgentRootRecord[] { return [...this.records.values()].map(record => ({ ...record })); }

  put(record: AgentRootRecord): void {
    if (!record.sessionId || !record.workspace || !record.opener || typeof record.open !== "boolean") throw new Error("Invalid agent root registry entry");
    const next = new Map(this.records);
    next.set(record.sessionId, { ...record });
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeFileSync(fd, JSON.stringify([...next.values()]));
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      renameSync(temp, this.path);
      this.records = next;
      const directory = openSync(dirname(this.path), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temp); } catch { /* renamed or already removed */ }
    }
  }
}
