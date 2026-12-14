/**
 * Electron preview adapter. Both hosts own the same sandboxed WebContentsView
 * for the page's entire lifetime. Only the native window around it is transient.
 *
 * Console/pageerror capture: Electron's public `console-message` webContents
 * event reports BOTH `console.error()` calls AND uncaught exceptions at the
 * same `"error"` level — it cannot distinguish them. Chromium's own DevTools
 * protocol can: `Runtime.consoleAPICalled` vs `Runtime.exceptionThrown` are
 * separate CDP events. Attaching `webContents.debugger` and listening for
 * `Runtime.exceptionThrown` gets the real distinction the `PreviewConsoleEntry`
 * contract (`"pageerror"` as its own level) needs, WITHOUT a preload script —
 * the "no preload" security invariant (preview-host.ts's header) stays intact.
 *
 * Wave-1 security fix cut additions (night-track wave1-security-fix-cut.md
 * §1.1/§1.2/§1.3): `setRequestGate` maps to `session.webRequest.onBeforeRequest`
 * registered with NO url filter (the keystone F2 fix — it must see every
 * resource type, not a pattern-matched subset); `onWillRedirect` maps to
 * `will-redirect` (F1's belt-and-braces layer); `setWebRTCIPHandlingPolicy`
 * closes the STUN/UDP exfil channel `onBeforeRequest` cannot see; both
 * console-message and CDP exception strings are sliced to `RING_MAX_MSG_CHARS`
 * BEFORE they ever reach preview-host.ts (F3) — the size bound this module
 * enforces is defense-in-depth on top of preview-host.ts's own re-slice.
 *
 */

import { BaseWindow, Menu, WebContentsView, type BrowserWindow, type NativeImage, type WebContents } from "electron";
import { formatConsoleArguments, type RemotePreview } from "./console-format.js";
import type { PreviewConsoleEntry } from "../../shared/preview.js";
import { isReturnShortcut, popoutTitle, returnMenuTemplate } from "./popout.js";
import {
  RING_MAX_MSG_CHARS,
  type CreateWindowOpts,
  type PreviewCapturedImage,
  type PreviewWebContentsLike,
  type PreviewPanelViewLike,
} from "./preview-host.js";

/** Exported: md-window-adapter.ts (M3) reuses the SAME default preview-window sizing for the md-preview window (CUT.md M3 scope: "match electron-adapter.ts's preview-window conventions"). */
export const DEFAULT_WIDTH = 1100;
export const DEFAULT_HEIGHT = 800;
/** CDP protocol version for `webContents.debugger.attach` (pageerror capture). */
const DEBUGGER_PROTOCOL_VERSION = "1.3";

function classifyConsoleLevel(level: "info" | "warning" | "error" | "debug"): PreviewConsoleEntry["level"] {
  if (level === "error") return "error";
  if (level === "warning") return "warn";
  return "log"; // "info" | "debug"
}

/**
 * Electron's OWN security warnings are not the page's console output. In a dev
 * build Electron writes them into the same `console-message` channel with a
 * literal `%c` formatting marker at the very START of the string
 * ("%cElectron Security Warning (…)") and at the warning level; fed through as
 * preview-console rows they looked like the page logging a warning and put raw
 * console text into the conversation. They say nothing about the user's
 * document, so they are dropped at capture time — the page's real warnings keep
 * flowing, including a page message that merely QUOTES the phrase (in the
 * middle of a warning, or inside a page error), which is the page's own
 * diagnostic output. Exported for the adapter's own wiring test.
 */
export const ELECTRON_INTERNAL_WARNING_PREFIX = "%cElectron Security Warning";

export function isElectronInternalWarning(message: string, level?: string): boolean {
  if (level !== undefined && level !== "warning") {
    return false;
  }
  return message.startsWith(ELECTRON_INTERNAL_WARNING_PREFIX);
}

/** Exported: md-window-adapter.ts (M3) reuses this for the md-preview window's own `capturePage()` — same `PreviewCapturedImage` wrapping, zero duplication. */
export function wrapCapturedImage(image: NativeImage): PreviewCapturedImage {
  return {
    toPNG: () => image.toPNG(),
    getSize: () => image.getSize(),
    isEmpty: () => image.isEmpty(),
  };
}

/** a CDP command that never answers must not hang a tool past its own timeout. */
export const CDP_SEND_TIMEOUT_MS = 10_000;

function withCdpTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP command timed out")), CDP_SEND_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Adapts one real `Electron.WebContents` onto `PreviewWebContentsLike` (D3):
 * shared verbatim by the window adapter (`createElectronPreviewWindow`,
 * below) and the panel adapter (`panel-adapter.ts`'s `createElectronPanelView`)
 * — the ONE place the security event wiring is mapped onto real Electron, for
 * either container. `onConsoleMessage` is settable exactly once by
 * `preview-host.ts`'s wiring (right after construction) — a single mutable
 * closure variable feeds BOTH the CDP pageerror capture (attached here,
 * before the caller ever calls `onConsoleMessage`) and the ordinary
 * `console-message` listener, so a pageerror is never lost to a
 * registration-order race.
 */
export function wrapWebContents(wc: WebContents, registerCleanup: (fn: () => void) => void): PreviewWebContentsLike {
  let consoleListener: (level: PreviewConsoleEntry["level"], message: string) => void = () => {};
  // ONE debugger message handler fans CDP events out to the
  // browser-control driver; the pageerror logic above stays first and unchanged.
  const cdpListeners: Array<(method: string, params: unknown) => void> = [];
  let attached = false;
  let messageWired = false;
  const seenLogEntries = new Set<string>();
  const consoleHistory: string[] = [];
  const exceptionHistory: string[] = [];
  let exceptionReplayCounts = new Map<string, number>();
  let replayCounts = new Map<string, number>();
  let attachGeneration = 0;
  const detachedMessages: Array<{ level: PreviewConsoleEntry["level"]; message: string }> = [];
  const exceptionText = (message: string): string => message.split("\n", 1)[0]!.replace(/^Uncaught (?:\(in promise\) )?/, "");
  let replaying = false;

  // Kills the common STUN/UDP exfil path that `onBeforeRequest` cannot see
  // (cut §1.1/F2, "one cheap adapter hardening that IS in scope"); the
  // TURN-over-TCP edge is a recorded residual (R2), not closed here.
  wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");

  const wireMessages = (): void => {
    if (messageWired) {
      return;
    }
    messageWired = true;
    wc.debugger.on("message", (_event, method, params) => {
      if (method === "Log.entryAdded") {
        const entry = (params as { entry?: { source?: string; level?: string; text?: string; timestamp?: number; url?: string; lineNumber?: number } }).entry;
        if (entry?.text && entry.source !== "javascript") {
          const key = JSON.stringify([entry.source, entry.level, entry.text, entry.timestamp, entry.url, entry.lineNumber]);
          if (!seenLogEntries.has(key)) {
            seenLogEntries.add(key);
            if (seenLogEntries.size > 1000) seenLogEntries.delete(seenLogEntries.values().next().value!);
            consoleListener(entry.level === "error" ? "error" : entry.level === "warning" ? "warn" : "log", entry.text.slice(0, RING_MAX_MSG_CHARS));
          }
        }
      }
      if (method === "Runtime.exceptionThrown") {
        const event = params as { timestamp?: number; exceptionDetails?: { exceptionId?: number; executionContextId?: number; exception?: { description?: string }; text?: string } };
        const details = event.exceptionDetails;
        const key = event.timestamp === undefined ? undefined : JSON.stringify([event.timestamp, details?.exceptionId, details?.executionContextId]);
        const remaining = key === undefined ? 0 : (exceptionReplayCounts.get(key) ?? 0);
        const seen = replaying && remaining > 0;
        if (seen && key !== undefined) exceptionReplayCounts.set(key, remaining - 1);
        if (!seen && key !== undefined) {
          exceptionHistory.push(key);
          if (exceptionHistory.length > 1000) exceptionHistory.shift();
        }
        const message = (details?.exception?.description ?? details?.text ?? "uncaught exception").slice(
          0,
          RING_MAX_MSG_CHARS,
        );
        const fallbackIndex = replaying && !seen
          ? detachedMessages.findIndex((item) => item.level === "error" && exceptionText(item.message) === exceptionText(message)) : -1;
        if (fallbackIndex >= 0) detachedMessages.splice(fallbackIndex, 1);
        if (!seen && fallbackIndex < 0) consoleListener("pageerror", message);
      }
      if (method === "Runtime.consoleAPICalled") {
        const call = params as { type?: string; args?: RemotePreview[]; timestamp?: number; executionContextId?: number; stackTrace?: unknown };
        if (call.args) {
          const level = call.type === "warning" ? "warn" : call.type === "error" || call.type === "assert" ? "error" : "log";
          const message = formatConsoleArguments(call.args);
          const key = call.timestamp === undefined ? undefined : JSON.stringify([call.timestamp, call.executionContextId, call.type, call.stackTrace]);
          const remaining = key === undefined ? 0 : (replayCounts.get(key) ?? 0);
          const seen = replaying && remaining > 0;
          if (seen && key !== undefined) replayCounts.set(key, remaining - 1);
          if (!seen && key !== undefined) {
            consoleHistory.push(key);
            if (consoleHistory.length > 1000) consoleHistory.shift();
          }
          const fallbackIndex = replaying && !seen && !isElectronInternalWarning(message, call.type)
            ? detachedMessages.findIndex((item) => item.level === level) : -1;
          if (fallbackIndex >= 0) detachedMessages.splice(fallbackIndex, 1);
          if (!seen && fallbackIndex < 0 && !isElectronInternalWarning(message, call.type)) consoleListener(level, message);
        }
      }
      for (const listener of cdpListeners) {
        try {
          listener(method, params);
        } catch {
          // A control-driver listener must never break pageerror capture.
        }
      }
    });
  };

  /** Attaches the debugger once (idempotent while attached); never throws. */
  const attachDebugger = (): boolean => {
    if (attached) {
      return true;
    }
    try {
      wc.debugger.attach(DEBUGGER_PROTOCOL_VERSION);
    } catch {
      return false;
    }
    attached = true;
    const generation = ++attachGeneration;
    replayCounts = new Map();
    for (const key of consoleHistory) replayCounts.set(key, (replayCounts.get(key) ?? 0) + 1);
    exceptionReplayCounts = new Map();
    for (const key of exceptionHistory) exceptionReplayCounts.set(key, (exceptionReplayCounts.get(key) ?? 0) + 1);
    wireMessages();
    wc.debugger.sendCommand("Log.enable").catch(() => {});
    replaying = true;
    wc.debugger.sendCommand("Runtime.enable").then(() => {
      if (generation !== attachGeneration) return;
      replaying = false;
      replayCounts.clear();
      exceptionReplayCounts.clear();
      detachedMessages.length = 0;
    }).catch((error: unknown) => {
      if (generation !== attachGeneration) return;
      replaying = false;
      attached = false;
      try {
        wc.debugger.detach();
      } catch {
        // The debugger may already have detached.
      }
      console.warn("[preview] failed to enable CDP Runtime domain", error);
    });
    return true;
  };

  // DevTools (or a crashed page process) can detach us at any time; the next
  // CDP use re-attaches (ensureAttached below).
  wc.debugger.on("detach", () => {
    attachGeneration += 1;
    attached = false;
  });

  if (attachDebugger()) {
    registerCleanup(() => {
      try {
        wc.debugger.detach();
      } catch {
        // Already detached (e.g. DevTools attached to the same target instead).
      }
    });
  } else {
    console.warn("[preview] debugger attach failed; pageerror capture degraded to console-message only");
  }
  wc.on("console-message", (event) => {
    // Runtime replays detached messages; reconcile them by occurrence on reattach.
    if (attached) return;
    // Electron's own security warning is not a page console message (see
    // isElectronInternalWarning) — never surface it in the transcript. The
    // check needs BOTH the message's own `%c` marker at the start and the
    // warning level, so a page warning/error that merely contains the phrase
    // still reaches the transcript.
    if (isElectronInternalWarning(event.message, event.level)) {
      return;
    }
    // Sliced BEFORE the listener (cut §1.3/F3) — the giant string still
    // arrives in main once (Chromium delivers it; unavoidable) but is never
    // re-serialized host-ward at size. preview-host.ts's own slice at
    // recordConsole-time stays as defense-in-depth.
    const level = classifyConsoleLevel(event.level);
    const message = event.message.slice(0, RING_MAX_MSG_CHARS);
    detachedMessages.push({ level, message });
    if (detachedMessages.length > 1000) detachedMessages.shift();
    consoleListener(level, message);
  });

  return {
    loadURL: (url) => wc.loadURL(url),
    // stage 4 (live-reload): reverts the page to its current
    // URL's on-disk bytes — the subsequent did-finish-load settles the
    // record "ready" exactly like an ordinary load (preview-host.ts's
    // scheduleLiveReload owns the debounce + status guards).
    reload: async () => {
      await wc.reload();
    },
    isDestroyed: () => wc.isDestroyed(),
    executeJavaScript: (script) => wc.executeJavaScript(script),
    capturePage: async () => wrapCapturedImage(await wc.capturePage()),
    setBackgroundThrottling: (enabled) => wc.setBackgroundThrottling(enabled),
    setWindowOpenHandler: (handler) => wc.setWindowOpenHandler(handler),
    setPermissionRequestHandler: (handler) => {
      // Session-scoped (Electron has no per-webContents permission handler); every
      // preview window gets its own partition (see createElectronPreviewWindow), so
      // this never touches the main app window's session.
      wc.session.setPermissionRequestHandler((_webContents, permission, callback) => handler(permission, callback));
    },
    onWillDownload: (listener) => {
      // Session-scoped (no per-webContents download event) on the preview's own
      // per-preview partition — never the main app window's session. Unlike the
      // single-slot webRequest/permission handlers, `session.on` ACCUMULATES
      // listeners, and a panel↔window transfer re-wires the same shared
      // session; the host epoch-guards its stale listeners, and the cleanup
      // below removes ours when the container goes away.
      const onWillDownload = (event: { preventDefault(): void }, item: Electron.DownloadItem): void => {
        listener(
          { url: item.getURL(), filename: item.getFilename() },
          { cancel: () => event.preventDefault(), saveTo: (path) => item.setSavePath(path) },
        );
      };
      // Captured before cleanup: the per-preview session OUTLIVES the
      // webContents across transfers, so removal must not depend on
      // wc liveness — a destroyed contents still needs its listener off
      // the shared session or repeated transfers accumulate dead ones.
      const session = wc.session;
      session.on("will-download", onWillDownload);
      registerCleanup(() => {
        session.removeListener("will-download", onWillDownload);
      });
    },
    // Same session-scoped scheme as above; the check path hands a null
    // webContents over for worker checks, and the deny policy ignores
    // webContents/frame/details entirely.
    setPermissionCheckHandler: (handler) => {
      wc.session.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
        handler(permission, requestingOrigin),
      );
    },
    setDevicePermissionHandler: (handler) => {
      wc.session.setDevicePermissionHandler(() => handler());
    },
    setDisplayMediaRequestHandler: (handler) => {
      wc.session.setDisplayMediaRequestHandler((_request, callback) =>
        // The seam's stream shape is deliberately Electron-free; the real
        // `Streams` payload passes through untouched (deny is `callback({})`).
        handler((streams) => callback(streams as Parameters<typeof callback>[0])),
      );
    },
    onDidFinishLoad: (listener) => {
      wc.on("did-finish-load", () => listener());
    },
    onDidFailLoad: (listener) => {
      // Electron's did-fail-load fires for subframe/subresource failures too
      // (isMainFrame=false); forward it so the host can ignore non-main-frame
      // failures instead of failing the whole preview.
      wc.on("did-fail-load", (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
        listener(errorCode, errorDescription, isMainFrame);
      });
    },
    onRenderProcessGone: (listener) => {
      wc.on("render-process-gone", (_event, details) => {
        listener(details.reason);
      });
    },
    onWillNavigate: (listener) => {
      wc.on("will-navigate", (event) => {
        listener(event.url, () => event.preventDefault());
      });
    },
    onWillRedirect: (listener) => {
      wc.on("will-redirect", (event) => {
        listener(event.url, () => event.preventDefault());
      });
    },
    onDidNavigate: (listener) => {
      wc.on("did-navigate", (_event, url) => {
        listener(url);
      });
    },
    onConsoleMessage: (listener) => {
      consoleListener = listener;
    },
    setRequestGate: (gate) => {
      // NO url filter (cut §1.1/F2): omitting it intercepts every scheme
      // incl. `file:`/`ws:` — `<all_urls>` pattern-matching is not relied on.
      wc.session.webRequest.onBeforeRequest((details, callback) => {
        gate({ url: details.url, resourceType: details.resourceType }).then(
          (allow) => callback({ cancel: !allow }),
          // Deny on gate rejection/throw; the Electron callback is ALWAYS answered.
          () => callback({ cancel: true }),
        );
      });
    },
    // D14 (96-P3): mapped verbatim to Electron 43's `navigationHistory` API —
    // asserted at typecheck (this file only compiles against the real
    // `electron.d.ts`), no runtime feature-sniff.
    getNavigationHistory: () => ({
      entries: wc.navigationHistory.getAllEntries().map((entry) => ({ url: entry.url, title: entry.title })),
      index: wc.navigationHistory.getActiveIndex(),
    }),
    // CDP access for the browser-control driver (main/preview/browser-control.ts).
    cdp: {
      send: (method, params) => {
        if (!attachDebugger()) {
          return Promise.reject(
            new Error("debugger unavailable (DevTools open on this preview, or the page process is gone)"),
          );
        }
        return withCdpTimeout(wc.debugger.sendCommand(method, params as object | undefined));
      },
      onEvent: (listener) => {
        cdpListeners.push(listener);
      },
      ensureAttached: () => attachDebugger(),
    },
    goToOffset: async (offset) => {
      wc.navigationHistory.goToOffset(offset);
    },
  };
}

/** A floating BaseWindow has no renderer of its own. Reparenting the child
 * preserves its JS heap, sessionStorage, navigation history and connections. */
export function createElectronPreviewWindow(
  opts: CreateWindowOpts,
  getMainWindow: () => BrowserWindow | null = () => null,
  initial: "window" | "panel" = "window",
): PreviewPanelViewLike {
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: `preview-${opts.previewId}`,
    },
  });
  const wc = view.webContents;
  const cleanups: Array<() => void> = [];
  const closed: Array<() => void> = [];
  let floating: BaseWindow | null = null;
  let parent: BaseWindow | null = null;
  let destroyed = false;
  let visible = false;

  function setVisible(value: boolean): void {
    view.setVisible(value);
    visible = value;
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    const shell = floating;
    floating = null;
    if (parent && !parent.isDestroyed()) parent.contentView.removeChildView(view);
    parent = null;
    for (const cleanup of cleanups) {
      try { cleanup(); } catch { /* The debugger may already be detached. */ }
    }
    if (!wc.isDestroyed()) wc.close();
    if (shell && !shell.isDestroyed()) shell.destroy();
    for (const listener of closed) listener();
  }

  const refreshTitle = (title?: string): void => {
    if (floating && !floating.isDestroyed()) {
      floating.setTitle(popoutTitle(title ?? wc.getTitle(), wc.getURL()));
    }
  };
  wc.on("page-title-updated", (event, title) => {
    event.preventDefault();
    refreshTitle(title);
  });
  wc.on("did-navigate", () => refreshTitle());
  wc.on("did-finish-load", () => refreshTitle());

  function fitToShell(shell: BaseWindow): void {
    const [width = 0, height = 0] = shell.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  }

  function createShell(options: CreateWindowOpts): BaseWindow {
    const { x, y, onRedock } = options;
    const shell = new BaseWindow({
      width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, alwaysOnTop: true, show: false,
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
    });
    const resize = (): void => {
      if (floating !== shell || shell.isDestroyed()) return;
      fitToShell(shell);
    };
    shell.on("resize", resize);
    shell.on("show", resize);
    shell.once("closed", () => {
      // Returning to the panel retires just the shell, never the active view.
      if (floating !== shell) return;
      floating = null;
      parent = null;
      destroy();
    });
    if (onRedock) {
      const template = returnMenuTemplate(() => { if (floating === shell) onRedock(); });
      if (process.platform !== "darwin") shell.setMenu(Menu.buildFromTemplate(template));
      const contextMenu = (): void => {
        if (floating === shell) Menu.buildFromTemplate(template).popup({ window: shell });
      };
      const shortcut = (event: Electron.Event, input: Electron.Input): void => {
        if (floating === shell && isReturnShortcut(input)) {
          event.preventDefault();
          onRedock();
        }
      };
      wc.on("context-menu", contextMenu);
      wc.on("before-input-event", shortcut);
      shell.once("closed", () => {
        wc.removeListener("context-menu", contextMenu);
        wc.removeListener("before-input-event", shortcut);
      });
    }
    return shell;
  }

  function attach(next: BaseWindow, popout: boolean): void {
    if (next.isDestroyed() || destroyed || wc.isDestroyed()) throw new Error("Preview window is unavailable");
    const previous = parent;
    const previousShell = floating;
    const wasVisible = visible;
    setVisible(false);
    try {
      if (previous && !previous.isDestroyed()) previous.contentView.removeChildView(view);
      next.contentView.addChildView(view);
    } catch (error) {
      if (popout) next.destroy();
      if (previous && !previous.isDestroyed()) previous.contentView.addChildView(view);
      setVisible(wasVisible);
      throw error;
    }
    parent = next;
    floating = popout ? next : null;
    if (previousShell && !previousShell.isDestroyed()) previousShell.destroy();
    if (popout) {
      fitToShell(next);
      setVisible(true);
      refreshTitle();
    }
    // Panel visibility is controlled solely by PreviewHost.applyPanel().
  }

  const adapter: PreviewPanelViewLike = {
    webContents: wrapWebContents(wc, (fn) => cleanups.push(fn)),
    isDestroyed: () => destroyed || wc.isDestroyed(),
    destroy,
    onClosed: (fn) => closed.push(fn),
    show: () => {
      if (floating) {
        floating.show();
        wc.focus();
      } else setVisible(true);
    },
    showInactive: () => floating ? floating.showInactive() : setVisible(true),
    setBounds: (bounds) => view.setBounds(bounds),
    setVisible,
    moveTo: (kind, options) => {
      if (destroyed || wc.isDestroyed()) throw new Error("Preview closed");
      const next = kind === "window" ? createShell(options) : getMainWindow();
      if (!next) throw new Error("Main window is unavailable");
      attach(next, kind === "window");
      return adapter;
    },
  };
  try {
    if (initial === "panel") {
      const main = getMainWindow();
      if (main) attach(main, false);
      else setVisible(false);
    } else {
      adapter.moveTo("window", opts);
      adapter.show();
    }
  } catch (error) {
    destroy();
    throw error;
  }
  return adapter;
}
