import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Discovery {
  url: string;
  token: string;
}

/** AnyCode is not running (or the Sessions API is off): no usable discovery file or endpoint. */
export class NotRunningError extends Error {
  constructor(detail?: string) {
    super(
      "AnyCode is not running or the Sessions API is off. Start AnyCode and turn on Settings → Sessions API." +
        (detail ? ` (${detail})` : ""),
    );
    this.name = "NotRunningError";
  }
}

export function defaultDiscoveryPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ANYCODE_SESSIONS_DISCOVERY) return env.ANYCODE_SESSIONS_DISCOVERY;
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "AnyCode", "communication.json");
  if (process.platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "AnyCode", "communication.json");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "AnyCode", "communication.json");
}

/** Read per call, never cached: AnyCode writes a new port and token on every start. */
export async function loadDiscovery(path: string): Promise<Discovery> {
  let meta;
  try {
    meta = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NotRunningError("no discovery file");
    throw error;
  }
  if (!meta.isFile()) throw new NotRunningError("discovery path is not a regular file");
  if (process.platform !== "win32" && (meta.mode & 0o077) !== 0) {
    throw new Error("The AnyCode discovery file must be private (mode 0600).");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new NotRunningError("unreadable discovery file");
  }
  const { url, token } = (parsed ?? {}) as { url?: unknown; token?: unknown };
  if (typeof url !== "string" || typeof token !== "string" || token.length < 32) {
    throw new NotRunningError("invalid discovery file");
  }
  const endpoint = new URL(url);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.pathname !== "/mcp") {
    throw new Error("Only loopback AnyCode endpoints are allowed.");
  }
  return { url: endpoint.toString(), token };
}
