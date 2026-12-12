import { connectionById, type AnycodeSettings } from "../../shared/settings.js";

/** Prime a pin against a stable settings and provider-refresh generation. */
export async function ensurePinnedEnv(id: string, deps: {
  settings(): AnycodeSettings;
  epoch(): number;
  build(settings: AnycodeSettings): Promise<NodeJS.ProcessEnv>;
  publish(id: string, env: NodeJS.ProcessEnv, settings: AnycodeSettings, epoch: number): void;
}): Promise<void> {
  for (;;) {
    const current = deps.settings();
    const epoch = deps.epoch();
    if (connectionById(current, id) === undefined) return;
    const env = await deps.build({ ...current, provider: { ...current.provider, activeConnectionId: id } });
    if (deps.settings() !== current || deps.epoch() !== epoch) continue;
    deps.publish(id, env, current, epoch);
    return;
  }
}
