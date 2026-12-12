import { expect, it } from "vitest";
import type { AnycodeSettings } from "../../shared/settings.js";
import { ensurePinnedEnv } from "./ensure-pinned-env.js";

it("rebuilds if settings or epoch change while resolving credentials", async () => {
  const first = { provider: { activeConnectionId: "a", connections: [{ id: "b" }] } } as unknown as AnycodeSettings;
  const second = { provider: { activeConnectionId: "a", connections: [{ id: "b" }] } } as unknown as AnycodeSettings;
  let current = first, epoch = 0, builds = 0;
  const published: string[] = [];
  await ensurePinnedEnv("b", {
    settings: () => current, epoch: () => epoch,
    build: async settings => {
      expect(settings.provider.activeConnectionId).toBe("b");
      builds++;
      if (builds === 1) { current = second; epoch++; }
      return { VALUE: String(builds) };
    },
    publish: (_id, env) => { published.push(env.VALUE!); },
  });
  expect(builds).toBe(2); expect(published).toEqual(["2"]);
});
