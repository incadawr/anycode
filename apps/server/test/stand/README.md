# Headless server test stand

From the repository root, after integrating A/B/C1, installing dependencies and building `@anycode/server`:

```sh
sh apps/server/test/stand/run.sh
```

The same command is the Docker image default: `docker build -f apps/server/test/stand/Dockerfile -t anycode-server-e2e .` then `docker run --rm anycode-server-e2e`. Build the server before building the image; `dist` must be included in the Docker build context. To run the built server directly use `sh apps/server/test/stand/run.sh server --config /path/to/config.json`. DISPLAY is removed in both paths.

The suite creates its own temporary git repository, two worktrees, server config, settings, model and loopback MCP client. It starts `dist/server.js`, inspects host processes via `ps`, and cleans up owned processes and files. It is skipped only when `apps/server/dist/server.js` is absent; a present but nonfunctional build fails. The suite needs Git, Node 22, pnpm and `ps` (procps on Ubuntu). A free loopback port is reserved and released before server startup, so a competing process could claim it in that interval. No real API key is used. The tests exercise process termination and should run only on a machine where they can bind loopback and signal their own children.

The crash and peer scenarios exercise integration contracts that are still being implemented by A/B/C1; a skipped suite is not acceptance. Re-run after integration and investigate any failures instead of treating compilation as proof of recovery.

`node --test apps/server/test/stand/fake-model.test.mjs` verifies the independent fake. Start it with `node apps/server/test/stand/fake-model.mjs` (default loopback port 11435, override `FAKE_MODEL_PORT`). POST JSON `{ "steps": [...] }` to `/__script`; requests to `/v1/chat/completions` consume steps in order, and GET `/__requests` returns captured requests. Steps: `{ "content": "..." }`, `{ "toolCalls": [{"name":"...", "arguments":{}}] }`, `{ "type":"503" }`, `{ "type":"429", "retryAfter": 3 }`, `{ "type":"hang" }`, `{ "type":"disconnect" }`. The fake emits OpenAI chat-completions SSE and does not execute tools itself. Exhausted scripts fail with 500 to expose unexpected retries.
