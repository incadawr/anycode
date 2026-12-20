import type { SessionConfigOption, SessionModeState } from "@agentclientprotocol/sdk";
import type {
  SessionEngineId,
  SessionOptionConnection,
  SessionOptionEngine,
  SessionOptionModel,
  SessionOptionsCatalog,
} from "@anycode/core/sessions-api-contract";

export const DEFAULT_VALUE = "default";

/** What the user picked. Every field is always a valid value of the current catalog (see `normalize`). */
export interface Selection {
  engine: SessionEngineId;
  connection: string;
  model: string;
  effort: string;
  mode: string;
}

/** Startup preferences (shim flags) for clients that never draw `configOptions`. */
export type Preferences = Partial<Selection>;

export type SelectionField = keyof Selection;
const targetValue = (engine: string, connection: string, model: string) => `@anycode:${JSON.stringify([engine, connection, model])}`;

const DEPENDENTS: Record<SelectionField, SelectionField[]> = {
  engine: ["connection", "model", "effort", "mode"],
  connection: ["model", "effort"],
  model: ["effort"],
  effort: [],
  mode: [],
};

function engineOf(catalog: SessionOptionsCatalog, id: string): SessionOptionEngine | undefined {
  return catalog.engines.find((engine) => engine.id === id);
}

function connectionOf(engine: SessionOptionEngine, id: string): SessionOptionConnection | undefined {
  return engine.connections.find((connection) => connection.id === id);
}

function modelsOf(_engine: SessionOptionEngine, connection: SessionOptionConnection | undefined): SessionOptionModel[] {
  return connection?.models ?? [];
}

/**
 * Efforts that apply: the chosen model's, or the connection default's for "default". When no model is
 * marked default (Codex/Claude), the union over the connection's models is offered; the server validates.
 */
function effortsFor(engine: SessionOptionEngine, connection: SessionOptionConnection | undefined, model: string): string[] {
  const models = modelsOf(engine, connection);
  if (model !== DEFAULT_VALUE) return models.find((candidate) => candidate.id === model)?.efforts ?? [];
  const own = models.find((candidate) => candidate.default);
  if (own) return own.efforts;
  return [...new Set(models.flatMap((candidate) => candidate.efforts))];
}

function pickEngine(catalog: SessionOptionsCatalog, wanted: string | undefined): SessionOptionEngine | undefined {
  const wantedEngine = wanted ? engineOf(catalog, wanted) : undefined;
  if (wantedEngine?.available) return wantedEngine;
  const fallback = engineOf(catalog, catalog.defaultEngine);
  if (fallback?.available) return fallback;
  return catalog.engines.find((engine) => engine.available) ?? wantedEngine ?? fallback ?? catalog.engines[0];
}

/** Resolve a (possibly partial or stale) selection against the catalog; invalid fields fall back to defaults. */
export function normalize(catalog: SessionOptionsCatalog, wanted: Preferences): Selection {
  const engine = pickEngine(catalog, wanted.engine);
  if (!engine) return { engine: catalog.defaultEngine, connection: DEFAULT_VALUE, model: DEFAULT_VALUE, effort: DEFAULT_VALUE, mode: "" };
  const connection =
    (wanted.connection ? connectionOf(engine, wanted.connection) : undefined) ??
    engine.connections.find((candidate) => candidate.default) ??
    engine.connections[0];
  const models = modelsOf(engine, connection);
  const model = wanted.model && models.some((candidate) => candidate.id === wanted.model) ? wanted.model : DEFAULT_VALUE;
  const efforts = effortsFor(engine, connection, model);
  const effort = wanted.effort && efforts.includes(wanted.effort) ? wanted.effort : DEFAULT_VALUE;
  const mode = wanted.mode && engine.modes.some((candidate) => candidate.id === wanted.mode) ? wanted.mode : engine.defaultMode;
  return { engine: engine.id, connection: connection?.id ?? DEFAULT_VALUE, model, effort, mode };
}

/** Apply one change; dependent fields reset to their defaults. Returns undefined when `value` is not offered. */
export function applyChange(catalog: SessionOptionsCatalog, current: Selection, field: SelectionField, value: string): Selection | undefined {
  if (field === "model" && value.startsWith("@anycode:")) {
    try {
      const [engine, connection, model] = JSON.parse(value.slice(9)) as string[];
      const e = engineOf(catalog, engine!);
      const c = e && connectionOf(e, connection!);
      if (!e?.available || !c || (model !== DEFAULT_VALUE && !c.models.some((m) => m.id === model))) return undefined;
      return normalize(catalog, { engine: e.id, connection: c.id, model, ...(e.id === current.engine ? { mode: current.mode } : {}) });
    } catch { return undefined; }
  }
  const next: Preferences = { ...current, [field]: value };
  for (const dependent of DEPENDENTS[field]) delete next[dependent];
  const resolved = normalize(catalog, next);
  if (field === "effort" && value === DEFAULT_VALUE) return resolved;
  return resolved[field] === value ? resolved : undefined;
}

const option = (value: string, name: string, description?: string) => ({ value, name, ...(description ? { description } : {}) });

export interface ConfigState {
  options: SessionConfigOption[];
  modes: SessionModeState;
}

/**
 * Build the selectors for the current selection. `locked` (a live task) narrows engine, connection
 * and model to the single chosen value: they cannot change once the task exists.
 */
export function buildConfig(catalog: SessionOptionsCatalog, selection: Selection, locked: boolean): ConfigState {
  const engine = engineOf(catalog, selection.engine);
  const connection = engine ? connectionOf(engine, selection.connection) : undefined;
  const select = (id: string, name: string, category: string | null, currentValue: string, options: ReturnType<typeof option>[], description?: string): SessionConfigOption => ({
    id,
    name,
    type: "select",
    ...(category ? { category } : {}),
    ...(description ? { description } : {}),
    currentValue,
    options,
  });

  const engineChoices = (locked ? catalog.engines.filter((candidate) => candidate.id === selection.engine) : catalog.engines).map((candidate) =>
    option(candidate.id, candidate.available ? candidate.label : `${candidate.label} (not set up)`),
  );
  const options: SessionConfigOption[] = [select("engine", "Engine", "_engine", selection.engine, engineChoices)];

  if (engine && engine.connectionLabel !== null) {
    const choices = (locked ? engine.connections.filter((candidate) => candidate.id === selection.connection) : engine.connections).map((candidate) => option(candidate.id, candidate.label));
    options.push(select("connection", engine.connectionLabel, "_connection", selection.connection, choices));
  }

  if (engine) {
    const models = modelsOf(engine, connection);
    const label = (e: SessionOptionEngine, c: SessionOptionConnection | undefined, model: string) => {
      const modelLabel = model === DEFAULT_VALUE
        ? `Default${c?.models.find((m) => m.default) ? ` (${c.models.find((m) => m.default)!.label})` : ""}`
        : c?.models.find((m) => m.id === model)?.label ?? model;
      return [e.label, c?.label, modelLabel].filter(Boolean).join(" / ");
    };
    const choices = locked
      ? [option(selection.model, label(engine, connection, selection.model))]
      : [option(DEFAULT_VALUE, label(engine, connection, DEFAULT_VALUE)), ...models.map((model) => option(model.id, label(engine, connection, model.id))),
        ...catalog.engines.filter((e) => e.available).flatMap((e) => e.connections.filter((c) => e.id !== engine.id || c.id !== connection?.id).flatMap((c) => [
          option(targetValue(e.id, c.id, DEFAULT_VALUE), label(e, c, DEFAULT_VALUE)),
          ...c.models.map((m) => option(targetValue(e.id, c.id, m.id), label(e, c, m.id))),
        ]))];
    options.push(select("model", "Model", "model", selection.model, choices));

    const efforts = effortsFor(engine, connection, selection.model);
    // The default effort cannot be restored on a live task, so it is listed only while it is the current value.
    const withDefault = !locked || selection.effort === DEFAULT_VALUE;
    options.push(select("effort", "Effort", "thought_level", selection.effort, [...(withDefault ? [option(DEFAULT_VALUE, "Default")] : []), ...efforts.map((id) => option(id, id))]));
    options.push(select("mode", "Mode", "mode", selection.mode, engine.modes.map((mode) => option(mode.id, mode.label))));
  }

  const modes: SessionModeState = {
    currentModeId: selection.mode,
    availableModes: (engine?.modes ?? []).map((mode) => ({ id: mode.id, name: mode.label })),
  };
  return { options, modes };
}

export interface CreateParams {
  engine: SessionEngineId;
  model?: string;
  connection?: string;
  account?: string;
  effort?: string;
  mode?: string;
}

/** Map a selection to `create_session` arguments (without `workspace`). */
export function toCreateParams(catalog: SessionOptionsCatalog, selection: Selection): CreateParams {
  const engine = engineOf(catalog, selection.engine);
  const params: CreateParams = { engine: selection.engine };
  if (selection.engine === "core") {
    if (selection.connection !== DEFAULT_VALUE) params.connection = selection.connection;
    if (selection.model !== DEFAULT_VALUE) params.model = selection.model;
  } else {
    if (selection.engine === "codex" && selection.connection !== DEFAULT_VALUE) params.account = selection.connection;
    if (selection.model !== DEFAULT_VALUE) params.model = selection.model;
  }
  if (selection.effort !== DEFAULT_VALUE) params.effort = selection.effort;
  if (selection.mode && selection.mode !== engine?.defaultMode) params.mode = selection.mode;
  return params;
}
