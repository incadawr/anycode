/** Tells the user that main's file access has stalled, and offers a restart (never automatic). */

export interface FsStallNoticeOptions {
  type: "warning";
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: true;
  signal: AbortSignal;
}

const RESTART = 1;
const text = {
  type: "warning" as const,
  title: "AnyCode can't read or write files",
  message: "The AnyCode main process has stopped getting answers from the file system. Saving settings, opening sessions and sending through the Sessions API may not work. Restarting may clear this.",
  detail: "Sessions that are already running can continue for now. A restart stops them: current turns end, saved history is kept, and you can reopen the sessions from the sidebar. If a disk or network folder is disconnected, reconnect it first.",
  buttons: ["Not now", "Restart AnyCode"],
  defaultId: 0,
  cancelId: 0,
  noLink: true as const,
};

export function createFsStallNotice<W extends { isDestroyed(): boolean }>(deps: {
  /** The dialog needs a parent: without one macOS shows a blocking modal. */
  window: () => W | null;
  showMessageBox: (window: W, options: FsStallNoticeOptions) => Promise<{ response: number }>;
  quitting: () => boolean;
  relaunch: (options?: { execPath: string }) => void;
  quit: () => void;
  updatePending: () => boolean;
  /** An install on this quit would start the new version or installer while the stalled process still holds its port and hosts. */
  postponeUpdate: () => void;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}) {
  let current: AbortController | undefined;
  return {
    /** Once per stall: does nothing again until `dismiss`. */
    show(): void {
      if (current) return;
      const window = deps.window();
      if (!window || window.isDestroyed() || deps.quitting()) return;
      const controller = current = new AbortController();
      const detail = deps.updatePending() ? `${text.detail} The downloaded update will not be installed during this restart.` : text.detail;
      void deps.showMessageBox(window, { ...text, detail, signal: controller.signal }).then(({ response }) => {
        if (response !== RESTART || controller.signal.aborted || deps.quitting()) return;
        deps.postponeUpdate();
        // An AppImage runs from a temporary mount; restart the image itself.
        const appImage = deps.platform === "linux" ? deps.env.APPIMAGE : undefined;
        deps.relaunch(appImage ? { execPath: appImage } : undefined);
        deps.quit();
      }).catch(error => console.error("[main] file access notice failed", error));
    },
    /** On recovery and on quit. */
    dismiss(): void {
      current?.abort();
      current = undefined;
    },
  };
}
