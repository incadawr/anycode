# Automation channel (Claude-smoke)

A **dev-only** HTTP-loopback control channel that lets an external driver (a
script, or an agent like Claude) run the desktop app end-to-end **without a
human at the window** — send prompts, read the rendered state, approve/deny
permission modals, switch mode, manage tabs. It drives the **same**
`UiToHostMessage` path and the **same** `IpcPermissionBroker` the real UI uses
(via the renderer facade `window.__anycodeAutomation`), so a smoke run exercises
real wiring, not a bypass.

## Safety (why it can't ship)

Off **by default**. It only starts under a double gate:

```
process.env.ANYCODE_AUTOMATION === "1"   AND   !app.isPackaged
```

A normal or packaged launch never even loads `server.ts` (lazy dynamic import),
and the renderer facade is stripped from the production bundle by the
`import.meta.env.DEV` gate. On top of that: binds **127.0.0.1 only** (+ destroys
any non-loopback peer), a fresh 256-bit **Bearer token** per launch checked with
`timingSafeEqual` on **every** route, a `~/.anycode/automation.json` discovery
file at mode **0600**, no CORS, and a 256 KB body cap.

## Enabling

```bash
ANYCODE_AUTOMATION=1 \
ANYCODE_WORKSPACE=/path/to/smoke-ws \
ANYCODE_API_KEY=<key> ANYCODE_MODEL=<model> ANYCODE_BASE_URL=<base> \
pnpm --filter @anycode/desktop dev
```

Optional fixed port: `ANYCODE_AUTOMATION_PORT=<port>` (otherwise ephemeral).

> Running `dev` from a fresh git worktree without the Electron binary downloaded?
> Point it at an installed one: `ELECTRON_EXEC_PATH=/…/electron/dist/Electron.app/Contents/MacOS/Electron`.

## Per-run profile isolation (design/slice-P7.H-cut.md)

Two more dev-only levers, both gated behind `ANYCODE_AUTOMATION==="1" &&
!app.isPackaged` (fail-closed for a packaged build; silently ignored if
malformed — the app boots regardless):

- `ANYCODE_USER_DATA_DIR=<absolute dir>` — repoints Electron's `userData`
  (localStorage, session data, the Chromium singleton lock) to a disposable
  directory. Applied at `main/index.ts` module top level, before
  `app.whenReady()` (Electron decides the profile partition at ready time).
  A relative path is refused with one `console.warn`; a normal dev launch
  with the var unset is byte-identical to before.
- `ANYCODE_AUTOMATION_INFO=<absolute file path>` — repoints the discovery
  file (default `~/.anycode/automation.json`), so two isolated instances
  (e.g. two smoke runs, or a smoke run alongside a manual dev session) never
  overwrite each other's discovery file.

Combined with the existing `ANYCODE_DB_PATH` (per-run SQLite DB, already
respected by main and every forked host), a smoke script can give each run a
fully disposable identity — see `scripts/sidebar-ui-smoke.mjs` and
`scripts/git-ui-smoke.mjs` for the reference wiring. `--attach` mode
deliberately does NOT set any of these: attaching means reusing a foreign
instance's default profile, not creating an isolated one.

## Discovery + auth

On start the server writes `~/.anycode/automation.json` (0600):

```json
{ "pid": 12345, "port": 8317, "token": "…", "startedAt": 1720000000000 }
```

Read `port` + `token` from it (and verify `pid` is alive — stale-file guard).
Every request needs `Authorization: Bearer <token>`; JSON in/out; 256 KB cap.

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
AUTH=(-H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
curl -s "${AUTH[@]}" $B/health   # {"ok":true,"pid":…,"version":"…","tabs":1}
```

## Routes

`POST /diagnostics/performance` exports the filtered local performance diagnostics ZIP to Downloads and returns `{ok, path}`.

All require `Authorization: Bearer <token>`. Non-loopback peers are dropped;
missing/bad token → `401`.

### Read plane

| Method / path | Returns |
|---|---|
| `GET /health` | `{ok, pid, version, tabs}` |
| `GET /state?tail=N` | `{snapshot:{tabs, activeTabId, states, childStates}, tabs:[{tabId, workspace, sessionId, state, pid}]}` — `tail` slices each transcript to the last N blocks. `childStates` is keyed by childTabId: per-tab state plus `child{parentTabId, parentSessionId, spawnToolCallId, childSessionId}` — answer a child's pending ask with `POST /tabs/<childTabId>/permission {behavior, requestId}` |
| `GET /state/:tabId?tail=N` | same, narrowed to one tab: a root tabId also returns its children in `childStates`; a child tabId returns just itself there |
| `GET /sessions` | `SessionSummary[]` |
| `GET /screenshot` | `{png:"<base64>"}` — window capture (evidence / calibration) |
| `GET /transcript/scroll?tabId=` | `{ok:true, scrollTop, scrollHeight, clientHeight, atBottom, jumpVisible}` \| `{ok:false, reason}` — see below |
| `GET /tabs/:tabId/todo-panel` | `{ok:true, visible, header, panelCollapsed, completedRow, items:[{glyph, content}]}` \| `{ok:false, reason}` — see below |
| `GET /tabs/:tabId/agent-card/:toolCallId` | `{ok:true, expanded, promptCollapsed, feedRowCount, resultRendered}` \| `{ok:false, reason}` — see below |
| `GET /sidebar/groups` | `[{workspace, label, expanded, rowTitles:[…], more:{label, expanded}\|null}]` — the sidebar as DRAWN. `rowTitles` lists only mounted rows, so a group under its row cut reports the short list; `more` is the cut's toggle (`null` when the group takes no cut) |

### Action plane

`ok:false` results carry a `reason` (e.g. `unknown_tab`, `not_ready`, `busy`,
`no_pending_request`, `requestId_mismatch`, `invalid_mode`).

| Method / path | Body | Returns |
|---|---|---|
| `POST /tabs/:tabId/prompt` | `{text, images?}` | `{ok:true, requestId}` \| `{ok:false, reason:"image_not_found"\|"image_too_many"\|"image_unsupported_type"\|"image_too_large"\|"images_unsupported"}` — `images` (live-smoke facade) is a list of ABSOLUTE on-disk paths, never base64 over the wire. handlers.ts (main, the only side with fs access) reads + base64-encodes each path, failing closed on ANY unreadable/non-absolute path with `image_not_found` before the facade is even called. The renderer facade then runs the SAME validation a live drag-drop does: `sniffComposerImageMediaType` (content, never the extension) against `image_too_large`/`image_unsupported_type`, `COMPOSER_IMAGE_MAX_PER_MESSAGE` against `image_too_many`, and the W3-FIX `isSendBlockedByModelImages` gate — a blind model with no configured recognizer fallback (slice D) refuses the whole send as `images_unsupported`, same reason `/tabs/:tabId/retry` already reports, rather than silently stripping the images |
| `POST /tabs/:tabId/permission` | `{behavior:"allow"\|"deny", requestId?}` | `{ok:true}` |
| `POST /tabs/:tabId/mode` | `{mode}` | `{ok:true}` |
| `POST /tabs/:tabId/orchestrate` | `{enabled}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"not_ready"}` |
| `POST /tabs/:tabId/mode-menu` | — | `{ok:true, open, chipLabel, rows:[{name, checked}]}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/mode-menu/click-chip` | — | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |
| `POST /tabs/:tabId/mode-menu/click-row` | `{name}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"row_not_found"}` |
| `POST /tabs/:tabId/role-picker/state` | — | `{ok:true, mounted, selectedPreset, saveDisabled}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/role-picker/preset` | `{presetId}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |
| `POST /tabs/:tabId/role-picker/save` | — | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |
| `POST /tabs/:tabId/role-picker/skip` | — | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |
| `POST /tabs/:tabId/stop` | `{}` | `{ok:true}` |
| `POST /tabs/:tabId/retry` | `{}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"no_retry_offer"\|"not_ready"\|"images_unsupported"}` — clicks the one-shot Try-again offer (W8) by calling `dispatchTryAgain` directly (a facade shortcut, NOT a DOM click — see the try-again-button probe/driver below for that); `GET /state`'s per-tab `retryOffer` (null when nothing is offered) mirrors the store's `retry` field. `images_unsupported` (W3-FIX) is the entry gate refusing an image-bearing offer against the live model's `imageInput:false` verdict; the offer stays armed (still visible in `retryOffer`) and the store raises a `retry_blocked` notice |
| `POST /tabs/:tabId/select` | `{}` | `{ok:true}` |
| `POST /tabs/:tabId/close` | `{}` | `{ok:true}` |
| `POST /tabs/:tabId/child/open` | `{spawnToolCallId}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"}` — switches the root tab's pane onto that child (the same call ToolCallCard's Open button makes) |
| `POST /tabs/:tabId/child/close` | `{}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"not_active"\|"not_open"}` (S8.3) — returns the tab from its child pane to the master by a REAL `.click()` on the control an operator uses (layout B's master breadcrumb, or the split pane's close button), never by poking the layout store: CUT-S3 §6.1 keeps every layout TRANSITION a real click. `not_active` because only the active tab is mounted; `not_open` when the tab already shows the master view, or no such control is rendered |
| `POST /tabs/:tabId/child/split` | `{}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"not_active"\|"not_open"}` (S9.4) — puts an open child pane into the SPLIT layout by a REAL `.click()` on layout B's own "Split" breadcrumb button, same posture and same refusals as `child/close` above. Split is the only layout in which the root transcript is on screen, and so the only one in which a finished child hands playback back to the root by itself (see the replay probe below) |
| `POST /tabs` | `{kind:"new", workspace}` | `{ok:true, tabId, sessionId, workspace}` (bypasses the native open dialog) |
| `POST /tabs` | `{kind:"resume", sessionId}` | `{ok:true, tabId, workspace}` |
| `POST /wait` | `{tabId, until:{connection?, turnStatus?, permissionPending?, transcriptIncludes?, gitStatusKnown?, gitPendingEmpty?}, timeoutMs?}` | `{matched, elapsedMs, state}` — polls every 150 ms; default 60 s, cap 300 s; `tabId` may be a childTabId (child state is read from `childStates`) |
| `POST /sidebar/groups/more` | `{workspace}` | `{ok:true}` \| `{ok:false, reason:"unknown_workspace"\|"no_cut"\|"did_not_commit"}` — a real `.click()` on that group's row-cut toggle; returns only after the drawn row count actually moves |
| `POST /sidebar/filter` | `{query}` | `{ok:true}` \| `{ok:false, reason:"no_search_input"\|"did_not_commit"}` — types into the real filter input (`""` clears it). An active filter LIFTS the row cut, which is why the driver exists |
| `POST /quit` | `{}` | `{ok:true}` — graceful shutdown (kills hosts, unlinks discovery file) |

### Git routes (slice 5.8-R8)

Git rides the same read plane as everything else — no new read routes: `git`
is a field on the `GET /state[/:tabId]` snapshot, and `POST /wait` gained
`gitStatusKnown`/`gitPendingEmpty` predicates (absence of `git` in a pre-R8
snapshot reads as `statusKnown:false` / `pendingEmpty:true`). The action plane
gets six thin routes mirroring the git UI's own action paths one-for-one
(panel toggle, view tab, non-destructive dispatch, two-step destructive
confirm). `{command}`/`{intent}` bodies reuse the **same** zod schema the host
validates `git_command` messages with — nothing that fails to parse there can
reach the facade here.

| Method / path | Body | Returns |
|---|---|---|
| `POST /tabs/:tabId/git` | `{command: GitCommand}` | `{ok:true, requestId}` \| `{ok:false, reason}` |
| `POST /tabs/:tabId/git/confirm` | `{intent: GitDestructiveIntent}` | `{ok:true}` \| `{ok:false, reason}` |
| `POST /tabs/:tabId/git/confirm/accept` | `{}` | `{ok:true, requestId}` \| `{ok:false, reason}` |
| `POST /tabs/:tabId/git/confirm/cancel` | `{}` | `{ok:true}` |
| `POST /tabs/:tabId/git/panel` | `{open: boolean}` | `{ok:true}` \| `{ok:false, reason}` |
| `POST /tabs/:tabId/git/view` | `{view: "changes"\|"history"\|"diff"}` | `{ok:true}` \| `{ok:false, reason}` |

A schema-valid destructive command sent straight to `POST /tabs/:tabId/git`
(e.g. `{op:"reset", mode:"hard", confirmed:true}`) parses fine but is refused
by the facade itself with `{ok:false, reason:"destructive_requires_confirm"}`
— the two-step confirm/accept path is the only way to actually run one; the
server does not special-case this, the facade is the sole authority.

Status codes: `200` ok · `400` bad JSON/shape/tail · `401` no/bad token ·
`404` unknown route · `413` body > 256 KB · `503` `facade_unavailable`
(no facade / dead page) · `500` `facade_error`/internal.

## Example: one smoke cycle (prompt → permission → disk)

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
A=(-s -H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
J=(-H 'content-type: application/json')
TAB=$(curl "${A[@]}" "$B/state?tail=0" | jq -r '.tabs[0].tabId')

# wait for the host to connect
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"connection\":\"ready\"}}"

# send a prompt, wait for the permission modal, allow it
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/prompt \
  -d '{"text":"Create hello.txt containing: smoke ok"}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"permissionPending\":true}}"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/permission -d '{"behavior":"allow"}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"turnStatus\":\"idle\"}}"

# teardown
curl "${A[@]}" "${J[@]}" -X POST $B/quit -d '{}'
```

## Example: one git cycle (stage → commit → discard-with-confirm)

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
A=(-s -H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
J=(-H 'content-type: application/json')
TAB=$(curl "${A[@]}" "$B/state?tail=0" | jq -r '.tabs[0].tabId')

# wait for the pill to know the repo's status, open the panel
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"gitStatusKnown\":true}}"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/git/panel -d '{"open":true}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"gitPendingEmpty\":true}}"

# stage + commit
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/git \
  -d '{"command":{"op":"stage","paths":["a.txt"]}}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"gitPendingEmpty\":true}}"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/git \
  -d '{"command":{"op":"commit","message":"smoke commit"}}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait \
  -d "{\"tabId\":\"$TAB\",\"until\":{\"gitPendingEmpty\":true}}"

# a destructive op is two-step: stage the intent, then either accept or cancel
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/git/confirm \
  -d '{"intent":{"op":"discard","paths":["a.txt"]}}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/git/confirm/accept -d '{}'
```

For a full end-to-end live run against a real temp git workspace (panel/view
effects, staged diff truncation, discard-with-disk-assertion, the destructive
bypass probe) see `apps/desktop/scripts/git-ui-smoke.mjs`.

### Transcript sticky-follow routes (slice-P7.3)

Scroll state is DOM-only (never lands in `SnapshotJson`), so this is the sole
probe for F17's sticky-follow behavior. `atBottom` is computed with the exact
same `isAtBottom` predicate `MessageList.tsx`'s own `onScroll` handler uses —
the probe cannot drift from the product behavior it verifies. Both routes
refuse `tabId !== activeTabId` (`reason:"tab_not_active"` — only the active
tab's transcript DOM exists) and a missing `.message-list` element
(`reason:"no_transcript"`).

| Method / path | Body | Returns |
|---|---|---|
| `GET /transcript/scroll?tabId=` | — | `{ok:true, scrollTop, scrollHeight, clientHeight, atBottom, jumpVisible}` \| `{ok:false, reason}` |
| `POST /transcript/scroll` | `{tabId, to:"top"\|"bottom"}` | `{ok:true}` \| `{ok:false, reason}` |

`POST /transcript/scroll` assigns the real `.message-list` element's
`scrollTop` (0 for `"top"`, `scrollHeight` for `"bottom"`) — a genuine DOM
property write, so it fires the container's actual `scroll` event and
exercises the product's follow-pause/resume recompute, not a re-implementation
of it.

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
A=(-s -H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
J=(-H 'content-type: application/json')
TAB=$(curl "${A[@]}" "$B/state?tail=0" | jq -r '.tabs[0].tabId')

curl "${A[@]}" "$B/transcript/scroll?tabId=$TAB"
curl "${A[@]}" "${J[@]}" -X POST $B/transcript/scroll -d "{\"tabId\":\"$TAB\",\"to\":\"top\"}"
```

### Todo panel probe (slice-P7.11 F1b, W2)

Read-only DOM probe for the perpetual todo progress panel (`TodoPanel.tsx`) —
no new `SnapshotJson` field, same discipline as the transcript-scroll probe
above. `ok:false` refuses `tab_not_active` / `no_transcript` exactly like
`GET /transcript/scroll`; `ok:true, visible:false` (header/completedRow `null`,
`items:[]`) is a normal reading, not an error — it just means no completed
`TodoWrite` has landed in the transcript yet (or the last one's list is
empty), same as the panel itself rendering nothing.

| Method / path | Returns |
|---|---|
| `GET /tabs/:tabId/todo-panel` | `{ok:true, visible, header, panelCollapsed, completedRow, items:[{glyph:"done"\|"active"\|"pending", content}]}` \| `{ok:false, reason}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/todo-panel"
```

### Start screen (slice-P7.12 F5#1a W2, extended by slice-F5-1b-cut.md §2-D4)

Mirrors the "New Task" start screen (`StartScreen.tsx`) — `GET
/start-screen` is a live read of the tabs-store draft slot plus a DOM probe
(`rendered`/`recentCount`/`projectMenuOpen`), same "no mirrored state"
discipline as the todo-panel probe above; `sendEnabled` uses the exact same
rule as `StartScreen.tsx`'s own `computeSendDisabledReason` (a folder chosen
AND a non-blank prompt, `design/slice-P7.12-cut.md` §3-D3). `model` is the
draft's raw task-model pick (`null` = provider default). `recentCount` counts
the project popover's recent rows while `projectMenuOpen` is true, `0` while
closed (`design/slice-F5-1b-cut.md` §2-D4). Every POST route goes through the
SAME tabs-store draft actions / `submitStartDraft` the real UI calls — no
second path, no new `SnapshotJson` field.

`engine`/`availableEngines` (codex-fixes, cut §3.7) are the ONE
exception to "no new `SnapshotJson` field" — the draft's current engine pick
and the compiled-in engine catalog (`shared/engines.ts` `ENGINE_IDS`, e.g.
`["core","codex"]`), read the same draft-scoped way as `workspace`/`prompt`/
`model` (`engine` is `undefined` until a draft exists; `availableEngines` is
the static catalog regardless of draft state). `POST /start-screen/engine`
drives the SAME `setDraftEngine` tabs-store action `startScreenSetModel`'s
`setDraftModel` neighbor uses — validated host-side against `ENGINE_IDS`
(`isEngineId`), never a raw string trusted from the caller.
`GET /tabs/:tabId/... state` (below) also gains a per-tab `engine` field —
see "Engine metadata on the tab snapshot".

| Method / path | Body | Returns |
|---|---|---|
| `GET /start-screen` | — | `{ok:true, active, rendered, workspace, prompt, model, sendEnabled, recentCount, projectMenuOpen, engine?, availableEngines?}` |
| `POST /start-screen/open` | `{workspace?}` | `{ok:true}` |
| `POST /start-screen/workspace` | `{workspace}` | `{ok:true}` \| `{ok:false, reason:"no_draft"}` |
| `POST /start-screen/prompt` | `{text}` | `{ok:true}` \| `{ok:false, reason:"no_draft"}` |
| `POST /start-screen/model` | `{model: string \| null}` | `{ok:true}` \| `{ok:false, reason:"no_draft"}` |
| `POST /start-screen/engine` | `{engineId}` | `{ok:true}` \| `{ok:false, reason:"no_draft"\|"invalid_engine"}` |
| `POST /start-screen/project-menu` | `{open}` | `{ok:true}` \| `{ok:false, reason:"no_draft"\|"did_not_open"\|"did_not_close"}` |
| `GET /start-screen/model-menu` | — | `{ok:true, open, groups:[{connectionId, label, items:[{id, name, current}]}]}` |
| `POST /start-screen/model-menu` | `{open}` | `{ok:true}` \| `{ok:false, reason:"no_draft"\|"did_not_open"\|"did_not_close"}` |
| `POST /start-screen/model-menu/select` | `{connectionId, modelId}` | `{ok:true}` \| `{ok:false, reason:"no_draft"\|"did_not_open"\|"not_present"\|"did_not_close"}` |
| `POST /start-screen/submit` | `{}` | `{ok:true, tabId}` \| `{ok:false, message}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/open -d '{}'
curl "${A[@]}" "$B/start-screen"
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/prompt -d '{"text":"hello"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/workspace -d '{"workspace":"/tmp/proj-c"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/model -d '{"model":"claude-opus-5-5"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/engine -d '{"engineId":"codex"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/project-menu -d '{"open":true}'
curl "${A[@]}" "$B/start-screen/model-menu"
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/model-menu/select -d '{"connectionId":"conn-second","modelId":"kimi-k2"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/submit -d '{}'
```

Model-menu (cut-1; §6 rail form): mirrors the New Session model
popover (`buildStartModelMenuGroups`, `StartScreen.tsx`) — since §6 the
popover is two-pane (a connection rail on the left, the rail-selected
connection's models on the right, a Popular chip strip on top), and the
probe rebuilds the old "one group per connection" shape from that DOM: rail
tabs become the group entries; the rail-selected group carries the rendered
item rows (other groups report `items: []` until their rail tab is clicked);
Popular chips lead as a synthetic `label:"Popular"` group. `GET
/start-screen/model-menu` is a DOM probe, same "no mirrored state"
discipline as the todo-panel/model-pill probes above: `{open:false,
groups:[]}` is a normal reading (the popover isn't rendered), not an error.
`connectionId`/`id` are read off the `data-connection-id`/`data-model-id`
attributes `StartScreen.tsx` stamps on the rail-tab/popular-chip/item nodes
— the one product-code hook this route needed, same posture as
`ToolCallCard.tsx`'s `data-tool-call-id` for the agent-card probe. `POST
/start-screen/model-menu` toggles the popover open/closed with a real click
on the chip, same discipline as `/start-screen/project-menu`. `POST
/start-screen/model-menu/select` drives real clicks on the row matching
`{connectionId, modelId}` — a rail-tab click first when that connection's
rows aren't rendered yet (the §6 rail form renders one group at a time),
then the row; it opens the popover first if it isn't already open, so a
caller never has to sequence an explicit open before selecting.

#### Engine metadata on the tab snapshot (codex-fixes, cut §3.7)

`GET /state[/:tabId]`'s per-tab snapshot gains an additive, optional `engine`
field: `{id, model?, activePresetId?}`, mirroring host_ready.engine's own
"absent = legacy core" discipline (cut §2(f)) — a core session's snapshot is
BYTE-UNTOUCHED (the key is omitted entirely), so no existing snapshot
assertion needs updating for core. Present only once a non-core (currently
`codex`) session reaches `host_ready`:

```bash
curl "${A[@]}" "$B/state/$TAB" | jq '.snapshot.states[$TAB].engine'
# {"id":"codex","model":"gpt-5.2-codex","activePresetId":"ask"} — or `null` for a core session
```

### Project routes (GUI-P1)

Mirror the sidebar's two project-menu actions (`design/slice-GUI-P1-cut.md`
§2F.5) through the same paths their real UI equivalents use: `/projects/new`
goes through the renderer's own `createTab` contextBridge invoke — the SAME
call the sidebar's "New session in this project" makes, main is the
authority, no folder dialog; `/projects/hide` calls the real `hideWorkspace`
store action — the SAME call "Remove project from list" makes, so the
open-tabs refusal is decided there, not re-implemented in the channel.

| Method / path | Body | Returns |
|---|---|---|
| `POST /projects/new` | `{workspace}` | `{ok:true, tabId, workspace}` \| `{ok:false, reason}` (same `CreateTabResult` shape as `POST /tabs {kind:"new"}`) |
| `POST /projects/hide` | `{workspace}` | `{ok:true}` \| `{ok:false, reason:"project_has_open_tabs"}` |

`GET /state`'s snapshot also gains `hiddenWorkspaces: string[]` — the
sidebar's shell-level hidden-projects set (not per-tab; a hidden workspace
self-heals out of this set the next time any tab opens in it).

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
A=(-s -H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
J=(-H 'content-type: application/json')

curl "${A[@]}" "${J[@]}" -X POST $B/projects/new -d '{"workspace":"/tmp/proj-b"}'
curl "${A[@]}" "$B/state" | jq '.snapshot.hiddenWorkspaces'
curl "${A[@]}" "${J[@]}" -X POST $B/projects/hide -d '{"workspace":"/tmp/proj-b"}'
```

### Prompt queue (slice-P7.14 F15, W3)

Mirrors `PromptQueue.tsx`/`Composer.tsx`'s "queue a message while a turn is
running" flow (`design/slice-P7.14-cut.md` §5) through the SAME store actions
the UI calls — `sendPrompt` above is untouched; queuing is a distinct method
because busy is deliberately NOT a rejection reason here. `tabId` rides in
each body (not the path) since a queue op has no other path segment, same
posture as `POST /transcript/scroll`. Queue state itself has no dedicated GET
route — it rides the existing `GET /state[/:tabId]` snapshot's additive
`promptQueue`/`queuePaused` fields (attachments stripped to `imageCount`, no
base64 in the snapshot).

| Method / path | Body | Returns |
|---|---|---|
| `POST /queue/prompt` | `{tabId, text}` | `{ok:true, id}` \| `{ok:false, reason:"unknown_tab"\|"not_ready"}` |
| `POST /queue/edit` | `{tabId, id, text}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"unknown_prompt"}` |
| `POST /queue/delete` | `{tabId, id}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"\|"unknown_prompt"}` |
| `POST /queue/resume` | `{tabId}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"}` |
| `POST /queue/clear` | `{tabId}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/queue/prompt -d "{\"tabId\":\"$TAB\",\"text\":\"hello\"}"
curl "${A[@]}" "$B/state/$TAB" | jq '.snapshot.states[$TAB].promptQueue'
curl "${A[@]}" "${J[@]}" -X POST $B/queue/resume -d "{\"tabId\":\"$TAB\"}"
```

### Composer queue probe

`GET /tabs/:tabId/composer-queue` reports the composer's running-turn queue
affordances in one read, mirroring `Composer.tsx` exactly: `enqueueWouldFire`
is Composer's own exported `shouldEnqueue(turn.status, queueInFlight,
childSurface)` predicate (no re-derivation — the probe cannot disagree with
the component's enqueue-vs-direct-send decision), `inputEnabled`/`placeholder`
are read off the REAL `.composer-textarea` node (`null` when unmounted — a
valid reading, not an error; only the connection gate disables the textarea,
a running turn never does), and `queueLength`/`paused`/`draining` come
straight off the live store. This closes the observability gap behind
"needs a live repro": type via `composerType`, press Enter via
`composerKey(tabId, "Enter")`, then read this probe + `GET /state`'s
`promptQueue` to watch the item land and drain FIFO.

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/composer-queue` | — | `{ok:true, running, connection, inputEnabled, placeholder, draft, enqueueWouldFire, queueLength, paused, draining}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |

### Model pill probe/driver (slice-P7.15 F14, W4)

Mirrors `ModelPill.tsx` (the single footer chip that replaced the old
effort-`<select>` + display-only model `<span>`, `design/slice-P7.15-cut.md`
§2.6) — a DOM probe/driver, same "no mirrored state" discipline as the
todo-panel probe above. `GET .../model-pill` refuses `tab_not_active` exactly
like `GET .../todo-panel`; `ok:true, present:false` (every other field at its
conservative default) is a normal reading, not an error — no active tab's
chat UI is mounted yet, or `model` is still `null` pre-`host_ready`
(`ModelPill`'s own `{model === null}` guard). `menuOpen`/`page` are read
straight off the DOM (the popover's open/page state is local component
`useState`, not store-observable); `label`/`modelItems`/`effortItems` are
computed with the SAME exported pure helpers `ModelPill.tsx` itself renders
with (`pillLabel`/`modelDisplayName`/`modelMenuItems`), so the probe cannot
drift from the on-screen labeling/gating.

`POST .../model-pill/pick` drives a REAL pick — it fires actual `.click()`
calls on the pill's own DOM nodes (open the popover if needed, navigate to
the right page if needed, click the item at the same index the component's
own `.map()` render uses), rather than re-implementing the click handlers —
same "one product path" discipline as the git/queue routes above. Every pick
kind is refused with `pick_disabled` while the client-side mirror of the
between-turns guard (`shouldEnqueue(turn, queueInFlight) || !ready`) says so
— the host's own `!busy` check on `set_model`/`set_reasoning_effort` remains
the authoritative backstop; this is the UX-parity guard the same way
`sendPrompt`'s `busy` refusal is.

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/model-pill` | — | `{ok:true, present, label, menuOpen, page:"root"\|"model"\|"effort", effortRowVisible, modelItems:[{id,name}], effortItems:ReasoningEffort[], currentModel, currentEffort, modelPickDisabled, manageModelsDisabled}` \| `{ok:false, reason:"tab_not_active"}` |
| `POST /tabs/:tabId/model-pill/pick` | `{kind:"open"}` \| `{kind:"model", value}` \| `{kind:"effort", value}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"not_present"\|"pick_disabled"\|"did_not_open"\|"effort_row_hidden"\|"navigation_failed"\|"unknown_value"}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/model-pill"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/model-pill/pick -d '{"kind":"open"}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/model-pill/pick -d '{"kind":"effort","value":"high"}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/model-pill/pick -d '{"kind":"model","value":"glm-4.6"}'
```

### Ctx-popover probe/driver (slice-P7.17 F12, W4)

Mirrors `CtxPopover` (`Composer.tsx`, the ctx-meter's hover/click popover,
`design/slice-P7.17-cut.md` F12) — a DOM probe/driver, same "no mirrored
state" discipline as the model-pill probe above. `GET .../ctx-popover` refuses
`tab_not_active` exactly like `GET .../model-pill`; `ok:true, open:false`
(headline/percentText null, rows/sessionTokens empty) is a normal reading, not
an error — the meter hasn't rendered yet (pre-`context_usage`, `Composer`'s
own `ctxPercent !== null` mount gate), or the popover is simply closed.
`contextExpanded` reports the context section, which starts COLLAPSED behind the
panel's header toggle — a freshly opened panel legitimately reads `rows: []` until
`POST .../ctx-popover/context` expands it.
`open`/`headline`/`rows` are read straight off the DOM (the popover's open
state is local component `useState`, not store-observable, and
headline/rows only exist as rendered strings with no store-side counterpart);
`percentText` is the trigger chip's own always-visible text (`"NN% ctx"`),
populated whenever the meter is mounted regardless of `open`.
`sessionTokens` is copied straight off the live store's `sessionTokens` field
rather than re-parsed from the rendered session line, which loses precision
once a count crosses the K/M formatting threshold — populated only while
`open` and the session line is actually rendered.

`POST .../ctx-popover/open` drives a REAL open/close — it fires an actual
`.click()` on the trigger chip (`.composer-ctx-meter`), the exact same node
`CtxPopover`'s own `handleClick` toggles `open` from, rather than a synthetic
state poke (same "one product path" discipline as the model-pill pick route).
A no-op when the panel already reports the requested state (no click fired).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/ctx-popover` | — | `{ok:true, open, contextExpanded:boolean, headline:string\|null, percentText:string\|null, rows:[{label,percent,tokens}], sessionTokens:{input,output,total}\|null}` \| `{ok:false, reason:"tab_not_active"}` |
| `POST /tabs/:tabId/ctx-popover/open` | `{open:boolean}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"not_present"\|"did_not_open"\|"did_not_close"}` |
| `POST /tabs/:tabId/ctx-popover/context` | `{expanded:boolean}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"\|"did_not_open"\|"did_not_expand"\|"did_not_collapse"}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/ctx-popover"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/ctx-popover/open -d '{"open":true}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/ctx-popover/open -d '{"open":false}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/ctx-popover/context -d '{"expanded":true}'
```

### Settings probe/driver (slice-P7.16 F11, W4)

Global (app-level) routes — no `:tabId` segment, Settings is not per-tab.
`GET /settings` deliberately mixes two sources: `permissions.groups` comes
from the settings-store snapshot (the persisted source of truth), while
`open`/`activePane`/`panesVisible`/`searchQuery` are read off the DOM (the
dialog's open state and the rail's active/visible panes are local component
`useState`, not store-observable — same posture as the model-pill probe's
`menuOpen`/`page`). `permissions.groups[].rules[].pattern` is `null` for a
pattern-less ("all uses") rule; `display` is always non-blank.

`POST /settings/open` / `close` drive App's REAL path — a click on the
sidebar's gear trigger / the rail's "← Back to app" row, not a synthetic
state poke (there is no store action for the dialog's open flag; it is
App.tsx-local `useState`). `POST /settings/permissions/add` fills the
manual-add form's tool/pattern inputs and clicks Add — deliberately the form,
not a direct store call, so the request exercises the SAME path a user's
keystrokes would, including the create-time Bash env-prefix sanitizer
(`buildAlwaysAllowRule`, slice-P7.16-cut.md §4.2). `POST
/settings/permissions/remove` clicks the row whose remove button carries the
exact `aria-label` `ruleRemoveAriaLabel` computes for `{toolName, pattern}`.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings` | — | `{open, activePane, panesVisible:[string], searchQuery, permissions:{groups:[{toolName, rules:[{pattern:string\|null, display}]}]}}` |
| `POST /settings/open` | `{}` | `{ok:true}` \| `{ok:false, reason:"did_not_open"}` |
| `POST /settings/close` | `{}` | `{ok:true}` \| `{ok:false, reason:"did_not_close"}` |
| `POST /settings/pane` | `{paneId}` | `{ok:true}` \| `{ok:false, reason:"not_open"\|"pane_not_visible"\|"pane_switch_failed"}` |
| `POST /settings/permissions/add` | `{toolName, pattern?}` | `{ok:true}` \| `{ok:false, reason:"not_open"\|"form_not_present"\|"add_disabled"\|"add_failed"}` |
| `POST /settings/permissions/remove` | `{toolName, pattern?}` | `{ok:true}` \| `{ok:false, reason:"not_open"\|"rule_not_found"\|"remove_failed"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/open -d '{}'
curl "${A[@]}" "$B/settings"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"permissions"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/permissions/add -d '{"toolName":"Bash","pattern":"node *"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/permissions/remove -d '{"toolName":"Bash","pattern":"node *"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/close -d '{}'
```

### Agent card probe/driver (slice-P7.18 F16b, W4)

Mirrors the expanded Agent card's body (`ToolCallCard.tsx`'s `AgentCardBody`,
design/slice-P7.18-cut.md §4 W3/W4) — a DOM probe reading the three facts that
are NOT already carried by `GET /state`'s snapshot (`transcript[*].modelText`
and `subagent.activity`/`subagent.final` ride the snapshot untouched, no new
`SnapshotJson` field this wave): whether the card is user-expanded, whether
the PROMPT plaque is still in its default collapsed strip (the two-level
collapse invariant), and whether the Markdown RESULT actually painted a node.
`feedRowCount` counts the live `<li>` rows in the DOM directly (not just the
store's `activity.length`), so it proves the feed really rendered. `GET
.../agent-card/:toolCallId` refuses `tab_not_active`/`unknown_tab` like the
other transcript-scoped probes; `ok:true` with the empty defaults
(`expanded:false, promptCollapsed:true, feedRowCount:0, resultRendered:false`)
is a normal reading, not an error — the card hasn't landed in the transcript
yet, or no card carries this exact `toolCallId`.

`POST .../agent-card/:toolCallId/expand` drives a REAL click on the card's own
`.tool-call-toggle` header button — Agent cards default to collapsed in every
status (`defaultExpanded`'s Agent-only branch, slice-P7.4-cut.md §3.2), so
this is the only path a live smoke has to reach the expanded body the probe
above reads. Idempotent: a no-op `{ok:true}` if the card already reads
expanded; `{ok:false, reason:"not_present"}` if no card with this `toolCallId`
is rendered at all; `{ok:false, reason:"did_not_expand"}` if the click never
commits within the poll deadline (a genuine no-op click).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/agent-card/:toolCallId` | — | `{ok:true, expanded, promptCollapsed, feedRowCount, resultRendered}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/agent-card/:toolCallId/expand` | `{}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"\|"did_not_expand"}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/agent-card/$TOOL_CALL_ID"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/agent-card/$TOOL_CALL_ID/expand -d '{}'
```

### Workflow map / ticks probes + toggle & collapse drivers

Two DOM probes and two DOM drivers for the Workflow tool card's run map and
collapsed-header tick strip, same "no mirrored state" discipline as the
agent-card probe above — everything is read off the card's own rendered
markup, never re-derived from the store.

`GET .../agent-card/:toolCallId/workflow-map` reads the EXPANDED card's map
SVG: `togglePresent` (exactly one `.workflow-map-toggle` — absent for a
single-step run, one box is not a shape), `open` (its `aria-expanded`; the
map defaults open), `nodes` (each `<g class="workflow-map-node">`'s
`data-step-id`, `substatus-<kind>` class, and `aria-pressed` selection —
DOM order), and `edges` (each `<path class="workflow-map-edge">`'s
`data-from`/`data-to`). A collapsed card honestly reads
`{togglePresent:false, open:false, nodes:[], edges:[]}` — the map and its
toggle live inside the expanded body, so "not mounted" and "collapsed" are
indistinguishable to any DOM probe, by design; `ok:true` with those empty
defaults is a normal reading, not an error.

`GET .../agent-card/:toolCallId/workflow-ticks` reads the COLLAPSED card's
counterpart: `.workflow-ticks`' own `aria-label` (the run's aggregate) plus
one `substatus-<kind>` per `.workflow-tick` in DOM (= dependency) order. The
strip only mounts while the card is collapsed AND the run has steps, so
`{ok:true, present:false, label:"", kinds:[]}` is normal — including on any
EXPANDED card. Probe-only by design: the ticks are store-driven, not
interactive, so there is no driver twin.

`POST .../agent-card/:toolCallId/workflow-map/toggle` is an idempotent
binary like ctx-popover's open/close: `{"open":true|false}`, no click when
the map is already in the target state (a re-run smoke must not collapse a
map it wanted open), otherwise a REAL `.click()` on the card's own
`.workflow-map-toggle`. `POST .../agent-card/:toolCallId/collapse` is the
expand route's mirror twin (expand stays an idempotent "ensure expanded",
its contract unchanged): a no-op `{ok:true}` if the card already reads
collapsed, otherwise a REAL click on the same `.tool-call-toggle` header
button — the only path a live smoke has to reach the collapsed state where
the ticks render (collapse mid-run, then read `workflow-ticks`).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/agent-card/:toolCallId/workflow-map` | — | `{ok:true, togglePresent, open, nodes[], edges[]}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `GET /tabs/:tabId/agent-card/:toolCallId/workflow-ticks` | — | `{ok:true, present, label, kinds[]}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/agent-card/:toolCallId/workflow-map/toggle` | `{"open":boolean}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"\|"did_not_settle"}` |
| `POST /tabs/:tabId/agent-card/:toolCallId/collapse` | `{}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"\|"did_not_collapse"}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/agent-card/$TOOL_CALL_ID/workflow-map"
curl "${A[@]}" "$B/tabs/$TAB/agent-card/$TOOL_CALL_ID/workflow-ticks"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/agent-card/$TOOL_CALL_ID/workflow-map/toggle -d '{"open":false}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/agent-card/$TOOL_CALL_ID/collapse -d '{}'
```

See `apps/desktop/scripts/workflow-map-smoke.mjs` for the reference live wiring
of the whole route family: it plants a 3-step diamond workflow definition in a
temp workspace, dispatches it through a real model turn, collapses the running
card to read the tick strip mid-run (mixed kinds), expands back to verify the
map's nodes/edges, round-trips the toggle, and asserts every node terminal on
settle — dev-only, never in the release path.

### Try-again button probe/driver (W8-FIX #2)

`POST /tabs/:tabId/retry` above (the pre-existing route) calls
`dispatchTryAgain` directly — a facade shortcut that proves the resend logic
works but bypasses the RENDERED button's own DOM/onClick wiring entirely, so
it can't catch a broken `MessageList` visibility condition, a missing button,
or a handler-wiring regression. These two routes are a DOM-level
probe/driver pair for the actual `.retry-try-again-button` node, same "no
mirrored state" discipline as the agent-card probe above: `GET
.../try-again-button/:blockId` reads `count`/`visible`/`enabled` straight off
the `loop_end` block's own `data-block-id`-tagged DOM node (`count`
deliberately isn't collapsed to a boolean — more than one button on the same
block is itself a defect this probe exists to catch); `POST
.../try-again-button/:blockId/click` fires a REAL `.click()` on that exact
button — the same node a user's mouse would hit, running through the
button's own `onClick` (which calls the SAME `dispatchTryAgain` the `retry`
route above short-circuits to). Refuses `tab_not_active`/`unknown_tab` like
the agent-card probe/driver; `ok:true, count:0, visible:false, enabled:false`
is a normal reading, not an error — the block hasn't landed in the transcript
yet, or carries no such button (no armed offer, or a different block).
`{ok:false, reason:"not_present"}` from the click route covers both "no
button there" and "more than one" — a caller wanting the "exactly one"
guarantee asserts on the GET probe's `count` first. `{ok:true}` from the
click route means the click was DELIVERED, not that a retry was DISPATCHED
(finding 1): a delivered click can still
be refused by `dispatchTryAgain`'s W3-FIX entry gate, in which case
the outcome shows up in the store (`retryOffer` stays armed, a
`retry_blocked` notice), not in this return value.

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/try-again-button/:blockId` | — | `{ok:true, count, visible, enabled}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/try-again-button/:blockId/click` | `{}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |

```bash
curl "${A[@]}" "$B/tabs/$TAB/try-again-button/$LOOP_END_BLOCK_ID"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/try-again-button/$LOOP_END_BLOCK_ID/click -d '{}'
```

### Host-kill lever (FIX-A)

The Try-again offer surviving `store.ts`'s host-restart reset only proves the
*state* layer survives a respawn — it says nothing about whether the button
is actually reachable in the post-respawn DOM (the anchored button's render
site is gated on a `loop_end` transcript block, which hydration never
reproduces). `POST /tabs/:tabId/host/kill` is a dev-only lever to make that
distinction testable live: it force-kills the tab's REAL host child process
(`TabHostManager.killHost`, main-plane only — no facade call, a page has no
way to kill its own host), letting the existing crash-respawn machinery
(`tabs.ts`: breaker accounting, fresh port pair, `--resume`) run exactly as it
would for a genuine crash. Deliberately distinct from the graceful
`shutdownTabHost` path `POST /tabs/:tabId/close` and `/quit` use, which marks
the tab `"closing"` first specifically to SUPPRESS a respawn — this route
exists to force one.

| Method / path | Body | Returns |
|---|---|---|
| `POST /tabs/:tabId/host/kill` | `{}` | `{ok:true}` \| `{ok:false, reason:"unknown_tab"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/host/kill -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/wait -d "{\"tabId\":\"$TAB\",\"until\":{\"connection\":\"ready\"}}"
```

### MCP Servers pane probe/driver (slice P7.19 F22, W4)

Exercises `McpServersPane.tsx` (the MCP management page,
`design/slice-P7.19-cut.md` §4 W3/W4) — a DOM probe/driver, same "no mirrored
state" discipline as the settings probe above. `GET /settings/mcp` is a
DEDICATED route: `GET /settings`/`settingsState()` stays byte-untouched (§3
byte-lock). An unmounted pane (Settings closed, or a different pane selected)
reads as the empty defaults below, not an error. `rows` covers BOTH the
"Configured servers" and the read-only "From .mcp.json" sections in the SAME
DOM order they render; `dotKind`/`enabled` are read off each row's own
`mcp-dot-<kind>` class (byte-parity with the on-screen status dot, no
re-derivation); `commandLine` is read off the row's own `title` attribute
(the exact `McpConfigEntryView.commandLine` string), not re-parsed from the
rendered `"<transport> · <commandLine>"` text. `importCandidates`/
`consentChecked` populate only while the import dialog is open.

`POST .../mcp/toggle` drives a REAL click on the named row's enable/disable
switch — the toggle round-trips through the real `McpConfigBridge.setEnabled`
the component itself calls (main IPC + fs write), not a synthetic store poke;
`{ok:false, reason:"not_toggleable"}` for a read-only `.mcp.json` row (no
switch at all). `POST .../mcp/import/open` clicks the header's import button
if the dialog isn't already open, then waits for its real `bridge.importScan`
round-trip to settle (main-process fs fan-out over the fixed harness
allowlist) before returning — so a caller's very next probe read never races
an in-flight scan. `POST .../mcp/import/apply` sets the dialog's own
candidate checkboxes to EXACTLY the requested `names` (every other listed
candidate unchecked — not merely "ensure these are checked", so a caller can
apply one specific candidate at a time regardless of the dialog's own
default-checked seeding), sets the consent checkbox, clicks Apply, and waits
for the results list to visibly change before returning (a real main-process
config write, `config-write.ts`'s atomic tmp+rename). `POST .../mcp/add`
drives the Settings scope bar to the requested `scope` BEFORE the form opens
(the form seeds its target at open time): "project" means the ACTIVE tab's
workspace option (resolved through the same main-side folder list the bar
renders from; no active tab, or none rendered for it, refuses
`scope_unavailable` instead of falling back to the first open tab), "user"
the bar's User option — then fills the requested fields on the real form,
submits, and waits for the form to close or surface its error strip.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/mcp` | — | `{rows:[{name, source, enabled, dotKind, toolsBadge, commandLine}], problems, importOpen, importCandidates:[{harness, name, checked, alreadyConfigured}], consentChecked}` |
| `POST /settings/mcp/toggle` | `{name}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_toggleable"\|"did_not_toggle"}` |
| `POST /settings/mcp/add` | `{name, command?, argsText?, url?, transport?, scope?}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"form_already_open"\|"scope_unavailable"\|"did_not_open"\|"field_not_found"\|"set_failed"\|"submit_disabled"\|"did_not_settle"\|"refused"}` |
| `POST /settings/mcp/import/open` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"did_not_open"\|"scan_timeout"}` |
| `POST /settings/mcp/import/apply` | `{consent, names?}` | `{ok:true}` \| `{ok:false, reason:"dialog_not_open"\|"scan_not_loaded"\|"candidate_not_found"\|"apply_disabled"\|"apply_timeout"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"mcp"}'
curl "${A[@]}" "$B/settings/mcp"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/mcp/import/open -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/mcp/import/apply -d '{"consent":false,"names":["my-server"]}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/mcp/toggle -d '{"name":"my-server"}'
```

`ANYCODE_MCP_IMPORT_HOME=<absolute dir>` is a **dev/test-only** override for
the import scan's `home` directory (`main/index.ts`'s `mcp-config-ipc.ts`
wiring: `home: () => process.env.ANYCODE_MCP_IMPORT_HOME ?? homedir()`) — same
ethic as `ANYCODE_USER_DATA_DIR`/`ANYCODE_AUTOMATION_INFO` above: it lets a
smoke run point the import scan (`~/.claude.json`, `~/.codex/config.toml`,
`~/.zcode/cli/config.json`) at a disposable fixture directory instead of the
real machine's harness configs, with zero production code path reading it
(the production default is always the real `os.homedir()`). See
`apps/desktop/scripts/mcp-ui-smoke.mjs` for the reference wiring.

### Skills pane probe/driver (slice P7.20 F23, W4)

Exercises `SkillsPane.tsx` (the Skills management page,
`design/slice-P7.20-cut.md` §5 W3/W4) — a DOM probe/driver, same "no mirrored
state" discipline as the MCP pane probe above. `GET /settings/skills` is a
DEDICATED route: `GET /settings` and `GET /settings/mcp` stay byte-untouched
(§4 custody). An unmounted pane (Settings closed, or a different pane
selected) reads as the empty defaults below, not an error. `rows` covers
every row across BOTH groups ("Workspace and personal skills" then the
read-only "Plugin skills") in the SAME DOM order they render; `sourceKind`/
`enabled` are read off each row's own `data-skill-source`/`data-skill-enabled`
attributes (byte-parity with the on-screen badge/switch, no re-derivation);
`hasToggle` is `true` only for a row that actually renders the enable/disable
switch (a plugin row has none). `importCandidates` populates only while the
import dialog is open — there is no separate consent checkbox here (design §2
D2: the per-candidate checkbox IS the consent act, unlike MCP's forced-off +
explicit consent gate).

`POST .../skills/toggle` drives a REAL click on the named row's enable/disable
switch — round-trips through the real `SkillsBridge.setEnabled` the component
itself calls (main IPC + `skills.disabled` config write), not a synthetic
store poke; `{ok:false, reason:"not_toggleable"}` for a read-only plugin row
(no switch at all). `POST .../skills/delete` drives TWO real clicks — the
row's trash icon (opens the inline "Delete "<name>"?" confirm row), then that
row's own Delete button — same fidelity-over-shortcut posture as the rest of
this file; `{ok:false, reason:"not_deletable"}` for a plugin row (neither
control rendered). `POST .../skills/import/open` clicks the header's import
button if the dialog isn't already open, then waits for its real
`bridge.importScan` round-trip to settle (main-process fs fan-out over the
fixed harness allowlist) before returning. `POST .../skills/import/apply`
optionally sets the dialog's own candidate checkboxes to EXACTLY the requested
`ids` (candidate stable IDENTITIES, `${harness} ${sourceDir} ${name}` — never
bare names, two harnesses can share one; every other listed candidate
unchecked; omitted ⇒ leave the dialog's own current default-checked selection
as-is), drives the Settings scope bar to the requested scope before Apply —
"project" means the ACTIVE tab's workspace option (resolved through the same
main-side folder list the bar renders from; no active tab, or none rendered
for it, refuses instead of falling back to the first open tab), "user" the
bar's User option — then clicks Apply, and waits for the results list to
visibly change before returning (a real main-process convert+copy into the
target catalog).

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/skills` | — | `{rows:[{name, sourceKind, enabled, hasToggle}], problems, importOpen, importCandidates:[{id, harness, name, checked, needsConversion, alreadyPresent}]}` |
| `POST /settings/skills/toggle` | `{name}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_toggleable"\|"did_not_toggle"}` |
| `POST /settings/skills/delete` | `{name}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_deletable"\|"confirm_not_shown"\|"did_not_delete"}` |
| `POST /settings/skills/import/open` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"did_not_open"\|"scan_timeout"}` |
| `POST /settings/skills/import/apply` | `{scope, ids?}` | `{ok:true}` \| `{ok:false, reason:"scope_unavailable"\|"dialog_not_open"\|"scan_not_loaded"\|"candidate_not_found"\|"apply_disabled"\|"apply_timeout"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"skills"}'
curl "${A[@]}" "$B/settings/skills"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/skills/import/open -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/skills/import/apply -d '{"scope":"user","ids":["claude /home/x/.claude/skills imported-one"]}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/skills/toggle -d '{"name":"alpha"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/skills/delete -d '{"name":"imported-one"}'
```

`ANYCODE_SKILLS_IMPORT_HOME=<absolute dir>` is a **dev/test-only** override
for the import scan's `home` directory (`main/index.ts`'s `resolveSkillsImportHome`
wiring, same double-gate/ethic as `ANYCODE_MCP_IMPORT_HOME` above) — it lets a
smoke run point the import scan (`~/.claude/skills`, `~/.codex/skills`,
`~/.zcode/skills`, installed CC plugins) at a disposable fixture directory
instead of the real machine's harness catalogs, with zero production code
path reading it (the production default is always the real `os.homedir()`).
See `apps/desktop/scripts/skills-ui-smoke.mjs` for the reference wiring.

### Subagents pane probe/driver (slice P7.21 F21, W4)

Exercises `SubagentsPane.tsx` (the Subagents management page,
`design/slice-P7.21-cut.md` §4 W3/W4) — a DOM probe/driver, same "no mirrored
state" discipline as the Skills pane probe above. `GET /settings/subagents` is
a DEDICATED route: `GET /settings`, `GET /settings/mcp`, and `GET
/settings/skills` all stay byte-untouched (§4 custody). An unmounted pane
(Settings closed, or a different pane selected) reads as the empty defaults
below, not an error. `rows` covers every row across all three groups
(Built-in -> User -> Plugin) in the SAME DOM order they render; `sourceKind`
is read off each row's own `data-subagent-source` attribute, `toolsBadge`/
`description` off its own badge/description text (byte-parity with the
on-screen row); `editable` is `true` only for a row that renders a mutation
controls cell at all (a built-in/plugin row has none). `editor` populates only
while the in-app editor dialog is open — a closed editor reads as
`{open:false, mode:null, tab:null, ...blank fields}`.

`POST .../subagents/editor/open` drives a REAL click on either the header's
"Create subagent" button (`name` omitted) or the named row's Edit button
(`name` given — `{ok:false, reason:"not_editable"}` for a read-only built-in/
plugin row, which renders no Edit button at all); the edit path round-trips
through a real `bridge.read()` IPC call before the dialog mounts.
`POST .../subagents/editor/set` drives the SAME Name/Description/Body fields
and tool-choice chips the editor form renders — a partial patch, only the
provided keys are touched, via native-setter + dispatched `input` events (no
`aria-label` exists on these fields; they are identified structurally by
walking to the `.settings-field` whose own label text matches).
`POST .../subagents/editor/preview` clicks the Preview tab (if not already
selected) and waits for the REAL `bridge.preview()` round-trip to settle —
this is core's actual `buildSubagentSystemPrompt` builder (design §2-D4), not
a lookalike; the response carries the rendered system prompt + the effective
tool list. `POST .../subagents/editor/save` clicks Save and waits for either
the dialog to close (success) or a refusal message to appear (rejected —
`issues[]` carried alongside, the SAME validation detail the dialog itself
renders). `POST .../subagents/delete` drives the SAME two real clicks as
`.../skills/delete` (trash icon -> confirm row's own Delete button);
`{ok:false, reason:"not_deletable"}` for a built-in/plugin row (neither
control rendered) — this is how the live smoke proves `general-purpose`
refuses deletion.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/subagents` | — | `{rows:[{name, sourceKind, toolsBadge, description, editable}], problems, editor:{open, mode, tab, name, description, tools, body, canSave, error, issues, previewLoading, previewSystemPrompt, previewEffectiveTools}}` |
| `POST /settings/subagents/editor/open` | `{name?}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"already_open"\|"row_not_found"\|"not_editable"\|"did_not_open"}` |
| `POST /settings/subagents/editor/set` | `{name?, description?, tools?, body?}` | `{ok:true}` \| `{ok:false, reason:"editor_not_open"\|"field_not_found"\|"set_failed"}` |
| `POST /settings/subagents/editor/preview` | `{}` | `{ok:true, systemPrompt, effectiveTools}` \| `{ok:false, reason:"editor_not_open"\|"preview_tab_not_found"\|"preview_timeout"\|"preview_unavailable"}` |
| `POST /settings/subagents/editor/save` | `{}` | `{ok:true}` \| `{ok:false, reason, issues?}` |
| `POST /settings/subagents/delete` | `{name}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_deletable"\|"confirm_not_shown"\|"did_not_delete"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"subagents"}'
curl "${A[@]}" "$B/settings/subagents"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/subagents/editor/open -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/subagents/editor/set -d '{"name":"summarizer","description":"Summarizes code.","body":"You summarize code."}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/subagents/editor/preview -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/subagents/editor/save -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/subagents/delete -d '{"name":"summarizer"}'
```

`ANYCODE_SUBAGENTS_HOME=<absolute dir>` is a **dev/test-only** override for
the admin scan's user-scope `home` directory (`main/index.ts`'s
`resolveSubagentsHome` wiring, same double-gate/ethic as
`ANYCODE_SKILLS_IMPORT_HOME` above) — it lets a smoke run point the user-scope
root (`<home>/.anycode/agents/*.md`) at a disposable fixture directory instead
of the real machine's `~`, with zero production code path reading it (the
production default is always the real `os.homedir()`). See
`apps/desktop/scripts/subagents-ui-smoke.mjs` for the reference wiring.

### Profile pane probe/driver (slice P7.22 F19, W4; period/models/refresh added)

Mirrors `ProfilePane.tsx` (the Settings "Profile" usage-stats page,
`design/slice-P7.22-cut.md` §1/§4 W3/W4) — a DOM probe/driver, same "no
mirrored state" discipline as the Subagents pane probe above. `GET
/settings/profile` is a DEDICATED route: `GET /settings`, `GET
/settings/mcp`, `GET /settings/skills`, and `GET /settings/subagents` all
stay byte-untouched (§4 custody). An unmounted pane (Settings closed, or a
different pane selected) reads as the empty defaults below, not an error —
so does the brief pre-fetch "Loading profile…" moment (the pane root is
mounted but the stats body hasn't rendered yet); a caller polls
`GET /settings/profile` until `tiles.length > 0` (or `emptyStateHero`/
`frozenBanner`) settles, same posture as the Skills pane probe's import-scan
poll. `tiles`/`insights`/`topTools` are read straight off the rendered tile
captions/values, insight label/value rows, and top-tools row names
(byte-parity with the on-screen strip); `heatmapNonEmptyCells` counts
rendered heatmap cells whose intensity bucket is non-zero (bucket 0 is
reserved for both zero-token days AND grid-alignment padding cells, so this
is exactly "how many days in the 12-month window have tokens").
`telemetryEnabled`/`killSwitchActive` are read off the toggle switch's own
`aria-checked`/`disabled` attributes. `emptyStateHero` is `true` only for the
`hero` branch (no data + disabled); `frozenBanner` is `true` only for the
`banner` branch (data present + disabled — "Telemetry is off — stats are
frozen").

widened this SAME dedicated route (an additive shape change, same
posture as `GET /state`'s `engine` field) with everything slice 2
shipped and the original W4 probe never picked up: `period` is which
`.profile-period-button` currently reads `aria-pressed="true"`, mapped back
to a `ProfilePeriod` purely by DOM POSITION — `PeriodControl` renders
`PROFILE_PERIODS.map(...)` in that exact order and stamps no `data-period`
attribute, so button position `i` always corresponds to `PROFILE_PERIODS[i]`
(imported straight from `ProfilePane.tsx`, so this mapping can never drift
from what the component renders); it defaults to `"all"` whenever the
control isn't rendered at all (unmounted, still loading, or the hero/
io-error branch). `periods` is that same static four-entry catalog, always
present regardless of mount/branch — same "always the static catalog"
posture as start-screen's `availableEngines`. `coverageNotice` is
`.profile-coverage-notice`'s rendered text, or `null` when it isn't rendered
(scan never truncated, or the selected period's start is already within the
covered range). `models` is the currently rendered `.profile-model-row` list
(the collapsed 8-row slice, or the full list once expanded);
`modelsTotalCount` is the TRUE total row count regardless of collapse state —
while collapsed it's parsed straight off the `.profile-show-all-models`
button's own "Show all (N)" text (the only place N is rendered at that
point, since the DOM itself only carries the 8-row slice); `modelsExpanded`
mirrors that same button reading "Show less". `tools` adds per-row call
counts (`.profile-top-count`, parsed to a number) the pre-172 `topTools`
never carried — `topTools` itself stays byte-untouched (name-only) for any
existing caller. `insights` gains `tokensInPeriod` (the "Tokens in period"
row) — the value the period-switch DoD below is anchored on, distinct from
the lifetime-scoped tiles row.

`POST .../profile/telemetry` drives a REAL click on the toggle switch — always
flips the CURRENT effective state (mirrors a real click, `ProfilePane.tsx`'s
own `nextTelemetryToggleValue`; there is no separate "set to X" request
shape), round-tripping through the real `ProfileBridge.setTelemetry` the
component itself calls (main IPC + `setUserTelemetryEnabled`'s atomic,
sibling-preserving user-config write); `{ok:false, reason:"toggle_disabled"}`
when the `ANYCODE_TELEMETRY` env kill-switch has the switch rendered
`disabled`.

`POST .../profile/period` drives a REAL click on the `.profile-period-button`
at the DOM position matching the requested `period` (found via the same
`PROFILE_PERIODS` catalog `period`/`periods` above use) — a pure client-side
`setState` inside `ProfileBody` (`PeriodControl`'s own `onChange`), no IPC
round trip at all, same "real click, no reinvented vocabulary" discipline as
every other driver in this file. `POST .../profile/models/toggle` drives a
REAL click on `.profile-show-all-models` — always flips the CURRENT
collapsed/expanded state, same unary posture as the telemetry toggle;
`{ok:false, reason:"expander_not_present"}` covers both "nothing to expand"
(`<= PROFILE_MODELS_COLLAPSED_ROWS` total rows, so `ToolsAndModelsColumn`
never rendered the button) and "the click itself never fired" — a caller
wanting to tell those apart reads `GET /settings/profile`'s `modelsTotalCount`
first. `POST .../profile/refresh` drives a REAL click on the toolbar's
`.profile-refresh-button`, the SAME button `ProfilePane.tsx`'s own `refresh()`
handler is wired to (a genuine `bridge.getStats()` IPC round trip, re-scanning
the telemetry directory — not cosmetic); `changed` is a real before/after diff
of everything this probe can see (tiles, branch, insight rows, model rows,
coverage notice) — `changed:false` after a genuinely fast re-fetch that
happened to return identical data (no new telemetry recorded since the last
read) is a normal, honest reading, **not** folded into `ok` as a failure. This
is the one action route in this file whose verdict is a real diff rather than
a plain `{ok:true}`, precisely because "the handler ran without throwing" was
found insufficient once before (a past live smoke's own finding) — a caller
that needs to know whether NEW numbers actually landed reads `changed`
instead of trusting a bare `ok:true`.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/profile` | — | `{mounted, tiles:[{label, value}], insights:{tokensInPeriod, totalSessions, totalRuns, toolCalls, subagentRuns, mostUsedModel}, topTools:[name], tools:[{name, count}], heatmapNonEmptyCells, telemetryEnabled, killSwitchActive, truncated, emptyStateHero, frozenBanner, period, periods:[{period, label}], coverageNotice, models:[{model, tokens}], modelsTotalCount, modelsExpanded, phase:"skeleton"\|"cached-updating"\|"refreshing"\|"ready"\|"unknown", catchingUp, backlogRemaining, pendingExactSessions, activityRefining, refreshEnabled, rebuildAvailable, rebuildArmed, coverageCollapseNote, updateError}` |
| `POST /settings/profile/telemetry` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"toggle_not_present"\|"toggle_disabled"\|"did_not_toggle"}` |
| `POST /settings/profile/period` | `{period:"today"\|"7d"\|"30d"\|"all"}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"invalid_period"\|"control_not_present"\|"did_not_switch"}` |
| `POST /settings/profile/models/toggle` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"expander_not_present"\|"did_not_toggle"}` |
| `POST /settings/profile/refresh` | `{}` | `{ok:true, changed:boolean}` \| `{ok:false, reason:"pane_not_mounted"\|"refresh_not_present"\|"busy"\|"did_not_start"\|"did_not_settle"}` |
| `POST /settings/profile/rebuild` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"rebuild_not_present"\|"busy"\|"did_not_arm"\|"did_not_start"\|"did_not_settle"}` |
| `GET /settings/layout` | — | `{mounted, activePane, windowInnerWidth, windowInnerHeight, container:{left,right,width}, pane:{left,right,width,scrollHeight,clientHeight,scrollable}, content:{left,right,width}, header:{left,right,width}, scrollbarGap}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"profile"}'
curl "${A[@]}" "$B/settings/profile"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/profile/telemetry -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/profile/period -d '{"period":"7d"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/profile/models/toggle -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/profile/refresh -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/profile/rebuild -d '{}'
curl "${A[@]}" "$B/settings/layout"
```

**S5 — why `refresh` grew three more refusals.** Before the
Refresh button was always enabled, so a delivered `.click()` was proof the
gesture happened. It no longer is: the button is held (`disabled`) for the
length of every pass, including the automatic catch-up chain that runs while
`data-profile-phase` still reads `ready`, and a disabled button swallows a
click silently. The route therefore refuses `busy` instead of clicking into a
held button, requires the busy window to actually open (`did_not_start`), and
waits for it to close **including** `data-profile-catchup` before reporting
`ok` (`did_not_settle` on timeout, 60 s — a full uncached pass over the
owner's own 60 767-file telemetry directory measured 16.2 s). Stopping at
`refreshing -> ready` while the catch-up flag is still set would be the same
false `ok:true` one step later. `GET /settings/profile` exposes every one of
those observables (`phase`, `catchingUp`, `refreshEnabled`, and both work-left
counters), so a caller can watch a pass instead of inferring it.

**The two counters, and why both.** `backlogRemaining` (sink files the last
pass left unread) and `pendingExactSessions` (cross-file sessions whose exact
activity pass has not converged) are read straight off the pane root's
`data-profile-backlog` / `data-profile-pending-exact` — NOT parsed out of the
rendered "N files left" copy, which reworded three times and whose
next rewording would have turned the probe's reading into a silent `0`. The
pane is done only when BOTH are `0`: the automatic catch-up chain continues
while either is non-zero, so a caller polling the backlog alone stops one pass
early whenever the budget cut fell inside the exact-activity pass. Both read
`null` when the pane publishes no view at all (the `skeleton` phase, the
io-error branch, or an unmounted pane) — "not observable", never "nothing
left".

**`coverageCollapseNote`** is the pane's coverage-collapse banner
(`.profile-stale-note`), and the only outside view of the guard behind it: an
`{ok:true}` pass whose aggregate came back EMPTY while the same answer admitted
it was truncated does NOT replace the numbers on screen. `tiles` look identical
with and without the guard, and the pane's other two notes (`coverageNotice`,
`updateError`) stay `null` through it, so a driver that did not read this field
could not tell live numbers from held-over ones. The text names which of three
states the pane is in: the next pass retries by itself, repeated passes made no
progress (Refresh to try again), or the newest file is over the per-file scan
limit and no pass will ever get behind it.

**`POST /settings/profile/rebuild`** drives the footer's cache-rebuild
gesture. It is two steps in the pane ("Rebuild the stats cache" then "Rebuild
now"), NOT a modal — `window.prompt`/`confirm`/`alert` throw under this
Electron configuration, so a dialog-guarded action would be dead in
production with a green gate — and this single route performs both clicks,
cancelling the armed state again if the confirm cannot be delivered.

**`GET /settings/layout`** is the geometry probe defect 1 needed and
no route had: `scrollbarGap` is `container.right - pane.right`, the dead space
to the right of the scroll port. It is a property of `.settings-pane`, the
scroll port shared by every settings pane, so one reading covers all of them.

`ANYCODE_PROFILE_HOME=<absolute dir>` is a **dev/test-only** override for the
Profile pane's user-scope `home` directory (`main/index.ts`'s
`resolveProfileHome` wiring, same double-gate/ethic as
`ANYCODE_SUBAGENTS_HOME` above) — it lets a smoke run point the telemetry-
config/sink-dir resolution (`<home>/.anycode/telemetry`,
`<home>/.anycode/config.json`) at a disposable fixture directory instead of
the real machine's `~`, with zero production code path reading it (the
production default is always the real `os.homedir()`). Profile has no
per-tab workspace concept at all — this is the ONLY home lever the pane
needs (unlike skills/subagents, which also take a `workspaceForTab`). See
`apps/desktop/scripts/profile-ui-smoke.mjs` for the reference wiring.

### Vision pane probe/driver (slice E2c)

Mirrors `VisionPane.tsx` (the Settings "Vision" recognizer-fallback page) — a
DOM probe/driver, same "no mirrored state" discipline as the Profile pane
probe above. `GET /settings/vision` is a DEDICATED route: every prior
`/settings*` probe stays byte-untouched. An unmounted pane (Settings closed,
or a different pane selected) reads as the empty defaults below, not an
error. `enabled`/`currentPairText` mirror the on-screen "On"/"Off" badge and
the "`<label>` · `<modelId>`" text beside it; `connectionOptions` is every row
of the recognizer `<select>` in storage order (`id`, the option's own
rendered `label` — the DECORATED " — OAuth" string for a non-selectable row,
byte-parity with what is on screen — `selectable`, and `proxyWarning`, a
`VisionPane.tsx`-only `data-proxy-warning` attribute this probe needed: the
component itself only ever prints the SELECTED option's own warning prose as
a separate hint, never per-option, so this is the one way to see which
OTHER options carry one before picking them). `modelHints` is the model
`<datalist>`'s suggestion ids, in rendered order. `saveDisabled`/
`probeDisabled` are the Save/Probe buttons' own live `disabled` reading;
`turnOffDisabled` is `null` when the fallback is off (neither "Turn off" nor
"Really turn off?" is rendered at all — the control reads as ABSENT, not
merely "not disabled"), else whichever of the two the two-step gesture
currently shows. `errorText`/`probeResultText`/`probeResultOk` read two
DIFFERENT elements this probe needed its own `vision-pane-error`/
`vision-pane-probe-result` marker classes to tell apart — both can render
under the bare `settings-notice`/`settings-notice-ok` classes VisionPane.tsx
shares with a dozen other panes, and error vs. probe result are never both
showing at once (every handler clears the other before it runs), so the
marker class is what tells a caller WHICH one it is looking at.

`POST .../vision/connection` drives a REAL `<select>` value-pick (a native
`change` event, `visionSubmitDisabled`'s own local `useState`, no IPC round
trip) — `{ok:false, reason:"option_not_present"}` when `connectionId` names
no option in the select, OR names one that is itself disabled (an OAuth
connection; a real user cannot pick a disabled `<option>` through the native
control either). `POST .../vision/model` drives a REAL keystroke into the
model `<input>` (`setNativeInputValue`, same local `useState`, no IPC round
trip) — the empty string is a legal body (typing a blank field is not the
same refusal as trying to Save one). `POST .../vision/save` and
`POST .../vision/probe` each drive a REAL click on their own button and then
wait for it to go busy and back — `{ok:false, reason:"save_disabled"}` /
`{ok:false, reason:"probe_disabled"}` when the button is currently disabled
(most commonly `visionSubmitDisabled`'s own blank-model/no-connection guard),
`{ok:false, reason:"did_not_start"}` if the click never visibly began
anything, `{ok:false, reason:"did_not_settle"}` on timeout. Both round-trip a
REAL channel — `recognizerSet`/`recognizerProbe` — never a synthetic bridge
poke: Save persists `settings.recognizer`, Probe resolves the CANDIDATE pair
through the exact same production ladder a live run uses, whether or not it
has ever been saved (`main/recognizer-probe.ts`). Probe's own settle deadline
is the file's single longest (65 s, see `VISION_PANE_PROBE_DEADLINE_MS` in
`automation.ts` for why) — it spawns a real child process against whatever
provider the candidate connection names, and a caller of this route may well
be exercising the failure path (an unreachable/hanging endpoint) on purpose.

`POST .../vision/turnoff` drives the pane's own two-step "off" switch. It is
two steps in the pane ("Turn off" then "Really turn off?"), NOT a modal —
`window.prompt`/`confirm`/`alert` throw under this Electron configuration, so
a dialog-guarded switch would be dead in production with a green gate — and
this single route performs both clicks (an already-armed gesture from a
previous, abandoned call is confirmed directly rather than re-armed, same
posture as `POST /settings/profile/rebuild`). `{ok:false,
reason:"turnoff_not_present"}` covers "the fallback is already off" (neither
button is rendered) and a click landing on a since-removed button;
`{ok:false, reason:"turnoff_disabled"}` when the currently-showing button is
disabled; `{ok:false, reason:"did_not_arm"}` if the first click never
produced the confirm button; `{ok:false, reason:"did_not_settle"}` if the
confirm click's real `recognizerSet({recognizer: null})` never resolved (a
failure leaves the armed button standing, re-enabled, with `errorText` now
set — an honest timeout, not a false `ok:true`).

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/vision` | — | `{mounted, enabled, currentPairText, connectionOptions:[{id, label, selectable, proxyWarning}], selectedConnectionId, modelValue, modelHints:[id], saveDisabled, probeDisabled, turnOffDisabled, errorText, probeResultText, probeResultOk}` |
| `POST /settings/vision/connection` | `{connectionId}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"option_not_present"\|"did_not_select"}` |
| `POST /settings/vision/model` | `{modelId}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"field_not_present"\|"did_not_commit"}` |
| `POST /settings/vision/save` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"save_not_present"\|"save_disabled"\|"did_not_start"\|"did_not_settle"}` |
| `POST /settings/vision/probe` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"probe_not_present"\|"probe_disabled"\|"did_not_start"\|"did_not_settle"}` |
| `POST /settings/vision/turnoff` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"turnoff_not_present"\|"turnoff_disabled"\|"did_not_arm"\|"did_not_settle"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"vision"}'
curl "${A[@]}" "$B/settings/vision"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/vision/connection -d '{"connectionId":"conn-1"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/vision/model -d '{"modelId":"glm-5.3-flash"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/vision/save -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/vision/probe -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/vision/turnoff -d '{}'
```

### Slash-command menu probe/driver (slice P7.23 F24, W4)

Mirrors the composer's `/`-triggered command menu (`Composer.tsx`/
`SlashMenu.tsx`, `design/slice-P7.23-cut.md` §7) — a DOM probe + two textarea
drivers, same "no mirrored state" discipline as the model-pill/ctx-popover
probes above. `GET .../slash-menu` refuses `tab_not_active` exactly like
`GET .../model-pill` (the composer only ever mounts inside the active tab's
`ActiveTabBody`); `ok:true, open:false` (`items:[]`) is a normal reading, not
an error — no trigger active, or the menu is closed/dismissed/zero-matched.
`draft` is the live textarea value (doubling as the insert-assert — a
selected skill row replaces the slash token with `$name `, directly
observable here); `query` is recomputed via the SAME pure `slashQueryAt`
`Composer.tsx` itself calls every render, so it cannot drift. `items`/
`selectedIndex` are read straight off the RENDERED `.slash-menu-row` nodes
(never re-filtered independently) — a row's `highlighted` flag is "does this
row's name contain at least one `<b>` match span" (`SlashMenu.tsx`'s own
`renderHighlightedName`); `section` is derived from DOM position relative to
the (at most one) `.slash-menu-section` "Skills" header.

`POST .../slash-menu/type` and `POST .../slash-menu/key` drive the REAL
`<textarea>` the same way a real keystroke would — `type` sets the value
through the native `HTMLTextAreaElement` value setter (a bare `.value=` is
invisible to React) then dispatches a real bubbling `input` event, with the
caret explicitly placed at the end BEFORE that dispatch; `key` dispatches a
real `KeyboardEvent("keydown")` so `Composer`'s own `onKeyDown` handler runs
unmodified. Neither driver recomputes the menu's open/selection state itself
— both are pure DOM mutations the SAME component-owned effects react to, so a
follow-up `GET .../slash-menu` is the only way to observe the result (same
"drive the real node, read the real render" discipline as the model-pill/
ctx-popover drivers above).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/slash-menu` | — | `{ok:true, open, query, selectedIndex, draft, items:[{name, section:"commands"\|"skills", sourceLabel?, disabled, highlighted}]}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"}` |
| `POST /tabs/:tabId/slash-menu/type` | `{text:string}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |
| `POST /tabs/:tabId/slash-menu/key` | `{key:"ArrowDown"\|"ArrowUp"\|"Enter"\|"Tab"\|"Escape"}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"\|"unknown_tab"\|"not_present"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/slash-menu/type -d '{"text":"/mod"}'
curl "${A[@]}" "$B/tabs/$TAB/slash-menu"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/slash-menu/key -d '{"key":"ArrowDown"}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/slash-menu/key -d '{"key":"Enter"}'
```

Skills-section rows come from the SAME `SKILLS_LIST_CHANNEL` scan every other
skills probe reads (`ANYCODE_SKILLS_IMPORT_HOME`-overridable, dev/test only —
see the Skills pane probe/driver section above). See
`apps/desktop/scripts/slash-menu-ui-smoke.mjs` for the reference wiring.

### Keyboard shortcuts pane probe/driver (slice P7.24 F20, W4)

Mirrors `KeyboardShortcutsPane.tsx` (the Settings "Keyboard shortcuts" page,
`design/slice-P7.24-cut.md` §1.4/§4 W3/W4) — a DOM probe/driver, same "no
mirrored state" discipline as the Profile pane probe above. `GET
/settings/shortcuts` is a DEDICATED route: every prior `/settings*` probe
stays byte-untouched (§4 custody). An unmounted pane (Settings closed, or a
different pane selected) reads as the empty defaults below, not an error.
Each row's `bindings` are the rendered badge chord strings (already run
through `formatBinding`, e.g. `"⌘J"`, never a raw persisted chord string);
`overridden` mirrors the row's own Reset button; `unassigned` the
"Unassigned" pill; `recording` whether this row currently owns the live
recording chip. `errorText` is the recording chip's inline refusal text
("Use ⌘/Ctrl + key" / "Reserved shortcut" / `Already used by "..."`) — `null`
both when nothing is recording and while a chip is showing its neutral "Press
shortcut…" placeholder (no refusal yet).

`POST .../shortcuts/record` drives a REAL click on a slot's pencil
(`slotIndex` provided) or the "+ Add" button (`slotIndex` omitted — appends
past the current end), entering record mode; `{ok:false,
reason:"not_editable"}` for the two structural read-only rows (`tab.activate`,
`turn.interrupt`). `POST .../shortcuts/press` dispatches a REAL,
capture-visible `window` `keydown` carrying the platform-primary modifier
(`metaKey` on darwin / `ctrlKey` elsewhere) — while a row is recording, the
pane's OWN capture-phase listener sees it first (exactly like a live
keystroke) and the caller polls `GET /settings/shortcuts` afterward for the
badge to update or a refusal to appear (the commit itself round-trips through
an async `setPatch` write, so this driver carries no built-in settle-wait,
same posture as the slash-menu `key` driver above); with Settings closed (or
a different pane active) the IDENTICAL call instead exercises the REAL global
shortcut dispatch path (`App.tsx`'s `matchKeymap` handler) — the one seam
that proves a rebind took effect end-to-end, not just that the Settings row
displays it. `POST .../shortcuts/remove` clicks a badge's "×";
`POST .../shortcuts/reset` clicks the row's Reset button — both round-trip
through the real `store.setPatch` settings.json write and carry the same
commit-race `waitUntil` guard as `mcpToggle`/`skillsToggle`.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/shortcuts` | — | `{mounted, query, rows:[{action, name, description, editable, bindings:[string], overridden, unassigned, recording}], errorText}` |
| `POST /settings/shortcuts/record` | `{action:string, slotIndex?:number}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_editable"\|"control_not_present"\|"did_not_start"}` |
| `POST /settings/shortcuts/press` | `{key:string, mod:boolean, shift?:boolean}` | `{ok:true}` |
| `POST /settings/shortcuts/remove` | `{action:string, slotIndex:number}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"control_not_present"\|"did_not_remove"}` |
| `POST /settings/shortcuts/reset` | `{action:string}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"row_not_found"\|"not_overridden"\|"control_not_present"\|"did_not_reset"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"shortcuts"}'
curl "${A[@]}" "$B/settings/shortcuts"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/shortcuts/record -d '{"action":"terminal.toggle"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/shortcuts/press -d '{"key":"d","mod":true}'
curl "${A[@]}" "$B/settings/shortcuts"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/shortcuts/reset -d '{"action":"terminal.toggle"}'
```

The persisted override lands at the SAME `ANYCODE_SETTINGS_PATH`-overridable
`settings.json` every other settings-persisting probe/driver above writes to
(`keybindings.overrides`, `shared/settings.ts`) — no dedicated home lever of
its own. See `apps/desktop/scripts/keybindings-ui-smoke.mjs` for the
reference wiring.

### Provider connections pane probe/driver (W12)

Mirrors the Settings dialog's Provider pane (`ConnectionTile`/
`ConnectionDrawer.tsx`) — a DEDICATED route, every prior `/settings*` probe
above stays byte-untouched. `GET /settings/provider` reads the mounted grid
AND the drawer (either the Settings dialog's `ConnectionDrawer` or
WelcomeScreen's chrome-free first-run embed) in one read, same "no mirrored
state" discipline as every other pane probe: `mounted:false` when the grid
isn't rendered, `drawer.open:false` when neither embed is. `rows[].statusTone`
is the tile's own `connection-tile-status-<tone>` class suffix (never a
re-derived guess); `drawer.stage` is `"template"` before a connection exists
yet or `"credential"` once metadata is minted and the credential section has
activated (add/edit sequencing).

`POST .../provider/add` clicks the trailing "+ Add connection" tile.
`POST .../provider/tile` clicks a tile's own select button (make-default for
new sessions — a no-op, `{ok:true}`, if it's already the default).
`POST .../provider/menu` opens a tile's overflow menu (if not already open)
and invokes ONE of its four actions (`edit`|`replace_key`|`check`|`delete`);
`delete` additionally drives the inline confirm popover's own Delete button —
a distinct node from the menu item that opened it. `POST
.../provider/drawer/set` drives the drawer's fields via the same
native-setter discipline as every other form driver in this channel, setting
only the fields present in the body. `POST .../provider/drawer/submit` /
`save-key` / `clear-key` click the drawer's own buttons and settle once the
settings-store's `snapshot` object reference changes (a fresh object on every
successful `connectionCreate`/`Update`/`setSecret`/`clearSecret` round-trip —
more reliable than the rendered text, which can read byte-identical
before/after a same-shaped credential replace). `POST .../provider/drawer/close`
mirrors X-then-Done-then-refusal — the WelcomeScreen embed has neither.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/provider` | — | `{mounted, envOverrideVisible, rows:[{connectionId, providerName, displayName, model, statusText, statusTone, selected, menuOpen, confirmingDelete}], drawer:{open, embedded, stage, providerId, templateLocked, label, model, transport, transportOptions, baseUrlVisible, baseUrl, maxOutputTokens, maxOutputTokensPresets:[{label,selected}], authKind, apiKeyEntered, credentialStatusText, oauthPending, primaryButtonLabel, primaryButtonEnabled, saveKeyEnabled, clearKeyEnabled}}` |
| `POST /settings/provider/add` | `{}` | `{ok:true}` \| `{ok:false, reason:"grid_not_mounted"\|"add_tile_not_present"\|"did_not_open"}` |
| `POST /settings/provider/tile` | `{connectionId}` | `{ok:true}` \| `{ok:false, reason:"grid_not_mounted"\|"connection_not_found"\|"tile_not_present"\|"did_not_settle"}` |
| `POST /settings/provider/menu` | `{connectionId, action:"edit"\|"replace_key"\|"check"\|"delete"}` | `{ok:true}` \| `{ok:false, reason:"grid_not_mounted"\|"connection_not_found"\|"menu_trigger_not_present"\|"menu_did_not_open"\|"menu_item_not_present"\|"confirm_did_not_open"\|"confirm_delete_not_present"\|"did_not_settle"}` |
| `POST /settings/provider/drawer/set` | `{providerId?, label?, model?, transport?, baseUrl?, maxOutputTokens?, maxOutputTokensPreset?, apiKey?}` | `{ok:true}` \| `{ok:false, reason:"drawer_not_open"\|"<field>_unavailable"}` — `maxOutputTokens` is a STRING (what the number input holds), so a driver can type a deliberately malformed value to exercise the field's own refusal; the input exists only while the Custom segment is shown, so click Custom (`maxOutputTokensPreset:"Custom"`) in an earlier call first. `maxOutputTokensPreset` clicks a Max output segment BY LABEL (`Default`/`8192`/`16384`/`32768`/`Custom`; shown as 8K/16K/32K) and is applied AFTER `maxOutputTokens`, so sending both means "type a value over an already-open Custom input" |
| `POST /settings/provider/drawer/submit` | `{}` | `{ok:true}` \| `{ok:false, reason:"drawer_not_open"\|"submit_disabled"\|"button_not_present"\|"did_not_settle"}` |
| `POST /settings/provider/drawer/save-key` | `{}` | `{ok:true}` \| `{ok:false, reason:"drawer_not_open"\|"save_key_disabled"\|"button_not_present"\|"did_not_settle"}` |
| `POST /settings/provider/drawer/clear-key` | `{}` | `{ok:true}` \| `{ok:false, reason:"drawer_not_open"\|"clear_key_disabled"\|"button_not_present"\|"did_not_settle"}` |
| `POST /settings/provider/drawer/close` | `{}` | `{ok:true}` \| `{ok:false, reason:"no_close_affordance"\|"close_control_not_present"\|"did_not_close"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"provider"}'
curl "${A[@]}" "$B/settings/provider"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/add -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/drawer/set -d '{"providerId":"z-ai","label":"Work"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/drawer/submit -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/drawer/set -d '{"apiKey":"sk-..."}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/drawer/save-key -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/provider/drawer/close -d '{}'
```

### Codex pane probe/driver (codex-profiles W4-F0, findings S1-1 probe (a))

Mirrors `CodexEnginePane.tsx` (the Settings "Codex" page: the binary/manifest
block plus the per-profile Accounts list, codex-profiles cut §2/§4/§7) — a DOM
probe/driver, same "no mirrored state" discipline as the MCP/Skills pane
probes above. `GET /settings/codex` is a DEDICATED route: every prior
`/settings*` probe stays byte-untouched (§4 custody). An unmounted pane
(Settings closed, or a different pane selected) reads as `mounted:false`
(binary `null`, empty rows/notices), not an error. `binary` carries the
DoD-probe facts: status headline/tone/detail, the `<code>` binary path + its
"(source)" label, the supported range / recommended version / manifest source
parsed off the pane's own description lines, the Install/Update primary
button's rendered label+disabled state (`installButton`, `null` when the
binary is already usable), `riskToggleVisible` (the "Use anyway" button,
`update_required` only), and every binary action button with its disabled
state. Each `rows[]` entry is one Accounts row: label, status
headline/tone/detail, rendered quota lines (already derived from live
`windowDurationMins`), the row's action buttons, and `signingIn`. CUSTODY
(cut §4.4): the account e-mail is NEVER carried — only `emailRendered`
(presence), so a smoke run's HTTP log cannot capture the owner's address.
`notices` carries the pane's `.settings-notice` alerts (install failures, the
untested-version warning) — the assert surface for S2's offline degradation.

The three POST drivers fire REAL clicks on the pane's own buttons — the
"Install …"/"Update to …" primary, "Recheck all", "Refresh manifest" — so
each runs the exact `bridge.install`/`recheck`/`manifestRefresh` controller
call the button's own onClick makes (one product path; the IPC
channels are never re-invoked from the channel). All three are
fire-and-return (no built-in settle wait, `shortcutsPressChord` posture):
install downloads a real artifact and recheck runs sequential doctor passes —
the caller polls `GET /settings/codex` for the status/actions to change.

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/codex` | — | `{mounted, binary:{statusHeadline, statusTone, statusDetail, binaryPath, sourceLabel, supportedRange, recommended, manifestSource, installButton:{label,disabled}\|null, riskToggleVisible, actions:[{label,disabled}]}\|null, rows:[{label, statusHeadline, statusTone, statusDetail, emailRendered, quotaLines, buttons:[{label,disabled}], signingIn}], notices:[string]}` |
| `POST /settings/codex/install` | `{}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"button_not_present"\|"button_disabled"}` |
| `POST /settings/codex/recheck` | `{}` | same result shape |
| `POST /settings/codex/manifest-refresh` | `{}` | same result shape |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"codex"}'
curl "${A[@]}" "$B/settings/codex"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/install -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/recheck -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/manifest-refresh -d '{}'
```

### Codex profile chip probe/driver (codex-profiles W4-F0, findings S1-1 probe (b))

Mirrors the StartScreen's codex account-profile chip (`StartScreen.tsx`, cut
§3.3/W3-F: the chip next to the Agent selector, rendered only for a codex
draft with registered profiles) — a DOM probe/driver reusing the model-pill
CSS vocabulary under `.start-codex-profile`. `GET /start-screen/codex-profile`
is a DEDICATED route: `GET /start-screen` and its `StartScreenState` shape
stay byte-untouched. `chipVisible:false` (empty defaults) is a normal
reading — a core draft, no registered profiles, or NO draft at all; combined
with `draftActive:false` that last case IS the read-only-after-start
observability (once a session starts the start screen unmounts, the chip with
it, and the pick driver refuses `not_present`). `options` are read off the
RENDERED popover rows — `{label, disabled, current}` per row, populated only
while `menuOpen` — and `addAccountLast` asserts the popover's LAST button is
the "Add account…" row (the F-S dropdown-order gate). `draftCodexProfileId`
is the tabs-store draft's raw pick (`null` = System default), the assert
target after a pick.

`POST /start-screen/codex-profile` takes a union body: `{open}` fires a real
click on the chip button; `{pick}` clicks the Nth RENDERED option row
(auto-opening the popover first) — rows carry no stable id in the DOM, so
index into the render order is the row's address, `modelPillPick`'s
clickItemAt discipline. A DISABLED row's pick is deliberately FIRED, not
pre-refused: the click no-ops (browser semantics), so a live smoke proves the
PRODUCT's signed_out lockout by observing `draftCodexProfileId` unchanged and
the popover still open — not this channel's guard standing in front of it.

| Method / path | Body | Returns |
|---|---|---|
| `GET /start-screen/codex-profile` | — | `{ok:true, chipVisible, label, menuOpen, options:[{label,disabled,current}], addAccountLast, draftActive, draftCodexProfileId}` |
| `POST /start-screen/codex-profile` | `{open:boolean}` \| `{pick:number}` | `{ok:true}` \| `{ok:false, reason:"not_present"\|"did_not_open"\|"did_not_close"\|"unknown_option"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/engine -d '{"engineId":"codex"}'
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/codex-profile -d '{"open":true}'
curl "${A[@]}" "$B/start-screen/codex-profile"
curl "${A[@]}" "${J[@]}" -X POST $B/start-screen/codex-profile -d '{"pick":0}'
```

### Rollout-import dialog probe/driver (codex-profiles W4-F0, findings S1-1 probe (c))

Mirrors the "Import a Codex session" dialog (`CodexRolloutImportDialog.tsx`,
cut §8.8: Settings → Codex → pick a profile → pick a rollout → honest loss
report → pick a model → Import & open) — a DOM probe/driver, same "no
mirrored state" discipline as the MCP import dialog above. A closed dialog
reads as `open:false` with empty defaults, not an error. `rollouts[]` are the
rendered rows, **custody-redacted** (see the custody norm below):
`timestamp`/`size` are the component's own deterministic UTC/size labels
(product-generated, legal raw); `fileName` is the row's machine-generated
identity (the row's own `data-file-name`) — the rollout's path RELATIVE to
the profile's `sessions/` directory, `YYYY/MM/DD/rollout-<safe>.jsonl`
(matched by the main process against an ANCHORED pattern, so `..`/absolute
paths never round-trip — custody-relevant: the identity can only name a file
inside the selected profile's own sessions tree; it is not PII); the
session's cwd crosses as `cwdRendered: boolean` only, and the
first-user-message preview line crosses as
`preview: {rendered, length, sha256_12}` — the length of the EXACT rendered
(post-truncate) text plus the first 12 hex chars of its SHA-256, computed in
the renderer facade (the state read is async for this; the
`executeJavaScript` seam awaits it). A smoke that planted the rollout itself
recomputes the digest locally and compares — the channel never needs the
text. `statsLines` are the honest-loss lines ("N reasoning dropped", … — or
the "Nothing was lost…" line); `notices` carries every `.settings-notice` in
the dialog (list errors, preview-stage failures, importer warnings — the
importer's own tested leak-guard keeps raw file content out of those — and
the import-refusal reason, including `invalid_model`'s "Pick a model for the
new session first."); `importDisabled`/`importing` mirror the Import
button's own rendered state.

**Custody norm (W4-F0c finding A).** The automation channel distinguishes two
planes. *Config plane* — profile labels, product literals, counters,
model ids, timestamps/sizes — may cross raw: that is what the channel
measures. *Session-content plane* — anything AUTHORED BY THE OWNER inside a
rollout (the first user message, the session's cwd) — NEVER crosses raw,
regardless of the channel being loopback + Bearer + dev-only: smoke runs
deliberately log channel traffic (curl output, CI logs), and probe (a)
already set the bar unconditionally with `emailRendered: boolean`. A first
user message is strictly richer than an e-mail (keys, passwords, paths).
Enforcement lives in the renderer facade — one shape truth for facade and
wire, no main-side transform. Honest residual: a low-entropy first message
("hi") is brute-forceable from its 48-bit digest prefix — accepted, the
exposure class is far below raw text.

**Provenance / identity-gated settles (W4-F0c finding B).** The dialog signs
in the DOM whose reply it renders: `.codex-rollout-list` carries
`data-rollouts-for=<profileId>` and `.codex-rollout-preview` carries
`data-preview-for=<fileName>` — the stamp is attached to the RESULT in the
same guarded callback that resolves it, so a stale reply keeps its own (old)
stamp, and while loading there is no stamp at all. The GET surfaces both as
`rolloutsFor`/`previewFor` (`null` while loading). The `import/profile` and
`import/rollout` drivers settle on IDENTITY, not timing: profile switch =
"list settled AND `rolloutsFor` === the requested profile"; rollout pick
captures the clicked row's `data-file-name` BEFORE the click and waits for
"preview settled AND `previewFor` === that fileName". A settled DOM still
showing the previous selection's reply (the passive-effect window, or an
in-flight old reply landing late) can never satisfy either wait — the
timing-based loading-appear pre-wait this replaces could be fooled by both.

**Profile dimension of `previewFor` (W4-F0e).** `fileName` is relative to a
profile's `sessions/` dir, so two profiles can legally render the SAME
fileName — `previewFor` alone does not say WHOSE file the preview answers.
That dimension is pinned by construction: (i) switching profiles
synchronously resets the preview result and invalidates the preview gate, so
a post-switch `previewFor` can only have been stamped by a request issued
under the NEW profile; (ii) `import/rollout` refuses `list_stale` — before
capturing or clicking anything — whenever the rendered list is still loading
(no `data-rollouts-for` stamp) or is stamped with a different profile than
the select currently names. Every preview request the driver can cause is
therefore (current profile, clicked fileName), and a same-name settled
preview left over from the previous profile can never satisfy the settle.

The drivers ride the dialog's REAL controls: `import/open {open:true}` clicks
the pane's own "Import a Codex session…" button (so the pane must be mounted
first — `POST /settings/pane {"paneId":"codex"}`), `{open:false}` the
dialog's Close button; `import/profile` drives the profile `<select>` via the
native-setter discipline and settles identity-gated on the real `rolloutList`
round-trip as above; `import/rollout` clicks a row's own radio by index and
settles identity-gated on the real `rolloutPreview` round-trip; `import/model`
drives the preview's model `<select>` (only rendered once a preview loaded);
`import/apply` clicks "Import & open" and settles on either the dialog
closing (success — the imported session opened via the EXISTing resume path)
or a fresh refusal notice appearing (`import_refused` — read the copy via
the GET).

| Method / path | Body | Returns |
|---|---|---|
| `GET /settings/codex/import` | — | `{paneMounted, open, profileId, profileOptions:[{id,label}], listLoading, listEmptyText, rollouts:[{fileName, timestamp, size, cwdRendered, preview:{rendered,length,sha256_12}, selected}], rolloutsFor, previewLoading, previewFor, statsLines, notices, modelValue, modelOptions:[{id,name}], importDisabled, importing}` |
| `POST /settings/codex/import/open` | `{open:boolean}` | `{ok:true}` \| `{ok:false, reason:"pane_not_mounted"\|"button_not_present"\|"did_not_open"\|"did_not_close"}` |
| `POST /settings/codex/import/profile` | `{profileId}` | `{ok:true}` \| `{ok:false, reason:"dialog_not_open"\|"unknown_profile"\|"list_timeout"}` |
| `POST /settings/codex/import/rollout` | `{index}` | `{ok:true}` \| `{ok:false, reason:"dialog_not_open"\|"list_stale"\|"unknown_rollout"\|"preview_timeout"}` |
| `POST /settings/codex/import/model` | `{model}` | `{ok:true}` \| `{ok:false, reason:"dialog_not_open"\|"unknown_model"\|"did_not_set"}` |
| `POST /settings/codex/import/apply` | `{}` | `{ok:true}` \| `{ok:false, reason:"dialog_not_open"\|"import_disabled"\|"import_refused"\|"import_timeout"}` |

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/settings/pane -d '{"paneId":"codex"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/import/open -d '{"open":true}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/import/profile -d '{"profileId":"tmp-a"}'
curl "${A[@]}" "$B/settings/codex/import"
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/import/rollout -d '{"index":0}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/import/model -d '{"model":"glm-5.2"}'
curl "${A[@]}" "${J[@]}" -X POST $B/settings/codex/import/apply -d '{}'
```

`ANYCODE_CODEX_PROFILES_HOME=<absolute dir>` is a **dev/test-only** override
for the user home the Codex profiles root (`<home>/.anycode/codex/…`) derives
from (`main/index.ts`'s `resolveCodexProfilesHome` wiring, same
double-gate/ethic as `ANYCODE_SUBAGENTS_HOME` above) — resolved ONCE at
module top (W4-F0d eager fail-fast) and threaded into the profile registry
(`registerCodexIpc`), the binary install/manifest plane
(`registerCodexInstallIpc` + the boot `refreshCodexManifest` cache file), and
the rollout-import sessions resolver, so a smoke run can mint
`plain`/`authLink` profiles, run in-app installs, and list/import rollouts
against a disposable root instead of the real `~/.anycode/codex`, with zero
production code path reading it (the production default is always the real
`os.homedir()`; RED-proof: `index.codexProfilesHome-wiring.test.ts`). The
`system` pseudo-profile is deliberately NOT covered — it reads the ambient
`CODEX_HOME`/`~/.codex`, which a smoke controls via `CODEX_HOME` itself.
The lever is also forwarded into the HOST plane (W4-F0b): a managed
profile's live session derives its CODEX_HOME host-side at spawn, so
`buildHostEnvFor` set-or-DELETEs the vetted value into every host fork env
(`applyCodexProfilesHomeOverride`, `main/host-env.ts` — the delete branch
scrubs a raw ambient var that would otherwise ride the bootEnv spread), and
the host re-gates it defense-in-depth (`resolveCodexProfilesHomeOverride`,
`host/engines/codex/codex-home.ts`). Fail-closed write-plane contract
(W4-F0d): var ABSENT under automation = the real home, the production
byte-path; var present but MALFORMED (empty, or relative after trim —
including an unexpanded `~`) under `ANYCODE_AUTOMATION=1` in a dev build =
the app REFUSES to boot at module top (synchronous throw, non-zero exit,
before a single mkdir of any plane) instead of silently falling back to the
owner's real `~/.anycode/codex` behind a green-looking smoke run; a PACKAGED
build never reads the var at all — it neither honors nor throws on it.

### Generic focus probe (W12-smoke)

A DEDICATED, shell-level route — no pane above is widened to carry this.
`document.activeElement` is read directly, so it works regardless of which
screen/dialog is mounted (WelcomeScreen, the Settings dialog, or neither).
Added because no existing probe surfaced which element is focused, which a
live a11y smoke (initial focus on mount, focus-trap/return) needs to assert
against the real DOM rather than re-deriving it from local component state.
`present:false` (every other field `null`/`false`) is a normal reading, not
an error — focus sits on `<body>` or nothing focusable exists yet.

| Method / path | Returns |
|---|---|
| `GET /focus` | `{present, tagName:string\|null, role:string\|null, ariaLabel:string\|null, className:string\|null, disabled}` |

```bash
curl "${A[@]}" "$B/focus"
```

See `apps/desktop/scripts/provider-connections-ui-smoke.mjs` for the
reference wiring.

### LSP / Hooks panel probes/drivers (slice P7.25 F3, W3)

Mirrors `LspPanel.tsx`/`HooksPanel.tsx` (`design/slice-P7.25-cut.md` §3 W3) —
DOM probes/drivers, same "no mirrored state" discipline as the todo-panel
probe above. Both panels render once for the ACTIVE tab only (App.tsx, not
per `data-tab-id`), so these routes take `tabId` as a `?tabId=` query param
(GET) / `{tabId}` body (POST) — same shape as `GET /transcript/scroll` and
`POST /queue/clear` above — rather than a `/tabs/:tabId/...` path segment,
and refuse `{ok:false, reason:"tab_not_active"}` when it doesn't match the
active tab. A closed panel reads as `open:false` with its other fields at
their empty defaults, not an error. `servers[].state` is the raw
`LspServerState` token (`"not_started"|"initializing"|"ready"|"crashed"|
"disposed"`), read off the row's own `lsp-state-<state>` CSS class —
byte-parity with the on-screen badge, not a re-derived guess.
`groups[].event` is a real `HookEvent` string (`HooksPanel.tsx`'s
`formatHookEvent` labels are byte-identical to the enum values). The toggle routes drive real clicks through Extensions: when a panel is open
its own close button is clicked; otherwise the `.session-extensions-trigger`
dropdown opens, the `data-extension-category="lsp"` or
`data-extension-category="hooks"` category is selected, and its
`data-extension-action="lsp-details"` or `"hooks-details"` button is clicked.
Menu and category updates commit before querying their controls. Hooks is
Core-only; Details is absent for an empty hook list without a configuration
error. Configuration errors remain accessible in the drawer. No store poke
or second path is used.

| Method / path | Body | Returns |
|---|---|---|
| `GET /panels/lsp?tabId=` | — | `{ok:true, open, counts:string\|null, servers:[{name, state}]}` \| `{ok:false, reason:"tab_not_active"}` |
| `POST /panels/lsp/toggle` | `{tabId}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"}` |
| `GET /panels/hooks?tabId=` | — | `{ok:true, open, configError:string\|null, groups:[{event, count}]}` \| `{ok:false, reason:"tab_not_active"}` |
| `POST /panels/hooks/toggle` | `{tabId}` | `{ok:true}` \| `{ok:false, reason:"tab_not_active"}` |

```bash
curl "${A[@]}" "$B/panels/lsp?tabId=$TAB"
curl "${A[@]}" "${J[@]}" -X POST $B/panels/lsp/toggle -d "{\"tabId\":\"$TAB\"}"
curl "${A[@]}" "$B/panels/hooks?tabId=$TAB"
curl "${A[@]}" "${J[@]}" -X POST $B/panels/hooks/toggle -d "{\"tabId\":\"$TAB\"}"
```

See `apps/desktop/scripts/lsp-hooks-ui-smoke.mjs` for the reference wiring,
including the live-push proof (polling `GET /panels/lsp` for an unsolicited
server-state transition with no Refresh/driver action in between).

### Checkpoint timeline / rewind probe+driver (slice P7.26/R2, W3; rework)

Reads the tab store's checkpoint slice (`design/slice-P7.26-R2-ratification.md`
§1 W3), same "no mirrored state" discipline as the LSP/hooks panel probes
above; `ok:false` is reserved for the shared `tab_not_active` refusal. The
old TimelinePanel DOM panel is gone (rewind moved into the
transcript tick rail's popover), so unlike the LSP/hooks panels — whose data
streams in continuously — the checkpoint list is fetched ON DEMAND only (no
live push): `GET /tabs/:tabId/checkpoints` requests a fresh checkpoint list
(sends `checkpoint_list_request` over the tab's real send port, the same
message the rail's refresh effect sends) and waits for the resulting
`checkpoint_list` reply to replace the store's array before returning,
rather than reading whatever happens to already be there. `POST
/tabs/:tabId/rewind` resolves its target checkpoint by an explicit
`checkpointId`, OR by `index` into the CURRENT newest-first list (the same
order the removed panel's rows — and the tick rail's matching — use) —
exactly one of the two must be given; dispatches the same `rewind_request`
wire message the rail's confirm button sends, waits for the `ok`/`err`
reply to land, and returns the resulting `rewindState` (the tab's
`lastRewindResult` plus the live rendered transcript-block count — the
deterministic proof a conversation-restoring rewind actually truncated the
transcript).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/checkpoints` | — | `{ok:true, visible, items:[{label, age, reason}]}` \| `{ok:false, reason:"tab_not_active"}` |
| `GET /tabs/:tabId/rewind` | — | `{ok:true, lastResult:{conversationRestored, restoredPaths, safetyId}\|null, transcriptBlockCount}` \| `{ok:false, reason}` |
| `POST /tabs/:tabId/rewind` | `{checkpointId?, index?, scope:"both"\|"files"\|"conversation"}` | same shape as `GET /tabs/:tabId/rewind`, read AFTER the result settles |

`GET /tabs/:tabId/rewind` is the read-only counterpart of the POST action below
— it lets a caller capture a baseline `transcriptBlockCount` (e.g. right after
a turn, before any rewind) without driving one.

```bash
curl "${A[@]}" "$B/tabs/$TAB/checkpoints"
curl "${A[@]}" "$B/tabs/$TAB/rewind"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/rewind -d '{"index":0,"scope":"both"}'
```

See `apps/desktop/scripts/rewind-ui-smoke.mjs` for the reference wiring
(checkpoint capture -> list -> rewind -> transcript-truncation proof ->
rewind-then-continue).

### Preview probes/driver (night-track wave-1 cut §2.8, 96-E)

Unlike every probe/driver above, these four routes do **not** go through the
renderer facade at all — they call `PreviewHost` (`main/preview/preview-host.ts`,
96-A) DIRECTLY, main-plane, the same posture as `GET /screenshot`'s direct
`getWindow()` call. That makes them a **model-free** mechanical smoke of the
whole preview stack: a caller can open/inspect/screenshot a preview window
without ever driving a real agent turn, which is exactly what the mechanical
fallback leg of `preview-live-smoke.mjs` uses when a live model run isn't
available. `GET /tabs/:tabId/previews` lists every LIVE (non-destroyed)
preview for the tab; `.../console` reads the console/pageerror ring
(`?tail=N` slices it, same `parseTail` guard `GET /state` uses — a
non-integer/negative value is `400 invalid_tail`); `.../screenshot` reuses
PreviewHost's own screenshot op verbatim (the same macOS `showInactive`/
`setBackgroundThrottling` dance the BrowserScreenshot tool gets). `POST
/tabs/:tabId/previews` opens a preview the same way `BrowserOpen` does
(`{path}` or `{url}`) — **remote http(s) is refused on this route**, not by a
special case here but by construction: the body has no `allowRemote` field at
all (`.strict()` rejects an extra one outright, `400`), so
`PreviewHost.openForTab`'s own policy always sees `allowRemote` absent and
refuses every non-localhost origin with its normal `invalid_input` (consent
cannot be faked by automation — a real `BrowserOpen` approval is the only way
to open a remote origin). Every route degrades to an honest
`{ok:false, error:"preview host unavailable", errorKind:"unavailable"}` (or
the console/list routes' own empty-shape equivalent) when no `PreviewHost`
was wired into `AutomationServerDeps` — never a throw, never a 500.

panel-track CUT.md §3 96-P4 gate fix: `GET /tabs/:tabId/previews`' items now
carry `container` (`"panel"` \| `"window"`, `PreviewRecord.containerKind`
verbatim) — the 96-E shape predates the panel container work and never
exposed it, so a 96-P4 live smoke had no way to assert a preview opened into
the panel. Purely additive; every other field is unchanged.

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/previews` | — | `{previews:[{previewId, url, sourcePath?, status, title?, consoleCount, dropped, container:"panel"\|"window", viewKind:"web"\|"dom-md", docVersion?}]}` |
| `GET /tabs/:tabId/previews/:previewId/console?tail=N` | — | `{entries:[{level, message, at}], dropped}` \| `{error}` |
| `GET /tabs/:tabId/previews/:previewId/screenshot` | — | `{png:"<base64>"}` \| `PreviewResult` failure shape (`{ok:false, error, errorKind}`) |
| `POST /tabs/:tabId/previews` | `{path?, url?}` | `PreviewResult<PreviewOpenSuccess>` — `{ok:true, value:{previewId, url, title?, kind, renderedFrom?}}` \| `{ok:false, error, errorKind}` |
| `POST /tabs/:tabId/previews/:previewId/container` | `{target:"panel"\|"window"}` | `PreviewSetContainerResult` — `{ok:true, reloaded:boolean}` \| `{ok:false, error}` (M3: D14 transfer driver, viewKind-agnostic — works for both `web` and `dom-md` records) |
| `POST /tabs/:tabId/previews/:previewId/navigate` | `{href:string}` | `MdDocReadResult` — `{ok:true, doc:{previewId, sourcePath, realSourcePath, docDir, sourceText, sizeBytes, mtimeMs, docVersion}}` \| `{ok:false, reason:"no_preview"\|"not_md"\|"not_found"\|"outside_roots"\|"too_large"\|"io_error"}` (M5: dev-only driver for `MD_PREVIEW_NAVIGATE` over a `dom-md` record — the SAME `navigateMdDoc` chain a real `.md` link click uses; `dom-md`-only — a `web`-kind previewId (or none) is the honest `no_preview` refusal) |

```bash
PORT=$(jq -r .port ~/.anycode/automation.json)
TOKEN=$(jq -r .token ~/.anycode/automation.json)
A=(-s -H "Authorization: Bearer $TOKEN"); B=http://127.0.0.1:$PORT
J=(-H 'content-type: application/json')
TAB=$(curl "${A[@]}" "$B/state?tail=0" | jq -r '.tabs[0].tabId')

curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/previews -d '{"path":"/tmp/anycode-preview-smoke.html"}'
PV=$(curl "${A[@]}" "$B/tabs/$TAB/previews" | jq -r '.previews[0].previewId')
curl "${A[@]}" "$B/tabs/$TAB/previews/$PV/console?tail=20"
curl "${A[@]}" "$B/tabs/$TAB/previews/$PV/screenshot" | jq -r '.png' | base64 -d > preview.png
```

See `apps/desktop/scripts/preview-live-smoke.mjs` for the reference wiring
(turn-driven auto-open + BrowserOpen/BrowserScreenshot alongside these
mechanical probes; also the sole live exercise of the `preview.autoOpen`
setting and the darwin `/tmp` artifact root, 77-B).

### Replay probe/driver (§3.2/§5 S5)

Drives the renderer's "cinematic" transcript replay (a recorded session
played back block-by-block, for a scenario smoke or for capturing a demo
video) over HTTP, so an agent-driven smoke can arm/play/step/seek it without
touching the window. `tabId` rides in the URL for every route below, same as
the child-open/checkpoint routes above, and every ACTION route forwards it to
the facade, which refuses (`unknown_tab` / `not_armed` / `not_armed_for_tab`)
unless it names the tab actually armed, `unknown_child` when a `target` names a
child that replay has not accepted, and — for the commands that move the
film — `off_screen` unless that tab is the surface on screen (see below). S8.1 — before it, seven of
the eight routes dropped the id and acted on "whatever is armed", so a stale
id was silently honoured: `POST /tabs/<dead-uuid>/replay/disarm` answered `ok`
and tore down the replay running on a LIVE tab. The read-only
`GET /tabs/:tabId/replay` still ignores it: there is one pult, and its own
answer names the armed tab (`armed.rootTabId`), so a caller compares rather
than addresses. `target` (on `play`/`pause`/`toggle`/
`step`/`seek`) names which timeline to act on — the root tab's own replay,
or a named child's by its `spawnToolCallId` (`{"child": "<spawnToolCallId>"}`)
— and is omitted, not sent as `null`, when the caller wants "whatever
currently has replay focus"; `POST .../replay/params` forwards its body
verbatim as a partial `ReplayParams` patch, unvalidated at this boundary
(the facade's own `mergeReplayParams` owns checking the values).

| Method / path | Body | Returns |
|---|---|---|
| `GET /tabs/:tabId/replay` | — | `ReplayState` (facade `replayState()`) |
| `POST /tabs/:tabId/replay/arm` | `{}` | facade `replayArm(tabId)` result |
| `POST /tabs/:tabId/replay/disarm` | `{}` | facade `replayDisarm(tabId)` result |
| `POST /tabs/:tabId/replay/play` | `{target?}` | facade `replayPlay(tabId, target?)` result |
| `POST /tabs/:tabId/replay/pause` | `{target?}` | facade `replayPause(tabId, target?)` result |
| `POST /tabs/:tabId/replay/toggle` | `{target?}` | facade `replayToggle(tabId, target?)` result |
| `POST /tabs/:tabId/replay/step` | `{n?, target?}` | facade `replayStep(tabId, n?, target?)` result |
| `POST /tabs/:tabId/replay/seek` | `{index, target?}` | facade `replaySeek(tabId, index, target?)` result |
| `POST /tabs/:tabId/replay/params` | partial `ReplayParams` | facade `replaySetParams(tabId, partial)` result |

`target` is `"root"` or `{"child": "<spawnToolCallId>"}`; `index` in
`.../seek` is a non-negative integer (a negative or absent one is `400`
before the facade is ever called). A `{"child": …}` must name a child the
replay has ACCEPTED — one whose pane is mounted — or the answer is
`unknown_child` (S13); the check runs on every command, `pause`
included, and before the frame gate, because an address is wrong whatever the
command is. Until S13 an unknown `spawnToolCallId` came back `ok` with nothing
moved, which is exactly the shape of the stale-tabId defect S8.1 cured one
level up.

Two refinements from the second live pass (S9). `.../replay/disarm`
answers from the PULT's state alone — is anything armed, does the caller name
it — and never from whether the tab still exists, so closing the armed tab can
never strand the pult with an `armed` pointer nothing is able to clear (before
S9.1 that took an app restart: `arm` said `already_armed`, `disarm` of the dead
id `unknown_tab`, `disarm` of a live one `not_armed_for_tab`). Closing the
armed tab also disarms on its own, through the tabs-store record `disposeTab`
removes. And `.../replay/params` is armed-tab-only WHILE something is armed
(`not_armed_for_tab` otherwise, S9.2) — the params are one shared set, so a
call from another live tab used to retune the film running on the armed one;
with nothing armed any live tab may still set the film up in advance.

`GET .../replay` also reports `rootOnScreen` (S8.2, widened in S10,
made derived and fail-closed in S12): whether the root transcript is the
surface currently drawn. It is DERIVED from what React has mounted — true iff
a `SessionSurface` carrying the armed tab's id is up — so it is false in
every case that takes that surface down: another tab active, the start screen
over the pane, layout B with a child pane INSTEAD of the master, and any
future replacement of the main pane. Up to S11 this was a hand-written list of
those cases defaulting to `true`, and two live passes each found one more door
it did not name; a driver should expect `false`, not `true`, from a fresh arm
— arming reports nothing on screen until the surface is mounted, and until
then `play` answers `off_screen`.

The film never runs while it is false: a child that runs out of frames off
screen leaves the root parked, switching away from a playing root parks it
where it stands, and a frame tick aimed at an off-screen root is dropped even
if a timer was already armed for it. Releasing or running an off-screen root
would spend the timeline behind the pane and jump the film forward on the way
back (measured live: eight blocks in four seconds). Coming back into frame is
what starts it again, on the very block it was parked on; a root the operator
stopped by hand is never restarted this way. Note the one thing that does NOT
take it off screen: the settings dialog is an overlay, not a replacement, so
the root keeps playing behind it.

A timeline sitting at its END is never `playing`, however it got there — its
own clock, `End`, `step` or `seek` (S13). `Home` after `End` therefore
rewinds a STOPPED film and leaves it stopped; `Space` is what starts it. Before
S13 only the clock switched playback off, so `End` left the root reading
`382/382 playing:true` — a state nothing could leave, because past the last
frame no timer is ever armed — and `Home` then ran the film again on its own.

Short of the end, `seek` and `step` PRESERVE `playing`: seeking a running
film does not stop it, and seeking a stopped one does not start it. A driver
that expects a seek to pause reads the following `Space` as "the key did
nothing" — it toggled, off the value the seek carried over (measured live,
seventh smoke).

The opening frame is BLANK (S14): with a replay armed, an empty
transcript on the armed tab — the root right after `arm` or `Home`, a child
pane parked at 0 — is the film rewound, not an empty session, so the "What are
we building?" onboarding and its composer-writing chips are not drawn there.
The list derives "am I a replay surface" from its own tab context
(`isReplaySurface`), which is why layout B's child pane counts even though the
root surface is unmounted. Off replay the product's empty state is unchanged.

An explicit ORDER is held to the same rule (S11): `play`, `toggle`,
`step` and `seek` aimed at the root answer `off_screen` while `rootOnScreen`
is false, and the `Space`/arrow/`Home`/`End` hotkeys — which address the armed
tab, not the tab you are looking at — go with them, leaving the keystroke to
the page instead of swallowing it. Before the cure a Space pressed on another
tab ran the hidden film 103 → 120 and `End` destroyed its position, all with
`ok` in the answer. Three commands are deliberately exempt: `pause`, `disarm`
and `params`. An off-screen `pause` is how an operator OVERRULES the automatic
park — it clears the park flag, so the return into frame no longer resumes the
film (before S11 the pause was a silent no-op and the return replayed on:
149 → 159). Targets naming a child are never gated: a child's timeline exists
only while its pane is mounted. `GET .../replay` reports
`rootPausedByChild` beside `rootOnScreen` so a driver can tell the two stops
apart — a parked root starts itself again, a hand-stopped one never does, and
both read `root.playing: false`. In split both surfaces are visible and the root resumes by itself — whether the child ran out under its own clock or was
brought to the end by `End`, `step` or `seek` (S13: the hand-back is
judged after every write to the replay store, not at the three events that
used to be listed for it). For layout B, the `childDoneCloseMs` param (ms, default `1500`, `0` = off)
closes a finished child's pane by the same real click `POST .../child/close`
makes, after which the root resumes down its normal withdrawal path — and it
counts a child finished by any of those routes, not only by its own clock. It is on
by default (S9.3) because the effect is reachable only with a replay
armed, only in layout B and only past the end of a child's timeline — while
shipping it off meant the film froze on every finished child until someone
clicked. `POST .../child/split` drives the other branch: there the root is
visible and releases itself, with no timer and no close.

```bash
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/replay/arm -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/replay/play -d '{}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/replay/step -d '{"n":5}'
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/replay/seek -d '{"index":0}'
curl "${A[@]}" "$B/tabs/$TAB/replay"
curl "${A[@]}" "${J[@]}" -X POST $B/tabs/$TAB/replay/disarm -d '{}'
```

## Layout

- `server.ts` — the `node:http` shell: bind, auth perimeter, body limits, zod
  body validation, routing, discovery file. Transport lives here.
- `handlers.ts` — transport-agnostic command handlers (DI, unit-testable with
  fakes). `callFacade` runs `window.__anycodeAutomation.<method>(...)` in the
  page via `webContents.executeJavaScript` (method is an internal constant, args
  cross as JSON literals — no arbitrary eval).
- renderer facade: `apps/desktop/src/renderer/src/automation.ts` — installed
  DEV-only from `main.tsx`; a snapshot projection over the live zustand stores +
  mirrors of the real UI actions.

### Isolated Extensions acceptance

From the repository root, with dependencies installed:

```sh
node apps/desktop/scripts/extensions-ui-smoke.mjs
node --test apps/desktop/scripts/extensions-ui-smoke.test.mjs
```

The driver starts development Electron with the shared isolated launcher and
verified CDP ownership checks (currently macOS). It creates a temporary HOME,
userData and workspaces, uses a loopback model and the stdio MCP fixture, and
accepts no attach/profile arguments. No provider credentials are needed.
It checks category counts, scopes, closed-menu failures, lossless disables,
retained tools in the current host, saved settings in a new host, and A/B tab
isolation. PNGs and safe `result.json` evidence stay in the printed temporary
profile. `INCOMPLETE` means launch/ownership verification did not finish;
`FAIL` means an acceptance check failed. Both exit nonzero. Keyboard/layout/
theme, native engines and external editor acceptance are separate checks.
