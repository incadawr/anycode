import { findCatalogEntry, isCustomProvider, resolveEndpoint } from "@anycode/core/catalog";
import { connectionContextWindow } from "../../shared/connection-context-window.js";
import { activeConnection, activeProviderView, type AnycodeSettings, type SecretKey } from "../../shared/settings.js";
import { automaticGoBootRoute } from "../go-route.js";
import { acceptsKeylessTransport, connectionSecretKey, customKindDefaultTransport, customProviderSecretKey, customSupportedTransports, findCustomProviderRecord, isCustomProviderRecordId, resolveEffectiveTransport, type RecognizerCatalogInfo } from "../host-env.js";
import type { CatalogSelectionInfo } from "../token-broker.js";

export function resolveCatalog(id: string): (CatalogSelectionInfo & RecognizerCatalogInfo) | undefined {
  const entry = findCatalogEntry(id);
  if (entry === undefined) {
    return undefined;
  }
  return {
    contextWindowFor: (connection, model) => connectionContextWindow(connection, model, entry).tokens,
    baseUrl: resolveEndpoint(entry, "", "").baseUrl,
    authKind: entry.auth.kind,
    isCustom: isCustomProvider(id),
    needsBaseUrl: entry.baseUrl === "",
    defaultTransport: entry.defaultTransport,
    supportedTransports: entry.supportedTransports,
  };
}

/** Auth kind of a catalog id (undefined = unknown id). */
export function authKindFor(id: string): "api_key" | "oauth" | undefined {
  return findCatalogEntry(id)?.auth.kind;
}

/**
 * The active connection's credential key (v2): its own connection key.
 * `{}` when no connection is active.
 *
 * FX4: a `custom:*` providerId routes at the custom provider's OWN shared
 * vault key (`provider.<custom-id>.apiKey`, host-env.ts's
 * `customProviderSecretKey`) instead of the connection key — mirroring
 * `buildHostEnv`'s custom-provider route, which never reads the connection
 * key for a custom id. Deliberately NO record look-up: a deleted custom
 * provider still yields its (now-orphaned) secret key, so the vault read
 * naturally comes back unset and the fail-closed default gate does the rest.
 */
export function activeCredential(current: AnycodeSettings): { credentialKey?: SecretKey } {
  const connection = activeConnection(current);
  if (connection === undefined) {
    return {};
  }
  const providerId = connection.providerId;
  if (isCustomProviderRecordId(providerId)) {
    return { credentialKey: customProviderSecretKey(providerId) };
  }
  const kind = providerId === "" ? undefined : authKindFor(providerId);
  const authKind: "api_key" | "oauth" = kind === "oauth" ? "oauth" : "api_key";
  return { credentialKey: connectionSecretKey(connection.id, authKind) };
}


export function selectedTransportInfo(current: AnycodeSettings, bootEnv: NodeJS.ProcessEnv): {
  authOptional: boolean;
  resolvedTransport?: string;
  supportedTransports?: readonly string[];
} {
  const view = activeProviderView(current);
  const id = view.id;
  // the active connection's own "no API key" declaration waives auth
  // — but TRANSPORT-GATED exactly like core's own rule (`acceptsKeylessTransport`):
  // only when the transport the host will actually get is OpenAI-family, never
  // on undefined or anthropic-messages (core's loadEnvConfig demands a key in
  // both of those, so an ungated waiver here would let the gate say "ready"
  // for a fork core refuses to boot).
  const connectionAuthOptional = view.authOptional === true;
  const goRoute = automaticGoBootRoute(activeConnection(current), bootEnv);
  if (goRoute) return goRoute.kind === "route"
    ? { authOptional: false, resolvedTransport: goRoute.route.transport, supportedTransports: [goRoute.route.transport] }
    : { authOptional: false, resolvedTransport: "unavailable-model", supportedTransports: [] };
  // Legacy / no-catalog branches: still apply the env rung over the active
  // connection's transport, but there is no catalog entry to validate against.
  const resolveLegacy = (): string | undefined =>
    resolveEffectiveTransport({ bootEnv, settingsTransport: view.transport }).value;
  if (id === undefined || id.trim() === "") {
    return { authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()), resolvedTransport: resolveLegacy() };
  }
  const customRecord = isCustomProviderRecordId(id) ? findCustomProviderRecord(current, id) : undefined;
  if (customRecord !== undefined) {
    // resolvedTransport is always defined here: customKindDefaultTransport
    // always supplies a defaultTransport rung, so resolveEffectiveTransport's
    // ladder never falls through to "unset".
    const resolvedTransport = resolveEffectiveTransport({
      bootEnv,
      settingsTransport: view.transport,
      defaultTransport: customKindDefaultTransport(customRecord.kind),
    }).value;
    return {
      authOptional:
        (connectionAuthOptional && acceptsKeylessTransport(resolvedTransport)) ||
        resolvedTransport !== "anthropic-messages",
      resolvedTransport,
      supportedTransports: customSupportedTransports(customRecord.kind),
    };
  }
  if (isCustomProviderRecordId(id)) {
    // W4-R3-1: a `custom:*` id with NO live record (deleted while a connection
    // still names it — e.g. removed via the generic settings-patch channel,
    // which skips handleCustomProviderDelete's clear-first, leaving an orphaned
    // vault key). `buildHostEnv` fail-closes here (neither baseUrl nor key), so
    // readiness MUST be false even if that orphaned key or ANYCODE_API_KEY is
    // present. An empty supportedTransports set trips computeProviderReady's
    // transport guard — but only when resolvedTransport is defined, so pin a
    // non-empty sentinel when neither env nor the connection selects one (a bare
    // resolveLegacy() can be undefined, which would SKIP the guard entirely).
    // The connection-level waiver still ORs in here (transport-gated),
    // but it cannot rescue readiness: the empty supportedTransports guard above
    // is what keeps this branch fail-closed, and it trips regardless of authOptional.
    return {
      authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()),
      resolvedTransport: resolveLegacy() ?? "custom-provider-deleted",
      supportedTransports: [],
    };
  }
  const entry = findCatalogEntry(id);
  if (entry === undefined) {
    return { authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()), resolvedTransport: resolveLegacy() };
  }
  // Env-inclusive ladder (env > active-connection transport > catalog default)
  // so the readiness guard + the custom auth-waiver see the SAME transport the
  // fork runs. (b): the bare `custom` sentinel with authOptional and
  // no higher rung resolves the keyless OpenAI-compatible default instead of
  // the entry's anthropic-messages default — mirroring `buildHostEnv`'s own
  // keyless-sentinel default rung, so the gate and the fork env agree. The
  // ladder's precedence (env > settings > default) already guarantees explicit
  // choices win.
  const resolvedTransport = resolveEffectiveTransport({
    bootEnv,
    settingsTransport: view.transport,
    defaultTransport:
      isCustomProvider(id) && connectionAuthOptional
        ? customKindDefaultTransport("openai-compatible")
        : entry.defaultTransport,
  }).value;
  const authOptional =
    (connectionAuthOptional && acceptsKeylessTransport(resolvedTransport)) ||
    entry.authOptional === true ||
    (isCustomProvider(id) && acceptsKeylessTransport(resolvedTransport));
  return { authOptional, resolvedTransport, supportedTransports: entry.supportedTransports };
}

