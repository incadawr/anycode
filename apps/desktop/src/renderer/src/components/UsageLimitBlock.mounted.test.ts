// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { UsageLimitBlock } from "./MessageList.js";
import { createDesktopStore, type DesktopState } from "../store.js";
import { useTabsStore } from "../tabs-store.js";
import { useCodexContinue, type CodexContinueController } from "../codex-continue.js";
import type { TranscriptBlock } from "../store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const block: Extract<TranscriptBlock, { kind: "usage_limit" }> = {
  kind: "usage_limit",
  id: "usage-1",
  notice: { kind: "usage_limit", code: 429, engine: "codex" },
};

it("opens the account picker and lists only the OTHER accounts", async () => {
  const accounts = vi.fn(async () => [{id:"account-b",label:"Account B"}]);
  const continueOn = vi.fn(async () => ({ok:true as const}));
  const controller: CodexContinueController = {accounts,continueOn};
  const container=document.createElement("div"); document.body.append(container);
  const root=createRoot(container);
  try {
    await act(async()=>{root.render(createElement(UsageLimitBlock,{block,enterClass:"",codexContinue:controller}));});
    // The button is the affordance the earlier disable removed...
    expect(container.querySelector(".usage-limit-switch-account")).not.toBeNull();
    expect(container.textContent).not.toContain("temporarily unavailable");
    // ...and the accounts are only fetched when it is actually used.
    expect(accounts).not.toHaveBeenCalled();
    await act(async () => {container.querySelector<HTMLButtonElement>(".usage-limit-switch-account")!.click();});
    expect(accounts).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".usage-limit-account-picker")).not.toBeNull();
    expect(container.textContent).toContain("Account B");
    expect(continueOn).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());container.remove();}
});

it.each([
  "This conversation already exists on the target account and may be outdated or in use. It was not opened or changed. Choose another account or review the existing conversation.",
  "The original session is no longer available. A copy was left on the target account and may be outdated or in use. A retry on that account will be blocked; choose another account or review the existing conversation.",
])("shows continuation refusal details to the user", async (detail) => {
  const controller: CodexContinueController = {
    accounts: async () => [{ id:"account-b", label:"Account B" }],
    continueOn: async () => ({ok:false, detail}),
  };
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {root.render(createElement(UsageLimitBlock, {block,enterClass:"",codexContinue:controller}));});
    await act(async () => {container.querySelector<HTMLButtonElement>(".usage-limit-switch-account")!.click();});
    await act(async () => {container.querySelector<HTMLButtonElement>(".usage-limit-account-choice")!.click();});
    expect(container.textContent).toContain(detail);
  } finally {await act(async()=>root.unmount()); container.remove();}
});

it("continues on the picked account and shows the takeover warning on SUCCESS", async () => {
  const accounts = vi.fn(async () => [{id:"account-b",label:"Account B"}]);
  const continueOn = vi.fn(async () => ({
    ok: true as const,
    warning: "An earlier transfer of this conversation did not report success, so a copy may be incomplete.",
  }));
  const controller: CodexContinueController = {accounts,continueOn};
  const container=document.createElement("div"); document.body.append(container);
  const root=createRoot(container);
  try {
    await act(async()=>{root.render(createElement(UsageLimitBlock,{block,enterClass:"",codexContinue:controller}));});
    await act(async () => {container.querySelector<HTMLButtonElement>(".usage-limit-switch-account")!.click();});
    const choice = container.querySelector<HTMLButtonElement>(".usage-limit-account-choice")!;
    await act(async () => {choice.click();});
    // The pick is actually sent, with the account the user chose...
    expect(continueOn).toHaveBeenCalledWith("account-b", "Account B");
    // ...and a succeeded takeover is not silent: the warning reaches the UI.
    expect(container.textContent).toContain("may be incomplete");
    expect(container.querySelector(".usage-limit-account-picker")).toBeNull();
  } finally {await act(async()=>root.unmount());container.remove();}
});

it.each([false, true])("replaces the source after a picker click (target already open: %s)", async existing => {
  const source = createDesktopStore();
  const target = createDesktopStore();
  const engine = { id: "codex" } as DesktopState["engine"];
  source.setState({ sessionId: "old", engine, connection: "ready", restoredComposerDraft: { text: "draft", images: [] } });
  target.setState({ sessionId: "resumed", engine, connection: "ready", hostHistoryArrived: true });
  const registry = {
    getStore: (id: string) => id === "source" ? source : target,
    disposeTab: (id: string) => useTabsStore.getState().removeTab(id),
    listChildTabs: () => [],
    isClosed: () => false,
  };
  const initial = useTabsStore.getState();
  const container = document.createElement("div");
  const root = createRoot(container);
  const continueOnAccount = vi.fn(async () => {
    if (!existing) useTabsStore.getState().addTab({ tabId: "other", workspace: "/ws" });
    return { ok: true, sessionId: "resumed", tabId: "other" };
  });
  const closeTab = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("anycode", { closeTab, codex: {
    tabAccount: async () => ({ ok: true, accountId: "main", loginAliases: ["system"] }),
    listProfiles: async () => ({ profiles: ["main", "acc2"].map(id => ({ profile: { id, label: id } })) }),
    continueOnAccount,
  } });
  const toast = vi.fn();
  function Banner() {
    const controller = useCodexContinue("source", true, registry, toast);
    return createElement(UsageLimitBlock, { block, enterClass: "", codexContinue: controller! });
  }
  try {
    initial.addTab({ tabId: "source", workspace: "/ws" });
    await act(async () => { root.render(createElement(Banner)); });
    expect(container.textContent).toContain("Queued messages stay paused");
    if (existing) initial.addTab({ tabId: "other", workspace: "/ws" });
    useTabsStore.getState().setActiveTab("source");
    await act(async () => { container.querySelector<HTMLButtonElement>(".usage-limit-switch-account")!.click(); });
    const choices = container.querySelectorAll<HTMLButtonElement>(".usage-limit-account-choice");
    expect(choices).toHaveLength(1);
    expect(choices[0]!.textContent).toBe("Go to acc2");
    await act(async () => { choices[0]!.click(); });
    expect(continueOnAccount).toHaveBeenCalledWith("source", "acc2");
    expect(useTabsStore.getState().activeTabId).toBe("other");
    expect(useTabsStore.getState().tabs).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith("codex_continued", expect.stringContaining("acc2"));
    expect(closeTab).toHaveBeenCalledWith("source");
    expect(target.getState().restoredComposerDraft?.text).toBe("draft");
  } finally {
    await act(async () => root.unmount());
    useTabsStore.setState(initial, true);
    vi.unstubAllGlobals();
  }
});

it("keeps the source draft, queue, and both tabs when the target is already open", async () => {
  const source = createDesktopStore();
  const target = createDesktopStore();
  const engine = { id: "codex" } as DesktopState["engine"];
  const detail = "This conversation is already open on the target account, so the two accounts' histories may differ. Your unsent work stays here and both tabs are left untouched; select the other tab manually to continue there.";
  const draft = { text: "draft", images: [] };
  const queued = [{ id: "q1", text: "queued prompt", images: [] }];
  source.setState({ sessionId: "old", engine, connection: "ready", restoredComposerDraft: draft, promptQueue: queued });
  target.setState({ sessionId: "resumed", engine, connection: "ready", hostHistoryArrived: true });
  const registry = {
    getStore: (id: string) => id === "source" ? source : target,
    disposeTab: (id: string) => useTabsStore.getState().removeTab(id),
    listChildTabs: () => [],
    isClosed: () => false,
  };
  const initial = useTabsStore.getState();
  const container = document.createElement("div");
  const root = createRoot(container);
  const continueOnAccount = vi.fn(async () => ({ ok: false as const, reason: "already_open" as const, detail }));
  const closeTab = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("anycode", { closeTab, codex: {
    tabAccount: async () => ({ ok: true, accountId: "main", loginAliases: ["system"] }),
    listProfiles: async () => ({ profiles: ["main", "acc2"].map(id => ({ profile: { id, label: id } })) }),
    continueOnAccount,
  } });
  const toast = vi.fn();
  function Banner() {
    const controller = useCodexContinue("source", true, registry, toast);
    return createElement(UsageLimitBlock, { block, enterClass: "", codexContinue: controller! });
  }
  try {
    initial.addTab({ tabId: "source", workspace: "/ws" });
    initial.addTab({ tabId: "other", workspace: "/ws" });
    useTabsStore.getState().setActiveTab("source");
    await act(async () => { root.render(createElement(Banner)); });
    await act(async () => { container.querySelector<HTMLButtonElement>(".usage-limit-switch-account")!.click(); });
    const choice = container.querySelector<HTMLButtonElement>(".usage-limit-account-choice")!;
    expect(choice.textContent).toBe("Go to acc2");
    await act(async () => { choice.click(); });
    await act(async () => { await vi.waitFor(() => expect(container.textContent).toContain(detail)); });
    expect(continueOnAccount).toHaveBeenCalledWith("source", "acc2");
    expect(useTabsStore.getState().activeTabId).toBe("source");
    expect(useTabsStore.getState().tabs.map(tab => tab.tabId)).toEqual(["source", "other"]);
    expect(source.getState().restoredComposerDraft).toBe(draft);
    expect(source.getState().promptQueue).toBe(queued);
    expect(target.getState().restoredComposerDraft).toBeNull();
    expect(target.getState().promptQueue).toEqual([]);
    expect(closeTab).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTabsStore.setState(initial, true);
    vi.unstubAllGlobals();
  }
});
