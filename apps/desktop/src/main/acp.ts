import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/** Resolve only the fixed OpenCode profile; never execute a shell. */
export function findOpenCode(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  if (env.HOME && isAbsolute(env.HOME)) dirs.push(join(env.HOME, '.opencode', 'bin'));
  for (const dir of dirs) {
    try {
      const path = realpathSync(join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode'));
      if (!isAbsolute(path) || !statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* try next directory */ }
  }
  return undefined;
}
