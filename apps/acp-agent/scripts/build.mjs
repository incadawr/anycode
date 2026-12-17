import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { appVersion } from "./app-version.mjs";

const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
// One self-contained file: the IDE runs it with a bare `node`, no node_modules.
await build({
  entryPoints: [`${pkgRoot}src/main.ts`],
  outfile: `${pkgRoot}dist/anycode-acp.mjs`,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
  // The app version the shim reports in agentInfo (src/version.ts).
  define: { __ANYCODE_ACP_VERSION__: JSON.stringify(appVersion(pkgRoot)) },
  logLevel: "info",
});
