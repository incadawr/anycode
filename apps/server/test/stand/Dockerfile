FROM node:22-bookworm AS node
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates procps && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && corepack enable
WORKDIR /work
ENV CI=1
COPY . .
RUN pnpm install --frozen-lockfile
# Build server before running: the C1 package owns the build command.
CMD ["sh", "apps/server/test/stand/run.sh"]
