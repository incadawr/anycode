/**
 * Unit tests for the settings v2 schema, the v1->v2 reset, deep-partial merge
 * and version policy (design slice-2.2-cut.md §2 + W9). Plus a freeze
 * guard on the value-only contract surface (shared/settings.ts) so the wave
 * cannot drift the channels / env-key list without a red test.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONNECTION_CREATE_CHANNEL,
  CONNECTION_DELETE_CHANNEL,
  CONNECTION_SET_ACTIVE_CHANNEL,
  CONNECTION_UPDATE_CHANNEL,
  PERMISSION_RULE_ADD_CHANNEL,
  SECRET_CLEAR_CHANNEL,
  SECRET_ENV_KEYS,
  SECRET_SET_CHANNEL,
  SETTINGS_GET_CHANNEL,
  SETTINGS_SET_CHANNEL,
  activeConnection,
  activeProviderView,
  isProxyUrl,
  type AnycodeSettings,
} from "../shared/settings.js";
import { providerV2 } from "../shared/provider-v2-fixture.js";
import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  cloneDefaults,
  roleRouteEntrySchema,
  rolesSchema,
  isHttpsOrLocalhostUrl,
  isLoopbackUrl,
  mergeSettings,
  parseSettings,
  browserSettingsSchema,
  communicationSettingsSchema,
  previewSchema,
  recognizerSchema,
  settingsSchema,
} from "./schema.js";

describe("frozen contract surface (shared/settings.ts)", () => {
  it("pins the five invoke channels", () => {
    expect(SETTINGS_GET_CHANNEL).toBe("anycode:settings-get");
    expect(SETTINGS_SET_CHANNEL).toBe("anycode:settings-set");
    expect(SECRET_SET_CHANNEL).toBe("anycode:secret-set");
    expect(SECRET_CLEAR_CHANNEL).toBe("anycode:secret-clear");
    expect(PERMISSION_RULE_ADD_CHANNEL).toBe("anycode:permission-rule-add");
  });

  it("pins the connection CRUD channels (W9)", () => {
    expect(CONNECTION_CREATE_CHANNEL).toBe("anycode:connection-create");
    expect(CONNECTION_UPDATE_CHANNEL).toBe("anycode:connection-update");
    expect(CONNECTION_SET_ACTIVE_CHANNEL).toBe("anycode:connection-set-active");
    expect(CONNECTION_DELETE_CHANNEL).toBe("anycode:connection-delete");
  });

  it("pins SECRET_ENV_KEYS (ruling R3; slice C widens it with the recognizer's own credential)", () => {
    // part C: the MCP secret hand-off var is scrubbed by both main and host.
    expect(SECRET_ENV_KEYS).toEqual(["ANYCODE_API_KEY", "ANYCODE_RECOGNIZER_API_KEY", "ANYCODE_MCP_SECRETS"]);
  });
});

describe("settingsSchema — tools.networkWaitMaxMs", () => {
  it("keeps a supplied networkWaitMaxMs and leaves it absent when not supplied", () => {
    const defaults = cloneDefaults();
    const withWait = settingsSchema.parse({ ...defaults, tools: { ...defaults.tools, networkWaitMaxMs: 600000 } });
    expect(withWait.tools.networkWaitMaxMs).toBe(600000);
    expect(settingsSchema.parse(defaults).tools.networkWaitMaxMs).toBeUndefined();
  });
});

it("persists the direnv opt-in and treats invalid values as disabled", () => {
  const defaults = cloneDefaults();
  expect(settingsSchema.parse(defaults).tools.direnv).toBeUndefined();
  expect(mergeSettings(defaults, { tools: { direnv: true } }).tools.direnv).toBe(true);
  expect(settingsSchema.parse({ ...defaults, tools: { direnv: "true" } }).tools.direnv).toBeUndefined();
});

describe("settingsSchema (v2)", () => {
  it("accepts the defaults and round-trips through JSON", () => {
    const parsed = settingsSchema.safeParse(cloneDefaults());
    expect(parsed.success).toBe(true);

    const roundTripped = settingsSchema.safeParse(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)));
    expect(roundTripped.success).toBe(true);
    if (roundTripped.success) {
      expect(roundTripped.data).toEqual(DEFAULT_SETTINGS);
    }
  });

  it("accepts a populated connections array", () => {
    const settings: AnycodeSettings = { ...cloneDefaults(), provider: providerV2({ id: "z-ai", model: "glm-5.2" }) };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(settings)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.activeConnectionId).toBe("conn-z-ai");
      expect(parsed.data.provider.connections).toEqual([{ id: "conn-z-ai", providerId: "z-ai", model: "glm-5.2" }]);
      expect(parsed.data.version).toBe(2);
    }
  });

  it("accepts legacy connections and drops invalid icon overrides independently", () => {
    const settings = { ...cloneDefaults(), provider: providerV2({ id: "z-ai", model: "glm-5.2" }) };
    const legacy = settingsSchema.parse(settings).provider.connections[0]!;
    expect(legacy.iconText).toBeUndefined();
    expect(legacy.iconColor).toBeUndefined();
    const connection = settings.provider.connections[0]!;
    Object.assign(connection, { iconText: "ABC", iconColor: "#123456" });
    const invalid = settingsSchema.parse(settings).provider.connections[0]!;
    expect(invalid).toMatchObject({ id: connection.id, model: "glm-5.2" });
    expect(invalid.iconText).toBeUndefined();
    expect(invalid.iconColor).toBeUndefined();
    Object.assign(connection, { iconText: "AB", iconColor: "#5B8DEF" });
    expect(settingsSchema.parse(settings).provider.connections[0]).toMatchObject({ iconText: "AB", iconColor: "#5B8DEF" });
  });

  it("preserves unknown top-level keys (passthrough for forward-compat)", () => {
    const withFuture = { ...cloneDefaults(), futureField: { nested: 1 } };
    const parsed = settingsSchema.safeParse(withFuture);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect((parsed.data as unknown as Record<string, unknown>).futureField).toEqual({ nested: 1 });
    }
  });

  it("rejects a wrong-typed field", () => {
    const bad = { ...cloneDefaults(), ui: { theme: "neon" } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a connection with a missing required id/providerId", () => {
    const bad = { ...cloneDefaults(), provider: { connections: [{ providerId: "z-ai" }] } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a connection with an unrecognized transport", () => {
    const bad = {
      ...cloneDefaults(),
      provider: { connections: [{ id: "c1", providerId: "openai", transport: "openai" }] },
    };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a connection with an invalid reasoningEffort tier", () => {
    const bad = {
      ...cloneDefaults(),
      provider: { connections: [{ id: "c1", providerId: "z-ai", reasoningEffort: "extreme" }] },
    };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("accepts an advisory lastHealth on a connection (W11 field, schema owned here)", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          { id: "c1", providerId: "openai", lastHealth: { status: "ready", at: "2026-07-15T00:00:00.000Z" } },
        ],
      },
    };
    expect(settingsSchema.safeParse(settings).success).toBe(true);
  });

  it("accepts a connection's authOptional flag and preserves it through parse (dogfood 16.07 'no API key' declaration)", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "custom", baseUrl: "http://localhost:1234/v1", authOptional: true }],
      },
    };
    const parsed = settingsSchema.safeParse(settings);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.authOptional).toBe(true);
    }
  });

  it("accepts a connection's live-fetched models + modelsFetchedAt and preserves them through parse", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          {
            id: "c1",
            providerId: "kimi",
            models: ["kimi-for-coding", "k3"],
            modelsFetchedAt: "2026-07-18T00:00:00.000Z",
          },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(settings);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.models).toEqual(["kimi-for-coding", "k3"]);
      expect(parsed.data.provider.connections[0]?.modelsFetchedAt).toBe("2026-07-18T00:00:00.000Z");
    }
  });

  it("rejects a connection whose models is not a string array", () => {
    const bad = {
      ...cloneDefaults(),
      provider: { connections: [{ id: "c1", providerId: "kimi", models: [{ id: "k3" }] }] },
    };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  // provider-reported quota cache on the connection.
  it("accepts a connection's lastQuota and preserves it through a JSON round-trip", () => {
    const lastQuota = {
      usedPercent: 80,
      windowDurationMins: 5,
      resetsAt: 1_789_999_999,
      observedAt: "2026-10-24T00:00:00.000Z",
      source: "x-ratelimit-requests-remaining",
    };
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "zai", lastQuota }],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(settings)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.lastQuota).toEqual(lastQuota);
    }
  });

  it.each([
    [-1, undefined],
    [Date.parse("2026-10-25T00:00:00.000Z"), undefined],
    [Date.parse("2026-10-25T00:00:00.000Z") / 1000, Date.parse("2026-10-25T00:00:00.000Z") / 1000],
  ])("keeps only a plausible weekly reset from settings: %s", (resetsAt, expected) => {
    const secondary = { usedPercent: 60, family: "tokens", windowDurationMins: 10080, resetsAt };
    const settings = {
      ...cloneDefaults(),
      provider: { connections: [{ id: "c1", providerId: "minimax", lastQuota: {
        usedPercent: 20, observedAt: "2026-10-24T00:00:00.000Z", source: "minimax-token-plan", secondary,
      } }] },
    };
    const parsed = settingsSchema.parse(settings);
    expect(parsed.provider.connections[0]?.lastQuota?.secondary).toEqual({
      usedPercent: 60, family: "tokens", windowDurationMins: 10080, ...(expected === undefined ? {} : { resetsAt: expected }),
    });
  });

  it("preserves the reported quota family", () => {
    const settings = { ...cloneDefaults(), provider: { connections: [{ id: "c1", providerId: "zai", lastQuota: {
      usedPercent: 1, family: "tokens", observedAt: "2026-10-24T00:00:00.000Z", source: "x-ratelimit-limit-tokens",
    } }] } };
    expect(settingsSchema.parse(settings).provider.connections[0]?.lastQuota?.family).toBe("tokens");
  });

  it("accepts a lastQuota with only the required usedPercent/observedAt/source", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          { id: "c1", providerId: "zai", lastQuota: { usedPercent: 42, observedAt: "2026-10-24T00:00:00.000Z", source: "retry-after" } },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(settings);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.lastQuota).toEqual({
        usedPercent: 42,
        observedAt: "2026-10-24T00:00:00.000Z",
        source: "retry-after",
      });
    }
  });

  // follow-up (Opus review): these two are `.catch(undefined)`
  // DEGRADATIONS now, not document failures — the corrupt value reads back as
  // absent while the rest of the document survives (pinned below).
  it("degrades a malformed lastQuota (string percent) to absent, document survives", () => {
    const bad = {
      ...cloneDefaults(),
      provider: {
        connections: [
          { id: "c1", providerId: "zai", lastQuota: { usedPercent: "80%", observedAt: "2026-10-24T00:00:00.000Z", source: "x" } },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.lastQuota).toBeUndefined();
    }
  });

  it("degrades a lastQuota with usedPercent out of [0,100] to absent, document survives", () => {
    const bad = {
      ...cloneDefaults(),
      provider: {
        connections: [
          { id: "c1", providerId: "zai", lastQuota: { usedPercent: 140, observedAt: "2026-10-24T00:00:00.000Z", source: "x" } },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.lastQuota).toBeUndefined();
    }
  });

  // follow-up (Opus review): `lastQuota` is `.catch(undefined)` at
  // the whole-object boundary — a corrupt value must load as ABSENT, never
  // fail the whole document (which would reset every other section to
  // defaults over one bad advisory field).
  it("degrades a corrupt lastQuota to absent without failing the document", () => {
    const corrupt = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          { id: "c1", providerId: "zai", model: "glm-4.7", lastQuota: { usedPercent: "80%", observedAt: "t", source: "x" } },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(corrupt);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.lastQuota).toBeUndefined();
      expect(parsed.data.provider.connections[0]?.model).toBe("glm-4.7");
    }
  });

  // ── modelCapabilities round-trips and reads back absent on corruption ──

  it("a connection's modelCapabilities round-trips through parse", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          {
            id: "c1",
            providerId: "openrouter",
            modelCapabilities: {
              "or/foreign-model": { reasoning: true, effortLevels: ["xhigh", "high", "low"] },
              "or/plain": { reasoning: true },
            },
          },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(settings);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.modelCapabilities).toEqual({
        "or/foreign-model": { reasoning: true, effortLevels: ["xhigh", "high", "low"] },
        "or/plain": { reasoning: true },
      });
    }
  });

  it.each([
    ["a non-string effortLevels entry", { m: { effortLevels: ["ok", 7] } }],
    ["a garbage effortLevels value", { m: { effortLevels: "high" } }],
    ["a non-object map", "nope"],
  ])(
    "a corrupt modelCapabilities (%s) reads back as absent without corrupting the rest of the document",
    (_name, garbage) => {
      const settings = {
        ...cloneDefaults(),
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "kimi", label: "Work", models: ["k3"], modelCapabilities: garbage },
          ],
        },
      };
      const parsed = settingsSchema.safeParse(settings);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        const connection = parsed.data.provider.connections[0];
        expect(connection?.modelCapabilities).toBeUndefined();
        expect(connection?.label).toBe("Work");
        expect(connection?.models).toEqual(["k3"]);
        expect(JSON.stringify(connection)).not.toContain("modelCapabilities");
      }
    },
  );
});

describe("v1 reset (settingsMigrations[1])", () => {
  const v1 = (provider: Record<string, unknown>): Record<string, unknown> => ({
    version: 1,
    provider,
    tools: {},
    permissions: { alwaysAllow: [] },
    ui: { theme: "system" },
    security: { allowWeakSecretStorage: false },
  });

  it("resets a populated v1 provider block to an empty v2 provider (no v1-data carry-over)", () => {
    const result = parseSettings(
      v1({
        id: "z-ai",
        model: "glm-4.6",
        baseUrl: "https://bridge.example",
        transport: "openai-responses",
        defaults: { "z-ai": { model: "glm-5.2", reasoningEffort: "high" } },
      }),
    );
    expect(result.status).toBe("ok");
    expect(result.settings.version).toBe(2);
    expect(result.settings.provider).toEqual({ connections: [] });
    expect(result.settings.provider.activeConnectionId).toBeUndefined();
    expect(activeConnection(result.settings)).toBeUndefined();
    expect(activeProviderView(result.settings)).toEqual({});
  });

  it("resets a bare-legacy v1 singleton (no provider.id) the same way", () => {
    const result = parseSettings(v1({ model: "claude-x", baseUrl: "https://bridge.example" }));
    expect(result.status).toBe("ok");
    expect(result.settings.provider).toEqual({ connections: [] });
    expect(activeConnection(result.settings)).toBeUndefined();
  });

  it("resets a fresh v1 (empty provider) to an empty v2 provider", () => {
    const result = parseSettings(v1({}));
    expect(result.status).toBe("ok");
    expect(result.settings.provider).toEqual({ connections: [] });
    expect(activeConnection(result.settings)).toBeUndefined();
  });

  it("touches ONLY provider — every other top-level section survives byte-for-byte", () => {
    const result = parseSettings({
      version: 1,
      provider: { id: "z-ai", model: "glm-4.6" },
      tools: { maxTurns: 7 },
      permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
      ui: { theme: "dark" },
      security: { allowWeakSecretStorage: false },
      keybindings: { overrides: [{ action: "session.new", bindings: ["mod+shift+n"] }] },
      codex: { binaryPath: "/usr/local/bin/codex" },
    });
    expect(result.status).toBe("ok");
    expect(result.settings.provider).toEqual({ connections: [] });
    expect(result.settings.tools).toEqual({ maxTurns: 7 });
    expect(result.settings.permissions.alwaysAllow).toEqual([{ toolName: "Bash", pattern: "git *" }]);
    expect(result.settings.ui.theme).toBe("dark");
    expect(result.settings.keybindings?.overrides).toEqual([{ action: "session.new", bindings: ["mod+shift+n"] }]);
    expect(result.settings.codex?.binaryPath).toBe("/usr/local/bin/codex");
  });

  it("preserves unknown top-level keys across the reset (passthrough forward-compat)", () => {
    const result = parseSettings({ ...v1({ id: "z-ai" }), futureField: { nested: 1 } });
    expect(result.status).toBe("ok");
    expect((result.settings as unknown as Record<string, unknown>).futureField).toEqual({ nested: 1 });
  });
});

describe("keybindings.overrides (F20, slice-P7.24-cut.md §1, additive-optional)", () => {
  it("reads a file with no keybindings field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.keybindings).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a file WITH keybindings.overrides", () => {
    const withOverrides: AnycodeSettings = {
      ...cloneDefaults(),
      keybindings: {
        overrides: [
          { action: "palette.toggle", bindings: ["mod+shift+p"] },
          { action: "terminal.toggle", bindings: [] },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withOverrides)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.keybindings?.overrides).toEqual([
        { action: "palette.toggle", bindings: ["mod+shift+p"] },
        { action: "terminal.toggle", bindings: [] },
      ]);
    }
  });

  it("rejects a corrupt override entry (non-string binding)", () => {
    const bad = {
      ...cloneDefaults(),
      keybindings: { overrides: [{ action: "palette.toggle", bindings: [42] }] },
    };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects keybindings missing the overrides array", () => {
    const bad = { ...cloneDefaults(), keybindings: {} };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("survives a read-modify-write cycle (nested overrides not stripped on reparse)", () => {
    const written = mergeSettings(cloneDefaults(), {
      keybindings: { overrides: [{ action: "session.new", bindings: ["mod+shift+n"] }] },
    });
    const reloaded = parseSettings(JSON.parse(JSON.stringify(written)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.keybindings?.overrides).toEqual([{ action: "session.new", bindings: ["mod+shift+n"] }]);
  });
});

describe("preview (night-track wave-1 cut §2.7, 96-E, additive-optional)", () => {
  it("reads a file with no preview field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.preview).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a file WITH preview.autoOpen (true and false)", () => {
    for (const autoOpen of [true, false]) {
      const withPreview: AnycodeSettings = { ...cloneDefaults(), preview: { autoOpen } };
      const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withPreview)));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.preview?.autoOpen).toBe(autoOpen);
      }
    }
  });

  it("previewSchema accepts an absent autoOpen (preview present but empty)", () => {
    const parsed = previewSchema.safeParse({});
    expect(parsed.success).toBe(true);
  });

  it("previewSchema accepts a fully absent preview section", () => {
    const parsed = previewSchema.safeParse(undefined);
    expect(parsed.success).toBe(true);
  });

  it("rejects a non-boolean autoOpen", () => {
    const bad = { ...cloneDefaults(), preview: { autoOpen: "yes" } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("survives a read-modify-write cycle (autoOpen not stripped on reparse)", () => {
    const written = mergeSettings(cloneDefaults(), { preview: { autoOpen: false } });
    const reloaded = parseSettings(JSON.parse(JSON.stringify(written)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.preview?.autoOpen).toBe(false);
  });
});

describe("preview.displayMode (96-P0, panel-track CUT.md §2.3, additive-optional)", () => {
  it("parses {preview:{displayMode:\"window\"}}", () => {
    const withMode: AnycodeSettings = { ...cloneDefaults(), preview: { displayMode: "window" } };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withMode)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.preview?.displayMode).toBe("window");
    }
  });

  it("parses {preview:{displayMode:\"panel\"}}", () => {
    const withMode: AnycodeSettings = { ...cloneDefaults(), preview: { displayMode: "panel" } };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withMode)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.preview?.displayMode).toBe("panel");
    }
  });

  it("previewSchema accepts an empty preview object (displayMode absent)", () => {
    const parsed = previewSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data?.displayMode).toBeUndefined();
    }
  });

  it("parses a fully absent preview section (displayMode reads as undefined, never a default here)", () => {
    const result = parseSettings(JSON.parse(JSON.stringify(cloneDefaults())));
    expect(result.status).toBe("ok");
    expect(result.settings.preview?.displayMode).toBeUndefined();
  });

  it("rejects an unrecognized displayMode value (junk enum, same failure posture as an invalid transport/reasoningEffort)", () => {
    const bad = { ...cloneDefaults(), preview: { displayMode: "floating" } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
    expect(previewSchema.safeParse({ displayMode: "floating" }).success).toBe(false);
  });

  it("existing preview.autoOpen fixtures still round-trip unchanged (additive-optional invariant)", () => {
    for (const autoOpen of [true, false]) {
      const withPreview: AnycodeSettings = { ...cloneDefaults(), preview: { autoOpen } };
      const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withPreview)));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.preview?.autoOpen).toBe(autoOpen);
        expect(parsed.data.preview?.displayMode).toBeUndefined();
      }
    }
  });

  it("autoOpen and displayMode co-exist without disturbing each other", () => {
    const both: AnycodeSettings = { ...cloneDefaults(), preview: { autoOpen: false, displayMode: "window" } };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(both)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.preview?.autoOpen).toBe(false);
      expect(parsed.data.preview?.displayMode).toBe("window");
    }
  });

  it("survives a read-modify-write cycle (displayMode not stripped on reparse)", () => {
    const written = mergeSettings(cloneDefaults(), { preview: { displayMode: "window" } });
    const reloaded = parseSettings(JSON.parse(JSON.stringify(written)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.preview?.displayMode).toBe("window");
  });
});

describe("codex (cut §3.5, additive-optional)", () => {
  it("reads a file with no codex field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.codex).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a file WITH codex.binaryPath + codex.lastCheck", () => {
    const withCodex: AnycodeSettings = {
      ...cloneDefaults(),
      codex: {
        binaryPath: "/opt/homebrew/bin/codex",
        lastCheck: { status: "ready", version: "0.144.1", at: "2026-07-13T00:00:00.000Z" },
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withCodex)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex).toEqual({
        binaryPath: "/opt/homebrew/bin/codex",
        lastCheck: { status: "ready", version: "0.144.1", at: "2026-07-13T00:00:00.000Z" },
      });
    }
  });

  it("drops a corrupt lastCheck.status instead of failing the whole document (MED-2 fix)", () => {
    const bad = {
      ...cloneDefaults(),
      codex: { lastCheck: { status: "bogus", at: "2026-07-13T00:00:00.000Z" } },
    };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex).toBeUndefined();
    }
  });

  it("tolerates a foreign/wrong-typed codex value — every sibling field survives (MED-2, v1 reset)", () => {
    const legacy = {
      version: 1,
      provider: { model: "claude-x" },
      tools: {},
      permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
      ui: { theme: "system" },
      security: { allowWeakSecretStorage: false },
      codex: "legacy-value",
    };
    const result = parseSettings(legacy);
    expect(result.status).toBe("ok");
    expect(result.settings.codex).toBeUndefined();
    // provider is reset (no v1 carry-over); the OTHER sections still survive.
    expect(result.settings.provider).toEqual({ connections: [] });
    expect(result.settings.permissions.alwaysAllow).toEqual([{ toolName: "Bash", pattern: "git *" }]);
  });
});

describe("codex.profiles (codex-profiles cut §2.3, amended §A1.1) — round-trip + zod-granularity", () => {
  it("reads a file with no profiles/activeProfileId/riskAcceptedVersions, round-tripping byte-identically", () => {
    const withCodex: AnycodeSettings = {
      ...cloneDefaults(),
      codex: { binaryPath: "/opt/homebrew/bin/codex", lastCheck: { status: "ready", at: "2026-07-13T00:00:00.000Z" } },
    };
    const before = JSON.stringify(withCodex);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.codex?.profiles).toBeUndefined();
    expect(result.settings.codex?.activeProfileId).toBeUndefined();
    expect(result.settings.codex?.riskAcceptedVersions).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a file with valid profiles (linkedHome XOR authLink) + activeProfileId + riskAcceptedVersions", () => {
    const withProfiles: AnycodeSettings = {
      ...cloneDefaults(),
      codex: {
        binaryPath: "/opt/homebrew/bin/codex",
        activeProfileId: "personal",
        riskAcceptedVersions: ["0.145.0"],
        profiles: [
          { id: "personal", label: "Personal", createdAt: "2026-07-14T00:00:00.000Z", authLink: "~/.codex/auth.json" },
          { id: "work-cx", label: "Work (cx)", createdAt: "2026-07-14T00:00:00.000Z", linkedHome: "/Users/x/.codex-accounts/work" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withProfiles)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex?.profiles).toHaveLength(2);
      expect(parsed.data.codex?.profiles?.[0]).toMatchObject({ id: "personal", authLink: "~/.codex/auth.json" });
      expect(parsed.data.codex?.profiles?.[1]).toMatchObject({ id: "work-cx", linkedHome: "/Users/x/.codex-accounts/work" });
      expect(parsed.data.codex?.activeProfileId).toBe("personal");
      expect(parsed.data.codex?.riskAcceptedVersions).toEqual(["0.145.0"]);
    }
  });

  it("zod-granularity: a profile with BOTH authLink and linkedHome (amended §A1.1 rule 3) is dropped alone — binaryPath and the valid sibling profile survive", () => {
    const withBadProfile = {
      ...cloneDefaults(),
      codex: {
        binaryPath: "/opt/homebrew/bin/codex",
        profiles: [
          { id: "broken", label: "Broken", createdAt: "2026-07-14T00:00:00.000Z", authLink: "~/.codex/auth.json", linkedHome: "/tmp/x" },
          { id: "healthy", label: "Healthy", createdAt: "2026-07-14T00:00:00.000Z", authLink: "~/.codex/auth.json" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(withBadProfile);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      // the malformed element is gone, the healthy sibling and binaryPath survive
      expect(parsed.data.codex?.profiles).toHaveLength(1);
      expect(parsed.data.codex?.profiles?.[0]?.id).toBe("healthy");
      expect(parsed.data.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    }
  });

  it("zod-granularity: a profile id containing '../' (path-injection attempt) is dropped alone — siblings and binaryPath survive", () => {
    const withPathInjection = {
      ...cloneDefaults(),
      codex: {
        binaryPath: "/opt/homebrew/bin/codex",
        profiles: [
          { id: "../../etc", label: "Evil", createdAt: "2026-07-14T00:00:00.000Z" },
          { id: "safe-id", label: "Safe", createdAt: "2026-07-14T00:00:00.000Z" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(withPathInjection);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex?.profiles).toHaveLength(1);
      expect(parsed.data.codex?.profiles?.[0]?.id).toBe("safe-id");
      expect(parsed.data.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    }
  });

  it("zod-granularity: a RELATIVE linkedHome ('../other-home') is dropped alone — siblings and binaryPath survive (C0 review F1)", () => {
    // linkedHome feeds the child's CODEX_HOME env; a relative path would
    // resolve against process cwd, so only `~/`-relative or absolute shapes
    // pass (same isTildeOrAbsolutePath guard as authLink, amended §A1.1.4).
    const withRelativeHome = {
      ...cloneDefaults(),
      codex: {
        binaryPath: "/opt/homebrew/bin/codex",
        profiles: [
          { id: "escapee", label: "Evil", createdAt: "2026-07-14T00:00:00.000Z", linkedHome: "../other-home" },
          { id: "tilde-ok", label: "Tilde", createdAt: "2026-07-14T00:00:00.000Z", linkedHome: "~/homes/x" },
          { id: "abs-ok", label: "Abs", createdAt: "2026-07-14T00:00:00.000Z", linkedHome: "/abs/x" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(withRelativeHome);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex?.profiles?.map((p) => p.id)).toEqual(["tilde-ok", "abs-ok"]);
      expect(parsed.data.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    }
  });

  it("RED-PROOF: a naive z.array(profileSchema) with NO per-element tolerance fails the WHOLE array on one bad element — our schema does not", () => {
    // The exact shape codexProfileSchema validates, reconstructed here (it is
    // module-private in schema.ts) WITHOUT the tolerant preprocess wrapper —
    // this is the "before the §2.3 fix" behavior the whole-block
    // `.catch(undefined)` bug class produces one level up.
    const naiveProfileShape = z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
        label: z.string(),
        createdAt: z.string(),
        linkedHome: z.string().optional(),
        authLink: z.string().optional(),
      })
      .refine((profile) => !(profile.linkedHome !== undefined && profile.authLink !== undefined));

    const rawArray = [
      { id: "broken", label: "Broken", createdAt: "2026-07-14T00:00:00.000Z", authLink: "~/.codex/auth.json", linkedHome: "/tmp/x" },
      { id: "healthy", label: "Healthy", createdAt: "2026-07-14T00:00:00.000Z", authLink: "~/.codex/auth.json" },
    ];

    // RED under the naive (non-tolerant) shape: one bad element sinks the WHOLE array.
    const naiveResult = z.array(naiveProfileShape).safeParse(rawArray);
    expect(naiveResult.success).toBe(false);

    // GREEN under our actual (tolerant) settingsSchema: the bad element alone
    // is dropped, the healthy sibling AND binaryPath survive.
    const tolerantResult = settingsSchema.safeParse({
      ...cloneDefaults(),
      codex: { binaryPath: "/opt/homebrew/bin/codex", profiles: rawArray },
    });
    expect(tolerantResult.success).toBe(true);
    if (tolerantResult.success) {
      expect(tolerantResult.data.codex?.profiles).toHaveLength(1);
      expect(tolerantResult.data.codex?.profiles?.[0]?.id).toBe("healthy");
      expect(tolerantResult.data.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    }
  });
});

describe("plugins (S1-B, design §7, additive-optional)", () => {
  it("reads a file with no plugins field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.plugins).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a populated plugins block", () => {
    const withPlugins: AnycodeSettings = {
      ...cloneDefaults(),
      plugins: {
        autoUpdateOfficial: true,
        mcpConsent: [
          { plugin: "anycode-essentials", serversHash: "abc123", grantedAt: "2026-10-20T00:00:00.000Z" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withPlugins)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins?.autoUpdateOfficial).toBe(true);
      expect(parsed.data.plugins?.mcpConsent).toHaveLength(1);
    }
  });

  it("an empty mcpConsent array round-trips as [] (explicitly declined everything)", () => {
    const withPlugins: AnycodeSettings = {
      ...cloneDefaults(),
      plugins: { mcpConsent: [] },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withPlugins)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins?.mcpConsent).toEqual([]);
    }
  });

  it("serviceConsent round-trips with strict entries", () => {
    const withPlugins: AnycodeSettings = {
      ...cloneDefaults(),
      plugins: {
        mcpConsent: [],
        serviceConsent: [{ plugin: "bridge", servicesHash: "abc", grantedAt: "2026-10-25T00:00:00.000Z" }],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withPlugins)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins?.serviceConsent).toEqual([
        { plugin: "bridge", servicesHash: "abc", grantedAt: "2026-10-25T00:00:00.000Z" },
      ]);
    }
  });

  it("a serviceConsent-only plugins block is kept (mcpConsent stays optional)", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      plugins: { serviceConsent: [{ plugin: "bridge", servicesHash: "abc", grantedAt: "x" }] },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins?.serviceConsent).toHaveLength(1);
      expect(parsed.data.plugins?.mcpConsent).toBeUndefined();
    }
  });

  it("serviceConsent absent means fail closed (plugins block stays valid, no grants)", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      plugins: { mcpConsent: [] },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins?.serviceConsent).toBeUndefined();
    }
  });

  it("a serviceConsent entry with an extra key degrades the whole plugins block (strict)", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      plugins: {
        mcpConsent: [],
        serviceConsent: [{ plugin: "bridge", servicesHash: "abc", grantedAt: "x", extra: 1 }],
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins).toBeUndefined();
    }
  });

  it("a corrupt plugins block degrades alone (catch -> undefined, siblings intact)", () => {
    const bad = {
      ...cloneDefaults(),
      plugins: { autoUpdateOfficial: "yes please" },
    };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.plugins).toBeUndefined();
      expect(parsed.data.ui.theme).toBe(cloneDefaults().ui.theme);
    }
  });
});

describe("isHttpsOrLocalhostUrl (cut §9.2, amendment-1 FX2-1 — single source of truth, re-exported by main/provider-ipc.ts)", () => {
  it("accepts https with no userinfo, for any host", () => {
    expect(isHttpsOrLocalhostUrl("https://api.example.com")).toBe(true);
  });

  it("accepts http ONLY for loopback hosts, including [::1]", () => {
    expect(isHttpsOrLocalhostUrl("http://localhost:8080")).toBe(true);
    expect(isHttpsOrLocalhostUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isHttpsOrLocalhostUrl("http://[::1]:8080")).toBe(true);
  });

  it("rejects http for a non-loopback host", () => {
    expect(isHttpsOrLocalhostUrl("http://evil.example.com")).toBe(false);
  });

  // RED-PROOF (F-C): userinfo rejected on every scheme.
  it("RED-PROOF: rejects a URL carrying embedded userinfo, on any allowed scheme", () => {
    expect(isHttpsOrLocalhostUrl("https://user:sekrit-pw@api.example.com")).toBe(false);
    expect(isHttpsOrLocalhostUrl("http://user:pw@localhost:8080")).toBe(false);
  });
});

describe("isLoopbackUrl (FX3-L1 G-A — loopback waiver for the origin-rebind custody guard)", () => {
  it("accepts every loopback host literal, on both schemes (same host set as isHttpsOrLocalhostUrl)", () => {
    expect(isLoopbackUrl("http://localhost:8080")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8080")).toBe(true);
    expect(isLoopbackUrl("https://localhost:9999")).toBe(true);
  });

  it("rejects a non-loopback host on any scheme", () => {
    expect(isLoopbackUrl("https://api.example.com")).toBe(false);
    expect(isLoopbackUrl("http://10.0.0.5:8080")).toBe(false);
    // A DNS name that RESOLVES to loopback is still not a loopback LITERAL —
    // the waiver must never be spoofable via an attacker-controlled record.
    expect(isLoopbackUrl("http://localhost.attacker.example")).toBe(false);
  });

  it("rejects a malformed URL (fail-closed, never throws)", () => {
    expect(isLoopbackUrl("not a url")).toBe(false);
    expect(isLoopbackUrl("")).toBe(false);
  });
});

describe("isProxyUrl (single source of truth for settings-ipc's refine and host-env's emission gate)", () => {
  it("accepts http and https, with or without a port", () => {
    expect(isProxyUrl("http://proxy.example.com:3128")).toBe(true);
    expect(isProxyUrl("https://proxy.example.com")).toBe(true);
    expect(isProxyUrl("http://127.0.0.1:8888")).toBe(true);
  });

  // The DELIBERATE inversion of isHttpsOrLocalhostUrl's rule: an authenticated
  // proxy is the dominant real-world case, and the credential is infrastructure
  // config with no vault home (owner decision). Reverting to a shared
  // no-userinfo predicate turns this red.
  it("accepts embedded user:pass@ userinfo — the authenticated-proxy case the field exists for", () => {
    expect(isProxyUrl("http://user:pass@proxy.example.com:3128")).toBe(true);
    expect(isProxyUrl("https://user:pass@proxy.example.com:3128")).toBe(true);
  });

  // Only what undici's env-proxy agent and the engine CLIs actually speak.
  it("rejects every non-HTTP(S) scheme", () => {
    expect(isProxyUrl("socks5://proxy.example.com:1080")).toBe(false);
    expect(isProxyUrl("socks5h://proxy.example.com:1080")).toBe(false);
    expect(isProxyUrl("ftp://proxy.example.com")).toBe(false);
  });

  it("rejects a scheme-less host:port, garbage and the empty string (fail-closed, never throws)", () => {
    expect(isProxyUrl("proxy.example.com:3128")).toBe(false);
    expect(isProxyUrl("not a url")).toBe(false);
    expect(isProxyUrl("")).toBe(false);
  });

  it("rejects an http(s) URL with no hostname", () => {
    expect(isProxyUrl("http://")).toBe(false);
  });
});

describe("connection.proxyUrl — persisted schema stays LENIENT on purpose", () => {
  const withProxy = (proxyUrl: string): Record<string, unknown> => ({
    ...cloneDefaults(),
    provider: {
      activeConnectionId: "c1",
      connections: [{ id: "c1", providerId: "z-ai", proxyUrl }],
    },
  });

  it("parses a valid proxyUrl and preserves it verbatim, userinfo included", () => {
    const parsed = settingsSchema.safeParse(withProxy("http://user:pass@proxy.example.com:3128"));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.proxyUrl).toBe("http://user:pass@proxy.example.com:3128");
    }
  });

  // The whole-document-corruption guard: `connections` is a plain z.array with
  // NO per-element tolerance, so a strict `.refine(isProxyUrl)` here would make
  // one hand-edited value reset EVERY other section to defaults. Adding that
  // refine to connectionSchema turns this red.
  it("still parses `ok` with a NON-URL proxyUrl — one hand-edited value can never corrupt the document", () => {
    const parsed = parseSettings(withProxy("definitely not a url"));
    expect(parsed.status).toBe("ok");
    expect(parsed.settings.provider.connections[0]?.proxyUrl).toBe("definitely not a url");
  });

  it("rejects a wrong-TYPED proxyUrl (the shape is still enforced)", () => {
    const bad = { ...cloneDefaults(), provider: { connections: [{ id: "c1", providerId: "z-ai", proxyUrl: 3128 }] } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("a connection with no proxyUrl round-trips with the key absent", () => {
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: providerV2({ id: "z-ai" }) })));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("proxyUrl" in (parsed.data.provider.connections[0] ?? {})).toBe(false);
    }
  });
});

describe("connection.contextWindowTokens / contextWindowModel — persisted schema stays LENIENT on purpose", () => {
  it("round-trips a valid pair verbatim", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          { id: "c1", providerId: "z-ai", contextWindowTokens: 8192, contextWindowModel: "on-prem-8b" },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(settings)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.contextWindowTokens).toBe(8192);
      expect(parsed.data.provider.connections[0]?.contextWindowModel).toBe("on-prem-8b");
    }
  });

  it("a connection with no window round-trips with both keys absent", () => {
    const parsed = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: providerV2({ id: "z-ai" }) })),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("contextWindowTokens" in (parsed.data.provider.connections[0] ?? {})).toBe(false);
      expect("contextWindowModel" in (parsed.data.provider.connections[0] ?? {})).toBe(false);
    }
  });

  // Same whole-document-corruption guard as `maxOutputTokens` above: a
  // hand-edited bad value must read back as "no override" while the binding (if
  // any) survives INERT — host-env requires both a valid value and a matching
  // model before emitting, so a surviving binding alone changes nothing.
  it.each([["lots"], [0], [-5], [12.5], [1023], [1_000_001]])(
    "a garbage contextWindowTokens (%p) reads back as absent while its binding survives inert and siblings stay intact",
    (garbage) => {
      const before = {
        version: 2,
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "z-ai", label: "Work", contextWindowTokens: garbage, contextWindowModel: "on-prem-8b" },
            { id: "c2", providerId: "openai", model: "gpt-5" },
          ],
        },
        tools: { maxTurns: 7 },
        permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
        ui: { theme: "dark" },
        security: { allowWeakSecretStorage: false },
      };
      const parsed = settingsSchema.safeParse(before);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.provider.connections[0]?.contextWindowTokens).toBeUndefined();
        expect(JSON.stringify(parsed.data.provider.connections[0])).not.toContain("contextWindowTokens");
        // The binding is carried verbatim (a string is never validated against a
        // window) — it is simply inert without a valid value.
        expect(parsed.data.provider.connections[0]?.contextWindowModel).toBe("on-prem-8b");
        expect(parsed.data.provider.connections[0]?.label).toBe("Work");
        expect(parsed.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
        expect(parsed.data.tools).toEqual({ maxTurns: 7 });
        expect(parsed.data.permissions).toEqual({ alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] });
        expect(parsed.data.ui).toEqual({ theme: "dark" });
      }
    },
  );
});

// ── per-model image-input override + live modality set ──

describe("connection.imageInputOverride / imageInputModel + caps imageInput (4088-on-4118) — additive-optional, lenient on purpose", () => {
  it("round-trips a valid override+binding pair and the live-modality list verbatim through a read-modify-write", () => {
    const before = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          {
            id: "c1",
            providerId: "z-ai",
            imageInputOverride: "on" as const,
            imageInputModel: "glm-5.3v",
            modelCapabilities: { a: { imageInput: true }, b: { imageInput: true } },
          },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(before)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.imageInputOverride).toBe("on");
      expect(parsed.data.provider.connections[0]?.imageInputModel).toBe("glm-5.3v");
      expect(parsed.data.provider.connections[0]?.modelCapabilities).toEqual({ a: { imageInput: true }, b: { imageInput: true } });
      // Read-modify-write: the parsed output re-parses identically.
      const reparsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(parsed.data)));
      expect(reparsed.success).toBe(true);
      if (reparsed.success) {
        expect(reparsed.data.provider.connections[0]?.imageInputOverride).toBe("on");
        expect(reparsed.data.provider.connections[0]?.modelCapabilities).toEqual({ a: { imageInput: true }, b: { imageInput: true } });
      }
    }
  });

  it('a garbage imageInputOverride ("maybe") reads back as absent while siblings stay intact (fail-soft .catch, never corrupt)', () => {
    const before = {
      version: 2,
      provider: {
        activeConnectionId: "c1",
        connections: [
          { id: "c1", providerId: "z-ai", label: "Work", imageInputOverride: "maybe", imageInputModel: "glm-5.3v" },
          { id: "c2", providerId: "openai", model: "gpt-5" },
        ],
      },
      tools: {},
      permissions: { alwaysAllow: [] },
      ui: { theme: "system" },
      security: { allowWeakSecretStorage: false },
    };
    const parsed = settingsSchema.safeParse(before);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.imageInputOverride).toBeUndefined();
      expect(JSON.stringify(parsed.data.provider.connections[0])).not.toContain("imageInputOverride");
      // The binding survives inert (host-env emits the override only as a pair).
      expect(parsed.data.provider.connections[0]?.imageInputModel).toBe("glm-5.3v");
      expect(parsed.data.provider.connections[0]?.label).toBe("Work");
      expect(parsed.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
    }
  });

  it('imageInputOverride "off" round-trips (both enum arms parse)', () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "z-ai", imageInputOverride: "off", imageInputModel: "glm-5.2" }],
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.imageInputOverride).toBe("off");
    }
  });

  it("caps imageInput:true round-trips; a wrong-typed caps map reads back as absent (fail-soft .catch)", () => {
    const ok = settingsSchema.safeParse({
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "z-ai", modelCapabilities: { a: { imageInput: true } } }],
      },
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.provider.connections[0]?.modelCapabilities).toEqual({ a: { imageInput: true } });
    }
    // 4088-on-4118: the former imageInputModels field is GONE — a legacy file
    // carrying it must not fail the parse (zod strips unknown keys) and must
    // not resurrect the list.
    const legacy = settingsSchema.safeParse({
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "z-ai", imageInputModels: ["a", "b"] }],
      },
    });
    expect(legacy.success).toBe(true);
    if (legacy.success) {
      expect(Object.hasOwn(legacy.data.provider.connections[0] ?? {}, "imageInputModels")).toBe(false);
    }
  });

  it("a connection with none of the three keys round-trips with them absent (additive-optional, byte-identical pre-4088 files)", () => {
    const parsed = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: providerV2({ id: "z-ai" }) })),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const conn = parsed.data.provider.connections[0] ?? {};
      expect("imageInputOverride" in conn).toBe(false);
      expect("imageInputModel" in conn).toBe(false);
      expect("modelCapabilities" in conn).toBe(false);
    }
  });
});

describe("connection.maxOutputTokens — persisted schema stays LENIENT on purpose", () => {
  it("round-trips a valid maxOutputTokens verbatim", () => {
    const settings = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [{ id: "c1", providerId: "z-ai", maxOutputTokens: 65536 }],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(settings)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.maxOutputTokens).toBe(65536);
    }
  });

  it("a connection with no maxOutputTokens round-trips with the key absent", () => {
    const parsed = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: providerV2({ id: "z-ai" }) })),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("maxOutputTokens" in (parsed.data.provider.connections[0] ?? {})).toBe(false);
    }
  });

  // The whole-document-corruption guard (`.catch(undefined)`, same discipline as
  // `proxyUrl` above): `connections` is a plain z.array with NO per-element
  // tolerance, so any of these (wrong type, zero, negative, non-integer) must
  // read back as "no explicit ceiling" for THIS connection while every sibling
  // field, every OTHER connection, and every OTHER top-level section survive
  // untouched. A regression that drops `.catch(undefined)` (or narrows it to
  // only wrong-typed input) fails the whole document here instead.
  it.each([["lots"], [0], [-5], [12.5]])(
    "a garbage maxOutputTokens (%p) reads back as absent, without corrupting the rest of the document",
    (garbage) => {
      const before = {
        version: 2,
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "z-ai", label: "Work", maxOutputTokens: garbage },
            { id: "c2", providerId: "openai", model: "gpt-5" },
          ],
        },
        tools: { maxTurns: 7 },
        permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
        ui: { theme: "dark" },
        security: { allowWeakSecretStorage: false },
      };
      const parsed = settingsSchema.safeParse(before);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        // `.catch()` leaves the key present-but-`undefined` on the in-memory
        // parsed object (zod assigns the fallback rather than deleting the
        // key) — `toBeUndefined()` is the right check here, not an `in`/
        // `Object.keys` probe: `JSON.stringify` drops an `undefined`-valued
        // key the same way an actually-absent one is dropped, so the on-disk
        // shape (what settings.json ends up holding) is identical either way.
        expect(parsed.data.provider.connections[0]?.maxOutputTokens).toBeUndefined();
        expect(JSON.stringify(parsed.data.provider.connections[0])).not.toContain("maxOutputTokens");
        expect(parsed.data.provider.connections[0]?.label).toBe("Work");
        expect(parsed.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
        expect(parsed.data.tools).toEqual({ maxTurns: 7 });
        expect(parsed.data.permissions).toEqual({ alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] });
        expect(parsed.data.ui).toEqual({ theme: "dark" });
      }
    },
  );
});

describe("connection.promptCache (GitHub #15) — persisted schema stays LENIENT on purpose", () => {
  it("prompt cache survives settings v2 round trip and invalid cache does not erase connections", () => {
    const valid = {
      ...cloneDefaults(),
      provider: {
        activeConnectionId: "c1",
        connections: [
          {
            id: "c1",
            providerId: "z-ai",
            label: "Work",
            transport: "openai-chat-completions",
            promptCache: { mode: "implicit", ttl: "30m" },
          },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(valid)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      // Survives the round trip verbatim — the exact object the wire uses.
      expect(parsed.data.provider.connections[0]?.promptCache).toEqual({ mode: "implicit", ttl: "30m" });
      expect(JSON.stringify(parsed.data)).toContain('"promptCache":{"mode":"implicit","ttl":"30m"}');
    }

    // A hand-edited bad field drops JUST this optional field: `connections` is
    // a plain z.array with no per-element tolerance, so without
    // `.catch(undefined)` any of these would fail the WHOLE document.
    for (const garbage of [
      { mode: "off" },
      { mode: "explicit", ttl: "30m" },
      { mode: "implicit", ttl: "12h" },
      { mode: "implicit", ttl: "30m", cache_control: { type: "ephemeral" } },
      "on",
      true,
    ]) {
      const parsedGarbage = settingsSchema.safeParse({
        version: 2,
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "z-ai", label: "Work", promptCache: garbage },
            { id: "c2", providerId: "openai", model: "gpt-5" },
          ],
        },
        tools: { maxTurns: 7 },
        permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
        ui: { theme: "dark" },
        security: { allowWeakSecretStorage: false },
      });
      expect(parsedGarbage.success).toBe(true);
      if (parsedGarbage.success) {
        expect(parsedGarbage.data.provider.connections[0]?.promptCache).toBeUndefined();
        expect(JSON.stringify(parsedGarbage.data.provider.connections[0])).not.toContain("promptCache");
        expect(parsedGarbage.data.provider.connections[0]?.label).toBe("Work");
        expect(parsedGarbage.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
        expect(parsedGarbage.data.tools).toEqual({ maxTurns: 7 });
        expect(parsedGarbage.data.permissions).toEqual({ alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] });
        expect(parsedGarbage.data.ui).toEqual({ theme: "dark" });
      }
    }
  });

  it("a connection with no promptCache reads back with the key absent (no default-enabled policy)", () => {
    const parsed = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: providerV2({ id: "z-ai" }) })),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("promptCache" in (parsed.data.provider.connections[0] ?? {})).toBe(false);
    }
  });
});

describe("connection.includeUsage (GitHub #1) — an explicit false survives, malformed fails soft", () => {
  it("parses true/false/absent and drops only a hand-edited non-boolean", () => {
    const valid = settingsSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          ...cloneDefaults(),
          provider: {
            activeConnectionId: "c1",
            connections: [
              { id: "c1", providerId: "z-ai", label: "Work", transport: "openai-chat-completions", includeUsage: false },
              { id: "c2", providerId: "openai", model: "gpt-5", includeUsage: true },
            ],
          },
        }),
      ),
    );
    expect(valid.success).toBe(true);
    if (valid.success) {
      // `false` is a MEANING, not an absence — it must survive the round trip.
      expect(valid.data.provider.connections[0]?.includeUsage).toBe(false);
      expect(JSON.stringify(valid.data.provider.connections[0])).toContain('"includeUsage":false');
      expect(valid.data.provider.connections[1]?.includeUsage).toBe(true);
    }

    // Absent = Automatic: no key is invented.
    const absent = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: { connections: [{ id: "c1", providerId: "z-ai" }] } })),
    );
    expect(absent.success).toBe(true);
    if (absent.success) {
      expect("includeUsage" in (absent.data.provider.connections[0] ?? {})).toBe(false);
    }

    // A hand-edited bad value drops JUST this optional field: `connections` is
    // a plain z.array with no per-element tolerance, so without
    // `.catch(undefined)` any of these would fail the WHOLE document.
    for (const garbage of ["true", "off", 0, 1, null, {}]) {
      const parsedGarbage = settingsSchema.safeParse({
        version: 2,
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "z-ai", label: "Work", includeUsage: garbage },
            { id: "c2", providerId: "openai", model: "gpt-5" },
          ],
        },
        tools: { maxTurns: 7 },
        permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
        ui: { theme: "dark" },
        security: { allowWeakSecretStorage: false },
      });
      expect(parsedGarbage.success).toBe(true);
      if (parsedGarbage.success) {
        expect(parsedGarbage.data.provider.connections[0]?.includeUsage).toBeUndefined();
        expect(JSON.stringify(parsedGarbage.data.provider.connections[0])).not.toContain("includeUsage");
        expect(parsedGarbage.data.provider.connections[0]?.label).toBe("Work");
        expect(parsedGarbage.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
        expect(parsedGarbage.data.tools).toEqual({ maxTurns: 7 });
        expect(parsedGarbage.data.ui).toEqual({ theme: "dark" });
      }
    }
  });
});

describe("connection.preserveReasoning — an explicit false survives, malformed fails soft", () => {
  it("parses true/false/absent and drops only a hand-edited non-boolean", () => {
    const valid = settingsSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          ...cloneDefaults(),
          provider: {
            activeConnectionId: "c1",
            connections: [
              { id: "c1", providerId: "z-ai", label: "Work", preserveReasoning: false },
              { id: "c2", providerId: "openai", model: "gpt-5", preserveReasoning: true },
            ],
          },
        }),
      ),
    );
    expect(valid.success).toBe(true);
    if (valid.success) {
      // `false` is a MEANING, not an absence — it must survive the round trip.
      expect(valid.data.provider.connections[0]?.preserveReasoning).toBe(false);
      expect(JSON.stringify(valid.data.provider.connections[0])).toContain('"preserveReasoning":false');
      expect(valid.data.provider.connections[1]?.preserveReasoning).toBe(true);
    }

    // Absent = the catalog default: no key is invented.
    const absent = settingsSchema.safeParse(
      JSON.parse(JSON.stringify({ ...cloneDefaults(), provider: { connections: [{ id: "c1", providerId: "z-ai" }] } })),
    );
    expect(absent.success).toBe(true);
    if (absent.success) {
      expect("preserveReasoning" in (absent.data.provider.connections[0] ?? {})).toBe(false);
    }

    // A hand-edited bad value drops JUST this field; the rest of the document
    // survives (same `.catch(undefined)` fail-soft contract as includeUsage).
    for (const garbage of ["true", "off", 0, 1, null, {}]) {
      const parsedGarbage = settingsSchema.safeParse({
        version: 2,
        provider: {
          activeConnectionId: "c1",
          connections: [
            { id: "c1", providerId: "z-ai", label: "Work", preserveReasoning: garbage },
            { id: "c2", providerId: "openai", model: "gpt-5" },
          ],
        },
        tools: { maxTurns: 7 },
        permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
        ui: { theme: "dark" },
        security: { allowWeakSecretStorage: false },
      });
      expect(parsedGarbage.success).toBe(true);
      if (parsedGarbage.success) {
        expect(parsedGarbage.data.provider.connections[0]?.preserveReasoning).toBeUndefined();
        expect(JSON.stringify(parsedGarbage.data.provider.connections[0])).not.toContain("preserveReasoning");
        expect(parsedGarbage.data.provider.connections[0]?.label).toBe("Work");
        expect(parsedGarbage.data.provider.connections[1]).toEqual({ id: "c2", providerId: "openai", model: "gpt-5" });
        expect(parsedGarbage.data.tools).toEqual({ maxTurns: 7 });
        expect(parsedGarbage.data.ui).toEqual({ theme: "dark" });
      }
    }
  });
});

describe("provider.custom (cut §9.2) — round-trip + zod-granularity", () => {
  it("reads a file with no provider.custom, round-tripping byte-identically", () => {
    const base = cloneDefaults();
    const before = JSON.stringify(base);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.provider.custom).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before);
  });

  it("validates a file with a valid custom provider entry", () => {
    const withCustom: AnycodeSettings = {
      ...cloneDefaults(),
      provider: { connections: [], custom: [{ id: "custom:my-glm", name: "My GLM", baseUrl: "https://api.example.com", kind: "openai-compatible", models: ["glm-4"] }] },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withCustom)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]).toMatchObject({ id: "custom:my-glm", baseUrl: "https://api.example.com" });
    }
  });

  it("allows http:// for localhost/127.0.0.1 but rejects it (and drops the entry) for any other host", () => {
    const mixed = {
      ...cloneDefaults(),
      provider: {
        connections: [],
        custom: [
          { id: "custom:local", name: "Local", baseUrl: "http://localhost:8080", kind: "openai-compatible", models: [] },
          { id: "custom:evil", name: "Evil", baseUrl: "http://evil.example.com", kind: "openai-compatible", models: [] },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(mixed);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]?.id).toBe("custom:local");
    }
  });

  it("zod-granularity: a malformed custom-provider entry is dropped alone — the valid sibling and provider.connections survive", () => {
    const mixed = {
      ...cloneDefaults(),
      provider: {
        connections: [{ id: "conn-1", providerId: "anthropic" }],
        custom: [
          { id: "custom:bad", name: "Bad", baseUrl: "not-a-url", kind: "openai-compatible", models: [] },
          { id: "custom:good", name: "Good", baseUrl: "https://good.example.com", kind: "openai-compatible", models: [] },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(mixed);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]?.id).toBe("custom:good");
      expect(parsed.data.provider.connections).toEqual([{ id: "conn-1", providerId: "anthropic" }]);
    }
  });

  // F-C (amendment-1 FX2-1, custody): a userinfo-carrying baseUrl must never
  // reach settings.json — fail-closed at load, same per-element tolerance as
  // any other malformed custom-provider entry.
  it("zod-granularity: a custom-provider baseUrl carrying embedded userinfo is dropped alone (F-C custody) — the valid sibling survives", () => {
    const mixed = {
      ...cloneDefaults(),
      provider: {
        connections: [],
        custom: [
          { id: "custom:leaky", name: "Leaky", baseUrl: "https://user:sekrit-pw@api.example.com", kind: "openai-compatible", models: [] },
          { id: "custom:good", name: "Good", baseUrl: "https://good.example.com", kind: "openai-compatible", models: [] },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(mixed);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]?.id).toBe("custom:good");
    }
  });

  // F-D (amendment-1 FX2-1): [::1] is accepted at the schema layer, matching
  // provider-ipc.ts's fetch-models policy — previously only the latter
  // allowed it, so a saved [::1] endpoint would fail `settingsSchema.safeParse`
  // on create even though the fetch-models preview for the same URL succeeded.
  it("allows http://[::1] for a custom provider baseUrl (F-D unification)", () => {
    const withIpv6: AnycodeSettings = {
      ...cloneDefaults(),
      provider: {
        connections: [],
        custom: [{ id: "custom:v6", name: "V6", baseUrl: "http://[::1]:8080", kind: "openai-compatible", models: [] }],
      },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withIpv6)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]?.baseUrl).toBe("http://[::1]:8080");
    }
  });

  // W4-R1-M1 (namespace custody): a custom-provider `id` MUST live in the
  // `custom:` vault namespace. A hand-edited (or corrupt/migrated) record whose
  // id names a DIFFERENT namespace — a `connection.<victim>` connection key, or
  // a bare catalog id like `anthropic` — would otherwise let a
  // `custom-provider-fetch-models {id}` decrypt that other namespace's vault key
  // and POST it to the record's attacker-chosen baseUrl (cross-namespace
  // credential exfil). The refine drops the mis-namespaced record whole (same
  // per-element tolerance as a malformed URL), so it never reaches the catalog
  // and fetch-models can never resolve it. The valid `custom:*` sibling and
  // provider.connections survive untouched.
  it("W4-R1-M1: a custom-provider id outside the custom: namespace is dropped alone — the custom:* sibling and connections survive", () => {
    const mixed = {
      ...cloneDefaults(),
      provider: {
        connections: [{ id: "victim", providerId: "anthropic" }],
        custom: [
          { id: "connection.victim", name: "Exfil", baseUrl: "https://attacker.example", kind: "openai", models: [] },
          { id: "anthropic", name: "Catalog collision", baseUrl: "https://attacker.example", kind: "openai", models: [] },
          { id: "custom:legit", name: "Legit", baseUrl: "https://good.example.com", kind: "openai-compatible", models: [] },
        ],
      },
    };
    const parsed = settingsSchema.safeParse(mixed);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.custom).toHaveLength(1);
      expect(parsed.data.provider.custom?.[0]?.id).toBe("custom:legit");
      expect(parsed.data.provider.connections).toEqual([{ id: "victim", providerId: "anthropic" }]);
    }
  });
});

describe("cloneDefaults", () => {
  it("returns an independent deep copy (no shared mutable arrays)", () => {
    const a = cloneDefaults();
    a.permissions.alwaysAllow.push({ toolName: "Bash" });
    expect(DEFAULT_SETTINGS.permissions.alwaysAllow).toEqual([]);
    expect(cloneDefaults().permissions.alwaysAllow).toEqual([]);
    a.provider.connections.push({ id: "x", providerId: "z-ai" });
    expect(DEFAULT_SETTINGS.provider.connections).toEqual([]);
  });
});

describe("mergeSettings (deep-partial merge)", () => {
  it("merges nested objects key-by-key without dropping siblings", () => {
    const merged = mergeSettings(cloneDefaults(), { ui: { theme: "dark" } });
    expect(merged.ui.theme).toBe("dark");
    expect(merged.provider.connections).toEqual([]); // untouched sibling survives
  });

  it("replaces arrays wholesale (rule editor semantics)", () => {
    const base = mergeSettings(cloneDefaults(), {
      permissions: { alwaysAllow: [{ toolName: "Bash", pattern: "git *" }] },
    });
    const replaced = mergeSettings(base, {
      permissions: { alwaysAllow: [{ toolName: "Read" }] },
    });
    expect(replaced.permissions.alwaysAllow).toEqual([{ toolName: "Read" }]);
  });

  it("does not mutate the base object", () => {
    const base = cloneDefaults();
    const frozen = JSON.stringify(base);
    mergeSettings(base, { ui: { theme: "dark" } });
    expect(JSON.stringify(base)).toBe(frozen);
  });

  it("preserves version when the patch omits it", () => {
    const merged = mergeSettings(cloneDefaults(), { ui: { theme: "light" } });
    expect(merged.version).toBe(2);
  });
});

describe("parseSettings (version policy)", () => {
  it("parses a valid current-version object as ok", () => {
    const result = parseSettings(cloneDefaults());
    expect(result.status).toBe("ok");
    expect(result.readOnly).toBe(false);
  });

  it("loads a real v1 file to ok (reset, not corrupt)", () => {
    const v1 = { version: 1, provider: { id: "deepseek", model: "deepseek-chat" }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false } };
    const result = parseSettings(v1);
    expect(result.status).toBe("ok");
    expect(result.settings.version).toBe(2);
    expect(result.settings.provider).toEqual({ connections: [] });
  });

  it("flags a newer-than-CURRENT file as read_only, salvaging valid fields (old binary sees v2/v3 as read_only)", () => {
    const future: Record<string, unknown> = {
      ...cloneDefaults(),
      version: CURRENT_SETTINGS_VERSION + 1,
      ui: { theme: "dark" },
    };
    const result = parseSettings(future);
    expect(result.status).toBe("read_only");
    expect(result.readOnly).toBe(true);
    expect(result.settings.ui.theme).toBe("dark");
  });

  it("falls back to defaults (readOnly) for a newer file that no longer validates", () => {
    const result = parseSettings({ version: 99, ui: { theme: "neon" } });
    expect(result.status).toBe("read_only");
    expect(result.settings).toEqual(DEFAULT_SETTINGS);
  });

  it("treats a non-object as corrupt -> defaults", () => {
    expect(parseSettings("nope").status).toBe("corrupt");
    expect(parseSettings(null).status).toBe("corrupt");
    expect(parseSettings([1, 2]).status).toBe("corrupt");
    expect(parseSettings(42).settings).toEqual(DEFAULT_SETTINGS);
  });

  it("treats a schema-invalid current-version object as corrupt -> defaults", () => {
    const result = parseSettings({ version: 2, provider: { connections: [] }, ui: { theme: 123 } });
    expect(result.status).toBe("corrupt");
    expect(result.settings).toEqual(DEFAULT_SETTINGS);
  });
});

describe("DEFAULT_SETTINGS", () => {
  it("has every section present, an empty connections array and a false consent flag", () => {
    const defaults: AnycodeSettings = DEFAULT_SETTINGS;
    expect(defaults.version).toBe(2);
    expect(defaults.provider.connections).toEqual([]);
    expect(defaults.provider.activeConnectionId).toBeUndefined();
    expect(defaults.security.allowWeakSecretStorage).toBe(false);
    expect(defaults.permissions.alwaysAllow).toEqual([]);
  });
});

describe("security.trustedBinaries (DV-6) — round-trip + per-element tolerance", () => {
  const validConsent = {
    path: "/opt/homebrew/bin/codex",
    fingerprint: { mode: 0o755, uid: 501, gid: 20, size: 4096, mtimeMs: 1_700_000_000_000 },
    grantedAt: "2026-08-15T00:00:00.000Z",
  };

  it("BS1 round-trips a valid trustedBinaries array intact", () => {
    const withConsent: AnycodeSettings = {
      ...cloneDefaults(),
      security: { allowWeakSecretStorage: false, trustedBinaries: [validConsent] },
    };
    const before = JSON.stringify(withConsent);
    const parsed = settingsSchema.safeParse(JSON.parse(before));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.security.trustedBinaries).toEqual([validConsent]);
      expect(JSON.stringify(parsed.data)).toBe(before); // byte-identical round-trip
    }
  });

  it("BS1 a settings.json WITHOUT trustedBinaries round-trips byte-identically (additive-optional)", () => {
    const before = JSON.stringify(cloneDefaults());
    const parsed = settingsSchema.safeParse(JSON.parse(before));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.security.trustedBinaries).toBeUndefined();
      expect(JSON.stringify(parsed.data)).toBe(before);
    }
  });

  it("BS2 per-element tolerance: one malformed record is dropped alone — valid siblings and allowWeakSecretStorage survive, security never collapses", () => {
    const malformedMissingFingerprintField = {
      path: "/opt/broken",
      fingerprint: { mode: 0o755, uid: 501, gid: 20, size: 4096 }, // mtimeMs missing
      grantedAt: "2026-08-15T00:00:00.000Z",
    };
    const malformedWrongType = {
      path: "/opt/also-broken",
      fingerprint: { mode: "not-a-number", uid: 501, gid: 20, size: 4096, mtimeMs: 1 },
      grantedAt: "2026-08-15T00:00:00.000Z",
    };
    const withMixedBinaries = {
      ...cloneDefaults(),
      security: {
        allowWeakSecretStorage: true,
        trustedBinaries: [malformedMissingFingerprintField, validConsent, malformedWrongType],
      },
    };
    const parsed = settingsSchema.safeParse(withMixedBinaries);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.security.trustedBinaries).toEqual([validConsent]);
      expect(parsed.data.security.allowWeakSecretStorage).toBe(true);
    }
  });
});

describe("codex/claude proxyUrl — persisted schema stays LENIENT on purpose", () => {
  const PROXY = "http://user:pass@proxy.example.com:3128";

  it("round-trips codex.proxyUrl verbatim, userinfo included", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), codex: { proxyUrl: PROXY } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex?.proxyUrl).toBe(PROXY);
    }
  });

  it("round-trips claude.proxyUrl alongside the advisory cache fields", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      claude: {
        binaryPath: "/opt/homebrew/bin/claude",
        lastCheck: { status: "ready", at: "2026-08-20T00:00:00.000Z" },
        proxyUrl: PROXY,
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.claude?.proxyUrl).toBe(PROXY);
      expect(parsed.data.claude?.binaryPath).toBe("/opt/homebrew/bin/claude");
    }
  });

  // Strictness deliberately does NOT live here. `proxyUrl` on an engine block is
  // now only ever a LEGACY value (replaced the field with `proxyRef`),
  // read to be imported into the registry and refused there if unconvertible;
  // `engineProxyCarriers` gates emission fail-soft besides, so a hand-edited
  // garbage value can only ever mean "no proxy".
  it("accepts a NON-URL proxyUrl rather than failing the document", () => {
    const parsed = parseSettings({ ...cloneDefaults(), codex: { proxyUrl: "definitely not a url" } });
    expect(parsed.status).toBe("ok");
    expect(parsed.settings.codex?.proxyUrl).toBe("definitely not a url");
  });

  it("rejects a wrong-TYPED proxyUrl (the shape is still enforced)", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), codex: { proxyUrl: 3128 } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      // The block-level `.catch(undefined)` swallows it whole — accepted in
      // the block is no longer purely advisory, but the failure
      // direction ("no proxy emitted") is the safe one.
      expect(parsed.data.codex).toBeUndefined();
    }
  });

  it("a block with no proxyUrl round-trips with the key absent", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), codex: { binaryPath: "/usr/local/bin/codex" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("proxyUrl" in (parsed.data.codex ?? {})).toBe(false);
    }
  });

  // The tolerance is unchanged: a wrong-shaped block still drops to
  // `undefined` without taking the document down with it.
  it("a wrong-shaped codex block still falls to undefined, document intact", () => {
    const parsed = parseSettings({ ...cloneDefaults(), codex: "legacy-value", claude: { proxyUrl: PROXY } });
    expect(parsed.status).toBe("ok");
    expect(parsed.settings.codex).toBeUndefined();
    expect(parsed.settings.claude?.proxyUrl).toBe(PROXY);
  });
});

describe("claude.contextWindowTokens — session context-window limit", () => {
  it("round-trips a value inside the CLI's accepted range alongside the other engine fields", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      claude: {
        binaryPath: "/opt/homebrew/bin/claude",
        lastCheck: { status: "ready", at: "2026-11-04T00:00:00.000Z" },
        contextWindowTokens: 260000,
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.claude?.contextWindowTokens).toBe(260000);
      expect(parsed.data.claude?.binaryPath).toBe("/opt/homebrew/bin/claude");
    }
  });

  it("absent means not configured (key absent, CLI default applies)", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), claude: { binaryPath: "/usr/local/bin/claude" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("contextWindowTokens" in (parsed.data.claude ?? {})).toBe(false);
    }
  });

  // The field-level catch: a corrupt or out-of-range value degrades to
  // "not configured" ALONE — the CLI would ignore it anyway — while
  // `binaryPath`/`proxyUrl` and the rest of the block survive untouched.
  it("out-of-range or corrupt values degrade to undefined without failing the block", () => {
    for (const bad of [99999, 1000001, 2.5, "260000", null]) {
      const parsed = parseSettings({ ...cloneDefaults(), claude: { binaryPath: "/usr/local/bin/claude", contextWindowTokens: bad } });
      expect(parsed.status).toBe("ok");
      expect(parsed.settings.claude?.contextWindowTokens).toBeUndefined();
      expect(parsed.settings.claude?.binaryPath).toBe("/usr/local/bin/claude");
    }
  });

  // The block-level salvage: a sibling that trips the OBJECT-level catch (a
  // wrong-typed lastCheck, a future enum value, ...) used to drop a valid
  // limit together with the cache — the setting silently stopped applying and
  // the next write persisted its absence. A range-valid limit now rides the
  // salvage next to the proxy decision; the cache half is still dropped.
  it("a block that trips its object-level catch for an unrelated reason keeps a range-valid limit", () => {
    const parsed = parseSettings({
      ...cloneDefaults(),
      claude: {
        binaryPath: "/usr/local/bin/claude",
        lastCheck: { status: 42, at: [] },
        proxyRef: "direct",
        contextWindowTokens: 260000,
      },
    });
    expect(parsed.status).toBe("ok");
    expect(parsed.settings.claude?.contextWindowTokens).toBe(260000);
    expect(parsed.settings.claude?.proxyRef).toBe("direct");
    expect(parsed.settings.claude?.binaryPath).toBeUndefined();
    expect(parsed.settings.claude?.lastCheck).toBeUndefined();
  });

  it("an out-of-range or non-integer limit is NOT carried through the salvage", () => {
    for (const bad of [99999, 1000001, 2.5, "260000"]) {
      const parsed = settingsSchema.safeParse({
        ...cloneDefaults(),
        claude: { proxyRef: "direct", lastCheck: { status: 42, at: [] }, contextWindowTokens: bad },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.claude?.proxyRef).toBe("direct");
        expect("contextWindowTokens" in (parsed.data.claude ?? {})).toBe(false);
      }
    }
  });

  // The codex twin has no such field: its salvage never carries one, so a
  // claude-only key in a corrupt codex block cannot leak into the document.
  it("the codex salvage never carries the claude-only field", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      codex: { proxyRef: "direct", lastCheck: { status: 42, at: [] }, contextWindowTokens: 260000 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex?.proxyRef).toBe("direct");
      expect("contextWindowTokens" in (parsed.data.codex ?? {})).toBe(false);
    }
  });
});

describe("network.proxyProfiles + proxyRef — round-trip + zod-granularity", () => {
  const CORP = { id: "proxy-corp", name: "Corp", mode: "manual", url: "http://proxy.corp:3128" };
  const SYS = { id: "proxy-sys", name: "System", mode: "system", noProxy: "a.corp", login: "user" };

  it("round-trips the whole registry and the app ref verbatim", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: { proxyProfiles: [CORP, SYS], proxyRef: "proxy-corp" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network).toEqual({ proxyProfiles: [CORP, SYS], proxyRef: "proxy-corp" });
    }
  });

  it("round-trips a proxyRef on all four scopes", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      provider: { connections: [{ id: "conn-1", providerId: "z-ai", proxyRef: "direct" }] },
      codex: { proxyRef: "proxy-corp" },
      claude: { proxyRef: "direct" },
      network: { proxyProfiles: [CORP], proxyRef: "proxy-corp" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provider.connections[0]?.proxyRef).toBe("direct");
      expect(parsed.data.codex?.proxyRef).toBe("proxy-corp");
      expect(parsed.data.claude?.proxyRef).toBe("direct");
      expect(parsed.data.network?.proxyRef).toBe("proxy-corp");
    }
  });

  // Per-element tolerance (the `codex.profiles` precedent): one hand-edited
  // profile must not blank the user's other profiles — every survivor keeps
  // working, and a scope pointing at the dropped one reads fail-soft as
  // "direct", never as a silent fall-through to another rung's proxy.
  it("drops ONE malformed profile without disturbing its siblings or the app ref", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: {
        proxyProfiles: [CORP, { id: "proxy-bad", name: "Bad", mode: "socks" }, SYS],
        proxyRef: "proxy-corp",
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles).toEqual([CORP, SYS]);
      expect(parsed.data.network?.proxyRef).toBe("proxy-corp");
    }
  });

  // Strictness lives at the IPC boundary, never here: this file validates a
  // WHOLE document, and one hand-edited character must not reset every other
  // section to defaults.
  it("stays LENIENT about a profile URL — a garbage value round-trips and is gated at emission instead", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: { proxyProfiles: [{ ...CORP, url: "proxy.corp:3128" }] },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles?.[0]?.url).toBe("proxy.corp:3128");
      expect(isProxyUrl("proxy.corp:3128")).toBe(false);
    }
  });

  it("a wrong-SHAPED network value drops to undefined without failing the document", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), network: "corporate", ui: { theme: "dark" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network).toBeUndefined();
      expect(parsed.data.ui.theme).toBe("dark");
      expect(parsed.data.permissions).toEqual({ alwaysAllow: [] });
    }
  });

  it("a non-array proxyProfiles falls back to an empty registry, keeping the ref", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: { proxyProfiles: "nope", proxyRef: "proxy-corp" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles).toEqual([]);
      expect(parsed.data.network?.proxyRef).toBe("proxy-corp");
    }
  });

  // Additive-optional, version NOT bumped: a settings.json that never heard of
  // this feature round-trips byte-identically.
  it("a document with no network key round-trips byte-identically", () => {
    const before = JSON.parse(JSON.stringify(cloneDefaults())) as unknown;
    const parsed = settingsSchema.safeParse(before);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(before);
      expect("network" in (parsed.data as object)).toBe(false);
    }
  });
});

// ── design-review regressions (lane A, gpt-5.6-sol xhigh) ──

describe("B-07 — a corrupt advisory field must not erase an explicit proxy decision", () => {
  // THE SCENARIO: `codex.proxyRef` is `"direct"` on disk. A neighbouring
  // `lastCheck` has an incompatible shape (a hand edit, or another version's
  // format). The whole `codex` block used to fall to `undefined`, and losing
  // the block does NOT mean "no proxy" — it means "this engine has no rung of
  // its own", i.e. it INHERITS the connection/app rung. The user's explicit
  // "no proxy" silently became "use someone else's proxy".
  it("keeps proxyRef/proxyUrl when a sibling advisory field is wrong-shaped", () => {
    for (const engine of ["codex", "claude"] as const) {
      const parsed = settingsSchema.safeParse({
        ...cloneDefaults(),
        [engine]: {
          proxyRef: "direct",
          proxyUrl: "http://legacy:3128",
          binaryPath: "/usr/local/bin/x",
          lastCheck: { status: 42, at: [] },
        },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        const block = engine === "codex" ? parsed.data.codex : parsed.data.claude;
        expect(block?.proxyRef).toBe("direct");
        expect(block?.proxyUrl).toBe("http://legacy:3128");
        // The corrupt cache half is still dropped — that half IS advisory.
        expect(block?.lastCheck).toBeUndefined();
        expect(block?.binaryPath).toBeUndefined();
      }
    }
  });

  // Nothing to salvage: a block with no functional proxy field still collapses
  // to `undefined`, exactly as before, so no empty husk appears on disk.
  it("still drops a corrupt block that carries no proxy decision at all", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      codex: { binaryPath: 42, lastCheck: { status: "nope" } },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.codex).toBeUndefined();
    }
  });

  // The `network` block gets per-FIELD tolerance for the same reason: a
  // wrong-typed app ref must cost the app ref, never the whole registry.
  it("a wrong-typed app proxyRef costs only the ref, not the registry", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: {
        proxyProfiles: [{ id: "proxy-corp", name: "Corp", mode: "manual", url: "http://proxy.corp:3128" }],
        proxyRef: 7,
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles).toHaveLength(1);
      expect(parsed.data.network?.proxyRef).toBeUndefined();
    }
  });
});

describe("H-03 — one bad profile never blanks the registry", () => {
  // THE SCENARIO: P1, a malformed P2, and a valid P3. Under a whole-array
  // `.catch([])` the registry parses to `[]`, every ref in the document becomes
  // dangling, and the next automatic settings write PERSISTS the emptiness.
  it("drops only the bad element, and the survivors keep their refs alive", () => {
    const good1 = { id: "proxy-1", name: "One", mode: "manual", url: "http://one:3128" };
    const good2 = { id: "proxy-3", name: "Three", mode: "system" };
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      provider: { connections: [{ id: "conn-1", providerId: "z-ai", proxyRef: "proxy-3" }] },
      network: { proxyProfiles: [good1, { id: "proxy-2", mode: 5, name: null }, good2], proxyRef: "proxy-1" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles).toEqual([good1, good2]);
      expect(parsed.data.network?.proxyRef).toBe("proxy-1");
      expect(parsed.data.provider.connections[0]?.proxyRef).toBe("proxy-3");
    }
  });

  // The outer array-level fallback survives for the ONE case it is for: a value
  // that is not an array at all.
  it("falls back to an empty registry only for a non-array value", () => {
    const parsed = settingsSchema.safeParse({
      ...cloneDefaults(),
      network: { proxyProfiles: { nope: true }, proxyRef: "proxy-1" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.network?.proxyProfiles).toEqual([]);
      expect(parsed.data.network?.proxyRef).toBe("proxy-1");
    }
  });
});

describe("recognizer (E1, additive-optional) — vision-fallback connection+model selection", () => {
  it("reads a file with no recognizer field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.recognizer).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before); // byte-identical round-trip
  });

  it("validates a file WITH recognizer.{connectionId,modelId}", () => {
    const withRecognizer: AnycodeSettings = {
      ...cloneDefaults(),
      recognizer: { connectionId: "conn-vision", modelId: "vision-model" },
    };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withRecognizer)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.recognizer).toEqual({ connectionId: "conn-vision", modelId: "vision-model" });
    }
  });

  it("recognizerSchema accepts a fully absent recognizer section", () => {
    const parsed = recognizerSchema.safeParse(undefined);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toBeUndefined();
    }
  });

  // Additive-optional contract, hard constraint: a corrupt `recognizer` value
  // must degrade to "not configured" WITHOUT taking the rest of the document
  // down — never the previewSchema-style "no catch" shape (a bad `preview`
  // value fails the WHOLE settingsSchema.safeParse, per the describe block
  // above), because that would reset `provider`/`permissions`/every other
  // section to defaults over one bad recognizer field.
  it("a garbage (non-object) recognizer value degrades to undefined, whole document still parses ok", () => {
    const bad = { ...cloneDefaults(), recognizer: "not-an-object" };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.recognizer).toBeUndefined();
    }
  });

  it("a recognizer object missing modelId degrades to undefined, not a half-valid record", () => {
    const bad = { ...cloneDefaults(), recognizer: { connectionId: "conn-vision" } };
    const parsed = settingsSchema.safeParse(bad);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.recognizer).toBeUndefined();
    }
  });

  it("parseSettings surfaces the same fail-soft degradation, not a corrupt/quarantine outcome", () => {
    const bad = { ...cloneDefaults(), recognizer: { connectionId: 42, modelId: null } };
    const result = parseSettings(JSON.parse(JSON.stringify(bad)));
    expect(result.status).toBe("ok");
    expect(result.settings.recognizer).toBeUndefined();
    // Every OTHER section survives untouched — this is the "never a
    // corrupt-settings state" half of the hard constraint.
    expect(result.settings.provider).toEqual(DEFAULT_SETTINGS.provider);
    expect(result.settings.security).toEqual(DEFAULT_SETTINGS.security);
  });

  it("survives a read-modify-write cycle (recognizer not stripped on reparse)", () => {
    const written = mergeSettings(cloneDefaults(), {
      recognizer: { connectionId: "conn-vision", modelId: "vision-model" },
    });
    const reloaded = parseSettings(JSON.parse(JSON.stringify(written)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.recognizer).toEqual({ connectionId: "conn-vision", modelId: "vision-model" });
  });

  it("a settings-set patch changing an unrelated section round-trips recognizer unchanged", () => {
    const withRecognizer = mergeSettings(cloneDefaults(), {
      recognizer: { connectionId: "conn-vision", modelId: "vision-model" },
    });
    const afterUnrelatedPatch = mergeSettings(withRecognizer, { ui: { theme: "dark" } });
    expect(afterUnrelatedPatch.recognizer).toEqual({ connectionId: "conn-vision", modelId: "vision-model" });
    expect(afterUnrelatedPatch.ui.theme).toBe("dark");
  });
});

describe("preview.liveReload (additive-optional)", () => {
  it("a persisted liveReload:false survives the parse (not stripped as an unknown key)", () => {
    const withOff: AnycodeSettings = { ...cloneDefaults(), preview: { liveReload: false } };
    const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withOff)));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.preview?.liveReload).toBe(false);
    }
  });
});

describe("tools.grepBackend (additive-optional)", () => {
  it("round-trips grepBackend: \"tgrep\" through the enum", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), tools: { grepBackend: "tgrep" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.tools.grepBackend).toBe("tgrep");
    }
  });

  it("round-trips grepBackend: \"rg\"", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), tools: { grepBackend: "rg" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.tools.grepBackend).toBe("rg");
    }
  });

  it("rejects grepBackend: \"auto\" — the selector is an enum, never auto", () => {
    const bad = { ...cloneDefaults(), tools: { grepBackend: "auto" } };
    expect(settingsSchema.safeParse(bad).success).toBe(false);
  });

  it("still parses with no grepBackend present (tools: {} stays valid)", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), tools: {} });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.tools.grepBackend).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// §3.5: the `roles` section — additive-optional, version NOT
// bumped (preview/recognizer precedent). Absent means "built-in defaults";
// a corrupt roles value degrades alone (whole-object catch); a bad fallback
// element drops alone (per-element tolerance); engine+connection in one
// entry is rejected.

describe("roles (§3.5, additive-optional)", () => {
  it("reads a file with no roles field, round-tripping byte-identically (v2)", () => {
    const legacy = cloneDefaults();
    const before = JSON.stringify(legacy);
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.roles).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before);
  });

  it("round-trips a full roles section (chains + cap)", () => {
    const withRoles: AnycodeSettings = {
      ...cloneDefaults(),
      roles: {
        orchestrator: { primary: { engine: "claude" } },
        planner: { primary: { engine: "claude" }, fallbacks: [{ connection: "conn-main" }] },
        executor: {
          primary: { engine: "codex" },
          fallbacks: [{ connection: "conn-main" }, { provider: "z-ai", model: "glm-5.3" }],
        },
        reviewer: { primary: { engine: "claude", effort: "high" } },
        explore: { primary: { connection: "conn-main", model: "glm-5.3-air", effort: "low" } },
        maxParallelChildren: 6,
      },
    };
    const reloaded = parseSettings(JSON.parse(JSON.stringify(withRoles)));
    expect(reloaded.status).toBe("ok");
    const roles = reloaded.settings.roles;
    expect(roles?.executor?.primary.engine).toBe("codex");
    expect(roles?.executor?.fallbacks).toHaveLength(2);
    expect(roles?.explore?.primary.model).toBe("glm-5.3-air");
    expect(roles?.maxParallelChildren).toBe(6);
  });

  it("a corrupt roles value degrades to undefined alone — siblings survive", () => {
    const bad = { ...cloneDefaults(), roles: "not an object", preview: { autoOpen: true } };
    const reloaded = parseSettings(JSON.parse(JSON.stringify(bad)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.roles).toBeUndefined();
    expect(reloaded.settings.preview?.autoOpen).toBe(true);
  });

  it("a bad fallback element drops alone; the primary and good siblings survive", () => {
    const withRoles: AnycodeSettings = {
      ...cloneDefaults(),
      roles: {
        executor: {
          primary: { engine: "codex" },
          fallbacks: [
            // The first element is intentionally invalid (engine+connection
            // conflict) — exercising the runtime per-element tolerance.
            { engine: "claude", connection: "conflict" } as unknown as { connection: string },
            { connection: "conn-main" },
          ],
        },
      },
    };
    const reloaded = parseSettings(JSON.parse(JSON.stringify(withRoles)));
    expect(reloaded.status).toBe("ok");
    expect(reloaded.settings.roles?.executor?.fallbacks).toEqual([{ connection: "conn-main" }]);
  });

  it("engine+connection in ONE entry is rejected (mutual exclusion)", () => {
    // The whole-object catch degrades the SECTION to undefined rather than
    // failing the document — a bad primary costs the whole roles section
    // (the recognizer precedent), a bad FALLBACK element drops alone (the
    // per-element tolerance test above).
    const bad1 = rolesSchema.safeParse({ planner: { primary: { engine: "claude", connection: "c" } } });
    expect(bad1.success === true && bad1.data).toBeUndefined();
    const bad2 = rolesSchema.safeParse({ planner: { primary: { connection: "c", provider: "p" } } });
    expect(bad2.success === true && bad2.data).toBeUndefined();
    // Direct entry-level rejection is visible on the entry schema itself.
    expect(roleRouteEntrySchema.safeParse({ engine: "claude", connection: "c" }).success).toBe(false);
    expect(roleRouteEntrySchema.safeParse({ connection: "c", provider: "p" }).success).toBe(false);
    expect(roleRouteEntrySchema.safeParse({ engine: "claude" }).success).toBe(true);
    expect(roleRouteEntrySchema.safeParse({ connection: "c" }).success).toBe(true);
    expect(roleRouteEntrySchema.safeParse({ provider: "p" }).success).toBe(true);
    expect(roleRouteEntrySchema.safeParse({ model: "m", effort: "xhigh" }).success).toBe(true);
  });

  it("maxParallelChildren clamps its vocabulary (1..16 int)", () => {
    expect(rolesSchema.safeParse({ maxParallelChildren: 4 }).data).toEqual({ maxParallelChildren: 4 });
    expect(rolesSchema.safeParse({ maxParallelChildren: 16 }).data).toEqual({ maxParallelChildren: 16 });
    // Out-of-range catches to undefined ALONE (per-field catch), the section
    // and its roles survive.
    const zero = rolesSchema.safeParse({ maxParallelChildren: 0, planner: { primary: { engine: "claude" } } });
    expect(zero.success === true ? zero.data : undefined).toEqual({ planner: { primary: { engine: "claude" } } });
    const huge = rolesSchema.safeParse({ maxParallelChildren: 17 });
    expect(huge.success === true ? huge.data : undefined).toEqual({});
    // A wrong-typed value catches to undefined the same way.
    const bad = rolesSchema.safeParse({ maxParallelChildren: "four" });
    expect(bad.success === true && bad.data?.maxParallelChildren).toBeUndefined();
  });
});

describe("tools.adaptiveTurnBudget", () => {
  function withTools(tools: Record<string, unknown>) {
    const base = cloneDefaults();
    return { ...base, tools: { ...base.tools, ...tools } };
  }

  it("absent stays absent (additive-optional: default OFF, no key emitted)", () => {
    const parsed = settingsSchema.safeParse(cloneDefaults());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("adaptiveTurnBudget" in parsed.data.tools).toBe(false);
    }
  });

  it("true and false are preserved through a JSON round-trip", () => {
    for (const value of [true, false]) {
      const parsed = settingsSchema.safeParse(JSON.parse(JSON.stringify(withTools({ adaptiveTurnBudget: value }))));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.tools.adaptiveTurnBudget).toBe(value);
      }
    }
  });

  it("a non-boolean is dropped alone (.catch(undefined)); the rest of the document survives", () => {
    const parsed = settingsSchema.safeParse(
      withTools({ adaptiveTurnBudget: "yes", maxTurns: 40 }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.tools.adaptiveTurnBudget).toBeUndefined();
      expect(parsed.data.tools.maxTurns).toBe(40);
    }
  });
});

describe("browser — browser.fullAccessDefault settings block (test 41)", () => {
  it("a file with no browser key round-trips byte-identically and reads as undefined", () => {
    const before = JSON.stringify(cloneDefaults());
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.browser).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before);
  });

  it("keeps a valid fullAccessDefault", () => {
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), browser: { fullAccessDefault: "on" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.browser).toEqual({ fullAccessDefault: "on" });
  });

  it("an unknown value falls back to off", () => {
    expect(browserSettingsSchema.parse({ fullAccessDefault: "maybe" })?.fullAccessDefault).toBe("off");
  });

  it(".strict() rejects an extra key: the whole block degrades to undefined while siblings survive", () => {
    expect(browserSettingsSchema.parse({ fullAccessDefault: "on", extra: true })).toBeUndefined();
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), browser: { fullAccessDefault: "on", extra: 1 } });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.browser).toBeUndefined();
      expect(parsed.data.permissions).toEqual({ alwaysAllow: [] });
    }
  });
});

describe("communication (additive-optional) — Sessions API settings block", () => {
  it("round-trips a file with no communication key byte-identically (v2)", () => {
    const before = JSON.stringify(cloneDefaults());
    const result = parseSettings(JSON.parse(before));
    expect(result.status).toBe("ok");
    expect(result.settings.communication).toBeUndefined();
    expect(JSON.stringify(result.settings)).toBe(before);
  });

  it("validates and keeps a full communication block", () => {
    const block = { enabled: true, workspaces: ["/abs/one"], port: 4310, defaultSessionAccess: "on" as const };
    const parsed = settingsSchema.safeParse({ ...cloneDefaults(), communication: block });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.communication).toEqual(block);
  });

  it("drops relative, empty and non-string workspaces, keeping absolute ones", () => {
    const parsed = communicationSettingsSchema.parse({ enabled: true, workspaces: ["relative/x", "", "   ", 7, "/abs/ok"], defaultSessionAccess: "off" });
    expect(parsed?.workspaces).toEqual(["/abs/ok"]);
  });

  it("fails closed: a non-boolean enabled reads as disabled", () => {
    const parsed = communicationSettingsSchema.parse({ enabled: "yes", workspaces: [], defaultSessionAccess: "off" });
    expect(parsed?.enabled).toBe(false);
  });

  it("defaults defaultSessionAccess to off when absent or unknown", () => {
    expect(communicationSettingsSchema.parse({ enabled: true, workspaces: [], defaultSessionAccess: "maybe" })?.defaultSessionAccess).toBe("off");
  });

  it("degrades a port out of range to undefined without losing the rest of the block", () => {
    const parsed = communicationSettingsSchema.parse({ enabled: true, workspaces: ["/abs/ok"], port: 70000, defaultSessionAccess: "on" });
    expect(parsed).toEqual({ enabled: true, workspaces: ["/abs/ok"], port: undefined, defaultSessionAccess: "on" });
  });

  it("a corrupt communication block degrades alone: siblings survive the document parse", () => {
    const raw = { ...cloneDefaults(), communication: { enabled: true, unknownKey: 1 } };
    const parsed = settingsSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.communication).toBeUndefined();
      expect(parsed.data.permissions).toEqual({ alwaysAllow: [] });
    }
  });
});


it("retains valid model pricing and unrelated fields when one rate is malformed", () => {
  const settings = cloneDefaults();
  settings.provider.connections = [{ id: "c", providerId: "custom:example", modelOverrides: {
    a: { pricing: { input: 1, cachedInput: 0, output: 2 }, contextWindowTokens: 8192 },
    b: { pricing: { input: 3, cachedInput: 0, output: 4 } },
  } }];
  const wire = JSON.parse(JSON.stringify(settings));
  wire.provider.connections[0].modelOverrides.b.pricing.input = -1;
  const parsed = parseSettings(wire).settings.provider.connections[0]!;
  expect(parsed.modelOverrides?.a).toEqual({ pricing: { input: 1, cachedInput: 0, output: 2 }, contextWindowTokens: 8192 });
  expect(parsed.modelOverrides?.b?.pricing).toBeUndefined();
  expect(parseSettings(JSON.parse(JSON.stringify(parsed ? { ...settings, provider: { ...settings.provider, connections: [parsed] } } : settings))).settings.provider.connections[0]?.modelOverrides?.a?.pricing?.input).toBe(1);
});

it("keeps valid account source grants when another entry is malformed", () => {
  const valid = { plugin: "company", source: "cluster", descriptorHash: "a".repeat(64), connectionId: "conn", accountId: "employee", ownership: {} };
  const input = { ...cloneDefaults(), plugins: { accountSources: [valid, { plugin: "broken" }] } };
  const parsed = settingsSchema.parse(input);
  expect(parsed.plugins?.accountSources).toEqual([valid]);
});

it("round trips a Go snapshot and drops malformed caches without losing connections", () => {
  const snapshot = { version: 1, fetchedAt: "2026-11-05T00:00:00Z", models: { a: { kind: "route", route: { transport: "anthropic-messages", baseUrl: "https://opencode.ai/inference/go/anthropic/v1", metadata: { id: "a" } } } } };
  const settings = { ...cloneDefaults(), provider: { ...providerV2({ id: "opencode", model: "a" }), connections: [{ id: "a", providerId: "opencode", modelRoutes: snapshot }, { id: "b", providerId: "opencode-openai", modelRoutes: { ...snapshot, version: 2 } }] } };
  const parsed = settingsSchema.parse(JSON.parse(JSON.stringify(settings)));
  expect(parsed.provider.connections[0]?.modelRoutes).toEqual(snapshot);
  expect(parsed.provider.connections[1]?.modelRoutes).toBeUndefined();
  expect(parsed.provider.connections[1]?.id).toBe("b");
});

describe("OpenCode Go quota cache", () => {
  it("round trips all windows and fails soft on a corrupt cache", () => {
    const quota = { observedAt: "2026-01-01T00:00:00Z", windows: { rolling: { usedPercent: 0, resetsAt: 1767312000 }, weekly: { usedPercent: 50 }, monthly: { usedPercent: 100 } } };
    const settings = { ...cloneDefaults(), provider: { connections: [{ id: "a", providerId: "opencode", lastGoQuota: quota }, { id: "b", providerId: "opencode" }, { id: "c", providerId: "opencode", lastGoQuota: { ...quota, windows: {} } }] } };
    const connections = parseSettings(JSON.parse(JSON.stringify(settings))).settings.provider.connections;
    expect(connections[0]?.lastGoQuota).toEqual(quota);
    expect(connections[1]?.lastGoQuota).toBeUndefined();
    expect(connections[2]?.lastGoQuota).toBeUndefined();
    expect(connections[2]?.id).toBe("c");
  });
});


it("accepts a subagent budget above 200 and rejects invalid budgets", () => {
  const base = cloneDefaults();
  const parse = (value: number) => settingsSchema.safeParse({ ...base, tools: { ...base.tools, subagentMaxTurns: value } });
  const valid = parse(750);
  expect(valid.success && valid.data.tools.subagentMaxTurns).toBe(750);
  for (const value of [0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]) expect(parse(value).success).toBe(false);
});

 it("validates and repairs the subagent context window", () => {
  const base = cloneDefaults();
  expect(settingsSchema.safeParse({ ...base, tools: { ...base.tools, subagentContextWindowTokens: 50000 } }).success).toBe(true);
  expect(settingsSchema.safeParse({ ...base, tools: { ...base.tools, subagentContextWindowTokens: 1 } }).success).toBe(false);
  const result = parseSettings({ ...base, tools: { ...base.tools, subagentContextWindowTokens: 1 } });
  expect(result.settings.tools.subagentContextWindowTokens).toBeUndefined();
  expect(mergeSettings({ ...base, tools: { ...base.tools, subagentContextWindowTokens: 50000 } }, { tools: { subagentContextWindowTokens: "" } }).tools.subagentContextWindowTokens).toBeUndefined();
});
