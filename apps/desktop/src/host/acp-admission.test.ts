import { describe, expect, it } from "vitest";
import { createHarness, finishStep } from "./test-harness.js";

describe("ACP host admission", () => {
  it("rejects steering and busy queued input without starting another turn", async () => {
    const h = createHarness({ steps: [finishStep()], gated: { parkAfterIndex: 0 } });
    Object.defineProperty(h.engine, "id", { value: "acp" });
    try {
      h.send({ type: "ui_ready" });
      await h.waitFor(m => m.type === "host_ready");
      h.send({ type: "user_message", requestId: "first", text: "first" });
      await h.waitUntil(() => h.received.some(m => m.type === "turn_started" && m.requestId === "first"));
      h.send({ type: "steer_message", requestId: "steer", text: "steer" });
      h.send({ type: "user_message", requestId: "queued", text: "queued", fromQueue: true });
      await h.waitUntil(() => h.received.some(m => m.type === "turn_rejected" && m.requestId === "steer"));
      await h.waitUntil(() => h.received.some(m => m.type === "turn_rejected" && m.requestId === "queued"));
      h.gated!.release();
      await h.waitUntil(() => h.received.some(m => m.type === "agent_event" && m.event.type === "loop_end"));
      await h.flush();
      expect(h.received.filter(m => m.type === "turn_started")).toHaveLength(1);
    } finally { h.gated?.release(); h.close(); }
  });
});
