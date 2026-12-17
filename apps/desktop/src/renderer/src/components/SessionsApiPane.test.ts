/**
 * Pane render tests. The renderer package runs in node with no DOM
 * (same rationale as LanguageServersPane.test.ts), so the presentational body is
 * rendered to static markup and the container's wiring is pinned through a fake bridge.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SessionsApiPaneView, type SessionsApiPaneViewProps } from "./SessionsApiPane.js";
import {
  SESSIONS_API_ACCESS_HELP,
  SESSIONS_API_AGENT_APPROVALS_HINT,
  SESSIONS_API_AGENT_PROJECTS_HINT,
  SESSIONS_API_CONNECT_HELP,
  SESSIONS_API_DESCRIPTION,
  SESSIONS_API_FOOTER,
  SESSIONS_API_REGENERATE_HINT,
} from "./sessions-api-model.js";
import { AGENT_PROJECT_ESCALATION_LABEL, AGENT_PROJECT_SWITCH_LABEL } from "./project-agent-switch.js";
import type { CommunicationView } from "../../../shared/communication-config.js";

const TOKEN = "deadbeef".repeat(8);
const base = (over: Partial<CommunicationView> = {}): CommunicationView => ({
  enabled: false,
  workspaces: [],
  port: null,
  defaultSessionAccess: "off",
  externalApprovalsForAgentTasks: false,
  status: { state: "off", workspaces: 0, sessions: 0 },
  tabs: [],
  agentProjects: [],
  missingWorkspaces: [],
  ...over,
});
const listeningStatus = (sessions = 0) => ({ state: "listening" as const, url: "http://127.0.0.1:4310/mcp", port: 4310, workspaces: 0, sessions });
const noop = () => {};
function props(over: Partial<SessionsApiPaneViewProps> & { view?: CommunicationView } = {}): SessionsApiPaneViewProps {
  return {
    view: base(),
    envControlled: false,
    error: null,
    portText: "",
    copyClient: "claude-code",
    copied: null,
    confirmingRegenerate: false,
    onToggle: noop, onPortText: noop, onApplyPort: noop,
    onAgentProjectOff: noop, onDefaultAccess: noop, onAgentTaskApprovals: noop, onCopyClient: noop, onCopy: noop, onRegenerateAsk: noop, onRegenerateConfirm: noop, onRegenerateCancel: noop,
    ...over,
  };
}
const render = (p: SessionsApiPaneViewProps) => renderToStaticMarkup(createElement(SessionsApiPaneView, p));
/** The opening tag of the button whose visible text is `label`. */
function buttonTag(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  if (!match) throw new Error(`no button ${label}`);
  return match[0];
}
/** The status chip (the element carrying aria-live), its class and its text. */
function chip(html: string): { className: string; text: string } {
  const match = html.match(/<span class="([^"]*sessions-api-status[^"]*)" aria-live="polite">([^<]*)<\/span>/);
  if (!match) throw new Error("no status chip");
  return { className: match[1] ?? "", text: match[2] ?? "" };
}
/** The text as React renders it into markup (quotes, & and angle brackets are escaped). */
const escaped = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
/** The opening tag of the pane's first checkbox. */
function checkboxTag(html: string): string {
  const match = html.match(/<input[^>]*type="checkbox"[^>]*>/);
  if (!match) throw new Error("no checkbox");
  return match[0];
}
/** The help tooltip whose button is labelled `label`, with its text. */
function tooltip(html: string, label: string): string {
  const button = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*aria-describedby="([^"]+)"`));
  if (!button) throw new Error(`no help button ${label}`);
  const text = html.match(new RegExp(`<span id="${button[1]}" role="tooltip" class="row-help-tooltip" data-open="false">([\\s\\S]*?)</span>`));
  if (!text) throw new Error(`no tooltip for ${label}`);
  return text[1] ?? "";
}

describe("SessionsApiPaneView", () => {
  it("the status chip reads Off (muted) while the API is off", () => {
    const c = chip(render(props()));
    expect(c.text).toBe("Off");
    expect(c.className).toContain("settings-secret-status-muted");
  });

  it("the status chip reads Listening · address · N shared (ok) while listening", () => {
    const c = chip(render(props({ view: base({ enabled: true, port: 4310, status: listeningStatus(2) }) })));
    expect(c.text).toBe("Listening · 127.0.0.1:4310 · 2 shared");
    expect(c.className).toContain("settings-secret-status-ok");
  });

  it("the status chip shows Error: <message> (danger) on a failed start", () => {
    const c = chip(render(props({ view: base({ enabled: true, status: { state: "error", reason: "start_failed", detail: "port in use", workspaces: 0, sessions: 0 } }) })));
    expect(c.text).toMatch(/^Error: the port is already in use/);
    expect(c.className).toContain("settings-secret-status-danger");
  });

  it("the enable control is a switch labelled Allow external agents, wired to its state", () => {
    const html = render(props());
    expect(html).toMatch(/<button(?=[^>]*role="switch")(?=[^>]*aria-checked="false")(?=[^>]*aria-labelledby="[^"]+")[^>]*>/);
    expect(html).toContain("Allow external agents");
    expect(render(props({ view: base({ enabled: true }) }))).toMatch(/<button(?=[^>]*role="switch")(?=[^>]*aria-checked="true")[^>]*>/);
  });

  it("the env override disables the switch and the port field, and says why", () => {
    const html = render(props({ envControlled: true }));
    expect(html).toContain("Controlled by ANYCODE_COMMUNICATION_CONFIG");
    expect(html).toMatch(/<button(?=[^>]*role="switch")(?=[^>]*disabled="")[^>]*>/);
    expect(buttonTag(html, "Apply")).toContain("disabled");
  });

  it("the Connect row is hidden while off and shown once enabled", () => {
    expect(render(props())).not.toContain("Connect an agent");
    const on = render(props({ view: base({ enabled: true }) }));
    expect(on).toContain("Connect an agent");
    expect(on).toContain("Copy config");
  });

  it("the Connect row offers Claude Code, Codex, IDE (ACP) and Generic in one segmented control", () => {
    const html = render(props({ view: base({ enabled: true }) }));
    const group = html.match(/<div[^>]*role="radiogroup"[^>]*aria-label="Agent"[\s\S]*?<\/div>/)?.[0] ?? "";
    expect([...group.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1])).toEqual(["Claude Code", "Codex", "IDE (ACP)", "Generic"]);
    // No numbered steps any more: one row, no "Paste it into…" paragraph.
    expect(html).not.toContain("sessions-api-step");
    expect(html).not.toContain("Choose which sessions to share");
  });

  it("explanations live in help tooltips, not paragraphs", () => {
    const html = render(props({ view: base({ enabled: true, status: listeningStatus(2) }) }));
    expect(tooltip(html, "What agents can reach")).toBe(escaped(SESSIONS_API_ACCESS_HELP));
    expect(tooltip(html, "What agents can reach")).toContain(AGENT_PROJECT_SWITCH_LABEL);
    expect(tooltip(html, "How to connect")).toBe(escaped(SESSIONS_API_CONNECT_HELP));
    expect(tooltip(html, "How to connect")).toMatch(/Node 22\+/);
    expect(tooltip(html, "About projects")).toBe(escaped(SESSIONS_API_AGENT_PROJECTS_HINT));
    expect(tooltip(html, "About external approvals")).toBe(escaped(SESSIONS_API_AGENT_APPROVALS_HINT));
    expect(tooltip(html, "About the token")).toBe(escaped(`${SESSIONS_API_REGENERATE_HINT} ${SESSIONS_API_FOOTER}`));
    // The only hint paragraphs left are the env note (not shown here), the empty
    // projects line and the regenerate confirmation.
    expect(html.match(/<p class="settings-field-hint">/g) ?? []).toHaveLength(1);
    expect(html).toContain("No project allows agents to open tasks yet");
  });

  it("Advanced is a collapsed details disclosure by default", () => {
    const html = render(props({ view: base({ enabled: true }) }));
    expect(html).toMatch(/<details class="connection-drawer-advanced sessions-api-advanced">/);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html).toContain('<summary class="settings-section-title">Advanced</summary>');
  });

  it("Advanced holds the port, the two defaults and the token reset — and nothing else", () => {
    const advanced = render(props({ view: base({ enabled: true }) })).match(/<details\b[^>]*>[\s\S]*?<\/details>/)?.[0] ?? "";
    expect(advanced).toContain("Port");
    expect(advanced).toContain("New sessions shared by default");
    expect(advanced).toContain("External approvals on by default for tasks opened by agents");
    expect(advanced).toContain("Regenerate token");
    expect(advanced).not.toContain("Projects");
    expect(advanced).not.toContain("Copy config");
  });

  it("the subtitle is not repeated in the pane body (the Settings header prints it once)", () => {
    const html = render(props({ view: base({ enabled: true }) }));
    expect(html).not.toContain(SESSIONS_API_DESCRIPTION);
    expect(SESSIONS_API_DESCRIPTION).toBe("Let external agents (Claude Code, Codex, IDEs, scripts) read and message the sessions you choose. Local only.");
  });

  it("one primary Copy config button is disabled unless listening; the agent picker is always usable", () => {
    const off = render(props({ view: base({ enabled: true }) }));
    expect(buttonTag(off, "Copy config")).toContain("disabled");
    expect(buttonTag(off, "Claude Code")).not.toContain("disabled");
    const listening = render(props({ view: base({ enabled: true, status: listeningStatus() }) }));
    expect(buttonTag(listening, "Copy config")).not.toContain("disabled");
  });

  it("the copied feedback names the client and never carries a token", () => {
    const html = render(props({ view: base({ enabled: true, status: listeningStatus() }), copied: { label: "Codex", note: '[mcp_servers.anycode-sessions]\ncommand = "node"' } }));
    expect(html).toContain("Copied the Codex config to the clipboard.");
    expect(html).not.toContain(TOKEN);
  });

  it("the copied feedback shows the IDE note after the one-line confirmation", () => {
    const html = render(props({ view: base({ enabled: true, status: listeningStatus() }), copied: { label: "IDE (ACP)", note: "Add it as a custom agent in your IDE (JetBrains: acp.json, Zed: agent_servers), then start a new chat." } }));
    const notice = html.match(/<div class="settings-notice-ok sessions-api-copied">[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(notice).toContain("Copied the IDE (ACP) config to the clipboard.");
    expect(notice.indexOf("<pre>")).toBeGreaterThan(notice.indexOf("clipboard."));
    expect(notice).toContain("acp.json");
  });

  it("the Allowed folders field is gone: projects control access now", () => {
    const html = render(props({ view: base({ enabled: true, workspaces: ["/legacy"], status: listeningStatus() }) }));
    expect(html).not.toContain("Allowed folders");
    expect(html).not.toContain("Add folder");
    expect(html).not.toContain("/legacy");
    expect(html).not.toContain('role="alert"');
  });

  it("regenerate asks for confirmation first and states the restart requirement", () => {
    const idle = render(props({ view: base({ enabled: true, status: listeningStatus() }) }));
    expect(idle).not.toContain("Regenerate now");
    expect(idle).not.toMatch(/<p[^>]*>Disconnects running clients/);
    expect(tooltip(idle, "About the token")).toContain("Disconnects running clients");
    const asked = render(props({ confirmingRegenerate: true }));
    expect(asked).toContain("Regenerate now");
    expect(asked).toMatch(/restart the external client/);
  });

  it("no token-shaped text appears in any rendered state", () => {
    const states = [
      props(),
      props({ envControlled: true }),
      props({ view: base({ enabled: true, workspaces: ["/a"], port: 4310, status: listeningStatus(2) }) }),
      props({ copied: { label: "Codex", note: '[mcp_servers.anycode-sessions]\ncommand = "node"' }, error: "The change could not be made." }),
      props({ confirmingRegenerate: true }),
    ];
    for (const state of states) {
      const html = render(state);
      expect(html).not.toContain(TOKEN);
      expect(html).not.toMatch(/[0-9a-f]{48,}/);
    }
  });

  it("the new-sessions default switch reflects the saved value", () => {
    expect(render(props({ view: base({ defaultSessionAccess: "on" }) }))).toMatch(/<button(?=[^>]*aria-checked="true")(?=[^>]*aria-labelledby="sessions-api-default-caption")[^>]*>/);
    expect(render(props())).toMatch(/<button(?=[^>]*aria-checked="false")(?=[^>]*aria-labelledby="sessions-api-default-caption")[^>]*>/);
  });
});

describe("SessionsApiPaneView agent projects", () => {
  const projects = [{ key: "/Users/me/app", name: "app", displayPath: "~/app" }, { key: "/srv/api", name: "api", displayPath: "/srv/api", allowEscalation: true }];

  it("lists agent-allowed projects with one switch each, outside Advanced", () => {
    const empty = render(props());
    expect(empty).toContain("No project allows agents to open tasks yet");
    const html = render(props({ view: base({ agentProjects: projects }) }));
    expect(html).toContain("~/app");
    expect(html).toContain("/srv/api");
    expect(html).not.toContain("No project allows agents");
    // One on-switch per project. The visible label is "Agent access"; the
    // accessible name is that label followed by the row's own project text, so
    // a reader still hears WHICH project's access the switch turns off.
    const rows = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1] ?? "");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const pathId = row.match(/<span class="sessions-api-folder-path" id="([^"]+)"/)?.[1];
      expect(pathId).toBeTruthy();
      expect(row).toContain('<label class="ak-switch__label"');
      expect(row).toContain(">Agent access</label>");
      expect(row).toMatch(new RegExp(`<button(?=[^>]*role="switch")(?=[^>]*aria-checked="true")(?=[^>]*aria-labelledby="[^" ]+ ${pathId}")[^>]*>`));
      expect(row).not.toMatch(/<button(?=[^>]*role="switch")[^>]*aria-label=/);
    }
    expect(rows[0]).toContain("app · ~/app");
    expect(rows[1]).toContain("api · /srv/api");
    expect(html.indexOf("sessions-api-projects")).toBeLessThan(html.indexOf("sessions-api-advanced"));
    // Turning one off is still main's exact-key write.
    const source = readFileSync(new URL("./SessionsApiPane.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/bridge\.agentProjectsOff\(key\)/);
  });

  it("the raise-permission-mode choice is a secondary checkbox reflecting the saved value", () => {
    const rows = [...render(props({ view: base({ agentProjects: projects }) })).matchAll(/<li>[\s\S]*?<\/li>/g)].map((match) => match[0]);
    expect(rows).toHaveLength(2);
    expect(checkboxTag(rows[0]!)).not.toContain(' checked=""');
    expect(checkboxTag(rows[1]!)).toContain(' checked=""');
    for (const row of rows) expect(row).toContain(AGENT_PROJECT_ESCALATION_LABEL);
    expect(checkboxTag(render(props({ envControlled: true, view: base({ agentProjects: projects }) })))).toContain('disabled=""');
  });

  it("a listed project is not a state chip plus an action button any more", () => {
    const html = render(props({ view: base({ agentProjects: projects }) }));
    expect(html).not.toContain("sessions-api-agent-project-state");
    expect(html).not.toContain("Turn off");
  });
});

describe("SessionsApiPane Advanced layout (regression: spacing and overflow)", () => {
  const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

  it("the port field's label shares one control group with its input (it used to sit at the far edge of the row)", () => {
    const html = render(props({ view: base({ enabled: true }) }));
    const group = html.match(/<div class="sessions-api-row-control">(?:(?!<\/div>)[\s\S])*?id="sessions-api-port"[\s\S]*?<\/div>/)![0];
    expect(group).toContain('<label class="settings-field-label" for="sessions-api-port">Port</label>');
    // Immediate siblings: label, then the input (no wrapper container in between).
    expect(group).toMatch(/for="sessions-api-port">Port<\/label><input id="sessions-api-port"/);
    expect(buttonTag(group, "Apply")).toContain("ak-btn");
  });

  it("adjacent Advanced rows are separated by an explicit row rhythm", () => {
    expect(cssRule(css, ".sessions-api-advanced > .sessions-api-row + .sessions-api-row")).toMatch(/margin-top:\s*var\(--sp-4\)/);
  });

  it("a row's hint hugs its heading (no UA paragraph margin inside the row)", () => {
    expect(cssRule(css, ".sessions-api-row .settings-field-hint")).toMatch(/margin:\s*0;/);
  });

  it("a long command scrolls inside its own `<pre>` and cannot widen the pane", () => {
    const pre = cssRule(css, ".sessions-api-copied pre");
    expect(pre).toMatch(/overflow-x:\s*auto/);
    expect(pre).toMatch(/min-width:\s*0/);
    expect(pre).toMatch(/white-space:\s*pre;/);
    expect(cssRule(css, ".sessions-api-copied")).toMatch(/min-width:\s*0/);
  });

  it("a long project path is cut with an ellipsis instead of wrapping the row", () => {
    const path = cssRule(css, ".sessions-api-folder-path");
    expect(path).toMatch(/text-overflow:\s*ellipsis/);
    expect(path).toMatch(/white-space:\s*nowrap/);
    expect(path).toMatch(/min-width:\s*0/);
  });

  it("the help tooltip floats over its row instead of pushing it apart", () => {
    // The floating variant is the kit's own style (ui.css): no hand-made overlay in app.css.
    const kit = readFileSync(new URL("../ui/ui.css", import.meta.url), "utf8");
    expect(cssRule(kit, ".ak-row-help-floating")).toMatch(/position:\s*relative/);
    expect(cssRule(kit, ".ak-row-help-floating .row-help-tooltip")).toMatch(/position:\s*absolute/);
    expect(css).not.toContain("row-help-floating");
    // Every help button of the pane asks for the floating variant; only the
    // Projects one (left of its row) opens from its left edge.
    const floating = render(props({ view: base({ enabled: true }) }));
    expect(floating.match(/<span class="ak-row-help-floating">/g) ?? []).toHaveLength(4);
    expect(floating.match(/<span class="ak-row-help-floating ak-row-help-floating--start">/g) ?? []).toHaveLength(1);
    const projects = floating.match(/<span class="ak-row-help-floating ak-row-help-floating--start">\s*(<button[^>]*>)/)?.[1] ?? "";
    expect(projects).toContain('aria-label="About projects"');
    // The start variant is anchored left, so the pane's scroll area cannot cut the first words off.
    const start = cssRule(kit, ".ak-row-help-floating--start .row-help-tooltip");
    expect(start).toMatch(/left:\s*0/);
    expect(start).toMatch(/right:\s*auto/);
    // The end-aligned variant (Advanced, the token row) is unchanged.
    expect(cssRule(kit, ".ak-row-help-floating .row-help-tooltip")).toMatch(/right:\s*0/);
  });

  it("the agent-task approvals switch reflects the saved value", () => {
    const match = (on: boolean) => new RegExp(`<button(?=[^>]*aria-checked="${on}")(?=[^>]*aria-labelledby="sessions-api-agent-approvals-caption")[^>]*>`);
    expect(render(props({ view: base({ externalApprovalsForAgentTasks: true }) }))).toMatch(match(true));
    expect(render(props())).toMatch(match(false));
  });
});

/** The declared body of `selector` in `css` (comments stripped); throws when absent. */
function cssRule(css: string, selector: string): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
  const match = clean.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`no CSS rule ${selector}`);
  return match[1] ?? "";
}
