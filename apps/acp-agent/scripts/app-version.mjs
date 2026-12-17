import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The version the shim reports to the IDE in `agentInfo`: the app version from
 * the repository root package.json (what the released AnyCode reports), with
 * the shim's own package.json as the fallback. Read at build time, so the
 * bundled shim carries a constant and never touches the disk at runtime.
 */
export function appVersion(pkgRoot) {
  for (const file of [join(pkgRoot, "..", "..", "package.json"), join(pkgRoot, "package.json")]) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed.version === "string" && parsed.version !== "") return parsed.version;
    } catch {
      // Try the next candidate.
    }
  }
  return "0.0.0";
}
