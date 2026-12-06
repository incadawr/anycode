# AnyCode server (experimental)

The server is experimental. The Core pilot supports local Sessions API access; native peer delivery and recovery still require further validation.

## Ubuntu setup

Install Node.js 22.13 or newer (older 22.x releases expose `node:sqlite` only behind a flag) and pnpm 10 (`npm i -g pnpm@10`; corepack in early Node 22 releases cannot verify the pnpm signature), obtain the AnyCode source, then run `pnpm install` and `pnpm --filter @anycode/server build`. Run `pnpm --filter @anycode/server exec anycode-server --config /absolute/path/config.json` after integration. The pilot supports Core with an API key; Codex, Claude and OAuth are later work.

Example `config.json` (paths are relative to this file):

```json
{
  "instanceId": "my-anycode-server",
  "dataDir": "./data",
  "settingsPath": "./data/settings.json",
  "dbPath": "./data/sessions.sqlite",
  "communication": { "port": 4321, "discoveryFile": "./data/communication.json" },
  "projects": [{ "path": "/home/me/project", "trusted": true, "agentsMayOpen": true }],
  "approvals": { "externalByDefault": true },
  "logFile": "./data/server.log"
}
```

The optional `instanceId` identifies this server across restarts; if omitted it is derived from the absolute data directory. Keep it stable and unique per server.

Only explicitly trusted projects should be enabled for agents. The intended HTTP endpoint binds to `127.0.0.1`; discovery contains a rotating bearer token and must be mode 0600. The current server storage adapter reports encryption unavailable: when weak storage is explicitly allowed by the runtime, Vault stores secrets as plaintext in a 0600 file. The runtime reads `secrets.json` beside `settingsPath`. Protect that directory and the account; no environment-key encryption is implemented. Provision settings and provider credentials only after runtime integration.

## systemd user service

```ini
[Unit]
Description=AnyCode server
[Service]
Type=simple
WorkingDirectory=/home/me/anycode
ExecStart=/usr/bin/node /home/me/anycode/apps/server/dist/server.js --config /home/me/.config/anycode/server.json
Restart=on-failure
KillMode=control-group
UMask=0077
[Install]
WantedBy=default.target
```

Save as `~/.config/systemd/user/anycode-server.service`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now anycode-server`. Inspect with `journalctl --user -u anycode-server`.

## SSH access

On the VM use loopback HTTP directly for concurrent requests. For remote clients the existing `examples/agent-communication/stdio.mjs` can run over SSH and reads discovery on the remote side; consult its usage before configuring the client. A separate SSH local port forward to `127.0.0.1:4321` also works, but the client must obtain the current bearer token from discovery securely after each restart. The stdio bridge serializes requests, so use short waits or a separate control connection for approvals.
