/**
 * Gate truth table for the automation dev userData override (design
 * slice-P7.H-cut.md §5): packaged always refuses (even with both vars set),
 * automation unset/"0" refuses, an empty/whitespace-only dir refuses, a
 * relative path refuses, and the all-green combination returns the dir
 * verbatim (untrimmed of surrounding content, only trimmed for emptiness).
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  applyUserDataOverride,
  communicationDiscoveryFileName,
  DEV_DISCOVERY_FILE_NAME,
  isRefusedUserDataOverride,
  PRODUCTION_DISCOVERY_FILE_NAME,
  resolveMcpImportHome,
  resolveSecretsPathOverride,
  resolveSettingsPathOverride,
  resolveUserDataOverride,
  resolveSkillsProfileHome,
  sharesInstalledUserData,
} from "./dev-profile.js";

const ABS_DIR = "/tmp/anycode-dev-profile-test";

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { ...overrides };
}

describe("resolveUserDataOverride", () => {
  it("returns the path when automation=1, unpackaged, and the dir is absolute", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false);
    expect(result).toBe(ABS_DIR);
  });

  it("refuses when packaged, even with both vars set", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), true);
    expect(result).toBeNull();
  });

  it("refuses when ANYCODE_AUTOMATION is unset", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_USER_DATA_DIR: ABS_DIR }), false);
    expect(result).toBeNull();
  });

  it('refuses when ANYCODE_AUTOMATION is "0"', () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "0", ANYCODE_USER_DATA_DIR: ABS_DIR }), false);
    expect(result).toBeNull();
  });

  it("refuses when ANYCODE_USER_DATA_DIR is unset", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1" }), false);
    expect(result).toBeNull();
  });

  it("refuses when ANYCODE_USER_DATA_DIR is empty", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "" }), false);
    expect(result).toBeNull();
  });

  it("refuses when ANYCODE_USER_DATA_DIR is whitespace-only", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "   " }), false);
    expect(result).toBeNull();
  });

  it("refuses a relative path", () => {
    const result = resolveUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "relative/dir" }), false);
    expect(result).toBeNull();
  });
});

describe("isRefusedUserDataOverride", () => {
  it("is true for a packaged build with both vars set", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), true)).toBe(true);
  });

  it("is true for a relative path", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "relative/dir" }), false)).toBe(true);
  });

  it("is false for the all-green combination", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false)).toBe(false);
  });

  it("is false (quiet, not refused) when automation is off", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_USER_DATA_DIR: "relative/dir" }), false)).toBe(false);
  });

  it("is false (quiet, not refused) when the dir is simply unset", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_AUTOMATION: "1" }), true)).toBe(false);
  });

  it("is false (quiet, not refused) when the dir is empty", () => {
    expect(isRefusedUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "" }), true)).toBe(false);
  });
});

const ABS_SETTINGS_PATH = "/tmp/anycode-dev-profile-test/settings.json";
const ABS_SECRETS_PATH = "/tmp/anycode-dev-profile-test/secrets.json";
const ABS_MCP_IMPORT_HOME = "/tmp/anycode-dev-profile-test/import-home";

/**
 * Truth table for the settings.json/secrets.json path overrides (design
 * slice-P7.15-cut.md §2.6) — identical gate shape to resolveUserDataOverride
 * above, just keyed on a different pair of env vars. One shared table driven
 * by [resolver, envVar, absPath] avoids duplicating every case twice.
 */
describe.each([
  ["resolveSettingsPathOverride", resolveSettingsPathOverride, "ANYCODE_SETTINGS_PATH", ABS_SETTINGS_PATH] as const,
  ["resolveSecretsPathOverride", resolveSecretsPathOverride, "ANYCODE_SECRETS_PATH", ABS_SECRETS_PATH] as const,
  // W5-FIX (finding 5): the MCP import-home override obeys the SAME dev/automation
  // double gate — a packaged production build never honors it.
  ["resolveMcpImportHome", resolveMcpImportHome, "ANYCODE_MCP_IMPORT_HOME", ABS_MCP_IMPORT_HOME] as const,
])("%s", (_name, resolve, varName, absPath) => {
  it("returns the path when automation=1, unpackaged, and the path is absolute", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: absPath }), false);
    expect(result).toBe(absPath);
  });

  it("refuses when packaged, even with both vars set", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: absPath }), true);
    expect(result).toBeNull();
  });

  it("refuses when ANYCODE_AUTOMATION is unset", () => {
    const result = resolve(env({ [varName]: absPath }), false);
    expect(result).toBeNull();
  });

  it('refuses when ANYCODE_AUTOMATION is "0"', () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "0", [varName]: absPath }), false);
    expect(result).toBeNull();
  });

  it("refuses when the path var is unset", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1" }), false);
    expect(result).toBeNull();
  });

  it("refuses when the path var is empty", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: "" }), false);
    expect(result).toBeNull();
  });

  it("refuses when the path var is whitespace-only", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: "   " }), false);
    expect(result).toBeNull();
  });

  it("refuses a relative path", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: "relative/settings.json" }), false);
    expect(result).toBeNull();
  });

  it("trims surrounding whitespace off an otherwise-absolute path", () => {
    const result = resolve(env({ ANYCODE_AUTOMATION: "1", [varName]: `  ${absPath}  ` }), false);
    expect(result).toBe(absPath);
  });
});

describe("resolveSkillsProfileHome", () => {
  it("uses the disposable user data directory when it is the only profile override", () => {
    const profile = { ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: "/tmp/profile/user-data" };
    expect(resolveSkillsProfileHome(profile, false)).toBe("/tmp/profile/user-data");
    expect(resolveSkillsProfileHome(profile, true)).toBeNull();
    expect(resolveSkillsProfileHome({ ...profile, ANYCODE_AUTOMATION: "0" }, false)).toBeNull();
    expect(resolveSkillsProfileHome({ ...profile, ANYCODE_PROFILE_HOME: "/tmp/root" }, false)).toBe("/tmp/root");
    expect(resolveSkillsProfileHome({ ...profile, ANYCODE_SUBAGENTS_HOME: "/tmp/agents" }, false)).toBe("/tmp/agents");
    expect(resolveSkillsProfileHome({ ...profile, ANYCODE_SKILLS_IMPORT_HOME: "/tmp/skills" }, false)).toBe("/tmp/skills");
    expect(resolveSkillsProfileHome({ ...profile, ANYCODE_SKILLS_IMPORT_HOME: "/tmp/skills", ANYCODE_SUBAGENTS_HOME: "/tmp/agents" }, false)).toBe("/tmp/skills");
  });
});

describe("applyUserDataOverride", () => {
  const OVERRIDE = env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR });
  /** Directory identity seam: a table of path → {dev, ino}, anything else throws ENOENT. */
  const identities = (table: Record<string, { dev: number; ino: number }>) => (path: string) => {
    const found = table[path];
    if (!found) throw Object.assign(new Error(`ENOENT: no such directory, open '${path}'`), { code: "ENOENT" });
    return found;
  };
  const INSTALLED = { dev: 1, ino: 10 };
  const OVERRIDE_DIR = { dev: 1, ino: 20 };

  it("isolates only when the profile really points at another directory", () => {
    const applied: string[] = [];
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      { before: () => "/installed/userData", apply: (dir) => { applied.push(dir); }, after: () => ABS_DIR },
      identities({ "/installed/userData": INSTALLED, [ABS_DIR]: OVERRIDE_DIR }),
    );
    expect(result).toEqual({ accepted: ABS_DIR, isolated: true });
    expect(applied).toEqual([ABS_DIR]);
  });

  it("treats two different strings naming ONE directory as NOT isolated", () => {
    // A case-insensitive volume: `AnyCode` and `anycode` are one directory with one dev+ino.
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      { before: () => "/installed/AnyCode", apply: () => {}, after: () => "/installed/anycode" },
      identities({ "/installed/AnyCode": INSTALLED, "/installed/anycode": INSTALLED }),
    );
    expect(result).toEqual({ accepted: ABS_DIR, isolated: false, reason: "same-profile" });
    expect(communicationDiscoveryFileName(false, result.isolated)).toBe(DEV_DISCOVERY_FILE_NAME);
  });

  it("treats a symlink to the profile in use as NOT isolated (real filesystem)", () => {
    const root = mkdtempSync(join(tmpdir(), "anycode-profile-"));
    const real = join(root, "profile");
    const link = join(root, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    const result = applyUserDataOverride(OVERRIDE, false, { before: () => real, apply: () => {}, after: () => link });
    expect(result).toMatchObject({ isolated: false, reason: "same-profile" });
    rmSync(root, { recursive: true, force: true });
  });

  it("treats two spellings of ONE directory on a case-insensitive volume as NOT isolated (real filesystem)", () => {
    const root = mkdtempSync(join(tmpdir(), "anycode-profile-"));
    const upper = join(root, "AnyCode");
    const lower = join(root, "anycode");
    mkdirSync(upper);
    let oneDirectory = false;
    try {
      const a = statSync(upper);
      const b = statSync(lower);
      oneDirectory = a.dev === b.dev && a.ino === b.ino;
    } catch { oneDirectory = false; }
    if (oneDirectory) {
      const result = applyUserDataOverride(OVERRIDE, false, { before: () => upper, apply: () => {}, after: () => lower });
      expect(result).toMatchObject({ isolated: false, reason: "same-profile" });
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("applies the override even when the original path cannot be read, and decides by the final directory", () => {
    const applied: string[] = [];
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      {
        before: () => { throw new Error("cannot create the default profile directory"); },
        apply: (dir) => { applied.push(dir); },
        after: () => ABS_DIR,
      },
      identities({ [ABS_DIR]: OVERRIDE_DIR }),
    );
    expect(applied).toEqual([ABS_DIR]);
    expect(result).toEqual({ accepted: ABS_DIR, isolated: true });
  });

  it("isolates when the original directory is gone and the final one reads", () => {
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      { before: () => "/installed/userData", apply: () => {}, after: () => ABS_DIR },
      identities({ [ABS_DIR]: OVERRIDE_DIR }),
    );
    expect(result).toEqual({ accepted: ABS_DIR, isolated: true });
  });

  it("treats an unreadable FINAL profile as NOT isolated", () => {
    const failure = new Error("EACCES");
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      { before: () => "/installed/userData", apply: () => {}, after: () => ABS_DIR },
      (path) => { if (path === "/installed/userData") return INSTALLED; throw failure; },
    );
    expect(result).toMatchObject({ accepted: ABS_DIR, isolated: false, reason: "unverified", error: failure });
  });

  it("treats an accepted-but-unapplicable override as NOT isolated, with the error, and never throws", () => {
    const failure = new Error("EEXIST: a file is in the way");
    const result = applyUserDataOverride(
      OVERRIDE,
      false,
      { before: () => "/installed/userData", apply: () => { throw failure; }, after: () => ABS_DIR },
      identities({ "/installed/userData": INSTALLED, [ABS_DIR]: OVERRIDE_DIR }),
    );
    expect(result).toMatchObject({ accepted: ABS_DIR, isolated: false, reason: "apply-failed", error: failure });
  });

  it("never reads the original path or calls apply when the gate refuses the override", () => {
    const apply = vi.fn();
    const before = vi.fn(() => "/installed/userData");
    const identity = vi.fn(() => INSTALLED);
    expect(applyUserDataOverride(env({ ANYCODE_USER_DATA_DIR: ABS_DIR }), false, { before, apply, after: () => ABS_DIR }, identity)).toEqual({ accepted: null, isolated: false });
    expect(applyUserDataOverride(OVERRIDE, true, { before, apply, after: () => ABS_DIR }, identity)).toEqual({ accepted: null, isolated: false });
    expect(apply).not.toHaveBeenCalled();
    expect(before).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
  });
});

describe("sharesInstalledUserData and the discovery file name", () => {
  it("shares the installed profile only when unpackaged AND the profile provably moved nowhere", () => {
    expect(sharesInstalledUserData(false, false)).toBe(true);
    expect(sharesInstalledUserData(false, true)).toBe(false);
    expect(sharesInstalledUserData(true, false)).toBe(false);
    expect(sharesInstalledUserData(true, true)).toBe(false);
  });

  it("names the dev file only for an unpackaged run that still sits on the installed profile", () => {
    expect(communicationDiscoveryFileName(false, false)).toBe(DEV_DISCOVERY_FILE_NAME);
    expect(communicationDiscoveryFileName(false, true)).toBe(PRODUCTION_DISCOVERY_FILE_NAME);
    expect(communicationDiscoveryFileName(true, false)).toBe(PRODUCTION_DISCOVERY_FILE_NAME);
    expect(communicationDiscoveryFileName(true, true)).toBe(PRODUCTION_DISCOVERY_FILE_NAME);
  });

  it("keeps the dev names for every override that did not provably leave the installed directory", () => {
    const INSTALLED = { dev: 1, ino: 10 };
    const identity = (path: string) => {
      if (path === "/installed/userData" || path === "/installed/anycode" || path === "/installed/AnyCode") return INSTALLED;
      if (path === ABS_DIR) return { dev: 1, ino: 20 };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    const cases = [
      applyUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false, { before: () => "/installed/userData", apply: () => { throw new Error("EACCES"); }, after: () => ABS_DIR }, identity),
      applyUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false, { before: () => "/installed/userData", apply: () => {}, after: () => "/installed/userData" }, identity),
      applyUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false, { before: () => "/installed/AnyCode", apply: () => {}, after: () => "/installed/anycode" }, identity),
      applyUserDataOverride(env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }), false, { before: () => "/installed/userData", apply: () => {}, after: () => "/gone" }, identity),
    ];
    for (const redirect of cases) {
      expect(redirect.isolated).toBe(false);
      expect(communicationDiscoveryFileName(false, redirect.isolated)).toBe(DEV_DISCOVERY_FILE_NAME);
      expect(sharesInstalledUserData(false, redirect.isolated)).toBe(true);
    }
  });

  it("keeps the production names once the override provably left the installed directory", () => {
    const redirect = applyUserDataOverride(
      env({ ANYCODE_AUTOMATION: "1", ANYCODE_USER_DATA_DIR: ABS_DIR }),
      false,
      { before: () => "/installed/userData", apply: () => {}, after: () => ABS_DIR },
      (path) => (path === "/installed/userData" ? { dev: 1, ino: 10 } : { dev: 1, ino: 20 }),
    );
    expect(redirect.isolated).toBe(true);
    expect(communicationDiscoveryFileName(false, redirect.isolated)).toBe(PRODUCTION_DISCOVERY_FILE_NAME);
  });
});
