import type { BrowserWindow } from "electron";
import { createElectronPreviewWindow } from "./electron-adapter.js";
import type { CreateWindowOpts, PreviewPanelViewLike } from "./preview-host.js";

export interface PanelAdapterDeps {
  getWindow: () => BrowserWindow | null;
}

/** Start the same transferable view docked and hidden until the host lays it out. */
export function createElectronPanelView(opts: CreateWindowOpts, deps: PanelAdapterDeps): PreviewPanelViewLike {
  return createElectronPreviewWindow(opts, deps.getWindow, "panel");
}
