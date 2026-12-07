import { ClaudeClient, type ClaudeClientOptions } from "./claude-client.js";
import { type ClaudePlanModeAlias } from "./models.js";

/** One deadline for preflight and protocol replies. Child teardown has its own budget. */
export const CLAUDE_PLAN_ALIAS_PROBE_TIMEOUT_MS = 8_000;

type ProbeOptions = Pick<ClaudeClientOptions,
  "binaryPath" | "cwd" | "sourceEnv" | "profileDir" | "projectTrusted" |
  "spawnImpl" | "binaryTrust" | "binaryArgs" | "orchestrationSpawn" | "permissionModeFlag" |
  "maxTurns" | "bootstrap" | "processOwnership"
> & { timeoutMs?: number };

export interface ConfirmedClaudePlanAlias {
  alias: ClaudePlanModeAlias;
  entry?: unknown;
}

export interface ClaudePlanAliasProbe {
  answer: Promise<ConfirmedClaudePlanAlias | undefined>;
  close(): Promise<void>;
}

function modelEntry(models: unknown[], alias: ClaudePlanModeAlias): unknown {
  return models.find(model => model !== null && typeof model === "object" && "value" in model && model.value === alias);
}

/** Ask the same CLI/profile about one alias, without touching the session being opened. */
export function startClaudePlanAliasProbe(alias: ClaudePlanModeAlias, options: ProbeOptions): ClaudePlanAliasProbe {
  const { bootstrap, timeoutMs = CLAUDE_PLAN_ALIAS_PROBE_TIMEOUT_MS, ...clientOptions } = options;
  const client = new ClaudeClient({ ...clientOptions, model: alias, useConfiguredModel: false, modelProbe: true });
  let confirmed: ConfirmedClaudePlanAlias | undefined;
  let finish!: (result: ConfirmedClaudePlanAlias | undefined) => void;
  const answer = new Promise<ConfirmedClaudePlanAlias | undefined>(resolve => { finish = resolve; });
  const close = () => {
    finish(undefined);
    return client.close();
  };
  const release = bootstrap?.track?.(close);
  const timer = setTimeout(() => finish(confirmed), timeoutMs);
  void answer.then(async () => {
    clearTimeout(timer);
    try { await client.close(); } finally { release?.(); }
  }).catch(() => {});
  void (async () => {
    try {
      await client.start();
      const initialized = await client.initialize();
      const entry = modelEntry(initialized.models, alias);
      // Even a listed alias can be restricted, and some accepted aliases have no listing.
      await client.controlRequest("set_model", { model: alias });
      confirmed = entry === undefined ? { alias } : { alias, entry };
      if (entry === undefined) {
        // Some CLI versions only list the alias after the control request.
        const updated = modelEntry((await client.initialize()).models, alias);
        if (updated !== undefined) confirmed = { alias, entry: updated };
      }
    } catch {
      // Metadata can fail independently of an acknowledged selection.
    }
    finish(confirmed);
  })();
  return { answer, close };
}
