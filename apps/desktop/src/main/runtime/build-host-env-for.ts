import { getBuiltinCatalog } from "@anycode/core/catalog";
import { connectionChildModels } from "../../shared/child-model.js";
import { activeConnection } from "../../shared/settings.js";
import { applyCodexProfilesHomeOverride, applySubagentsHomeOverride, buildHostEnv, ENV_APP_VERSION } from "../host-env.js";

/** Compose a host environment using the same final overrides in desktop and Node. */
export async function buildHostEnvFor(
  options: Parameters<typeof buildHostEnv>[0],
  runtime: { skillsHome: string | null; codexProfilesHome: string | null; diagnosticsDir: string; appVersion: string },
): Promise<NodeJS.ProcessEnv> {
  const env = await buildHostEnv(options);
  applySubagentsHomeOverride(env, runtime.skillsHome);
  delete env.ANYCODE_SKILLS_IMPORT_HOME;
  // Only the desktop tab manager can opt a host into the performance journal.
  delete env.ANYCODE_PERF_DIR;
  applyCodexProfilesHomeOverride(env, runtime.codexProfilesHome);
  env.ANYCODE_DIAGNOSTICS_DIR = runtime.diagnosticsDir;
  env[ENV_APP_VERSION] = runtime.appVersion;
  const current = options.settings;
  const connection = activeConnection(current);
  const custom = current.provider.custom?.find(entry => entry.id === connection?.providerId);
  const catalog = getBuiltinCatalog().providers.find(entry => entry.id === connection?.providerId);
  env.ANYCODE_CHILD_MODELS = JSON.stringify(connectionChildModels(connection, custom?.models ?? [], catalog?.models.map(model => model.id) ?? [], env.ANYCODE_MODEL, env.ANYCODE_AUTOMATIC_MODEL_ROUTING !== "1"));
  return env;
}
