/**
 * Model-catalog tests on the synthetic `initialize` response in
 * `w0-16-setmodel.jsonl` (cut §1.4). The load-bearing discriminator is the
 * `value` / `resolvedModel` split: `fable` is what you SEND,
 * `claude-fable-5-1` is the simulated read-back, and a round-trip assert
 * against the requested id would fire a false mismatch on every switch.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLAUDE_DRAFT_MODELS } from "../../../renderer/src/claude-draft-models.js";
import { CLAUDE_ENGINE_CAPABILITIES } from "./claude-engine.js";
import { CLAUDE_EFFORT_LEVELS, ClaudeModelCatalog, isClaudeEffortLevel } from "./models.js";
import {
  CLAUDE_PERMISSION_PRESETS,
  DEFAULT_CLAUDE_PRESET,
  claudePresetChoices,
  findClaudePreset,
} from "./presets.js";
import { permissionModeToFlag } from "./protocol.js";

const FIXTURES_DIR = join(new URL(".", import.meta.url).pathname, "contract", "fixtures");

/** The id a caller SENDS to select Fable — deliberately read through a function so it is not a literal type at the comparison site. */
function fableRequestedId(): string {
  return "fable";
}

/** The synthetic `initialize` response's `models[]`. */
function fixtureModels(): unknown {
  const lines = readFileSync(join(FIXTURES_DIR, "w0-16-setmodel.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { raw: Record<string, unknown> });
  const init = lines.find(
    (line) =>
      line.raw.type === "control_response" &&
      Array.isArray((line.raw.response as { response?: { models?: unknown } }).response?.models),
  );
  if (init === undefined) throw new Error("w0-16 fixture is missing the initialize response");
  return (init.raw.response as { response: { models: unknown } }).response.models;
}

describe("ClaudeModelCatalog — built from synthetic initialize models[]", () => {
  const catalog = ClaudeModelCatalog.fromInitialize(fixtureModels());

  it("decodes the synthetic catalog", () => {
    expect(catalog.available).toBe(true);
    const ids = catalog.choices().map((choice) => choice.id);
    // The synthetic catalog set; this is not evidence of CLI availability.
    expect(ids).toEqual(["default", "opus", "fable", "sonnet", "haiku"]);
    expect(catalog.defaultValue()).toBe("default");
  });

  it("projects versioned display names and resolves ordinary Opus without extended context", () => {
    expect(catalog.choices().map(choice => choice.label)).toEqual([
      "Default (recommended)", "Opus 5.5", "Fable 5.1", "Sonnet 5.5", "Haiku 5.5",
    ]);
    expect(catalog.resolveId("claude-opus-5-5")).toBe("opus");
    expect(catalog.get(catalog.defaultValue()!)!.resolvedModel).toBe("claude-opus-5-5");
  });

  it("keeps `value` and `resolvedModel` distinct — wire alias and resolved id differ", () => {
    const fable = catalog.get("fable")!;
    expect(fable.value).toBe("fable");
    expect(fable.resolvedModel).toBe("claude-fable-5-1");
    expect(fable.value).not.toBe(fable.resolvedModel);
    expect(catalog.get("opus")!.resolvedModel).toBe("claude-opus-5-5");
  });

  it("read-back compares against resolvedModel, so a get_context_usage echo matches (NOT a round-trip assert)", () => {
    // Simulated get_context_usage read-back after selecting fable.
    expect(catalog.readBackMatches("fable", "claude-fable-5-1")).toBe(true);
    // A naive requested-vs-reported string comparison would have failed here:
    const requested: string = fableRequestedId();
    expect(requested).not.toBe("claude-fable-5-1");
    // The sent id also matches (both directions of the split resolve).
    expect(catalog.readBackMatches("fable", "fable")).toBe(true);
    // A genuinely different model still fails the check.
    expect(catalog.readBackMatches("fable", "claude-haiku-5-5")).toBe(false);
  });

  it("findByResolved maps a CLI-reported id back to its catalog entry", () => {
    expect(catalog.findByResolved("claude-opus-5-5")!.value).toBe("default");
    expect(catalog.findByResolved("claude-sonnet-5-5")!.value).toBe("sonnet");
    expect(catalog.findByResolved("no-such-model")).toBeUndefined();
  });

  it("host-side validation is fail-closed for an unknown id (an unverifiable id never reaches the wire)", () => {
    expect(catalog.has("sonnet")).toBe(true);
    expect(catalog.has("no-such-model-xyz")).toBe(false);
    expect(catalog.get("no-such-model-xyz")).toBeUndefined();
  });

  it("effort levels come from the entry's own supportedEffortLevels; haiku (no effort support) offers none", () => {
    expect(catalog.effortsFor("sonnet")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(catalog.supportsEffort("sonnet", "high")).toBe(true);
    expect(catalog.supportsEffort("sonnet", "ultra")).toBe(false);
    // The live haiku entry carries neither supportsEffort nor the levels array.
    expect(catalog.effortsFor("haiku")).toEqual([]);
    expect(catalog.choices().find((choice) => choice.id === "haiku")!.efforts).toBeUndefined();
  });

  it("an unreadable catalog is empty and validates nothing (fail-closed)", () => {
    const empty = ClaudeModelCatalog.fromInitialize(undefined);
    expect(empty.available).toBe(false);
    expect(empty.has("sonnet")).toBe(false);
    expect(empty.defaultValue()).toBeUndefined();
  });

  it("tolerates malformed entries without dropping the usable ones", () => {
    const mixed = ClaudeModelCatalog.fromInitialize([{ displayName: "no value" }, null, { value: "ok" }]);
    expect(mixed.choices().map((choice) => choice.id)).toEqual(["ok"]);
    // A missing resolvedModel degrades to an identity read-back, never a throw.
    expect(mixed.get("ok")!.resolvedModel).toBe("ok");
  });
});

describe("CLAUDE_EFFORT_LEVELS / isClaudeEffortLevel — the fixed pre-spawn vocabulary", () => {
  it("the claude engine declares reasoning-effort support, and the selector helper exposes exactly the 5 CLI levels", () => {
    expect(CLAUDE_ENGINE_CAPABILITIES.supportsReasoningEffort).toBe(true);
    expect(CLAUDE_EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("exposes exactly the CLI's own --help vocabulary, in order", () => {
    expect(CLAUDE_EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("accepts every listed level and rejects anything else", () => {
    for (const level of CLAUDE_EFFORT_LEVELS) expect(isClaudeEffortLevel(level)).toBe(true);
    expect(isClaudeEffortLevel("ultra")).toBe(false);
    expect(isClaudeEffortLevel("")).toBe(false);
    expect(isClaudeEffortLevel("High")).toBe(false); // case-sensitive — the CLI's own values are lowercase
  });
});

describe("ClaudeModelCatalog.resolveEffort — per-model memory normalization", () => {
  const catalog = ClaudeModelCatalog.fromInitialize(fixtureModels());

  it("keeps a preferred effort the model still supports", () => {
    expect(catalog.resolveEffort("sonnet", "high")).toBe("high");
  });

  it("drops a preferred effort the model does not support", () => {
    expect(catalog.resolveEffort("sonnet", "ultra")).toBeUndefined();
    // haiku carries no effort levels live at all (models.test.ts above).
    expect(catalog.resolveEffort("haiku", "high")).toBeUndefined();
  });

  it("no preference at all resolves to nothing — never guesses a default", () => {
    expect(catalog.resolveEffort("sonnet", undefined)).toBeUndefined();
  });

  it("an unknown model id resolves to nothing", () => {
    expect(catalog.resolveEffort("no-such-model-xyz", "high")).toBeUndefined();
  });
});

describe("Claude permission presets — frozen table (cut §1.4)", () => {
  it("maps the three exposed presets to their wire modes", () => {
    expect(CLAUDE_PERMISSION_PRESETS.map((preset) => [preset.id, preset.mode])).toEqual([
      ["read-only", "plan"],
      ["ask", "default"],
      ["workspace", "acceptEdits"],
    ]);
    expect(DEFAULT_CLAUDE_PRESET).toBe("ask");
    expect(findClaudePreset("ask")!.mode).toBe("default");
  });

  it("the default preset's WIRE value is `default` but its CLI FLAG value is `manual` (probe #8 asymmetry)", () => {
    const ask = findClaudePreset("ask")!;
    expect(ask.mode).toBe("default");
    expect(permissionModeToFlag(ask.mode)).toBe("manual");
    // Every other mode is spelled identically at both layers.
    expect(permissionModeToFlag(findClaudePreset("read-only")!.mode)).toBe("plan");
    expect(permissionModeToFlag(findClaudePreset("workspace")!.mode)).toBe("acceptEdits");
  });

  it("dontAsk / auto / bypassPermissions are NOT exposed (no approval visibility — probe #8)", () => {
    const modes = CLAUDE_PERMISSION_PRESETS.map((preset) => String(preset.mode));
    for (const hidden of ["dontAsk", "auto", "bypassPermissions"]) {
      expect(modes).not.toContain(hidden);
    }
  });

  it("an unknown preset id resolves to nothing (the caller falls back to the default)", () => {
    expect(findClaudePreset("workspace-write")).toBeUndefined();
  });

  it("the wire projection carries labels only, never the mode values", () => {
    const choices = claudePresetChoices();
    expect(choices.map((choice) => choice.id)).toEqual(["read-only", "ask", "workspace"]);
    for (const choice of choices) {
      expect(choice.label.length).toBeGreaterThan(0);
      expect(choice).not.toHaveProperty("mode");
    }
  });
});

describe("ClaudeModelCatalog.resolveId — a wire alias and a full CLI id both name the same model", () => {
  const catalog = ClaudeModelCatalog.fromInitialize(fixtureModels());

  it("accepts the catalog `value` (what the picker sends) unchanged", () => {
    expect(catalog.resolveId("haiku")).toBe("haiku");
    expect(catalog.resolveId("sonnet")).toBe("sonnet");
  });

  it("maps the CLI's FULL resolved id onto the value that may go on the wire", () => {
    // The reported defect: `create_session {model: "claude-haiku-…"}` was
    // matched only against `value`, so every full-id request looked unknown to
    // the engine and was silently replaced by the default.
    expect(catalog.resolveId("claude-haiku-5-5")).toBe("haiku");
    expect(catalog.resolveId("claude-sonnet-5-5")).toBe("sonnet");
    expect(catalog.resolveId("claude-fable-5-1")).toBe("fable");
  });

  it("prefers a concrete alias over `default` for an id both resolve to", () => {
    expect(catalog.resolveId("claude-opus-5-5")).toBe("opus");
  });

  it("resolves the exact reported shape: value `haiku`, resolvedModel `claude-haiku-5-5`", () => {
    const synthetic = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku" },
    ]);
    expect(synthetic.resolveId("claude-haiku-5-5")).toBe("haiku");
    expect(synthetic.resolveId("haiku")).toBe("haiku");
  });

  it("answers undefined for an id nothing offers — never a guess at a default", () => {
    expect(catalog.resolveId("claude-imaginary-9")).toBeUndefined();
    expect(catalog.resolveId("")).toBeUndefined();
  });

  it("an unreadable catalog resolves nothing (fail-closed)", () => {
    const empty = ClaudeModelCatalog.fromInitialize(undefined);
    expect(empty.resolveId("haiku")).toBeUndefined();
  });
});

describe("ClaudeModelCatalog.selectableForResolved — the ambiguous read-back (cut §1.5 hazard (б))", () => {
  const catalog = ClaudeModelCatalog.fromInitialize(fixtureModels());

  it("prefers a CONCRETE alias over `default` when both resolve to the same model", () => {
    // Synthetic ambiguity case: `default` and `opus` share `claude-opus-5-5`, and
    // `default` is listed first — so plain `findByResolved` answers `default`.
    expect(catalog.findByResolved("claude-opus-5-5")!.value).toBe("default");
    // Persisting `default` for a session actually pinned to opus would silently
    // re-point it the day the account's default model changes.
    expect(catalog.selectableForResolved("claude-opus-5-5")!.value).toBe("opus");
  });

  it("answers the unambiguous cases identically to findByResolved", () => {
    expect(catalog.selectableForResolved("claude-sonnet-5-5")!.value).toBe("sonnet");
    expect(catalog.selectableForResolved("claude-haiku-5-5")!.value).toBe("haiku");
    expect(catalog.selectableForResolved("no-such-model")).toBeUndefined();
  });

  it("an exact `value` hit wins outright (the CLI reporting a selectable id verbatim)", () => {
    expect(catalog.selectableForResolved("sonnet")!.value).toBe("sonnet");
  });
});

it("resolves every fallback id through the synthetic initialize catalog", () => {
  const catalog = ClaudeModelCatalog.fromInitialize(fixtureModels());
  expect(CLAUDE_DRAFT_MODELS.map(model => catalog.resolveId(model.id))).toEqual(["default", "fable", "opus", "sonnet", "haiku"]);
});

it("labels an extended-context entry apart from its ordinary sibling in the in-session picker", () => {
  const catalog = ClaudeModelCatalog.fromInitialize([
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
    { value: "opus[1m]", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
  ]);
  expect(catalog.choices().map((choice) => choice.label)).toEqual(["Opus", "Opus (1M)"]);
});

it("resumes a bracketed live id onto the extended alias, and reads it back against the shared plain id", () => {
  // Resume-safety: a bracketed id names the extended alias, never the ordinary one.
  const bracketed = ClaudeModelCatalog.fromInitialize([
    { value: "opus", resolvedModel: "claude-opus-4-8", displayName: "Opus" },
    { value: "opus[1m]", resolvedModel: "claude-opus-4-8[1m]", displayName: "Opus" },
  ]);
  expect(bracketed.resolveId("claude-opus-4-8[1m]")).toBe("opus[1m]");
  expect(bracketed.resolveId("claude-opus-4-8")).toBe("opus");
  // Read-back: the plain id the CLI reports for the shared resolved model matches the extended alias.
  const shared = ClaudeModelCatalog.fromInitialize([
    { value: "opus", resolvedModel: "claude-opus-4-8" },
    { value: "opus[1m]", resolvedModel: "claude-opus-4-8" },
  ]);
  expect(shared.readBackMatches("opus[1m]", "claude-opus-4-8")).toBe(true);
});

it("prefers ordinary Opus when the extended alias has the same resolved id", () => {
  const catalog = ClaudeModelCatalog.fromInitialize([
    { value: "default", resolvedModel: "claude-opus-5-5" },
    { value: "opus[1m]", resolvedModel: "claude-opus-5-5" },
    { value: "opus", resolvedModel: "claude-opus-5-5" },
  ]);
  expect(catalog.resolveId("claude-opus-5-5")).toBe("opus");
  expect(catalog.selectableForResolved("claude-opus-5-5")?.value).toBe("opus");
  expect(catalog.resolveId("opus[1m]")).toBe("opus[1m]");
});

describe("ClaudeModelCatalog.withConfirmedPlanAlias", () => {
  const LISTED = [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
  ];
  /** What a real `initialize` answered for a probe with `--model opusplan`. */
  const PROBED_OPUSPLAN = {
    value: "opusplan",
    resolvedModel: "claude-sonnet-5-5",
    displayName: "Opus Plan Mode",
    description: "Opus for planning, Sonnet for execution",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  };

  it("adds the probed entry exactly as the CLI described it, after the CLI's own entries", () => {
    const catalog = ClaudeModelCatalog.fromInitialize(LISTED).withConfirmedPlanAlias({ alias: "opusplan", entry: PROBED_OPUSPLAN });
    expect(catalog.choices().map(choice => choice.id)).toEqual(["default", "opus", "sonnet", "opusplan"]);
    expect(catalog.choices().map(choice => choice.label)).toEqual([
      "Default (recommended)", "Opus 5.5", "Sonnet 5.5", "Opus Plan Mode",
    ]);
    // The CLI's own first entry stays the recommended pick, and a persisted
    // alias now resolves instead of degrading to it.
    expect(catalog.defaultValue()).toBe("default");
    expect(catalog.resolveId("opusplan")).toBe("opusplan");
    expect(catalog.has("opusplan")).toBe(true);
    // Effort capability comes from the CLI, so a resumed tab keeps its effort.
    expect(catalog.effortsFor("opusplan")).toEqual(["low", "medium", "high"]);
    expect(catalog.resolveEffort("opusplan", "high")).toBe("high");
  });

  it("carries an extended-context alias with the resolved id the CLI reported for it", () => {
    // Measured on a live CLI with ANTHROPIC_DEFAULT_*_MODEL: the extended plan
    // alias resolves to extended SONNET, not to an extended Opus.
    const catalog = ClaudeModelCatalog.fromInitialize([
      { value: "opus", resolvedModel: "claude-opus-4-6", displayName: "Opus" },
      { value: "sonnet", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet" },
      { value: "default", resolvedModel: "claude-opus-4-6[1m]", displayName: "Default" },
    ]).withConfirmedPlanAlias({ alias: "opusplan[1m]", entry: {
      value: "opusplan[1m]",
      resolvedModel: "claude-sonnet-4-6[1m]",
      displayName: "Opus Plan Mode",
      supportsEffort: true,
      supportedEffortLevels: ["high"],
    } });
    expect(catalog.resolveId("opusplan[1m]")).toBe("opusplan[1m]");
    // The host's existing extended-context suffix rule labels it, as for every `[1m]` entry.
    expect(catalog.choices().find(choice => choice.id === "opusplan[1m]")!.label).toBe("Opus Plan Mode (1M)");
    expect(catalog.readBackMatches("opusplan[1m]", "claude-sonnet-4-6[1m]", "default")).toBe(true);
  });

  it("adds whatever the CLI described, whatever shape this account's catalog has", () => {
    // A catalog with no plain `opus` row at all (the w0-01 persistence shape):
    // nothing here decides whether the alias exists — the probe did.
    const noPlainOpus = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-4-8[1m]", displayName: "Default (recommended)" },
      { value: "opus[1m]", resolvedModel: "claude-opus-4-8[1m]", displayName: "Opus 4.8 (1M)" },
      { value: "claude-fable-5[1m]", resolvedModel: "claude-fable-5[1m]", displayName: "Fable 5 (1M)" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5" },
    ]).withConfirmedPlanAlias({ alias: "opusplan", entry: PROBED_OPUSPLAN });
    expect(noPlainOpus.has("opusplan")).toBe(true);
    expect(noPlainOpus.resolveId("opusplan")).toBe("opusplan");
  });

  it("adds nothing when the probe came back empty", () => {
    const catalog = ClaudeModelCatalog.fromInitialize(LISTED);
    expect(catalog.choices().map(choice => choice.id)).toEqual(["default", "opus", "sonnet"]);
    expect(catalog.resolveId("opusplan")).toBeUndefined();
    // An unreadable catalog stays unreadable: one probed alias must never turn
    // "we know nothing about this account's models" into a one-entry picker.
    const unreadable = ClaudeModelCatalog.fromInitialize(undefined).withConfirmedPlanAlias({ alias: "opusplan", entry: PROBED_OPUSPLAN });
    expect(unreadable.available).toBe(false);
    expect(unreadable.choices()).toEqual([]);
  });

  it("keeps the CLI's own entry when the probe describes an alias this spawn already listed", () => {
    const listed = ClaudeModelCatalog.fromInitialize([
      ...LISTED,
      { value: "opusplan", resolvedModel: "claude-sonnet-5-5", displayName: "Opus Plan Mode", supportsEffort: true, supportedEffortLevels: ["high"] },
    ]).withConfirmedPlanAlias({ alias: "opusplan", entry: { ...PROBED_OPUSPLAN, displayName: "stale probe copy", supportedEffortLevels: ["low"] } });
    expect(listed.choices().map(choice => choice.id)).toEqual(["default", "opus", "sonnet", "opusplan"]);
    expect(listed.effortsFor("opusplan")).toEqual(["high"]);
  });

  it("shows an accepted alias with no model or effort metadata", () => {
    const catalog = ClaudeModelCatalog.fromInitialize(LISTED).withConfirmedPlanAlias({ alias: "opusplan[1m]" });
    expect(catalog.choices().at(-1)).toEqual({ id: "opusplan[1m]", label: "Opus Plan Mode (1M)" });
    expect(catalog.get("opusplan[1m]")?.resolvedModel).toBeUndefined();
    expect(catalog.modelAfterReadBack("opusplan[1m]", "claude-sonnet-5-5", "default")).toBe("opusplan[1m]");
    expect(catalog.readBackMatches("opusplan[1m]", "claude-sonnet-5-5", "default")).toBe(false);
    expect(catalog.readBackMatches("opusplan[1m]", "unknown", "plan")).toBe(false);
  });
});

describe("ClaudeModelCatalog.readBackMatches — posture-aware for a plan alias, unchanged otherwise", () => {
  const catalog = ClaudeModelCatalog.fromInitialize([
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet" },
    { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable" },
  ]).withConfirmedPlanAlias({ alias: "opusplan", entry: {
    value: "opusplan", resolvedModel: "claude-sonnet-5-5", displayName: "Opus Plan Mode",
  } });

  it("accepts the alias's ordinary model outside Plan mode", () => {
    for (const mode of [undefined, "default", "acceptEdits"]) {
      expect(catalog.readBackMatches("opusplan", "claude-sonnet-5-5", mode)).toBe(true);
    }
  });

  it("accepts the plan model ONLY in Plan mode", () => {
    expect(catalog.readBackMatches("opusplan", "claude-opus-5-5", "plan")).toBe(true);
    expect(catalog.readBackMatches("opusplan", "claude-opus-5-5", "default")).toBe(false);
    expect(catalog.readBackMatches("opusplan", "claude-opus-5-5", "acceptEdits")).toBe(false);
    expect(catalog.readBackMatches("opusplan", "claude-opus-5-5")).toBe(false);
  });

  it("keeps a described plan alias when Plan mode uses its ordinary model", () => {
    expect(catalog.modelAfterReadBack("opusplan", "claude-sonnet-5-5", "plan")).toBe("opusplan");
    expect(catalog.readBackMatches("opusplan", "claude-sonnet-5-5", "plan")).toBe(false);
  });

  it("keeps the extended plan alias when only default names the extended Opus", () => {
    const extended = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-4-6[1m]" },
      { value: "opus", resolvedModel: "claude-opus-4-6" },
      { value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
    ]).withConfirmedPlanAlias({ alias: "opusplan[1m]", entry: {
      value: "opusplan[1m]", resolvedModel: "claude-sonnet-4-6[1m]",
    } }).withConfirmedPlanAlias({ alias: "opusplan" });
    expect(extended.modelAfterReadBack("opusplan[1m]", "claude-opus-4-6[1m]", "plan")).toBe("opusplan[1m]");
    expect(extended.modelAfterReadBack("opusplan", "claude-opus-4-6[1m]", "plan")).toBe("default");
    expect(extended.modelAfterReadBack("opusplan[1m]", "claude-opus-4-6[1m]", "default")).toBe("default");
    expect(extended.readBackMatches("opusplan[1m]", "claude-opus-4-6[1m]", "plan")).toBe(false);
  });

  it("adopts default when it names another Opus version than the profile's planning Opus", () => {
    const versions = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-4-8" },
      { value: "opus", resolvedModel: "claude-opus-4-6" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
      { value: "opusplan", resolvedModel: "claude-sonnet-5-5" },
    ]);
    expect(versions.modelAfterReadBack("opusplan", "claude-opus-4-8", "plan")).toBe("default");
    expect(versions.modelAfterReadBack("opusplan", "claude-opus-4-6", "plan")).toBe("opusplan");
    const extended = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-4-8[1m]" },
      { value: "opus", resolvedModel: "claude-opus-4-6" },
      { value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
    ]).withConfirmedPlanAlias({ alias: "opusplan[1m]", entry: { value: "opusplan[1m]", resolvedModel: "claude-sonnet-4-6[1m]" } });
    expect(extended.modelAfterReadBack("opusplan[1m]", "claude-opus-4-8[1m]", "plan")).toBe("default");
  });

  it("keeps a default-only planning Opus when the catalog has no opus row", () => {
    const noOpus = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-opus-4-8[1m]" },
      { value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
    ]).withConfirmedPlanAlias({ alias: "opusplan[1m]" });
    expect(noOpus.modelAfterReadBack("opusplan[1m]", "claude-opus-4-8[1m]", "plan")).toBe("opusplan[1m]");
  });

  it("adopts a different family even when it is only listed as default", () => {
    const fableDefault = ClaudeModelCatalog.fromInitialize([
      { value: "default", resolvedModel: "claude-fable-5-2[1m]" },
    ]).withConfirmedPlanAlias({ alias: "opusplan[1m]" });
    expect(fableDefault.modelAfterReadBack("opusplan[1m]", "claude-fable-5-2[1m]", "plan")).toBe("default");
    expect(fableDefault.readBackMatches("opusplan[1m]", "claude-fable-5-2[1m]", "plan")).toBe(false);
  });

  it("still reports a genuinely different model in Plan mode", () => {
    expect(catalog.readBackMatches("opusplan", "claude-fable-5-2", "plan")).toBe(false);
    expect(catalog.modelAfterReadBack("opusplan", "claude-fable-5-2", "plan")).toBe("fable");
    expect(catalog.readBackMatches("sonnet", "claude-opus-5-5", "plan")).toBe(false);
    expect(catalog.readBackMatches("opus", "claude-sonnet-5-5", "plan")).toBe(false);
  });

  it("leaves ordinary selections' read-back exactly as it was", () => {
    expect(catalog.readBackMatches("sonnet", "claude-sonnet-5-5")).toBe(true);
    expect(catalog.readBackMatches("sonnet", "claude-opus-5-5")).toBe(false);
    expect(catalog.readBackMatches("opus", "claude-opus-5-5", "plan")).toBe(true);
    expect(catalog.readBackMatches("no-such-model", "claude-opus-5-5", "plan")).toBe(false);
  });
});
