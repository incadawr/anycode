import {
  modelDictionaryEntry,
  openCodeGoCatalogEntry,
  resolveOpenCodeGoEndpointPolicy,
  mapForeignEffortLevels,
  reasoningEffortOnWire,
  resolveChildReasoningEffort,
  resolveEffortLevels,
  unknownModelProfileRow,
  resolveReasoningEffort,
  UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS,
  type CatalogProviderEntry,
  type LiveModelCapabilities,
  type ProviderTransport,
  type ReasoningEffort,
} from "@anycode/core";
import { connectionContextWindow } from "../shared/connection-context-window.js";
import type { ProviderConnection } from "../shared/settings.js";
import { applyModelReasoningOverride, modelOverrideFor } from "../shared/model-overrides.js";

const EFFORT_ORDER: ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function parseCoreEffort(value: unknown): ReasoningEffort | undefined {
  return EFFORT_ORDER.find(tier => tier === value);
}

/** Pick the closest supported tier; ties favor the lower tier. */
export function nearestSupportedEffort(tier: ReasoningEffort, levels: ReasoningEffort[] | undefined): ReasoningEffort {
  if (!levels?.length || levels.includes(tier)) return tier;
  const rank = EFFORT_ORDER.indexOf(tier);
  return [...levels].sort((a, b) => Math.abs(EFFORT_ORDER.indexOf(a) - rank) - Math.abs(EFFORT_ORDER.indexOf(b) - rank) || EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[0]!;
}

type ConnectionSettings = Pick<ProviderConnection, "modelOverrides" | "reasoningEffort" | "modelCapabilities" | "pricing">;

type ConnectionInventory = Pick<ProviderConnection, "model" | "models" | "visibleModels" | "modelCapabilities" | "modelRoutes"> & { customModels?: readonly string[] };

export function connectionOffersModel(
  model: string, defaultModel: string, connection: ConnectionInventory | null | undefined,
  entry: CatalogProviderEntry | undefined, goProviderId?: string,
): boolean {
  if (goProviderId) return resolveOpenCodeGoEndpointPolicy(goProviderId, model, connection?.modelRoutes).kind === "route";
  return model === defaultModel || model === connection?.model ||
    connection?.models?.includes(model) === true || connection?.visibleModels?.includes(model) === true ||
    connection?.customModels?.includes(model) === true || Object.hasOwn(connection?.modelCapabilities ?? {}, model) ||
    entry?.models.some(row => row.id === model) === true;
}

export function goCatalogLookup(entry: CatalogProviderEntry | undefined, automaticRouting: boolean | undefined,
  readConnection: () => Pick<ProviderConnection, "modelRoutes"> | null | undefined) {
  if (!automaticRouting || !entry) return undefined;
  let routes = readConnection()?.modelRoutes;
  let snapshot: Map<string, CatalogProviderEntry | undefined> | undefined;
  const refresh = () => {
    const connection = readConnection();
    if (connection !== null) routes = connection?.modelRoutes;
  };
  return Object.assign((model: string) => {
    if (snapshot === undefined) {
      refresh();
      return openCodeGoCatalogEntry(entry, model, routes);
    }
    if (!snapshot.has(model)) snapshot.set(model, openCodeGoCatalogEntry(entry, model, routes));
    return snapshot.get(model);
  }, {
    withSnapshot<T>(read: () => T): T {
      if (snapshot !== undefined) return read();
      refresh();
      snapshot = new Map();
      try { return read(); }
      finally { snapshot = undefined; }
    },
  });
}

/** Refresh only at model switches and turn starts, never during a running model call. */
export function createConnectionModelSettings(deps: {
  connection?: ConnectionSettings;
  readConnection?: () => ConnectionSettings | undefined | null;
  initialReadSucceeded?: boolean;
  catalogEntry?: CatalogProviderEntry;
  catalogEntryFor?: ((model: string) => CatalogProviderEntry | undefined) & { withSnapshot?<T>(read: () => T): T };
  transport?: ProviderTransport;
  envReasoningEffort?: ReasoningEffort;
  envReasoningEffortModel?: string;
  envReasoningEffortFromSettings?: boolean;
  envEffortLevels?: ReasoningEffort[];
  envContextWindow?: number;
  envContextWindowModel?: string;
  envContextWindowFromSettings?: boolean;
  liveCapabilitiesFor(model: string): LiveModelCapabilities | undefined;
}) {
  let connection = deps.connection;
  let hasReadConnection = deps.connection !== undefined || deps.initialReadSucceeded === true;
  let fingerprint = JSON.stringify(connection);
  const selected = new Map<string, ReasoningEffort>();
  const invalidated = new Set<string>();
  let adjustment: { from: ReasoningEffort; to: ReasoningEffort } | undefined;

  function entryFor(model: string) {
    const override = modelOverrideFor(connection, model);
    if (deps.catalogEntryFor) {
      const entry = deps.catalogEntryFor(model);
      if (!entry || override?.reasoningSupported !== false) return entry;
      return { ...entry, models: entry.models.map(row => row.id === model ? { ...row, reasoning: false, effortLevels: undefined, defaultEffort: undefined } : row) };
    }
    let entry = modelDictionaryEntry(model, deps.catalogEntry, override?.catalogMatchDisabled === true);
    const live = connection?.modelCapabilities?.[model];
    if (entry && (live?.contextWindow || live?.maxOutputTokens)) {
      const previous = entry.models.find(row => row.id === model);
      // An unlisted model keeps the provider's reasoning profile on the synthetic row.
      const base = previous ?? unknownModelProfileRow(model, entry, live);
      entry = { ...entry, models: [...entry.models.filter(row => row.id !== model), { ...base, id: model, contextWindow: live.contextWindow ?? previous?.contextWindow ?? UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS, ...(live.maxOutputTokens ? { maxOutputTokens: live.maxOutputTokens } : {}) }] };
    }
    if (entry && (entry !== deps.catalogEntry || override?.reasoningSupported === false)) {
      const live = capabilitiesFor(model);
      const off = (override?.reasoningEffort ?? connection?.reasoningEffort) === "off" || override?.effortLevels?.includes("off");
      const supported = override?.reasoningSupported;
      if (off || supported !== undefined || live) return { ...entry, models: entry.models.map((row) => row.id !== model ? row : {
        ...row,
        ...(live?.reasoning !== undefined ? { reasoning: live.reasoning } : {}),
        ...(live?.effortLevels !== undefined ? { effortLevels: mapForeignEffortLevels(live.effortLevels) } : {}),
        ...(live?.thinkingAlwaysOn !== undefined ? { thinkingAlwaysOn: live.thinkingAlwaysOn } : {}),
        ...(live?.defaultEffort !== undefined ? { defaultEffort: live.defaultEffort } : {}),
        ...(supported === true && !(live?.reasoning ?? row.reasoning) ? { reasoning: true, effortLevels: ["off", "low", "medium", "high", "xhigh", "max"] as ReasoningEffort[] } : {}),
        ...(off ? { thinkingAlwaysOn: false, supportsExplicitOff: true, effortLevels: ["off" as const, ...(live?.effortLevels !== undefined ? mapForeignEffortLevels(live.effortLevels) : row.effortLevels ?? []).filter(level => level !== "off")] } : {}),
        ...(supported === false ? { reasoning: false, thinkingAlwaysOn: false, effortLevels: undefined, defaultEffort: undefined } : {}),
      }) };
    }
    return entry;
  }

  function capabilitiesFor(model: string): LiveModelCapabilities | undefined {
    const map = connection?.modelCapabilities;
    const live = deps.readConnection !== undefined
      ? map !== undefined && Object.hasOwn(map, model) ? map[model] : undefined
      : deps.liveCapabilitiesFor(model);
    return applyModelReasoningOverride(deps.catalogEntryFor ? undefined : live, modelOverrideFor(connection, model)?.reasoningSupported);
  }

  function effortFor(model: string): ReasoningEffort | undefined {
    const envApplies = (!deps.envReasoningEffortFromSettings || !hasReadConnection) && deps.envReasoningEffort !== undefined &&
      (deps.envReasoningEffortModel === undefined || deps.envReasoningEffortModel === model);
    return selected.get(model) ?? (envApplies ? deps.envReasoningEffort : undefined) ??
      modelOverrideFor(connection, model)?.reasoningEffort ?? connection?.reasoningEffort;
  }

  function declaredLevels(model: string) {
    const override = modelOverrideFor(connection, model);
    return deps.envEffortLevels ?? (override?.reasoningSupported === false ? undefined : override?.effortLevels);
  }

  function wireTier(model: string, tier: ReasoningEffort): ReasoningEffort | undefined {
    if (deps.catalogEntryFor) {
      return resolveEffortLevels(model, entryFor(model), capabilitiesFor(model))?.includes(tier) ? tier : undefined;
    }
    return deps.transport === undefined ? tier
      : reasoningEffortOnWire(tier, model, deps.transport, deps.catalogEntry?.name, deps.envEffortLevels);
  }

  function effortLevelsFor(model: string) {
    const declared = declaredLevels(model);
    if (deps.transport === "anthropic-messages" && deps.catalogEntry === undefined && !deps.catalogEntryFor) {
      const levels = declared ?? resolveEffortLevels(model, undefined, capabilitiesFor(model));
      // Budget-only xhigh uses the same request as high. Keep that encoding
      // available even when the connection listed xhigh without listing high.
      if (levels?.includes("xhigh") && wireTier(model, "xhigh") === "high") {
        return [...new Set(levels.map(tier => tier === "xhigh" ? "high" as const : tier))]
          .filter(tier => wireTier(model, tier) === tier);
      }
    }
    return declared?.filter(tier => wireTier(model, tier) === tier);
  }

  function availableEffortLevels(model: string): ReasoningEffort[] | undefined {
    const entry = entryFor(model);
    const live = capabilitiesFor(model);
    const explicit = effortLevelsFor(model);
    return resolveEffortLevels(model, entry, live, explicit)?.filter(tier => {
      if (wireTier(model, tier) !== tier) return false;
      const resolved = resolveReasoningEffort(model, entry, tier, live, explicit);
      // Legacy off is implemented by omitting effort on these transports.
      return resolved === tier || (tier === "off" && resolved === undefined);
    });
  }

  function isDeclaredAliasTarget(model: string, tier: ReasoningEffort): boolean {
    return declaredLevels(model)?.some(value => value !== tier && wireTier(model, value) === tier) === true;
  }

  function normalize(model: string, tier: ReasoningEffort): ReasoningEffort {
    const levels = availableEffortLevels(model);
    const wire = wireTier(model, tier);
    if (wire !== undefined && (levels?.includes(wire) || isDeclaredAliasTarget(model, wire))) return wire;
    return nearestSupportedEffort(tier, levels);
  }

  function effective(model: string, tier: ReasoningEffort | undefined, vocabulary?: { levels: ReasoningEffort[] | undefined }): ReasoningEffort | undefined {
    if (tier === "off" && (vocabulary ? vocabulary.levels : availableEffortLevels(model))?.includes("off")) return "off";
    // A legacy declared alias may still encode a tier outside the narrowed
    // picker vocabulary. Preserve its applied value without widening the list.
    if (tier !== undefined && isDeclaredAliasTarget(model, tier)) return tier;
    const resolved = resolveReasoningEffort(model, entryFor(model), tier, capabilitiesFor(model), effortLevelsFor(model));
    return resolved !== undefined ? wireTier(model, resolved) : undefined;
  }

  function childEffective(model: string, tier: ReasoningEffort | undefined): ReasoningEffort | undefined {
    const resolved = resolveChildReasoningEffort(model, entryFor(model), tier, capabilitiesFor(model), declaredLevels(model));
    return resolved !== undefined ? wireTier(model, resolved) : undefined;
  }

  function refresh(): boolean {
    if (deps.readConnection === undefined) return false;
    const next = deps.readConnection();
    if (next === null) return false;
    const nextFingerprint = JSON.stringify(next);
    const becameReadable = !hasReadConnection;
    hasReadConnection = true;
    if (!becameReadable && nextFingerprint === fingerprint) return false;
    const models = new Set([...selected.keys(), ...Object.keys(connection?.modelOverrides ?? {}), ...Object.keys(next?.modelOverrides ?? {})]);
    for (const model of models) {
      const bootSettingsTier = becameReadable && deps.envReasoningEffortFromSettings &&
        (deps.envReasoningEffortModel === undefined || deps.envReasoningEffortModel === model) ? deps.envReasoningEffort : undefined;
      const before = modelOverrideFor(connection, model)?.reasoningEffort ?? connection?.reasoningEffort ?? bootSettingsTier;
      const after = modelOverrideFor(next, model)?.reasoningEffort ?? next?.reasoningEffort;
      if (before !== after && selected.get(model) !== after) {
        selected.delete(model);
        invalidated.add(model);
      }
    }
    connection = next;
    fingerprint = nextFingerprint;
    return true;
  }

  return {
    refresh,
    entryFor,
    pricingSnapshot() { return hasReadConnection ? { fallback: connection?.pricing, models: { ...Object.fromEntries(Object.entries(deps.catalogEntryFor ? {} : connection?.modelCapabilities ?? {}).filter(([, value]) => value.pricing !== undefined && connection?.pricing?.mode !== "rates" && connection?.pricing?.mode !== "subscription").map(([id, value]) => [id, value.pricing])), ...Object.fromEntries(Object.entries(connection?.modelOverrides ?? {}).filter(([, value]) => value.pricing !== undefined).map(([id, value]) => [id, value.pricing])) } } : undefined; },
    hasReadConnection() { return hasReadConnection; },
    capabilitiesFor,
    imageInputFor(model: string) { return modelOverrideFor(connection, model)?.imageInput; },
    effortLevelsFor,
    availableEffortLevels,
    withRouteSnapshot: deps.catalogEntryFor?.withSnapshot,
    effective,
    childEffective,
    effortFor,
    contextFor(model: string) {
      const envApplies = (!deps.envContextWindowFromSettings || !hasReadConnection) && deps.envContextWindow !== undefined &&
        (deps.envContextWindowModel === undefined || deps.envContextWindowModel === model);
      return connectionContextWindow(connection, model, deps.catalogEntry, envApplies ? deps.envContextWindow : undefined, deps.catalogEntryFor || connection?.modelCapabilities?.[model]?.contextWindow ? entryFor : undefined, !deps.catalogEntryFor);
    },
    remember(model: string, effort: ReasoningEffort) {
      selected.set(model, effort);
      invalidated.delete(model);
    },
    normalize,
    takeAdjustment() { const value = adjustment; adjustment = undefined; return value; },
    switchEffort(from: string, to: string, tier: ReasoningEffort, explicit = false): ReasoningEffort {
      refresh();
      // A new persisted choice must not be replaced by Session's previous tier.
      if (!explicit && !invalidated.has(from)) selected.set(from, tier);
      const levels = availableEffortLevels(to);
      const candidate = explicit ? tier : effortFor(to) ??
        resolveReasoningEffort(to, entryFor(to), undefined, capabilitiesFor(to), effortLevelsFor(to)) ?? (levels?.length ? tier : "off");
      const next = normalize(to, candidate);
      adjustment = next !== candidate ? { from: candidate, to: next } : undefined;
      selected.set(to, next);
      invalidated.delete(to);
      return next;
    },
  };
}
