/**
 * The usage-limit banner's "Continue on another account" controller.
 *
 * The banner shows a picker of the OTHER Codex accounts (the one the tab runs
 * on is not an option — it is the one that just ran out). Picking one asks main
 * to open or locate the matching tab. The source session stays in history.
 *
 * All identity stays in main: the renderer sends a registry id it read from
 * `listProfiles()`/`tabAccount()`, and main re-validates it against its own
 * list before touching a single path.
 */
import type { ToastKind } from "./toasts.js";
import { useMemo } from "react";
import { handoffCodexTab, type HandoffRegistry } from "./codex-handoff.js";
import { useTabsStore } from "./tabs-store.js";
import type { CodexAccountOption } from "../../shared/codex-account.js";
import { SYSTEM_CODEX_ACCOUNT_ID } from "../../shared/codex-account.js";

/** Every account except the one this tab already runs on. */
export function codexOtherAccounts(
  currentAccountId: string,
  accounts: readonly CodexAccountOption[],
  loginAliases: readonly string[] = [],
): CodexAccountOption[] {
  return accounts.filter((account) => account.id !== currentAccountId && !loginAliases.includes(account.id));
}

export interface CodexContinueController {
  /** The choices to show; the exhausted account is already excluded. */
  accounts(): Promise<readonly CodexAccountOption[]>;
  /** Selects the continuation tab. A refusal's `detail` is shown in the banner as-is. */
  continueOn(accountId: string, label: string): Promise<{ ok: true; warning?: string } | { ok: false; detail: string }>;
}

/**
 * `undefined` = the action is not offered (not a Codex session, or a preload
 * without the channel). The disabled state still runs the same hooks so the
 * component's hook order never depends on the engine.
 */
export function useCodexContinue(
  tabId: string,
  enabled: boolean,
  registry: HandoffRegistry,
  onToast: (kind: ToastKind, text: string) => void,
): CodexContinueController | undefined {
  return useMemo(() => {
    if (!enabled) return undefined;
    const api = window.anycode?.codex;
    if (
      typeof api?.continueOnAccount !== "function" ||
      typeof api.tabAccount !== "function" ||
      typeof api.listProfiles !== "function"
    ) {
      return undefined;
    }
    return {
      async accounts(): Promise<readonly CodexAccountOption[]> {
        const [current, snapshot] = await Promise.all([api.tabAccount(tabId), api.listProfiles()]);
        if (!current.ok) throw new Error("Cannot identify the current Codex account.");
        const options: CodexAccountOption[] = [
          { id: SYSTEM_CODEX_ACCOUNT_ID, label: "System" },
          ...snapshot.profiles.map((entry) => ({ id: entry.profile.id, label: entry.profile.label })),
        ];
        return codexOtherAccounts(current.accountId, options, current.loginAliases);
      },
      async continueOn(accountId: string, label: string) {
        const session = registry.getStore(tabId)?.getState().sessionId;
        if (!session) return { ok: false as const, detail: "The source session is no longer available." };
        const revision = useTabsStore.getState().selectionRevision;
        const result = await api.continueOnAccount(tabId, accountId);
        if (!result.ok) return { ok: false as const, detail: result.detail };
        const moved = await handoffCodexTab(useTabsStore, registry, tabId, session, result, revision, id => window.anycode.closeTab(id));
        if (!moved.ok) return { ok: false as const, detail: [moved.detail, result.warning].filter(Boolean).join(" ") };
        onToast("codex_continued", `Continuing on ${label}.`);
        const warning = [moved.warning, result.warning].filter(Boolean).join(" ");
        if (warning) onToast("engine_notice", warning);
        return { ok: true as const, ...(result.warning !== undefined ? { warning: result.warning } : {}) };
      },
    };
  }, [tabId, enabled, registry, onToast]);
}
