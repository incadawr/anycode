import { build } from 'esbuild';
import { chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
await build({ entryPoints: { server: resolve(root, 'apps/server/src/main.ts'), host: resolve(root, 'apps/desktop/src/host/node-entry.ts') }, outdir: resolve(root, 'apps/server/dist'), bundle: true, platform: 'node', target: 'node22', format: 'esm', external: ['node-pty', 'electron'], banner: { js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' } });
await chmod(resolve(root, 'apps/server/dist/server.js'), 0o755);
