/**
 * Pure-logic tests for the Sidebar's session-index assembly (design
 * ui-redesign-direction.md §2.3). Deliberately `.test.ts`, not `.test.tsx`:
 * this package's vitest config runs `environment: "node"` with no jsdom (same
 * rationale as SessionPicker.test.ts / App.test.ts) — the exported pure
 * functions `buildSidebarGroups` and `formatAge` carry all of the grouping /
 * dedupe / ordering / label logic, so they are covered directly instead of
 * DOM-rendering the component.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../../shared/tabs.js";
import type { TabInfo } from "../tabs-store.js";
import { useTabsStore } from "../tabs-store.js";
import { createPendingResumesStore, pendingResumeRowSets, type PendingResumeMarks } from "../pending-resumes.js";
import { AGENT_PROJECT_SWITCH_LABEL } from "./project-agent-switch.js";
import {
  applyHiddenProjects,
  buildSidebarGroups,
  bulkDeleteConfirm,
  capSessionPage,
  clampMenuLeft,
  menuTop,
  deleteOlderNotice,
  filterSidebarGroups,
  formatAge,
  isRowDeletable,
  limitGroupRows,
  parseOlderThanDays,
  agentProjectMenuItem,
  backgroundAgentsLabel,
  backgroundTasksLabel,
  backgroundWorkSummary,
  rowAriaLabel,
  rowNameDetails,
  PROJECT_MENU_ITEM_COUNT,
  removeProjectDisabledReason,
  sidebarConfirmCopy,
  singleDeleteConfirm,
  SIDEBAR_GROUP_ROW_LIMIT,
  SIDEBAR_SESSIONS_LIMIT,
  SessionIndexController,
  tabsSessionKey,
  type FilteredSidebarRow,
  type SidebarGroup,
  type SidebarRow,
} from "./Sidebar.js";
import { fuzzyMatch } from "../fuzzy.js";

function tab(overrides: Partial<TabInfo> & Pick<TabInfo, "tabId" | "workspace">): TabInfo {
  return {
    sessionId: null,
    hostExited: false,
    terminalOpen: false,
    lspPanelOpen: false,
    hooksPanelOpen: false,
    tasksPanelOpen: false,
    ...overrides,
  };
}

function summaries(count: number): SessionSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `s${i}`, workspace: "/w", model: "m", mode: "build", createdAt: 1_000 + i, updatedAt: 2_000 + i,
  }));
}

function session(overrides: Partial<SessionSummary> & Pick<SessionSummary, "id" | "workspace">): SessionSummary {
  return {
    model: "m1",
    mode: "build",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

// The opening-marker integration tests seed the app tabs-store singleton
// (pending-resumes.ts reads its `tabs`); never leak a fixture into the next test.
afterEach(() => {
  useTabsStore.setState({ tabs: [] });
});

describe("buildSidebarGroups", () => {
  it("retains OpenCode identity for saved and open sessions", () => {
    const saved = session({ id: "acp", workspace: "/ws", engineId: "acp" });
    expect(buildSidebarGroups([], [saved])[0]?.rows[0]).toMatchObject({ kind: "resumable", engineId: "acp" });
    const open = tab({ tabId: "tab-acp", workspace: "/ws", sessionId: "acp" });
    expect(buildSidebarGroups([open], [saved])[0]?.rows[0]).toMatchObject({ kind: "open", engineId: "acp" });
    expect(rowNameDetails({ engineId: "acp" })).toEqual(["engine OpenCode (ACP)"]);
  });
  it("marks engine rows via engineId: open tab from a codex session, claude resumable, absent/core get none (item 5)", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws" })],
      [
        session({ id: "s1", workspace: "/ws", openInTabId: "t1", engineId: "codex" }),
        session({ id: "s2", workspace: "/ws", engineId: "claude" }),
        session({ id: "s3", workspace: "/ws" }),
        session({ id: "s4", workspace: "/ws", engineId: "core" }),
      ],
    );
    expect(groups).toHaveLength(1);
    const rows = groups[0]!.rows;
    const open = rows.find((r) => r.kind === "open" && r.tabId === "t1");
    const s2 = rows.find((r) => r.sessionId === "s2");
    const s3 = rows.find((r) => r.sessionId === "s3");
    const s4 = rows.find((r) => r.sessionId === "s4");
    expect(open?.engineId).toBe("codex");
    expect(s2?.engineId).toBe("claude");
    expect(s3?.engineId).toBeUndefined();
    expect(s4?.engineId).toBeUndefined();
  });

  it("groups by raw workspace with a basename label and full path as the workspace key", () => {    const groups = buildSidebarGroups([tab({ tabId: "t1", workspace: "/home/me/project-alpha" })], []);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.workspace).toBe("/home/me/project-alpha");
    expect(groups[0]!.label).toBe("project-alpha");
  });

  it("groups relocated worktree tabs and sessions under their stable projectRoot", () => {
    const target = "/repo/.anycode/worktrees/task-5";
    const worktree = { id: "task-5", path: target, branch: "anycode-wt/task-5", baseRef: "HEAD", ownedByAnyCode: true };
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: target, projectRoot: "/repo", worktree })],
      [session({ id: "s2", workspace: target, projectRoot: "/repo", worktree })],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ workspace: "/repo", label: "repo" });
    expect(groups[0]!.rows.map((row) => row.kind)).toEqual(["open", "resumable"]);
    expect(groups[0]!.rows.map((row) => row.worktree)).toEqual([worktree, worktree]);
  });

  it("derives the basename from the trailing path segment, tolerating trailing slashes and Windows separators", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/home/me/alpha/" }), tab({ tabId: "t2", workspace: "C:\\Users\\me\\beta" })],
      [],
    );

    expect(groups.map((g) => g.label)).toEqual(["alpha", "beta"]);
  });

  it("orders open tab rows first (tabs-store order), then resumable session rows (updated_at DESC input order) within a workspace", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", title: "Live tab" })],
      [
        session({ id: "s-new", workspace: "/ws", title: "Recent", updatedAt: 2000 }),
        session({ id: "s-old", workspace: "/ws", title: "Older", updatedAt: 1000 }),
      ],
      3000,
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows.map((r) => ({ kind: r.kind, key: r.key }))).toEqual([
      { kind: "open", key: "t1" },
      { kind: "resumable", key: "s-new" },
      { kind: "resumable", key: "s-old" },
    ]);
  });

  it("dedupes a session whose openInTabId matches a live tab (it folds into the open row, not a second resumable row)", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", title: "Live" })],
      [session({ id: "s1", workspace: "/ws", title: "Same session", openInTabId: "t1" })],
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", key: "t1", tabId: "t1" });
  });

  it("keeps a resumable session whose openInTabId points at a tab that is NOT live", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws" })],
      [session({ id: "s1", workspace: "/ws", title: "Stale bind", openInTabId: "t-dead" })],
    );

    expect(groups[0]!.rows.map((r) => r.kind)).toEqual(["open", "resumable"]);
  });

  it("dedupes a session whose id matches a live tab's bound sessionId even when the session index is stale (no openInTabId yet)", () => {
    // Hydration window: host_ready landed (the tab bound s1) but the session
    // index has not refetched, so the persisted row still lacks openInTabId.
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", title: "Same session", sessionId: "s1" })],
      [session({ id: "s1", workspace: "/ws", title: "Same session" })],
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", key: "t1", tabId: "t1" });
  });

  it("carries the engine label onto the open row via the bound sessionId when openInTabId is not there yet", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", sessionId: "s1" })],
      [session({ id: "s1", workspace: "/ws", engineId: "codex" })],
    );

    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", engineId: "codex" });
  });

  it("hides a resumable row for a session currently opening in an unbound tab (click → hydration)", () => {
    // The click created the tab (title forwarded) but host_ready has not
    // landed: no bound sessionId, no refetched index — only the `opening`
    // marker says this history row is already represented by the open tab.
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", title: "Привет. Что у нас по задачам?" })],
      [session({ id: "s1", workspace: "/ws", title: "Привет. Что у нас по задачам?", updatedAt: 0 })],
      undefined,
      new Set(["s1"]),
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", key: "t1" });
  });

  it("keeps resumable rows that the opening marker does not name", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws" })],
      [session({ id: "s1", workspace: "/ws" }), session({ id: "s2", workspace: "/ws" })],
      undefined,
      new Set(["s1"]),
    );

    expect(groups[0]!.rows.map((r) => r.kind)).toEqual(["open", "resumable"]);
    expect(groups[0]!.rows[1]).toMatchObject({ kind: "resumable", sessionId: "s2" });
  });

  it("keeps the history row visible as an opening placeholder while the marker is armed and no tab exists", () => {
    // The click arms the shared marker before the createTab reply; until the
    // representing tab is published the history row must stay (inert) — hiding
    // it would blank the session for the whole slow createTab and flicker on a
    // refusal.
    const groups = buildSidebarGroups(
      [],
      [session({ id: "s1", workspace: "/ws" })],
      undefined,
      new Set(),
      new Set(["s1"]),
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "resumable", sessionId: "s1", opening: true });
  });

  it("a delayed resume keeps exactly one row: armed placeholder → envelope-published tab row", () => {
    const store = createPendingResumesStore();
    const s1 = session({ id: "s1", workspace: "/w" });

    // Click: armed, reply outstanding, nothing published yet.
    store.getState().mark("s1");
    let { opening, arming } = pendingResumeRowSets(store.getState().marks);
    let groups = buildSidebarGroups([], [s1], undefined, opening, arming);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "resumable", sessionId: "s1", opening: true });

    // The tab arrives through the port envelope BEFORE the reply: the armed
    // marker promotes onto it (arm-time baseline), and the open row replaces
    // the history row — never two rows for one session.
    const tabs = [tab({ tabId: "t1", workspace: "/w" })];
    useTabsStore.setState({ tabs });
    store.getState().prune(tabs);
    ({ opening, arming } = pendingResumeRowSets(store.getState().marks));
    groups = buildSidebarGroups(tabs, [s1], undefined, opening, arming);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", key: "t1" });

    useTabsStore.setState({ tabs: [] });
  });

  it("two delayed resumes with only one tab published keep the unpublished session's history row (its marker must not bind the other resume's tab)", () => {
    const store = createPendingResumesStore();
    const s1 = session({ id: "s1", workspace: "/w" });
    const s2 = session({ id: "s2", workspace: "/w" });

    // Two resumes in flight; only the first resume's tab arrives through the
    // port envelope before either reply lands.
    store.getState().mark("s1");
    store.getState().mark("s2");
    const tabs = [tab({ tabId: "t1", workspace: "/w" })];
    useTabsStore.setState({ tabs });
    store.getState().prune(tabs);
    const { opening, arming } = pendingResumeRowSets(store.getState().marks);
    const groups = buildSidebarGroups(tabs, [s1, s2], undefined, opening, arming);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(2);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "open", key: "t1" });
    // The second session keeps its row as an opening placeholder — binding its
    // marker to the first resume's tab would hide it without a replacement.
    expect(groups[0]!.rows[1]).toMatchObject({ kind: "resumable", sessionId: "s2", opening: true });

    useTabsStore.setState({ tabs: [] });
  });

  it("a refusal before tab publication keeps exactly one row — the history row never leaves", () => {
    const store = createPendingResumesStore();
    const s1 = session({ id: "s1", workspace: "/w" });

    store.getState().mark("s1");
    const { opening, arming } = pendingResumeRowSets(store.getState().marks);
    let groups = buildSidebarGroups([], [s1], undefined, opening, arming);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "resumable", sessionId: "s1", opening: true });

    // The reply refuses (tabs never change, so the prune effect cannot react);
    // the seam clears the marker and the plain history row remains.
    store.getState().clear("s1");
    const settled = pendingResumeRowSets(store.getState().marks);
    groups = buildSidebarGroups([], [s1], undefined, settled.opening, settled.arming);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]).toMatchObject({ kind: "resumable", sessionId: "s1" });
    expect(groups[0]!.rows[0]!.opening).toBeUndefined();
  });

  it("orders groups by first-seen across tabs then sessions, so open-tab workspaces float above session-only ones", () => {
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws-b" })],
      [
        session({ id: "s1", workspace: "/ws-a" }),
        session({ id: "s2", workspace: "/ws-b" }),
        session({ id: "s3", workspace: "/ws-c" }),
      ],
    );

    // /ws-b seen first (via the tab), then /ws-a and /ws-c in session order.
    expect(groups.map((g) => g.workspace)).toEqual(["/ws-b", "/ws-a", "/ws-c"]);
  });

  it("returns an empty array when there are no tabs and no sessions", () => {
    expect(buildSidebarGroups([], [])).toEqual([]);
  });

  it("renders open tabs only while sessions are still loading (null) — no resumable rows, fail-soft", () => {
    const groups = buildSidebarGroups([tab({ tabId: "t1", workspace: "/ws", title: "Live" })], null);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[0]!.rows[0]!.kind).toBe("open");
  });

  it("returns an empty array for null sessions and no open tabs", () => {
    expect(buildSidebarGroups([], null)).toEqual([]);
  });

  it("falls back to 'Untitled task' for tabs and sessions without a title, and sets age null on open rows / an age label on resumable rows", () => {
    const now = 100_000_000;
    const groups = buildSidebarGroups(
      [tab({ tabId: "t1", workspace: "/ws", hostExited: true })],
      [session({ id: "s1", workspace: "/ws", updatedAt: now - 5 * 3_600_000 })],
      now,
    );

    const rows = groups[0]!.rows;
    expect(rows[0]).toMatchObject({
      kind: "open",
      key: "t1",
      title: "Untitled task",
      age: null,
      hostExited: true,
      tabId: "t1",
    });
    expect(rows[1]).toMatchObject({
      kind: "resumable",
      key: "s1",
      title: "Untitled task",
      age: "5h",
      sessionId: "s1",
    });
  });
});

describe("formatAge", () => {
  const now = 1_000_000_000;

  it("formats minute / hour / day buckets compactly with no suffix", () => {
    expect(formatAge(now - 3 * 60_000, now)).toBe("3m");
    expect(formatAge(now - 22 * 3_600_000, now)).toBe("22h");
    expect(formatAge(now - 4 * 86_400_000, now)).toBe("4d");
  });

  it("labels a sub-minute age as 'now'", () => {
    expect(formatAge(now - 5_000, now)).toBe("now");
  });

  it("clamps a just-over-a-minute age to at least 1m", () => {
    expect(formatAge(now - 61_000, now)).toBe("1m");
  });
});

describe("filterSidebarGroups", () => {
  /** Terse builders — a resumable row unless `kind` says otherwise; the key/id derive from the title. */
  function row(title: string, kind: SidebarRow["kind"] = "resumable"): SidebarRow {
    return kind === "open"
      ? { kind: "open", key: `t-${title}`, title, age: null, tabId: `t-${title}` }
      : { kind: "resumable", key: `s-${title}`, title, age: "1h", sessionId: `s-${title}` };
  }
  function group(workspace: string, label: string, rows: SidebarRow[]): SidebarGroup {
    return { workspace, label, rows };
  }

  it("empty query is a total structure passthrough — every group/row present, same order, all ranges empty", () => {
    const groups = [group("/a", "alpha", [row("One"), row("Two")]), group("/b", "beta", [row("Three")])];
    const out = filterSidebarGroups(groups, "");

    expect(out.map((g) => g.workspace)).toEqual(["/a", "/b"]);
    expect(out[0]!.labelRanges).toEqual([]);
    expect(out[0]!.rows.map((r) => r.row.title)).toEqual(["One", "Two"]);
    expect(out[0]!.rows.every((r) => r.ranges.length === 0)).toBe(true);
    expect(out[1]!.rows.map((r) => r.row.title)).toEqual(["Three"]);
  });

  it("a title match keeps only that row with its ranges; the non-matching sibling is dropped, the group retained", () => {
    const groups = [group("/a", "alpha", [row("Refactor login"), row("Deploy pipeline")])];
    const out = filterSidebarGroups(groups, "login");

    expect(out).toHaveLength(1);
    expect(out[0]!.rows).toHaveLength(1);
    expect(out[0]!.rows[0]!.row.title).toBe("Refactor login");
    expect(out[0]!.rows[0]!.ranges).toEqual(fuzzyMatch("login", "Refactor login")!.ranges);
    expect(out[0]!.labelRanges).toEqual([]);
  });

  it("drops a group with a non-matching label and zero matching rows", () => {
    const groups = [group("/a", "alpha", [row("Refactor login")]), group("/b", "beta", [row("Something else")])];
    const out = filterSidebarGroups(groups, "login");

    expect(out.map((g) => g.workspace)).toEqual(["/a"]);
  });

  it("a label match keeps ALL of the group's rows with empty ranges and populates labelRanges", () => {
    const groups = [group("/anycode", "anycode", [row("Fix bug"), row("Write docs")])];
    const out = filterSidebarGroups(groups, "anycode");

    expect(out).toHaveLength(1);
    expect(out[0]!.rows.map((r) => r.row.title)).toEqual(["Fix bug", "Write docs"]);
    expect(out[0]!.rows.every((r) => r.ranges.length === 0)).toBe(true);
    expect(out[0]!.labelRanges).toEqual(fuzzyMatch("anycode", "anycode")!.ranges);
  });

  it("label + title both match: all rows kept, only the title-matching row carries ranges, labelRanges populated", () => {
    const groups = [group("/app", "app", [row("app server"), row("database")])];
    const out = filterSidebarGroups(groups, "app");

    expect(out[0]!.rows).toHaveLength(2);
    expect(out[0]!.rows[0]!.row.title).toBe("app server");
    expect(out[0]!.rows[0]!.ranges).toEqual(fuzzyMatch("app", "app server")!.ranges);
    expect(out[0]!.rows[1]!.row.title).toBe("database");
    expect(out[0]!.rows[1]!.ranges).toEqual([]);
    expect(out[0]!.labelRanges).toEqual(fuzzyMatch("app", "app")!.ranges);
  });

  it("preserves group and within-group order (scores ignored) even when a later row out-scores an earlier one", () => {
    const groups = [
      // "the eastern setup" is a scattered subsequence of "test"; "test harness" is an
      // exact prefix that would out-score it — order must stay input order regardless.
      group("/1", "one", [row("the eastern setup"), row("test harness")]),
      group("/2", "two", [row("latest tests")]),
    ];
    const out = filterSidebarGroups(groups, "test");

    expect(out.map((g) => g.workspace)).toEqual(["/1", "/2"]);
    expect(out[0]!.rows.map((r) => r.row.title)).toEqual(["the eastern setup", "test harness"]);
  });

  it("matches case-insensitively (delegated to fuzzyMatch)", () => {
    const groups = [group("/a", "alpha", [row("deploy service")])];
    const out = filterSidebarGroups(groups, "DEPLOY");

    expect(out).toHaveLength(1);
    expect(out[0]!.rows[0]!.row.title).toBe("deploy service");
  });

  it("returns [] when nothing matches anywhere (drives the empty state + Enter-to-create arm)", () => {
    const groups = [group("/a", "alpha", [row("one")]), group("/b", "beta", [row("two")])];

    expect(filterSidebarGroups(groups, "zzz")).toEqual([]);
  });

  it("does not mutate the input groups (purity)", () => {
    const groups = [
      group("/a", "alpha", [row("Refactor login"), row("Deploy")]),
      group("/b", "beta", [row("Test")]),
    ];
    const snapshot = structuredClone(groups);
    filterSidebarGroups(groups, "login");

    expect(groups).toEqual(snapshot);
  });

  it("uses the query verbatim (no trim): a single space filters to titles containing a space", () => {
    const groups = [group("/a", "alpha", [row("has space"), row("nospace")])];
    const out = filterSidebarGroups(groups, " ");

    expect(out).toHaveLength(1);
    expect(out[0]!.rows.map((r) => r.row.title)).toEqual(["has space"]);
  });
});

describe("limitGroupRows", () => {
  function rows(spec: readonly ("open" | "resumable")[]): FilteredSidebarRow[] {
    return spec.map((kind, i) => ({
      row:
        kind === "open"
          ? { kind, key: `t${i}`, title: `task ${i}`, age: null, tabId: `t${i}` }
          : { kind, key: `s${i}`, title: `task ${i}`, age: "1h", sessionId: `s${i}` },
      ranges: [],
    }));
  }
  const resumables = (n: number) => rows(Array.from({ length: n }, () => "resumable" as const));

  it("passes a group at the limit through untouched", () => {
    const input = resumables(SIDEBAR_GROUP_ROW_LIMIT);

    expect(limitGroupRows(input)).toEqual({ shown: input, hidden: 0 });
  });

  it("cuts a long group to the limit and reports the hidden count", () => {
    const input = resumables(18);
    const { shown, hidden } = limitGroupRows(input);

    expect(hidden).toBe(13);
    // A prefix, in order — the cut hides the tail, it never re-ranks.
    expect(shown).toEqual(input.slice(0, SIDEBAR_GROUP_ROW_LIMIT));
  });

  it("does not take a cut that would hide a single row (the toggle costs that row's space)", () => {
    const input = resumables(SIDEBAR_GROUP_ROW_LIMIT + 1);

    expect(limitGroupRows(input)).toEqual({ shown: input, hidden: 0 });
  });

  it("never hides an open row — the cut moves down past the last live tab", () => {
    const input = rows([...Array.from({ length: 8 }, () => "open" as const), "resumable", "resumable", "resumable"]);
    const { shown, hidden } = limitGroupRows(input);

    expect(hidden).toBe(3);
    expect(shown).toHaveLength(8);
    expect(shown.every((r) => r.row.kind === "open")).toBe(true);
  });

  it("keeps an open row past the limit even when the tail is too short to cut", () => {
    const input = rows(["resumable", "resumable", "resumable", "resumable", "resumable", "open"]);

    expect(limitGroupRows(input)).toEqual({ shown: input, hidden: 0 });
  });

  it("honours an explicit limit (the constant is a default, not a hard-coded law)", () => {
    const { shown, hidden } = limitGroupRows(resumables(10), 2);

    expect(shown).toHaveLength(2);
    expect(hidden).toBe(8);
  });
});

describe("tabsSessionKey (real session-set membership)", () => {
  it("identity-only mutations keep the key: title/flag flips", () => {
    const base = tab({ tabId: "t1", workspace: "/w", sessionId: "s1" });
    const flipped = { ...base, title: "B", hostExited: true, terminalOpen: true };
    expect(tabsSessionKey([flipped])).toBe(tabsSessionKey([base]));
  });
  it("a second tab bound to the same session, and unbound-tab churn, keep the key; order never matters", () => {
    const t1 = tab({ tabId: "t1", workspace: "/w", sessionId: "s1" });
    const t2 = tab({ tabId: "t2", workspace: "/w", sessionId: "s1" });
    const draft = tab({ tabId: "t3", workspace: "/w" }); // sessionId null
    expect(tabsSessionKey([t1, t2])).toBe(tabsSessionKey([t1]));
    expect(tabsSessionKey([t1, draft])).toBe(tabsSessionKey([t1]));
    expect(tabsSessionKey([t1, draft])).toBe(tabsSessionKey([draft, t1]));
  });
  it("a bind (null→id) and a bound-tab close change the key", () => {
    const bound = tab({ tabId: "t1", workspace: "/w", sessionId: "s1" });
    const unbound = tab({ tabId: "t1", workspace: "/w" });
    expect(tabsSessionKey([bound])).not.toBe(tabsSessionKey([unbound]));
    expect(tabsSessionKey([bound])).not.toBe(tabsSessionKey([]));
  });
});

describe("capSessionPage", () => {
  it("a probe page at or under the limit passes through whole, hasMore false", () => {
    const page = summaries(SIDEBAR_SESSIONS_LIMIT);
    expect(capSessionPage(page)).toEqual({ page, hasMore: false });
  });
  it("an over-limit probe page (LIMIT+1) is cut to the limit and flagged, order preserved", () => {
    const { page, hasMore } = capSessionPage(summaries(SIDEBAR_SESSIONS_LIMIT + 1));
    expect(page).toHaveLength(SIDEBAR_SESSIONS_LIMIT);
    expect(page[0]?.id).toBe("s0");
    expect(hasMore).toBe(true);
  });
  it("the cap is PER PROJECT — 60 fresh sessions of A and 3 old of B keep both folders fed, A flagged", () => {
    const busy = summaries(60).map((s) => ({ ...s, projectRoot: "/a" }));
    const quiet = Array.from({ length: 3 }, (_, i) => session({ id: `q${i}`, workspace: "/b", updatedAt: 100 + i }));
    const { page, hasMore } = capSessionPage([...busy, ...quiet]);
    expect(page.filter((s) => s.projectRoot === "/a")).toHaveLength(SIDEBAR_SESSIONS_LIMIT);
    expect(page.filter((s) => s.workspace === "/b").map((s) => s.id)).toEqual(["q0", "q1", "q2"]);
    expect(hasMore).toBe(true); // A alone keeps the "Show all tasks" escape hatch
    // the composed sidebar shows both folders — the quiet project's rows survive
    const groups = buildSidebarGroups([], page);
    expect(groups.map((g) => g.workspace)).toEqual(["/a", "/b"]);
    expect(groups[0]!.rows).toHaveLength(SIDEBAR_SESSIONS_LIMIT);
    expect(groups[1]!.rows.map((r) => r.key)).toEqual(["q0", "q1", "q2"]);
  });
  it("the cap key mirrors the grouping key (projectRoot ?? workspace), not the raw workspace", () => {
    const rows = [
      session({ id: "a1", workspace: "/w", projectRoot: "/a", updatedAt: 3 }),
      session({ id: "b1", workspace: "/w", projectRoot: "/b", updatedAt: 2 }),
      session({ id: "a2", workspace: "/w", projectRoot: "/a", updatedAt: 1 }),
    ];
    const { page, hasMore } = capSessionPage(rows, 1);
    expect(page.map((s) => s.id)).toEqual(["a1", "b1"]);
    expect(hasMore).toBe(true); // only a2 was cut — /b never counted toward /a
  });
  it("interleaved recency order survives: each project keeps its own most recent slice", () => {
    const rows: SessionSummary[] = [];
    for (let i = 9; i >= 0; i--) {
      rows.push(session({ id: `a${i}`, workspace: "/a", updatedAt: 2000 + i }));
      rows.push(session({ id: `b${i}`, workspace: "/b", updatedAt: 1500 + i }));
    }
    const { page, hasMore } = capSessionPage(rows, 5);
    expect(page.filter((s) => s.workspace === "/a").map((s) => s.id)).toEqual(["a9", "a8", "a7", "a6", "a5"]);
    expect(page.filter((s) => s.workspace === "/b").map((s) => s.id)).toEqual(["b9", "b8", "b7", "b6", "b5"]);
    expect(hasMore).toBe(true);
  });
});

describe("SessionIndexController (fetch discipline; the hook delegates here)", () => {
  function rig(rows: readonly SessionSummary[]) {
    const fetchList = vi.fn(async (limit?: number): Promise<readonly SessionSummary[]> => {
      if (limit === undefined && rows.length > SIDEBAR_SESSIONS_LIMIT) {
        return rows; // full list regardless of cap
      }
      return rows.slice(0, limit ?? rows.length);
    });
    return { controller: new SessionIndexController(fetchList), fetchList };
  }
  const bound = (id = "t1", session = "s1") => tab({ tabId: id, workspace: "/w", sessionId: session });

  it("initial sync fetches the bounded probe page (LIMIT+1) and applies the cap", async () => {
    const { controller, fetchList } = rig(summaries(SIDEBAR_SESSIONS_LIMIT + 1));
    await controller.sync([bound()], false);
    expect(fetchList).toHaveBeenCalledTimes(1);
    expect(fetchList).toHaveBeenCalledWith(SIDEBAR_SESSIONS_LIMIT + 1);
    expect(controller.sessions).toHaveLength(SIDEBAR_SESSIONS_LIMIT);
    expect(controller.hasMore).toBe(true);
    expect(controller.error).toBe(false);
  });

  it("identity-only tab mutations do NOT fetch (key guard, not array identity)", async () => {
    const { controller, fetchList } = rig([]);
    await controller.sync([bound()], false);
    const before = fetchList.mock.calls.length;
    await controller.sync([{ ...bound(), title: "B", hostExited: true, terminalOpen: true }], false);
    expect(fetchList.mock.calls.length).toBe(before);
  });

  it("a second tab on the same session and unbound-tab churn do NOT fetch; a bind and a bound-tab close DO", async () => {
    const { controller, fetchList } = rig([]);
    await controller.sync([bound()], false);
    let before = fetchList.mock.calls.length;
    await controller.sync([bound(), bound("t2")], false); // same session set
    await controller.sync([bound(), tab({ tabId: "t3", workspace: "/w" })], false); // unbound draft
    expect(fetchList.mock.calls.length).toBe(before);
    await controller.sync([bound(), tab({ tabId: "t3", workspace: "/w", sessionId: "s2" })], false); // bind
    expect(fetchList.mock.calls.length).toBe(++before);
    await controller.sync([tab({ tabId: "t3", workspace: "/w", sessionId: "s2" })], false); // bound close
    expect(fetchList.mock.calls.length).toBe(++before);
  });

  it("switching to full (search/show-all) fetches UNcapped and keeps old sessions reachable", async () => {
    const rows = summaries(SIDEBAR_SESSIONS_LIMIT + 30);
    const { controller, fetchList } = rig(rows);
    await controller.sync([bound()], false); // capped
    await controller.sync([bound()], true); // full
    expect(fetchList).toHaveBeenLastCalledWith(); // zero args — full list
    expect(controller.sessions).toHaveLength(rows.length); // the old tail is present (deletion access)
    expect(controller.hasMore).toBe(false);
  });

  it("load() is the unconditional path (delete flows) and respects the current mode", async () => {
    const { controller, fetchList } = rig([]);
    await controller.sync([bound()], true);
    await controller.load(true);
    expect(fetchList).toHaveBeenCalledTimes(2);
    expect(fetchList).toHaveBeenLastCalledWith();
  });

  it("a rejected fetch fails soft AND retries on the next sync (key cleared on failure)", async () => {
    const fetchList = vi.fn(async (): Promise<readonly SessionSummary[]> => {
      throw new Error("ipc down");
    });
    const controller = new SessionIndexController(fetchList);
    await controller.sync([bound()], false);
    expect(controller.error).toBe(true);
    expect(controller.sessions).toBeNull();
    await controller.sync([{ ...bound(), title: "flip-only" }], false); // same key — but failure cleared it
    expect(fetchList).toHaveBeenCalledTimes(2);
  });
});

describe("focus refetch removal", () => {
  it("Sidebar.tsx no longer subscribes to window focus — no fetch path may hang off it", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "Sidebar.tsx"), "utf8");
    expect(src).not.toContain('addEventListener("focus"');
  });
});

describe("applyHiddenProjects", () => {
  function openRow(title: string): SidebarRow {
    return { kind: "open", key: `t-${title}`, title, age: null, tabId: `t-${title}` };
  }
  function resumableRow(title: string): SidebarRow {
    return { kind: "resumable", key: `s-${title}`, title, age: "1h", sessionId: `s-${title}` };
  }
  function group(workspace: string, rows: SidebarRow[]): SidebarGroup {
    return { workspace, label: workspace, rows };
  }

  it("empty hidden list is a passthrough — same groups, same order, a fresh array (purity)", () => {
    const groups = [group("/a", [openRow("one")]), group("/b", [resumableRow("two")])];
    const out = applyHiddenProjects(groups, []);

    expect(out.map((g) => g.workspace)).toEqual(["/a", "/b"]);
    expect(out).not.toBe(groups);
  });

  it("drops a session-only group whose workspace is hidden", () => {
    const groups = [group("/keep", [openRow("live")]), group("/gone", [resumableRow("old")])];
    const out = applyHiddenProjects(groups, ["/gone"]);

    expect(out.map((g) => g.workspace)).toEqual(["/keep"]);
  });

  it("keeps a hidden group that still has an open row (belt-and-suspenders for the addTab self-heal, R4)", () => {
    const groups = [group("/w", [openRow("live"), resumableRow("old")])];
    const out = applyHiddenProjects(groups, ["/w"]);

    expect(out.map((g) => g.workspace)).toEqual(["/w"]);
  });

  it("keeps a session-only group whose workspace is NOT hidden", () => {
    const groups = [group("/a", [resumableRow("x")])];
    const out = applyHiddenProjects(groups, ["/other"]);

    expect(out.map((g) => g.workspace)).toEqual(["/a"]);
  });

  it("preserves survivor order when a middle group is dropped", () => {
    const groups = [group("/a", [openRow("a")]), group("/b", [resumableRow("b")]), group("/c", [openRow("c")])];
    const out = applyHiddenProjects(groups, ["/b"]);

    expect(out.map((g) => g.workspace)).toEqual(["/a", "/c"]);
  });

  it("drops multiple hidden session-only groups at once", () => {
    const groups = [
      group("/a", [resumableRow("a")]),
      group("/b", [openRow("b")]),
      group("/c", [resumableRow("c")]),
    ];
    const out = applyHiddenProjects(groups, ["/a", "/c"]);

    expect(out.map((g) => g.workspace)).toEqual(["/b"]);
  });

  it("does not mutate the input array or its groups (purity)", () => {
    const groups = [group("/a", [openRow("a")]), group("/gone", [resumableRow("g")])];
    const snapshot = structuredClone(groups);
    applyHiddenProjects(groups, ["/gone"]);

    expect(groups).toEqual(snapshot);
  });
});

describe("clampMenuLeft", () => {
  it("prefers the trigger's left when the menu fits within the viewport", () => {
    expect(clampMenuLeft(100, 224, 1200)).toBe(100);
  });

  it("pulls back from the right edge so the menu never overflows (left = viewport - width - margin)", () => {
    // viewport 500, width 224, margin 8 → maxLeft = 268; trigger at 400 clamps to 268.
    expect(clampMenuLeft(400, 224, 500)).toBe(268);
  });

  it("never sits closer to the left edge than the margin", () => {
    expect(clampMenuLeft(-50, 224, 1200)).toBe(8);
  });

  it("honors a custom margin", () => {
    expect(clampMenuLeft(-50, 100, 1200, 20)).toBe(20);
  });
});

// session-delete message/verdict helpers (pure, node-env — same
// discipline as buildSidebarGroups above).
describe("isRowDeletable", () => {
  it("offers delete only on resumable rows", () => {
    expect(isRowDeletable("resumable", false)).toBe(true);
    expect(isRowDeletable("open", false)).toBe(false);
  });

  // Live smoke 15.08 (defect 3): the argument used to be "the project has a
  // live tab", which hid the affordance from every row of a project as soon
  // as one session there was open. It now asks about THIS row's session, so a
  // sibling being open cannot reach this verdict at all.
  it("refuses only while THAT session is open in a tab (main would refuse too)", () => {
    expect(isRowDeletable("resumable", true)).toBe(false);
  });
});

describe("singleDeleteConfirm", () => {
  it("names the task and states irreversibility", () => {
    expect(singleDeleteConfirm("Fix login")).toBe("Delete “Fix login” permanently? This cannot be undone.");
  });
});

describe("parseOlderThanDays", () => {
  it("accepts whole days within 1..3650 (main's zod bounds)", () => {
    expect(parseOlderThanDays("30")).toBe(30);
    expect(parseOlderThanDays(" 7 ")).toBe(7);
    expect(parseOlderThanDays("1")).toBe(1);
    expect(parseOlderThanDays("3650")).toBe(3650);
  });

  it("rejects cancel, non-numeric, fractional, zero, and out-of-range input", () => {
    expect(parseOlderThanDays(null)).toBeNull();
    expect(parseOlderThanDays("")).toBeNull();
    expect(parseOlderThanDays("abc")).toBeNull();
    expect(parseOlderThanDays("3.5")).toBeNull();
    expect(parseOlderThanDays("0")).toBeNull();
    expect(parseOlderThanDays("3651")).toBeNull();
    expect(parseOlderThanDays("-5")).toBeNull();
  });
});

describe("bulkDeleteConfirm", () => {
  it("quotes the exact candidate count before anything is deleted (decision 5)", () => {
    expect(bulkDeleteConfirm(1, 30)).toBe("Permanently delete 1 task older than 30 days? This cannot be undone.");
    expect(bulkDeleteConfirm(42, 1)).toBe("Permanently delete 42 tasks older than 1 day? This cannot be undone.");
  });
});

// the ConfirmDialog copy per pending confirm — must reuse the exact
// singleDeleteConfirm / bulkDeleteConfirm text the old window.confirm calls
// quoted (their own tests above stay authoritative for that text).
describe("sidebarConfirmCopy", () => {
  it("single: 'Delete task' title, singleDeleteConfirm body, 'Delete' verb", () => {
    expect(sidebarConfirmCopy({ kind: "delete-session", sessionId: "s1", title: "Fix login" })).toEqual({
      title: "Delete task",
      body: singleDeleteConfirm("Fix login"),
      confirmLabel: "Delete",
    });
  });

  it("bulk: 'Delete old tasks' title, bulkDeleteConfirm body, count-carrying verb", () => {
    expect(sidebarConfirmCopy({ kind: "delete-older", workspace: "/w", days: 30, count: 42 })).toEqual({
      title: "Delete old tasks",
      body: bulkDeleteConfirm(42, 30),
      confirmLabel: "Delete 42",
    });
  });

  it("bulk count 1 keeps the singular body and a 'Delete 1' verb", () => {
    expect(sidebarConfirmCopy({ kind: "delete-older", workspace: "/w", days: 30, count: 1 })).toEqual({
      title: "Delete old tasks",
      body: bulkDeleteConfirm(1, 30),
      confirmLabel: "Delete 1",
    });
  });
});

describe("deleteOlderNotice", () => {
  it("reports the deleted count", () => {
    expect(deleteOlderNotice(3, 0)).toBe("Deleted 3 tasks.");
  });

  it("singularizes one task", () => {
    expect(deleteOlderNotice(1, 0)).toBe("Deleted 1 task.");
  });

  it("never silently drops skipped actives", () => {
    expect(deleteOlderNotice(3, 1)).toBe("Deleted 3 tasks. Skipped 1 open task.");
    expect(deleteOlderNotice(3, 2)).toBe("Deleted 3 tasks. Skipped 2 open tasks.");
  });
});

// ---------------------------------------------------------------------------
// REVIEW 15.08 (defect 1) + — THE NATIVE DIALOG GUARD.
// window.prompt is NOT supported by Electron: it THROWS "prompt() is not
// supported" the moment it is called. window.confirm/alert are blocking and
// freeze the renderer behind a dialog the WebContentsView overlay can't hide.
// This guard fails on ANY occurrence of confirm/alert/prompt in the
// renderer's PRODUCTION source — bare, `window.`-qualified or
// `globalThis.`-qualified — so the next builder cannot quietly reintroduce a
// blocking native dialog. Pure-fn tests around handlers can never catch this
// class of bug.

describe("renderer native-dialog guard (review 15.08)", () => {
  it("no renderer production source calls confirm/alert/prompt — window., globalThis. or bare (Electron blocks/freezes them)", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join, extname } = await import("node:path");

    const rendererRoot = join(__dirname, "..");
    const banned = /(?<![.\w$])(?:(?:window|globalThis)\s*\.\s*)?(?:confirm|alert|prompt)\(/;

    async function* walk(dir: string): AsyncGenerator<string> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") {
            continue;
          }
          yield* walk(p);
        } else if (/\.[cm]?[jt]sx?$/.test(extname(p)) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
          // Production source only: this very guard's title mentions the
          // banned call, and specs may quote it in assertions.
          yield p;
        }
      }
    }

    const offenders: string[] = [];
    for await (const file of walk(rendererRoot)) {
      const src = await readFile(file, "utf8");
      // Strip comments so a mentioned-in-passing call never trips the guard;
      // real call sites survive the strip.
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/\/\/[^\n]*/g, " ");
      if (banned.test(stripped)) {
        offenders.push(file);
      }
    }

    expect(offenders).toEqual([]);
  });

  // Table-driven pinning of the guard's matching contract itself: all nine
  // banned forms (3 names × 3 qualifications) must match, while member
  // methods on other objects and longer identifiers containing the banned
  // name as a substring must not.
  it("the banned regex matches all nine native call forms and only them", () => {
    const banned = /(?<![.\w$])(?:(?:window|globalThis)\s*\.\s*)?(?:confirm|alert|prompt)\(/;
    const bannedForms = [
      "confirm(",
      "window.confirm(",
      "globalThis.confirm(",
      "alert(",
      "window.alert(",
      "globalThis.alert(",
      "prompt(",
      "window.prompt(",
      "globalThis.prompt(",
    ];
    for (const form of bannedForms) {
      expect(banned.test(form)).toBe(true);
    }
    expect(banned.test("dialog.confirm(")).toBe(false);
    expect(banned.test("myWindow.alert(")).toBe(false);
    expect(banned.test("confirmed(")).toBe(false);
    expect(banned.test("alerts(")).toBe(false);
    expect(banned.test("prompted(")).toBe(false);
    // UI copy such as "System prompt (body)" is prose, not a call.
    expect(banned.test("System prompt (body)")).toBe(false);
  });
});

describe("agent-open project switch", () => {
  it("project menu renders the fourth checkable item reflecting the bridge state and flipping it", () => {
    expect(PROJECT_MENU_ITEM_COUNT).toBe(5);
    expect(agentProjectMenuItem(false)).toEqual({ role: "menuitemcheckbox", checked: false, label: AGENT_PROJECT_SWITCH_LABEL, next: true });
    expect(agentProjectMenuItem(true)).toEqual({ role: "menuitemcheckbox", checked: true, label: AGENT_PROJECT_SWITCH_LABEL, next: false });
    // The Settings pane quotes this label back to the user, so it is the one source of the wording.
    expect(AGENT_PROJECT_SWITCH_LABEL).toBe("Allow agents to open tasks here");
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/agentProjectsGet\(menuFor\.workspace\)|agentProjectsGet\(workspace\)/);
    expect(source).toMatch(/agentProjectsSet\(/);
    expect(source).toMatch(/agentProjectsSetEscalation\(workspace, next\)/);
    expect(source).toMatch(/disabled=\{agentAllowed !== true\}/);
    expect(source).toMatch(/menuItemRefs\.current\[3\]/);
  });

  it("an agent-opened row shows the marker", () => {
    const groups = buildSidebarGroups([tab({ tabId: "t-agent", workspace: "/w", openedByAgent: true }), tab({ tabId: "t-human", workspace: "/w" })], []);
    const rows = groups[0]!.rows;
    expect(rows.find((r) => r.tabId === "t-agent")?.openedByAgent).toBe(true);
    expect("openedByAgent" in rows.find((r) => r.tabId === "t-human")!).toBe(false);
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/sidebar-row-agent/);
  });
});

describe("disabled \"Remove project from list\" explains itself without hover", () => {
  it("the disabled item carries its reason as visible text, not only a title tooltip", () => {
    expect(removeProjectDisabledReason(true)).toBe("Close this project's open tasks first.");
    expect(removeProjectDisabledReason(false)).toBeNull();
    // The reason is real on-screen text inside the item (a `title` alone only
    // surfaces on hover, and screen readers skip disabled buttons in some
    // composite menus).
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/sidebar-project-menu-item-note/);
    expect(source).toMatch(/\{removeProjectDisabledReason\(menuHasOpenRow\) !== null &&/);
    // The note is a rendered block (CSS), so it is layout, not a stray span.
    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.sidebar-project-menu-item-note\s*\{/);
    // The reason wraps onto its own line under the label instead of sitting beside it.
    expect(css).toMatch(/\.sidebar-project-menu-item\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.sidebar-project-menu-item-note\s*\{[^}]*flex-basis:\s*100%/);
  });
});

describe("user title projection", () => {
  it("searches user titles while preserving the base title for resume", () => {
    const groups = buildSidebarGroups([tab({ tabId: "t", workspace: "/w", title: "Old", userTitle: "Open custom" })], [session({ id: "s", workspace: "/w", title: "Untitled task", userTitle: "History custom" })]);
    expect(groups[0]!.rows[0]).toMatchObject({ title: "Open custom", baseTitle: "Old" });
    expect(groups[0]!.rows[1]).toMatchObject({ title: "History custom", baseTitle: "Untitled task" });
    expect(filterSidebarGroups(groups, "History custom")[0]!.rows[0]!.row.sessionId).toBe("s");
  });
  it("patches immediately and rejects an older index response", async () => {
    let resolveOld!: (sessions: readonly SessionSummary[]) => void;
    const old = new Promise<readonly SessionSummary[]>(resolve => { resolveOld = resolve; });
    const current = session({ id: "s", workspace: "/w", title: "Base" });
    const fetch = vi.fn().mockResolvedValueOnce([current]).mockReturnValueOnce(old).mockResolvedValueOnce([{ ...current, userTitle: "New" }]);
    const index = new SessionIndexController(fetch); await index.load(true);
    const pending = index.load(true); index.rename("s", "New", true);
    expect(index.sessions?.[0]?.userTitle).toBe("New");
    resolveOld([current]); await pending; await Promise.resolve();
    expect(index.sessions?.[0]?.userTitle).toBe("New");
  });
});

it("positions menus below, flips above, and clamps oversized menus", () => {
  expect(menuTop(20, 40, 100, 500)).toBe(44);
  expect(menuTop(450, 470, 100, 500)).toBe(346);
  expect(menuTop(30, 50, 700, 500)).toBe(8);
});

describe("background agents badge labels", () => {
  it("labels the count, singular and plural, and nothing for zero", () => {
    expect(backgroundAgentsLabel(0)).toBeNull();
    expect(backgroundAgentsLabel(1)).toBe("1 background agent");
    expect(backgroundAgentsLabel(3)).toBe("3 background agents");
  });
  it("composes the row aria-label: status first, then background agents", () => {
    expect(rowAriaLabel("T", null, 0, 0)).toBeUndefined();
    expect(rowAriaLabel("T", "running", 0, 0)).toBe("T, running");
    expect(rowAriaLabel("T", null, 2, 0)).toBe("T, 2 background agents");
    expect(rowAriaLabel("T", "running", 2, 0)).toBe("T, running, 2 background agents");
  });
  it("keeps what the row's children name in the label, since the label replaces them", () => {
    const details = ["opened by an agent", "engine claude", "worktree w1, branch feat/x"];
    expect(rowAriaLabel("T", "running", 2, 1, details)).toBe("T, running, 2 background agents, 1 background command, opened by an agent, engine claude, worktree w1, branch feat/x");
    expect(rowAriaLabel("T", "attention", 0, 0, ["opened by an agent"])).toBe("T, new results, opened by an agent");
    // Nothing to say about status or work: no label, and the button keeps its content as its name, details included.
    expect(rowAriaLabel("T", null, 0, 0, details)).toBeUndefined();
  });
  it("names the opened-by-agent tag, the engine and the worktree, only the ones the row shows", () => {
    expect(rowNameDetails({})).toEqual([]);
    expect(rowNameDetails({ openedByAgent: true })).toEqual(["opened by an agent"]);
    expect(rowNameDetails({ openedByAgent: false, engineId: "core" })).toEqual(["engine core"]);
    expect(rowNameDetails({ openedByAgent: true, engineId: "claude", worktree: { id: "w1", branch: "feat/x" } })).toEqual(["opened by an agent", "engine claude", "worktree w1, branch feat/x"]);
    expect(rowNameDetails({ worktree: null })).toEqual([]);
  });
  it("labels background commands, singular and plural, and nothing for zero", () => {
    expect(backgroundTasksLabel(0)).toBeNull();
    expect(backgroundTasksLabel(1)).toBe("1 background command");
    expect(backgroundTasksLabel(4)).toBe("4 background commands");
  });
  it("appends the background commands part after status and agents", () => {
    expect(rowAriaLabel("T", null, 0, 1)).toBe("T, 1 background command");
    expect(rowAriaLabel("T", null, 0, 3)).toBe("T, 3 background commands");
    expect(rowAriaLabel("T", "running", 2, 1)).toBe("T, running, 2 background agents, 1 background command");
  });
});

describe("backgroundWorkSummary (badge tooltip)", () => {
  it("is null with nothing running", () => {
    expect(backgroundWorkSummary(0, 0)).toBeNull();
  });
  it("names agents, singular and plural", () => {
    expect(backgroundWorkSummary(1, 0)).toBe("1 background agent");
    expect(backgroundWorkSummary(3, 0)).toBe("3 background agents");
  });
  it("names tasks, singular and plural", () => {
    expect(backgroundWorkSummary(0, 1)).toBe("1 background command");
    expect(backgroundWorkSummary(0, 2)).toBe("2 background commands");
  });
  it("joins agents and tasks with a middle dot", () => {
    expect(backgroundWorkSummary(2, 1)).toBe("2 background agents · 1 background command");
  });
});
