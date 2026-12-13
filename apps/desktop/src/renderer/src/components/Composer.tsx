import { ClaudeBackgroundTasks } from "./ClaudeBackgroundTasks.js";
import { OpenCodeGoQuota } from "./OpenCodeGoQuota.js";
import { saveRecovery } from "../orchestration-recovery-storage.js";
import { planComposerDrop } from "../composer-drop.js";
import { modelSettingsTarget } from "../model-settings-target.js";
import { describeCodexAccountLine } from "../codex-account-line.js";
import type { CodexTabAccountResult } from "../../../shared/codex-account.js";
import { resolveProfileRoles, rolesPatch } from "../../../shared/role-profiles.js";
/**
 * Message input + turn controls (design §5, restructured in UI-5). Sends
 * `user_message` / `cancel_turn` / `set_mode` through the active tab's
 * connection (Phase-2 §4.3: `useTabSend`, the migrated equivalent of the old
 * singleton `sendToHost`). While a turn is running the composer STAYS
 * enabled: a send enqueues into the per-tab prompt queue (F15,
 * `shouldEnqueue`/`handleSend` below) instead of dispatching directly; only
 * the connection gate (`ready`) disables the textarea;
 * the mode switcher is blocked only while the connection isn't `ready`
 * (set_mode is valid mid-turn and applies to the next permission
 * decision).
 *
 * UI-5 layout: an elevated card holding a borderless auto-growing textarea, a
 * footer with the escalation-graded ModeMenu chip on the left and a context
 * meter + circular send/stop button on the right. The send / cancel / set_mode
 * wire traffic and the Enter-to-send behavior are unchanged from the pre-redesign
 * composer.
 */
import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ClipboardEvent, CSSProperties, DragEvent, FocusEvent, KeyboardEvent as ReactKeyboardEvent, Ref } from "react";
import type { CodexRateLimitsWire, ImageAttachment, ImageMediaType, PermissionMode } from "@anycode/core";
import { TabContext, useTabSend, useTabStore, useTabStoreApi } from "../tab-context.js";
import { tabRegistry } from "../tab-registry.js";
import { isSessionBusy, recoveryAdmissionBlocked, type ContextUsage, type DesktopState, type QueuedPrompt, type SessionTokens, type TurnState } from "../store.js";
import { useSettingsStore } from "../settings-store.js";
import { useTabsStore } from "../tabs-store.js";
import type { ProviderConnection } from "../../../shared/settings.js";
import type { WireContextBreakdown, WireUsageAuditStep, WireUsageAuditTotals } from "../../../shared/protocol.js";
import {
  makePasteMarker,
  reconstitutePasteMarkers,
  shouldCollapsePaste,
  countPasteLines,
  visiblePasteBlocks,
  type PasteBlock,
} from "../paste.js";
import { ModeMenu, modeChangeDisabled } from "./ModeMenu.js";
import { useOverlayFlag } from "../preview/overlay-flag.js";
import { useComposerClearance } from "../composer-clearance.js";
const ContextWindowSettings = lazy(() => import("./ContextWindowSettings.js"));
import { EngineSwitchPicker } from "./EngineSwitchPicker.js";
import { ModelPill, modelPickDisabled } from "./ModelPill.js";
import { EngineModelMenu, EnginePresetMenu, engineControlDisabled, engineEffortDisabled, nativeEffortControl } from "./EngineControls.js";
import { SessionExtensionsMenu } from "./SessionExtensionsMenu.js";
import { EnvironmentMenu } from "./EnvironmentMenu.js";
import { BackgroundAgents } from "./BackgroundAgents.js";
import { PromptQueue } from "./PromptQueue.js";
import { SlashMenu } from "./SlashMenu.js";
import { RolePickerDialog } from "./RolePickerDialog.js";
import { needsRolePicker, orchestrateToggleNeedsRolePicker } from "../orchestrate-start.js";
import { ArrowUp, ImageIcon, Lightning, Orchestrate, Stop, X } from "./icons.js";
// Reuse, not re-derive (R1 anti-clip lesson): the same fixed-position
// viewport-clamp ModelPill's own popover uses to escape `.composer-footer-*`'s
// `overflow:hidden` (see ModelPill.tsx's import comment) — the ctx-popover
// below inherits the identical clipping hazard from the same footer ancestor.
// `formatAge` (compact relative-time, "3m"/"22h"/"4d") is reused verbatim
// for the quota popover's "resets in <relative>" line (cut §6.2) —
// same reuse discipline as `clampMenuLeft` above, no second relative-time
// formatter invented for the same job.
import { clampMenuLeft, formatAge } from "./Sidebar.js";
import {
  RUN_ACTION_EVENT,
  SETTINGS_SELECT_PANE_EVENT,
  SLASH_COMMANDS,
  assertNever,
  filterSlashItems,
  resolveBareSlashSubmit,
  skillsToSlashSkills,
  slashMenuReduce,
  slashQueryAt,
  unknownSlashCommandNotice,
  type SlashMenuCtx,
  type SlashRunIntent,
  type SlashSkill,
} from "../slash-menu.js";
import { slashPathRootNames } from "../slash-path-roots.js";

/**
 * Enqueue-vs-direct-send decision for `handleSend` (F15 prompt queue). A send
 * takes the DIRECT path ONLY when the tab is TRULY idle — the turn is idle AND
 * no drained item is still in flight (`queueInFlight === null`). During the
 * "inFlight window" (a queued item was dispatched but its `turn_started` has
 * not arrived, so `turn.status` is still "idle") the tab is NOT safe to
 * direct-send into: the host would busy-reject it and the prompt would be lost.
 * Enqueue in that window instead.
 *
 * CUT-S2 §10.15.1: a child surface ALWAYS takes the direct path
 * (returns false), regardless of turn/in-flight state — its renderer prompt
 * queue has no drainer subscribed (§1.1: the renderer prompt-queue is never
 * used for a child surface), so anything parked there would sit forever. The
 * direct path is safe for a child: `host/session.ts`'s steer queue already
 * accepts a `user_message` sent while the child is busy. Exported for unit
 * testing.
 */
export function shouldEnqueue(
  turnStatus: TurnState["status"],
  queueInFlight: DesktopState["queueInFlight"],
  isChildSurface = false,
): boolean {
  if (isChildSurface) {
    return false;
  }
  return turnStatus !== "idle" || queueInFlight !== null;
}

export function composerHintText(running: boolean, enterSteers = false): string {
  if (!running) return "Enter send · Shift+Enter newline";
  return enterSteers ? "Enter steer · Esc stop" : "Enter queue · Esc stop";
}

/**
 * Whether the current draft is actually sendable: trimmed text is non-empty OR
 * at least one image is attached (a whitespace-only draft is not). The single
 * predicate behind both `canSend` and the running-mode Queue button's gate, so
 * the button is never clickable when a click would silently no-op. Exported for
 * unit testing.
 */
export function hasSendableDraft(text: string, imageCount: number): boolean {
  return text.trim().length > 0 || imageCount > 0;
}

/**
 * W3: the current model's live image-input verdict (store's
 * `imageInput`, off hello/model_changed) reads `false` ONLY when the host
 * has explicitly resolved the CURRENT model as not accepting images.
 * `undefined` (no seam/legacy host) and `true` both mean "not blocked" —
 * the engine-level `supportsImages` gate (button visibility) is untouched by
 * this, this is model-level and rides ON TOP of it.
 *
 * slice D: a configured recognizer fallback (`imageFallback === true`,
 * off the same hello/model_changed wire) unblocks a blind model — the host
 * now honestly accepts attachments for it (session.ts's `imagesAccepted()`),
 * so the composer's own gate must stop lying about it. Any value other than
 * `true` (including `undefined` — no fallback configured, or a legacy host
 * that never sends the field) leaves the block in place. Exported for unit
 * testing.
 */
export function isImageAttachBlockedByModel(imageInput: boolean | undefined, imageFallback: boolean | undefined): boolean {
  return imageInput === false && imageFallback !== true;
}

/**
 * Attachments already on the draft become send-blocking, not vanishing, the
 * moment the model swings vision -> non-vision mid-session (cut §3/W3(c)):
 * the user must switch back or remove them, never lose them silently.
 *
 * slice D: same recognizer-fallback carve-out as
 * `isImageAttachBlockedByModel` — a configured fallback unblocks send too.
 * Exported for unit testing.
 */
export function isSendBlockedByModelImages(
  imageInput: boolean | undefined,
  imageFallback: boolean | undefined,
  imageCount: number,
): boolean {
  return imageInput === false && imageFallback !== true && imageCount > 0;
}

export const MODEL_IMAGE_ATTACH_BLOCKED_TEXT = "This model does not accept image attachments.";
export const MODEL_IMAGE_SEND_BLOCKED_TEXT =
  "This model does not accept image attachments — switch back to a vision-capable model or remove the attached images to send.";

/**
 * Context-meter percentage for the footer: `round(estimated / budget * 100)`.
 * Returns `null` when there is no reading or the budget is non-positive (guards
 * against NaN/Infinity), so the meter renders nothing rather than a garbage
 * figure. Exported for unit testing.
 */
export function contextMeterPercent(usage: ContextUsage | null): number | null {
  if (!usage || usage.budgetTokens <= 0) {
    return null;
  }
  return Math.round((usage.estimatedTokens / usage.budgetTokens) * 100);
}

/** Ctx-ring geometry (design slice-R7-cut §4.1): r=6 in a 14×14 viewBox, 1.5px stroke. */
export const CTX_RING_RADIUS = 6;
export const CTX_RING_CIRCUMFERENCE = 2 * Math.PI * CTX_RING_RADIUS;

/**
 * stroke-dashoffset for the ctx ring's progress arc: circumference × (1 − p/100),
 * with percent clamped to [0, 100] (an over-budget reading shows a full ring,
 * never a wrapped one; a negative/garbage reading shows an empty one).
 * Exported for unit testing.
 */
export function ctxRingDashOffset(percent: number): number {
  const clamped = Math.min(100, Math.max(0, percent));
  return CTX_RING_CIRCUMFERENCE * (1 - clamped / 100);
}

/**
 * R11 starter-chip seam (slice-R11-cut §3.3): window CustomEvent<string>
 * carrying composer-insert text — the sanctioned payload extension of the
 * R7/R9 payload-less event idiom. The listener module owns the const
 * (FOCUS_MODE_MENU_EVENT / SIDEBAR_SEARCH_EVENT precedent); exactly one
 * Composer is ever mounted (background tabs are never mounted).
 */
export const COMPOSER_INSERT_EVENT = "anycode:composer-insert";

export const COMPOSER_IMAGE_MAX_BYTES = 3_750_000;
export const COMPOSER_IMAGE_MAX_PER_MESSAGE = 8;
/** Largest edge used when an oversized image is normalized before attaching. */
export const COMPOSER_IMAGE_MAX_EDGE = 2_048;

interface DraftImage {
  id: number;
  name: string;
  sizeBytes: number;
  attachment: ImageAttachment;
}

/** Exported for the start-screen composer (StartScreen.tsx, parity) — the same accept-list, no second copy of the format list. */
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp";

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export function sniffComposerImageMediaType(bytes: Uint8Array): ImageMediaType | null {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return "image/gif";
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Exported for the start-screen composer (StartScreen.tsx, parity) — the same pill size formatting, no second copy. */
export function formatImageSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function canvasBlob(canvas: HTMLCanvasElement, type: ImageMediaType, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error("Could not resize image."));
      else resolve(blob);
    }, type, quality);
  });
}

/**
 * Normalizes an oversized still image for the immutable IPC limit. JPEG/WebP
 * additionally lower quality in steps; PNG is resized without changing its
 * format. GIF is deliberately excluded: canvas would silently discard frames.
 */
async function resizeComposerImage(file: File, mediaType: ImageMediaType): Promise<Uint8Array> {
  if (mediaType === "image/gif") {
    throw new Error(`${file.name || "image"} is an animated GIF and cannot be resized automatically.`);
  }
  const bitmap = await createImageBitmap(file);
  try {
    let width = bitmap.width;
    let height = bitmap.height;
    const largestEdge = Math.max(width, height);
    if (largestEdge > COMPOSER_IMAGE_MAX_EDGE) {
      const scale = COMPOSER_IMAGE_MAX_EDGE / largestEdge;
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    for (let pass = 0; pass < 6; pass += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (context === null) throw new Error("Could not resize image.");
      context.drawImage(bitmap, 0, 0, width, height);
      const quality = mediaType === "image/png" ? undefined : Math.max(0.5, 0.88 - pass * 0.08);
      const blob = await canvasBlob(canvas, mediaType, quality);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.length <= COMPOSER_IMAGE_MAX_BYTES) return bytes;
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
    }
  } finally {
    bitmap.close();
  }
  throw new Error(`${file.name || "image"} could not be reduced below the ${formatImageSize(COMPOSER_IMAGE_MAX_BYTES)} limit.`);
}

/** One decoded, sendable image attachment — `DraftImage` minus the renderer-local `id` (a React list key, not a wire concept). */
export interface ComposerImageRead {
  name: string;
  sizeBytes: number;
  attachment: ImageAttachment;
}

/**
 * Decodes + validates one dropped/picked/pasted File into a sendable image
 * attachment: sniffs the real format (never trusts the browser-reported
 * MIME), downsizes an oversized file once, and re-validates the resize
 * output before accepting it. Exported so the start-screen composer
 * (StartScreen.tsx, parity) shares this EXACT validation path — no
 * second image decoder for the same job.
 */
export async function readComposerImageFile(
  file: File,
): Promise<{ ok: true; image: ComposerImageRead } | { ok: false; reason: string }> {
  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  const mediaType = sniffComposerImageMediaType(bytes);
  if (mediaType === null) {
    return { ok: false, reason: `${file.name || "image"} is not a supported image.` };
  }
  if (bytes.length > COMPOSER_IMAGE_MAX_BYTES) {
    try {
      bytes = await resizeComposerImage(file, mediaType);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    // Encoder output is untrusted input too: fail closed if Chromium ever
    // produced a different format than requested.
    if (sniffComposerImageMediaType(bytes) !== mediaType || bytes.length > COMPOSER_IMAGE_MAX_BYTES) {
      return { ok: false, reason: `${file.name || "image"} could not be resized safely.` };
    }
  }
  const sourcePath = file.name.length > 0 ? file.name : undefined;
  return {
    ok: true,
    image: {
      name: file.name || mediaType.replace("image/", ""),
      sizeBytes: bytes.length,
      attachment: {
        mediaType,
        data: bytesToBase64(bytes),
        ...(sourcePath !== undefined ? { sourcePath } : {}),
      },
    },
  };
}

/**
 * Draft-insert semantics for a starter chip: an empty draft is replaced; a
 * non-empty draft keeps the user's text and appends on a new line (chips
 * must never destroy typed input). Returns the caret position (end of the
 * inserted text). Exported for unit testing.
 */
export function insertDraftText(current: string, insert: string): { text: string; caret: number } {
  const text =
    current.length === 0 ? insert : current.endsWith("\n") ? current + insert : `${current}\n${insert}`;
  return { text, caret: text.length };
}

/**
 * Finds the end offset of the slash token starting at `start` (the `/`
 * offset `slashQueryAt` returned) — the same token-char scan `slashQueryAt`
 * runs internally (slash-menu.ts's `isTokenChar`), duplicated here in
 * miniature because that scan isn't itself exported (only the query up to
 * the caret is). Selecting a menu row replaces the WHOLE token, not just the
 * caret-truncated query, so a mid-token caret still removes the full run of
 * token chars. Exported for unit testing.
 */
export function slashTokenEnd(text: string, start: number, claude = false): number {
  let end = start + 1;
  while (end < text.length && (/[A-Za-z0-9_-]/.test(text[end]!) || (claude && text[end] === ":"))) {
    end++;
  }
  return end;
}

/**
 * 14px context ring (ui-roadmap §4-R7(f)) — same datum as the % text beside it,
 * ambient-legible at a glance. Track = --border hairline; fill = currentColor,
 * so the existing .composer-ctx-meter warning/danger classes tint it for free.
 * Decorative (aria-hidden): the % text remains the SR-legible value.
 */
function CtxRing({ percent }: { percent: number }) {
  return (
    <svg
      className="composer-ctx-ring"
      viewBox="0 0 14 14"
      width={14}
      height={14}
      aria-hidden="true"
      focusable="false"
    >
      <circle className="composer-ctx-ring-track" cx="7" cy="7" r={CTX_RING_RADIUS} fill="none" strokeWidth="1.5" />
      <circle
        className="composer-ctx-ring-fill"
        cx="7"
        cy="7"
        r={CTX_RING_RADIUS}
        fill="none"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray={CTX_RING_CIRCUMFERENCE}
        strokeDashoffset={ctxRingDashOffset(percent)}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Ctx-breakdown popover (slice P7.17 · F12 W3, design slice-P7.17-cut.md
// §2.3/§3): hover/focus/click on the ctx meter opens a fixed-position
// popover showing the headline (reusing contextUsage's numbers for ring
// parity), a fill bar, per-category rows from the on-demand
// `contextBreakdown` store field, and the session token totals. Pure
// formatting/decision helpers below are exported for unit testing — this
// codebase tests Composer logic as plain functions (no component-mount
// harness), same discipline as `contextMeterPercent`/`ctxRingDashOffset`
// above and `shouldEnqueue`/`hasSendableDraft` below.
// ─────────────────────────────────────────────────────────────────────────

function trimTrailingZero(fixed: string): string {
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}

/**
 * Compact token-count formatting for the popover ("198.3K", "1M", "900") —
 * uses the approved context-breakdown layout:
 * "198.3K/1M"). Exported for unit testing.
 */
export function formatCtxTokenCount(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) {
    return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}M`;
  }
  if (abs >= 1_000) {
    return `${trimTrailingZero((tokens / 1_000).toFixed(1))}K`;
  }
  return `${Math.round(tokens)}`;
}

/**
 * Popover headline: `<estimated>/<budget> (<percent>%)`. Reuses
 * `contextUsage`'s own numbers and the SAME rounded percent the ctx ring/%

 * the headline and the ring next to it never disagree. `null` before the
 * first `context_usage` reading (mirrors the ring's own null-guard).
 * Exported for unit testing.
 */
export function ctxPopoverHeadline(usage: ContextUsage | null, percent: number | null): string | null {
  if (!usage || percent === null) {
    return null;
  }
  return `${formatCtxTokenCount(usage.estimatedTokens)}/${formatCtxTokenCount(usage.budgetTokens)} (${percent}%)`;
}

/**
 * The hover hint's usage line ("172.4K / 1.9M tokens"). The hint is the
 * no-request level: everything it shows is already in the store. `null`
 * before the first `context_usage` reading.
 */
export function ctxHintUsageLine(usage: ContextUsage | null): string | null {
  return usage === null ? null : `${formatCtxTokenCount(usage.estimatedTokens)} / ${formatCtxTokenCount(usage.budgetTokens)} tokens`;
}

/**
 * Prompt-cache hit rate of the latest provider finish, as a whole percent.
 * `null` whenever the provider reported no cache measurement — never a
 * fabricated 0% (same rule as `formatTurnStepSummary`'s cache part).
 */
export function ctxCacheHitPercent(tokens: SessionTokens | null): number | null {
  const read = tokens?.latestCacheRead;
  const input = tokens?.latestCacheInput;
  if (read === undefined || input === undefined || input <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((read / input) * 100)));
}

/** The same measurement in words ("31.2K of 44.0K input read from cache"), or null when not reported. */
export function ctxCacheHitDetail(tokens: SessionTokens | null): string | null {
  const read = tokens?.latestCacheRead;
  const input = tokens?.latestCacheInput;
  if (read === undefined || input === undefined || input <= 0) {
    return null;
  }
  return `${formatCtxTokenCount(read)} of ${formatCtxTokenCount(input)} input read from cache`;
}

/** What is still free in the context window: tokens and share of the BUDGET; null without a reading or when the window is already over budget. */
export function ctxFreeWindow(usage: ContextUsage | null): { tokens: number; percent: number } | null {
  if (usage === null || usage.budgetTokens <= 0 || usage.estimatedTokens >= usage.budgetTokens) {
    return null;
  }
  const tokens = usage.budgetTokens - usage.estimatedTokens;
  return { tokens, percent: (tokens / usage.budgetTokens) * 100 };
}

/** shown when the active model's context window is the assumed 128K fallback. */
export const CTX_WINDOW_ASSUMED_HINT = "Context window unknown \u2014 assumed 128K total.";

/** Uses the meter's actual denominator, including any overridden output reserve. */
export function ctxWindowAssumedHint(usage: ContextUsage | null): string {
  return `${CTX_WINDOW_ASSUMED_HINT}${usage === null ? "" : ` Available input budget after the output reserve: ${formatCtxTokenCount(usage.budgetTokens)}.`} Set it in the connection settings.`;
}

/** Ctx meter label: a leading \u2248 marks the percent as relative to an assumed window. Exported for unit testing. */
export function ctxMeterLabel(roundedPercent: number, assumed: boolean): string {
  return `${assumed ? "\u2248" : ""}${roundedPercent}% ctx`;
}

/** One rendered category row: label, its own tokens and its share of `totalEstimatedTokens`, as a raw (unrounded) percent. */
export interface CtxPopoverRow {
  label: string;
  tokens: number;
  percent: number;
}

/** Category order and labels for the context breakdown. */
const CTX_BREAKDOWN_CATEGORIES: ReadonlyArray<{
  key: Exclude<keyof WireContextBreakdown, "totalEstimatedTokens">;
  label: string;
}> = [
  { key: "messagesTokens", label: "Messages" },
  { key: "systemToolsTokens", label: "System tools" },
  { key: "mcpToolsTokens", label: "MCP tools" },
  { key: "skillsTokens", label: "Skills" },
  { key: "systemPromptTokens", label: "System prompt" },
  { key: "metaTokens", label: "Meta context" },
];

/**
 * Builds the popover's category rows from the on-demand breakdown: zero-token
 * categories are dropped (design §2.3: "Meta context" only appears when a
 * workspace actually has memory/skills/workflows/profiles/repoMap content),
 * and percentages are computed here (renderer-side, never in core — design
 * §2.1). Empty before the first response / when totals are non-positive.
 * Exported for unit testing.
 */
export function ctxPopoverRows(breakdown: WireContextBreakdown | null): CtxPopoverRow[] {
  if (!breakdown || breakdown.totalEstimatedTokens <= 0) {
    return [];
  }
  return CTX_BREAKDOWN_CATEGORIES.filter(({ key }) => breakdown[key] > 0).map(({ key, label }) => ({
    label,
    tokens: breakdown[key],
    percent: (breakdown[key] / breakdown.totalEstimatedTokens) * 100,
  }));
}

/**
 * True while the popover is open but its on-demand breakdown hasn't arrived
 * yet (the request was just sent, or is still in flight) — the skeleton-row
 * predicate. Exported for unit testing.
 */
export function ctxPopoverLoading(open: boolean, breakdown: WireContextBreakdown | null): boolean {
  return open && breakdown === null;
}

export type CtxPopoverBodyState = "skeleton" | "empty" | "rows" | "unsupported";

/**
 * What the popover body should render: `"unsupported"` when the engine has
 * no per-category breakdown at all (codex-profiles cut §5.2, C-bug-1 fix —
 * Codex reports `supportsContextUsage` but never `supportsContextBreakdown`,
 * so the honest answer is a message, not a skeleton that spins forever);
 * otherwise rows once the breakdown has arrived, a skeleton while it's still
 * in flight, or an "unavailable" message once the loading timeout has
 * elapsed with nothing (P2-a robustness fix -- a lost
 * `context_breakdown_request` must not spin the skeleton forever). Exported
 * for unit testing.
 */
export function ctxPopoverBodyState(supportsBreakdown: boolean, loading: boolean, timedOut: boolean): CtxPopoverBodyState {
  if (!supportsBreakdown) {
    return "unsupported";
  }
  if (!loading) {
    return "rows";
  }
  return timedOut ? "empty" : "skeleton";
}

function formatUsageMoney(value: number): string {
  return `$${value > 0 && value < 0.0001 ? value.toPrecision(2) : value.toFixed(4)}`;
}

/**
 * A step's cost as it reads INSIDE a sentence ("step 1 · cost by subscription"),
 * so it is sentence case everywhere in the popover — the same words are
 * capitalised only where they start a label (the connection drawer's pricing
 * option), never mid-sentence.
 */
function formatStepCost(step: WireUsageAuditStep | null): string {
  if (step?.priceBasisId === "subscription") return "by subscription";
  return step?.costUsd === undefined ? "price unknown" : `≈ ${formatUsageMoney(step.costUsd)}`;
}

/** A visible ledger must follow completion of a turn or manual compaction. */
export function shouldRefreshUsageAudit(open: boolean, previous: TurnState["status"], current: TurnState["status"]): boolean {
  return open && previous !== "idle" && current === "idle";
}

/**
 * The popover's whole usage/cost block. Each fact gets its own line (the
 * popover is a fixed 280 px column, and a clipped spend line hides the very
 * numbers it reports):
 *
 *   total           "Spent in this session: ≈ $0.0271" — the headline number
 *   qualifier       "some steps price unknown · plus subscription" (muted)
 *   subagentSuffix  "incl. subagents ≈ $0.0041"                    (muted)
 *   footnote        "Tokens in 142.8K · out 536 · cache saved ≈ $0.038 · estimates at peak rates"
 *
 * The total is the SESSION's, subagents INCLUDED (own priced steps + the
 * children's own sub-total) — that was the number the owner could not find.
 * The turn line lives between the qualifiers and the footnote and is built
 * separately (`formatTurnStepSummary`), so a "this turn" figure can never be
 * mistaken for the session's.
 *
 * Honesty rules are unchanged from the per-line era: any unpriced step makes
 * the figure a lower bound ("≥ …" plus the "some steps price unknown"
 * qualifier); a session whose steps are all subscription reads "by
 * subscription" and a mixed one adds "plus subscription"; with nothing priced
 * at all it reads "price unknown"; and native Claude children, whose costs may
 * already be inside the reported total, keep their "may already be included"
 * caveat right next to the number.
 *
 * Copy is sentence case inside a sentence: "by subscription" / "price unknown"
 * mid-line, never "By subscription" / "Price unknown".
 *
 * Cost is a historical snapshot, never recalculated from current settings.
 * `tokens` is the LIVE session counter (preferred, because the audit totals are
 * the restored-after-restart fallback) and only feeds the footnote.
 */
export interface UsageCostLedger {
  /** The single prominent total line, including subagents. */
  total: string;
  /** Muted qualifier of the total, on its own line; null when the total stands alone. */
  qualifier: string | null;
  /** Muted suffix naming the subagent share; null when the session has none. */
  subagentSuffix: string | null;
  /** Quiet tokens/savings/provider footnote; null when nothing was reported. */
  footnote: string | null;
  /** The total split for level 3's key–value rows: label and amount. */
  totalLabel: string;
  totalAmount: string;
  /** Level 3's subagent row: the share alone, and its caution (if any). */
  subagentShare: string | null;
  subagentNote: string | null;
  /** The parts behind `qualifier`, unjoined — level 3 dedupes them into one muted line. */
  qualifiers: readonly string[];
  /** Level 3's key–value value for the total: the amount alone, or "—" when nothing is priced. */
  totalValue: string;
  /** Why the total has no amount ("by subscription" / "price unknown"); null when it has one. */
  totalQualifier: string | null;
  /** Level 3's value for the subagent row: the share's amount alone, "—" when it has none; null without subagents. */
  subagentValue: string | null;
  /** The share's reason ("incl. subagents by subscription" / "incl. subagents price unknown"); null otherwise. */
  subagentQualifier: string | null;
}

export function formatUsageCostLedger(
  totals: WireUsageAuditTotals | null,
  tokens: SessionTokens | null,
): UsageCostLedger {
  const money = formatUsageMoney;
  const ownPriced = totals?.costUsd !== undefined;
  const subPriced = totals?.subagentCostUsd !== undefined;
  const pricedTotal = (ownPriced ? (totals?.costUsd ?? 0) : 0) + (subPriced ? (totals?.subagentCostUsd ?? 0) : 0);
  // A bound is a bound across BOTH halves: one unpriced child step makes the
  // session figure a lower bound exactly like one unpriced parent step does.
  const partial = (totals?.unpricedSteps ?? 0) > 0 || (totals?.subagentUnpriced ?? 0) > 0;
  const subscription = (totals?.subscriptionSteps ?? 0) > 0;
  const subSubscription = (totals?.subagentSubscription ?? 0) > 0;

  let total: string;
  let totalAmount: string;
  // Level 3's value: the amount ALONE (or the em dash the step cells use for
  // "no number"), with the reason for its absence on the muted line below.
  let totalValue: string;
  let totalQualifier: string | null = null;
  const qualifiers: string[] = [];
  if (!ownPriced && !subPriced) {
    totalAmount = subscription || subSubscription ? "by subscription" : "price unknown";
    total = `Spent in this session: ${totalAmount}`;
    totalValue = "—";
    totalQualifier = totalAmount;
    if (partial && (subscription || subSubscription)) {
      qualifiers.push("some steps price unknown");
    }
  } else {
    totalAmount = `${partial ? "≥" : "≈"} ${money(pricedTotal)}`;
    total = `Spent in this session: ${totalAmount}`;
    totalValue = totalAmount;
    if (partial) {
      qualifiers.push("some steps price unknown");
    }
    if (subscription || subSubscription) {
      qualifiers.push("plus subscription");
    }
  }

  const subagentCount = totals?.subagentCount ?? 0;
  let subagentSuffix: string | null = null;
  let subagentShare: string | null = null;
  let subagentNote: string | null = null;
  let subagentValue: string | null = null;
  let subagentQualifier: string | null = null;
  if (totals !== null && subagentCount > 0) {
    const share = subPriced
      ? `${(totals.subagentUnpriced ?? 0) > 0 ? "≥" : "≈"} ${money(totals.subagentCostUsd ?? 0)}`
      : subSubscription ? "by subscription" : "price unknown";
    subagentShare = share;
    subagentValue = subPriced ? share : "—";
    subagentQualifier = subPriced ? null : `incl. subagents ${share}`;
    subagentNote = totals.subagentIncludedInReportedCost ? "native Claude costs may already be included" : null;
    subagentSuffix = `incl. subagents ${share}` + (subagentNote !== null ? ` · ${subagentNote}` : "");
  }

  const inputTokens = tokens?.input ?? totals?.input;
  const outputTokens = tokens?.output ?? totals?.output;
  const parts: string[] = [];
  // A session with no token counts at all (every counter still zero) gets no
  // "in 0 · out 0" noise — there is nothing to report yet.
  if ((inputTokens ?? 0) > 0 || (outputTokens ?? 0) > 0) {
    parts.push(
      `Tokens in ${inputTokens === undefined ? "?" : formatCtxTokenCount(inputTokens)} · out ${
        outputTokens === undefined ? "?" : formatCtxTokenCount(outputTokens)
      }`,
    );
  }
  let showsEstimate = ownPriced || subPriced;
  if (totals?.cacheSavingsUsd !== undefined) {
    parts.push(
      `cache saved ≈ ${money(totals.cacheSavingsUsd)}` +
        ((totals.unknownSavingsSteps ?? 0) > 0 ? " · some steps savings unknown" : ""),
    );
    showsEstimate = true;
  }
  const bases = totals?.priceBasisIds ?? [];
  // The band a step was billed at rides in its basis id: a time-of-day tariff
  // snapshot keeps its `-peak-` basis and appends `+off-peak` when the step
  // fell outside the peak windows, so both bands can appear in one session.
  const tariffPeak = bases.some((id) => id.includes("-peak-") && !id.endsWith("+off-peak"));
  const tariffOffPeak = bases.some((id) => id.endsWith("+off-peak"));
  if (bases.some((id) => id.includes("-openai-") || id.startsWith("claude-haiku-5-5-anthropic-"))) {
    parts.push("short-context rate estimates");
  }
  if (tariffPeak && tariffOffPeak) parts.push("peak & off-peak rate estimates");
  else if (tariffOffPeak) parts.push("off-peak-rate estimates");
  else if (tariffPeak) parts.push("peak-rate estimates");
  if (bases.some((id) => id.startsWith("connection:"))) parts.push("connection-rate estimates");
  if (bases.some((id) => id !== "claude-cli-reported" && !id.startsWith("connection:") && !id.includes("-openai-") && !id.includes("-peak-") && !id.endsWith("+off-peak") && !id.startsWith("claude-haiku-5-5-anthropic-"))) parts.push("standard-rate estimates");
  if (showsEstimate && bases.length === 0) parts.push("estimated rates");

  return { total, qualifier: qualifiers.length > 0 ? qualifiers.join(" · ") : null, subagentSuffix, footnote: parts.length > 0 ? parts.join(" · ") : null, totalLabel: "Spent in this session", totalAmount, subagentShare, subagentNote, qualifiers, totalValue, totalQualifier, subagentValue, subagentQualifier };
}

/**
 * One popover row per audited step, as PARTS: every part but the last is
 * followed by a " · " separator, and the last one is the money group
 * ("cost ≈ $0.0021"), which the renderer keeps on one line (`.ctx-popover-step-cost`
 * is `nowrap`) so a step row never splits between "cost ≈" and the amount.
 */
export function formatUsageAuditStepParts(step: WireUsageAuditStep): string[] {
  const inPart = step.inputTokens !== undefined ? `in ${formatCtxTokenCount(step.inputTokens)}` : null;
  const cachedPart = step.cachedInputTokens !== undefined ? `cached ${formatCtxTokenCount(step.cachedInputTokens)}` : null;
  const outPart = step.outputTokens !== undefined ? `out ${formatCtxTokenCount(step.outputTokens)}` : null;
  const retryPart = step.transportRetries > 0 ? `retry ${step.transportRetries}` : null;
  return [step.finishReason === "result" ? "turn total" : "step " + step.step, inPart, cachedPart, outPart, retryPart, `cost ${formatStepCost(step)}`]
    .filter((part): part is string => part !== null);
}

/** The same row as one string, for tests and tooltips. */
export function formatUsageAuditStepRow(step: WireUsageAuditStep): string {
  return formatUsageAuditStepParts(step).join(" · ");
}

/** Select audited steps for the requested turn; without an ID, select the latest recorded turn. */
export function currentTurnSteps(list: readonly WireUsageAuditStep[] | null, turnId?: string | null): WireUsageAuditStep[] {
  if (list === null || list.length === 0) {
    return [];
  }
  const selectedTurnId = turnId === undefined ? list.reduce((best, step) => (step.createdAt > best.createdAt ? step : best)).turnId : turnId;
  return list
    .filter((step) => step.turnId === selectedTurnId)
    .sort((a, b) => a.step - b.step || a.createdAt - b.createdAt);
}

/** Money for the one-line summary: up to four decimals, trailing zeros trimmed ("$0.004", "$1.5"). */
function formatCompactMoney(value: number): string {
  if (value === 0) {
    return "$0";
  }
  if (value > 0 && value < 0.0001) {
    return `$${value.toPrecision(2)}`;
  }
  return `$${value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/**
 * The collapsed one-line summary of one turn's steps:
 * `"This turn: 12 steps · ≈ $0.004 · cache 99%"`.
 *
 * The "This turn:" prefix is load-bearing: the session total sits directly
 * above this line, and without the label a reader takes the turn's money for
 * the session's (that misreading is what the step list "not adding up to the
 * total" looked like). `$0.004` is the SUM of that turn's priced steps; a turn
 * with any unpriced step reads "≥", a fully unknown one "price unknown", and a
 * subscription one "by subscription". The cache percentage divides that turn's
 * cached input by its own input and appears ONLY when a step actually reported
 * both (never a fabricated 0%); when input WAS reported but no step carried a
 * cached-input count, the part reads "cache not reported by provider" instead
 * of vanishing.
 */
export function formatTurnStepSummary(steps: readonly WireUsageAuditStep[]): string | null {
  const parts = formatTurnStepParts(steps);
  return parts === null
    ? null
    : [`This turn: ${parts.steps} step${parts.steps === 1 ? "" : "s"}`, parts.cost, parts.cache].filter((part) => part !== null).join(" · ");
}

/** The same facts as `formatTurnStepSummary`, kept apart for the level-3 key–value rows. */
export interface TurnStepSummaryParts {
  steps: number;
  /** Level 2's sentence tail — UNCHANGED: the amount and its qualifiers, " · "-joined. */
  cost: string;
  /** Level 3's key–value value: the amount alone, or "—" when the turn has none. */
  amount: string;
  /** The qualifiers `cost` carries, unjoined — level 3 dedupes them into one muted line. */
  qualifiers: readonly string[];
  /** `"cache 99%"`, the provider-not-reported caveat, or null. */
  cache: string | null;
}

export function formatTurnStepParts(steps: readonly WireUsageAuditStep[]): TurnStepSummaryParts | null {
  if (steps.length === 0) {
    return null;
  }
  const priced = steps.filter((step) => step.costUsd !== undefined);
  const subscription = steps.filter((step) => step.priceBasisId === "subscription");
  const unpriced = steps.length - priced.length - subscription.length;
  // `amount` is level 3's key–value value ("the sum alone"); `costPart` keeps
  // the level-2 sentence tail byte-identical, qualifiers included.
  const qualifiers: string[] = [];
  let amount: string;
  let costPart: string;
  if (priced.length === 0) {
    const reason = subscription.length > 0 ? "by subscription" : "price unknown";
    amount = "—";
    costPart = reason;
    // A turn with NO amount is explained with its scope spelled out: level 3
    // prints every qualifier on one shared line, where a bare "price unknown"
    // sat next to the session's own line and read as the same fact said twice
    // (the two values above it are a dash and a bound). Level 2 keeps `cost`
    // unscoped — its sentence names the turn itself.
    qualifiers.push(`this turn ${reason}`);
    // Today's sentence keeps the "some steps price unknown" tail for a turn
    // that is partly subscription and partly unpriced; level 3 carries it
    // scoped, so the session's own phrase survives the dedupe next to it.
    if (unpriced > 0 && subscription.length > 0) {
      qualifiers.push("this turn some steps price unknown");
      costPart += " · some steps price unknown";
    }
  } else {
    const sum = priced.reduce((total, step) => total + (step.costUsd ?? 0), 0);
    amount = `${unpriced > 0 || subscription.length > 0 ? "≥" : "≈"} ${formatCompactMoney(sum)}`;
    if (subscription.length > 0) qualifiers.push("plus subscription");
    if (unpriced > 0) qualifiers.push("some steps price unknown");
    costPart = [amount, ...qualifiers].join(" · ");
  }
  const withInput = steps.filter((step) => step.inputTokens !== undefined && step.inputTokens > 0);
  const withCache = withInput.filter((step) => step.cachedInputTokens !== undefined);
  // A provider that reports no cached-input count at all (an OpenAI-compatible
  // server without `cached_tokens`, e.g. LM Studio) must say so instead of
  // silently dropping the cache fact: silence read as "no caching happened".
  // Same wording as the 0.0.44 fix — a fabricated 0% is still never shown, and
  // a step that reports cached tokens without an input count (no denominator)
  // contributes no cache part at all.
  const cachePart = withCache.length === 0
    ? withInput.length === 0
      ? null
      : "cache not reported by provider"
    : `cache ${Math.round(
        (withCache.reduce((total, step) => total + (step.cachedInputTokens ?? 0), 0) /
          withCache.reduce((total, step) => total + (step.inputTokens ?? 0), 0)) *
          100,
      )}%`;
  return { steps: steps.length, cost: costPart, amount, qualifiers, cache: cachePart };
}

// ─────────────────────────────────────────────────────────────────────────
// Codex subscription-quota lines (cut §6): additive to the ctx
// popover, shown alongside — never instead of — the session-tokens lines
// above. `CodexRateLimitsWire` (core) already carries the sparse-merged
// snapshot as-is (host-side merge, `shared/codex-quota.ts`); this module only
// formats it for display, never merges. Pure formatting/decision helpers
// below are exported for unit testing, same discipline as the rest of this
// file.
// ─────────────────────────────────────────────────────────────────────────

type QuotaWindowWire = NonNullable<CodexRateLimitsWire["primary"]>;
type QuotaCreditsWire = NonNullable<CodexRateLimitsWire["credits"]>;

/** Exact window-length labels the live wire probe confirmed (amendment §A3.2) — never hardcoded past this table. */
const QUOTA_WINDOW_LABELS: Readonly<Record<number, string>> = {
  60: "1h",
  300: "5h",
  1440: "Daily",
  10080: "Weekly",
  43200: "Monthly",
};

/**
 * Derives a window's display label from `windowDurationMins` (cut §6.2) —
 * NEVER a hardcoded "5h"/"Weekly" pair (the live wire showed exactly ONE
 * populated window per plan, amendment §A3.2). A duration outside the known
 * table rounds to hours (<1 day) or days (>=1 day); absent/null falls back to
 * `limitName`, then the literal "Limit". Exported for unit testing.
 */
export function quotaWindowLabel(windowDurationMins: number | null | undefined, limitName: string | null | undefined): string {
  if (windowDurationMins == null) {
    return limitName ?? "Limit";
  }
  const known = QUOTA_WINDOW_LABELS[windowDurationMins];
  if (known !== undefined) {
    return known;
  }
  return windowDurationMins < 1440
    ? `${trimTrailingZero((windowDurationMins / 60).toFixed(1))}h`
    : `${trimTrailingZero((windowDurationMins / 1440).toFixed(1))}d`;
}

/**
 * One quota window's popover line: "<label> · <percent left>% left · resets
 * in <relative>" (cut §6.2). `resetsAt` is epoch SECONDS on the wire
 * (amendment §A3.1) — multiplied by 1000 here, the sole conversion point.
 * `null` for a missing window (nothing rendered — never a fabricated "0%").
 * Exported for unit testing.
 */
export function formatQuotaWindowLine(
  window: QuotaWindowWire | null | undefined,
  limitName: string | null | undefined,
  now: number,
): string | null {
  if (!window) {
    return null;
  }
  const label = quotaWindowLabel(window.windowDurationMins, window.family ?? limitName);
  const percentLeft = Math.min(100, Math.max(0, Math.round(100 - window.usedPercent)));
  const resetsPart = window.resetsAt != null ? ` · resets in ${formatAge(window.resetsAt * 1000, now)}` : "";
  return `${label} · ${percentLeft}% left${resetsPart}`;
}

/**
 * Credits line: rendered ONLY when `hasCredits` (cut §6.2) — "Unlimited" for
 * an unlimited plan, else the raw wire `balance` string (never coerced to a
 * number, amendment §A3.6). `null` hides the line entirely. Exported for unit
 * testing.
 */
export function formatQuotaCreditsLine(credits: QuotaCreditsWire | null | undefined): string | null {
  if (!credits || !credits.hasCredits) {
    return null;
  }
  if (credits.unlimited) {
    return "Credits: Unlimited";
  }
  return credits.balance != null ? `Credits: ${credits.balance}` : null;
}

/** The quota popover's rendered lines, or `null` when there is nothing to show (cut §6.2: hidden block, never "0%"). */
export interface QuotaPopoverView {
  primaryLine: string | null;
  secondaryLine: string | null;
  creditsLine: string | null;
  governingLine?: string | null;
}

/**
 * Assembles the quota popover section from a snapshot: hides the whole block
 * when every line would be empty (no quota reporting yet, or an engine that
 * doesn't report quotas at all) rather than rendering a hollow "0%" section.
 * Exported for unit testing.
 */
export function buildQuotaPopoverView(quota: CodexRateLimitsWire | null, now: number): QuotaPopoverView | null {
  if (!quota) {
    return null;
  }
  const primaryLine = formatQuotaWindowLine(quota.primary, quota.limitName, now);
  const secondaryLine = formatQuotaWindowLine(quota.secondary, quota.limitName, now);
  const creditsLine = formatQuotaCreditsLine(quota.credits);
  if (primaryLine === null && secondaryLine === null && creditsLine === null) {
    return null;
  }
  return { primaryLine, secondaryLine, creditsLine, ...(quota.governing ? { governingLine: formatQuotaWindowLine(quota.governing, quota.governing.family, now) } : {}) };
}

/** Nominal popover width (px) for the right-edge-anchored viewport clamp — mirrors ModelPill's `MODEL_PILL_POPOVER_WIDTH` (matches `.ctx-popover`'s CSS `width`). */
const CTX_POPOVER_WIDTH = 280;

/** Hover-hint width (level 1) — three lines, and it must stay a hint. */
export const CTX_POPOVER_HINT_WIDTH = 216;

/** Details width (level 3) — two columns; the CSS clamps it to the viewport. */
export const CTX_POPOVER_WIDE_WIDTH = 440;

/**
 * The popover's levels: 0 closed, 1 the hover hint (non-interactive, no host
 * requests), 2 the click dialog, 3 the same dialog widened by "Session usage".
 */
export type CtxPopoverLevel = 0 | 1 | 2 | 3;

/** Width (px) of the popover at a level — the right-edge clamp needs it per level. */
export function ctxPopoverWidth(level: CtxPopoverLevel): number {
  return level === 1 ? CTX_POPOVER_HINT_WIDTH : level === 3 ? CTX_POPOVER_WIDE_WIDTH : CTX_POPOVER_WIDTH;
}

/**
 * The "Перелёт" of level 2 → 3: the "Session usage" row leaves the footer and
 * lands as the right column's header in 120 ms, while the box itself travels
 * from the dialog's box to the wide one, and then the column's lines fade in
 * one after another. The landing spot becomes the real header only once the
 * box has settled — swapping it earlier reads as a click at the end.
 */
export const CTX_POPOVER_FLIGHT_ROW_MS = 120;
/** The size travel: the box's width and height move from the old box to the new one. */
export const CTX_POPOVER_FLIGHT_RESIZE_MS = 260;
/** When the ghost gives way to the real header — after the box has settled (`> FLIGHT_RESIZE_MS`). */
export const CTX_POPOVER_FLIGHT_SWAP_MS = 290;
/** The column's lines: the first waits for the row to land, then 24 ms apart, 170 ms each. */
export const CTX_POPOVER_STAGGER_START_MS = 130;
export const CTX_POPOVER_STAGGER_STEP_MS = 24;
export const CTX_POPOVER_STAGGER_ROW_MS = 170;
/** How many lines the stagger budgets for (the delay curve must cover the column). */
const CTX_POPOVER_STAGGER_LINES = 20;

/** The ghost's fixed placement for a measured rect. Exported for unit testing. */
export function ctxPopoverFlightPlacement(
  rect: { left: number; top: number; width: number; height: number },
): { left: string; top: string; width: string; height: string } {
  return { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` };
}

/** `prefers-reduced-motion` — the flight and the stagger are decoration, so both are skipped when asked. */
function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Gap (px) between the trigger's top edge and the bottom-anchored popover. */
const CTX_POPOVER_GAP = 8;

/** Minimum breathing room (px) between the popover's top edge and the window top, so the rounded box never sits flush against it. */
const CTX_POPOVER_VIEWPORT_MARGIN = 8;

/** Hover-intent delay (design §2.3) before the popover opens on mouseenter, so a cursor merely passing over the meter doesn't flash it open. */
const CTX_POPOVER_HOVER_DELAY_MS = 150;

/**
 * Loading-timeout guard (P2-a robustness fix): if the popover is open and
 * `contextBreakdown` is still null after this long, the request is assumed
 * lost (host/port died right at open) and the skeleton gives way to an
 * "unavailable" message instead of spinning forever.
 */
const CTX_POPOVER_LOAD_TIMEOUT_MS = 6000;

/**
 * Fixed-position anchor formula shared by the on-open effect and the
 * on-resize re-clamp (P2-b robustness fix): right edge clamped inside the
 * viewport (`clampMenuLeft`, same as ModelPill's popover), bottom pinned
 * just above the trigger, and a `maxHeight` equal to the room actually above
 * the trigger. Pure so both call sites share one formula instead of
 * duplicating the offset/clamp math. Exported for unit testing.
 *
 * `maxHeight` is what keeps an expanded step list usable: the popover is
 * bottom-anchored, so without it a long turn grows upward past the window top
 * (the window can be as short as 480 px) and the header, spend total and
 * qualifiers become unreachable. The returned height leaves the whole box on
 * screen — the body scrolls instead of the box growing upward.
 */
export function ctxPopoverAnchorFromRect(
  rect: { right: number; top: number },
  viewportWidth: number,
  viewportHeight: number,
  width: number = CTX_POPOVER_WIDTH,
): { left: number; bottom: number; maxHeight: number } {
  const roomAbove = rect.top - CTX_POPOVER_GAP - CTX_POPOVER_VIEWPORT_MARGIN;
  return {
    left: clampMenuLeft(rect.right - width, width, viewportWidth),
    bottom: viewportHeight - rect.top + CTX_POPOVER_GAP,
    maxHeight: Math.max(Math.floor(roomAbove), 0),
  };
}

/**
 * The collapsed cost summary: the total on its own row, the qualifiers
 * ("some steps price unknown", "incl. subagents ≈ $0.0040") each on their own
 * muted row, then the turn line and the footnote. Nothing here may be clipped:
 * the total row wraps, and the qualifiers are separate lines rather than a
 * " · "-joined tail that overflowed the 280 px popover.
 */
/**
 * This turn's per-step rows. At level 2 they hang under the turn toggle
 * (which owns `expanded`); at level 3 they are their own column block.
 */
/**
 * One step as the level-3 table's cells (`# · in / out · cost`, as in the
 * mockup): a single line per step instead of a wrapped sentence. Only the
 * counts the step actually reported appear — a missing side reads "—", never
 * a fabricated 0.
 */
export function formatUsageAuditStepCells(step: WireUsageAuditStep): { index: string; tokens: string; cost: string } {
  const token = (value: number | undefined) => (value === undefined ? "—" : formatCtxTokenCount(value));
  return {
    index: step.finishReason === "result" ? "Σ" : String(step.step),
    tokens: `${token(step.inputTokens)} / ${token(step.outputTokens)}`,
    cost: formatStepCost(step),
  };
}

export function UsageStepsList({ steps, rowStart }: { steps: readonly WireUsageAuditStep[]; /** Index of the list's first line in the level-3 stagger; omitted where there is no stagger (level 2). */ rowStart?: number }) {
  const rowProps = (index: number) => (rowStart === undefined ? {} : { "data-row": "", style: { "--i": rowStart + index } as CSSProperties });
  return <div className="ctx-popover-steps" role="group" aria-label="This turn's steps">
    {/* The table's header names the three columns; it is decoration for screen
        readers of the rows (each row carries the full sentence as a title). */}
    <div className="ctx-popover-step ctx-popover-step-head" aria-hidden="true">
      <span>#</span><span>in / out</span><span>cost</span>
    </div>
    {steps.map((step, index) => {
      const cells = formatUsageAuditStepCells(step);
      return <div className="ctx-popover-step" key={`${step.turnId}:${step.step}`}
        title={formatUsageAuditStepRow(step)} {...rowProps(index)}>
        <span>{cells.index}</span><span>{cells.tokens}</span><span>{cells.cost}</span>
      </div>;
    })}
  </div>;
}

export function UsageCostBlock({ ledger, turnSummary, turnSteps, generationTokensPerSecond, expanded, onToggle, stepsMode = "toggle" }: {
  generationTokensPerSecond?: number;
  ledger: UsageCostLedger;
  turnSummary: string | null;
  turnSteps: readonly WireUsageAuditStep[];
  expanded: boolean;
  onToggle: () => void;
  /** "toggle": the turn line is the step-list toggle (level 2). "summary": plain line — level 3 shows the steps in its own column. */
  stepsMode?: "toggle" | "summary";
}) {
  const total = [ledger.total, ledger.qualifier, ledger.subagentSuffix].filter((part): part is string => part !== null).join(" · ");
  const timed = turnSteps.filter((step) => step.outputTokens !== undefined && Number.isFinite(step.outputTokens) && step.outputTokens >= 0 && step.generationDurationMs !== undefined && Number.isFinite(step.generationDurationMs) && step.generationDurationMs > 0);
  const turnRate = timed.length ? 1000 * timed.reduce((sum, step) => sum + step.outputTokens!, 0) / timed.reduce((sum, step) => sum + step.generationDurationMs!, 0) : undefined;
  const rate = (value: number | undefined) => value === undefined || !Number.isFinite(value) ? "—" : `${Number(value.toFixed(1))} t/s`;
  const turnParts = stepsMode === "summary" ? formatTurnStepParts(turnSteps) : null;
  // Level 3 states the amounts as key–value rows and keeps EVERY qualifier of
  // the block — session, subagents and this turn — on one muted line below
  // them, each phrase once. Phrases that only apply to one part of the block
  // carry that scope ("this turn …", "incl. subagents …"), so the line never
  // glues two different facts into what reads as one.
  const rowQualifiers = stepsMode === "summary"
    ? [...new Set([
        ...ledger.qualifiers,
        ...(ledger.totalQualifier !== null ? [ledger.totalQualifier] : []),
        ...(turnParts?.qualifiers ?? []),
        ...(ledger.subagentQualifier !== null ? [ledger.subagentQualifier] : []),
        ...(ledger.subagentNote !== null ? [ledger.subagentNote] : []),
      ])]
    : [];
  // Level 3 is two columns of short facts (the mockup's key–value rows): the
  // sentences that read fine in the 280px dialog break into two or three
  // ragged lines in a 200px column. The same fields, label left / amount right.
  const kv = (label: string, value: string, title?: string) =>
    <div className="ctx-popover-kv" title={title}><span>{label}</span><b>{value}</b></div>;
  return <div className="ctx-popover-cost-block">
    {stepsMode === "summary" ? <div className="ctx-popover-kv-list">
      {kv(ledger.totalLabel, ledger.totalValue, total)}
      {ledger.subagentValue !== null && kv("Incl. subagents", ledger.subagentValue, ledger.subagentSuffix ?? undefined)}
      {turnParts !== null && kv(`This turn · ${turnParts.steps} step${turnParts.steps === 1 ? "" : "s"}`, turnParts.amount, turnSummary ?? undefined)}
    </div> : <>
      <div className="ctx-popover-total ctx-popover-cost-line" tabIndex={0} title={total}>{ledger.total}</div>
      {ledger.qualifier !== null && <div className="ctx-popover-total-qualifier" title={ledger.qualifier}>{ledger.qualifier}</div>}
      {ledger.subagentSuffix !== null && <div className="ctx-popover-total-sub" title={ledger.subagentSuffix}>{ledger.subagentSuffix}</div>}
    </>}
    {rowQualifiers.length > 0 && (
      <div className="ctx-popover-session">{rowQualifiers.join(" · ")}</div>
    )}
    {turnSummary !== null && (stepsMode === "summary"
      ? null
      : <>
        <button type="button" className="ctx-popover-steps-toggle ctx-popover-cost-line" aria-expanded={expanded} title={turnSummary} onClick={onToggle}>{turnSummary}</button>
        {expanded && <UsageStepsList steps={turnSteps} />}
      </>)}
    {(generationTokensPerSecond !== undefined || turnRate !== undefined) && <div className="ctx-popover-session" title="Measured from the first provider event through completion">Generation speed: session {rate(generationTokensPerSecond)} · this turn {rate(turnRate)}</div>}
    {ledger.footnote !== null && <div className="ctx-popover-session ctx-popover-footnote" tabIndex={0} title={ledger.footnote}>{ledger.footnote}</div>}
  </div>;
}

export function contextWindowSettingsTarget(
  connections: readonly ProviderConnection[], model: string | null,
  hostId: string | null | undefined, pinnedId: string | undefined,
): { connection: ProviderConnection; model: string } | null {
  const id = modelSettingsTarget(hostId, pinnedId);
  const connection = connections.find((item) => item.id === id);
  return connection !== undefined && model !== null ? { connection, model } : null;
}

export function showCustomPricingHint(target: { connection: ProviderConnection } | null, totals: WireUsageAuditTotals | null): boolean {
  return Boolean(target?.connection.providerId.startsWith("custom:") && ((totals?.unpricedSteps ?? 0) > 0 || (totals?.subagentUnpriced ?? 0) > 0));
}

/** The durable audit slice (see DesktopState.usageAudit). */
export interface CtxUsageAuditSlice {
  lastStep: WireUsageAuditStep | null;
  totals: WireUsageAuditTotals | null;
  totalSteps: number;
  list: WireUsageAuditStep[] | null;
}

/** Monochrome rank shading for the composition bar and its row dots (rank 1 = full strength). */
const CTX_SEGMENT_OPACITY: readonly number[] = [1, 0.78, 0.6, 0.46, 0.34, 0.22];

export interface CtxPopoverProps {
  level: CtxPopoverLevel;
  /** The popover's own element — the level machine measures it for the FLIP. Not needed to render markup. */
  popoverRef?: Ref<HTMLDivElement>;
  /** Fixed-position anchor from `ctxPopoverAnchorFromRect`; null before the first measurement. */
  anchor: { left: number; bottom: number; maxHeight: number } | null;
  tint: string;
  percent: number | null;
  contextUsage: ContextUsage | null;
  contextBreakdown: WireContextBreakdown | null;
  sessionTokens: SessionTokens | null;
  usageAudit: CtxUsageAuditSlice;
  latestTurnId: string | null;
  quota: CodexRateLimitsWire | null;
  now: number;
  goConnection: ProviderConnection | undefined;
  supportsContextBreakdown: boolean;
  timedOut: boolean;
  contextWindowAssumed: boolean;
  assumedHint: string;
  canSetContextWindow: boolean;
  onSetContextWindow: () => void;
  codexAccountLine: string | null;
  customPricingHint: boolean;
  /** The context section starts collapsed; the header toggles it. */
  ctxExpanded: boolean;
  onToggleContext: () => void;
  /**
   * The "Session usage" toggle: it widens the same dialog to level 3, where
   * session usage becomes the right column. The button always names what it
   * opens — there is no "Details"/"Less" pair.
   */
  onToggleDetails: () => void;
  stepsExpanded: boolean;
  onToggleSteps: () => void;
}

/**
 * The popover's markup, pure: data in, markup out, no hooks and no store — so
 * the three levels can be rendered (and laid out) without the composer.
 * `CtxPopoverRoot` below owns the level machine, the timers and the host requests.
 */
export function CtxPopover({
  level,
  popoverRef,
  anchor,
  tint,
  percent,
  contextUsage,
  contextBreakdown,
  sessionTokens,
  usageAudit,
  latestTurnId,
  quota,
  now,
  goConnection,
  supportsContextBreakdown,
  timedOut,
  contextWindowAssumed,
  assumedHint,
  canSetContextWindow,
  onSetContextWindow,
  codexAccountLine,
  customPricingHint,
  ctxExpanded,
  onToggleContext,
  onToggleDetails,
  stepsExpanded,
  onToggleSteps,
}: CtxPopoverProps) {
  const roundedPercent = percent === null ? null : Math.round(percent);
  const headline = ctxPopoverHeadline(contextUsage, roundedPercent);
  const hintUsage = ctxHintUsageLine(contextUsage);
  const rows = ctxPopoverRows(contextBreakdown);
  // Level 1 never asks the host, so it never "loads" — the skeleton belongs to the dialog.
  const loading = ctxPopoverLoading(level >= 2, contextBreakdown);
  const bodyState = ctxPopoverBodyState(supportsContextBreakdown, loading, timedOut);
  // The usage/cost block: ONE session total (subagents included), the current
  // turn, one quiet footnote. Three lines at most, so the number the owner
  // came for is the number that stands out.
  const ledger = formatUsageCostLedger(usageAudit.totals, sessionTokens);
  // Current-turn steps only (never a mix of turns): the summary line and the
  // expandable list are both built from this one array.
  const turnSteps = currentTurnSteps(usageAudit.list, latestTurnId);
  const turnStepSummary = formatTurnStepSummary(turnSteps);
  const quotaView = buildQuotaPopoverView(quota, now);
  const fillPercent = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  const cacheHit = ctxCacheHitPercent(sessionTokens);
  const cacheHitDetail = ctxCacheHitDetail(sessionTokens);
  const free = ctxFreeWindow(contextUsage);
  const totals = usageAudit.totals;
  // A second column only exists when there is something to put in it — an
  // empty column next to a divider is worse than one column. The footer row
  // that opens it follows the same rule: no data, no dead toggle.
  const hasUsage = totals !== null || turnSteps.length > 0;
  const usageColumn = level === 3 && hasUsage;
  const wide = usageColumn;
  const tokenStat = (value: number | undefined) => (value === undefined ? "—" : formatCtxTokenCount(value));

  const composition = bodyState === "rows" && rows.length > 0 && contextBreakdown !== null ? (
    <>
      <div className="ctx-popover-session">Composition of {formatCtxTokenCount(contextBreakdown.totalEstimatedTokens)}</div>
      <div className="ctx-popover-bar ctx-popover-bar-segments" aria-hidden="true">
        {rows.map((row, index) => (
          <span key={row.label} className="ctx-popover-bar-segment" style={{ width: `${row.percent}%`, opacity: CTX_SEGMENT_OPACITY[index] ?? 0.22 }} />
        ))}
      </div>
      {free !== null && (
        <div className="ctx-popover-row ctx-popover-row-free">
          <span className="ctx-popover-row-label">Free in window</span>
          <span className="ctx-popover-row-tokens">{formatCtxTokenCount(free.tokens)}</span>
          <span className="ctx-popover-row-percent">{free.percent.toFixed(1)}%</span>
        </div>
      )}
    </>
  ) : null;

  const contextBody = (
    <div className="ctx-popover-context">
      {bodyState === "skeleton" && (
        <div className="ctx-popover-skeleton" aria-label="Loading context breakdown">
          <div className="ctx-popover-skeleton-row" />
          <div className="ctx-popover-skeleton-row" />
          <div className="ctx-popover-skeleton-row" />
        </div>
      )}
      {bodyState === "empty" && (
        <div className="ctx-popover-empty">Breakdown unavailable</div>
      )}
      {bodyState === "unsupported" && (
        <div className="ctx-popover-empty">Breakdown is not available for this engine</div>
      )}
      {bodyState === "rows" && (
        <div className="ctx-popover-rows">
          {rows.map((row, index) => (
            <div className="ctx-popover-row" key={row.label} data-tokens={row.tokens}>
              <span className="ctx-popover-row-label">
                <i className="ctx-popover-row-dot" style={{ opacity: CTX_SEGMENT_OPACITY[index] ?? 0.22 }} aria-hidden="true" />
                {row.label}
              </span>
              <span className="ctx-popover-row-tokens">{formatCtxTokenCount(row.tokens)}</span>
              <span className="ctx-popover-row-percent">{row.percent.toFixed(1)}%</span>
            </div>
          ))}
        </div>
      )}
      {composition}
    </div>
  );

  return (
    <div
      ref={popoverRef}
      className={`ctx-popover${tint}`}
      data-level={level}
      data-wide={wide ? "" : undefined}
      role={level === 1 ? "tooltip" : "dialog"}
      onMouseDown={(event) => {
        const target = event.target as Element;
        if (!target.closest("button, a, input, select, textarea, [tabindex], [contenteditable=true]")) {
          event.preventDefault();
        }
      }}
      aria-label={level === 1 ? "Context window usage" : "Context window breakdown"}
      style={anchor ? { left: anchor.left, bottom: anchor.bottom, maxHeight: anchor.maxHeight } : undefined}
    >
      {level === 1 ? (
        <>
          <div className="ctx-popover-header">
            <span className="ctx-popover-title">Context window</span>
            {roundedPercent !== null && <span className="ctx-popover-headline">{contextWindowAssumed ? "\u2248" : ""}{roundedPercent}%</span>}
          </div>
          {percent !== null && <div className="ctx-popover-bar">
            <div className="ctx-popover-bar-fill" style={{ width: `${fillPercent}%` }} />
          </div>}
          {hintUsage !== null && <div className="ctx-popover-session">{hintUsage}</div>}
          {/* The assumed window is a fact, not a decoration: the hint says so in
              words instead of leaving a dotted underline under the percent. */}
          {contextWindowAssumed && <div className="ctx-popover-session ctx-popover-hint-assumed">{"\u2248"} Budget assumed — set the window in the connection settings</div>}
          {cacheHit !== null && <div className="ctx-popover-session">Cache hit rate {cacheHit}%</div>}
        </>
      ) : (
        <>
          {/* The context section is COLLAPSED by default: the header is its
              toggle, and the categories only appear once the user asks. */}
          <div className="ctx-popover-header">
            <button type="button" className="ctx-popover-header-toggle" aria-expanded={ctxExpanded} onClick={onToggleContext}>
              <span className="ctx-popover-title">Context window</span>
              {headline !== null && <span className="ctx-popover-headline">{headline}</span>}
              <span className="ctx-popover-chevron" aria-hidden="true" />
            </button>
          </div>
          {/* The only scrolling part: the header (title + `<used>/<budget>`
              headline) and the footer (Details) stay pinned while a long
              expanded turn is scrolled. `maxHeight` on the popover (from the
              anchor) bounds the whole box to the room above the trigger.
              `tabIndex` gives the scroll region keyboard access on top of the
              browser's scroll-into-view for the focusable rows inside. */}
          <div className="ctx-popover-body" tabIndex={0}>
            {contextWindowAssumed && <div className="ctx-popover-assumed">
              {assumedHint}
              {canSetContextWindow && <button type="button" className="settings-button" onClick={onSetContextWindow}>Set context window</button>}
            </div>}
            {percent !== null && <div className="ctx-popover-bar">
              <div className="ctx-popover-bar-fill" style={{ width: `${fillPercent}%` }} />
            </div>}
            {/* One DOM for every level: stacked, the column wrappers dissolve
                (`display: contents`); at level 3 they become two columns —
                context/cost/quota on the left, usage ledger/steps on the right. */}
            <div className="ctx-popover-cols">
              <div className="ctx-popover-col">
                {ctxExpanded && contextBody}
                <div className="ctx-popover-divider" />
                <UsageCostBlock ledger={ledger} turnSummary={turnStepSummary} turnSteps={turnSteps} generationTokensPerSecond={usageAudit.totals?.generationTokensPerSecond} expanded={stepsExpanded} onToggle={onToggleSteps} stepsMode={level === 3 ? "summary" : "toggle"} />
                {customPricingHint && <div className="ctx-popover-session ctx-popover-footnote">Set prices in the connection settings</div>}
                {usageAudit.list === null && usageAudit.totalSteps > 0 && (
                  <div className="ctx-popover-session">Step history: {usageAudit.totalSteps} records — reopen to load</div>
                )}
                <OpenCodeGoQuota connection={goConnection} now={now} />
                {quotaView !== null && (
                  <>
                    {quotaView.primaryLine !== null && <div className="ctx-popover-session">{quotaView.primaryLine}</div>}
                    {quotaView.secondaryLine !== null && <div className="ctx-popover-session">{quotaView.secondaryLine}</div>}
                    {quotaView.governingLine && <div className="ctx-popover-session">{quotaView.governingLine}</div>}
                    {quotaView.creditsLine !== null && <div className="ctx-popover-session">{quotaView.creditsLine}</div>}
                  </>
                )}
                {/* the quota above belongs to THIS account — name it,
                    so a session's spend is never a mystery again. */}
                {codexAccountLine !== null && (
                  <div className="ctx-popover-session ctx-popover-codex-account">{codexAccountLine}</div>
                )}
              </div>
              {usageColumn && (
                <div className="ctx-popover-col ctx-popover-col-usage">
                  {totals !== null && (
                    <div className="ctx-popover-block">
                      {/* The column's header is the collapse control: the toggle sits
                          where its content is, not in a far-away footer. It is also
                          where the footer row lands during the level-2 → 3 flight,
                          so the level machine finds it by `data-ctx-usage`. */}
                      <button type="button" className="ctx-popover-usage-toggle" data-ctx-usage="header" aria-expanded onClick={onToggleDetails}>
                        <span className="ctx-popover-label">Session usage</span>
                        <span className="ctx-popover-chevron" aria-hidden="true" />
                      </button>
                      <div className="ctx-popover-stats">
                        <div className="ctx-popover-stat" data-row="" style={{ "--i": 0 } as CSSProperties}><b>{tokenStat(sessionTokens?.input ?? totals.input)}</b><span>Input</span></div>
                        <div className="ctx-popover-stat" data-row="" style={{ "--i": 1 } as CSSProperties}><b>{tokenStat(sessionTokens?.output ?? totals.output)}</b><span>Output</span></div>
                        <div className="ctx-popover-stat" data-row="" style={{ "--i": 2 } as CSSProperties}><b>{totals.stepsReported}</b><span>Steps</span></div>
                        <div className="ctx-popover-stat" data-row="" style={{ "--i": 3 } as CSSProperties}><b>{totals.stepsWithCache}</b><span>With cache</span></div>
                      </div>
                      {cacheHit !== null && (
                        <div className="ctx-popover-meter" data-row="" style={{ "--i": 4 } as CSSProperties}>
                          <div className="ctx-popover-meter-head"><span>Cache hit rate</span><b>{cacheHit}%</b></div>
                          <div className="ctx-popover-bar"><div className="ctx-popover-bar-fill" style={{ width: `${cacheHit}%` }} /></div>
                          {cacheHitDetail !== null && <div className="ctx-popover-session" data-row="" style={{ "--i": 5 } as CSSProperties}>Latest step · {cacheHitDetail}</div>}
                        </div>
                      )}
                    </div>
                  )}
                  {turnSteps.length > 0 && (
                    <div className="ctx-popover-block">
                      <div className="ctx-popover-label" data-row="" style={{ "--i": 6 } as CSSProperties}>This turn · {turnSteps.length} step{turnSteps.length === 1 ? "" : "s"}</div>
                      <UsageStepsList steps={turnSteps} rowStart={7} />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
          {/* Level 2 only: the collapsed "Session usage" row. At level 3 the same
              toggle is the usage column's header, so the footer is gone. */}
          {level === 2 && hasUsage && (
            <div className="ctx-popover-footer">
              <button type="button" className="ctx-popover-usage-toggle" data-ctx-usage="footer" aria-expanded={false} onClick={onToggleDetails}>
                <span className="ctx-popover-label">Session usage</span>
                <span className="ctx-popover-chevron" aria-hidden="true" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Hover/focus/click-triggered popover anchored to the ctx meter. Positioning
 * mirrors ModelPill.tsx's popover (position:fixed, anchor computed from
 * `getBoundingClientRect` on open, `clampMenuLeft` reused as-is) — the SAME
 * `.composer-footer-*` `overflow:hidden` ancestor clips this popover exactly
 * like it clips ModelPill's, so a plain `bottom:100%` would be invisible
 * here too. Anchored to the trigger's RIGHT edge (not left, like ModelPill)
 * since the ctx meter sits at the far right of the footer.
 *
 * Three levels on ONE surface: 1 = the hover hint (percent, used/budget,
 * cache hit rate — non-interactive, no host requests), 2 = the click dialog
 * with the context collapsed behind its header, 3 = the same dialog widened
 * by "Session usage" into two columns.
 */
function CtxPopoverRoot({
  contextUsage,
  contextBreakdown,
  sessionTokens,
  usageAudit,
  turnStatus,
  quota,
  percent,
  tint,
  supportsContextBreakdown,
  contextWindowAssumed,
  codexAccountLine,
}: {
  contextUsage: ContextUsage | null;
  contextBreakdown: WireContextBreakdown | null;
  sessionTokens: SessionTokens | null;
  /** the durable audit slice (see DesktopState.usageAudit). */
  usageAudit: CtxUsageAuditSlice;
  turnStatus: TurnState["status"];
  quota: CodexRateLimitsWire | null;
  percent: number | null;
  tint: string;
  /** codex-profiles cut §5.2: Codex has no per-category breakdown — the popover shows an honest message instead of a skeleton (see `ctxPopoverBodyState`'s "unsupported" branch). */
  supportsContextBreakdown: boolean;
  /** the window is the assumed unknown-model fallback — show the hint. */
  contextWindowAssumed: boolean;
  /** "Codex account: <label> (default)" for a Codex session; null hides the line (core/Claude, or unknown). */
  codexAccountLine: string | null;
}) {
  const sendToHost = useTabSend();
  const latestTurnId = useTabStore((state) => state.latestTurnId);
  const model = useTabStore((state) => state.model);
  const pinnedConnection = useTabStore((state) => state.pinnedConnection);
  const modelSettingsConnectionId = useTabStore((state) => state.modelSettingsConnectionId);
  const snapshot = useSettingsStore((state) => state.snapshot);
  const contextTabStore = useTabStoreApi();
  const settingsTarget = useTabStore((state) => state.contextWindowDraft ?? null);
  useOverlayFlag(settingsTarget !== null);
  const shortcutTarget = contextWindowSettingsTarget(snapshot?.settings.provider.connections ?? [], model, modelSettingsConnectionId, pinnedConnection?.connectionId);
  const assumedHint = ctxWindowAssumedHint(contextUsage);
  const [level, setLevel] = useState<CtxPopoverLevel>(0);
  /** The context section starts collapsed and returns to collapsed on every close. */
  const [ctxExpanded, setCtxExpanded] = useState(false);
  const [quotaNow, setQuotaNow] = useState(() => Date.now());
  useEffect(() => {
    if (level < 2) return;
    const update = () => setQuotaNow(Date.now());
    update();
    const timer = window.setInterval(update, 60_000);
    const visible = () => { if (document.visibilityState === "visible") update(); };
    document.addEventListener("visibilitychange", visible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [level]);
  const runtimeEngine = useTabStore((state) => state.engine);
  const goConnection = (runtimeEngine === null || runtimeEngine.id === "core") ? snapshot?.settings.provider.connections.find(item => item.id === pinnedConnection?.connectionId) : undefined;
  const [anchor, setAnchor] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  /** Per-step list starts collapsed and returns to collapsed on every close. */
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  /** The flight in progress: its timers and the real header it keeps hidden. */
  const flightRef = useRef<{ timers: number[]; target: HTMLElement | null } | null>(null);
  /** Measured before the level changes, played out on the committed DOM. */
  const pendingFlightRef = useRef<{ from: DOMRect; left: number; width: number; height: number; expanding: boolean } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  /** A pointer press focuses the trigger too (Chromium) — the click handler owns that transition. */
  const pointerDownRef = useRef(false);
  const previousTurnStatus = useRef(turnStatus);
  /** Only the dialog (level 2+) talks to the host; the hover hint never does. */
  const interactive = level >= 2;

  useEffect(() => {
    if (shouldRefreshUsageAudit(interactive, previousTurnStatus.current, turnStatus)) {
      sendToHost({ type: "usage_audit_request" });
    }
    previousTurnStatus.current = turnStatus;
  }, [interactive, turnStatus, sendToHost]);

  function clearHoverTimer(): void {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }

  function clearCloseTimer(): void {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  /** Drops an in-flight level 2 ↔ 3 transition: no timer may outlive the box. */
  function endFlight(): void {
    const flight = flightRef.current;
    pendingFlightRef.current = null;
    if (flight === null) {
      return;
    }
    for (const timer of flight.timers) {
      window.clearTimeout(timer);
    }
    if (flight.target !== null) {
      flight.target.style.visibility = "";
    }
    // The timers that would land the ghost are gone with the flight, so the
    // ghost must be grounded here: otherwise a close mid-flight (Escape) left
    // "SESSION USAGE" hanging over the dialog with nothing left to remove it.
    const ghost = ghostRef.current;
    if (ghost !== null) {
      ghost.dataset.run = "0";
      ghost.dataset.dir = "down";
      ghost.removeAttribute("style");
    }
    const popover = popoverRef.current;
    if (popover !== null) {
      popover.style.transition = "";
      popover.style.width = "";
      popover.style.height = "";
      // `left` is deliberately left alone: it is the anchor's own value, and a
      // fixed box without it falls back to its static position.
      delete popover.dataset.flight;
      delete popover.dataset.flightCols;
      const cols = popover.querySelector<HTMLElement>(".ctx-popover-cols");
      if (cols !== null) {
        cols.style.width = "";
      }
    }
    flightRef.current = null;
  }

  function close(): void {
    clearCloseTimer();
    clearHoverTimer();
    endFlight();
    setLevel(0);
    setStepsExpanded(false);
    setCtxExpanded(false);
  }

  // Cleanup a pending hover-intent timer on unmount (e.g. a tab switch mid-hover).
  useEffect(() => () => { clearHoverTimer(); clearCloseTimer(); endFlight(); }, []);

  // Fixed-position anchor + on-open fetch (design §2.3): fires
  // `context_breakdown_request` exactly once per closed->open transition
  // (deps: `[open]` only — `sendToHost` is `useTabSend`'s stable per-tab
  // callback), never on every re-render while it stays open (the breakdown
  // is meter-static between turns; no throttle needed, design §2.3). Skips
  // the request entirely when the engine has no breakdown at all
  // (codex-profiles cut §5.2) — asking would only ever get dropped, and the
  // popover still needs its anchor to show the session-tokens/quota lines.
  // the SAME transition also fires the twin
  // `usage_audit_request` — UNCONDITIONALLY, because the audit is a core
  // feature independent of supportsContextBreakdown; a foreign host that
  // never answers leaves the list null (lazy-load skeleton posture).
  useEffect(() => {
    if (!interactive) {
      return;
    }
    if (supportsContextBreakdown) {
      sendToHost({ type: "context_breakdown_request" });
    }
    sendToHost({ type: "usage_audit_request" });
  }, [interactive, sendToHost, supportsContextBreakdown]);

  // Fixed-position anchor, re-measured per level: the width changes with the
  // level (216 / 280 / 440), so a right-edge clamp computed for one level
  // would leave the next one hanging off-screen.
  useEffect(() => {
    if (level === 0) {
      setAnchor(null);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    setAnchor(rect ? ctxPopoverAnchorFromRect(rect, window.innerWidth, window.innerHeight, ctxPopoverWidth(level)) : null);
  }, [level]);

  // Re-clamp on viewport resize while open (P2-b fix): the anchor above is a
  // one-time snapshot from open-time — narrowing the window afterwards (e.g.
  // the popover opened near the right edge, then the user shrinks the
  // window) would otherwise leave the fixed-width popover's stale `left`
  // hanging off-screen. Re-clamps in place rather than closing, so the
  // popover stays usable.
  useEffect(() => {
    if (level === 0) {
      return;
    }
    function handleResize(): void {
      const rect = triggerRef.current?.getBoundingClientRect();
      setAnchor(rect ? ctxPopoverAnchorFromRect(rect, window.innerWidth, window.innerHeight, ctxPopoverWidth(level)) : null);
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [level]);

  // The "Перелёт" itself: the box travels from the dialog's box to the wide
  // one (FLIP), the footer row flies into the column's header as a ghost, and
  // the column's lines fade in behind it. Runs only when the handler below
  // parked a measurement — a plain open/close never comes through here.
  // `useLayoutEffect` so the old box is pinned before the first paint.
  useLayoutEffect(() => {
    const pending = pendingFlightRef.current;
    const popover = popoverRef.current;
    const ghost = ghostRef.current;
    pendingFlightRef.current = null;
    if (pending === null || popover === null || ghost === null) {
      return;
    }
    const target = popover.querySelector<HTMLElement>(`[data-ctx-usage="${pending.expanding ? "header" : "footer"}"]`);
    if (target === null) {
      return;
    }
    // Measure the settled box FIRST, before the previous flight is torn down:
    // `endFlight` drops the inline left/width/height, and a fixed box without
    // `left` falls back to its static position (right under the trigger) — the
    // collapse then animated to that bogus left and left the dialog off-screen.
    const to = target.getBoundingClientRect();
    const settledWidth = popover.offsetWidth;
    const settledHeight = popover.offsetHeight;
    const settledLeft = popover.getBoundingClientRect().left;
    endFlight();
    const cols = popover.querySelector<HTMLElement>(".ctx-popover-cols");
    const settledColsWidth = cols?.getBoundingClientRect().width ?? 0;
    popover.dataset.flight = pending.expanding ? "expand" : "collapse";
    // The container query stacks the columns below 400px and the box crosses
    // that line mid-flight. Keep the wide layout it is heading to, and give
    // the columns their settled width so they never squeeze to ~120px (which
    // turned "Messages" into "Mess ages"); the box itself clips them as it
    // grows, so the content is revealed rather than re-laid out.
    if (pending.expanding && settledWidth > 400) {
      popover.dataset.flightCols = "two";
      if (cols !== null && settledColsWidth > 0) {
        cols.style.width = `${settledColsWidth}px`;
      }
    }
    popover.style.transition = "none";
    // The LEFT edge travels with the width. The box is right-clamped, so the
    // new level's left is a different number of pixels away; applying it at
    // once while pinning the old width made the box (and the ghost laid out
    // from the old rect) jump sideways before it grew.
    popover.style.left = `${pending.left}px`;
    popover.style.width = `${pending.width}px`;
    popover.style.height = `${pending.height}px`;
    void popover.offsetWidth;
    popover.style.transition = `left 220ms var(--ease-out), width 220ms var(--ease-out), height ${CTX_POPOVER_FLIGHT_RESIZE_MS}ms var(--ease-out)`;
    popover.style.left = `${settledLeft}px`;
    popover.style.width = `${settledWidth}px`;
    popover.style.height = `${settledHeight}px`;
    ghost.dataset.run = "1";
    ghost.dataset.dir = pending.expanding ? "right" : "down";
    ghost.style.transition = "none";
    Object.assign(ghost.style, ctxPopoverFlightPlacement(pending.from));
    target.style.visibility = "hidden";
    void ghost.offsetWidth;
    ghost.style.transition = "";
    Object.assign(ghost.style, ctxPopoverFlightPlacement(to));
    ghost.dataset.dir = pending.expanding ? "down" : "right";
    const swap = window.setTimeout(() => {
      ghost.dataset.run = "0";
      target.style.visibility = "";
      popover.style.transition = "";
      // `left` keeps the settled value: it is the anchor's own left, and
      // dropping it would leave the fixed box with `left: auto`.
      popover.style.left = `${settledLeft}px`;
      popover.style.width = "";
      popover.style.height = "";
      if (cols !== null) {
        cols.style.width = "";
      }
    }, CTX_POPOVER_FLIGHT_SWAP_MS);
    // The stagger attribute outlives the flight by one full delay curve, so a
    // line that arrives mid-turn still fades in instead of popping.
    const settle = window.setTimeout(() => {
      delete popover.dataset.flight;
      delete popover.dataset.flightCols;
    }, CTX_POPOVER_STAGGER_START_MS + CTX_POPOVER_STAGGER_LINES * CTX_POPOVER_STAGGER_STEP_MS + CTX_POPOVER_STAGGER_ROW_MS);
    flightRef.current = { timers: [swap, settle], target };
  }, [level]);

  // Loading-timeout guard (P2-a fix): if `context_breakdown_request` is lost
  // (host/port died right at open), `contextBreakdown` stays null forever
  // and the skeleton would otherwise spin indefinitely with no feedback.
  // Resets the moment the breakdown arrives or the popover closes; the
  // cleanup below also covers unmount (mirrors `clearHoverTimer`'s
  // discipline). Never arms when breakdown isn't supported at all — the
  // "unsupported" bodyState wins immediately, so a timer here would only
  // ever fire uselessly.
  useEffect(() => {
    if (!interactive || !supportsContextBreakdown || contextBreakdown !== null) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), CTX_POPOVER_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [interactive, contextBreakdown, supportsContextBreakdown]);

  function handleMouseEnter(): void {
    clearCloseTimer();
    if (level !== 0) {
      return;
    }
    clearHoverTimer();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setLevel(1);
    }, CTX_POPOVER_HOVER_DELAY_MS);
  }

  /**
   * Pointer leave closes only the hover hint (level 1), exactly as in the
   * mockup. Levels 2/3 are dialogs and a destination in themselves: closing
   * them when the cursor slides off would cancel what the user just opened —
   * and 3 → 2 shrinks the box out from under the cursor, so a leave handler
   * there closed the whole popover mid-collapse. Those levels close on a click
   * outside, Escape, or a second click on the indicator.
   */
  function handleMouseLeave(): void {
    clearHoverTimer();
    if (level !== 1) {
      return;
    }
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(close, 250);
  }

  function handleClick(): void {
    clearHoverTimer();
    // A click promotes the hint to the dialog; a click on the open dialog closes it.
    setLevel((current) => (current >= 2 ? 0 : 2));
  }

  /**
   * Level 2 ↔ 3 — the one transition that follows the mockup's "Перелёт". The
   * source row is measured BEFORE the level changes (after the commit it no
   * longer exists), the anchor for the new width is committed together with
   * the level (otherwise the box would jump twice), and the layout effect
   * above plays the flight out on the committed DOM.
   */
  function toggleUsageLevel(): void {
    if (level < 2) {
      return;
    }
    const expanding = level === 2;
    const popover = popoverRef.current;
    const source = popover?.querySelector<HTMLElement>(`[data-ctx-usage="${expanding ? "footer" : "header"}"]`) ?? null;
    // The anchor for the NEW width is committed together with the level,
    // otherwise the box would jump once more when the anchor effect catches up.
    const triggerRect = triggerRef.current?.getBoundingClientRect();
    if (triggerRect !== undefined) {
      setAnchor(ctxPopoverAnchorFromRect(triggerRect, window.innerWidth, window.innerHeight, ctxPopoverWidth(expanding ? 3 : 2)));
    }
    // The OS motion preference wins: no ghost, no FLIP, no stagger.
    if (popover === null || source === null || prefersReducedMotion()) {
      setLevel(expanding ? 3 : 2);
      return;
    }
    pendingFlightRef.current = { from: source.getBoundingClientRect(), left: popover.getBoundingClientRect().left, width: popover.offsetWidth, height: popover.offsetHeight, expanding };
    setLevel(expanding ? 3 : 2);
  }

  function handleFocus(): void {
    clearCloseTimer();
    clearHoverTimer();
    // A pointer press focuses the trigger as well: leave that transition to
    // `handleClick`, or the popover would open on focus and close again on
    // the click that follows. Keyboard focus opens the dialog directly — a
    // hint is not reachable from the keyboard.
    if (pointerDownRef.current) {
      return;
    }
    setLevel((current) => (current >= 2 ? current : 2));
  }

  function handleBlur(event: FocusEvent<HTMLDivElement>): void {
    if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
      close();
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape" && level !== 0) {
      event.preventDefault();
      close();
      // Returning focus to the trigger would reopen the popover through
      // `handleFocus`; the guard spans exactly this synchronous `focus()`.
      pointerDownRef.current = true;
      triggerRef.current?.focus();
      pointerDownRef.current = false;
    }
  }

  // The dialog levels (2/3) close on a pointer press outside the root and on
  // Escape — the same pair the keyboard path above gives a focused popover,
  // plus the second click on the indicator (`handleClick`). Pointer leave is
  // deliberately not one of them (see `handleMouseLeave`).
  useEffect(() => {
    if (level < 2) {
      return;
    }
    function handlePointerDown(event: MouseEvent): void {
      if (!rootRef.current?.contains(event.target as Node | null)) {
        close();
      }
    }
    function handleDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") {
        return;
      }
      close();
      // The dialog is usually unfocused here (clicking "Session usage"
      // unmounts the pressed row and leaves the focus on `<body>`), so the
      // trigger's `focus()` is the transition that matters — and it would
      // reopen the popover through `handleFocus` if it were not guarded.
      pointerDownRef.current = true;
      triggerRef.current?.focus();
      pointerDownRef.current = false;
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleDocumentKeyDown);
    };
  }, [level]);

  const roundedPercent = percent === null ? null : Math.round(percent);

  return (
    <div
      className="ctx-popover-root"
      ref={rootRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={clearCloseTimer}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`composer-ctx-meter${tint}${contextWindowAssumed ? " composer-ctx-meter-assumed" : ""}`}
        title={contextWindowAssumed ? assumedHint : undefined}
        aria-haspopup="dialog"
        aria-expanded={interactive}
        aria-label="Context window usage"
        onClick={handleClick}
        onFocus={handleFocus}
        onPointerDown={() => { pointerDownRef.current = true; }}
        onPointerUp={() => { pointerDownRef.current = false; }}
        onPointerCancel={() => { pointerDownRef.current = false; }}
        onPointerLeave={() => { pointerDownRef.current = false; }}
      >
        {percent !== null && roundedPercent !== null ? <><CtxRing percent={percent} />{ctxMeterLabel(roundedPercent, contextWindowAssumed)}</> : "Usage"}
      </button>

      {level !== 0 && (
        <CtxPopover
          level={level}
          popoverRef={popoverRef}
          anchor={anchor}
          tint={tint}
          percent={percent}
          contextUsage={contextUsage}
          contextBreakdown={contextBreakdown}
          sessionTokens={sessionTokens}
          usageAudit={usageAudit}
          latestTurnId={latestTurnId}
          quota={quota}
          now={quotaNow}
          goConnection={goConnection}
          supportsContextBreakdown={supportsContextBreakdown}
          timedOut={timedOut}
          contextWindowAssumed={contextWindowAssumed}
          assumedHint={assumedHint}
          canSetContextWindow={shortcutTarget !== null}
          onSetContextWindow={() => {
            close();
            if (shortcutTarget !== null) {
              contextTabStore.setState({ contextWindowDraft: { ...shortcutTarget, id: crypto.randomUUID() } });
            }
          }}
          codexAccountLine={codexAccountLine}
          customPricingHint={showCustomPricingHint(shortcutTarget, usageAudit.totals)}
          ctxExpanded={ctxExpanded}
          onToggleContext={() => setCtxExpanded((value) => !value)}
          onToggleDetails={toggleUsageLevel}
          stepsExpanded={stepsExpanded}
          onToggleSteps={() => setStepsExpanded((value) => !value)}
        />
      )}
      {/* The "Перелёт" ghost: the "Session usage" row in flight between the
          footer and the column's header. Mounted with the popover so a level
          change never waits for it, hidden until a flight gives it a size. */}
      {level !== 0 && (
        <div ref={ghostRef} className="ctx-flight-ghost" data-run="0" data-dir="down" aria-hidden="true">
          <span className="ctx-popover-label">Session usage</span>
          <span className="ctx-popover-chevron" aria-hidden="true" />
        </div>
      )}
      {settingsTarget !== null && snapshot !== null && (
        <Suspense fallback={null}>
          <ContextWindowSettings snapshot={snapshot} connection={settingsTarget.connection} model={settingsTarget.model}
            initialRaw={settingsTarget.raw}
            onRawChange={(raw) => contextTabStore.setState((state) => state.contextWindowDraft?.id === settingsTarget.id ? {contextWindowDraft:{...state.contextWindowDraft,raw}} : {})}
            onClose={() => contextTabStore.setState((state) => state.contextWindowDraft?.id === settingsTarget.id ? {contextWindowDraft:null} : {})} />
        </Suspense>
      )}
    </div>
  );
}

export function Composer() {
  const tabStore = useTabStoreApi();
  const initialRestored = useRef(tabStore.getState().restoredComposerDraft ?? null);
  const restoredOwned = useRef(initialRestored.current !== null);
  const [text, setText] = useState(initialRestored.current?.text ?? "");
  const [pasteBlocks, setPasteBlocks] = useState<readonly PasteBlock[]>([]);
  const [attachedImages, setAttachedImages] = useState<readonly DraftImage[]>(initialRestored.current?.images.map((image, id) => ({ ...image, id: id + 1 })) ?? []);
  const [imageError, setImageError] = useState<string | null>(null);
  // Monotonic per mount — never reset (ids stay unambiguous across sends).
  const nextPasteIdRef = useRef(1);
  const nextImageIdRef = useRef((initialRestored.current?.images.length ?? 0) + 1);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // UI audit v0.0.49 §C2: the card's measured height is what keeps the toast
  // stack off the stop/send controls — published as --composer-clearance.
  const cardRef = useRef<HTMLDivElement>(null);
  useComposerClearance(cardRef);
  // Caret position to restore after a collapse re-render (§2.3).
  const pendingCaretRef = useRef<number | null>(null);

  // Slash-command menu state (design slice-P7.23-cut.md §4.4): local to
  // Composer, never the store. `caret` mirrors the textarea's own selection
  // (updated on change/keyup/click — `slashQueryAt` is caret-relative and a
  // React `value`-controlled textarea doesn't otherwise expose live caret
  // position). `dismissed`/`selIndex` are the only pieces of menu state that
  // survive across renders; openness itself is a pure derivation from
  // `text`+`caret`+`dismissed` computed fresh on every render below — never a
  // separate boolean that could go stale (cut §4.3's "never from stale
  // state" rule, and the risk-1 Enter-swallow mitigation).
  const [caret, setCaret] = useState(0);
  const [slashSelIndex, setSlashSelIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashSkills, setSlashSkills] = useState<SlashSkill[]>([]);
  const lastSlashQueryRef = useRef<string | null>(null);
  const lastSlashItemsKeyRef = useRef("");
  const lastSlashItemIdsRef = useRef<string[]>([]);
  const slashTabId = useContext(TabContext)?.tabId;
  const projectRoot = useTabsStore((state) => {
    const tab = state.tabs.find((item) => item.tabId === slashTabId);
    return tab?.projectRoot ?? tab?.workspace;
  });
  const workspace = useTabsStore((state) => state.tabs.find((item) => item.tabId === slashTabId)?.workspace);
  // §3.8 (part B): first-run /orchestrate state — the task text
  // parked while the RolePickerDialog is up, and the dialog's visibility.
  // Local to Composer: the pending text belongs to THIS tab's composer draft
  // lifecycle, not the store. `pendingOrchestrateTask === null` means "no
  // /orchestrate submit in flight".
  const initialRolePicker = useRef(tabStore.getState().composerRolePicker ?? null);
  const rolePickerIdRef = useRef(initialRolePicker.current?.id ?? null);
  const [rolePickerOpen, setRolePickerOpen] = useState(initialRolePicker.current !== null);
  const [pendingOrchestrateTask, setPendingOrchestrateTask] = useState<string | null>(initialRolePicker.current?.task ?? null);
  // True when the mode menu's Orchestrate row (not a `/orchestrate` submit)
  // opened the first-run dialog: Save/Skip then only enable the flag.
  const [rolePickerForToggle, setRolePickerForToggle] = useState(initialRolePicker.current?.forToggle ?? false);
  const rolePickerSnapshot = useTabStore((state) => state.composerRolePicker);
  const composerMounted = useRef(false);
  useEffect(() => { composerMounted.current = true; return () => { composerMounted.current = false; }; }, []);
  useLayoutEffect(() => {
    if (rolePickerOpen) tabStore.setState((state) => state.composerRolePicker?.id === rolePickerIdRef.current ? { composerRolePicker: { ...state.composerRolePicker, task: pendingOrchestrateTask, forToggle: rolePickerForToggle } } : {});
  }, [tabStore, rolePickerOpen, pendingOrchestrateTask, rolePickerForToggle]);
  const [restoredOrchestrate, setRestoredOrchestrate] = useState(initialRestored.current?.orchestrate === "enable");
  const [restoredPicks, setRestoredPicks] = useState(initialRestored.current?.initialPicks);
  const [restoredDeliveryId, setRestoredDeliveryId] = useState(initialRestored.current?.deliveryRequestId);
  const completedImages = useTabStore((state) => state.completedComposerImages);
  const pendingImages = useTabStore((state) => state.pendingComposerImages);
  const restoreInProgress = useRef(false);
  useEffect(() => { restoreInProgress.current = false; }, [text, attachedImages]);
  useLayoutEffect(() => {
    // All tab drafts need the same lifetime: a keyed Composer unmounts on
    // tab switch, including when the user started typing without a restore.
    restoredOwned.current = true;
    const available = Math.max(0, COMPOSER_IMAGE_MAX_PER_MESSAGE - attachedImages.length);
    const additions = (completedImages ?? []).slice(0, available).map(image => ({ ...image, id: nextImageIdRef.current++ }));
    const merged = additions.length ? [...attachedImages, ...additions] : attachedImages;
    if (additions.length) setAttachedImages(merged);
    if ((completedImages?.length ?? 0) > available) tabStore.getState().setNotice({ kind: "image_attach_rejected", text: `Only ${COMPOSER_IMAGE_MAX_PER_MESSAGE} images can be attached.` });
    tabStore.setState({ ...(completedImages?.length ? { completedComposerImages: [] } : {}), restoredComposerDraft: {
      text: reconstitutePasteMarkers(text, pasteBlocks),
      images: merged.map(({ name, sizeBytes, attachment }) => ({ name, sizeBytes, attachment })),
      ...(restoredOrchestrate ? { orchestrate: "enable" as const } : {}),
      ...(restoredPicks ? { initialPicks: restoredPicks } : {}),
      ...(restoredDeliveryId ? { deliveryRequestId: restoredDeliveryId } : {}),
    } });
  }, [tabStore, text, pasteBlocks, attachedImages, restoredOrchestrate, restoredPicks, restoredDeliveryId, completedImages]);

  useLayoutEffect(() => {
    if (pendingCaretRef.current !== null) {
      textareaRef.current?.setSelectionRange(pendingCaretRef.current, pendingCaretRef.current);
      pendingCaretRef.current = null;
    }
  }, [text]);

  // R11 starter-chip insert (slice-R11-cut §3.3): INSERT only — handleSend
  // is untouched and never fires from here; the user still presses send.
  // Empty deps: the handler touches only stable setters/refs. The ref write
  // inside the updater is idempotent (StrictMode double-invoke safe).
  useEffect(() => {
    function onInsert(event: Event): void {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail !== "string" || detail.length === 0) {
        return;
      }
      setText((prev) => {
        const next = insertDraftText(prev, detail);
        pendingCaretRef.current = next.caret;
        return next.text;
      });
      // Best-effort: silently no-ops on a disabled textarea (running / not
      // ready) — the draft still updates, matching the disabled-value rules.
      textareaRef.current?.focus();
    }
    window.addEventListener(COMPOSER_INSERT_EVENT, onInsert);
    return () => window.removeEventListener(COMPOSER_INSERT_EVENT, onInsert);
  }, []);

  const sendToHost = useTabSend();
  const turn = useTabStore((state) => state.turn);
  const queueInFlight = useTabStore((state) => state.queueInFlight);
  const childSurface = useTabStore((state) => state.childSurface);
  const mode = useTabStore((state) => state.mode);
  const model = useTabStore((state) => state.model);
  const imageInput = useTabStore((state) => state.imageInput);
  // slice D: mirrors `imageInput` off the same wire messages — a
  // configured recognizer fallback re-opens the gates below without waiting
  // for the model itself to report vision support.
  const imageFallback = useTabStore((state) => state.imageFallback);
  const connection = useTabStore((state) => state.connection);
  const contextUsage = useTabStore((state) => state.contextUsage);
  const hasContextWindowDraft = useTabStore((state) => state.contextWindowDraft != null);
  const contextBreakdown = useTabStore((state) => state.contextBreakdown);
  const contextWindowAssumed = useTabStore((state) => state.contextWindowAssumed);
  const sessionTokens = useTabStore((state) => state.sessionTokens);
  const usageAudit = useTabStore((state) => state.usageAudit);
  const quota = useTabStore((state) => state.quota);
  const engine = useTabStore((state) => state.engine);
  const claudeCommandsResult = useTabStore((state) => state.claudeCommands);
  const claudeRequestRef = useRef<string | null>(null);
  // which Codex account THIS tab runs on, for the context
  // popover's account line. Main owns the answer (tab's own resolved profile +
  // registry label); the renderer only asks. The ACCOUNT cannot change under a
  // live tab, but `isDefault` can (Settings → "Make default" while this tab is
  // open), so the read is repeated on every `engines-changed` push — the same
  // signal the rest of the app uses for "the Codex registry moved".
  const composerTabId = useContext(TabContext)?.tabId ?? null;
  const [codexTabAccount, setCodexTabAccount] = useState<CodexTabAccountResult | null>(null);
  const codexEngineActive = engine?.id === "codex";
  useEffect(() => {
    if (!codexEngineActive || composerTabId === null) {
      setCodexTabAccount(null);
      return;
    }
    const api = window.anycode?.codex;
    if (typeof api?.tabAccount !== "function") return;
    let cancelled = false;
    const load = (): void => {
      void api
        .tabAccount(composerTabId)
        .then((result) => {
          if (!cancelled) setCodexTabAccount(result);
        })
        .catch(() => {});
    };
    load();
    const unsubscribe = window.anycode?.onEnginesChanged?.(load);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [codexEngineActive, composerTabId]);
  const codexAccountLine = describeCodexAccountLine(codexTabAccount);
  const pendingEngineChange = useTabStore((state) => state.pendingEngineChange);
  const shell = useTabStore((state) => state.shell);
  // the engine's live steering verdict — true means
  // a send while running becomes a mid-turn steer instead of a queued prompt.
  const steerSupported = useTabStore((s) => s.steering?.supported === true);
  const restoredDraftDeliveryId = useTabStore((s) => s.restoredComposerDraft?.deliveryRequestId);
  const isNewSession = useTabStore((state) => state.transcript.length === 0);
  const sessionWorkspace = useTabStore((state) => state.workspace);
  // §3.7 (part B): tab-scoped orchestrate flag (part A keeps it
  // from `orchestrate_changed` acks). Read here for the ModeMenu row and the
  // `/orchestrate` submit path below.
  const orchestrateActive = useTabStore((state) => state.orchestrateActive);
  const orchestration = useTabStore((state) => state.orchestration);
  const supportsOrchestration = orchestration.available;

  // Core keeps its exact legacy presentation when `engine` is null. External
  // engines declare only the controls their adapter can honour.
  const supportsCorePermissions = engine?.capabilities.supportsCorePermissions ?? true;
  const supportsModelSelection = engine?.capabilities.supportsModelSelection ?? true;
  const supportsImages = engine?.capabilities.supportsImages ?? true;
  // W3: MODEL-level gate, layered on top of the engine-level one
  // above — `supportsImages` hides the attach UI entirely for an engine that
  // never does images; `imageInput` disables it (with an explanation) for a
  // model on an engine that DOES, when this particular model doesn't.
  const modelBlocksAttach = isImageAttachBlockedByModel(imageInput, imageFallback);
  const attachmentsBlockedByModel = isSendBlockedByModelImages(imageInput, imageFallback, attachedImages.length);
  const supportsContextUsage = engine?.capabilities.supportsContextUsage ?? true;
  const supportsContextBreakdown = engine?.capabilities.supportsContextBreakdown ?? true;
  // Shell (AnyCode chrome) capabilities (design §2(f)): independent
  // of the engine above — null (core, or an engine that omitted it) defaults
  // to every shell feature enabled, mirroring the engine fallbacks.
  const shellGitReadOnly = shell?.gitReadOnly ?? true;
  const shellTerminal = shell?.terminal ?? true;
  // AnyCode's own `$skill` convention is consumed by the AgentLoop's system
  // prompt / skill port (core-loop-only) — Codex has no native skills wiring
  // (design §2(f)/residual: Codex-native skills via app-server are
  // NOT built, so the AnyCode skill list is honestly hidden rather than
  // shown as a dead insert-and-hope-it-does-something row).
  const skillsSupported = engine === null;

  // "the composer is in busy mode", not "a model turn is streaming".
  // A manual compaction is a busy phase of the session too — the Stop button
  // (its `cancel_turn` aborts the compaction host-side), the "Queue a
  // message…" placeholder and the queue-on-Enter hint all apply verbatim,
  // because a prompt sent now would be busy-rejected by the host.
  const running = isSessionBusy(turn.status);
  const switchPending = useTabStore(state => Boolean(state.pendingEngineSwitch));
  const ready = connection === "ready" && !switchPending;
  // Running no longer blocks send (F15 prompt queue): a send while running
  // enqueues instead of dispatching directly (handleSend below).
  const loadingImages = (pendingImages?.length ?? 0) > 0 || (completedImages?.length ?? 0) > 0;
  const canSend = ready && hasSendableDraft(text, attachedImages.length) && !attachmentsBlockedByModel && !loadingImages;

  // Slash-menu derivation (cut §4.3): recomputed every render from the
  // CURRENT text+caret, never carried as a separate `open` boolean.
  // `slashSkills` is the open-transition-fetched cache below (W3) — it starts
  // `[]` and is total over that, so the menu opens on commands alone even
  // before the fetch resolves.
  // Reuse, not re-derive (codex R1 P2 fix): the SAME predicate that disables
  // the ModelPill chip itself, so the slash menu's "Model" row is enabled iff
  // picking a model would actually do something.
  const slashCtx: SlashMenuCtx = {
    engineId: engine?.id ?? "core",
    mode: mode ?? "plan",
    model: model ?? "",
    running,
    ready,
    modelDisabled: modelPickDisabled(turn.status, queueInFlight, ready, engine === null),
    idle: !shouldEnqueue(turn.status, queueInFlight) && ready,
    supportsCorePermissions,
    supportsOrchestration,
    supportsModelSelection,
    supportsManualCompact: engine?.capabilities.supportsManualCompact ?? true,
    shellGitReadOnly,
    shellTerminal,
  };
  const isBareCommand = resolveBareSlashSubmit(
    reconstitutePasteMarkers(text, pasteBlocks), slashCtx, attachedImages.length, childSurface,
  ).kind !== "text";
  const isClaude = engine?.id === "claude" && !childSurface && orchestration.posture === "off" && !switchPending;
  const slashQuery = slashQueryAt(text, caret, isClaude);
  const claudeRows = isClaude && claudeCommandsResult?.requestId === claudeRequestRef.current ? claudeCommandsResult.rows : [];
  const slashItems =
    slashQuery !== null
      ? filterSlashItems(SLASH_COMMANDS, skillsSupported ? slashSkills : [], slashQuery.query, slashCtx, claudeRows)
      : [];
  const slashOpen = slashQuery !== null && !slashDismissed && slashItems.length > 0;

  useEffect(() => {
    if (!isClaude || !slashQuery || slashDismissed || !ready) { claudeRequestRef.current = null; return; }
    const requestId = crypto.randomUUID();
    claudeRequestRef.current = requestId;
    tabStore.setState({ claudeCommands: { requestId, rows: [] } });
    sendToHost({ type: "claude_commands_request", requestId });
    const timeout = setTimeout(() => { if (claudeRequestRef.current === requestId && tabStore.getState().claudeCommands?.requestId === requestId && tabStore.getState().claudeCommands?.rows.length === 0) claudeRequestRef.current = null; }, 5000);
    return () => { clearTimeout(timeout); if (claudeRequestRef.current === requestId) claudeRequestRef.current = null; };
  }, [isClaude, slashQuery !== null, slashDismissed, ready, sessionWorkspace, orchestration.protocol?.connectionId, sendToHost]);

  // Skills fetch (cut §3, gated by skillsSupported per §2(f)): once
  // per closed→open transition, cached in state for the open's lifetime
  // (deps `[slashOpen, slashTabId, skillsSupported]` — the effect only
  // re-runs when openness or engine identity flips, not on every filter
  // keystroke), same "effect keyed on the boolean, not a ref-guard" idiom as
  // CtxPopover's on-open `context_breakdown_request` fetch above. Never
  // blocks the menu: a rejected/slow promise just leaves the skills section
  // absent until (or unless) it resolves; commands render immediately
  // regardless.
  useEffect(() => {
    if (!slashOpen || !skillsSupported) {
      setSlashSkills((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    void window.anycode.skills
      .list({ tabId: slashTabId })
      .then((snapshot) => {
        if (!cancelled) {
          setSlashSkills(skillsToSlashSkills(snapshot.rows));
        }
      })
      .catch(() => {
        // Skills IO must never block or error the menu (cut §3) — the
        // commands section already rendered; the Skills section just stays
        // absent.
      });
    return () => {
      cancelled = true;
    };
  }, [slashOpen, slashTabId, skillsSupported]);

  // Render-time state adjustment (React-sanctioned "reset state when a
  // derived value changes" pattern — avoids the one-frame flicker a
  // useEffect-based reset would cause): `dismissed` clears the instant the
  // query text changes or the trigger deactivates (cut §4.3). A changed query
  // resets selection; a list update with the same query keeps the selected
  // item when it is still available. Both adjustments happen before commit.
  const slashQueryText = slashQuery?.query ?? null;
  const slashQueryChanged = slashQueryText !== lastSlashQueryRef.current;
  if (slashQueryChanged) {
    lastSlashQueryRef.current = slashQueryText;
    if (slashDismissed) {
      setSlashDismissed(false);
    }
  }
  const slashItemsKey = slashItems.map((item) => item.id).join("\0");
  if (slashQueryChanged || slashItemsKey !== lastSlashItemsKeyRef.current) {
    lastSlashItemsKeyRef.current = slashItemsKey;
    const selectedId = lastSlashItemIdsRef.current[slashSelIndex];
    const nextIndex = slashQueryChanged ? 0 : Math.max(0, slashItems.findIndex(item => item.id === selectedId && !item.disabled));
    lastSlashItemIdsRef.current = slashItems.map(item => item.id);
    if (slashSelIndex !== nextIndex) setSlashSelIndex(nextIndex);
  }

  function syncCaret(el: HTMLTextAreaElement): void {
    setCaret(el.selectionStart ?? el.value.length);
  }

  /**
   * §3.8 (part B): `/orchestrate <task>` submit flow. If the tab
   * is already orchestrate, the task submits immediately as a normal user
   * message. Otherwise, when NO roles are configured (settings.roles absent),
   * the first-run RolePickerDialog opens with the task stashed; Save writes
   * roles then proceeds, Skip proceeds with built-in defaults. Either way the
   * proceed step submits the task with atomic orchestration intent. The host
   * confirms the policy before admitting the turn.
   */
  function beginOrchestrateSubmit(taskText: string): void {
    const sourceId = tabStore.getState().restoredComposerDraft?.deliveryRequestId ?? restoredDeliveryId;
    if (unresolvedOrchestration(sourceId) || rolePickerAlreadyOpen() || imagesStillLoading() || refuseOrchestrateAttachments()) return;
    const task = taskText.trim();
    if (!ready) {
      return;
    }
    if (orchestrateActive) {
      submitOrchestrateTask(task);
      return;
    }
    setPendingOrchestrateTask(task);
    setRolePickerForToggle(false);
    // The shared first-run gate (orchestrate-start.ts) — the start screen uses the same one.
    if (needsRolePicker(resolveProfileRoles(useSettingsStore.getState().snapshot?.settings ?? {}, projectRoot))) {
      const id = crypto.randomUUID();
      rolePickerIdRef.current = id;
      tabStore.setState({composerRolePicker:{id,task,forToggle:false,deliveryRequestId:sourceId,sourceDraft:true}});
      setRolePickerOpen(true);
      return;
    }
    proceedOrchestrateSubmit(task);
  }

  function policyUnavailable(): boolean {
    const posture = tabStore.getState().orchestration.posture;
    if (posture !== "transitioning" && posture !== "quarantined") return false;
    tabStore.getState().setNotice({ kind: "slash_command_rejected", text: posture === "quarantined" ? "Session policy could not be verified. Close this tab to stop the session." : "Session policy is being applied. Your draft is retained." });
    return true;
  }

  function sendOrchestrationToggle(enabled: boolean): boolean {
    const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
    const requestId = crypto.randomUUID();
    const connectionId = connection && tabStore.getState().beginOrchestrationToggle(requestId);
    if (!connection || !connectionId) {
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Orchestration is unavailable or the session is busy." });
      return false;
    }
    try {
      sendToHost({ type: "set_orchestrate", enabled, requestId, connectionId });
      if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId, tabStore) !== connection) throw new Error("connection changed");
      return true;
    } catch {
      tabStore.getState().setPortClosed();
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Policy change was not confirmed. Reconnect or close the tab." });
      return false;
    }
  }

  function proceedOrchestrateSubmit(task: string | null = pendingOrchestrateTask): void {
    if (policyUnavailable() || imagesStillLoading() || refuseOrchestrateAttachments()) return;
    if (task && !submitOrchestrateTask(task)) return;
    tabStore.setState({composerRolePicker: null});
    setPendingOrchestrateTask(null);
    setRolePickerForToggle(false);
    setRolePickerOpen(false);
  }

  /** Claim one picker before emitting any toggle or task. */
  function finishRolePicker(id: string, expectedConnection: object): void {
    if (policyUnavailable()) return;
    const picker = tabStore.getState().composerRolePicker;
    if (!picker || picker.id !== id || picker.saveOperation || picker.completionClaim) return;
    const connected = () => !!slashTabId && tabRegistry.getLiveHostConnection(slashTabId, tabStore) === expectedConnection;
    const retain = (text: string): void => {
      tabStore.setState((state) => state.composerRolePicker?.id === id ? {composerRolePicker:{...state.composerRolePicker,completionClaim:undefined}} : {});
      tabStore.getState().setNotice({kind:"slash_command_rejected",text});
    };
    if (!connected()) {
      retain("Session disconnected or changed. The task and orchestration intent are retained; review the picker before continuing.");
      return;
    }
    if (!picker.forToggle && (imagesStillLoading() || refuseOrchestrateAttachments() || unresolvedOrchestration(picker.deliveryRequestId))) return;
    const claim = crypto.randomUUID();
    tabStore.setState((state) => state.composerRolePicker?.id === id && !state.composerRolePicker.saveOperation && !state.composerRolePicker.completionClaim
      ? {composerRolePicker:{...state.composerRolePicker,completionClaim:claim}} : {});
    if (tabStore.getState().composerRolePicker?.completionClaim !== claim) return;
    if (!connected()) {
      retain("Session disconnected or changed. The task and orchestration intent are retained; review the picker before continuing.");
      return;
    }
    let deliveryRequestId: string | undefined;
    try {
      if (picker.forToggle) {
        if (!sendOrchestrationToggle(true)) { retain("Policy change could not be sent. Review the picker."); return; }
      } else if (picker.task) {
        if (!connected()) throw new Error("connection changed");
        const requestId = crypto.randomUUID();
        const connectionId = tabStore.getState().beginOrchestrationSubmit(requestId);
        if (!connectionId) { retain("Orchestration is unavailable or the session is busy. The task is retained."); return; }
        deliveryRequestId = requestId;
        if (picker.deliveryRequestId) {
          if (!tabStore.getState().claimRecoveryAttempt(picker.deliveryRequestId,requestId,picker.task,[],undefined,{orchestrate:"enable",pickerId:id,bindDraft:picker.sourceDraft})) {
            tabStore.setState((state) => ({ orchestration: { ...state.orchestration, posture: state.orchestrateActive ? "on" : "off", pendingSubmit: null } }));
            deliveryRequestId = undefined;
            retain("Another attempt may already be in progress. Review the retained task."); return;
          }
          if (picker.sourceDraft) {restoredOwned.current = true; setRestoredDeliveryId(requestId);}
        } else {
          tabStore.getState().recordSentMessage(picker.task,[],requestId,"enable");
          tabStore.setState((state) => state.composerRolePicker?.id === id ? {composerRolePicker:{...state.composerRolePicker,deliveryRequestId:requestId}} : {});
          if (picker.sourceDraft) bindRecoveryAttempt(requestId,picker.task,[]);
        }
        if (!connected() || (picker.deliveryRequestId && recoveryAdmissionBlocked(tabStore.getState(),picker.deliveryRequestId,{ignorePendingId:requestId}))) throw new Error("connection or source changed");
        if (!slashTabId || !saveRecovery(slashTabId, tabStore.getState())) throw new Error("draft could not be saved");
        sendToHost({type:"user_message",requestId,text:picker.task,orchestrate:"enable",connectionId});
        tabStore.getState().appendUserText(requestId,picker.task);
      }
    } catch {
      if (deliveryRequestId) { tabStore.getState().markOrchestrationDeliveryUnknown(deliveryRequestId); tabStore.getState().setPortClosed(); }
      if (deliveryRequestId) tabStore.setState((state) => state.composerRolePicker?.id === id ? {composerRolePicker:{...state.composerRolePicker,deliveryRequestId}} : {});
      if (deliveryRequestId && picker.sourceDraft) setRestoredDeliveryId(deliveryRequestId);
      retain("Delivery was not confirmed. The task and orchestration intent are retained; review the session before retrying.");
      return;
    }
    if (deliveryRequestId && picker.sourceDraft) setRestoredDeliveryId(deliveryRequestId);
    tabStore.setState((state) => state.composerRolePicker?.id === id && state.composerRolePicker.completionClaim === claim ? {composerRolePicker:null} : {});
    setPendingOrchestrateTask(null);
    setRolePickerForToggle(false);
    setRolePickerOpen(false);
  }

  /** Send one text as a user message through the same wire path handleSend's idle branch uses. */
  function submitOrchestrateTask(task: string, images: readonly QueuedPrompt["images"][number][] = []): boolean {
    if (imagesStillLoading() || !task) return false;
    const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
    const requestId = crypto.randomUUID();
    const connectionId = connection && tabStore.getState().beginOrchestrationSubmit(requestId);
    if (!connection || !connectionId) {
      tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Orchestration is unavailable or the session is busy. The draft is retained."});
      return false;
    }
    const parentRequestId = tabStore.getState().restoredComposerDraft?.deliveryRequestId ?? restoredDeliveryId;
    if (parentRequestId) {
      if (!tabStore.getState().claimRecoveryAttempt(parentRequestId,requestId,task,images,restoredPicks,{orchestrate:"enable",bindDraft:true})) {
        tabStore.setState((state) => ({ orchestration: { ...state.orchestration, posture: state.orchestrateActive ? "on" : "off", pendingSubmit: null } }));
        tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Another attempt may already be in progress. Review the retained draft."}); return false;
      }
      restoredOwned.current = true; setRestoredDeliveryId(requestId);
    } else {tabStore.getState().recordSentMessage(task, images, requestId, "enable", restoredPicks); bindRecoveryAttempt(requestId,task,images);}
    try {
      tabStore.getState().appendUserText(requestId, task, images.length ? images.map(image => image.attachment) : undefined);
      if (parentRequestId && recoveryAdmissionBlocked(tabStore.getState(),parentRequestId,{ignorePendingId:requestId})) throw new Error("source changed");
      if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId, tabStore) !== connection) throw new Error("connection changed");
      if (!saveRecovery(slashTabId, tabStore.getState())) throw new Error("draft could not be saved");
      sendToHost({ type: "user_message", requestId, text: task, orchestrate: "enable", connectionId, ...(images.length ? { images: images.map(image => image.attachment) } : {}) });
      if (tabRegistry.getLiveHostConnection(slashTabId, tabStore) !== connection) throw new Error("connection changed");
      return true;
    } catch {
      tabStore.getState().markOrchestrationDeliveryUnknown(requestId);
      tabStore.getState().setPortClosed();
      tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Delivery is unconfirmed. The draft is retained for review."});
      return false;
    }
  }

  /**
   * Single exhaustive dispatch point for a selected row's intent (cut §4.1:
   * "the registry itself stays pure/testable; Composer owns the single
   * exhaustive dispatchSlashIntent switch"). `insert` is a no-op here — its
   * text replacement already happened uniformly for every intent kind in
   * `selectSlashItem` below (the token-removal and the skill-text-insert are
   * the SAME operation: replace the slash token with `intent.text` or `""`).
   * `postStripText` (§3.8) carries the draft AFTER the token
   * strip for the one intent that consumes it: `/orchestrate <task>`'s task
   * text is "whatever the slash-token removal left behind".
   */
  function dispatchSlashIntent(intent: SlashRunIntent, postStripText: string): void {
    switch (intent.kind) {
      case "set_mode_toggle":
        handleModeChange((mode ?? "plan") === "plan" ? "build" : "plan");
        break;
      case "window_event":
        window.dispatchEvent(new Event(intent.event));
        break;
      case "run_action":
        window.dispatchEvent(new CustomEvent(RUN_ACTION_EVENT, { detail: intent.action }));
        break;
      case "store_git_panel":
        tabStore.getState().gitSetPanelOpen(true);
        break;
      case "compact_now": {
        // One payload-less send. The row's own gates (hidden without
        // supportsManualCompact, gray unless truly idle) already screened the
        // menu, but the SAME availability must be rechecked here so a menu
        // mouse/Tab selection and the bare-`/compact` submit interceptor share
        // one refusal path (GitHub #14). The host is the backstop for the
        // post-check busy race (its `compact_rejected` reply).
        const verdict = resolveBareSlashSubmit("/compact", slashCtx, attachedImages.length, childSurface);
        if (verdict.kind === "refuse") {
          tabStore.getState().setNotice({ kind: "slash_command_rejected", text: verdict.reason });
        } else if (verdict.kind === "run") {
          sendToHost({ type: "compact_request" });
        }
        break;
      }
      case "settings_pane":
        window.dispatchEvent(new CustomEvent(RUN_ACTION_EVENT, { detail: "settings.open" }));
        window.dispatchEvent(new CustomEvent(SETTINGS_SELECT_PANE_EVENT, { detail: intent.pane }));
        break;
      case "orchestrate_submit":
        // §3.8: the task text is what remains of the draft after
        // selectSlashItem stripped the `/orchestrate` token.
        beginOrchestrateSubmit(postStripText);
        break;
      case "insert":
        break;
      default:
        assertNever(intent);
    }
  }

  /**
   * GitHub #14 submit-time interception: classify a WHOLE outgoing draft as a
   * bare slash command BEFORE any queue/steer/append side effect. `false`
   * means "ordinary text — keep the existing send path"; `true` means the
   * draft was fully consumed (refused with a visible notice, or run as a
   * command). Commands are never appended to the transcript and never
   * recorded as a sent message — they are not model prompts.
   */
  function trySubmitBareCommand(outgoing: string): boolean {
    const result = resolveBareSlashSubmit(outgoing, slashCtx, attachedImages.length, childSurface);
    if (result.kind === "text") {
      // A slash-shaped draft that names no command is still not a prompt on the
      // core engine: answer it locally instead of spending a model turn on
      // "I don't recognize /foo". Foreign engines keep their own slash surface
      // (Claude's allowlisted frames, Codex's own commands), so the guard is
      // core-only — the same engine-null test the skills menu uses.
      const unknown = skillsSupported
        ? unknownSlashCommandNotice(outgoing, { pathRoots: slashPathRootNames() })
        : null;
      if (unknown !== null) {
        tabStore.getState().setNotice({ kind: "slash_command_rejected", text: unknown });
        return true;
      }
      return false;
    }
    if (result.kind === "refuse") {
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: result.reason });
      return true;
    }
    if (restoredOwned.current) { restoredOwned.current = false; setRestoredPicks(undefined); setRestoredDeliveryId(undefined); tabStore.setState((state) => ({ restoredComposerDraft: null, completedComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 })); }
    setText("");
    setPasteBlocks([]);
    setCaret(0);
    dispatchSlashIntent(result.intent, "");
    return true;
  }

  /**
   * Row-selection effect (cut §4.3): removes the slash token from the draft
   * — replaced with `""` for a run-command (cut §2's "remove the slash token
   * ... whole-draft token ⇒ \"\"") or with the intent's own text for an
   * insert (skill row, W3). The token's full extent is recomputed via
   * `slashTokenEnd` rather than trusting `caret` alone, since `slashQueryAt`
   * allows a mid-token caret. Focus stays on the textarea only for an insert
   * (cut §4.3 "keep textarea focus") — a run-command may hand focus
   * elsewhere on purpose (Mode/Model summon a popover; Settings opens a
   * dialog), matching each intent's own existing focus behavior.
   */
  function selectSlashItem(index: number): void {
    const item = slashItems[index];
    if (!item || item.disabled || slashQuery === null) {
      return;
    }
    if (restoredOrchestrate && item.intent.kind !== "insert") {
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "This restored draft requires orchestration. Review it before starting a new orchestration." });
      return;
    }
    const intent = item.intent;
    if (intent.kind !== "insert" && imagesStillLoading()) return;
    if (intent.kind === "orchestrate_submit" && (rolePickerAlreadyOpen() || refuseOrchestrateAttachments())) return;
    if (intent.kind === "compact_now") {
      const verdict = resolveBareSlashSubmit("/compact", slashCtx, attachedImages.length, childSurface);
      if (verdict.kind === "refuse") {
        tabStore.getState().setNotice({ kind: "slash_command_rejected", text: verdict.reason });
        return;
      }
    }
    const tokenEnd = slashTokenEnd(text, slashQuery.start, isClaude);
    const isInsert = intent.kind === "insert";
    const isClaudeRow = item.section === "project" || item.section === "personal";
    const following = text[tokenEnd];
    const replacement = intent.kind === "insert" ? intent.text + (isClaudeRow && (following === undefined) ? " " : "") : "";
    const nextText = text.slice(0, slashQuery.start) + replacement + text.slice(tokenEnd);
    if (intent.kind === "orchestrate_submit" && unresolvedOrchestration(tabStore.getState().restoredComposerDraft?.deliveryRequestId ?? restoredDeliveryId)) return;
    setText(nextText);
    const nextCaret = slashQuery.start + replacement.length + (isClaudeRow && (following === " " || following === "\t") ? 1 : 0);
    setCaret(nextCaret);
    pendingCaretRef.current = nextCaret;
    if (isClaudeRow) {
      lastSlashQueryRef.current = slashQueryAt(nextText, nextCaret, true)?.query ?? null;
      setSlashDismissed(true);
    }
    if (isInsert) {
      textareaRef.current?.focus();
    }
    dispatchSlashIntent(item.intent, nextText);
  }

  async function addImageFiles(files: readonly File[]): Promise<void> {
    const imageFiles = files.filter((file) => file.type.startsWith("image/") || file.name.match(/\.(png|jpe?g|gif|webp)$/i));
    if (imageFiles.length === 0 || !ready || !supportsImages) {
      return;
    }
    // W3(b): a paste/drop while the CURRENT model rejects images is a
    // visible notice, never a silent no-op — the engine-level early-return
    // above stays silent (unsupported by this engine at all is unchanged,
    // pre-existing behavior); this one is new and model-specific.
    if (modelBlocksAttach) {
      tabStore.getState().setNotice({ kind: "image_attach_rejected", text: MODEL_IMAGE_ATTACH_BLOCKED_TEXT });
      return;
    }
    const snapshot = tabStore.getState();
    const slots = COMPOSER_IMAGE_MAX_PER_MESSAGE - attachedImages.length - snapshot.pendingComposerImages.length - snapshot.completedComposerImages.length;
    if (slots <= 0) {
      tabStore.getState().setNotice({ kind: "image_attach_rejected", text: `Only ${COMPOSER_IMAGE_MAX_PER_MESSAGE} images can be attached.` });
      return;
    }
    const chosen = imageFiles.slice(0, slots).map(file => ({ file, id: crypto.randomUUID() }));
    const generation = snapshot.composerImageGeneration;
    tabStore.setState((state) => ({ pendingComposerImages: [...state.pendingComposerImages, ...chosen.map(({file,id}) => ({id,name:file.name || "image"}))] }));
    if (imageFiles.length > slots) tabStore.getState().setNotice({ kind: "image_attach_rejected", text: `Only ${COMPOSER_IMAGE_MAX_PER_MESSAGE} images can be attached.` });
    for (const {file,id} of chosen) {
      if (tabStore.getState().composerImageGeneration !== generation) return;
      let result: Awaited<ReturnType<typeof readComposerImageFile>>;
      try { result = await readComposerImageFile(file); }
      catch (error) { result = {ok:false, reason: error instanceof Error ? error.message : String(error)}; }
      if (tabStore.getState().composerImageGeneration !== generation) return;
      tabStore.setState((state) => ({
        pendingComposerImages: state.pendingComposerImages.filter((item) => item.id !== id),
        ...(result.ok ? { completedComposerImages: [...state.completedComposerImages, result.image] } : {}),
      }));
      if (!result.ok) tabStore.getState().setNotice({ kind: "image_attach_rejected", text: result.reason });
    }
  }

  function rolePickerAlreadyOpen(): boolean {
    if (!tabStore.getState().composerRolePicker) return false;
    tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Finish the current role picker before opening another."});
    return true;
  }

  function unresolvedOrchestration(requestId: string | undefined): boolean {
    if (!requestId) return false;
    const unresolved = recoveryAdmissionBlocked(tabStore.getState(),requestId);
    if (unresolved) tabStore.getState().setNotice({kind:"slash_command_rejected",text:"This request may already have started. Check its delivery status before sending again."});
    return !!unresolved;
  }

  function bindRecoveryAttempt(requestId: string, draftText: string, images: readonly QueuedPrompt["images"][number][]): void {
    restoredOwned.current = true;
    tabStore.setState((state) => ({restoredComposerDraft:{...state.restoredComposerDraft,text:draftText,images,deliveryRequestId:requestId}}));
    setRestoredDeliveryId(requestId);
  }

  function sendRecoveryAttempt(requestId: string, sourceId: string, draftText: string, images: readonly QueuedPrompt["images"][number][], message: Parameters<typeof sendToHost>[0], beforeSend: () => void): boolean {
    const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId,tabStore) : null;
    if (!connection || !tabStore.getState().claimRecoveryAttempt(sourceId,requestId,draftText,images,restoredPicks ?? {},{bindDraft:true})) {
      tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Another attempt may already be in progress. Review the retained draft."});
      return false;
    }
    restoredOwned.current = true;
    setRestoredDeliveryId(requestId);
    try {
      beforeSend();
      if (recoveryAdmissionBlocked(tabStore.getState(),sourceId,{ignorePendingId:requestId})) throw new Error("source changed");
      if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId,tabStore) !== connection) throw new Error("connection changed");
      sendToHost(message);
      if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId,tabStore) !== connection) throw new Error("connection changed");
      return true;
    } catch {
      tabStore.getState().markOrchestrationDeliveryUnknown(requestId);
      tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Delivery is unconfirmed. The draft is retained for review."});
      return false;
    }
  }

  function sendNewSteer(requestId: string, draftText: string, images: readonly QueuedPrompt["images"][number][], message: Parameters<typeof sendToHost>[0], beforeSend: () => void): boolean {
    const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
    beforeSend();
    try {
      if (!connection) throw new Error("connection unavailable");
      sendToHost(message);
      if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId, tabStore) !== connection) throw new Error("connection changed");
      return true;
    } catch {
      tabStore.getState().setPortClosed();
      bindRecoveryAttempt(requestId, draftText, images);
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Delivery is unconfirmed. Review the retained message before retrying." });
      return false;
    }
  }

  function imagesStillLoading(): boolean {
    const state = tabStore.getState();
    if ((state.pendingComposerImages?.length ?? 0) === 0 && (state.completedComposerImages?.length ?? 0) === 0) return false;
    state.setNotice({ kind: "image_attach_rejected", text: "Wait for attachments to finish loading, or cancel loading before continuing." });
    return true;
  }

  function refuseOrchestrateAttachments(): boolean {
    const savedImages = tabStore.getState().restoredComposerDraft?.images.length ?? 0;
    if (attachedImages.length === 0 && savedImages === 0) return false;
    tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Remove attachments before using /orchestrate. Your draft has been kept." });
    return true;
  }

  function handleSend(): void {
    if (tabStore.getState().pendingEngineSwitch) return;
    if (policyUnavailable()) return;
    if (imagesStillLoading()) return;
    const recoverySourceId = tabStore.getState().restoredComposerDraft?.deliveryRequestId ?? restoredDeliveryId;
    if (unresolvedOrchestration(recoverySourceId)) return;
    if (supportsOrchestration && /^\s*\/orchestrate(?:\s|$)/.test(reconstitutePasteMarkers(text, pasteBlocks)) && refuseOrchestrateAttachments()) return;
    if (restoredPicks) {
      const current = tabStore.getState();
      if ((restoredPicks.model !== undefined && restoredPicks.model !== current.model) ||
          (restoredPicks.mode !== undefined && restoredPicks.mode !== current.mode) ||
          (restoredPicks.effort !== undefined && restoredPicks.effort !== current.engine?.model?.effort) ||
          (restoredPicks.reasoningEffort !== undefined && restoredPicks.reasoningEffort !== current.reasoningEffort)) {
        current.setNotice({ kind: "slash_command_rejected", text: "Apply the original draft settings and wait for confirmation before sending." });
        return;
      }
    }
    const outgoing = reconstitutePasteMarkers(text, pasteBlocks);
    if (restoredOrchestrate) {
      if (!canSend) return;
      const images = attachedImages.map(({ name, sizeBytes, attachment }) => ({ name, sizeBytes, attachment }));
      if (!submitOrchestrateTask(outgoing, images)) return;
      setText(""); setPasteBlocks([]); setAttachedImages([]); setRestoredOrchestrate(false); setRestoredPicks(undefined);
      return;
    }
    const orchestrationTask = /^\s*\/orchestrate\s+([\s\S]*\S)\s*$/.exec(outgoing)?.[1];
    if (orchestrationTask !== undefined && !supportsOrchestration) {
      tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Orchestration is unavailable in this session. Your draft has been kept." });
      return;
    }
    if (orchestrationTask !== undefined) { beginOrchestrateSubmit(orchestrationTask); return; }
    // GitHub #14: a recognized whole-draft slash command is consumed (run or
    // visibly refused) BEFORE the canSend gate and before any queue/steer/
    // append side effect — it is never delivered to the model as a prompt.
    if (trySubmitBareCommand(outgoing)) {
      return;
    }
    if (!canSend) {
      return;
    }
    const images = attachedImages.map((image) => ({
      name: image.name,
      sizeBytes: image.sizeBytes,
      attachment: image.attachment,
    }));
    if (turn.status !== "idle" && images.length === 0 && steerSupported && !recoverySourceId) {
      // Text steering is inserted at the next safe boundary. The steer frame
      // is text-only, so an image draft stays on the next-turn queue path
      // below. `steering.ready` is only the host_ready snapshot (idle at
      // that moment), so it never gates the route: the host decides. A running
      // child turn injects at the seam; when the seam cannot take the text
      // (turn ending, between steps) the host queues it in its own steer queue
      // and runs it as the next turn (`hostQueued`), or starts the turn when
      // the child is idle — nothing is parked in a renderer queue that no
      // child surface drains.
      const requestId = crypto.randomUUID();
      if (!sendNewSteer(requestId, outgoing, [], { type: "steer_message", requestId, text: outgoing }, () => {
        tabStore.getState().recordPendingSteer(requestId, outgoing, undefined, { text: outgoing, images: [] });
        tabStore.getState().markUiSteer(requestId);
      })) return;
    } else if (childSurface && turn.status !== "idle") {
      // (child surface): the host's steer queue accepts this
      // user_message immediately, so send it on the wire as usual — but the
      // transcript write is DEFERRED to the matching turn_started (delivery
      // position), recorded as a pending steer instead of an optimistic
      // append that would interleave with the running turn's output.
      const requestId = crypto.randomUUID();
      const recordSteer = () => tabStore.getState().recordPendingSteer(requestId, outgoing, images.length > 0 ? images.map((image) => image.attachment) : undefined, {text: outgoing, images});
      const message = {
        type: "user_message",
        requestId,
        text: outgoing,
        ...(images.length > 0 ? { images: images.map((image) => image.attachment) } : {}),
      } as const;
      if (recoverySourceId) { if (!sendRecoveryAttempt(requestId,recoverySourceId,outgoing,images,message,recordSteer)) return; }
      else if (!sendNewSteer(requestId, outgoing, images, message, recordSteer)) return;
    } else if (shouldEnqueue(turn.status, queueInFlight, childSurface)) {
      // NOT truly idle: either a turn is running, or a queued item was already
      // drained and is still in flight (turn momentarily "idle" but its
      // turn_started not yet acknowledged). Hold the message in the per-tab
      // queue (design slice-P7.14-cut.md §4) instead of dispatching — the
      // tab-registry drainer sends it once the tab is truly idle and unpaused.
      // Direct-sending in the in-flight window would let the host busy-reject
      // it (a drained item was already accepted) and lose the prompt.
      if (recoverySourceId) {
        if (!tabStore.getState().enqueueRecoveryPrompt(recoverySourceId,{text:outgoing,images,initialPicks:restoredPicks ?? {}})) {
          tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Another attempt may already be queued. Review the retained draft."}); return;
        }
      } else tabStore.getState().enqueuePrompt({ text: outgoing, images });
    } else {
      const requestId = crypto.randomUUID();
      // The wire protocol never echoes the user's own message back (§3 — only
      // turn_started{requestId,turnId} correlates it), so the composer is the
      // one place that appends the user_text transcript block — here in the
      // truly-idle path; a running-turn steer takes the pendingSteer path
      // above. Goes through

      // owns all transcript writes, and appendBlock flushes pending deltas
      // first so ordering stays consistent. the raw
      // text + attachments ride onto the block; the image count badge is no
      // longer appended to the live echo (thumbnails render instead).
      // W8: snapshot what actually went on the wire so a later
      // terminal retryable failure can offer to replay this same content.
      const message = {
        type: "user_message",
        requestId,
        text: outgoing,
        ...(images.length > 0 ? { images: images.map((image) => image.attachment) } : {}),
      } as const;
      const append = () => tabStore.getState().appendUserText(requestId, outgoing, images.length > 0 ? images.map((image) => image.attachment) : undefined);
      if (recoverySourceId) { if (!sendRecoveryAttempt(requestId,recoverySourceId,outgoing,images,message,append)) return; }
      else {
        const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
        tabStore.getState().recordSentMessage(outgoing, images, requestId, undefined, undefined, undefined, undefined, true);
        bindRecoveryAttempt(requestId, outgoing, images);
        try {
          if (!connection) throw new Error("connection unavailable");
          append();
          sendToHost(message);
          if (!slashTabId || tabRegistry.getLiveHostConnection(slashTabId, tabStore) !== connection) throw new Error("connection changed");
        } catch {
          tabStore.getState().markOrchestrationDeliveryUnknown(requestId);
          tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Delivery is unconfirmed. Review the retained message before retrying." });
          return;
        }
      }
    }
    if (restoredOwned.current) { restoredOwned.current = false; setRestoredPicks(undefined); setRestoredDeliveryId(undefined); tabStore.setState((state) => ({ restoredComposerDraft: null, completedComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 })); }
    setText("");
    setPasteBlocks([]);
    setAttachedImages([]);
    setImageError(null);
  }

  function handleStop(): void {
    sendToHost({ type: "cancel_turn" });
  }

  function handleModeChange(next: PermissionMode): void {
    if (modeChangeDisabled(turn.status, ready) || next === mode) {
      return;
    }
    sendToHost({ type: "set_mode", mode: next });
  }

  /**
   * §3.7 (part B): the Orchestrate row's commit —
   * `set_orchestrate`, NOT set_mode (§2.2: orchestrate is a tab-level flag;
   * the host moves the session to plan itself). Same ready-only guard as
   * handleModeChange (the host silently drops a busy toggle — the
   * between-turns discipline; ready means there is no host to send to).
   *
   * Enabling on the first run (no roles configured) asks for roles first:
   * the toggle used to enable orchestrate with no way to choose who does the
   * work. The row's own click stays the trigger, so the dialog and the chip
   * agree on what was asked for.
   */
  function handleToggleOrchestrate(next: boolean): void {
    if (!ready || next === orchestrateActive || rolePickerAlreadyOpen()) {
      return;
    }
    if (orchestrateToggleNeedsRolePicker(next, resolveProfileRoles(useSettingsStore.getState().snapshot?.settings ?? {}, projectRoot))) {
      const id = crypto.randomUUID();
      rolePickerIdRef.current = id;
      tabStore.setState({composerRolePicker:{id,task:null,forToggle:true}});
      setPendingOrchestrateTask(null);
      setRolePickerForToggle(true);
      setRolePickerOpen(true);
      return;
    }
    sendOrchestrationToggle(next);
  }

  // (cut §3.3): the engine picks reuse the SAME between-turns
  // guard as ModelPill/ModeMenu (engineControlDisabled mirrors
  // modelPickDisabled) — the host's own busy-check is the real backstop,
  // this only keeps the UI from offering a pick it knows would be dropped.
  function handleEngineModelPick(id: string): void {
    if (engineControlDisabled(turn.status, queueInFlight, ready)) {
      return;
    }
    sendToHost({ type: "set_model", model: id });
  }

  function handleEnginePresetPick(presetId: string): void {
    if (!ready) {
      return;
    }
    sendToHost({ type: "set_engine_preset", presetId });
  }

  function handleEngineEffortPick(effort: string): void {
    if (!engineEffortDisabled(turn.status, queueInFlight, ready, engine?.capabilities.supportsDeferredEffortChange === true)) sendToHost({ type: "set_engine_effort", effort });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const pastedFiles = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (pastedFiles.length > 0) {
      event.preventDefault();
      void addImageFiles(pastedFiles);
      return;
    }
    // Normalize line endings to LF up front, matching what a <textarea> itself
    // produces on a native paste/keystroke (HTML spec: `.value` is always LF).
    // Storing the raw clipboard string instead would let a CRLF clipboard
    // (Windows-sourced content, even copied on macOS) reconstitute with \r\n
    // while the ≤40-line native-paste path yields \n — breaking R7's byte-
    // identity invariant; a lone-\r clipboard would also miscount lines.
    const pasted = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!shouldCollapsePaste(pasted)) {
      return; // ≤ 40 lines (incl. empty/non-text clipboard) — native paste proceeds untouched.
    }
    event.preventDefault();
    const id = nextPasteIdRef.current++;
    const marker = makePasteMarker(id);
    const { selectionStart, selectionEnd } = event.currentTarget;
    setText(text.slice(0, selectionStart) + marker + text.slice(selectionEnd));
    setPasteBlocks((blocks) => [...blocks, { id, text: pasted, lineCount: countPasteLines(pasted) }]);
    pendingCaretRef.current = selectionStart + marker.length;
  }

  function expandPasteBlock(id: number): void {
    const block = pasteBlocks.find((b) => b.id === id);
    if (!block) {
      return;
    }
    // Reuses the tested send-path replacer for a single block: every occurrence
    // of this marker inlines the full text; the entry is then dropped for real
    // (the content now lives in the draft).
    setText(reconstitutePasteMarkers(text, [block]));
    setPasteBlocks((blocks) => blocks.filter((b) => b.id !== id));
    // The pill button unmounts once its marker is inlined; without this the
    // keyboard user who activated it drops to <body>. Return focus to the
    // textarea, where the now-inlined content is ready to edit.
    textareaRef.current?.focus();
  }

  function removeImage(id: number): void {
    setAttachedImages((images) => images.filter((image) => image.id !== id));
    setImageError(null);
    textareaRef.current?.focus();
  }

  function openImagePicker(): void {
    fileInputRef.current?.click();
  }

  function hasFiles(event: DragEvent<HTMLElement>): boolean {
    return Array.from(event.dataTransfer.items).some((item) => item.kind === "file");
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (ready && hasFiles(event)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    if (!ready || !hasFiles(event)) return;
    event.preventDefault();
    const items = Array.from(event.dataTransfer.items).flatMap((item) => {
      if (item.kind !== "file") return [];
      const file = item.getAsFile();
      return file ? [{ file, isDirectory: item.webkitGetAsEntry()?.isDirectory ?? false }] : [];
    });
    const { attachImages, insertPaths } = planComposerDrop(
      items, supportsImages && !modelBlocksAttach, workspace, window.anycode.getPathForFile,
    );
    if (insertPaths.length) {
      const input = textareaRef.current;
      const start = input?.selectionStart ?? text.length;
      const end = input?.selectionEnd ?? start;
      const before = text.slice(0, start);
      const after = text.slice(end);
      const insertion = (before && !/\s$/.test(before) ? " " : "") + insertPaths.join(" ") + (after && !/^\s/.test(after) ? " " : "");
      setText(before + insertion + after);
      pendingCaretRef.current = start + insertion.length;
      setCaret(start + insertion.length);
      input?.focus();
    }
    void addImageFiles(attachImages);
  }

  const ctxPercent = contextMeterPercent(contextUsage);
  const ctxTint =
    ctxPercent === null
      ? ""
      : ctxPercent >= 95
        ? " composer-ctx-meter-danger"
        : ctxPercent >= 80
          ? " composer-ctx-meter-warning"
          : "";

  const pills = visiblePasteBlocks(text, pasteBlocks);
  const hasDraft = text.length > 0 || attachedImages.length > 0;
  // Idle: the send-keybinding hint teaches the shortcut before first use, then
  // hides once there's a draft. Running: inverted — nothing to explain on an
  // empty draft, but a typed draft now queues on Enter instead of sending, so
  // the "queue" hint surfaces exactly then.
  // Same route test as handleSend: with live steering a text-only draft goes
  // into the running turn, so the Enter hint and button must say "steer".
  const enterSteers = steerSupported && attachedImages.length === 0 && !(restoredDraftDeliveryId ?? restoredDeliveryId);
  const hintText = composerHintText(running, enterSteers);
  const hintHidden = !ready || (running ? !hasDraft : hasDraft);
  // Capability, not a current value: the effort row is offered whenever the
  // SELECTED native model advertises levels (`engineEffortOptions`), even if
  // this session has not reported an applied effort yet.
  const nativeEffort = engine?.model !== undefined
    ? nativeEffortControl(engine.model, pendingEngineChange?.model, pendingEngineChange?.effort, handleEngineEffortPick)
    : undefined;
  const sendDisabledReason = loadingImages
    ? "Wait for attachments to finish loading or cancel loading"
    : !ready
    ? "Waiting for the session to connect"
    : attachmentsBlockedByModel
      ? MODEL_IMAGE_SEND_BLOCKED_TEXT
      : text.trim().length === 0 && attachedImages.length === 0
        ? "Type a message to send"
        : undefined;
  // The speed toggle is icon-only (a lightning bolt, like the orchestrate
  // toggle): the old text chip wrapped to two lines and inflated the chip row.
  // The state rides aria-pressed, the full label rides the tooltip, and the
  // ×1.5 multiplier only shows while Fast is on.
  const speedLabel = `${engine?.fast === undefined ? "Speed" : engine.fast ? "Fast" : "Standard"}${pendingEngineChange?.fast !== undefined ? ` → ${pendingEngineChange.fast ? "Fast" : "Standard"} (next turn)` : ""}`;
  const speedFastOn = pendingEngineChange?.fast ?? engine?.fast ?? false;

  return (
    <div
      ref={cardRef}
      className={`composer${running ? " composer-running" : ""}`}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <ClaudeBackgroundTasks />
      <BackgroundAgents />
      <PromptQueue onRestore={(item: QueuedPrompt, deliveryRequestId?: string) => {
        if (imagesStillLoading()) return false;
        if (restoreInProgress.current || text.length > 0 || attachedImages.length > 0 || pasteBlocks.length > 0) {
          tabStore.getState().setNotice({ kind: "slash_command_rejected", text: "Finish or clear the current draft before restoring another." });
          return false;
        }
        restoreInProgress.current = true;
        tabStore.setState((state) => ({ completedComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 }));
        restoredOwned.current = true;
        tabStore.setState({ restoredComposerDraft: { text: item.text, images: item.images, ...(item.orchestrate ? { orchestrate: item.orchestrate } : {}), ...(item.initialPicks ? { initialPicks: item.initialPicks } : {}), ...(deliveryRequestId ? {deliveryRequestId} : {}) } });
        setText(item.text);
        setAttachedImages(item.images.map(image => ({ ...image, id: nextImageIdRef.current++ })));
        setRestoredOrchestrate(item.orchestrate === "enable");
        setRestoredPicks(item.initialPicks);
        setRestoredDeliveryId(deliveryRequestId);
        return true;
      }} />
      {Boolean(pendingImages?.length) && <div className="composer-hint" role="status">Loading attachments: {pendingImages!.map(image => image.name).join(", ")}. <button type="button" onClick={() => tabStore.setState((state) => ({ pendingComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 }))}>Cancel loading and exclude pending files</button></div>}
      {restoredPicks && <div className="composer-hint">Original settings: {[restoredPicks.model, restoredPicks.mode, restoredPicks.effort, restoredPicks.reasoningEffort].filter(Boolean).join(" / ")}. Select these settings before sending. <button type="button" onClick={() => setRestoredPicks(undefined)}>Use current settings instead</button></div>}
      {restoredOrchestrate && <div className="composer-hint">Orchestration intent retained. This draft will not be sent as an ordinary message. <button type="button" onClick={() => setRestoredOrchestrate(false)}>Remove orchestration intent</button></div>}
      {restoredDeliveryId && <div className="composer-hint">This draft is linked to an earlier delivery. <button type="button" onClick={() => { setText(""); setPasteBlocks([]); setAttachedImages([]); setRestoredOrchestrate(false); setRestoredPicks(undefined); setRestoredDeliveryId(undefined); tabStore.setState((state) => ({pendingComposerImages:[],completedComposerImages:[],composerImageGeneration:state.composerImageGeneration + 1})); }}>Discard this draft and start a new message</button></div>}
      <RolePickerDialog
        open={rolePickerOpen}
        initialRoles={resolveProfileRoles(useSettingsStore.getState().snapshot?.settings ?? {}, projectRoot)}
        saving={rolePickerSnapshot?.saveOperation !== undefined || rolePickerSnapshot?.completionClaim !== undefined}
        draftStorage={{
          canEdit: () => { const picker = tabStore.getState().composerRolePicker; return !!picker && picker.id === rolePickerSnapshot?.id && !picker.saveOperation && !picker.completionClaim; },
          load: () => {
            const picker = tabStore.getState().composerRolePicker;
            return picker?.id === rolePickerSnapshot?.id && picker?.draft ? {draft: picker.draft, seededDraft: picker.seededDraft ?? null} : undefined;
          },
          save: (draft, seededDraft) => tabStore.setState((state) => state.composerRolePicker && state.composerRolePicker.id === rolePickerSnapshot?.id && !state.composerRolePicker.saveOperation && !state.composerRolePicker.completionClaim ? { composerRolePicker: { ...state.composerRolePicker, draft, seededDraft } } : {}),
        }}
        connections={useSettingsStore.getState().snapshot?.settings.provider.connections ?? []}
        activeConnectionId={useSettingsStore.getState().snapshot?.settings.provider.activeConnectionId}
        onSave={(roles) => {
          const picker = tabStore.getState().composerRolePicker;
          if (!picker || picker.id !== rolePickerSnapshot?.id || picker.saveOperation || picker.completionClaim) return;
          const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
          if (!connection) {
            tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Session is not connected. The task and orchestration intent are retained."});
            return;
          }
          const operation = crypto.randomUUID();
          tabStore.setState((state) => state.composerRolePicker?.id === picker.id && !state.composerRolePicker.saveOperation
            ? {composerRolePicker:{...state.composerRolePicker,saveOperation:operation}} : {});
          const claimed = tabStore.getState().composerRolePicker;
          if (claimed?.id !== picker.id || claimed.saveOperation !== operation) return;
          const finishSave = (ok: boolean): void => {
            const current = tabStore.getState().composerRolePicker;
            if (!current || current.id !== picker.id || current.saveOperation !== operation) return;
            tabStore.setState({composerRolePicker:{...current,saveOperation:undefined}});
            if (!ok || !composerMounted.current) {
              tabStore.getState().setNotice({kind:"slash_command_rejected",text:ok ? "Roles saved. Review the picker before continuing." : "Role save was not confirmed. Review the picker before retrying."});
              return;
            }
            finishRolePicker(picker.id, connection);
          };
          try {
            void useSettingsStore.getState().setPatch(rolesPatch(useSettingsStore.getState().snapshot?.settings ?? {}, roles, projectRoot))
              .then((result) => finishSave(result.ok), () => finishSave(false));
          } catch { finishSave(false); }
        }}
        onCancel={() => {
          const picker = tabStore.getState().composerRolePicker;
          if (!picker || picker.saveOperation || picker.completionClaim) return;
          if (!picker.forToggle && picker.task) {
            setText(`/orchestrate ${picker.task}`);
            setCaret(`/orchestrate ${picker.task}`.length);
          }
          tabStore.setState({ composerRolePicker: null });
          setPendingOrchestrateTask(null);
          setRolePickerForToggle(false);
          setRolePickerOpen(false);
        }}
        onSkip={() => {
          const picker = tabStore.getState().composerRolePicker;
          if (!picker || picker.id !== rolePickerSnapshot?.id || picker.saveOperation || picker.completionClaim) return;
          const connection = slashTabId ? tabRegistry.getLiveHostConnection(slashTabId, tabStore) : null;
          if (!connection) {
            tabStore.getState().setNotice({kind:"slash_command_rejected",text:"Session is not connected. The task and orchestration intent are retained."});
            return;
          }
          finishRolePicker(picker.id, connection);
        }}
      />
      {isNewSession && sessionWorkspace && <div className="composer-environment">
        <EnvironmentMenu placement="composer" />
        <SessionExtensionsMenu />
      </div>}
      {(pills.length > 0 || attachedImages.length > 0) && (
        <div className="composer-pills">
          {pills.map((block) => (
            <button
              key={block.id}
              type="button"
              className="composer-pill"
              title="Expand into the message"
              aria-label={`Expand pasted text #${block.id} (${block.lineCount} lines) into the message`}
              onClick={() => expandPasteBlock(block.id)}
            >
              Pasted #{block.id} · {block.lineCount} lines
            </button>
          ))}
          {attachedImages.map((image) => (
            <span
              key={image.id}
              className={`composer-image-pill${attachmentsBlockedByModel ? " composer-image-pill-warning" : ""}`}
              title={attachmentsBlockedByModel ? MODEL_IMAGE_SEND_BLOCKED_TEXT : image.name}
            >
              <span className="composer-image-pill-name">{image.name}</span>
              <span className="composer-image-pill-size">{formatImageSize(image.sizeBytes)}</span>
              <button
                type="button"
                className="composer-image-pill-remove"
                aria-label={`Remove ${image.name}`}
                title="Remove image"
                onClick={() => removeImage(image.id)}
              >
                <X />
              </button>
            </span>
          ))}
        </div>
      )}
      {imageError !== null && <div className="composer-image-error">{imageError}</div>}
      <textarea
        ref={textareaRef}
        className="composer-textarea"
        aria-label="Message the agent"
        aria-describedby="composer-hint"
        title={hintHidden ? undefined : hintText}
        aria-haspopup={slashOpen ? "listbox" : undefined}
        aria-controls={slashOpen ? "slash-menu-list" : undefined}
        aria-activedescendant={slashOpen ? `slash-menu-option-${slashSelIndex}` : undefined}
        aria-autocomplete={slashOpen ? "list" : undefined}
        value={text}
        disabled={!ready}
        placeholder={running ? "Queue a message… (Esc to stop)" : "Message the agent…"}
        onChange={(event) => {
          tabStore.setState((state) => state.composerRolePicker?.sourceDraft ? {composerRolePicker:{...state.composerRolePicker,sourceDraft:false}} : {});
          setText(event.target.value);
          syncCaret(event.currentTarget);
        }}
        onKeyUp={(event) => syncCaret(event.currentTarget)}
        onClick={(event) => syncCaret(event.currentTarget)}
        onPaste={handlePaste}
        onKeyDown={(event) => {
          // IME composition: pass everything through untouched (cut §4.3) —
          // neither the menu nor the send binding may react to a composing
          // keystroke's Enter/arrows. React's KeyboardEvent type doesn't
          // surface `isComposing` itself (App.tsx's global keydown handler
          // reads the same flag off a raw native KeyboardEvent instead).
          if (event.nativeEvent.isComposing) {
            return;
          }
          // GitHub #14: an unshifted Enter on a recognized bare command is
          // intercepted BEFORE menu selection so a disabled row (busy/child/
          // unsupported) still gets a visible reason instead of a silent
          // no-op. Shift+Enter and the menu's Tab completion are untouched.
          if (event.key === "Enter" && !event.shiftKey) {
            const resolved = resolveBareSlashSubmit(
              reconstitutePasteMarkers(text, pasteBlocks),
              slashCtx,
              attachedImages.length,
              childSurface,
            );
            if (resolved.kind !== "text") {
              event.preventDefault();
              handleSend();
              return;
            }
          }
          if (slashOpen) {
            switch (event.key) {
              case "ArrowDown":
                event.preventDefault();
                setSlashSelIndex((i) => slashMenuReduce({ selectedIndex: i, dismissed: slashDismissed }, { kind: "down" }, slashItems.length).selectedIndex);
                return;
              case "ArrowUp":
                event.preventDefault();
                setSlashSelIndex((i) => slashMenuReduce({ selectedIndex: i, dismissed: slashDismissed }, { kind: "up" }, slashItems.length).selectedIndex);
                return;
              case "Enter":
              case "Tab":
                event.preventDefault();
                selectSlashItem(slashSelIndex);
                return;
              case "Escape":
                // stopPropagation so the App-level turn.interrupt Esc binding
                // never fires from a menu-dismissal keystroke (cut risk 2).
                event.preventDefault();
                event.stopPropagation();
                setSlashDismissed(true);
                return;
              default:
                break;
            }
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            handleSend();
          }
        }}
      />
      {slashOpen && (
        <SlashMenu items={slashItems} selectedIndex={slashSelIndex} onSelect={selectSlashItem} onHover={setSlashSelIndex} />
      )}
      <div className="composer-footer">
        <div className="composer-footer-left">
          {/* `mode` is null only before host_ready — which is exactly when the
              connection isn't `ready`, so the chip is disabled in that window;
              the neutral "plan" fallback is a cosmetic default for the greyed,
              non-interactive chip and never reflects an actionable state.
              Design §2(f)/item 5: the engine badge lives ONLY in
              SessionHeader now — no duplicate here. (cut §2(d)):
              Codex's own permission-preset menu is a SEPARATE,
              presentation-driven control — core's ModeMenu/permission
              vocabulary is never used for it (`supportsCorePermissions`
              stays false for Codex, so the two are mutually exclusive). */}
          {supportsCorePermissions && <ModeMenu mode={mode ?? "plan"} disabled={modeChangeDisabled(turn.status, ready)} onChange={handleModeChange} {...(supportsOrchestration ? { orchestrateActive, onToggleOrchestrate: handleToggleOrchestrate } : {})} />}
          {!supportsCorePermissions && supportsOrchestration && (
            // Icon-only toggle (the start-screen draft toggle's footprint):
            // the text chip wrapped to two lines and inflated the chip row.
            // State reads off aria-pressed; the label rides title/aria-label.
            <button
              type="button"
              className="orchestrate-toggle"
              aria-pressed={orchestrateActive}
              aria-label={orchestrateActive ? "Orchestration is on: child agents do the work" : "Orchestrate: delegate work to child agents"}
              title={orchestrateActive ? "Orchestration is on: child agents do the work" : "Orchestrate: delegate work to child agents"}
              disabled={engineControlDisabled(turn.status, queueInFlight, ready) || orchestration.posture === "transitioning" || orchestration.posture === "quarantined"}
              onClick={() => handleToggleOrchestrate(!orchestrateActive)}
            >
              <Orchestrate />
            </button>
          )}
          {engine?.permissions && (
            <EnginePresetMenu
              permissions={engine.permissions}
              pendingPresetId={pendingEngineChange?.activePresetId}
              disabled={!ready}
              onPick={handleEnginePresetPick}
            />
          )}
          {engine?.id === "codex" && engine.model?.available.find((model) => model.id === (pendingEngineChange?.model ?? engine.model?.current))?.supportsFast && (
            <button
              type="button"
              className="speed-toggle"
              aria-label="Codex speed"
              aria-pressed={speedFastOn}
              disabled={!ready}
              title={`${speedLabel}. Fast is quicker but consumes your usage limit faster. Changes apply on the next turn.`}
              onClick={() => sendToHost({ type: "set_engine_fast", fast: !(pendingEngineChange?.fast ?? engine.fast) })}
            >
              <Lightning />
              {speedFastOn && <span className="speed-toggle-mult">×1.5</span>}
              {pendingEngineChange?.fast !== undefined && <span className="model-pill-midturn">next turn</span>}
            </button>
          )}
          {supportsImages && (
            <>
              <input
                ref={fileInputRef}
                className="composer-file-input"
                type="file"
                accept={IMAGE_ACCEPT}
                multiple
                tabIndex={-1}
                onChange={(event) => {
                  void addImageFiles(Array.from(event.currentTarget.files ?? []));
                  event.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className="composer-attach"
                aria-label="Attach image"
                title={modelBlocksAttach ? MODEL_IMAGE_ATTACH_BLOCKED_TEXT : "Attach image"}
                disabled={!ready || modelBlocksAttach}
                onClick={openImagePicker}
              >
                <ImageIcon />
              </button>
            </>
          )}
          {/* item 4: Codex's model catalog comes from the engine
              projection (doctor/app-server), never AnyCode's provider
              catalog — ModelPill (settings-store-backed) is core-only. */}
          <EngineSwitchPicker />
          {supportsModelSelection &&
            (engine?.model ? (
              <EngineModelMenu model={engine.model} fast={engine.model.available.find((model) => model.id === engine.model?.current)?.supportsFast ? engine.fast : false} pendingModel={pendingEngineChange?.model} disabled={engineEffortDisabled(turn.status, queueInFlight, ready, engine.capabilities.supportsDeferredEffortChange === true && nativeEffort !== undefined)} modelDisabled={engineControlDisabled(turn.status, queueInFlight, ready)} onPick={handleEngineModelPick} {...(nativeEffort !== undefined ? { effort: nativeEffort } : {})} />
            ) : (
              <ModelPill />
            ))}
        </div>
        {/* Always in the DOM as the textarea's aria-describedby target
            (R17 a11y) — visually hidden by default (never a footer
            row); a wide composer shows it inline (app.css container query),
            and the same text rides the textarea/send hover titles. */}
        <span
          id="composer-hint"
          className={`composer-hint visually-hidden${hintHidden ? " composer-hint-hidden" : ""}`}
        >
          {hintText}
        </span>
        <div className="composer-footer-right">
          {(hasContextWindowDraft || (supportsContextUsage &&
            (ctxPercent !== null || usageAudit.totals !== null || sessionTokens !== null || codexAccountLine !== null))) && (
              <CtxPopoverRoot
                contextUsage={contextUsage}
                contextBreakdown={contextBreakdown}
                sessionTokens={sessionTokens}
                usageAudit={usageAudit}
                turnStatus={turn.status}
                quota={quota}
                percent={ctxPercent}
                tint={ctxTint}
                supportsContextBreakdown={supportsContextBreakdown}
                contextWindowAssumed={contextWindowAssumed === true}
                codexAccountLine={codexAccountLine}
              />
            )}
          {running ? (
            <>
              {hasSendableDraft(text, attachedImages.length) && (() => {
                const label = enterSteers ? "Steer" : "Queue";
                const hint = enterSteers ? "Steer: add to the running turn now (Enter)" : "Queue: send after this turn finishes (Enter)";
                return (
                  <button
                    type="button"
                    className={`composer-send composer-send-labeled${enterSteers ? " composer-send-steer" : ""}`}
                    aria-label={enterSteers ? "Steer message" : "Queue message"}
                    title={attachmentsBlockedByModel ? MODEL_IMAGE_SEND_BLOCKED_TEXT : hint}
                    disabled={loadingImages || (attachmentsBlockedByModel && !isBareCommand)}
                    onClick={handleSend}
                  >
                    {label}<span className="composer-send-key" aria-hidden="true">↵</span>
                  </button>
                );
              })()}
              {engine?.id === "codex" && !loadingImages && !restoredOrchestrate && !restoredPicks && text.trim() && attachedImages.length === 0 && (
                <button type="button" className="composer-send composer-send-labeled composer-send-steer" aria-label="Steer active Codex turn" title="Steer: add to the running turn now" onClick={() => {
                  if (imagesStillLoading()) return;
                  // GitHub #14: the explicit Codex steer must not leak a known
                  // bare command to the model either — classify first.
                  if (unresolvedOrchestration(tabStore.getState().restoredComposerDraft?.deliveryRequestId ?? restoredDeliveryId)) return;
                  const outgoing = reconstitutePasteMarkers(text, pasteBlocks);
                  if (trySubmitBareCommand(outgoing)) {
                    return;
                  }
                  sendToHost({ type: "steer_message", requestId: crypto.randomUUID(), text: outgoing });
                  if (restoredOwned.current) { restoredOwned.current = false; setRestoredPicks(undefined); setRestoredDeliveryId(undefined); tabStore.setState((state) => ({ restoredComposerDraft: null, completedComposerImages: [], composerImageGeneration: state.composerImageGeneration + 1 })); }
                  setText("");
                  setPasteBlocks([]);
                }}>Steer</button>
              )}
              <button
                type="button"
                className="composer-stop"
                aria-label="Stop"
                title="Stop (Esc)"
                onClick={handleStop}
              >
                <Stop />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="composer-send"
              aria-label="Send"
              title={sendDisabledReason ?? (hintHidden ? undefined : hintText)}
              disabled={loadingImages || (!canSend && !isBareCommand)}
              onClick={handleSend}
            >
              <ArrowUp />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
