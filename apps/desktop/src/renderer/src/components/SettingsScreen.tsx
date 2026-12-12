import { normalizeUpdatePercent, validUpdateSizes } from "../../../shared/updates.js";
import { Badge, Button, Input, Select, Switch } from "../ui/index.js";
/**
 * Settings UI (slice 2.2, design/slice-2.2-cut.md §2/§3, ruling
 * reviews/slice-2.2-forks-ruling.md §1/§2; provider-section v2 + OAuth-UX,
 * slice 2.5, design/slice-2.5-cut.md §5): provider/tools/ui fields, the
 * per-provider credential block (masked apiKey set/clear OR OAuth sign-in),
 * the always-allow rules editor, and the read-only / env-override /
 * weak-storage-consent notices. `SettingsScreen` itself has exactly one
 * consumer: the `SettingsDialog` below (native `<dialog>`, same pattern as
 * PermissionModal/SessionPicker) behind App.tsx's settings button once a
 * provider is configured — `ProviderSettings` (its Provider pane, extracted
 * slice R11) is what WelcomeScreen embeds directly (no dialog chrome) when
 * the app is unconfigured.
 *
 * SHELL (slice R16, design/slice-R16-cut.md §1/§2; sixth pane added by slice
 * P7.8; fullscreen redesign + Permissions split out of Tools, slice P7.16
 * design/slice-P7.16-cut.md §3/§5 W2): a full-window `<dialog>` with a wide
 * rail (Back-to-app + Search settings + a vertical `role="tablist"` whose tabs
 * are grouped under five labelled, non-focusable section headers
 * 4767, `SETTINGS_SECTIONS`/`settingsSectionsFor`) and a right content pane — a page-title block (`SETTINGS_PANES`'
 * label/description) above a single `role="tabpanel"` scroll column that
 * conditionally renders exactly one section's content at a time (never
 * CSS-hidden — see `ProviderSettings`' `<ConsentDialog>` top-layer hazard
 * note at its own definition below). `filterSettingsPanes` narrows the rail
 * to a search query (pure, keyword-indexed by `SETTINGS_SEARCH_INDEX`);
 * R16's original five sections were re-homed under the pane conditionals
 * verbatim; Updates folds into the About pane alongside a static identity
 * block and acknowledgements; Environment (P7.8) is the read-only
 * telemetry/repo-map status surface, data-sourced exactly like MCP above
 * (per-tab host data, not the settings-store snapshot). Permissions (split
 * out of the old combined Tools & Permissions pane by W2) renders
 * `PermissionsEditor` (P7.16 §4.1/W3): rules grouped by exact tool name, a
 * manual-add form routed through the same sanitized `buildAlwaysAllowRule`
 * the permission modal uses — see that component's own doc comment.
 *
 * CUSTODY (design §1 invariant, extended by slice 2.5 to OAuth tokens): this
 * component NEVER receives a decrypted secret/token value —
 * `SettingsSnapshot.secrets` is always `SecretStatus[]` (key/set/source/tier
 * only, shared/settings.ts, frozen 2.2.1/2.5.1), and the OAuth sign-in flow
 * carries only a `providerId` in either direction (settings-store's
 * `oauthStart`/`oauthCancel` — see its own CUSTODY note). The API-key
 * `<input>` is write-only: `secretFieldReducer` clears it back to `""` the
 * instant a value is submitted (success, plain refusal, OR parked for
 * consent — the value that survives a consent retry lives in
 * settings-store's `pendingConsent`, not in this component's own state), so
 * a stored secret is never echoed back into a rendered field.
 *
 * PROVIDER SELECTION (W12, replacing slice 2.5 §5's singleton
 * `<select>`): the ConnectionDrawer's template `<select>` is populated from
 * `snapshot.catalog` (optional/absent = empty). `shouldShowBaseUrlField`
 * treats "no selection" and the catalog's own `custom`/needsBaseUrl entry as
 * the SAME "needs a base URL" case — deliberately not hardcoding the
 * `"custom"` id string so the renderer stays data-driven off the frozen
 * `needsBaseUrl` flag alone.
 *
 * MCP status row (slice 3.2, design/slice-3.2-cut.md §5.1/§6, task 3.2.4):
 * status display only — a server-management UI is explicitly NOT in v1. MCP
 * status is per-tab data (each tab's host process owns its own McpManager,
 * design §2/§4.2) living on that tab's `DesktopState.mcpServers` (store.ts),
 * NOT on the settings-store snapshot above. `SettingsDialog`/`SettingsScreen`
 * are mounted by App.tsx as a SIBLING of the active tab's subtree (outside its
 * `<TabContext.Provider>`) — so unlike the migrated per-tab components
 * (`useTabStore`/`tab-context.tsx`), `useMcpServers` receives the selected
 * runtime tab id and subscribes to its store via `tabRegistry`.
 */
import { AccentPicker } from "./AccentPicker.js";
import { ACCENT_KEY, applyAccent, type Accent } from "../accent.js";
import { useCallback, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type SVGProps } from "react";
import { useStore } from "zustand";
import type { McpServerStatus, TelemetryStatus } from "@anycode/core";
import type {
  CatalogSummary,
  CatalogSummaryEntry,
  CustomProviderRecord,
  ProviderConnection,
  ProviderTransportId,
  SecretKey,
  SecretSource,
  SecretStatus,
  SecretTier,
  SettingsPatch,
  SettingsSnapshot,
} from "../../../shared/settings.js";
import type { UpdateStatus } from "../../../shared/updates.js";
import { SESSION_LIMIT_RANGES, type SessionLimitsSettings } from "../../../shared/session-limits.js";
import type {
  CustomProviderCreateRequest,
  CustomProviderMutationReason,
  FetchModelsFailureReason,
} from "../anycode-window.js";
import type { WireEnvStatus, WireRepoMapStatus } from "../../../shared/protocol.js";
import { useSettingsStore, type SettingsStoreApi } from "../settings-store.js";
import { applyThemePreference } from "../theme.js";
import { dismissUpdateBanner, isUpdateBannerDismissed, readDismissedUpdateBanner } from "../update-dismissal.js";
import { tabRegistry } from "../tab-registry.js";
import { useTabsStore } from "../tabs-store.js";
import { CodexEnginePane } from "./CodexEnginePane.js";
import { ClaudeEnginePane } from "./ClaudeEnginePane.js";
import { ClaudeContextWindowSection } from "./ClaudeContextWindowSection.js";
import { ConnectionDrawer } from "./ConnectionDrawer.js";
import { useProviderQuotaPoll } from "../provider-quota-poll.js";
import { ProxyProfilesPane } from "./ProxyProfilesPane.js";
import { ProxyRefPicker } from "./ProxyRefPicker.js";
import { ConnectionTile, connectionCredentialKey, connectionDisplayName, connectionSecretKey } from "./ConnectionTile.js";
import { ConsentDialog } from "./ConsentDialog.js";
import { PermissionsEditor } from "./PermissionsEditor.js";
import { BrowserAccessDefaultSection } from "./BrowserAccessDefaultSection.js";
import { TrustedBinariesSection } from "./TrustedBinariesSection.js";
import { TrustedFoldersSection } from "./TrustedFoldersSection.js";
import { McpServersPane } from "./McpServersPane.js";
import { LanguageServersPane } from "./LanguageServersPane.js";
import { SettingsPaneBoundary } from "./SettingsPaneBoundary.js";
import { SessionsApiPane } from "./SessionsApiPane.js";
import { SESSIONS_API_DESCRIPTION, SESSIONS_API_LABEL } from "./sessions-api-model.js";
import { SkillsPane } from "./SkillsPane.js";
import { SubagentsPane } from "./SubagentsPane.js";
import { RolesPane } from "./RolesPane.js";
import { PluginsPane } from "./PluginsPane.js";
import { ScopeDropdown } from "./ScopeSwitcher.js";
import {
  countLabel,
  mcpStatusActive,
  resolveScopeSelection,
  scopeHintFor,
  USER_SCOPE,
  type ScopeSelection,
} from "./scope-model.js";
import type { ScopeWorkspaceEntry, ScopeWorkspacesListResult } from "../../../shared/scope-workspaces.js";
import { ProfilePane } from "./ProfilePane.js";
import { VisionPane } from "./VisionPane.js";
import { KeyboardShortcutsPane } from "./KeyboardShortcutsPane.js";
import { BrandMark, Check, Chevron, Code, Cube, FileIcon, Gear, Globe, ImageIcon, Info, Keyboard, Lightning, Package, Person, Plug, Plus, Robot, Route, Search, ServerStack, Sliders, Sparkle, Terminal, X } from "./icons.js";
import { nextRovingIndex } from "./ModeMenu.js";
import { parseSettingsPaneSelection, type SettingsPaneRequest } from "./settings-extensions-navigation.js";
import { SETTINGS_ADD_CONNECTION_EVENT, SETTINGS_SELECT_PANE_EVENT } from "../slash-menu.js";
import { readTurnNotifyEnabled, TURN_NOTIFY_KEY } from "../notifications.js";
import { applyDensity, DENSITY_KEY, readDensity, type Density } from "../density.js";
import "../settings.css";

const API_KEY_ENV_VAR = "ANYCODE_API_KEY";

/** the output-ceiling env rung — same local-literal convention as `API_KEY_ENV_VAR` above (renderer modules don't import main). */
const ENV_MAX_OUTPUT_TOKENS = "ANYCODE_MAX_OUTPUT_TOKENS";

export type SettingsPaneId = "profile" | "provider" | "codex" | "claude" | "permissions" | "tools" | "vision" | "network" | "mcp" | "language-servers" | "skills" | "subagents" | "roles" | "plugins" | "sessions-api" | "environment" | "appearance" | "shortcuts" | "about" | "experimental";

type SettingsIcon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * Exported for SettingsScreen.test.ts (R4/P7.8/P7.16: pins the nav-rail's
 * data-driven pane list). P7.16 W2 (design/slice-P7.16-cut.md §3 table)
 * splits Permissions out of the old "Tools & Permissions" pane into its own
 * rail row, and grows every entry an `icon` (rail glyph) plus a one-line
 * `description` (the right pane's page-title subhead) — the rail stays the
 * single data-driven source for the tablist, the page-title block, AND the
 * search index below. P7.22/F19 W3 (design/slice-P7.22-cut.md §2-D7) inserts
 * "profile" FIRST (ref places Profile at the top of Personal) — the default
 * `requestedPane` initial value stays "provider", unrelated to array order.
 * P7.24/F20 W3 (design/slice-P7.24-cut.md §1.4) inserts "shortcuts" between
 * Appearance and About, mirroring the ref's Personal-section grouping.
 * slice E2a inserts "vision" between Tools and Network — the
 * fallback-recognizer pane belongs next to the other cross-cutting run-time
 * knobs, not among the per-provider connection panes.
 */
/**
 * the rail groups these panes into five sections (`SETTINGS_SECTIONS`).
 * Entries are contiguous by section, so the flat array order is the rail order.
 */
export type SettingsSectionId = "general" | "models" | "agent" | "integrations" | "system";

export const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
  { id: "general", label: "General" },
  { id: "models", label: "Models & providers" },
  { id: "agent", label: "Agent" },
  { id: "integrations", label: "Tools & integrations" },
  { id: "system", label: "System" },
];

export const SETTINGS_PANES: ReadonlyArray<{ id: SettingsPaneId; section: SettingsSectionId; label: string; description: string; icon: SettingsIcon }> = [
  { id: "profile", section: "general", label: "Profile", description: "Your usage stats from local telemetry.", icon: Person },
  { id: "appearance", section: "general", label: "Appearance", description: "Theme, density, and notification preferences.", icon: Sliders },
  { id: "shortcuts", section: "general", label: "Keyboard shortcuts", description: "View and customize keyboard shortcuts.", icon: Keyboard },
  { id: "about", section: "general", label: "About", description: "App identity, updates, and acknowledgements.", icon: BrandMark },
  { id: "provider", section: "models", label: "Provider", description: "Choose a provider, model, and credentials.", icon: Gear },
  { id: "codex", section: "models", label: "Codex", description: "Discover, verify, and sign in to the Codex agent engine.", icon: Cube },
  { id: "claude", section: "models", label: "Claude", description: "Discover and verify the Claude Code agent engine.", icon: Sparkle },
  {
    id: "vision", section: "models",
    label: "Vision",
    description: "The fallback model that answers what an image shows for a model that can't see.",
    icon: ImageIcon,
  },
  { id: "permissions", section: "agent", label: "Permissions", description: "Rules that let tools run without asking.", icon: Check },
  { id: "tools", section: "agent", label: "Tools", description: "Concurrency, stall timeout, and turn limits.", icon: Terminal },
  {
    id: "skills", section: "agent",
    label: "Skills",
    description: "Manage workspace and user skills. Enabled skills can be referenced in chat with $skill-name.",
    icon: FileIcon,
  },
  {
    id: "subagents", section: "agent",
    label: "Subagents",
    description: "Manage built-in, workspace, and user subagent profiles used by the Agent tool.",
    icon: Robot,
  },
  {
    // §3.9 (part B): orchestration roles (planner/executor/
    // reviewer/explore/orchestrator route chains + parallel-children cap).
    id: "roles", section: "agent",
    label: "Roles",
    description:
      "Which engine or connection each orchestration role runs on, with ordered fallbacks. The optional Max parallel children limit applies to every role. Changes apply to new spawns.",
    icon: Route,
  },
  { id: "mcp", section: "integrations", label: "MCP", description: "Manage MCP servers for this project and your user profile.", icon: ServerStack },
  {
    // language servers (catalog, PATH detection, one-click
    // enable, custom entries) — right after MCP, the other server kind.
    id: "language-servers", section: "integrations",
    label: "Language servers",
    description: "Language servers for completions, diagnostics, and go-to-definition.",
    icon: Code,
  },
  {
    id: "plugins", section: "integrations",
    label: "Plugins",
    description: "Install, update, and manage plugins — skills, agents, workflows, and MCP servers shipped as packages.",
    icon: Package,
  },
  {
    // the Sessions API (local MCP for external agents) — right after
    // Plugins, the other "connect something outside the app" surface.
    id: "sessions-api", section: "integrations",
    label: SESSIONS_API_LABEL,
    description: SESSIONS_API_DESCRIPTION,
    icon: Plug,
  },
  {
    id: "network", section: "system",
    label: "Network",
    description: "Named proxy profiles, and the proxy this app uses by default.",
    icon: Globe,
  },
  { id: "environment", section: "system", label: "Environment", description: "Telemetry and repo-map status for this workspace.", icon: Info },
  { id: "experimental", section: "system", label: "Experimental", description: "Opt-in features for new sessions.", icon: Lightning },
];

/**
 * the visible panes grouped under their section, in
 * `SETTINGS_SECTIONS` order, keeping `SETTINGS_PANES` order inside each group.
 * Sections with no visible pane are omitted (the search narrows the rail).
 */
export function settingsSectionsFor(
  visiblePaneIds: readonly SettingsPaneId[],
): Array<{ id: SettingsSectionId; label: string; panes: Array<(typeof SETTINGS_PANES)[number]> }> {
  return SETTINGS_SECTIONS.map((section) => ({
    ...section,
    panes: SETTINGS_PANES.filter((pane) => pane.section === section.id && visiblePaneIds.includes(pane.id)),
  })).filter((section) => section.panes.length > 0);
}

/**
 * Static keyword index behind the rail search (design §3 "Search settings,
 * v1, honest scope"): a per-pane keyword bag, NOT a full-text field index —
 * `filterSettingsPanes` matches only a pane's label + this list, never the
 * content actually rendered inside the pane.
 */
export const SETTINGS_SEARCH_INDEX: Record<SettingsPaneId, readonly string[]> = {
  profile: ["profile", "usage", "stats", "tokens", "streak", "heatmap"],
  provider: ["api key", "model", "base url", "oauth", "sign in", "credentials"],
  codex: ["codex", "agent", "engine", "sign in", "chatgpt", "cli", "binary", "install", "update", "proxy"],
  claude: ["claude", "agent", "engine", "sign in", "anthropic", "cli", "binary", "proxy"],
  permissions: ["always allow", "rules", "bash", "pattern", "tool", "trusted", "binary", "consent", "security"],
  tools: ["concurrency", "stall timeout", "max turns", "tool", "tabs", "tab limit", "child sessions", "capacity"],
  vision: ["image", "images", "vision", "recognizer", "screenshot", "picture", "attachment", "inspect", "blind model"],
  network: ["proxy", "network", "system proxy", "no proxy", "authentication", "check connection"],
  mcp: ["mcp", "server", "status"],
  "language-servers": ["lsp", "language server", "completion", "diagnostics", "gopls", "pyright", "typescript", "clangd", "rust-analyzer"],
  skills: ["skill", "skills", "import", "enable"],
  subagents: ["agent", "agents", "subagent", "subagents", "persona", "agent_type", "built-in"],
  roles: ["role", "roles", "orchestrate", "orchestration", "planner", "executor", "reviewer", "fallback", "children"],
  plugins: ["plugin", "plugins", "extension", "update", "install", "marketplace", "official", "third-party"],
  "sessions-api": ["sessions api", "communication", "mcp", "external agent", "claude code", "codex", "supervisor", "send message", "token", "local server"],
  environment: ["telemetry", "repo map", "environment"],
  experimental: ["code mode", "repl"],
  appearance: ["theme", "density", "notifications", "dark", "light", "compact"],
  shortcuts: ["shortcut", "shortcuts", "keyboard", "keybinding", "hotkey", "combo", "record"],
  about: ["version", "update", "acknowledgements", "license"],
};

/**
 * Rail filter (pure — design §3): case-insensitive substring over each
 * pane's label + its `SETTINGS_SEARCH_INDEX` keywords. Empty/whitespace-only
 * query returns every pane id in `SETTINGS_PANES` order (the "all panes"
 * default); a query matching nothing returns `[]` — rendered by the rail as
 * a "No matching settings" empty state, not a special sentinel here.
 */
export function filterSettingsPanes(query: string): SettingsPaneId[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return SETTINGS_PANES.map((pane) => pane.id);
  }
  return SETTINGS_PANES.filter((pane) => {
    if (pane.label.toLowerCase().includes(needle)) {
      return true;
    }
    return SETTINGS_SEARCH_INDEX[pane.id].some((keyword) => keyword.toLowerCase().includes(needle));
  }).map((pane) => pane.id);
}

// ── pure helpers (unit-tested directly — see SettingsScreen.test.ts) ──

export type SecretFieldAction = { type: "change"; value: string } | { type: "submitted" };

/**
 * Reducer backing the masked API-key `<input>`. CUSTODY: `"submitted"`
 * always resets to `""` regardless of what happens next (success / plain
 * refusal / parked-for-consent) — the field itself never holds a value any
 * longer than it takes the user to click Save, and it never re-populates
 * from a `SecretStatus` (which structurally has no value to populate from).
 */
export function secretFieldReducer(state: string, action: SecretFieldAction): string {
  switch (action.type) {
    case "change":
      return action.value;
    case "submitted":
      return "";
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

const TIER_LABEL: Record<SecretStatus["tier"], string> = {
  not_checked: "Checked when saving a key",
  os_encrypted: "OS keychain",
  obfuscated: "obfuscated (weak)",
  plaintext: "plain text (weak)",
  // "stored · unavailable" left the user guessing WHAT was unavailable.
  unavailable: "OS keychain unavailable",
};

const SOURCE_LABEL: Record<SecretSource, string> = {
  env: "environment variable",
  vault: "stored",
  plaintext: "stored",
  none: "not set",
};

/** Badge text + tone for a `SecretStatus` — never takes a plaintext value, only the status (design §1). */
export function describeSecretStatus(status: SecretStatus): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!status.set) {
    return { text: "Not set", tone: "muted" };
  }
  const tone: "ok" | "warn" = status.source === "env" || status.tier === "os_encrypted" ? "ok" : "warn";
  return { text: `${SOURCE_LABEL[status.source]} · ${TIER_LABEL[status.tier]}`, tone };
}

/* */
export function isEnvOverridden(envOverrides: readonly string[], envVarName: string): boolean {
  return envOverrides.includes(envVarName);
}

/** Text-input -> `number | undefined`, tolerant of blank/garbage input (garbage -> undefined, main's zod is still the final validator). */
export function parseOptionalInt(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === "") {
    return undefined;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

/** Same blank-omission convention the retired v1 provider patch used, for the `tools` mirror fields. */
export function buildToolsPatch(
  concurrencyText: string,
  stallTimeoutText: string,
  maxTurnsText = "",
  subagentMaxTurnsText = "",
  maxRetriesText = "",
  networkRetryBudgetText = "",
  adaptiveTurnBudget?: boolean,
  networkWaitText = "",
  subagentContextWindowText = "",
): SettingsPatch {
  const tools: {
    concurrency?: number;
    stallTimeoutMs?: number;
    maxTurns?: number;
    subagentMaxTurns?: number;
    subagentContextWindowTokens?: number;
    maxRetries?: number;
    networkRetryBudgetMs?: number;
    networkWaitMaxMs?: number;
    adaptiveTurnBudget?: boolean;
  } = {};
  const concurrency = parseOptionalInt(concurrencyText);
  const stallTimeoutMs = parseOptionalInt(stallTimeoutText);
  const maxTurns = maxTurnsText.trim() === "" ? undefined : Number(maxTurnsText);
  const subagentMaxTurns = subagentMaxTurnsText.trim() === "" ? undefined : Number(subagentMaxTurnsText);
  // provider retry knobs, mirrors of
  // ANYCODE_MAX_RETRIES / ANYCODE_NETWORK_RETRY_BUDGET_MS (env > settings).
  const maxRetries = parseOptionalInt(maxRetriesText);
  const networkRetryBudgetMs = parseOptionalInt(networkRetryBudgetText);
  if (concurrency !== undefined) {
    tools.concurrency = concurrency;
  }
  if (stallTimeoutMs !== undefined) {
    tools.stallTimeoutMs = stallTimeoutMs;
  }
  if (maxTurns !== undefined) tools.maxTurns = maxTurns;
  if (subagentMaxTurns !== undefined) tools.subagentMaxTurns = subagentMaxTurns;
  if (subagentContextWindowText.trim() !== "") tools.subagentContextWindowTokens = Number(subagentContextWindowText);
  if (maxRetries !== undefined) tools.maxRetries = maxRetries;
  if (networkRetryBudgetMs !== undefined) tools.networkRetryBudgetMs = networkRetryBudgetMs;
  // ANYCODE_NETWORK_WAIT_MAX_MS mirror (blank = default).
  const networkWaitMaxMs = parseOptionalInt(networkWaitText);
  if (networkWaitMaxMs !== undefined) tools.networkWaitMaxMs = networkWaitMaxMs;
  // undefined = the user never touched the toggle and the setting is
  // absent, so nothing is written (absent stays absent).
  if (adaptiveTurnBudget !== undefined) tools.adaptiveTurnBudget = adaptiveTurnBudget;
  return { tools };
}

// ── sessionLimits (slice 2) ──

export type SessionLimitsPatchResult = { patch: { sessionLimits?: SessionLimitsSettings } } | { error: string };

/**
 * Strict: every NON-BLANK field must be a plain integer within range, or the
 * whole save is refused with a field-naming error. Blank = omit (default).
 */
export function buildSessionLimitsPatch(
  maxTabsText: string,
  perParentText: string,
  globalText: string,
  agentText = "",
): SessionLimitsPatchResult {
  const fields: Array<[keyof SessionLimitsSettings, string, string, { readonly min: number; readonly max: number }]> = [
    ["agentActiveTabsMax", "Active agent-opened tabs", agentText, SESSION_LIMIT_RANGES.agentActiveTabsMax],
    ["maxTabs", "Maximum open tabs", maxTabsText, SESSION_LIMIT_RANGES.maxTabs],
    ["childSessionsPerParentMax", "Child sessions per parent", perParentText, SESSION_LIMIT_RANGES.childSessionsPerParentMax],
    ["childSessionsGlobalMax", "Child sessions app-wide", globalText, SESSION_LIMIT_RANGES.childSessionsGlobalMax],
  ];
  const out: SessionLimitsSettings = {};
  for (const [key, label, text, range] of fields) {
    const trimmed = text.trim();
    if (trimmed === "") continue;
    if (!/^-?\d+$/.test(trimmed)) return { error: `${label}: enter a whole number.` };
    const n = Number(trimmed);
    if (n < range.min || n > range.max) return { error: `${label}: must be between ${range.min} and ${range.max}.` };
    out[key] = n;
  }
  return { patch: { sessionLimits: out } };
}

// ── provider-section v2 pure helpers (slice 2.5 §5; reused by ConnectionDrawer/ConnectionTile, W12) ──

/** Looks up the catalog entry matching the currently selected provider id; `undefined` for an empty/absent id, an empty catalog, or an id with no match (all three fold into the same legacy/custom fallback below). */
export function selectProviderEntry(catalog: CatalogSummary, id: string | undefined): CatalogSummaryEntry | undefined {
  if (!id) {
    return undefined;
  }
  return catalog.find((entry) => entry.id === id);
}

/**
 * Whether the baseUrl field should render (design §5 point 2): only the
 * catalog's `custom` entry needs one (`needsBaseUrl`), and "no selection"
 * (legacy, or no catalog at all) is byte-for-byte that same custom/legacy

 */
export function shouldShowBaseUrlField(selectedEntry: CatalogSummaryEntry | undefined): boolean {
  return !selectedEntry || selectedEntry.needsBaseUrl === true;
}

/** Every transport this build knows how to speak — the "custom"/no-selection option set (W5). */
const ALL_TRANSPORTS: ProviderTransportId[] = ["anthropic-messages", "openai-chat-completions", "openai-responses"];

export const TRANSPORT_LABEL: Record<ProviderTransportId, string> = {
  "anthropic-messages": "Anthropic Messages",
  "openai-chat-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
};

/**
 * Options the transport `<select>` offers (W5, deliberately disposable
 * — W12 absorbs this into a drawer): a catalog entry restricts to its own
 * `supportedTransports` (the `custom` entry itself now declares all three, so
 * it naturally falls out of this same rule — no special-casing needed);
 * "no selection" (legacy, or no catalog at all) offers all three, same
 * "no selection ≡ custom" fold `shouldShowBaseUrlField` uses. NOT keyed off
 * `needsBaseUrl` — `vllm` also needsBaseUrl but must stay restricted to its
 * own (narrower) supportedTransports, unlike custom.
 */
export function transportOptions(selectedEntry: CatalogSummaryEntry | undefined): ProviderTransportId[] {
  return selectedEntry?.supportedTransports ?? ALL_TRANSPORTS;
}

// ── custom model-provider pure helpers (owner-decision #6, cut §9.2) ──
//
// `CustomProviderBridge`'s request/result shapes mirror main/provider-ipc.ts's
// handle* functions structurally (that module owns the actual CRUD/fetch
// logic + the URL/redirect/body-cap threat model; this file only renders and
// never re-implements any of it). The request/result/reason types are
// imported from the frozen ambient `anycode-window.d.ts` (already the single
// declared shape of `window.anycode.customProvider` — preload/index.ts mirrors
// the same shapes by contract, per that file's own header), and
// `CustomProviderBridge` below is a structural alias of the ambient bridge
// itself rather than a hand-copied interface — either kind of drift between
// this file and the ambient type now fails typecheck instead of compiling
// silently past a stale local copy.

export type CustomProviderBridge = Window["anycode"]["customProvider"];

const CUSTOM_PROVIDER_KIND_LABEL: Record<CustomProviderRecord["kind"], string> = {
  "openai-compatible": "OpenAI-compatible (Chat Completions)",
  openai: "OpenAI (Responses)",
  anthropic: "Anthropic Messages",
};

export function customProviderKindLabel(kind: CustomProviderRecord["kind"]): string {
  return CUSTOM_PROVIDER_KIND_LABEL[kind];
}

/** List-row summary line for one saved custom provider — never renders a key (there is none to render, custody by construction). */
export function describeCustomProvider(record: CustomProviderRecord): string {
  const count = record.models.length;
  const modelsText = count === 0 ? "no models selected" : count === 1 ? "1 model" : `${count} models`;
  return `${record.baseUrl} · ${modelsText}`;
}

const CUSTOM_PROVIDER_MUTATION_ERROR_TEXT: Record<CustomProviderMutationReason, string> = {
  invalid: "Check the name, base URL, and API key and try again.",
  read_only: "Settings are read-only (a newer version wrote settings.json) — nothing was saved.",
  not_found: "That custom provider no longer exists.",
  // FX3-L1 G-A origin-rebind guard: main refuses a cross-origin baseUrl
  // change unless the request re-presents the API key (the stored key is
  // bound to the origin it was entered for).
  needs_api_key: "Changing the provider's address requires re-entering its API key — nothing was saved.",
  weak_storage_needs_consent:
    "This machine has no secure keychain for storing the key — enable weak secret storage in Settings → Security, then retry Save.",
};

/** User-facing text for a refused custom-provider mutation. */
export function describeCustomProviderMutationError(reason: CustomProviderMutationReason): string {
  return CUSTOM_PROVIDER_MUTATION_ERROR_TEXT[reason];
}

const FETCH_MODELS_ERROR_TEXT: Record<FetchModelsFailureReason, string> = {
  invalid_request: "That request was invalid.",
  invalid_url: "Only https:// URLs (or http:// on localhost) are allowed.",
  redirect_blocked: "That endpoint redirected to a different address — refused for safety.",
  http_error: "The endpoint returned an error response.",
  // a 404/405 on the models route is ambiguous between two real
  // causes (the provider never implemented a model-list endpoint, or the
  // base URL is wrong) — the copy names both instead of guessing, and points
  // at the manual entry field (datalist + preset chips) that already exists.
  models_not_supported: "This provider may not publish a model list, or the base URL may be wrong — enter the model id manually instead.",
  response_too_large: "The endpoint's response was too large.",
  timeout: "The endpoint did not respond in time.",
  network_error: "Could not reach that endpoint.",
  invalid_response: "The endpoint's response wasn't a recognizable models list.",
  // Z.AI's anthropic-compat /v1/models reports auth failures as
  // HTTP 200 + {"success":false,"code":...} — name the likely cause instead of
  // letting it read as an empty success or a generic broken endpoint.
  error_payload: "The endpoint returned an error inside a 200 response — most likely the API key was rejected; check the key.",
  // a well-formed empty list is its own honest outcome, not a silent
  // success: the endpoint answered but listed zero models.
  empty_models: "The endpoint returned an empty model list — check the API key or plan, or enter the model id manually.",
  // a manually entered model id cannot be persisted because the
  // settings file is (or a newer-version file leaves it) read-only.
  read_only: "This settings file is read-only, so the model list can't be saved.",
  stale_fetch: "The connection, key or proxy changed during fetching. Your model selections are kept; fetch again.",
};

/** User-facing text for a failed `/v1/models` fetch. */
export function describeFetchModelsError(reason: FetchModelsFailureReason): string {
  return FETCH_MODELS_ERROR_TEXT[reason];
}

/** Toggles `id` in a checkbox-list selection, preserving the existing order. */
export function toggleSelectedModel(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((m) => m !== id) : [...selected, id];
}

/**
 * "Label (optional)" is a second name for the same new custom provider in the
 * first-run flow — hide it there until the connection exists (then it names
 * the saved connection). Full-form and catalog flows keep it.
 */
export function showConnectionLabelField(simplified: boolean, isNewCustomEndpoint: boolean, created: boolean): boolean {
  return !(simplified && isNewCustomEndpoint && !created);
}

/**
 * Rows of the "Models to show in the selector" list. The list is the union of
 * what the endpoint returned, what is already curated, and the connection's
 * CURRENT model — the last one is the whole point: a saved model the endpoint
 * no longer returns still has to appear, ticked, instead of an all-empty list.
 */
export function mergeCurationModelIds(
  fetched: readonly string[],
  curated: readonly string[],
  current: string,
): string[] {
  const ids = [...curated, ...fetched];
  if (current.trim() !== "") ids.push(current.trim());
  return [...new Set(ids)];
}

/**
 * Shapes the create-request payload from the form's local state, or
 * `undefined` when a required field is blank — a client-side gate before the
 * IPC round-trip (main's zod schema is still the final validator, same
 * "belt and suspenders" relationship `buildToolsPatch` has with its own
 * server-side counterpart).
 *
 * a record must be EITHER keyed (a non-empty `apiKey`) OR explicitly
 * keyless (`noAuth` — a local server with no auth); one with neither is
 * refused (`undefined`). A non-empty key is AUTHORITATIVE: it always wins over
 * the flag and is the single field the key crosses on (mirrors main's own
 * rule), so a keyed request never also carries `authOptional`.
 */
export function buildCustomProviderCreateRequest(input: {
  name: string;
  baseUrl: string;
  kind: CustomProviderRecord["kind"];
  apiKey: string;
  /** The "This endpoint doesn't need an API key" checkbox. */
  noAuth?: boolean;
  selectedModels: readonly string[];
}): CustomProviderCreateRequest | undefined {
  const name = input.name.trim();
  const baseUrl = input.baseUrl.trim();
  const apiKey = input.apiKey.trim();
  if (name === "" || baseUrl === "") {
    return undefined;
  }
  const hasKey = apiKey !== "";
  if (!hasKey && input.noAuth !== true) {
    return undefined;
  }
  return {
    name,
    baseUrl,
    kind: input.kind,
    models: [...input.selectedModels],
    ...(hasKey ? { apiKey } : { authOptional: true }),
  };
}

// ── kind → transport mirrors of main/host-env.ts's `customKindDefaultTransport`
// / `customSupportedTransports` (value-only, no import — the renderer never
// pulls a main module; kept in sync by contract, same precedent as
// `connectionSecretKey`). Used to synthesize catalog-summary entries for saved
// custom records so they appear in the ConnectionDrawer's provider
// picker with the right transport constraints. ──

export const CUSTOM_KIND_DEFAULT_TRANSPORT: Record<CustomProviderRecord["kind"], ProviderTransportId> = {
  "openai-compatible": "openai-chat-completions",
  openai: "openai-responses",
  anthropic: "anthropic-messages",
};

const CUSTOM_KIND_SUPPORTED_TRANSPORTS: Record<CustomProviderRecord["kind"], ProviderTransportId[]> = {
  "openai-compatible": ["openai-chat-completions", "openai-responses"],
  openai: ["openai-responses", "openai-chat-completions"],
  anthropic: ["anthropic-messages"],
};

/**
 * Synthesizes a `CatalogSummaryEntry` per saved custom-provider record
 * so the ConnectionDrawer's provider `<select>` can offer them as first-class
 * selectable providers alongside the builtin catalog — the ONLY missing link
 * that kept a `custom:<id>` connection un-creatable from the UI (the host
 * runtime already routes custom ids everywhere else). Deliberately NOT flagged
 * `isCustom` (that flag drives the drawer's NEW-endpoint create form, which a
 * concrete record must never re-trigger) and NOT `needsBaseUrl` (a record's
 * baseUrl is fixed on the record, not editable through a connection field). A
 * keyless record carries `authOptional` so the tile/drawer never nag it for a
 * credential.
 */
export function customProviderCatalogEntries(
  records: readonly CustomProviderRecord[],
): CatalogSummaryEntry[] {
  return records.map((record) => ({
    id: record.id,
    name: record.name,
    authKind: "api_key" as const,
    models: record.models.map((id) => ({ id })),
    defaultTransport: CUSTOM_KIND_DEFAULT_TRANSPORT[record.kind],
    supportedTransports: CUSTOM_KIND_SUPPORTED_TRANSPORTS[record.kind],
    // GitHub #41 review: the record's own endpoint under the same key the
    // builtin summary uses, so the drawer can tell when a `custom:<id>`
    // connection's base URL normalises onto a BUILTIN catalog entry — there
    // core's replay gate resolves the provider by base URL and the entry's
    // own flag governs, making the connection override inert.
    ...(record.baseUrl === "" ? {} : { catalogBaseUrl: record.baseUrl }),
    ...(record.authOptional === true ? { authOptional: true } : {}),
  }));
}

/**
 * Whether a native `<dialog>`'s `cancel` (Escape) originated on THAT dialog
 * itself (item 4). React's synthetic event system propagates the
 * non-bubbling native `cancel` up the REACT tree, so a nested drawer's Escape
 * otherwise also fires an ancestor dialog's `onCancel` (closing Settings from
 * under the drawer). Every dialog's `onCancel` gates its close on this so it
 * acts only for its OWN cancel. Structural (target/currentTarget only) so it is
 * directly unit-testable in this package's jsdom-free vitest config.
 */
export function isOwnDialogCancel(event: { target: EventTarget | null; currentTarget: EventTarget }): boolean {
  return event.target === event.currentTarget;
}

// ── auto-updater pure helpers (slice 2.6 §6) ──

/** Update status and accessible download progress. */
export function UpdateProgressStatus({ status }: { status: UpdateStatus }) {
  const percent = status.kind === "downloading" ? normalizeUpdatePercent(status.percent) : 0;
  return (
    <div className="settings-update-progress">
      <span className="settings-update-status">{updateStatusText(status)}</span>
      {status.kind === "downloading" ? (
        <div
          className="settings-update-progress-track"
          role="progressbar"
          aria-label="Update download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className="settings-update-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      ) : <div className="settings-update-progress-track settings-update-progress-placeholder" aria-hidden="true" />}
    </div>
  );
}

/** Human-readable status line for the Updates section / global banner — renders only what `UpdateStatus` already carries (version/percent/message), never anything else. */
export function updateStatusText(status: UpdateStatus): string {
  switch (status.kind) {
    case "idle":
      return "";
    case "checking":
      return "Checking for updates…";
    case "available":
      // defect 2: darwin has no Developer ID yet — an honest message
      // instead of implying an in-app download/install is possible.
      return status.manualOnly
        ? `Update v${status.version} available — download from GitHub Releases.`
        : `Update v${status.version} available.`;
    case "downloading": {
      const sizes = validUpdateSizes(status.transferred, status.total);
      const sizeText = sizes
        ? ` (${(sizes.transferred / 1048576).toFixed(1)} / ${(sizes.total / 1048576).toFixed(1)} MB)`
        : "";
      return `Downloading update… ${normalizeUpdatePercent(status.percent)}%${sizeText}`;
    }
    case "downloaded":
      return `Update v${status.version} downloaded — restart to install.`;
    case "not-available":
      return "You're up to date.";
    case "error":
      return `Update check failed: ${status.message}`;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

/** Whether the compact global banner (rendered by `SettingsDialog` even while closed) should show at all — only the two states worth surfacing unprompted (design §6: "non-intrusive"). */
export function shouldShowUpdateBanner(status: UpdateStatus): boolean {
  return status.kind === "available" || status.kind === "downloaded";
}

/**
 * defect 2: whether a status should render the darwin
 * honest-manual-path action (a GitHub Releases link) instead of the normal
 * in-app Download button. Only ever true for `available`; `downloaded` never
 * carries `manualOnly` because `download()` itself refuses `manual_only` on
 * darwin (main/updater.ts), so that state is structurally unreachable there.
 * Deliberately a plain `boolean` (not a `status is …` type predicate) —
 * TypeScript would otherwise narrow the ELSE branch of a ternary using this
 * to exclude EVERY `available` value (manualOnly true or false alike), not
 * just the manual-only ones; call sites re-check `status.kind === "available"`
 * themselves wherever they need the narrowed `version` field.
 */
export function showsManualUpdateLink(status: UpdateStatus): boolean {
  return status.kind === "available" && status.manualOnly === true;
}

/**
 * whether the About pane should render the running app's
 * version line — extracted into a pure, exported gate (same pattern as
 * `shouldShowUpdateBanner`/`showsManualUpdateLink` above) because this
 * package's tests run with no DOM/jsdom (SettingsScreen.test.ts's own
 * docstring), so this is the level at which "present -> renders, absent ->
 * does not render" is directly assertable. `appVersion` is absent whenever
 * main's `SettingsIpcDeps.getAppVersion` isn't supplied (settings-ipc.ts).
 */
export function shouldShowAppVersion(snapshot: Pick<SettingsSnapshot, "appVersion">): boolean {
  return snapshot.appVersion !== undefined;
}

export type McpRowKind = "running" | "completed" | "failed" | "idle";

/**
 * Presentation mapping for one MCP server row (slice R16): the R14 substatus
 * kind driving the row's glyph cell + the human detail string: connected ->
 * tool count (singular/plural, with an honest "truncated" marker when caps
 * dropped tools), failed -> the server's own error (bare "failed" fallback),
 * connecting/closed -> the state word.
 */
export function describeMcpServer(server: McpServerStatus): { kind: McpRowKind; detail: string } {
  switch (server.state) {
    case "connecting":
      return { kind: "running", detail: "connecting…" };
    case "connected": {
      const tools = `${server.toolCount} tool${server.toolCount === 1 ? "" : "s"}`;
      return { kind: "completed", detail: server.toolsTruncated ? `${tools} · truncated` : tools };
    }
    case "failed":
      return { kind: "failed", detail: server.error ?? "failed" };
    case "closed":
      return { kind: "idle", detail: "closed" };
    default: {
      const exhaustive: never = server.state;
      return exhaustive;
    }
  }
}

/** Bespoke OAuth-flavoured status text ("Signed in"/"Not signed in") built from `SecretStatus` alone — same custody shape as `describeSecretStatus`, never a token. */
export function describeOAuthStatus(status: SecretStatus | undefined): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!status || !status.set) {
    return { text: "Not signed in", tone: "muted" };
  }
  const tone: "ok" | "warn" = status.source === "env" || status.tier === "os_encrypted" ? "ok" : "warn";
  return { text: "Signed in", tone };
}

/**
 * Environment pane text (slice P7.8, design slice-P7.8-cut.md §3.5): read-only
 * status + how-to-enable hint. `null` means the feature is opt-in and not
 * configured for this workspace — not an error, hence "muted" not "warn".
 */
export function describeTelemetryRow(s: TelemetryStatus | null): { text: string; tone: "ok" | "muted" | "warn" } {
  if (!s) {
    return {
      text: 'Disabled — opt-in via .anycode/config.json: { "telemetry": { "enabled": true } }',
      tone: "muted",
    };
  }
  const tone: "ok" | "warn" = s.dropped > 0 || s.lastWriteError ? "warn" : "ok";
  return { text: `Enabled — ${s.filePath} · ${s.written} written · ${s.dropped} dropped`, tone };
}

export function describeRepoMapRow(s: WireRepoMapStatus | null): { text: string; tone: "ok" | "muted" } {
  if (!s) {
    return {
      text: "Disabled — enable via ANYCODE_REPO_MAP=1 or .anycode/config.json: { \"repoMap\": { \"enabled\": true } }",
      tone: "muted",
    };
  }
  const truncatedSuffix = s.truncated ? " · truncated" : "";
  return {
    text: `Enabled — ${s.includedCount} of ${s.fileCount} files in system prompt · ~${s.maxTokens}-token budget${truncatedSuffix}`,
    tone: "ok",
  };
}

/** Subscribe to the selected runtime directly, including an inactive navigation origin. */
function useMcpServers(tabId: string | null): McpServerStatus[] {
  const tabStore = tabId ? tabRegistry.getStore(tabId) : undefined;
  return useStore(tabStore ?? emptyMcpStore, (state) => state.mcpServers);
}

const emptyMcpStore = {
  getState: () => emptyMcpState,
  getInitialState: () => emptyMcpState,
  subscribe: () => () => {},
};
const emptyMcpState = { mcpServers: [] as McpServerStatus[] };

/** Environment status follows the active tab independently of MCP navigation. */
function useActiveEnvStatus(): WireEnvStatus | null {
  const activeTabId = useStore(useTabsStore, (state) => state.activeTabId);
  const [envStatus, setEnvStatus] = useState<WireEnvStatus | null>(null);

  useEffect(() => {
    const tabStore = activeTabId ? tabRegistry.getStore(activeTabId) : undefined;
    if (!tabStore) {
      setEnvStatus(null);
      return;
    }
    setEnvStatus(tabStore.getState().envStatus);
    return tabStore.subscribe((state) => setEnvStatus(state.envStatus));
  }, [activeTabId]);

  return envStatus;
}

// ── components ──

/** The action a tile's "Replace key"/"Sign in" control resolves to for one connection (W12-FIX §1). */
export type ReplaceKeyAction =
  | { kind: "oauthStart"; providerId: string; connectionId: string }
  | { kind: "clearSecret"; key: SecretKey };

/**
 * Resolves `openReplaceKey`'s action (W12-FIX §1): an OAuth connection
 * with no stored token starts a sign-in SCOPED TO THIS CONNECTION — never a
 * provider-wide bucket guess, the custody defect this fix closes (a sign-in
 * on a non-active same-provider connection must not land on the active one's
 * credential) — one with a token clears it, and a non-oauth connection falls
 * through to the drawer's credential field (`undefined`). Exported for direct
 * testing: this package's vitest config has no jsdom (see
 * ConnectionDrawer.test.ts's docstring), so click-driven behavior is proven
 * pure-logic here and end-to-end by the live smoke script.
 */
export function resolveReplaceKeyAction(
  connection: ProviderConnection,
  catalogEntry: CatalogSummaryEntry | undefined,
  secrets: readonly SecretStatus[],
): ReplaceKeyAction | undefined {
  if (catalogEntry?.authKind !== "oauth") {
    return undefined;
  }
  const key = connectionSecretKey(connection.id, "oauth");
  const status = secrets.find((s) => s.key === key);
  if (status?.set) {
    return { kind: "clearSecret", key };
  }
  return { kind: "oauthStart", providerId: connection.providerId, connectionId: connection.id };
}

/**
 * Reaches for `window.anycode.customProvider` (owner-decision #6, cut §9.2,
 * already part of the frozen ambient `Window.anycode` type
 * (anycode-window.d.ts), so no cast is needed; resolved LAZILY (never touched
 * at module load), same discipline `settings-store.ts`'s `realBridge()` uses.
 */
function customProviderBridge(): CustomProviderBridge {
  return window.anycode.customProvider;
}

export interface CustomProvidersSectionProps {
  providers: readonly CustomProviderRecord[];
  readOnly: boolean;
  /** Called after any successful mutation so the caller can reload the snapshot (`store.getState().load()`). */
  onChanged: () => void;
  /** Injectable for tests / isolation; defaults to the real `window.anycode.customProvider`. */
  bridge?: CustomProviderBridge;
}

/**
 * Custom model-provider MANAGEMENT list (reducing's
 * add-form-bearing section): a read-only list of saved custom endpoints
 * (name/kind/baseUrl/model count) each with a Delete action, and nothing else.
 * Creating a custom endpoint now happens in the shared Add-connection drawer
 * (item 2): its "Custom endpoint…" provider option collects name/base URL/kind
 * + key (or the "no API key" checkbox) and mints BOTH the record and a
 * connection in one flow, and its model step fetches/curates the record's
 * models — so this section keeps ONLY the delete path (the sole management
 * action the old section offered for an already-saved record). It renders
 * nothing at all when there are no custom endpoints (the drawer is where you
 * add one). CUSTODY unchanged: this component never receives a decrypted key
 * (there is none to render).
 */
function CustomProvidersSection({ providers, readOnly, onChanged, bridge }: CustomProvidersSectionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function resolvedBridge(): CustomProviderBridge {
    return bridge ?? customProviderBridge();
  }

  async function remove(id: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await resolvedBridge().delete({ id });
      if (!result.ok) {
        setError(describeCustomProviderMutationError(result.reason));
        return;
      }
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  if (providers.length === 0) {
    return null;
  }

  return (
    <section className="settings-section">
      <div className="settings-section-title">Custom providers</div>
      <ul className="custom-provider-list" role="list" aria-label="Custom providers">
        {providers.map((p) => (
          <li role="listitem" key={p.id} className="custom-provider-row">
            <div className="custom-provider-text">
              <span className="custom-provider-name">
                {p.name} — {customProviderKindLabel(p.kind)}
              </span>
              <span className="custom-provider-detail" title={describeCustomProvider(p)}>
                {describeCustomProvider(p)}
              </span>
            </div>
            <Button size="sm" variant="danger"
              type="button"
              disabled={readOnly || busy}
              onClick={() => void remove(p.id)}
            >
              Delete
            </Button>
          </li>
        ))}
      </ul>
      {error !== null && (
        <p className="settings-notice" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export interface ProviderSettingsProps {
  /** Injectable for tests / isolation; defaults to the app's singleton settings-store. */
  store?: SettingsStoreApi;
  /**
   * a request token (0 = none, N = the Nth outstanding request)
   * forwarded down from `SettingsDialog` (the always-mounted listener) through
   * `SettingsScreen`. Only `> 0` matters here — the DRAWER decision is a plain
   * boolean, while the monotonically increasing token exists so a REPEAT is
   * observable: `SettingsScreen`'s navigation effect and this component's
   * consumption effect both depend on the token's identity, so a second
   * explicit request (1 → 2) re-fires even when every value it maps to —
   * the selected pane, the drawer's mode, the request flag — is unchanged.
   */
  addConnectionRequest?: number;
  /** Called once a pending add request has been handled (or deliberately dropped, e.g. readOnly) so it is never replayed. */
  onAddConnectionConsumed?: () => void;
}

/**
 * the always-mounted `SettingsDialog`'s reaction to the
 * dedicated add-connection event — land on the Provider pane and raise a
 * pending request. `requestAdd` is the dialog's own token bump (see
 * `SettingsDialog`'s `addConnectionRequest`), deliberately NOT a boolean flag:
 * a REQUEST must be distinguishable from the STATE it resolves to. Selecting
 * the pane is idempotent (setting "provider" while already on "provider" is a
 * no-op React bails out of), so anything value-typed downstream would fail to
 * re-trigger — a monotonically increasing token changes on every request and
 * is what makes a repeat land. Exported for unit testing (a plain
 * data-mapping, no DOM).
 */
export function applyAddConnectionRequest(
  setPane: (pane: SettingsPaneId) => void,
  requestAdd: () => void,
): void {
  setPane("provider");
  requestAdd();
}

/**
 * the pure decision behind `ProviderSettings`' pending-add
 * effect. A request with NO snapshot yet is left unconsumed (the effect must
 * survive until there is a snapshot to act on). A request WITH a snapshot is
 * always consumed; the drawer opens only when that snapshot is writable —
 * readOnly consumes silently, because there is no safe writable form to show.
 * Consuming on every handled request is what stops an ordinary reopen or a
 * return to the Provider pane from replaying the drawer, while a repeated
 * explicit request (the flag going false→true again) still works. Exported for
 * unit testing.
 */
export function resolvePendingAddConnection(
  requested: boolean,
  snapshot: { readOnly: boolean } | null,
): { openDrawer: boolean; consume: boolean } {
  if (!requested || snapshot === null) {
    return { openDrawer: false, consume: false };
  }
  return { openDrawer: !snapshot.readOnly, consume: true };
}

/**
 * the panes that take the scope dropdown (User or a recent
 * folder). Exported for SettingsScreen.test.ts.
 */
export function paneHasScope(pane: SettingsPaneId | undefined): boolean {
  return pane === "mcp" || pane === "language-servers" || pane === "skills" || pane === "subagents" || pane === "roles";
}

/**
 * Provider connections grid + drawer (W12, replacing the R11 singleton
 * form): a compact responsive grid of `ConnectionTile`s — one per user-created
 * connection — plus a trailing `+ Add connection` tile and, when an
 * `ANYCODE_API_KEY`-family env var overrides the runtime, a read-only
 * "Environment override" banner (cut §5: its outcome must never repaint a
 * stored connection's plaquette). Clicking a tile's body makes it the default
 * for NEW sessions (`connection-set-active`); Edit/Replace key/Check/Delete
 * live in the tile's own menu, never behind a body click (design §4). The
 * `ConnectionDrawer` (add/edit) and the weak-storage `ConsentDialog`
 * (`pendingConsent` only ever arises from a `setSecret` call, which now lives
 * inside the drawer) are the two dialogs this pane owns. Two consumers:
 * SettingsScreen below (dialog) and WelcomeScreen (first-run, cut §"Separate
 * first-run empty state") — WelcomeScreen conditionally narrows the grid to a
 * single first-connection prompt, see its own file.
 */
type SetupChoice = "update-existing" | "add-copy" | "skip";
type SetupPreview = Awaited<ReturnType<typeof window.anycode.settings.setupPreview>>;
function SetupFiles({ readOnly, onApplied }: { readOnly: boolean; onApplied: (ids: string[]) => void }) {
  const [preview, setPreview] = useState<SetupPreview | null>(null);
  const [choices, setChoices] = useState<{ connections: Record<string, SetupChoice>; roleProfiles: Record<string, SetupChoice> }>({ connections: {}, roleProfiles: {} });
  const [message, setMessage] = useState("");
  async function open() {
    const result = await window.anycode.settings.setupPreview();
    setMessage(result.error ?? "");
    if (result.ok) { setPreview(result); setChoices({ connections: {}, roleProfiles: {} }); }
  }
  async function apply() {
    const result = await window.anycode.settings.setupApply(choices);
    setMessage(result.error ?? (result.ok ? "Setup imported. Enter credentials for imported connections below." : ""));
    if (result.ok) { setPreview(null); onApplied(result.addedIds ?? []); }
  }
  return <section className="settings-section">
    <div className="settings-section-title">Setup file</div>
    <Button type="button" onClick={() => void window.anycode.settings.setupExport().then((r) => setMessage(r.error ?? (r.ok ? "Setup exported." : "")))}>Export setup</Button>{" "}
    <Button type="button" disabled={readOnly} onClick={() => void open()}>Import setup</Button>
    {message && <p role="status">{message}</p>}
    {preview && <div role="dialog" aria-label="Import setup preview">
      <h3>Import setup preview</h3>
      <p>Review connection destinations before importing. A changed destination or provider must be added as a copy.</p>
      {(["connections", "roleProfiles"] as const).map((group) => <div key={group}>
        <h4>{group === "connections" ? "Connections" : "Role profiles"}</h4>
        {(preview[group] ?? []).map((item) => { const connection = group === "connections" ? preview.connections?.find((c) => c.name === item.name) : undefined; return <div key={item.name}>
          <strong>{item.name}</strong>{connection && <p>Connection destination: {connection.baseUrl}{connection.runtimeBaseUrl !== connection.baseUrl && <span>; provider destination: {connection.runtimeBaseUrl}</span>}{connection.existingBaseUrls.map((url, i) => <span key={i}>; existing: {url}</span>)}</p>}
          {item.matches.length ? <Select label="Collision" value={Object.hasOwn(choices[group], item.name) ? choices[group][item.name] : ""} onChange={(event) => setChoices((prev) => ({ ...prev, [group]: { ...prev[group], [item.name]: event.target.value as SetupChoice } }))} options={[
            { value: "", label: "Choose an action" }, { value: "update-existing", label: "Update existing", disabled: item.matches.length !== 1 || (connection !== undefined && !connection.canUpdate) }, { value: "add-copy", label: "Add copy" }, { value: "skip", label: "Skip" },
          ]} /> : <span> — Add</span>}
        </div>; })}
      </div>)}
      <Button type="button" onClick={() => void apply()}>Apply</Button>{" "}<Button type="button" onClick={() => setPreview(null)}>Cancel</Button>
    </div>}
  </section>;
}

export function ProviderSettings({ store = useSettingsStore, addConnectionRequest = 0, onAddConnectionConsumed }: ProviderSettingsProps) {
  const snapshot = useStore(store, (s) => s.snapshot);
  const pendingConsent = useStore(store, (s) => s.pendingConsent);
  const consentSaving = useStore(store, (s) => s.consentSaving);

  const [setupKeyIds, setSetupKeyIds] = useState<string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerMode, setDrawerMode] = useState<"add" | "edit">("add");
  const [drawerConnectionId, setDrawerConnectionId] = useState<string | null>(null);
  const [drawerFocus, setDrawerFocus] = useState<"label" | "credential">("label");
  const [checkingIds, setCheckingIds] = useState<ReadonlySet<string>>(new Set());
  const tileRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // consume a pending "add connection" request forwarded from the
  // always-mounted SettingsDialog. Declared BEFORE the snapshot early return so
  // the hook order stays stable while the snapshot loads; `resolvePendingAddConnection`
  // waits for a snapshot and then consumes exactly once. Keyed on the request
  // TOKEN (not a boolean): a repeat request bumps the token, so this effect
  // re-fires and reopens the drawer even though `openDrawer` had since been
  // closed by the user. Because SettingsDialog is always alive, the request
  // survives until this component mounts — no event is ever dispatched at a
  // not-yet-mounted listener.
  useEffect(() => {
    const { openDrawer, consume } = resolvePendingAddConnection(addConnectionRequest > 0, snapshot);
    if (openDrawer) {
      openAdd();
    }
    if (consume) {
      onAddConnectionConsumed?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openAdd is a
    // stable-enough per-render closure; the token and snapshot are the inputs.
  }, [addConnectionRequest, snapshot, onAddConnectionConsumed]);

  // Unreachable from both real mounts (SettingsScreen early-returns its own
  // loading row before this renders; App only mounts Welcome once the first
  // snapshot has loaded) — a null guard, not a loading state.
  if (!snapshot) {
    return null;
  }

  const readOnly = snapshot.readOnly;
  const customRecords = snapshot.settings.provider.custom ?? [];
  // the drawer's provider picker + the tiles read a UNION of the
  // builtin catalog and one synthesized entry per saved custom record, so a
  // `custom:<id>` connection resolves a real name/models/transport set (the
  // builtin-only catalog never carried these). The builtin `custom` sentinel
  // stays in the union too — that entry (isCustom) is the drawer's "add a NEW
  // custom endpoint" option.
  const catalog: CatalogSummary = [...(snapshot.catalog ?? []), ...customProviderCatalogEntries(customRecords)];
  const connections = snapshot.settings.provider.connections;
  const activeConnectionId = snapshot.settings.provider.activeConnectionId;
  const envOverridden = isEnvOverridden(snapshot.envOverrides, API_KEY_ENV_VAR);
  // a SECOND, independent env override — the output-token ceiling.
  // Not folded into `envOverridden`: that boolean gates the API-key banner,
  // whose "overrides every stored connection" sentence is simply false for the
  // ceiling (the field still stores; only new sessions are beaten by env).
  const maxOutputEnvOverridden = isEnvOverridden(snapshot.envOverrides, ENV_MAX_OUTPUT_TOKENS);
  // Captured as a plain local (not re-read off `snapshot` inside the nested
  // functions below) so TS's null-narrowing of `snapshot` — which does not
  // cross a nested function boundary — stays sound (same discipline the old
  // ProviderSettings singleton form used for `storedBaseUrl`).
  const secrets = snapshot.secrets;
  const editConnection = drawerConnectionId !== null ? connections.find((c) => c.id === drawerConnectionId) : undefined;
  // Roving focus targets: every tile's select-button, then the trailing "+
  // Add connection" tile (design §"Compact grid": keyboard navigation
  // across the whole grid, add tile included).
  const rovingCount = connections.length + 1;

  function openAdd(): void {
    setDrawerMode("add");
    setDrawerConnectionId(null);
    setDrawerFocus("label");
    setDrawerOpen(true);
  }

  function openEdit(id: string): void {
    setDrawerMode("edit");
    setDrawerConnectionId(id);
    setDrawerFocus("label");
    setDrawerOpen(true);
  }

  function openReplaceKey(connection: ProviderConnection, catalogEntry: CatalogSummaryEntry | undefined): void {
    // An OAuth connection's "Replace key" IS the sign-in/out toggle itself —
    // no drawer needed, mirroring the old OAuthCredentialBlock's direct action.
    const action = resolveReplaceKeyAction(connection, catalogEntry, secrets);
    if (action !== undefined) {
      if (action.kind === "clearSecret") {
        void store.getState().clearSecret(action.key);
      } else {
        void store.getState().oauthStart(action.providerId, action.connectionId);
      }
      return;
    }
    setDrawerMode("edit");
    setDrawerConnectionId(connection.id);
    setDrawerFocus("credential");
    setDrawerOpen(true);
  }

  async function check(id: string): Promise<void> {
    setCheckingIds((prev) => new Set(prev).add(id));
    try {
      await store.getState().connectionCheck({ id });
    } finally {
      setCheckingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  function onTileKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = nextRovingIndex(index, 1, rovingCount);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = nextRovingIndex(index, -1, rovingCount);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = rovingCount - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    tileRefs.current[next]?.focus();
  }

  return (
    <>
      <section className="settings-section">
        <div className="settings-section-title">Provider connections</div>
        {envOverridden && (
          <div className="connection-env-banner" role="status">
            <span className="connection-env-banner-label">Environment override</span>
            <span>
              {API_KEY_ENV_VAR} is set in the environment — it overrides every stored connection for new
              sessions. Your saved connections are unaffected and remain selected for later.
            </span>
          </div>
        )}
        {/* same banner treatment, its OWN text — the ceiling var
            doesn't "override every stored connection" like the key does; it
            only beats the Max-output-tokens field of whatever connection new
            sessions launch with. */}
        {maxOutputEnvOverridden && (
          <div className="connection-env-banner" role="status">
            <span className="connection-env-banner-label">Environment override</span>
            <span>
              {ENV_MAX_OUTPUT_TOKENS} is set in the environment — it overrides the connections' max output tokens field for
              new sessions, including this drawer's own.
            </span>
          </div>
        )}
        <div className="connection-grid" role="list" aria-label="Provider connections">
          {connections.map((connection, index) => {
            const catalogEntry = selectProviderEntry(catalog, connection.providerId || undefined);
            const authKind = catalogEntry?.authKind ?? "api_key";
            // a custom:<id> connection's credential lives on the
            // custom provider's OWN shared key, not a connection-scoped key.
            const credentialStatus = snapshot.secrets.find(
              (s) => s.key === connectionCredentialKey(connection.id, connection.providerId, authKind),
            );
            const displayName = connectionDisplayName(connection, catalogEntry?.name ?? "Custom", connections);
            return (
              <div role="listitem" key={connection.id}>
                <ConnectionTile
                  connection={connection}
                  catalogEntry={catalogEntry}
                  displayName={displayName}
                  credentialStatus={credentialStatus}
                  selected={connection.id === activeConnectionId}
                  checking={checkingIds.has(connection.id)}
                  readOnly={readOnly}
                  tabIndex={index === 0 ? 0 : -1}
                  tileRef={(el) => {
                    tileRefs.current[index] = el;
                  }}
                  onSelect={() => {
                    if (connection.id !== activeConnectionId) {
                      void store.getState().connectionSetActive({ id: connection.id });
                    }
                  }}
                  onEdit={() => openEdit(connection.id)}
                  onReplaceKey={() => openReplaceKey(connection, catalogEntry)}
                  onCheck={() => void check(connection.id)}
                  onDelete={() => void store.getState().connectionDelete({ id: connection.id })}
                  onKeyDownRoving={(e) => onTileKeyDown(e, index)}
                />
              </div>
            );
          })}
          <button
            type="button"
            className="connection-tile connection-tile-add"
            tabIndex={connections.length === 0 ? 0 : -1}
            disabled={readOnly}
            ref={(el) => {
              tileRefs.current[connections.length] = el;
            }}
            onClick={openAdd}
            onKeyDown={(e) => onTileKeyDown(e, connections.length)}
          >
            <Plus aria-hidden="true" />
            <span>Add connection</span>
          </button>
        </div>
        {connections.length === 0 && (
          <p className="connection-grid-empty">No connections yet — add one to start a session.</p>
        )}
        {connections.length > 0 && (
          <p className="connection-grid-hint">Click a connection to make it the default for new sessions.</p>
        )}
      </section>

      <SetupFiles readOnly={readOnly} onApplied={(ids) => { setSetupKeyIds(ids); void store.getState().load().then(() => { if (ids[0]) { setDrawerMode("edit"); setDrawerConnectionId(ids[0]); setDrawerFocus("credential"); setDrawerOpen(true); } }); }} />
      {setupKeyIds.length > 0 && <section className="settings-section"><div className="settings-section-title">Imported credentials</div><p>Enter keys or sign in for connections that require authentication.</p>{setupKeyIds.map((id) => { const connection = connections.find((c) => c.id === id); return connection ? <Button type="button" key={id} onClick={() => openEdit(id)}>{connection.label ?? connection.providerId}</Button> : null; })}</section>}
      <CustomProvidersSection
        providers={customRecords}
        readOnly={readOnly}
        onChanged={() => void store.getState().load()}
      />

      <ConnectionDrawer
        open={drawerOpen}
        mode={drawerMode}
        editConnection={editConnection}
        catalog={catalog}
        connections={connections}
        secrets={snapshot.secrets}
        readOnly={readOnly}
        initialFocus={drawerFocus}
        onClose={() => setDrawerOpen(false)}
        store={store}
      />

      <ConsentDialog
        busy={consentSaving}
        open={pendingConsent !== null}
        onAccept={() => void store.getState().acceptWeakStorageConsent()}
        onDecline={() => store.getState().declineWeakStorageConsent()}
      />
    </>
  );
}

export interface SettingsScreenProps {
  /** Injectable for tests / isolation; defaults to the app's singleton settings-store. */
  store?: SettingsStoreApi;
  /** Present when mounted inside `SettingsDialog` (App.tsx's ready-state settings button) — renders a close "×". Omitted when embedded directly in WelcomeScreen, which has no dialog to close. */
  onClose?: () => void;
  /**
   * P7.23/F24 W2 pane-select seam (cut §4.6): the pane a slash-menu command
   * (MCP/Skills) asked to land on, forwarded down from `SettingsDialog`'s
   * always-mounted `SETTINGS_SELECT_PANE_EVENT` listener — see that
   * component's own comment for why the listener lives there and not here.
   * Seeds `requestedPane`'s initial value (so a fresh open lands directly on
   * the right pane, no flash of "provider") AND is re-applied on every
   * change via an effect below (so a second command while the dialog is
   * ALREADY open still switches panes).
   */
  initialPane?: SettingsPaneId;
  /** Retained scoped navigation; consumed by token after applying or cancelling it. */
  paneRequest?: SettingsPaneRequest;
  onPaneRequestConsumed?: (token: number) => void;
  /**
   * an add-connection REQUEST TOKEN forwarded from
   * `SettingsDialog`'s always-mounted listener (0 = none, N = the Nth
   * outstanding request). A token rather than a flag or a pane value because
   * the request must re-fire even when everything it maps to is unchanged:
   * the selected pane may ALREADY be "provider" (the second request would
   * otherwise be invisible), and this screen may already be mounted. Absent
   * for the WelcomeScreen embed, which has no dialog to receive the event.
   */
  addConnectionRequest?: number;
  /** reports that the pending add request has been handled, so `SettingsDialog` can clear it. */
  onAddConnectionConsumed?: () => void;
  /** the folder list for the scope dropdown; defaults to the preload bridge (absent outside Electron). */
  scopeBridge?: ScopeWorkspacesBridge;
  onPaneRequestCancelled?: () => void;
  registerLeaveGuard?: (guard: ((action: () => void, onCancel?: () => void) => void) | null) => void;
}

/** the one bridge call the scope dropdown needs (opaque ids only). */
export interface ScopeWorkspacesBridge {
  list(): Promise<ScopeWorkspacesListResult>;
}

/** The preload bridge, or undefined where there is no window (node tests). */
function defaultScopeBridge(): ScopeWorkspacesBridge | undefined {
  return typeof window === "undefined" ? undefined : window.anycode?.scopeWorkspaces;
}

export function SettingsScreen({
  store = useSettingsStore,
  onClose,
  initialPane,
  paneRequest,
  onPaneRequestConsumed,
  addConnectionRequest = 0,
  onAddConnectionConsumed,
  scopeBridge,
  onPaneRequestCancelled,
  registerLeaveGuard,
}: SettingsScreenProps) {
  const [perfExportStatus, setPerfExportStatus] = useState("");
  const snapshot = useStore(store, (s) => s.snapshot);
  const notice = useStore(store, (s) => s.notice);
  const updateStatus = useStore(store, (s) => s.updateStatus);
  // Legacy navigation and environment details follow the active tab.
  const activeTabId = useStore(useTabsStore, (state) => state.activeTabId);
  // Slice P7.8 §3.5: same per-tab data source as mcpServers above, mirrored.
  const envStatus = useActiveEnvStatus();

  // Slice 2.6 §6: wires the push status subscription for as long as this
  // screen is mounted (WelcomeScreen's embed gets live feedback while
  // visible; `SettingsDialog` below additionally keeps its own subscription
  // running for the whole app lifetime so the compact banner still updates
  // while the dialog itself is closed — see that component's own comment).
  useEffect(() => {
    return store.getState().subscribeUpdates();
  }, [store]);

  const [initialized, setInitialized] = useState(false);
  const [concurrency, setConcurrency] = useState("");
  const [stallTimeoutMs, setStallTimeoutMs] = useState("");
  const [maxTurns, setMaxTurns] = useState("");
  const [subagentMaxTurns, setSubagentMaxTurns] = useState("");
  const [subagentContextWindow, setSubagentContextWindow] = useState("");
  // undefined = absent in settings (default OFF); a toggle sets it.
  const [adaptiveTurnBudget, setAdaptiveTurnBudget] = useState<boolean | undefined>(undefined);
  // provider retry knobs (ANYCODE_MAX_RETRIES /
  // ANYCODE_NETWORK_RETRY_BUDGET_MS mirrors; blank = default).
  const [maxRetries, setMaxRetries] = useState("");
  const [networkRetryBudget, setNetworkRetryBudget] = useState("");
  // how long a turn waits for the network before it fails (blank = default 30 min).
  const [networkWait, setNetworkWait] = useState("");
  // slice 2: live session-capacity limit fields.
  const [sessionAgentMax, setSessionAgentMax] = useState("");
  const [sessionMaxTabs, setSessionMaxTabs] = useState("");
  const [sessionPerParent, setSessionPerParent] = useState("");
  const [sessionGlobal, setSessionGlobal] = useState("");
  const [sessionLimitsError, setSessionLimitsError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"system" | "light" | "dark">("system");
  // 96-E (cut §1(e)/§2.7): the ONE real persisted field in this pane besides
  // theme — absent settings.preview.autoOpen reads as ON (owner default),
  // mirroring main's own autoOpenEnabled() fallback exactly.
  const [autoOpenPreview, setAutoOpenPreview] = useState(true);
  // 96-P0 (panel-track CUT.md §2.3): sibling persisted field — absent
  // settings.preview.displayMode reads as "panel" (task default), mirroring
  // main's own displayMode() dep fallback (96-P1) exactly.
  const [previewDisplayMode, setPreviewDisplayMode] = useState<"panel" | "window">("panel");
  // stage 4: sibling persisted field — absent
  // settings.preview.liveReload reads as ON (owner default), mirroring
  // main's own liveReloadEnabled() fallback exactly.
  const [liveReload, setLiveReload] = useState(true);
  // R8(d): device-local preference — localStorage, NOT the settings vault
  // (no IPC, no snapshot field). Deliberately ignores readOnly: a locked
  // vault blocks vault WRITES; this key never touches the vault. Initializer
  // re-reads per mount (Welcome embed and dialog both get the live value).
  const [notifyTurnEnd, setNotifyTurnEnd] = useState(() => readTurnNotifyEnabled());
  // R19: device-local like the notification toggle above — same localStorage
  // rationale, same deliberate readOnly bypass. Initializer re-reads per mount.
  const [density, setDensity] = useState<Density>(() => readDensity());

  const [requestedPane, setRequestedPane] = useState<SettingsPaneId>(() => initialPane ?? "provider");
  const [searchQuery, setSearchQuery] = useState("");
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // the one scope the MCP/Language servers/Skills/Subagents panes
  // read and write. Default User; not persisted; shared by the four panes and
  // kept across pane switches and active-tab changes. The selection is an opaque
  // id; the folder list comes from main (`scopeBridge.list`), so the renderer
  // never holds a path it could send back.
  const roleGuardRef = useRef<((action: () => void, onCancel?: () => void) => void) | null>(null);
  const registerRoleGuard = useCallback((guard: ((action: () => void, onCancel?: () => void) => void) | null) => { roleGuardRef.current = guard; registerLeaveGuard?.(guard); }, [registerLeaveGuard]);
  function guardRoleLeave(action: () => void, onCancel?: () => void): void {
    if (roleGuardRef.current) roleGuardRef.current(action, onCancel); else action();
  }
  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>(USER_SCOPE);
  const scopeSelectionRef = useRef<ScopeSelection>(USER_SCOPE);
  const [scopeEntries, setScopeEntries] = useState<ScopeWorkspaceEntry[]>([]);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [scopeReadTabsKey, setScopeReadTabsKey] = useState<string | null>(null);
  const scopeLoadGeneration = useRef(0);
  const [scopeTabsKey, setScopeTabsKey] = useState("");
  const [scopeTabWorkspaces, setScopeTabWorkspaces] = useState<Record<string, string> | null>(null);
  const handledPaneToken = useRef<number | undefined>(undefined);
  const [navigationContext, setNavigationContext] = useState<SettingsPaneRequest>();
  const latestNavigation = useRef({ paneRequest, scopeEntries, scopeTabsKey, tabs: useTabsStore.getState().tabs });
  latestNavigation.current = { paneRequest, scopeEntries, scopeTabsKey, tabs: useTabsStore.getState().tabs };
  const [scopeFellBackNote, setScopeFellBackNote] = useState<string | null>(null);
  // The active pane's count for the scope chip (null while its snapshot loads).
  const [paneCount, setPaneCount] = useState<number | null>(null);

  function applyScope(next: ScopeSelection): void {
    scopeSelectionRef.current = next;
    setScopeSelection(next);
  }

  // Refetches the folder list. If the selected folder vanished or no longer
  // exists, the scope falls back to User once, with a note.
  const refreshScopeEntries = useCallback(async (): Promise<void> => {
    const bridge = scopeBridge ?? defaultScopeBridge();
    const generation = ++scopeLoadGeneration.current;
    const listTabs = useTabsStore.getState().tabs;
    const listTabsKey = listTabs.map((tab) => `${tab.tabId}\u0000${tab.workspace}`).sort().join("\n");
    if (bridge === undefined) { setScopeReadTabsKey(listTabsKey); return; }
    setScopeLoading(true);
    let result: ScopeWorkspacesListResult;
    try {
      result = await bridge.list();
    } catch {
      result = { ok: false, reason: "failed" };
    }
    if (generation !== scopeLoadGeneration.current) return;
    setScopeLoading(false);
    setScopeReadTabsKey(listTabsKey);
    if (!result.ok) return;
    setScopeTabsKey(listTabsKey);
    setScopeTabWorkspaces(Object.fromEntries(listTabs.map(tab => [tab.tabId, tab.workspace])));
    setScopeEntries(result.workspaces);
    const resolved = resolveScopeSelection(scopeSelectionRef.current, result.workspaces);
    if (resolved.fellBack) {
      applyScope(USER_SCOPE);
      setScopeFellBackNote("That folder is no longer available, showing User.");
    }
  }, [scopeBridge]);

  // P7.23/F24 W2: re-applies `initialPane` on every change, not just at
  // mount — the initializer above covers a fresh open (dialog was closed,
  // this mount IS the "settings.open" transition, cut §4.6's pairing), this
  // effect covers a second slash-menu command landing while the dialog is
  // ALREADY open (the prop changes on an already-mounted component, which an
  // initializer alone would never see). A no-op re-set on the mount render
  // (the initializer already used the same value) bails out for free —
  // React skips the re-render when the new state equals the old.
  useEffect(() => {
    if (initialPane !== undefined && addConnectionRequest === 0) {
      if (initialPane !== requestedPane || navigationContext) guardRoleLeave(() => { setNavigationContext(undefined); setRequestedPane(initialPane); }, onPaneRequestCancelled);
    }
  }, [initialPane]);

  // the add-connection request drives its OWN navigation, keyed on
  // the request TOKEN rather than on `initialPane`. Both parts matter:
  //
  //  - `setRequestedPane("provider")` — an EXPLICIT request must land on the
  //    Provider pane even when Settings is already open. `initialPane` cannot
  //    carry that: the dialog may select a pane it ALREADY selected (a second
  //    request after the user wandered off to another pane re-selects the same
  //    "provider" value), and a prop that does not change cannot re-fire an
  //    effect whose only dependency is that prop — which is how the request
  //    used to get stuck with ProviderSettings unmounted.
  //  - `setSearchQuery("")` — an active rail filter that excludes Provider
  //    would leave `activePane` fallen back to the first VISIBLE pane, so the
  //    request would never reach a mounted ProviderSettings either.
  // The token (0 → 1 → 2 …) makes both run on EVERY request, identical values
  // included; consumption resets it to 0, so an ordinary reopen re-runs this
  // effect as a no-op and does not re-navigate.
  useEffect(() => {
    if (addConnectionRequest > 0) {
      guardRoleLeave(() => { setNavigationContext(undefined); setRequestedPane("provider"); setSearchQuery(""); }, () => { onAddConnectionConsumed?.(); onPaneRequestCancelled?.(); });
    }
  }, [addConnectionRequest]);

  // Rail filter (design §3): `visiblePanes` narrows on `searchQuery`, and
  // `activePane` falls back to the first visible match whenever the user's
  // actual selection (`requestedPane`) has been filtered out — deliberately
  // NOT synced back into `requestedPane` itself, so clearing the search
  // restores exactly what was selected before.
  const visiblePaneIds = filterSettingsPanes(searchQuery);
  // the rail's section groups; `visiblePanes` flattens them so the
  // keyboard walk (`navRefs` index, ArrowUp/Down/Home/End) ignores the headers.
  const railSections = settingsSectionsFor(visiblePaneIds);
  const visiblePanes = railSections.flatMap((section) => section.panes);
  const activePane: SettingsPaneId | undefined = visiblePanes.some((pane) => pane.id === requestedPane)
    ? requestedPane
    : visiblePanes[0]?.id;

  // the tabs feed the refetch key below (a tab opening or closing
  // changes the "open" badges and the MCP live join).
  const tabs = useStore(useTabsStore, (s) => s.tabs);
  const tabsKey = tabs.map((tab) => `${tab.tabId}\u0000${tab.workspace}`).sort().join("\n");
  useEffect(() => {
    void refreshScopeEntries();
    return () => { scopeLoadGeneration.current++; };
  }, [tabsKey, refreshScopeEntries]);

  useEffect(() => {
    if (!paneRequest || scopeReadTabsKey !== tabsKey || scopeLoading || handledPaneToken.current === paneRequest.token) return;
    handledPaneToken.current = paneRequest.token;
    const consume = () => onPaneRequestConsumed?.(paneRequest.token);
    guardRoleLeave(() => {
      const latest = latestNavigation.current;
      if (latest.paneRequest?.token !== paneRequest.token) return;
      const entry = latest.scopeEntries.find((entry) => entry.exists && entry.tabIds.includes(paneRequest.tabId));
      const available = entry && latest.tabs.some((tab) => tab.tabId === paneRequest.tabId)
        && latest.scopeTabsKey === latest.tabs.map((tab) => `${tab.tabId}\u0000${tab.workspace}`).sort().join("\n");
      applyScope(paneRequest.scope === "project" && available ? { kind: "workspace", id: entry.id } : USER_SCOPE);
      setScopeFellBackNote(paneRequest.scope === "project" && !available ? "That project is no longer available, showing User." : null);
      setNavigationContext(paneRequest);
      setSearchQuery("");
      setRequestedPane(paneRequest.pane);
      consume();
    }, consume);
  }, [paneRequest, scopeReadTabsKey, tabsKey, scopeLoading, scopeEntries, onPaneRequestConsumed]);

  const scopeResolution = resolveScopeSelection(scopeSelection, scopeEntries);
  const scopeRef = scopeResolution.ref;
  const scopeEntry = scopeResolution.entry;
  const [rolesScope, setRolesScope] = useState<{ ref: string; root: string | null } | null>(null);
  const rolesScopeRoot = scopeRef && rolesScope?.ref === scopeRef ? rolesScope.root ?? undefined : undefined;
  useEffect(() => {
    let live = true;
    if (scopeRef && window.anycode?.scopeWorkspaces?.resolve) {
      void window.anycode.scopeWorkspaces.resolve(scopeEntry?.tabIds[0] ?? scopeRef).then((root) => { if (live) setRolesScope({ ref: scopeRef, root }); }).catch(() => { if (live) setRolesScope({ ref: scopeRef, root: null }); });
    }
    return () => { live = false; };
  }, [scopeRef, scopeEntry?.tabIds.join("|")]);
  // MCP runtime status dots only for the folder whose tab is the active tab.
  const mcpLive = mcpStatusActive(scopeEntry, activeTabId);
  const originTabId = navigationContext?.tabId;
  const originPresent = originTabId !== undefined && tabs.some((tab) => tab.tabId === originTabId
    && tab.workspace === scopeTabWorkspaces?.[originTabId]);
  // A failed scope read supplies no evidence that an open origin has closed.
  const originUnavailable = originTabId !== undefined && scopeTabWorkspaces !== null
    && (!tabs.some(tab => tab.tabId === originTabId)
      || (scopeTabWorkspaces[originTabId] !== undefined && !originPresent));
  const originAvailable = originPresent
    && scopeEntry?.tabIds.includes(originTabId);
  const mcpRuntimeTabId = navigationContext
    ? (navigationContext.scope === "project" && originAvailable ? originTabId! : null)
    : (mcpLive ? activeTabId : null);
  const mcpServers = useMcpServers(mcpRuntimeTabId);
  // Language servers' live section needs a real tab (never a workspace id): the
  // active tab when it is in the folder, else the folder's first open tab.
  const lspLiveTabId = mcpLive ? activeTabId : (scopeEntry?.tabIds[0] ?? null);
  // A real tab id of the same folder, when one is open; the workspace id otherwise.
  const lspTabId = lspLiveTabId ?? scopeRef;

  function onNavKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const count = visiblePanes.length;
    if (count === 0) {
      return;
    }
    const current = visiblePanes.findIndex((pane) => pane.id === activePane);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = nextRovingIndex(current, 1, count); break;
      case "ArrowUp":   next = nextRovingIndex(current, -1, count); break;
      case "Home":      next = 0; break;
      case "End":       next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    const target = visiblePanes[next]!.id;
    const navigate = () => { setNavigationContext(undefined); setRequestedPane(target); navRefs.current[next]?.focus(); };
    if (target !== activePane) guardRoleLeave(navigate); else navigate();
  }

  // Seeds the local form fields from the first snapshot that arrives (once —
  // re-syncing on every later snapshot would clobber in-progress typing with
  // whatever the store happens to hold after an unrelated mutation, e.g. an
  // always-allow rule removed from another part of this same screen).
  useEffect(() => {
    if (!initialized && snapshot) {
      setConcurrency(snapshot.settings.tools.concurrency?.toString() ?? "");
      setStallTimeoutMs(snapshot.settings.tools.stallTimeoutMs?.toString() ?? "");
      setMaxTurns(snapshot.settings.tools.maxTurns?.toString() ?? "");
      setSubagentMaxTurns(snapshot.settings.tools.subagentMaxTurns?.toString() ?? "");
      setSubagentContextWindow(snapshot.settings.tools.subagentContextWindowTokens?.toString() ?? "");
      setAdaptiveTurnBudget(snapshot.settings.tools.adaptiveTurnBudget);
      setMaxRetries(snapshot.settings.tools.maxRetries?.toString() ?? "");
      setNetworkRetryBudget(snapshot.settings.tools.networkRetryBudgetMs?.toString() ?? "");
      setNetworkWait(snapshot.settings.tools.networkWaitMaxMs?.toString() ?? "");
      setSessionAgentMax(snapshot.settings.sessionLimits?.agentActiveTabsMax?.toString() ?? "");
      setSessionMaxTabs(snapshot.settings.sessionLimits?.maxTabs?.toString() ?? "");
      setSessionPerParent(snapshot.settings.sessionLimits?.childSessionsPerParentMax?.toString() ?? "");
      setSessionGlobal(snapshot.settings.sessionLimits?.childSessionsGlobalMax?.toString() ?? "");
      setTheme(snapshot.settings.ui.theme);
      setAutoOpenPreview(snapshot.settings.preview?.autoOpen ?? true);
      setPreviewDisplayMode(snapshot.settings.preview?.displayMode ?? "panel");
      setLiveReload(snapshot.settings.preview?.liveReload ?? true);
      setInitialized(true);
    }
  }, [snapshot, initialized]);

  if (!snapshot) {
    return (
      <div className="settings-screen">
        <div className="settings-shell">
          <div className="settings-rail">
            <div className="settings-rail-header">
              {onClose && (
                <button type="button" className="settings-back" onClick={() => guardRoleLeave(onClose)}>
                  <Chevron className="settings-back-chevron" />
                  Back to app
                </button>
              )}
            </div>
          </div>
          <div className="settings-content">
            <div className="settings-screen-loading">Loading settings…</div>
          </div>
        </div>
      </div>
    );
  }

  const readOnly = snapshot.readOnly;

  const validTurns = (value: string) => value.trim() === "" || (Number.isSafeInteger(Number(value)) && Number(value) >= 1);
  const maxTurnsValid = validTurns(maxTurns);
  const subagentMaxTurnsValid = validTurns(subagentMaxTurns);
  const windowValid = subagentContextWindow.trim() === "" || (Number.isInteger(Number(subagentContextWindow)) && Number(subagentContextWindow) >= 1024 && Number(subagentContextWindow) <= 1000000);

  async function saveTools(): Promise<void> {
    if (!maxTurnsValid || !subagentMaxTurnsValid || !windowValid) return;
    // validate the sessionLimits fields FIRST — a bad
    // value refuses the whole save (nothing written) with a field-naming error.
    const limits = buildSessionLimitsPatch(sessionMaxTabs, sessionPerParent, sessionGlobal, sessionAgentMax);
    if ("error" in limits) {
      setSessionLimitsError(limits.error);
      return;
    }
    setSessionLimitsError(null);
    const toolsPatch = buildToolsPatch(concurrency, stallTimeoutMs, maxTurns, subagentMaxTurns, maxRetries, networkRetryBudget, adaptiveTurnBudget, networkWait, subagentContextWindow);
    if (maxTurns.trim() === "" && snapshot?.settings.tools.maxTurns !== undefined) {
      toolsPatch.tools = { ...toolsPatch.tools, maxTurns: "" };
    }
    if (subagentContextWindow.trim() === "" && snapshot?.settings.tools.subagentContextWindowTokens !== undefined) {
      toolsPatch.tools = { ...toolsPatch.tools, subagentContextWindowTokens: "" };
    }
    const hasLimits = limits.patch.sessionLimits !== undefined
      && Object.keys(limits.patch.sessionLimits).length > 0;
    await store.getState().setPatch(
      hasLimits
        ? { ...toolsPatch, sessionLimits: limits.patch.sessionLimits }
        : toolsPatch,
    );
  }

  function changeTheme(next: "system" | "light" | "dark"): void {
    setTheme(next);
    // Applies the preference live via theme.ts (design §2.5), which resolves
    // "system" to a concrete "light"/"dark" before stamping `<html data-theme>`
    // — unlike the old raw `dataset.theme = next` write, which stamped the
    // literal "system" that no CSS can consume. Persistence still flows through
    // setPatch; App.tsx's snapshot subscription re-applies the same resolved
    // value idempotently when that round-trip lands.
    applyThemePreference(next);
    void store.getState().setPatch({ ui: { theme: next } });
  }

  function toggleNotifyTurnEnd(): void {
    const next = !notifyTurnEnd;
    setNotifyTurnEnd(next);
    try {
      localStorage.setItem(TURN_NOTIFY_KEY, String(next));
    } catch {
      // Storage unavailable — the toggle still applies for this session's
      // reads that go through component state; readers fail open to enabled.
    }
    // Permission ask rides the enable gesture — never a surprise prompt.
    if (next && typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission();
    }
  }

  // Device-local, like density and notifications: available even when the vault is read-only.
  function changeAccent(next: Accent): void {
    applyAccent(next);
    try { localStorage.setItem(ACCENT_KEY, next); } catch { /* Session choice still applies. */ }
  }

  function toggleDensity(): void {
    const next: Density = density === "compact" ? "comfortable" : "compact";
    setDensity(next);
    applyDensity(next);
    try {
      localStorage.setItem(DENSITY_KEY, next);
    } catch {
      // Storage unavailable — the attribute is already stamped, so the mode
      // still applies for this window; it resets to the compact default on reload.
    }
  }

  /** 96-E (cut §1(e)/§2.7): a REAL persisted setting, unlike the two localStorage toggles above — round-trips through setPatch, same posture as changeTheme. */
  function toggleAutoOpenPreview(): void {
    const next = !autoOpenPreview;
    setAutoOpenPreview(next);
    void store.getState().setPatch({ preview: { autoOpen: next } });
  }

  /** 96-P0 (panel-track CUT.md §2.3): sibling of autoOpen above — same setPatch pattern, deep-merged so autoOpen is left untouched. */
  function changePreviewDisplayMode(next: "panel" | "window"): void {
    setPreviewDisplayMode(next);
    void store.getState().setPatch({ preview: { displayMode: next } });
  }

  /** stage 4: sibling of the two preview toggles above — same setPatch pattern, deep-merged so the other keys are left untouched. */
  function toggleLiveReload(): void {
    const next = !liveReload;
    setLiveReload(next);
    void store.getState().setPatch({ preview: { liveReload: next } });
  }

  const activePaneRecord = SETTINGS_PANES.find((pane) => pane.id === activePane);

  return (
    <div className="settings-screen">
      <div className="settings-shell">
        <div className="settings-rail">
          <div className="settings-rail-header">
            {onClose && (
              <button type="button" className="settings-back" onClick={() => guardRoleLeave(onClose)}>
                <Chevron className="settings-back-chevron" />
                Back to app
              </button>
            )}
          </div>

          <label className="settings-search">
            <Search className="settings-search-icon" />
            <input
              type="text"
              className="settings-search-input"
              placeholder="Search settings"
              aria-label="Search settings"
              value={searchQuery}
              onChange={(e) => { const value = e.target.value; const change = () => setSearchQuery(value); const nextPanes = filterSettingsPanes(value); const nextActive = nextPanes.includes(requestedPane) ? requestedPane : nextPanes[0]; if (activePane === "roles" && nextActive !== "roles") guardRoleLeave(change); else change(); }}
            />
          </label>

          <div
            className="settings-nav"
            role="tablist"
            aria-orientation="vertical"
            aria-label="Settings sections"
            onKeyDown={onNavKeyDown}
          >
            {railSections.map((section) => (
              <div
                key={section.id}
                className="settings-nav-group"
                role="group"
                aria-labelledby={`settings-section-${section.id}`}
              >
                <div id={`settings-section-${section.id}`} className="settings-nav-section-title">
                  {section.label}
                </div>
                {section.panes.map((pane) => {
                  const index = visiblePanes.indexOf(pane);
                  const active = pane.id === activePane;
                  const PaneIcon = pane.icon;
                  return (
                    <button
                      key={pane.id}
                      ref={(el) => { navRefs.current[index] = el; }}
                      type="button"
                      role="tab"
                      id={`settings-tab-${pane.id}`}
                      aria-selected={active}
                      aria-controls={active ? `settings-pane-${pane.id}` : undefined}
                      tabIndex={active ? 0 : -1}
                      className="settings-nav-item"
                      onClick={() => { const navigate = () => { setNavigationContext(undefined); setRequestedPane(pane.id); }; if (pane.id !== activePane) guardRoleLeave(navigate); else navigate(); }}
                    >
                      <PaneIcon />
                      <span>{pane.label}</span>
                    </button>
                  );
                })}
              </div>
            ))}
            {visiblePanes.length === 0 && <div className="settings-nav-empty">No matching settings</div>}
          </div>
        </div>

        <div className="settings-content">
          {activePaneRecord && (
            <div className="settings-content-header">
              <h2 className="settings-page-title">{activePaneRecord.label}</h2>
              <p className="settings-page-description">{activePaneRecord.description}</p>
              {readOnly && (
                <div className="settings-banner-readonly" role="alert">
                  Settings file is a newer version than this app understands — changes are
                  disabled until you upgrade.
                </div>
              )}
              {notice && (
                <div className="settings-notice" role="alert">
                  {notice}
                </div>
              )}
            </div>
          )}

          {activePane && (
          <div
            key={activePane}
            className="settings-pane"
            role="tabpanel"
            id={`settings-pane-${activePane}`}
            aria-labelledby={`settings-tab-${activePane}`}
            tabIndex={0}
          >
            <div className="settings-pane-content">
            <SettingsPaneBoundary paneId={activePane}>
            {/* one scope dropdown above the four config panes. */}
            {paneHasScope(activePane) && (
              <div className="settings-scope-bar">
                <ScopeDropdown
                  selection={scopeSelection}
                  entries={scopeEntries}
                  loading={scopeLoading}
                  onOpen={() => {
                    void refreshScopeEntries();
                  }}
                  onSelect={(next) => {
                    const change = () => { setNavigationContext(undefined); setScopeFellBackNote(null); applyScope(next); };
                    if (activePane === "roles" && roleGuardRef.current) roleGuardRef.current(change); else change();
                  }}
                  countLabel={countLabel(activePane ?? "", paneCount)}
                  hint={scopeHintFor(scopeSelection, scopeEntry)}
                  fellBackNote={scopeFellBackNote}
                />
              </div>
            )}
            {navigationContext && scopeFellBackNote && !paneHasScope(activePane) && <p role="status">{scopeFellBackNote}</p>}
            {activePane === "profile" && <ProfilePane />}

            {activePane === "provider" && (
              <ProviderSettings
                store={store}
                addConnectionRequest={addConnectionRequest}
                onAddConnectionConsumed={onAddConnectionConsumed}
              />
            )}

            {activePane === "codex" && <CodexEnginePane onRequestCloseSettings={onClose} />}

            {/* the engine's proxy is now a REFERENCE into the named
                registry, not a URL field — one instance of the same picker the
                connection drawer and the Network pane's app rung use. Stacked
                after the pane it belongs to, not patched into CodexEnginePane
 itself (reasoning, unchanged). */}
            {activePane === "codex" && <ProxyRefPicker scope={{ kind: "engine", engine: "codex" }} store={store} />}

            {activePane === "claude" && <ClaudeEnginePane />}

            {/* the session context-window limit — a sibling section for the
                same reason ProxyRefPicker below is: ClaudeEnginePane owns the
                doctor bridge, not the settings store. */}
            {activePane === "claude" && <ClaudeContextWindowSection store={store} />}

            {activePane === "claude" && <ProxyRefPicker scope={{ kind: "engine", engine: "claude" }} store={store} />}

            {activePane === "permissions" && <PermissionsEditor store={store} />}

            {activePane === "permissions" && <TrustedBinariesSection store={store} />}
            {/* the default "Full browser access" switch for NEW sessions. */}
            {activePane === "permissions" && <BrowserAccessDefaultSection store={store} />}

            {/* remembered workspace-trust decisions — a SIBLING
                section after TrustedBinariesSection (same rationale: a trust
                decision is neither a permission rule nor a binary consent).
                Reads through the workspace-trust IPC, not the settings store. */}
            {activePane === "permissions" && <TrustedFoldersSection />}

            {activePane === "tools" && (
              <section className="settings-section">
                <div className="settings-section-title">Tools</div>
                <div className="settings-field">
                  <Switch label="Use direnv for Native Bash" checked={snapshot.settings.tools.direnv === true}
                    describedBy="settings-direnv-hint" disabled={readOnly}
                    onCheckedChange={(direnv) => void store.getState().setPatch({ tools: { direnv } })} />
                  <span id="settings-direnv-hint" className="settings-field-hint">Load the allowed .envrc in the workspace before each Bash command.</span>
                </div>
                <label className="settings-field">
                  <span className="settings-field-label">Tool concurrency</span>
                  <input
                    className="settings-field-input"
                    type="text"
                    inputMode="numeric"
                    value={concurrency}
                    disabled={readOnly}
                    placeholder="(default)"
                    onChange={(e) => setConcurrency(e.target.value)}
                  />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Stall timeout (ms)</span>
                  <input
                    className="settings-field-input"
                    type="text"
                    inputMode="numeric"
                    value={stallTimeoutMs}
                    disabled={readOnly}
                    placeholder="(default)"
                    onChange={(e) => setStallTimeoutMs(e.target.value)}
                  />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Retry attempts</span>
                  <input
                    className="settings-field-input"
                    type="text"
                    inputMode="numeric"
                    value={maxRetries}
                    disabled={readOnly}
                    placeholder="(default)"
                    onChange={(e) => setMaxRetries(e.target.value)}
                  />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Network retry budget (ms)</span>
                  <input
                    className="settings-field-input"
                    type="text"
                    inputMode="numeric"
                    value={networkRetryBudget}
                    disabled={readOnly}
                    placeholder="(default)"
                    onChange={(e) => setNetworkRetryBudget(e.target.value)}
                  />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Wait for network (ms)</span>
                  <input
                    className="settings-field-input"
                    type="text"
                    inputMode="numeric"
                    value={networkWait}
                    disabled={readOnly}
                    placeholder="(default 1800000)"
                    onChange={(e) => setNetworkWait(e.target.value)}
                  />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Maximum turns</span>
                  <input className="settings-field-input" type="text" inputMode="numeric" value={maxTurns}
                    disabled={readOnly} placeholder="Unlimited" aria-invalid={!maxTurnsValid} onChange={(e) => setMaxTurns(e.target.value)} />
                  {!maxTurnsValid && <span className="settings-field-error" role="alert">Enter a positive whole number or leave blank.</span>}
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Maximum turns (subagents)</span>
                  <input className="settings-field-input" type="text" inputMode="numeric" value={subagentMaxTurns}
                    disabled={readOnly} placeholder="150" aria-invalid={!subagentMaxTurnsValid} onChange={(e) => setSubagentMaxTurns(e.target.value)} />
                  {!subagentMaxTurnsValid && <span className="settings-field-error" role="alert">Enter a positive whole number or leave blank.</span>}
                  {subagentMaxTurnsValid && <span className="settings-field-hint">Whole number, 1 or more; blank = default.</span>}
                </label>
                <div className="settings-field settings-field--kit">
                  <Input label="Context window (subagents)" className="settings-field-input" type="text" inputMode="numeric"
                    value={subagentContextWindow} disabled={readOnly} placeholder="Same as the model"
                    hint="Tokens, 1,024–1,000,000. Leave blank to use the model's full window."
                    error={windowValid ? undefined : "Enter a whole number from 1,024 to 1,000,000."}
                    onChange={(e) => setSubagentContextWindow(e.target.value)} />
                </div>
                <div className="settings-field">
                  <label className="settings-field-checkbox">
                    <input type="checkbox" checked={adaptiveTurnBudget === true} disabled={readOnly}
                      onChange={(e) => setAdaptiveTurnBudget(e.target.checked)} />
                    <span>Adaptive turn budget</span>
                  </label>
                  <span className="settings-field-hint">
                    Grants extra turns while work makes real progress and learns the subagent budget from accepted tasks. Explicit limits above still win.
                  </span>
                </div>
                <label className="settings-field">
                  <span className="settings-field-label">Maximum open tabs</span>
                  <input className="settings-field-input" type="text" inputMode="numeric" value={sessionMaxTabs}
                    disabled={readOnly} placeholder="20" onChange={(e) => setSessionMaxTabs(e.target.value)} />
                </label>
                <Input label="Active agent-opened tabs" className="settings-field-input" type="text" inputMode="numeric" value={sessionAgentMax}
                  disabled={readOnly} placeholder="8" onChange={(e) => setSessionAgentMax(e.target.value)} />
                <label className="settings-field">
                  <span className="settings-field-label">Child sessions per parent</span>
                  <input className="settings-field-input" type="text" inputMode="numeric" value={sessionPerParent}
                    disabled={readOnly} placeholder="3" onChange={(e) => setSessionPerParent(e.target.value)} />
                </label>
                <label className="settings-field">
                  <span className="settings-field-label">Child sessions app-wide</span>
                  <input className="settings-field-input" type="text" inputMode="numeric" value={sessionGlobal}
                    disabled={readOnly} placeholder="8" onChange={(e) => setSessionGlobal(e.target.value)} />
                </label>
                <div className="settings-field-hint">
                  Blank leaves the existing value unchanged; an unset setting uses the default (20 tabs, 3 per parent, 8 app-wide). Active agent-opened tabs default to 8 (range 1–40); idle tabs do not count. Allowed ranges: tabs 4–40, per parent 1–8, app-wide 1–24. Changes apply without restart.
                </div>
                {sessionLimitsError !== null && (
                  <div className="settings-field-error" role="alert">{sessionLimitsError}</div>
                )}
                <div className="settings-field-row">
                  <Button size="sm" variant="primary" type="button" disabled={readOnly} onClick={() => void saveTools()}>
                    Save tools settings
                  </Button>
                </div>
              </section>
            )}

            {activePane === "vision" && <VisionPane store={store} />}

            {activePane === "experimental" && (
              <section className="settings-section">
                <div className="settings-field">
                  <Switch
                    label="Code Mode"
                    checked={snapshot.settings.tools.codeMode === true}
                    describedBy="settings-code-mode-hint"
                    disabled={readOnly}
                    onCheckedChange={(codeMode) => void store.getState().setPatch({ tools: { codeMode } })}
                  />
                  <span id="settings-code-mode-hint" className="settings-field-hint">
                    Applies the next time a Native session launches. The ANYCODE_EXPERIMENTAL_CODE_MODE environment variable takes precedence.
                  </span>
                </div>
              </section>
            )}

            {/* the app rung — the bottom of every ladder — sits above
                the registry it picks from, so "what does this app use by
                default" is answered before "what profiles exist". */}
            {activePane === "network" && <ProxyRefPicker scope={{ kind: "app" }} store={store} />}

            {activePane === "network" && <ProxyProfilesPane store={store} />}

          {/* all three panes follow the scope bar above — Global
              mode passes NO tabId (main degrades to a user-only snapshot) and
              the MCP join gets no runtime statuses (neutral details, never
              another tab's live dots); Project mode passes the chosen tab. */}
          {activePane === "mcp" && (
            <>
              {navigationContext && !mcpRuntimeTabId && <p role="status">Live status is unavailable for this scope or the original session.</p>}
              <McpServersPane servers={mcpServers} tabId={scopeRef} onCountChange={setPaneCount} />
            </>
          )}

          {/* language servers take the same scope; the live
              section needs a real tab, so it gets the folder's open tab (if any). */}
          {activePane === "language-servers" && (
            <LanguageServersPane
              tabId={lspTabId ?? undefined}
              tabStore={lspLiveTabId ? tabRegistry.getStore(lspLiveTabId) : undefined}
              onCountChange={setPaneCount}
            />
          )}

          {activePane === "skills" && <SkillsPane tabId={scopeRef} onCountChange={setPaneCount} />}

          {activePane === "subagents" && (
            <SubagentsPane tabId={scopeRef} workspace={scopeEntry?.displayPath} onCountChange={setPaneCount} />
          )}

          {/* §3.9 (part B): orchestration roles — sits right after
              Subagents (the persona/profile registry this builds on). It takes the same scope as the Subagents pane so a same-named
              md profile's override of a role is visible here, not silent. In
              Global mode the active tab still answers "will my route apply in
              the project I have open". */}
          {activePane === "roles" && (scopeRef && !rolesScopeRoot ? <p className="settings-field-hint">{rolesScope?.ref === scopeRef ? "Project unavailable." : "Loading project…"}</p> : <RolesPane tabId={scopeRef ?? activeTabId ?? undefined} projectRoot={rolesScopeRoot} registerGuard={registerRoleGuard} />)}
          {/* Catalog reads follow the navigation origin; plugin mutations remain global. */}
          {activePane === "plugins" && <PluginsPane key={navigationContext?.tabId ?? "default"} catalogTabId={navigationContext?.tabId}
            catalogOriginUnavailable={!!navigationContext && originUnavailable} onCatalogReset={() => setNavigationContext(undefined)} />}
          {activePane === "sessions-api" && <SessionsApiPane />}

          {activePane === "environment" && (
            <>
              {envStatus ? (
                <>
                  <section className="settings-section">
                    <div className="settings-section-title">Telemetry</div>
                    <div className="settings-field-row">
                      {(() => {
                        const described = describeTelemetryRow(envStatus.telemetry);
                        return (
                          <Badge status={described.tone === "muted" ? "neutral" : described.tone} label={described.text} />
                        );
                      })()}
                    </div>
                    {envStatus.telemetry?.lastWriteError && (
                      <div className="settings-field-row">
                        <span className="settings-env-warning">Last write error: {envStatus.telemetry.lastWriteError}</span>
                      </div>
                    )}
                  </section>
                  <section className="settings-section">
                    <div className="settings-section-title">Repo map</div>
                    <div className="settings-field-row">
                      {(() => {
                        const described = describeRepoMapRow(envStatus.repoMap);
                        return (
                          <Badge status={described.tone === "muted" ? "neutral" : described.tone} label={described.text} />
                        );
                      })()}
                    </div>
                  </section>
                </>
              ) : (
                <section className="settings-section">
                  <div className="settings-section-title">Environment</div>
                  <div className="settings-mcp-empty">Status unavailable for this tab.</div>
                </section>
              )}
            </>
          )}

          {activePane === "appearance" && (
            <>
              <section className="settings-section">
                <div className="settings-section-title">Appearance</div>
                <Select label="Theme" options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]}
                    value={theme}
                    disabled={readOnly}
                    onChange={(e) => changeTheme(e.target.value as "system" | "light" | "dark")}
                   />
                <div className="settings-field">
                  <span className="settings-field-label">Accent</span>
                  <AccentPicker onChange={changeAccent} />
                </div>
                <div className="settings-field">
                  <span className="settings-field-label">Density</span>
                  <div className="settings-field-row">
                    <Switch
                      type="button"
                      checked={density === "compact"}
                      aria-labelledby="settings-density-caption"
                      onCheckedChange={toggleDensity}
                     />
                    <span id="settings-density-caption" className="settings-switch-caption">
                      Compact — tighter spacing and smaller interface text
                    </span>
                  </div>
                </div>
                <div className="settings-field">
                  <span className="settings-field-label">Notifications</span>
                  <div className="settings-field-row">
                    <Switch
                      type="button"
                      checked={notifyTurnEnd}
                      aria-labelledby="settings-notify-turn-caption"
                      onCheckedChange={toggleNotifyTurnEnd}
                     />
                    <span id="settings-notify-turn-caption" className="settings-switch-caption">
                      Notify when a turn finishes in the background
                    </span>
                  </div>
                </div>
                <div className="settings-field">
                  <span className="settings-field-label">Preview</span>
                  <div className="settings-field-row">
                    <Switch
                      type="button"
                      checked={autoOpenPreview}
                      aria-labelledby="settings-auto-open-preview-caption"
                      disabled={readOnly}
                      onCheckedChange={toggleAutoOpenPreview}
                     />
                    <span id="settings-auto-open-preview-caption" className="settings-switch-caption">
                      Automatically open a preview window for HTML/Markdown files the agent writes
                    </span>
                  </div>
                </div>
                {/* 96-P0 (panel-track CUT.md §2.3): two-option segmented control, same
                    role="group" + aria-pressed + "-selected" modifier idiom as
                    StartScreen's engine picker (start-engine-switch/start-engine-choice) —
                    reused as-is rather than adding a new CSS class for this slice. */}
                <div className="settings-field">
                  <span id="settings-preview-display-mode-label" className="settings-field-label">
                    Preview location
                  </span>
                  <div
                    className="start-engine-switch"
                    role="group"
                    aria-labelledby="settings-preview-display-mode-label"
                  >
                    <button
                      type="button"
                      className={`start-engine-choice${previewDisplayMode === "panel" ? " start-engine-choice-selected" : ""}`}
                      aria-pressed={previewDisplayMode === "panel"}
                      disabled={readOnly}
                      onClick={() => changePreviewDisplayMode("panel")}
                    >
                      In the side panel
                    </button>
                    <button
                      type="button"
                      className={`start-engine-choice${previewDisplayMode === "window" ? " start-engine-choice-selected" : ""}`}
                      aria-pressed={previewDisplayMode === "window"}
                      disabled={readOnly}
                      onClick={() => changePreviewDisplayMode("window")}
                    >
                      In a separate window
                    </button>
                  </div>
                </div>
                {/* stage 4: live-reload toggle, same
                    role="switch" settings-switch idiom as autoOpen above —
                    file-backed previews follow their artifact on disk. */}
                <div className="settings-field">
                  <span className="settings-field-label">Live reload</span>
                  <div className="settings-field-row">
                    <Switch
                      type="button"
                      checked={liveReload}
                      aria-labelledby="settings-live-reload-caption"
                      disabled={readOnly}
                      onCheckedChange={toggleLiveReload}
                     />
                    <span id="settings-live-reload-caption" className="settings-switch-caption">
                      Reload file previews automatically when the file changes on disk
                    </span>
                  </div>
                </div>
              </section>
            </>
          )}

          {activePane === "shortcuts" && <KeyboardShortcutsPane store={store} />}

          {activePane === "about" && (
            <>
              <section className="settings-section">
                <div className="settings-section-title">Diagnostics</div>
                <p className="settings-field-hint">Export local performance data and filtered logs.</p>
                <div className="settings-field-row"><Button size="sm" type="button" onClick={() => {
                  setPerfExportStatus("Exporting…");
                  void window.anycode.diagnostics.exportPerformance().then(result => setPerfExportStatus(result.path ? `Saved to ${result.path}` : result.error ?? ""), () => setPerfExportStatus("Could not export diagnostics"));
                }}>Export diagnostics</Button></div>
                {perfExportStatus && <p className="settings-field-hint" role="status">{perfExportStatus}</p>}
              </section>
              <section className="settings-section">
                <div className="settings-section-title">About</div>
                <div className="settings-about-identity">
                  <BrandMark className="settings-about-mark" />
                  <div className="settings-about-text">
                    <span className="settings-about-name">
                      <span className="welcome-wordmark-any">Any</span>Code
                    </span>
                    <div className="welcome-ramp" aria-hidden="true">
                      <span className="welcome-ramp-dot welcome-ramp-plan" />
                      <span className="welcome-ramp-dot welcome-ramp-build" />
                      <span className="welcome-ramp-dot welcome-ramp-edit" />
                      <span className="welcome-ramp-dot welcome-ramp-auto" />
                      <span className="welcome-ramp-dot welcome-ramp-yolo" />
                    </div>
                    <span className="settings-about-tag">A coding agent for any provider.</span>
                    {shouldShowAppVersion(snapshot) && (
                      <span className="settings-about-version">Version {snapshot.appVersion}</span>
                    )}
                  </div>
                </div>
              </section>
              <section className="settings-section">
                <div className="settings-section-title">Updates</div>
                <div className="settings-field-row">
                  <UpdateProgressStatus status={updateStatus} />
                </div>
                <div className="settings-field-row">
                  {updateStatus.kind === "downloaded" ? (
                    <Button size="sm" variant="primary"
                      type="button"
                      onClick={() => void store.getState().installUpdate()}
                    >
                      Restart to install
                    </Button>
                  ) : updateStatus.kind === "available" ? (
                    updateStatus.manualOnly ? (
                      // defect 2: darwin has no Developer ID yet — an
                      // in-app Download button would only fail (Squirrel.Mac
                      // rejects the ad-hoc signature mismatch), so this opens
                      // the release page instead of downloading anything.
                      <Button size="sm" variant="primary"
                        type="button"
                        onClick={() => void store.getState().openReleasesUpdate()}
                      >
                        Open GitHub Releases
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary"
                        type="button"
                        onClick={() => void store.getState().downloadUpdate()}
                      >
                        Download v{updateStatus.version}
                      </Button>
                    )
                  ) : (
                    <Button size="sm" variant="secondary"
                      type="button"
                      disabled={updateStatus.kind === "checking" || updateStatus.kind === "downloading"}
                      onClick={() => void store.getState().checkForUpdates()}
                    >
                      Check for updates
                    </Button>
                  )}
                </div>
              </section>
              <section className="settings-section">
                <div className="settings-section-title">Acknowledgements</div>
                <p className="settings-about-ack">
                  Built with Electron, React, the Vercel AI SDK, the Model Context Protocol SDK,
                  zustand, marked, Shiki, xterm.js, node-pty, and Lobe Icons (MIT).
                </p>
              </section>
            </>
          )}
            </SettingsPaneBoundary>
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface OAuthCredentialBlockProps {
  entry: CatalogSummaryEntry;
  /* */
  status: SecretStatus | undefined;
  /** True while THIS provider's sign-in round-trip is in flight (settings-store's `oauthPendingProviderId === entry.id`). */
  pending: boolean;
  readOnly: boolean;
  onSignIn: () => void;
  onCancel: () => void;
  onSignOut: () => void;
}

/**
 * OAuth credential block (design §5 point 4): "Sign in" (pending -> "waiting
 * for browser…" + Cancel) / "Signed in" -> "Sign out". Never renders
 * anything beyond a `SecretStatus`-derived badge — no account label, no
 * token, structurally nothing else is available to render (custody).
 */
export function OAuthCredentialBlock({ entry, status, pending, readOnly, onSignIn, onCancel, onSignOut }: OAuthCredentialBlockProps) {
  const described = describeOAuthStatus(status);
  return (
    <div className="settings-oauth-block">
      <div className="settings-field-row">
        <span className={`settings-secret-status settings-secret-status-${described.tone}`}>{described.text}</span>
      </div>
      {pending ? (
        <div className="settings-field-row">
          <span className="settings-oauth-pending">Waiting for browser sign-in…</span>
          <Button variant="secondary" type="button" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="settings-field-row">
          {status?.set ? (
            <Button variant="danger" type="button" data-automation="clear-key" disabled={readOnly} onClick={onSignOut}>
              Sign out
            </Button>
          ) : (
            <Button variant="primary" type="button" disabled={readOnly} onClick={onSignIn}>
              Sign in with {entry.name}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export interface SettingsDialogProps {
  /** Injectable screen for isolated dialog/navigation tests. */
  screenComponent?: ComponentType<SettingsScreenProps>;
  open: boolean;
  onClose(): void;
  store?: SettingsStoreApi;
}

/**
 * Non-intrusive global notice (design §6): a compact fixed banner that shows
 * ONLY for the two states worth surfacing unprompted (`available` /
 * `downloaded`, `shouldShowUpdateBanner`) — text plus a direct action (when
 * downloaded, "Restart to install"; defect 2, when darwin's
 * manual-only `available`, "Open GitHub Releases"), so the update is
 * actionable without ever needing to open Settings. Consent-first
 * throughout: install/download only fire on an explicit click here.
 *
 * The banner is also dismissable (close button): a notice pinned to the top
 * edge for the life of a release is intrusive, and the manual-only darwin
 * path has no in-app action that would ever clear it. Dismissal is keyed by
 * the message rather than a hidden flag (update-dismissal.ts), so a newer
 * version — or this one reaching `downloaded` — raises the banner again.
 */
function UpdateNoticeBanner({ status, store }: { status: UpdateStatus; store: SettingsStoreApi }) {
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissedUpdateBanner());
  if (!shouldShowUpdateBanner(status) || isUpdateBannerDismissed(status, dismissed)) {
    return null;
  }
  return (
    <div className="update-banner" role="status">
      <span className="update-banner-text">{updateStatusText(status)}</span>
      {status.kind === "downloaded" && (
        <button type="button" className="update-banner-action" onClick={() => void store.getState().installUpdate()}>
          Restart to install
        </button>
      )}
      {showsManualUpdateLink(status) && (
        <button type="button" className="update-banner-action" onClick={() => void store.getState().openReleasesUpdate()}>
          Open GitHub Releases
        </button>
      )}
      <button
        type="button"
        className="update-banner-dismiss"
        aria-label="Dismiss update notice"
        title="Dismiss"
        onClick={() => setDismissed(dismissUpdateBanner(status))}
      >
        <X />
      </button>
    </div>
  );
}

/**
 * Native-`<dialog>` wrapper around `SettingsScreen` for App.tsx's ready-state
 * settings button — same showModal/Esc pattern as PermissionModal/
 * SessionPicker. Slice 2.6 §6: this component is UNCONDITIONALLY mounted by
 * App.tsx regardless of `open` (only the `<dialog>` itself was previously
 * conditional), so it is the one place in this lane that is always alive for
 * the app's whole lifetime — the push subscription lives here (not only in
 * `SettingsScreen`, which unmounts whenever the dialog is closed) so the
 * compact `UpdateNoticeBanner` above keeps receiving status pushes even while
 * Settings is closed. `SettingsScreen`'s own subscribe (for the
 * WelcomeScreen-embedded, pre-configuration case, which never reaches this
 * wrapper) is a harmless second listener when both happen to be mounted at
 * once — same idempotent `set()`.
 */
export function SettingsDialog({ open, onClose, store = useSettingsStore, screenComponent: Screen = SettingsScreen }: SettingsDialogProps) {
  useProviderQuotaPoll(open);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const leaveGuardRef = useRef<((action: () => void, onCancel?: () => void) => void) | null>(null);
  const registerLeaveGuard = useCallback((guard: ((action: () => void, onCancel?: () => void) => void) | null) => { leaveGuardRef.current = guard; }, []);
  const updateStatus = useStore(store, (s) => s.updateStatus);
  // P7.23/F24 W2 pane-select seam (cut §4.6): held HERE, not in
  // `SettingsScreen`, because this component is unconditionally mounted for
  // the app's whole lifetime (see the class doc comment above) while
  // `SettingsScreen` mounts/unmounts with `open`. A slash-menu MCP/Skills
  // command dispatches "settings.open" (App.tsx) immediately followed by
  // this event, synchronously, in the same tick — if the listener lived on
  // `SettingsScreen` instead, the very first open of a session would race
  // its own not-yet-mounted effect and drop the pane. Anchoring the listener
  // here guarantees it's already registered before any such pair can fire.
  const [selectedPane, setSelectedPane] = useState<SettingsPaneId | null>(null);
  const paneRequestSequence = useRef(0);
  const [paneRequest, setPaneRequest] = useState<SettingsPaneRequest>();
  const consumePaneRequest = useCallback((token: number) => {
    setPaneRequest((pending) => pending?.token === token ? undefined : pending);
  }, []);
  // an outstanding "add connection" request, as a monotonic TOKEN
  // (0 = none). Held HERE (like `selectedPane` above) because this component is
  // unconditionally mounted while `ProviderSettings` only exists once the
  // dialog is open on the Provider pane — so a request that lands before that
  // listener exists is retained, not dropped. A counter, not a boolean: pane
  // selection is idempotent, so a repeat request must still be VISIBLE
  // downstream (see `applyAddConnectionRequest`). Cleared by
  // `consumeAddConnection` once Provider has opened the drawer (or deliberately
  // dropped it, e.g. readOnly).
  const [addConnectionRequest, setAddConnectionRequest] = useState(0);
  const consumeAddConnection = useCallback(() => setAddConnectionRequest(0), []);
  const cancelPaneRequest = useCallback(() => setSelectedPane(null), []);

  useEffect(() => {
    function onSelectPane(event: Event): void {
      const detail = parseSettingsPaneSelection((event as CustomEvent<unknown>).detail, SETTINGS_PANES.map((pane) => pane.id));
      if (detail === null) return;
      const token = ++paneRequestSequence.current;
      if (typeof detail === "string") {
        setPaneRequest(undefined);
        setSelectedPane(detail);
      } else {
        setAddConnectionRequest(0);
        setSelectedPane(null);
        setPaneRequest({ ...detail, token });
      }
    }
    window.addEventListener(SETTINGS_SELECT_PANE_EVENT, onSelectPane);
    return () => window.removeEventListener(SETTINGS_SELECT_PANE_EVENT, onSelectPane);
  }, []);

  // the dedicated add-connection seam. Same always-mounted
  // lifetime as the pane-select listener above, so the request is captured
  // before the dialog has had a chance to open. `applyAddConnectionRequest`
  // selects the Provider pane AND bumps the token; the token — not the pane,
  // which may already read "provider" — is what makes each request observable
  // on an already-mounted `SettingsScreen`.
  useEffect(() => {
    function onAddConnection(): void {
      setPaneRequest(undefined);
      applyAddConnectionRequest(setSelectedPane, () => setAddConnectionRequest((n) => n + 1));
    }
    window.addEventListener(SETTINGS_ADD_CONNECTION_EVENT, onAddConnection);
    return () => window.removeEventListener(SETTINGS_ADD_CONNECTION_EVENT, onAddConnection);
  }, []);

  useEffect(() => {
    return store.getState().subscribeUpdates();
  }, [store]);

  // W11-FIX (W13 live-dogfood finding): same one-time,
  // whole-app-lifetime wiring as `subscribeUpdates` above — a real request
  // outcome's advisory health (main's `applyConnectionHealthEvent`)
  // deliberately never fires the normal settings `onMutation` broadcast, so
  // without this the connection grid stayed on a stale reading (Unchecked,
  // or a prior status) until some UNRELATED settings mutation happened to
  // refresh the snapshot.
  useEffect(() => {
    return store.getState().subscribeProviderHealth();
  }, [store]);

  // same one-time wiring as health above — main's throttled
  // `lastQuota` write (connection-quota.ts) never fires the settings
  // `onMutation` broadcast either, so without this a quota line painted live
  // in the renderer's in-memory snapshot would vanish on the next snapshot
  // refresh until the write happened to be followed by an unrelated mutation.
  useEffect(() => {
    return store.getState().subscribeProviderQuota();
  }, [store]);

  // R17 a11y: capture the pre-open focus when the dialog opens and restore it
  // when it closes. SettingsDialog is unconditionally mounted (see the note
  // below), so this is keyed on `open`, not mount; on close the `if (!open)
  // return` below React-unmounts the <dialog> before its own close()/return-
  // focus can run, so focus would otherwise drop to <body>. Declared before the
  // showModal effect so the capture precedes showModal()'s focus steal.
  useEffect(() => {
    if (!open) {
      return;
    }
    const previouslyFocused = document.activeElement as HTMLElement | null;
    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open) {
    return <UpdateNoticeBanner status={updateStatus} store={store} />;
  }

  return (
    <>
      <UpdateNoticeBanner status={updateStatus} store={store} />
      <dialog
        ref={dialogRef}
        className="settings-dialog"
        aria-label="Settings"
        onCancel={(event) => {
          // item 4: React propagates the non-bubbling native `cancel`
          // up the REACT tree, so a nested ConnectionDrawer's Escape also lands
          // here — act only when THIS dialog is the cancel's own target, so the
          // drawer's Escape closes only the drawer, never Settings from under it.
          if (!isOwnDialogCancel(event)) {
            return;
          }
          event.preventDefault();
          if (leaveGuardRef.current) leaveGuardRef.current(onClose); else onClose();
        }}
      >
        <Screen
          store={store}
          paneRequest={paneRequest}
          onPaneRequestConsumed={consumePaneRequest}
          onClose={onClose}
          registerLeaveGuard={registerLeaveGuard}
          initialPane={selectedPane ?? undefined}
          onPaneRequestCancelled={cancelPaneRequest}
          addConnectionRequest={addConnectionRequest}
          onAddConnectionConsumed={consumeAddConnection}
        />
      </dialog>
    </>
  );
}
