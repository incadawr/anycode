/**
 * Lifecycle owner created before engine-specific boot work. An external engine
 * can register its child disposal handle immediately after spawn, so a later
 * initialize/account/thread failure is cleaned up even when no Session exists.
 */

import type { EnginePlugin } from "./registry.js";

export interface EngineBootstrap {
  readonly id: EnginePlugin["id"];
  /** Idempotently adopts an already-started engine-local resource. */
  adopt(dispose: () => Promise<void>): void;
  /** Tracks an auxiliary resource alongside the replaceable transport. */
  track?(dispose: () => Promise<void>): () => void;
  dispose(): Promise<void>;
}

class BootstrapScope implements EngineBootstrap {
  private disposer: (() => Promise<void>) | undefined;
  private disposed = false;
  private readonly auxiliaries = new Set<() => Promise<void>>();

  constructor(readonly id: EnginePlugin["id"]) {}

  adopt(dispose: () => Promise<void>): void {
    if (this.disposed) {
      void dispose().catch(() => {});
      return;
    }
    this.disposer = dispose;
  }

  track(dispose: () => Promise<void>): () => void {
    if (this.disposed) {
      void dispose().catch(() => {});
      return () => {};
    }
    this.auxiliaries.add(dispose);
    return () => { this.auxiliaries.delete(dispose); };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const disposers = [...this.auxiliaries];
    if (this.disposer !== undefined) disposers.push(this.disposer);
    this.auxiliaries.clear();
    this.disposer = undefined;
    await Promise.allSettled(disposers.map(async dispose => dispose()));
  }
}

/** Probe before provider/core construction; unavailable adapters fail closed. */
export async function beginEngineBootstrap(plugin: EnginePlugin): Promise<EngineBootstrap> {
  const availability = await plugin.probe({});
  if (!availability.available) {
    throw new Error(availability.reason ?? `Engine ${plugin.id} is unavailable`);
  }
  return new BootstrapScope(plugin.id);
}
