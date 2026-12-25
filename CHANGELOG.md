# Changelog

All notable AnyCode changes are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and version numbers follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.0.132] - 2026-12-25

### Fixed

- AnyCode no longer hangs forever on quit when file access or cleanup stops answering: it ends itself within a fixed time, at most about a minute.
- When the main process stops getting answers from the file system, a notice "AnyCode can't read or write files" offers a restart. The restart is never automatic.
- In the same situation the Sessions API settings page shows an error with Retry instead of loading forever, and `send_message` returns `storage_timeout` so the message can be retried safely. The cause of the stall is not fixed yet.

## [0.0.131] - 2026-12-23

### Fixed

- Long Codex sessions open again: history is loaded in parts instead of one oversized response. If a very old Codex version cannot do this, the error says that the history is too large.

## [0.0.130] - 2026-12-22

### Fixed

- Start screen with the OpenCode (ACP) engine: the permissions notice is a small hint under the message box and no longer pushes the project and engine row to the left. The engine label in the message box matches the controls next to it.

## [0.0.129] - 2026-12-21

### Fixed

- Chat links to a file with a line reference (`file.md:25`, `file:25:3`, `file#L25`, `Dockerfile:25`) open the file again instead of showing "File not found": Markdown and HTML files open in the preview, other files are revealed. A failed link no longer breaks the sentence it is in.
- ACP: the AnyCode engine lists every model of the selected connection, and the chosen model is the one the task runs. For IDEs that show only a model picker (such as JetBrains IDEs), the list also offers engine / connection / model entries, so the engine and connection can be switched there too.

## [0.0.128] - 2026-12-17

### Added

- Use AnyCode from your IDE over ACP (JetBrains IDEs, Zed and others). The IDE chat drives a task in the running AnyCode, with the engine, account, model, effort and mode you pick; the task shows up in the sidebar. Settings → Sessions API → Copy config → IDE (ACP) gives a ready `acp.json`. See `docs/user/ide-acp.md`.
- Sessions API: `read_session_events` streams the events of tasks opened through the API, and `list_session_options` lists engines, connections, models and modes.
- Settings → Sessions API → Advanced: a switch to turn External approvals on by default for tasks opened by agents, so permission prompts can be answered from the IDE.

### Changed

- The Settings → Sessions API page is simpler: one switch with a status line, a single row to copy an agent config, a compact project list, and the rest under Advanced.

## [0.0.127] - 2026-12-16

### Changed

- Sidebar rows show the worktree as a branch glyph with its id; the full id, branch and path are in the tooltip. Next to a worktree, the `agent` tag is shown as a glyph. While a task has background work, its row shows one combined counter and hides these tags until the work ends; the tooltip still lists agents and commands separately.

### Fixed

- Closing a tab no longer freezes the app for a second or more with a large history. The session list no longer scans all history; the first start after the update rebuilds this data once.
- Sidebar task titles stay readable next to the agent and worktree tags instead of shrinking to a single character.

## [0.0.126] - 2026-12-15

### Changed

- In Codex and Claude tabs, a child agent the parent waits on moves to the background after 2 minutes, the same as in Core tabs. Its report arrives as a new turn.

### Fixed

- **Move to background** and **Move all to background** now work for child agents of Codex and Claude tabs, including after an engine switch.
- The read-only view of a Claude child agent shows its full transcript instead of only the prompt, including for children saved before this fix. A child that is still running or starting shows a running notice and updates when its turns finish.
- The Subagents panel fills the dock height, so collapsed children stay at the bottom under a short expanded child.

## [0.0.125] - 2026-12-14

### Added

- Experimental OpenCode engine over the Agent Client Protocol (ACP). Choose **OpenCode (ACP)** on the start screen to run your installed OpenCode CLI in a tab with its own configuration and providers, with approvals, Stop and conversation history. These tabs are text-only; model choice and Git write actions are not available in them yet. See `docs/user/engines.md`.
- Local file links in chat answers open directly: HTML and Markdown in the preview, images in the viewer, other files in their folder. A button next to the link copies it.
- Settings → Plugins has an **Open Remote** action for a running AnyCode Remote service.
- Agents that send a task with a reply at turn end are woken automatically when the reply arrives, when the worker stops or is lost, or when the request is rejected, so they no longer need to poll.

### Changed

- Desktop screens use the shared component kit, so buttons, switches, fields, menus and dialogs look and behave the same across chat, settings, Git and plugins.
- While a turn runs, the composer's Queue and Steer buttons are labelled.

### Fixed

- Refresh in an OpenCode Go connection shows newly available models before you save the connection.
- Moving the preview between the side panel and its own window keeps the live page instead of reloading it.
- Continuing a Codex conversation on another account after a usage limit carries the draft, attachments and paused queue to the new tab. If that account's tab is already open, the original tab is left unchanged.

## [0.0.124] - 2026-12-12

### Added

- Experimental headless AnyCode server (`apps/server`): runs Core sessions without the desktop app, with a local token-protected API and recovery after restarts. See `docs/user/server.md`.
- A local performance journal records desktop event-loop lag, tab close and host startup timings, slow persistence and IPC calls, and periodic environment sizes and counts to help investigate slow sessions. Export a filtered diagnostics ZIP from Settings → About.

### Changed

- Codex Fast can be switched during a turn; the new speed applies from the next turn.
- Codex CLI versions up to 0.177.x are supported; the recommended version is 0.177.3.

### Fixed

- Choosing Codex on the start screen could create a Claude tab if the welcome screen closed late.
- The "Allow agents to raise permission mode" item in the sidebar project menu now looks like the other menu items instead of a centred button.

## [0.0.123] - 2026-12-12

### Fixed

- The wide "Session usage" panel (level 3) keeps a turn's cost on one line when some steps have no price. The key–value rows now carry the amount alone, every qualifier ("some steps price unknown", "plus subscription") appears once on the muted line below them instead of twice, and a long value wraps inside its ~194px column rather than crossing the divider. The "Set prices in the connection settings" hint is the same size and colour as the other muted lines (#128).
- Switching a tab to another connection no longer fails with "Session host could not start" when the global environment is up to date but the new connection's environment has not been prepared yet (#129).

Thanks to @ecadawr for the context panel and connection switching reports (#128, #129).

## [0.0.122] - 2026-12-08

### Added

- Native sessions can load the project's direnv environment for each Bash command. Turn it on in Settings → Tools → **Use direnv for Native Bash** (off by default, or `"tools": { "direnv": true }` in the shared settings file), then run `direnv allow` in the working folder. If direnv is missing or the `.envrc` is blocked, Bash reports the error instead of running the command. Subagents working in their own worktree need `direnv allow` in that worktree as well.
- The permission mode can be changed while a turn is running for Claude and Codex too: the new choice is shown as pending and applies from the next turn. Native sessions still apply a mode change immediately.
- Sessions API: `create_session` accepts a permission `mode`, the new `set_session_options` tool changes mode and effort of a running session, and `get_session_status` reports the current and pending mode for every engine. Agents may only keep the mode or switch to `plan` / `read-only` unless the project turns on **Allow agents to raise permission mode** (project menu, off by default, available only together with "Allow agents to open tasks here"). Going back to an older version turns off "Allow agents to open tasks here" for projects with this switch on.

### Fixed

- Reports from background subagents that finish while the parent turn is running are delivered together in one follow-up turn instead of piling up in the prompt queue.
- Compaction on long tool-heavy turns now summarizes old tool output instead of carrying it verbatim, keeps the current turn's reasoning, and no longer dead-ends in "nothing to compact" while the context keeps growing.
- A long session that stayed between the cleanup and compaction thresholds no longer loses almost every tool result while compaction never runs. When clearing old tool results stops freeing space, compaction now starts early, and the newest results are not cleared on that step.

Thanks to @gaou-piou for the direnv request (#122) and to @ecadawr for the subagent report, compaction and Sessions API issues (#124, #125, #126, #127).

## [0.0.121] - 2026-12-07

### Changed

- The context meter in the composer opens in three steps: a hover hint, a panel with the context breakdown and this turn's steps, and a wide view that moves session usage into a second column. The panel now closes on Escape, a click outside or a second click on the meter instead of when the pointer leaves it, and reduced motion switches between the views without animation.

### Fixed

- A resumed Claude tab keeps Opus Plan Mode (`opusplan`, including the 1M variant) selected. Before, the picker fell back to the default and showed Sonnet after a resume. A tab that already lost the choice keeps Sonnet until you pick Opus Plan Mode once more.
- Agents connected through the Sessions API stay connected to the installed app while a development build runs. Before, a development build without its own profile overwrote the app's discovery file, and every agent was refused until the app restarted. The app now restores its discovery file when it goes missing or points at a server that no longer answers.
- Glob no longer fails with "Maximum call stack size exceeded" in very large workspaces, and a pattern that starts with plain folder names (such as `docs/notes/*.md`) only walks that folder instead of the whole workspace. Grep's built-in scan had the same overflow and is fixed too.

Thanks to @gaou-piou for the Opus Plan Mode report (#121) and to @ecadawr for the Glob report and diagnosis (#123).

## [0.0.120] - 2026-12-05

### Added

- MiniMax-M4 is in the model list for MiniMax connections, with reasoning effort from low to max (max by default, as the provider documents) and its published price. Before, a connection on M4 sent no effort, so every turn ran at max.

### Fixed

- Grep keeps answering from ripgrep when a search finishes but some files could not be read, including when nothing matched. Before, such a search was thrown away and repeated with a much slower built-in scan. A search that runs out of time without results now fails with a hint to narrow it instead of reporting no matches, and a very large result is marked as cut off instead of looking complete.
- The Running stack stays at the top of the transcript beside the todo card instead of dropping below it into the middle of the text. In a narrow window it shows only its count chip in the same place.

## [0.0.119] - 2026-12-02

### Added

- When an approval request expires unanswered, its banner names the request (tool, target and when) and how many were denied after it, and offers three ways back: **Review again** reopens that request without a countdown, and allowing it approves that exact call once for the agent's retry; **Retry, ask me first** sends the agent back to the step and asks again; **Resume approvals** only turns approvals back on. The one-time approval covers only the identical call in the same mode, lapses if the retry does not start within two minutes, and is not offered for a shell command whose working directory is unknown.

### Fixed

- The subscription usage block in the context popover uses the same text sizes as the rest of the popover instead of a larger font.

Thanks to @gaou-piou for the expired-approval banner (#115, #116).

## [0.0.118] - 2026-12-02

### Fixed

- A Claude background agent that starts its own background command and ends its turn keeps a row in the Running stack, marked "waiting on its command", until it wakes up again. Before, only the command was listed while the badge still counted the agent.

Thanks to @gaou-piou for the report and the fix (#113, #114).

## [0.0.116] - 2026-12-01

### Fixed

- On the OpenAI Responses transport, GPT models no longer fill every optional tool parameter with placeholder values, so Agent calls in Orchestrate mode no longer fail with "continue_session cannot be combined with provider".

Thanks to @ecadawr for the report and diagnosis (#112).

## [0.0.115] - 2026-11-30

### Added

- Hovering a Claude background agent in the Running stack shows what it is doing: its turn and tool counters, then its two latest tool calls.

Thanks to @gaou-piou for the agent details (#109) and more reliable layout tests (#111).

## [0.0.114] - 2026-11-29

### Fixed

- A Claude background command or agent that is stopped, or that a subagent started, no longer leaves the session waiting for a follow-up turn that never comes.
- A Claude report that arrives while `/compact` runs keeps its answer, and the compaction ends with its own outcome.
- Claude agents started outside a turn get their own card instead of attaching to the next turn, while nested agents of a live parent stay with its turn.

Thanks to @gaou-piou for the report-turn fixes (#107).

## [0.0.113] - 2026-11-29

### Fixed

- New Claude tabs on CLI default can inherit your Claude Code model in trusted workspaces. Explicit picks and project or local model settings take precedence. The picker shows the configured model when Claude lists it.
- Core sessions keep the model and reasoning effort you picked after a resume, an app restart, a crash, a worktree switch, a connection change or an engine round trip. A saved model the connection no longer offers falls back to its default with a notice.
- Claude background commands and agents settle with their real outcome after a reconnect, an app restart, a compaction or a reused task ID, and a repeated notification no longer starts an extra follow-up turn.

## [0.0.112] - 2026-11-29

### Added

- The sidebar shows a badge with the number of agents and commands still working in the background, including after the parent turn finishes.
- Running background work whose card has scrolled out of view stays visible in a compact stack pinned in the transcript. Each row jumps to its card, and the stack can be folded to a chip.

### Fixed

- After switching a session's engine, the background task list follows the new engine, and the sidebar no longer shows a false running dot.
- Stopping a turn while a Claude agent or command runs in the foreground no longer grows memory over a long session.
- A Claude agent moved to the background after its turn stopped keeps its card, count and final outcome, including after a reconnect or an app restart.
- A late background notification is still recognised after many other tasks finish, so its follow-up turn is shown.
- Background task titles and output hints no longer rescan the whole transcript on every new message.

Thanks to @gaou-piou for the background agent badge (#96) and the running stack (#102).

## [0.0.111] - 2026-11-24

### Added

- Claude sessions show running background tasks in the composer. The task panel opens beside its button, lists each task with its status and opens a task's output directly, without picking a file.
- Claude subagent cards (Explore and others) show their latest activity while running without expanding the card, and can open the subagent's full transcript.

### Changed

- Codex CLI 0.172.0 is supported and is now the recommended version.

### Fixed

- A Claude turn that receives a second background notification while it runs no longer ends with a false agent error; the final answer is shown.
- Sessions API settings group token details under Advanced and show the service status beside its switch. Session access, peer projects and tool cards avoid repeated warnings.
- Long session titles and Codex import previews keep emoji intact at the truncation boundary.
- The sidebar keeps a session spinner visible while its child agents are working, including after the parent turn finishes.
- Claude sessions can set a supported effort level on the start screen, including when using the CLI default model. The selection applies to the first prompt.
- Stable Codex CLI versions newer than the tested range can start sessions, orchestrate agents, and install or upgrade normally. Settings shows the tested range. The minimum remains 0.144.0.
## [0.0.110] - 2026-11-23

### Changed

- Newer Z.AI (GLM-5.3 and later), MiniMax (M3.x Flash) and DeepSeek (Pro/Flash) models that AnyCode does not list yet now get the effort picker, and their effort and thinking settings are sent. AnyCode's own model entry, reasoning details reported by the provider and your explicit settings still take priority.
- Native subagents can use Code Mode when it is enabled in Settings and their tool list allows it.

## [0.0.109] - 2026-11-23

### Added

- GLM-5.4 in the Z.AI model list, with reasoning effort (low, high, max), image input and a 1M context. New Z.AI connections now suggest GLM-5.4 first; it is available on the GLM Coding Plan.

## [0.0.108] - 2026-11-23

### Added

- Experimental Code Mode, off by default. Turn it on in Settings → Experimental → Code Mode. When enabled, native sessions can combine several tool calls into one REPL script and receive a short per-message reminder to use it. Subagent sessions, Codex tabs and Claude tabs are not affected, and the reminder never appears in the conversation or in session titles.

## [0.0.107] - 2026-11-22

### Fixed

- Claude sessions show a subagent's report and the reply to it as a normal answer after a long-running command, instead of a false "agent request failed" error. Messages sent afterwards stream live and are marked delivered as soon as Claude takes them, including a message Claude folds into a turn it started on its own.
- The message queue keeps delivery status text and its buttons inside the card.
- The provisional Claude reply indicator sits in the conversation column and matches the conversation style.

## [0.0.106] - 2026-11-22

### Fixed

- Skill import finds skills installed as symlinks in `~/.claude/skills`, `~/.codex/skills` and `~/.zcode/skills`. A skill folder reachable from several of these catalogs is listed once.

## [0.0.105] - 2026-11-21

### Fixed

- Project menus in the sidebar fit within the window when opened near its lower edge.
- Markdown cards offer to open a file in its external application when the file is outside the workspace. The confirmation shows the selected path.
- Claude reports when a model requires usage credits. The context popover refreshes available subscription limits after a turn.
- Claude sessions show background tasks in the session header and record replies triggered by task completion in the conversation.
- The Sessions API stdio bridge allows long result polls to finish.

### Changed

- Settings lets you choose how many agent-opened tabs can be active at once. Idle tabs still count toward the overall open-tab limit.
- The Bash tool description points agents to its built-in timeout.

## [0.0.104] - 2026-11-20

### Added

- Agent cards in Claude sessions show the subagent’s activity as it runs, including after the parent turn finishes.

### Fixed

- Reopening a Claude session restores the recorded subagent outcome and activity. Collapsed tool groups show the corresponding status color.
- Reopening a background Agent card shows Unknown when only its launch was recorded. Completed agents keep their recorded status.
- Claude sessions skip routine notices about built-in skills at startup.

### Changed

- AnyCode supports and recommends Codex CLI 0.171.0.

## [0.0.103] - 2026-11-18

### Added

- Rename tasks in the sidebar and command palette, with an option to restore automatic titles.
- Claude session slash menus suggest custom commands from enabled `.claude/commands` sources.

### Changed

- Codex CLI 0.170 is supported (supported range is now `>=0.144.0 <0.171.0`), and AnyCode now recommends installing 0.170.0.

### Fixed

- Starting AnyCode while another AnyCode window or the CLI upgrades the same database no longer fails on launch.

## [0.0.102] - 2026-11-14

### Changed

- Codex sign-in uses a one-time code by default: Add account shows the code right away, "Sign in with a code" is the main button, and browser sign-in remains as the alternative. Signing in from Add account no longer locks the rest of the account list.
- Codex CLI 0.168 and 0.169 are supported (supported range is now `>=0.144.0 <0.170.0`), and AnyCode now installs 0.169.0.

### Fixed

- Codex accounts no longer show "Error" on a slow network: the account check now waits long enough for Codex's own network calls (account, model list) on both older and current Codex versions, the usage-limits read now runs alongside the model list instead of after it, and a timeout now says that Codex or the network was slow. This also unblocks new Codex sessions that were refused while the check kept failing.
- The one-time code in a Codex account card now sits on its own line inside the card with the code clearly visible; action buttons stay inside the card at any width, and the waiting text matches the sign-in method in use.

## [0.0.101] - 2026-11-13

### Fixed

- Session access menu and Sessions API wording: the project switch is called "Allow agents to open tasks here" everywhere (refusal texts, Settings, menu), the Enable button shows a failed save, the help tooltip no longer covers the rows below it, the handle hint and error are plain English, "Manage projects…" names what it manages, the folder row stays on one line, and the Peer projects dialog can enable native session access for this folder. A `create_session` firstMessage refusal now names the new tab's ids. The migration of the old folder list no longer loses its list when settings.json cannot be read or the state file cannot be written, and handles a removed worktree.
- UI polish: clearer subagent turn-limit hint, project menu reason on its own line, invalid tool input shows the failing message instead of raw JSON, the built-in skills note no longer repeats on every card, over-long session titles end at a word boundary with an ellipsis, no stray focus line in the Extensions panel.

## [0.0.100] - 2026-11-12

### Changed

- Sessions API access is now decided by two switches: the project's "Allow agents to open tasks here" and the session's own switch, so agents need the project switch on as well. The separate Allowed folders setting is gone. On first start the folders you had listed (a worktree folder counts as its project) are switched on as projects; with an empty list, the project of each session shared at that moment is switched on. This also lets agents open tasks there, so switch a project off if you do not want that. A listed folder that is missing, or a session that cannot be found, is retried on the next starts.
- Sessions API refusals now say why: `not_found`, `not_exposed` (the session's switch is off) or `project_not_enabled`. A shared session whose project is off says so in its environment menu, with an Enable button.

### Fixed

- A subagent row no longer looks finished while the child session is running again or waiting for a permission; it shows as running and counts in the roster, and shows the new outcome once the child goes idle.
- A queued system report chip in the composer keeps its message text visible (badges wrap instead of squeezing it out), shows the full text on hover, and says "delivered after this turn" while pending instead of a failure-sounding warning.
- Rendered Markdown in the preview dock no longer blanks to "Preview hidden" when a popover or menu opens, and screenshots of it work while one is open. Web previews still hide behind overlays.
- The OpenCode Go subscription usage block on the connection tile now uses the same smaller, dimmer text as the other providers' quota line.

## [0.0.99] - 2026-11-12

### Fixed

- A Bash command that starts a background job without redirecting its output, for example `cd app && npm start &`, no longer hangs until the Bash timeout. The call returns once the shell exits and the background job keeps running. A timed-out or cancelled command now shows the last lines of its output.

## [0.0.98] - 2026-11-10

### Changed

- Bash commands run under `bash` when it is available (otherwise `sh`, as before), and the Bash tool describes its shell behaviour and timeout handling more clearly. `BASH_ENV` is not passed to commands.

### Fixed

- A model stream that goes quiet after it has started writing output, for example while writing a large file in one tool call, gets a longer pause before it counts as stalled, and a stall is replayed at most once. A stall error now suggests writing large files in parts.
- In headless runs with JSON or stream-JSON output, a response that breaks after some text but before any tool call is retried instead of ending the run; the partial text is not kept.
- A response cut off by the output token limit is continued up to two times in a row instead of ending the turn as complete. If the limit is still hit, the run ends with an error that names the cutoff, and a subagent keeps all of its text across continuations.

## [0.0.97] - 2026-11-10

### Changed

- Child agents use their model’s full context window again instead of a fixed 128,000-token cap. To set a limit, use Settings → Tools → Context window (subagents), `tools.subagentContextWindowTokens`, or `ANYCODE_SUBAGENT_CONTEXT_WINDOW`.

## [0.0.96] - 2026-11-10

### Added

- The Sessions API reports when a session is parked waiting for the network: `get_session_status` and `list_sessions` show `waiting_network` with a `networkWait` summary (source, start, deadline and failure code) that disappears when the last wait ends.

### Changed

- Session access lists peers in a separate dialog instead of inline in the environment menu, with one reason line per state and short descriptions whose explanations moved into tooltips.
- Failed background agents keep a short failure line with the full reason in the tooltip, stop their clock, and can be dismissed from the composer strip.
- When a managed worktree child's host reports at startup that it must move into the child's own checkout, AnyCode restarts the host once in that checkout instead of failing the child. If the old host does not stop or the restart fails, the row ends as failed and the checkout and branch are kept for inspection.

### Fixed

- Messages from a parent to a running Core child and text typed in a running Core child's pane are now inserted at the child's next safe point in the same turn instead of waiting for the next turn. The Sessions API can steer a running Core session the same way with `mode: steer`; the message status reports whether the text was inserted at that point or delivered as the next turn, and a steer that was not yet inserted when the turn is stopped is rejected.

## [0.0.95] - 2026-11-09

### Changed

- Native session peers are now on by default on macOS and Linux, packaged builds included, so Core, Claude and Codex sessions can message and open each other without a development flag. Set `ANYCODE_NATIVE_SESSIONS_ENABLED=0` to turn them off. Windows keeps them off unless `ANYCODE_NATIVE_SESSIONS_ENABLED=1` is set.

### Fixed

- The z.ai coding plan's OpenAI-compatible endpoint now has its own catalog entry, so GLM models such as `glm-5.3-flash` get their real context window instead of a 32k fallback, and the selected reasoning effort is sent.
- The output reserve now takes at most 25% of the context window when the input budget is computed, and a model the catalog does not know defaults to a 128k window instead of 8k.
- Factual reasoning summaries are no longer truncated or rejected for exceeding their target length. Short reasoning is kept as written without a summarising call, and a failed summary falls back to the original reasoning.

## [0.0.94] - 2026-11-08

### Added
- Claude and Codex sessions can now message and open other sessions on any engine with native session peers, under the same approval rules as Core sessions. Read-only presets stay refused, and a restored Orchestrate tab regains peer access without being reopened.

## [0.0.93] - 2026-11-08

### Changed
- Account sources explain preview failures, keep bindings when switching to a compatible transport, show setup hints, and list model prices after approval.
- The Codex speed control in the composer is now a lightning toggle that shows ×1.5 when Fast is on.
- OpenCode Go connections now default to MiniMax M3.1 Flash, and the fallback notice explains why a saved model was replaced.

### Fixed
- Account source previews stay valid when unrelated credentials or plugin settings change, and idle sources no longer wake up unnecessarily.
- Switching or creating-and-switching a branch in a worktree managed by AnyCode
  is now refused by the app itself, not only hidden in the interface.
- Switching back to a session restores its scroll position, the transcript keeps following new output while it grows, and the minimap highlights the last turn when you are at the bottom.
- Native sessions on Anthropic-compatible connections can read images with
  image-capable models.
- The macOS app icon now has rounded transparent corners and the standard
  size and margin, instead of a square icon with black corners.

## [0.0.92] - 2026-11-08

### Changed
- The **Child worktrees** popover is shorter: the switch, two lines on what a
  child checkout is, and a link to the guide for reviewing and merging its work.

### Fixed
- Crowded session headers: the **Child worktrees** label stays inside its
  button, long folder and branch names shorten instead of pushing other
  controls, and Git counters hide on narrow headers instead of overlapping
  the icons next to them.
- Header menus (workspace and **Child worktrees**) stay inside the window
  instead of running past its edge.

## [0.0.91] - 2026-11-08

### Added

- Connection icons in the model picker and the composer model chip, with an editable monogram and color for each connection.
- A complete user guide with a getting-started page, an index and references for connections, permissions, extensions, workflows and sessions. The built-in setup skill shares it with Native and engine tabs; external tools can read it through `skills/anycode-setup/SKILL.md` and `llms.txt`.

### Changed

- Top-level interactive sessions no longer have a turn limit unless `tools.maxTurns` is set, and the 200-turn ceiling for agents is gone: any positive turn limit is applied as configured.
- Default agent turn budgets are higher: 150 for subagents; 100 for planners, 300 for executors and 150 for reviewers; learned budgets range from 60 to 400.
- Subagents work within a 128k-token context window and 10 KB of Bash output per call, and one turn can start at most four new subagents.
- The Extensions panel keeps its position when you hover rows, switches categories only on click, and shows compact rows with clearer saved-configuration notes.

### Fixed

- Subagents without an explicit model use the parent's model, and a continued subagent keeps its turn budget.
- Open settings and connection edits stay open when a newly available engine moves the app past the welcome screen.
- A sent message no longer stays in the queue, and the queue no longer reports a false "turn was cancelled/failed" pause; a message that returns to the queue says why.
- A saved turn limit of zero or another invalid value is ignored on load instead of resetting all settings.

## [0.0.90] - 2026-11-07

### Changed

- The environment menu shows worktrees, risky access and the parent session of a delegated worktree, keeps AnyCode-managed worktree branches fixed, and moves diagnostics export to the bottom of the menu.

## [0.0.89] - 2026-11-07

### Changed

- Branch search and creation are available in the environment menu with ⇧⌘B; language servers and hooks moved to the Extensions panel.

### Fixed

- Claude’s pre-session model pickers remember the live catalog for the current account and CLI, with versioned fallback choices including Fable; model selection prefers ordinary context when the account offers both ordinary and 1M variants.

## [0.0.88] - 2026-11-07

### Added

- Parent sessions can place new Core session children in separate Git checkouts, with copyable recovery details and conservative cleanup; this separates working folders, not security permissions.
- Root Claude and Codex tabs can use three built-in AnyCode setup and browser skills, switchable in Settings → Skills for the next launch. If a CLI cannot load them, the session starts without them; recognition and model use depend on CLI compatibility.

## [0.0.87] - 2026-11-07

### Added

- Experimental native session peers let Core root sessions discover peers, exchange messages, open independent tabs, receive bounded replies and inspect file activity evidence, with per-project access controls and explicit folder grants. The native sessions flag is off by default and available only in development builds; Claude/Codex peer mutations remain unavailable.

### Changed

- Claude and Codex roots can list safe API connection and model metadata alongside their native route, and select an API connection for unpinned Core children; ambiguous selectors and pinned routes are refused.

### Fixed

- Sessions API retains known session and tab ids after interrupted first-message delivery and reports unconfirmed receipt as unknown without exposing internal data.

## [0.0.86] - 2026-11-07

### Changed

- Auto reasoning replay retries once without input reasoning when the provider rejects it, with a transcript notice. Connection settings restore remembered reasoning replay rejections for the matching endpoint and model, show the Auto-off state, and clear it when On is saved.
- Reasoning replay is now on by default for Anthropic Messages and Chat Completions connections, including custom endpoints and OpenCode Go, and for original encrypted reasoning on Responses. Responses text-only reasoning has no documented replay form.
- Reasoning replay can be enabled or disabled separately for each model, including catalog connections.
- Refined compaction indicators and kept proxy checks neutral when a shell override bypasses the proxy.
- First-run subscription setup keeps the key, model and Connect action together, with pricing and tuning under Advanced.

### Fixed

- Responses gateway streams preserve initial answer and reasoning segments carried in content parts and no longer create empty answer bubbles.
- Native provider errors show sanitized provider explanations, and OpenCode Go output limits stay above zero.
- Claude sessions correctly apply reasoning effort when opened through the Sessions API or changed in a tab, and cost no longer breaks when cached-input usage is missing.
- OpenCode Go checks verify keys without generating tokens, explain unexpected responses, and discard stale results after connection changes; other providers explain unavailable checks, and settings errors hide internal details.
- Plugin account sources no longer cause plugin grants and update preferences to be lost when settings are opened and saved by 0.0.77.
- Claude restart recovery keeps unsent messages unique and durable across restarts, and Responses stream diagnostics keep startup details.
- Plugin and MCP panels show accurate trust labels, unreadable-scope origins and no duplicate diagnostics.

## [0.0.85] - 2026-11-06

### Fixed

- Messages sent as Claude finishes a reply stay pending and run automatically in the next turn, without duplicate message bubbles.
- Claude sessions resume automatically after an idle process exit; failed recovery preserves unsent messages and explains how to restart.
- Compaction shows animated dots while running, with a static ellipsis when reduced motion is preferred.
- Successful proxy connection checks show a success notice; bypassed checks stay neutral, and target HTTP responses no longer look like connection failures.

## [0.0.84] - 2026-11-06

### Changed

- Pending child reports survive session restarts and are retried after orchestration transitions.

## [0.0.83] - 2026-11-06

### Added

- A session Extensions menu in the header shows MCP servers, plugins, skills and language servers for the current session, lets you switch MCP servers, skills and plugins on or off, and opens the matching Settings pane or config file.

### Changed

- Subagents now start in the background by default on desktop and deliver their reports in a new turn. Explicit session calls also run in the background; select the inline tier or set detach to false when you need to wait for a result.

## [0.0.82] - 2026-11-06

### Fixed

- Update downloads show a progress bar with a whole-number percentage and downloaded size.
- On Windows, applying an update no longer opens the setup wizard; the app restarts on the new version by itself.

## [0.0.81] - 2026-11-06

### Fixed

- A continued background subagent no longer stays stuck on "turn 0 · 0 tool calls" in the Subagents pane.

## [0.0.80] - 2026-11-06

### Fixed

- Windows update checks now find the installer (the update feed and the release file use the same name).

## [0.0.79] - 2026-11-06

### Added

- OpenCode Go connections show 5-hour, weekly, and monthly subscription usage with reset times and high-usage warnings.
- Provider icons in connection settings and the welcome screen.
- Codex CLI 0.167.0 is supported.

### Changed

- Connection choices on the welcome screen are now arranged in a single grid.

### Fixed

- The Windows app icon no longer shows black corners around the rounded tile.
- Complete OpenCode Go catalog hints, reference prices, and request limits for supported models.

## [0.0.78] - 2026-11-06

### Added

- Plugins can offer a model catalog and show an employee account budget above Settings. Choose a dedicated gateway connection and approve the source to start syncing.
- Set up OpenCode Go with one connection and choose among its supported models.
- Local crash dumps and diagnostic logs help troubleshoot unexpected app exits.

### Fixed

- Choose a vision model from available models and set its context window separately for each connection.
- Image input settings are now saved separately for each model.
- Label provider rate limits clearly for both header formats.
- Keep connection tiles aligned and show all quota windows.
- Subagent turn settings now apply to orchestration roles, up to the 200-turn limit.
- The context-window popover no longer closes while the pointer travels from the meter to its buttons.
- Fixed OpenCode Go model lists and context limits for each connection. Models now use their supported API and declared usage pricing. Paid Anthropic Messages and Responses routes have been tested with fixtures only, not live.
- Prevented automatic compaction from starting when the conversation is too short to compact.
- Provider request errors now show a sanitized, concise server message when available.

## [0.0.77] — 2026-11-05

### Fixed

- AnyCode no longer writes the tab host's output to a missing console on Windows — the likely cause of the app closing on the first prompt when it is launched from a shortcut.

## [0.0.76] — 2026-11-05

### Security

- Embedded previews no longer grant the whole loopback: a preview opened on a local dev server can reach exactly the `host:port` it was opened with (relative dev-server assets and its WebSocket keep working), while a second loopback port, `127.0.0.1` vs `localhost` spellings, and any other local service are denied for page navigation, redirects, subresources, fetch, and WebSockets alike. Documents loaded from files or remote sites have no loopback access at all, so a remote page can no longer pivot into local services via a navigation or redirect leg; opening a different local target goes through its own open (or an explicit navigate), which re-pins the grant instead of widening it, and navigating the preview away from the dev server drops the grant entirely, so the page that takes over the frame cannot keep reaching it. Preview-to-panel transfers and history navigation are judged by the same rule, and denials stay legible in the preview console.

### Added

- The first-run screen gains three subscription shortcuts — GLM Coding Plan, MiniMax M Plan and Kimi (kimi.com): each opens the API connection form with the provider's template preselected and a link to the provider's own key page, so pasting the subscription key, connecting and landing on the catalog's default model is one stop. The key link only shows while the form still uses the seeded template, and re-clicking a shortcut starts its form over from the template.
- OpenCode Go (a subscription gateway) is available as a provider: two connections, one speaking Anthropic's protocol and one OpenAI-compatible, both sending a per-session marker and an Anycode user-agent with every request so the endpoint sees one stable identity per conversation. The Anthropic-protocol connection suggests the models the endpoint serves on that protocol natively (MiniMax M3, Qwen3.8 Max/Flash, Qwen3.7 Plus, Claude Haiku 5.5), the OpenAI-compatible one leads with Kimi (which the Anthropic-protocol connection lists after its native models, served through the endpoint's translation, not yet confirmed with a live key), and the declared context windows follow the endpoint's own model list.
- An isolated smoke driver exercises the pinned preview loopback grant end to end against throwaway loopback fixtures (`pnpm --filter @anycode/desktop smoke:preview-loopback`), with no provider credentials or model requests.

### Fixed

- The sidebar's default view no longer lets one busy project crowd every other project's folder out of the task list: the recent-tasks page is now counted per project, so each project keeps its newest sessions and stays visible, while "Show all tasks" and search still reach the full history.
- The Agent tool now warns up front, instead of after a failed call, when an agent type needs its own connection and cannot run in the current context.
- Auto-compaction no longer no-ops with "the conversation is too short" on sessions driven by a single prompt: the compaction boundary now falls back to an assistant message when no later user message exists, so the context can shrink instead of growing past the model's window. After repeated failures with the context still above the threshold the turn stops with a clear error instead of running until the provider rejects the request — and so does every later prompt, until the session is restarted or the context is reduced; a manual /compact never feeds that breaker — neither its no-op skip nor a failed attempt (provider error, cancel, empty summary) — and the telemetry `compaction_end` record carries only failure/skip flags, never the error text (engine error messages are arbitrary transport text).

## [0.0.75] — 2026-11-04

### Security

- Privileged IPC is now guarded by sender identity: every `anycode:*` channel answers only the app's main window (and the detached Markdown popout, explicitly allow-listed), and only from the renderer's top frame. Subframes, preview views, and other windows that somehow carry the preload bridge get refused, so a compromised renderer frame or stray window can no longer read settings, secrets, or drive sessions.
- The detached Markdown popout's trust is now narrowed twice: its allow-list entry covers only its own document channels (settings, plugins, secrets and tab control are refused even from its own top frame), and its document calls (read, navigate, reload, move to another container) are bound to the exact preview the window was created for, with its other artifact calls bound to its own tab — a compromised popout renderer can no longer read or steer another tab's preview. The window also releases its IPC access and preview binding the moment it closes. The popout also runs in its own in-memory session (no shared cookies/storage with the main window), gets a reduced preload bridge without the privileged surfaces, and carries the same navigation guard as the main window.

### Added

- Settings → Claude gains a context-window limit: a value there caps the context meter and Claude Code's own auto-compact threshold for every new Claude session, while blank keeps the CLI's own default (a corrupt sibling field in the Claude settings block does not drop it).
- The telegram-remote example plugin can open and close sessions from the chat with `/projects`, `/new` and `/close`, backed by a new read-only `list_agent_projects` Sessions API tool that lists the projects where agents may open tasks. In `/new` the `key:value` flags are recognized only before the message, and the message itself reaches the session verbatim, with line breaks and indentation intact.
- Reasoning-history replay can now be enabled per connection for custom endpoints and vLLM (connection drawer, "Reasoning replay" setting), and a per-provider replay support table is published in the developer documentation. The setting is hidden for transports that cannot replay reasoning (an OpenAI Responses endpoint).
- Z.AI (GLM) connections on a coding-plan key now show their 5-hour and weekly quota windows (percent left, reset time) on the connection card, same as the MiniMax M Plan tile. Pay-as-you-go Z.AI keys are not polled.

### Changed

- BrowserEval is now described honestly everywhere (tool description, approval dialogs, Full browser access prompts, docs): it runs arbitrary JavaScript in the preview page and can read that page's cookies and storage and anything else the page can see, including values typed into its fields, while HttpOnly cookies, other partitions and OS or browser-stored credentials stay out of reach; the old keyword blocklist, which was not a real security boundary, was removed. BrowserEval now asks on every call — in every session mode (including YOLO), with Full browser access on, and even when an older always-allow rule for it exists; new such rules can no longer be saved from the approval prompt.
- Page-initiated downloads in embedded previews are now cancelled by default and reported in the preview console.
- Preview sessions now deny all permission checks, device access (HID/USB/serial), and screen capture in addition to the existing permission-request deny, consistently for both the panel and pop-out windows. Full-screen, pointer-lock, and DRM (media key system) requests are denied the same way.
- Browser results (read, snapshot, console, eval) now state the preview URL and id and carry an explicit untrusted-data boundary in the text models see, so page-controlled output stays attributable across native, Codex and Claude tabs.

### Fixed

- Roles settings: one "Save roles" no longer leaves the pane marked as unsaved (leaving the section asked "Discard unsaved roles?" right after a successful save). The profile actions are a real popover menu with keyboard support, Delete is styled as the dangerous action, profile names are edited in a compact form with a clear heading, long profile and model names truncate with a full-text tooltip, role rows wrap instead of overlapping, and the roles pane shows whether a project uses the global profile or its own override.
- Roles settings: Escape in the profile actions menu, and dismissing or confirming its Delete dialog, return keyboard focus to the `⋯` trigger instead of losing it; menu item labels align to the left like other menu rows, the arrow keys skip disabled items so the menu never goes dead, and Escape closes the menu even while a save is in flight without cancelling the running turn.
- Fixed the sidebar and command palette while opening a saved session: the history row now stays visible as a non-clickable "Opening…" placeholder until the new tab appears, then folds into it — the session no longer vanishes during a slow open, flickers on a refusal, or shows twice when the opened tab's host dies before it is ready; with several sessions opening at once each binds only its own tab, and Up/Down navigation skips the inert rows.
- The Codex composer's Orchestrate control is now a compact icon toggle (on the start screen and in the session footer, with the same icon on the mode-menu row and the session header badge) instead of a text chip that wrapped to two lines and pushed ink under the neighbouring chips. The chip row keeps one fixed height at any window width: labels truncate with an ellipsis (full text stays on hover) instead of wrapping or overlapping.
- Fixed the model pill in the composer footer sliding under the context meter in narrow windows and panes: the footer's left group now shrinks to the space it actually has, truncating the model name (full name stays on hover) instead of overlapping the context indicator. The Codex speed chip truncates the same way inside its own border, and pill labels keep a short readable stub instead of collapsing to an empty chevron.
- Orchestrate no longer dead-ends a restricted role (planner, reviewer, explore) on a native engine fallback it cannot enforce: the refusal names the role and explains the fix in Settings → Roles, and the preset toast during orchestration says to turn Orchestrate off first.
- Engine-restriction refusals now name the right fix for the profile's actual owner: a role configured only in Settings → Roles is no longer told to edit a profile file that does not exist, and a workflow step on a role claimed by a profile file points at that file (whose engine line outranks role settings) instead of at Settings.

## [0.0.74] — 2026-11-04

### Fixed

- Fixed conversations from different tabs overlapping in one pane: after switching tabs (or after an agent opened a new session), messages, progress panels and scroll buttons of other sessions stayed on screen on top of the current one.

## [0.0.73] — 2026-11-04

### Added

- Orchestrate mode for Codex sessions: the Codex tab delegates work to role-based subagents while the parent stays read-only. It is available when the runtime policy can be verified. Turn it on with the `/orchestrate` command; turning it off restores the previous Codex permissions.

## [0.0.72] — 2026-11-03

### Fixed

- Reject planner, reviewer, and explore roles assigned to Codex or Claude in Settings.
- Remove Bash access from inline reviewers.
- Remove Agent and Workflow tools from core child sessions.
- Show the reason when a background agent fails to start.
- Show subagent activity in the dock and allow splitting the active dock tab alongside a preview.
- Keep orchestrated sessions in orchestrate mode and ask before side-effecting actions while allowing local previews.
- Allow more time and retry engine version checks, and report child startup failures immediately without exposing credentials.
- Preserve profile tool and permission restrictions for core child sessions, including delegation through engine bridges and workflows.
- Keep reviewer sessions read-only, including when the parent permits unrestricted commands.
- Block plan-mode Bash commands whose Unicode whitespace could redirect execution to a workspace program.
- Prevent duplicate preview errors after reconnecting, limit console groups, and update background agent buttons efficiently.
- Keep skill and plugin discovery inside isolated temporary profiles.

## [0.0.71] — 2026-11-03

### Added

- Settings can export your provider connections and role profiles to a JSON file without any API keys, and import such a file on another machine or profile. The import shows a preview with the destination URL of every connection and lets you update, copy or skip each entry; a connection whose destination changed is imported as a copy, and you enter its key afterwards.

## [0.0.70] — 2026-11-03

### Added

- A MiniMax subscription connection now shows its remaining five-hour and weekly quota with reset times on its card in Settings. Pay-as-you-go keys are left alone.
- Dropping a file or folder onto the composer inserts its path (relative to the session's workspace when inside it, quoted if it contains spaces). Images are still attached on models that accept them; on models that do not, their path is inserted instead.

### Fixed

- The background-agent row above the composer now refreshes its tool counts right after a burst of tool calls instead of waiting for the next model output.
- Collapsed SubAgent cards no longer let long model or engine names run under the status badge or push the permission button out of view.
- Local previews: file requests from the previous page are blocked while its replacement is loading, and a workspace reached through a symlink loads its files again.
- Rewinding a conversation no longer brings back errors from the turns that were discarded.
- When an agent cannot be started from a session (for example a role bound to its own connection when called inline, or a restricted profile that session delegation cannot honour), the refusal now says what to do instead. Engine child sessions are told that delegation is unavailable to them.

## [0.0.69] — 2026-11-03

### Changed

- Desktop general-purpose subagent calls without a tier now run as child sessions while the parent waits; other profiles stay inline. Move running children to the background individually or together; when session capacity is full, eligible calls use a lightweight inline child.

### Fixed

- Use readable Enter key names in task and permission hints. Refresh Git status when returning to its dock tab.

- Make composer keyboard hints readable and separate them from the model selector.

- Local HTML previews can no longer load files outside their own folder (or workspace), including the app profile and shared temp folders. The restriction follows the preview as it navigates, and a document inside the app profile is never widened by a workspace.

- A session host that keeps crashing now explains common startup failures.

- Keep preview errors visible during noisy logs and retain resource diagnostics and readable collection values.

- Group preview warnings and errors in a collapsible chat row, keeping routine console messages in the preview console.

- Show readable preview console objects in the console panel and browser tools.

- Keep preview console messages available after the debugger detaches.

- Keep background agent action buttons visible when progress text is long.

- Restore terminal turn errors in session transcripts after reopening a session.

- Return the sanitized error in session results when a core turn fails without a completed answer.

## [0.0.68] — 2026-11-03

### Fixed

- Restore compact, right-aligned user messages in conversations.

### Changed

- Softened message text and primary usage statistics in the dark theme for more comfortable reading. Headings and code blocks keep their colours.

## [0.0.67] — 2026-11-03

### Fixed

- Keep suggested write permissions scoped to the workspace for files inside it, and reject broad macOS directory aliases and temporary directories.
- Close OpenRouter reasoning indicators when answers or tool calls begin, and when streams end unexpectedly, including when reasoning replay is disabled.
- Close hidden subagent menus so they cannot intercept shortcuts or hide previews.
- Reopening a preview focuses its dock tab, and closing a preview selects the adjacent tab consistently.
- Keep dock panel state when switching tabs, and update preview tab titles as they change.
- Closing the Review dock tab or using its close shortcut now works.

## [0.0.66] — 2026-11-03

### Fixed

- Always-allow write rules can use a scoped absolute path mask outside the workspace. Path aliases and new directories are handled consistently, and broad system and home scopes are rejected.
- Prevent external pages from replacing the main application window or opening uncontrolled child windows.
- Model previews for new connections use the provider endpoint and selected proxy, including for loopback endpoints.
- Folder trust and agent-opened tasks now require an existing directory and stop if a symlink changes its target during confirmation.
- Folders without project settings can now be trusted when enabling agent-opened tasks. Invalid trust records no longer hide other remembered folders.
- Preserve signed OpenRouter reasoning blocks and empty reasoning details when continuing conversations.
- Preserve separate OpenRouter reasoning blocks in streams and count their replayed payloads when checking context limits.
- Preserve OpenRouter reasoning across model steps when the upstream provider supports replay.
- Codex turn failures now show classified errors and validated usage-limit retry times without exposing server details. Completed answers remain available after a later error.

### Changed

- Dialogs and utility panels use the same visual style as the main window.
- Settings use the same look as the main window.
- New always-allow write rules must use an absolute path mask; relative patterns such as `src/**` can no longer be added (existing ones keep working inside the workspace).

## [0.0.65] — 2026-11-02

### Added

- The model can list configured connections and their models without keys or URLs, and route a subagent to a chosen connection by its returned id.
- Experimental reasoning-history modes are available through `ANYCODE_REASONING_HISTORY`; they are off by default and do not change behavior unless enabled.

### Changed

- Refined the main window design across the sidebar, conversation, composer, dock tabs and preview headers. Gold is the new default accent alongside Blue, Indigo, Teal and Ember; accent names appear immediately on hover or focus.
- The connection dialog header stays pinned while the form scrolls.

## [0.0.64] — 2026-11-02

### Fixed

- Z.AI (GLM), MiniMax, Xiaomi MiMo and DeepSeek now get their own reasoning back on later requests, in tool loops and across turns, so the model keeps its earlier thinking. Reasoning is sent only to the provider and model that produced it, and reloaded sessions show it as collapsed blocks. Set `ANYCODE_PRESERVE_REASONING=on|off` to override this for supported providers and custom connections (#41).
- Conversation history written by this version cannot be read by older versions.

## [0.0.63] — 2026-11-02

### Changed

- Settings panels and the provider connection editor use the shared UI kit: one look for buttons, fields, switches, badges and notices across Appearance, Network, Codex, Claude, Roles, Subagents, Skills, MCP servers, Plugins, Language servers, Vision, Profile, Shortcuts, Permissions and Sessions API.

### Fixed

- Keyboard use in settings: radio groups no longer change the selection when focused, segmented controls take one Tab stop and move with the arrow keys, and Escape in a menu inside a dialog closes only the menu.

## [0.0.62] — 2026-11-01

### Added

- Choose the accent color (Blue, Gold, Indigo, Teal, Ember) in Settings → Appearance; the choice is saved on this device.

### Changed

- Refreshed the main window with the updated dark and light design palette, sidebar, conversation, composer, and dock.

- Panels that referenced undefined background, border, and radius tokens now use the intended surfaces and corners, slightly changing their appearance.

## [0.0.61] — 2026-11-01

### Changed

- Continue a Codex conversation on another account is available again, and the transfer no longer guesses: a conversation is copied by its exact thread id rather than by a partial match, never published half-written, never opened twice, and two competing transfers of one conversation refuse each other. A settings switch (`codexContinueOnAnotherAccount`, `"off"`) pauses the action if needed. Limit worth knowing: a rollout being written at the same moment by another program can go undetected — the size and modification-time check only narrows that window, it does not close it.
- Redesign provider connection editing with a compact model picker and per-model pricing table.

### Fixed

- Fetching models works again for connections on the system proxy: the request is routed through the system's answer for that endpoint, as it was before the connection editor redesign.
- Continue on another account now refuses rather than guesses: a rollout is matched by its exact thread-id segment (a rollout that merely contained the id could be copied instead), an unreadable sessions folder is reported as such instead of "missing", and two rollouts claiming one thread are refused as ambiguous.
- A continued conversation is no longer published half-written: the copy is written to a temp file, synced and linked into place, and the source is re-checked, so a conversation that changed mid-copy is refused instead of resumed with a truncated tail.
- Prevent continuing a Codex conversation from an existing target copy that may be stale, and retain its session if opening the new tab has an uncertain outcome.
- Preserve shared engine history when deleting one of the sessions that references it.
- Connection editing now protects unsaved changes when closing and keeps disabled price values readable.
- Resuming a session from the command line now checks that the session belongs to the CLI's engine, and reads its history together with the session admission, before the database is migrated.
- The `Agent` tool now describes the catalog `providerId` for `Agent(provider:)`, and its refusal message shows the expected format.

## [0.0.60] — 2026-10-31

### Added

- Show and switch Codex Fast mode per session, including via the Sessions API.
- Fetch model limits and prices from the OpenRouter catalog, use reported usage costs, and pin providers for a connection.
- Show reasoning effort controls for models that advertise the reasoning effort parameter.
- Recognize known models on custom and gateway endpoints, with per-model opt-out and catalog reference prices.

### Changed

- Require a model ID when creating a connection, including custom endpoints.

### Fixed

- Fix Claude session telemetry to include cached and cache-creation input tokens.
- Diagnostics export now requires a new preview when the previous preview expires, so the saved bundle matches the reviewed data.

## [0.0.59] — 2026-10-31

### Fixed

- A connected Claude Code or Codex session keeps reaching AnyCode after the app restarts on a new port with a new token, without reconnecting the MCP client, and an outdated copy of the stdio adapter in the user-data directory is replaced on the next app start.
- `create_session` with `engine: "claude"` no longer silently runs the default model when `model` is a full model id such as `claude-haiku-5-5`: the alias (`haiku`) and the full id now both reach the engine, and the new session is confirmed to be running it before it is shared. A value the account does not offer is refused with `invalid_model` and the list of ids it does offer, for Codex too, instead of quietly falling back to the engine default.
- Xiaomi MiMo models now receive only the chosen effort level, without a thinking budget, so low really reasons less than high. Before, every level sent a budget MiMo ignores, and the model reasoned the same amount whichever level you picked. Measured MiMo levels are low and high; medium, xhigh and max send high, and a session with no level still sends thinking disabled.
- A MiniMax connection without an explicit billing choice now takes its pricing mode from the key type, and an insufficient-balance error from MiniMax explains that the key type may not match the billing mode instead of surfacing as a generic failure.
- The diagnostics preview shown before saving now covers the whole bundle that will be saved, in pages with a clear note of how much is shown, instead of silently cutting off at 8,000 characters.
- The number of redacted secrets in the diagnostics dialog now equals the replacements that actually remain in the saved archive: a replacement swallowed by a later match, and repeated statuses merged into one entry, are no longer counted twice.

## [0.0.58] — 2026-10-31

### Added

- MiniMax is a built-in provider for the international and the China region, with MiniMax-M3.1-Flash and MiniMax-M3 and their context windows. M3.1-Flash has a catalog API rate; M3 has no catalog price yet. Because pay-as-you-go and subscription keys use the same address, a MiniMax connection shows no cost until you choose API rates or a subscription.

### Fixed

- MiniMax-M3.1-Flash now receives only the chosen effort level, without a thinking budget, so low and high really reason less than max. Before, it reasoned at its maximum on every level, including through a custom connection to the MiniMax address.

## [0.0.57] — 2026-10-31

### Fixed

- A custom Anthropic-compatible connection that declares its effort levels now sends the chosen level to the endpoint, so picking low, medium or high actually takes effect instead of the endpoint reasoning at its own maximum.

## [0.0.56] — 2026-10-31

### Added

- The context popover shows average model generation speed for the session and current turn.
- You can turn streaming token-usage requests on or off for each Chat Completions connection in Advanced settings (GitHub #1).
- Xiaomi MiMo pay-as-you-go API is available as a provider (mimo-v2.6-pro and mimo-v2.6-flash, with per-token cost tracking).
- Agent profiles can carry their own permission rules (`permissions.allow` and `permissions.deny` in the profile's frontmatter) for their in-process children, applied on top of the session's rules and never wider than them: a denied command is refused without a prompt, an allowed one runs without a prompt, and everything else keeps the session's normal prompting (GitHub #8).
- A built-in using-subagents skill teaches the model how to delegate: picking the inline or session tier, detach, models, parallel limits, the shared checkout, reading max_turns and other outcomes, and writing a self-contained child prompt; Agent errors now point at it (GitHub #9).
- Settings → Codex marks which account is the default and offers “Make default” on the others; a new session that does not pick an account itself starts on that default instead of your personal `~/.codex` plan, and a Codex subagent runs on the same account as the tab that started it (a Claude or core tab’s Codex subagent uses that default account).
- `create_session` accepts `account` (a Codex profile id or its label) and refuses an unknown or ambiguous one with `invalid_account` plus the candidate list; omitting it uses the default account.
- A session’s context popover names the Codex account it runs on (and whether it is the default).
- The session's Environment menu can export an anonymised diagnostics bundle for THAT session and its subagent sessions (telemetry, tool-call shapes and the host↔main wire log), with a preview before saving; prompts, model output, file paths, hostnames, keys and raw ids are removed, ids are salted per export, and no other session's data is included (GitHub #18).

### Fixed

- The Environment menu's Sessions API, External approvals, handle and Full browser access rows now match the Workspace/Branch/Changes rows: an icon, a title with a readable second line, and the switch or field on the right. Hints are no longer cut off.
- Settings → Sessions API now marks an allowed folder that is missing on disk ("Missing on disk") and explains that it grants nothing until the folder is back; the mark follows the disk while the pane stays open — it appears when a folder disappears and clears when it returns, without a restart or reopening Settings.
- Turn-end footer reads "2 turns · 2m 12s · at 00:02" — the clock time is labelled, so it no longer looks like a second, unit-less duration.
- Long tab titles — single words like paths and filenames as well as multi-word ones — wrap in the session header instead of being cut mid-word by the ellipsis, capped at two lines so any title length still fits the fixed header height.
- The disabled "Remove project from list" sidebar menu item shows its reason ("Close this project's open tasks first.") as visible text instead of a hover-only tooltip.
- Settings → Sessions API explains how sessions become shareable (the session's ⋯ environment menu) rather than only counting them, and the Advanced heading matches the pane's other section labels.
- Settings → Sessions API also says that agents can open new tasks in a project only while that project's "Allow agents to open tasks here" switch (sidebar project ⋯ menu) is on.
- The preview console no longer swallows a page's own warning or error just because its text mentions "Electron Security Warning"; only Electron's internal banner is hidden, so the page's diagnostics reach the transcript.
- The working-row verb rotation no longer shows "Checking…", which stacked on the auto-check toasts; the fourth band reads "Waiting…".
- Notifications no longer cover the message box while they matter most: the toast stack now sits above the composer, clear of Stop, Send and the context meter, at both narrow and wide window sizes.
- Compacting a short conversation now says “Nothing to compact yet — the conversation is too short” once, in the transcript, instead of showing internal jargon twice (a toast on top of the message box and a red row).
- Roles: the global profile selector always offers "Built-in roles", so you can return to the built-in defaults even with a saved profile active; saving from the built-ins now creates a fresh uniquely-named profile instead of overwriting a profile named "default", and deleting the active profile returns to the built-ins.
- Turning Orchestrate on from the mode menu now asks for roles on the first run and the mode chip and session header say "Orchestrate", instead of the chip still reading the permission mode and the click looking like a no-op; skipping that role picker once is enough, so the next Send starts the task instead of asking again.
- Development GUI smoke drivers launch the app with an isolated keychain and the sandbox/GPU switches, so they no longer hang when started from an automation host.
- Flaky test waits under CI load: test waits for tab hosts, channel-echo, Telegram remote and the Claude engine-reap now use event-driven checks with load-tolerant deadlines instead of 1-second defaults and blind sleeps.
- The dock smoke's optional split leg now requires a real split: it focuses the browser preview explicitly first, retries a `split_refused` answer (re-focus → re-check → re-click), and fails both when the refusal persists with the preconditions held and when they never held — a leg that never split can no longer report a passed split or auto-merge.
- Dev automation: every automation HTTP route now answers within a bounded facade deadline instead of hanging forever when the renderer is stuck — a stuck facade call returns a clear 504 `facade_timeout` (seen live on the model-pill pick route). Ordinary routes get 30s; the three genuinely long routes (profile refresh/rebuild, Vision probe) keep deadlines above their own real-work ceilings so legitimate slow passes still complete.
- A finished subagent's card now shows the child's exact tool-call count instead of the last throttled progress number, so a child that ran two commands no longer settles on one.
- Custom (non-catalog) Anthropic-compatible endpoints can now distinguish the xhigh and max thinking levels by their thinking budget, and by the effort value as well when the connection declares both levels; catalog providers and strict endpoints keep their previous request bytes.
- Settings no longer looks like several panes share a destination: each rail icon is unique (Roles, Claude, language servers, plugins and Sessions API), the Plugins header stops saying “not checked” twice, and the session header's background-tasks toggle is no longer a second terminal glyph.
- The Roles preset chips describe the routes actually shown: a persisted Claude/Codex chain with no engine signed in no longer claims “Current connection”, engine routes read “(not connected)”, and disabled presets state what they need instead of explaining only in a hover title.
- The first-run role setup tracks engine readiness live: an engine that signs in while the dialog is open replaces an untouched default, a connection that becomes active reaches the routes, a preset the user picked (or a route the user edited, including an opened Custom model field) is never overwritten, and a readiness answer that arrives out of order no longer replaces a newer one. An engine that is ready is no longer labelled “not connected”.
- The connection drawer's title becomes “Edit connection” once this form creates a connection (a connection appearing from elsewhere does not), the first-run custom-endpoint form stops asking for both a provider name and a nearly identical label, and the model checkbox list is styled and always lists (and ticks) the connection's current model. Ticking a fetched model adds it to the model selector and unticking removes it.
- A saved API key whose storage reports “unavailable” now says the OS keychain is unavailable instead of a bare “stored · unavailable”.
- Clicking a connection tile says it is making the tile the default for new sessions, in the tile's tooltip and as a hint under the grid.
- The Claude engine panel names the cause of a failed version check (the CLI's own error output, with credentials, tokens and account e-mail addresses masked by key name and shape) and points at the binary picker instead of showing only an exit code.
- Advanced connection fields keep a real gutter between fields and hints, and the custom-provider row uses the same text size as the rest of Settings.
- The Tools pane's Adaptive turn budget is a labelled checkbox row instead of a lone centred checkbox, and fallback reordering shows a titled up arrow before the down arrow, with a titled remove control.
- The connection drawer's Advanced section is readable again: fields are spaced, the custom-rate inputs use the drawer's own styling, and a successful save says so. The custom-rates hint now says rates apply to new or reopened sessions.
- The offered model list keeps its order after a save instead of putting the chosen model first.
- A subagent card keeps the model it ran on after you switch the connection's model or reopen the session, instead of showing the connection's current model. Cards recorded before this version keep no model rather than a wrong one.
- Session titles ask for sentence case, so identical first messages stop producing both “ok” and “Reply Exactly Ok”.
- Usage details say “cache not reported by provider” again instead of silently omitting the cache line when the provider sends no cached-token count.
- Claude sessions now explain why an MCP server failed: AnyCode runs the server's own launch command once and shows the spawn error, exit code and a redacted stderr tail in the status, instead of only pointing at `claude mcp list`.
- When several background subagents wait for permission at once, the approval dialog names each subagent and its type, shows which request of how many is on screen, and lets you switch to the next one instead of letting it expire unseen.
- The notice a parent agent gets about a subagent's pending approval now points at the approval dialog it is actually shown in, instead of the subagent's own tab.
- A message the Sessions API could not hand to its session (the delivery stalled right before it was posted) is now shown to that session once its outcome settles, instead of being dropped for the rest of the session's life.
- Editing settings.json or saving a provider while the app is running no longer risks the app picking up the previous model/connection: a settings read that overlaps a save is discarded instead of being applied after it.
- DeepSeek sessions now get a real title after the first turn: the title request leaves room for the model's mandatory thinking instead of spending its whole token budget on it.
- Generation speed in the context popover is measured from the first output token instead of the first stream chunk, so a slow first response no longer shows up as slower generation, and a step that streamed no output shows a dash instead of a made-up rate.
- DeepSeek costs now follow the provider's peak/off-peak tariff: steps outside the peak windows (01:00–04:00 and 06:00–10:00 UTC on weekdays) are estimated at half rate, and the context popover labels its estimate "peak" or "off-peak".
- A step is priced by the moment the model finished, not by when its record is written after tools run, so a response near the peak/off-peak boundary is charged in the right band.
- Choosing No thinking for Xiaomi MiMo models now turns their reasoning off.
- Xiaomi MiMo Token Plan sessions show a pay-as-you-go list-price cost estimate instead of “price unknown”.
- An unknown slash command (`/foo`, `/help`, or a command left doubled in the draft) gets a local “Unknown command” notice instead of being sent to the model as a prompt; absolute paths such as `/tmp`, `/etc` or `/Users` are checked against the filesystem root and still send; a command followed by words (`/foo argument`) and an unknown command typed on the Start screen are answered locally too, so neither opens a session or costs a turn.
- Session titles no longer repeat the instruction verb (“Title a code reading session” becomes “A code reading session”).
- The model chip says “next turn” only after a pick that actually waits for the turn boundary, not for every running turn.
- The document preview's console no longer lists Electron's own security warning as if the page had logged it.
- Model names in the composer footer use the available width instead of being cut off next to empty space.
- Markdown preview tables have framed cells, and the dock tab split control is a proper icon rather than a stray divider glyph.
- The background-tasks and terminal header toggles have distinct icons, and only the current sidebar tab wears the accent bar (other open tabs keep a quieter marker).
- Kimi price records now cite the platform's pricing page (platform.kimi.ai/docs/pricing/chat) instead of the site root, and the newly published Kimi K2.7 Code / K2.7 Code Highspeed / K2.6 rates are included, so those models show a cost estimate instead of “price unknown”.
- `/compact` supports idle Codex sessions and cancellation and updates the context meter from Codex’s replacement estimate and subsequent usage (GitHub #24)
- Hitting a Codex usage limit is now recognised as such: the banner offers “Continue on another account”, which copies the conversation into the chosen account’s own Codex home and opens a new tab resuming the same thread there (the tab that ran out keeps its account); continuing the same thread on an account that already has it open is refused instead of opening it twice.

## [0.0.55] — 2026-10-30

### Added

- Xiaomi MiMo Token Plan is available as a provider (mimo-v2.6-pro and mimo-v2.6-flash; SGP, CN and AMS regions).

## [0.0.54] — 2026-10-30

### Added

- AgentStatus lets a parent inspect its own subagents’ live progress and recent activity, with credentials and secret-bearing lines redacted, across supported parent engines (GitHub #29).
- The conversation-compacted row opens to show the summary that replaced the earlier messages, with a copy button, the prompt that produced it and the summarizing model and duration (GitHub #36).
- Reopening a session shows every compaction it went through, in place: each row keeps its own summary, or — for a compaction that did not happen — its own reason, and the rows survive later compactions instead of disappearing with the history they replaced.
- Rewinding the conversation also removes the compaction rows from the discarded part of it, so their summaries do not come back on the next reconnect or reopen.

### Changed

- Plan mode runs proven read-only Bash commands and pipelines without asking, when each command resolves to a trusted system binary; the checked binary is the one that runs. Git stays denied in plan-mode Bash, since repository config can launch programs; use the Git tool instead (GitHub #30).

### Fixed

- Subagent approval notices can be dismissed, and child approval timers wait while the window is hidden or unfocused (GitHub #32).
- Finished subagent approval notices clear when you continue the parent or visit the child, and paused approval timers retain their remaining time.
- Queued parent messages clear finished subagent approval notices when submitted.
- Switching a session to a provider on another connection asks before it cancels running subagents, naming how many will stop (GitHub #33).
- The right-side dock is resizable again: the drag handle renders as the grid's own 8px column instead of a zero-height strip inside the dock panel (GitHub #31).
- Dock resizing keeps the active pane visible while a split pane is pinned, ignores foreign pointers during the drag, and ends cleanly on pointercancel.

## [0.0.53] — 2026-10-30

### Changed

- Settings shows compact role routes with profile and project controls (GitHub #23).

### Fixed

- Approval dialogs show their expiry countdown and provide recovery when requests expire unanswered.
- Window reloads keep transcript reasoning, turn endings, the active tab and the running timer, and a steer message is shown and sent only once; resumed sessions become active.
- Sessions API lists the same activity state as session status, including approval waits, without waiting for session hosts.
- After switching models, the context indicator counts the system prompt and tools instead of dropping to near zero.
- Background subagents keep their progress, elapsed time and current tool when handed off to the background, and permission requests name the subagent instead of an id.

## [0.0.52] — 2026-10-30

### Added

- Explore agents can read Git history and status using a read-only Git tool (GitHub #22).

### Fixed

- The effort picker saves the level you pick even when it is already shown, and a level the new model does not support is replaced with the nearest one, with a notice.
- A tab whose session host keeps crashing shows why it stopped, and the Sessions API reports the same reason; a missing workspace folder is reported as such.
- Core subagents honor the requested reasoning effort when their model supports it.
- Native session children use their agent profile’s model and instructions by default (GitHub #5).
- A reopened session shows its context indicator and saved spend right away instead of after the next turn.
- Custom endpoints can declare supported reasoning levels and save image input for a new connection (GitHub #2).

## [0.0.51] — 2026-10-29

### Changed

- Codex CLI 0.166.0 is supported.

### Added

- Claude and Codex sessions can change reasoning effort while a turn is running; the choice applies from the next turn (GitHub #25).
- Custom provider connections take token prices per model; each step is priced by its own model's rates (subagents included), and an unpriced custom connection points to its pricing settings (GitHub #20).

### Fixed

- A connection drop while the model is still only reasoning no longer ends the turn: the step is retried within the retry budget and the abandoned reasoning is not shown twice; after visible text or a tool call the turn stops with an honest message instead of a retry counter.
- Provider connections remember separate context windows and reasoning effort for each model; switching models restores their choices, and the unknown-window hint explains the available input budget and opens the matching settings field (GitHub #26).
- On the OpenAI Responses transport, reasoning that a provider streams as `reasoning_text` (for example through a LiteLLM gateway) now appears in the Reasoning block, and a long thinking phase no longer fails with `stream_stalled` while the provider is still sending data (GitHub #27).

## [0.0.50] — 2026-10-29

### Added

- Codex sessions can set their reasoning effort from the model menu, including levels the app-server advertises for models outside the built-in catalog; Sessions API `create_session` accepts `effort` and refuses an unsupported value with `invalid_effort`.

### Fixed

- A missing workspace folder shows an actionable error instead of "Connecting to host…"; starting a task in a deleted folder refuses and keeps the typed message, and the Sessions API answers `folder_not_found` (GitHub #6).
- The first message of a session created through the Sessions API is delivered reliably, and a delivery that fails is reported at its own deadline (GitHub #21).
- MCP servers use the login shell PATH, show startup and configuration failures in Settings, follow every Claude turn and redact inherited credentials from their diagnostics (GitHub #3).
- The transcript tick rail stays clear of message text in narrow panes, including with a side panel open (GitHub #16).
- The Sessions API starts even when a folder in its allowed list was deleted; the other folders keep working, and the folder is allowed again once it is back.
- Sessions API tabs keep their agent handle as the title across restarts and resumes, and agent messages read the same live as after a reload, without the delivery wrapper or a duplicated body.
- The context popover wraps its spend line instead of clipping it, keeps money values on one line, fits short windows and scrolls long turns, tints its usage bar near the limit, and writes cost copy in sentence case.
- The Review panel and the Settings panes keep their layout: two malformed stylesheet comments no longer drop the rules after them.
- Settings → Roles names connections by label, Skip in the first-run role dialog starts the task, new profiles get unique names, Rename works, the save result appears next to "Save roles" and the project picker shows folder names.
- A plugin you turned off is a state, not a problem: no "Problems" line or warning in Settings → MCP, Skills or Subagents. Settings → Sessions API → Advanced shows an allowed project as "On" with a "Turn off" action.
- A failed turn or compaction no longer hides that the host is reconnecting, and a background child's report no longer repeats the word "subagent".
- Test runs no longer touch the developer's own AnyCode profile, sidebar or proxy settings.

## [0.0.49] — 2026-10-28

### Added

- OpenAI connections can opt into implicit 30-minute prompt caching (GitHub #15).

### Changed

- Codex CLI 0.165.0 is supported (supported range now >=0.144.0 <0.166.0).
- The context popover highlights session spending, including subagents, and summarizes the current turn, token usage and cache savings.
- The model catalog includes current GPT-6, Claude 5, GLM, DeepSeek and Kimi models and prices. Retired models remain usable as free text, and GPT-6 requests now include reasoning effort.

### Fixed

- Session agents release the parent promptly, hand off long waits to the background, share one child limit, and expose progress and permission requests in the parent window (GitHub #17).
- Bare slash commands are intercepted on submit, and busy sessions visibly refuse manual compaction (GitHub #14).
- Packaged reload shortcuts are disabled, and renderer reloads preserve task titles, agent-message previews and live task views (GitHub #19).
- The context popover's expandable step list shows only the current turn.
- Session and step costs appear for catalog models with published rates, including DeepSeek; models without published rates show an unknown price.
- Sessions API can close crash-looped tabs, and reports classified causes for refused or crashed session creation.
- Settings → Roles identifies agent profiles that override a configured role and names the file to edit or remove.
- Sessions API primes non-active connections before starting a session and reports preparation failures.
- Orchestrator tabs delegate through configured roles instead of automatically choosing engine-named project profiles.
- Cost rows in the context popover no longer grow a visible scrollbar on Windows and Linux.

## [0.0.46] — 2026-10-27

### Added

- The context popover shows durable per-step and session cost estimates, cache savings, and separate subagent costs. Connections can use custom rates or subscription pricing; unknown prices stay unknown.
- Role profiles can be selected globally or per project, with project-aware first-run setup.

### Changed

- Stale-plan reminders count workspace mutations, with a higher DeepSeek threshold.

### Fixed

- Settings → Roles now shows successful saves in green, identifies each labeled route by provider, and calls the active route “Session’s connection”.
- DeepSeek session titles reject tool-call markup and fall back to the first user message; title requests use low reasoning effort.
- The context popover labels native Claude result costs as turn totals, rather than individual model steps.
- Claude usage snapshots keep reported token totals when cache-write counts are omitted, and subagent cost rollups flag missing child usage, including unattributed native Claude children.
- The Sessions API stdio adapter reloads its endpoint and token after a refused connection or HTTP 401, so it can reconnect after AnyCode restarts or the token changes.
- Agent messages now appear as labeled turns in the conversation minimap.
- Settings → Sessions API step 2 no longer collapses after "Copy config": the step's content (title, agent picker, Copy button, node hint and the "Copied the … config" notice) stays in its column under the step number, and the long `claude mcp add …` command scrolls inside its own box instead of running off the pane.

## [0.0.45] — 2026-10-26

### Changed

- The composer's model/effort pill stays usable while a turn is running (core engine): the pick is accepted, the chip says "next turn", and the change applies from the next turn — the running turn keeps the model it started with.

### Fixed

- A new session on a DeepSeek connection no longer starts at reasoning effort `low`: the model pill and the New Session picker showed the first level of the model's list, while DeepSeek's own default is `high`. The catalog now records each model's documented default effort (DeepSeek `high`, GLM-5.3 `max`), and a session where the user never picked a level both shows and sends it; an explicit pick still wins and persists.
- Sessions API `create_session` no longer ignores `model` for the core engine: it now selects the provider connection to open the tab on (by connection id, its label, `providerId/model`, or a model id that connection offers) and runs that model. An unknown or ambiguous value is refused with `invalid_model` and the text lists the connections; without `model` the active connection is used as before.
- Codex "Sign in with a code" no longer fails instantly for a managed account profile: the device-code request to the Codex server (a real network round trip that takes 0.3–4.7s in practice) was bounded by the 3-second diagnostic timeout, so slower answers looked like a hard sign-in failure and no code was ever shown. A failed Codex sign-in also now says what went wrong instead of only "Sign-in failed. Try again."
- Settings → Roles shows its title and description once: the pane no longer adds a second "Roles" header of its own, and the embedded role editor no longer shows its onboarding header ("Orchestration roles" + "change this later in Settings → Roles").

## [0.0.44] — 2026-10-26

### Added

- Named orchestration role profiles with global and project selection.

- Sessions API: `close_session` closes shared tabs opened by agents, refuses running turns and user-opened tabs, and frees the agent tab limit. Agent-created tabs with a handle keep it as their sidebar title; titles without handles use the message payload instead of the delivery wrapper.

### Changed

- Orchestration roles: choose models from each route’s composer model list in the first-run dialog and Settings → Roles, with default and custom model options.

### Fixed

- OpenAI-compatible servers that don't report prompt caching (e.g. LM Studio) no longer show "Latest cache hit: 0%" — the popover now says "not reported by provider", while providers that do send `cached_tokens` (including a real 0) keep showing actual numbers (GitHub #11).
- Settings → Plugins now shows disabled managed, project and legacy plugins as OFF and lets you turn them back on; re-enabled legacy plugins can run their approved background services (GitHub #13).
- Replace key on a custom endpoint now saves the new key and resets stale health/quota; refusals explain how to retry. Clear key marks the shared endpoint as not needing a key, applying to all its connections (GitHub #10).

## [0.0.43] — 2026-10-26

### Fixed

- The markdown preview renders documents the way GitHub does: a line break inside a paragraph is a soft wrap, not a hard break, and paragraphs, lists and headings get vertical spacing instead of running together. The same spacing fix applies to assistant messages in the chat.

## [0.0.42] — 2026-10-25

### Fixed

- `pnpm test` no longer depends on the developer's own `~/.anycode/config.json`: the core CLI e2e suite now runs every `runCli` drive against an isolated home, so user-scope LSP servers (or any other user config) can't leak into the results.
- With language servers configured, the system prompt now says so in one line — which extensions are covered and that their diagnostics arrive attached to Edit/Write results (with a note that intermediate diagnostics during a multi-file change are expected), so the model no longer answers "no LSP tools" and proposes manual `tsc` runs.
- LSP status panel: a configured server whose binary is missing shows "Not installed" with the catalog's install command instead of a misleading "Not started"/"Crashed" (detection is the Settings pane's existence-only check; nothing is spawned).
- A markdown preview in the right-side dock fills the panel again; it had collapsed to a thin strip (most visible in Source mode).

## [0.0.41] — 2026-10-25

### Added

- Sessions API: `create_session` — an external agent can open a new tab in a project where the sidebar ⋯ switch "Allow agents to open tasks here" is on (off by default, trusted folders only, at most 5 per minute and 8 alive). New tabs are shared immediately and marked "agent". `send_message` schema errors now name the expected fields; `get_session_status` and `get_session_result` now agree on `state`.
- Sessions API: `cancel_turn`, `list_pending_approvals`, `answer_approval` and a per-session External approvals switch (off by default).
- Telegram example: `/stop` and inline Allow/Deny buttons for approvals (needs the session's External approvals switch).
- Claude and Codex tabs get the browser tools (BrowserOpen/Read/Screenshot/Navigate/Snapshot/Click/Type/WaitFor/Console/Eval) through AnyCode's tool bridge, with the same approvals, domain policy and Full browser access switch.

### Changed

- Settings: the side menu is grouped into five sections (General, Models & providers, Agent, Tools & integrations, System); pane ids, deep links (`openSettings(pane)`), search and keyboard navigation are unchanged.
- A transient network outage no longer fails the turn at once: the turn waits in "Waiting for network… · Retry now" (probing the provider every 5 s, backing off to 60 s, and re-probing at once when the OS reports the network back or after sleep) for up to 30 minutes (Settings → Wait for network, `ANYCODE_NETWORK_WAIT_MAX_MS`), and then resumes the same step; Stop still cancels at once. Retry delays show as `0.8 s` instead of `791.1655ms`, and an unreachable-network error (`ENETUNREACH`) counts as transient.
- Settings → Language servers: each catalog server has one Turn on / Turn off button that follows the scope dropdown (User = all projects, a folder = that project) instead of separate "this project" and "all projects" buttons.
- The release self-check now opens every Settings pane in the packaged app and fails if one blanks the window, shows its error fallback or leaves a modal over the window.
- Settings → MCP, Language servers, Skills and Subagents: one scope dropdown (`User · This computer` or a recent folder, with a count chip) replaces the Global/Project switcher. Folders come from your recent sessions and open tabs; folders without an open tab can be edited, and a folder that no longer exists is shown disabled.
- The empty Timeline side panel is gone: the conversation now has a slim
  tick rail on the left edge — one tick per message (from two messages on),
  the current position highlighted — with a hover preview of the query,
  click-to-scroll to that message, and a "Rewind to before this message"
  action wherever a checkpoint exists for that turn.

### Fixed

- A background (detached) child that needs an approval now notifies its parent with the tool and path (commands shown with credentials redacted, and the notice states the answer deadline and is withdrawn once the request settles); an expired approval tells the child not to redo the action through another tool such as a Bash redirect.
- Detached subagents: the parent now gets a notice when a child is about to hit its effective turn budget — the request's own `maxTurns`, else the limit the child host resolved for it (core children only; codex enforces no turn cap and never warns) — with the child's session id, so it can be told to wrap up via `send_to`/`continue_session`. Claude children count model rounds (assistant messages), not host turns, so a long in-turn tool loop still approaches the warning. A turn-limited child's report leads with an explicit "stopped at its TURN LIMIT after N turns" cause (N is the CLI's own model-round count) instead of a bare `failed`. The 10-minute stall notice no longer fires on children that are streaming a long reply or dispatching/running one long tool call — those now count as activity (a running tool call re-reports every 60 s); only a genuinely quiet child still trips it.
- Browser tools in engine tabs: results are clamped to the same byte budget as native tabs (BrowserRead on a big page no longer sends ~200 KB to the model), a resumed Codex session gets the browser tools back instead of silently losing them, the tool schemas declare the same one-of/required constraints the host enforces (no wasted round-trip on e.g. `browser_wait_for{gone:true}`), and in a Codex tab with a text-only model `BrowserScreenshot` is refused like in native tabs instead of attaching an unusable image.
- Sessions API `create_session`: refused attempts no longer consume the 5-per-minute budget (only successful creations count), concurrent calls at the 8-alive cap are serialised so they cannot both open a tab, and a `firstMessage` whose new tab ends up outside the folders list is refused with `not_allowed` (naming the tab ids) instead of silently omitting `messageId`.
- Browser preview: a click or type on a preview that is not painting now fails within seconds with "the preview is not visible; open it in the pane or window and retry" instead of hanging in Running. The pane re-applies its bounds once a page has loaded. The popped-out preview window is titled with the page title (or host) and has "Return to AnyCode" (right-click menu, Cmd/Ctrl+Shift+D, menu bar on Windows/Linux) that puts the preview back into the pane.
- A background subagent you stop from the UI is reported to the parent as stopped by the user (`<cancelled-by>user</cancelled-by>`), so the parent no longer relaunches it as a failure. The report card reads "stopped by you" and the Agent card shows "Cancelled" instead of "Done".
- A new session can be started in Orchestrate mode from the start screen: the mode menu lists an Orchestrate row for AnyCode, and `/orchestrate <task>` in the first-message box starts one (the first-run role picker opens when no roles are set yet).
- Telegram example: stopping the bridge waits for a state write already in flight, so a shutdown no longer makes the process exit with an error, and concurrent state saves queue instead of colliding on the temp file.
- Network wait follow-ups: the connectivity probe now goes through the configured proxy (a proxied connection no longer reports "online" while the model endpoint is unreachable), the first probe fires at once instead of after the 5 s tick, a recovered wait resumes immediately and reads "network back after N s" instead of showing the wait as a pending retry delay, the "Waiting for network…" banner no longer disappears while a second parked stream (e.g. an inline subagent) is still waiting or lingers over "Host process exited" after the host dies.

## [0.0.40] — 2026-10-25

### Fixed

- Settings → Roles no longer locks the whole window: the role editor sits in the page instead of opening as a modal that could not be closed.
- The transcript minimap (the dot rail on the right of the chat) shows the hover preview of each message again; it was clipped by the rail itself.

## [0.0.39] — 2026-10-25

### Added

- Native agents can read the browser console and run JavaScript in the built-in preview (always asks).
- A per-session "Full browser access" switch lets the agent use any website in the preview without asking; off by default, with a default setting in Settings → Permissions.
- Plugins can declare background services (`services` in the manifest): AnyCode
  runs them after you consent to their exact command, supervises restarts, shows
  their state and a plain-text log in Settings → Plugins, and stops them when the
  plugin is disabled or the app quits. Project-folder services wait for the
  folder to be trusted. See the *Services* section of `docs/user/plugins.md`.
- Plugin services can read secrets from Settings → MCP → Secrets with
  `${secret:NAME}` in their `env`. A service whose secret is not set does not
  start and shows the missing name.
- Telegram remote-control example plugin (`examples/telegram-remote`): reach your
  shared sessions from a private Telegram chat. Only an allowlisted user reaches
  a session; tokens are never sent or logged. See `docs/user/remote-control.md`.
- Settings → Sessions API: enable the local MCP for external agents without
  environment variables, choose allowed folders, share sessions one tab at a
  time, copy the Claude Code / Codex config, and regenerate the token. The
  setup skill can walk through it. See `docs/user/sessions-api.md`.
- Tools started by a session (Bash, hooks, the terminal, and the Claude and
  Codex engines) now see `ANYCODE_SESSION_ID`, the same id the Sessions API
  reports, and `ANYCODE_SESSION_WORKSPACE`. Connected MCP servers' `instructions`
  are added to the system prompt, labelled and capped, and only for trusted
  folders. MCP `env` and `headers` accept `${secret:NAME}`, backed by write-only
  secrets in Settings → MCP → Secrets, so a Dock-launched app needs no shell setup.

- Native agents can now operate the built-in preview: navigate, read an accessibility snapshot, click, type and wait; remote origins ask first.
- Sessions API: give a shared session a handle (for example `build-bot`) in the
  session's environment menu. Handles are unique among open sessions, persist
  across restarts, and appear in `list_sessions`.
- Sessions API: `wait_for_result` long-polls until the turn that took a message
  finishes, and returns its answer, `pending`, `rejected` or `unknown`.
- `examples/channel-echo`: a dependency-free example plugin service that turns
  files in an inbox folder into messages for a handle and writes the answers to an
  outbox folder. The author guide is `docs/development/channel-plugins.md`.

### Changed

- Settings → Sessions API is laid out as one short flow: an on/off switch with its status, three steps to connect an agent, and the folder, port, default-sharing and token controls under Advanced.

### Fixed

- Opening Settings → Language servers no longer blanks the whole window; a pane that fails to render now shows an inline error instead of taking down the app.

## [0.0.38] — 2026-10-25

### Added

- Settings → Language servers: a catalog of known language servers with
  Found / Not installed detection (existence check only — nothing is
  installed or executed), a copyable install hint, one-click enable per
  project or for all projects, custom server entries, and the active tab's
  live server status. The Environment menu's "Set up" now opens this pane.
  Changes apply to new sessions; project entries start only after you trust
  the folder. See `docs/user/lsp.md`.

- Settings → Permissions now lists remembered trusted/denied project folders
  with a "Forget" button — forgetting a folder asks again the next time a tab
  opens it. Symlinked and real paths of a folder now share one trust entry,
  and older entries are migrated automatically.

- Orchestrate UI: the permission-mode menu has an Orchestrate row (a tab-level
  toggle, not a sixth mode), and `/orchestrate <task>` submits a task under
  orchestrate. The first run without configured roles opens a role picker with
  presets built from your ready engines and connections ("Claude leads, Codex
  builds", "All Claude", "This connection"); you can edit them or skip. The same
  editor lives in Settings → Roles (`/roles`), with the parallel-children cap.
- Plugin store and Settings → Plugins (`/plugins`): install plugins from the
  signed official channel, an https URL, a file or a folder. Each install shows
  a preview listing the MCP servers the plugin would start, then asks you to
  confirm. Plugins can be enabled, pinned, rolled back or removed, and get
  update checks. Official index signatures, archive hashes and safe extraction
  are verified before anything lands. Until the production signing key exists,
  the official channel shows "not configured". See `docs/user/plugins.md`.
- Plugin manifest v1 groundwork (stage 1 core): plugins can
  declare `displayName`, `publisher`, `author`, `homepage`, `license`, an
  `engines.anycode` compatibility range (a plugin needing a newer AnyCode
  stays installed but inactive, with the reason visible), and a `workflows`
  contribution — plugin workflow presets now sit between your own workflows
  and the bundled ones. A managed plugin store (`state.json` under
  `~/.anycode/plugins`) is discovered alongside hand-dropped plugin folders
  with a tier order (project > official > third-party > local > legacy), and
  plugin-declared MCP servers start only after you approve them, keyed by a
  hash of the servers so any command change needs fresh approval. Existing
  hand-dropped plugins and older manifests keep working unchanged; a boot
  with no plugins is byte-identical.
- Publishing a release now announces it in the Telegram channel — version,
  release notes, and link — when the repo secrets `TELEGRAM_BOT_TOKEN` and
  `TELEGRAM_CHAT_ID` are configured; otherwise the announcement step is
  skipped without failing the release.
- The permission classifier (default off) can now use a model from your
  connections (`permissions.classifier` with `kind:"model"`), extends to
  inline subagents (which classify against your recent messages, never the
  agent's own prompts), and covers Codex/Claude session approval prompts.

### Changed

- Connection drawer: Provider, Label, credentials and Model stay on top; Transport, Max output tokens, Context window, Image input and Proxy move under a collapsed "Advanced" section that opens by itself when a value is set; catalog values show as placeholders, Max output is one Default/8K/16K/32K/Custom control, and long helper text moved into "?" tooltips.

### Fixed

- The app window no longer starts blank: a startup module the window depends
  on failed to load in the v0.0.37 build, which was never published.

- Switching conversation tabs no longer flashes the previous tab's side-panel
  tabs (previews/subagents/git) in the dock for one frame — the dock's tab
  set is now owned by the active conversation tab and re-derived on switch.
- The "provider reported" model note on a subagent card now appears as soon as
  the first response arrives, not only after the run ends, so a mismatched
  model is visible during a long run.
- Workflow steps that use an engine role (claude/codex) now follow the role's
  fallback chain like Agent calls do: a cooling primary hands the step to the
  next healthy entry, or to the parent's model, with a visible notice. Engine
  roles in orchestrate mode also run in the background by default.
- Settings → Language servers no longer reports a server as found when it exists only in the project's node_modules (it would not start), and editing a custom server keeps its hand-written initializationOptions.

### Security

- Plugins: an MCP server a plugin brings stays off until you allow it (also
  when settings are missing), and a changed server asks again; a URL install
  installs exactly the bytes that were checked; plugin skills and agents can no
  longer take the names of built-in ones; plugin index rollback is refused
  across restarts.

- The permission classifier's human context is now strictly human: a child
  session's inputs (the parent agent's spawn prompt and its follow-ups) are
  never treated as your instructions when classifying an ask — an engine child
  classifies with no human context and stays fail-closed, and download-and-run
  pipes (`curl … | node`, `| python`, `| perl`, `| ruby`, `| env`, `| deno`,
  `| bun`) are never auto-decided. Codex command approvals now reach the
  classifier (normalized to the same Bash-shaped check; approvals for input to
  an already-running command are never classified), the classifier stays off
  when an unattended run would fast-deny anyway, and a classifier record that
  pins a connection the session is not running on turns the classifier off
  with a visible notice instead of silently using the session's own
  connection.
- A project folder's own process declarations no longer start on open: project
  MCP servers, hooks, LSP servers and project-plugin MCP servers wait until you
  trust the folder. The desktop app shows a dialog listing the commands (Trust,
  Trust once, Don't trust); the CLI asks at startup. Non-interactive runs skip
  them with a warning; `ANYCODE_TRUST_WORKSPACE=1` trusts one run only. Your
  user-level config is unaffected. This is a behaviour change for existing
  projects: each one asks once, and asks again if its commands change.
- Untrusted folders also keep Claude Code's own project settings and project
  web-search/telemetry settings off: the Claude engine boots with user-only
  setting sources (its `.claude/settings.json`/`.claude/settings.local.json`
  hooks and MCP servers are neither loaded nor able to start), the project
  `webSearch`/`telemetry`/`repoMap` sections wait for trust like MCP/hooks do,
  and `.claude` hook/MCP declarations now appear in the trust dialog so a
  hooks-only folder asks instead of opening silently.

## [0.0.36] — 2026-10-25

### Added

- Built-in `planner`, `executor` and `reviewer` roles for orchestration, each
  with its own turn budget. A same-named profile in `.anycode/agents/` replaces
  the built-in role, and a role claimed by such a profile ignores the `roles`
  settings.
- Orchestrate mode (`/orchestrate <task>`): the tab plans read-only and hands
  work to background child sessions, whose reports arrive as new turns.
  Children run in the permission mode you had before orchestrate (never plan).
  Leaving plan mode, including an approved plan, turns orchestrate off.
- `roles` settings: per role, an ordered fallback chain of engine, connection,
  model and effort. Infrastructure failures (quota, auth, unreachable, unknown
  model) put an entry on cooldown and the next healthy one is used; when the
  whole chain is down, the child runs on the parent's model with a notice. A
  cap on parallel role children (`roles.maxParallelChildren`, default 4) refuses
  extra spawns instead of queueing them.
- Adaptive turn budget, off by default: turn on `tools.adaptiveTurnBudget` in
  Settings (or `ANYCODE_ADAPTIVE_TURN_BUDGET=1`). Subagents then get extra turns
  while their work makes real progress, and the base subagent budget is learned
  from finished tasks that were accepted (completed, or declared done at the
  limit). Your explicit turn limits still win, and the learned value stays within
  fixed bounds.
- Optional permission classifier, off by default (`permissions.classifier`
  in settings). It is consulted only on a Bash call that would otherwise ask
  you, and it can only turn that ask into allow. Its first form runs an
  external command that gets the command line on stdin. Any failure, timeout
  or unclear answer still asks you, and every decision is journaled.
- User documentation in `docs/user/`: configuration files, engines, subagents,
  skills, MCP servers, permissions, proxy, orchestration and troubleshooting. The
  app ships a copy, and `docs/user/README.md` indexes it.
- Built-in `anycode-setup` skill for Native tabs: the model reads your AnyCode
  settings and config, explains which one applies, and proposes the fix. It
  changes nothing without your approval and never prints secrets. It is not
  listed in Settings → Skills; to turn it off, add `anycode-setup` to
  `skills.disabled`, or let a same-name project or user skill replace it.
- While AnyCode's own engine is running a turn, a message you send is delivered
  into that turn between its steps instead of waiting for the next turn. It shows
  as a pending bubble and becomes an ordinary message in the transcript once the
  turn takes it. Messages with images, and turns on the Claude and Codex engines,
  still wait in the queue as before.
- A steer that cannot reach the running turn (you press Stop, the turn ends
  first, or the host refuses it) is moved into the prompt queue for the next turn
  instead of being lost.
- When a turn stops at its turn limit, the transcript offers a Continue button
  that resumes the same task, and a held prompt queue says why it is held (turn
  limit, cancelled, error, or refused) instead of a generic pause.
- Models fetched live from a connection (for example OpenRouter) keep the
  reasoning-effort levels the provider declares, so a reasoning model that is
  not in AnyCode's built-in catalog now gets an effort picker and the effort is
  sent with requests.
- The connection drawer lets you set, per model, whether it accepts images
  (Auto, On or Off). Live model lists from providers that declare input
  modalities fill this in automatically.
- For HTTP providers that report their subscription quota in response headers,
  the connection card shows the remaining quota (and its reset time, when the
  provider reports one), and AnyCode remembers the last value for each
  connection.

### Changed

- Side panels (Markdown and web previews, subagents, Review) share one
  right-hand dock with tabs instead of stacking separate columns, so opening a
  second panel no longer squashes the conversation. The dock has one resizable
  width, keeps the conversation at least 420px wide, and becomes an overlay
  drawer on narrow windows. On wide windows a non-active tab can be split into
  a second pane (not the active tab, and not a web preview). `⌘\` hides and
  shows the dock; `⌘W` closes the active tab. Tab buttons are keyboard
  reachable.
- Language-server and hooks status moved from the header buttons into the
  Environment menu. Each row shows its state with a Details action; a crashed
  language server also gets a Restart action that respawns it.
- Provider requests are retried harder: up to 8 attempts, network outages are
  ridden out for up to 5 minutes, and a stream cut off mid-answer is replayed
  (at most twice) instead of failing the turn. Stop cancels retries at once;
  sign-in errors and exhausted quotas are still not retried.

- The optional `tgrep` Grep backend is stricter: a tgrep answer cut off by the
  output cap is re-run through ripgrep instead of being returned trimmed, tgrep
  gets half the tool timeout so the ripgrep re-check fits in the same budget, and
  a tgrep binary whose searches keep timing out is switched off for the rest of
  the session. The `settings.tools.grepBackend` setting applies to the desktop
  app only; the CLI reads just `ANYCODE_GREP_BACKEND`.

### Fixed

- `Agent(send_to)`, added in 0.0.35, now actually reaches the running child in
  the desktop app (every call failed with "unavailable in this host"), and a
  cancelled turn stops waiting for the delivery at once.
- Switching the engine twice in a row without a message in between keeps the
  conversation: the next engine receives the full imported history, and a
  reload no longer shows an empty transcript. The switch notice now appears in
  the transcript, and a reload after a switch no longer repeats the turns from
  before it.
- A role whose primary model is an engine (Claude or Codex) and whose whole
  route is cooling down no longer runs its session on that dead engine and
  model: it runs on the parent's model, with a notice that names every skipped
  entry and its reason. When only the primary is cooling, the session takes the
  next healthy entry and says so.

### Security

- A proxy URL that contains credentials (and the internal engine proxy
  carriers) is no longer passed to the agent's shell commands, the terminal,
  language servers or `inheritEnv` MCP servers; a credential-less proxy still
  is. Behind an authenticating proxy those tools no longer connect directly:
  a small loopback relay is started on `127.0.0.1` and the children receive
  its credential-free URL instead, so npm/git/curl keep working while the
  password stays out of every child's environment, whichever side exported
  the credential. The Claude/Codex engine tabs and their doctors get the same
  relay URL. A credentialed legacy proxy URL is moved into a proxy profile
  with the password in the vault.

## [0.0.35] — 2026-10-24

### Added
- The built-in `explore` recon subagent can run on a cheaper model: set
  `ANYCODE_EXPLORE_MODEL` (exact model id) and every inline explore child
  defaults to it. An explicit `Agent(model: …)` still wins, and unset keeps
  inheriting the parent's model. If the active connection rejects the
  configured id (unknown, disallowed, or after switching the session to another
  provider), the child falls back to the parent's model and its report carries a
  one-line notice instead of every explore call failing. An explicit disallowed
  `Agent(model: …)` still errors.
- Claude tabs can delegate to AnyCode agent profiles, as Codex tabs already do:
  live subagent cards, background agents (detach) that report back as a new
  turn, and follow-ups (`continue_session`).
- Optional trigram-index backend for the Grep tool: set
  `ANYCODE_GREP_BACKEND=tgrep` (or `settings.tools.grepBackend: "tgrep"`; the
  env var wins, default `rg`) to route Grep through a `tgrep` binary found on
  PATH (`ANYCODE_TGREP_BIN` sets its location). Any failure (missing binary,
  refused daemon, error exit, timeout) silently falls back to ripgrep and then
  the JS path, never to a trimmed result. A zero-match answer is re-checked with
  a fresh ripgrep scan, so a stale index cannot hide a file the agent just wrote.
  `--no-max-filesize` lifts tgrep's 64 MiB cap. AnyCode never starts, stops or
  indexes for tgrep; running `tgrep serve` is up to the user.
- New optional ArchMap tool: scans a TypeScript/JavaScript tree and returns its
  import graph (modules with line counts, import edges with type-only and dynamic
  flags, external package counts). It is off by default; enable it with
  `ANYCODE_ARCHMAP=1` or `"tools": { "archMap": true }` in
  `~/.anycode/settings.json` (the env var wins; new sessions only).
- Permission prompts for shell commands show a command-specific risk note in
  the desktop app and the CLI, and for Codex exec approvals. Wrappers, shells
  and absolute paths always get the full note.
- The CLI has an opt-in `--tui` mode: an interactive terminal composer with
  prompt history and slash-command autocomplete. It needs a terminal and is
  ignored with `--print`.
- Per-step provider usage (input, output and cache tokens) is kept in a
  persistent audit, so it survives an app restart.
- Long conversations get a transcript minimap: a scrubber over your turns, with
  a hover preview of the question, answer and touched files for each turn.
- Images in the transcript show live thumbnails. Clicking one opens an image
  viewer in a modal dialog.
- A `deep-research` workflow example ships in `examples/workflows`.
- The desktop app has a background-task panel for the engine's background
  tasks. Output appears under each task, and the panel stays live while the
  session is idle.
- Claude tabs accept `/compact`, which compacts the conversation on demand.
  Only root tabs can use it, not subagents.
- Artifact previews can stay on top of other windows and reload when the
  previewed file changes, including after atomic saves. The live-reload setting
  is remembered.
- `Agent(send_to)` delivers a follow-up to a running child agent that the current
  session started. A child that is still starting or cancelling refuses it.
- A supervising agent whose detached children have all finished, and whose last
  message has no closing marker, gets an idle reminder from the host instead of
  waiting forever.
- The model is reminded to update a stale todo plan, and the todo panel marks a
  plan that may be out of date.
- Agent profiles can pick their own connection with `connection:` (exact id) or
  `provider:` in frontmatter; the child starts on it. A missing or unavailable
  connection is a spawn error with no silent fallback to the parent's
  connection, and combining either key with `engine:` (or with each other) is
  rejected when the profile is parsed.
- The permission modal proposes a trusted project-runner rule for
  `cd <workspace> && pnpm test|typecheck|build|lint`; only that exact compound
  form is auto-allowed, everything else still asks.
- The number of subagents running at once is configurable; the rest wait in an
  honest "Queued" state on their card and start as soon as a slot frees up.
- A connection's context window can be set per model in the connection drawer
  for models the catalog does not know; it applies only to that model.
- Codex Agent/collab calls appear as subagent cards, and image view, sleep,
  image generation, other collab actions and unrecognized Codex items get
  generic cards instead of being dropped; Codex subagent counters no longer show
  zero tool calls.

### Changed

- A Claude Code tab's agent bridge re-reads profile files before each
  `mcp__anycode__agent` call, so an edited profile body or model applies from the
  next spawn, as it already did for Codex supervisors. Profile names stay fixed
  for the session on both engines.
- A root Claude tab no longer starts Claude Code with its slash commands
  disabled, so a message that starts with `/` is handled by Claude Code itself.
  Subagent sessions keep slash commands disabled.
- A subagent's turn budget extends while it makes progress, such as successful
  Agent or workflow dispatches. A rejected round is no longer reported as
  stalled, and a refusal from the user is reported as a refusal.
- Codex sub-agents whose mode allows workspace edits (edit, auto, yolo), or
  whose edits an always-allow Edit/Write rule covers, apply file changes inside
  the session workspace without asking, as Claude and core sub-agents already
  do. Deletes, renames, and any path outside the workspace still ask.
- Kimi appears once in the provider list as one brand card, with a subscription
  or API mode selector, instead of as two cards.
- Telemetry files are pruned automatically: files older than 180 days, beyond
  20,000 files or beyond 64 MiB are removed, oldest first. Files of open
  sessions and files changed in the last 24 hours are never removed.
- A model the catalog does not know now assumes an 8,192-token context window
  (it previously inherited a 200,000-token default); set the real value in the
  connection drawer. A known model still uses its catalog window. While the
  window is assumed, the context meter shows "≈" and its popover says so.
- Agent profile `effort` aliases and `xhigh` reach Codex and Claude children and
  core subagents.
- The worktree janitor looks at a bounded window of recent sessions (200), while
  worktrees claimed by any live child stay protected.

### Fixed

- Codex that fails with exit 127 when launched from Finder gets a clear verdict
  that names the PATH folders searched, and offers alternate binaries to choose
  from.
- A host restart no longer loses pending reports from detached child agents.
  Root Claude and Codex sessions keep them across restarts.
- On Windows, a Codex sandbox that is not ready now shows a warning instead of
  refusing to start the engine.
- Claude sessions connect the in-band AnyCode MCP server again, and an MCP server
  that fails is shown in the turn.
- A compound Bash command now matches the per-run allow-list when every segment
  of it does.
- A model typed by hand is saved on its connection and shows up in every model
  picker, including when it is entered before the connection exists; fetching
  models merges instead of replacing, and edits to the settings file made
  outside the app are picked up (including ones made during startup).
- A Claude child that dies with a steer queued no longer starts a turn on a dead
  engine; the queued message is rejected and the parent gets the real reason.
- A child that ends with a malformed terminal state no longer hangs its parent.
- Codex starts the model picked on the start screen instead of its default.
- The DeepSeek model list uses the right URL and its catalog is refreshed.
- The provider-switch marker sits at the point of the switch and survives a
  restart.
- Check Connection treats an empty `HTTPS_PROXY` in the shell like the rest of
  the app does.

### Security

- A proxy URL that contains credentials is no longer passed to the agent's shell
  commands, the terminal, language servers or `inheritEnv` MCP servers; a
  credential-less proxy still is. Behind an authenticating proxy those tools reach
  the network through a small loopback relay and receive its credential-free URL,
  so npm, git and curl keep working while the password stays out of every child's
  environment. The Claude and Codex engine tabs and the model connection keep the
  full URL.
- Codex sub-agents in ask mode run untrusted, so their permission requests reach
  AnyCode's permission broker. The mode label now matches that behavior.
- Extra tools requested by a subagent are limited to an allowlist. WebSearch is
  the only one, and only for children that ask for it.
- Always-allow rules no longer authorize writes outside the session workspace.
  Codex file moves and Claude notebook edits also no longer ride a blanket write
  rule.
- Codex sub-agents no longer have `/tmp` or `$TMPDIR` among their writable
  sandbox roots. Each gets a private temp directory.

## [0.0.34] — 2026-10-10

### Added

- Tab and child-session limits are configurable in Settings (20 open tabs by
  default); the header shows the session path and the engine glyph, and the
  workspace path stays on one line.
- A message sent to a running child is shown as queued ("Queued — delivered
  after this turn") and enters the transcript when its turn starts.
- A path in chat becomes a link when it is unique inside the workspace.
- Transcript rows show when they happened: user messages, background-agent
  reports and turn ends carry a time (the date too when not today).
- A stalled subagent says so on its card ("stalled · silent 4m" or "waiting for
  approval") until it shows a sign of life or ends.
- An inline subagent card names the model and engine it inherited from its
  parent, marked "(inherited)".
- The Subagents panel names the workspace it scanned, and an empty project
  scope says where it looked.
- The MCP pane has Add server and Import text buttons, a clear empty state, and
  a search that says when nothing matched; without an open project the form
  defaults to user scope.
- An empty model menu offers an Add connection button that opens Settings →
  Provider.
- Codex command approvals are risk-classified by the Bash classifier and honor
  Bash allow rules.
- A subagent that reaches its turn limit returns a wrap-up report; a failed
  wrap-up is marked instead of passing silently.
- A refused turn-ceiling extension leaves a telemetry record with its reason,
  and the recognizer Probe button writes vision-probe telemetry when telemetry
  is on.

### Changed

- Codex patch releases and versions above the supported range are allowed with
  a visible warning instead of being refused.
- The Codex version manifest refreshes periodically and before any version
  refusal, and a cached ready verdict is re-checked when the binary changes.
- Device-code sign-in offers Open page / Copy link instead of opening the
  browser by itself, in one compact row.
- The start screen says a project is needed to send, and Enter opens the
  picker.
- The sidebar session list shows 50 sessions by default, is ordered by last
  activity and refreshes only when the set of sessions changes.
- A connection tile no longer presents an old health reading as current; a
  stale one reads Unchecked.
- A child session rides out a network outage (up to 180 s of retries) instead
  of dying after about 50 s.

### Fixed

- Upgrading AnyCode also upgrades a previously managed Codex CLI install to
  the manifest-recommended version, so account model catalogs refresh after an
  app update; explicitly chosen external Codex binaries are kept.
- Opening a Codex tab that is not ready says why (signed out, update required,
  not installed, or a refused binary path) instead of always asking to sign in.
- Requests to providers made by the app itself now honor the connection's
  proxy.
- AnyCode MCP servers are forwarded to Claude and Codex engine sessions.
- A profile's turn budget reaches engine session children.
- A turn the Claude CLI starts on its own is absorbed, and your next prompt
  waits for it instead of killing the session.
- Stop during a long Claude CLI command ends as a cancellation with an
  explanation, not a faceless error.
- The Claude engine refreshes the context meter mid-turn, so long child turns
  show it.
- Codex tool items are counted once, including completed-only and snake_case
  shapes.
- Workflow steps with an engine profile run through the session tier instead of
  failing instantly.
- A linked-worktree session also loads project agent profiles from the main
  checkout.
- Subagent end records carry the model, response model and engine on session
  and engine routes.
- A live recognizer fallback picks up key rotation and custom base URL edits.
- A keyless custom connection opens a tab, and readiness agrees with the host.
- A workflow precheck no longer writes an uncapped payload.
- A read-only child history no longer offers onboarding chips that type into
  the parent's composer.
- Continue-session hints name the child session id, and the panel shows one row
  per child.

## [0.0.33] — 2026-10-09

### Changed

- Codex CLI 0.162.x is supported and is now the version AnyCode installs.
- Deleting a task, deleting old tasks and closing a tab with a running turn ask
  for confirmation in AnyCode's own dialog (a red Delete / Close tab button,
  Cancel focused, Esc cancels) instead of the system dialog that froze the
  window.
- The update banner can be closed; it comes back for a newer version or once
  the update is downloaded.
- A subagent's output per turn is capped at 32k tokens, about what its 100 KB
  report can carry, so long reports no longer pay for text that is thrown
  away.
- Background agent rows keep their own tool-call and turn counts after you
  open them, settle on their real outcome, and turn footers show how long the
  turn took, with seconds.

### Fixed

- A subagent whose last turn was cut by the output-token limit is reported as
  truncated, never as a success, including background agents.
- A subagent that reports its work finished on its last allowed turn is no
  longer reported as out of turns.
- A background agent report longer than 16k characters says which file holds
  the full text.
- The tokens of a subagent's final wrap-up call are counted in telemetry.
- One unreadable or oversized newest telemetry file no longer blanks the
  Profile panel: older history is shown with a note about the skipped file.
- The automation API's `/wait` can wait for the `compacting` turn status.

## [0.0.32] — 2026-10-08

### Added

- A Codex supervisor can start an AnyCode subagent in the background
  (`anycode_agent` with `detach: true`): its turn ends immediately and the
  subagent's report starts the supervisor's next turn, so it no longer holds a
  turn open polling while GLM works.
- The supervisor can send defects back to the same subagent
  (`continue_session`): the finished child resumes with its own history and
  gets the follow-up as its next message, instead of a fresh child starting
  over.
- A parent tab shows a strip of its running background agents with Open and
  Stop, and a detached Agent card reads Dispatched/Running instead of looking
  finished.
- An agent profile can pin its children's reasoning effort with an `effort:`
  frontmatter key (`off`, `low`, `medium`, `high`, `max`).
- Telemetry records the provider-reported prompt-cache hits, and the profile
  statistics keep a token-weighted cache hit rate per day and overall.

### Changed

- Codex CLI 0.161.x is supported and is now the version AnyCode installs; a
  request to type into an already running command is labeled as such in the
  approval prompt.
- GLM-5.x sessions budget their context at 300k tokens instead of the
  advertised 1M; past that point quality degrades before compaction would
  start.
- A background agent's report reaches its parent in full up to 16k characters
  (was 2k), so a plan or a review is no longer cut mid-section.

### Fixed

- An unknown key in an agent profile's frontmatter is reported instead of being
  silently ignored.
- An opened background agent's pane counts its own turns and tool calls instead
  of showing zeros.
- With the sidebar collapsed and no tab open, the empty window shows a button
  to bring the sidebar back and names the current shortcut.
- Switching between tabs no longer writes a false "Provider switched" line into
  the transcript.

## [0.0.31] — 2026-10-04

### Added

- Local authenticated MCP tools let external agents inspect open GUI sessions,
  read their progress, send messages and steer a running Codex turn.

### Fixed

- Reconnecting a session restores the current transcript, active child sessions
  and pending permission requests without duplicating events.
- Pending permission requests survive brief reconnects within the five-second
  grace period; decisions apply only to the intended active request.
- Session recovery preserves tool-call history and reports interrupted work
  consistently after a host restart.

## [0.0.30] — 2026-10-04

### Added

- Codex tabs can delegate work to AnyCode agent profiles through the native
  Agent tool, including GLM leads and Flash workers.
- Portable GLM/Flash profiles and a Codex supervisor prompt document how to
  run the orchestration on another project or laptop.

### Fixed

- Stopping Codex waits briefly for late child cancellation metadata before
  closing the turn, so the live Agent card receives its final result.
- Delegated Agent cards retain their child-session target and cancellation
  result after restarting and restoring a Codex session.
- Existing agent profiles are read again for each delegated run, so updated
  instructions and model settings apply to the next child.
- Claude quota reset times show realistic intervals instead of millions of days.
- Compacting an already compacted history prefix skips the redundant model
  request and preserves previous compaction failures.
- Narrow split-pane composers keep their controls on one row; keyboard hints
  remain available through accessible text and hover tooltips.

## [0.0.29] — 2026-10-03

### Changed

- First launch now offers ChatGPT/Codex, Claude Code, and API/local-model
  setup directly. Optional API connection settings are collapsed, and the
  selected model is saved with the connection. Completed setup opens the
  project draft automatically.

### Added

- Codex 0.160.0 is supported and is the default version installed by AnyCode.
- ChatGPT sign-in now has a device-code fallback with a visible code, link and
  cancellation, also available for individual Codex accounts.
- Packaged apps support an isolated `--self-check` for first-run UI and IPC.
- Claude Code tabs can delegate to AnyCode agent profiles through an in-process
  MCP bridge; child sessions use the existing permission and cancellation flow.

### Fixed

- Restoring a session on newer Codex versions no longer duplicates command
  entries or displaces them in the conversation.
- Failed workflow steps preserve their cause in the transcript, saved cards
  and telemetry; unfinished outputs are labelled as partial results.
- Startup failures now distinguish missing credentials, missing models and
  unsupported transports. Engine failures include a safe cause and next step.
- Proxy authentication, a refused proxy socket and untrusted TLS certificates
  stop automatic retries and show how to correct the connection.
- Subagent model overrides unavailable on the selected connection are rejected
  before launch instead of silently reaching the parent's provider.
- Setup now advances when an external engine becomes ready after sign-in.
- Settings and the API-key storage consent dialog are reachable during setup.
- An empty first-run profile no longer initializes OS Keychain just to show
  settings; the storage check occurs when a key is saved.

## [0.0.28] — 2026-09-12

### Fixed

- Codex models newer than the Codex AnyCode was willing to run are no longer
  invisible. The list in the model picker is not AnyCode's own: Codex asks
  OpenAI for it and identifies itself by its version number while asking, so a
  newer Codex is offered models an older one is never told about. Measured on
  one account on 2026-09-11: `GPT-6-Astra` is offered from Codex 0.153.4
  onwards and absent in 0.152.1 and every version before it — and AnyCode
  refused to start anything from 0.152.0 up, so that list was out of reach
  unless you accepted the risk warning for each new version by hand.

  The supported range now ends at 0.155.0. That is a measurement, not a guess:
  the part of the Codex protocol AnyCode actually speaks was regenerated from
  the real 0.152.1, 0.153.4 and 0.154.0 binaries and compared against the
  pinned copy — the calls AnyCode makes and the decisions it reads back came
  out identical, and nothing it consumes was removed.

  What this does not change: AnyCode still installs Codex 0.144.3 for you, the
  one version it has been smoke-tested against end to end. To use a newer
  Codex, install it yourself and point AnyCode at it in Settings → Codex →
  Choose binary… — it now starts without a risk warning, and its model list
  arrives with it.

- A compaction no longer gets two different verdicts on screen at once. The
  toast still said "Compaction failed" while the row in the conversation said
  "Compaction not applied" — about the same event, at the same moment. The
  commonest reason a compaction does not happen is the deliberate one, there
  being nothing worth summarising yet, so neither surface calls it a failure
  now.

## [0.0.27] — 2026-09-07

### Changed

- A compaction now leaves a permanent row in the conversation instead of only
  a status toast. Until now the only sign that AnyCode had summarised the
  history and swapped it in was a notice that the next message overwrote — so
  if you looked away for a moment the whole thing had happened invisibly, and
  the conversation simply looked shorter than you remembered it.

  The row appears where the compaction actually happened and behaves like a
  tool call. It reads `Compacting conversation…` while it runs — or names the
  full context window as the reason, when AnyCode started the compaction by
  itself rather than being asked — and then turns into the result in place:
  `Conversation compacted: 10703 → 509 tokens`. A compaction that is refused or
  fails leaves the reason on screen instead of disappearing with the toast —
  and says "not applied" rather than "failed", because the commonest refusal is
  a deliberate one: there was nothing before the recent messages worth
  summarising. The toast still reports the live state; the row is the record.

  The row is a rendering of what this window saw, so reopening the session does
  not bring it back — a compaction still leaves no mark in the stored history.

## [0.0.26] — 2026-09-05

### Added

- A conversation can now be compacted on demand. AnyCode has always done this
  by itself once the context filled up, but there was no way to ask for it
  first — even when you could see the conversation had wandered away from what
  you are actually doing, or you were about to start something unrelated in the
  same session. `/compact` in the slash menu summarises the history and swaps
  it in, and the context meter drops the moment it finishes rather than waiting
  for your next message to reveal the new number.

  It behaves like a turn of its own: the session shows as busy while it runs,
  so a message you send meanwhile is queued and delivered afterwards instead of
  racing it, and it can be stopped like any other turn.

  The command appears only where it can work. The Codex and Claude engines keep
  their own history and offer nothing to call, and a child session's history
  belongs to the parent that spawned it — in both cases the entry is simply
  absent from the menu, rather than present and doing nothing when pressed.

- Development only: a recorded session can be played back inside AnyCode —
  play, pause, step, seek and speed — over the real transcript rendering rather
  than a stand-in for it. This exists so the product can be filmed without
  driving it by hand. It is reachable only through the development automation
  facade, which a packaged AnyCode never loads, so an installed build has no
  replay surface and behaves exactly as before.

## [0.0.25] — 2026-08-31

### Added

- A subagent that gets stuck repeating itself is now stopped instead of being
  paid for to the end. Models occasionally fall into a loop mid-answer and keep
  emitting the same phrase; until now the run continued until the provider's
  own output ceiling cut it off, and what came back looked like an ordinary
  finished report. In one measured case that was a phrase repeated 341 times
  over twenty-four minutes.

  AnyCode now watches the answer as it streams — the visible text and the
  model's reasoning both — and when it sees the same passage repeating solidly,
  it stops the request itself rather than waiting it out. The delegating side
  is told plainly that the result is incomplete, and a workflow step that ended
  this way no longer counts as done for the steps that depend on it.

  Your own session is left alone: when you are sitting in front of the run, the
  guard reports but never cuts, on the same principle as the turn-budget
  ceiling. What not to expect: it recognises a passage repeating verbatim, so a
  loop that drifts — a counter or a timestamp changing inside each repetition —
  still runs to the end, and very long repeating passages (more than about
  1,400 characters) are outside what it can see.

### Fixed

- AnyCode could install a Codex it then refused to launch. The supported-version
  range shown in Settings, the range the installer gated on, and the check that
  actually decides whether the engine starts were three separate answers, and
  only the last one mattered. "Use it anyway" for a version you had accepted the
  risk on never reached that check at all, so the button did nothing on the
  engine path. All of it now comes from one place — the range Settings shows is
  the range that is applied, and the refusal message names it. Previously this
  had to be patched by hand for each new Codex release; it no longer does.

- A tab stuck on "Connecting to host…" now tells you why. When AnyCode's host
  process fails to start, the reason was already written down — but it was only
  sent once you typed something, so finding out why the connection failed
  required pretending it had succeeded. The failure is now reported the moment
  the tab attaches.

## [0.0.24] — 2026-08-31

### Added

- A model that cannot see images can now look at one anyway. Point AnyCode at
  a second model that can see — Settings → Vision — and when the model you are
  talking to needs to know what is in a screenshot or an attached picture, it
  asks that one and gets the answer back in words. The recognizer runs on its
  own connection, so the model you work with and the model that looks at your
  images need not come from the same provider.

  The panel has a Probe button that sends a test image down the exact path a
  real run uses and shows you what came back, so "is my recognizer still
  working?" is one click rather than a guess. Probe stays available even when
  settings.json is read-only, because it writes nothing. It is a real request
  and is billed like any other — and it does not yet appear in the Profile
  panel's usage figures, so trying ten models with it costs ten calls you
  cannot see there.

  What not to expect: the recognizer answers one question about one image and
  remembers nothing between questions — it is a lookup, not a second
  conversation. It needs a connection that authenticates with an API key;
  OAuth connections cannot be used for it. And turning it on does not make a
  blind model see: the model is shown a numbered placeholder and has to ask.

- A workflow run is no longer a black box. The card for a Workflow call now
  holds every step of the run — all of them, from the moment the run starts,
  not just the ones that have already begun — ordered by what depends on what
  rather than by the order they happen to be declared in. Each step reports
  its own phase, and the two phases that used to look identical no longer do:
  a step waiting for a free slot reads as queued, a step that has not started
  reads as not started, and a step that will never start because the run
  already failed reads as skipped.

  Under the steps runs one activity lane for the whole run, carrying the tool
  calls of every step in the order they actually happened — one lane rather
  than one per step, because in a run with several steps going at once the
  thing worth seeing is the chronology between them. Click a step to filter
  the lane to that step alone; click it again to get everything back. When the
  lane has dropped older rows to stay bounded, it says how many rather than
  pretending it holds the whole history.

  Below the list the run's shape is drawn, open by default: a box per step, a
  line per dependency, laid out in columns by dependency depth. Colour and
  outline come from the same vocabulary as the list, so a failed step and
  everything it blocked read together at a glance; fold it away if you would
  rather just have the list. Collapsed, the card carries a strip of
  ticks instead — one per step, same order, same colours — and does not grow
  by a single pixel to do it.

  Token spend is reported per step and for the whole run, cache reads
  included, because a cache hit is the difference between a run that cost
  something and one that barely did. The whole card survives a restart: close
  the session, open it again, and the steps, their spend, their outcomes and
  the activity lane come back as they were.

  What not to expect. A step whose profile names an engine (`claude` or
  `codex`) cannot start at all — the workflow engine still calls subagents
  directly and is not wired to the tier that runs engine children — so such a
  step fails instantly, and the card will show that failure without being able
  to explain it. That is not new in this release, but the card now makes it
  visible. Relatedly, when a step fails, the reason is dropped before it ever
  reaches the card, so the failure shows as an outcome and a duration and
  nothing more; the step panel is honest about having no rows rather than
  inventing any.

### Changed

- Images in a conversation are numbered. An attachment is `#1`, `#2`, and so
  on, and the number is stable for the life of the session — it comes from a
  counter, not from recounting what is still in the history, so compaction
  dropping an old image can never make a later one reuse its number.

- A screenshot now records the size of the page in CSS pixels alongside its
  size in real pixels. The recognizer is told both and can work out the
  display scale instead of guessing at it — a Retina screenshot is no longer
  read as a page twice as wide as it really is.

- Codex builds up to and including 0.151.x are accepted without a risk
  prompt; the supported ceiling moves from below 0.151.0 to below 0.152.0.
  A real 0.151.0 binary was unpacked and its app-server schema compared
  against the pinned contract: the methods AnyCode calls and the decision
  vocabularies it answers with came back byte-identical, nothing was removed,
  and the three shapes that did change are not read anywhere in AnyCode. The
  version AnyCode installs on your behalf is unchanged — the ceiling says
  which Codex you may bring, not which one is recommended.

### Fixed

- Closing the window with a preview open no longer crashes the app with "A
  JavaScript error occurred in the main process — TypeError: Object has been
  destroyed". Teardown ran inside the window's own close handler and then sent
  a message to that window; the guard in front of the send only covered a
  window that was gone, not one that was already destroyed, which is a
  different thing and the one that actually happens.

- Switching mid-conversation to a model that cannot see images no longer fails
  with an unexplained error from the provider. The images are left out of the
  request and replaced with a note naming which one was omitted, so the model
  can still reason about what it is missing and ask about it.

- Closing a session that runs on the Claude CLI no longer hangs for eight
  seconds when that CLI is already gone — after it crashed on startup, say.
  Shutdown waited for the child process's `close` event, which is emitted
  exactly once; if it had already fired, the listener registered afterwards
  could never receive it, and each stage of the shutdown sequence waited out
  its full timeout for news that would not come. Shutdown now asks the process
  handle whether the child has already exited instead of waiting to be told.

## [0.0.22] — 2026-08-30

### Added

- Screenshots and images can now be attached on GLM-5.3 Flash. The model
  reads them; only the catalog said otherwise, and the composer believed the
  catalog. The plain GLM-5.3 row is unchanged — it is a text model, and
  guessing in that direction would repeat the same mistake backwards.

### Changed

- The Profile panel opens immediately instead of making you wait. It used to
  sit on "Loading profile…" for around sixteen seconds on every open, because
  it re-read the whole telemetry directory before drawing anything at all. It
  now paints its layout at once and fills the numbers from a durable
  aggregate, typically within a fifth of a second. The aggregate rebuilds in
  small chunks in the background, so a cold start no longer freezes the
  window.

- Every settings panel now scrolls at the edge of the window. The scrollbar
  used to be drawn against the right edge of the text column, leaving a wide
  dead strip beside it that swallowed the scroll gesture.

### Fixed

- The Profile panel could report an empty history as if it were a successful
  reading. A telemetry file being written while the panel scanned looked like
  a gap in the record, and because that file is always the newest one,
  everything older than it was dropped from the total. The numbers stay honest
  now, and a genuinely unreadable file says so instead of quietly lowering the
  count.

## [0.0.21] — 2026-08-29

### Changed

- The sidebar no longer draws a project's entire session history. Each project
  group stops after five rows and ends with a "Show N more" line that expands
  it in place; "Show less" folds it back again. A project you have worked in
  for weeks no longer pushes every other project off the screen.

  Three things about the cut are deliberate. Typing in the search box lifts it
  everywhere at once, so a session you can find is a session you can reach —
  and, because a row has to be reachable before it can be deleted, one you can
  still remove. Open tabs are never hidden: the cut moves down past the last of
  them, since those rows carry live status. And a cut that would hide a single
  row is not taken at all, because the toggle costs the same vertical space as
  the row it would hide. The expansion is not remembered between launches — the
  short list is what you get each time you open AnyCode.

## [0.0.20] — 2026-08-29

### Added

- Subagents can now run on the Codex engine. Choosing an agent profile whose
  engine is `codex` previously failed outright with a refusal: a Codex child's
  transcript could not be read at the moment its run finished, so a completed
  child would have shown "done" next to an Open that led to an empty screen.
  AnyCode now reads the child's live transcript from Codex at that moment, so
  the card opens onto what the child actually did. One thing worth knowing
  before you use it: a Codex subagent is governed by Codex's own sandbox, not
  by AnyCode's permission rules — it reads and writes inside the workspace and
  the system temporary directory without asking, and it has no network access.
- A subagent that goes quiet now says so, instead of being noticed only when
  its six-hour wall runs out. AnyCode watches for silence — the time since the
  child last showed a sign of life — rather than for how long the child has
  been running, and the countdown pauses while the child is waiting for you to
  answer a permission prompt, so a child no longer spends its whole budget
  sitting at a dialog nobody saw. The notice is only a notice: nothing is
  cancelled, killed, or interrupted. Background subagents are covered too, and
  repeated notices from one child that keeps going quiet and waking up collapse
  into a single entry instead of filling the queue.

### Changed

- A session you are watching is no longer stopped by the turn limit. That limit
  exists so an unattended session cannot run away; while you are at the screen
  it now steps aside entirely for the top-level session — no decision point, no
  shrinking grant, no stop. Subagents keep the limit in every case, and the
  six-hour wall-clock deadline is unchanged: being present lifts the turn
  count, not the clock.

### Fixed

- A subagent profile's `model:` line was silently ignored for subagents running
  on the Claude or Codex engines — the child booted on the engine's own default
  model instead, with nothing said. The profile's model is now honoured, and a
  model named explicitly in the call still overrides it.

## [0.0.19] — 2026-08-29

### Added

- The dev-only automation harness that drives the desktop app for smoke
  testing can now operate the Profile panel: switching between Today / 7
  days / 30 days / All time, reading and expanding the full model list,
  reading the coverage note, and clicking Refresh. It previously could only
  flip the telemetry toggle, so the panel's biggest feature from the last
  release could only be checked by opening the app and reading the screen by
  eye.

### Changed

- Codex support is now a single ceiling — accepted up to 0.150.x — with no
  floor. AnyCode no longer requires a minimum Codex version by itself; any
  build below the ceiling passes the version check, and the rejection
  message no longer carries its own separately-maintained copy of the range.
  One consequence worth knowing: a very old Codex that used to be turned
  away immediately with an "unsupported version" message is no longer
  stopped at that point. It now fails later, once a session actually starts,
  with a generic transport error instead of a message naming the version
  problem.
- The question "which model did a subagent actually run on" is now answered
  the same way everywhere — the subagent's card, its progress events, and
  its telemetry record all report the model that was requested. The
  provider's own claim about which model it ran (on transports that report
  one) is kept as a separate, clearly labelled value, and — new in this
  release — that value now also reaches telemetry instead of only being
  visible live on the card while the subagent is running.
- `ANYCODE_TELEMETRY_DIR` now only controls where telemetry is written; it
  no longer turns telemetry on by itself. If telemetry was never enabled
  through a config file, setting this variable still leaves it off.

### Fixed

- On an OpenAI-compatible chat-completions server that rejects the
  `stream_options` field used to request usage counts, the request is now
  retried once with that field turned off, the field is then disabled for
  that connection, and a single warning explains what happened. Token
  accounting stays on by default for everyone else, unchanged, and
  `ANYCODE_INCLUDE_USAGE=0` still turns it off by hand.
- The Profile panel's coverage note ("History before … not included") now
  reports the earliest event actually counted in the statistics, instead of
  the modification time of the oldest file it scanned. A session file's
  modification time marks when the session ended, not when it started, so
  the note previously understated how much history was already counted —
  by as much as the length of the oldest included session.
- `glm-5.3-flash` now declares its real output ceiling (131,072 tokens,
  matching `glm-5.3`), so a subagent spawned on that model no longer
  silently drops to the 32,768-token default. More generally: when a model
  has no output ceiling on record in the catalog, that gap is now reported
  — naming the model and the number applied — instead of being applied
  silently.
- Telemetry running under a test runner no longer refuses to write at all
  when no explicit directory is configured; it redirects to a fixed, easy
  to find temp folder instead, and names that path, so a run's data is
  recoverable by hand rather than silently lost.

## [0.0.18] — 2026-08-28

### Added

- The Profile panel can be read by period. Everything below the heatmap now
  answers to Today / 7 days / 30 days / All time, and the model and tool lists
  are complete instead of being cut to the top three and top five. A model
  could previously carry millions of tokens across hundreds of sessions and
  still never appear on the screen, purely because it ranked fourth.
- Sessions running on the Claude or Codex engine write telemetry at all. They
  produced zero records until now, so work done on a foreign engine was absent
  from the Profile panel rather than merely uncounted.
- An inline subagent's tokens and tool calls count toward your totals. The
  panel already reported how many subagents had run while what they cost was
  recorded nowhere, so the number of runs and the price of them disagreed by
  construction.
- "Max output tokens" is an editable field in the connection drawer, with
  click-to-fill presets (Default · 8192 · 16384 · 32768 · Custom), and the
  ceiling for a model the catalog does not know rises from 8,192 to 32,768. A
  reasoning model behind a custom or on-prem endpoint could spend its whole
  output budget thinking and stop before printing a single character.
- A subagent's card names the model the provider's response actually claimed
  to run, and marks it when that differs from the model that was requested.
  Until now the card could only echo the request back at you.

### Changed

- A max-output value above what the model actually supports is clamped to that
  model's real ceiling and says so once, instead of being sent and rejected by
  the provider. The field also shows the number in effect when left empty, and
  an active `ANYCODE_MAX_OUTPUT_TOKENS` override is named on screen instead of
  silently overriding what you typed.
- A subagent started on an explicit model gets that model's own ceiling,
  reasoning levels and context window, rather than inheriting whatever had
  been resolved for its parent's model. Where the catalog declares no output
  ceiling for the child's model, that means the 32,768 default, which can be
  lower than the parent was running with.
- GLM-5.3's reasoning levels are corrected to Low / High / Max — the "Off" it
  used to offer was never supported by the provider — and a Low selection now
  reaches the provider as Low instead of being raised to High. GLM-5.3 Flash
  is selectable.
- Codex is accepted up to 0.150.x. The declared range had fallen five minor
  versions behind the published CLI, so a current Codex met an "unverified
  version" warning on every launch. The new bound is backed by regenerating
  the consumed app-server contract from the real 0.150.1 binary: the methods
  and decision enums AnyCode consumes came back identical to the pin.

### Fixed

- Token counts and cache-hit rate no longer sit at zero on OpenAI-compatible
  chat-completions connections. Usage reporting is requested by default there
  now; a server that refuses the field can be told to stop asking with
  `ANYCODE_INCLUDE_USAGE=0`.
- The Profile panel no longer chooses which sessions to read at random. When
  the history outgrows its read budget it keeps the newest and states the date
  its numbers begin from; before, it truncated in identifier order, so a busy
  working day could show nothing at all.

## [0.0.17] — 2026-08-23

### Fixed

- A quoted flag can no longer smuggle a write past the read-only check. The
  screen that decides a Bash command is safe enough to run without asking
  compared each argument exactly as written, so putting quotes around a flag
  hid it: `git diff "--output" notes.md` read as harmless and was approved
  automatically, and against real git it wrote the named file — `git blame`
  in the same shape truncated an existing one to nothing. The screen now
  reads each argument both as written and with its quotes removed, the way
  the equivalent check for pipelines already did. A command whose quoting
  never closes is no longer assumed harmless either; it asks.
- A session moves to the top of the list when it is used, not only when it is
  renamed. The value that orders the sidebar, labels a session's age and backs
  the session picker is meant to name the last time the session was active,
  but only edits to a session's title, model, mode or worktree ever wrote it —
  talking to a session left it untouched, so a conversation from an hour ago
  could sit below one nobody had opened in days. Writing history now advances
  it, and sessions that already exist are corrected once from the history they
  carry.

## [0.0.16] — 2026-08-23

### Added

- A subagent can be sent to work in the background. A detached child hands the
  turn back the moment it starts instead of holding the conversation still
  until it finishes, so the session carries on and the child's report arrives
  on its own later. If a turn is in flight when the report lands it waits and
  is delivered once that turn settles — nothing is spliced into a turn already
  running; if the session is idle, the report wakes it. The list of running
  background children and the command to cancel one are on the wire already; a
  panel that shows them is a later change.

### Changed

- A subagent is bounded by its turns, not by a ten-minute clock. The old wall
  was 600 seconds of pure elapsed time counted from the moment the child was
  asked for, and it could not tell "the model is thinking" from "we are waiting
  for a person who has not answered a permission prompt yet". A child session
  sitting in front of an unanswered dialog therefore spent its entire budget on
  waiting, and a child doing real work was cut off mid-task at eight minutes.
  The clocks are resized so they can only catch a child that is genuinely hung
  — six hours, the figure already used here for long-running background work —
  and what ends a subagent is now the turn budget, which is visible and
  settable.

### Fixed

- Asking for more session children than the limit allows now queues them
  instead of throwing the work away. Over the cap the spawn was refused outright
  and the delegated task simply vanished, while the in-process tier — on a
  smaller limit — had always just waited its turn. A spawn that cannot start yet
  waits in line and starts the moment a slot frees, and a parent sitting at its
  own limit no longer holds up a different parent that has room.

## [0.0.15] — 2026-08-22

### Added

- A document can be opened from the tool card that created it. A successful
  `Read`/`Write`/`Edit` of an `.html`/`.htm`/`.md`/`.markdown` path now carries
  an `Open` control in its header row, so the one place where the path is known
  exactly is finally a place you can click. Until now the only way into the
  viewer was a markdown link the model happened to write, which gated the
  affordance on markup rather than on the file.
- A path stated in prose or in inline code is now clickable too — "saved it to
  `report.html`" opens like a link, without the model having had to format it
  as one. False positives are cut by existence rather than by guesswork: a path
  becomes a link only after it is confirmed to be a real file inside the same
  allowed roots the viewer already enforces, so a name that is merely mentioned,
  or a file since deleted, stays ordinary text. Nothing is linkified inside a
  code block, inside a link that already exists, or in inline code the path does
  not fill completely.

### Fixed

- `.markdown` is treated exactly like `.md`. The list of viewable extensions had
  been copied by hand into six independent places and `.markdown` was absent
  from every one of them, so a file named `notes.markdown` could not be opened
  through any path at all — not the tool card, not a link, not the automatic
  open at the end of a turn. The six now read from one list.

## [0.0.14] — 2026-08-22

### Added

- A proxy is now a named profile in one registry instead of a string retyped on
  every scope. Settings gained a Network panel where profiles are created and
  edited once; a provider connection and each engine simply point at one. The
  editor plaque exists in exactly one place, and every scope offers a dropdown.
- "Check connection" actually goes through the proxy being tested — the probe
  spawns a child rather than asking the app's own network stack, so what it
  reports is what a session will experience, including eight distinct failure
  shapes taken from live measurement instead of one generic error.
- The Codex and Claude engines can each use their own proxy, separate from any
  provider connection. `codex login`, which main spawns itself, finally
  completes behind a corporate proxy. The ladder is shell > engine >
  connection, with the shell winning as a whole family.
- A running session can be moved to a different provider connection without
  losing it: children are drained, the host is shut down, and the session
  resumes on the new connection.
- Hitting the turn cap is now a decision instead of an ending. The run asks for
  more turns once, and the answer is structural — a single declared tool whose
  arguments are checked byte-for-byte, never parsed prose. Grants shrink each
  round (half the budget, then a quarter, then an eighth) with at most three
  rounds, so an autonomous run can finish a job it underestimated while a
  runaway one still stops. Anything unreadable is a refusal.

### Changed

- Codex versions up to 0.149.x are accepted. The supported range had fallen
  behind the CLI's own releases, so anyone on a current Codex — including a
  plain `npm i -g @openai/codex` — was refused by default and had to click
  through a risk acceptance. The consumed app-server contract was regenerated
  from the real 0.147.0 and 0.149.0 binaries and came back byte-identical in
  every method and decision the adapter speaks. AnyCode still installs 0.144.3
  when it downloads Codex itself, since that is the version with a full live
  smoke behind it.

### Fixed

- A run with nobody at the screen no longer pays the full two-minute permission
  deadline for every tool call. The first unanswered ask marks the session
  unattended and later asks are refused at once, so the wait is bounded by one
  deadline instead of growing with the number of calls — four serial asks used
  to cost eight minutes of dead time. Answering a prompt or typing a message
  brings it back; a window merely reattaching does not.
- The refusal text those calls receive is written for the model that reads it.
  It used to say "permission request timed out", which read as a broken
  environment: in a live run the model retried four spellings of the same
  command and then started debugging its PATH. It now states that the command
  did not fail, that the refusal is not on the merits, and that rephrasing will
  not help.
- Sessions running on the Codex or Claude engines honour always-allow rules.
  Those engines never pass through the core permission layer, so a rule saved
  from a permission prompt could not reach them at all and the same prompt came
  back every time.
- An autonomous run can be given a narrow, per-run list of Bash commands to
  allow (`ANYCODE_RUN_ALLOW_BASH`) — the middle ground between asking for
  everything and the blanket yolo mode. It is a process input, never persisted
  and never shown in Settings, matched by exact token prefix with no globs, and
  refused outright for anything containing shell composition.

## [0.0.13] — 2026-08-18

### Added

- Choosing a model when starting a session no longer means choosing a provider
  first. The chip on the New Session screen opens a drill-down: three quick
  picks ranked from your own recent sessions, then one row per connected
  provider, then that provider's models — and, when the model has thinking
  modes, its effort levels. Previously the screen offered only the active
  connection's models, and reaching anything else meant a trip to Settings.
- The picker states the effort the session will actually start with, on the chip
  itself (`GLM-5.3 · Max`), the way a running session's model pill does. The
  levels offered belong to the model, not to the app: a model with three modes
  shows three, and a model with none shows no effort row at all instead of a
  made-up list.
- The popup no longer grows past the bottom of the window and hands you a
  scrollbar: each level is sized against the room actually available above or
  below the chip.

### Fixed

- GLM-5.3 was running with no thinking at all, silently, even with effort set to
  Max on the connection: the model was not declared as a reasoning model, and
  the stored effort was dropped on the way to the request. It now declares the
  same off/high/max modes as GLM-5.2, and the effort reaches the provider.
- The `k3-256k` model that the Kimi subscription endpoint serves was missing from
  the catalog entirely, so it too had no thinking modes. It now carries K3's.

## [0.0.12] — 2026-08-17

### Added

- A connection can be pointed at an HTTP(S) proxy. Behind a corporate proxy the
  app was simply unusable and there was nothing to configure: an app started
  from the Dock never sees a shell's `https_proxy`. A connection now carries one
  Proxy URL field, and everything that connection starts goes through it — the
  session's own requests as well as the Claude and Codex engines' child
  processes. Local endpoints (LM Studio, ollama, anything on loopback) keep
  going direct, and a proxy already exported by the shell still wins. The field
  accepts the `user:pass@` form authenticated proxies need; it is stored as
  plain text and handed to every process the connection starts, which the field
  says outright.
- Subagents get a turn budget that can actually be raised. The limit was eight
  turns, hard-clamped: a delegated task that needed a tenth step died with no
  way for anyone — the caller, a workflow, or the settings — to give it more.
  The default is now forty, an explicit request is honoured up to a runaway
  ceiling, and Settings → Tools carries the knob.
- Editing inside the workspace stops asking. A write to a path inside the
  directory the session was opened on goes through without a prompt, while
  anything outside it still requires one — and a path that cannot be resolved is
  refused rather than assumed safe.
- Shell commands that provably only read are auto-approved, pipelines included:
  a chain whose every stage is a known read-only command no longer interrupts
  the turn. The grammar is deliberately narrow, and anything it cannot prove
  read-only asks as before.
- The permission mode can be changed while a turn is running, instead of only
  between turns. It takes effect from the next tool call; a prompt already on
  screen is answered under the mode that raised it.
- An engine binary is trusted per path. Pointing the app at a Claude or Codex
  executable now shows a consent card naming the file and the reason, the trust
  is invalidated if that file changes, and it can be revoked in settings. A
  binary you configured explicitly and then refused is no longer silently
  replaced by a different one further down the search order.

## [0.0.11] — 2026-08-15

### Added

- A subagent now runs as a session of its own instead of disappearing inside
  its parent's transcript. Its card in the parent opens a split pane where the
  child's own conversation is visible while it works; a message can be sent
  into a running child, and its permission prompts are answered in its own
  pane. Children handed to the Codex and Claude engines boot in child mode
  with their own permission broker and their own model — they no longer
  inherit the parent's silently — and a child whose engine record is missing
  refuses honestly instead of starting on an empty transcript. The card
  survives a reload: reopening a session redraws the children it spawned,
  along with what they did.
- Sessions can be deleted. Until now the list only ever grew: a session that
  was a typo, a smoke run, or a dead experiment stayed there forever. Rows
  now carry a delete action, and there is a bulk flow for clearing everything
  older than a chosen age which counts the affected sessions first and states
  that count before anything is removed. Deleting a session also deletes the
  children it spawned, so a subagent tree never outlives its parent as an
  orphan.
- A child that stopped for a permission prompt is now visible from the
  parent — the parent's own row reports it instead of appearing merely busy —
  and the badge is a button: clicking it opens that child's pane with the
  Allow/Deny prompt already on screen, so answering no longer means hunting
  for the right session first.

### Fixed

- The Z.AI model catalog was stale and its errors were misread. The list now
  matches the published line-up, newest first, so a new connection prefills a
  current model. And a rejected key is no longer reported as a broken
  endpoint: Z.AI answers an auth failure with HTTP 200 carrying an error body,
  which used to read as a successful fetch that simply found no models — that
  case is now named as the key problem it is, and a genuinely empty catalog is
  reported as its own distinct outcome.

## [0.0.10] — 2026-08-08

### Added

- A tool's full output is no longer lost when it is too large for the
  conversation. The part over the budget used to be cut off, recoverable only
  by re-running the tool; now the complete output is written to a file under
  AnyCode's own data directory and the model receives the beginning together
  with the file's path, so it can read or search the rest on demand. The files
  live per session and are swept on startup.
- The Welcome screen names the version that is running. It is the one surface
  a fresh or broken install has, and its banner already suggests upgrading —
  now it is possible to tell whether an upgrade is actually needed.

### Fixed

- A subscription provider that reports an exhausted usage limit as HTTP 403 —
  kimi.com does — was shown as a generic "forbidden" error, which reads like a
  broken key. It is now recognized as the quota condition it is.
- A connection created from the catalog could be saved with an empty model and
  then fail on first use with a message blaming the API key. The connection
  drawer now prefills the curated default model and refuses to save a catalog
  connection whose model is still blank.

### Security

- An always-allow rule for terminal commands now vouches for every command in
  the line, not for the line's first word. `git *` used to auto-approve
  `git --version; curl … | sh` because the line started with `git`; now each
  segment of a compound command must match a rule on its own, and anything the
  parser cannot see through — command substitution, unterminated quotes —
  asks again instead of passing. The permission dialog also no longer offers a
  pre-filled binary pattern for a compound command, which is exactly how an
  overly broad rule used to get created.

## [0.0.9] — 2026-08-03

### Added

- Previews for the files an agent produces. A local HTML or Markdown file can
  now be opened inside AnyCode itself: click it in the transcript and it shows
  up either in a resizable panel next to the conversation or in a window of its
  own, whichever you choose in Settings, and it can be moved from one to the
  other while it stays open. Before this the only thing to do with such a file
  was to reveal it in Finder and open it in some other application. A preview
  is sandboxed and fetches nothing from the network by itself, so an HTML file
  that pulls a script or a font from a CDN renders without it rather than
  reaching out; a remote address loads only after you allow it.
- Markdown is drawn by AnyCode directly instead of being converted into a web
  page first. The renderer is the one chat messages already use, so a
  document's relative images resolve against the folder it lives in, and a link
  to another Markdown file beside it replaces the current view in place. The
  header carries the document's name, a Rendered/Source switch, reload, and
  reveal in folder. Nothing is written to disk to produce a preview, and page
  scripts never come into it, because there is no page.
- A preview opens on its own at the end of a turn in which the model wrote or
  edited an HTML or Markdown file, and refreshes when one is already open for
  that file. This is on by default and can be switched off in Settings.
- The model can use previews as an instrument: it can open a local artifact or
  a development server on localhost, read back the rendered text and the tail
  of the console, and take a screenshot — so it can look at what it built
  instead of only reasoning about the source it wrote. Everything a page says
  reaches the model marked as untrusted, and a remote address needs your
  approval before it loads.
- What an open preview writes to its console, page errors included, now appears
  in the session transcript, rate-limited with an honest count of what was
  dropped.
- A file that resolves outside the locations a session may read can now be
  previewed once you allow it. The permission covers that one file in that one
  tab, is forgotten when the tab closes, and widens nothing else about what may
  be previewed. On macOS `/tmp` also counts as an allowed location now: models
  write there constantly, and it is not the directory macOS reports as the
  system temporary one.
- The list of subagent profiles offered to the model now states the engine and
  the model each profile runs on. Without that, a profile pinned to Codex or to
  a particular model looked like every other one, and the model had no reason
  to prefer it for the work it was written for.
- A builtin skill for writing subagent profiles, so the model can create one in
  `.anycode/agents` and use it on the next turn.

### Changed

- The Claude Code engine is now told that it runs inside a desktop application
  and not a terminal: that its answer is rendered as markdown, that control
  codes do nothing, that you cannot see raw tool output, and that its own CLI's
  subagents, skills and slash commands are not AnyCode's. It used to write "see
  the output above" about output nobody could see.
- A subagent profile that names an engine and also lists tools is now refused
  when it is read, and says why. The toolset of a child running on another CLI
  belongs to that CLI, so the two lines together never had a meaning.

### Fixed

- The turn count of a subagent running on Codex was not the number it looked
  like. Codex reports one start per run rather than one per model round, so the
  count stayed at one however much work the child did, while the same label
  next to a Claude child meant model rounds. Codex children now show no turn
  count instead of one that reads like the other engine's and is not.

## [0.0.8] — 2026-07-31

### Added

- Subagents can run on a different agent than the session itself. A profile in
  `.anycode/agents/*.md` may declare `engine: codex` or `engine: claude`, and
  its children then run as real Codex or Claude Code CLI processes instead of
  inside AnyCode's own loop. A model override alone could never do this: it
  reused the parent's transport and key, so the executor was always the
  parent's provider. Permissions for such a child are enforced by that CLI
  rather than by AnyCode — a one-shot run has no channel to ask you anything —
  so the narrowest non-interactive mode that still allows work in the project
  is used, not a full bypass. A profile naming an engine that is unavailable
  fails loudly instead of quietly falling back to the parent's model.
- A subagent profile can pin the model its children run on, through `model:`
  in the frontmatter; an absent or empty line inherits the session's model.
  The override changes the model id only, so it stays within the parent's
  provider.
- The subagent editor now offers engine and model as lists. The model was
  free text with nothing to pick from, and a typo travelled all the way to the
  host as a model id that does not exist.
- A profile created while a session is running can be used without restarting
  it. The set of available agent types used to be fixed when the session
  started, so a newly written profile answered "Unknown agent_type" until a
  restart.
- The composer of the start screen now carries reasoning effort and image
  attachments, which previously could only be set after the first message had
  been sent.
- Plan mode can be left from the desktop app. The model proposes the plan, you
  approve it in a dialog, and the session switches to build. The machinery
  existed but only the CLI used it; in the app the only way out was changing
  the mode by hand.

### Changed

- Actions on a file the model produced are now judged one by one instead of by
  a single rule. Reveal in Finder is no longer restricted; Open outside the
  workspace, `~/.anycode` and the system temp directory asks for confirmation
  first; reading a file's bytes into the window stays strictly confined, as
  before. Models routinely write to `/tmp`, which on macOS is not the system
  temp directory, so the old blanket refusal made those buttons look broken.

### Fixed

- Editing a subagent through Settings → Subagents silently erased its `model:`
  line. The profile then ran on the session's model without saying so.
- A subagent running on another engine could work in the wrong directory: the
  only thing it knew about its working directory was whatever path the parent
  happened to mention in the text of the task. The real directory is now
  stated to it explicitly and outranks the task text.
- Reveal in folder explains a refusal instead of doing nothing at all.
- Onboarding no longer locks you into the connection you created first. The
  provider of an existing connection cannot be changed by design, so a single
  unlucky first choice left no way forward from inside the app; the welcome
  screen now lets you add another connection and switch between them.
- A provider whose API has no model listing is no longer reported as a broken
  connection. Moonshot's Anthropic-compatible endpoint answers 404 to
  `GET /v1/models` while messages work fine, and that case is now named for
  what it is.

## [0.0.7] — 2026-07-26

### Fixed

- A tool could send an unlimited amount of text to the model. Reading a large
  file or running a command with megabytes of output put the whole payload into
  the request, which burned through the context window in a single step and, on
  providers that enforce a hard context limit, ended the session with an
  authentication error instead of an answer. Every tool result now passes a
  size budget on its way to the model — including results from custom
  formatters, from MCP servers, and from failures, none of which were covered
  before. Tools that declare no budget of their own get a safe default, so a
  tool added tomorrow cannot reopen the hole.
- `Read` no longer pulls an entire file into the context. A file over the
  per-read limit comes back as a partial view with the exact offset and limit
  needed to continue, and a request for an explicit range that does not fit
  fails loudly instead of quietly returning less than was asked for.
- Command output is now kept from the end rather than the beginning: the tail
  of a build log is where the error is.
- The Codex and Claude Code engines now start when AnyCode itself was launched
  from Finder or the Dock. An application opened that way inherits the system's
  default `PATH` rather than the one from your shell, so the `codex` and
  `claude` launchers — scripts that resolve `node` through the environment —
  failed with exit code 127, while the very same setup worked when AnyCode was
  started from a terminal. The usual install locations are now appended to the
  inherited `PATH`; a `PATH` you set yourself still takes precedence.

## [0.0.6] — 2026-07-25

### Added

- Image attachments for the Claude Code engine. A session running on the Claude
  Code CLI can attach images and ask about them. Two separate gates had kept
  this closed: the engine declared no image support, and the Claude session was
  never given the seam the composer reads to offer the attach button, so
  attachments were dropped before the engine ever saw them.

### Fixed

- The context meter now works for Claude Code sessions. The reading is taken
  after the turn's terminal result — the point at which the CLI's own accounting
  of the window is final — but the renderer discarded any event arriving after
  the turn closed, so the meter had never displayed a value for this engine. The
  reading is a session-level status, not turn content, and is no longer tied to
  the turn that happened to precede it.

### Changed

- A failed or unusable context reading is logged instead of being swallowed
  silently. Previously both failure paths returned no value without a trace,
  which is what let the meter stay blank unnoticed.

## [0.0.5] — 2026-07-19

### Added

- Reasoning effort for the Claude Code engine. A session running on the Claude
  Code CLI can pick a reasoning effort level next to its model.
- Codex plan in the progress panel. Codex keeps its own todo list while it
  works; every revision of that plan now appears in the progress panel and as a
  todo card in the transcript, the same way the built-in and Claude Code
  engines already did. Previously the plan never reached the UI at all.

### Changed

- Codex permission presets now mirror Codex's own permission menu:
  **Ask for approval**, **Approve for me**, and **Full access** replace the
  previous Read-only/Ask/Workspace set. "Approve for me" keeps the workspace
  boundary and routes eligible approvals to automatic review. **"Full access"
  removes the sandbox and approval prompts entirely** — the agent can read and
  write wherever you can and reach the network without asking, so pick it
  deliberately. Sessions created on the old Read-only preset keep their
  original posture when resumed; that preset is simply no longer offered for
  new sessions.

### Fixed

- "New task in this project" now opens the same New Task draft as every other
  entry point, with the project preselected, so the harness can be chosen
  before the session starts. It previously created the tab immediately and
  silently used the default engine.

## [0.0.4] — 2026-07-19

### Alpha

The Claude Code engine ships in TEST MODE: it works end-to-end but is still
being polished — expect rough edges, and treat it as a preview.

### Added

- Claude Code engine (test mode). A session can run on the official Claude
  Code CLI installed on your machine: AnyCode spawns the CLI as-is and signs
  in with your own Claude Code login — the app never reads or stores your
  tokens. Includes an onboarding pane with an environment doctor, an in-app
  "Use my Claude subscription" sign-in, streamed reasoning and tool activity,
  approval prompts, and session resume. The pane carries an honest note about
  subscription quota sharing and terms-of-service gray areas.
- Codex account profiles. Multiple Codex accounts side by side: add one with
  the native login flow, pick a profile per tab, and see the active profile as
  a chip next to the Agent selector.
- Codex context meter and subscription quotas. Live context usage and the
  provider-reported rate-limit/quota state are shown for Codex sessions.
- Codex session import. An existing Codex CLI session (rollout) can be
  imported and continued as an AnyCode session.
- Managed codex binary. A version manifest with download/update from npm, so
  the app can provision a known-good codex binary instead of relying on
  whatever is on PATH.
- Custom model providers. Add a provider by base URL with an optional API
  key, fetch its model list, and choose which models to expose.
- Image attachments. Images can be attached to a prompt and are delivered to
  models that support vision; the attach control is capability-gated per
  model.
- Artifact previews in chat. Image files produced by the agent show up as
  preview chips with open and reveal-in-Finder actions, contained to the
  session's allowed roots.

### Fixed

- Codex readiness checks are cached and primed at boot, so tab creation no
  longer stalls on a cold doctor probe.
- A failed session resume now shows copy that matches the session's actual
  engine instead of a generic message.

## [0.0.3] — 2026-07-17

### Alpha

Manual verification still focuses on the Z.AI (GLM) path. The provider and
transport surface below is broad; not every provider/transport combination has
been validated in live use yet.

### Added

- Multiple named provider connections. Settings now shows a grid of connection
  tiles with an add/edit drawer: create, edit, activate, and delete
  connections, each with its own credential, model, transport, and base URL. A
  first-run Welcome flow sets up the first one.
- OpenAI-compatible and local endpoints. A connection can use an OpenAI-family
  transport (chat completions or responses) alongside Anthropic Messages, so
  OpenAI-compatible and self-hosted servers work. Keyless local servers
  (LM Studio, ollama, llama.cpp, open proxies) are supported through a
  "no API key" option that stops the connection from asking for a credential.
- Per-session connection pinning. A session remembers the connection it runs
  on — shown in the model pill — so different tabs can use different providers.
- Connection health. Each connection shows a status you can check, and it
  repaints from live request outcomes.
- Observable retry. A transient request failure is classified and surfaced with
  a one-shot "Try again" instead of failing silently, and provider errors are
  redacted to a safe message before they reach the screen.

### Fixed

- Deleting the active connection now promotes another one instead of leaving no
  connection active.
- Activating a connection that can't run tasks (no credential, no model, or an
  unsupported transport) now keeps the normal shell with Settings reachable and
  shows a readiness notice, instead of dropping a configured user into
  onboarding.

## [0.0.2] — 2026-07-15

### Added

- Isolated worktree sessions. A task can move itself into its own Git worktree
  and branch (`EnterWorktree`) and come back to the project checkout
  (`ExitWorktree`), so tasks running in parallel no longer share one working
  tree. The relocation is recorded and survives a restart, and the built-in
  `using-worktrees` skill explains when to reach for it.
- Cleanup of the worktrees AnyCode itself created: on startup it removes the
  checkouts left behind by an interrupted session, and deletes their branches
  only when they are already merged. Worktrees and branches it did not create
  are never touched.

## [0.0.1] — 2026-07-12

### Alpha

The first versioned AnyCode baseline.

Manual verification has so far covered only the Z.AI (GLM) provider. Supported
Anthropic and custom Anthropic-compatible endpoints need separate practical
validation before they are considered release-ready.

### Added

- A desktop application for multi-tab agent coding sessions with persistent
  history.
- LLM provider configuration, including Z.AI (GLM), Anthropic, and custom
  Anthropic-compatible endpoints.
- An agent loop with tool calls, permission modes, file actions, terminal
  commands, and transcript rendering.
- A context meter showing session usage and the most recent provider cache hit
  when the provider supplies those values.
- Settings, MCP servers, skills, subagents, Git review, and development
  automation smoke tooling.
- A public developer workflow and an enforced dev/release boundary for
  automation smoke.

[0.0.2]: https://github.com/incadawr/anycode/releases/tag/v0.0.2
[0.0.1]: https://github.com/incadawr/anycode/releases/tag/v0.0.1
