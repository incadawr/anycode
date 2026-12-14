import type { SessionMeta } from "@anycode/core";
import { isEngineId } from "../shared/engines.js";

/** Durable identity is chosen before readiness checks and before any fork. */
export function runtimeResumeIdentity(row: Pick<SessionMeta,"engineId" | "model" | "mode">) {
  const engine = row.engineId ?? "core";
  if (!isEngineId(engine)) throw new Error("Unsupported session engine");
  return {engine,engineModel:row.model,enginePreset:row.mode};
}
