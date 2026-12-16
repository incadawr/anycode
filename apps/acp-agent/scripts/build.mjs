import { build } from "esbuild";
import { fileURLToPath } from "node:url";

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
  logLevel: "info",
});
