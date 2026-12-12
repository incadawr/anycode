import { join } from "node:path";

/** Inputs are already gated by main. Never resolve raw automation variables in a host. */
export function telemetryProfile(home: string, profile: string | null, isolatedData: string | null, selfCheck?: string, smoke = false) {
  const isolated = selfCheck ?? profile;
  const logs = isolatedData ?? isolated;
  const root = isolated ?? home;
  return {
    home: root,
    perfDir: selfCheck === undefined ? join(root, ".anycode", "perf") : undefined,
    logDir: logs ? join(logs, "logs") : undefined,
    telemetryDir: smoke ? join(root, "telemetry") : isolated ? join(root, ".anycode", "telemetry") : undefined,
    exportRoot: isolated ?? isolatedData,
  };
}
