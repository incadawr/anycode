import { expect, it, vi } from "vitest";
import { resolveResumePin } from "./resolve-resume-pin.js";

it("reserves before awaiting and releases when a pin disappears while priming", async () => {
  let present = true; const events: string[] = [];
  const result = await resolveResumePin({ connectionId: "id" }, {
    exists: () => present, reserve: () => events.push("reserve"), release: () => events.push("release"),
    ensurePinnedEnv: async () => { events.push("prime"); present = false; },
  });
  expect(result).toEqual({ ok: false, connectionId: "id" });
  expect(events).toEqual(["reserve", "prime", "release"]);
});

it("releases when priming rejects", async () => {
  const release = vi.fn();
  await expect(resolveResumePin({ connectionId: "id" }, {
    exists: () => true, reserve: () => {}, release, ensurePinnedEnv: async () => { throw new Error("failed"); },
  })).rejects.toThrow("failed");
  expect(release).toHaveBeenCalledWith("id");
});
