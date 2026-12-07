import { CLAUDE_EFFORT_LEVELS } from "../../../shared/claude-effort.js";
import { claudeModelSuffix } from "../../../shared/claude-model-label.js";
/**
 * Claude model catalog — built from the LIVE `initialize` response's `models[]`
 * (cut §1.4), never a static enum. This is a contract-level fact, not a
 * preference: the CLI ships the account's own model list (which varies by
 * subscription and changes between releases), and the research-phase assumption
 * that a fixed enum would do was disproven by the live payload.
 *
 * Initialize shape per entry (also exercised by the synthetic w0-16 fixture):
 *   { value, resolvedModel, displayName, description?, supportsEffort?,
 *     supportedEffortLevels?[], ... }
 *
 * TWO ids per model, and conflating them is the trap this module exists to
 * prevent: `value` is what you SEND (e.g. synthetic aliases `opus`, `fable`), while
 * `resolvedModel` is what the CLI reports back (`claude-opus-5-5`,
 * `claude-fable-5-1`). A read-back from `get_context_usage.model` therefore has
 * to be compared against `resolvedModel`, never round-trip-asserted against the
 * requested `value` (which would fire a false mismatch on every switch).
 */

import type { EngineModelChoice } from "../../../shared/protocol.js";
import type { ConfirmedClaudePlanAlias } from "./plan-alias-probe.js";

/** The CLI's own "whatever this account defaults to" entry — a moving target, not a pin. */
const DEFAULT_MODEL_ALIAS = "default";

/** CLI plan aliases whose catalog rows may be missing even when selectable. */
export const CLAUDE_PLAN_MODE_ALIASES = ["opusplan", "opusplan[1m]"] as const;
export type ClaudePlanModeAlias = typeof CLAUDE_PLAN_MODE_ALIASES[number];

export function isClaudePlanModeAlias(value: string | undefined): value is ClaudePlanModeAlias {
  return value === "opusplan" || value === "opusplan[1m]";
}

/**
 * The full `--effort` vocabulary the CLI's own `--help` advertises (
 * binary 2.1.215) — a closed, version-independent set, unlike the model
 * catalog which is account-specific and only known post-handshake. This is
 * what makes spawn-time validation possible at all: a per-model catalog
 * cannot be consulted before the child even exists, but this fixed list can.
 * A model's own `supportedEffortLevels` (live, per-entry) is always a SUBSET
 * of this — the CLI, not this list, is the authority on which levels a given
 * model actually accepts.
 */
export { CLAUDE_EFFORT_LEVELS } from "../../../shared/claude-effort.js";

export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number];

const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(CLAUDE_EFFORT_LEVELS);

export function isClaudeEffortLevel(value: string): value is ClaudeEffortLevel {
  return EFFORT_LEVEL_SET.has(value);
}

export interface ClaudeModelEntry {
  /** The id sent on the wire (`--model` / `set_model`). */
  value: string;
  /** The CLI read-back target, if the CLI described the selection. */
  resolvedModel?: string;
  displayName: string;
  description?: string;
  supportsEffort: boolean;
  supportedEffortLevels: string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Tolerant decode of one `models[]` entry. `value` is the only truly required
 * field (without it the entry can never be selected); `resolvedModel` falls
 * back to `value` for a hypothetical entry that omits it, so the read-back
 * comparison degrades to an identity check instead of throwing.
 */
function decodeEntry(raw: unknown): ClaudeModelEntry | null {
  const entry = record(raw);
  const value = string(entry?.value);
  if (entry === null || value === undefined) return null;
  const efforts = Array.isArray(entry.supportedEffortLevels)
    ? entry.supportedEffortLevels.filter((level): level is string => typeof level === "string")
    : [];
  const description = string(entry.description);
  return {
    value,
    resolvedModel: string(entry.resolvedModel) ?? value,
    displayName: string(entry.displayName) ?? value,
    ...(description === undefined ? {} : { description }),
    supportsEffort: entry.supportsEffort === true,
    supportedEffortLevels: efforts,
  };
}

/**
 * The session's model catalog. `available` being false means the catalog could
 * not be read at all — in which case NOTHING is validated as present and no id
 * is ever sent (fail-closed: the CLI would accept an unknown id at `set_model`
 * only to reject it, and a spawn-time `--model` with a bad id burns the boot).
 */
export class ClaudeModelCatalog {
  private readonly entries: ClaudeModelEntry[];

  constructor(entries: ClaudeModelEntry[]) {
    this.entries = entries;
  }

  /** Builds the catalog from the `initialize` response's `models` array. */
  static fromInitialize(models: unknown): ClaudeModelCatalog {
    if (!Array.isArray(models)) return new ClaudeModelCatalog([]);
    return new ClaudeModelCatalog(models.map(decodeEntry).filter((entry): entry is ClaudeModelEntry => entry !== null));
  }

  get available(): boolean {
    return this.entries.length > 0;
  }

  has(value: string): boolean {
    return this.entries.some((entry) => entry.value === value);
  }

  get(value: string): ClaudeModelEntry | undefined {
    return this.entries.find((entry) => entry.value === value);
  }

  /**
   * Matches a CLI-reported model id back to a catalog entry. Tries the
   * resolved id FIRST (that is what the CLI reports) and the sent id second,
   * so both directions of the `value`/`resolvedModel` split resolve.
   */
  findByResolved(resolved: string): ClaudeModelEntry | undefined {
    return this.entries.find((entry) => entry.resolvedModel === resolved) ?? this.get(resolved);
  }

  /**
   * The catalog `value` to SEND for a caller-requested id — the answer to
   * "what does this request mean on this account?".
   *
   * Both halves of the `value`/`resolvedModel` split are accepted because
   * both are legitimate ways to name a model and callers mix them: the
   * Sessions API (and anyone reading our own telemetry/UI) may well ask for
   * the FULL id the CLI reports (`claude-haiku-5-5`), while the picker sends
   * the alias the CLI accepts on the wire (`haiku`). Only the `value` can be
   * PUT on the wire (`set_model`/`--model`), so a request naming the full id
   * must be translated here — refusing it (or worse, silently dropping it)
   * would make an honest request look like a wrong one.
   *
   * An exact `value` always wins over a `resolvedModel` of ANOTHER entry (a
   * catalog can list `default` and `opus` with the same resolved id, so
   * a resolved-id match is resolved through `selectableForResolved`, which
   * prefers a concrete alias over the moving `default` one). `undefined`
   * means the account offers nothing with that id — never a guess.
   */
  resolveId(requested: string): string | undefined {
    const exact = this.get(requested);
    if (exact !== undefined) return exact.value;
    return this.selectableForResolved(requested)?.value;
  }

  /**
   * The catalog value best representing a CLI-reported model id — the mapping
   * used when the engine adopts a resumed session's actual model (cut §1.5
   * hazard (б)).
   *
   * `findByResolved` is not enough on its own, because the mapping is genuinely
   * AMBIGUOUS: a catalog can list both `default` and `opus` with the
   * same `resolvedModel` (`claude-opus-5-5`), and `default` is listed
   * first. Adopting `default` for a session that is really pinned to opus would
   * re-point that session the day the account's default model changes —
   * `default` is a MOVING alias, and a concrete alias is not. So a concrete
   * entry wins whenever one exists, preferring ordinary context when ambiguous;
   * `default` is only chosen when the CLI is
   * reporting a model nothing else in the catalog names.
   */
  selectableForResolved(resolved: string): ClaudeModelEntry | undefined {
    const exact = this.get(resolved);
    if (exact !== undefined) return exact;
    const matches = this.entries.filter((entry) => entry.resolvedModel === resolved);
    return matches.find((entry) => entry.value !== DEFAULT_MODEL_ALIAS && !entry.value.endsWith("[1m]"))
      ?? matches.find((entry) => entry.value !== DEFAULT_MODEL_ALIAS) ?? matches[0];
  }

  /** Strict comparison for orchestration. */
  readBackMatches(selectedValue: string, reportedModel: string, permissionMode?: string): boolean {
    if (permissionMode === "plan" && isClaudePlanModeAlias(selectedValue)) {
      return this.has(selectedValue) && (this.matchesEntry("opus", reportedModel) || this.matchesEntry("opus[1m]", reportedModel));
    }
    return this.matchesEntry(selectedValue, reportedModel);
  }

  private matchesEntry(value: string, reportedModel: string): boolean {
    const entry = this.get(value);
    return entry !== undefined && (entry.resolvedModel === reportedModel || entry.value === reportedModel);
  }

  /**
   * Keep a plan alias when the reported model is compatible with the selection.
   * Plan mode can use the alias's ordinary model, and some catalogs only
   * advertise its planning model under the moving default entry.
   */
  modelAfterReadBack(selectedValue: string, reportedModel: string, permissionMode?: string): string {
    if (this.readBackMatches(selectedValue, reportedModel, permissionMode)) return selectedValue;
    if (isClaudePlanModeAlias(selectedValue) && this.has(selectedValue)) {
      if (this.matchesEntry(selectedValue, reportedModel)) return selectedValue;
      if (this.get(selectedValue)?.resolvedModel === undefined
        && (this.matchesEntry("sonnet", reportedModel) || this.matchesEntry("sonnet[1m]", reportedModel))) return selectedValue;
      if (permissionMode === "plan" && this.get(DEFAULT_MODEL_ALIAS)?.resolvedModel === reportedModel
        && reportedModel.startsWith("claude-opus-")
        && reportedModel.endsWith("[1m]") === selectedValue.endsWith("[1m]")
        && this.planOpusCompatible(reportedModel)) return selectedValue;
    }
    return this.selectableForResolved(reportedModel)?.value ?? selectedValue;
  }

  /**
   * Whether a default-only Opus report can be the profile's planning Opus.
   * With an `opus` row, the report must be its id or that id's `[1m]` variant,
   * so another Opus version under `default` is a real switch to `default`.
   * Without an `opus` row the profile names no planning Opus to compare
   * against, so the family and context checks above are all that is known.
   */
  private planOpusCompatible(reportedModel: string): boolean {
    const opus = this.get("opus")?.resolvedModel;
    if (opus === undefined) return true;
    const base = opus.endsWith("[1m]") ? opus.slice(0, -"[1m]".length) : opus;
    return reportedModel === base || reportedModel === `${base}[1m]`;
  }

  /** Append a confirmed choice, retaining any catalog metadata the CLI supplied. */
  withConfirmedPlanAlias({ alias, entry }: ConfirmedClaudePlanAlias): ClaudeModelCatalog {
    if (!this.available || this.has(alias)) return this;
    const described = decodeEntry(entry);
    const added = described?.value === alias ? described : {
      value: alias,
      displayName: "Opus Plan Mode",
      supportsEffort: false,
      supportedEffortLevels: [],
    };
    return new ClaudeModelCatalog([...this.entries, added]);
  }

  /** Effort levels this model accepts, for the `apply_flag_settings{settings:{effortLevel}}` path. */
  effortsFor(value: string): string[] {
    const entry = this.get(value);
    return entry === undefined || !entry.supportsEffort ? [] : entry.supportedEffortLevels;
  }

  supportsEffort(value: string, effort: string): boolean {
    return this.effortsFor(value).includes(effort);
  }

  /**
   * Resolves the effort to keep for `value` given a preferred (remembered)
   * choice — mirrors `CodexModelCatalog.resolveEffort`. Unlike Codex's live
   * payload, no entry here ever carries a `defaultEffort`, so there is no
   * fallback branch: a preferred value the model no longer supports (or no
   * preference at all) simply resolves to undefined, and the caller omits
   * `effort` entirely rather than guessing one.
   */
  resolveEffort(value: string, preferred?: string): string | undefined {
    if (preferred === undefined) return undefined;
    return this.supportsEffort(value, preferred) ? preferred : undefined;
  }

  /** The wire projection consumed by `EnginePresentation.model.available`. */
  choices(): EngineModelChoice[] {
    return this.entries.map((entry) => ({
      id: entry.value,
      label: entry.displayName + claudeModelSuffix(entry.value),
      ...(entry.supportsEffort && entry.supportedEffortLevels.length > 0
        ? { efforts: entry.supportedEffortLevels }
        : {}),
    }));
  }

  /** The catalog's own first entry — the CLI lists `default` first, so this is its recommended pick. */
  defaultValue(): string | undefined {
    return this.entries[0]?.value;
  }
}
