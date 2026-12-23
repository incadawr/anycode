import { describe, expect, it, vi } from "vitest";
import { createFsStallNotice, type FsStallNoticeOptions } from "./fs-stall-notice.js";
import { BaseUpdater } from "electron-updater/out/BaseUpdater.js";
import { createUpdaterController, type AutoUpdaterLike } from "./updater.js";

function setup(overrides: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; window?: { isDestroyed(): boolean } | null; quitting?: () => boolean; updatePending?: () => boolean; postponeUpdate?: () => void; quit?: () => void } = {}) {
  let answer!: (response: number) => void;
  const shown: FsStallNoticeOptions[] = [];
  const relaunch = vi.fn(), quit = vi.fn(overrides.quit);
  const window = overrides.window === undefined ? { isDestroyed: () => false } : overrides.window;
  const showMessageBox = vi.fn((_window: unknown, options: FsStallNoticeOptions) => {
    shown.push(options);
    return new Promise<{ response: number }>(resolve => { answer = response => resolve({ response }); });
  });
  const notice = createFsStallNotice({
    window: () => window, showMessageBox, relaunch, quit,
    updatePending: overrides.updatePending ?? (() => false), postponeUpdate: overrides.postponeUpdate ?? (() => {}),
    quitting: overrides.quitting ?? (() => false), platform: overrides.platform ?? "darwin", env: overrides.env ?? {},
  });
  const click = async (response: number) => { answer(response); await new Promise(resolve => setImmediate(resolve)); };
  return { notice, shown, showMessageBox, relaunch, quit, click, window };
}

describe("fs stall notice", () => {
  it("is shown on the main window with Not now as the default and cancel button", () => {
    const f = setup();
    f.notice.show();
    expect(f.showMessageBox).toHaveBeenCalledWith(f.window, expect.anything());
    expect(f.shown[0]).toMatchObject({ title: "AnyCode can't read or write files", buttons: ["Not now", "Restart AnyCode"], defaultId: 0, cancelId: 0 });
    expect(f.shown[0]!.message).toContain("Restarting may clear this.");
    expect(f.relaunch).not.toHaveBeenCalled();
    expect(f.quit).not.toHaveBeenCalled();
  });

  it("restarts only on the Restart button", async () => {
    const later = setup();
    later.notice.show();
    await later.click(0);
    expect(later.relaunch).not.toHaveBeenCalled();
    expect(later.quit).not.toHaveBeenCalled();
    const restart = setup();
    restart.notice.show();
    await restart.click(1);
    expect(restart.relaunch).toHaveBeenCalledWith(undefined);
    expect(restart.quit).toHaveBeenCalledTimes(1);
  });

  it("is shown once per stall, and again for a new one", async () => {
    const f = setup();
    f.notice.show();
    await f.click(0);
    f.notice.show();
    expect(f.showMessageBox).toHaveBeenCalledTimes(1);
    f.notice.dismiss();
    f.notice.show();
    expect(f.showMessageBox).toHaveBeenCalledTimes(2);
  });

  it("is aborted on recovery, and a late click does nothing", async () => {
    const f = setup();
    f.notice.show();
    f.notice.dismiss();
    expect(f.shown[0]!.signal.aborted).toBe(true);
    await f.click(1);
    expect(f.relaunch).not.toHaveBeenCalled();
    expect(f.quit).not.toHaveBeenCalled();
  });

  it("is not shown without a live window or during a quit", () => {
    for (const f of [setup({ window: null }), setup({ window: { isDestroyed: () => true } }), setup({ quitting: () => true })]) {
      f.notice.show();
      expect(f.showMessageBox).not.toHaveBeenCalled();
    }
  });

  it("does nothing if a quit started while it was open", async () => {
    let quitting = false;
    const f = setup({ quitting: () => quitting });
    f.notice.show();
    quitting = true;
    await f.click(1);
    expect(f.relaunch).not.toHaveBeenCalled();
    expect(f.quit).not.toHaveBeenCalled();
  });

  it.each([
    ["linux" as const, { APPIMAGE: "/apps/AnyCode.AppImage" }, { execPath: "/apps/AnyCode.AppImage" }],
    ["linux" as const, {}, undefined],
    ["darwin" as const, { APPIMAGE: "/inherited" }, undefined],
  ])("relaunches on %s with %j", async (platform, env, expected) => {
    const f = setup({ platform, env });
    f.notice.show();
    await f.click(1);
    expect(f.relaunch).toHaveBeenCalledWith(expected);
  });

  /** electron-updater's own BaseUpdater, so the quit handler under test is the shipped one. */
  function downloadedUpdate() {
    const quitHandlers: ((exitCode: number) => void)[] = [];
    const install = vi.fn((_options: unknown) => true);
    class Updater extends (BaseUpdater as unknown as new (options: null, app: unknown) => AutoUpdaterLike & Record<string, any>) {
      doInstall = install;
    }
    const autoUpdater = new Updater(null, { version: "1.0.0", onQuit: (handler: (exitCode: number) => void) => quitHandlers.push(handler), quit: () => {} });
    autoUpdater.logger = null;
    const controller = createUpdaterController({
      autoUpdater, isPackaged: true, platform: "linux", getWindow: () => null, schedule: { setTimer: () => 0, clearTimer: () => {} },
    });
    // What a finished download leaves behind.
    autoUpdater.downloadedUpdateHelper = { file: "/cache/pending/AnyCode-1.1.0.AppImage", downloadedFileInfo: { isAdminRightsRequired: false } };
    autoUpdater.addQuitHandler();
    autoUpdater.emit("update-downloaded", { version: "1.1.0" });
    const quit = () => quitHandlers.forEach(handler => handler(0));
    return { controller, install, quit, quitHandlers };
  }

  it("postpones a downloaded update on a restart from the notice", async () => {
    const u = downloadedUpdate();
    expect(u.quitHandlers).toHaveLength(1);
    const f = setup({ platform: "linux", env: { APPIMAGE: "/apps/AnyCode-1.0.0.AppImage" }, updatePending: u.controller.hasPendingUpdate, postponeUpdate: u.controller.postponePendingUpdate, quit: u.quit });
    f.notice.show();
    expect(f.shown[0]!.detail).toContain("The downloaded update will not be installed during this restart.");
    await f.click(1);
    expect(f.quit).toHaveBeenCalledTimes(1);
    expect(f.relaunch.mock.calls).toEqual([[{ execPath: "/apps/AnyCode-1.0.0.AppImage" }]]);
    expect(u.install).not.toHaveBeenCalled();
  });

  it("leaves an ordinary quit and the Install button to install the update", async () => {
    const ordinary = downloadedUpdate();
    const f = setup({ updatePending: ordinary.controller.hasPendingUpdate, postponeUpdate: ordinary.controller.postponePendingUpdate });
    f.notice.show();
    await f.click(0); // Not now
    ordinary.quit();
    expect(ordinary.install).toHaveBeenCalledTimes(1);
    const button = downloadedUpdate();
    button.install.mockReturnValue(false); // a started install goes on to quit Electron, absent here
    expect(button.controller.install()).toEqual({ ok: true });
    expect(button.install).toHaveBeenCalledWith(expect.objectContaining({ isSilent: true, isForceRunAfter: true }));
  });

  it("says nothing about an update when none is waiting", () => {
    const f = setup();
    f.notice.show();
    expect(f.shown[0]!.detail).not.toContain("update");
  });
});
