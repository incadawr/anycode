/** OS and OpenCode-owned settings only. Never pass AnyCode or other provider credentials. */
export function buildAcpChildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set(['HOME','PATH','USER','LOGNAME','TMPDIR','LANG','LC_ALL','LC_CTYPE','SHELL','TERM',
    'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME',
    'USERPROFILE','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','TEMP','TMP','PATHEXT','SystemRoot','SYSTEMROOT','ComSpec','USERNAME','PROGRAMDATA']);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined && (allowed.has(key) || key.startsWith('OPENCODE_'))) env[key] = value;
  return env;
}
