// @vitest-environment jsdom
/**
 * Mounted regression gate (jsdom): the sidebar's "Opening…" placeholder row is
 * a DISABLED button, and focus() on a disabled button is a no-op — arrow
 * navigation that steps onto it used to strand the list (repeated ArrowDown /
 * ArrowUp never moved focus off the starting row). The row list the R9
 * navigation walks must exclude disabled rows, so the arrows jump straight
 * across the placeholder.
 *
 * Rows A, B (opening), C in one project: ArrowDown on A must focus C, ArrowUp
 * on C must focus A — never the inert placeholder between them.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../../shared/tabs.js";
import { usePendingResumes } from "../pending-resumes.js";
import { useTabsStore } from "../tabs-store.js";
import { useTabStatusStore } from "../tab-status-store.js";
import { Sidebar, SIDEBAR_SEARCH_EVENT } from "./Sidebar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function session(id: string): SessionSummary {
  return { id, workspace: "/w", title: id, model: "m", mode: "build", createdAt: 0, updatedAt: 0 };
}

// The Sidebar fetches the session index through the preload bridge at mount.
(window as unknown as { anycode: unknown }).anycode = {
  listSessions: () => Promise.resolve([session("sA"), session("sB"), session("sC")]),
};

afterEach(() => {
  usePendingResumes.setState({ marks: new Map(), armBaselines: new Map() });
  useTabsStore.setState({ tabs: [] });
  useTabStatusStore.setState({ statuses: new Map() });
  delete (window as unknown as { anycode?: unknown }).anycode;
});

it("arrow navigation skips the disabled Opening… placeholder: ArrowDown from A lands on C, ArrowUp from C back on A", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  // Session B is mid-resume: its marker is armed (no representing tab yet), so
  // its history row renders as the disabled opening placeholder between A and C.
  usePendingResumes.setState({ marks: new Map([["sB", null]]) });
  const noop = (): void => {};
  try {
    await act(async () =>
      root.render(
        createElement(Sidebar, {
          tabs: [],
          activeTabId: null,
          onRenameRequest: noop,
          onSelectTab: noop,
          onCloseTab: noop,
          onTabCreated: noop,
          onFocusTab: noop,
          onOpenSettings: noop,
          collapsed: false,
          onToggleCollapsed: noop,
        }),
      ),
    );
    // Flush the session-index fetch so all three history rows are mounted.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".sidebar-row"));
    const titleOf = (button: HTMLButtonElement) => button.querySelector(".sidebar-row-title")?.textContent;
    const rowOf = (title: string) => rows().find((button) => titleOf(button) === title)!;
    expect(rows().map(titleOf)).toEqual(["sA", "sB", "sC"]);
    expect(rowOf("sB").disabled).toBe(true);

    rowOf("sA").focus();
    await act(async () =>
      rowOf("sA").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })),
    );
    expect(document.activeElement).toBe(rowOf("sC"));
    await act(async () =>
      rowOf("sC").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })),
    );
    expect(document.activeElement).toBe(rowOf("sA"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("renames open rows by double click and history rows by F2 without resuming", async () => {
  const rename = vi.fn(); const createTab = vi.fn();
  (window as unknown as { anycode: unknown }).anycode = { listSessions: async () => [session("history")], createTab };
  const store = useTabsStore.getState(); store.addTab({ tabId: "t", workspace: "/w" });
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(createElement(Sidebar, { tabs: useTabsStore.getState().tabs, activeTabId: "t", onRenameRequest: rename, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
    const open = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    const history = container.querySelector<HTMLButtonElement>(".sidebar-row-resumable")!;
    await act(async () => open.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await act(async () => history.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true })));
    const menuButton = container.querySelector<HTMLButtonElement>('[aria-label="Actions for history"]')!;
    await act(async () => menuButton.click());
    const renameItem = container.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(renameItem.textContent).toBe("Rename…");
    await act(async () => renameItem.click());
    expect(rename.mock.calls.map(call => call[0].kind)).toEqual(["open", "resumable", "resumable"]);
    expect(createTab).not.toHaveBeenCalled();
    createTab.mockResolvedValue({ ok: false, reason: "cancelled" });
    await act(async () => history.click());
    expect(createTab).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

async function mountWithStatus(backgroundAgents: number, backgroundTasks = 0, tab: { openedByAgent?: true } = {}): Promise<{ container: HTMLElement; cleanup: () => Promise<void> }> {
  (window as unknown as { anycode: unknown }).anycode = { listSessions: async () => [session("history")] };
  useTabsStore.getState().addTab({ tabId: "t", workspace: "/w", ...tab });
  useTabStatusStore.setState({
    statuses: new Map([["t", { running: true, needsApproval: false, attention: false, backgroundAgents, backgroundTasks }]]),
  });
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const noop = () => {};
  await act(async () => root.render(createElement(Sidebar, { tabs: useTabsStore.getState().tabs, activeTabId: "t", onRenameRequest: noop, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
  return { container, cleanup: async () => { await act(async () => root.unmount()); container.remove(); } };
}

it("keeps the row's own tags in its accessible name when background work replaces the name with a label", async () => {
  const { container, cleanup } = await mountWithStatus(1, 0, { openedByAgent: true });
  try {
    const row = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    expect(row.querySelector(".sidebar-row-agent")).not.toBeNull();
    expect(row.getAttribute("aria-label")).toBe("Untitled task, running, 1 background agent, opened by an agent");
  } finally { await cleanup(); }
});

it("shows the background agents badge on an open row, before the spinner, with the count in the label", async () => {
  const { container, cleanup } = await mountWithStatus(2);
  try {
    const row = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    const badge = row.querySelector(".ak-countpill")!;
    expect(badge.textContent).toBe("2");
    const spinner = row.querySelector(".sidebar-row-spinner")!;
    expect(badge.compareDocumentPosition(spinner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.getAttribute("aria-label")).toBe("Untitled task, running, 2 background agents");
    const resumable = container.querySelector(".sidebar-row-resumable");
    expect(resumable).not.toBeNull();
    expect(resumable!.querySelector(".ak-countpill")).toBeNull();
  } finally { await cleanup(); }
});

it("shows no badge when there are no background agents", async () => {
  const { container, cleanup } = await mountWithStatus(0);
  try {
    expect(container.querySelector(".ak-countpill")).toBeNull();
  } finally { await cleanup(); }
});

it("shows only the prompt group for a commands-only row", async () => {
  const { container, cleanup } = await mountWithStatus(0, 1);
  try {
    const row = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    expect(row.querySelector(".ak-countpill")).not.toBeNull();
    expect(row.querySelector(".ak-countpill__item[data-item=agents]")).toBeNull();
    expect(row.querySelector(".ak-countpill__item[data-item=commands]")).not.toBeNull();
    expect(row.querySelector(".ak-countpill")!.textContent).toBe("1");
    expect(row.getAttribute("aria-label")).toBe("Untitled task, running, 1 background command");
  } finally { await cleanup(); }
});

it("shows only the robot group for an agents-only row", async () => {
  const { container, cleanup } = await mountWithStatus(2, 0);
  try {
    const row = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    expect(row.querySelector(".ak-countpill__item[data-item=agents]")).not.toBeNull();
    expect(row.querySelector(".ak-countpill__item[data-item=commands]")).toBeNull();
  } finally { await cleanup(); }
});

it("shows both groups inside one pill with one ring", async () => {
  const { container, cleanup } = await mountWithStatus(2, 1);
  try {
    const row = container.querySelector<HTMLButtonElement>(".sidebar-row-open")!;
    expect(row.querySelectorAll(".ak-countpill")).toHaveLength(1);
    expect(row.querySelectorAll(".ak-countpill__ring")).toHaveLength(1);
    expect(row.querySelectorAll(".ak-countpill__item")).toHaveLength(2);
    expect(row.querySelector(".ak-countpill__item[data-item=agents]")).not.toBeNull();
    expect(row.querySelector(".ak-countpill__item[data-item=commands]")).not.toBeNull();
    expect(row.querySelector(".ak-countpill")!.textContent).toBe("21");
    expect(row.getAttribute("aria-label")).toBe("Untitled task, running, 2 background agents, 1 background command");
  } finally { await cleanup(); }
});

it("gives the pill a plain-words tooltip for agents-only, commands-only and both", async () => {
  for (const [agents, tasks, title] of [
    [3, 0, "3 background agents"],
    [0, 1, "1 background command"],
    [2, 1, "2 background agents · 1 background command"],
  ] as const) {
    const { container, cleanup } = await mountWithStatus(agents, tasks);
    try {
      expect(container.querySelector(".ak-countpill")!.getAttribute("title")).toBe(title);
    } finally { await cleanup(); }
  }
});

it("draws the commands group with the frameless prompt icon", async () => {
  const { container, cleanup } = await mountWithStatus(0, 1);
  try {
    const group = container.querySelector(".ak-countpill__item[data-item=commands]")!;
    const icon = group.querySelector("svg")!;
    expect(icon).not.toBeNull();
    expect(icon.querySelector("rect")).toBeNull();
  } finally { await cleanup(); }
});

it("enables the project escalation switch only after opening tasks is allowed and sends IPC", async () => {
  const setOpen = vi.fn(async () => ({ ok: true }));
  const setEscalation = vi.fn(async () => ({ ok: true }));
  (window as unknown as { anycode: unknown }).anycode = {
    listSessions: async () => [session("history")],
    communication: { agentProjectsGet: async () => ({ ok: true, enabled: false, allowEscalation: false }), agentProjectsSet: setOpen, agentProjectsSetEscalation: setEscalation },
  };
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(createElement(Sidebar, { tabs: [], activeTabId: null, onRenameRequest: noop, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
    const menu = container.querySelector<HTMLButtonElement>('[aria-label^="Project actions:"]')!;
    await act(async () => menu.click());
    const item = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')).find(button => button.textContent?.includes(label))!;
    const escalation = item("Allow agents to raise permission mode");
    expect(escalation.disabled).toBe(true);
    // Same plain menu-row styling as its sibling, not the shared Button (centered, padded, filled).
    expect(escalation.className).toBe(item("Allow agents to open tasks here").className);
    await act(async () => item("Allow agents to open tasks here").click());
    expect(setOpen).toHaveBeenCalledWith("/w", true);
    expect(escalation.disabled).toBe(false);
    await act(async () => escalation.click());
    expect(setEscalation).toHaveBeenCalledWith("/w", true);
    expect(escalation.getAttribute("aria-checked")).toBe("true");
    await act(async () => item("Allow agents to open tasks here").click());
    expect(escalation.disabled).toBe(true);
    expect(escalation.getAttribute("aria-checked")).toBe("false");
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("keeps the filter field's hooks on the kit SearchInput: legacy class, ⌘F focus, clear-to-focus", async () => {
  (window as unknown as { anycode: unknown }).anycode = { listSessions: async () => [session("sA"), session("sB")] };
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(createElement(Sidebar, { tabs: [], activeTabId: null, onRenameRequest: noop, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const input = container.querySelector<HTMLInputElement>(".sidebar-search-input")!;
    // The kit field, with the automation/TaskRenameDialog hook on the input itself.
    expect(input).not.toBeNull();
    expect(input.classList.contains("ak-control")).toBe(true);
    expect(input.closest(".ak-search")).not.toBeNull();
    expect(input.getAttribute("aria-label")).toBe("Filter tasks");
    // ⌘F / palette seam still reaches the real input through the kit ref.
    window.dispatchEvent(new Event(SIDEBAR_SEARCH_EVENT));
    expect(document.activeElement).toBe(input);
    // Typing filters; the kit clear affordance replaces the hand-rolled × and keeps focus.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setValue.call(input, "sA"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(Array.from(container.querySelectorAll<HTMLButtonElement>(".sidebar-row")).map((row) => row.querySelector(".sidebar-row-title")?.textContent)).toEqual(["sA"]);
    const clear = container.querySelector<HTMLButtonElement>('[aria-label="Clear filter"]')!;
    expect(clear.classList.contains("ak-iconbtn")).toBe(true);
    await act(async () => clear.click());
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("renders the sidebar's panel icon controls through the kit IconButton, keeping their layout hooks", async () => {
  (window as unknown as { anycode: unknown }).anycode = { listSessions: async () => [session("history")] };
  useTabsStore.getState().addTab({ tabId: "t", workspace: "/w" });
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(createElement(Sidebar, { tabs: useTabsStore.getState().tabs, activeTabId: "t", onRenameRequest: noop, onSelectTab: noop, onCloseTab: noop, onTabCreated: noop, onFocusTab: noop, onOpenSettings: noop, collapsed: false, onToggleCollapsed: noop })));
    const kitControl = (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector);
      expect(button, selector).not.toBeNull();
      expect(button!.classList.contains("ak-iconbtn"), selector).toBe(true);
      expect(button!.getAttribute("aria-label"), selector).toBeTruthy();
    };
    kitControl(".sidebar-group-menu-button");
    kitControl(".sidebar-row-menu-button");
    kitControl(".sidebar-row-close");
    kitControl(".sidebar-row-delete");
    kitControl(".sidebar-collapse");
  } finally { await act(async () => root.unmount()); container.remove(); }
});
