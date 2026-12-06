#!/bin/sh
set -eu
unset DISPLAY
if [ "${1:-}" = "server" ]; then
  if [ ! -f apps/server/dist/server.js ]; then
    echo 'Missing apps/server/dist/server.js: build @anycode/server first (track C1).' >&2
    exit 1
  fi
  shift
  exec node apps/server/dist/server.js "$@"
fi
exec pnpm exec vitest run --config apps/server/test/vitest.e2e.config.ts
