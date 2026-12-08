import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The host entry point cannot be imported here: it binds the parent port at load.
it("passes the effective settings file to the Native host and CLI adapters", () => {
  const host = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const cli = readFileSync(new URL("../../../../packages/core/src/cli/main.ts", import.meta.url), "utf8");
  expect(host).toContain("new NodeExecutionAdapter({ settingsPath: hostSettingsPathOverride() ?? defaultSettingsPath() })");
  expect(cli).toContain("new NodeExecutionAdapter({ settingsPath: options?.settingsFilePath ?? env.ANYCODE_SETTINGS_PATH ?? defaultSettingsFilePath() })");
});
