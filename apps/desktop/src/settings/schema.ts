import { CONNECTION_ICON_COLORS } from "../shared/connection-icon.js";
import { CLAUDE_EFFORT_LEVELS } from "../shared/claude-effort.js";
/**
 * zod schema + migration skeleton for ~/.anycode/settings.json (design
 * slice-2.2-cut.md §2, frozen by task 2.2.1). node-only (zod runs here); the TS
 * types live in shared/settings.ts (value-only) and this schema is typed
 * `z.ZodType<AnycodeSettings>` so the compiler guarantees the two never drift
 * (precedent: main/tab-ipc.ts, main/settings-ipc.ts to come).
 *
 * This module is a SIBLING of main/ and host/ on purpose: main is the sole
 * writer of settings.json but the host reads it fail-soft on boot (§5), so the
 * schema must be importable by both without a host->main layering violation.
 *
 * SCOPE (2.2.1): the schema, the version/migration skeleton, the deep-partial
 * merge and the corrupt/newer-file parse policy are FINAL and unit-tested here.
 * No secret crypto lives in this module — that is main/vault.ts (2.2.2).
 */

import { isAbsolute } from "node:path";
import { z } from "zod";
import type { AnycodeSettings, SettingsPatch, StoredModelRoutes } from "../shared/settings.js";
// VALUE import (the one exception to the type-only rule below): the claude
// context-window bounds, so the schema cannot drift from the settings-set gate
// and the child-env builder that share the same constants.
import { CLAUDE_CONTEXT_WINDOW_MAX, CLAUDE_CONTEXT_WINDOW_MIN } from "../shared/engines.js";

/** The settings schema version this binary writes and understands (bumped to v2 — provider connections). */
export const CURRENT_SETTINGS_VERSION = 2 as const;

/** Canonical empty settings — every field present, secrets absent (they are a separate file). */
export const DEFAULT_SETTINGS: AnycodeSettings = {
  version: 2,
  provider: { connections: [] },
  tools: {},
  permissions: { alwaysAllow: [] },
  ui: { theme: "system" },
  security: { allowWeakSecretStorage: false },
};

/** Fresh deep copy of the defaults — never hand out the shared mutable object. */
export function cloneDefaults(): AnycodeSettings {
  return structuredClone(DEFAULT_SETTINGS);
}

const alwaysAllowRuleSchema = z.object({
  toolName: z.string(),
  pattern: z.string().optional(),
});

/**
 * Stage 1 / the ask-zone classifier record — a
 * discriminated union on `kind`. Optional and default-off; an invalid record
 * is dropped by the caller's `.catch(undefined)` (classifier off) and never
 * disturbs the sibling permission rules. `kind:"command"` is the Stage 1
 * shape, unchanged; `kind:"model"` (4730 implementation B) names a model from
 * the user's connections (both optional = the session's own connection/model).
 */
const permissionClassifierCommandSchema = z.object({
  enabled: z.boolean(),
  kind: z.literal("command"),
  command: z.string().refine((command) => command.trim().length > 0),
  timeoutMs: z.number().int().positive().optional(),
});

const permissionClassifierModelSchema = z.object({
  enabled: z.boolean(),
  kind: z.literal("model"),
  connectionId: z.string().refine((id) => id.trim().length > 0).optional(),
  model: z.string().refine((model) => model.trim().length > 0).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const permissionClassifierSchema = z.discriminatedUnion("kind", [
  permissionClassifierCommandSchema,
  permissionClassifierModelSchema,
]);

/** One trusted-binary consent (DV-6). Validated PER ELEMENT — a malformed record is dropped alone (= that consent inert, fail-closed) without disturbing siblings. */
export const trustedBinaryConsentSchema = z.object({
  path: z.string().min(1),
  fingerprint: z.object({
    mode: z.number().int(),
    uid: z.number().int(),
    gid: z.number().int(),
    size: z.number(),
    mtimeMs: z.number(),
  }),
  grantedAt: z.string(),
});

/** One persisted keybinding override (F20, slice-P7.24-cut.md §1, additive-optional). */
const keybindingOverrideSchema = z.object({
  action: z.string(),
  bindings: z.array(z.string()),
});

/**
 * The `keybindings` settings section (F20). Exported so main's settings-set trust
 * boundary can validate an incoming patch's `keybindings` before it is merged and
 * persisted — a malformed section (e.g. `bindings: null`, a non-array `overrides`,
 * wrong-typed chords) must never reach settings.json.
 */
export const keybindingsSchema = z.object({
  overrides: z.array(keybindingOverrideSchema),
});

/**
 * The `preview` settings section (night-track wave-1 cut §2.7,
 * 96-E; extended 96-P0, panel-track CUT.md §2.3). `autoOpen` absent =
 * enabled (owner default ON) — main's `autoOpenEnabled()` applies that
 * default, never this schema. `displayMode` absent = "panel" (task
 * decision) — main's `displayMode()` dep (96-P1) applies that default the
 * same way, never this schema. `liveReload` absent = enabled (
 * 4100) — main's `liveReloadEnabled()` applies that default; the key MUST be
 * declared here, or zod's default strip drops a persisted `false`.
 */
export const previewSchema = z
  .object({
    autoOpen: z.boolean().optional(),
    displayMode: z.enum(["panel", "window"]).optional(),
    liveReload: z.boolean().optional(),
  })
  .optional();

/**
 * The `recognizer` settings section (E1) — the vision-fallback
 * recognizer's selected connection + model. Additive-optional, version NOT
 * bumped — same forward-compat reasoning as `preview`/`codex`/`claude` above:
 * absent means the fallback is disabled (today's `turn_rejected` behaviour on
 * a blind model). `.catch(undefined)` at the WHOLE-OBJECT boundary (the
 * `network`/`codex`/`claude` precedent, NOT `previewSchema`'s no-catch shape
 * above): a corrupt/half-valid `recognizer` value must degrade to "not
 * configured" alone, never fail `settingsSchema.safeParse` for the WHOLE
 * document — that would reset `provider`/`permissions`/every other section to
 * defaults over one bad recognizer field (the hard round-trip/corruption
 * constraint this slice was built under). Both fields stay required STRINGS
 * inside the object (not per-field `.catch`) so a half-valid record (e.g.
 * `connectionId` present, `modelId` missing) fails the object as a whole and
 * degrades the same way, rather than persisting a structurally-incomplete
 * setting the resolver would have to special-case.
 */
export const recognizerSchema = z
  .object({
    connectionId: z.string().min(1),
    modelId: z.string().min(1),
  })
  .optional()
  .catch(undefined);


/**
 * The `communication` settings section — the Sessions API
 * (local MCP for external agents) owned by Settings → Sessions API.
 * Additive-optional, version NOT bumped. Fail-closed: any parse trouble at
 * the whole-object boundary means "disabled", and a corrupt block degrades
 * alone. `workspaces` keeps only non-empty absolute strings (platform-aware);
 * an empty list is "no folder restriction" (sessions gate on their own
 * switch). `defaultSessionAccess` is the initial per-tab switch for NEW tabs.
 */
export const communicationSettingsSchema = z
  .object({
    enabled: z.boolean().catch(false),
    workspaces: z
      .preprocess(
        (raw) => (Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string" && p.trim().length > 0 && isAbsolute(p)) : []),
        z.array(z.string()),
      )
      .catch([]),
    port: z.number().int().min(0).max(65535).optional().catch(undefined),
    defaultSessionAccess: z.enum(["off", "on"]).catch("off"),
    externalApprovalsForAgentTasks: z.boolean().optional().catch(undefined),
  })
  .strict()
  .optional()
  .catch(undefined);

/**
 * The `browser` settings section (owner amendment) — the initial
 * "Full browser access" switch for NEW root sessions. Additive-optional, version
 * NOT bumped. Fail closed: an unknown value or a corrupt block reads as "off";
 * a child session never reads this default (it inherits its parent's switch).
 */
export const browserSettingsSchema = z
  .object({
    fullAccessDefault: z.enum(["off", "on"]).catch("off"),
  })
  .strict()
  .optional()
  .catch(undefined);

/**
 * Strict-shape validator for a settings object. `.passthrough()` at the top
 * level keeps unknown keys from a future version alive across a read-modify-write
 * (design §2) — a v1 binary must not silently drop fields a v2 binary added.
 */
/** The three wire transports a provider selection can speak. */
const transportSchema = z.enum(["anthropic-messages", "openai-chat-completions", "openai-responses"]);

/** Per-model reasoning-effort tiers. */
const reasoningEffortSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Opt-in implicit prompt cache (GitHub #15). Strict on-disk shape: ONLY the
 * enabled `{mode:"implicit",ttl:"30m"}` object is ever persisted — Off is
 * absence, never a `mode:"off"` literal. `.strict()` at this boundary means a
 * hand-edited extra field (or a 12h TTL the SDK does not accept) drops JUST
 * this optional field via `.catch(undefined)`, never the whole document.
 */
const promptCacheSchema = z
  .object({
    mode: z.literal("implicit"),
    ttl: z.literal("30m"),
  })
  .strict();

const goQuotaWindow = z.object({ usedPercent: z.number().finite().min(0).max(100), resetsAt: z.number().finite().optional() });

/**
 * One `ProviderConnection` (settings v2). `id`/`providerId` are required;
 * every default is optional (a connection may exist with only a credential, or
 * only a remembered model). `lastHealth` is the advisory cache (W11 writes it).
 */
const tokenRatesSchema = z.object({ input: z.number().finite().nonnegative(), cachedInput: z.number().finite().nonnegative().optional(), output: z.number().finite().nonnegative(), cacheWrite: z.number().finite().nonnegative().optional() }).strict();
const connectionPricingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("subscription") }),
  // The EXPLICIT "the provider's per-token rate applies" choice. Distinct from
  // an ABSENT `pricing` (nothing declared ⇒ the usage is priced as unknown
  // on an endpoint that serves both a pay-as-you-go key and a subscription
  // key — MiniMax).
  z.object({ mode: z.literal("catalog") }),
  z.object({ mode: z.literal("rates"), input: z.number().finite().nonnegative(), cachedInput: z.number().finite().nonnegative(), output: z.number().finite().nonnegative(), cacheWrite: z.number().finite().nonnegative().optional() }),
]);
export const modelRoutesSchema = z.object({ version: z.literal(1), fetchedAt: z.string().datetime(), models: z.record(z.string().min(1), z.union([
    z.object({ kind: z.literal("refusal"), reason: z.enum(["unsupported-provider", "unknown-model", "unsupported-model", "invalid-route"]) }),
    z.object({ kind: z.literal("route"), route: z.object({ transport: z.enum(["anthropic-messages", "openai-chat-completions", "openai-responses"]), baseUrl: z.string(), metadata: z.record(z.string(), z.unknown()) }).refine(route => route.baseUrl === (route.transport === "anthropic-messages" ? "https://opencode.ai/inference/go/anthropic/v1" : "https://opencode.ai/inference/go/openai/v1")) }),
  ])).refine(models => Object.keys(models).length > 0) }).optional().catch(undefined);
// Compile-time parity: the parsed snapshot and StoredModelRoutes must be mutually
// assignable, so `tsc` fails here if either side gains or loses a field or a variant.
type AssertTrue<T extends true> = T;
type ParsedModelRoutes = NonNullable<z.output<typeof modelRoutesSchema>>;
export type ModelRoutesSchemaParity = AssertTrue<
  [ParsedModelRoutes] extends [StoredModelRoutes]
    ? [StoredModelRoutes] extends [ParsedModelRoutes] ? true : false
    : false
>;

const connectionSchema = z.object({
  pricing: connectionPricingSchema.optional().catch(undefined),
  id: z.string(),
  providerId: z.string(),
  label: z.string().optional(),
  iconText: z.string().max(8).refine(value => Array.from(value.trim()).length <= 2).optional().catch(undefined),
  iconColor: z.enum(CONNECTION_ICON_COLORS).optional().catch(undefined),
  model: z.string().optional(),
  transport: transportSchema.optional(),
  baseUrl: z.string().optional(),
  // HTTP(S) proxy — deliberately as lenient as `baseUrl` above, NOT
  // a `.refine(isProxyUrl)`: `connections` is a plain `z.array` with no
  // per-element tolerance, so a strict refine here would let ONE hand-edited
  // value fail the whole document and reset every other section to defaults.
  // Strictness lives at the IPC boundary (main/settings-ipc.ts payload
  // schemas), and `buildHostEnv` gates emission on `isProxyUrl` fail-soft, so
  // a garbage value can only ever mean "no proxy emitted". The predicate itself
  // lives in `shared/settings.ts` (not here beside `isHttpsOrLocalhostUrl`)
  // because the drawer pre-flights the field with the SAME rule and the
  // renderer must not pull this zod module in to get it.
  proxyUrl: z.string().optional(),
  // Proxy-registry reference, lenient for the same reason as
  // `proxyUrl` above and with a sharper one of its own: the ref points at a row
  // in a SEPARATE section, and a refine that checked membership here would make
  // the validity of one section depend on the parse order of another. Membership
  // is checked at the IPC boundary; a ref that no longer resolves is read
  // fail-soft as "direct for this connection" by `resolveProxyLadder`.
  proxyRef: z.string().optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  // Opt-in prompt cache (GitHub #15). `.catch(undefined)` for the same reason
  // `maxOutputTokens` below is fail-soft: `connections` is a plain `z.array`
  // with no per-element tolerance, so a hand-edited bad value must drop just
  // this optional field, never reset the whole document.
  promptCache: promptCacheSchema.optional().catch(undefined),
  // Output-token ceiling. `.catch(undefined)` for the same reason
  // `proxyUrl` above is lenient: `connections` is a plain `z.array` with no
  // per-element tolerance, so a hand-edited `"lots"` here would fail the whole
  // document and reset every other section to defaults. A rejected value reads
  // back as "no explicit ceiling", which is the behaviour.
  // Strictness lives at the IPC boundary (main/settings-ipc.ts).
  openRouterProviders: z.array(z.string().trim().min(1).max(128)).max(20).optional().catch(undefined),
  maxOutputTokens: z.number().int().positive().optional().catch(undefined),
  // Per-model context window. Same fail-soft `.catch(undefined)` as
  // `maxOutputTokens` above — a hand-edited bad value reads back as "no
  // override" instead of resetting the whole document. `contextWindowModel` is
  // carried verbatim: a surviving binding with no valid tokens is inert (the
  // host-env emission requires BOTH a valid value and a matching model).
  contextWindowTokens: z.number().int().min(1_024).max(1_000_000).optional().catch(undefined),
  contextWindowModel: z.string().optional(),
  // A bad entry drops locally; valid siblings and the rest of the document survive.
  modelOverrides: z.unknown().transform((raw) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const entrySchema = z.object({
    imageInput: z.enum(["on", "off"]).optional().catch(undefined),
    pricing: tokenRatesSchema.optional().catch(undefined),
    contextWindowTokens: z.number().int().min(1_024).max(1_000_000).optional().catch(undefined),
    reasoningEffort: reasoningEffortSchema.optional().catch(undefined),
    catalogMatchDisabled: z.literal(true).optional().catch(undefined),
    preserveReasoning: z.boolean().optional().catch(undefined),
    reasoningReplayRejection: z.object({ reason: z.literal("provider-rejected"), baseUrl: z.string().url() }).optional().catch(undefined),
    reasoningSupported: z.boolean().optional().catch(undefined),
    effortLevels: z.array(reasoningEffortSchema).min(1).transform((levels) => [...new Set(levels)]).optional().catch(undefined),
  }).catch({});
    return Object.fromEntries(Object.entries(raw).map(([id, value]) => [id, entrySchema.parse(value)]));
  }).optional(),
  // per-model image-input override bound to ONE model id
  // (the contextWindowTokens/contextWindowModel pair discipline). The
  // binding is derived SERVER-SIDE from the effective model; the renderer never
  // supplies it. `.catch(undefined)` fail-soft, same reason as maxOutputTokens.
  imageInputOverride: z.enum(["on", "off"]).optional().catch(undefined),
  imageInputModel: z.string().optional(),
  // 4088-on-4118 integration: the former imageInputModels array is GONE —
  // the live image-modality facts ride modelCapabilities' per-model
  // `imageInput: true` field below.
  authOptional: z.boolean().optional(),
  // Streaming token-usage policy (GitHub #1). `false` is an explicit opt-out
  // and survives as-is; `.catch(undefined)` keeps the whole-document fail-soft
  // contract, so a hand-edited non-boolean drops just this field and reads back
  // as "Automatic" (the transport default) rather than resetting the document.
  includeUsage: z.boolean().optional().catch(undefined),
  // Per-connection reasoning-replay override for endpoints the catalog has no
  // policy for (custom/vLLM; see shared/settings.ts
  // `ProviderConnection.preserveReasoning`). Same fail-soft `.catch(undefined)`
  // discipline as `includeUsage` above, and `false` is likewise a MEANING
  // (an explicit opt-out) that must survive the round trip.
  preserveReasoning: z.boolean().optional().catch(undefined),
  // Live-fetched model ids (connection-scoped fetch, main/provider-ipc.ts) —
  // advisory display data, same round-trip discipline as `lastHealth`.
  models: z.array(z.string()).optional(),
  modelsFetchedAt: z.string().optional(),
  modelRoutes: modelRoutesSchema,
  visibleModels: z.array(z.string()).optional().catch(undefined),
  // fail-soft like maxOutputTokens above — a hand-edited bad map
  // reads back as absent instead of resetting the whole document. Values are
  // re-validated (levels remapped through the closed enum) at consumption.
  modelCapabilities: z.record(z.string().max(256), z.object({
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    pricing: z.object({ input: z.number().finite().nonnegative(), cachedInput: z.number().finite().nonnegative(), output: z.number().finite().nonnegative() }).optional(),
    reasoning: z.boolean().optional(),
    effortLevels: z.array(z.string().max(64)).max(16).optional(),
    // 4088-on-4118 integration: the live image-modality fact rides the same
    // per-model caps map (`architecture.input_modalities` containing "image").
    // `true` only — absence is "no live fact", never a demotion.
    imageInput: z.literal(true).optional(),
  })).optional().catch(undefined),
  lastHealth: z
    .object({
      status: z.enum([
        "needs_credential",
        "unchecked",
        "ready",
        "auth_invalid",
        "forbidden",
        "rate_limited",
        "unreachable",
        "misconfigured",
      ]),
      at: z.string(),
      safeCode: z.string().optional(),
    })
    .optional(),
  // Provider-reported quota cache — same
  // optional/round-trip discipline as `lastHealth` above, plus the
  // whole-object `.catch(undefined)` fail-soft (the `recognizer`/`network`
  // precedent, NOT `lastHealth`'s bare `.optional()`): `lastQuota` is written
  // by a runtime observer (connection-quota.ts), not a user form, and a
  // hand-edited/corrupt value must read back as ABSENT — never fail the whole
  // document and reset every other section to defaults over one bad field.
  lastGoQuota: z.object({
    observedAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    windows: z.object({
      rolling: goQuotaWindow.optional(),
      weekly: goQuotaWindow.optional(),
      monthly: goQuotaWindow.optional(),
    }).refine((windows) => Boolean(windows.rolling || windows.weekly || windows.monthly)),
  }).optional().catch(undefined),
  lastQuota: z
    .object({
      usedPercent: z.number().min(0).max(100),
      family: z.string().optional(),
      windowDurationMins: z.number().optional(),
      resetsAt: z.number().optional(),
      observedAt: z.string(),
      source: z.string(),
      secondary: z.object({
        family: z.string().optional(),
        usedPercent: z.number().min(0).max(100),
        windowDurationMins: z.number().optional(),
        resetsAt: z.number().optional(),
      }).optional(),
    })
    .optional()
    .catch(undefined)
    .transform((quota) => {
      const secondary = quota?.secondary;
      if (!quota || !secondary || secondary.resetsAt === undefined) return quota;
      const observedAt = Date.parse(quota.observedAt);
      const duration = secondary.windowDurationMins;
      const resetMs = secondary.resetsAt * 1000;
      if (Number.isFinite(observedAt) && duration !== undefined && Number.isFinite(duration) && duration > 0 &&
          resetMs >= observedAt && resetMs <= observedAt + duration * 60_000) return quota;
      const { resetsAt: _invalidReset, ...window } = secondary;
      return { ...quota, secondary: window };
    }),
});

// ── codex-profiles (cut §2.3/§2.6, amended §A1.1) ──

/** Strict charset (cut §2.6): never a path — `..`/`/` are excluded by construction. */
const codexProfileIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

/**
 * A `~/`-relative or absolute path — the ONLY shapes `authLink` AND
 * `linkedHome` accept (amended §A1.1.4, extended to `linkedHome` by the C0
 * review F1 ruling: a relative `linkedHome` would resolve against process
 * cwd on its way into the child's `CODEX_HOME`). Tilde expansion happens in
 * main, in ONE place, for both fields.
 */
function isTildeOrAbsolutePath(value: string): boolean {
  return value.startsWith("~/") || value.startsWith("/");
}

const codexDoctorStatusSchema = z.enum(["ready", "not_installed", "update_required", "signed_out", "error"]);

/**
 * One `CodexProfileRecord` (amended §A1.1). `authLink` ⊕ `linkedHome` are
 * enforced MUTUALLY EXCLUSIVE by a per-element `refine` — a record with both
 * (or a malformed id/path) is a BAD element, dropped whole by
 * `parseElementsTolerantly` below WITHOUT failing the array or the
 * containing `codex` block (cut §2.3 zod-granularity, amended §A1.1 rule 3b).
 */
const codexProfileSchema = z
  .object({
    id: codexProfileIdSchema,
    label: z.string(),
    createdAt: z.string(),
    linkedHome: z.string().refine(isTildeOrAbsolutePath).optional(),
    authLink: z.string().refine(isTildeOrAbsolutePath).optional(),
    lastCheck: z
      .object({
        status: codexDoctorStatusSchema,
        version: z.string().optional(),
        at: z.string(),
      })
      .optional(),
  })
  .refine((profile) => !(profile.linkedHome !== undefined && profile.authLink !== undefined), {
    message: "authLink and linkedHome are mutually exclusive (amended §A1.1 rule 3)",
  });

/**
 * Filters an array-shaped raw value down to only the elements that validate
 * against `schema`, silently dropping the rest — the per-element `.catch`
 * granularity the cut requires (§2.3/§14.3 point 5): a single bad profile
 * (or custom-provider) record must never blank its siblings, and must never
 * cause the CONTAINING object (which also carries `binaryPath`) to fall back
 * to `undefined`. Non-array input parses to an empty array (same "absent ⇒
 * safe default" policy as the rest of this advisory-cache field).
 */
function parseElementsTolerantly<T>(schema: z.ZodType<T>, raw: unknown): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const element of raw) {
    const result = schema.safeParse(element);
    if (result.success) out.push(result.data);
  }
  return out;
}

// ── roles (§3.5) ──

/**
 * One role-route hop. The engine XOR connection/provider rule is enforced by
 * a PER-ELEMENT refine (not a whole-object catch): a bad element must drop
 * ALONE (the `parseElementsTolerantly` granularity the codex-profiles cut
 * established), never blank its siblings. Effort is the settings-side
 * vocabulary including "xhigh" (carried verbatim for engine children).
 */
export const roleRouteEntrySchema = z
  .object({
    engine: z.enum(["codex", "claude"]).optional(),
    connection: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  })
  // engine XOR (connection|provider): an engine child runs on its own CLI
  // account and cannot also select a core connection/provider.
  .refine((entry) => !(entry.engine !== undefined && (entry.connection !== undefined || entry.provider !== undefined)), {
    message: "engine and connection/provider are mutually exclusive within one route entry",
  })
  .refine((entry) => !(entry.connection !== undefined && entry.provider !== undefined), {
    message: "connection and provider are mutually exclusive within one route entry",
  });

/** One role: primary required, fallbacks optional (per-element tolerant). */
export const roleConfigSchema = z.object({
  primary: roleRouteEntrySchema,
  fallbacks: z.preprocess(
    (raw) => parseElementsTolerantly(roleRouteEntrySchema, raw),
    z.array(roleRouteEntrySchema),
  ).optional(),
});

/**
 * The `roles` settings section — additive-optional, version NOT bumped (the
 * `preview`/`recognizer` precedent): absent means "built-in defaults". The
 * WHOLE-OBJECT `.catch(undefined)` (the `recognizer` precedent) keeps one
 * corrupt roles value from resetting the whole document to defaults.
 */
export const rolesValueSchema = z
  .object({
    orchestrator: roleConfigSchema.optional(),
    planner: roleConfigSchema.optional(),
    executor: roleConfigSchema.optional(),
    reviewer: roleConfigSchema.optional(),
    explore: roleConfigSchema.optional(),
    maxParallelChildren: z.number().int().min(1).max(16).optional().catch(undefined),
  });
export const rolesSchema = rolesValueSchema.optional().catch(undefined);

// Strict registry shape also serves the write boundary. Arrays replace atomically on merge.
export const roleProfilesSchema = z.object({
  profiles: z.array(z.object({ id: z.string().min(1), name: z.string().trim().min(1), roles: rolesValueSchema }).strict()),
  // "" (or absent, or a dangling id) means the built-in roles are active —
  // profile ids are min(1), so the empty string can never collide with one.
  activeId: z.string().optional(),
  projects: z.array(z.object({ projectRoot: z.string().refine(isAbsolute), profileId: z.string().min(1) }).strict()),
}).strict().refine((value) => new Set(value.profiles.map((p) => p.id)).size === value.profiles.length && new Set(value.projects.map((p) => p.projectRoot)).size === value.projects.length);

// Reject malformed profile writes instead of applying the read-time repair rules.
const strictRoleEntrySchema = z.object({
  engine: z.enum(["codex", "claude"]).optional(), connection: z.string().min(1).optional(),
  provider: z.string().min(1).optional(), model: z.string().min(1).optional(),
  effort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
}).strict().refine((entry) => !(entry.engine && (entry.connection || entry.provider)) && !(entry.connection && entry.provider));
const strictRoleConfigSchema = z.object({ primary: strictRoleEntrySchema, fallbacks: z.array(strictRoleEntrySchema).optional() }).strict();
const strictRolesSchema = z.object({
  orchestrator: strictRoleConfigSchema.optional(), planner: strictRoleConfigSchema.optional(),
  executor: strictRoleConfigSchema.optional(), reviewer: strictRoleConfigSchema.optional(),
  explore: strictRoleConfigSchema.optional(), maxParallelChildren: z.number().int().min(1).max(16).optional(),
}).strict();
export const roleProfilesWriteSchema = z.object({
  profiles: z.array(z.object({ id: z.string().min(1), name: z.string().trim().min(1), roles: strictRolesSchema }).strict()),
  // "" (or absent, or a dangling id) means the built-in roles are active —
  // profile ids are min(1), so the empty string can never collide with one.
  activeId: z.string().optional(),
  projects: z.array(z.object({ projectRoot: z.string().refine(isAbsolute), profileId: z.string().min(1) }).strict()),
}).strict().refine((value) => new Set(value.profiles.map((p) => p.id)).size === value.profiles.length && new Set(value.projects.map((p) => p.projectRoot)).size === value.projects.length);

// S1-B (design §4/§7): per-plugin MCP-server consent entries.
// Keyed by the manifest's serversHash so ANY server/arg change invalidates
// the grant (host discovery enforces; this schema only validates the shape).
const mcpConsentEntrySchema = z.object({
  plugin: z.string().min(1),
  serversHash: z.string().min(1),
  grantedAt: z.string(),
});

// per-plugin service consent, keyed by servicesHash. Absent =
// nobody consented (fail closed; services are new, so no grandfathering).
const serviceConsentEntrySchema = z
  .object({
    plugin: z.string().min(1),
    servicesHash: z.string().min(1),
    grantedAt: z.string(),
  })
  .strict();

const accountSourceBindingSchema = z.object({
  plugin: z.string().min(1), source: z.string().min(1),
  descriptorHash: z.string().regex(/^[a-f0-9]{64}$/),
  connectionId: z.string().min(1), accountId: z.string().min(1),
  ownership: z.record(z.string(), z.object({
    model: z.object({ value: z.literal(true), overridden: z.boolean().optional() }).optional(),
    pricing: z.object({ value: tokenRatesSchema, overridden: z.boolean().optional() }).optional(),
    contextWindowTokens: z.object({ value: z.number().int().min(1024).max(1_000_000), overridden: z.boolean().optional() }).optional(),
    capabilities: z.object({ value: z.object({ reasoning: z.boolean().optional(), effortLevels: z.array(z.string()).optional(), imageInput: z.literal(true).optional() }), overridden: z.boolean().optional() }).optional(),
    pricingOverride: z.literal(true).optional(),
    contextWindowTokensOverride: z.literal(true).optional(),
  })),
}).passthrough();

// The `plugins` settings block. `autoUpdateOfficial` absent = false (the
// scheduler never auto-installs without it); `officialIndexUrl` is a
// dev/automation override never written by the app; `mcpConsent` undefined =
// not yet migrated, `[]` = explicitly declined everything.
const pluginsSettingsSchema = z
  .object({
    autoUpdateOfficial: z.boolean().optional(),
    officialIndexUrl: z.string().url().optional(),
    // Optional: a service-only grant must not drop the whole plugins block
    // (undefined still means "not yet migrated" for mcpConsent).
    mcpConsent: z.array(mcpConsentEntrySchema).optional(),
    serviceConsent: z.array(serviceConsentEntrySchema).optional(),
    accountSources: z.preprocess((raw) => parseElementsTolerantly(accountSourceBindingSchema, raw), z.array(accountSourceBindingSchema)).optional(),
  })
  .strict()
  .optional()
  .catch(undefined);

const codexProfilesArraySchema = z.preprocess(
  (raw) => parseElementsTolerantly(codexProfileSchema, raw),
  z.array(codexProfileSchema),
);

// ── custom model-provider endpoints (cut §9.2) ──

const customProviderKindSchema = z.enum(["openai-compatible", "anthropic", "openai"]);

/**
 * The ONE loopback host set (localhost/127.0.0.1/[::1]) both URL predicates
 * below key off — never two drifting copies (amendment-1 FX2-1 discipline).
 * Node's `URL.hostname` keeps the brackets on an IPv6 literal, hence `[::1]`.
 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `https://` (no embedded userinfo) always allowed; `http://` allowed ONLY
 * for loopback (localhost/127.0.0.1/[::1]), also no embedded userinfo (cut
 * §9.2 threat list, amendment-1 FX2-1: a `user:pass@host` userinfo component
 * is rejected for every scheme — a secret placed there would otherwise
 * round-trip into settings.json and back out to the renderer as plain
 * baseUrl text instead of living only in the vault).
 *
 * The single source of truth for this predicate — main/provider-ipc.ts
 * imports and re-exports it rather than keeping its own copy.
 */
export function isHttpsOrLocalhostUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
}

/**
 * True when `value` parses as a URL whose host is a loopback literal
 * (localhost/127.0.0.1/[::1]), any scheme. Shares `LOOPBACK_HOSTNAMES` with
 * `isHttpsOrLocalhostUrl` so the two predicates can never disagree on what
 * "loopback" means (FX3-L1 G-A: the origin-rebind custody guard in
 * main/provider-ipc.ts waives its re-key requirement only for a
 * loopback→loopback baseUrl change — e.g. a corrected local port — because
 * the stored key never leaves this machine on either origin).
 */
export function isLoopbackUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return LOOPBACK_HOSTNAMES.has(url.hostname);
}

/**
 * One `CustomProviderRecord` (cut §9.2) — same per-element-catch discipline as
 * `codexProfileSchema`.
 *
 * W4-R1-M1 (namespace custody): `id` is pinned to the `custom:` vault namespace
 * — the same prefix main/host-env.ts's `CUSTOM_PROVIDER_PREFIX` /
 * `isCustomProviderRecordId` and provider-ipc.ts's `customProviderSecretKey`
 * key off (kept as a literal here so this shared, electron-free module never
 * imports main). Without it a hand-edited (or corrupt/migrated) record could
 * carry a foreign id — a `connection.<victim>` connection key or a bare catalog
 * id like `anthropic` — and a `custom-provider-fetch-models {id}` would then
 * decrypt that OTHER namespace's vault key and POST it to the record's
 * attacker-chosen baseUrl (cross-namespace credential exfil). A mis-namespaced
 * record is dropped whole by `parseElementsTolerantly` (never throws, never
 * blanks its siblings) so it never reaches the catalog and fetch-models can
 * never resolve it.
 */
const customProviderSchema = z.object({
  id: z.string().refine((value) => value.startsWith("custom:"), {
    message: "custom-provider id must live in the custom: vault namespace (W4-R1-M1)",
  }),
  name: z.string(),
  baseUrl: z.string().refine(isHttpsOrLocalhostUrl, {
    message: "baseUrl must be https: or http: scoped to localhost/127.0.0.1/[::1], with no embedded userinfo",
  }),
  kind: customProviderKindSchema,
  models: z.array(z.string()),
  modelsFetchedAt: z.string().optional(),
  modelRoutes: modelRoutesSchema,
  // only-truthy-on-disk keyless declaration (see CustomProviderRecord).
  authOptional: z.boolean().optional(),
});

const customProvidersArraySchema = z.preprocess(
  (raw) => parseElementsTolerantly(customProviderSchema, raw),
  z.array(customProviderSchema),
);

// ── named proxy profiles (§1) ──

/**
 * One `ProxyProfile`. `mode` is the only strict field — it drives a branch in
 * main (resolve the system proxy vs. use `url`), so an unrecognised value has no
 * safe reading. Everything else is a lenient `z.string()`, the same rule the two
 * proxy fields above follow: strictness for a URL lives at the IPC boundary
 * (`isProxyProfileUrl` in main/settings-ipc.ts), never here, because this file
 * validates a WHOLE document and one hand-edited character must not reset every
 * other section to defaults.
 */
const proxyProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(["system", "manual"]),
  url: z.string().optional(),
  noProxy: z.string().optional(),
  login: z.string().optional(),
});

/**
 * The registry array. PER-ELEMENT tolerance (design review H-03, following the
 * `codexProfilesArraySchema` precedent) so one malformed profile is dropped
 * ALONE rather than blanking the user's other profiles: with a whole-array
 * `.catch([])` a single bad record would empty the registry, turn every ref in
 * the document into a dangling one, and — since the next automatic settings
 * write persists what was parsed — save that emptiness to disk. Every surviving
 * profile keeps working, and every scope pointing at the dropped one reads
 * fail-soft as "direct", never as a silent fall-through to a different rung's
 * proxy.
 *
 * The outer `.catch([])` is the belt for a `proxyProfiles` value that is not an
 * array at all — the ONLY case it may fire in, since the preprocessing above
 * already guarantees every element of an array-shaped value parses.
 */
const proxyProfilesArraySchema = z
  .preprocess((raw) => parseElementsTolerantly(proxyProfileSchema, raw), z.array(proxyProfileSchema))
  .catch([]);

/**
 * The FUNCTIONAL proxy half of an engine block, salvaged when the block as a
 * whole fails to parse (design review B-07).
 *
 * `codex`/`claude` sit under an outer `.catch(undefined)` because they are
 * mostly ADVISORY cache (binaryPath, lastCheck, profiles) that must never fail a
 * whole document. But `proxyRef`/`proxyUrl` are not advisory: losing them does
 * not mean "no proxy", it means "this engine has no rung of its own" — i.e. it
 * INHERITS the connection/app rung. So a hand-edited (or newer-version, or
 * simply wrong-shaped) `lastCheck` sibling could silently convert an explicit
 * `proxyRef:"direct"` into "use whatever proxy the connection uses", which is
 * the precise opposite of what the user selected, and a leak direction rather
 * than a fail-soft one.
 *
 * This keeps the functional fields and drops the rest of the corrupt block, so
 * the outer catch keeps doing its job for the cache half while an explicit
 * proxy decision survives on its own. The claude block extends the rule to one
 * more functional field: a range-valid `contextWindowTokens` (the caller passes
 * the shared bounds; codex has no such field) rides the salvage too — losing it
 * would not fail soft, it would silently stop applying the user's limit and let
 * the next write persist its absence permanently.
 */
function salvageEngineProxyFields(
  raw: unknown,
  contextWindowBounds?: { min: number; max: number },
): { proxyUrl?: string; proxyRef?: string; contextWindowTokens?: number } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const source = raw as { proxyUrl?: unknown; proxyRef?: unknown; contextWindowTokens?: unknown };
  const salvaged: { proxyUrl?: string; proxyRef?: string; contextWindowTokens?: number } = {};
  if (typeof source.proxyUrl === "string") {
    salvaged.proxyUrl = source.proxyUrl;
  }
  if (typeof source.proxyRef === "string") {
    salvaged.proxyRef = source.proxyRef;
  }
  // Same functional-field rule as the proxy decision, but only for a caller
  // that names the bounds: a range-valid limit is carried, anything else is
  // dropped (the CLI would ignore it anyway).
  if (
    contextWindowBounds &&
    typeof source.contextWindowTokens === "number" &&
    Number.isInteger(source.contextWindowTokens) &&
    source.contextWindowTokens >= contextWindowBounds.min &&
    source.contextWindowTokens <= contextWindowBounds.max
  ) {
    salvaged.contextWindowTokens = source.contextWindowTokens;
  }
  return salvaged.proxyUrl === undefined &&
    salvaged.proxyRef === undefined &&
    salvaged.contextWindowTokens === undefined
    ? undefined
    : salvaged;
}

export const settingsSchema: z.ZodType<AnycodeSettings> = z
  .object({
    version: z.literal(2),
    // Provider connections (settings v2 — replacing shape). The v1
    // singleton fields no longer exist here; `settingsMigrations[1]` resets the
    // provider block to empty on a v1 file (no v1-data carry-over — pre-beta,
    // there is no installed base of v1 credentials). `connections` is a required
    // array (empty on a fresh install); `activeConnectionId` is the default for
    // new sessions.
    provider: z.object({
      activeConnectionId: z.string().optional(),
      connections: z.array(connectionSchema),
      // Custom model-provider endpoints (owner-decision #6, cut §9.2,
      // additive-optional). Per-element `.catch` granularity, same
      // discipline as `codex.profiles` below — one malformed custom-provider
      // record never disturbs its siblings or `connections`.
      custom: customProvidersArraySchema.optional(),
    }),
    tools: z.object({
      concurrency: z.number().optional(),
      stallTimeoutMs: z.number().optional(),
      maxTurns: z.number().int().safe().min(1).optional(),
      // provider retry knobs, mirrors of
      // ANYCODE_MAX_RETRIES / ANYCODE_NETWORK_RETRY_BUDGET_MS (env > settings).
      maxRetries: z.number().optional(),
      networkRetryBudgetMs: z.number().optional(),
      // mirror of ANYCODE_NETWORK_WAIT_MAX_MS (env > settings).
      networkWaitMaxMs: z.number().optional(),
      subagentMaxTurns: z.number().int().safe().min(1).optional(),
      subagentContextWindowTokens: z.number().int().min(1_024).max(1_000_000).optional(),
      // slice 1: subagent stall-detector silence threshold override
      // (ANYCODE_SUBAGENT_STALL_MS). Distinct from `stallTimeoutMs` above.
      subagentStallTimeoutMs: z.number().optional(),
      // Grep backend selector, mirror of ANYCODE_GREP_BACKEND
      // (env > settings, default "rg"). Enum, never "auto".
      grepBackend: z.enum(["rg", "tgrep"]).optional(),
      // ArchMap opt-in mirror of ANYCODE_ARCHMAP (env > this
      // field at boot). `.catch(undefined)` keeps the whole-document fail-soft
      // contract: a hand-edited truthy string degrades to "not enabled" alone.
      archMap: z.boolean().optional().catch(undefined),
      codeMode: z.boolean().optional().catch(undefined),
      direnv: z.boolean().optional().catch(undefined),
      // adaptive turn budget, mirror of ANYCODE_ADAPTIVE_TURN_BUDGET
      // (env > settings). Absent = OFF; `.catch(undefined)` as for archMap.
      adaptiveTurnBudget: z.boolean().optional().catch(undefined),
    }),
    permissions: z.object({
      alwaysAllow: z.array(alwaysAllowRuleSchema),
      classifier: permissionClassifierSchema.optional().catch(undefined),
    }),
    ui: z.object({
      theme: z.enum(["system", "light", "dark"]),
    }),
    security: z.object({
      allowWeakSecretStorage: z.boolean(),
      // per-element tolerance (the codexProfilesArraySchema
      // precedent above) — NO outer `.catch`, security is functional, not
      // advisory; a corrupt sibling section must not silently vanish here.
      trustedBinaries: z
        .preprocess((raw) => parseElementsTolerantly(trustedBinaryConsentSchema, raw), z.array(trustedBinaryConsentSchema))
        .optional(),
    }),
    // Per-action keybinding overrides (F20, slice-P7.24-cut.md §1, additive-optional;
    // version NOT bumped, same forward-compat reasoning as `provider.id`/`provider.defaults`).
    // Declared explicitly (not left to .passthrough()) so it validates and survives a
    // read-modify-write cycle; absent on old files, parses to undefined.
    keybindings: z
      .object({
        overrides: z.array(keybindingOverrideSchema),
      })
      .optional(),
    // Codex onboarding metadata (cut §3.5, additive-optional; version
    // NOT bumped, same forward-compat reasoning as `keybindings`/`provider.id`
    // above). Declared explicitly (not left to .passthrough()) so it validates
    // and survives a read-modify-write cycle; absent on old files, parses to
    // undefined — settings.json with no `codex` key round-trips byte-identically.
    // `.catch(undefined)` (post-C0 review MED-2 fix): `codex` is an ADVISORY
    // cache field, not a functional setting — a foreign/wrong-shaped value at
    // this key (e.g. a future/other binary having written something
    // unrecognized here) must never fail the WHOLE document and fall the
    // loader through to `parseSettings`'s "corrupt -> replace with defaults"
    // path, which would silently drop every OTHER section (provider,
    // permissions, ...) the user actually configured. An invalid `codex`
    // value is dropped to `undefined` (same outcome as it being absent) while
    // every sibling field keeps validating normally.
    //
    // codex-profiles cut §2.3 "zod-granularity" fix (this block used to sit
    // under ONE `.catch(undefined)` for the whole object, so a single bad
    // `profiles[i]` element would previously have wiped `binaryPath` too):
    // `profiles`/`custom` (provider.custom above) now validate PER ELEMENT
    // via `parseElementsTolerantly`, so a malformed profile record is
    // dropped alone — `binaryPath` and every valid sibling profile survive.
    // The outer `.catch(undefined)` remains as the fallback for a
    // genuinely wrong-shaped `codex` value as a whole (e.g. `codex` itself
    // is a string, not an object).
    codex: z
      .object({
        binaryPath: z.string().optional(),
        lastCheck: z
          .object({
            status: codexDoctorStatusSchema,
            version: z.string().optional(),
            at: z.string(),
          })
          .optional(),
        // Codex account profiles (cut §2.3, amended §A1.1). Per-element
        // catch: see codexProfilesArraySchema above.
        profiles: codexProfilesArraySchema.optional(),
        activeProfileId: z.string().optional(),
        // Risk-accepted out-of-range versions (cut §7.4) — a plain string
        // array; a malformed (non-string) entry is dropped via the same
        // tolerant-array helper rather than failing the whole list.
        riskAcceptedVersions: z
          .preprocess(
            (raw) => (Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : []),
            z.array(z.string()),
          )
          .optional(),
        // Engine-level HTTP(S) proxy — LEGACY, which replaced the
        // field with `proxyRef` into the profile registry. Kept readable (and
        // lenient `z.string()`, for the same reason as `connections[].proxyUrl`
        // above: schema.ts is not where strictness lives) so an existing value
        // survives to be imported into a profile on the user's next edit. The
        // import refines it; `engineProxyCarriers` gates emission fail-soft
        // besides, so a garbage value can only ever mean "no engine proxy".
        //
        // NEW FACT this field introduces: the `codex` block is no longer purely
        // advisory cache. It now holds a FUNCTIONAL setting, and it still sits
        // under the outer `.catch(undefined)` below — so a wrong-shaped `codex`
        // value drops the proxy along with `binaryPath`/`lastCheck`. That is the
        // accepted trade, not an oversight: the failure direction is "no proxy
        // emitted", which is fail-soft, and per-field tolerance here would cost
        // more than it buys for a block the app rewrites on every doctor run.
        //
        // (design review B-07) RETIRES that trade for the two proxy
        // fields, and only for them: losing the block does NOT mean "no proxy",
        // it means "inherit the connection/app rung", so a corrupt `lastCheck`
        // sibling could turn an explicit `"direct"` into someone else's proxy.
        // The outer catch below therefore salvages `proxyUrl`/`proxyRef` instead
        // of dropping them with the cache — see `salvageEngineProxyFields`.
        proxyUrl: z.string().optional(),
        proxyRef: z.string().optional(),
      })
      .optional()
      .catch((ctx) => salvageEngineProxyFields(ctx.value)),
    // Claude engine onboarding metadata (SLICE-CC A1, cut §1.2, additive-optional;
    // version NOT bumped, same forward-compat reasoning as `codex` above).
    // `.catch(undefined)`: a foreign/wrong-shaped value here must never fail the
    // whole document (same reasoning as `codex`'s own outer catch). No
    // per-element array validation needed yet (CC-A has no `profiles` array).
    //
    // retired the "this block is ADVISORY cache, not a functional
    // setting" half of that reasoning: `proxyUrl` below IS functional, and the
    // outer catch drops it together with the cache. Accepted for the same reason
    // as on `codex` — the failure direction is "no proxy emitted".
    claude: z
      .object({
        modelCatalog: z.object({
          identity: z.string().regex(/^[a-f0-9]{64}$/),
          models: z.array(z.object({
            id: z.string().min(1).max(200),
            resolvedId: z.string().min(1).max(200).optional(),
            label: z.string().max(256).optional(),
            efforts: z.array(z.enum(CLAUDE_EFFORT_LEVELS)).max(CLAUDE_EFFORT_LEVELS.length).optional(),
          })).max(100),
        }).optional().catch(undefined),
        binaryPath: z.string().optional(),
        lastCheck: z
          .object({
            status: codexDoctorStatusSchema,
            version: z.string().optional(),
            at: z.string(),
          })
          .optional(),
        // Engine-level HTTP(S) proxy — legacy by the same rule as its codex
        // twin: readable so it can be imported into a profile, refined by that
        // import, emission gated fail-soft in `engineProxyCarriers`.
        proxyUrl: z.string().optional(),
        // Proxy-registry reference — mirror of `codex.proxyRef`.
        proxyRef: z.string().optional(),
        // Context-window limit (tokens) for Claude sessions: rides the
        // `ANYCODE_CLAUDE_CONTEXT_WINDOW` carrier into the CLI as
        // `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, capping the ctx meter and the
        // CLI's own auto-compact threshold. Absent = the CLI's own default.
        // Bounds are the SHARED `CLAUDE_CONTEXT_WINDOW_MIN/MAX` constants
        // (bound by import, not mirrored by contract — the settings-set gate
        // and the child-env builder use the same values): the CLI ignores
        // values outside its accepted 100k–1M range, so one must not be
        // persistable. Per-field catch (env `contextWindowTokens`
        // precedent): a corrupt hand-edited value degrades to "not
        // configured" alone instead of tripping the outer block salvage that
        // would drop `lastCheck`/`binaryPath`.
        contextWindowTokens: z
          .number()
          .int()
          .min(CLAUDE_CONTEXT_WINDOW_MIN)
          .max(CLAUDE_CONTEXT_WINDOW_MAX)
          .optional()
          .catch(undefined),
      })
      .optional()
      // Same functional-field salvage as `codex` above (design review B-07);
      // the bounds let a range-valid contextWindowTokens ride the salvage too.
      .catch((ctx) => salvageEngineProxyFields(ctx.value, { min: CLAUDE_CONTEXT_WINDOW_MIN, max: CLAUDE_CONTEXT_WINDOW_MAX })),
    // Named proxy profiles + the app-level reference (additive-optional;
    // version NOT bumped, same forward-compat reasoning as `codex`/`claude`
    // above — a settings.json with no `network` key round-trips byte-identically).
    // Declared explicitly (not left to `.passthrough()`) so it validates and
    // survives a read-modify-write cycle.
    //
    // `.catch(undefined)` for the same reason the two engine blocks carry one: a
    // foreign/wrong-shaped value at this key must never fail the WHOLE document
    // and drop the user through `parseSettings`'s corrupt→defaults path, wiping
    // every other section. The failure direction is fail-soft in the required
    // sense — no registry and no app ref means every ladder falls through to
    // "no proxy", exactly where a settings.json already sits. The
    // registry's own per-element tolerance (above) means it takes a
    // wrong-SHAPED `network` value, not one bad profile, to reach this catch.
    network: z
      .object({
        proxyProfiles: proxyProfilesArraySchema.optional(),
        // Per-FIELD catch, for the same reason the registry above is per-element
        // (design review H-03/B-07): a wrong-typed app ref must cost the app ref
        // and nothing else. Without it, one bad `proxyRef` would fail the whole
        // `network` object and take the entire profile registry down with it.
        proxyRef: z.string().optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    // Browser-preview settings (night-track wave-1 cut §2.7, 96-E,
    // additive-optional; version NOT bumped, same forward-compat reasoning as
    // `claude`/`codex`/`keybindings` above). Declared explicitly (not left to
    // `.passthrough()`) so it validates and survives a read-modify-write
    // cycle; absent on old files, parses to undefined.
    preview: previewSchema,
    // Vision-fallback recognizer selection (E1, additive-optional;
    // version NOT bumped, same forward-compat reasoning as `preview` above).
    // Declared explicitly (not left to `.passthrough()`) so it validates and
    // survives a read-modify-write cycle.
    recognizer: recognizerSchema,
    // Orchestration roles (§3.5, additive-optional; version NOT
    // bumped, same forward-compat reasoning as `recognizer` above). Absent
    // means "built-in defaults"; the whole-object catch degrades a corrupt
    // value alone.
    roles: rolesSchema,
    roleProfiles: roleProfilesSchema.optional().catch(undefined),
    // Plugins control-plane (S1-B, design §7; additive-optional,
    // version NOT bumped). Declared explicitly (not left to `.passthrough()`)
    // so it validates and survives a read-modify-write cycle. The whole-object
    // `.catch(undefined)` keeps the fail-soft document contract: a corrupt
    // `plugins` value degrades alone, every sibling section survives.
    plugins: pluginsSettingsSchema,
    // Sessions API (additive-optional; version NOT bumped). Declared
    // explicitly so it validates and survives a read-modify-write cycle.
    communication: communicationSettingsSchema,
    // (additive-optional; version NOT bumped): the default "Full browser access" switch.
    browser: browserSettingsSchema,
    // Kill switch for "continue on another account" (on unless "off"), an
    // additive-optional field: version NOT bumped. Declared explicitly rather than
    // left to `.passthrough()` so it validates and survives a read-modify-write
    // cycle — an undeclared field would silently round-trip until the first
    // wholesale rewrite dropped it.
    codexContinueOnAnotherAccount: z.enum(["off", "on"]).optional(),
  })
  .passthrough() as unknown as z.ZodType<AnycodeSettings>;

/** A migration lifts a settings object from schema version N to N+1. */
export type SettingsMigration = (input: Record<string, unknown>) => Record<string, unknown>;

/**
 * v1 -> v2 (owner-decision 2026-07-15): RESET, not carry-over. A v1
 * `provider.{id,model,baseUrl,transport,defaults}` block is replaced by an empty
 * v2 `provider: {connections: []}` — the user re-adds a connection. AnyCode is
 * pre-beta (`0.0.x`) with no installed base of v1 credentials, so there is
 * nothing to migrate; carrying v1 fields forward would be dead code. Every OTHER
 * top-level section (tools/permissions/ui/security/keybindings/codex + unknown
 * keys) passes through untouched and validates as usual — the reset touches ONLY
 * `provider`, so a v1 file loads to `ok` (never corrupt, never quarantined).
 * Legacy vault credentials are scrubbed separately on boot (main/index.ts).
 */
function resetV1Provider(input: Record<string, unknown>): Record<string, unknown> {
  return { ...input, version: 2, provider: { connections: [] } };
}

/**
 * Forward migration chain, keyed by source version: the loader walks
 * `settingsMigrations[v]` for v in [fileVersion, CURRENT) before validating. A
 * gap in the chain aborts the walk (falls through to schema parse, which fails
 * -> corrupt) rather than guessing.
 */
export const settingsMigrations: Record<number, SettingsMigration> = { 1: resetV1Provider };

/** Outcome of parsing a raw JSON value read from settings.json. */
export type SettingsParseResult =
  | { status: "ok"; settings: AnycodeSettings; readOnly: false }
  /** file version > CURRENT — read what validates, refuse all writes (§2). */
  | { status: "read_only"; settings: AnycodeSettings; readOnly: true }
  /** not an object / migration gap / schema-invalid — fall back to defaults; caller quarantines the file. */
  | { status: "corrupt"; settings: AnycodeSettings; readOnly: false };

/**
 * Parse a raw JSON value (already `JSON.parse`d) into settings, applying the
 * version policy of design §2:
 *  - non-object            -> corrupt (defaults)
 *  - version > CURRENT      -> read_only (salvage what validates, else defaults)
 *  - version in [.., CURRENT] -> run migrations, then schema-validate (fail -> corrupt)
 */
export function parseSettings(raw: unknown, onInvalidTurnLimit?: (field: string) => void): SettingsParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "corrupt", settings: cloneDefaults(), readOnly: false };
  }
  const obj = { ...raw } as Record<string, unknown>;
  // Keep the disk extension outside the legacy strict plugins boundary. Both
  // main and host use this parser; the ordinary plugin validator still owns
  // validation of bindings. Nested values from existing files take precedence.
  const sources = obj.pluginAccountSources;
  if (isPlainObject(sources) && sources.version === 1) {
    if (obj.plugins === undefined || isPlainObject(obj.plugins)) {
      const plugins = obj.plugins ?? {};
      obj.plugins = { ...plugins, accountSources: plugins.accountSources ?? sources.bindings };
      delete obj.pluginAccountSources;
    }
  }
  const fileVersion = typeof obj.version === "number" ? obj.version : CURRENT_SETTINGS_VERSION;

  if (fileVersion > CURRENT_SETTINGS_VERSION) {
    // Newer file than this binary understands: salvage the fields that still
    // validate against the current shape, but surface readOnly so no write ever
    // clobbers the newer file with a downgraded copy.
    const salvaged = settingsSchema.safeParse(sanitizeLoadedTurnLimits({ ...obj, version: CURRENT_SETTINGS_VERSION }, onInvalidTurnLimit));
    return {
      status: "read_only",
      settings: salvaged.success ? salvaged.data : cloneDefaults(),
      readOnly: true,
    };
  }

  let migrated: Record<string, unknown> = obj;
  for (let v = fileVersion; v < CURRENT_SETTINGS_VERSION; v++) {
    const migrate = settingsMigrations[v];
    if (!migrate) break; // chain gap -> let schema parse decide (will be corrupt)
    migrated = migrate(migrated);
  }

  const parsed = settingsSchema.safeParse(sanitizeLoadedTurnLimits(migrated, onInvalidTurnLimit));
  if (!parsed.success) {
    return { status: "corrupt", settings: cloneDefaults(), readOnly: false };
  }
  return { status: "ok", settings: parsed.data, readOnly: false };
}

/** Older versions allowed arbitrary numbers here; repair only the loaded copy. */
function sanitizeLoadedTurnLimits(raw: Record<string, unknown>, onInvalid?: (field: string) => void): Record<string, unknown> {
  if (!isPlainObject(raw.tools)) return raw;
  const tools = { ...raw.tools };
  for (const field of ["maxTurns", "subagentMaxTurns"] as const) {
    const value = tools[field];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
      delete tools[field];
      onInvalid?.(field);
    }
  }
  const window = tools.subagentContextWindowTokens;
  if (window !== undefined && (typeof window !== "number" || !Number.isInteger(window) || window < 1024 || window > 1000000)) delete tools.subagentContextWindowTokens;
  return { ...raw, tools };
}

/**
 * Deep-partial merge of a `settings-set` patch onto a base (design §3): plain
 * objects merge key-by-key, arrays and primitives replace wholesale, `undefined`
 * patch values are ignored (they never delete a base key). Returns a new object;
 * never mutates `base`.
 */
export function mergeSettings(base: AnycodeSettings, patch: SettingsPatch): AnycodeSettings {
  const merged = deepMerge(base, patch) as AnycodeSettings;
  if (patch.tools?.maxTurns === "") delete merged.tools.maxTurns;
  if (patch.tools?.subagentContextWindowTokens === "") delete merged.tools.subagentContextWindowTokens;
  return merged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  // Arrays and primitives on the patch replace the base wholesale.
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = key in base ? deepMerge(base[key], value) : value;
  }
  return out;
}
