import { describe, expect, it } from "vitest";
import { buildSessionOptionsCatalog, type SessionOptionsCatalogDeps } from "./communication-options-catalog.js";
import { connectionFixture, providerV2Multi } from "../shared/provider-v2-fixture.js";
import type { AnycodeSettings } from "../shared/settings.js";

function settingsWith(active: string, connections: ReturnType<typeof connectionFixture>[], extra: Partial<AnycodeSettings> = {}): AnycodeSettings {
  return { version: 2, provider: providerV2Multi(active, connections), tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false }, ...extra } as AnycodeSettings;
}

function deps(over: Partial<SessionOptionsCatalogDeps> = {}): SessionOptionsCatalogDeps {
  return {
    currentSettings: () => settingsWith("conn-a", [connectionFixture({ id: "z-ai", connectionId: "conn-a", model: "glm-5" })]),
    listCodexAccounts: () => [{ id: "system", label: "System" }],
    codexReport: () => undefined,
    claudeReady: () => false,
    claudeModels: () => [],
    ...over,
  };
}

const engine = (c: ReturnType<typeof buildSessionOptionsCatalog>, id: string) => c.engines.find((e) => e.id === id)!;

describe("session options catalog", () => {
  it("core: lists connections, marks the active one default, carries model efforts", () => {
    const a = { ...connectionFixture({ id: "z-ai", connectionId: "conn-a", model: "glm-5" }), label: "Alpha" };
    const b = { ...connectionFixture({ id: "xiaomi-mimo-api", connectionId: "conn-b", model: "mimo-v2.6-pro" }), label: "Beta" };
    const catalog = buildSessionOptionsCatalog(deps({ currentSettings: () => settingsWith("conn-b", [a, b]) }), "/ws");
    const core = engine(catalog, "core");
    expect(catalog.workspace).toBe("/ws");
    expect(core).toMatchObject({ available: true, connectionLabel: "Connection", defaultMode: "build" });
    expect(core.connections.map((c) => [c.id, c.label, c.default])).toEqual([["conn-a", "Alpha", false], ["conn-b", "Beta", true]]);
    const mimo = core.connections[1]!.models.find((m) => m.id === "mimo-v2.6-pro")!;
    expect(mimo.default).toBe(true);
    expect(Array.isArray(mimo.efforts)).toBe(true);
    expect(core.modes.map((m) => m.id)).toEqual(["plan", "build", "edit", "auto", "yolo"]);
    expect(catalog.defaultEngine).toBe("core");
  });

  it("core with no connections is unavailable and the default engine moves on", () => {
    const catalog = buildSessionOptionsCatalog(deps({
      currentSettings: () => settingsWith("", []),
      claudeReady: () => true,
    }), "/ws");
    expect(engine(catalog, "core").available).toBe(false);
    expect(catalog.defaultEngine).toBe("claude");
  });

  it("codex: system plus profiles; models only from a ready report, otherwise modelsKnown=false", () => {
    const catalog = buildSessionOptionsCatalog(deps({
      currentSettings: () => settingsWith("conn-a", [], { codex: { activeProfileId: "work", profiles: [] } } as never),
      listCodexAccounts: () => [{ id: "system", label: "System" }, { id: "work", label: "Work" }, { id: "old", label: "Old" }],
      codexReport: (id) => id === "work" ? { status: "ready", models: [{ id: "gpt-x", label: "GPT X", efforts: ["low", "high"] }] } : id === "old" ? { status: "signed_out" } : undefined,
    }), "/ws");
    const codex = engine(catalog, "codex");
    expect(codex).toMatchObject({ available: true, connectionLabel: "Account", defaultMode: "ask" });
    expect(codex.connections.map((c) => [c.id, c.default, c.modelsKnown])).toEqual([["system", false, false], ["work", true, true], ["old", false, false]]);
    expect(codex.connections[1]!.models).toEqual([{ id: "gpt-x", label: "GPT X", efforts: ["low", "high"], default: false }]);
    expect(codex.modes.map((m) => m.id)).toContain("ask");
  });

  it("codex without any ready account is unavailable", () => {
    expect(engine(buildSessionOptionsCatalog(deps(), "/ws"), "codex").available).toBe(false);
  });

  it("claude: unavailable without a ready doctor; with it, models from the cache and no connection selector", () => {
    const off = engine(buildSessionOptionsCatalog(deps({ claudeModels: () => [{ id: "sonnet" }] }), "/ws"), "claude");
    expect(off).toMatchObject({ available: false });
    expect(off.connections[0]!.models).toEqual([]);
    const on = engine(buildSessionOptionsCatalog(deps({ claudeReady: () => true, claudeModels: () => [{ id: "sonnet", label: "Sonnet", efforts: ["high"] }] }), "/ws"), "claude");
    expect(on).toMatchObject({ available: true, connectionLabel: null, defaultMode: "ask" });
    expect(on.connections).toEqual([{ id: "default", label: "Claude", default: true, modelsKnown: true, models: [{ id: "sonnet", label: "Sonnet", efforts: ["high"], default: false }] }]);
    expect(on.modes.map((m) => m.id)).toEqual(["read-only", "ask", "workspace"]);
  });

  it("never leaks connection secrets or endpoints", () => {
    const secret = Object.assign(connectionFixture({ id: "z-ai", connectionId: "conn-a", model: "glm-5" }), {
      apiKey: "fake-api-key", baseUrl: "https://fake-user:fake-password@example.com", proxyUrl: "https://p-user:p-pass@example.com",
      headers: { authorization: "fake-header" }, lastHealth: { status: "ready", at: "now", safeCode: "fake-health-secret" },
    });
    const catalog = buildSessionOptionsCatalog(deps({ currentSettings: () => settingsWith("conn-a", [secret]) }), "/ws");
    const text = JSON.stringify(catalog);
    for (const s of ["fake-api-key", "fake-user", "fake-password", "p-user", "p-pass", "fake-header", "fake-health-secret", "example.com"]) expect(text).not.toContain(s);
    expect(Object.keys(catalog.engines[0]!.connections[0]!).sort()).toEqual(["default", "id", "label", "models", "modelsKnown"]);
  });
});
