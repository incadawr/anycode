// @vitest-environment jsdom
/**
 * Click wiring of the project rows (mounted, jsdom). The static-markup tests
 * pin the shape of a row; this pins what a click does. A row's switch turns
 * OFF only that project's agent access, and its raise-permission checkbox
 * passes only that project's key and the value it was toggled to — never the
 * neighbour's.
 */
import { describe, expect, it, vi } from "vitest";
import { SessionsApiPaneView, type SessionsApiPaneViewProps } from "./SessionsApiPane.js";
import { AGENT_PROJECT_ESCALATION_LABEL } from "./project-agent-switch.js";
import type { CommunicationView } from "../../../shared/communication-config.js";
import { accessibleName, byRole, click, createElement as h, mount } from "../ui/ui.test-utils.js";

const PROJECTS = [
  { key: "/Users/me/app", name: "app", displayPath: "~/app" },
  { key: "/srv/api", name: "api", displayPath: "/srv/api", allowEscalation: true },
];

function mountRows() {
  const onAgentProjectOff = vi.fn();
  const onAgentProjectEscalation = vi.fn();
  const noop = () => {};
  const props: SessionsApiPaneViewProps = {
    view: {
      enabled: true, workspaces: [], missingWorkspaces: [], port: null, defaultSessionAccess: "off",
      externalApprovalsForAgentTasks: false, status: { state: "off", workspaces: 0, sessions: 0 },
      tabs: [], agentProjects: PROJECTS,
    } satisfies CommunicationView,
    envControlled: false, error: null, portText: "", copyClient: "claude-code", copied: null, confirmingRegenerate: false,
    onToggle: noop, onPortText: noop, onApplyPort: noop,
    onAgentProjectOff, onAgentProjectEscalation,
    onDefaultAccess: noop, onAgentTaskApprovals: noop, onCopyClient: noop, onCopy: noop,
    onRegenerateAsk: noop, onRegenerateConfirm: noop, onRegenerateCancel: noop,
  };
  const { container, unmount } = mount(h(SessionsApiPaneView, props));
  const rows = [...container.querySelectorAll<HTMLElement>(".sessions-api-folder-list li")];
  return { rows, onAgentProjectOff, onAgentProjectEscalation, unmount };
}

describe("SessionsApiPane project rows (mounted)", () => {
  it("the switch's visible label is Agent access and its accessible name keeps the project", () => {
    const { rows, unmount } = mountRows();
    expect(rows[0]?.querySelector(".ak-switch__label")?.textContent).toBe("Agent access");
    expect(accessibleName(byRole(rows[0]!, "switch"))).toBe("Agent access app · ~/app");
    expect(accessibleName(byRole(rows[1]!, "switch"))).toBe("Agent access api · /srv/api");
    unmount();
  });

  it("switching the SECOND project off calls agentProjectsOff with that project's key and nothing else", () => {
    const { rows, onAgentProjectOff, onAgentProjectEscalation, unmount } = mountRows();
    click(byRole(rows[1]!, "switch", /^Agent access api/));
    expect(onAgentProjectOff.mock.calls).toEqual([["/srv/api"]]);
    expect(onAgentProjectEscalation).not.toHaveBeenCalled();
    unmount();
  });

  it("switching the FIRST project off carries the first project's key", () => {
    const { rows, onAgentProjectOff, onAgentProjectEscalation, unmount } = mountRows();
    click(byRole(rows[0]!, "switch", /^Agent access app/));
    expect(onAgentProjectOff.mock.calls).toEqual([["/Users/me/app"]]);
    expect(onAgentProjectEscalation).not.toHaveBeenCalled();
    unmount();
  });

  it("the raise checkbox in the SECOND row passes that project's key and the toggled value (it was on, so off)", () => {
    const { rows, onAgentProjectOff, onAgentProjectEscalation, unmount } = mountRows();
    click(byRole(rows[1]!, "checkbox", AGENT_PROJECT_ESCALATION_LABEL));
    expect(onAgentProjectEscalation.mock.calls).toEqual([["/srv/api", false]]);
    expect(onAgentProjectOff).not.toHaveBeenCalled();
    unmount();
  });

  it("the raise checkbox in the FIRST row passes the first project's key and true (it was off)", () => {
    const { rows, onAgentProjectOff, onAgentProjectEscalation, unmount } = mountRows();
    click(byRole(rows[0]!, "checkbox", AGENT_PROJECT_ESCALATION_LABEL));
    expect(onAgentProjectEscalation.mock.calls).toEqual([["/Users/me/app", true]]);
    expect(onAgentProjectOff).not.toHaveBeenCalled();
    unmount();
  });

  it("a disabled row (env override) ignores both clicks", () => {
    const onAgentProjectOff = vi.fn();
    const onAgentProjectEscalation = vi.fn();
    const noop = () => {};
    const { container, unmount } = mount(h(SessionsApiPaneView, {
      view: {
        enabled: true, workspaces: [], missingWorkspaces: [], port: null, defaultSessionAccess: "off",
        externalApprovalsForAgentTasks: false, status: { state: "off", workspaces: 0, sessions: 0 },
        tabs: [], agentProjects: PROJECTS,
      } satisfies CommunicationView,
      envControlled: true, error: null, portText: "", copyClient: "claude-code", copied: null, confirmingRegenerate: false,
      onToggle: noop, onPortText: noop, onApplyPort: noop, onAgentProjectOff, onAgentProjectEscalation,
      onDefaultAccess: noop, onAgentTaskApprovals: noop, onCopyClient: noop, onCopy: noop,
      onRegenerateAsk: noop, onRegenerateConfirm: noop, onRegenerateCancel: noop,
    } satisfies SessionsApiPaneViewProps));
    click(byRole(container, "switch", /^Agent access api/));
    click(byRole(container, "checkbox", AGENT_PROJECT_ESCALATION_LABEL));
    expect(onAgentProjectOff).not.toHaveBeenCalled();
    expect(onAgentProjectEscalation).not.toHaveBeenCalled();
    unmount();
  });
});
