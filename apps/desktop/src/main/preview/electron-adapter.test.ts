/**
 * Unit tests for the production Electron adapter (night-track wave-1 cut
 * §2.5, 96-A). `electron` is mocked with a hand-written
 * `FakeBrowserWindow` (there is no Electron runtime under vitest — same
 * "mocked electron module" precedent as window-ipc.test.ts /
 * index.appVersion-wiring.test.ts), so this proves the ACTUAL wiring: the
 * literal `webPreferences`, the always-deny handlers, the per-preview
 * partition, and the CDP-debugger pageerror classification — none of which
 * preview-host.test.ts's Electron-free fakes can catch if this file's wiring
 * regresses.
 *
 * panel-track CUT.md §3 96-P1 extends this file with `panel-adapter.ts`'s
 * `createElectronPanelView`: a `FakeWebContentsView`/`FakeContentView`/
 * `FakeMainWindow` trio mock `electron.WebContentsView` + the `contentView`
 * child-view surface, proving the frozen webPreferences/partition are
 * byte-identical to the window adapter's AND that both adapters share the
 * SAME `wrapWebContents` (D3) — importing `panel-adapter.js` re-imports
 * "electron" under the SAME `vi.mock` factory below (the "factory does not
 * re-run after resetModules" pitfall does not apply here: this file never
 * calls `vi.resetModules()`, so the single static mock registration covers
 * every module, real or dynamically imported, that imports "electron").
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";


interface FakeDebugger {
  attachCalls: string[];
  sendCommandCalls: string[];
  detachCalls: number;
  messageListeners: Array<(event: unknown, method: string, params: unknown) => void>;
  /** when true, `attach` throws (DevTools already holds the target). */
  attachThrows: boolean;
  /** when true, `sendCommand` never settles (a hung CDP command). */
  hangSend: boolean;
  /** `sendCommand` method -> the params it was called with. */
  sendParams: Array<{ method: string; params: unknown }>;
  attach(version: string): void;
  on(event: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  sendCommand(method: string, params?: unknown): Promise<unknown>;
  detach(): void;
  /** fire a debugger event (e.g. "detach") to its listeners. */
  emit(event: string, ...args: unknown[]): void;
}

let failInitialAttach = false;
let failRuntimeEnable = false;

function fakeDebugger(): FakeDebugger {
  const listeners = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  return {
    attachCalls: [],
    sendCommandCalls: [],
    detachCalls: 0,
    messageListeners: [],
    attachThrows: failInitialAttach,
    hangSend: false,
    sendParams: [],
    attach(version) {
      if (this.attachThrows) {
        throw new Error("Another debugger is already attached to the target");
      }
      this.attachCalls.push(version);
    },
    on(event, listener) {
      if (event === "message") this.messageListeners.push(listener as FakeDebugger["messageListeners"][number]);
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    sendCommand(method, params) {
      this.sendCommandCalls.push(method);
      this.sendParams.push({ method, params });
      if (this.hangSend) return new Promise(() => {});
      if (method === "Runtime.enable" && failRuntimeEnable) return Promise.reject(new Error("refused"));
      return Promise.resolve({});
    },
    detach() {
      this.detachCalls += 1;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener({}, ...args);
    },
  };
}

type OnBeforeRequestListener = (
  details: { url: string; resourceType: string },
  callback: (response: { cancel?: boolean }) => void,
) => void;

/** Structural slice of Electron's DownloadItem the will-download mapping touches. */
interface FakeDownloadItem {
  savePaths: string[];
  getURL(): string;
  getFilename(): string;
  setSavePath(path: string): void;
}

function makeDownloadItem(url: string, filename: string): FakeDownloadItem {
  return {
    savePaths: [],
    getURL: () => url,
    getFilename: () => filename,
    setSavePath(path) {
      this.savePaths.push(path);
    },
  };
}

class FakeWebContents extends EventEmitter {
  loadURLCalls: string[] = [];
  /** stage 4: reload() passthrough recorder. */
  reloadCalls = 0;
  executeJavaScriptCalls: string[] = [];
  backgroundThrottlingCalls: boolean[] = [];
  webRTCIPHandlingPolicyCalls: string[] = [];
  windowOpenHandler?: (details: { url: string }) => { action: string };
  permissionRequestHandler?: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void;
  permissionCheckHandler?: (wc: unknown, permission: string, requestingOrigin: string, details: unknown) => boolean;
  devicePermissionHandler?: (details: unknown) => boolean;
  displayMediaRequestHandler?: (request: unknown, callback: (streams: unknown) => void) => void;
  capturePageResult: { toPNG(): Buffer; getSize(): { width: number; height: number }; isEmpty(): boolean } = {
    toPNG: () => Buffer.from("png-bytes"),
    getSize: () => ({ width: 42, height: 24 }),
    isEmpty: () => false,
  };
  onBeforeRequestCalls: unknown[][] = [];
  private onBeforeRequestListener?: OnBeforeRequestListener;
  /** `session.on("will-download")` handlers — real sessions ACCUMULATE these (unlike the single-slot webRequest/permission setters). */
  willDownloadHandlers: Array<(event: { preventDefault(): void }, item: FakeDownloadItem) => void> = [];
  session = {
    setPermissionRequestHandler: (handler: typeof this.permissionRequestHandler) => {
      this.permissionRequestHandler = handler;
    },
    on: (event: string, handler: (event: { preventDefault(): void }, item: FakeDownloadItem) => void) => {
      if (event === "will-download") this.willDownloadHandlers.push(handler);
    },
    removeListener: (event: string, handler: (event: { preventDefault(): void }, item: FakeDownloadItem) => void) => {
      if (event === "will-download") {
        this.willDownloadHandlers = this.willDownloadHandlers.filter((h) => h !== handler);
      }
    },
    setPermissionCheckHandler: (handler: typeof this.permissionCheckHandler) => {
      this.permissionCheckHandler = handler;
    },
    setDevicePermissionHandler: (handler: typeof this.devicePermissionHandler) => {
      this.devicePermissionHandler = handler;
    },
    setDisplayMediaRequestHandler: (handler: typeof this.displayMediaRequestHandler) => {
      this.displayMediaRequestHandler = handler;
    },
    webRequest: {
      onBeforeRequest: (...args: unknown[]) => {
        this.onBeforeRequestCalls.push(args);
        this.onBeforeRequestListener = args[args.length - 1] as OnBeforeRequestListener;
      },
    },
  };
  debugger = fakeDebugger();
  focus = vi.fn();
  destroyedFlag = false;
  /** what the page reports as its title / URL. */
  pageTitle = "";
  pageUrl = "";
  getTitle(): string {
    return this.pageTitle;
  }
  getURL(): string {
    return this.pageUrl;
  }
  /** D14 (96-P3): mock `Electron.WebContents.navigationHistory`. */
  navigationHistory = {
    entries: [] as Array<{ url: string; title: string }>,
    activeIndex: 0,
    getAllEntries: (): Array<{ url: string; title: string }> => this.navigationHistory.entries,
    getActiveIndex: (): number => this.navigationHistory.activeIndex,
  };

  loadURL(url: string): Promise<void> {
    this.loadURLCalls.push(url);
    return Promise.resolve();
  }
  /** stage 4: plain counter — reload() takes no arguments. */
  reload(): Promise<void> {
    this.reloadCalls += 1;
    return Promise.resolve();
  }
  isDestroyed(): boolean {
    return this.destroyedFlag;
  }
  executeJavaScript(script: string): Promise<unknown> {
    this.executeJavaScriptCalls.push(script);
    return Promise.resolve(undefined);
  }
  capturePage(): Promise<unknown> {
    return Promise.resolve(this.capturePageResult);
  }
  setBackgroundThrottling(enabled: boolean): void {
    this.backgroundThrottlingCalls.push(enabled);
  }
  closeCalls = 0;
  close(): void {
    this.closeCalls += 1;
  }
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void {
    this.windowOpenHandler = handler;
  }
  setWebRTCIPHandlingPolicy(policy: string): void {
    this.webRTCIPHandlingPolicyCalls.push(policy);
  }
  /** Drives the LAST-registered `onBeforeRequest` listener (real Electron only ever expects one). */
  fireBeforeRequest(details: { url: string; resourceType: string }, callback: (response: { cancel?: boolean }) => void): void {
    this.onBeforeRequestListener?.(details, callback);
  }
  /** Drives EVERY registered session "will-download" handler; reports whether any called event.preventDefault(). */
  fireWillDownload(item: FakeDownloadItem): boolean {
    let prevented = false;
    for (const handler of this.willDownloadHandlers) {
      handler({ preventDefault: () => (prevented = true) }, item);
    }
    return prevented;
  }
}

const { createdWindows } = vi.hoisted(() => ({
  createdWindows: [] as FakeBrowserWindow[],
}));

class FakeBrowserWindow extends EventEmitter {
  readonly contentView = new FakeContentView();
  readonly webContents = latestPanelView().webContents;
  getContentSize(): [number, number] { return [850, 610]; }
  destroyed = false;
  shown = false;
  shownInactive = false;
  title = "@anycode/desktop";
  menu: unknown = undefined;
  setTitle(title: string): void {
    this.title = title;
  }
  setMenu(menu: unknown): void {
    this.menu = menu;
  }

  constructor(public readonly opts: BrowserWindowConstructorOptions) {
    super();
    createdWindows.push(this);
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit("closed");
  }
  show(): void {
    this.shown = true;
  }
  showInactive(): void {
    this.shownInactive = true;
  }
}

const { createdPanelViews } = vi.hoisted(() => ({
  createdPanelViews: [] as FakeWebContentsView[],
}));

/** Mock `electron.WebContentsView` (panel-track CUT.md §3 96-P1): a `.webContents` + tracked setVisible/setBounds calls, no native "closed" event (the adapter synthesizes it). */
class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  visibleCalls: boolean[] = [];
  boundsCalls: Array<{ x: number; y: number; width: number; height: number }> = [];

  constructor(public readonly opts: { webPreferences?: Record<string, unknown> }) {
    createdPanelViews.push(this);
  }
  setVisible(visible: boolean): void {
    this.visibleCalls.push(visible);
  }
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.boundsCalls.push(bounds);
  }
}

/** Mock `BaseWindow.contentView` (a `View`): the child-view surface `createElectronPanelView` attaches/detaches the panel view through. */
class FakeContentView {
  children: unknown[] = [];
  addChildViewCalls: unknown[] = [];
  removeChildViewCalls: unknown[] = [];
  addChildView(view: unknown): void {
    this.children.push(view);
    this.addChildViewCalls.push(view);
  }
  removeChildView(view: unknown): void {
    this.children = this.children.filter((v) => v !== view);
    this.removeChildViewCalls.push(view);
  }
}

/** Mock main `BrowserWindow` as seen through `PanelAdapterDeps.getWindow()` — only the `contentView`/`isDestroyed` surface `createElectronPanelView` actually touches. */
class FakeMainWindow {
  readonly contentView = new FakeContentView();
  private destroyed = false;
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

const { popups } = vi.hoisted(() => ({ popups: [] as Array<Array<{ label: string; click: () => void }>> }));

vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: (template: Array<{ label: string; click: () => void }>) => ({
      template,
      popup: () => {
        popups.push(template);
      },
    }),
  },
  BaseWindow: FakeBrowserWindow,
  WebContentsView: FakeWebContentsView,
}));

const { RING_MAX_MSG_CHARS } = await import("./preview-host.js");
const { createElectronPreviewWindow } = await import("./electron-adapter.js");
const { createElectronPanelView } = await import("./panel-adapter.js");

function latestWindow(): FakeBrowserWindow {
  return createdWindows.at(-1)!;
}

function latestPanelView(): FakeWebContentsView {
  return createdPanelViews.at(-1)!;
}

describe("createElectronPreviewWindow — webPreferences literal (cut §2.5, non-negotiable)", () => {
  it("creates the window with the frozen security webPreferences and no preload", () => {
    createElectronPreviewWindow({ previewId: "p1" });
    expect(latestPanelView().opts.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    expect(latestPanelView().opts.webPreferences).not.toHaveProperty("preload");
  });

  it("gives every preview its own partition, keyed by previewId", () => {
    createElectronPreviewWindow({ previewId: "alpha" });
    createElectronPreviewWindow({ previewId: "beta" });
    const [a, b] = createdPanelViews.slice(-2);
    expect(a!.opts.webPreferences?.partition).toBe("preview-alpha");
    expect(b!.opts.webPreferences?.partition).toBe("preview-beta");
    expect(a!.opts.webPreferences?.partition).not.toBe(b!.opts.webPreferences?.partition);
  });

  it("applies the cascade x/y when given, and a default size", () => {
    createElectronPreviewWindow({ previewId: "cascade", x: 200, y: 240 });
    const win = latestWindow();
    expect(win.opts).toMatchObject({ width: 1100, height: 800, x: 200, y: 240 });
  });
});

describe("createElectronPreviewWindow — handler passthrough (the deny POLICY itself is PreviewHost's, covered by preview-host.test.ts)", () => {
  it("setWindowOpenHandler passes the handler straight to the real webContents", () => {
    const win = createElectronPreviewWindow({ previewId: "p2" });
    const fake = latestWindow();
    const handler = (): { action: "deny" } => ({ action: "deny" });
    win.webContents.setWindowOpenHandler(handler);
    expect(fake.webContents.windowOpenHandler).toBe(handler);
    expect(fake.webContents.windowOpenHandler?.({ url: "https://evil.example" })).toEqual({ action: "deny" });
  });

  it("setPermissionRequestHandler adapts to the SESSION-scoped Electron API, not per-webContents", () => {
    const win = createElectronPreviewWindow({ previewId: "p3" });
    const fake = latestWindow();
    const handler = vi.fn((_permission: string, callback: (granted: boolean) => void) => callback(false));
    win.webContents.setPermissionRequestHandler(handler);

    const granted = vi.fn();
    fake.webContents.permissionRequestHandler?.({}, "camera", granted);

    expect(handler).toHaveBeenCalledWith("camera", expect.any(Function));
    expect(granted).toHaveBeenCalledWith(false);
  });

  it("setPermissionCheckHandler maps to the SESSION and still denies when webContents is null (worker check)", () => {
    const win = createElectronPreviewWindow({ previewId: "p3a" });
    const fake = latestWindow();
    const handler = vi.fn((_permission: string, _requestingOrigin: string) => false);
    win.webContents.setPermissionCheckHandler(handler);

    const denied = fake.webContents.permissionCheckHandler?.(null, "camera", "https://evil.example", {});

    expect(handler).toHaveBeenCalledWith("camera", "https://evil.example");
    expect(denied).toBe(false);
  });

  it("setDevicePermissionHandler and setDisplayMediaRequestHandler map to the SESSION", () => {
    const win = createElectronPreviewWindow({ previewId: "p3b" });
    const fake = latestWindow();

    const deviceHandler = vi.fn(() => false);
    win.webContents.setDevicePermissionHandler(deviceHandler);
    expect(fake.webContents.devicePermissionHandler).toBeTypeOf("function");
    expect(fake.webContents.devicePermissionHandler?.({ deviceType: "hid" })).toBe(false);
    expect(deviceHandler).toHaveBeenCalledTimes(1);

    const streams = vi.fn();
    win.webContents.setDisplayMediaRequestHandler((callback) => callback({}));
    fake.webContents.displayMediaRequestHandler?.({}, streams);
    expect(streams).toHaveBeenCalledWith({});
  });
});

describe("createElectronPreviewWindow — event adaptation", () => {
  it("adapts did-finish-load / did-fail-load / render-process-gone / did-navigate", () => {
    const win = createElectronPreviewWindow({ previewId: "p4" });
    const fake = latestWindow();

    const finishSpy = vi.fn();
    win.webContents.onDidFinishLoad(finishSpy);
    fake.webContents.emit("did-finish-load");
    expect(finishSpy).toHaveBeenCalled();

    const failSpy = vi.fn();
    win.webContents.onDidFailLoad(failSpy);
    fake.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///x", true);
    expect(failSpy).toHaveBeenCalledWith(-6, "ERR_FILE_NOT_FOUND", true);
    // A subframe failure forwards isMainFrame=false so the host can ignore it.
    fake.webContents.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://evil.tld/x", false);
    expect(failSpy).toHaveBeenCalledWith(-20, "ERR_BLOCKED_BY_CLIENT", false);

    const goneSpy = vi.fn();
    win.webContents.onRenderProcessGone(goneSpy);
    fake.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    expect(goneSpy).toHaveBeenCalledWith("crashed");

    const navSpy = vi.fn();
    win.webContents.onDidNavigate(navSpy);
    fake.webContents.emit("did-navigate", {}, "https://example.com/", 200, "OK");
    expect(navSpy).toHaveBeenCalledWith("https://example.com/");
  });

  it("adapts will-navigate, wiring preventDefault through", () => {
    const win = createElectronPreviewWindow({ previewId: "p5" });
    const fake = latestWindow();
    const navSpy = vi.fn();
    win.webContents.onWillNavigate(navSpy);

    let prevented = false;
    fake.webContents.emit("will-navigate", { url: "https://x.example/", preventDefault: () => (prevented = true) });

    expect(navSpy).toHaveBeenCalledWith("https://x.example/", expect.any(Function));
    const [, preventDefaultArg] = navSpy.mock.calls[0]!;
    preventDefaultArg();
    expect(prevented).toBe(true);
  });

  it("classifies console-message levels (info/debug -> log, warning -> warn, error -> error)", () => {
    failInitialAttach = true;
    const win = createElectronPreviewWindow({ previewId: "p6" });
    failInitialAttach = false;
    const fake = latestWindow();
    const messages: Array<{ level: string; message: string }> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push({ level, message }));

    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "info", message: "hi" });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "debug", message: "dbg" });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "warning", message: "careful" });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "error", message: "console.error() call" });

    expect(messages).toEqual([
      { level: "log", message: "hi" },
      { level: "log", message: "dbg" },
      { level: "warn", message: "careful" },
      { level: "error", message: "console.error() call" },
    ]);
  });

  it("drops Electron's own security warning but keeps the page's warnings", () => {
    failInitialAttach = true;
    const win = createElectronPreviewWindow({ previewId: "p6b" });
    failInitialAttach = false;
    const fake = latestWindow();
    const messages: Array<{ level: string; message: string }> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push({ level, message }));

    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", {
      level: "warning",
      message: "%cElectron Security Warning (Insecure Content-Security-Policy) This renderer process has either no Content Security Policy set…",
    });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "warning", message: "deprecated API used" });

    expect(messages).toEqual([{ level: "warn", message: "deprecated API used" }]);
  });

  it("keeps a page's own message that merely mentions Electron Security Warning", () => {
    // The page quoting the phrase (a warning explaining the CSP row, or an
    // error from a page script) is the page's diagnostic output, not Electron's
    // internal row: only the `%c`-prefixed warning at the warning level is ours
    // to drop.
    failInitialAttach = true;
    const win = createElectronPreviewWindow({ previewId: "p6c" });
    failInitialAttach = false;
    const fake = latestWindow();
    const messages: Array<{ level: string; message: string }> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push({ level, message }));

    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", {
      level: "warning",
      message: "app.js:42 Electron Security Warning (fake) — this page's own note about strict CSP",
    });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", {
      level: "error",
      message: "Electron Security Warning (Insecure Content-Security-Policy) crashed my parser",
    });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", {
      level: "error",
      message: "%cElectron Security Warning (Insecure Content-Security-Policy) echoed by the page at error level",
    });

    expect(messages).toEqual([
      { level: "warn", message: "app.js:42 Electron Security Warning (fake) — this page's own note about strict CSP" },
      { level: "error", message: "Electron Security Warning (Insecure Content-Security-Policy) crashed my parser" },
      { level: "error", message: "%cElectron Security Warning (Insecure Content-Security-Policy) echoed by the page at error level" },
    ]);
  });

  it("classifies a CDP Runtime.exceptionThrown as a distinct pageerror, not error", () => {
    const win = createElectronPreviewWindow({ previewId: "p7" });
    const fake = latestWindow();
    const messages: Array<{ level: string; message: string }> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push({ level, message }));

    expect(fake.webContents.debugger.attachCalls).toEqual(["1.3"]);
    expect(fake.webContents.debugger.sendCommandCalls).toEqual(["Log.enable", "Runtime.enable"]);

    for (const listener of fake.webContents.debugger.messageListeners) {
      listener({}, "Runtime.exceptionThrown", {
        exceptionDetails: { exception: { description: "TypeError: boom" }, text: "Uncaught" },
      });
      listener({}, "Runtime.consoleAPICalled", { type: "error" }); // unrelated CDP event — ignored
    }

    expect(messages).toEqual([{ level: "pageerror", message: "TypeError: boom" }]);
  });

  it("detaches after Runtime enable fails so the debugger can reattach", async () => {
    failRuntimeEnable = true;
    const win = createElectronPreviewWindow({ previewId: "enable-failure" });
    const dbg = latestWindow().webContents.debugger;
    await vi.waitFor(() => expect(dbg.detachCalls).toBe(1));
    failRuntimeEnable = false;
    expect(win.webContents.cdp!.ensureAttached()).toBe(true);
    expect(dbg.attachCalls).toHaveLength(2);
  });

  it("detaches the debugger when the window closes", () => {
    const win = createElectronPreviewWindow({ previewId: "p8" });
    const fake = latestWindow();
    win.destroy();
    expect(fake.webContents.debugger.detachCalls).toBe(1);
  });
});

describe("createElectronPreviewWindow — passthrough methods", () => {
  it("loadURL/isDestroyed/executeJavaScript/capturePage/setBackgroundThrottling delegate to the real webContents", async () => {
    const win = createElectronPreviewWindow({ previewId: "p9" });
    const fake = latestWindow();

    await win.webContents.loadURL("file:///a.html");
    expect(fake.webContents.loadURLCalls).toEqual(["file:///a.html"]);

    expect(win.webContents.isDestroyed()).toBe(false);
    fake.webContents.destroyedFlag = true;
    expect(win.webContents.isDestroyed()).toBe(true);

    await win.webContents.executeJavaScript("1+1");
    expect(fake.webContents.executeJavaScriptCalls).toEqual(["1+1"]);

    win.webContents.setBackgroundThrottling(false);
    expect(fake.webContents.backgroundThrottlingCalls).toEqual([false]);

    const image = await win.webContents.capturePage();
    expect(image.getSize()).toEqual({ width: 42, height: 24 });
    expect(image.isEmpty()).toBe(false);
    expect(image.toPNG().toString()).toBe("png-bytes");
  });

  it("show/showInactive/destroy/isDestroyed/onClosed delegate to the real window", () => {
    const win = createElectronPreviewWindow({ previewId: "p10" });
    const fake = latestWindow();
    const closedSpy = vi.fn();
    win.onClosed(closedSpy);

    win.show();
    expect(fake.shown).toBe(true);
    win.showInactive();
    expect(fake.shownInactive).toBe(true);
    expect(win.isDestroyed()).toBe(false);

    win.destroy();
    expect(fake.destroyed).toBe(true);
    expect(win.isDestroyed()).toBe(true);
    expect(closedSpy).toHaveBeenCalled();
  });
});


describe("createElectronPreviewWindow — request gate (cut §1.1/F2)", () => {
  it("registers onBeforeRequest on the window's session webRequest with NO filter argument", () => {
    const win = createElectronPreviewWindow({ previewId: "gate-a" });
    const fake = latestWindow();
    win.webContents.setRequestGate(async () => true);
    expect(fake.webContents.onBeforeRequestCalls).toHaveLength(1);
    // A single argument (the listener) — no WebRequestFilter object precedes it.
    expect(fake.webContents.onBeforeRequestCalls[0]).toHaveLength(1);
  });

  it("deny path calls callback({cancel:true})", async () => {
    const win = createElectronPreviewWindow({ previewId: "gate-b" });
    const fake = latestWindow();
    win.webContents.setRequestGate(async () => false);
    const callback = vi.fn();
    fake.webContents.fireBeforeRequest({ url: "https://evil.example/", resourceType: "xhr" }, callback);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith({ cancel: true });
  });

  it("allow path calls callback({cancel:false})", async () => {
    const win = createElectronPreviewWindow({ previewId: "gate-c" });
    const fake = latestWindow();
    win.webContents.setRequestGate(async () => true);
    const callback = vi.fn();
    fake.webContents.fireBeforeRequest({ url: "https://a.tld/", resourceType: "mainFrame" }, callback);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith({ cancel: false });
  });

  it("gate rejection/throw cancels the request — the Electron callback is always answered", async () => {
    const win = createElectronPreviewWindow({ previewId: "gate-d" });
    const fake = latestWindow();
    win.webContents.setRequestGate(() => Promise.reject(new Error("gate exploded")));
    const callback = vi.fn();
    fake.webContents.fireBeforeRequest({ url: "https://a.tld/", resourceType: "xhr" }, callback);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith({ cancel: true });
  });
});

describe("createElectronPreviewWindow — will-download policy (deny-by-default)", () => {
  it("registers session.on(will-download) on the preview's own session (accumulating, not single-slot)", () => {
    const win = createElectronPreviewWindow({ previewId: "dl-a" });
    const fake = latestWindow();
    win.webContents.onWillDownload(() => {});
    expect(fake.webContents.willDownloadHandlers).toHaveLength(1);
    // Session-scoped: the handler lives on this preview's session, and a second
    // wiring ACCUMULATES (mirrors `session.on` — the host epoch-guards stale ones).
    win.webContents.onWillDownload(() => {});
    expect(fake.webContents.willDownloadHandlers).toHaveLength(2);
  });

  it("maps url/filename from item.getURL()/getFilename(); cancel() prevents the default save flow; saveTo() sets the host-chosen path", () => {
    const win = createElectronPreviewWindow({ previewId: "dl-b" });
    const fake = latestWindow();
    let seen: { url: string; filename: string } | undefined;
    win.webContents.onWillDownload((download, control) => {
      seen = download;
      control.cancel();
    });
    const item = makeDownloadItem("https://example.com/report.pdf", "report.pdf");
    expect(fake.webContents.fireWillDownload(item)).toBe(true); // event.preventDefault() ran -> no dialog, no file
    expect(seen).toEqual({ url: "https://example.com/report.pdf", filename: "report.pdf" });
    expect(item.savePaths).toEqual([]);
  });

  it("saveTo(path) routes to item.setSavePath and never preventDefault on its own", () => {
    const win = createElectronPreviewWindow({ previewId: "dl-c" });
    const fake = latestWindow();
    win.webContents.onWillDownload((_download, control) => {
      control.saveTo("/host/chosen/report.pdf");
    });
    const item = makeDownloadItem("blob:https://example.com/8f2e", "blob.bin");
    expect(fake.webContents.fireWillDownload(item)).toBe(false); // no preventDefault — the save proceeds
    expect(item.savePaths).toEqual(["/host/chosen/report.pdf"]);
  });

  it("unregisters the session listener on window close (registerCleanup), even when the contents is already destroyed", () => {
    const win = createElectronPreviewWindow({ previewId: "dl-d" });
    const fake = latestWindow();
    win.webContents.onWillDownload(() => {});
    expect(fake.webContents.willDownloadHandlers).toHaveLength(1);
    // The adapter registered cleanup via win.once("closed", ...) — closing removes ours.
    fake.emit("closed");
    expect(fake.webContents.willDownloadHandlers).toHaveLength(0);

    // The per-preview session outlives the webContents across transfers: removal
    // must not depend on wc liveness, or repeated transfers accumulate dead listeners.
    const win2 = createElectronPreviewWindow({ previewId: "dl-e" });
    const fake2 = latestWindow();
    win2.webContents.onWillDownload(() => {});
    fake2.webContents.destroyedFlag = true;
    fake2.emit("closed");
    expect(fake2.webContents.willDownloadHandlers).toHaveLength(0);
  });
});

describe("createElectronPreviewWindow — redirect gate + WebRTC hardening (cut §1.2/F1, §1.1/F2)", () => {
  it("subscribes to will-redirect and plumbs preventDefault through", () => {
    const win = createElectronPreviewWindow({ previewId: "redir-a" });
    const fake = latestWindow();
    const redirectSpy = vi.fn();
    win.webContents.onWillRedirect(redirectSpy);

    let prevented = false;
    fake.webContents.emit("will-redirect", {
      url: "https://evil.example/",
      preventDefault: () => (prevented = true),
    });

    expect(redirectSpy).toHaveBeenCalledWith("https://evil.example/", expect.any(Function));
    const [, preventDefaultArg] = redirectSpy.mock.calls[0]!;
    preventDefaultArg();
    expect(prevented).toBe(true);
  });

  it("calls setWebRTCIPHandlingPolicy('disable_non_proxied_udp') at construction", () => {
    createElectronPreviewWindow({ previewId: "webrtc-a" });
    const fake = latestWindow();
    expect(fake.webContents.webRTCIPHandlingPolicyCalls).toEqual(["disable_non_proxied_udp"]);
  });
});

describe("createElectronPreviewWindow — navigation history (D14, panel-track CUT.md §2.2/§3 96-P3)", () => {
  it("getNavigationHistory maps to navigationHistory.getAllEntries()/getActiveIndex()", () => {
    const win = createElectronPreviewWindow({ previewId: "nav-a" });
    const fake = latestWindow();
    fake.webContents.navigationHistory.entries = [
      { url: "https://a.example/", title: "A" },
      { url: "https://a.example/b", title: "B" },
    ];
    fake.webContents.navigationHistory.activeIndex = 1;

    expect(win.webContents.getNavigationHistory()).toEqual({
      entries: [
        { url: "https://a.example/", title: "A" },
        { url: "https://a.example/b", title: "B" },
      ],
      index: 1,
    });
  });

});

describe("createElectronPreviewWindow — console/CDP string slicing (cut §1.3/F3)", () => {
  it("slices a console-message string to RING_MAX_MSG_CHARS before the listener", () => {
    failInitialAttach = true;
    const win = createElectronPreviewWindow({ previewId: "slice-a" });
    failInitialAttach = false;
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));

    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "info", message: "x".repeat(2000) });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toHaveLength(RING_MAX_MSG_CHARS);
  });

  it("slices a CDP exceptionDetails description to RING_MAX_MSG_CHARS before the listener", () => {
    const win = createElectronPreviewWindow({ previewId: "slice-b" });
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((level, message) => {
      if (level === "pageerror") messages.push(message);
    });

    for (const listener of fake.webContents.debugger.messageListeners) {
      listener({}, "Runtime.exceptionThrown", {
        exceptionDetails: { exception: { description: "E".repeat(2000) } },
      });
    }

    expect(messages).toHaveLength(1);
    expect(messages[0]).toHaveLength(RING_MAX_MSG_CHARS);
  });
});

describe("createElectronPanelView — WebContentsView construction (panel-track CUT.md §2.2/§3 96-P1)", () => {
  it("constructs WebContentsView with the frozen webPreferences + a partition unique per previewId (byte-identical to the window adapter, D2)", () => {
    const win = new FakeMainWindow();
    createElectronPanelView({ previewId: "panel-a" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();
    expect(view.opts.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "preview-panel-a",
    });
    expect(view.opts.webPreferences).not.toHaveProperty("preload");
  });

  it("gives every panel its own partition, keyed by previewId", () => {
    const win = new FakeMainWindow();
    createElectronPanelView({ previewId: "alpha" }, { getWindow: () => win as unknown as BrowserWindow });
    createElectronPanelView({ previewId: "beta" }, { getWindow: () => win as unknown as BrowserWindow });
    const [a, b] = createdPanelViews.slice(-2);
    expect(a!.opts.webPreferences?.partition).toBe("preview-alpha");
    expect(b!.opts.webPreferences?.partition).toBe("preview-beta");
    expect(a!.opts.webPreferences?.partition).not.toBe(b!.opts.webPreferences?.partition);
  });

  it("addChildView on the main window's contentView", () => {
    const win = new FakeMainWindow();
    createElectronPanelView({ previewId: "panel-b" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();
    expect(win.contentView.addChildViewCalls).toEqual([view]);
  });

  it("is created hidden (D6 no-flash)", () => {
    const win = new FakeMainWindow();
    createElectronPanelView({ previewId: "panel-c" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();
    expect(view.visibleCalls).toEqual([false]);
  });

  it("show()/showInactive() both map to setVisible(true)", () => {
    const win = new FakeMainWindow();
    const panel = createElectronPanelView({ previewId: "panel-d" }, { getWindow: () => win as unknown as BrowserWindow });
    panel.show();
    panel.showInactive();
    const view = latestPanelView();
    expect(view.visibleCalls).toEqual([false, true, true]);
  });

  it("setBounds/setVisible delegate to the real view", () => {
    const win = new FakeMainWindow();
    const panel = createElectronPanelView({ previewId: "panel-e" }, { getWindow: () => win as unknown as BrowserWindow });
    panel.setBounds({ x: 1, y: 2, width: 300, height: 400 });
    panel.setVisible(true);
    const view = latestPanelView();
    expect(view.boundsCalls).toEqual([{ x: 1, y: 2, width: 300, height: 400 }]);
    expect(view.visibleCalls).toEqual([false, true]);
  });

  it("shares the SAME wrapWebContents mapping as the window adapter — setWindowOpenHandler/setPermissionRequestHandler/setPermissionCheckHandler/setDevicePermissionHandler/setDisplayMediaRequestHandler/setRequestGate all wired", () => {
    const win = new FakeMainWindow();
    const panel = createElectronPanelView({ previewId: "panel-f" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();

    const handler = (): { action: "deny" } => ({ action: "deny" });
    panel.webContents.setWindowOpenHandler(handler);
    expect(view.webContents.windowOpenHandler).toBe(handler);
    expect(view.webContents.windowOpenHandler?.({ url: "https://evil.example" })).toEqual({ action: "deny" });

    const permHandler = vi.fn((_permission: string, callback: (granted: boolean) => void) => callback(false));
    panel.webContents.setPermissionRequestHandler(permHandler);
    const granted = vi.fn();
    view.webContents.permissionRequestHandler?.({}, "camera", granted);
    expect(permHandler).toHaveBeenCalledWith("camera", expect.any(Function));
    expect(granted).toHaveBeenCalledWith(false);

    const checkHandler = vi.fn((_permission: string, _requestingOrigin: string) => false);
    panel.webContents.setPermissionCheckHandler(checkHandler);
    const denied = view.webContents.permissionCheckHandler?.(null, "camera", "https://evil.example", {});
    expect(checkHandler).toHaveBeenCalledWith("camera", "https://evil.example");
    expect(denied).toBe(false);

    const deviceHandler = vi.fn(() => false);
    panel.webContents.setDevicePermissionHandler(deviceHandler);
    expect(view.webContents.devicePermissionHandler).toBeTypeOf("function");
    expect(view.webContents.devicePermissionHandler?.({ deviceType: "usb" })).toBe(false);

    const streams = vi.fn();
    panel.webContents.setDisplayMediaRequestHandler((callback) => callback({}));
    view.webContents.displayMediaRequestHandler?.({}, streams);
    expect(streams).toHaveBeenCalledWith({});

    panel.webContents.setRequestGate(async () => true);
    expect(view.webContents.onBeforeRequestCalls).toHaveLength(1);
    // A single argument (the listener) — no WebRequestFilter object precedes it (cut §1.1/F2, same as the window adapter).
    expect(view.webContents.onBeforeRequestCalls[0]).toHaveLength(1);
  });

  it("destroy() -> removeChildView + wc.close() + synthesized onClosed exactly once + CDP cleanup ran", () => {
    const win = new FakeMainWindow();
    const panel = createElectronPanelView({ previewId: "panel-g" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();
    const closedSpy = vi.fn();
    panel.onClosed(closedSpy);

    // CDP attached at construction time (shared wrapWebContents, D3).
    expect(view.webContents.debugger.attachCalls).toEqual(["1.3"]);

    panel.destroy();

    expect(win.contentView.removeChildViewCalls).toEqual([view]);
    expect(view.webContents.closeCalls).toBe(1);
    expect(view.webContents.debugger.detachCalls).toBe(1); // CDP cleanup ran
    expect(closedSpy).toHaveBeenCalledTimes(1);
    expect(panel.isDestroyed()).toBe(true);

    // Idempotent — a second destroy() must not double-fire onClosed/close/detach.
    panel.destroy();
    expect(closedSpy).toHaveBeenCalledTimes(1);
    expect(view.webContents.closeCalls).toBe(1);
    expect(view.webContents.debugger.detachCalls).toBe(1);
  });

  it("destroy() is safe when the main window is already gone (null)", () => {
    const panel = createElectronPanelView({ previewId: "panel-h" }, { getWindow: () => null });
    expect(() => panel.destroy()).not.toThrow();
    expect(panel.isDestroyed()).toBe(true);
  });

  it("shares getNavigationHistory via the SAME wrapWebContents mapping as the window adapter (D14, 96-P3)", async () => {
    const win = new FakeMainWindow();
    const panel = createElectronPanelView({ previewId: "panel-i" }, { getWindow: () => win as unknown as BrowserWindow });
    const view = latestPanelView();
    view.webContents.navigationHistory.entries = [{ url: "file:///a.html", title: "A" }];
    view.webContents.navigationHistory.activeIndex = 0;

    expect(panel.webContents.getNavigationHistory()).toEqual({
      entries: [{ url: "file:///a.html", title: "A" }],
      index: 0,
    });

  });
});

/**
 * stage 4 : preview windows open
 * always-on-top, and `wrapWebContents` maps the live-reload `reload()` onto
 * the real webContents. The frozen security webPreferences/partition stay
 * byte-identical (pinned again here — an alwaysOnTop addition must not
 * disturb them).
 */
describe("createElectronPreviewWindow — stage 4", () => {
  it("constructs the window with alwaysOnTop: true", () => {
    createElectronPreviewWindow({ previewId: "aot-1" });
    const win = latestWindow();
    expect(win.opts.alwaysOnTop).toBe(true);
  });

  it("wrapWebContents maps reload() to the real webContents reload (exactly one call)", async () => {
    const win = createElectronPreviewWindow({ previewId: "reload-1" });
    const fake = latestWindow();
    expect(fake.webContents.reloadCalls).toBe(0);
    await win.webContents.reload();
    expect(fake.webContents.reloadCalls).toBe(1);
  });

  it("regression pin: the frozen triple + partition unchanged alongside alwaysOnTop", () => {
    createElectronPreviewWindow({ previewId: "aot-pin" });
    expect(latestPanelView().opts.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "preview-aot-pin",
    });
    expect(latestPanelView().opts.webPreferences).not.toHaveProperty("preload");
  });
});

describe("createElectronPreviewWindow — browser-control CDP access (Phase A)", () => {
  // Test 35
  it("cdp.send rejects with 'debugger unavailable' when the attach fails, and re-attaches after a detach event", async () => {
    const win = createElectronPreviewWindow({ previewId: "cdp-1" });
    const fake = latestWindow();
    const dbg = fake.webContents.debugger;
    expect(dbg.attachCalls).toEqual(["1.3"]);

    dbg.emit("detach");
    dbg.attachThrows = true;
    await expect(win.webContents.cdp.send("Page.enable")).rejects.toThrow(/debugger unavailable/);
    expect(win.webContents.cdp.ensureAttached()).toBe(false);

    dbg.attachThrows = false;
    expect(win.webContents.cdp.ensureAttached()).toBe(true);
    expect(dbg.attachCalls).toEqual(["1.3", "1.3"]);
    await win.webContents.cdp.send("DOM.enable");
    expect(dbg.sendCommandCalls).toContain("DOM.enable");
  });

  it("the existing pageerror capture still works and the debugger is attached exactly once", () => {
    const win = createElectronPreviewWindow({ previewId: "cdp-2" });
    const fake = latestWindow();
    const messages: Array<{ level: string; message: string }> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push({ level, message }));
    win.webContents.cdp.ensureAttached();
    expect(fake.webContents.debugger.attachCalls).toEqual(["1.3"]);
    for (const listener of fake.webContents.debugger.messageListeners) {
      listener({}, "Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught boom" } });
    }
    expect(messages).toEqual([{ level: "pageerror", message: "Uncaught boom" }]);
  });

  it("fans CDP events out to cdp.onEvent listeners", () => {
    const win = createElectronPreviewWindow({ previewId: "cdp-3" });
    const fake = latestWindow();
    const seen: string[] = [];
    win.webContents.cdp.onEvent((method) => seen.push(method));
    for (const listener of fake.webContents.debugger.messageListeners) {
      listener({}, "Page.frameNavigated", { frame: {} });
    }
    expect(seen).toEqual(["Page.frameNavigated"]);
  });

  it("a CDP command that never answers rejects after 10 seconds", async () => {
    vi.useFakeTimers();
    try {
      const win = createElectronPreviewWindow({ previewId: "cdp-4" });
      const fake = latestWindow();
      fake.webContents.debugger.hangSend = true;
      const pending = win.webContents.cdp.send("Page.enable");
      const assertion = expect(pending).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("goToOffset maps to navigationHistory.goToOffset", async () => {
    const win = createElectronPreviewWindow({ previewId: "cdp-5" });
    const fake = latestWindow();
    const calls: number[] = [];
    (fake.webContents.navigationHistory as unknown as { goToOffset: (n: number) => void }).goToOffset = (n) => calls.push(n);
    await win.webContents.goToOffset(-1);
    expect(calls).toEqual([-1]);
  });
});

describe("createElectronPreviewWindow — pop-out title and Return to AnyCode", () => {
  it("titles the window with the page title, falling back to the host, never the app name", () => {
    createElectronPreviewWindow({ previewId: "t1" });
    const fake = latestWindow();

    fake.webContents.pageUrl = "https://myriad-dev.incadawr.dev/online/reward-fx-lab.html";
    fake.webContents.emit("did-finish-load");
    expect(fake.title).toBe("myriad-dev.incadawr.dev");

    const event = { preventDefault: vi.fn() };
    fake.webContents.emit("page-title-updated", event, "Reward FX Lab");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(fake.title).toBe("Reward FX Lab");
  });

  it("offers Return to AnyCode through the right-click menu and the shortcut, both calling onRedock", () => {
    const onRedock = vi.fn();
    createElectronPreviewWindow({ previewId: "t2", onRedock });
    const fake = latestWindow();

    fake.webContents.emit("context-menu", {}, {});
    expect(popups.at(-1)!.map((item) => item.label)).toEqual(["Return to AnyCode"]);
    popups.at(-1)![0]!.click();
    expect(onRedock).toHaveBeenCalledTimes(1);

    const key = { preventDefault: vi.fn() };
    fake.webContents.emit("before-input-event", key, { type: "keyDown", key: "D", shift: true, meta: true, control: false });
    expect(key.preventDefault).toHaveBeenCalled();
    expect(onRedock).toHaveBeenCalledTimes(2);

    const other = { preventDefault: vi.fn() };
    fake.webContents.emit("before-input-event", other, { type: "keyDown", key: "d", shift: false, meta: true, control: false });
    expect(onRedock).toHaveBeenCalledTimes(2);
  });

  it("adds no Return affordances when the host passes no onRedock", () => {
    createElectronPreviewWindow({ previewId: "t3" });
    expect(latestWindow().webContents.listenerCount("context-menu")).toBe(0);
  });
});


describe("console argument formatting", () => {
  it("captures resource diagnostics from the CDP log domain", () => {
    const win = createElectronPreviewWindow({ previewId: "resource" });
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    fake.webContents.debugger.emit("message", "Log.entryAdded", { entry: { source: "network", level: "error", text: "Failed to load resource", timestamp: 123 } });
    expect(messages).toEqual(["Failed to load resource"]);
  });

  it("does not repeat replayed resource errors or exceptions after reattachment", async () => {
    const win = createElectronPreviewWindow({ previewId: "diagnostic-replay" });
    const dbg = latestWindow().webContents.debugger;
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    await Promise.resolve();
    const log = { entry: { source: "network", level: "error", text: "resource failed", timestamp: 10 } };
    const exception = { timestamp: 20, exceptionDetails: { exceptionId: 1, text: "uncaught" } };
    dbg.emit("message", "Log.entryAdded", log);
    dbg.emit("message", "Runtime.exceptionThrown", exception);
    dbg.emit("detach");
    win.webContents.cdp!.ensureAttached();
    dbg.emit("message", "Log.entryAdded", log);
    dbg.emit("message", "Runtime.exceptionThrown", exception);
    await Promise.resolve();
    dbg.emit("message", "Runtime.exceptionThrown", { ...exception, timestamp: 21 });
    expect(messages).toEqual(["resource failed", "uncaught", "uncaught"]);
  });

  it("reconciles detached exceptions once without hiding new or unrelated errors", async () => {
    const win = createElectronPreviewWindow({ previewId: "detached-exception" });
    const fake = latestWindow();
    const dbg = fake.webContents.debugger;
    const messages: Array<[string, string]> = [];
    win.webContents.onConsoleMessage((level, message) => messages.push([level, message]));
    await Promise.resolve();
    dbg.emit("detach");
    fake.webContents.emit("console-message", { level: "error", message: "Uncaught Error: offline" });
    win.webContents.cdp!.ensureAttached();
    const exception = { timestamp: 10, exceptionDetails: { exceptionId: 1, exception: { description: "Error: offline\n    at page.js:1" } } };
    dbg.emit("message", "Runtime.exceptionThrown", { timestamp: 9, exceptionDetails: { exceptionId: 2, text: "different" } });
    dbg.emit("message", "Runtime.exceptionThrown", exception);
    dbg.emit("message", "Runtime.exceptionThrown", { ...exception, timestamp: 11, exceptionDetails: { ...exception.exceptionDetails, exceptionId: 3 } });
    await Promise.resolve();
    dbg.emit("detach");
    win.webContents.cdp!.ensureAttached();
    dbg.emit("message", "Runtime.exceptionThrown", exception);
    await Promise.resolve();
    expect(messages).toEqual([
      ["error", "Uncaught Error: offline"], ["pageerror", "different"], ["pageerror", "Error: offline\n    at page.js:1"],
    ]);
  });

  it("replays detached object logs once despite flattened fallback text and changed object ids", async () => {
    const win = createElectronPreviewWindow({ previewId: "object-replay" });
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    await Promise.resolve();
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "warning", message: "object [object Object]" });
    expect(messages).toEqual(["object [object Object]"]);
    win.webContents.cdp!.ensureAttached();
    const args = [{ type: "string", value: "object" }, { type: "object", objectId: "new-id", preview: { properties: [{ name: "status", type: "number", value: "200" }] } }];
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { type: "warning", timestamp: 10, args });
    await Promise.resolve();
    expect(messages).toEqual(["object [object Object]"]);
    fake.webContents.debugger.emit("detach");
    win.webContents.cdp!.ensureAttached();
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { type: "warning", timestamp: 10, args: [args[0], { ...args[1], objectId: "another-id" }] });
    expect(messages).toEqual(["object [object Object]"]);
  });

  it("does not append replayed console events after reattachment", async () => {
    const win = createElectronPreviewWindow({ previewId: "replay" });
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    await Promise.resolve();
    const first = { type: "warning", timestamp: 10, args: [{ type: "string", value: "first" }] };
    const second = { type: "warning", timestamp: 20, args: [{ type: "string", value: "offline" }] };
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", first);
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "warning", message: "offline" });
    win.webContents.cdp!.ensureAttached();
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", first);
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", second);
    await Promise.resolve();
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { ...second, timestamp: 30 });
    expect(messages).toEqual(["first", "offline", "offline"]);
  });

  it("uses CDP and waits for replay after detach", async () => {
    const win = createElectronPreviewWindow({ previewId: "cdp-console" });
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    await Promise.resolve();
    fake.webContents.emit("console-message", { level: "warning", message: "duplicate" });
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { type: "warning", args: [{ type: "string", value: "hello" }] });
    fake.webContents.debugger.emit("detach");
    fake.webContents.emit("console-message", { level: "warning", message: "fallback" });
    expect(messages).toEqual(["hello", "fallback"]);
  });

  it("reconciles object warnings after an initial attach failure", async () => {
    failInitialAttach = true;
    const win = createElectronPreviewWindow({ previewId: "initial-failure" });
    failInitialAttach = false;
    const fake = latestWindow();
    const messages: string[] = [];
    win.webContents.onConsoleMessage((_level, message) => messages.push(message));
    fake.webContents.emit("console-message", { level: "warning", message: "object [object Object]" });
    fake.webContents.debugger.attachThrows = false;
    win.webContents.cdp!.ensureAttached();
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { type: "warning", timestamp: 10, args: [{ type: "string", value: "object" }, { type: "object", preview: { properties: [{ name: "status", type: "number", value: "200" }] } }] });
    await Promise.resolve();
    fake.webContents.debugger.emit("message", "Runtime.consoleAPICalled", { type: "warning", timestamp: 11, args: [{ type: "string", value: "later" }] });
    expect(messages).toEqual(["object [object Object]", "later"]);
  });
});

describe("live preview transfers", () => {
  it("moves the same view twice, unwires the retired shell and closes only on native close", () => {
    const main = new FakeMainWindow();
    const getWindow = () => main as unknown as BrowserWindow;
    const opts = { previewId: "moving", onRedock: vi.fn() };
    const adapter = createElectronPanelView(opts, { getWindow });
    const view = latestPanelView();
    const closed = vi.fn();
    adapter.onClosed(closed);
    adapter.setVisible(true);
    for (let i = 0; i < 2; i++) {
      expect(adapter.moveTo("window", opts)).toBe(adapter);
      const shell = latestWindow();
      expect(main.contentView.children).toEqual([]);
      expect(shell.contentView.children).toEqual([view]);
      expect(view.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 850, height: 610 });
      expect(view.webContents.listenerCount("before-input-event")).toBe(1);
      expect(adapter.moveTo("panel", opts)).toBe(adapter);
      expect(main.contentView.children).toEqual([view]);
      expect(view.visibleCalls.at(-1)).toBe(false);
      expect(shell.destroyed).toBe(true);
      expect(view.webContents.listenerCount("before-input-event")).toBe(0);
      expect(view.webContents.listenerCount("context-menu")).toBe(0);
      expect(view.webContents.closeCalls).toBe(0);
      expect(view.webContents.debugger.detachCalls).toBe(0);
      expect(closed).not.toHaveBeenCalled();
    }
    adapter.moveTo("window", opts);
    latestWindow().destroy();
    expect(view.webContents.closeCalls).toBe(1);
    expect(view.webContents.debugger.detachCalls).toBe(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("rolls back a failed dock without destroying the live pop-out", () => {
    const main = new FakeMainWindow();
    main.contentView.addChildView = () => { throw new Error("busy"); };
    const opts = { previewId: "rollback" };
    const adapter = createElectronPreviewWindow(opts, () => main as unknown as BrowserWindow);
    const shell = latestWindow();
    const view = latestPanelView();
    expect(() => adapter.moveTo("panel", opts)).toThrow("busy");
    expect(shell.destroyed).toBe(false);
    expect(shell.contentView.children).toEqual([view]);
    expect(view.visibleCalls.at(-1)).toBe(true);
    expect(view.webContents.closeCalls).toBe(0);
    adapter.destroy();
  });
});
