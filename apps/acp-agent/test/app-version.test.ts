import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { appVersion } from "../scripts/app-version.mjs";
import { AGENT_VERSION } from "../src/version.js";

describe("the version the shim reports to the IDE", () => {
  it("comes from the app package.json, not a hard-coded placeholder", async () => {
    const root = await mkdtemp(join(tmpdir(), "acp-version-"));
    try {
      await mkdir(join(root, "apps", "acp-agent"), { recursive: true });
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "anycode", version: "1.2.3" }));
      await writeFile(join(root, "apps", "acp-agent", "package.json"), JSON.stringify({ name: "@anycode/acp-agent", version: "0.0.9" }));
      expect(appVersion(join(root, "apps", "acp-agent"))).toBe("1.2.3");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to the shim's own package.json, then to 0.0.0", async () => {
    const root = await mkdtemp(join(tmpdir(), "acp-version-"));
    try {
      await mkdir(join(root, "apps", "acp-agent"), { recursive: true });
      await writeFile(join(root, "apps", "acp-agent", "package.json"), JSON.stringify({ version: "0.0.9" }));
      expect(appVersion(join(root, "apps", "acp-agent"))).toBe("0.0.9");
      expect(appVersion(join(root, "nowhere"))).toBe("0.0.0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the build injects it, and this repository's shim reports the app version", () => {
    const build = readFileSync(fileURLToPath(new URL("../scripts/build.mjs", import.meta.url)), "utf8");
    expect(build).toMatch(/define:\s*\{\s*__ANYCODE_ACP_VERSION__:\s*JSON\.stringify\(appVersion\(pkgRoot\)\)\s*\}/);
    expect(appVersion(fileURLToPath(new URL("..", import.meta.url)))).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("the agent answers initialize with that version, never the old 0.0.1", () => {
    expect(AGENT_VERSION).not.toBe("0.0.1");
    expect(AGENT_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
