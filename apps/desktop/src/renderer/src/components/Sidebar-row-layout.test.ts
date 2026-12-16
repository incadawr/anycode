// @vitest-environment jsdom
/**
 * GitHub #135 — a sidebar row with the `agent` chip, the engine cube, the
 * `WT · <id>` chip and the running spinner used to give its title ~1 character:
 * the title had a zero flex basis and the chips kept their content width.
 *
 * The rows are rendered by the real `Sidebar` (jsdom), then laid out with the
 * real CSS in headless Chrome at the default sidebar width and at a narrow one.
 * The title must keep a readable minimum (its first 6 characters plus the
 * ellipsis), the chips must give way first, and nothing may run under the
 * row's action buttons.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionSummary } from "../../../shared/tabs.js";
import { useTabsStore, type TabInfo } from "../tabs-store.js";
import { useTabStatusStore } from "../tab-status-store.js";
import { chromeTestTimeout, runChrome } from "../chrome-run.test-utils.js";
import { Sidebar } from "./Sidebar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chrome = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const worktree = (id: string) => ({ id, branch: `anycode/${id}`, path: `/work/stand/.anycode/worktrees/${id}`, baseRef: "next", ownedByAnyCode: true });

afterEach(() => {
  useTabsStore.setState({ tabs: [] });
  useTabStatusStore.setState({ statuses: new Map() });
  delete (window as unknown as { anycode?: unknown }).anycode;
});

/**
 * Open running agent tabs, each with an engine: with and without a worktree, with and without background work
 * (agents and commands), plus a resumable worktree session.
 */
const OPEN_ROWS = [
  { id: "t1", title: "Fix login redirect loop", worktree: "stand-ext-5", agents: 0, tasks: 0 },
  { id: "t2", title: "Port the settings drawer to the kit", worktree: "stand-ext-6", agents: 1, tasks: 0 },
  { id: "t3", title: "Investigate flaky composer test", worktree: null, agents: 1, tasks: 0 },
  { id: "t4", title: "Audit the release workflow", worktree: "stand-ext-8", agents: 2, tasks: 3 },
  { id: "t5", title: "Update the provider catalog", worktree: null, agents: 12, tasks: 4 },
] as const;

/** The real sidebar markup for OPEN_ROWS and one resumable worktree session. */
async function sidebarMarkup(): Promise<string> {
  const history: SessionSummary = { id: "s-hist", workspace: "/work/stand", title: "Review the release notes draft", model: "m", mode: "build", createdAt: 0, updatedAt: Date.now() - 3 * 3_600_000, engineId: "codex", worktree: worktree("stand-ext-7") };
  const openSessions: SessionSummary[] = OPEN_ROWS.map(row => ({ id: `s-${row.id}`, workspace: "/work/stand", title: "x", model: "m", mode: "build", createdAt: 0, updatedAt: 0, engineId: "claude", openInTabId: row.id }));
  (window as unknown as { anycode: unknown }).anycode = { listSessions: async () => [...openSessions, history] };
  for (const row of OPEN_ROWS) useTabsStore.getState().addTab({ tabId: row.id, workspace: "/work/stand", openedByAgent: true });
  const tabs: TabInfo[] = useTabsStore.getState().tabs.map((tab, index) => {
    const row = OPEN_ROWS[index]!;
    return { ...tab, title: row.title, ...(row.worktree ? { worktree: worktree(row.worktree) } : {}) };
  });
  useTabStatusStore.setState({ statuses: new Map(OPEN_ROWS.map(row => [row.id, { running: true, needsApproval: false, attention: false, backgroundAgents: row.agents, backgroundTasks: row.tasks }])) });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(createElement(Sidebar, { tabs, activeTabId: null, onRenameRequest: noop, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
    await act(async () => { await new Promise(done => setTimeout(done, 0)); });
    return container.innerHTML;
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

interface RowLayout { kind: string; title: string; titleWidth: number; readableWidth: number; chips: string[]; overflow: number; spinner: number | null; pill: number | null; iconsClipped: number }

describe("sidebar row layout (#135)", () => {
  it.skipIf(!existsSync(chrome))("keeps a readable title and the spinner clear of the row actions next to every chip and the background counter", async () => {
    const markup = await sidebarMarkup();
    expect(markup).toContain("sidebar-row-agent");
    expect(markup.match(/class="sidebar-row-worktree"/g)).toHaveLength(4);
    expect(markup.match(/class="ak-countpill sidebar-row-background"/g)).toHaveLength(4);
    expect(markup).toContain("sidebar-row-engine");
    expect(markup).toContain("sidebar-row-spinner");

    const css = ["tokens.css", "accents.css", "ui/ui.css", "app.css"].map(file => readFileSync(resolve(import.meta.dirname, "..", file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-sidebar-row-layout-"));
    try {
      const file = resolve(directory, "fixture.html");
      // 264px is --sidebar-w; 240px is a narrow case (the sidebar is fixed today; this guards a narrower one).
      writeFileSync(file, `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><style>${css}
        *, *::before, *::after { animation: none !important; transition: none !important; }
        .case { height: 400px; }
      </style></head><body>
        <div class="case" data-width="264" style="width:264px">${markup}</div>
        <div class="case" data-width="240" style="width:240px">${markup}</div>
        <pre id="result"></pre>
        <script>
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
          document.body.append(probe);
          const result = {};
          for (const density of ["comfortable", "compact"]) {
          if (density === "compact") document.documentElement.dataset.density = "compact";
          for (const box of document.querySelectorAll(".case")) {
            box.querySelector(".sidebar").style.width = "100%";
            result[density + " " + box.dataset.width] = [...box.querySelectorAll(".sidebar-row")].map(row => {
              const title = row.querySelector(".sidebar-row-title");
              const style = getComputedStyle(title);
              probe.style.font = style.font;
              probe.textContent = title.textContent.slice(0, 6) + "\\u2026";
              const rowStyle = getComputedStyle(row);
              const contentRight = row.getBoundingClientRect().right - parseFloat(rowStyle.paddingRight);
              const children = [...row.children];
              const spinner = row.querySelector(".sidebar-row-spinner");
              return {
                kind: row.classList.contains("sidebar-row-open") ? "open" : "resumable",
                title: title.textContent,
                titleWidth: title.getBoundingClientRect().width,
                readableWidth: probe.getBoundingClientRect().width,
                chips: [...row.querySelectorAll(".sidebar-row-agent, .sidebar-row-worktree")].map(chip => chip.className + ":" + Math.round(chip.getBoundingClientRect().width)),
                overflow: Math.max(...children.map(child => child.getBoundingClientRect().right)) - contentRight,
                spinner: spinner ? spinner.getBoundingClientRect().width : null,
                pill: row.querySelector(".ak-countpill") ? Math.round(row.querySelector(".ak-countpill").getBoundingClientRect().width) : null,
                // Every chip glyph is whole: a chip degrades to its icon, never past it.
                iconsClipped: [...row.querySelectorAll(".sidebar-row-chip-icon")].filter(icon => {
                  const chip = icon.parentElement;
                  if (getComputedStyle(chip).display === "none") return false;
                  const inner = chip.getBoundingClientRect().right - parseFloat(getComputedStyle(chip).paddingRight) - parseFloat(getComputedStyle(chip).borderRightWidth);
                  return icon.getBoundingClientRect().right > inner + 0.5;
                }).length,
              };
            });
          }
          }
          document.querySelector("#result").textContent = JSON.stringify(result);
        </script></body></html>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--no-first-run", `--user-data-dir=${directory}/profile`, "--window-size=800,600", "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as Record<string, RowLayout[]>;
      expect(Object.keys(result).sort()).toEqual(["comfortable 240", "comfortable 264", "compact 240", "compact 264"]);
      for (const [layout, rows] of Object.entries(result)) {
        expect(rows.map(row => row.kind), layout).toEqual([...OPEN_ROWS.map(() => "open"), "resumable"]);
        for (const row of rows) {
          const label = `${layout} ${row.kind}: ${JSON.stringify(row)}`;
          expect(row.titleWidth, label).toBeGreaterThanOrEqual(row.readableWidth);
          // Nothing (the spinner included) runs into the reserved … and × slots.
          expect(row.overflow, label).toBeLessThanOrEqual(0.5);
          expect(row.iconsClipped, label).toBe(0);
        }
        rows.slice(0, OPEN_ROWS.length).forEach((row, index) => {
          expect(row.spinner, `${layout} ${row.title}`).toBe(10);
          expect(row.pill !== null, `${layout} ${row.title}`).toBe(OPEN_ROWS[index]!.agents + OPEN_ROWS[index]!.tasks > 0);
        });
        if (layout.endsWith("264")) {
          // At the real sidebar width a worktree row without background work keeps its chip, at least as its glyph.
          for (const row of [rows[0]!, rows[OPEN_ROWS.length]!]) expect(Number(row.chips.find(chip => chip.startsWith("sidebar-row-worktree"))!.split(":")[1]), JSON.stringify(row)).toBeGreaterThanOrEqual(22);
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, chromeTestTimeout());
});
