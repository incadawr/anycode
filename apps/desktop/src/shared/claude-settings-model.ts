import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveWorktreeMainRootSync } from "@anycode/core/subagents-admin";
import { resolveClaudeConfigDir } from "./claude-config-dir.js";

export function isClaudeModelId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.:[\]-]{1,200}$/.test(value);
}

/** Read the settings file as resolved by the spawned Claude process. */
export function readClaudeSettingsModel(env: NodeJS.ProcessEnv, cwd = process.cwd()): string | undefined {
  const configDir = resolveClaudeConfigDir(env.CLAUDE_CONFIG_DIR) ?? join(env.HOME ?? env.USERPROFILE ?? homedir(), ".claude");
  return readModel(resolve(cwd, configDir, "settings.json"));
}

function readModel(settingsPath: string): string | undefined {
  try {
    if (!statSync(settingsPath).isFile()) return undefined;
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { model?: unknown } | null;
    return isClaudeModelId(settings?.model) ? settings.model : undefined;
  } catch {
    return undefined;
  }
}

function findCheckoutRoot(cwd: string): string | undefined {
  let directory = realpathSync(cwd);
  for (;;) {
    const git = statSync(join(directory, ".git"), { throwIfNoEntry: false });
    if (git?.isDirectory()) return directory;
    if (git?.isFile()) return resolveWorktreeMainRootSync(directory) ?? directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** CLI settings passed on argv would outrank the workspace's own model. */
export function hasClaudeProjectModel(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const settingsDir = join(cwd, ".claude");
  if (readModel(join(settingsDir, "settings.json")) !== undefined ||
      readModel(join(settingsDir, "settings.local.json")) !== undefined) return true;

  // Claude 2.1.211+ additionally reads local settings at the main checkout root
  // on POSIX, except in a home-directory repo or when the root entries aren't owned by the user.
  if (process.platform === "win32") return false;
  try {
    const root = findCheckoutRoot(cwd);
    if (root === undefined) return false;
    const rootStat = statSync(root);
    const homeStat = statSync(env.HOME ?? env.USERPROFILE ?? homedir(), { throwIfNoEntry: false });
    if (homeStat?.dev === rootStat.dev && homeStat.ino === rootStat.ino) return false;
    const uid = process.getuid?.();
    const settingsDir = join(root, ".claude");
    return rootStat.uid === uid && statSync(join(root, ".git")).uid === uid && statSync(settingsDir).uid === uid
      && readModel(join(settingsDir, "settings.local.json")) !== undefined;
  } catch {
    return false;
  }
}

export function claudeModelSettingsArgs(model: string | undefined): string[] {
  return model === undefined ? [] : ["--settings", JSON.stringify({ model })];
}
