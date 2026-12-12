import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { UtilityProcess } from "electron";
import { TabHostManager, type HostForkFn } from "../tabs.js";

describe("closing the last root", () => {
  it("does not stop or seal a root when durable close intent fails", async () => {
    const host = new (class extends EventEmitter { pid = 123; postMessage() {} kill() { return true; } })();
    const manager = new TabHostManager({
      closeLastRootAllowed: true,
      beforeRootClose: () => { throw new Error("journal failed"); },
      fork: () => host as unknown as UtilityProcess,
      hostEntry: "/fake/host.js", createChannel: () => { throw new Error("no window"); },
      getWindow: () => null, env: () => ({}), logger: { log() {}, warn() {}, error() {} },
    });
    const tab = manager.createTab({ workspace: "/ws", sessionId: "s", resume: false });
    if (!tab.ok) throw new Error("could not create root");
    await expect(manager.closeTab(tab.tab.tabId)).rejects.toThrow("journal failed");
    expect(manager.listTabs()[0]?.state).toBe("running");
  });
  it.each([false, true])("uses closeLastRootAllowed=%s", async (allowed) => {
    class Host extends EventEmitter {
      pid = 123;
      postMessage(message: unknown) {
        if ((message as { type?: string }).type === "HOST_SHUTDOWN") {
          queueMicrotask(() => this.emit("exit", 0));
        }
      }
      kill() { this.emit("exit", 0); return true; }
    }
    const fork: HostForkFn = () => {
      const host = new Host();
      queueMicrotask(() => host.emit("spawn"));
      return host as unknown as UtilityProcess;
    };
    const manager = new TabHostManager({
      closeLastRootAllowed: allowed,
      fork,
      hostEntry: "/fake/host.js",
      createChannel: () => { throw new Error("headless must not create a channel"); },
      getWindow: () => null,
      env: () => ({}),
      logger: { log() {}, warn() {}, error() {} },
    });
    const tab = manager.createTab({ workspace: "/ws", sessionId: "s1", resume: false });
    if (!tab.ok) throw new Error("could not create root");
    await expect(manager.closeTab(tab.tab.tabId)).resolves.toEqual(
      allowed ? { ok: true } : { ok: false, reason: "last_tab" },
    );
    expect(manager.count()).toBe(allowed ? 0 : 1);
  });
});
