import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { chromeTestTimeout, runChrome } from "./chrome-run.test-utils.js";
import { IconButton, InputControl, SegmentButton, SegmentGroup, SelectControl } from "./ui/index.js";

const chrome = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

it.skipIf(!existsSync(chrome))("keeps sidebar actions separate, settings fields full-height and select arrows visible", () => {
  const css = ["tokens.css", "accents.css", "ui/ui.css", "app.css", "settings.css"]
    .map(file => readFileSync(resolve(import.meta.dirname, file), "utf8")).join("\n");
  const input = renderToStaticMarkup(h(InputControl, { className: "settings-field-input", type: "password" }));
  const select = renderToStaticMarkup(h(SelectControl, { className: "settings-field-select role-picker-entry-route" },
    h("option", null, "A long name for a connection")));
  const action = (name: string) => renderToStaticMarkup(h(IconButton, { className: name, label: name, icon: "×" }));
  const segments = renderToStaticMarkup(h(SegmentGroup, { "aria-label": "Max output tokens" },
    h(SegmentButton, { "aria-pressed": true }, "Default"),
    h(SegmentButton, { "aria-pressed": false }, "8K")));
  const dir = mkdtempSync(resolve(tmpdir(), "anycode-field-layout-"));
  try {
    const file = resolve(dir, "fields.html");
    writeFileSync(file, `<!doctype html><html data-theme="dark"><style>${css}</style><body>
      <div class="settings-screen">
        <div class="connection-drawer-key-row"><label class="settings-field">API key${input}</label></div>
        <div class="roles-primary"><div class="role-picker-entry">${select}</div></div>
      </div>
      <div class="sidebar-row-wrap" style="width: 220px">
        <button class="sidebar-row sidebar-row-open"><span class="sidebar-row-title">Short</span></button>
        ${action("sidebar-row-menu-button")}${action("sidebar-row-close")}
      </div>
      <dialog open class="connection-drawer" style="height: 230px">
        <div class="connection-drawer-header">Edit connection</div>
        <div class="connection-drawer-scroll">
          <div style="height: 320px"></div>${segments}<div style="height: 180px"></div>
        </div>
      </dialog>
      <pre id="result"></pre><script>
      const results = [];
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        const field = document.querySelector("select");
        field.disabled = false;
        const arrow = getComputedStyle(field).backgroundImage;
        field.disabled = true;
        const disabledArrow = getComputedStyle(field).backgroundImage;
        const row = document.querySelector(".sidebar-row");
        const title = row.firstElementChild;
        const menu = document.querySelector(".sidebar-row-menu-button");
        const close = document.querySelector(".sidebar-row-close");
        const before = menu.getBoundingClientRect();
        title.textContent = "Long task name ".repeat(20);
        const after = menu.getBoundingClientRect();
        const stable = before.x === after.x && before.y === after.y &&
          after.right <= close.getBoundingClientRect().left &&
          row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight) <= after.left;
        const scroller = document.querySelector(".connection-drawer-scroll");
        scroller.scrollTop = scroller.scrollHeight;
        const segment = scroller.querySelector("button");
        segment.focus();
        const rect = segment.getBoundingClientRect();
        const visible = rect.top >= document.querySelector(".connection-drawer-header").getBoundingClientRect().bottom + 2 &&
          rect.bottom <= scroller.getBoundingClientRect().bottom && scroller.scrollTop > 0;
        segment.blur();
        results.push([visible, stable, document.querySelector("input").offsetHeight, document.querySelector("select").offsetHeight, arrow !== "none" && arrow === disabledArrow]);
      }
      document.querySelector("#result").textContent = JSON.stringify(results);
      </script></body></html>`);
    const run = runChrome(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking",
      `--user-data-dir=${dir}/profile`, "--dump-dom", `file://${file}`], { marker: '<pre id="result">' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('<pre id="result">[[true,true,32,32,true],[true,true,32,32,true]]</pre>');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, chromeTestTimeout());
