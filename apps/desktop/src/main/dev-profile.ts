/**
 * Dev-only Electron `userData` isolation gate for the automation smoke
 * channel (design/slice-P7.H-cut.md §4.1). Pure and unit-testable — no
 * Electron import here, so `main/index.ts` can apply the result at module
 * top level (before `app.whenReady()`, which is the only time Electron
 * accepts a `userData` repoint) without pulling Electron into this module's
 * test surface.
 */

import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

const ENV_AUTOMATION = "ANYCODE_AUTOMATION";
const ENV_USER_DATA_DIR = "ANYCODE_USER_DATA_DIR";
const ENV_SETTINGS_PATH = "ANYCODE_SETTINGS_PATH";
const ENV_SECRETS_PATH = "ANYCODE_SECRETS_PATH";
const ENV_MCP_IMPORT_HOME = "ANYCODE_MCP_IMPORT_HOME";

/**
 * Sessions API discovery file inside `userData` for an installed app (and for
 * a dev run that explicitly isolated its profile): the path every copied MCP
 * client config points at.
 */
export const PRODUCTION_DISCOVERY_FILE_NAME = "communication.json";
/**
 * The name an unpackaged run that shares the installed app's `userData` uses
 * instead. A dev build writing `communication.json` there overwrites the
 * installed app's URL and token (and deletes the file on exit), which leaves
 * every MCP client refused until the installed app restarts.
 */
export const DEV_DISCOVERY_FILE_NAME = "communication.dev.json";
/** Directory of the copied stdio adapter inside `userData`; split exactly like the discovery file. */
export const PRODUCTION_ADAPTER_DIR_NAME = "agent-communication";
export const DEV_ADAPTER_DIR_NAME = "agent-communication.dev";

/**
 * Returns the absolute directory to redirect Electron's `userData` to iff
 * ALL hold, else `null`:
 *  - `isPackaged === false` — a packaged build NEVER honors the var
 *    (fail-closed: this lever exists for the dev smoke channel only);
 *  - `env.ANYCODE_AUTOMATION === "1"` — the same double gate the automation
 *    server itself uses, so a plain dev run (automation off) keeps its
 *    normal profile continuity;
 *  - `env.ANYCODE_USER_DATA_DIR` is a non-empty, absolute path — a relative
 *    path is refused (it would be cwd-dependent, defeating reproducibility).
 * Never throws: the app must boot regardless of a malformed/refused override.
 */
export function resolveUserDataOverride(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  if (env[ENV_AUTOMATION] !== "1") {
    return null;
  }
  const raw = env[ENV_USER_DATA_DIR];
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  if (isPackaged) {
    return null;
  }
  if (!isAbsolute(trimmed)) {
    return null;
  }
  return trimmed;
}

/** One home for automation skill and plugin discovery. */
export function resolveSkillsProfileHome(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  if (isPackaged || env.ANYCODE_AUTOMATION !== "1") return null;
  for (const raw of [env.ANYCODE_SKILLS_IMPORT_HOME, env.ANYCODE_SUBAGENTS_HOME, env.ANYCODE_PROFILE_HOME, env.ANYCODE_USER_DATA_DIR]) {
    const value = raw?.trim();
    if (value && isAbsolute(value)) return value;
  }
  return null;
}

/** Outcome of trying to move `userData` off Electron's default profile. */
export interface UserDataRedirect {
  /** The override the gate accepted, or null when nothing was accepted. */
  accepted: string | null;
  /**
   * True only when the profile PROVABLY points at a different DIRECTORY than
   * before — a different `dev`/`ino`, not merely a different string: the same
   * directory spelled differently (a case-insensitive volume), or a symlink to
   * it, is not isolation, and neither is a profile whose identity cannot be
   * read.
   */
  isolated: boolean;
  /** Why an accepted override is not isolation; absent when it isolated, or nothing was accepted. */
  reason?: "apply-failed" | "same-profile" | "unverified";
  /** What `apply` or reading the final directory's identity threw, for the one log line. */
  error?: unknown;
}

/** The profile operations `applyUserDataOverride` drives; Electron in the app, fakes in tests. */
export interface UserDataProfile {
  /**
   * The profile Electron uses BEFORE the override. Read only once the gate has
   * accepted an override, and never fatal: Electron's `getPath("userData")`
   * creates the directory and can throw when it cannot.
   */
  before: () => string;
  /** The real mkdir + `app.setPath`; may throw. */
  apply: (dir: string) => void;
  /** The profile Electron reports AFTER `apply`. */
  after: () => string;
}

/** Identity of a directory: same `dev` + `ino` means the same directory, whatever the spelling. */
export interface DirectoryIdentity { dev: number; ino: number }

const statIdentity = (path: string): DirectoryIdentity => {
  const stat = statSync(path);
  return { dev: stat.dev, ino: stat.ino };
};

/**
 * Resolves the dev override, applies it and verifies that the profile really
 * left the directory it was on, by comparing DIRECTORY IDENTITY (`dev` + `ino`)
 * of the profile before and after — two strings that name one directory (a
 * symlink, or a different spelling on a case-insensitive volume) are the same
 * profile. Never throws: every failure is reported in the result so the caller
 * keeps running and keeps treating the profile as shared with the installed app.
 *
 * Rules:
 *  - the override is applied even when the original path cannot be read;
 *  - the final profile's identity unreadable → NOT isolated;
 *  - original path unreadable, or its directory gone, while the final one
 *    reads → isolated (a directory that does not exist cannot be the same);
 *  - equal `dev` + `ino` → NOT isolated.
 */
export function applyUserDataOverride(
  env: NodeJS.ProcessEnv,
  isPackaged: boolean,
  profile: UserDataProfile,
  identity: (path: string) => DirectoryIdentity = statIdentity,
): UserDataRedirect {
  const accepted = resolveUserDataOverride(env, isPackaged);
  if (accepted === null) return { accepted: null, isolated: false };
  let original: string | undefined;
  try { original = profile.before(); } catch { original = undefined; }
  try {
    profile.apply(accepted);
  } catch (error) {
    return { accepted, isolated: false, reason: "apply-failed", error };
  }
  let current: DirectoryIdentity;
  try {
    current = identity(profile.after());
  } catch (error) {
    return { accepted, isolated: false, reason: "unverified", error };
  }
  if (original !== undefined) {
    let before: DirectoryIdentity | undefined;
    try { before = identity(original); } catch { before = undefined; }
    if (before !== undefined && before.dev === current.dev && before.ino === current.ino) {
      return { accepted, isolated: false, reason: "same-profile" };
    }
  }
  return { accepted, isolated: true };
}

/**
 * True iff this run is an unpackaged build on Electron's DEFAULT `userData`
 * profile — the very directory an installed app uses. `userDataIsolated` is
 * the FACT that the profile provably points at another directory (an override
 * that really changed `dev`/`ino`, the isolated smoke profile, the self-check
 * profile), never the mere presence of `ANYCODE_USER_DATA_DIR` and never a
 * `setPath` that succeeded without moving anywhere.
 */
export function sharesInstalledUserData(isPackaged: boolean, userDataIsolated: boolean): boolean {
  return !isPackaged && !userDataIsolated;
}

/**
 * The discovery file name this run writes inside `userData`: the dev name
 * while it shares the installed app's profile, the production name otherwise
 * (packaged builds, and dev runs whose profile provably moved to another
 * directory). A config that carries its own `discoveryFile` still wins over
 * both.
 */
export function communicationDiscoveryFileName(isPackaged: boolean, userDataIsolated: boolean): string {
  return sharesInstalledUserData(isPackaged, userDataIsolated) ? DEV_DISCOVERY_FILE_NAME : PRODUCTION_DISCOVERY_FILE_NAME;
}

/**
 * True iff `ANYCODE_USER_DATA_DIR` was supplied (non-empty) alongside the
 * automation gate but `resolveUserDataOverride` refused it (packaged build or
 * a relative path) — the two "set but refused" cases the caller logs exactly
 * one `console.warn` for (design §4.1). Automation off, or the var simply
 * unset/empty, is a quiet no-op and does NOT count as refused.
 */
export function isRefusedUserDataOverride(env: NodeJS.ProcessEnv, isPackaged: boolean): boolean {
  if (env[ENV_AUTOMATION] !== "1") {
    return false;
  }
  const raw = env[ENV_USER_DATA_DIR];
  if (raw === undefined || raw.trim() === "") {
    return false;
  }
  return resolveUserDataOverride(env, isPackaged) === null;
}

/**
 * Shared gate for the dev-only settings.json/secrets.json path overrides
 * (design/slice-P7.15-cut.md §2.6): the same double gate as
 * `resolveUserDataOverride` (`ANYCODE_AUTOMATION==="1" && !isPackaged`), plus a
 * non-empty absolute path in `varName`. Never throws — callers fall back to
 * the production default path on `null`.
 */
function resolvePathOverride(env: NodeJS.ProcessEnv, isPackaged: boolean, varName: string): string | null {
  if (env[ENV_AUTOMATION] !== "1") {
    return null;
  }
  const raw = env[varName];
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  if (isPackaged) {
    return null;
  }
  if (!isAbsolute(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Dev-only override for the settings.json path (design/slice-P7.15-cut.md
 * §2.6): the P7.H automation profile isolates Electron's `userData`, but
 * settings.json is HOME-based (`~/.anycode/settings.json`, settings/files.ts's
 * `defaultSettingsPath`) — without this, a live automation smoke that persists
 * model/effort defaults (P7.15) would clobber the owner's real settings.
 * Same double gate as `resolveUserDataOverride`, keyed on `ANYCODE_SETTINGS_PATH`.
 * `main/index.ts` also forwards the resolved path (override or production
 * default) into the host fork's env under the same var name, so
 * `host/boot.ts`'s `seedAlwaysAllowRules` reads the identical, already-vetted
 * path instead of re-deriving the gate in a process with no `isPackaged`
 * signal of its own.
 */
export function resolveSettingsPathOverride(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  return resolvePathOverride(env, isPackaged, ENV_SETTINGS_PATH);
}

/**
 * Dev-only override for the secrets.json path (design/slice-P7.15-cut.md
 * §2.6), mirroring `resolveSettingsPathOverride` exactly (keyed on
 * `ANYCODE_SECRETS_PATH`). Only `main/index.ts`'s Vault construction reads
 * this — the host process never touches secrets.json.
 */
export function resolveSecretsPathOverride(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  return resolvePathOverride(env, isPackaged, ENV_SECRETS_PATH);
}

/**
 * Dev-only override for the MCP import scan's `home` (design/slice-P7.19-cut.md
 * §3; W5-FIX, finding 5). Points `scanHarnessConfigs` at a disposable fixture
 * directory instead of the real `~` (the mcp-ui-smoke harness). Same double
 * gate as the other overrides (`ANYCODE_AUTOMATION==="1" && !isPackaged`, plus a
 * non-empty absolute path): a PACKAGED production build NEVER honors the var, so
 * `home()` is always `os.homedir()` there — a compromised/misconfigured env can
 * never redirect the harness scan in a shipped app. Returns `null` when the gate
 * fails; the caller falls back to `os.homedir()`.
 */
export function resolveMcpImportHome(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  return resolvePathOverride(env, isPackaged, ENV_MCP_IMPORT_HOME);
}
