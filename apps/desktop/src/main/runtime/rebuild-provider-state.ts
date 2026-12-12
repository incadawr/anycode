import { connectionById, type AnycodeSettings } from "../../shared/settings.js";
import { rebuildHostEnvCache } from "../host-env-cache.js";

/** Rebuild active and pinned environments, retaining pins introduced during awaits. */
export async function rebuildProviderState(deps: {
  settings: AnycodeSettings;
  epoch: number;
  refreshProxySecrets(): Promise<void>;
  prewarmProxyRelays(settings: AnycodeSettings): Promise<void>;
  refreshSystemProxy(): Promise<unknown>;
  build(settings: AnycodeSettings): Promise<NodeJS.ProcessEnv>;
  ready(settings: AnycodeSettings): Promise<boolean>;
  pinned(): Set<string>;
  reserved(id: string): boolean;
  cache(): Map<string, NodeJS.ProcessEnv>;
  remember(env: NodeJS.ProcessEnv, settings: AnycodeSettings, epoch: number): void;
  publishActive(env: NodeJS.ProcessEnv): void;
  publishReady(ready: boolean): void;
  publishCache(cache: Map<string, NodeJS.ProcessEnv>, settings: AnycodeSettings, epoch: number): void;
}): Promise<void> {
  const { settings, epoch } = deps;
  await deps.refreshProxySecrets().catch(() => undefined);
  await deps.prewarmProxyRelays(settings).catch(() => undefined);
  await deps.refreshSystemProxy();
  deps.publishActive(await deps.build(settings));
  deps.publishReady(await deps.ready(settings));
  const activeId = settings.provider.activeConnectionId;
  const cacheAtStart = new Map(deps.cache());
  const rebuilt = await rebuildHostEnvCache({
    previous: deps.cache(), pinned: deps.pinned(),
    ...(activeId !== undefined ? { activeConnectionId: activeId } : {}),
    connectionExists: id => connectionById(settings, id) !== undefined,
    buildEnv: async id => {
      const env = await deps.build({ ...settings, provider: { ...settings.provider, activeConnectionId: id } });
      deps.remember(env, settings, epoch);
      return env;
    },
    reserved: deps.reserved,
    livePin: id => deps.pinned().has(id),
  });
  for (const [id, env] of deps.cache()) {
    if ((deps.reserved(id) || deps.pinned().has(id)) && (!rebuilt.has(id) || cacheAtStart.get(id) !== env)) rebuilt.set(id, env);
  }
  deps.publishCache(rebuilt, settings, epoch);
}
