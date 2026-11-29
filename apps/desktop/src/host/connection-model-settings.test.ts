import { describe, expect, it, vi } from "vitest";
import { openCodeGoCatalogEntry, resolveEffortLevels, resolveMaxOutputTokens, resolveReasoningEffort, type ReasoningEffort } from "@anycode/core";
import { connectionOffersModel, createConnectionModelSettings, goCatalogLookup, nearestSupportedEffort } from "./connection-model-settings.js";
import { findCatalogEntry } from "@anycode/core/catalog";
import { createHarness } from "./test-harness.js";

const connection = {
  modelOverrides: {
    a: { contextWindowTokens: 128_000, reasoningEffort: "max" as const, reasoningSupported: true as const },
    b: { contextWindowTokens: 64_000, reasoningEffort: "low" as const, reasoningSupported: true as const },
  },
};
const make = () => createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined });

it("reads one Go route snapshot per session status calculation", () => {
  const catalog = findCatalogEntry("opencode")!;
  const readConnection = vi.fn(() => undefined);
  const settings = createConnectionModelSettings({
    catalogEntry: catalog, catalogEntryFor: goCatalogLookup(catalog, true, readConnection),
    liveCapabilitiesFor: () => undefined,
  });
  const h = createHarness({
    steps: [], model: "gpt-6-luna", reasoningSupported: true, selectedEffort: "high",
    effortResolution: {
      levels: settings.availableEffortLevels,
      effective: settings.effective,
      withRouteSnapshot: settings.withRouteSnapshot,
    },
  });
  try {
    readConnection.mockClear();
    expect(h.session.communicationStatus()).toMatchObject({ effort: "high", supportedEfforts: expect.arrayContaining(["low", "high"]) });
    expect(readConnection).toHaveBeenCalledTimes(1);
    h.session.communicationStatus();
    expect(readConnection).toHaveBeenCalledTimes(2);
  } finally { h.close(); }
});

it.each(["configured", "fetched"] as const)("retains the saved budget-only xhigh encoding with %s tiers", (source) => {
  const effortLevels: ReasoningEffort[] = ["xhigh", "max"];
  const settings = createConnectionModelSettings({
    transport: "anthropic-messages",
    connection: source === "configured" ? { modelOverrides: { custom: { effortLevels } } } : undefined,
    liveCapabilitiesFor: () => source === "fetched" ? { reasoning: true, effortLevels } : undefined,
  });
  expect(settings.availableEffortLevels("custom")).toEqual(["high", "max"]);
  expect(settings.normalize("custom", "xhigh")).toBe("high");
  expect(settings.effective("custom", "high")).toBe("high");
});

it("excludes declared custom Anthropic minimal from the request vocabulary", () => {
  const settings = createConnectionModelSettings({
    transport: "anthropic-messages", envEffortLevels: ["minimal"], liveCapabilitiesFor: () => undefined,
  });
  expect(settings.availableEffortLevels("custom")).toEqual([]);
  expect(settings.effective("custom", "minimal")).toBeUndefined();
});

it("clamps a connection-wide output cap on Go model switches and snapshot refresh", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parseOpenCodeGoSnapshot } = await import("../../../../packages/core/src/provider/model-route.js");
  const fixture = JSON.parse(await readFile(new URL("../../../../packages/core/src/provider/__fixtures__/opencode-go-models.json", import.meta.url), "utf8"));
  const luna = fixture.data.find((row: { id: string }) => row.id === "gpt-6-luna");
  luna.limit.output = 64_000;
  const parsed = parseOpenCodeGoSnapshot(fixture, "2026-11-05T00:00:00Z");
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("invalid fixture");
  const catalog = findCatalogEntry("opencode")!;
  let snapshot: typeof parsed.snapshot | undefined;
  const settings = createConnectionModelSettings({ catalogEntry: catalog, catalogEntryFor: id => openCodeGoCatalogEntry(catalog, id, snapshot), liveCapabilitiesFor: () => undefined });
  const cap = 500_000;
  expect(resolveMaxOutputTokens("grok-4.7", settings.entryFor("grok-4.7"), cap)).toBeGreaterThan(128_000);
  expect(resolveMaxOutputTokens("gpt-6-luna", settings.entryFor("gpt-6-luna"), cap)).toBe(128_000);
  snapshot = parsed.snapshot;
  expect(resolveMaxOutputTokens("gpt-6-luna", settings.entryFor("gpt-6-luna"), cap)).toBe(64_000);
});

describe("connection model settings (GitHub #26)", () => {
  it("resolves independent windows and an unknown sibling without inheriting the parent's window", () => {
    const settings = make();
    expect(settings.contextFor("a")).toEqual({ tokens: 128_000, source: "override" });
    expect(settings.contextFor("b")).toEqual({ tokens: 64_000, source: "override" });
    expect(settings.contextFor("unknown")).toEqual({ tokens: 128_000, source: "assumed" });
  });

  it("preserves shell-global and model-bound context overrides ahead of the saved map", () => {
    const global = createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined, envContextWindow: 32_000 });
    expect(global.contextFor("b").tokens).toBe(32_000);
    const bound = createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined, envContextWindow: 32_000, envContextWindowModel: "a" });
    expect(bound.contextFor("a").tokens).toBe(32_000);
    expect(bound.contextFor("b").tokens).toBe(64_000);
  });

  it("keeps selected effort through a model that suppresses reasoning, and restores each model's own selection", () => {
    const settings = make();
    expect(settings.switchEffort("a", "b", "max")).toBe("low");
    expect(settings.switchEffort("b", "unknown", "low")).toBe("off");
    expect(settings.switchEffort("unknown", "a", "off")).toBe("max");
    settings.remember("a", "high");
    expect(settings.switchEffort("a", "b", "high")).toBe("low");
    expect(settings.switchEffort("b", "a", "low")).toBe("high");
  });

  it("an explicit queued choice wins over the destination's saved selection", () => {
    const settings = make();
    settings.remember("a", "max");
    expect(settings.switchEffort("a", "b", "high", true)).toBe("high");
    expect(settings.switchEffort("b", "a", "high")).toBe("max");
  });

  it("keeps shell-global off across models while a settings-bound effort applies to its own model", () => {
    const global = createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined, envReasoningEffort: "off" });
    expect(global.switchEffort("a", "b", "off")).toBe("off");
    const bound = createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined, envReasoningEffort: "max", envReasoningEffortModel: "a" });
    expect(bound.switchEffort("a", "b", "max")).toBe("low");
  });

  it("a manual reasoning declaration exposes levels on a custom model without metadata", () => {
    const settings = make();
    expect(resolveEffortLevels("a", undefined, settings.capabilitiesFor("a"))).toContain("max");
    expect(resolveReasoningEffort("a", undefined, "max", settings.capabilitiesFor("a"))).toBe("max");
    expect(resolveEffortLevels("unknown", undefined, settings.capabilitiesFor("unknown"))).toBeUndefined();
  });

  it("restores the selected tier through the real Session and CoreEngine, including an explicit edit after switching", async () => {
    const settings = make();
    let currentModel = "a";
    const h = createHarness({
      steps: [], selectedEffort: "max", reasoningSupported: true,
      availableEffortLevels: ["off", "low", "medium", "high", "xhigh", "max"],
      switchModel: (id, tier, explicit) => {
        const selectedReasoningEffort = settings.switchEffort(currentModel, id, tier ?? "off", explicit);
        currentModel = id;
        return {
          model: id, selectedReasoningEffort,
          reasoningEffort: resolveReasoningEffort(id, undefined, selectedReasoningEffort, settings.capabilitiesFor(id)) ?? "off",
          availableEffortLevels: resolveEffortLevels(id, undefined, settings.capabilitiesFor(id)),
        };
      },
    });
    try {
      h.send({ type: "ui_ready" });
      await h.waitFor((message) => message.type === "host_ready");
      const switchTo = async (model: string, effort: ReasoningEffort) => {
        const count = h.received.filter((m) => m.type === "model_changed").length;
        h.send({ type: "set_model", model });
        await h.waitUntil(() => h.received.filter((m) => m.type === "model_changed").length > count);
        expect(h.received.filter((m) => m.type === "model_changed").at(-1)).toMatchObject({ model, reasoningEffort: effort });
      };
      await switchTo("b", "low");
      await switchTo("unknown", "off");
      await switchTo("a", "max");
      h.send({ type: "set_reasoning_effort", effort: "high" });
      await h.waitFor((m) => m.type === "reasoning_effort_changed");
      await switchTo("b", "low");
      await switchTo("a", "high");
    } finally {
      h.close();
    }
  });
});


it("reloads saved windows and invalidates cached effort on a running session's model switches", () => {
  let persisted: NonNullable<Parameters<typeof createConnectionModelSettings>[0]["connection"]> = structuredClone(connection);
  const settings = createConnectionModelSettings({
    connection: persisted, readConnection: () => persisted, liveCapabilitiesFor: () => undefined,
    envContextWindow: 128000, envContextWindowModel: "a", envContextWindowFromSettings: true,
    envReasoningEffort: "max", envReasoningEffortModel: "a", envReasoningEffortFromSettings: true,
  });
  settings.remember("a", "max");
  expect(settings.switchEffort("a", "b", "max")).toBe("low");
  persisted = {
    modelOverrides: {
      a: { ...persisted.modelOverrides?.a, contextWindowTokens: 96000, reasoningEffort: "medium" },
      b: { ...persisted.modelOverrides?.b, contextWindowTokens: 80000, reasoningEffort: "high" },
    },
  };
  expect(settings.switchEffort("b", "a", "low")).toBe("medium");
  expect(settings.contextFor("a").tokens).toBe(96000);
  expect(settings.switchEffort("a", "b", "medium")).toBe("high");
  expect(settings.contextFor("b").tokens).toBe(80000);
});

it("applies a cleared override at the next safe refresh instead of restoring its boot environment value", () => {
  let persisted: Parameters<typeof createConnectionModelSettings>[0]["connection"] = structuredClone(connection);
  const settings = createConnectionModelSettings({
    connection: persisted, readConnection: () => persisted, liveCapabilitiesFor: () => undefined,
    envContextWindow: 128000, envContextWindowModel: "a", envContextWindowFromSettings: true,
    envReasoningEffort: "max", envReasoningEffortModel: "a", envReasoningEffortFromSettings: true,
  });
  settings.remember("a", "max");
  persisted = { modelOverrides: {} };
  expect(settings.refresh()).toBe(true);
  expect(settings.switchEffort("a", "a", "max")).toBe("off");
  expect(settings.contextFor("a")).toEqual({ tokens: 128_000, source: "assumed" });
});

it("keeps real shell overrides authoritative when connection settings are refreshed", () => {
  let persisted: Parameters<typeof createConnectionModelSettings>[0]["connection"] = structuredClone(connection);
  const settings = createConnectionModelSettings({
    connection: persisted, readConnection: () => persisted, liveCapabilitiesFor: () => undefined,
    envContextWindow: 32000, envReasoningEffort: "off",
  });
  persisted = { modelOverrides: { b: {contextWindowTokens: 96000, reasoningEffort: "high"} } };
  expect(settings.switchEffort("a", "b", "off")).toBe("off");
  expect(settings.contextFor("b").tokens).toBe(32000);
});



it("uses boot settings until a read succeeds, then honours a clear instead of a stale env backup", () => {
  let readable = false;
  const settings = createConnectionModelSettings({
    readConnection: () => readable ? {} : null,
    envContextWindow:128000, envContextWindowFromSettings:true,
    envReasoningEffort:"high", envReasoningEffortFromSettings:true,
    liveCapabilitiesFor:() => undefined,
  });
  settings.remember("a", "high");
  expect(settings.contextFor("a").tokens).toBe(128000);
  expect(settings.effortFor("a")).toBe("high");
  expect(settings.refresh()).toBe(false);
  readable = true;
  expect(settings.refresh()).toBe(true);
  expect(settings.contextFor("a").tokens).toBe(128_000);
  expect(settings.effortFor("a")).toBeUndefined();
  expect(settings.switchEffort("a", "a", "high")).toBe("off");
});


it("retains the last pricing snapshot on an unreadable read and refreshes on recovery", () => {
  let saved: any = { pricing: { mode: "subscription" }, modelOverrides: { a: { pricing: { input: 1, cachedInput: 0, output: 2 } } } };
  const settings = createConnectionModelSettings({ connection: saved, readConnection: () => saved, liveCapabilitiesFor: () => undefined });
  const before = settings.pricingSnapshot();
  saved = null;
  expect(settings.refresh()).toBe(false);
  expect(settings.pricingSnapshot()).toEqual(before);
  saved = { modelOverrides: { a: { pricing: { input: 3, cachedInput: 0, output: 4 } } } };
  expect(settings.refresh()).toBe(true);
  expect(settings.pricingSnapshot()).toEqual({ fallback: undefined, models: { a: { input: 3, cachedInput: 0, output: 4 } } });
});


it("requires a live Go route even when the saved model matches the fork default", () => {
  expect(connectionOffersModel("gemini-4-argon", "gemini-4-argon", undefined, findCatalogEntry("opencode"), "opencode")).toBe(false);
});

it("offers a declared off tier when the transport omits effort", () => {
  const settings = createConnectionModelSettings({
    envEffortLevels: ["off", "medium"], transport: "openai-chat-completions",
    liveCapabilitiesFor: () => undefined,
  });
  expect(settings.availableEffortLevels("custom-model")).toEqual(["off", "medium"]);
});

it("keeps an empty intersection with Go's live effort levels", () => {
  const catalog = findCatalogEntry("opencode")!;
  const settings = createConnectionModelSettings({
    catalogEntry: catalog, catalogEntryFor: id => openCodeGoCatalogEntry(catalog, id, undefined),
    envEffortLevels: ["medium"], transport: "openai-chat-completions", liveCapabilitiesFor: () => undefined,
  });
  expect(settings.availableEffortLevels("deepseek-v4.1-flash")).toEqual([]);
  expect(settings.effective("deepseek-v4.1-flash", "medium")).toBeUndefined();
});

it("offers distinct budget-only tiers or an explicitly declared wire enum", () => {
  const options = {
    connection: { modelOverrides: { custom: { effortLevels: ["high", "xhigh"] as ReasoningEffort[] } } },
    transport: "anthropic-messages" as const,
    liveCapabilitiesFor: () => undefined,
  };
  const budgetOnly = createConnectionModelSettings(options);
  expect(budgetOnly.availableEffortLevels("custom")).toEqual(["high"]);
  expect(budgetOnly.normalize("custom", "xhigh")).toBe("high");
  const explicitEnum = createConnectionModelSettings({ ...options, envEffortLevels: ["high", "xhigh"] });
  expect(explicitEnum.availableEffortLevels("custom")).toEqual(["high", "xhigh"]);
});

describe("nearest supported effort", () => {
  it.each([
    ["off", ["low", "max"], "low"],
    ["medium", ["high", "low"], "low"],
    ["max", ["low", "high"], "high"],
    ["high", ["max", "off"], "max"],
    ["low", [], "low"],
  ] as const)("maps %s against %s to %s", (tier, levels, expected) => {
    expect(nearestSupportedEffort(tier, [...levels])).toBe(expected);
  });
});


describe("catalog model switch effort", () => {
  const catalogEntry = findCatalogEntry("z-ai")!;
  const makeSettings = (connection: Parameters<typeof createConnectionModelSettings>[0]["connection"] = {}) =>
    createConnectionModelSettings({ connection, catalogEntry, liveCapabilitiesFor: () => undefined });

  it("restores the documented default and the source preference", () => {
    const settings = makeSettings({modelOverrides:{"glm-5.2":{reasoningEffort:"off"}}});
    expect(settings.switchEffort("glm-5.2", "glm-5.3", "off")).toBe("max");
    expect(settings.switchEffort("glm-5.3", "glm-5.2", "max")).toBe("off");
  });
  it.each([
    {reasoningEffort:"off" as const},
    {modelOverrides:{"glm-5.3":{reasoningEffort:"off" as const}}},
  ])("normalizes an unsupported saved candidate", (connection) => {
    const settings = makeSettings(connection);
    expect(settings.switchEffort("glm-5.2", "glm-5.3", "off")).toBe("low");
    expect(settings.takeAdjustment()).toEqual({from:"off", to:"low"});
    expect(settings.switchEffort("glm-5.3", "glm-5.3", "low")).toBe("low");
    expect(settings.takeAdjustment()).toBeUndefined();
  });
  it("normalizes an explicit switch while retaining the source", () => {
    const settings = makeSettings({modelOverrides:{"glm-5.2":{reasoningEffort:"off"}}});
    expect(settings.switchEffort("glm-5.2", "glm-5.3", "off", true)).toBe("low");
    expect(settings.switchEffort("glm-5.3", "glm-5.2", "low")).toBe("off");
    expect(settings.normalize("glm-5.3", "off")).toBe("low");
  });
  it("uses the previous level when a model has no recorded default", () => {
    const settings = makeSettings();
    expect(settings.switchEffort("glm-5.2", "glm-5.3-flash", "off")).toBe("low");
  });
});

it("declared levels override fetched levels when normalizing a model switch", () => {
  const settings = createConnectionModelSettings({
    connection: { modelOverrides: { b: { effortLevels: ["low", "high"] } } },
    liveCapabilitiesFor: () => ({ reasoning: true, effortLevels: ["off", "max"] }),
  });
  expect(settings.switchEffort("a", "b", "off", true)).toBe("low");
  expect(settings.takeAdjustment()).toEqual({ from: "off", to: "low" });
  expect(settings.normalize("b", "max")).toBe("high");
});

it("refreshes manual vocabularies without borrowing a sibling's levels", () => {
  let saved = { modelOverrides: { a: { effortLevels: ["low", "high"] as ReasoningEffort[] } } };
  const settings = createConnectionModelSettings({ readConnection: () => saved, liveCapabilitiesFor: () => undefined });
  settings.refresh();
  expect(settings.effortLevelsFor("a")).toEqual(["low", "high"]);
  expect(settings.effortLevelsFor("constructor")).toBeUndefined();
  saved = { modelOverrides: { a: { effortLevels: ["xhigh"] } } };
  settings.refresh();
  expect(settings.effortLevelsFor("a")).toEqual(["xhigh"]);
});

it("resolves gateway catalog defaults per model and honors explicit overrides and opt-out", () => {
  const id = "vendor/glm-5.3-fp8";
  const makeSettings = (modelOverrides = {}) => createConnectionModelSettings({ connection: { modelOverrides }, liveCapabilitiesFor: () => undefined });
  const defaults = makeSettings();
  expect(defaults.contextFor(id)).toEqual({ tokens: 300_000, source: "catalog" });
  expect(resolveEffortLevels(id, defaults.entryFor(id))).toEqual(["low", "high", "max"]);
  expect(resolveReasoningEffort(id, defaults.entryFor(id), undefined)).toBe("max");
  expect(defaults.entryFor(id)?.models.find(m => m.id === id)?.pricing).toBeUndefined();
  const manual = makeSettings({ [id]: { contextWindowTokens: 64_000, effortLevels: ["low"] } });
  expect(manual.contextFor(id).tokens).toBe(64_000);
  expect(resolveEffortLevels(id, manual.entryFor(id), undefined, manual.effortLevelsFor(id))).toEqual(["low"]);
  const disabled = makeSettings({ [id]: { catalogMatchDisabled: true } });
  expect(disabled.contextFor(id).source).toBe("assumed");
  expect(resolveEffortLevels(id, disabled.entryFor(id))).toBeUndefined();
  expect(defaults.entryFor("vendor/glm-5.3-flash-fp8")?.models[0]?.imageInput).toBe(true);
  expect(defaults.entryFor("vendor/glm-5.3-fp8")?.models[0]?.imageInput).not.toBe(true);
});

it("lets a gateway's explicit off setting override an always-on catalog hint", () => {
  const model = "minimax-m3.1-flash-local";
  const settings = createConnectionModelSettings({ connection: { modelOverrides: { [model]: { reasoningEffort: "off", effortLevels: ["off", "high"] } } }, liveCapabilitiesFor: () => undefined });
  expect(resolveEffortLevels(model, settings.entryFor(model), undefined, settings.effortLevelsFor(model))).toEqual(["off", "high"]);
  expect(resolveReasoningEffort(model, settings.entryFor(model), "off", undefined, settings.effortLevelsFor(model))).toBe("off");
});

it("honors manual reasoning support over a gateway dictionary denial", () => {
  const model = "vendor/MiniMax-M3-local";
  const settings = createConnectionModelSettings({ connection: { modelOverrides: { [model]: { reasoningSupported: true, reasoningEffort: "high" } } }, liveCapabilitiesFor: () => undefined });
  expect(resolveEffortLevels(model, settings.entryFor(model), settings.capabilitiesFor(model))).toContain("high");
  expect(resolveReasoningEffort(model, settings.entryFor(model), "high", settings.capabilitiesFor(model))).toBe("high");
});

it.each(["connection", "model"] as const)("honors %s off over a gateway always-on hint", (level) => {
  const model = "minimax-m3.1-flash-local";
  const connection = level === "connection" ? { reasoningEffort: "off" as const } : { modelOverrides: { [model]: { reasoningEffort: "off" as const } } };
  const settings = createConnectionModelSettings({ connection, liveCapabilitiesFor: () => undefined });
  expect(resolveReasoningEffort(model, settings.entryFor(model), settings.effortFor(model))).toBe("off");
  expect(settings.switchEffort("other", model, "high")).toBe("off");
});

it("prefers gateway endpoint capabilities to dictionary facts in the host", () => {
  const model = "vendor/glm-5-fp8";
  const settings = createConnectionModelSettings({ connection: {}, liveCapabilitiesFor: () => ({ reasoning: true, effortLevels: ["low", "high"] }) });
  expect(resolveEffortLevels(model, settings.entryFor(model), settings.capabilitiesFor(model))).toEqual(["low", "high"]);
  expect(resolveReasoningEffort(model, settings.entryFor(model), "high", settings.capabilitiesFor(model))).toBe("high");
});

it("uses the endpoint's always-on flag and default for a dictionary match", () => {
  const model = "vendor/glm-5.3-fp8";
  const live = { reasoning: true, thinkingAlwaysOn: true, defaultEffort: "high" as const, effortLevels: ["low", "high"] };
  const settings = createConnectionModelSettings({ connection: { modelCapabilities: { [model]: live } }, readConnection: () => ({ modelCapabilities: { [model]: live } }), liveCapabilitiesFor: () => undefined });
  const entry = settings.entryFor(model);
  expect(entry?.models.find(row => row.id === model)).toMatchObject({ thinkingAlwaysOn: true, defaultEffort: "high" });
  expect(resolveReasoningEffort(model, entry, undefined, settings.capabilitiesFor(model))).toBe("high");
  expect(settings.switchEffort("other", model, "off")).toBe("high");
});

it("keeps live effort levels when manual off extends the vocabulary", () => {
  const model = "vendor/glm-5-fp8";
  const settings = createConnectionModelSettings({ connection: { reasoningEffort: "off" }, liveCapabilitiesFor: () => ({ reasoning: true, effortLevels: ["low", "high"] }) });
  expect(resolveEffortLevels(model, settings.entryFor(model), settings.capabilitiesFor(model))).toEqual(["off", "low", "high"]);
});

it("suppresses catalog and live reasoning when manually disabled", () => {
  const model = "vendor/glm-5.3-fp8";
  const settings = createConnectionModelSettings({ connection: { modelOverrides: { [model]: { reasoningSupported: false, effortLevels: ["high"] } } }, liveCapabilitiesFor: () => ({ reasoning: true, effortLevels: ["high"] }) });
  expect(resolveEffortLevels(model, settings.entryFor(model), settings.capabilitiesFor(model), settings.effortLevelsFor(model))).toBeUndefined();
  expect(settings.switchEffort("other", model, "high")).toBe("off");
});

it("uses cached OpenRouter limits and rates while preserving manual overrides", () => {
  const model = "vendor/model";
  const settings = createConnectionModelSettings({
    catalogEntry: findCatalogEntry("openrouter"),
    connection: { modelCapabilities: { [model]: { contextWindow: 1048576, maxOutputTokens: 524288, pricing: { input: 0.075, cachedInput: 0.075, output: 0.3 } } }, modelOverrides: { [model]: { contextWindowTokens: 64000, pricing: { input: 1, cachedInput: 1, output: 2 } } } },
    liveCapabilitiesFor: () => undefined,
  });
  expect(settings.contextFor(model).tokens).toBe(64000);
  expect(settings.entryFor(model)?.models.find(row => row.id === model)).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 524288 });
  expect(settings.pricingSnapshot()?.models[model]).toEqual({ input: 1, cachedInput: 1, output: 2 });
});

it("uses refreshed OpenCode Go limits for models outside the catalog", () => {
  const model = "deepseek-v4.1-flash";
  let saved = { modelCapabilities: { [model]: { contextWindow: 1_000_000, maxOutputTokens: 384_000 } } };
  const settings = createConnectionModelSettings({ catalogEntry: findCatalogEntry("opencode-openai"), connection: saved, readConnection: () => saved, liveCapabilitiesFor: () => undefined });
  settings.switchEffort("other", model, "off");
  expect(settings.contextFor(model).tokens).toBe(1_000_000);
  expect(resolveMaxOutputTokens(model, settings.entryFor(model), undefined)).toBe(384_000);
  saved = { modelCapabilities: { [model]: { contextWindow: 900_000, maxOutputTokens: 300_000 } } };
  expect(settings.refresh()).toBe(true);
  expect(settings.contextFor(model).tokens).toBe(900_000);
  expect(resolveMaxOutputTokens(model, settings.entryFor(model), undefined)).toBe(300_000);
  const overridden = createConnectionModelSettings({ catalogEntry: findCatalogEntry("opencode-openai"), connection: { ...saved, modelOverrides: { [model]: { contextWindowTokens: 64_000 } } }, envContextWindow: 32_000, liveCapabilitiesFor: () => undefined });
  expect(overridden.contextFor(model).tokens).toBe(32_000);
});

it("uses an output-only live limit without claiming an unknown context window", () => {
  const model = "unknown-output-only";
  const settings = createConnectionModelSettings({ catalogEntry: findCatalogEntry("opencode-openai"), connection: { modelCapabilities: { [model]: { maxOutputTokens: 100_000 } } }, liveCapabilitiesFor: () => undefined });
  expect(settings.contextFor(model)).toEqual({ tokens: 128_000, source: "assumed" });
  expect(resolveMaxOutputTokens(model, settings.entryFor(model), undefined)).toBe(100_000);
});


it("keeps manual connection rates ahead of live catalog rates", () => {
  const manual = { mode: "rates" as const, input: 2, cachedInput: 1, output: 3 };
  const settings = createConnectionModelSettings({ connection: { pricing: manual, modelCapabilities: { a: { pricing: { input: 9, cachedInput: 9, output: 9 } } }, modelOverrides: { b: { pricing: { input: 4, cachedInput: 4, output: 4 } } } }, liveCapabilitiesFor: () => undefined });
  expect(settings.pricingSnapshot()).toEqual({ fallback: manual, models: { b: { input: 4, cachedInput: 4, output: 4 } } });
});

 it("resolves image input independently after a model switch and refresh", () => {
  let saved: { modelOverrides: Record<string, { imageInput: "on" | "off" }> } = { modelOverrides: { a: { imageInput: "on" }, b: { imageInput: "off" } } };
  const settings = createConnectionModelSettings({ connection: saved, readConnection: () => saved, liveCapabilitiesFor: () => undefined });
  expect(settings.imageInputFor("a")).toBe("on");
  expect(settings.imageInputFor("b")).toBe("off");
  saved = { modelOverrides: { a: { imageInput: "off" }, b: { imageInput: "on" } } };
  settings.refresh();
  expect(settings.imageInputFor("a")).toBe("off");
  expect(settings.imageInputFor("b")).toBe("on");
});

it("keeps the provider reasoning profile when live context facts insert a row for an unlisted model", () => {
  const catalogEntry = findCatalogEntry("z-ai")!;
  const model = "glm-5.5";
  const live = { contextWindow: 900_000, maxOutputTokens: 100_000 };
  const settings = createConnectionModelSettings({ catalogEntry, connection: { modelCapabilities: { [model]: live } }, liveCapabilitiesFor: () => undefined });
  const entry = settings.entryFor(model);
  expect(resolveEffortLevels(model, entry, settings.capabilitiesFor(model))).toEqual(["low", "high", "max"]);
  expect(resolveReasoningEffort(model, entry, undefined, settings.capabilitiesFor(model))).toBe("max");
  expect(entry?.models.find(row => row.id === model)).toMatchObject({ contextWindow: 900_000, maxOutputTokens: 100_000, reasoning: true });
  const plain = createConnectionModelSettings({ catalogEntry, connection: { modelCapabilities: { "glm-4.6v": live } }, liveCapabilitiesFor: () => undefined });
  expect(resolveEffortLevels("glm-4.6v", plain.entryFor("glm-4.6v"), plain.capabilitiesFor("glm-4.6v"))).toBeUndefined();
});
