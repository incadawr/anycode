/**
 * Sidebar (design ui-redesign-direction.md §2.1/§2.3) — the single
 * session-switching surface that replaces the old horizontal TabBar +
 * NewTabMenu + SessionPicker dialog. It is built entirely from data the shell
 * already owns: open tabs come from the tabs-store (passed as props by App),
 * resumable sessions come from `window.anycode.listSessions()` (fetched here
 * via `useSessionIndex`). No store/wire/bridge shape changes — renderer-only.
 *
 * The two exported pure functions (`buildSidebarGroups`, `formatAge`) carry the
 * grouping / dedupe / ordering / label logic and are unit-tested directly
 * (Sidebar.test.ts), same discipline as SessionPicker's helpers.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { SessionSummary } from "../../../shared/tabs.js";
import { isEngineId } from "../../../shared/engines.js";
import type { TabInfo } from "../tabs-store.js";
import { displayTaskTitle, useTabsStore } from "../tabs-store.js";
import { useSettingsStore } from "../settings-store.js";
import { fuzzyMatch, type MatchRange } from "../fuzzy.js";
import { rowStatusKind, useTabStatusStore, type RowStatusKind } from "../tab-status-store.js";
import { nextRovingIndex } from "./ModeMenu.js";
import { handleCreateTabResult, resolveConnectionMissingAction } from "./SessionPicker.js";
import { pendingResumeRowSets, resumeWithMarker, usePendingResumes } from "../pending-resumes.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { highlight } from "./highlight.js";
import { MenuSurface, MenuRow, CountPill, IconButton, SearchInput, Toast } from "../ui/index.js";
import { ArrowUp, Check, Chevron, Collapse, CommandPrompt, Cube, Dot, Ellipsis, Folder, Gear, GitBranch, Plus, Robot, Spinner, Trash, X } from "./icons.js";
import { AGENT_PROJECT_ESCALATION_LABEL, AGENT_PROJECT_SWITCH_LABEL } from "./project-agent-switch.js";
import { AccountBudgetCard } from "./AccountBudgetCard.js";

/** Label fallback when a tab/session has no title (design §2.3). */
const UNTITLED = "Untitled task";

/**
 * R9 focus seam (slice-R9-cut ruling 1): the window event App's ⌘F runner and
 * palette row broadcast. Exactly one Sidebar is ever mounted (App renders one),
 * so the broadcast has exactly one listener — the ModeMenu
 * FOCUS_MODE_MENU_EVENT precedent, verbatim.
 */
export const SIDEBAR_SEARCH_EVENT = "anycode:focus-sidebar-search";

/** localStorage key for the collapsed-workspace-group set (R9). JSON string[] of raw workspace paths. */
const GROUP_COLLAPSE_KEY = "anycode.sidebar.collapsedGroups";

/** Collapsed-set read: missing/corrupt/non-array values fail-soft to empty (App's collapsed-flag idiom). */
function readCollapsedGroups(): ReadonlySet<string> {
  try {
    const raw = localStorage.getItem(GROUP_COLLAPSE_KEY);
    if (raw === null) {
      return new Set();
    }
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * R10 accessible-name suffix per row status: the indicator glyphs are
 * aria-hidden (icons.tsx discipline), so the row button's aria-label carries
 * the semantics — "{title}, {label}". Absent status → no aria-label → the
 * accessible name falls back to the button's content (title), as today.
 */
const ROW_STATUS_LABEL: Record<RowStatusKind, string> = {
  "host-exited": "task ended",
  permission: "needs approval",
  running: "running",
  attention: "new results",
};

/** Accessible-name fragment for the background agents badge; `null` when there are none. */
export function backgroundAgentsLabel(count: number): string | null {
  if (count <= 0) {
    return null;
  }
  return count === 1 ? "1 background agent" : `${count} background agents`;
}

/** Accessible-name fragment for the background commands (Bash commands, monitors) badge group; `null` when there are none. */
export function backgroundTasksLabel(count: number): string | null {
  if (count <= 0) {
    return null;
  }
  return count === 1 ? "1 background command" : `${count} background commands`;
}

/** Tooltip for the background work pill: "{N background agents} · {N background commands}"; `null` when there is none. */
export function backgroundWorkSummary(agents: number, tasks: number): string | null {
  const parts = [backgroundAgentsLabel(agents), backgroundTasksLabel(tasks)].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Row button aria-label: "{title}, {status}, {N background agents}, {N background commands}, {details}"; `undefined` when no status or
 * background work applies. An aria-label replaces the name the button would take from its content, so everything else the row shows
 * (the "agent" tag, the engine, the worktree) goes in `details`, or a row with work would read as less than one without.
 */
export function rowAriaLabel(
  title: string,
  kind: RowStatusKind | null,
  backgroundAgents: number,
  backgroundTasks: number,
  details: readonly string[] = [],
): string | undefined {
  const parts = [
    kind !== null ? ROW_STATUS_LABEL[kind] : null,
    backgroundAgentsLabel(backgroundAgents),
    backgroundTasksLabel(backgroundTasks),
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? `${title}, ${[...parts, ...details].join(", ")}` : undefined;
}

/** The parts of an open row's name that live in its children: the opened-by-agent tag, the engine and the worktree. */
export function rowNameDetails(row: { openedByAgent?: boolean; engineId?: string; worktree?: { id: string; branch: string } | null }): string[] {
  return [
    row.openedByAgent === true ? "opened by an agent" : null,
    row.engineId !== undefined ? `engine ${row.engineId === "acp" ? "OpenCode (ACP)" : row.engineId}` : null,
    row.worktree ? `worktree ${row.worktree.id}, branch ${row.worktree.branch}` : null,
  ].filter((part): part is string => part !== null);
}

/**
 * One pill for the background work of an open session: an agents group and a commands group (Bash commands, monitors), each shown
 * only when non-zero, sharing one slowly rotating ring. The glyphs are decorative, the row's aria-label carries the meaning.
 */
function BackgroundWorkBadge({ agents, tasks }: { agents: number; tasks: number }) {
  // #135: a 264px row has room for one group only. The glyph says whether agents are among the work, the number is the total;
  // the tooltip and the row's aria-label keep agents and commands apart.
  return (
    <CountPill
      busy
      className="sidebar-row-background"
      title={backgroundWorkSummary(agents, tasks) ?? undefined}
      items={[
        agents > 0
          ? { id: "agents", icon: <Robot width={13} height={13} />, count: agents + tasks }
          : { id: "commands", icon: <CommandPrompt width={14} height={14} />, count: tasks },
      ]}
    />
  );
}

/**
 * #135: the worktree chip is the first thing a row gives up when space is short —
 * the id truncates down to the bare branch glyph; the tooltip keeps the full identity.
 */
function WorktreeChip({ worktree }: { worktree: { id: string; branch: string; path: string } }) {
  return (
    <span
      className="sidebar-row-worktree"
      title={`Worktree ${worktree.id}\n${worktree.branch}\n${worktree.path}`}
      aria-label={`Worktree ${worktree.id}, branch ${worktree.branch}`}
    >
      <GitBranch className="sidebar-row-chip-icon" />
      <span className="sidebar-row-worktree-id">{worktree.id}</span>
    </span>
  );
}

/**
 * R10: the ONE status indicator an open row shows (precedence ruled in
 * rowStatusKind, tab-status-store.ts). Bare glyphs only — no wrapper element,
 * no `.sidebar-row` class anywhere near this (R9 arrow-nav queries
 * `.sidebar-row` buttons; adding that class here would poison it). The
 * host-exited branch renders byte-identical markup to the pre-R10 slot
 * (`<Dot className="sidebar-row-dot" />`) so the existing danger-dot
 * sign-off carries over unchanged.
 *
 * The background-agents badge is a separate element next to this indicator,
 * not a status kind: it coexists with the turn spinner and the dots.
 */
function RowStatusIndicator({ kind }: { kind: RowStatusKind | null }) {
  if (kind === null) {
    return null;
  }
  if (kind === "running") {
    return <Spinner className="sidebar-row-spinner icon-spin" />;
  }
  if (kind === "permission") {
    return <Dot className="sidebar-row-dot sidebar-row-dot-permission" />;
  }
  if (kind === "attention") {
    return <Dot className="sidebar-row-dot sidebar-row-dot-attention" />;
  }
  return <Dot className="sidebar-row-dot" />;
}

/** Basename of a workspace path (label), tolerant of trailing slashes and both separators — same rule as the old TabBar. */
function basename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  const segments = trimmed.split(/[/\\]/);
  return segments[segments.length - 1] || path;
}

export interface SidebarRow {
  kind: "open" | "resumable";
  /** tabId for open rows, sessionId for resumable rows — React key + interaction target. */
  key: string;
  title: string;
  baseTitle?: string;
  userTitle?: string | null;
  /** Compact age ("22h") for resumable rows; `null` on open rows (liveness ≻ age). */
  age: string | null;
  /** Open rows only — drives the danger dot. */
  hostExited?: boolean;
  tabId?: string;
  sessionId?: string;
  /** Persistent non-color worktree state; full identity is exposed by tooltip. */
  worktree?: { id: string; branch: string; path: string };
  /** п.5: "codex"/"claude" for engine-backed rows; absent on core rows. */
  engineId?: string;
  /** open rows only — a Sessions API agent opened this tab. */
  openedByAgent?: true;
  /**
   * resumable rows only — the shared resume marker is armed for this session
   * and its representing tab has not been published yet (still inside the
   * createTab call). The history row stays visible as an inert opening
   * placeholder instead of vanishing for the whole slow createTab.
   */
  opening?: true;
}

export interface SidebarGroup {
  workspace: string;
  /** basename(workspace) — full path lives in the heading's `title=` tooltip. */
  label: string;
  rows: SidebarRow[];
}

/**
 * Compact relative-age label (design §2.3: "3m"/"22h"/"4d") — drops the
 * "ago"/"from now" suffix for the space-constrained sidebar.
 * `now` is injectable for deterministic tests.
 */
export function formatAge(epochMs: number, now: number = Date.now()): string {
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  const abs = Math.abs(now - epochMs);

  if (abs < minuteMs) {
    return "now";
  }
  if (abs < hourMs) {
    return `${Math.max(1, Math.round(abs / minuteMs))}m`;
  }
  if (abs < dayMs) {
    return `${Math.round(abs / hourMs)}h`;
  }
  return `${Math.round(abs / dayMs)}d`;
}

/**
 * Assembles the sidebar's grouped rows from open tabs + persisted sessions
 * (design §2.3):
 *  - group by raw `workspace` (label = basename); group order = first-seen
 *    across tabs then sessions, so the most-recently-active / open workspaces
 *    float up (first-seen ordering);
 *  - within a group, open tab rows first (tabs-store order), then resumable
 *    session rows (input is already `ORDER BY updated_at DESC`);
 *  - a session already bound to a live tab dedupes into that tab's row instead
 *    of appearing twice — matched either by main's `openInTabId` annotation or
 *    by the tab's own bound `sessionId` (the session index only refetches after
 *    the bind, so during hydration the annotation is not there yet);
 *  - `opening` (session ids with a representing tab — the marker settled or a
 *    tab bound) is deduped: the open tab row replaces the history row for the
 *    whole click → hydration window, so the session never renders twice;
 *  - `arming` (session ids still awaiting their representing tab — armed
 *    markers whose tab has not been published yet) keeps the history row
 *    visible, flagged so it renders as an inert opening placeholder: nothing
 *    represents the session yet, so hiding the row would blank it for the
 *    whole slow createTab and flicker it on a refusal;
 *  - `sessions === null` = still loading → open tabs still render, no resumable
 *    rows (fail-soft).
 */
export function buildSidebarGroups(
  tabs: readonly TabInfo[],
  sessions: readonly SessionSummary[] | null,
  now?: number,
  opening?: ReadonlySet<string>,
  arming?: ReadonlySet<string>,
): SidebarGroup[] {
  const liveTabIds = new Set(tabs.map((t) => t.tabId));
  // Session ids the live tabs already bound (host_ready landed). Same dedupe
  // fact as openInTabId, but available the instant the bind lands instead of
  // after the next session-index refetch.
  const boundSessionIds = new Set<string>();
  const tabIdBySessionId = new Map<string, string>();
  for (const t of tabs) {
    if (t.sessionId !== null) {
      boundSessionIds.add(t.sessionId);
      tabIdBySessionId.set(t.sessionId, t.tabId);
    }
  }

  // п.5: derive open-tab engines from the deduped persisted sessions
  // (no wire change — SessionSummary.engineId).
  const engineByOpenTab = new Map<string, string>();
  for (const s of sessions ?? []) {
    if (s.engineId !== "codex" && s.engineId !== "claude" && s.engineId !== "acp") {
      continue;
    }
    if (s.openInTabId !== undefined && liveTabIds.has(s.openInTabId)) {
      engineByOpenTab.set(s.openInTabId, s.engineId);
    } else if (boundSessionIds.has(s.id)) {
      engineByOpenTab.set(tabIdBySessionId.get(s.id)!, s.engineId);
    }
  }

  // First-seen workspace order: tabs first (open workspaces float up), then sessions.
  const order: string[] = [];
  const seen = new Set<string>();
  const remember = (workspace: string): void => {
    if (!seen.has(workspace)) {
      seen.add(workspace);
      order.push(workspace);
    }
  };
  for (const tab of tabs) {
    remember(tab.projectRoot ?? tab.workspace);
  }
  for (const session of sessions ?? []) {
    remember(session.projectRoot ?? session.workspace);
  }

  const groups: SidebarGroup[] = [];
  for (const workspace of order) {
    const openRows: SidebarRow[] = tabs
      .filter((t) => (t.projectRoot ?? t.workspace) === workspace)
      .map((t) => ({
        kind: "open" as const,
        key: t.tabId,
        title: displayTaskTitle(t) ?? UNTITLED,
        baseTitle: t.title, userTitle: t.userTitle,
        age: null,
        hostExited: t.hostExited,
        tabId: t.tabId,
        ...(t.worktree !== undefined ? { worktree: t.worktree } : {}),
        ...(t.openedByAgent === true ? { openedByAgent: true as const } : {}),
        ...(engineByOpenTab.has(t.tabId) ? { engineId: engineByOpenTab.get(t.tabId) } : {}),
      }));

    const resumableRows: SidebarRow[] = (sessions ?? [])
      .filter(
        (s) =>
          (s.projectRoot ?? s.workspace) === workspace &&
          // Dedupe: a session already open in a live tab is represented by that
          // tab's open row — via main's openInTabId annotation, the tab's own
          // bound sessionId, or the opening marker for a tab still hydrating.
          !(s.openInTabId !== undefined && liveTabIds.has(s.openInTabId)) &&
          !boundSessionIds.has(s.id) &&
          !(opening?.has(s.id) ?? false),
      )
      .map((s) => ({
        kind: "resumable" as const,
        key: s.id,
        title: s.userTitle ?? s.title ?? UNTITLED,
        baseTitle: s.title, userTitle: s.userTitle,
        age: formatAge(s.updatedAt, now),
        sessionId: s.id,
        ...(s.worktree !== undefined ? { worktree: s.worktree } : {}),
        ...((s.engineId === "codex" || s.engineId === "claude" || s.engineId === "acp") ? { engineId: s.engineId } : {}),
        ...(arming?.has(s.id) ? { opening: true as const } : {}),
      }));

    const rows = [...openRows, ...resumableRows];
    if (rows.length > 0) {
      groups.push({ workspace, label: basename(workspace), rows });
    }
  }

  return groups;
}

export interface FilteredSidebarRow {
  row: SidebarRow;
  /** Title match ranges for <mark> highlighting; [] = no title highlight. */
  ranges: readonly MatchRange[];
}

export interface FilteredSidebarGroup {
  workspace: string;
  label: string;
  /** Workspace-label match ranges; [] = no label highlight. */
  labelRanges: readonly MatchRange[];
  rows: readonly FilteredSidebarRow[];
}

/**
 * Inline sidebar filter (ui-roadmap §4-R9) — structure-preserving, in
 * deliberate contrast to the palette's buildSessionRows, which re-ranks flat.
 * Groups and rows keep buildSidebarGroups order (open-first, then
 * resumable-by-recency); fuzzy scores are computed and IGNORED — the sidebar
 * filter hides non-matches, it never reorders.
 *
 * Semantics ("fuzzy match over title+workspace", roadmap):
 *  - empty query → every group/row passes through, all ranges empty;
 *  - a row is kept when fuzzyMatch(query, row.title) hits (ranges attached);
 *  - a group whose LABEL matches keeps ALL its rows — the query names the
 *    workspace, so its sessions are the result set; non-title-matching rows
 *    carry empty ranges (highlight sits on the label);
 *  - a group with no label match and zero kept rows is dropped.
 * The label is the displayed basename (palette parity) — full paths are not
 * matched (highlighting invisible path segments is impossible). The query is
 * used verbatim (no trim); the component treats `query !== ""` as
 * filter-active.
 */
export function filterSidebarGroups(groups: readonly SidebarGroup[], query: string): FilteredSidebarGroup[] {
  if (query.length === 0) {
    return groups.map((g) => ({
      workspace: g.workspace,
      label: g.label,
      labelRanges: [],
      rows: g.rows.map((row) => ({ row, ranges: [] })),
    }));
  }
  const out: FilteredSidebarGroup[] = [];
  for (const group of groups) {
    const labelMatch = fuzzyMatch(query, group.label);
    const rows: FilteredSidebarRow[] = [];
    for (const row of group.rows) {
      const titleMatch = fuzzyMatch(query, row.title);
      if (titleMatch) {
        rows.push({ row, ranges: titleMatch.ranges });
      } else if (labelMatch) {
        rows.push({ row, ranges: [] });
      }
    }
    if (rows.length > 0) {
      out.push({
        workspace: group.workspace,
        label: group.label,
        labelRanges: labelMatch?.ranges ?? [],
        rows,
      });
    }
  }
  return out;
}

/** Rows a group draws before the "Show N more" cut. */
export const SIDEBAR_GROUP_ROW_LIMIT = 5;

/**
 * Per-group render cut. The limit is on DRAWING, never on the query:
 * the full row list stays in memory and the filter still sees every row, so a
 * row cut from view is one keystroke away rather than unreachable (and, through
 * live-tab guard, undeletable).
 *
 * Two rules shape the cut:
 *  - open rows are never hidden — they are live work carrying status
 *    indicators, so the cut moves down past the last one;
 *  - a cut that would hide a single row is not taken — the toggle button costs
 *    the same vertical space as the row it would hide.
 */
export function limitGroupRows(
  rows: readonly FilteredSidebarRow[],
  limit: number = SIDEBAR_GROUP_ROW_LIMIT,
): { shown: readonly FilteredSidebarRow[]; hidden: number } {
  let cut = Math.max(limit, 0);
  for (let i = rows.length - 1; i >= cut; i--) {
    if (rows[i]!.row.kind === "open") {
      cut = i + 1;
      break;
    }
  }
  const hidden = rows.length - cut;
  return hidden < 2 ? { shown: rows, hidden: 0 } : { shown: rows.slice(0, cut), hidden };
}

/** per-project sessions in the sidebar's default (unfiltered) wire page — main
 *  applies it WITHIN every project, so one busy project cannot push other
 *  projects' folders out of the page. */
export const SIDEBAR_SESSIONS_LIMIT = 50;

/** apply the default per-project wire cap to a probe page fetched at LIMIT+1
 *  per project. Over-limit in ANY project ⇒ cut that project to the limit and
 *  flag `hasMore` — "Show all tasks" and any search query both reach the full
 *  list, while every project keeps its most recent rows (no folder starves).
 *  The cap key mirrors buildSidebarGroups's (`projectRoot ?? workspace`). */
export function capSessionPage(
  list: readonly SessionSummary[],
  limit: number = SIDEBAR_SESSIONS_LIMIT,
): { page: readonly SessionSummary[]; hasMore: boolean } {
  const seen = new Map<string, number>();
  const page: SessionSummary[] = [];
  let hasMore = false;
  for (const s of list) {
    const key = s.projectRoot ?? s.workspace;
    const count = seen.get(key) ?? 0;
    if (count >= limit) {
      hasMore = true;
      continue;
    }
    seen.set(key, count + 1);
    page.push(s);
  }
  return { page, hasMore };
}

/**
 * refetch key = the SET of sessionIds bound to live tabs (sorted,
 * deduped). The tabs store replaces its array on ANY mutation (title,
 * hostExited, terminal flips); only a real membership change may refetch:
 *  - a tab's sessionId null→id (host bound) ADDS a member;
 *  - closing a BOUND tab REMOVES one (the session becomes a resumable row);
 *  - a second tab bound to the SAME session changes nothing (set semantics);
 *  - unbound-tab churn (create-before-handshake, close-without-bind) changes
 *    nothing — deliberately: no session exists to list yet or anymore.
 */
export function tabsSessionKey(tabs: readonly TabInfo[]): string {
  const bound = new Set<string>();
  for (const t of tabs) {
    if (t.sessionId !== null) {
      bound.add(t.sessionId);
    }
  }
  return JSON.stringify([...bound].sort());
}

/** The sidebar's fetch shape: a limit asks for a bounded page, no argument = full list. */
export type SessionListFetch = (limit?: number) => Promise<readonly SessionSummary[]>;

/**
 * fetch discipline for the persisted-session index, as a plain
 * controller the hook delegates to (node-testable — this package's vitest has
 * no jsdom, same discipline as the exported pure functions above).
 *  - `sync` is KEY-GUARDED: it fetches only when the membership key (or the
 *    capped/full mode) actually changed; identity-only tab mutations return
 *    without touching the wire.
 *  - `load` is the unconditional path (delete flows, mode flips).
 *  - A failed load clears the key so the next sync retries (fail-soft: error
 *    flag set, sessions left null so open tabs still render).
 *  - Monotonic request id: overlapping loads apply only the latest result.
 */
export class SessionIndexController {
  sessions: SessionSummary[] | null = null;
  error = false;
  hasMore = false;
  /** The hook bumps a version state here to re-render on controller changes. */
  onChange?: () => void;
  private latestReq = 0;
  private lastKey: string | null = null;

  constructor(private readonly fetchList: SessionListFetch) {}

  async sync(tabs: readonly TabInfo[], full: boolean): Promise<void> {
    const key = `${full ? "|full" : "|capped"}${tabsSessionKey(tabs)}`;
    if (key === this.lastKey) {
      return;
    }
    this.lastKey = key;
    await this.load(full);
  }

  rename(sessionId: string, userTitle: string | null, full: boolean): void {
    ++this.latestReq;
    if (this.sessions) this.sessions = this.sessions.map(s => s.id === sessionId ? { ...s, userTitle: userTitle ?? undefined } : s);
    this.onChange?.();
    void this.load(full, true);
  }

  async load(full: boolean, preserveOnError = false): Promise<void> {
    const reqId = ++this.latestReq;
    try {
      const list = full ? await this.fetchList() : await this.fetchList(SIDEBAR_SESSIONS_LIMIT + 1);
      if (reqId !== this.latestReq) {
        return;
      }
      const { page, hasMore } = full ? { page: list, hasMore: false } : capSessionPage(list);
      this.sessions = [...page];
      this.hasMore = hasMore;
      this.error = false;
    } catch {
      if (reqId !== this.latestReq) {
        return;
      }
      if (!preserveOnError) { this.sessions = null; this.hasMore = false; }
      this.error = true;
      this.lastKey = null; // retry on the next sync
    }
    this.onChange?.();
  }
}

/**
 * Drops user-hidden projects from the sidebar groups (design slice-GUI-P1 §2F.2).
 * A group is removed iff its `workspace` is in `hidden` AND it has zero
 * `kind:"open"` rows — a project with a live session always stays visible, even
 * if its workspace momentarily lingers in the hidden set (belt-and-suspenders

 * the Sidebar component, between `buildSidebarGroups` and `filterSidebarGroups`,
 * so the palette (which builds its own groups) keeps listing hidden projects =

 */
export function applyHiddenProjects(groups: readonly SidebarGroup[], hidden: readonly string[]): SidebarGroup[] {
  if (hidden.length === 0) {
    return groups.slice();
  }
  const hiddenSet = new Set(hidden);
  return groups.filter((group) => !(hiddenSet.has(group.workspace) && !group.rows.some((row) => row.kind === "open")));
}

/**
 * Clamps a fixed-position popover's `left` so it never overflows either viewport

 * right edge by `menuWidth + margin`, and never sits closer to the left edge than
 * `margin`. Pure — exported for unit testing.
 */
export function clampMenuLeft(triggerLeft: number, menuWidth: number, viewportWidth: number, margin = 8): number {
  const maxLeft = viewportWidth - menuWidth - margin;
  return Math.max(margin, Math.min(triggerLeft, maxLeft));
}

export function menuTop(triggerTop: number, triggerBottom: number, height: number, viewport: number, gap = 4): number {
  const below = triggerBottom + gap;
  const preferred = below + height <= viewport - 8 ? below : triggerTop - gap - height;
  return Math.max(8, Math.min(preferred, viewport - 8 - height));
}

// ---------------------------------------------------------------------------
// session delete. Pure message/verdict helpers (unit-tested in
// Sidebar.test.ts, same discipline as buildSidebarGroups above); the IPC
// calls live in the component below. Hard delete, never an archive — the
// confirm dialogs are the irreversibility brake (task decisions 1/4/5).

/**
 * gate (decision 4, narrowed after the owner's live smoke 15.08):
 * a resumable row offers delete unless THAT session is open in a live tab —
 * the same question main's `isSessionActive` asks, so the renderer never
 * offers an action main would refuse. Open rows carry no delete at all (they
 * are live by definition), and a resumable row is deduped against live tabs
 * when the groups are built — so `sessionOpenInTab` is a belt-and-braces
 * guard for the window where the session index is staler than `tabs`.
 *
 * It was `projectHasLiveTab` before, which hid the affordance from EVERY row
 * of a project as soon as one session there was open. A sibling session is
 * not a conflict — see the gate's own comment in main/tab-ipc.ts.
 */
export function isRowDeletable(kind: SidebarRow["kind"], sessionOpenInTab: boolean): boolean {
  return kind === "resumable" && !sessionOpenInTab;
}

/** Confirm copy for a single hard delete — names the task, states irreversibility. */
export function singleDeleteConfirm(title: string): string {
  return `Delete “${title}” permanently? This cannot be undone.`;
}

// the pending Sidebar confirm. A discriminated union (not a loose
// object) so the Confirm handler dispatches to exactly one performer.
export type SidebarConfirm =
  | { kind: "delete-session"; sessionId: string; title: string }
  | { kind: "delete-older"; workspace: string; days: number; count: number };

/** Copy for the ConfirmDialog per pending confirm. */
export function sidebarConfirmCopy(confirm: SidebarConfirm): { title: string; body: string; confirmLabel: string } {
  switch (confirm.kind) {
    case "delete-session":
      return {
        title: "Delete task",
        body: singleDeleteConfirm(confirm.title),
        confirmLabel: "Delete",
      };
    case "delete-older":
      return {
        title: "Delete old tasks",
        body: bulkDeleteConfirm(confirm.count, confirm.days),
        confirmLabel: `Delete ${confirm.count}`,
      };
  }
}

/**
 * (review 15.08, defect 1): `window.prompt` is NOT supported by
 * Electron — it throws "prompt() is not supported" the moment it is called.
 * The bulk-delete flow therefore takes its day count from an in-app submenu
 * of preset horizons instead of a prompt. Never call `window.prompt` in the
 * renderer; the prompt-guard test (Sidebar.test.ts) scans the compiled-out
 * source of every renderer module and fails on any occurrence.
 */
export const DELETE_OLDER_PRESETS = [7, 30, 90] as const;

/** Label for one preset horizon in the submenu ("Older than 7 days"). */
export function deleteOlderPresetLabel(days: number): string {
  return `Older than ${days} ${days === 1 ? "day" : "days"}`;
}

/** Parses a free-form days value — kept for main's zod bounds parity (1..3650, whole days). */
export function parseOlderThanDays(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const days = Number(trimmed);
  return days >= 1 && days <= 3650 ? days : null;
}

/** Confirm copy for the bulk delete — QUOTES the exact candidate count BEFORE anything is deleted (decision 5). */
export function bulkDeleteConfirm(count: number, days: number): string {
  return `Permanently delete ${count} ${count === 1 ? "task" : "tasks"} older than ${days} ${days === 1 ? "day" : "days"}? This cannot be undone.`;
}

/** Post-bulk notice: what left, plus the actives main skipped (never silently dropped). */
export function deleteOlderNotice(deleted: number, skippedActive: number): string {
  const base = `Deleted ${deleted} ${deleted === 1 ? "task" : "tasks"}.`;
  return skippedActive > 0 ? `${base} Skipped ${skippedActive} open ${skippedActive === 1 ? "task" : "tasks"}.` : base;
}

/** The project menu's four items (New task / Remove / Delete old tasks / Allow agents) — the roving-focus modulus. */
export const PROJECT_MENU_ITEM_COUNT = 5;

/** the fourth project-menu item, a checkable switch ("Allow agents to open tasks here"). Pure so the contract is testable without a DOM. */
export function agentProjectMenuItem(enabled: boolean): { role: "menuitemcheckbox"; checked: boolean; label: string; next: boolean } {
  return { role: "menuitemcheckbox", checked: enabled, label: AGENT_PROJECT_SWITCH_LABEL, next: !enabled };
}

/**
 * The "Remove project from list" item's visible reason line when it is
 * disabled. A `title` tooltip only explains itself on hover; screen readers
 * skip disabled buttons entirely in some composite menus, so the reason is
 * real text inside the item — read at a glance and on focus navigation past
 * it. Null when the item is enabled (nothing to explain). Pure, tested in
 * Sidebar.test.ts.
 */
export function removeProjectDisabledReason(disabled: boolean): string | null {
  return disabled ? "Close this project's open tasks first." : null;
}

/** Nominal project-menu width (px) used only for right-edge clamping before the popover measures itself. */
const PROJECT_MENU_WIDTH = 224;

/**
 * Fetches the persisted-session index for the sidebar (design §2.3).
 * default view is a capped probe page (LIMIT+1 per project — one extra row
 * says "more exist there" without a count query); `full` (active search or
 * Show-all) fetches uncapped, so the filter and old-session deletion always
 * see every row. Refetch triggers: mount, a REAL session-set change
 * (tabsSessionKey via
 * the controller's key guard — NOT array identity), mode flips, and the
 * delete paths via `refetch`. The window-focus listener is REMOVED: there is
 * no local signal of an external change, and any focus probe is still a
 * fetch; external writes surface on the next membership change, query, or
 * Show-all. Fail-soft: a rejection surfaces `error = true` and leaves
 * `sessions` null so open tabs still render.
 */
function useSessionIndex(tabs: readonly TabInfo[], full: boolean): {
  sessions: SessionSummary[] | null;
  error: boolean;
  hasMore: boolean;
  refetch: () => Promise<void>;
} {
  const [, setVersion] = useState(0);
  const controllerRef = useRef<SessionIndexController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new SessionIndexController((limit) =>
      limit !== undefined ? window.anycode.listSessions(limit) : window.anycode.listSessions(),
    );
    controllerRef.current.onChange = () => setVersion((v) => v + 1);
  }
  const controller = controllerRef.current;
  // `tabs` IS the dep on purpose ( freshest key input ); the controller's key
  // guard decides whether a fetch actually happens.
  useEffect(() => {
    void controller.sync(tabs, full);
  }, [tabs, controller, full]);
  useEffect(() => {
    const listener = (event: Event) => { const detail = (event as CustomEvent<{ sessionId: string; userTitle: string | null }>).detail; controller.rename(detail.sessionId, detail.userTitle, full); };
    window.addEventListener("anycode-session-renamed", listener);
    return () => window.removeEventListener("anycode-session-renamed", listener);
  }, [controller, full]);
  const refetch = useCallback(async () => {
    await controller.load(full);
  }, [controller, full]);
  return { sessions: controller.sessions, error: controller.error, hasMore: controller.hasMore, refetch };
}

export interface SidebarProps {
  tabs: TabInfo[];
  activeTabId: string | null;
  onRenameRequest(row: SidebarRow): void;
  onSelectTab(tabId: string): void;
  onCloseTab(tabId: string): void;
  onTabCreated(r: { tabId: string; workspace: string; title?: string }): void;
  onFocusTab(tabId: string): void;
  onOpenSettings(): void;
  collapsed: boolean;
  onToggleCollapsed(): void;
}

export function Sidebar({
  tabs,
  activeTabId,
  onSelectTab,
  onRenameRequest,
  onCloseTab,
  onTabCreated,
  onFocusTab,
  onOpenSettings,
  collapsed,
  onToggleCollapsed,
}: SidebarProps) {
  const [rowMenu, setRowMenu] = useState<{ row: SidebarRow; top: number; left: number; trigger: HTMLButtonElement } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rowMenu) return;
    rowMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const outside = (e: MouseEvent) => { if (!rowMenuRef.current?.contains(e.target as Node) && e.target !== rowMenu.trigger) setRowMenu(null); };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRowMenu(null); rowMenu.trigger.focus(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key, true); };
  }, [rowMenu]);
  const showRowMenu = (row: SidebarRow, trigger: HTMLButtonElement) => {
    const rect = trigger.getBoundingClientRect();
    setRowMenu({ row, trigger, top: Math.min(rect.bottom, window.innerHeight - 48), left: clampMenuLeft(rect.left, 180, window.innerWidth) });
  };
  const [query, setQuery] = useState("");
  const [showAllTasks, setShowAllTasks] = useState(false); // not persisted — the cap is the default view every launch
  const full = query !== "" || showAllTasks;
  const { sessions, error, hasMore, refetch: refetchSessions } = useSessionIndex(tabs, full);
  // R10: one subscription to the whole mirror map. Its identity changes ONLY
  // on a real coarse flip (applyCoarse's storm guard), so this re-renders the
  // Sidebar at human cadence — never per transcript delta.
  const statuses = useTabStatusStore((state) => state.statuses);
  const [notice, setNotice] = useState<string | null>(null);
  // Sessions currently presented by an open tab row instead of their history
  // row, from the SHARED pending-resume store (sessionId → representing
  // tabId): every resume entry point writes it (sidebar, command palette,
  // Codex import, automation), not just this component's own clicks — see
  // pending-resumes.ts. buildSidebarGroups consumes the ids; the prune effect
  // below retires settled markers.
  const pendingResumes = usePendingResumes((state) => state.marks);
  // W10-FIX F1: a `connection_missing` resume becomes actionable — when set, the
  // notice toast offers a "Resume on the current connection" button that re-invokes
  // resume with this replacement id (an explicit user choice, never an auto-switch).
  const [noticeAction, setNoticeAction] = useState<{ sessionId: string; replacementConnectionId: string } | null>(null);
  // The current default connection to re-pin onto (F1). Undefined = none configured
  // (fresh install / env-override) — the notice then points to Settings, no button.
  const activeConnectionId = useSettingsStore((state) => state.snapshot?.settings.provider.activeConnectionId);
  // R9 filter state. `query !== ""` = filter active: groups force-expand,
  // chevrons hide, zero-match empty state arms Enter-to-create.
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(readCollapsedGroups);
  // groups the user expanded past the row limit. Deliberately NOT
  // persisted — the cut is the default view every launch; an expansion is a
  // look, not a preference.
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Hidden-project set lives in the tabs-store (two consumers: this Sidebar +
  // the automation snapshot) — subscribe directly since App.tsx is locked (L5).
  const hiddenWorkspaces = useTabsStore((state) => state.hiddenWorkspaces);
  // Project `…` menu (design slice-GUI-P1 §2F.2): a single fixed-position popover
  // — exactly one open at a time — anchored to the trigger it was summoned from.
  const [menuFor, setMenuFor] = useState<{ workspace: string; top: number; left: number } | null>(null);
  // REVIEW 15.08 DEFECT 1: preset submenu (7/30/90 days) replaces window.prompt.
  const [deleteOlderSubmenuFor, setDeleteOlderSubmenuFor] = useState<string | null>(null);
  const [menuFocusIndex, setMenuFocusIndex] = useState(0);
  // the menu's project is allowed for agents (null = not read yet). Main canonicalises; we only send the workspace identity.
  const [agentAllowed, setAgentAllowed] = useState<boolean | null>(null);
  const [agentEscalation, setAgentEscalation] = useState(false);
  // pending destructive-confirm request for the shared ConfirmDialog
  // (replaces the two blocking window.confirm calls below).
  const [confirm, setConfirm] = useState<SidebarConfirm | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuItemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useLayoutEffect(() => {
    const position = (element: HTMLDivElement | null, trigger: HTMLButtonElement | null) => {
      if (!element || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      element.style.maxHeight = `${Math.max(0, window.innerHeight - 16)}px`;
      element.style.overflowY = "auto";
      element.style.top = `${menuTop(rect.top, rect.bottom, element.offsetHeight, window.innerHeight)}px`;
    };
    position(menuRef.current, menuTriggerRef.current);
    position(rowMenuRef.current, rowMenu?.trigger ?? null);
  }, [menuFor, deleteOlderSubmenuFor, rowMenu]);

  // The last healthy tab stays open; a failed host can be closed.
  const canClose = tabs.length > 1;

  /** Slice P7.12 (§4.6): opens the start-screen draft instead of firing the folder dialog directly. */
  const createNewSession = useCallback(() => {
    useTabsStore.getState().openDraft();
  }, []);

  /**
   * Resume a persisted session (design §2.3). Always routes through
   * `resumeWithMarker` + the shared `handleCreateTabResult`
   * (already_open → onFocusTab with main's authoritative focus target,
   * failures → notice). A rendered resumable row is only ever one whose
   * `openInTabId` is unset or points at a NON-live tab (`buildSidebarGroups`
   * dedupes any session bound to a live tab into that tab's own row), so a
   * client-side `openInTabId` shortcut here would only ever fire for a stale
   * bind — where focusing the dead tabId is a no-op that also swallows the
   * real resume; hence it is intentionally omitted. The resumed session's own
   * `title` (possibly undefined) is forwarded so the tab row keeps its label —
   * NOT the "Untitled task" display fallback.
   *
   * A successful resume (or an `already_open` focus) records the session in
   * the shared pending-resume store (`resumeWithMarker`) so its stale
   * resumable row folds into the new/existing open tab row for the whole
   * hydration window — one row per session from the click onward, not two
   * until the session index refetches. The marker is armed synchronously
   * before the call and cleared on any refusal/rejection by the seam itself.
   */
  const resumeSession = useCallback(
    async (sessionId: string, replacementConnectionId?: string) => {
      const session = sessions?.find((s) => s.id === sessionId);
      if (!session) {
        return;
      }
      try {
        const result = await resumeWithMarker(session.id, (request) => window.anycode.createTab(request), replacementConnectionId);
        // forward the session's engine so a `not_ready` refusal on a
        // Codex session surfaces the sign-in copy, not the core provider copy.
        // Unknown/legacy engine ids fall through to undefined (historical copy).
        const engine = isEngineId(session.engineId) ? session.engineId : undefined;
        const message = handleCreateTabResult(
          result,
          { onTabCreated, onFocusTab },
          { title: session.title, ...(engine !== undefined ? { engine } : {}) },
        );
        setNotice(message);
        // W10-FIX F1: arm the re-pin button ONLY for connection_missing AND when a
        // current connection exists to re-pin onto; null on every other outcome.
        setNoticeAction(resolveConnectionMissingAction(result, session.id, activeConnectionId));
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "Failed to resume task.");
        setNoticeAction(null);
      }
    },
    [sessions, onTabCreated, onFocusTab, activeConnectionId],
  );

  const closeProjectMenu = useCallback((returnFocus: boolean) => {
    setMenuFor(null);
    setDeleteOlderSubmenuFor(null);
    if (returnFocus) {
      menuTriggerRef.current?.focus();
    }
  }, []);

  const openProjectMenu = useCallback((workspace: string, trigger: HTMLButtonElement) => {
    const rect = trigger.getBoundingClientRect();
    menuTriggerRef.current = trigger;
    setMenuFocusIndex(0);
    setAgentAllowed(null);
    setAgentEscalation(false);
    void window.anycode.communication.agentProjectsGet(workspace).then(
      (result) => { setAgentAllowed(result.ok ? result.enabled : null); setAgentEscalation(result.ok && result.allowEscalation); },
      () => setAgentAllowed(null),
    );
    setMenuFor({
      workspace,
      top: rect.bottom + 4,
      left: clampMenuLeft(rect.left, PROJECT_MENU_WIDTH, window.innerWidth),
    });
  }, []);

  const toggleProjectMenu = useCallback(
    (workspace: string, trigger: HTMLButtonElement) => {
      if (menuFor?.workspace === workspace) {
        closeProjectMenu(false);
      } else {
        openProjectMenu(workspace, trigger);
      }
    },
    [menuFor, closeProjectMenu, openProjectMenu],
  );

  /**
   * Menu item 1 — enter the same New Task draft as every other new-session
   * affordance, preselecting this project's workspace.  Starting a tab here
   * used to bypass the draft and omit `engine`, silently selecting main's
   * default native harness before the user could make a choice.
   */
  const createSessionInProject = useCallback((workspace: string) => {
    useTabsStore.getState().openDraft(workspace);
  }, []);

  /* */
  const removeProjectFromList = useCallback((workspace: string) => {
    if (!useTabsStore.getState().hideWorkspace(workspace)) {
      setNotice("Close this project's open tasks first");
      setNoticeAction(null);
    }
  }, []);

  // -------------------------------------------------------------------------
  // session delete (decisions 1–5).
  // Both paths hard-delete through main's one-transaction cascade; the active
  // gate is main's (`isSessionActive` in main/tab-ipc.ts) — the renderer only
  // gates the AFFORDANCE and surfaces refusals as notices.

  const performDeleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const result = await window.anycode.deleteSession(sessionId);
        if (result.ok) {
          await refetchSessions();
        } else {
          setNotice(result.reason === "active" ? "Close this task's open tabs first" : "Task not found — refresh the list");
          setNoticeAction(null);
        }
      } catch {
        setNotice("Failed to delete task.");
        setNoticeAction(null);
      }
    },
    [refetchSessions],
  );

  /**
   * Menu item 3 — "Delete old tasks…" (decision 5, review 15.08 defect 1):
   * the day count comes from the submenu presets (7/30/90) — NO window.prompt
   * anywhere (Electron throws "prompt() is not supported", which had left the
   * button silently dead). Then: dryRun (main counts, deletes nothing) →
   * confirm quoting the EXACT count → commit. Count 0 short-circuits before
   * any confirm; skipped actives are reported, never silently dropped.
   */
  const deleteOlderSessionsInProject = useCallback(
    async (workspace: string, days: number) => {
      let count = 0;
      let skippedBefore = 0;
      try {
        const probe = await window.anycode.deleteSessionsOlder(workspace, days, true);
        if (!probe.ok) {
          setNotice("Couldn't count old tasks.");
          setNoticeAction(null);
          return;
        }
        count = probe.summary.deleted.length;
        skippedBefore = probe.summary.skippedActive.length;
      } catch {
        setNotice("Couldn't count old tasks.");
        setNoticeAction(null);
        return;
      }
      if (count === 0) {
        setNotice(skippedBefore > 0 ? `Nothing to delete — ${skippedBefore} open task(s) skipped.` : "No tasks that old.");
        setNoticeAction(null);
        return;
      }
      // stage the destructive intent — the shared ConfirmDialog
      // (not a blocking window.confirm) performs it only on Confirm.
      setConfirm({ kind: "delete-older", workspace, days, count });
    },
    [],
  );

  /** The committed bulk delete: the ConfirmDialog's Confirm path. */
  const performDeleteOlder = useCallback(
    async (workspace: string, days: number) => {
      try {
        const result = await window.anycode.deleteSessionsOlder(workspace, days);
        if (!result.ok) {
          setNotice("Failed to delete old tasks.");
          setNoticeAction(null);
          return;
        }
        setNotice(deleteOlderNotice(result.summary.deleted.length, result.summary.skippedActive.length));
        setNoticeAction(null);
        await refetchSessions();
      } catch {
        setNotice("Failed to delete old tasks.");
        setNoticeAction(null);
      }
    },
    [refetchSessions],
  );

  /** Trash-row delete: stage the single-delete confirm. */
  const askDeleteSession = useCallback((sessionId: string, title: string) => {
    setConfirm({ kind: "delete-session", sessionId, title });
  }, []);

  /** ConfirmDialog Confirm: capture the pending intent, clear it, run it. */
  const handleConfirm = useCallback(() => {
    const current = confirm;
    setConfirm(null);
    if (current === null) {
      return;
    }
    if (current.kind === "delete-session") {
      void performDeleteSession(current.sessionId);
    } else {
      void performDeleteOlder(current.workspace, current.days);
    }
  }, [confirm, performDeleteSession, performDeleteOlder]);

  // trigger is excluded so its own click stays a toggle), any scroll of the
  // sidebar list (capture phase — fixed coords go stale), and window resize.
  useEffect(() => {
    if (!menuFor) {
      return;
    }
    function onMouseDown(event: MouseEvent): void {
      const node = event.target as Node;
      if (menuRef.current?.contains(node) || menuTriggerRef.current?.contains(node)) {
        return;
      }
      setMenuFor(null);
    }
    function onDismiss(): void {
      setMenuFor(null);
    }
    const scrollEl = scrollRef.current;
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onDismiss);
    scrollEl?.addEventListener("scroll", onDismiss, { capture: true });
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onDismiss);
      scrollEl?.removeEventListener("scroll", onDismiss, { capture: true });
    };
  }, [menuFor]);

  // Roving focus: move DOM focus to the active item whenever it changes while open.
  useEffect(() => {
    if (menuFor) {
      menuItemRefs.current[menuFocusIndex]?.focus();
    }
  }, [menuFor, menuFocusIndex]);

  // Retire shared opening markers once they have done their job — the store's
  // prune: the tab bound the session (buildSidebarGroups's sessionId dedupe
  // takes over), or the representing tab is gone / its host exited before
  // host_ready (the history row must come back so the session can be
  // re-resumed). It also promotes armed markers onto their envelope-published
  // tab (pending-resumes.ts) — this [tabs] effect is the only place a new tab
  // can be observed while the createTab reply is still in flight, and it must
  // promote BEFORE the tab's first paint (layout effect), or the envelope
  // window would paint the history row next to it for a frame. Failures never
  // change `tabs`, so the seam clears those itself (pending-resumes.ts).
  useLayoutEffect(() => {
    usePendingResumes.getState().prune(tabs);
  }, [tabs]);

  // Persist the collapsed-group set (App's SIDEBAR_COLLAPSED_KEY effect idiom;
  // the mount-time write-back of what was just read is harmless).
  useEffect(() => {
    try {
      localStorage.setItem(GROUP_COLLAPSE_KEY, JSON.stringify([...collapsedGroups]));
    } catch {
      /* ignore — won't survive a reload, not worth surfacing */
    }
  }, [collapsedGroups]);

  // R9 focus seam: ⌘F (App runner) and the palette's "Filter sessions…" row
  // land here. select() so a repeated ⌘F lets typing replace the old query —
  // the find-field convention.
  useEffect(() => {
    function onSearchRequest(): void {
      const el = searchRef.current;
      if (!el) {
        return;
      }
      el.focus();
      el.select();
    }
    window.addEventListener(SIDEBAR_SEARCH_EVENT, onSearchRequest);
    return () => window.removeEventListener(SIDEBAR_SEARCH_EVENT, onSearchRequest);
  }, []);

  const toggleGroupCollapsed = useCallback((workspace: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(workspace)) {
        next.delete(workspace);
      } else {
        next.add(workspace);
      }
      return next;
    });
  }, []);

  const toggleGroupExpanded = useCallback((workspace: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(workspace)) {
        next.delete(workspace);
      } else {
        next.add(workspace);
      }
      return next;
    });
  }, []);

  // Compose the hidden-project filter BETWEEN grouping and the search filter

  const { opening, arming } = pendingResumeRowSets(pendingResumes);
  const visibleGroups = applyHiddenProjects(buildSidebarGroups(tabs, sessions, undefined, opening, arming), hiddenWorkspaces);
  useEffect(() => {
    if (rowMenu && !visibleGroups.some(group => group.rows.some(row => row.kind === rowMenu.row.kind && row.key === rowMenu.row.key && !row.opening))) setRowMenu(null);
  }, [rowMenu, tabs, sessions, opening, arming, hiddenWorkspaces]);
  const filtering = query !== "";
  const filtered = filterSidebarGroups(visibleGroups, query);
  // "Remove project" is disabled while the open menu's project still has a live
  // tab — the same condition hideWorkspace enforces (§2F.2).
  const menuHasOpenRow = menuFor !== null && tabs.some((t) => t.workspace === menuFor.workspace);

  /** Rendered row buttons in DOM order — collapsed-group and filtered-out rows are unmounted, so this IS the visible list. Disabled rows (an opening placeholder) are excluded: focus() on a disabled button is a no-op, so stepping onto one would strand the arrow navigation. */
  function visibleRows(): HTMLButtonElement[] {
    return Array.from(scrollRef.current?.querySelectorAll<HTMLButtonElement>(".sidebar-row") ?? []).filter((row) => !row.disabled);
  }

  function focusSearchInput(): void {
    const el = searchRef.current;
    if (!el) {
      return;
    }
    el.focus();
    // Caret to the end — returning from the list resumes typing, not replacing.
    el.setSelectionRange(el.value.length, el.value.length);
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    // IME commits fire Enter/Escape with isComposing — let the composition own
    // them (CommandPalette/App keydown discipline).
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      visibleRows()[0]?.focus();
      return;
    }
    if (event.key === "Escape") {
      // BOTH branches preventDefault: App's window-level Esc interrupts the
      // running turn unless defaultPrevented — a search-field Esc must never
      // cancel a turn (slice-R9-cut ruling 5).
      event.preventDefault();
      if (query !== "") {
        setQuery("");
      } else {
        event.currentTarget.blur();
      }
      return;
    }
    if (event.key === "Enter" && filtering && filtered.length === 0) {
      // The empty state's "Enter to start one" — armed ONLY while that state is
      // visible; Enter with matches is a deliberate no-op (ruling 6).
      event.preventDefault();
      void createNewSession();
    }
  }

  function onProjectMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setMenuFocusIndex((i) => nextRovingIndex(i, 1, agentAllowed ? PROJECT_MENU_ITEM_COUNT : PROJECT_MENU_ITEM_COUNT - 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setMenuFocusIndex((i) => nextRovingIndex(i, -1, agentAllowed ? PROJECT_MENU_ITEM_COUNT : PROJECT_MENU_ITEM_COUNT - 1));
        break;
      case "Escape":
        // preventDefault: App's window-level Esc interrupts a running turn unless

        // cancel a turn. Focus returns to the trigger.
        event.preventDefault();
        closeProjectMenu(true);
        break;
      case "Tab":
        // Let focus leave naturally; just drop the popover (ModeMenu idiom).
        setMenuFor(null);
        break;
    }
    // Enter/Space fall through to the focused menuitem's native button click.
  }

  function onProjectMenuButtonKeyDown(event: KeyboardEvent<HTMLButtonElement>, workspace: string): void {
    // ArrowDown/Up on the trigger opens the menu and drops focus into it
    // (ModeMenu chip idiom).
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (menuFor?.workspace !== workspace) {
        openProjectMenu(workspace, event.currentTarget);
      }
    }
  }

  function onScrollKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".sidebar-row") : null;
    if (!target) {
      return;
    }
    const rows = visibleRows();
    const index = rows.indexOf(target);
    if (index < 0) {
      return;
    }
    event.preventDefault();
    if (event.key === "ArrowDown") {
      rows[index + 1]?.focus(); // clamp at the end — no wrap (ruling 4)
    } else if (index === 0) {
      focusSearchInput();
    } else {
      rows[index - 1]?.focus();
    }
  }

  return (
    <nav className={`sidebar${filtering ? " sidebar-filtering" : ""}`} aria-label="Tasks">
      <div className="sidebar-titlebar" aria-hidden="true" />
      <div className="sidebar-top">
        <button type="button" className="sidebar-new-session" onClick={() => void createNewSession()}>
          <Plus className="sidebar-new-session-icon" />
          <span className="sidebar-new-session-label">New Task</span>
          <ArrowUp className="sidebar-new-session-enter" />
        </button>
        <div className="sidebar-search">
          {/* Kit SearchInput owns the field, magnifier and clear affordance; the
              legacy `.sidebar-search-input` class rides along for the
              automation hooks and TaskRenameDialog's focus fallback. Its ref is
              the input itself, so the SIDEBAR_SEARCH_EVENT / arrow-key focus
              paths keep working unchanged. */}
          <SearchInput
            ref={searchRef}
            className="sidebar-search-input"
            label="Filter tasks"
            placeholder="Filter tasks…"
            clearLabel="Clear filter"
            spellCheck={false}
            value={query}
            onValueChange={setQuery}
            onKeyDown={onSearchKeyDown}
          />
        </div>
      </div>

      <div className="sidebar-scroll" ref={scrollRef} onKeyDown={onScrollKeyDown}>
        {error && (
          <div className="sidebar-error" role="status">
            Couldn&apos;t load saved tasks
          </div>
        )}
        {!error && !filtering && visibleGroups.length === 0 && (
          <div className="sidebar-empty">No tasks yet — start one above.</div>
        )}
        {filtering && filtered.length === 0 && (
          <div className="sidebar-empty sidebar-search-empty" role="status">
            No tasks match — Enter to start one
          </div>
        )}

        {filtered.map((group, groupIndex) => {
          const headingId = `sidebar-group-${groupIndex}`;
          // Active filter force-expands (matches must be visible); the
          // persisted set is untouched and reasserts when the filter clears.
          const expanded = filtering || !collapsedGroups.has(group.workspace);
          // an active filter also lifts the row cut — a query must be
          // able to reach every row it matched, exactly as it force-expands
          // collapsed groups.
          const cut = limitGroupRows(group.rows);
          const showingAll = filtering || expandedGroups.has(group.workspace);
          const rows = showingAll ? group.rows : cut.shown;
          return (
            <section key={group.workspace} className="sidebar-group" aria-labelledby={headingId}>
              <h2 id={headingId} className="sidebar-group-label" title={group.workspace}>
                <button
                  type="button"
                  className="sidebar-group-toggle"
                  aria-expanded={expanded}
                  // R17 a11y: while filtering the toggle is a no-op and CSS-hidden
                  // (groups force-expand), so it must not remain a tab stop.
                  tabIndex={filtering ? -1 : undefined}
                  onClick={() => {
                    if (!filtering) {
                      toggleGroupCollapsed(group.workspace);
                    }
                  }}
                >
                  <Folder className="sidebar-group-icon" />
                  <span className="sidebar-group-name">{highlight(group.label, group.labelRanges)}</span>
                  <Chevron className="sidebar-group-chevron" />
                </button>
                <IconButton
                  label={`Project actions: ${group.label}`}
                  className="sidebar-group-menu-button"
                  aria-haspopup="menu"
                  aria-expanded={menuFor?.workspace === group.workspace}
                  icon={<Ellipsis />}
                  onClick={(event) => toggleProjectMenu(group.workspace, event.currentTarget)}
                  onKeyDown={(event) => onProjectMenuButtonKeyDown(event, group.workspace)}
                />
              </h2>

              {expanded &&
                rows.map(({ row, ranges }) => {
                  if (row.kind === "open") {
                    // R10: mirror read by tabId — survives filterSidebarGroups
                    // because open rows carry tabId through the wrapper.
                    const rowStatus = statuses.get(row.tabId!);
                    const statusKind = rowStatusKind(rowStatus, row.hostExited === true);
                    const backgroundAgents = rowStatus?.backgroundAgents ?? 0;
                    const backgroundTasks = rowStatus?.backgroundTasks ?? 0;
                    return (
                      <div key={row.key} className="sidebar-row-wrap">
                        <button
                          type="button"
                          className={`sidebar-row sidebar-row-open${row.hostExited ? " sidebar-row-host-exited" : ""}`}
                          aria-current={row.tabId === activeTabId ? "true" : undefined}
                          aria-label={rowAriaLabel(row.title, statusKind, backgroundAgents, backgroundTasks, rowNameDetails(row))}
                          onClick={() => onSelectTab(row.tabId!)}
                          onDoubleClick={() => onRenameRequest(row)}
                          onKeyDown={event => { if (event.key === "F2") { event.preventDefault(); onRenameRequest(row); } }}
                        >
                          <span className="sidebar-row-title">{highlight(row.title, ranges)}</span>
                          {row.openedByAgent === true && (
                            // #135: next to a worktree chip the 264px row has no room for the word and a readable title.
                            <span className={`sidebar-row-agent${row.worktree ? " sidebar-row-agent-compact" : ""}`} title="Opened by an agent">
                              {row.worktree ? <Robot className="sidebar-row-chip-icon" /> : "agent"}
                            </span>
                          )}
                          {row.engineId !== undefined && <Cube className="sidebar-row-engine" aria-label={`Engine: ${row.engineId === "acp" ? "OpenCode (ACP)" : row.engineId}`} />}
                          {row.worktree && <WorktreeChip worktree={row.worktree} />}
                          {backgroundAgents + backgroundTasks > 0 && <BackgroundWorkBadge agents={backgroundAgents} tasks={backgroundTasks} />}
                          <RowStatusIndicator kind={statusKind} />
                        </button>
                        <IconButton
                          label={`Actions for ${row.title}`}
                          className="sidebar-row-menu-button"
                          aria-haspopup="menu"
                          icon={<Ellipsis />}
                          onClick={e => showRowMenu(row, e.currentTarget)}
                        />
                        <IconButton
                          label={`Close ${row.title}`}
                          className="sidebar-row-close"
                          icon={<X />}
                          disabled={!canClose && !row.hostExited}
                          onClick={() => onCloseTab(row.tabId!)}
                        />
                      </div>
                    );
                  }
                  return (
                    <div key={row.key} className="sidebar-row-wrap">
                      <button
                        type="button"
                        className="sidebar-row sidebar-row-resumable"
                        disabled={row.opening === true}
                        aria-busy={row.opening === true || undefined}
                        onClick={() => void resumeSession(row.sessionId!)}
                        onKeyDown={event => { if (event.key === "F2") { event.preventDefault(); onRenameRequest(row); } }}
                      >
                        <span className="sidebar-row-title">{highlight(row.title, ranges)}</span>
                        {row.engineId !== undefined && <Cube className="sidebar-row-engine" aria-label={`Engine: ${row.engineId === "acp" ? "OpenCode (ACP)" : row.engineId}`} />}
                        {row.worktree && <WorktreeChip worktree={row.worktree} />}
                        {/* Armed resume placeholder: the session's tab has not
                            been published yet — the row stays visible but
                            inert, with the shared spinner in the age slot. */}
                        {row.opening === true ? (
                          <Spinner className="sidebar-row-spinner icon-spin" />
                        ) : (
                          row.age && <span className="sidebar-row-age">{row.age}</span>
                        )}
                      </button>
                      {row.opening !== true && <IconButton label={`Actions for ${row.title}`} className="sidebar-row-menu-button" aria-haspopup="menu" icon={<Ellipsis />} onClick={e => showRowMenu(row, e.currentTarget)} />}
                      {/* hard-delete affordance. Same hover-reveal +
                          disabled-inert pattern as the open row's close (×):
                          while the project has ANY live tab, main would refuse
                          the delete (`isSessionActive`) — keep the button in
                          the a11y tree but inert, never offer what would be
                          refused. */}
                      <IconButton
                        label={`Delete ${row.title}`}
                        className="sidebar-row-delete"
                        icon={<Trash />}
                        disabled={!isRowDeletable(row.kind, tabs.some((t) => t.sessionId === row.sessionId))}
                        onClick={() => askDeleteSession(row.sessionId!, row.title)}
                      />
                    </div>
                  );
                })}

              {/* the cut's toggle. Never carries `.sidebar-row` — R9
                  arrow-nav queries that class and would treat this as a task
                  row. Hidden while filtering, like the group chevron: the cut
                  itself is lifted there, so the button has nothing to toggle. */}
              {expanded && !filtering && cut.hidden > 0 && (
                <button
                  type="button"
                  className="sidebar-group-more"
                  aria-expanded={showingAll}
                  onClick={() => toggleGroupExpanded(group.workspace)}
                >
                  {showingAll ? "Show less" : `Show ${cut.hidden} more`}
                </button>
              )}
            </section>
          );
        })}

        {/* escape hatch from the default capped page. Reuses
            `.sidebar-group-more` styling — no CSS edit; carries no
            `.sidebar-row` class, so R9 arrow navigation ignores it. After the
            uncapped load `hasMore` is false, so the button disappears. */}
        {!filtering && hasMore && (
          <button
            type="button"
            className="sidebar-group-more sidebar-show-all"
            onClick={() => setShowAllTasks(true)}
          >
            Show all tasks
          </button>
        )}
      </div>

      {!collapsed && <AccountBudgetCard collapsed={false} onSettings={onOpenSettings} />}
      <div className="sidebar-footer">
        {notice && (
          <Toast
            status="neutral"
            message={notice}
            action={noticeAction ? {
              label: "Resume on the current connection",
              onClick: () => {
                const action = noticeAction;
                setNotice(null);
                setNoticeAction(null);
                void resumeSession(action.sessionId, action.replacementConnectionId);
              },
            } : undefined}
            dismissLabel="Dismiss notice"
            onDismiss={() => {
              setNotice(null);
              setNoticeAction(null);
            }}
            className="notice-toast sidebar-notice"
          />
        )}
        <button type="button" className="sidebar-settings" onClick={onOpenSettings}>
          <Gear className="sidebar-settings-icon" />
          <span>Settings</span>
        </button>
        <IconButton
          label="Collapse sidebar"
          className="sidebar-collapse"
          aria-expanded={!collapsed}
          icon={<Collapse />}
          onClick={onToggleCollapsed}
        />
      </div>

      {rowMenu && <MenuSurface ref={rowMenuRef} className="sidebar-project-menu" aria-label="Task actions" style={{ top: rowMenu.top, left: rowMenu.left, zIndex: 100 }}><MenuRow role="menuitem" className="sidebar-project-menu-item" onClick={() => { const row = rowMenu.row; rowMenu.trigger.focus(); setRowMenu(null); onRenameRequest(row); }}>Rename…</MenuRow></MenuSurface>}
      {menuFor && (
        <MenuSurface
          ref={menuRef}
          className="sidebar-project-menu"
          aria-label={`Project actions: ${basename(menuFor.workspace)}`}
          style={{ top: menuFor.top, left: menuFor.left }}
          onKeyDown={onProjectMenuKeyDown}
        >
          <MenuRow
            role="menuitem"
            ref={(el) => {
              menuItemRefs.current[0] = el;
            }}
            tabIndex={menuFocusIndex === 0 ? 0 : -1}
            className="sidebar-project-menu-item"
            onClick={() => {
              const workspace = menuFor.workspace;
              closeProjectMenu(false);
              createSessionInProject(workspace);
            }}
          >
            New task in this project
          </MenuRow>
          <MenuRow
            role="menuitem"
            ref={(el) => {
              menuItemRefs.current[1] = el;
            }}
            tabIndex={menuFocusIndex === 1 ? 0 : -1}
            className="sidebar-project-menu-item"
            disabled={menuHasOpenRow}
            title={removeProjectDisabledReason(menuHasOpenRow) ?? undefined}
            onClick={() => {
              const workspace = menuFor.workspace;
              closeProjectMenu(false);
              removeProjectFromList(workspace);
            }}
          >
            Remove project from list
            {removeProjectDisabledReason(menuHasOpenRow) !== null && (
              <span className="sidebar-project-menu-item-note">{removeProjectDisabledReason(menuHasOpenRow)}</span>
            )}
          </MenuRow>
          <MenuRow
            role="menuitem"
            ref={(el) => {
              menuItemRefs.current[2] = el;
            }}
            tabIndex={menuFocusIndex === 2 ? 0 : -1}
            className="sidebar-project-menu-item"
            aria-expanded={deleteOlderSubmenuFor !== null}
            aria-haspopup="menu"
            onClick={() => {
              // REVIEW 15.08 DEFECT 1: opens the preset submenu instead of
              // window.prompt (Electron: "prompt() is not supported" — the
              // old flow was a silently dead button).
              setDeleteOlderSubmenuFor(menuFor.workspace);
              setMenuFocusIndex(2);
            }}
          >
            Delete old tasks…
          </MenuRow>
          {deleteOlderSubmenuFor === menuFor.workspace && (
            <div className="sidebar-project-menu-item-group" role="group" aria-label="Delete tasks older than">
              {DELETE_OLDER_PRESETS.map((days) => (
                <MenuRow
                  key={days}
                  className="sidebar-project-menu-item sidebar-project-menu-subitem"
                  onClick={() => {
                    const workspace = menuFor.workspace;
                    closeProjectMenu(false);
                    setDeleteOlderSubmenuFor(null);
                    void deleteOlderSessionsInProject(workspace, days);
                  }}
                >
                  {deleteOlderPresetLabel(days)}
                </MenuRow>
              ))}
            </div>
          )}
          {(() => {
            const item = agentProjectMenuItem(agentAllowed === true);
            return (
              <MenuRow
                role="menuitemcheckbox"
                aria-checked={item.checked}
                ref={(el) => {
                  menuItemRefs.current[3] = el;
                }}
                tabIndex={menuFocusIndex === 3 ? 0 : -1}
                className="sidebar-project-menu-item"
                disabled={agentAllowed === null}
                onClick={() => {
                  const workspace = menuFor.workspace;
                  void window.anycode.communication.agentProjectsSet(workspace, item.next).then(
                    (result) => {
                      if (result.ok) {
                        setAgentAllowed(item.next);
                        if (!item.next) setAgentEscalation(false);
                      } else {
                        setNotice(result.reason === "folder_changed"
                          ? "The folder changed while you were confirming trust. Try again."
                          : "Couldn't change the agent setting for this project.");
                        setNoticeAction(null);
                      }
                    },
                    () => {
                      setNotice("Couldn't change the agent setting for this project.");
                      setNoticeAction(null);
                    },
                  );
                }}
              >
                {item.checked && <Check />}{item.label}
              </MenuRow>
            );
          })()}
          <MenuRow role="menuitemcheckbox" aria-checked={agentEscalation}
            ref={(el) => { menuItemRefs.current[4] = el; }} tabIndex={menuFocusIndex === 4 ? 0 : -1}
            className="sidebar-project-menu-item" disabled={agentAllowed !== true}
            onClick={() => {
              const workspace = menuFor.workspace;
              const next = !agentEscalation;
              void window.anycode.communication.agentProjectsSetEscalation(workspace, next).then((result) => {
                if (result.ok) setAgentEscalation(next);
                else { setNotice("Couldn't change the agent permission setting for this project."); setNoticeAction(null); }
              }, () => { setNotice("Couldn't change the agent permission setting for this project."); setNoticeAction(null); });
            }}
          >{agentEscalation && <Check />}{AGENT_PROJECT_ESCALATION_LABEL}</MenuRow>
        </MenuSurface>
      )}

      {/* the Sidebar's single shared destructive-confirm dialog. */}
      <ConfirmDialog
        request={confirm === null ? null : sidebarConfirmCopy(confirm)}
        onConfirm={handleConfirm}
        onCancel={() => setConfirm(null)}
      />
    </nav>
  );
}
