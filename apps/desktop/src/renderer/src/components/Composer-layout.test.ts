import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatTurnStepSummary, formatUsageCostLedger, ctxPopoverAnchorFromRect, UsageCostBlock, CtxPopover, type CtxPopoverProps } from "./Composer.js";
import { chromeTestTimeout, runChrome } from "../chrome-run.test-utils.js";

const chrome = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

describe("main window controls", () => {
  it.skipIf(!existsSync(chrome))("keeps composer controls usable and workflow states distinct in both themes", () => {
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "accents.css", "ui/ui.css", "app.css", "tool-cards.css"].map(file => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-control-layout-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<!doctype html><html data-theme="dark"><style>${css} .mode-chip { transition: none; }</style><body>
        <div class="composer-footer"><button class="ak-chip ak-chip--build ak-chip--compact mode-chip"><span class="mode-chip-label">Build</span></button><button class="ak-toolbar-button ak-toolbar-button--selector model-pill-chip">Model</button><button class="ak-toolbar-button ak-toolbar-button--icon composer-attach">+</button></div>
        <div class="workflow-ticks" style="width:30px;max-width:none"><span class="workflow-tick substatus-running"></span>${'<span class="workflow-tick substatus-queued"></span>'.repeat(8)}</div>
        <span class="ak-chip--selected">Selected</span><pre id="result"></pre>
        <script>
          const read = () => {
            const style = selector => getComputedStyle(document.querySelector(selector));
            const controls = ['.mode-chip', '.model-pill-chip', '.composer-attach'].map(selector => { const s=style(selector); return {height:s.height, background:s.backgroundColor, border:s.borderTopColor}; });
            const chip = document.querySelector('.mode-chip');
            const modes = ['current','blue','indigo','teal','ember'].map(accent => {
              document.documentElement.dataset.accent = accent;
              return ['plan','build','edit','auto','yolo'].map(mode => {
                chip.className = 'ak-chip ak-chip--compact mode-chip ak-chip--' + mode;
                return getComputedStyle(chip).backgroundColor;
              });
            });
            chip.className = 'ak-chip ak-chip--compact mode-chip ak-chip--build';
            delete document.documentElement.dataset.accent;
            return {modes, controls, controlBg:style('html').getPropertyValue('--bg-control').trim(), running:style('.substatus-running').borderRadius, queued:style('.substatus-queued').borderRadius, runningWidth:document.querySelector('.substatus-running').getBoundingClientRect().width, queuedWidth:document.querySelector('.substatus-queued').getBoundingClientRect().width, text:style('.ak-chip--selected').color, text1:style('html').getPropertyValue('--text-1').trim()};
          };
          const dark=read(); document.documentElement.dataset.theme='light'; const light=read(); document.querySelector('#result').textContent=JSON.stringify({dark,light});
        </script></body></html>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--no-first-run", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as Record<string, {modes:string[][]; controls:Array<{height:string; background:string; border:string}>; running:string; queued:string; runningWidth:number; queuedWidth:number; text:string}>;
      for (const state of Object.values(result)) {
        expect(state.controls.map(control => control.height)).toEqual(["28px", "28px", "28px"]);
        expect(new Set(state.controls.slice(1).map(control => control.background)).size).toBe(1);
        expect(new Set(state.controls.slice(1).map(control => control.border)).size).toBe(1);
        for (const [plan, build, edit, auto, yolo] of state.modes) {
          expect(new Set([plan, build, auto, yolo]).size).toBe(4);
          expect(edit).toBe(build);
        }
        expect(new Set(state.modes.map(colors => colors[1])).size).toBe(state.modes.length);
        expect(state.running).not.toBe(state.queued);
        expect(state.queuedWidth).toBe(2);
        expect(state.runningWidth).toBeGreaterThanOrEqual(6);
      }
      expect(result.dark!.text).toBe("rgb(236, 233, 227)");
      expect(result.light!.text).toBe("rgb(28, 26, 23)");
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());
});

describe("cost popover layout", () => {
  it.skipIf(!existsSync(chrome))("renders every cost row without clipping at 280px", () => {
    const step = { turnId: "turn", step: 1, createdAt: 1, finishReason: "stop", transportRetries: 0 };
    const steps = [
      { ...step, costUsd: 0.2, inputTokens: 100_000, cachedInputTokens: 99_000, outputTokens: 400 },
      { ...step, step: 2, costUsd: 0.0021, inputTokens: 6_700, cachedInputTokens: 6_400, outputTokens: 120 },
      { ...step, step: 3, priceBasisId: "subscription" },
    ];
    const ledger = formatUsageCostLedger({ input: 142_800, output: 536, total: 143_336, stepsReported: 3, stepsWithCache: 1, costUsd: 0.2, unpricedSteps: 1, subscriptionSteps: 1, subagentCount: 1, subagentCostUsd: 0.1, subagentIncludedInReportedCost: true, cacheSavingsUsd: 0.04, unknownSavingsSteps: 1, priceBasisIds: ["deepseek-v4-pro-deepseek-peak-2026-10-27"] }, null);
    // Expanded: the step rows are part of the same anti-clipping contract.
    const markup = renderToStaticMarkup(createElement(UsageCostBlock, { ledger, turnSummary: formatTurnStepSummary(steps), turnSteps: steps, expanded: true, onToggle: () => {} }));
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-cost-layout-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<style>${css}</style><div class="ctx-popover" style="position:static;animation:none">${markup}</div><pre id="result"></pre><script>
        const rows = [...document.querySelectorAll('.ctx-popover-total, .ctx-popover-total-qualifier, .ctx-popover-total-sub, .ctx-popover-steps-toggle, .ctx-popover-footnote, .ctx-popover-step:not(.ctx-popover-step-head)')];
        const box = row => { const style = getComputedStyle(row); const line = parseFloat(style.lineHeight); const font = parseFloat(style.fontSize); const old = row.scrollLeft; row.scrollLeft = row.scrollWidth; return { height: row.getBoundingClientRect().height, line: Number.isFinite(line) ? line : font * 1.2, width: row.clientWidth, content: row.scrollWidth, canScroll: row.scrollLeft > old, title: row.title, text: row.textContent, whiteSpace: style.whiteSpace, overflowX: style.overflowX, overflowY: style.overflowY }; };
        const metrics = rows.map(box);
        // A money group must never split across lines: one client rect per span.
        const costs = [...document.querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head) > span:last-child')].map(span => ({ text: span.textContent, lines: span.getClientRects().length, right: span.getBoundingClientRect().right, popRight: document.querySelector('.ctx-popover').getBoundingClientRect().right }));
        document.querySelector('#result').textContent = JSON.stringify({ popWidth: document.querySelector('.ctx-popover').getBoundingClientRect().width, metrics, costs });
      </script>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-features=OverlayScrollbar", "--disable-background-networking", "--no-first-run", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as {
        popWidth: number;
        metrics: Array<{ height: number; line: number; width: number; content: number; canScroll: boolean; title: string; text: string; whiteSpace: string; overflowX: string; overflowY: string }>;
        costs: Array<{ text: string; lines: number; right: number; popRight: number }>;
      };
      expect(result.popWidth).toBe(280);
      // total, qualifier, subagent share, turn line, footnote, three step rows.
      expect(result.metrics).toHaveLength(8);
      for (const row of result.metrics) {
        // Wrapping, never a scroll/clip container: everything fits inside the row.
        expect(row.whiteSpace).not.toBe("nowrap");
        expect(row.overflowX).not.toBe("hidden");
        expect(row.overflowX).not.toBe("auto");
        expect(row.overflowY).not.toBe("hidden");
        expect(row.canScroll).toBe(false);
        expect(row.content).toBeLessThanOrEqual(row.width);
        expect(row.width).toBeLessThan(280);
      }
      // DOM order: total, qualifier, subagent share, turn line, step rows…, footnote.
      const total = result.metrics[0]!;
      const qualifier = result.metrics[1]!;
      const sub = result.metrics[2]!;
      const turn = result.metrics[3]!;
      const footnote = result.metrics[7]!;
      expect(total.text).toBe("Spent in this session: ≥ $0.3000");
      expect(total.text).not.toContain("incl. subagents");
      expect(total.title).toContain("incl. subagents");
      expect(qualifier.text).toBe("some steps price unknown · plus subscription");
      expect(sub.text).toContain("incl. subagents ≈ $0.1000");
      expect(sub.text).toContain("may already be included");
      expect(turn.text).toContain("This turn: 3 steps");
      expect(footnote.text).toContain("peak-rate estimates");
      expect(footnote.height).toBeGreaterThan(footnote.line);
      // A5: "cost ≈ $0.0021" is one unbreakable group inside a 280px popover.
      expect(result.costs).toHaveLength(3);
      for (const cost of result.costs) {
        expect(cost.lines).toBe(1);
        expect(cost.right).toBeLessThanOrEqual(cost.popRight);
      }
      expect(result.costs[1]!.text).toBe("≈ $0.0021");
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());

  it.skipIf(!existsSync(chrome))("keeps a long expanded turn on screen and scrolls its body in a short window", () => {
    const steps = Array.from({ length: 30 }, (_, index) => ({
      turnId: "turn",
      step: index + 1,
      createdAt: index + 1,
      finishReason: "stop",
      transportRetries: 0,
      costUsd: 0.0021,
      inputTokens: 6_700,
      cachedInputTokens: 6_400,
      outputTokens: 120,
    }));
    const ledger = formatUsageCostLedger({
      input: 201_000, output: 3_600, total: 204_600, stepsReported: 30, stepsWithCache: 30,
      costUsd: 0.063, unpricedSteps: 0, subscriptionSteps: 0, subagentCount: 0, subagentCostUsd: 0,
      subagentIncludedInReportedCost: false, cacheSavingsUsd: 0, unknownSavingsSteps: 0,
      priceBasisIds: ["deepseek-v4-pro-deepseek-peak-2026-10-27"],
    }, null);
    const markup = renderToStaticMarkup(createElement(UsageCostBlock, {
      ledger, turnSummary: formatTurnStepSummary(steps), turnSteps: steps, expanded: true, onToggle: () => {},
    }));
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-cost-viewport-"));
    const args = (file: string) => ["--headless", "--no-sandbox", "--disable-gpu", "--disable-features=OverlayScrollbar", "--disable-background-networking", "--no-first-run", "--window-size=1000,480", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`];
    const dump = (file: string) => {
      const run = runChrome(chrome, args(file), { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      return JSON.parse(match![1]!);
    };
    try {
      // Pass 1: the short viewport this window size actually gives us; the
      // anchor is then computed for the REAL geometry, exactly like the
      // component does on open.
      const probe = resolve(directory, "probe.html");
      writeFileSync(probe, `<pre id="result"></pre><script>document.querySelector('#result').textContent = JSON.stringify({ width: window.innerWidth, height: window.innerHeight });</script>`);
      const viewport = dump(probe) as { width: number; height: number };
      // A composer footer trigger near the bottom of the window is the real
      // placement of the ctx meter; the room above it is what must bound the
      // popover.
      const triggerRect = { right: viewport.width - 20, top: viewport.height - 40 };
      const anchor = ctxPopoverAnchorFromRect(triggerRect, viewport.width, viewport.height);
      const file = resolve(directory, "short-window.html");
      writeFileSync(file, `<style>${css}
        html, body { margin: 0; height: 100%; }
        #trigger { position: fixed; left: ${triggerRect.right - 200}px; top: ${triggerRect.top}px; width: 200px; height: 28px; }
      </style>
      <div id="trigger" aria-hidden="true"></div>
      <div class="ctx-popover" role="dialog" aria-label="Context window breakdown" style="position:fixed;left:${anchor.left}px;bottom:${anchor.bottom}px;max-height:${anchor.maxHeight}px;animation:none">
        <div class="ctx-popover-header"><span class="ctx-popover-title">Context window</span><span class="ctx-popover-headline">204.6K/1M (20%)</span></div>
        <div class="ctx-popover-body">
          <div class="ctx-popover-bar"><div class="ctx-popover-bar-fill" style="width:20%"></div></div>
          <div class="ctx-popover-divider"></div>
          ${markup}
        </div>
      </div>
      <pre id="result"></pre><script>
        const trigger = document.querySelector('#trigger').getBoundingClientRect();
        const pop = document.querySelector('.ctx-popover');
        const popBox = pop.getBoundingClientRect();
        const header = pop.querySelector('.ctx-popover-header');
        const body = pop.querySelector('.ctx-popover-body');
        const style = getComputedStyle(body);
        const rows = [...pop.querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head)')];
        const popTop = popBox.top;
        const headerVisibleAtTop = header.getBoundingClientRect().top >= popBox.top - 1;
        // The usage bar and its divider are text-less flex children with a
        // fixed height: they must keep that height instead of being squeezed
        // to 0px while the long turn overflows the body. Their natural height
        // is measured from the same markup in an unconstrained column, so the
        // assertion does not hard-code 4px / 1px.
        const bar = pop.querySelector('.ctx-popover-bar');
        const divider = pop.querySelector('.ctx-popover-divider');
        const natural = document.createElement('div');
        natural.className = 'ctx-popover-body';
        natural.style.cssText = 'position:fixed;top:0;left:0;width:280px;height:auto;overflow:visible;z-index:-1';
        natural.innerHTML = '<div class="ctx-popover-bar"></div><div class="ctx-popover-divider"></div>';
        document.body.appendChild(natural);
        const naturalBarHeight = natural.querySelector('.ctx-popover-bar').getBoundingClientRect().height;
        const naturalDividerHeight = natural.querySelector('.ctx-popover-divider').getBoundingClientRect().height;
        natural.remove();
        const barBox = bar.getBoundingClientRect();
        const bodyBoxAtRest = body.getBoundingClientRect();
        const barFillHeight = bar.querySelector('.ctx-popover-bar-fill').getBoundingClientRect().height;
        const dividerHeight = divider.getBoundingClientRect().height;
        body.scrollTop = body.scrollHeight;
        const bodyBox = body.getBoundingClientRect();
        const lastRow = rows[rows.length - 1].getBoundingClientRect();
        document.querySelector('#result').textContent = JSON.stringify({
          viewport: { width: window.innerWidth, height: window.innerHeight },
          triggerTop: trigger.top,
          popTop, popBottom: popBox.bottom, popHeight: popBox.height, popWidth: popBox.width,
          maxHeight: parseFloat(getComputedStyle(pop).maxHeight),
          overflowY: style.overflowY,
          scrollHeight: body.scrollHeight, clientHeight: body.clientHeight,
          scrollTopAfterScroll: body.scrollTop,
          headerVisibleAtTop,
          headerVisibleAfterScroll: header.getBoundingClientRect().top >= popBox.top - 1,
          lastRowReachable: lastRow.bottom <= bodyBox.bottom + 1 && lastRow.top >= bodyBox.top - 1,
          rowCount: rows.length,
          barHeight: barBox.height, barTop: barBox.top, barBottom: barBox.bottom,
          barFillHeight, dividerHeight, naturalBarHeight, naturalDividerHeight,
          bodyTopAtRest: bodyBoxAtRest.top, bodyBottomAtRest: bodyBoxAtRest.bottom,
        });
      </script>`);
      const result = dump(file) as {
        viewport: { width: number; height: number };
        triggerTop: number; popTop: number; popBottom: number; popHeight: number; popWidth: number;
        maxHeight: number; overflowY: string; scrollHeight: number; clientHeight: number;
        scrollTopAfterScroll: number; headerVisibleAtTop: boolean; headerVisibleAfterScroll: boolean;
        lastRowReachable: boolean; rowCount: number;
        barHeight: number; barTop: number; barBottom: number; barFillHeight: number;
        dividerHeight: number; naturalBarHeight: number; naturalDividerHeight: number;
        bodyTopAtRest: number; bodyBottomAtRest: number;
      };
      // A short window: the 480px-class minimum, not the 600px default.
      expect(result.viewport.height).toBeLessThanOrEqual(480);
      expect(result.rowCount).toBe(30);
      expect(result.popWidth).toBe(280);
      // The whole box stays inside the window, above the trigger that anchors
      // it — no part of the popover (header, spend total, qualifiers) is
      // pushed off the top edge.
      expect(result.popTop).toBeGreaterThanOrEqual(0);
      expect(result.popBottom).toBeLessThanOrEqual(result.triggerTop);
      expect(result.popHeight).toBeLessThanOrEqual(result.maxHeight + 1);
      expect(result.maxHeight).toBeGreaterThan(0);
      // The usage bar and its divider keep their natural height (4px / 1px):
      // a long expanded turn must not squeeze them out of existence.
      expect(result.naturalBarHeight).toBeCloseTo(4, 1);
      expect(result.barHeight).toBeCloseTo(result.naturalBarHeight, 1);
      expect(result.barFillHeight).toBeCloseTo(result.barHeight, 1);
      expect(result.naturalDividerHeight).toBeCloseTo(1, 1);
      expect(result.dividerHeight).toBeCloseTo(result.naturalDividerHeight, 1);
      // …and the bar is visible at the top of the scroll, inside the body.
      expect(result.barTop).toBeGreaterThanOrEqual(result.bodyTopAtRest - 1);
      expect(result.barBottom).toBeLessThanOrEqual(result.bodyBottomAtRest + 1);
      // Overflow goes into a vertical scroll inside the body; the header
      // stays pinned and every expanded step is reachable.
      expect(result.overflowY).toBe("auto");
      expect(result.scrollHeight).toBeGreaterThan(result.clientHeight);
      expect(result.headerVisibleAtTop).toBe(true);
      expect(result.headerVisibleAfterScroll).toBe(true);
      expect(result.scrollTopAfterScroll).toBeGreaterThan(0);
      expect(result.lastRowReachable).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout(2));

  it.skipIf(!existsSync(chrome))("tints the usage bar warning / danger near the limit", () => {
    // The fill is neutral by default; at ≥80% / ≥95% the popover carries
    // the same warning/danger class as its trigger and the fill must resolve
    // `currentColor` to that tint. The rule lives in app.css, so a comment
    // above it that the parser does not treat as a comment silently drops it
    // and the bar stays blue all the way to the limit.
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-bar-tint-"));
    try {
      const popover = (tint: string, percent: number): string =>
        `<div class="ctx-popover${tint}" style="position:static;animation:none">` +
        `<div class="ctx-popover-bar"><div class="ctx-popover-bar-fill" style="width:${percent}%"></div></div></div>`;
      const file = resolve(directory, "meter-tint.html");
      writeFileSync(file, `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>${css}</style></head><body>
        ${popover("", 20)}
        ${popover(" composer-ctx-meter-warning", 85)}
        ${popover(" composer-ctx-meter-danger", 97)}
        <div id="accent" style="background: var(--text-2)"></div>
        <pre id="result"></pre><script>
          const read = pop => ({ color: getComputedStyle(pop).color, fill: getComputedStyle(pop.querySelector('.ctx-popover-bar-fill')).backgroundColor });
          document.querySelector('#result').textContent = JSON.stringify({
            cases: [...document.querySelectorAll('.ctx-popover')].map(read),
            accent: getComputedStyle(document.querySelector('#accent')).backgroundColor,
          });
        </script></body></html>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--no-first-run", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as { cases: Array<{ color: string; fill: string }>; accent: string };
      const [normal, warning, danger] = result.cases;
      // The tokens resolve in a themed document: the accent is a real colour.
      expect(result.accent).toMatch(/^rgb\(/);
      // Below the limit the fill is neutral, not the inherited text colour.
      expect(normal!.fill).toBe(result.accent);
      expect(normal!.color).not.toBe(result.accent);
      // At the limit it is the popover's own colour (currentColor), not the accent.
      expect(warning!.fill).toBe(warning!.color);
      expect(danger!.fill).toBe(danger!.color);
      expect(warning!.fill).not.toBe(result.accent);
      expect(danger!.fill).not.toBe(result.accent);
      // …and the two tints stay distinct from each other.
      expect(warning!.fill).not.toBe(danger!.fill);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());
});

describe("composer chip row geometry", () => {
  /**
   * The owner-reported chip-row bug: the Orchestrate text chip wrapped to two
   * lines and its ink painted past the footer's fixed 28px height, reading as
   * overlapping buttons. The contract: every chip stays one 28px line, the
   * row never overflows (session footer clips; the start screen's open footer
   * must not spill into the send column), and narrow width truncates labels
   * with an ellipsis instead of wrapping or overlapping.
   */
  it.skipIf(!existsSync(chrome))("keeps the codex chip row one fixed-height line, no wrap and no overlap, at narrow and wide widths", () => {
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    // One codex session row (overflow-hidden footer) and one start-screen
    // codex draft row (overflow-visible footer), each at wide and narrow
    // width — the four surfaces of one contract, verified in a single run.
    // Plus one CORE session row: it pins the mode chip's own truncation
    // contract (the `min-width: 3ch` label floor) at the narrow target.
    const row = (id: string, width: number, start: boolean): string =>
      `<div class="composer${start ? " start-composer" : ""}" style="width:${width}px">` +
      `<div class="composer-footer"><div class="composer-footer-left" id="${id}">` +
      `<button class="ak-toolbar-button ak-toolbar-button--icon orchestrate-toggle" aria-pressed="true" aria-label="Orchestrate"><svg width="16" height="16"></svg></button>` +
      `<div class="model-pill"><button class="ak-toolbar-button ak-toolbar-button--selector model-pill-chip"><span class="model-pill-label">Full access</span><svg class="model-pill-chevron" width="12" height="12"></svg></button></div>` +
      `<button class="ak-toolbar-button ak-toolbar-button--icon composer-attach"><svg width="16" height="16"></svg></button>` +
      `<div class="model-pill"><button class="ak-toolbar-button ak-toolbar-button--selector model-pill-chip"><span class="model-pill-label">GPT-6.1-Sol · medium</span><svg class="model-pill-chevron" width="12" height="12"></svg></button></div>` +
      `</div><div class="composer-footer-right"><button class="ak-toolbar-button ak-toolbar-button--send composer-send">Send</button></div></div></div>`;
    const coreRow = (id: string, width: number): string =>
      `<div class="composer" style="width:${width}px">` +
      `<div class="composer-footer"><div class="composer-footer-left" id="${id}">` +
      `<button class="ak-chip ak-chip--build ak-chip--compact mode-chip"><span class="mode-chip-label">build</span><svg class="mode-chip-chevron" width="12" height="12"></svg></button>` +
      `<button class="ak-toolbar-button ak-toolbar-button--icon composer-attach"><svg width="16" height="16"></svg></button>` +
      `<div class="model-pill"><button class="ak-toolbar-button ak-toolbar-button--selector model-pill-chip"><span class="model-pill-label">Claude Sonnet 4.5 · Thinking high</span><svg class="model-pill-chevron" width="12" height="12"></svg></button></div>` +
      `</div><div class="composer-footer-right"><button class="ak-toolbar-button ak-toolbar-button--send composer-send">Send</button></div></div></div>`;
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-chip-row-layout-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>${css}</style></head><body>
        ${row("session-wide", 700, false)}
        ${row("session-narrow", 300, false)}
        ${row("start-wide", 700, true)}
        ${row("start-narrow", 300, true)}
        ${coreRow("core-narrow", 240)}
        <pre id="result"></pre><script>
          const read = id => {
            const left = document.getElementById(id);
            const chips = [...left.children].filter(el => el.getBoundingClientRect().height > 0);
            const boxes = chips.map(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height, scrollH: el.scrollHeight, clientH: el.clientHeight }; });
            // Pairwise overlap probe, in row order (flex layout never reorders).
            const overlaps = [];
            for (let i = 1; i < boxes.length; i++) if (boxes[i].left < boxes[i - 1].right - 0.6) overlaps.push(i);
            const label = left.querySelector('.model-pill:last-child .model-pill-label');
            const modeLabel = left.querySelector('.mode-chip-label');
            return {
              heights: boxes.map(box => box.height),
              wrapped: boxes.filter(box => box.scrollH > box.clientH + 0.6).length,
              overlaps,
              rowSpill: left.scrollWidth - left.clientWidth,
              // The row's INK, not the container's edge: composer-footer-left
              // fills a minmax(0,1fr) track, so its own right edge cannot move
              // past the send column even while a child paints under it.
              inkRight: Math.max(...[...left.children].map(c => c.getBoundingClientRect().right)),
              sendLeft: left.parentElement.querySelector('.composer-footer-right').getBoundingClientRect().left,
              labelTruncated: label.scrollWidth - label.clientWidth > 0.6,
              toggleWidth: left.querySelector('.orchestrate-toggle') ? left.querySelector('.orchestrate-toggle').getBoundingClientRect().width : null,
              modeLabel: modeLabel ? {
                width: modeLabel.getBoundingClientRect().width,
                floor: parseFloat(getComputedStyle(modeLabel).minWidth),
                truncated: modeLabel.scrollWidth - modeLabel.clientWidth > 0.6,
              } : null,
            };
          };
          const ids = ['session-wide', 'session-narrow', 'start-wide', 'start-narrow', 'core-narrow'];
          document.querySelector('#result').textContent = JSON.stringify(Object.fromEntries(ids.map(id => [id, read(id)])));
        </script></body></html>`);
      const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--no-first-run", `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
      expect(run.status, run.stderr).toBe(0);
      const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
      expect(match).not.toBeNull();
      const result = JSON.parse(match![1]!) as Record<string, { heights: number[]; wrapped: number; overlaps: number[]; rowSpill: number; inkRight: number; sendLeft: number; labelTruncated: boolean; toggleWidth: number | null; modeLabel: { width: number; floor: number; truncated: boolean } | null }>;
      for (const [id, row] of Object.entries(result)) {
        // One fixed-height line: every control is the 28px footer surface and
        // nothing grew a second line of ink.
        expect(row.heights, id).toEqual(new Array(row.heights.length).fill(28));
        expect(row.wrapped, id).toBe(0);
        expect(row.overlaps, id).toEqual([]);
        if (row.toggleWidth !== null) expect(row.toggleWidth, id).toBe(28);
      }
      // Narrow must truncate, not clip: the model label actually ellipsizes.
      expect(result["session-narrow"]!.labelTruncated).toBe(true);
      // The session footer contains its row (the chips FIT in the clipped box,
      // ellipsis did the yielding — not the clip edge).
      expect(result["session-narrow"]!.rowSpill).toBeLessThanOrEqual(0.6);
      expect(result["core-narrow"]!.rowSpill).toBeLessThanOrEqual(0.6);
      // The mode chip truncates with the same readable floor as the model
      // pill: at the narrow target the label keeps its `min-width: 3ch` stub
      // (never collapses to a bare chevron) while actually ellipsizing.
      // Regression pin — without the floor this label measured 3.2px here.
      const coreMode = result["core-narrow"]!.modeLabel!;
      expect(coreMode.floor).toBeGreaterThan(0);
      expect(coreMode.width).toBeGreaterThanOrEqual(coreMode.floor - 0.6);
      expect(coreMode.truncated).toBe(true);
      // The start screen's overflow-visible footer must not spill into the
      // send column at either width. The probe is the INK (max child right
      // edge), not the container's own right edge: the container fills its
      // minmax(0,1fr) track, so its edge cannot fail even when a
      // non-shrinking chip paints under the send button — the old assert was
      // structurally green (red-proofed: such a chip passes the old probe at
      // 67.5px past the send column while this one fails).
      for (const id of ["start-wide", "start-narrow"]) {
        expect(result[id]!.inkRight, id).toBeLessThanOrEqual(result[id]!.sendLeft + 0.6);
      }
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());
});

describe("ctx popover levels layout", () => {
  // The three levels of the real view, measured in Chrome: the hover hint is a
  // 216px non-interactive tooltip, the click dialog is the 280px box with the
  // context collapsed, and "Session usage" widens it into two 440px columns.
  // No row may clip horizontally at any level.
  const breakdown = { messagesTokens: 113_000, systemToolsTokens: 21_600, mcpToolsTokens: 16_700, skillsTokens: 7_900, systemPromptTokens: 12_200, metaTokens: 1_000, totalEstimatedTokens: 172_400 };
  const step = { turnId: "turn", createdAt: 1, finishReason: "stop", transportRetries: 0 };
  const steps = [
    { ...step, step: 1, costUsd: 0.0312, inputTokens: 31_200, cachedInputTokens: 22_100, outputTokens: 4_100 },
    { ...step, step: 2, costUsd: 0.0081, inputTokens: 12_900, cachedInputTokens: 9_100, outputTokens: 900 },
    { ...step, step: 3, costUsd: 0.047, inputTokens: 44_000, cachedInputTokens: 31_200, outputTokens: 6_300 },
  ];
  const base: Omit<CtxPopoverProps, "level"> = {
    anchor: null,
    tint: "",
    percent: 9,
    contextUsage: { estimatedTokens: 172_400, budgetTokens: 1_900_000, source: "provider" },
    contextBreakdown: breakdown,
    sessionTokens: { input: 1_240_000, output: 86_200, total: 1_326_200, latestCacheRead: 31_200, latestCacheInput: 44_000 },
    usageAudit: { lastStep: null, totals: { input: 1_240_000, output: 86_200, total: 1_326_200, stepsReported: 42, stepsWithCache: 38, costUsd: 1.482, cacheSavingsUsd: 0.42, priceBasisIds: ["gpt-6.1-terra"], generationTokensPerSecond: 84.2 }, totalSteps: 42, list: steps },
    latestTurnId: "turn",
    quota: null,
    now: 1_700_000_000_000,
    goConnection: undefined,
    supportsContextBreakdown: true,
    timedOut: false,
    contextWindowAssumed: false,
    assumedHint: "",
    canSetContextWindow: false,
    onSetContextWindow: () => {},
    codexAccountLine: null,
    customPricingHint: false,
    ctxExpanded: false,
    onToggleContext: () => {},
    onToggleDetails: () => {},
    stepsExpanded: false,
    onToggleSteps: () => {},
  };
  const view = (overrides: Partial<CtxPopoverProps> & Pick<CtxPopoverProps, "level">) => renderToStaticMarkup(createElement(CtxPopover, { ...base, ...overrides }));

  // In-page probe: everything the assertions below need, as plain JSON.
  const probe = `const measure = (pop) => {
    const style = (el, pseudo) => getComputedStyle(el, pseudo);
    const cols = pop.querySelector('.ctx-popover-cols');
    const colEls = cols ? [...cols.children].filter((el) => el.classList.contains('ctx-popover-col')) : [];
    const rows = [...pop.querySelectorAll('.ctx-popover-total, .ctx-popover-total-qualifier, .ctx-popover-total-sub, .ctx-popover-session, .ctx-popover-stat, .ctx-popover-step, .ctx-popover-kv, .ctx-popover-row, .ctx-popover-headline, .ctx-popover-steps-toggle, .ctx-popover-steps-summary, .ctx-popover-usage-toggle, .ctx-popover-label')];
    const text = (selector) => { const el = pop.querySelector(selector); return el ? el.textContent : null; };
    const toggle = pop.querySelector('.ctx-popover-header-toggle');
    return {
      width: pop.getBoundingClientRect().width,
      pointerEvents: style(pop).pointerEvents,
      role: pop.getAttribute('role'),
      headline: text('.ctx-popover-headline'),
      colsDisplay: cols ? style(cols).display : null,
      dividerWidth: cols ? style(cols, '::before').width : null,
      cols: colEls.map((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, display: style(el).display }; }),
      rows: pop.querySelectorAll('.ctx-popover-rows > .ctx-popover-row').length,
      rowTokens: [...pop.querySelectorAll('.ctx-popover-rows > .ctx-popover-row')].map((r) => r.getAttribute('data-tokens')),
      freeRow: text('.ctx-popover-row-free'),
      segments: pop.querySelectorAll('.ctx-popover-bar-segment').length,
      toggle: toggle ? { expanded: toggle.getAttribute('aria-expanded'), text: toggle.textContent } : null,
      usageToggle: text('.ctx-popover-usage-toggle'),
      usageToggleExpanded: (() => { const el = pop.querySelector('.ctx-popover-usage-toggle'); return el ? el.getAttribute('aria-expanded') : null; })(),
      footer: pop.querySelectorAll('.ctx-popover-footer').length,
      usageToggleInCol: colEls[1] ? colEls[1].querySelectorAll('.ctx-popover-usage-toggle').length : 0,
      usageFooter: pop.querySelector("[data-ctx-usage='footer']") !== null,
      usageHeader: pop.querySelector("[data-ctx-usage='header']") !== null,
      staggerRows: [...pop.querySelectorAll('.ctx-popover-col-usage [data-row]')].map((el) => el.style.getPropertyValue('--i')),
      stats: pop.querySelectorAll('.ctx-popover-stat').length,
      steps: pop.querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head)').length,
      rightColSteps: colEls[1] ? colEls[1].querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head)').length : 0,
      stepLines: [...pop.querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head)')].map((el) => el.getBoundingClientRect().height),
      stepsToggle: pop.querySelectorAll('.ctx-popover-steps-toggle').length,
      stepsSummary: text('.ctx-popover-steps-summary'),
      sessionLines: [...pop.querySelectorAll('.ctx-popover-session')].map((el) => el.textContent),
      overflow: rows.filter((r) => r.scrollWidth > r.clientWidth + 1).map((r) => r.className + ':' + r.scrollWidth + '>' + r.clientWidth),
    };
  };`;

  /** Dumps the fixture page through headless Chrome and returns its JSON probe. */
  const measurePage = (file: string, directory: string, size = "1200,900"): unknown => {
    const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-features=OverlayScrollbar", "--disable-background-networking", "--no-first-run", `--window-size=${size}`, `--user-data-dir=${directory}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
    expect(run.status, run.stderr).toBe(0);
    const match = run.stdout.match(/<pre id="result">([^<]+)<\/pre>/);
    expect(match).not.toBeNull();
    return JSON.parse(match![1]!);
  };

  it.skipIf(!existsSync(chrome))("hint is 216px and inert, the dialog 280px with the context collapsed, Session usage two 440px columns", () => {
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-levels-"));
    try {
      const file = resolve(directory, "fixture.html");
      // Static flow so every level can be measured in one page; the real
      // fixed-position anchor is exercised by the narrow-window case below.
      writeFileSync(file, `<style>${css}.ctx-popover{position:static !important;animation:none !important}</style>
        <div id="hint">${view({ level: 1 })}</div>
        <div id="hint-assumed">${view({ level: 1, contextWindowAssumed: true, assumedHint: "Using 1M tokens for this model" })}</div>
        <div id="dialog">${view({ level: 2 })}</div>
        <div id="dialog-open">${view({ level: 2, ctxExpanded: true })}</div>
        <div id="details">${view({ level: 3 })}</div>
        <div id="details-open">${view({ level: 3, ctxExpanded: true })}</div>
        <pre id="result"></pre><script>${probe}
          const result = {};
          for (const id of ['hint', 'hint-assumed', 'dialog', 'dialog-open', 'details', 'details-open']) result[id] = measure(document.querySelector('#' + id + ' .ctx-popover'));
          document.querySelector('#result').textContent = JSON.stringify(result);
        </script>`);
      const result = measurePage(file, directory) as Record<string, {
        width: number; pointerEvents: string; role: string | null; headline: string | null; colsDisplay: string | null; dividerWidth: string | null;
        cols: Array<{ left: number; right: number; display: string }>; rows: number; rowTokens: Array<string | null>; freeRow: string | null;
        segments: number; toggle: { expanded: string | null; text: string | null } | null; usageToggle: string | null; usageToggleExpanded: string | null;
        footer: number; usageToggleInCol: number;
        usageFooter: boolean; usageHeader: boolean; staggerRows: string[];
        stats: number; steps: number; rightColSteps: number; stepLines: number[]; stepsToggle: number; stepsSummary: string | null;
        sessionLines: Array<string | null>; overflow: Array<string>;
      }>;

      // Level 1 — the hover hint: 216px, no pointer events, no dialog chrome.
      expect(result.hint!.width).toBe(216);
      expect(result.hint!.pointerEvents).toBe("none");
      expect(result.hint!.role).toBe("tooltip");
      expect(result.hint!.toggle).toBeNull();
      expect(result.hint!.sessionLines).toContain("172.4K / 1.9M tokens");
      expect(result.hint!.sessionLines).toContain("Cache hit rate 71%");
      expect(result.hint!.headline).toBe("9%");
      expect(result.hint!.overflow).toEqual([]);

      // Level 1, assumed window: the percent is marked "≈" and the hint says
      // in words that the budget is a guess — not just a dotted underline.
      expect(result["hint-assumed"]!.headline).toBe("≈9%");
      expect(result["hint-assumed"]!.sessionLines).toContain("≈ Budget assumed — set the window in the connection settings");
      expect(result["hint-assumed"]!.overflow).toEqual([]);

      // Level 2 — the dialog: 280px, one column, context collapsed behind the header.
      expect(result.dialog!.width).toBe(280);
      expect(result.dialog!.role).toBe("dialog");
      expect(result.dialog!.toggle).toEqual({ expanded: "false", text: "Context window172.4K/1.9M (9%)" });
      expect(result.dialog!.rows).toBe(0);
      expect(result.dialog!.colsDisplay).toBe("flex");
      // One column at level 2: the usage column only exists at level 3.
      expect(result.dialog!.cols.map((col) => col.display)).toEqual(["contents"]);
      // The collapsed "Session usage" row lives in the footer, at level 2 only.
      expect(result.dialog!.usageToggle).toBe("Session usage");
      expect(result.dialog!.usageToggleExpanded).toBe("false");
      expect(result.dialog!.footer).toBe(1);
      expect(result.dialog!.usageToggleInCol).toBe(0);
      expect(result.dialog!.stepsToggle).toBe(1);
      // The row the level machine flies into the column's header, and no
      // stagger lines before the column exists.
      expect(result.dialog!.usageFooter).toBe(true);
      expect(result.dialog!.usageHeader).toBe(false);
      expect(result.dialog!.staggerRows).toEqual([]);
      expect(result.dialog!.overflow).toEqual([]);

      // Level 2, context expanded by the header: six category rows with their
      // tokens (raw, for the automation facade), the composition bar, the free row.
      expect(result["dialog-open"]!.rows).toBe(6);
      expect(result["dialog-open"]!.rowTokens).toEqual(["113000", "21600", "16700", "7900", "12200", "1000"]);
      expect(result["dialog-open"]!.segments).toBe(6);
      expect(result["dialog-open"]!.freeRow).toContain("Free in window");
      expect(result["dialog-open"]!.freeRow).toContain("1.7M");
      expect(result["dialog-open"]!.overflow).toEqual([]);

      // Level 3 — "Session usage": 440px, two columns split by a 1px line, the
      // horizontal divider gone, the turn's steps in the right column. The
      // toggle is now that column's header and the footer is gone.
      expect(result.details!.width).toBe(440);
      expect(result.details!.colsDisplay).toBe("grid");
      expect(result.details!.dividerWidth).toBe("1px");
      const [left, right] = result.details!.cols;
      expect(left!.display).toBe("flex");
      expect(left!.right).toBeLessThan(right!.left);
      expect(result.details!.stats).toBe(4);
      expect(result.details!.steps).toBe(3);
      expect(result.details!.rightColSteps).toBe(3);
      expect(result.details!.stepsToggle).toBe(0);
      // Level 3 states the turn as its own key–value row; the sentence was
      // replaced by the table + kv form (the mockup's two narrow columns).
      expect(result.details!.stepsSummary).toBeNull();
      expect(result.details!.stepLines.every((height) => height < 20)).toBe(true);
      expect(result.details!.usageToggle).toBe("Session usage");
      expect(result.details!.usageToggleExpanded).toBe("true");
      expect(result.details!.usageToggleInCol).toBe(1);
      expect(result.details!.footer).toBe(0);
      // The landing spot of the flight, and one stagger index per line in the
      // order the "Перелёт" reveals them (4 stats, the cache meter, its detail
      // line, the turn label, then the turn's steps).
      expect(result.details!.usageFooter).toBe(false);
      expect(result.details!.usageHeader).toBe(true);
      expect(result.details!.staggerRows).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
      expect(result.details!.overflow).toEqual([]);

      // Level 3 with the context expanded: the categories join the left column.
      expect(result["details-open"]!.rows).toBe(6);
      expect(result["details-open"]!.colsDisplay).toBe("grid");
      expect(result["details-open"]!.overflow).toEqual([]);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());

  it.skipIf(!existsSync(chrome))("keeps the assumed-window line and its button apart at both dialog levels", () => {
    // The review's "Set context window sits flush against the text": the row
    // used to be one inline flow (text node + button, zero gap). It is a flex
    // row with tokens now — assert the gap and that the button stays inside.
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-assumed-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<style>${css}.ctx-popover{animation:none !important}.ctx-popover[data-wide]{max-width:440px !important}.ctx-popover{width:440px !important}</style><body style="margin:0">
        ${view({ level: 2, contextWindowAssumed: true, canSetContextWindow: true, assumedHint: "\u2248 Budget assumed — 200K tokens for this model" })}
        <pre id="result"></pre><script>
          const pop = document.querySelector('.ctx-popover');
          const row = pop.querySelector('.ctx-popover-assumed');
          const btn = row.querySelector('.ak-btn');
          const text = row.firstChild;
          const range = document.createRange(); range.selectNodeContents(text);
          const textRect = range.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          const body = pop.querySelector('.ctx-popover-body');
          document.querySelector('#result').textContent = JSON.stringify({
            gap: Math.round((btnRect.left - textRect.right) * 10) / 10,
            vgap: Math.round((btnRect.top - textRect.bottom) * 10) / 10,
            sameLine: Math.abs(btnRect.top + btnRect.height / 2 - (textRect.top + textRect.height / 2)) < 6,
            btnHeight: Math.round(btnRect.height),
            rowWrap: getComputedStyle(row).flexWrap,
            btnInside: btnRect.right <= pop.getBoundingClientRect().right,
            bodyClient: body.clientWidth, bodyScroll: body.scrollWidth,
          });
        </script>`);
      const result = measurePage(file, directory) as { gap: number; vgap: number; sameLine: boolean; btnHeight: number; rowWrap: string; btnInside: boolean; bodyClient: number; bodyScroll: number };
      expect(result.rowWrap).toBe("wrap");
      // The row wraps by design, so whether the button fits beside the text
      // depends on the platform's font metrics (it does with the macOS UI
      // font, and drops to its own line with the wider Linux fallback). Either
      // way it must not touch the text: a horizontal gap on one line, a
      // vertical one once wrapped.
      if (result.sameLine) expect(result.gap).toBeGreaterThanOrEqual(4);
      else expect(result.vgap).toBeGreaterThanOrEqual(2);
      expect(result.btnInside).toBe(true);
      expect(result.bodyScroll).toBeLessThanOrEqual(result.bodyClient);
      // The kit's smallest control (sm, 28px), not a 32px form control.
      expect(result.btnHeight).toBeLessThanOrEqual(28);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());

  it.skipIf(!existsSync(chrome))("keeps the level-3 body free of horizontal overflow with a real scrollbar, one line per step", () => {
    // The review's B2: the body reported scrollWidth 424 against clientWidth
    // 416 in the live window. Cause was the "Session usage" row's padding
    // bleed (width 100% + 16px, negative margins) inside the scrolling body —
    // it may only bleed in the footer, which lives in the padded box itself.
    // Scrollbars are NOT hidden here: the run uses classic (non-overlay)
    // scrollbars, the closest headless stand-in for the live window.
    const manySteps = Array.from({ length: 40 }, (_, index) => ({
      turnId: "turn", step: index + 1, createdAt: index + 1, finishReason: "stop", transportRetries: 0,
      costUsd: 0.0021, inputTokens: 6_700, cachedInputTokens: 6_400, outputTokens: 120,
    }));
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-scroll-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<style>${css}.ctx-popover{animation:none !important}</style><body style="margin:0">
        ${view({ level: 3, ctxExpanded: true, anchor: { left: 8, bottom: 8, maxHeight: 320 }, usageAudit: { lastStep: manySteps[manySteps.length - 1]!, totals: { input: 268_000, output: 4_800, total: 272_800, stepsReported: 40, stepsWithCache: 40, costUsd: 0.084 }, totalSteps: 40, list: manySteps } })}
        <pre id="result"></pre><script>
          const pop = document.querySelector('.ctx-popover');
          const body = pop.querySelector('.ctx-popover-body');
          const steps = [...pop.querySelectorAll('.ctx-popover-step:not(.ctx-popover-step-head)')];
          const screenshot = () => ({ clientWidth: body.clientWidth, scrollWidth: body.scrollWidth, clientHeight: body.clientHeight, scrollHeight: body.scrollHeight, gutter: body.offsetWidth - body.clientWidth });
          const before = screenshot();
          body.scrollTop = body.scrollHeight;
          const after = screenshot();
          document.querySelector('#result').textContent = JSON.stringify({
            before, after,
            popWidth: pop.getBoundingClientRect().width,
            stepWidths: steps.map((el) => Math.round(el.getBoundingClientRect().width)),
            colWidth: (() => { const col = pop.querySelector('.ctx-popover-col-usage'); const style = getComputedStyle(col); return Math.round(col.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)); })(),
            stepHeights: steps.slice(0, 5).map((el) => Math.round(el.getBoundingClientRect().height)),
            bodyRight: body.getBoundingClientRect().right,
            popRight: pop.getBoundingClientRect().right,
          });
        </script>`);
      const result = measurePage(file, directory) as {
        before: { clientWidth: number; scrollWidth: number; clientHeight: number; scrollHeight: number; gutter: number };
        after: { clientWidth: number; scrollWidth: number; clientHeight: number; scrollHeight: number; gutter: number };
        popWidth: number; stepWidths: number[]; colWidth: number; stepHeights: number[]; bodyRight: number; popRight: number;
      };
      expect(result.popWidth).toBe(440);
      // A vertical scrollbar is really there (the long turn overflows the 320px box).
      expect(result.before.scrollHeight).toBeGreaterThan(result.before.clientHeight);
      // No horizontal overflow, before or after the scroll, and the box never
      // grows a second scrollbar: the row fits the body's content width.
      for (const shot of [result.before, result.after]) {
        expect(shot.scrollWidth).toBeLessThanOrEqual(shot.clientWidth);
      }
      // The gutter is reserved, so content width does not change with scroll.
      expect(result.after.clientWidth).toBe(result.before.clientWidth);
      // Each step is as wide as the usage column it lives in — the two columns
      // inside the 440px box, not the body.
      expect(result.stepWidths).toEqual(new Array(result.stepWidths.length).fill(result.colWidth));
      // `# · in / out · cost` stays on one line.
      expect(result.stepHeights.every((height) => height < 20)).toBe(true);
      expect(result.bodyRight).toBeLessThanOrEqual(result.popRight);
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());

  it.skipIf(!existsSync(chrome))("stacks the Session usage columns when the popover is clamped narrower than 400px", () => {
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    // #128's mixed-pricing turn in the same stacked box: its value is an
    // amount alone now, so the stack keeps one line per fact.
    const mixedSteps = [
      { turnId: "turn", step: 1, createdAt: 1, finishReason: "stop", transportRetries: 0, costUsd: 0.0091, inputTokens: 31_200, cachedInputTokens: 22_100, outputTokens: 4_100 },
      { turnId: "turn", step: 2, createdAt: 2, finishReason: "stop", transportRetries: 0, costUsd: 0.0053, inputTokens: 12_900, cachedInputTokens: 9_100, outputTokens: 900 },
      { turnId: "turn", step: 3, createdAt: 3, finishReason: "stop", transportRetries: 0 },
    ];
    const mixedView = view({
      level: 3,
      customPricingHint: true,
      usageAudit: {
        lastStep: mixedSteps[2]!,
        totals: { input: 44_100, output: 5_000, total: 49_100, stepsReported: 3, stepsWithCache: 2, costUsd: 0.0144, unpricedSteps: 1 },
        totalSteps: 3,
        list: mixedSteps,
      },
    });
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-narrow-"));
    try {
      const file = resolve(directory, "fixture.html");
      // Real fixed anchor, and the clamp a narrow window applies (the CSS
      // `max-width: calc(100vw - 16px)`; headless Chrome refuses a window
      // narrower than ~500px, so the clamp is pinned here instead). What
      // matters below 400px is the container query: the columns stack.
      writeFileSync(file, `<style>${css}.ctx-popover{animation:none !important}.ctx-popover[data-wide]{max-width:360px !important}</style><body style="margin:0">
        ${view({ level: 3, anchor: { left: 8, bottom: 8, maxHeight: 700 } })}
        <div id="open">${view({ level: 3, ctxExpanded: true, anchor: { left: 8, bottom: 8, maxHeight: 700 } })}</div>
                <div id="mixed">${mixedView}</div>
        <pre id="result"></pre><script>${probe}
          const pop = document.querySelector('.ctx-popover');
          const measured = measure(pop);
          const widths = (root, selector) => [...root.querySelectorAll(selector)].map((el) => Math.round(el.getBoundingClientRect().width));
          const body = pop.querySelector('.ctx-popover-body');
          const open = document.querySelector('#open .ctx-popover');
          const openBody = open.querySelector('.ctx-popover-body');
          const mixedPop = document.querySelector('#mixed .ctx-popover');
          const mixedBody = mixedPop.querySelector('.ctx-popover-body');
          document.querySelector('#result').textContent = JSON.stringify({ ...measured, right: pop.getBoundingClientRect().right, pageScrollWidth: document.documentElement.scrollWidth,
            bodyClient: body.clientWidth, bodyScroll: body.scrollWidth,
            statWidths: widths(pop, '.ctx-popover-stat'), stepWidths: widths(pop, '.ctx-popover-step'), kvWidths: widths(pop, '.ctx-popover-kv'),
            openBodyClient: openBody.clientWidth, rowWidths: widths(open, '.ctx-popover-row'), openStatWidths: widths(open, '.ctx-popover-stat'),
            mixedBodyClient: mixedBody.clientWidth, mixedBodyScroll: mixedBody.scrollWidth, mixedKvWidths: widths(mixedPop, '.ctx-popover-kv') });
        </script>`);
      const result = measurePage(file, directory) as { width: number; right: number; colsDisplay: string | null; cols: Array<{ display: string }>; overflow: Array<string>; pageScrollWidth: number; bodyClient: number; bodyScroll: number; openBodyClient: number; rowWidths: number[]; statWidths: number[]; stepWidths: number[]; kvWidths: number[]; openStatWidths: number[];
        mixedBodyClient: number; mixedBodyScroll: number; mixedKvWidths: number[] };
      expect(result.width).toBe(360);
      expect(result.right).toBeLessThanOrEqual(368);
      expect(result.colsDisplay).toBe("flex");
      expect(result.cols.map((col) => col.display)).toEqual(["contents", "contents"]);
      expect(result.overflow).toEqual([]);
      expect(result.pageScrollWidth).toBeLessThanOrEqual(1200);
      // Stacked, every fact spans the body: the wide grid's `align-items:
      // start` used to survive into the flex column and leave each row at its
      // max-content width (a 182px category row inside a 324px body).
      expect(result.bodyScroll).toBeLessThanOrEqual(result.bodyClient);
      expect(result.stepWidths).toEqual(new Array(result.stepWidths.length).fill(result.bodyClient));
      expect(result.kvWidths).toEqual(new Array(result.kvWidths.length).fill(result.bodyClient));
      expect(result.rowWidths).toEqual(new Array(result.rowWidths.length).fill(result.openBodyClient));
      expect(result.openStatWidths).toEqual(new Array(result.openStatWidths.length).fill((result.openBodyClient - 12) / 2));
      // #128: the mixed-pricing rows keep the stacked invariant too.
      expect(result.mixedBodyScroll).toBeLessThanOrEqual(result.mixedBodyClient);
      expect(result.mixedKvWidths).toEqual(new Array(result.mixedKvWidths.length).fill(result.mixedBodyClient));
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());


  it.skipIf(!existsSync(chrome))("keeps the level-3 cost rows inside the left column with mixed pricing, in both themes", () => {
    // #128: with a mix of priced and unpriced steps the turn's value carried
    // its qualifiers, went nowrap and broke out of the ~194px column while the
    // label collapsed to one character per line. The rows are amounts only now.
    const mixedSteps = [
      { ...step, step: 1, costUsd: 0.0091, inputTokens: 31_200, cachedInputTokens: 22_100, outputTokens: 4_100 },
      { ...step, step: 2, costUsd: 0.0053, inputTokens: 12_900, cachedInputTokens: 9_100, outputTokens: 900 },
      { ...step, step: 3 },
      { ...step, step: 4 },
      { ...step, step: 5, outputTokens: 61, generationDurationMs: 1_000 },
    ];
    const mixedView = view({
      level: 3,
      customPricingHint: true,
      usageAudit: {
        lastStep: mixedSteps[4]!,
        totals: {
          input: 1_240_000, output: 86_200, total: 1_326_200, stepsReported: 5, stepsWithCache: 2,
          costUsd: 5.0766, unpricedSteps: 2, cacheSavingsUsd: 0.42, unknownSavingsSteps: 1,
          priceBasisIds: ["gpt-6.1-terra"], generationTokensPerSecond: 84.2,
        },
        totalSteps: 5,
        list: mixedSteps,
      },
    });
    // CSS insurance: a value far wider than the column must wrap INSIDE it and
    // leave the label whole on its own line (nothing may cross the divider).
    const longView = mixedView.replace("<b>≥ $0.0144</b>", "<b>≥ $123456789.012345678901234567890</b>");
    expect(longView).not.toBe(mixedView);
    const cssRoot = resolve(import.meta.dirname, "..");
    const css = ["tokens.css", "ui/ui.css", "app.css"].map((file) => readFileSync(resolve(cssRoot, file), "utf8")).join("\n");
    // In-page probe for the key–value rows: the label's text rectangles (one
    // per line box) against the width of its longest word, the value's ink
    // against the left column's edge, the stack's full-width rows, and the
    // pricing hint's font against the muted lines beside it.
    const pageScript = [
      "const rangeRects = (el) => { const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()]; };",
      "const wordFloor = (el) => {",
      "  const style = getComputedStyle(el);",
      "  const word = el.textContent.split(' ').reduce((long, part) => (part.length > long.length ? part : long), '');",
      "  const probe = document.createElement('span');",
      "  probe.style.cssText = 'position:absolute;left:-9999px;top:0;white-space:pre';",
      "  probe.style.fontSize = style.fontSize;",
      "  probe.style.fontFamily = style.fontFamily;",
      "  probe.style.fontWeight = style.fontWeight;",
      "  probe.style.fontStyle = style.fontStyle;",
      "  probe.style.letterSpacing = style.letterSpacing;",
      "  probe.style.fontVariantNumeric = style.fontVariantNumeric;",
      "  probe.textContent = word;",
      "  document.body.appendChild(probe);",
      "  const width = probe.getBoundingClientRect().width;",
      "  probe.remove();",
      "  return width;",
      "};",
      "const measure = (host) => {",
      "  const pop = host.querySelector('.ctx-popover');",
      "  const body = pop.querySelector('.ctx-popover-body');",
      "  const col = pop.querySelector('.ctx-popover-col').getBoundingClientRect();",
      "  const rows = [...pop.querySelectorAll('.ctx-popover-kv')].map((row) => {",
      "    const label = row.querySelector('span');",
      "    const value = row.querySelector('b');",
      "    const labelRects = rangeRects(label);",
      "    const valueRects = rangeRects(value);",
      "    return {",
      "      label: label.textContent, value: value.textContent,",
      "      labelLines: labelRects.length,",
      "      labelWidth: Math.max(...labelRects.map((rect) => rect.right)) - Math.min(...labelRects.map((rect) => rect.left)),",
      "      floor: wordFloor(label),",
      "      valueLines: valueRects.length,",
      "      valueRight: Math.max(...valueRects.map((rect) => rect.right)),",
      "      height: row.getBoundingClientRect().height,",
      "    };",
      "  });",
      "  const styleOf = (selector) => { const el = pop.querySelector(selector); const style = getComputedStyle(el); return { fontSize: style.fontSize, color: style.color }; };",
      "  return {",
      "    width: pop.getBoundingClientRect().width,",
      "    colLeft: col.left, colRight: col.right,",
      "    bodyClient: body.clientWidth, bodyScroll: body.scrollWidth, bodyRight: body.getBoundingClientRect().right,",
      "    rows,",
      "    turnRow: rows.find((row) => row.label.indexOf('This turn') === 0) || null,",
      "    kvWidths: [...pop.querySelectorAll('.ctx-popover-kv')].map((el) => Math.round(el.getBoundingClientRect().width)),",
      "    hint: styleOf('.ctx-popover-footnote'),",
      "    muted: styleOf('.ctx-popover-session:not(.ctx-popover-footnote)'),",
      "    qualifierCount: (pop.textContent.match(/some steps price unknown/g) || []).length,",
      "  };",
      "};",
      "document.documentElement.dataset.theme = 'dark';",
      "const read = () => { const out = {}; for (const id of ['mixed', 'long', 'stack']) out[id] = measure(document.getElementById(id)); return out; };",
      "const dark = read();",
      "document.documentElement.dataset.theme = 'light';",
      "const light = read();",
      "document.querySelector('#result').textContent = JSON.stringify({ dark, light });",
    ].join("\n");
    const directory = mkdtempSync(resolve(tmpdir(), "anycode-ctx-kv-"));
    try {
      const file = resolve(directory, "fixture.html");
      writeFileSync(file, `<style>${css}
        .ctx-popover { position: static !important; animation: none !important; }
        #stack .ctx-popover[data-wide] { max-width: 360px !important; }
      </style><body style="margin:0">
        <div id="mixed">${mixedView}</div>
        <div id="long">${longView}</div>
        <div id="stack">${mixedView}</div>
        <pre id="result"></pre><script>${pageScript}</script>`);
      type KvRow = {
        label: string; value: string; labelLines: number; labelWidth: number; floor: number;
        valueLines: number; valueRight: number; height: number;
      };
      type State = {
        width: number; colLeft: number; colRight: number; bodyClient: number; bodyScroll: number; bodyRight: number;
        rows: KvRow[]; turnRow: KvRow | null; kvWidths: number[];
        hint: { fontSize: string; color: string }; muted: { fontSize: string; color: string }; qualifierCount: number;
      };
      const result = measurePage(file, directory) as { dark: Record<string, State>; light: Record<string, State> };
      for (const theme of ["dark", "light"] as const) {
        const state = result[theme]!;
        const mixed = state.mixed!;
        expect(mixed.width, theme).toBe(440);
        const turn = mixed.turnRow!;
        // The amount alone, on one line, ending inside the left column.
        expect(turn.label, theme).toBe("This turn · 5 steps");
        expect(turn.value, theme).toBe("≥ $0.0144");
        expect(turn.labelLines, theme).toBe(1);
        expect(turn.labelWidth, theme).toBeGreaterThanOrEqual(turn.floor - 0.5);
        expect(turn.valueLines, theme).toBe(1);
        expect(turn.valueRight, theme).toBeLessThanOrEqual(mixed.colRight + 0.5);
        expect(turn.height, theme).toBeLessThanOrEqual(20);
        const session = mixed.rows.find((row) => row.label === "Spent in this session")!;
        expect(session.labelLines, theme).toBe(1);
        expect(session.labelWidth, theme).toBeGreaterThanOrEqual(session.floor - 0.5);
        expect(session.value, theme).toBe("≥ $5.0766");
        expect(session.valueRight, theme).toBeLessThanOrEqual(mixed.colRight + 0.5);
        // One phrase, once — session and turn share the muted line.
        expect(mixed.qualifierCount, theme).toBe(1);
        expect(mixed.bodyScroll, theme).toBeLessThanOrEqual(mixed.bodyClient);
        // The pricing hint reads exactly like the muted lines beside it.
        expect(mixed.hint.fontSize, theme).toBe(mixed.muted.fontSize);
        expect(mixed.hint.color, theme).toBe(mixed.muted.color);

        const long = state.long!;
        const longTurn = long.turnRow!;
        expect(longTurn.value, theme).toBe("≥ $123456789.012345678901234567890");
        expect(longTurn.labelLines, theme).toBe(1);
        expect(longTurn.labelWidth, theme).toBeGreaterThanOrEqual(longTurn.floor - 0.5);
        // It wrapped inside the column instead of crossing the divider.
        expect(longTurn.valueRight, theme).toBeLessThanOrEqual(long.colRight + 0.5);
        expect(longTurn.valueLines, theme).toBeGreaterThan(1);
        expect(long.bodyScroll, theme).toBeLessThanOrEqual(long.bodyClient);

        // Stacked under the container query: full-width rows, no overflow.
        const stack = state.stack!;
        expect(stack.width, theme).toBe(360);
        expect(stack.bodyScroll, theme).toBeLessThanOrEqual(stack.bodyClient);
        expect(stack.kvWidths, theme).toEqual(new Array(stack.kvWidths.length).fill(stack.bodyClient));
        expect(stack.turnRow!.labelLines, theme).toBe(1);
        expect(stack.turnRow!.valueLines, theme).toBe(1);
        expect(stack.turnRow!.valueRight, theme).toBeLessThanOrEqual(stack.bodyRight + 0.5);
      }
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, chromeTestTimeout());
});
