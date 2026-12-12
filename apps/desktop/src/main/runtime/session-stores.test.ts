import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSessionStores } from "./session-stores.js";

it("registers the configured approval policy for each new root and keeps explicit persisted decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-stores-"));
  try {
    const stores = createSessionStores(dir, join(dir, "settings.json"), { externalApprovalsDefault: true });
    stores.approvals.register({ sessionId: "new" });
    expect(stores.approvals.isExposed("new")).toBe(true);
    expect(stores.approvals.set("new", false)).toBe(true);
    const restarted = createSessionStores(dir, join(dir, "settings.json"), { externalApprovalsDefault: true });
    restarted.approvals.register({ sessionId: "new" });
    expect(restarted.approvals.isExposed("new")).toBe(false);
    restarted.approvals.register({ sessionId: "second" });
    expect(restarted.approvals.isExposed("second")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
