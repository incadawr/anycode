/**
 * Selector catalog for the Sessions API `list_session_options` tool: which
 * engines, connections/accounts, models, efforts and permission modes a client
 * may pass to `create_session`. Pure over injected readers so it is testable
 * without Electron. The output carries ids and labels only — never URLs, keys
 * or file paths.
 */
import type { SessionEngineId, SessionOptionConnection, SessionOptionEngine, SessionOptionsCatalog } from "@anycode/core/sessions-api-contract";
import { PERMISSION_MODES } from "@anycode/core";
import { listConnectionTargets } from "../host/list-connections.js";
import { CODEX_PERMISSION_PRESETS, DEFAULT_CODEX_PRESET } from "../host/engines/codex/presets.js";
import { CLAUDE_PERMISSION_PRESETS, DEFAULT_CLAUDE_PRESET } from "../host/engines/claude/presets.js";
import type { CodexAccountOption } from "../shared/codex-account.js";
import type { EngineModelChoice } from "../shared/protocol.js";
import type { AnycodeSettings } from "../shared/settings.js";

export interface SessionOptionsCatalogDeps {
  currentSettings(): AnycodeSettings;
  listCodexAccounts(): CodexAccountOption[];
  /** The Codex doctor's in-memory verdict for an account (`system` or a profile id), if any. */
  codexReport(profileId: string): { status: string; models?: EngineModelChoice[] } | undefined;
  /** Claude doctor says the CLI is installed and signed in. */
  claudeReady(): boolean;
  /** Cached Claude model catalog (may be empty). */
  claudeModels(): EngineModelChoice[];
}

/** Core's default permission mode when `create_session` omits `mode`. */
const DEFAULT_CORE_MODE = "build";

const titleCase = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

function nativeModels(models: EngineModelChoice[] | undefined) {
  return (models ?? []).map((m) => ({ id: m.id, label: m.label ?? m.id, efforts: [...(m.efforts ?? [])], default: false }));
}

function coreEngine(settings: AnycodeSettings): SessionOptionEngine {
  const targets = listConnectionTargets(settings);
  const activeId = settings.provider.activeConnectionId;
  const connections: SessionOptionConnection[] = targets.connections.map((c) => ({
    id: c.id,
    label: c.label ?? c.id,
    default: c.id === activeId,
    modelsKnown: c.models.length > 0,
    models: c.models.map((m) => ({ id: m.id, label: m.id, efforts: [...(m.effortLevels ?? [])], default: m.default })),
  }));
  return {
    id: "core", label: "AnyCode", available: connections.length > 0, connectionLabel: "Connection", connections,
    modes: PERMISSION_MODES.map((id) => ({ id, label: titleCase(id) })), defaultMode: DEFAULT_CORE_MODE,
  };
}

function codexEngine(deps: SessionOptionsCatalogDeps, settings: AnycodeSettings): SessionOptionEngine {
  const accounts = deps.listCodexAccounts();
  const defaultId = settings.codex?.activeProfileId ?? "system";
  const connections: SessionOptionConnection[] = accounts.map((a) => {
    const report = deps.codexReport(a.id);
    const models = report?.status === "ready" ? nativeModels(report.models) : [];
    return { id: a.id, label: a.label, default: a.id === defaultId, modelsKnown: models.length > 0, models };
  });
  return {
    id: "codex", label: "Codex", available: accounts.some((a) => deps.codexReport(a.id)?.status === "ready"),
    connectionLabel: "Account", connections,
    modes: CODEX_PERMISSION_PRESETS.map((p) => ({ id: p.id, label: p.label })), defaultMode: DEFAULT_CODEX_PRESET,
  };
}

function claudeEngine(deps: SessionOptionsCatalogDeps): SessionOptionEngine {
  const available = deps.claudeReady();
  const models = available ? nativeModels(deps.claudeModels()) : [];
  return {
    id: "claude", label: "Claude", available, connectionLabel: null,
    connections: [{ id: "default", label: "Claude", default: true, modelsKnown: models.length > 0, models }],
    modes: CLAUDE_PERMISSION_PRESETS.map((p) => ({ id: p.id, label: p.label })), defaultMode: DEFAULT_CLAUDE_PRESET,
  };
}

export function buildSessionOptionsCatalog(deps: SessionOptionsCatalogDeps, workspace: string): SessionOptionsCatalog {
  const settings = deps.currentSettings();
  const engines: SessionOptionEngine[] = [coreEngine(settings), codexEngine(deps, settings), claudeEngine(deps)];
  const defaultEngine: SessionEngineId = engines.find((e) => e.id === "core" && e.available)?.id ?? engines.find((e) => e.available)?.id ?? "core";
  return { workspace, defaultEngine, engines };
}
