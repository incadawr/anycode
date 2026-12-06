# Headless server test stand

From the repository root, after integrating A/B/C1, installing dependencies and building `@anycode/server`:

```sh
sh apps/server/test/stand/run.sh
```

The same command is the Docker image default: `docker build -f apps/server/test/stand/Dockerfile -t anycode-server-e2e .` then `docker run --rm anycode-server-e2e`. Build the server before building the image; `dist` must be included in the Docker build context. To run the built server directly use `sh apps/server/test/stand/run.sh server --config /path/to/config.json`. DISPLAY is removed in both paths.

The integration suite is skipped until A/B/C1 provide the server, provider configuration and a lifecycle fixture. It is not a passing acceptance test. It needs two trusted, distinct git worktrees, a fake-model connection, and process ownership/inspection to exercise crashes. `E2E_DISCOVERY`, `E2E_WORKTREE_A`, `E2E_WORKTREE_B` describe the first scenario's inputs. Remaining scenarios are explicit TODOs, not yet executable tests.

`node --test apps/server/test/stand/fake-model.test.mjs` verifies the independent fake. Start it with `node apps/server/test/stand/fake-model.mjs` (default loopback port 11435, override `FAKE_MODEL_PORT`). POST JSON `{ "steps": [...] }` to `/__script`; requests to `/v1/chat/completions` consume steps in order, and GET `/__requests` returns captured requests. Steps: `{ "content": "..." }`, `{ "toolCalls": [{"name":"...", "arguments":{}}] }`, `{ "type":"503" }`, `{ "type":"429", "retryAfter": 3 }`, `{ "type":"hang" }`, `{ "type":"disconnect" }`. The fake emits OpenAI chat-completions SSE and does not execute tools itself. Exhausted scripts fail with 500 to expose unexpected retries.
