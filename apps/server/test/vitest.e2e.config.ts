import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
// The SDK already belongs to desktop at the common base; C1 owns server's dependencies.
const desktopRequire = createRequire(resolve('apps/desktop/package.json'));
export default defineConfig({
  resolve: { alias: [
    { find: '@modelcontextprotocol/sdk/client/index.js', replacement: desktopRequire.resolve('@modelcontextprotocol/sdk/client/index.js') },
    { find: '@modelcontextprotocol/sdk/client/streamableHttp.js', replacement: desktopRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js') },
  ] },
  test: { include: ['apps/server/test/e2e/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000, fileParallelism: false },
});
