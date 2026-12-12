import { expect, it } from "vitest";
import type { AnycodeSettings } from "../../shared/settings.js";
import { rebuildProviderState } from "./rebuild-provider-state.js";

it("keeps a pin primed while the rebuild awaits another pin", async () => {
  const settings = { provider: { activeConnectionId: "a", connections: [{ id: "a" }, { id: "b" }, { id: "c" }] } } as unknown as AnycodeSettings;
  let cache = new Map<string, NodeJS.ProcessEnv>();
  const pins = new Set(["b"]);
  const events: string[] = [];
  await rebuildProviderState({ settings, epoch: 1,
    refreshProxySecrets: async () => { events.push("secrets"); },
    prewarmProxyRelays: async () => { events.push("relay"); },
    refreshSystemProxy: async () => { events.push("proxy"); },
    build: async view => {
      const id = view.provider.activeConnectionId!;
      if (id === "b") { pins.add("c"); cache.set("c", { PIN: "c" }); }
      return { PIN: id };
    },
    ready: async () => true, pinned: () => pins, reserved: () => false, cache: () => cache,
    remember: () => {}, publishActive: () => {}, publishReady: () => {},
    publishCache: next => { cache = next; },
  });
  expect(events).toEqual(["secrets", "relay", "proxy"]);
  expect(cache.get("b")?.PIN).toBe("b"); expect(cache.get("c")?.PIN).toBe("c");
});
