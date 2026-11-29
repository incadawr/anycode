import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveClaudeConfigDir } from "./claude-config-dir.js";
import { readClaudeSettingsModel } from "./claude-settings-model.js";

describe("resolveClaudeConfigDir", () => {
  it("no override -> undefined (ambient default: do not set CLAUDE_CONFIG_DIR at all)", () => {
    expect(resolveClaudeConfigDir()).toBeUndefined();
    expect(resolveClaudeConfigDir(undefined)).toBeUndefined();
  });

  it("a blank override is treated the same as no override", () => {
    expect(resolveClaudeConfigDir("")).toBeUndefined();
    expect(resolveClaudeConfigDir("   ")).toBeUndefined();
  });

  it("a non-blank override is returned verbatim, trimmed", () => {
    expect(resolveClaudeConfigDir("/tmp/some-profile")).toBe("/tmp/some-profile");
    expect(resolveClaudeConfigDir("  /tmp/some-profile  ")).toBe("/tmp/some-profile");
  });
});

it("reads the home settings when the child CLAUDE_CONFIG_DIR is empty", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-empty-config-dir-"));
  try {
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(cwd);
    writeFileSync(join(home, ".claude", "settings.json"), '{"model":"opusplan"}');
    writeFileSync(join(cwd, "settings.json"), '{"model":"haiku"}');
    expect(readClaudeSettingsModel({ HOME: home, CLAUDE_CONFIG_DIR: "" }, cwd)).toBe("opusplan");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5_000);
