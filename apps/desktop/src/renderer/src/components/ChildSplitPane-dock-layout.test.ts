import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chromeTestTimeout, runChrome } from "../chrome-run.test-utils.js";

// GitHub #133: the Subagents pane mounted in the dock must fill the dock body height, so a short-history expanded row
// grows and the collapsed rows sit at the bottom. The fixture mirrors DockPanel's chain
// (.dock-panel > .dock-body > .dock-split-pane-body > .dock-split-pane-body) and ChildSplitPane's DOM.
const chrome = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const css = ["tokens.css", "accents.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8")).join("\n");

const head = (roster: boolean) => `<div class="child-split-head${roster ? " child-split-head-roster" : ""}"><span class="child-split-head-title">Subagents</span></div>`;
const surface = `<div class="child-split-surface"><div class="session-content"><p>One short message.</p></div></div>`;
const row = (expanded: boolean) => `<li class="child-split-row${expanded ? " child-split-row-expanded" : ""}"><div class="child-split-row-line"><span class="child-split-row-persona">explorer</span></div>${expanded ? surface : ""}</li>`;
const dock = (id: string, pane: string) => `<aside id="${id}" class="dock-panel" style="height:600px;width:480px"><div class="dock-tab-strip"><span>Subagents</span></div><div class="dock-body"><div class="dock-split-pane-body"><div class="dock-split-pane-body">${pane}</div></div></div></aside>`;
const roster = dock("roster", `<div class="child-split-pane">${head(true)}<ul class="child-split-rows">${row(true)}${row(false)}${row(false)}</ul></div>`);
const single = dock("single", `<div class="child-split-pane">${head(false)}${surface}</div>`);

const probe = `const box = (el) => el.getBoundingClientRect();
const read = (id) => { const root = document.getElementById(id); const body = box(root.querySelector('.dock-body')); const pane = box(root.querySelector('.child-split-pane'));
  const rows = [...root.querySelectorAll('.child-split-row')].map(box); const surface = box(root.querySelector('.child-split-surface'));
  return { bodyTop: body.top, bodyBottom: body.bottom, paneTop: pane.top, paneBottom: pane.bottom, lastRowBottom: rows.length ? rows[rows.length - 1].bottom : null, expandedHeight: rows.length ? rows[0].height : null, surfaceBottom: surface.bottom }; };
document.querySelector('#result').textContent = JSON.stringify({ roster: read('roster'), single: read('single') });`;

interface Box { bodyTop: number; bodyBottom: number; paneTop: number; paneBottom: number; lastRowBottom: number | null; expandedHeight: number | null; surfaceBottom: number }

describe("ChildSplitPane in the dock", () => {
  it.skipIf(!existsSync(chrome))("fills the dock body height in roster and single modes", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-child-split-dock-"));
    try {
      const file = resolve(directory, "pane.html");
      writeFileSync(file, `<!doctype html><style>${css}</style>${roster}${single}<pre id="result"></pre><script>${probe}</script>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as { roster: Box; single: Box };
      for (const layout of [result.roster, result.single]) {
        expect(layout.paneTop).toBeCloseTo(layout.bodyTop, 0);
        expect(layout.paneBottom).toBeCloseTo(layout.bodyBottom, 0);
      }
      // Collapsed rows pinned to the bottom: the expanded row took the remaining height.
      expect(result.roster.lastRowBottom!).toBeCloseTo(result.roster.paneBottom, 0);
      expect(result.roster.expandedHeight!).toBeGreaterThan(300);
      expect(result.single.surfaceBottom).toBeCloseTo(result.single.paneBottom, 0);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());
});
