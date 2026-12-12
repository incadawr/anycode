import { checkedNativeBase, nativeConfigDigest, recoveryNativeBase, type NativeRecovery } from "../../native-base.js";
import type { RuntimeNativeBase } from "@anycode/core";
/**
 * The small, native Codex session runtime. It intentionally does not compose
 * AnyCode's AgentLoop or any of its tools: the app-server owns those policies.
 *
 * Turn lifecycle (cut §2(b)) — the two invariants that make Stop safe:
 *
 *  1. ONE abort-promise is raced into EVERY await of the turn, so an abort that
 *     lands while `notifications().next()` is parked is observed immediately.
 *     Polling `signal.aborted` between awaits (the previous shape) never fires
 *     while the iterator sits idle, which left the turn `running` forever.
 *  2. `sendInterruptOnce()` is latched per turn. A repeated `turn/interrupt` is
 *     a live black hole — the second call does not answer while the turn is
 *     settling (L9) — so "exactly once" is a correctness requirement, not an
 *     optimization. Every interrupt is additionally bounded by
 *     CODEX_TURN_INTERRUPT_TIMEOUT_MS.
 *
 * Aborting before the `turn/start` response exists cannot interrupt anything
 * yet (there is no native turn id), so the intent is latched and the interrupt
 * is sent the instant the id arrives. Afterwards the notification stream is
 * drained — bounded by CODEX_POST_INTERRUPT_SETTLE_MS — to the terminal
 * `turn/completed`, which the translator maps to `loop_end:cancelled`.
 */

import type { AgentEvent, CodexRateLimitsWire, HistoryItem, ImageAttachment, PermissionMode, ReasoningEffort } from "@anycode/core";
import { orchestrationDeveloperBlock, orchestrationTurnReminder } from "@anycode/core";
import { OrchestrationNotReadyError, type OrchestrationPolicy } from "../../orchestration-policy.js";
import { captureBaseConfig, orchestrationOverrides, requireCompleteReadback, verifyConfig, verifyReadOnlyEcho, type BaseConfig } from "./orchestration-policy.js";
import {
  CODEX_BOOT_RPC_TIMEOUT_MS,
  CODEX_BRIDGE_SETTLE_MS,
  CODEX_POST_INTERRUPT_SETTLE_MS,
  CODEX_TURN_INTERRUPT_TIMEOUT_MS,
  CODEX_TURN_START_TIMEOUT_MS,
} from "../../../shared/codex-timeouts.js";
import type { EngineModelChoice, EnginePermissionPreset } from "../../../shared/protocol.js";
import type { EngineBootstrap } from "../bootstrap.js";
import type { EngineCapabilities, RunTurnOptions, SessionEngine } from "../session-engine.js";
import type { EngineBridgeBroker } from "../../permission-broker.js";
import { CodexApprovalBridge, type ActiveCodexTurn } from "./approval-bridge.js";
import type { CodexPatchAutoApprovalPolicy } from "./patch-auto-approval.js";
import { AppServerClient, type AppServerClientOptions } from "./app-server-client.js";
import { CodexModelCatalog } from "./catalog.js";
import { decodeCodexContextUsage, TurnTranslator } from "./event-translator.js";
import { NATIVE_PERSISTED, projectCodexHistory, type CodexThreadRead } from "./history-projection.js";
import {
  DEFAULT_CODEX_PRESET,
  codexPresetChoices,
  findCodexPreset,
  isEffectivePostureWeaker,
  type CodexPermissionPresetDefinition,
} from "./presets.js";
import { CollabAgentCardIndex } from "./collab-agent-index.js";
import { CodexQuotaTracker } from "./quota.js";
import type { CodexShadowLogPort } from "./shadow-log.js";
import { TurnItemIndex } from "./turn-item-index.js";
import { CODEX_THREAD_COMPACT_START_METHOD } from "./protocol.js";
import { manualCompactionUnavailableReason } from "../../../shared/manual-compaction.js";
import type { JsonRpcNotification } from "./protocol.js";
import {
  WINDOWS_SANDBOX_READINESS_METHOD,
  decodeWindowsSandboxReadiness,
  type WindowsSandboxReadinessStatus,
} from "./protocol.js";

/** Resume-history projection cap (cut §2(e)); pagination of `thread/read` beyond this is a documented residual. */
export const CODEX_HISTORY_MAX_ITEMS = 200;
/** Cap on a shadow-logged command's captured output (cut §2(e): outputHead capped at 8 KiB). */
const SHADOW_OUTPUT_HEAD_CAP = 8192;

export const CODEX_NOT_SIGNED_IN = "Codex is not signed in — run `codex login` in a terminal, then start a new Codex session.";

/**
 * (probe-only): the two Windows-sandbox readiness
 * boot-notice messages (named so tests assert the exact text).
 */
export const WINDOWS_SANDBOX_NOT_CONFIGURED_MESSAGE = "Codex Windows sandbox is not configured; commands may run unsandboxed.";
export const WINDOWS_SANDBOX_UPDATE_REQUIRED_MESSAGE =
  "Codex Windows sandbox needs a one-time setup (update required); commands may run unsandboxed until then.";

/**
 * Backstop only. Notifications addressed to a foreign thread (or to no thread
 * at all — `mcpServer/startupStatus/updated`, `remoteControl/status/changed`)
 * are dropped before this counter, so ordinary between-turn chatter can never
 * false-terminate a turn (cut §1.6 hazard).
 */
const PRE_TURN_NOTIFICATION_LIMIT = 256;

export const CODEX_ENGINE_CAPABILITIES: EngineCapabilities = {
  supportsCorePermissions: false,
  supportsRewind: false,
  supportsWorkflow: false,
  supportsGitMutations: false,
  // C-bug-1 (codex-profiles cut §5): the translator genuinely reports
  // provider-fed usage from `thread/tokenUsage/updated`; keeping this false
  // was the defect that hid a working ctx meter behind the Composer gate.
  supportsContextUsage: true,
  // No per-category breakdown exists on the Codex wire — stays false so the
  // popover honestly hides the breakdown block instead of skeletoning it.
  supportsContextBreakdown: false,
  supportsInteractiveApprovals: false,
  costAccounting: false,
  // a Codex session now selects among the app-server's OWN models
  // (`model/list`), validated host-side against that catalog. This flag means
  // "this engine can switch model", NOT "AnyCode's provider catalog applies" —
  // the provider catalog is never consulted for a Codex session.
  supportsModelSelection: true,
  // The effort axis stays engine-internal: Codex efforts are free-form strings
  // per model (low…ultra), not core's fixed ReasoningEffort union, so no core
  // effort selector is exposed. The engine still re-asserts the thread's own
  // effective effort on every turn (see turnSettingsOverride).
  supportsReasoningEffort: true,
  supportsDeferredEffortChange: true,
  // The app-server accepts native image items. Per-model admission is still
  // fail-closed through `imageInputEnabled()` below, based on `model/list`.
  supportsImages: true,
  supportsTasks: false,
  supportsFileSnapshots: false,
  supportsManualCompact: true,
};

const CODEX_BRIDGED_CAPABILITIES: EngineCapabilities = {
  ...CODEX_ENGINE_CAPABILITIES,
  supportsInteractiveApprovals: true,
};

/** Converts AnyCode's validated raw-base64 attachment into the app-server's native image item. */
function codexImageInput(attachment: ImageAttachment): { type: "image"; url: string } {
  return { type: "image", url: `data:${attachment.mediaType};base64,${attachment.data}` };
}

/** Every bound is frozen in shared/codex-timeouts.ts; overrides exist for tests only. */
export interface CodexEngineTimeouts {
  compactUsageWaitMs: number;
  bootRpcMs: number;
  turnStartMs: number;
  interruptMs: number;
  postInterruptSettleMs: number;
  /**
   * bound on the engine's PRE-TERMINAL join of cancelled bridged
   * children (Stop path only). After the native turn/completed arrives, the
   * engine waits up to this long for each cancelled `anycode_agent` call to
   * emit its REAL terminal event (status + child-session target + subagent
   * card) BEFORE emitting turn_end/loop_end — without it, the live parent
   * card stayed "running"/final null until a reload while the durable
   * AgentCardLog already had the cancelled snapshot. A child that never
   * settles is given up on inside this bound; Stop never waits longer.
   */
  bridgeSettleMs: number;
  /**
   * Back-off before each retry of a `turn/interrupt` the server refused with
   * `-32600` "no active turn to interrupt". Engine-LOCAL on purpose:
   * shared/codex-timeouts.ts is frozen (block C0), and this is not a bound on a
   * server round-trip — it is the shape of a client-side retry schedule. The
   * override exists for tests only, exactly like the four bounds above.
   */
  interruptRetryDelaysMs: readonly number[];
}

export const DEFAULT_CODEX_ENGINE_TIMEOUTS: CodexEngineTimeouts = {
  compactUsageWaitMs: 1000,
  bootRpcMs: CODEX_BOOT_RPC_TIMEOUT_MS,
  turnStartMs: CODEX_TURN_START_TIMEOUT_MS,
  interruptMs: CODEX_TURN_INTERRUPT_TIMEOUT_MS,
  postInterruptSettleMs: CODEX_POST_INTERRUPT_SETTLE_MS,
  bridgeSettleMs: CODEX_BRIDGE_SETTLE_MS,
  // Attempts land at t≈0, 25, 75, 175 and 375ms. The live reject window measured
  // on codex-cli 0.144.3 closes by ~25ms after `turn/start` answers, so the
  // schedule keeps a 4x margin over it while staying two orders of magnitude
  // inside the 10s post-interrupt settle deadline: a Stop the server refuses can
  // never be mistaken for a wedged turn.
  interruptRetryDelaysMs: [25, 50, 100, 200],
};

/**
 * The app-server's answer to a `turn/interrupt` that arrives before the turn is
 * interruptible (measured: within ~10-25ms of `turn/start` answering, even
 * though it answered with a REAL turn id). Detected duck-typed, on the `code`
 * AppServerClient now carries — never on the free-form message.
 */
const NO_ACTIVE_TURN_RPC_CODE = -32600;

function isNoActiveTurnRejection(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "number" && code === NO_ACTIVE_TURN_RPC_CODE;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timeouts(overrides?: Partial<CodexEngineTimeouts>): CodexEngineTimeouts {
  return { ...DEFAULT_CODEX_ENGINE_TIMEOUTS, ...overrides };
}

type ThreadResult = {
  thread?: { id?: unknown };
  model?: unknown;
  /** Effective-settings echo (cut §2(k).2) — consulted ONLY for the drift check, never reverse-mapped to a preset. */
  approvalPolicy?: unknown;
  sandbox?: unknown;
  reasoningEffort?: unknown;
  serviceTier?: unknown;
};
type AccountResult = { account?: unknown; requiresOpenaiAuth?: unknown };
type TurnResult = { turn?: { id?: unknown } };

export interface CodexEngineConnectOptions {
  client: AppServerClient;
  workspace: string;
}

export interface ConnectedCodexEngine {
  engine: CodexEngine;
  threadId: string;
  model: string;
  initialContextUsage?: { estimatedTokens: number; budgetTokens: number; source: "provider" };
  /** The preset the session is running under; the host persists it verbatim in the session `mode` column (cut §2(k).4). */
  presetId: string;
}

/**
 * The model/preset the session should boot with: the draft argv choice for a new
 * session, the persisted row for a resumed one. Both are UNVALIDATED opaque
 * strings at this point (they come from the renderer / an older DB row); every
 * one of them is checked here, host-side, before any RPC carries it.
 */
export interface CodexSessionSelection {
  orchestrationRecovery?: NativeRecovery;
  model?: string;
  presetId?: string;
  /** Draft effort tier (profile `effort:`), resolved against the live catalog; unrecognized degrades to the model default. */
  effort?: string;
  fast?: boolean;
  /**
   * exclude /tmp and $TMPDIR from the workspaceWrite writable
   * roots (codex children). The 4682 rework pairs this with `childTempDir`:
   * the exclusion is only non-breaking because every tmp consumer inside the
   * child is simultaneously redirected to the private dir.
   */
  excludeTmpRoots?: boolean;
  /**
   * rework: the codex child's PRIVATE temp dir
   * (`~/.anycode/tmp/<childSessionId>`, created 0700 by the boot site, also
   * exported as TMPDIR/TMPPREFIX/TMP/TEMP in the app-server spawn env).
   * Rides the selection exactly like `excludeTmpRoots` and is appended to the
   * workspaceWrite `writableRoots` on every turn/start override. Undefined =
   * an owner tab: no extra root, no tmp exclusion, byte-identical policy.
   */
  childTempDir?: string;
  /** A resumed session's stored ids predate this slice; an unrecognized one is a silent default, not a user error. */
  origin?: "draft" | "persisted";
}

/** Result of a host-side settings change request. `ok:false` never reaches the wire — it becomes a recoverable UI error. */
export type CodexSettingsChange =
  | { ok: true; model: string; activePresetId: string; effort?: string; fast?: boolean; resetFast?: boolean }
  | { ok: false; reason: string };

/** Everything the engine needs to re-assert the full effective posture on every turn (cut §2(k).1). */
interface CodexEngineSettings {
  offVerified?: boolean;
  workspace: string;
  catalog: CodexModelCatalog;
  model: string;
  preset: CodexPermissionPresetDefinition;
  /**
   * Free-form Codex effort string for the CURRENT model (NOT core's
   * ReasoningEffort); undefined -> `effort` is omitted from the override.
   * The per-model memory lives in `effortsByModel`.
   */
  effort?: string;
  /** Remembered effort per model id, restored when switching back. */
  effortsByModel: Map<string, string>;
  fast?: boolean;
  speedOverride?: boolean;
  /** exclude /tmp and $TMPDIR from the workspaceWrite sandbox writable roots. */
  excludeTmpRoots?: boolean;
  /** rework: the child's private temp dir, appended to the workspaceWrite writable roots. */
  childTempDir?: string;
  /** Boot-time warnings (unusable draft model, posture drift) — flushed into the first turn's event stream. */
  notices: AgentEvent[];
}

function warning(message: string): AgentEvent {
  return { type: "engine_notice", level: "warning", message };
}

/**
 * Resolves the preset id a session boots with. An unknown id can only come from
 * a stale renderer or a session row (whose `mode` column holds a
 * CORE permission mode such as "build") — neither is a user-visible error, so
 * both quietly become the default posture. A DRAFT id the user actually chose is
 * different: if it does not exist, the user is told.
 */
function resolvePreset(selection: CodexSessionSelection | undefined, notices: AgentEvent[]): CodexPermissionPresetDefinition {
  const fallback = findCodexPreset(DEFAULT_CODEX_PRESET)!;
  const requested = selection?.presetId;
  if (requested === undefined) return fallback;
  const preset = findCodexPreset(requested);
  if (preset !== undefined) return preset;
  if (selection?.origin === "draft") {
    notices.push(warning(`Codex permission preset "${requested}" is unknown; using "${fallback.label}" instead.`));
  }
  return fallback;
}

/**
 * Resolves the model id to put on `thread/start`. Returns undefined whenever the
 * choice cannot be POSITIVELY validated against the live catalog — the server's
 * own default model is then used. This is the L7 fail-closed rule: an id that
 * cannot be proven to exist is never sent, because the server would accept it,
 * burn a turn on it, and fail late.
 */
function resolveModel(
  catalog: CodexModelCatalog,
  selection: CodexSessionSelection | undefined,
  notices: AgentEvent[],
): string | undefined {
  const requested = selection?.model;
  if (requested === undefined) return undefined;
  if (!catalog.available) {
    notices.push(warning(`Codex could not read its model list, so "${requested}" could not be verified; the default model is used.`));
    return undefined;
  }
  if (!catalog.has(requested)) {
    notices.push(warning(`Codex model "${requested}" is no longer available; the default model is used.`));
    return undefined;
  }
  return requested;
}

/** Effective settings from the thread echo — the ONLY server-side statement about posture (there is no `thread/settings/updated`, L6). */
function effectiveSettings(result: ThreadResult): { approvalPolicy?: unknown; sandbox?: unknown; effort?: string } {
  const effort = typeof result.reasoningEffort === "string" && result.reasoningEffort.length > 0 ? result.reasoningEffort : undefined;
  return {
    approvalPolicy: result.approvalPolicy,
    sandbox: result.sandbox,
    ...(effort !== undefined ? { effort } : {}),
  };
}

/** One warning, at most, when the server's posture is genuinely weaker than the preset promises (cut §2(k).2). */
function driftNotice(preset: CodexPermissionPresetDefinition, result: ThreadResult, notices: AgentEvent[]): void {
  if (!isEffectivePostureWeaker(preset, effectiveSettings(result))) return;
  notices.push(
    warning(
      `Codex reports a weaker sandbox than the "${preset.label}" preset; the preset is re-applied on the next turn.`,
    ),
  );
}

async function verifyRecoveryOff(client: CodexClient, selection: CodexSessionSelection | undefined,
  preset: CodexPermissionPresetDefinition, echo: ThreadResult, forwarded: Record<string, unknown> = {}, workspace: string, timeoutMs: number): Promise<boolean> {
  if (!selection?.orchestrationRecovery) return false;
  const base = recoveryNativeBase(selection.orchestrationRecovery, "codex");
  if (base && echo.model !== base.model) throw new Error("Codex OFF model was not confirmed");
  const expected = preset.threadParams;
  const sandbox = record(echo.sandbox);
  const kind = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" }[expected.sandbox];
  if (!sandbox || sandbox.type !== kind || (kind !== "dangerFullAccess" && sandbox.networkAccess !== false)
    || !(echo.approvalPolicy === expected.approvalPolicy || expected.approvalPolicy === "untrusted" && echo.approvalPolicy === "on-request"))
    throw new Error("Codex OFF native posture was not confirmed");
  const response = await client.request<{ config: unknown }>("config/read", { cwd: workspace, includeLayers: true }, { timeoutMs });
  requireCompleteReadback(response);
  captureBaseConfig(response, forwarded);
  if (base?.engine === "codex" && nativeConfigDigest({ config: response.config, forwarded }) !== base.configDigest)
    throw new Error("Codex base config digest changed");
  return true;
}

/** Boot-time settings assembly, shared by the fresh-start and resume paths. */
function buildSettings(
  workspace: string,
  catalog: CodexModelCatalog,
  preset: CodexPermissionPresetDefinition,
  result: ThreadResult,
  model: string,
  notices: AgentEvent[],
  requestedEffort?: string,
  excludeTmpRoots?: boolean,
  childTempDir?: string,
  requestedFast?: boolean,
): CodexEngineSettings {
  driftNotice(preset, result, notices);
  // The model is the SERVER-CONFIRMED one from the thread echo, so the effort is
  // resolved against what the thread actually runs, not against what was asked for.
  // A profile-declared requestedEffort (draft `--engine-effort`) outranks the
  // thread echo; if the model cannot honor it, resolveEffort's fallback tier is
  // used and a warning says so.
  const effort = catalog.resolveEffort(model, requestedEffort ?? effectiveSettings(result).effort);
  if (requestedEffort !== undefined && effort !== requestedEffort) {
    notices.push(
      warning(`Requested effort "${requestedEffort}" is unavailable for model "${model}"; the model default "${effort ?? "default"}" is used.`),
    );
  }
  const effortsByModel = new Map<string, string>();
  if (effort !== undefined) {
    effortsByModel.set(model, effort);
  }
  return {
    workspace,
    catalog,
    model,
    preset,
    ...(effort !== undefined ? { effort } : {}),
    effortsByModel,
    ...(catalog.get(model)?.supportsFast && (["priority", "fast", "default"].includes(result.serviceTier as string) || result.serviceTier === null) ? { fast: result.serviceTier === "priority" || result.serviceTier === "fast" } : {}),
    ...(requestedFast !== undefined && catalog.get(model)?.supportsFast ? { fast: requestedFast, speedOverride: requestedFast } : {}),
    ...(excludeTmpRoots !== undefined ? { excludeTmpRoots } : {}),
    ...(childTempDir !== undefined ? { childTempDir } : {}),
    notices,
  };
}

/** Narrow transport seam keeps lifecycle tests independent from a real child. */
export interface CodexClient {
  afterInitializeBuiltinSkills?(timeoutMs: number): Promise<void>;
  request<T>(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
  notify(method: string, params?: unknown): void;
  notifications(): AsyncIterable<JsonRpcNotification>;
  /**
   * Optional synchronous tap on the raw notification stream, invoked in wire
   * order at dispatch time. The pull-based `notifications()` iterator is driven
   * by the UI consumer and can therefore lag behind an approval request that
   * the transport dispatches in the same stdout chunk; the approval modal must
   * still be able to describe the item (see TurnItemIndex), so item details are
   * indexed here, ahead of the consumer.
   */
  observeNotifications?(observe: (notification: JsonRpcNotification) => void): () => void;
  close(): Promise<void>;
}

import type { CodexAgentCardLogPort } from "./agent-card-log.js";

export interface CodexEngineCreateOptions extends Omit<AppServerClientOptions, "bootstrap" | "onServerRequest"> {
  /** Durable replacement for a fresh thread that has no rollout yet. */
  persistOrchestrationThreadId?: (oldId: string, newId: string) => Promise<void>;
  agentBridge?: import("./dynamic-tool-bridge.js").CodexDynamicToolBridge;
  onMcpNotification?: (notification: JsonRpcNotification) => void;
  agentCardLog?: CodexAgentCardLogPort;
  bootstrap: EngineBootstrap;
  workspace: string;
  broker: EngineBridgeBroker;
  /** policy for accepting a provably in-workspace file change without asking; absent = always ask. */
  patchAutoApproval?: CodexPatchAutoApprovalPolicy;
  timeouts?: Partial<CodexEngineTimeouts>;
  /** Draft (new session) or persisted (resume) model/preset choice; validated host-side, never trusted. */
  selection?: CodexSessionSelection;
  /** Host-owned shadow command log (cut §2(e)); absent only in tests that do not exercise resume-history. */
  shadowLog?: CodexShadowLogPort;
  /**
   * one-shot boot notices (e.g. the codex child's "profile
   * maxTurns is not enforced" warning) seeded into the native session's
   * notices queue — drained exactly once on the first `runTurn`, like every
   * other boot notice. Never a Codex protocol field.
   */
  bootNotices?: AgentEvent[];
  /**
   * MCP servers forwarded to the app-server on thread/start /
   * thread/resume via `config.mcp_servers` (built by codex/mcp-thread-config.ts
   * from core-resolved specs). Native Codex still merges ambient per-name
   * entries from its profile config.toml — OUR supplied map wins collisions;
   * entries absent from the map keep whatever the profile provides. Each
   * product boot uses a FRESH app-server, so an empty/absent map cannot
   * resurrect a previously forwarded map; within-process reconfiguration is
   * not a product path. Never written to config.toml, never on argv.
   */
  mcpForward?: {
    servers?: Record<string, unknown>;
    notices?: AgentEvent[];
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

/** The `item.type` of an `item/completed` notification, or undefined for a malformed one. */
function completedItemType(notification: JsonRpcNotification): string | undefined {
  const item = record(record(notification.params)?.item);
  return typeof item?.type === "string" ? item.type : undefined;
}

function nativeThread(result: ThreadResult, operation: string): { threadId: string; model: string } {
  const threadId = result.thread?.id;
  const model = result.model;
  if (typeof threadId !== "string" || threadId.length === 0 || typeof model !== "string" || model.length === 0) {
    throw new Error(`Codex ${operation} returned no usable thread id and model`);
  }
  return { threadId, model };
}

/**
 * Defensively coerces a raw `thread/read` response into `CodexThreadRead`
 * (cut §2(l) tolerant-decoder convention — an unexpected shape degrades to
 * "no history", never a boot-time throw). `turns` on the raw value is used
 * verbatim when present and array-shaped; every item's own field access is
 * ALREADY duck-typed/optional in history-projection.ts.
 */
function asThreadRead(value: unknown, fallbackThreadId: string): CodexThreadRead {
  const root = record(value);
  const thread = record(root?.thread);
  const id = typeof thread?.id === "string" && thread.id.length > 0 ? thread.id : fallbackThreadId;
  const turns = Array.isArray(thread?.turns) ? (thread.turns as CodexThreadRead["thread"]["turns"]) : [];
  return { thread: { id, turns } };
}

/** Resolves once on abort and never rejects; the listener is always removed. */
function watchAbort(signal: AbortSignal): { promise: Promise<void>; dispose(): void } {
  if (signal.aborted) return { promise: Promise.resolve(), dispose: () => {} };
  let listener: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    listener = () => resolve();
    signal.addEventListener("abort", listener, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener("abort", listener) };
}

// Codex reports its replacement-history estimate with zero request counters.
// Ordinary compaction request usage must not be mistaken for the new context.
function compactedContextUsage(params: unknown): Extract<AgentEvent, { type: "context_usage" }> | null {
  const last = record(record(record(params)?.tokenUsage)?.last);
  if (!last || last.inputTokens !== 0 || last.cachedInputTokens !== 0 ||
      last.outputTokens !== 0 || last.reasoningOutputTokens !== 0 ||
      typeof last.totalTokens !== "number" || last.totalTokens <= 0) return null;
  return decodeCodexContextUsage(params);
}

interface SettleDeadline {
  promise: Promise<{ kind: "settle-timeout" }>;
  cancel(): void;
}

function deadline(ms: number): SettleDeadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<{ kind: "settle-timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "settle-timeout" }), ms);
  });
  return { promise, cancel: () => { if (timer !== undefined) clearTimeout(timer); } };
}

/**
 * Boot quota pull (codex-profiles cut §6.1): runs AFTER the native thread
 * exists (`thread/start`/`thread/resume`), so the starting snapshot rides
 * `EnginePresentation.quota` on the first `ui_ready`. Params discipline
 * (amendment §A3.7): `account/rateLimits/read` is called WITHOUT a params key
 * — unlike `account/read`, whose `params: {}` is schema-mandated. Never
 * boot-fatal: quota is additive presentation data, and a session must boot
 * (and run) without it. On resume this is also the §5.4 rule: quotas are
 * available immediately; context comes from a native usage notification when available.
 */
async function pullQuotaSnapshot(client: CodexClient, timeoutMs: number): Promise<CodexQuotaTracker> {
  const tracker = new CodexQuotaTracker();
  try {
    tracker.seedFromRead(await client.request("account/rateLimits/read", undefined, { timeoutMs }));
  } catch {
    // The block is simply hidden until a later push/pull delivers data.
  }
  return tracker;
}

export async function initializeAndVerifyAccount(
  client: CodexClient,
  timeoutMs: number,
  experimentalApi = false,
  platform: NodeJS.Platform = process.platform,
): Promise<WindowsSandboxReadinessStatus | undefined> {
  await client.request("initialize", {
    clientInfo: { name: "anycode", title: "AnyCode", version: "0.0.0" },
    capabilities: { experimentalApi },
  }, { timeoutMs });
  client.notify("initialized");
  await client.afterInitializeBuiltinSkills?.(timeoutMs);
  const account = await client.request<AccountResult>("account/read", {}, { timeoutMs });
  const requiresOpenaiAuth = typeof account.requiresOpenaiAuth === "boolean" ? account.requiresOpenaiAuth : undefined;
  // Doctor row 7 (cut §4.2, main/codex-doctor.ts:778-785), byte-identical
  // semantics: a null account with requiresOpenaiAuth:false is a READY
  // api-key/bedrock profile, not signed-out — a null-account check alone
  // false-negatives that config.toml setup.
  if ((account.account === null || account.account === undefined) && requiresOpenaiAuth !== false) {
    throw new Error(CODEX_NOT_SIGNED_IN);
  }
  // (probe-only): on Windows, ask the app-server
  // whether its SEPARATE Windows-sandbox protocol family is usable. Never
  // fatal and never sends setupStart: a probe that errors or times out (old
  // binary without the method) degrades to `undefined`, and a
  // notConfigured/updateRequired answer is RETURNED (not thrown) so the
  // caller surfaces it as a boot notice. Refusing the boot is an owner
  // decision that waits for the live Windows measurement (step 2).
  // Other platforms skip the probe entirely (no extra RPC).
  if (platform !== "win32") return undefined;
  const readiness = await client
    .request(WINDOWS_SANDBOX_READINESS_METHOD, undefined, { timeoutMs })
    .then(decodeWindowsSandboxReadiness)
    .catch(() => undefined);
  return readiness;
}

/**
 * (probe-only): Windows sandbox readiness. Never
 * fatal, never sent setupStart — an error/timeout degrades to a notice, and
 * non-win32 callers skip the probe entirely. macOS/Linux behavior unchanged.
 * An UNANSWERED probe (`undefined` — old binary without the method) also
 * stays silent: unknown is not "not configured", and a false alarm on every
 * legacy Windows boot would train users to ignore the notice.
 */
export function windowsSandboxNotice(
  platform: NodeJS.Platform,
  status: WindowsSandboxReadinessStatus | undefined,
): AgentEvent | null {
  if (platform !== "win32") return null;
  if (status === undefined || status === "ready") return null;
  return {
    type: "engine_notice",
    level: "warning",
    message: status === "updateRequired" ? WINDOWS_SANDBOX_UPDATE_REQUIRED_MESSAGE : WINDOWS_SANDBOX_NOT_CONFIGURED_MESSAGE,
  };
}

/**
 * Testable native ordering: handshake/account are complete before a thread
 * exists, and the model catalog is read before the FIRST id ever reaches the
 * wire — a draft model that no longer exists is caught here, not by a burned
 * turn (L7). The `thread/start` response is what confirms the initial values
 * (DoD-2): the model reported back by the server is the one the session
 * runs and persists, whatever was asked for.
 */
export async function createNativeCodexSession(
  client: CodexClient,
  workspace: string,
  approvals?: CodexApprovalBridge,
  overrides?: Partial<CodexEngineTimeouts>,
  selection?: CodexSessionSelection,
  shadowLog?: CodexShadowLogPort,
  agentBridge?: import("./dynamic-tool-bridge.js").CodexDynamicToolBridge,
  agentCardLog?: CodexAgentCardLogPort,
  bootNotices?: AgentEvent[],
  mcpForward?: { servers?: Record<string, unknown>; notices?: AgentEvent[] },
): Promise<ConnectedCodexEngine> {
  if (selection?.orchestrationRecovery) {
    const base = recoveryNativeBase(selection.orchestrationRecovery, "codex");
    selection = { ...selection, presetId: base?.preset ?? "read-only", model: base?.model ?? selection.model, effort: base?.effort };
  }
  const bounds = timeouts(overrides);
  const readiness = await initializeAndVerifyAccount(client, bounds.bootRpcMs, agentBridge !== undefined, process.platform);
  const catalog = await CodexModelCatalog.load(client);
  const notices: AgentEvent[] = [...(bootNotices ?? [])];
  // (probe-only): a non-ready Windows sandbox rides
  // the existing boot-notices drain (settings.notices, flushed on the first
  // runTurn) — null on every non-win32 boot, so nothing changes elsewhere.
  const sandboxNotice = windowsSandboxNotice(process.platform, readiness);
  if (sandboxNotice !== null) notices.push(sandboxNotice);
  // controlled forwarding notices drain independently of the map.
  if (mcpForward?.notices !== undefined) notices.push(...mcpForward.notices);
  const preset = resolvePreset(selection, notices);
  const model = resolveModel(catalog, selection, notices);
  const result = await client.request<ThreadResult>("thread/start", {
    cwd: workspace,
    approvalPolicy: preset.threadParams.approvalPolicy,
    approvalsReviewer: preset.threadParams.approvalsReviewer,
    sandbox: preset.threadParams.sandbox,
    ...(agentBridge ? { dynamicTools: agentBridge.declarations() } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(mcpForward?.servers !== undefined && Object.keys(mcpForward.servers).length > 0
      ? { config: { mcp_servers: mcpForward.servers } }
      : {}),
  }, { timeoutMs: bounds.bootRpcMs });
  const offVerified = await verifyRecoveryOff(client, selection, preset, result, mcpForward?.servers, workspace, bounds.bootRpcMs);
  const native = nativeThread(result, "thread/start");
  const quota = await pullQuotaSnapshot(client, bounds.bootRpcMs);
  const settings = buildSettings(workspace, catalog, preset, result, native.model, notices, selection?.effort, selection?.excludeTmpRoots, selection?.childTempDir, selection?.fast);
  settings.offVerified = offVerified;
  return {
    // A fresh thread has zero prior turns: no history to hydrate, and the
    // FIRST turn this launch runs is native turn ordinal 0 (cut §2(e)).
    engine: new CodexEngine(client, native.threadId, approvals, overrides, settings, shadowLog, 0, [], quota, agentBridge, agentCardLog),
    ...native,
    presetId: preset.id,
  };
}

/**
 * Strict native resume: the stored ref is used verbatim and never replaced.
 * Posture survives the resume through the PERSISTED preset id (cut §2(k).4), not
 * through the server echo — L8 makes the echo unusable as a source of truth
 * (`untrusted` comes back as `on-request`). The posture is then re-asserted in
 * full on the next `turn/start`, so a resumed thread converges regardless of
 * what the server currently believes.
 */
export async function resumeNativeCodexSession(
  client: CodexClient,
  workspace: string,
  externalSessionRef: string,
  approvals?: CodexApprovalBridge,
  overrides?: Partial<CodexEngineTimeouts>,
  selection?: CodexSessionSelection,
  shadowLog?: CodexShadowLogPort,
  agentBridge?: import("./dynamic-tool-bridge.js").CodexDynamicToolBridge,
  agentCardLog?: CodexAgentCardLogPort,
  bootNotices?: AgentEvent[],
  mcpForward?: { servers?: Record<string, unknown>; notices?: AgentEvent[] },
): Promise<ConnectedCodexEngine> {
  if (selection?.orchestrationRecovery) {
    const base = recoveryNativeBase(selection.orchestrationRecovery, "codex");
    selection = { ...selection, presetId: base?.preset ?? "read-only", model: base?.model ?? selection.model, effort: base?.effort };
  }
  const bounds = timeouts(overrides);
  const readiness = await initializeAndVerifyAccount(client, bounds.bootRpcMs, agentBridge !== undefined, process.platform);
  const catalog = await CodexModelCatalog.load(client);
  const notices: AgentEvent[] = [...(bootNotices ?? [])];
  // (probe-only): same drain as thread/start — null
  // on every non-win32 boot.
  const sandboxNotice = windowsSandboxNotice(process.platform, readiness);
  if (sandboxNotice !== null) notices.push(sandboxNotice);
  // same controlled-notices drain as thread/start — independent of
  // whether any server survived serialization.
  if (mcpForward?.notices !== undefined) notices.push(...mcpForward.notices);
  const preset = resolvePreset(selection, notices);
  let initialContextUsage: ConnectedCodexEngine["initialContextUsage"];
  const unobserve = client.observeNotifications?.((notification) => {
    if (notification.method !== "thread/tokenUsage/updated") return;
    const params = record(notification.params);
    if (params?.threadId !== externalSessionRef) return;
    const usage = record(params.tokenUsage);
    const tokens = record(usage?.last)?.totalTokens;
    const budget = usage?.modelContextWindow;
    if (typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 && typeof budget === "number" && Number.isFinite(budget) && budget > 0) {
      initialContextUsage = { estimatedTokens: tokens, budgetTokens: budget, source: "provider" };
    }
  });
  try {
  const resumed = await client.request<ThreadResult>("thread/resume", {
    threadId: externalSessionRef,
    ...(selection?.orchestrationRecovery && selection.model ? { model: selection.model } : {}),
    cwd: workspace,
    ...preset.threadParams,
    // 4764 review F17: the fresh app-server of THIS boot has no memory of the
    // previous launch's dynamic tools either — exactly like config.mcp_servers
    // above, the declarations must ride the resume or a resumed
    // session silently loses every anycode_agent/anycode_browser_* tool while
    // the bridge handler stays wired (the model just never sees the tools).
    // dynamicTools lives in the experimental API (initialize capabilities),
    // which agentBridge !== undefined already negotiated above.
    ...(agentBridge ? { dynamicTools: agentBridge.declarations() } : {}),
    // the fresh app-server of THIS boot has no memory of a previous
    // forward — config.mcp_servers must ride the resume too, or a resumed
    // session silently loses every forwarded MCP server (cross-process resume
    // respawns servers; probe xp-a/xp-b evidence).
    ...(mcpForward?.servers !== undefined && Object.keys(mcpForward.servers).length > 0
      ? { config: { mcp_servers: mcpForward.servers } }
      : {}),
  }, { timeoutMs: bounds.bootRpcMs });
  const offVerified = await verifyRecoveryOff(client, selection, preset, resumed, mcpForward?.servers, workspace, bounds.bootRpcMs);
  const native = nativeThread(resumed, "thread/resume");
  if (native.threadId !== externalSessionRef) {
    throw new Error("Codex thread/resume returned a different native thread");
  }
  // The resume-history hydration (cut §2(e)) runs exactly here, ONCE, before
  // any new turn: `thread/read` is the only call that ever carries the full
  // native `turns[]` array (`thread/resume`'s own response does not).
  const rawRead = await client.request<unknown>(
    "thread/read",
    { threadId: native.threadId, includeTurns: true },
    { timeoutMs: bounds.bootRpcMs },
  );
  const threadRead = asThreadRead(rawRead, native.threadId);
  const quota = await pullQuotaSnapshot(client, bounds.bootRpcMs);
  const shadow = shadowLog !== undefined ? await shadowLog.list(native.threadId) : [];
  const historyItems = projectCodexHistory(threadRead, shadow, {
    maxItems: CODEX_HISTORY_MAX_ITEMS,
    ...(agentCardLog ? { agentPresentations: await agentCardLog.list() } : {}),
    // A thread with turns but zero shadow rows is either pre-slice or
    // resumed on another machine (cut §2(e) degradation (a)) — the fallback
    // marker documents the gap rather than silently showing an incomplete
    // transcript. A brand-new thread (zero turns) has nothing to lose either way.
    shadowMissing: shadow.length === 0 && (threadRead.thread.turns?.length ?? 0) > 0,
  });
  // The live turns THIS launch runs continue the native turns[] sequence —
  // its current length is exactly the ordinal the next turn will occupy.
  const baseTurnOrdinal = threadRead.thread.turns?.length ?? 0;
  // A model that vanished from the catalog between sessions must not silently
  // ride the next turn/start override: fall back to the thread's own model and
  // say so (recoverable, DoD-2), rather than burning the user's turn.
  const stored = resolveModel(catalog, selection, notices);
  const model = stored ?? native.model;
  const settings = buildSettings(workspace, catalog, preset, resumed, model, notices, selection?.effort, selection?.excludeTmpRoots, selection?.childTempDir, selection?.fast);
  settings.offVerified = offVerified;
  return {
    engine: new CodexEngine(client, native.threadId, approvals, overrides, settings, shadowLog, baseTurnOrdinal, historyItems, quota, agentBridge, agentCardLog),
    threadId: native.threadId,
    model,
    presetId: preset.id,
    ...(model === native.model && initialContextUsage !== undefined ? { initialContextUsage } : {}),
  };
  } finally { unobserve?.(); }
}

/** Starts a new native thread before anything is persisted. */
/** Soft-allow version warning rides the boot notices to the session start. */
function withVersionWarning(notices: AgentEvent[] | undefined, versionWarning: string | null): AgentEvent[] | undefined {
  return versionWarning === null ? notices : [...(notices ?? []), warning(versionWarning)];
}

export async function startCodexEngine(options: CodexEngineCreateOptions): Promise<ConnectedCodexEngine> {
  let engine: CodexEngine | null = null;
  const approvals = new CodexApprovalBridge({
    broker: options.broker,
    activeTurn: () => engine?.activeTurnDetails ?? null,
    denyApprovals: () => engine?.denyOrchestrationApprovals() ?? false,
    // (cross-review F1): the thread's cwd is the boot workspace,
    // so fileChange approvals mint containment facts against that root.
    workspace: options.workspace,
    ...(options.patchAutoApproval !== undefined
      ? { patchAutoApproval: { ...options.patchAutoApproval, workspace: options.workspace, activePresetId: () => engine?.snapshot().activePresetId ?? null } }
      : {}),
  });
  const makeClient = (configOverrides: readonly string[] = []) => new AppServerClient({ ...options, configOverrides: [...(options.configOverrides ?? []), ...configOverrides], bootstrap: options.bootstrap, onServerRequest: (request, respond) => {
    const owner = engine?.activeTurnDetails ?? null;
    return request.method === "item/tool/call" && options.agentBridge
      ? options.agentBridge.handle(request, respond, owner, (event) => engine?.pushBridgeEvent(event, owner))
      : approvals.handle(request, respond);
  } });
  const client = makeClient();
  client.observeNotifications((notification) => options.onMcpNotification?.(notification));
  try {
    await client.start();
    const connected = await createNativeCodexSession(client, options.workspace, approvals, options.timeouts, options.selection, options.shadowLog, options.agentBridge, options.agentCardLog, withVersionWarning(options.bootNotices, client.versionWarning), options.mcpForward);
    engine = connected.engine;
    if (options.persistOrchestrationThreadId) engine.installOrchestration((overrides) => {
      const replacement = makeClient(overrides);
      replacement.observeNotifications((notification) => options.onMcpNotification?.(notification));
      return { client: replacement, start: () => replacement.start() };
    }, options.persistOrchestrationThreadId, options.mcpForward?.servers);
    if (options.persistOrchestrationThreadId) await engine.verifyOrchestrationAvailability(client.orchestrationVersionAllowed, options.mcpForward?.servers);
    return connected;
  } catch (error) {
    // Any bounded boot RPC that times out lands here: the child is released.
    await client.close();
    throw error;
  }
}

/** Resumes one exact persisted native thread. It deliberately never falls back to a new thread. */
export async function resumeCodexEngine(options: CodexEngineCreateOptions & { externalSessionRef: string }): Promise<ConnectedCodexEngine> {
  let engine: CodexEngine | null = null;
  const approvals = new CodexApprovalBridge({
    broker: options.broker,
    activeTurn: () => engine?.activeTurnDetails ?? null,
    denyApprovals: () => engine?.denyOrchestrationApprovals() ?? false,
    // (cross-review F1): the thread's cwd is the boot workspace,
    // so fileChange approvals mint containment facts against that root.
    workspace: options.workspace,
    ...(options.patchAutoApproval !== undefined
      ? { patchAutoApproval: { ...options.patchAutoApproval, workspace: options.workspace, activePresetId: () => engine?.snapshot().activePresetId ?? null } }
      : {}),
  });
  const makeClient = (configOverrides: readonly string[] = []) => new AppServerClient({ ...options, configOverrides: [...(options.configOverrides ?? []), ...configOverrides], bootstrap: options.bootstrap, onServerRequest: (request, respond) => {
    const owner = engine?.activeTurnDetails ?? null;
    return request.method === "item/tool/call" && options.agentBridge
      ? options.agentBridge.handle(request, respond, owner, (event) => engine?.pushBridgeEvent(event, owner))
      : approvals.handle(request, respond);
  } });
  const client = makeClient();
  client.observeNotifications((notification) => options.onMcpNotification?.(notification));
  try {
    await client.start();
    const connected = await resumeNativeCodexSession(
      client,
      options.workspace,
      options.externalSessionRef,
      approvals,
      options.timeouts,
      options.selection,
      options.shadowLog,
      options.agentBridge,
      options.agentCardLog,
      withVersionWarning(options.bootNotices, client.versionWarning),
      options.mcpForward,
    );
    engine = connected.engine;
    if (options.persistOrchestrationThreadId) engine.installOrchestration((overrides) => {
      const replacement = makeClient(overrides);
      replacement.observeNotifications((notification) => options.onMcpNotification?.(notification));
      return { client: replacement, start: () => replacement.start() };
    }, options.persistOrchestrationThreadId, options.mcpForward?.servers);
    if (options.persistOrchestrationThreadId) await engine.verifyOrchestrationAvailability(client.orchestrationVersionAllowed, options.mcpForward?.servers);
    return connected;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export class CodexEngine implements SessionEngine {
  importBudgetBytes(): number | undefined {
    if (this.pendingSettings && this.pendingSettings.model !== this.applied.model) return undefined;
    const usage = this.latestContextUsage;
    return usage ? Math.max(0,usage.budgetTokens - usage.estimatedTokens - 1024) : undefined;
  }
  orchestrationPolicy?: OrchestrationPolicy;
  private orchestrationVerified = false;
  private orchestrationState: "off" | "on" | "transitioning" | "quarantined" = "off";
  private orchestrationGeneration = 0;
  private orchestrationCandidate: CodexClient | null = null;
  private orchestrationBase?: BaseConfig;
  private usageObserver?: (usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number }) => void;
  onUsage(observer: (usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number }) => void): void { this.usageObserver = observer; }
  /** A selection made during a turn applies only on the next accepted turn. */
  usageModel(): string { return this.applied.model; }
  private bridgeEvents: AgentEvent[] = [];
  private bridgeWake: (() => void) | undefined;
  pushBridgeEvent(event: AgentEvent, owner: ActiveCodexTurn | null = this.activeTurn): void {
    if (!this.activeTurn || owner !== this.activeTurn || this.disposed) return;
    this.bridgeEvents.push(event);
    this.bridgeWake?.();
    this.bridgeWake = undefined;
  }
  readonly id = "codex" as const;
  capabilities: EngineCapabilities;
  private readonly bounds: CodexEngineTimeouts;
  private unobserve: () => void;
  private turnNumber = 0;
  private operation: "turn" | "compact" | "transition" | null = null;
  private notificationIterator?: AsyncIterator<JsonRpcNotification>;
  private pendingNotification?: Promise<IteratorResult<JsonRpcNotification>>;
  private maintenanceObserver?: (event: AgentEvent) => void;
  onMaintenanceEvent(observer: (event: AgentEvent) => void): void { this.maintenanceObserver = observer; }
  private lateCompaction: { turnId: string; translator: TurnTranslator; succeeded: boolean } | null = null;
  private compactUsageNotifications: JsonRpcNotification[] | null = null;
  private latestContextUsage: Extract<AgentEvent, { type: "context_usage" }> | null = null;
  private nextNativeTurnOrdinal: number;
  private nativeTurnOrdinalDirty = false;
  compactNow?: (options: { signal: AbortSignal }) => AsyncIterable<AgentEvent>;
  private activeTurn: ActiveCodexTurn | null = null;
  /** Item index of the turn currently being started/run; written by the transport tap. */
  private activeItems: TurnItemIndex | null = null;
  /**
   * ONE session-lifetime collab correlation index per engine — a
   * spawn card opened in an earlier turn must still be patchable by a child
   * observation delivered in a later parent turn. Deliberately an instance
   * field (never per-runTurn) and cleared only on disposal.
   */
  private readonly collabIndex = new CollabAgentCardIndex();
  /** Per-turn latch: exactly one `turn/interrupt` may ever be sent for one turn. */
  private interruptSent = false;
  private terminalError: Error | null = null;
  private disposed = false;
  /** Model/preset/effort state; absent only for the bare test-constructed engine (no boot, no catalog). */
  private readonly settings: CodexEngineSettings | undefined;
  /**
   * A validated model/preset change that no `turn/start` has carried yet. There
   * is NO server-side ack channel (L6: `thread/settings/updated` never arrives),
   * so an accepted `turn/start` IS the ack — this holds the snapshot to confirm
   * when that happens (cut §2(k).3).
   */
  private pendingSettings: { model: string; activePresetId: string; effort?: string; fast?: boolean } | null = null;
  /**
   * DISPLAY TRUTH: the settings a `turn/start` has actually carried — what the
   * UI may legitimately call "active". `this.settings` holds the CHOSEN values
   * (mutated the instant the user picks one, and the sole source of
   * `turnSettingsOverride()` + persistence); the two differ exactly while a
   * change is pending, which is the whole point of the two-phase ack (cut
   * §2(k).3). Conflating them made `snapshot()` report a never-applied choice as
   * active on every renderer reload.
   *
   * At construction chosen === applied BY DESIGN (cut §2(k).1): a respawn boots
   * from the PERSISTED posture, which the very first `turn/start` re-asserts, so
   * there is nothing pending about it.
   */
  private applied: { model: string; activePresetId: string; effort?: string; fast?: boolean };
  private readonly appliedListeners = new Set<(snapshot: { model: string; activePresetId: string; effort?: string; fast?: boolean }) => void>();

  constructor(
    private client: CodexClient,
    public threadId: string,
    private readonly approvals?: CodexApprovalBridge,
    overrides?: Partial<CodexEngineTimeouts>,
    settings?: CodexEngineSettings,
    /** Host-owned shadow command log (cut §2(e)); undefined only for bare test-constructed engines. */
    private readonly shadowLog?: CodexShadowLogPort,
    /** This thread's turn count as of boot (0 for a fresh thread) — the ordinal the FIRST live turn of this launch occupies. */
    baseTurnOrdinal = 0,
    /** The one-shot resume-history projection (cut §2(e)); `[]` for a fresh session. */
    private readonly bootHistoryItems: readonly HistoryItem[] = [],
    /**
     * Session-lifetime quota state (codex-profiles cut §6): seeded by the boot
     * pull, advanced by every live `account/rateLimits/updated` off the
     * transport-wide notification tap (`observeNotification`) — so it moves
     * BETWEEN turns too, not only while a turn's translator is emitting.
     * Undefined only for bare test-constructed engines.
     */
    private readonly quota?: CodexQuotaTracker,
    private readonly agentBridge?: import("./dynamic-tool-bridge.js").CodexDynamicToolBridge,
    private readonly agentCardLog?: CodexAgentCardLogPort,
  ) {
    // Interactive approval is advertised only after the exact W0 bridge is
    // installed; direct/test-only engines retain the fail-closed capability.
    this.capabilities = { ...(approvals === undefined ? CODEX_ENGINE_CAPABILITIES : CODEX_BRIDGED_CAPABILITIES) };
    this.nextNativeTurnOrdinal = baseTurnOrdinal;
    this.compactNow = this.compactNowInner.bind(this);
    this.bounds = timeouts(overrides);
    this.settings = settings;
    this.agentBridge?.setBrowserRestriction(() => this.orchestrationState !== "off");
    this.applied = this.chosen();
    this.unobserve = this.client.observeNotifications?.((notification) => this.observeNotification(notification)) ?? (() => {});
  }

  get activeTurnDetails(): ActiveCodexTurn | null {
    return this.disposed || this.operation === "compact" ? null : this.activeTurn;
  }

  async verifyOrchestrationOff(): Promise<void> {
    if (!this.settings?.offVerified || this.disposed || this.terminalError || this.orchestrationState !== "off" || this.operation)
      throw new Error("Codex OFF posture is not verified");
  }
  denyOrchestrationApprovals(): boolean { return this.orchestrationState !== "off"; }

  /** A malformed or incomplete inventory never exposes the toggle. */
  async verifyOrchestrationAvailability(versionAllowed: boolean, forwarded: Record<string, unknown> = {}): Promise<void> {
    this.orchestrationVerified = false;
    if (!versionAllowed || !this.settings?.workspace) return;
    try {
      const config = await this.client.request("config/read", { cwd: this.settings.workspace, includeLayers: true }, { timeoutMs: this.bounds.bootRpcMs });
      if (!config || typeof config !== "object" || !Array.isArray((config as { layers?: unknown }).layers)) return;
      requireCompleteReadback(config);
      captureBaseConfig(config, forwarded);
      this.orchestrationVerified = true;
    } catch { /* unavailable until a new session can verify the inventory */ }
  }

  /** Installs a per-session transport factory. */
  installOrchestration(factory: (overrides: readonly string[]) => { client: CodexClient; start(): Promise<void> }, persistId: (oldId: string, newId: string) => Promise<void>, forwarded: Record<string, unknown> = {}): void {
    let durable: RuntimeNativeBase | undefined;
    this.orchestrationPolicy = {
      nativeBase: () => durable ? checkedNativeBase(durable, "codex") : undefined,
      availability: () => !this.orchestrationVerified || this.disposed || this.orchestrationState === "quarantined"
        ? { supported: false, reason: "unavailable" } : { supported: true },
      apply: async (enabled, baseAuthority) => {
        if (!this.orchestrationVerified || this.disposed || this.terminalError || this.operation !== null || this.approvals?.hasActiveRequests() || this.agentBridge?.hasPendingCalls() || this.orchestrationState === "quarantined" || this.orchestrationState === "transitioning") throw new OrchestrationNotReadyError("Codex orchestration transition unavailable");
        if ((this.orchestrationState === "on") === enabled) return { enabled, baseAuthority };
        this.operation = "transition";
        this.orchestrationState = "transitioning";
        const generation = ++this.orchestrationGeneration;
        const check = () => { if (this.disposed || generation !== this.orchestrationGeneration) throw new Error("Codex transition invalidated"); };
        const work = async () => {
          const oldId = this.threadId;
          let count: number;
          try {
            count = (await this.readNativeTurnState()).count;
          } catch (error) {
            // 0.166 reports this for a fresh thread before its first rollout.
            // Never apply this fallback once this session has started a turn.
            if (this.nextNativeTurnOrdinal !== 0 || this.nativeTurnOrdinalDirty || !(error instanceof Error) || !/list_turns is not supported yet/i.test(error.message)) throw error;
            count = 0;
          }
          check();
          const readback = enabled ? await this.client.request("config/read", { cwd: this.settings?.workspace, includeLayers: true }, { timeoutMs: this.bounds.bootRpcMs }) : undefined;
          if (enabled) requireCompleteReadback(readback);
          const base = enabled ? captureBaseConfig(readback, forwarded) : this.orchestrationBase;
          if (!base) throw new Error("Missing base Codex config");
          const nextBase = enabled ? checkedNativeBase({ version: 1, engine: "codex", model: this.settings?.model,
            effort: this.settings?.effort, preset: this.settings?.preset.id,
            configDigest: nativeConfigDigest({ config: (readback as { config: unknown }).config, forwarded }) }, "codex") : undefined;
          check();
          this.settings!.offVerified = false;
          this.unobserve();
          await this.client.close();
          check();
          const replacement = factory(enabled ? orchestrationOverrides(base) : []);
          const client = replacement.client;
          this.orchestrationCandidate = client;
          await replacement.start();
          if (!(client as CodexClient & { orchestrationVersionAllowed?: boolean }).orchestrationVersionAllowed) throw new Error("Codex orchestration is unavailable for this version");
          check();
          await initializeAndVerifyAccount(client, this.bounds.bootRpcMs, this.agentBridge !== undefined, process.platform);
          check();
          const config = await client.request("config/read", { cwd: this.settings?.workspace, includeLayers: true }, { timeoutMs: this.bounds.bootRpcMs });
          verifyConfig(config, base, enabled);
          if (!enabled && durable?.engine === "codex" && nativeConfigDigest({ config: (config as { config: unknown }).config, forwarded }) !== durable.configDigest)
            throw new Error("Codex base config digest changed");
          check();
          const settings = this.settings;
          if (!settings) throw new Error("Codex settings unavailable");
          const params = { cwd: settings.workspace, ...(settings.catalog.has(settings.model) ? { model: settings.model } : {}),
            ...(this.agentBridge ? { dynamicTools: this.agentBridge.declarations() } : {}),
            ...(enabled ? { sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user" } : settings.preset.threadParams),
            ...(!enabled && Object.keys(forwarded).length ? { config: { mcp_servers: forwarded } } : {}) };
          let result: ThreadResult;
          let startedReplacement = false;
          try {
            result = await client.request<ThreadResult>("thread/resume", { ...params, threadId: oldId }, { timeoutMs: this.bounds.bootRpcMs });
          } catch (error) {
            if (count !== 0 || !(error instanceof Error) || !/no rollout found/i.test(error.message)) throw error;
            check();
            result = await client.request<ThreadResult>("thread/start", params, { timeoutMs: this.bounds.bootRpcMs });
            startedReplacement = true;
          }
          check();
          const native = nativeThread(result, "orchestration transition");
          if (native.threadId !== oldId && !startedReplacement) throw new Error("Codex resumed a different thread id");
          if (enabled) verifyReadOnlyEcho(result);
          if (native.threadId !== oldId) { await persistId(oldId, native.threadId); check(); }
          this.threadId = native.threadId;
          this.client = client;
          this.orchestrationCandidate = null;
          this.notificationIterator = undefined;
          this.pendingNotification = undefined;
          this.unobserve = client.observeNotifications?.((notification) => this.observeNotification(notification)) ?? (() => {});
          this.orchestrationBase = enabled ? base : undefined;
          durable = nextBase;
          this.orchestrationState = enabled ? "on" : "off";
          this.settings!.offVerified = !enabled;
          return { enabled, baseAuthority };
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Codex orchestration transition timed out")), this.bounds.bootRpcMs * 4); })]);
        } catch (error) {
          ++this.orchestrationGeneration;
          this.orchestrationState = "quarantined";
          this.terminalError = error instanceof Error ? error : new Error(String(error));
          void this.orchestrationCandidate?.close();
          throw error;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          this.operation = null;
        }
      },
    };
  }

  mode(): PermissionMode {
    // Existing wire vocabulary has no native-policy projection yet. `build`
    // is display-only: Session capability gates prevent it becoming a core
    // permission policy or a mutable Codex setting. Codex posture lives in its
    // OWN preset vocabulary (presets.ts) and never touches core's permission
    // engine or its always-allow rules (§5).
    return "build";
  }

  reasoningEffort(): ReasoningEffort | undefined {
    return undefined;
  }

  setReasoningEffort(_effort: ReasoningEffort | undefined): void {
    // Codex efforts are per-model free-form strings, not core's fixed union;
    // the thread's effective effort is re-asserted from the catalog instead
    // (turnSettingsOverride), never set from core's effort vocabulary.
  }

  /** The resume projection built ONCE at boot (cut §2(e)) — `[]` for a fresh session. Session hydrates `bootHistory` from exactly this. */
  historyItems(): readonly HistoryItem[] {
    return this.bootHistoryItems;
  }

  /**
   * Re-runs the SAME resume-history projection `historyItems()` returns a
   * frozen boot snapshot of, but on demand and against a FRESH `thread/read`.
   * Unlike `historyItems()`, this reflects every turn this
   * launch has actually run since boot — the sole authoritative source for a
   * child session's flush-time transcript: the host keeps no durable mirror
   * of a Codex conversation of its own (unlike Claude's shadow-transcript
   * table), so a flush that read only the boot snapshot would persist an
   * empty/stale transcript forever, no matter how much the child actually did.
   *
   * Fails loudly rather than degrading to an empty transcript: a disposed
   * engine (client already closed) throws immediately instead of issuing an
   * RPC on a dead transport, and a `thread/read` failure propagates as-is —
   * the caller (`codexFlushHistory`, host/index.ts) must never catch this
   * into a silent "flushed nothing", since that is exactly the failure mode
   * that made codex engine children unsupported before this method existed.
   */
  async readTranscript(): Promise<readonly HistoryItem[]> {
    if (this.disposed) {
      throw new Error("Codex engine is disposed; cannot read a live transcript");
    }
    const rawRead = await this.client.request<unknown>(
      "thread/read",
      { threadId: this.threadId, includeTurns: true },
      { timeoutMs: this.bounds.bootRpcMs },
    );
    const threadRead = asThreadRead(rawRead, this.threadId);
    const shadow = this.shadowLog !== undefined ? await this.shadowLog.list(this.threadId) : [];
    return projectCodexHistory(threadRead, shadow, {
      nativeTurnIds: true,
      maxItems: CODEX_HISTORY_MAX_ITEMS,
      ...(this.agentCardLog ? { agentPresentations: await this.agentCardLog.list() } : {}),
      // Same degradation rule the boot projection uses (cut §2(e)): a thread
      // with turns but zero shadow rows for THIS read is honestly marked,
      // rather than silently presented as command-output-complete.
      shadowMissing: shadow.length === 0 && (threadRead.thread.turns?.length ?? 0) > 0,
    });
  }

  async verifyInputAbsent(input: string): Promise<boolean> {
    const raw = await this.client.request<unknown>("thread/read",{threadId:this.threadId,includeTurns:true},{timeoutMs:this.bounds.bootRpcMs});
    const read = asThreadRead(raw,this.threadId);
    // Do not infer absence from the capped display projection or from a partial read.
    if (!Array.isArray(read.thread.turns) || read.thread.turns.some(turn => !Array.isArray(turn.items))) return false;
    const items = projectCodexHistory(read,[],{nativeTurnIds:true,maxItems:Number.MAX_SAFE_INTEGER});
    return !items.some(item => item.message.role === "user" && item.message.content === input);
  }

  /**
   * The latest merged quota snapshot (codex-profiles cut §6.1): the boot pull
   * plus every live push folded in. Session reads this into
   * `EnginePresentation.quota` on each `ui_ready`, so a renderer reload gets
   * the freshest snapshot without any bind-time push (hazard: per-connect
   * pushes gate on ui_ready, never bindPort). Null = nothing observed yet —
   * the renderer hides the block, it never paints "0%".
   */
  quotaSnapshot(): CodexRateLimitsWire | null {
    return this.quota?.current() ?? null;
  }

  // ── engine-owned settings seam (host/session.ts `engineSettings`) ──────────
  // Session speaks to these structurally; it never imports this class.

  /**
   * Display truth = our OWN state, never the server echo (L8 makes the echo
   * un-mappable) — and specifically the APPLIED state, never the merely chosen
   * one. A pending change is reported through `pendingSnapshot()` and the
   * `state:"pending"` message, never by pretending it is already active.
   */
  snapshot(): { model: string; activePresetId: string; effort?: string; fast?: boolean } {
    return { ...this.applied };
  }

  /** The values the user has CHOSEN: what the next `turn/start` will carry and what persistence records. */
  private chosen(): { model: string; activePresetId: string; effort?: string; fast?: boolean } {
    return { model: this.settings?.model ?? "", activePresetId: this.settings?.preset.id ?? DEFAULT_CODEX_PRESET, ...(this.settings?.effort !== undefined ? { effort: this.settings.effort } : {}), ...(this.settings?.fast !== undefined ? { fast: this.settings.fast } : {}) };
  }

  /** Remembers the current model's effective effort before switching away. */
  private rememberCurrentModelEffort(): void {
    const settings = this.settings;
    if (settings === undefined) return;
    if (settings.effort === undefined) settings.effortsByModel.delete(settings.model);
    else settings.effortsByModel.set(settings.model, settings.effort);
  }

  /** Restores the target model's remembered effort, normalizing it through the catalog. */
  private resolveEffortForModel(modelId: string): string | undefined {
    const settings = this.settings;
    if (settings === undefined) return undefined;
    const effort = settings.catalog.resolveEffort(modelId, settings.effortsByModel.get(modelId));
    if (effort === undefined) settings.effortsByModel.delete(modelId);
    else settings.effortsByModel.set(modelId, effort);
    return effort;
  }

  /**
   * The un-applied delta, or null when chosen === applied. Session re-asserts
   * this on every `ui_ready` (cut §2(k).3): the pending message that announced
   * the change is a one-shot in the replay ring, and a renderer that reloads
   * after it was evicted — or that folds it away because it compares equal to a
   * wrongly-advanced "current" — would otherwise show the change as active.
   */
  /** Restore the durable last accepted posture; a relaunch does not acknowledge a pending turn. */
  restoreAppliedSettings(previous: import("@anycode/core").RuntimeSettings): void {
    if (this.disposed || this.operation !== null) throw new Error("Cannot restore settings during an engine operation");
    this.applied = {model:previous.model,activePresetId:previous.mode,...(previous.effort !== undefined ? {effort:previous.effort} : {}),...(previous.fast !== undefined ? {fast:previous.fast} : {})};
    this.markPending();
  }

  pendingSnapshot(): { model: string; activePresetId: string; effort?: string; fast?: boolean } | null {
    return this.pendingSettings === null ? null : { ...this.pendingSettings };
  }

  models(): EngineModelChoice[] {
    return this.settings?.catalog.choices() ?? [];
  }

  presets(): EnginePermissionPreset[] {
    // The preset table is a compile-time constant: it is offered even when the
    // model catalog could not be read, because posture must never depend on the
    // model list being reachable.
    return this.settings === undefined ? [] : codexPresetChoices();
  }

  /**
   * Host-side model validation (cut §2(j)) — the whole reason catalog.ts exists.
   * NOTHING is sent to the server here: the change is recorded and the next
   * `turn/start` carries it. An id the catalog does not contain is refused
   * before any RPC, so an unsupported/removed model can never burn a turn (L7).
   */
  /**
   * The id this session would run for a caller-requested model, or null when
   * the account does not offer it — the lookup behind the Sessions API's
   * `set_session_model` (an unknown request is REFUSED there, never replaced by
   * the default). Codex's live `model/list` carries ONE id per model (every
   * entry has `id === model`), so this is a plain membership check: there is no
   * alias/full-id split to translate, unlike Claude's catalog.
   */
  resolveModelId(requested: string): string | null {
    const settings = this.settings;
    if (settings === undefined || !settings.catalog.available) return null;
    return settings.catalog.has(requested) ? requested : null;
  }

  selectModel(id: string): CodexSettingsChange {
    const settings = this.settings;
    if (settings === undefined) return { ok: false, reason: "Codex model selection is unavailable for this session." };
    if (!settings.catalog.available) {
      return { ok: false, reason: "Codex could not read its model list; start a new session to retry." };
    }
    if (!settings.catalog.has(id)) {
      return { ok: false, reason: `Codex model "${id}" is not available for this account.` };
    }
    this.rememberCurrentModelEffort();
    settings.model = id;
    if (!settings.catalog.get(id)?.supportsFast) {
      delete settings.fast;
      delete settings.speedOverride;
    }
    // Each model keeps its own remembered effort. Switching restores that
    // model's last valid choice (or its catalog default).
    const effort = this.resolveEffortForModel(id);
    if (effort === undefined) delete settings.effort;
    else settings.effort = effort;
    const change = this.markPending();
    return !settings.catalog.get(id)?.supportsFast && change.ok ? { ...change, resetFast: true } : change;
  }

  selectEffort(effort: string): CodexSettingsChange {
    const settings = this.settings;
    if (settings === undefined) return { ok: false, reason: "Codex reasoning effort is unavailable for this session." };
    const model = settings.catalog.get(settings.model);
    if (model === undefined || !model.efforts.includes(effort)) {
      return { ok: false, reason: `Codex effort "${effort}" is not available for model "${settings.model}".` };
    }
    settings.effortsByModel.set(settings.model, effort);
    settings.effort = effort;
    return this.markPending();
  }

  fastOverride(): boolean | undefined {
    return this.settings?.speedOverride;
  }

  selectFast(fast: boolean): CodexSettingsChange {
    if (!this.settings) return { ok: false, reason: "Codex speed control is unavailable." };
    if (fast && !this.settings.catalog.get(this.settings.model)?.supportsFast) return { ok: false, reason: `Codex Fast is not available for model "${this.settings.model}".` };
    this.settings.fast = fast;
    this.settings.speedOverride = fast;
    return this.markPending();
  }

  /** The live model's `inputModalities` verdict; no catalog evidence means no image upload. */
  imageInputEnabled(): boolean {
    const settings = this.settings;
    return settings !== undefined && settings.catalog.supportsImages(settings.model);
  }

  /** Membership in the frozen preset table is the ONLY way a posture is expressible — no raw policy/config from the renderer. */
  selectPreset(id: string): CodexSettingsChange {
    if (this.orchestrationState !== "off") return { ok: false, reason: "Permission presets cannot change during orchestration. Turn Orchestrate off first, then change the preset." };
    const settings = this.settings;
    if (settings === undefined) return { ok: false, reason: "Codex permission presets are unavailable for this session." };
    const preset = findCodexPreset(id);
    if (preset === undefined) {
      return { ok: false, reason: `Unknown Codex permission preset "${id}".` };
    }
    settings.preset = preset;
    return this.markPending();
  }

  /** Fires when a `turn/start` has actually carried a pending change (the two-phase "applied" ack). */
  onSettingsApplied(listener: (snapshot: { model: string; activePresetId: string; effort?: string; fast?: boolean }) => void): () => void {
    this.appliedListeners.add(listener);
    return () => this.appliedListeners.delete(listener);
  }

  /**
   * Pending is a DELTA, not a flag: choosing a value back to what is already
   * applied leaves nothing pending (the user undid their own change before it
   * ever rode a turn). The returned change always carries the CHOSEN values —
   * that is what the `state:"pending"` message announces.
   */
  private markPending(): CodexSettingsChange {
    const chosen = this.chosen();
    this.pendingSettings =
      chosen.model === this.applied.model && chosen.activePresetId === this.applied.activePresetId && chosen.effort === this.applied.effort && chosen.fast === this.applied.fast ? null : chosen;
    return { ok: true, ...chosen };
  }

  /**
   * The full effective posture, re-derived from the persisted preset and put on
   * EVERY `turn/start` — not merely on the first turn after a change (cut
   * §2(k).1). The override is documented as applying to "this turn and
   * subsequent turns" and is idempotent (L3), so re-asserting it costs nothing
   * and makes the posture self-healing: whatever the server echoes back (L8:
   * `untrusted` degrades to `on-request`, `writableRoots` empties), the thread is
   * put back under the user's chosen posture at the start of every single turn.
   *
   * `model` rides the override ONLY when the live catalog positively contains it
   * (L7 fail-closed): an unverifiable id — catalog unreadable, or a thread whose
   * server-side model has since been removed — is omitted so the server keeps
   * using its own, rather than accepting ours and failing the turn late.
   */
  private turnSettingsOverride(): Record<string, unknown> {
    const settings = this.settings;
    if (settings === undefined) return {};
    const override = settings.preset.turnOverride(settings.workspace, {
      excludeTmpRoots: settings.excludeTmpRoots,
      extraWritableRoot: settings.childTempDir,
    });
    const verifiedModel = settings.catalog.has(settings.model) ? settings.model : undefined;
    return {
      ...(verifiedModel !== undefined ? { model: verifiedModel } : {}),
      ...(verifiedModel !== undefined && settings.effort !== undefined ? { effort: settings.effort } : {}),
      ...(settings.speedOverride !== undefined ? { serviceTier: settings.speedOverride ? "fast" : "default" } : {}),
      approvalPolicy: override.approvalPolicy,
      approvalsReviewer: override.approvalsReviewer,
      sandboxPolicy: override.sandboxPolicy,
    };
  }

  /** Boot-time warnings (unusable draft model, posture drift) are delivered inside the first turn's stream — the only channel an AgentEvent has. */
  private drainNotices(): AgentEvent[] {
    const settings = this.settings;
    if (settings === undefined || settings.notices.length === 0) return [];
    return settings.notices.splice(0, settings.notices.length);
  }

  steeringStatus(): { supported: boolean; ready: boolean; nativeTurnId?: string } {
    return { supported: true, ready: this.operation !== "compact" && this.activeTurn !== null && !this.disposed && this.terminalError === null, ...(this.operation !== "compact" && this.activeTurn ? { nativeTurnId: this.activeTurn.turnId } : {}) };
  }

  async steer(input: string): Promise<{ turnId: string }> {
    const active = this.activeTurn;
    if (this.operation === "compact" || active === null || this.disposed || this.terminalError !== null) throw new Error("No active Codex turn; use next_turn");
    let result: { turnId?: string };
    try { result = await this.client.request<{ turnId?: string }>("turn/steer", {
      threadId: this.threadId,
      expectedTurnId: active.turnId,
      input: [{ type: "text", text: input }],
    }, { timeoutMs: CODEX_TURN_START_TIMEOUT_MS });
    } catch (error) {
      if (typeof (error as { code?: unknown }).code === "number") throw error;
      throw Object.assign(new Error("Codex steering transport failed; delivery unknown"), { deliveryState: "unknown" });
    }
    if (result.turnId !== active.turnId) throw Object.assign(new Error("Codex steering acknowledgement did not match expected turn; delivery unknown"), { deliveryState: "unknown" });
    return { turnId: active.turnId };
  }

  async *runTurn(input: string, options: RunTurnOptions): AsyncIterable<AgentEvent> {
    const turn = ++this.turnNumber;
    if (this.terminalError !== null || this.disposed) {
      yield* this.terminalEvents(turn, this.terminalError ?? new Error("Codex engine is closed"));
      return;
    }
    // Session performs the primary capability check when it accepts the IPC
    // message. Re-check here at the native wire boundary: a model selection is
    // mutable between turns, and no attachment may reach app-server without the
    // current catalog explicitly advertising image input. Bare test engines
    // have no catalog, so only a real settings-bearing session is gated here.
    if (options.attachments?.length && this.settings !== undefined && !this.imageInputEnabled()) {
      yield* this.terminalEvents(turn, new Error("The selected Codex model does not support image attachments"));
      return;
    }
    if (this.operation !== null) {
      yield* this.terminalEvents(turn, new Error("Codex engine is busy"));
      return;
    }
    this.operation = "turn";
    if (this.nativeTurnOrdinalDirty) {
      try {
        this.nextNativeTurnOrdinal = (await this.readNativeTurnState()).count;
        this.nativeTurnOrdinalDirty = false;
      } catch (error) {
        this.operation = null;
        yield* this.terminalEvents(turn, error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
    yield { type: "turn_start", turn };
    // Boot-time notices (drift / unusable draft model) have no wire of their own:
    // an AgentEvent only travels inside a turn, so they are flushed here, once.
    for (const notice of this.drainNotices()) yield notice;

    const abort = watchAbort(options.signal);
    const items = new TurnItemIndex();
    // The tap must be armed BEFORE turn/start is written: an `item/started` can
    // reach the transport in the same chunk as the approval request that names it.
    this.activeItems = items;
    this.interruptSent = false;
    let abortObserved = false;
    let settle: SettleDeadline | null = null;
    /** the ONE bounded bridge join this turn has spent (see finally). */
    let bridgeJoinDone = false;
    /**
     * the native turn's terminal batch (…/turn_end/loop_end),
     * intercepted by `deliver` and RELEASED FROM THE FINALLY — after the
     * cancelled bridged children's real outcomes were joined and flushed.
     * Scoped per-turn here (not inside the translator block) precisely so
     * the finally can read it on every exit path.
     */
    let heldTerminal: AgentEvent[] | null = null;

    /** Latched Stop: settle any parked approval as `cancel`, then interrupt exactly once. */
    const beginInterrupt = (): void => {
      settle ??= deadline(this.bounds.postInterruptSettleMs);
      this.agentBridge?.cancel();
      this.approvals?.denyAll("Codex turn was cancelled", "turn_cancelled");
      void this.sendInterruptOnce();
    };
    /**
     * pre-terminal settle: after the native turn has reached its
     * terminal state under Stop, bounded-join the cancelled bridged children
     * and flush whatever they emitted through the still-live owner BEFORE the
     * translator emits turn_end/loop_end. Immediate Stop is untouched — this
     * runs only AFTER the native `turn/completed` (or the transport's close)
     * already ended the turn — and it is bounded by bridgeSettleMs, so a
     * child that never settles cannot wedge the turn. Without it the child's
     * real cancelled outcome (child-session target + card) landed after
     * owner teardown and was dropped by pushBridgeEvent's strict guard.
     */
    const settleCancelledBridge = async (): Promise<void> => {
      if (!this.agentBridge) return;
      const join = this.agentBridge.cancelAwaiting();
      if (!join.cancelled) return;
      await Promise.race([join.completion, delay(this.bounds.bridgeSettleMs)]);
    };
    /** Armed only after an interrupt: the bounded drain to `turn/completed`. */
    const settleRacers = (): Promise<{ kind: "settle-timeout" }>[] => (settle === null ? [] : [settle.promise]);
    const cancelSettle = (): void => settle?.cancel();

    // Captured BEFORE the request is written: this exact set is what the server
    // is about to be told, so it is also exactly what an "applied" ack may claim.
    const applying = this.pendingSettings;
    const inputItems = [
      { type: "text" as const, text: input },
      ...(options.attachments ?? []).map((attachment) => codexImageInput(attachment)),
    ];
    try {
    options.onInputDispatched?.();
    const request = this.client.request<TurnResult>("turn/start", {
      threadId: this.threadId,
      input: inputItems,
      ...this.turnSettingsOverride(),
      ...(this.orchestrationState === "on" ? {
        sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never", approvalsReviewer: "user",
        additionalContext: { orchestration: { kind: "application", value: `${orchestrationDeveloperBlock("codex")}\n${orchestrationTurnReminder("codex")}` } },
      } : {}),
    }, { timeoutMs: this.bounds.turnStartMs });
    const buffered: JsonRpcNotification[] = [];
      // Phase A — wait for the native turn id. An abort here cannot interrupt
      // anything yet, so it only latches the intent; the response itself is
      // bounded, so a wedged server cannot park Session as busy forever.
      let result: TurnResult | null = null;
      while (result === null) {
        const raced = await Promise.race([
          request.then((value) => ({ kind: "response" as const, value })),
          this.peekNotification().then((value) => ({ kind: "notification" as const, value })),
          ...(abortObserved ? [] : [abort.promise.then(() => ({ kind: "abort" as const }))]),
        ]);
        if (raced.kind === "abort") {
          abortObserved = true;
          continue;
        }
        if (raced.kind === "response") {
          result = raced.value;
          break;
        }
        if (raced.value.done) {
          // The transport went away while a Stop was already pending (e.g. Stop
          // immediately followed by closing the tab): that is the cancellation
          // the user asked for, not an engine error.
          if (abortObserved) {
            yield* this.cancelledEvents(turn);
            return;
          }
          throw this.terminalError ?? new Error("Codex app-server closed while starting a turn");
        }
        // Only this thread's notifications can belong to the turn being started;
        // foreign/threadless chatter is dropped uncounted.
        if (this.addressesThisThread(raced.value.value)) {
          buffered.push(raced.value.value);
          if (buffered.length > PRE_TURN_NOTIFICATION_LIMIT) {
            throw new Error("Codex app-server exceeded the pre-turn notification limit");
          }
        }
        this.consumeNotification();
      }

      const turnId = result.turn?.id;
      if (typeof turnId !== "string" || turnId.length === 0) throw new Error("Codex turn/start returned no turn id");
      options.onInputAccepted?.(turnId);
      // Only an accepted native turn advances the next shadow-history ordinal.
      const turnOrdinal = this.nextNativeTurnOrdinal++;
      // Phase 2 of the ack (cut §2(k).3): the server ACCEPTED a turn/start that
      // carried the new posture. That acceptance — not a notification, of which
      // there is none — is the confirmation. A turn/start that errored or timed
      // out never reaches here, so `pending` correctly stays pending.
      if (applying !== null && this.pendingSettings === applying) {
        this.pendingSettings = null;
        // The server accepted a turn/start carrying these values: they are now
        // — and only now — the APPLIED posture the UI may display as active.
        this.applied = applying;
        for (const listener of this.appliedListeners) listener(applying);
      }
      this.activeTurn = { threadId: this.threadId, turnId, items };
      const translator = new TurnTranslator({
        threadId: this.threadId,
        turnId,
        turn,
        items,
        // The SESSION-lifetime tracker rides every per-turn translator, so a
        // sparse push merges onto everything already known (cut §6.3), not
        // onto a fresh per-turn blank.
        ...(this.quota !== undefined ? { quota: this.quota } : {}),
        // the SESSION-lifetime collab correlation index rides every
        // per-turn translator (same rationale as the quota tracker above) so
        // later child observations patch the original spawn card.
        collab: this.collabIndex,
        // The applied model: a spawned subagent that names no model of its own
        // runs on it, and the card records that at spawn so it stays truthful
        // after a model switch or on reopen.
        ...(this.applied.model.length > 0 ? { sessionModel: this.applied.model } : {}),
        onUsage: (usage) => this.usageObserver?.(usage),
      });
      let terminal = false;
      // Two independent per-turn counters, both reset to 0 for every turn
      // (W6 fix — cut §2(e) errata): `seqInTurn` is the raw live-completion
      // order (every `item/completed`, dropped items included — the OLD,
      // sole counter, merely renamed). `nativeVisibleCompleted` counts only
      // completions whose item type is in NATIVE_PERSISTED — the exact subset
      // `thread/read` will hand back on resume. A shadow row's
      // `positionInTurn` must be expressed in the SECOND counter's space, not
      // the first: the merge (history-projection.ts) walks the native array
      // `thread/read` actually returns, and a `reasoning` item (or any other
      // dropped type) between two native items must not shift a command's
      // anchor relative to them.
      let seqInTurn = 0;
      let nativeVisibleCompleted = 0;
      // Per-turn anchor of already-counted item ids (W7 HIGH-2 + W8
      // MEDIUM-1), reset alongside the two counters above: a re-delivered
      // terminal `item/completed` for an item already counted this turn must
      // not tick either counter, or the anchor a LATER command records
      // against silently drifts past where the first delivery put it. Unlike
      // W7's `Set<string>`, this keeps the FIRST delivery's own anchor value
      // — the redelivery still writes (payload enrichment, e.g. a sparse
      // first snapshot followed by a rich terminal one), just with the
      // SAVED anchor rather than the (by-then-stale) current counters.
      const itemAnchors = new Map<string, { positionInTurn: number; seqInTurn: number }>();
      // Captured (not `this`-bound): `deliver` stays a plain generator
      // function so `yield*` delegation below is unchanged from before this
      // shadow-write hook existed.
      const engine = this;
      const deliver = function* (notification: JsonRpcNotification): Generator<AgentEvent> {
        if (notification.method === "item/completed") {
          // The counters may only move for THIS turn's own completions (W7
          // HIGH-1): unlike Phase A's threadId-only buffering, Phase B does
          // not otherwise filter `deliver`'s input by turnId, so a trailing
          // `item/completed` from an earlier, already-finished turn of the
          // SAME thread (e.g. an interrupted turn's late notification
          // arriving after the next turn/start) would otherwise tick these
          // counters and misalign every later command's anchor. Same
          // predicate event-translator.ts's `matchingTurn` already applies on
          // the live-event side.
          const params = record(notification.params);
          if (params !== null && params.threadId === engine.threadId && params.turnId === turnId) {
            const item = record(params.item);
            const itemId = typeof item?.id === "string" ? item.id : undefined;
            // An item with no string id cannot be anchored (nothing to key
            // on) and ticks the counters on every delivery, exactly as
            // before this fix — the lookup below is skipped for it, so
            // `existingAnchor` stays undefined and it always takes the
            // "first delivery" branch.
            const existingAnchor = itemId !== undefined ? itemAnchors.get(itemId) : undefined;
            if (existingAnchor === undefined) {
              // FIRST delivery of this item id: the anchor is fixed here,
              // forever (W7 HIGH-2) — recorded with BOTH counters' values
              // BEFORE this notification's own effect is applied (a command
              // itself is never NATIVE_PERSISTED, so recording before vs.
              // after nativeVisibleCompleted's own (absent) increment is
              // equivalent, but seqInTurn's pre-increment value is
              // load-bearing: it matches every other row's "my own
              // position", not "the next row's position").
              const anchor = { positionInTurn: nativeVisibleCompleted, seqInTurn };
              if (itemId !== undefined) itemAnchors.set(itemId, anchor);
              const itemType = completedItemType(notification);
              engine.recordShadowItem(notification, turnId, turnOrdinal, anchor.positionInTurn, anchor.seqInTurn);
              seqInTurn += 1;
              if (itemType !== undefined && NATIVE_PERSISTED.has(itemType)) nativeVisibleCompleted += 1;
            } else {
              // REDELIVERY of an already-anchored item id (W8 MEDIUM-1): the
              // counters do NOT tick again — the anchor stays exactly where
              // the first delivery put it. `recordShadowItem` re-reads
              // `item` from THIS `notification`, so it always writes the
              // CURRENT (possibly richer) payload — enrich-only, never
              // degrading, is the other half of this fix
              // (sqlite-persistence.ts's COALESCE-based upsert).
              engine.recordShadowItem(notification, turnId, turnOrdinal, existingAnchor.positionInTurn, existingAnchor.seqInTurn);
            }
          }
        }
        const translated: AgentEvent[] = translator.onNotification(notification);
        if (translated.length > 0 && translated[translated.length - 1]!.type === "loop_end") {
          terminal = true;
          heldTerminal = translated as AgentEvent[] | null;
          return;
        }
        for (const event of translated) {
          if (event.type === "context_usage") { engine.latestContextUsage = event; engine.lateCompaction = null; }
          yield event;
        }
      };

      // The native id now exists, so a Stop latched during phase A fires here.
      if (abortObserved) beginInterrupt();

      for (const notification of buffered) {
        if (terminal) break;
        yield* deliver(notification);
      }

      // Phase B — stream. Once interrupted, the abort is no longer raced (it has
      // fired) and the bounded settle deadline replaces it: we drain to the
      // server's terminal `turn/completed`, which carries status "interrupted".
      while (!terminal) {
        while (this.bridgeEvents.length) yield this.bridgeEvents.shift()!;
        const bridgeReady = new Promise<{ kind: "bridge" }>((resolve) => { this.bridgeWake = () => resolve({ kind: "bridge" }); });
        const raced = await Promise.race([
          bridgeReady,
          this.peekNotification().then((value) => ({ kind: "notification" as const, value })),
          ...(abortObserved ? [] : [abort.promise.then(() => ({ kind: "abort" as const }))]),
          ...settleRacers(),
        ]);
        if (raced.kind === "abort") {
          abortObserved = true;
          beginInterrupt();
          continue;
        }
        if (raced.kind === "bridge") continue;
        if (raced.kind === "settle-timeout") {
          throw new Error(`Codex did not settle the interrupted turn within ${this.bounds.postInterruptSettleMs}ms`);
        }
        if (raced.value.done) {
          // Transport closed under a pending Stop (teardown of an interrupted
          // turn): close the UI turn as cancelled, pairing every open card,
          // rather than reporting an engine error the user did not cause.
          // The terminal batch is HELD and released from the finally, after
          // the one bounded pre-terminal join/drain — never yielded here.
          if (abortObserved) {
            heldTerminal = translator.finishTerminal("cancelled");
            return;
          }
          throw this.terminalError ?? new Error("Codex app-server closed during a turn");
        }
        this.consumeNotification();
        yield* deliver(raced.value.value);
      }
      // under Stop the native terminal batch is HELD (deliver
      // intercepted it) and released from the finally, after the cancelled
      // children's real outcomes have been joined and flushed.
    } catch (error) {
      if (this.activeTurn === null && this.terminalError === null && typeof (error as {code?:unknown})?.code === "number") {
        // A server rejection is a negative acknowledgement, not a transport
        // failure. The same runtime can serve the user's next attempt.
        options.onInputNotSent?.();
        const failure = error instanceof Error ? error : new Error(String(error));
        heldTerminal = options.signal.aborted ? [...this.cancelledEvents(turn)] : [{type:"error",error:failure},...this.terminalEvents(turn,failure,false)];
        return;
      }
      if (options.signal.aborted && this.activeTurn === null) {
        heldTerminal = [...this.cancelledEvents(turn)];
        return;
      }
      const terminalError = this.terminalError ?? (error instanceof Error ? error : new Error(String(error)));
      this.terminalError = terminalError;
      this.approvals?.denyAll("Codex app-server failed", "turn_cancelled");
      // A turn that timed out or lost its transport releases the child: a
      // bounded RPC must never leave a live app-server behind (§6).
      void this.client.close().catch(() => {});
      // the terminal batch is HELD and released from the finally —
      // after the one bounded pre-terminal join/drain — so no bridge card
      // event can land after loop_end on the error path either.
      const errorBatch: AgentEvent[] = [{ type: "error", error: terminalError }];
      errorBatch.push(...this.terminalEvents(turn, terminalError, false));
      heldTerminal = errorBatch;
    } finally {
      // the finally is the ONE bounded pre-terminal join/drain —
      // the only place guaranteed to run for every exit path (native
      // turn/completed, transport close under Stop, error). Under Stop,
      // bounded-join the cancelled bridged children FIRST (idempotently —
      // exactly one bridgeSettleMs budget per turn, however many terminal
      // paths were traversed), flush every queued bridge event while the
      // owner is still live, THEN release the held terminal batch
      // (turn_end/loop_end stay the turn's last events), and only then clear
      // the owner. A child that never settles is given up on inside
      // bridgeSettleMs.
      if (abortObserved && !bridgeJoinDone) {
        bridgeJoinDone = true;
        await settleCancelledBridge();
      }
      this.agentBridge?.cancel();
      while (this.bridgeEvents.length) yield this.bridgeEvents.shift()!;
      const terminalBatch: AgentEvent[] = heldTerminal ?? [];
      heldTerminal = null;
      for (const event of terminalBatch) yield event;
      this.bridgeWake = undefined;
      this.activeTurn = null;
      this.activeItems = null;
      cancelSettle();
      abort.dispose();
      this.operation = null;
    }
  }

  private peekNotification(): Promise<IteratorResult<JsonRpcNotification>> {
    this.notificationIterator ??= this.client.notifications()[Symbol.asyncIterator]();
    return this.pendingNotification ??= this.notificationIterator.next();
  }

  private consumeNotification(): void { this.pendingNotification = undefined; }

  private async readNativeTurnState(): Promise<{ ids: Set<string>; count: number }> {
    const response = await this.client.request("thread/read", { threadId: this.threadId, includeTurns: true }, { timeoutMs: this.bounds.bootRpcMs });
    const thread = record(record(response)?.thread);
    if (thread?.id !== this.threadId || !Array.isArray(thread.turns)) throw new Error("Codex thread/read returned invalid compaction correlation history");
    const ids = new Set<string>();
    for (const turn of thread.turns) {
      const id = record(turn)?.id;
      if (typeof id !== "string" || !id.length || ids.has(id)) throw new Error("Codex thread/read returned invalid native turn identities");
      ids.add(id);
    }
    return { ids, count: ids.size };
  }

  private async *compactNowInner(options: { signal: AbortSignal }): AsyncIterable<AgentEvent> {
    const started = Date.now();
    const preTokens = this.latestContextUsage?.estimatedTokens;
    const end = (ok: boolean, error?: string): AgentEvent => ({
      type: "compaction_end", ok, ...(preTokens !== undefined ? { preTokens } : {}), durationMs: Date.now() - started,
      ...(error ? { error } : {}),
    });
    if (this.operation !== null || this.disposed || this.terminalError) {
      yield end(false, this.operation ? "Codex engine is busy" : "Codex engine is closed");
      return;
    }
    this.operation = "compact";
    this.lateCompaction = null;
    const abort = watchAbort(options.signal);
    let startup: SettleDeadline | null = null;
    const settlement: { current: SettleDeadline | null } = { current: null };
    let grace: SettleDeadline | null = null;
    let submitted = false;
    let nativeId: string | null = null;
    let terminal = false;
    let aborted = false;
    let acknowledged = false;
    let confirmed = false;
    let sawUsage = false;
    let translator: TurnTranslator | null = null;
    const presentation = new TurnTranslator({ threadId: this.threadId, turnId: "", turn: 0, items: new TurnItemIndex(), ...(this.quota ? { quota: this.quota } : {}) });
    let status: unknown;
    let nativeError: string | undefined;
    const cancel = (): void => {
      aborted = true;
      if (nativeId && !terminal) {
        settlement.current ??= deadline(this.bounds.postInterruptSettleMs);
        void this.sendInterruptOnce();
      }
    };
    try {
      yield { type: "compaction_start", trigger: "manual" };
      if (options.signal.aborted) { yield end(false, "cancelled"); return; }
      const baseline = await Promise.race([
        this.readNativeTurnState().then(value => ({ kind: "baseline" as const, value })),
        abort.promise.then(() => ({ kind: "abort" as const })),
      ]);
      if (baseline.kind === "abort" || options.signal.aborted || this.disposed) { yield end(false, "cancelled"); return; }
      this.interruptSent = false;
      startup = deadline(this.bounds.turnStartMs);
      submitted = true;
      this.compactUsageNotifications = [];
      const request = this.client.request(CODEX_THREAD_COMPACT_START_METHOD, { threadId: this.threadId }, { timeoutMs: this.bounds.turnStartMs })
        .then(value => ({ kind: "ack" as const, value }), error => ({ kind: "rejection" as const, error }));
      while (!(terminal && acknowledged && (status !== "completed" || !confirmed || sawUsage))) {
        if (terminal && acknowledged && status === "completed" && confirmed && !sawUsage) grace ??= deadline(this.bounds.compactUsageWaitMs);
        const raced = await Promise.race([
          this.peekNotification().then(value => ({ kind: "notification" as const, value })),
          ...(!acknowledged ? [request] : []),
          ...(!aborted && !terminal ? [abort.promise.then(() => ({ kind: "abort" as const }))] : []),
          ...(!acknowledged || !nativeId ? [startup.promise.then(() => ({ kind: "startup-timeout" as const }))] : []),
          ...(settlement.current && !terminal ? [settlement.current.promise] : []),
          ...(grace ? [grace.promise.then(() => ({ kind: "grace" as const }))] : []),
        ]);
        if (raced.kind === "abort") { cancel(); continue; }
        if (raced.kind === "grace") break;
        if (raced.kind === "startup-timeout" || raced.kind === "settle-timeout") throw new Error("Codex manual compaction timed out awaiting native settlement");
        if (raced.kind === "rejection") {
          if (!nativeId && typeof raced.error?.code === "number") {
            submitted = false;
            if (raced.error.code === -32601) {
              this.capabilities = { ...this.capabilities, supportsManualCompact: false };
              this.compactNow = undefined;
            }
            yield end(false, raced.error.code === -32601 ? manualCompactionUnavailableReason("codex", false) : `Codex thread/compact/start failed: ${String(raced.error.message)}`);
            return;
          }
          throw raced.error;
        }
        if (raced.kind === "ack") {
          if (!record(raced.value)) throw new Error("Codex thread/compact/start returned an invalid acknowledgement");
          acknowledged = true;
          continue;
        }
        this.consumeNotification();
        if (raced.value.done) throw new Error("Codex app-server closed during manual compaction");
        const n: JsonRpcNotification = raced.value.value;
        const params = record(n.params);
        if (n.method === "account/rateLimits/updated" || n.method === "warning") {
          yield* presentation.onNotification(n);
          continue;
        }
        if (!params || params.threadId !== this.threadId) continue;
        const item = record(params.item);
        const candidate: unknown = n.method === "turn/started" ? record(params.turn)?.id
          : (n.method === "item/started" || n.method === "item/completed") && item?.type === "contextCompaction" ? params.turnId : null;
        if (!nativeId && typeof candidate === "string" && candidate.length && !baseline.value.ids.has(candidate)) {
          nativeId = candidate;
          this.nativeTurnOrdinalDirty = true;
          const items = new TurnItemIndex();
          this.activeItems = items;
          this.activeTurn = { threadId: this.threadId, turnId: nativeId, items };
          translator = new TurnTranslator({ threadId: this.threadId, turnId: nativeId, turn: 0, items, onUsage: usage => this.usageObserver?.(usage) });
          if (aborted || options.signal.aborted) cancel();
        }
        if (!nativeId) continue;
        const matches = n.method === "turn/started" || n.method === "turn/completed"
          ? record(params.turn)?.id === nativeId : params.turnId === nativeId;
        if (!matches) continue;
        if (n.method === "item/completed" && item?.type === "contextCompaction" && typeof item.id === "string" && item.id.length) confirmed = true;
        if (n.method === "thread/tokenUsage/updated") {
          sawUsage = true;
          if (!this.client.observeNotifications) this.compactUsageNotifications?.push(n);
        }
        if (n.method === "turn/completed" && !terminal) {
          terminal = true;
          status = record(params.turn)?.status;
          nativeError = typeof record(record(params.turn)?.error)?.message === "string" ? record(record(params.turn)?.error)!.message as string : undefined;
          this.activeTurn = null;
          this.activeItems = null;
          settlement.current?.cancel();
        }
      }
      const ok = status === "completed" && confirmed;
      // The transport tap runs before the pull reader, so reconcile every matching
      // reading dispatched so far, including those still queued after the terminal.
      const readings = this.compactUsageNotifications ?? [];
      this.compactUsageNotifications = null;
      const accounting: AgentEvent[] = [];
      if (nativeId && translator) {
        this.lateCompaction = { turnId: nativeId, translator, succeeded: ok };
        for (const reading of readings) {
          if (record(reading.params)?.turnId !== nativeId) continue;
          for (const event of translator.onNotification(reading)) if (event.type === "engine_session_tokens") accounting.push(event);
        }
      }
      // Only the zero-counter replacement estimate describes the new context.
      const context = ok ? readings.filter(reading => record(reading.params)?.turnId === nativeId)
        .map(reading => compactedContextUsage(reading.params)).filter(event => event !== null).at(-1) : undefined;
      if (ok) this.latestContextUsage = context ?? null;
      for (const event of accounting) yield event;
      yield end(ok, ok ? undefined : status === "interrupted" ? "cancelled" : nativeError ?? "Codex did not confirm compaction");
      if (context) yield context;
    } catch (error) {
      if (submitted) {
        this.terminalError = error instanceof Error ? error : new Error(String(error));
        await this.client.close().catch(() => {});
      }
      yield end(false, error instanceof Error ? error.message : String(error));
    } finally {
      this.activeTurn = null;
      this.activeItems = null;
      this.compactUsageNotifications = null;
      this.operation = null;
      abort.dispose();
      startup?.cancel();
      settlement.current?.cancel();
      grace?.cancel();
    }
  }

  dispose(_reason: "session-close" | "host-shutdown"): Promise<void> {
    ++this.orchestrationGeneration;
    void this.orchestrationCandidate?.close();
    this.agentBridge?.cancel();
    // drop the session-lifetime collab correlation. This never
    // manufactures a child completion — it only forgets the mapping.
    this.collabIndex.clear();
    this.disposed = true;
    this.unobserve();
    this.appliedListeners.clear();
    this.approvals?.denyAll("Codex engine is shutting down", "shutdown");
    void this.sendInterruptOnce();
    // Children receive cancellation before either bounded teardown starts. Their
    // terminal/card metadata may arrive after the native client exits, so join it
    // concurrently within main's graceful-host deadline before SQLite closes.
    return Promise.all([this.client.close(), this.agentBridge?.drain()]).then(() => {});
  }

  /**
   * The whole point of the latch: a repeated `turn/interrupt` does not answer
   * while the turn settles (L9), so a second call could only ever add an
   * unanswerable pending request. The latch is therefore taken BEFORE the first
   * RPC and never released for this turn — it is what makes `beginInterrupt` and
   * `dispose()` racing each other harmless — and it is reset only by the next
   * `runTurn`.
   *
   * Within that ONE latched call the interrupt is retried, because the server can
   * legitimately refuse it: a `turn/interrupt` sent in the first
   * ~10-25ms of a turn's life is answered with `-32600` "no active turn to
   * interrupt" — even though `turn/start` already returned a real turn id. Sending
   * it once and swallowing that refusal lost the user's Stop entirely: either the
   * turn ran to completion as if Stop had never been pressed, or — for any turn
   * outliving the settle deadline — the deadline fired and killed the session.
   * Only a `-32600` is retried. A SUCCESS, a timeout, or any other failure ends
   * the attempt: a genuinely wedged app-server must still be caught by the bounded
   * settle deadline and closed, which is the terminal backstop this does not touch.
   */
  private async sendInterruptOnce(): Promise<void> {
    const active = this.activeTurn;
    if (active === null || this.interruptSent) return;
    this.interruptSent = true;
    const delays = this.bounds.interruptRetryDelaysMs;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (attempt > 0) {
        await delay(delays[attempt - 1]!);
        // Re-checked immediately before EVERY retry: the turn this schedule was
        // captured against must still be THE active one. An interrupt aimed at a
        // dead turn could otherwise reach the server while the NEXT turn is
        // running and cancel a turn the user never stopped — the server matches
        // on the live turn, not necessarily on the `turnId` we pass. A turn that
        // ended, an engine that died or was disposed: all stop the retries
        // silently, the Stop having already been answered by the turn's own end.
        if (this.activeTurn !== active || this.disposed || this.terminalError !== null) return;
      }
      try {
        await this.client.request(
          "turn/interrupt",
          { threadId: active.threadId, turnId: active.turnId },
          { timeoutMs: this.bounds.interruptMs },
        );
        return;
      } catch (error) {
        // bounded settle / close() remain the terminal backstops.
        if (!isNoActiveTurnRejection(error)) return;
      }
    }
  }

  private addressesThisThread(notification: JsonRpcNotification): boolean {
    return record(notification.params)?.threadId === this.threadId;
  }

  /**
   * The transport-wide notification tap (CodexClient.observeNotifications):
   * runs synchronously for EVERY server notification at dispatch time, in wire
   * order, independent of the per-turn NotificationQueue. Two state machines
   * ride it because both must advance regardless of whether a turn is currently
   * draining that queue: the approval-correlation index, and the session quota
   * tracker.
   */
  private observeNotification(notification: JsonRpcNotification): void {
    this.indexItem(notification);
    const late = this.lateCompaction;
    const params = record(notification.params);
    if (this.compactUsageNotifications && notification.method === "thread/tokenUsage/updated" && params?.threadId === this.threadId) {
      this.compactUsageNotifications.push(notification);
    }
    if (late && notification.method === "thread/tokenUsage/updated" && params?.threadId === this.threadId && params.turnId === late.turnId) {
      for (const event of late.translator.onNotification(notification)) {
        if (event.type === "engine_session_tokens") this.maintenanceObserver?.(event);
      }
      const context = late.succeeded ? compactedContextUsage(notification.params) : null;
      if (context) {
        this.latestContextUsage = context;
        this.maintenanceObserver?.(context);
      }
    }
    // `account/rateLimits/updated` (codex-profiles cut §6.1) is ACCOUNT-scoped:
    // it carries no threadId, so the per-turn queue's this-thread filter drops
    // it — and between turns there is no turn iterator draining the queue at
    // all, nor a TurnTranslator (the only in-turn writer). Advancing the
    // session tracker from the tap makes the snapshot move on every live push
    // regardless of turn phase (cut §6.1 "advanced by every live push"); the
    // per-turn translator stays a pure `engine_quota` emitter for the in-turn
    // UI event, re-folding the same push idempotently (frozen sparse merge).
    if (notification.method === "account/rateLimits/updated") {
      this.quota?.applyUpdate(notification.params);
    }
  }

  /** Transport-ordered writer of the approval-correlation index (see CodexClient). */
  private indexItem(notification: JsonRpcNotification): void {
    if (notification.method !== "item/started" || this.activeItems === null) return;
    const params = record(notification.params);
    if (params === null || params.threadId !== this.threadId) return;
    this.activeItems.record(params.item);
  }

  /**
   * Shadow command log writer (cut §2(e), errata W6): the ONLY host-side
   * write of a `commandExecution` completion, from the SAME `item/completed`
   * notification the live translator already consumes. `positionInTurn` is
   * `nativeVisibleCompleted`'s value at the moment this command completed —
   * the count of NATIVE_PERSISTED completions so far this turn, i.e. the
   * native array index this row must be inserted before on resume
   * (history-projection.ts's `mergeTurnItems`). `seqInTurn` is the raw
   * live-completion order (both counters live in `deliver`, `runTurn()`).
   * Fire-and-forget: `shadowLog.record` never blocks or fails a live turn.
   */
  private recordShadowItem(
    notification: JsonRpcNotification,
    turnId: string,
    turnOrdinal: number,
    positionInTurn: number,
    seqInTurn: number,
  ): void {
    if (this.shadowLog === undefined) return;
    const params = record(notification.params);
    if (params === null || params.threadId !== this.threadId || params.turnId !== turnId) return;
    const item = record(params.item);
    if (item === null || item.type !== "commandExecution" || typeof item.id !== "string") return;
    if (typeof item.command !== "string") return;
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined;
    const aggregated = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined;
    this.shadowLog.record(this.threadId, item.id, {
      turnOrdinal,
      positionInTurn,
      seqInTurn,
      command: item.command,
      ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(aggregated !== undefined ? { outputHead: aggregated.slice(0, SHADOW_OUTPUT_HEAD_CAP) } : {}),
    });
  }

  /** Terminal closure of a turn the user cancelled before any native turn existed. */
  private *cancelledEvents(turn: number): Generator<AgentEvent> {
    yield { type: "turn_end", turn, finishReason: "other" };
    yield { type: "loop_end", reason: "cancelled", turns: turn };
  }

  private *terminalEvents(turn: number, error: Error, includeError = true): Generator<AgentEvent> {
    if (includeError) yield { type: "error", error };
    yield { type: "turn_end", turn, finishReason: "error" };
    yield { type: "loop_end", reason: "error", turns: turn };
  }
}
