/**
 * The stdio adapter (examples/agent-communication/stdio.mjs) that external
 * clients (Claude Code, Codex) run to reach the Sessions API. Packaged builds
 * ship it under `<Resources>/agent-communication/stdio.mjs`; dev runs read the
 * repository copy. Either way it is COPIED to a stable path under the user-data
 * directory, so a copied MCP config keeps working across app updates and moves.
 * The adapter holds no secret, so the copy is 0644. Pure resolution + an
 * injected fs port keep the order unit-testable.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_ADAPTER_DIR_NAME, PRODUCTION_ADAPTER_DIR_NAME } from "./dev-profile.js";

const MAX_ANCESTOR_WALK = 8;
const ADAPTER_FILE = "stdio.mjs";
/** The IDE (ACP) agent bundle, shipped next to the stdio adapter. */
const ACP_AGENT_FILE = "anycode-acp.mjs";

export interface AdapterSourceProbe {
  /** `process.resourcesPath` in a packaged app. */
  readonly resourcesPath?: string;
  /** Directory of the module doing the resolving. */
  readonly moduleDir: string;
  readonly exists: (path: string) => boolean;
}

/** Resolves the bundled adapter source, or null when this build does not carry it. */
export function resolveBundledStdioAdapter(probe: AdapterSourceProbe): string | null {
  return resolveBundled(probe, ADAPTER_FILE, ["examples", "agent-communication", ADAPTER_FILE]);
}

/** Resolves the built IDE agent (`apps/acp-agent/dist` in dev), or null when this build does not carry it. */
export function resolveBundledAcpAgent(probe: AdapterSourceProbe): string | null {
  return resolveBundled(probe, ACP_AGENT_FILE, ["apps", "acp-agent", "dist", ACP_AGENT_FILE]);
}

function resolveBundled(probe: AdapterSourceProbe, file: string, devSegments: string[]): string | null {
  if (probe.resourcesPath !== undefined && probe.resourcesPath !== "") {
    const packaged = join(probe.resourcesPath, "agent-communication", file);
    if (probe.exists(packaged)) return packaged;
  }
  let current = resolve(probe.moduleDir);
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth += 1) {
    const candidate = join(current, ...devSegments);
    if (probe.exists(candidate) && probe.exists(join(current, "packages", "core", "package.json"))) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface AdapterFs {
  readText(path: string): string | null;
  writeTextAtomic(path: string, text: string, mode: number): void;
}

/**
 * Copies the bundled adapter to `${targetDir}/stdio.mjs` when missing or when the
 * content differs (idempotent: an identical copy is not rewritten). Returns the
 * stable target path, or null when the source is absent or the copy fails.
 */
export function ensureStdioAdapterCopy(fs: AdapterFs, source: string | null, targetDir: string, file: string = ADAPTER_FILE): string | null {
  if (source === null) return null;
  const target = join(targetDir, file);
  try {
    const sourceText = fs.readText(source);
    if (sourceText === null) return null;
    if (fs.readText(target) === sourceText) return target;
    fs.writeTextAtomic(target, sourceText, 0o644);
    return target;
  } catch {
    return null;
  }
}

/** The real node:fs binding of AdapterFs (sync: called from a synchronous IPC dep). */
export const nodeAdapterFs: AdapterFs = {
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  writeTextAtomic(path, text, mode) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, text, { mode, flag: "wx" });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  },
};

/**
 * The directory inside `userData` that holds the copied adapter. A run that
 * shares the installed app's `userData` gets its own directory: refreshing the
 * production copy with a dev build's adapter would change what every already
 * copied MCP client config executes.
 */
export function stdioAdapterTargetDir(userData: string, sharesInstalledUserData = false): string {
  return join(userData, sharesInstalledUserData ? DEV_ADAPTER_DIR_NAME : PRODUCTION_ADAPTER_DIR_NAME);
}

/** The host binding: real resources path, this bundle's location, and the userData target directory. */
export function stdioAdapterForHost(userData: string, sharesInstalledUserData = false): string | null {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const source = resolveBundledStdioAdapter({
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    moduleDir,
    exists: existsSync,
  });
  return ensureStdioAdapterCopy(nodeAdapterFs, source, stdioAdapterTargetDir(userData, sharesInstalledUserData));
}

/** Copies the IDE agent next to the stdio adapter in userData; null when this build does not carry it. */
export function acpAgentForHost(userData: string, sharesInstalledUserData = false): string | null {
  const source = resolveBundledAcpAgent({
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    moduleDir: dirname(fileURLToPath(import.meta.url)),
    exists: existsSync,
  });
  return ensureStdioAdapterCopy(nodeAdapterFs, source, stdioAdapterTargetDir(userData, sharesInstalledUserData), ACP_AGENT_FILE);
}
