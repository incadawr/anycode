# AnyCode in your IDE (ACP)

`anycode-acp` lets an IDE that speaks the [Agent Client Protocol](https://agentclientprotocol.com)
(JetBrains IDEs, Zed, and others) drive tasks in a **running AnyCode**. The IDE starts a small Node
program; the program talks to AnyCode over the local [Sessions API](sessions-api.md). It starts no agent
of its own: every IDE chat becomes a normal task in the AnyCode sidebar, on the engine, account and
model you pick.

## Requirements

- AnyCode running, with **Settings → Sessions API** turned on.
- Node.js 22 or newer on the machine that runs the IDE.
- For each project: the sidebar project menu item **Allow agents to open tasks here** switched on, and
  the folder trusted.

## IDE configuration

AnyCode copies the program to its user-data folder on every start. The path of `anycode-acp.mjs`:

| System | Path |
|---|---|
| macOS | `~/Library/Application Support/AnyCode/agent-communication/anycode-acp.mjs` |
| Windows | `%APPDATA%\AnyCode\agent-communication\anycode-acp.mjs` |
| Linux | `~/.config/AnyCode/agent-communication/anycode-acp.mjs` (or under `$XDG_CONFIG_HOME`) |

A development build (`pnpm dev`) builds the file to `apps/acp-agent/dist/anycode-acp.mjs` in the
repository and writes `communication.dev.json` instead of `communication.json`; pass it with
`--discovery`.

**Settings → Sessions API → Connect an agent → IDE (ACP) → Copy config** copies
this file with the paths of your machine filled in. To write it by hand, add a
custom agent (in JetBrains: *Add Custom Agent*, which opens `acp.json`):

```json
{
  "agent_servers": {
    "AnyCode": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/anycode-acp.mjs"],
      "env": {}
    }
  }
}
```

Use an absolute path for `command`: on macOS an IDE often does not see the shell `PATH`.

Optional arguments in `args`:

| Argument | Meaning |
|---|---|
| `--discovery <path>` | Discovery file of the AnyCode to use. Default: `communication.json` in the AnyCode user-data folder (or `ANYCODE_SESSIONS_DISCOVERY`). A dev build writes `communication.dev.json`. |
| `--engine`, `--connection`, `--model`, `--effort`, `--mode` | Initial values for the selectors below, for IDEs that do not draw them. A value AnyCode does not offer is ignored. |

The program never takes the Sessions API token from arguments or environment; it reads it from the
discovery file on every request, so restarting AnyCode needs no IDE restart.

## Selectors

A new chat shows these selectors, filled from AnyCode:

| Selector | Notes |
|---|---|
| Engine | Core, Codex or Claude. |
| Connection / Account | Core: provider connection. Codex: account. Claude: none. |
| Model | The connection or account's models, or *Default*. The picker also offers combined engine / connection / model choices for IDEs that hide the separate selectors. |
| Effort | Levels of the chosen model, or *Default*. |
| Mode | The engine's permission modes. |

The task is created in AnyCode when you send the **first message**. After that Engine, Connection and
Model are locked for that chat (start a new chat to change them); Effort and Mode can still change.
Raising permissions follows AnyCode's rules and may be refused with a message.

## Approvals

The program never switches **External approvals** on. If that switch is on for the task, tool requests
appear as an Allow / Deny dialog in the IDE; the first answer wins, and answering in the AnyCode window
works the same. If it is off, the IDE shows a line *Waiting for approval in the AnyCode window* and you
approve in AnyCode.

Tasks opened by an agent start with External approvals **off** unless you turn on **Settings → Sessions
API → Advanced → External approvals on by default for tasks opened by agents**. With it on, the agent
that opened a task (the IDE here) can answer that task's permission prompts; the prompt stays visible in
AnyCode and the first answer wins. It applies to tasks created afterwards, and you can still switch a
single task in its environment menu.

## Errors

| Message | Cause and fix |
|---|---|
| AnyCode is not running or the Sessions API is off. | Start AnyCode and turn on Settings → Sessions API. |
| AnyCode has not enabled "Allow agents to open tasks here" for `<folder>` | Switch the project's **Allow agents to open tasks here** on (sidebar project menu) and trust the folder. |
| `create_session <code>: …` | AnyCode refused to open the task (for example `rate_limited`, `too_many`, `invalid_model`); the text says why. |
| `<selector> changes only in a new session` | Engine, Connection and Model cannot change after the first message. |
| Prompt is too long | A message is limited to 32000 characters. |
| `set_session_options not_allowed: …` | Mode or effort change refused by AnyCode's permission rules. |

## Limits

If AnyCode moves a task into a new worktree (a `workspace_transition`), the IDE prompt ends early, as if
the turn had completed; the task continues in AnyCode and you can follow it there.

No chat history restore after the IDE restarts, no images or attached file contents (links only), no
slash commands, no IDE file system or terminal access (AnyCode edits files directly), and a message from
the IDE appears in AnyCode as an *Agent message*.
