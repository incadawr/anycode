/**
 * Detects async fs in main that has stopped completing while the event loop still
 * runs (GitHub #140). It probes with a real async call and counts awake time
 * only. It never restarts anything: a slow or disconnected disk looks the same
 * and may recover.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

const TICK_MS = 5_000;
/** After the previous probe completed. */
const INTERVAL_MS = 60_000;
/** Awake time without an answer: first to a miss, then again to a declared stall. */
const WINDOW_MS = 30_000;
/** A longer gap between ticks means sleep or a blocked loop, not a silent fs. */
const MAX_TICK_GAP_MS = 10_000;

export type FsEventKind = "suspend" | "resume" | "hostSpawn" | "hostExit" | "scanStart" | "scanEnd";
const notes = new Map<FsEventKind, number>();
/** Remembers when something fs-relevant last happened, for the stall record. Memory only. */
export function noteFsEvent(kind: FsEventKind): void {
  notes.set(kind, Date.now());
}

export interface WatchdogFs {
  stat(path: string): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
  existsSync(path: string): boolean;
  rmdirSync(path: string): void;
  readdirSync(path: string): unknown[];
}
const nodeFs: WatchdogFs = { stat, mkdir: path => mkdir(path), existsSync, rmdirSync, readdirSync: path => readdirSync(path) };

interface Probe {
  startedAt: number;
  /** Awake time waited in the current window. */
  waited: number;
  /** Set at the first miss. */
  confirm?: { missedAt: number; poolCompleted: boolean };
}

export function createFsWatchdog(deps: {
  userData: string;
  logDir: string;
  /** Must reach the disk synchronously. */
  log: (line: string) => void;
  onStall: () => void;
  onRecover: () => void;
  /** Versions and counts for the stall record. No paths, names or message content. */
  describe: () => Record<string, unknown>;
  fs?: WatchdogFs;
  randomBytes?: (size: number, callback: () => void) => void;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => { unref?(): void };
  clearInterval?: (timer: never) => void;
}) {
  const fs = deps.fs ?? nodeFs;
  const now = deps.now ?? (() => Date.now());
  const randomBytes = deps.randomBytes ?? ((size, callback) => { nodeRandomBytes(size, () => callback()); });
  const marker = join(deps.logDir, `.fs-probe-${process.pid}`);
  let timer: { unref?(): void } | undefined;
  let probe: Probe | undefined;
  let lastTick = 0;
  let completedAt = 0;
  let lastGoodAt: number | undefined;
  let declared = false;
  let stopped = false;

  const iso = (at: number | undefined) => at === undefined ? null : new Date(at).toISOString();
  const removeMarker = () => { try { fs.rmdirSync(marker); } catch { /* absent */ } };

  function answered(current: Probe) {
    if (stopped || current !== probe) return;
    probe = undefined;
    // The confirming mkdir may have created the marker and lost its completion.
    if (current.confirm) removeMarker();
    completedAt = lastGoodAt = now();
    if (declared) {
      declared = false;
      deps.log(`[fs-watchdog] file system answered again after ${Math.round((completedAt - current.startedAt) / 1000)} s`);
      deps.onRecover();
    } else if (current.confirm) {
      deps.log("[fs-watchdog] file system answered; not a stall");
    }
  }

  function startProbe() {
    const current: Probe = probe = { startedAt: now(), waited: 0 };
    const done = () => answered(current);
    fs.stat(deps.userData).then(done, done);
  }

  function firstMiss(current: Probe) {
    const confirm: NonNullable<Probe["confirm"]> = { missedAt: now(), poolCompleted: false };
    current.confirm = confirm;
    current.waited = 0;
    deps.log(`[fs-watchdog] no answer from the file system for ${WINDOW_MS / 1000} s; checking again`);
    removeMarker();
    const done = () => { removeMarker(); answered(current); };
    fs.mkdir(marker).then(done, done);
    randomBytes(1, () => { confirm.poolCompleted = true; });
  }

  function record(current: Probe, confirm: NonNullable<Probe["confirm"]>) {
    const resources: Record<string, number> = {};
    for (const type of process.getActiveResourcesInfo()) resources[type] = (resources[type] ?? 0) + 1;
    let markerExists: boolean | null = null;
    let openFds: number | null = null;
    try { markerExists = fs.existsSync(marker); } catch { /* unknown */ }
    if (process.platform !== "win32") { try { openFds = fs.readdirSync("/dev/fd").length; } catch { /* unknown */ } }
    let described: Record<string, unknown> = {};
    try { described = deps.describe(); } catch { /* the rest of the record still matters */ }
    return {
      lastGoodProbeAt: iso(lastGoodAt),
      missedProbeAt: iso(current.startedAt),
      firstMissAt: iso(confirm.missedAt),
      uptimeSec: Math.round(process.uptime()),
      ...described,
      resources,
      poolProbe: confirm.poolCompleted,
      // With no completion: true means a worker ran the call and the completion was lost,
      // false means no worker ever picked it up.
      markerExists,
      openFds,
      events: Object.fromEntries([...notes].map(([kind, at]) => [kind, iso(at)])),
    };
  }

  function declare(current: Probe, confirm: NonNullable<Probe["confirm"]>) {
    declared = true;
    deps.log(`[fs-watchdog] stall ${JSON.stringify(record(current, confirm))}`);
    removeMarker();
    deps.onStall();
  }

  function tick() {
    const at = now();
    const gap = at - lastTick;
    lastTick = at;
    if (!probe) {
      if (at - completedAt >= INTERVAL_MS) startProbe();
      return;
    }
    if (declared) return;
    probe.waited = gap > MAX_TICK_GAP_MS || gap < 0 ? 0 : probe.waited + gap;
    if (probe.waited < WINDOW_MS) return;
    if (probe.confirm) declare(probe, probe.confirm);
    else firstMiss(probe);
  }

  return {
    start() {
      if (timer || stopped) return;
      lastTick = now();
      timer = (deps.setInterval ?? setInterval)(tick, TICK_MS);
      timer.unref?.();
      startProbe();
    },
    /** Stops probing; `stalled` stays readable for the quit path. */
    stop() {
      stopped = true;
      // Between the first miss and a declaration nothing else would remove it.
      if (probe?.confirm && !declared) removeMarker();
      if (timer) (deps.clearInterval ?? clearInterval)(timer as never);
      timer = undefined;
    },
    get stalled() { return declared; },
  };
}
