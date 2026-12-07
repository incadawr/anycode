import path from "node:path";
import os from "node:os";
import { claudeCommandRoots, createClaudeCommandCatalog } from "./command-catalog.js";
import { resolveClaudeConfigDir } from "../../../shared/claude-config-dir.js";
import { buildClaudeChildEnv, resolveClaudeSettingSources } from "./claude-client.js";
import { checkedNativeBase, claudeMcpDigest, recoveryNativeBase, type NativeRecovery } from "../../native-base.js";
import type { RuntimeNativeBase } from "@anycode/core";
/**
 * The native Claude Code session runtime (cut §1.4). Like the Codex engine it
 * composes none of AnyCode's AgentLoop or tools: the `claude` CLI owns those
 * policies, and this class only drives its turn lifecycle and projects its
 * stream through event-translator.ts.
 *
 * Turn lifecycle — the invariants that make Stop safe here:
 *
 *  1. ONE abort promise is raced into EVERY await of the turn, so a Stop that
 *     lands while the notification iterator is parked is observed immediately
 *     (a `signal.aborted` poll between awaits never fires while idle — the
 *     defect this shape exists to prevent).
 *  2. `interrupt` is latched per turn. The CLI answers it with a receipt
 *     (`{still_queued:[]}` when it lands before dispatch, `w0-03-interrupt-early`)
 *     and then terminates the turn with `result{terminal_reason:"aborted_streaming"}`,
 *     which the translator maps to `loop_end:"cancelled"`.
 *  3. A Stop while an approval is PARKED needs no cancel bookkeeping from us:
 *     the CLI withdraws its own `can_use_tool` via `control_cancel_request`
 *     (`w0-03-interrupt-pending`), and ClaudeClient's pairing rule turns our
 *     late answer into a no-op. We only settle the broker so the modal closes.
 *
 * The context meter is pulled from `get_context_usage` at TWO
 * points: throttled (>= 30s apart, first immediately eligible) SILENT
 * refreshes at user/tool-result and assistant boundaries during a running
 * turn — never overlapping, never failing the turn — and once more AFTER the
 * terminal `result` ($0), unconditionally — never summed out of
 * `result.usage` (cut §0.3-5). The codex C-bug-1 lesson is that a plausible
 * self-made meter is worse than none: the model's context window is a fact
 * the CLI knows and we do not.
 */

import { randomUUID } from "node:crypto";
import type { AgentEvent, HistoryItem, ImageAttachment, PermissionMode, ReasoningEffort, ToolResultPresentation } from "@anycode/core";
import { CLAUDE_INIT_HANDSHAKE_TIMEOUT_MS, CLAUDE_POST_INTERRUPT_SETTLE_MS, CLAUDE_TEARDOWN_TOTAL_BUDGET_MS } from "../../../shared/claude-timeouts.js";
/** Past the client's own teardown budget (it has SIGKILLed and swept by then). */
const CLAUDE_TEARDOWN_SLACK_MS = 1_000;
import type { EngineModelChoice, EnginePermissionPreset } from "../../../shared/protocol.js";
import type { EngineBootstrap } from "../bootstrap.js";
import type { EngineCapabilities, RunTurnOptions, SessionEngine } from "../session-engine.js";
import type { EngineBridgeBroker } from "../../permission-broker.js";
import { classifyEngineFailure } from "../../safe-failure.js";
import { OrchestrationNotReadyError, type OrchestrationPolicy } from "../../orchestration-policy.js";
import { claudeOrchestrationAvailability, prepareClaudeOrchestrationSpawn, assertClaudeOrchestrationReadback,
  type ClaudeOrchestrationFacts, type ClaudeOrchestrationPosture } from "./orchestration-policy.js";
import { ClaudeApprovalBridge } from "./approval-bridge.js";
import { ClaudeClient, ClaudeClientError, type ClaudeClientOptions, type ClaudeSpawnArgsOptions } from "./claude-client.js";
import { ClaudeTurnTranslator } from "./event-translator.js";
import { ClaudeNativeBackgroundTasks } from "./native-background-tasks.js";
import { NativeTurn } from "./native-turn.js";
import { readClaudeSubagentTranscript } from "./subagent-transcript.js";
import type { ClaudeSubagentTranscriptResult } from "../../../shared/claude-subagent-transcript.js";
import { ClaudeSubagentTasks, isClaudeSubagentFrame, type RecoveredClaudeAgentCard } from "./subagent-tasks.js";
import type { ClaudeMcpBridge } from "./mcp-bridge.js";
import { CLAUDE_PLAN_MODE_ALIASES, ClaudeModelCatalog, isClaudeEffortLevel } from "./models.js";
import { startClaudePlanAliasProbe, type ClaudePlanAliasProbe } from "./plan-alias-probe.js";
import {
  EngineVersionError,
  buildFlagSettings,
  hasCompactResultMarker,
  permissionModeToFlag,
  type ClaudeResultMessage,
  type ClaudeStreamMessage,
  type ClaudeSystemInitMessage,
  type PermissionMode as ClaudeWirePermissionMode,
} from "./protocol.js";
import {
  CLAUDE_PERMISSION_PRESETS,
  DEFAULT_CLAUDE_PRESET,
  claudePresetChoices,
  findClaudePreset,
  findClaudePresetByMode,
  type ClaudePermissionPresetDefinition,
} from "./presets.js";
import { claudeQuotaToWire, decodeClaudeUsage, quotaNotice, type ClaudeQuotaSnapshot } from "./quota.js";

export const CLAUDE_NOT_SIGNED_IN =
  "Claude Code is not signed in — run `claude auth login` in a terminal, then start a new Claude session.";

// Mirrors `isClaudeSignedIn` in main/claude-doctor.ts (host cannot import across
// the main/** boundary). A signed-in subscription profile's `initialize` response
// omits `tokenSource` entirely (live handshake, binary 2.1.215) — the fallback to
// `subscriptionType` is what distinguishes that case from a genuinely signed-out one.
function isClaudeSignedIn(account: { tokenSource?: string; subscriptionType?: string }): boolean {
  if (typeof account.tokenSource === "string") return account.tokenSource !== "none";
  return account.subscriptionType !== undefined;
}

export const CLAUDE_ENGINE_CAPABILITIES: EngineCapabilities = {
  supportsCorePermissions: false,
  supportsRewind: false,
  supportsWorkflow: false,
  supportsGitMutations: false,
  // Real provider-fed usage from `get_context_usage` (cut §4). The codex
  // C-bug-1 lesson is baked in: flag, gate, and live path are asserted together.
  supportsContextUsage: true,
  // A SCOPE decision, not missing data: `get_context_usage.categories[]` does
  // carry a 7-category breakdown live; mapping it onto core's ContextBreakdown
  // is CC-E work, and the flag flips there with zero wire change.
  supportsContextBreakdown: false,
  supportsInteractiveApprovals: false,
  // `total_cost_usd` rides every `result`. Displayed as an ESTIMATE for a
  // subscription account — real billing is Anthropic's side.
  costAccounting: true,
  supportsModelSelection: true,
  supportsReasoningEffort: true,
  supportsDeferredEffortChange: true,
  // R-W0-9 was DISPROVEN live on 2026-07-25 (CLI 2.1.220): a user frame built
  // as a content-block array delivers the image, and the model describes it.
  // The original finding (the model answered "no attached image data") dates to
  // v2.1.207 and no longer reproduces. Engine-level and flat by necessity, not
  // by shortcut: unlike codex's `model/list`, the CLI's `initialize.models[]`
  // carries no modality field at all (contract pins only `value` +
  // `resolvedModel`), so there is nothing to gate a per-model verdict on.
  supportsImages: true,
  supportsTasks: false,
  supportsFileSnapshots: false,
  // manual compaction via the allowlisted /compact slash frame
  // (`compactNow` below) — this is what opens the Compact slash-menu row for
  // Claude, NOT `supportsCorePermissions` (that flag gates the ModeMenu).
  supportsManualCompact: true,
};

/**
 * the ONLY slash commands AnyCode ever sends to the CLI. A closed
 * list by construction — anything not here is never built into a user frame
 * by host code. Ambient catalog commands (`initialize.commands[]` /
 * `system/init.slash_commands[]`) are neither surfaced in the UI nor
 * forwarded; for a HUMAN-typed frame they stay reachable only if the user
 * types them verbatim as ordinary text, same as any text they could type
 * anyway. System-origin frames (child reports, agent messages) carry
 * model-authored text and are additionally de-fanged at the send site — see
 * `neutralizeSystemOriginSlashes` (cross-review F2).
 */
const CLAUDE_SLASH_ALLOWLIST = ["/compact"] as const;

const CLAUDE_BRIDGED_CAPABILITIES: EngineCapabilities = {
  ...CLAUDE_ENGINE_CAPABILITIES,
  supportsInteractiveApprovals: true,
};

export interface ClaudeEngineTimeouts {
  postInterruptSettleMs: number;
  /** minimum spacing between mid-turn `get_context_usage` refreshes. */
  midTurnContextUsageIntervalMs: number;
  /**
   * How long the CLI may stay without starting a turn after an absorbed
   * autonomous turn before an unreplayed report counts as folded into it.
   * Non-turn frames (rate limits, task status) restart the window.
   */
  unconfirmedInputQuietMs: number;
}

export const DEFAULT_CLAUDE_ENGINE_TIMEOUTS: ClaudeEngineTimeouts = {
  postInterruptSettleMs: CLAUDE_POST_INTERRUPT_SETTLE_MS,
  midTurnContextUsageIntervalMs: 30_000,
  unconfirmedInputQuietMs: 20_000,
};

/** The narrow transport seam, so lifecycle tests need no real child process. */
export interface ClaudeTransport {
  initialize(): Promise<{ commands: unknown[]; models: unknown[]; account: { tokenSource?: string; subscriptionType?: string } }>;
  controlRequest<T>(subtype: string, request?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T>;
  getContextUsage(): Promise<Record<string, unknown>>;
  interrupt(): Promise<{ stillQueued: string[] }>;
  sendUserMessage(content: string | unknown[]): void;
  readonly hasPendingRequests?: boolean;
  readonly terminalFailure?: Error | null;
  notifications(): AsyncIterable<ClaudeStreamMessage>;
  close(): Promise<void>;
}

/** Draft (new session) or persisted (resume) selection; both are UNVALIDATED opaque strings at this point. */
export interface ClaudeSessionSelection {
  model?: string;
  presetId?: string;
  /**
   * Initial effort. Unlike `model`/`presetId`, this has no
   * "persisted, trust the origin distinction" branch: the model catalog that
   * would validate it against a specific model is not known pre-spawn either
   * way, so both a draft pick and a resumed row are validated the same way,
   * against the fixed `CLAUDE_EFFORT_LEVELS` vocabulary (`resolveEffort`).
   */
  effort?: string;
  origin?: "draft" | "persisted";
}

export interface ConnectedClaudeEngine {
  engine: ClaudeEngine;
  /** The native session id we assigned at spawn (`--session-id`) — persisted as `externalSessionRef`. */
  sessionRef: string;
  model: string;
  presetId: string;
}

interface ClaudeEngineSettings {
  catalog: ClaudeModelCatalog;
  /** The catalog `value` currently selected; "" when the catalog was unreadable. */
  model: string;
  preset: ClaudePermissionPresetDefinition;
  effort?: string;
  /**
   * Remembered effort per model id (shape, mirrors
   * `CodexEngineSettings.effortsByModel`), restored on `selectModel`. In-RAM
   * only, scoped to this one live engine instance — same as Codex's own
   * memory, which likewise never reaches a durable store.
   */
  effortsByModel: Map<string, string>;
  /** Boot-time warnings (unusable draft model, quota pressure) flushed into the first turn's stream. */
  notices: AgentEvent[];
  /**
   * true only when this engine's CLI was spawned WITHOUT
   * `--disable-slash-commands` (`ClaudeEngineCreateOptions.enableSlashPassthrough`).
   * Absent/false: `compactNow` refuses and the Compact capability is off — a
   * `/compact` frame to a flagged CLI would reach the model as plain text.
   */
  slashPassthrough?: boolean;
}

function warning(message: string): AgentEvent {
  return { type: "engine_notice", level: "warning", message };
}

/**
 * The run id of a result the CLI tags as an autonomous turn it started for a
 * task notification (`origin {kind:"task-notification", producer:"session-task", runId}`).
 * Evidence (CLI 2.1.330, contract/fixtures/w0-19 and live runs): every
 * autonomous turn's result carries this tag, and the turn of an input written
 * to stdin never does, even when that input is a `<task-notification>`
 * report. An untagged result therefore never ends an autonomous turn.
 */
function taskNotificationRunId(frame: ClaudeStreamMessage): string | undefined {
  if (frame.type !== "result") return undefined;
  const origin = (frame as Record<string, unknown>).origin;
  const fields = origin && typeof origin === "object" ? origin as Record<string, unknown> : undefined;
  return fields?.kind === "task-notification" && fields.producer === "session-task" && typeof fields.runId === "string" && fields.runId.length > 0 ? fields.runId : undefined;
}

/**
 * defensively parses a `system/init.mcp_servers[]` array into plain
 * names. Each entry may be `{name, status, source, …}` or a bare string
 * (both shapes have been observed across CLI versions); anything else is
 * skipped, never thrown — the init must never fail a turn over a field we
 * only use for reconciliation warnings.
 */
export function parseClaudeInitMcpServerNames(mcpServers: unknown[] | undefined): string[] {
  if (!Array.isArray(mcpServers)) return [];
  const names: string[] = [];
  for (const entry of mcpServers) {
    if (typeof entry === "string") {
      if (entry.length > 0) names.push(entry);
      continue;
    }
    if (entry !== null && typeof entry === "object") {
      const name = (entry as { name?: unknown }).name;
      if (typeof name === "string" && name.length > 0) names.push(name);
    }
  }
  return names;
}

/** a `system/init` mcp_servers entry WITH its connection status (a bare string entry carries none). */
export interface ClaudeInitMcpServerStatus {
  name: string;
  /** `connected`/`failed`/`needs-auth`/`pending`/… as the CLI reports it; `null` for a bare-string entry. */
  status: string | null;
}

/**
 * The turn-scoped facts a `system/init` frame carries that the host acts on —
 * the payload of `onFirstSystemInit` and of the every-init `onEverySystemInit`.
 */
export interface ClaudeSystemInitReport {
  sessionId: string;
  model: string;
  permissionMode: ClaudeWirePermissionMode;
  mcpServerNames: string[];
  mcpServerStatuses: ClaudeInitMcpServerStatus[];
}

/**
 * names WITH status (`connected`/`failed`/`needs-auth`/
 * `pending`/…); bare strings => status null. Same tolerance rules as
 * `parseClaudeInitMcpServerNames` — junk entries are skipped, never thrown.
 */
export function parseClaudeInitMcpServerStatuses(mcpServers: unknown[] | undefined): ClaudeInitMcpServerStatus[] {
  if (!Array.isArray(mcpServers)) return [];
  const statuses: ClaudeInitMcpServerStatus[] = [];
  for (const entry of mcpServers) {
    if (typeof entry === "string") {
      if (entry.length > 0) statuses.push({ name: entry, status: null });
      continue;
    }
    if (entry !== null && typeof entry === "object") {
      const name = (entry as { name?: unknown }).name;
      const status = (entry as { status?: unknown }).status;
      if (typeof name === "string" && name.length > 0) {
        statuses.push({ name, status: typeof status === "string" ? status : null });
      }
    }
  }
  return statuses;
}

/**
 * one warning per server whose init status is `failed` or
 * `needs-auth`. Names only, never values/paths (rule).
 */
export function mcpServerFailureNotices(statuses: readonly ClaudeInitMcpServerStatus[]): AgentEvent[] {
  const notices: AgentEvent[] = [];
  for (const { name, status } of statuses) {
    if (status === "failed") {
      notices.push(
        name === "anycode"
          ? warning(`AnyCode's MCP server "anycode" failed to connect in this Claude session, so AnyCode tools (mcp__anycode__*) are unavailable.`)
          : warning(`MCP server "${name}" failed to connect in this Claude session; its tools are unavailable.`),
      );
    } else if (status === "needs-auth") {
      notices.push(warning(`MCP server "${name}" needs authentication; its tools are unavailable in this Claude session.`));
    }
  }
  return notices;
}

/**
 * Resolves the preset a session boots with. An unknown id can only come from a
 * stale renderer or an older session row — neither is a user-visible error, so
 * both quietly become the default. A DRAFT id the user actually picked is
 * different: if it does not exist, they are told.
 */
function resolvePreset(selection: ClaudeSessionSelection | undefined, notices: AgentEvent[]): ClaudePermissionPresetDefinition {
  const fallback = findClaudePreset(DEFAULT_CLAUDE_PRESET)!;
  const requested = selection?.presetId;
  if (requested === undefined) return fallback;
  const preset = findClaudePreset(requested);
  if (preset !== undefined) return preset;
  if (selection?.origin === "draft") {
    notices.push(warning(`Claude permission preset "${requested}" is unknown; using "${fallback.label}" instead.`));
  }
  return fallback;
}

/**
 * Resolves the model id to spawn with — the catalog `value` that will be sent,
 * never the raw request when the request named the CLI's RESOLVED id instead.
 *
 * The catalog carries TWO ids per model (`models.ts`): `value` (what the wire
 * accepts, e.g. `haiku`) and `resolvedModel` (what the CLI reports, e.g.
 * `claude-haiku-5-5`). Both are honest ways for a caller to name a model, so
 * `catalog.resolveId` is what decides the wire value; matching only `value`
 * dropped every full-id request on the floor.
 *
 * Returns undefined whenever the choice cannot be POSITIVELY validated against
 * the live catalog — the CLI's own default is then used, with a notice naming
 * the refusal (fail-closed: an unverifiable id would be accepted at spawn and
 * fail the turn late). A caller that must NOT fall back (the Sessions API's
 * `create_session`, see `set_session_model`) validates the same request against
 * the same catalog and refuses it instead of accepting this default.
 */
function resolveModel(
  catalog: ClaudeModelCatalog,
  selection: ClaudeSessionSelection | undefined,
  notices: AgentEvent[],
): string | undefined {
  const requested = selection?.model;
  if (requested === undefined) return undefined;
  if (!catalog.available) {
    notices.push(warning(`Claude could not read its model list, so "${requested}" could not be verified; the default model is used.`));
    return undefined;
  }
  const resolved = catalog.resolveId(requested);
  if (resolved === undefined) {
    notices.push(warning(`Claude model "${requested}" is not available for this account; the default model is used.`));
    return undefined;
  }
  return resolved;
}

/**
 * Resolves the effort to spawn with. Validated against the fixed
 * `CLAUDE_EFFORT_LEVELS` vocabulary only — the model catalog that would
 * validate a level against a SPECIFIC model is not readable until after
 * `initialize`, exactly the constraint `resolveModel` documents for model
 * ids, except here the closed 5-value CLI vocabulary makes a useful
 * pre-spawn check possible where the open-ended model catalog offers none.
 * A model that ends up not supporting this level is the server's own
 * rejection to make (open question #4); `connectClaudeEngine`
 * re-validates against the confirmed model once the catalog is known and
 * only then records a local `settings.effort`.
 */
function resolveEffort(selection: ClaudeSessionSelection | undefined, notices: AgentEvent[]): string | undefined {
  const requested = selection?.effort;
  if (requested === undefined) return undefined;
  if (!isClaudeEffortLevel(requested)) {
    if (selection?.origin === "draft") {
      notices.push(warning(`Claude effort "${requested}" is not a recognized level; the default effort is used.`));
    }
    return undefined;
  }
  return requested;
}

/**
 * Builds the anthropic-shaped content-block array so an attachment physically
 * rides the user frame. `sendUserMessage` has always accepted `string |
 * unknown[]`; what was missing was a producer for the array form, which is why
 * R-W0-9's "no attached image data" verdict could never have been about the
 * CLI — a text-only frame cannot deliver an image no matter what the engine
 * claims to support.
 *
 * A turn with no attachments keeps sending a bare string — the exact byte-shape
 * the CLI has received on every turn to date.
 */
function userMessageContent(text: string, attachments?: ImageAttachment[]): string | unknown[] {
  if (attachments === undefined || attachments.length === 0) return text;
  return [
    ...attachments.map((attachment) => ({
      type: "image",
      source: { type: "base64", media_type: attachment.mediaType, data: attachment.data },
    })),
    { type: "text", text },
  ];
}

/** CLI replay may normalize image blocks; never compare or log their payloads. */
function matchesUserReplay(actual: unknown, expected: string | unknown[]): boolean {
  if (typeof expected === "string") return actual === expected;
  if (!Array.isArray(actual)) return false;
  const blocks = (value: unknown[]) => value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
  const sent = blocks(expected), replay = blocks(actual);
  const texts = (value: Record<string, unknown>[]) => value.filter(v => v.type === "text").map(v => v.text);
  return JSON.stringify(texts(sent)) === JSON.stringify(texts(replay)) &&
    sent.filter(v => v.type === "image").length === replay.filter(v => v.type === "image").length;
}

/**
 * cross-review F2: the slash-injection guard for NON-HUMAN user
 * frames. Root engine sessions interpret slash commands in stream-json user
 * frames (w0-17 evidence, the same mechanism `compactNow` rides), and host
 * paths DO convert model output into user frames with `origin:"system"` — a
 * detached child's final report (`formatChildTaskNotification` ->
 * `child_report` -> renderer prompt queue -> `user_message`) or an
 * agent-to-agent message (`drainAgentInbox` -> `acceptUserMessage(...,
 * "system")`). A child model that ends its report with a `\n/doctor` line
 * (or `/update-config`, `/run`, …) must not get it executed in the parent
 * root session where slash interpretation is now ON.
 *
 * Defense: for `origin === "system"` turns ONLY, every LINE-START `/` of the
 * payload is de-fanged by prefixing one space. Position 0 interpretation is
 * proven by fixture; a line-start `/` at position >0 is unproven either way —
 * the guard deliberately does not bet on that answer. The slash character and
 * everything after it stay intact (the model still reads its own command
 * text); only its command position is broken. Human-typed text is NEVER
 * touched: the user typing `/doctor` verbatim as ordinary text stays exactly
 * as reachable as the allowlist's own comment promises, and a human frame
 * with no slash is byte-identical to before.
 */
function neutralizeSystemOriginSlashes(text: string): string {
  // Multiline-safe: a `/` at the very start or right after any newline. The
  // single leading space breaks both the position-0 and the line-start
  // interpretation while changing nothing else about the text.
  return text.replace(/(^|\n)(\/)/g, "$1 $2");
}

/**
 * the trusted, host-authored death descriptor attached to EVERY
 * terminal claude `error` event. Raw engine text is used only to select a
 * constant (or to re-emit a narrowly validated host format), never disclosed:
 * `ClaudeClientError` alone is NOT a trust boundary, because
 * `onControlResponse` wraps CLI-supplied `response.error`, `bindStdioErrors` /
 * `bindChild` wrap arbitrary error messages, and `onStdout` can embed
 * `message.type` — so anything that is not one of the fixed host shapes below
 * falls through to the classified constant. Keeping this redaction-proof is
 * what lets Session latch "the engine is dead" without ever seeing (or
 * leaking) provider text.
 *
 * `code:"engine_dead"` is the ONE value Session keys its liveness latch on;
 * it is emitted for every terminal claude error path, including a redacted
 * one, so a hostile failure can never disable the drain guard.
 */
class ClaudeStoppedError extends Error {
  constructor(readonly phase: "while idle" | "during a turn", cause?: Error, recoveryFailed = false) {
    const details = cause instanceof ClaudeStoppedError ? "" : cause ? engineDeathSafe(cause).message : "";
    super(`Claude exited ${phase}${details ? `: ${details}` : ""}.${recoveryFailed ? " Automatic resume failed." : ""} Close and reopen this session to restart Claude.`);
  }
}

function engineDeathSafe(error: Error): { code: "engine_dead"; message: string } {
  if (error instanceof ClaudeStoppedError) return { code: "engine_dead", message: error.message };
  // Two fixed host strings survive verbatim — they carry no provider text.
  if (error.message === "Claude exited during a turn" || error.message === "Claude engine is closed") {
    return { code: "engine_dead", message: error.message };
  }
  // The ONE ClaudeClientError shape that is a host-authored exit report:
  // `claude exited unexpectedly (code=<int|null>, signal=<SIG…|null>)`. Anchored
  // and full-matched — no substrings, no suffixes — so a provider message that
  // merely starts with this prefix cannot smuggle text through.
  if (error instanceof ClaudeClientError) {
    const exit = /^claude exited unexpectedly \(code=(\d+|null), signal=(SIG[A-Z0-9]+|null)\)$/.exec(error.message);
    if (exit !== null) {
      return { code: "engine_dead", message: `claude exited unexpectedly (code=${exit[1]}, signal=${exit[2]})` };
    }
  }
  // The two fixed host timeout templates from runTurn, reconstructed around the
  // validated numeric bound and the fixed suffix only.
  const timeout = /^Claude did not settle the interrupted turn within (\d+)ms(; the session was closed\. Start a new session to continue\.)?$/.exec(error.message);
  if (timeout !== null) {
    return {
      code: "engine_dead",
      message: `Claude did not settle the interrupted turn within ${timeout[1]}ms${timeout[2] ?? ""}`,
    };
  }
  // Everything else — plain Error, a ClaudeClientError carrying provider text /
  // an unknown frame name / stream or spawn details — is redacted to the
  // classified constant. Raw text stays private.
  return { code: "engine_dead", message: classifyEngineFailure(error).message };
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

interface SettleDeadline {
  promise: Promise<{ kind: "settle-timeout" }>;
  cancel(): void;
}

function deadline(ms: number): SettleDeadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<{ kind: "settle-timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "settle-timeout" }), ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

export function claudeRestrictedForkToolNames(peerToolNames: ReadonlySet<string> = new Set()): Set<string> {
  return new Set(["agent", "agent_status", "list_connections",
    ...[...peerToolNames].map(name => name.replace("mcp__anycode__", ""))]);
}

type TransportSpawn = Pick<ClaudeSpawnArgsOptions, "sessionId" | "resume" | "model" | "effort" | "permissionModeFlag" | "orchestrationSpawn"> & { forward?: ClaudeForward; verify?: (client: ClaudeTransport, forward?: ClaudeForward) => Promise<void> };
type ClaudeForward = Pick<import("../mcp-forward-boot.js").PreparedEngineMcpForward, "claudeConfigPath" | "notices" | "cleanupFile"> & Partial<Pick<import("../mcp-forward-boot.js").PreparedEngineMcpForward, "claudeJson" | "claudeNames" | "loaderProblems" | "forwardProblems">>;
interface TransportBinding { client: ClaudeTransport; approvals: ClaudeApprovalBridge; close(): Promise<void> }
type TransportFactory = (spawn: TransportSpawn, current: () => boolean, signal?: AbortSignal) => Promise<TransportBinding>;

class ClaudeTransportAbortError extends Error {
  constructor(readonly code: "claude_transport_timeout" | "claude_transport_retired") {
    super(code === "claude_transport_timeout" ? "Claude transport handshake timed out" : "Claude transport retired");
  }
}

function transportAbortError(signal?: AbortSignal): ClaudeTransportAbortError {
  return signal?.reason instanceof ClaudeTransportAbortError
    ? signal.reason : new ClaudeTransportAbortError("claude_transport_retired");
}

export interface ClaudeEngineCreateOptions extends Omit<ClaudeClientOptions, "bootstrap" | "onTerminal" | "onControlRequest" | "permissionModeFlag" | "model" | "effort" | "sessionId" | "resume"> {
  orchestrationRecovery?: NativeRecovery;
  resolveMcpForward?: () => Promise<ClaudeForward>;
  /** Host-owned pre-payload reader, installed only once a native contract qualifies. */
  orchestrationEvidence?: { version: string; facts: ClaudeOrchestrationFacts;
    readPosture(client: ClaudeTransport): Promise<ClaudeSystemInitMessage> };
  /** Launch intent does not establish native policy availability. */
  orchestrationFeatureEnabled?: boolean;
  orchestrationRestricted?: () => boolean;
  bootstrap: EngineBootstrap;
  broker: EngineBridgeBroker;
  selection?: ClaudeSessionSelection;
  timeouts?: Partial<ClaudeEngineTimeouts>;
  /** The resuming host installs durable card correlation before it starts reading idle frames. */
  deferIdleReader?: boolean;
  /**
   * slice S4: the MCP agent-bridge door for this tab, built and
   * routed BEFORE `initialize()` is ever sent (probes.md P0 — the CLI drives
   * its OWN mcp handshake INSIDE our outbound `initialize`, before it answers
   * ours). Absent for a claude CHILD boot and for a tab whose profile catalog
   * came back empty (the door is never announced at all — plan §5 S4 p.7's
   * switch); `connectClaudeEngine` below reproduces the
   * `initialize()` body byte-for-byte in both cases.
   */
  mcpBridge?: ClaudeMcpBridge;
  /**
   * the full CLI names (`mcp__anycode__browser_*`) of the
   * browser tools the door announced. Supplied exactly when `mcpBridge`
   * exists; `ClaudeApprovalBridge` auto-allows `can_use_tool` for these
   * names (the real, input-aware approval gate runs inside the door's
   * `callTool` through the same broker — one prompt, canonical title).
   */
  browserToolNames?: ReadonlySet<string>;
  peerToolNames?: ReadonlySet<string>;
  /**
   * cross-review M2: `CLAUDE_AGENT_BRIDGE_PROMPT`, re-declared
   * here only to carry the engine-level contract — the host supplies it
   * EXACTLY when it supplies `mcpBridge` (the same non-empty-catalog,
   * non-child-boot switch), and `connectClaudeEngine` below additionally
   * enforces the pairing (a caller who names the tool without announcing the
   * door gets the plain always-on block), so the spawn argv can name
   * `mcp__anycode__agent` only in sessions where the tool actually exists.
   * Absent → the argv's `--append-system-prompt` value is byte-identical to
   * the pre-4056 spawn.
   */
  agentBridgePrompt?: string;
  /**
   * slice S4: looks up (and consumes) the durable subagent-card
   * snapshot for one `mcp__anycode__agent` tool_use id — stamped by the
   * bridge's `callTool` handler (host/index.ts) onto its own
   * `AgentBridgeCallResult.presentation` once the child session settles. The
   * MCP `tools/call` response itself carries only `{text, isError}` (no room
   * for a card payload — §3.1), so this is the ONLY channel the durable
   * snapshot can ride to the renderer; `event-translator.ts`'s `onUser`
   * reads it when it builds the paired top-level `tool_result`'s outcome.
   */
  takePresentation?(toolUseId: string): ToolResultPresentation | undefined;
  /**
   * cross-review P1: called once at the END of every turn with
   * the ids of THIS turn's `tool_use` blocks whose paired top-level
   * `tool_result` never arrived (a cancelled/dying turn's still-open tool
   * calls). The host drops any bridge presentation stamped for those ids —
   * without this, a snapshot whose consuming frame never came would survive
   * in the host's map for the process's lifetime, one entry per aborted
   * bridge call. Absent → the engine has nothing to sweep and skips the call
   * (the pre-P1 behaviour, bounded and harmless for a host that never
   * stamps).
   */
  dropPresentations?(toolUseIds: readonly string[]): void;
  /**
   * Legacy carrier for controlled first-turn notices, drained before preset
   * and effort notices. Claude host boot leaves this empty: its per-transport
   * MCP-forward resolver supplies forward notices after selection notices.
   */
  bootNotices?: AgentEvent[];
}

/**
 * Shared boot path for a fresh spawn (`--session-id <uuid>`) and a resume
 * spawn (`--resume <ref>`, CC-D) — the two differ ONLY in which of
 * `ClaudeClient`'s two mutually-exclusive spawn fields is set
 * (`buildClaudeSpawnArgs` prefers `sessionId`, cut §1.3). Everything else —
 * handshake ordering, model/preset resolution, quota seed, bounded release on
 * a failed boot step — is identical: the handshake proves the CLI answers AND
 * that the profile is signed in, and the model catalog is read from that same
 * `initialize` response, so a draft/persisted model that no longer exists is
 * caught here, before any turn is burned.
 */
async function connectClaudeEngine(
  options: ClaudeEngineCreateOptions,
  spawn: { sessionId: string } | { resume: string },
): Promise<ConnectedClaudeEngine> {
  const recovery = recoveryNativeBase(options.orchestrationRecovery, "claude");
  if (options.orchestrationRecovery) options = { ...options, selection: { ...options.selection,
    presetId: recovery?.preset ?? "read-only", model: recovery?.model ?? options.selection?.model, effort: recovery?.effort } };
  const notices: AgentEvent[] = [];
  // controlled MCP-forward warnings drain with the first turn.
  if (options.bootNotices !== undefined) notices.push(...options.bootNotices);
  const resuming = !("sessionId" in spawn);
  const preset = resolvePreset(options.selection, notices);
  const requestedEffort = resolveEffort(options.selection, notices);
  const sessionRef = "sessionId" in spawn ? spawn.sessionId : spawn.resume;
  let engine: ClaudeEngine | null = null;
  // slice S4 (probes.md P0's ordering correction): the bridge is
  // handed to `ClaudeApprovalBridge` HERE, before `ClaudeClient` is even
  // constructed — the CLI's own MCP handshake (`initialize` ->
  // `notifications/initialized` -> `tools/list`, each wrapped as a
  // `mcp_message` control_request) arrives INSIDE the outbound `initialize`
  // call below, before it answers ours, so a bridge attached any later would
  // silently miss it (approval-bridge.ts's `route` would fail-close every
  // `mcp_message` with "AnyCode does not handle" instead of routing it).
  const createApprovals = (bridge: ClaudeMcpBridge | undefined) => new ClaudeApprovalBridge({
    broker: options.broker,
    activePresetId: () => engine?.activePresetId ?? preset.id,
    orchestrationRestricted: () => engine?.orchestrationState !== undefined && engine.orchestrationState !== "off" || options.orchestrationRestricted?.() === true,
    // (cross-review F1): the CLI is spawned at `options.cwd`
    // (host/index.ts passes the boot workspace), so that same directory is
    // the workspace root the approval bridge's fact minting anchors against.
    workspace: options.cwd,
    ...(bridge !== undefined ? { bridge } : {}),
    ...(options.peerToolNames !== undefined ? { peerToolNames: options.peerToolNames } : {}),
    ...(options.browserToolNames !== undefined ? { browserToolNames: options.browserToolNames } : {}),
  });
  // The catalog is not known until after the handshake, so a draft model cannot
  // ride the spawn argv. It is applied right after `initialize` via `set_model`
  // — live-proven to apply immediately, with a rejection being a clean no-op.
  //
  // On RESUME neither posture is applied here (cut §1.5 hazard (b)): the native
  // session kept its OWN model and permissionMode across process death (probe
  // #4), and our persisted row may have drifted from them. Sending
  // `--permission-mode`/`set_model` before the first `system/init` would
  // overwrite the surviving truth with a stale row — the exact failure where a
  // row saying `workspace` silently re-widens a session the CLI left at `ask`.
  // The persisted values stay a PROVISIONAL display until that init arrives and
  // `reconcileFromInit` replaces them with the native fact.
  //
  // Effort is deliberately NOT held back the way model/permissionMode are:
  // `system/init` carries no effort field at all (contract §1), so there is
  // no native state a resend could clobber on resume — unlike model, where a
  // stale row could overwrite a session's own surviving choice, an omitted
  // `--effort` here would simply forget ours for no benefit.
  const createClient = (approvals: ClaudeApprovalBridge, next: TransportSpawn, path: string | undefined, current: () => boolean, bridge: ClaudeMcpBridge | undefined, disableBuiltins = false) => new ClaudeClient({
    ...options,
    ...(disableBuiltins ? { pluginDir: undefined, prepareBuiltinSkills: undefined } : {}),
    // Only a failure is worth a notice. Successful preparation and the CLI
    // listing the skills are routine; as toasts on every session start they
    // read like a problem.
    onBuiltinSkillNotice: () => notices.push(warning("Built-in AnyCode skills could not be prepared. You can continue chatting.")),
    ...(next.resume !== undefined ? { permissionModeFlag: undefined } : { permissionModeFlag: permissionModeToFlag(preset.mode) }),
    effort: engine === null ? requestedEffort : engine.snapshot().effort,
    ...next,
    requestedModel: options.selection?.model,
    useConfiguredModel: options.orchestrationRecovery === undefined,
    mcpConfigPath: path,
    onTerminal: () => { void bridge?.close(); },
    bootstrap: options.bootstrap,
    onControlRequest: (request, responder) => {
      if (!current() || request.signal.aborted) { responder.error("Claude transport retired"); return; }
      return approvals.handle(request, responder);
    },
    // only a ROOT engine session drops the flag, so the CLI
    // interprets host-built allowlisted /compact user frames. Fail-closed:
    // the host opts in explicitly (host/index.ts, root sessions only). Doctor,
    // login, engine-children.ts AND session-tier claude children (whose
    // prompt is model-authored — a leading "/" there would be slash
    // injection) keep the flag.
    enableSlashPassthrough: next.orchestrationSpawn ? false : options.enableSlashPassthrough === true,
    // M2: the delegation sentence rides the argv only on the
    // SAME switch that announces the bridge (`mcpBridge !== undefined`) —
    // spread AFTER `...options` so an explicit undefined still overrides,
    // and a bridge-less boot can never name the tool.
    ...(options.mcpBridge !== undefined && options.agentBridgePrompt !== undefined
      ? { agentBridgePrompt: options.agentBridgePrompt }
      : { agentBridgePrompt: undefined }),
  });
  let firstTransport = true;
  let initialForward: ClaudeForward | undefined;
  let bridgeBase = options.mcpBridge;
  let recoveryProblem: string | undefined;
  const openTransport = async (next: TransportSpawn, current: () => boolean, signal?: AbortSignal, disableBuiltins = false): Promise<TransportBinding & { client: ClaudeClient; initialized: Awaited<ReturnType<ClaudeClient["initialize"]>> }> => {
    const resolving = next.orchestrationSpawn ? undefined : next.forward ? Promise.resolve(next.forward) : options.resolveMcpForward?.();
    const abort = signal === undefined ? undefined : watchAbort(signal);
    void resolving?.then(forward => { if (!current()) forward.cleanupFile(); }, () => {});
    let forward: Awaited<typeof resolving>;
    try {
      forward = await (abort === undefined ? resolving : Promise.race([
        resolving, abort.promise.then(() => { throw transportAbortError(signal); }),
      ]));
    } finally { abort?.dispose(); }
    if (!current()) { forward?.cleanupFile(); throw transportAbortError(signal); }
    if (firstTransport && recovery?.engine === "claude") {
      try {
        const digest = claudeMcpDigest(forward);
        if (digest !== recovery.mcpDigest) throw new Error("Claude MCP base changed; restore refused");
      } catch {
        recoveryProblem = "Claude MCP base could not be verified; recovery is quarantined. Repair the MCP configuration and reopen the session.";
      }
    }
    let bridge: ClaudeMcpBridge | undefined;
    let client: ClaudeClient | undefined;
    let live = true;
    let initializedOk = false;
    const close = async () => {
      live = false;
      try { await bridge?.close(); } finally { await client?.close(); }
    };
    const onAbort = () => { void close(); };
    try {
      bridge = firstTransport ? bridgeBase : bridgeBase?.fork(next.orchestrationSpawn ? claudeRestrictedForkToolNames(options.peerToolNames) : undefined);
      firstTransport = false;
      const approvals = createApprovals(bridge);
      client = createClient(approvals, next, next.orchestrationSpawn ? undefined : forward !== undefined ? forward.claudeConfigPath ?? undefined : options.mcpConfigPath, () => live && current(), bridge, disableBuiltins);
      signal?.addEventListener("abort", onAbort, { once: true });
      await client.start();
      const initialized = await client.initialize(bridge?.announceOn());
      initializedOk = true;
      if (!isClaudeSignedIn(initialized.account)) throw new Error(CLAUDE_NOT_SIGNED_IN);
      await next.verify?.(client, forward);
      if (engine === null) initialForward = forward;
      // Keep the full catalog as the source for future restricted/unrestricted forks.
      if (!next.orchestrationSpawn) bridgeBase = bridge;
      if (forward !== undefined) notices.push(...forward.notices);
      return { client, approvals, initialized, close };
    } catch (error) {
      await close();
      forward?.cleanupFile();
      // An unknown boot failure may be the adapter, including an early child exit.
      // Successful initialize, typed non-plugin failures and cancellation retain their cause.
      const nonPluginFailure = initializedOk || error instanceof EngineVersionError ||
        error instanceof OrchestrationNotReadyError || error instanceof ClaudeTransportAbortError ||
        (error instanceof Error && error.message === CLAUDE_NOT_SIGNED_IN);
      if (!nonPluginFailure && !disableBuiltins && client?.hasBuiltinPlugin && !signal?.aborted && current()) {
        notices.push(warning("Claude could not start with built-in AnyCode skills. Retrying without them."));
        // The failed attempt removed its materialized MCP file. Resolve a fresh one.
        return openTransport({ ...next, forward: undefined }, current, signal, true);
      }
      throw signal?.aborted ? transportAbortError(signal) : error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
  const initialSpawn: TransportSpawn = { orchestrationSpawn: options.orchestrationSpawn, ...spawn, ...(options.orchestrationRecovery ? {
    permissionModeFlag: permissionModeToFlag(preset.mode), model: recovery?.model ?? options.selection?.model,
    orchestrationSpawn: undefined,
  } : {}) };
  // Start the probe budget alongside the primary handshake. Only a missing
  // alias needed to resolve the initial choice can delay readiness.
  const probes = CLAUDE_PLAN_MODE_ALIASES.map(alias => ({
    alias,
    probe: startClaudePlanAliasProbe(alias, {
      binaryPath: options.binaryPath,
      cwd: options.cwd,
      sourceEnv: options.sourceEnv,
      profileDir: options.profileDir,
      projectTrusted: options.projectTrusted,
      spawnImpl: options.spawnImpl,
      binaryTrust: options.binaryTrust,
      binaryArgs: options.binaryArgs,
      bootstrap: options.bootstrap,
      processOwnership: options.processOwnership,
      orchestrationSpawn: initialSpawn.orchestrationSpawn,
      permissionModeFlag: initialSpawn.permissionModeFlag ?? (resuming ? undefined : permissionModeToFlag(preset.mode)),
      maxTurns: options.maxTurns,
    }),
  }));
  const closeProbes = () => Promise.allSettled(probes.map(({ probe }) => probe.close()));
  let binding: Awaited<ReturnType<typeof openTransport>>;
  try {
    binding = await openTransport(initialSpawn, () => true);
  } catch (error) {
    void closeProbes();
    throw error;
  }
  const { client, approvals, initialized } = binding;
  try {
    let catalog = ClaudeModelCatalog.fromInitialize(initialized.models);
    const configured = client.configuredModel;
    const initialChoice = options.selection?.model ?? (resuming ? undefined : configured);
    const missing = probes.filter(({ alias, probe }) => {
      if (catalog.available && !catalog.has(alias)) return true;
      void probe.close().catch(() => {});
      return false;
    });
    const required = missing.find(({ alias }) => alias === initialChoice);
    if (required !== undefined) {
      const confirmed = await required.probe.answer;
      if (confirmed !== undefined) catalog = catalog.withConfirmedPlanAlias(confirmed);
    }
    const configuredModel = configured === undefined ? undefined : catalog.resolveId(configured);
    const defaultModel = catalog.defaultValue();
    let model: string;
    if (resuming) {
      // Provisional only — never sent. The resumed session's own model is
      // reported by its first `system/init` and adopted there
      // (`reconcileFromInit`). A persisted id the catalog no longer knows
      // degrades silently, exactly as `resolvePreset` does for a stale preset:
      // it is not a choice the user just made, so it is not a user-visible error.
      // A persisted row holds the catalog `value` we selected, but an older row
      // (or one written by a caller that named the CLI's resolved id) may hold
      // the full id; resolveId maps both onto the wire value.
      const persisted = options.selection?.model;
      model = (persisted !== undefined ? catalog.resolveId(persisted) : undefined) ?? defaultModel ?? "";
    } else {
      const requested = resolveModel(catalog, options.selection, notices);
      model = configuredModel ?? defaultModel ?? "";
      if (requested !== undefined) {
        try {
          await client.controlRequest("set_model", { model: requested });
          model = requested;
        } catch {
          // A rejected set_model is a clean no-op live (`w0-16-setmodel.jsonl`) —
          // the prior model survives.
          notices.push(warning(configuredModel === undefined
            ? `Claude refused the model "${requested}"; the default model is used.`
            : `Claude refused to change the model to "${requested}".`));
        }
      } else if (configured !== undefined && configuredModel === undefined && defaultModel !== undefined) {
        try {
          await client.controlRequest("set_model", { model: defaultModel });
        } catch {
          notices.push(warning("Claude could not reset the unlisted configured model to the catalog default."));
        }
      }
    }
    // The value actually sent at spawn is only known-good against the fixed
    // vocabulary (`resolveEffort` above), not against THIS model — the
    // catalog didn't exist yet. Re-validate now that both are known, so the
    // local record never claims an effort the confirmed model doesn't
    // support (same fail-closed discipline `resolveModel` applies to ids).
    const effort = catalog.resolveEffort(model, requestedEffort);
    const effortsByModel = new Map<string, string>();
    if (effort !== undefined) effortsByModel.set(model, effort);
    const settings: ClaudeEngineSettings = {
      catalog,
      model,
      preset,
      effortsByModel,
      notices,
      ...(effort !== undefined ? { effort } : {}),
      slashPassthrough: options.enableSlashPassthrough === true,
    };
    engine = new ClaudeEngine(
      client,
      sessionRef,
      approvals,
      settings,
      options.timeouts,
      options.takePresentation,
      options.dropPresentations,
      options.orchestrationFeatureEnabled === true,
      options.mcpConfigPath === undefined || options.resolveMcpForward !== undefined ? openTransport : undefined,
      binding.close,
      options.orchestrationRestricted,
      options.deferIdleReader,
    );
    engine.watchPlanAliasProbes(probes.map(({ probe }) => probe));
    const sources = resolveClaudeSettingSources(options.projectTrusted);
    const childEnv = buildClaudeChildEnv(options.sourceEnv, options.profileDir);
    const config = resolveClaudeConfigDir(options.profileDir) ?? path.join(childEnv.HOME ?? childEnv.USERPROFILE ?? os.homedir(), ".claude");
    engine.commandCatalog = createClaudeCommandCatalog(claudeCommandRoots(options.cwd, config, sources));
    engine.nativeMaterialized = resuming;
    engine.transcriptLocation = { roots: [path.join(config, "projects")], cwd: options.cwd, cache: new Map() };
    // A resumed session's preset is only the persisted row until its first init.
    engine.presetProvisional = resuming;
    engine.offBootVerified = options.orchestrationRecovery !== undefined && recoveryProblem === undefined;
    engine.installOrchestration(options, initialForward);
    if (recoveryProblem) {
      engine.orchestrationState = "quarantined";
      notices.push(warning(recoveryProblem));
    }
    // $0 quota snapshot, seeded before the first turn so a user already at
    // their limit learns it from the first reply rather than a failed turn.
    await engine.refreshQuota();
    return { engine, sessionRef, model, presetId: preset.id };
  } catch (error) {
    // Any bounded boot step that fails releases the child — a failed boot must
    // never leave a live `claude` process behind.
    void closeProbes();
    await binding.close();
    throw error;
  }
}

/**
 * Boots a fresh native Claude session. The native session id is OURS:
 * `--session-id <uuid>` is passed at spawn, so the resumable ref exists at
 * boot time. `system/init` (turn-scoped, probe #1) later confirms it, but
 * nothing waits for it.
 */
export async function startClaudeEngine(options: ClaudeEngineCreateOptions): Promise<ConnectedClaudeEngine> {
  return connectClaudeEngine(options, { sessionId: randomUUID() });
}

/**
 * Resumes one exact persisted native session via `--resume <ref>` (CC-D-min,
 * cut §1.5, probe #4: `session_id`/model/`permissionMode` all survive process
 * death). It deliberately never falls back to a fresh session — a resume
 * whose native side has expired (retention, test-hazard v) surfaces as a
 * boot failure, not a silent new session under the old id. The engine's own
 * `model`/`presetId` here are the DRAFT/persisted request only — the ACTUAL
 * settled posture is confirmed later, from the resumed session's first
 * observed `system/init` (`resolvedModel()`/`resolvedPermissionMode()`), NOT
 * from this connect step, because `--resume` never re-emits `system/init` at
 * handshake time (probe #1/#4).
 */
export async function resumeClaudeEngine(
  options: ClaudeEngineCreateOptions & { externalSessionRef: string },
): Promise<ConnectedClaudeEngine> {
  return connectClaudeEngine(options, { resume: options.externalSessionRef });
}

export class ClaudeEngine implements SessionEngine {
  readonly id = "claude" as const;
  readonly capabilities: EngineCapabilities;
  private readonly bounds: ClaudeEngineTimeouts;
  private turnNumber = 0;
  /** Per-turn latch: exactly one `interrupt` control request may be sent for one turn. */
  private interruptSent = false;
  private turnActive = false;
  private terminalError: Error | null = null;
  private idleFailure: Error | null = null;
  private stoppedErrorReported = false;
  // ── single-owner notification stream ──────────────────────────
  /** The engine's ONE cached pending read of the notification stream. Shared
   *  by the idle reader and every owner turn; see takeFrame/frameConsumed. */
  private pendingNext: Promise<IteratorResult<ClaudeStreamMessage>> | null = null;
  /** the cached read's fulfillment, once it has landed. Draining
   *  code inspects this after a microtask checkpoint instead of racing
   *  promises (a `.then` wrapper adds a microtask and loses every race
   *  against an already-resolved sentinel). */
  private readyFrame: IteratorResult<ClaudeStreamMessage> | null = null;
  /** The idle reader is running (at most one, engine lifetime). */
  private idleReading = false;
  /** A CLI self-started turn observed between owner turns, if one is open. */
  private foreignTurn: { done: { promise: Promise<void>; resolve: () => void } } | null = null;
  /** The idle reader's current race token — bump to stop it. */
  private idleEpoch = 0;
  /** Wakes the idle reader's abort race (runTurn entry / dispose). */
  private idleWake: (() => void) | null = null;
  /** resolved once when dispose() runs while an owner turn is parked
   *  in the foreign-wait loop. Created lazily and never rejects; the resolver
   *  is idempotent. */
  private disposalWait: Promise<void> | null = null;
  private resolveDisposalWait: () => void = () => {};
  private disposed = false;
  /** Live engine state from the most recent `system/init` (re-emitted every turn). */
  private sessionId: string | null = null;
  private liveModel: string | null = null;
  private expectsCompactResultMarker = false;
  /** The wire-level permission mode the CLI is ACTUALLY running (CC-D resume settle, cut §1.5 hazard (b)) — distinct from `activePresetId`, which is our own requested posture. */
  private livePermissionMode: ClaudeWirePermissionMode | null = null;
  /** True while `settings.preset` is a persisted guess no `system/init` has confirmed (resume). */
  presetProvisional = false;
  private readonly peerAuthorityListeners = new Set<() => void>();
  /**
   * Fires when an init changed the preset or confirmed a provisional one, and
   * on every entry into or exit from the engine's own quarantine (peer
   * authority follows both).
   */
  onPeerAuthorityChanged(listener: () => void): () => void {
    this.peerAuthorityListeners.add(listener);
    return () => this.peerAuthorityListeners.delete(listener);
  }
  private notifyPeerAuthority(): void {
    for (const listener of this.peerAuthorityListeners) {
      try { listener(); } catch { /* a republish failure must never fail a turn */ }
    }
  }
  /** Latch + one-shot observers for the FIRST turn-scoped `system/init` (`onFirstSystemInit`). */
  private firstInitSeen = false;
  private readonly firstInitListeners = new Set<(init: ClaudeSystemInitReport) => void>();
  /** Observers of EVERY turn-scoped `system/init` (`onEverySystemInit`). */
  private readonly everyInitListeners = new Set<(init: ClaudeSystemInitReport) => void>();
  /** names from the first observed `system/init`'s mcp_servers[]. */
  private liveMcpServerNames: string[] | null = null;
  /** statuses from the most recent `system/init`'s mcp_servers[] (latched for `onFirstSystemInit`). */
  private liveMcpServerStatuses: ClaudeInitMcpServerStatus[] | null = null;
  /**
   * server names whose MCP failure notice has already been
   * surfaced. `system/init` repeats every turn, so without this latch one
   * failed server would warn on every single turn of the session.
   */
  private readonly reportedMcpFailures = new Set<string>();
  /**
   * MCP status notices queued by the CURRENT turn's init and
   * yielded inside that same turn (runTurn drains them right after the
   * translator's events). An init absorbed while idle routes through
   * `settings.notices` instead (absorbIdleFrame) — see the comment there.
   */
  private readonly mcpStatusNotices: AgentEvent[] = [];
  private quota: ClaudeQuotaSnapshot | null = null;
  private quotaRefreshRunning = false;
  private quotaRefreshQueued = false;
  /** Cumulative `result.total_cost_usd` for this session (capability `costAccounting`). */
  private totalCostUsd = 0;
  /**
   * session-cumulative token counters fed by `onResult` below, the
   * source `engine_session_tokens` (host/index.ts's engine-boot telemetry tap,
   * `records.ts`'s `buildEngineTelemetryTap`) converts to additive delta
   * records. Per-process, like `totalCostUsd` — never persisted, never
   * summed with a prior boot's value (a resume starts both at 0; codex's own
   * resume-baseline problem does not apply here, cut §2.3 comment).
   */
  private cumulativeInputTokens = 0;
  private cumulativeCachedInputTokens = 0;
  private cumulativeOutputTokens = 0;
  /**
   * Set by `onResult` ONLY when the just-finished turn's `result.usage`
   * decoded to two finite numbers; reset to `null` at the top of every
   * `runTurn` call so a turn whose `result` never arrived (or carried no
   * usable `usage`) cannot silently replay the previous turn's numbers. Read
   * once, right after the post-terminal `readContextUsage` read below —
   * `null` there means this turn emits no `engine_session_tokens` event at
   * all (fail-soft: an undercount, never an invented one, per §DoD).
   */
  private lastTurnTokenUsage: { input: number; output: number; cached?: number } | null = null;
  /**
   * timestamp (ms) of the LAST STARTED mid-turn context refresh, or
   * `null` when none has started yet. `null` (not 0) is the sentinel so a
   * mocked clock sitting at zero still permits the FIRST refresh of a turn.
   */
  private lastMidTurnUsageReadAt: number | null = null;
  /**
   * the PHYSICAL in-flight guard for `get_context_usage`. Engine
   * level, not turn level: an iterator closed before its outstanding read
   * settles must still block a later turn from overlapping that request. Held
   * until the actual transport request settles, then cleared by promise
   * identity check (a stale callback from an earlier request can't clear a
   * newer one). A request that outlives its turn settles silently and emits
   * nothing.
   */
  private contextUsageInFlight: Promise<unknown> | null = null;
  /**
   * subagent_* events from the MCP agent bridge
   * (`runAgentBridgeCall`'s `onEvent`), waiting for the live turn's race. The
   * host's `callTool` pushes them from OUTSIDE the engine's turn generator —
   * an `AgentEvent` only travels inside a turn — so the queue is the seam the
   * owner-loop race drains (same discipline `queueNotice` uses for the
   * between-turns case, but live: events surface DURING the quiet stretches of
   * a running bridge call, with no stream frame to carry them).
   *
   * Delivery follows the `pendingUsage` discipline, NOT a plain waiter list: a
   * losing race arm is never cancelled, so parked waiters from EARLIER loop
   * iterations would accumulate and the next push would hand the event to a
   * dead arm (lost). Instead `nextBridgeEvent()` caches ONE slot
   * (`bridgePending`) until the winning iteration's loop body consumes it
   * exactly once — a losing arm re-arms the SAME promise the next iteration,
   * so an event is never stranded in an orphaned promise and never
   * double-delivered. The turn's `finally` sweeps the slot (a still-parked
   * waiter is woken with the harmless spurious `null`; an already-resolved
   * event nobody consumed is re-queued for the next turn's send barrier), so
   * nothing leaks across turns.
   */
  private bridgeEvents: AgentEvent[] = [];
  /** the cached bridge-event slot (see `bridgeEvents`'s own header). */
  private bridgePending: { promise: Promise<AgentEvent | null>; settled: boolean; event: AgentEvent | null } | null = null;
  /** the parked slot's waiter — at most one; woken by `pushBridgeEvent`/`dispose`. */
  private bridgeWaiters: { resolve: (event: AgentEvent | null) => void }[] = [];
  /**
   * The CLI's own subagents (its native Agent tool). Engine-lifetime, not
   * turn-scoped: a background agent starts inside one turn and reports the
   * rest of its life while the engine is idle.
   */
  private readonly subagentTasks = new ClaudeSubagentTasks(
    (event) => this.emitDetached(event),
    (update) => this.emitDetached({ type: "engine_background_agents", ...update }),
  );
  private readonly nativeBackgroundTasks = new ClaudeNativeBackgroundTasks();
  /**
   * Receives the subagent_* events of the CLI's own agents that arrive with
   * no owner turn to carry them (a `run_in_background` agent working after
   * its parent turn's `result`). The host binds it to the session's detached
   * subagent channel; unbound, those events are dropped.
   */
  onDetachedEvent?: (event: AgentEvent) => void;
  onNativeTurn?: (turn: NativeTurn) => void;
  /**
   * Notifications whose autonomous turn has not started yet. `runId` is the
   * notification's `run_id`, which the autonomous turn's result echoes as
   * `origin.runId` (CLI 2.1.330), so a result settles its own entry.
   */
  private readonly pendingNotifications: { taskId: string; runId?: string }[] = [];
  private unmatchedNotification = false;
  private nativeArmed = false;
  /** The pending entry whose turn the last idle init started; settled by that turn's result. */
  private armedNotification: { taskId: string; runId?: string } | null = null;
  /**
   * A turn ended without its input's own result being identified, so that
   * process may still answer it. The next send first retires the transport and
   * resumes the native session on a new process: nothing the old process says
   * can then acknowledge or complete a later input.
   */
  private retireBeforeSend = false;
  private nativeTurn: { stream: NativeTurn; translator: ClaudeTurnTranslator; events: AgentEvent[]; cancelled?: boolean; cancelTimer?: ReturnType<typeof setTimeout> } | null = null;
  private nativeAmbiguous = false;

  private noteNotification(frame: ClaudeStreamMessage): void {
    const f = frame as Record<string, unknown>;
    if (typeof f.task_id === "string" && f.task_id) {
      this.pendingNotifications.push({ taskId: f.task_id, ...(typeof f.run_id === "string" && f.run_id ? { runId: f.run_id } : {}) });
    }
  }

  /** Oldest entry, for a consumption that names no run. */
  private consumeNotification(): string | undefined {
    const removed = this.pendingNotifications.shift();
    if (removed === this.armedNotification) this.armedNotification = null;
    return removed?.runId;
  }

  private removeNotification(entry: { taskId: string; runId?: string }): void {
    const index = this.pendingNotifications.indexOf(entry);
    if (index >= 0) this.pendingNotifications.splice(index, 1);
    if (entry === this.armedNotification) this.armedNotification = null;
  }

  /**
   * A result or replay naming its notification run settles exactly that entry.
   * Only when no entry carries that run (an older CLI without `run_id`) does it
   * fall back to the armed, else the oldest, entry without a run id.
   */
  private consumeNotificationRun(runId: unknown): boolean {
    if (typeof runId !== "string" || !runId) return false;
    const named = this.pendingNotifications.find(entry => entry.runId === runId);
    if (named) {
      this.removeNotification(named);
      return true;
    }
    const fallback = this.armedNotification?.runId === undefined && this.armedNotification ? this.armedNotification : this.pendingNotifications.find(entry => entry.runId === undefined);
    if (!fallback) return false;
    this.removeNotification(fallback);
    return true;
  }

  /** A turn the idle classifier saw end settles its own notification. */
  private settleNotificationResult(frame: ClaudeStreamMessage): void {
    // An untagged result never ends an autonomous turn, so it consumes nothing.
    const runId = taskNotificationRunId(frame);
    if (runId !== undefined) this.consumeNotificationRun(runId);
    this.armedNotification = null;
  }

  /** Consumes a replayed notification and returns the run id it settled, when known. */
  private observeNotificationReplay(frame: ClaudeStreamMessage): string | undefined {
    if (frame.type !== "user" || frame.isReplay !== true) return;
    const origin = (frame as Record<string, unknown>).origin;
    const fields = origin && typeof origin === "object" ? origin as Record<string, unknown> : undefined;
    if (fields?.kind !== "task-notification") return;
    if (typeof fields.runId === "string" && fields.runId) {
      return this.consumeNotificationRun(fields.runId) ? fields.runId : undefined;
    }
    // A replay and queue entry that both omit the run id cannot be matched to a later tag.
    return this.consumeNotification();
  }

  /** Nothing in flight can start a turn any more: the CLI that would run it is gone. */
  private resetNotificationState(): void {
    this.pendingNotifications.length = 0;
    this.unmatchedNotification = false;
    this.nativeArmed = false;
    this.armedNotification = null;
  }

  restorePendingAgentCards(cards: readonly RecoveredClaudeAgentCard[]): void {
    this.subagentTasks.restorePendingAgentCards(cards);
  }

  /** Records a task notification seen by the engine. */
  private trackNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return true;
    if (this.nativeBackgroundTasks.isDuplicateNotification(frame) ||
        this.nativeBackgroundTasks.isAmbiguousNotification(frame) ||
        this.subagentTasks.isRecoveredDuplicate(frame)) return false;
    // No autonomous turn follows a foreground task (a long Bash command, a
    // foreground Agent: it completes inside the owner's own tool call), a task
    // a subagent owns, or work that was stopped or killed (w0-23, w0-24, w0-25,
    // w0-28). Asked first: a stopped agent is a known task too.
    if (this.nativeBackgroundTasks.takeTurnlessCompletion(frame)) return true;
    if (this.nativeBackgroundTasks.knowsNotification(frame) || this.subagentTasks.knowsNotification(frame)) this.noteNotification(frame);
    else {
      this.unmatchedNotification = true;
      console.error("[claude] unrecognised task notification");
    }
    return true;
  }

  private absorbDetachedTaskFrame(frame: ClaudeStreamMessage): void {
    if (!this.trackNotification(frame)) return;
    if (!this.nativeBackgroundTasks.isSupersededNotification(frame)) {
      for (const event of this.subagentTasks.onFrame(frame, { detached: true })) this.emitDetached(event);
    }
    const task = this.nativeBackgroundTasks.onFrame(frame);
    if (task) this.emitDetached(task);
    for (const settled of this.nativeBackgroundTasks.settleOmitted(frame)) this.emitDetached(settled);
  }

  private emitDetached(event: AgentEvent): void {
    try {
      this.onDetachedEvent?.(event);
    } catch {
      // A closing session must never fail the engine's own cleanup.
    }
  }

  private failNativeTurn(): void {
    const native = this.nativeTurn;
    this.resetNotificationState();
    if (!native) return;
    if (native.cancelTimer) clearTimeout(native.cancelTimer);
    native.stream.push({ type: "error", error: new Error("Claude exited during a background turn") });
    for (const event of native.translator.finishTerminal("error")) native.stream.push(event);
    native.stream.close();
    this.nativeTurn = null;
  }

  /** Settle agent cards and mark native task outcomes unknown when observation ends. */
  private settleOrphanedTasks(): void {
    this.resetNotificationState();
    for (const event of this.subagentTasks.abandonAll()) this.emitDetached(event);
    for (const event of this.nativeBackgroundTasks.abandonAll()) this.emitDetached(event);
  }

  constructor(
    private client: ClaudeTransport,
    /** The native session ref we assigned at spawn — CC-D resumes with it. */
    readonly sessionRef: string,
    private approvals?: ClaudeApprovalBridge,
    private readonly settings?: ClaudeEngineSettings,
    overrides?: Partial<ClaudeEngineTimeouts>,
    /** slice S4 — see `ClaudeEngineCreateOptions.takePresentation`'s own doc. */
    private readonly takePresentation?: (toolUseId: string) => ToolResultPresentation | undefined,
    /** cross-review P1 — see `ClaudeEngineCreateOptions.dropPresentations`'s own doc. */
    private readonly dropPresentations?: (toolUseIds: readonly string[]) => void,
    readonly orchestrationFeatureEnabled = false,
    private readonly transportFactory?: TransportFactory,
    private closeTransport: () => Promise<void> = () => this.client.close(),
    private readonly orchestrationRestricted?: () => boolean,
    deferIdleReader = false,
  ) {
    // Interactive approval is advertised only once the real bridge is installed
    // (the codex CODEX_BRIDGED_CAPABILITIES precedent); a bare test engine keeps
    // the fail-closed capability.
    const base = approvals === undefined ? CLAUDE_ENGINE_CAPABILITIES : CLAUDE_BRIDGED_CAPABILITIES;
    // no slash passthrough (child session, flagged spawn) => no Compact row.
    this.capabilities = settings?.slashPassthrough === true ? base : { ...base, supportsManualCompact: false };
    this.bounds = { ...DEFAULT_CLAUDE_ENGINE_TIMEOUTS, ...overrides };
    // the idle reader owns the notification stream from boot, so an
    // unsolicited CLI turn BEFORE the first owner turn is absorbed too. If the
    // constructor throws earlier (invalid water marks), no reader was started
    // and no client was spawned — fine.
    if (!deferIdleReader) this.runIdleReader();
  }

  startIdleObservation(): void {
    this.runIdleReader();
  }

  commandCatalog?: ReturnType<typeof createClaudeCommandCatalog>;
  /** Where the CLI keeps this session's files: the config dir the CLI really uses (not main's env) and the session cwd. */
  transcriptLocation?: { roots: readonly string[]; cwd: string; cache: Map<string, string> };
  /** Read-only transcript of the CLI's own subagent started by the Agent call `toolCallId`. */
  readSubagentTranscript(toolCallId: string): Promise<ClaudeSubagentTranscriptResult> {
    if (this.transcriptLocation === undefined) return Promise.resolve({ ok: false, reason: "unavailable" });
    return readClaudeSubagentTranscript({ sessionRef: this.sessionRef, toolCallId }, this.transcriptLocation);
  }
  async listClaudeCommands() {
    if (!this.settings?.slashPassthrough || this.disposed || this.terminalError || this.replacement || this.orchestrationState !== "off" || this.orchestrationRestricted?.()) return [];
    const generation = this.transportGeneration;
    const rows = await this.commandCatalog?.list() ?? [];
    return generation === this.transportGeneration && !this.disposed && !this.terminalError && !this.replacement && this.orchestrationState === "off" && !this.orchestrationRestricted?.() ? rows : [];
  }

  orchestrationPolicy?: OrchestrationPolicy;
  private orchestrationPosture: ClaudeOrchestrationPosture = "off";
  /**
   * Every assignment goes through here, so an engine-owned quarantine (a
   * recovered OFF init drift, a failed transition after the transport stopped,
   * a boot recovery problem) revokes peer authority at once, even when the
   * assigning code throws right after.
   */
  get orchestrationState(): ClaudeOrchestrationPosture { return this.orchestrationPosture; }
  set orchestrationState(next: ClaudeOrchestrationPosture) {
    const changed = (next === "quarantined") !== (this.orchestrationPosture === "quarantined");
    this.orchestrationPosture = next;
    if (changed) this.notifyPeerAuthority();
  }
  nativeMaterialized = false;
  // OFF argv and comparable MCP digest are checked at boot; native readback
  // is checked on first system/init unless host evidence supplies it earlier.
  offBootVerified = false;
  private offReadback?: (client: ClaudeTransport) => Promise<void>;
  private checkOffInit?: (init: ClaudeSystemInitMessage) => void;
  async verifyOrchestrationOff(): Promise<void> {
    if (!this.offBootVerified || this.disposed || this.terminalError || this.orchestrationState !== "off" || this.replacement)
      throw new Error("Claude OFF posture is not verified");
    const client = this.client;
    await this.offReadback?.(client);
    if (client !== this.client || !this.offBootVerified || this.orchestrationState !== "off") throw new Error("Claude OFF proof invalidated");
  }

  installOrchestration(options: ClaudeEngineCreateOptions, initialForward?: ClaudeForward): void {
    const evidence = options.orchestrationEvidence;
    if (options.orchestrationRecovery) {
      const recovered = recoveryNativeBase(options.orchestrationRecovery, "claude");
      this.checkOffInit = init => {
        if (init.session_id !== this.sessionRef || init.permissionMode !== this.settings!.preset.mode
          || !this.settings!.catalog.readBackMatches(this.settings!.model, init.model, init.permissionMode)
          || recovered?.engine === "claude" && JSON.stringify([...init.tools].sort()) !== JSON.stringify([...recovered.tools].sort())
          || JSON.stringify(parseClaudeInitMcpServerNames(init.mcp_servers).sort()) !== JSON.stringify([...(initialForward?.claudeNames ?? []), ...(options.mcpBridge ? ["anycode"] : [])].sort()))
          throw new Error("Claude recovered OFF posture drift");
      };
      if (evidence) this.offReadback = async client => this.checkOffInit!(await evidence.readPosture(client));
    }
    let base: { model: string; effort?: string; mode: ClaudeWirePermissionMode; digest: string; tools: string[] } | undefined;
    let durable: RuntimeNativeBase | undefined;
    this.orchestrationPolicy = {
      nativeBase: () => durable ? checkedNativeBase(durable, "claude") : undefined,
      availability: () => {
        const gate = claudeOrchestrationAvailability(this.orchestrationFeatureEnabled, evidence?.version ?? "", evidence?.facts);
        if (!gate.supported) return gate;
        return !evidence || !options.mcpBridge || !options.resolveMcpForward || !this.transportFactory || this.disposed || this.terminalError || this.orchestrationState === "quarantined"
          ? { supported: false, reason: "Claude orchestration transport evidence is unavailable." } : { supported: true };
      },
      apply: async (enabled, baseAuthority) => {
        if (!this.orchestrationPolicy?.availability().supported || !evidence || !this.transportReady()
          || this.orchestrationState === "transitioning") throw new OrchestrationNotReadyError("Claude orchestration transition unavailable");
        if ((this.orchestrationState === "on") === enabled) return { enabled, baseAuthority };
        const previous = this.orchestrationState;
        this.orchestrationState = "transitioning";
        let forward: ClaudeForward | undefined;
        let stopped = false;
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bounded = <T>(work: Promise<T>): Promise<T> => Promise.race([work, new Promise<never>((_, reject) => {
          timer = setTimeout(() => { expired = true; reject(new Error("Claude posture preparation timed out")); }, CLAUDE_INIT_HANDSHAKE_TIMEOUT_MS);
        })]).finally(() => clearTimeout(timer));
        try {
          const snapshot = enabled ? prepareClaudeOrchestrationSpawn(true, evidence.version, evidence.facts) : undefined;
          const native = enabled ? await bounded(evidence.readPosture(this.client)) : undefined;
          if (native && (native.session_id !== this.sessionRef || native.claude_code_version !== evidence.version
            || !this.settings!.catalog.readBackMatches(this.snapshot().model, native.model, native.permissionMode)
            || native.permissionMode !== this.settings!.preset.mode)) throw new Error("Claude base posture drift");
          if (native && JSON.stringify(parseClaudeInitMcpServerNames(native.mcp_servers).sort())
            !== JSON.stringify([...(initialForward?.claudeNames ?? []), ...(options.mcpBridge ? ["anycode"] : [])].sort())) throw new Error("Claude base MCP set drift");
          const saved = enabled ? { model: this.snapshot().model, effort: this.snapshot().effort,
            mode: this.settings!.preset.mode, digest: claudeMcpDigest(initialForward), tools: [...native!.tools].sort() } : base;
          if (!saved) throw new Error("Missing Claude base posture");
          const nextBase = enabled ? checkedNativeBase({ version: 1, engine: "claude", model: saved.model, effort: saved.effort,
            preset: this.settings!.preset.id, permissionMode: saved.mode, mcpDigest: saved.digest, tools: saved.tools }, "claude") : undefined;
          if (!enabled) {
            const resolving = options.resolveMcpForward!().catch(() => { throw new Error("Claude MCP resolver failed"); });
            void resolving.then(value => { if (expired || this.disposed) value.cleanupFile(); }, () => {});
            forward = await bounded(resolving);
            if (claudeMcpDigest(forward) !== saved.digest) throw new Error("Claude MCP base changed; restore refused");
          }
          if (!this.transportReady()) throw new Error("Claude transport became busy");
          const verify = async (client: ClaudeTransport, runningForward?: ClaudeForward) => {
            if (!snapshot) {
              forward = runningForward;
              if (claudeMcpDigest(forward) !== saved.digest) throw new Error("Claude MCP base changed; restore refused");
            }
            const init = await evidence.readPosture(client);
            if (init.session_id !== this.sessionRef || !this.settings!.catalog.readBackMatches(saved.model, init.model, init.permissionMode)) throw new Error("Claude identity or model drift");
            if (snapshot) assertClaudeOrchestrationReadback({ ...init, mcp_servers: init.mcp_servers as { name: string }[] }, snapshot, options.peerToolNames);
            else if (init.permissionMode !== saved.mode || JSON.stringify([...init.tools].sort()) !== JSON.stringify(saved.tools) || JSON.stringify((init.mcp_servers ?? []).map(s => (s as { name: string }).name).sort())
              !== JSON.stringify([...(forward?.claudeNames ?? []), ...(options.mcpBridge ? ["anycode"] : [])].sort())) throw new Error("Claude OFF posture drift");
          };
          stopped = true;
          this.offBootVerified = false;
          await this.replaceTransport({ ...(this.nativeMaterialized ? { resume: this.sessionRef } : { sessionId: this.sessionRef }),
            model: saved.model, effort: saved.effort, permissionModeFlag: permissionModeToFlag(saved.mode), orchestrationSpawn: snapshot, forward, verify });
          if (!enabled) this.settings!.preset = findClaudePresetByMode(saved.mode)!;
          base = enabled ? saved : undefined;
          durable = nextBase;
          initialForward = enabled ? initialForward : forward;
          this.orchestrationState = enabled ? "on" : "off";
          this.offBootVerified = !enabled;
          return { enabled, baseAuthority };
        } catch (error) {
          forward?.cleanupFile();
          this.orchestrationState = stopped ? "quarantined" : previous;
          if (!stopped) throw new OrchestrationNotReadyError(error instanceof Error ? error.message : "Claude transition refused");
          throw error;
        } finally { clearTimeout(timer); }
      },
    };
  }

  private transportReady(): boolean {
    return !!this.transportFactory && !this.disposed && !this.terminalError && !this.replacement && !this.turnActive
      && !this.foreignTurn && !this.contextUsageInFlight && !this.client.hasPendingRequests;
  }

  private transportGeneration = 0;
  private replacement: Promise<void> | null = null;
  private replacementAbort: AbortController | null = null;

  /** Caller supplies the same native identity, choosing fresh or persisted resume. */
  async replaceTransport(spawn: TransportSpawn): Promise<void> {
    return this.swapTransport(spawn, false);
  }

  /**
   * `retire`: the old process is discarded, not handed over. Its open
   * requests do not block the swap: inbound permission prompts are denied
   * (as Stop does) and outbound requests are rejected when the old client
   * closes. Everything up to the first await runs synchronously, so the
   * reservation (`replacement`) and the stopped idle reader take effect
   * before any frame of the old process can be read again.
   */
  private async swapTransport(spawn: TransportSpawn, retire: boolean): Promise<void> {
    const ready = retire
      ? !!this.transportFactory && !this.disposed && !this.terminalError && !this.replacement && !this.turnActive
      : this.transportReady();
    if (!ready || this.orchestrationState === "on" || this.orchestrationState === "quarantined") {
      throw new Error("Claude transport is not ready for replacement");
    }
    if ((spawn.sessionId ?? spawn.resume) !== this.sessionRef || (spawn.sessionId !== undefined && spawn.resume !== undefined)) throw new Error("Claude native identity changed");
    this.commandCatalog?.invalidate();
    const generation = ++this.transportGeneration;
    this.stopIdleReader();
    this.frameConsumed();
    this.approvals?.denyAll("Claude transport is restarting", "turn_cancelled");
    this.settleOrphanedTasks();
    if (retire) {
      const open = this.foreignTurn;
      this.foreignTurn = null;
      open?.done.resolve();
    }
    const factory = this.transportFactory!;
    const abort = this.replacementAbort = new AbortController();
    const current = () => !this.disposed && !abort.signal.aborted && generation === this.transportGeneration;
    const previousClose = this.closeTransport;
    // Two budgets: the old process gets the client's own escalating teardown
    // (EOF, SIGTERM, SIGKILL, group sweep) plus slack; only then does the
    // handshake clock start for the new one. A busy process that is slow to
    // exit must not eat the new process's handshake time.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const replacing = (async () => {
      try {
        let teardownTimer: ReturnType<typeof setTimeout> | undefined;
        // Only a completed close permits spawning: a process that outlives its
        // teardown budget would otherwise share the native session with the
        // replacement. Timing out fails the swap like a throwing close.
        const teardownBound = new Promise<never>((_, reject) => { teardownTimer = setTimeout(() => reject(new ClaudeTransportAbortError("claude_transport_timeout")), CLAUDE_TEARDOWN_TOTAL_BUDGET_MS + CLAUDE_TEARDOWN_SLACK_MS); });
        try { await Promise.race([previousClose(), teardownBound]); }
        finally { clearTimeout(teardownTimer); }
        if (!current()) throw transportAbortError(abort.signal);
        timeout = setTimeout(() => abort.abort(new ClaudeTransportAbortError("claude_transport_timeout")), CLAUDE_INIT_HANDSHAKE_TIMEOUT_MS);
        const next = await factory(spawn, current, abort.signal);
        if (!current()) { await next.close(); throw transportAbortError(abort.signal); }
        this.idleFailure = null;
        this.client = next.client;
        this.expectsCompactResultMarker = false;
        this.approvals = next.approvals;
        this.closeTransport = next.close;
      } catch (error) {
        this.terminalError = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    })();
    this.replacement = replacing;
    const aborted = watchAbort(abort.signal);
    try { await Promise.race([replacing, aborted.promise.then(() => { throw transportAbortError(abort.signal); })]); }
    catch (error) { this.terminalError = error instanceof Error ? error : new Error(String(error)); throw error; }
    finally {
      aborted.dispose();
      if (timeout !== undefined) clearTimeout(timeout);
      this.replacement = null;
      this.replacementAbort = null;
      if (current() && !this.terminalError) this.runIdleReader();
    }
  }

  get activePresetId(): string {
    return this.settings?.preset.id ?? DEFAULT_CLAUDE_PRESET;
  }

  /** Display-only. A Claude session never consults core's permission engine — posture lives in presets.ts. */
  mode(): PermissionMode {
    return "build";
  }

  /**
   * Claude's effort vocabulary is per-model and free-form
   * (`supportedEffortLevels`), not core's fixed ReasoningEffort union, so no
   * core effort value is reported. The engine's own effort lives in `settings`.
   */
  reasoningEffort(): ReasoningEffort | undefined {
    return undefined;
  }

  setReasoningEffort(_effort: ReasoningEffort | undefined): void {
    // Core's effort vocabulary is not Claude's; `selectEffort` is the real path.
  }

  /** CC-C has no resume source; the shadow transcript that populates this is CC-D. */
  historyItems(): readonly HistoryItem[] {
    return [];
  }

  private planAliasProbes: readonly ClaudePlanAliasProbe[] = [];
  private readonly modelCatalogListeners = new Set<(models: EngineModelChoice[]) => void>();

  watchPlanAliasProbes(probes: readonly ClaudePlanAliasProbe[]): void {
    this.planAliasProbes = probes;
    for (const probe of probes) {
      void probe.answer.then(confirmed => {
        const settings = this.settings;
        if (confirmed === undefined || settings === undefined || this.disposed) return;
        const updated = settings.catalog.withConfirmedPlanAlias(confirmed);
        if (updated === settings.catalog) return;
        settings.catalog = updated;
        const models = updated.choices();
        for (const listener of this.modelCatalogListeners) listener(models);
      }).catch(() => {});
    }
  }

  onModelCatalogChanged(listener: (models: EngineModelChoice[]) => void): () => void {
    this.modelCatalogListeners.add(listener);
    return () => { this.modelCatalogListeners.delete(listener); };
  }

  models(): EngineModelChoice[] {
    return this.settings?.catalog.choices() ?? [];
  }

  presets(): EnginePermissionPreset[] {
    return this.settings === undefined ? [] : claudePresetChoices();
  }

  snapshot(): { model: string; activePresetId: string; effort?: string } {
    return {
      model: this.settings?.model ?? "",
      activePresetId: this.activePresetId,
      ...(this.settings?.effort !== undefined ? { effort: this.settings.effort } : {}),
    };
  }

  /** Cumulative estimated cost of this session, in USD (never logged or persisted — custody §0.2-2). */
  sessionCostUsd(): number {
    return this.totalCostUsd;
  }

  quotaSnapshot(): ClaudeQuotaSnapshot | null {
    return this.quota;
  }

  /**
   * Pulls a fresh `get_usage` snapshot ($0, ~770ms). Deliberately NOT in the
   * turn hot path: called at boot and on demand. A `warning`/`critical`
   * severity queues an `engine_notice` for the next turn's stream.
   */
  async refreshQuota(): Promise<ClaudeQuotaSnapshot | null> {
    if (this.replacement || this.disposed) return null;
    const generation = this.transportGeneration;
    try {
      const snapshot = decodeClaudeUsage(await this.client.controlRequest<unknown>("get_usage", {}));
      if (snapshot === null || (snapshot.windows.length === 0 && snapshot.limits.length === 0) || generation !== this.transportGeneration || this.disposed) return null;
      this.quota = snapshot;
      const notice = quotaNotice(snapshot);
      if (notice !== null && this.settings !== undefined) {
        this.settings.notices.push({ type: "engine_notice", level: notice.level, message: notice.message });
      }
      return snapshot;
    } catch {
      // Quota is additive presentation data: a failed pull never fails a boot
      // or a turn, it just leaves the snapshot as it was.
      return null;
    }
  }

  /** Coalesce turns while a physical request is in flight; never hold up a turn. */
  private scheduleQuotaRefresh(): void {
    if (this.disposed) return;
    if (this.quotaRefreshRunning) { this.quotaRefreshQueued = true; return; }
    this.quotaRefreshRunning = true;
    void this.refreshQuota().then((snapshot) => {
      if (!this.disposed && snapshot !== null) {
        const quota = claudeQuotaToWire(snapshot);
        if (quota !== null) this.emitDetached({ type: "engine_quota", quota });
      }
    }).finally(() => {
      this.quotaRefreshRunning = false;
      if (this.quotaRefreshQueued && !this.disposed) {
        this.quotaRefreshQueued = false;
        this.scheduleQuotaRefresh();
      }
    });
  }

  /**
   * Host-side model validation before the wire (models.ts is why it exists):
   * an id the catalog does not contain is refused without any control request.
   * A refusal that DOES reach the CLI is a clean no-op live — the prior model
   * survives — so the local record is only advanced after a successful ack.
   */
  async selectModel(id: string): Promise<{ ok: true; model: string } | { ok: false; reason: string }> {
    const generation = this.transportGeneration;
    const settings = this.settings;
    if (this.replacement || this.orchestrationState !== "off") return { ok: false, reason: "Claude transport settings are locked." };
    if (settings === undefined) return { ok: false, reason: "Claude model selection is unavailable for this session." };
    if (!settings.catalog.available) {
      return { ok: false, reason: "Claude could not read its model list; start a new session to retry." };
    }
    // A request may name the model by its catalog `value` OR by the full id the
    // CLI reports (`models.ts` `resolveId`); only the value goes on the wire.
    const resolved = settings.catalog.resolveId(id);
    if (resolved === undefined) {
      return { ok: false, reason: `Claude model "${id}" is not available for this account.` };
    }
    try {
      await this.client.controlRequest("set_model", { model: resolved });
      if (generation !== this.transportGeneration || this.disposed) return { ok: false, reason: "Claude transport retired." };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "Claude refused the model change." };
    }
    // Each model keeps its own remembered effort (shape, mirrors
    // `CodexEngine.selectModel`): the outgoing model's current effort is
    // stashed before switching, and the incoming model's own remembered (or
    // no longer supported) effort is restored.
    this.rememberCurrentModelEffort();
    settings.model = resolved;
    const effort = this.resolveEffortForModel(resolved);
    if (effort === undefined) {
      delete settings.effort;
    } else {
      delete settings.effort;
      try {
        await this.client.controlRequest("apply_flag_settings", buildFlagSettings(effort));
        if (generation !== this.transportGeneration || this.disposed) return { ok: false, reason: "Claude transport retired." };
        settings.effort = effort;
      } catch {
        // Best-effort re-assertion of the remembered effort on the now-live
        // model. The memory itself is unaffected by this failing — it stays
        // available to restore on a later switch back — but the user is told
        // the live process may not actually be running it.
        settings.notices.push(warning(`Claude could not re-apply the remembered effort "${effort}" for model "${resolved}".`));
      }
    }
    return { ok: true, model: resolved };
  }

  /**
   * Maps a caller-requested model id onto the catalog value this session can
   * actually run, or null when the account offers nothing with that id — the
   * lookup behind the Sessions API's `set_session_model` (an unknown request is
   * REFUSED there, never replaced by the default).
   *
   * Accepts both ids the live catalog carries (`value` and `resolvedModel`); a
   * catalog that could not be read validates NOTHING, so every id is null.
   */
  resolveModelId(requested: string): string | null {
    const settings = this.settings;
    if (settings === undefined || !settings.catalog.available) return null;
    return settings.catalog.resolveId(requested) ?? null;
  }

  /** Remembers the current model's effective effort before switching away. */
  private rememberCurrentModelEffort(): void {
    const settings = this.settings;
    if (settings === undefined) return;
    if (settings.effort !== undefined) settings.effortsByModel.set(settings.model, settings.effort);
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

  /** Mid-session posture change: `set_permission_mode` (its success ack echoes `{"mode":…}`). */
  async selectPreset(id: string): Promise<{ ok: true; presetId: string } | { ok: false; reason: string }> {
    if (this.orchestrationState !== "off" || this.orchestrationRestricted?.()) return { ok: false, reason: "Permission presets cannot change while orchestration is active or uncertain." };
    const generation = this.transportGeneration;
    const settings = this.settings;
    if (this.replacement || this.orchestrationState !== "off") return { ok: false, reason: "Claude transport settings are locked." };
    if (settings === undefined) return { ok: false, reason: "Claude permission presets are unavailable for this session." };
    const preset = findClaudePreset(id);
    if (preset === undefined) return { ok: false, reason: `Unknown Claude permission preset "${id}".` };
    try {
      await this.client.controlRequest("set_permission_mode", { mode: preset.mode });
      if (generation !== this.transportGeneration || this.disposed) return { ok: false, reason: "Claude transport retired." };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "Claude refused the permission-mode change." };
    }
    settings.preset = preset;
    return { ok: true, presetId: preset.id };
  }

  /** Mid-session effort change via `apply_flag_settings{settings:{effortLevel}}` (live-accepted, $0 — probe #14). */
  async selectEffort(effort: string): Promise<{ ok: true; effort: string } | { ok: false; reason: string }> {
    const generation = this.transportGeneration;
    const settings = this.settings;
    if (this.replacement || this.orchestrationState !== "off") return { ok: false, reason: "Claude transport settings are locked." };
    if (settings === undefined) return { ok: false, reason: "Claude reasoning effort is unavailable for this session." };
    if (!settings.catalog.supportsEffort(settings.model, effort)) {
      return { ok: false, reason: `Claude effort "${effort}" is not available for model "${settings.model}".` };
    }
    try {
      await this.client.controlRequest("apply_flag_settings", buildFlagSettings(effort));
      if (generation !== this.transportGeneration || this.disposed) return { ok: false, reason: "Claude transport retired." };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "Claude refused the effort change." };
    }
    settings.effort = effort;
    settings.effortsByModel.set(settings.model, effort);
    return { ok: true, effort };
  }

  async restartStopped(): Promise<boolean> {
    if (!(this.terminalError instanceof ClaudeStoppedError) || this.terminalError.phase !== "while idle"
      || this.disposed || this.turnActive || this.replacement || this.orchestrationState !== "off") return false;
    this.foreignTurn = null;
    this.idleFailure = this.terminalError;
    this.terminalError = null;
    this.stoppedErrorReported = false;
    await this.resumeIdleTransport();
    return this.terminalError === null;
  }

  /**
   * Replaces the process after an unconfirmed turn through the idle-resume
   * path (same native session, `--resume`). Whatever the old process was
   * still running for that input dies with it.
   */
  private async retireUnconfirmedTransport(): Promise<void> {
    // No await before the swap reserves the transport: a frame the old
    // process emits from here on is never read, and open requests (a quota
    // read, a pending permission prompt) are cancelled with it instead of
    // being waited out.
    const open = this.foreignTurn;
    this.foreignTurn = null;
    open?.done.resolve();
    this.failNativeTurn();
    this.idleFailure = new Error("Claude turn ended unconfirmed; resuming on a new process");
    await this.resumeIdleTransport(true);
  }

  private async resumeIdleTransport(retire = false): Promise<void> {
    // Only an idle stream death qualifies. Never replay an in-flight prompt,
    // foreign turn, orchestration transition, or protocol failure mid-turn.
    if (!this.idleFailure || this.terminalError || this.disposed) return;
    const failure = this.idleFailure;
    this.idleFailure = null;
    if (!this.transportFactory || this.foreignTurn || this.orchestrationState !== "off") {
      this.terminalError = new ClaudeStoppedError("while idle", failure);
      return;
    }
    try {
      await this.swapTransport({
        ...(this.nativeMaterialized ? { resume: this.sessionRef } : { sessionId: this.sessionRef }),
        ...(this.settings?.effort ? { effort: this.settings.effort } : {}),
      }, retire);
    } catch (error) {
      // Replacement may fail for a different reason from the original exit.
      // Do not log raw CLI/provider text: it can contain credentials or paths.
      const classified = classifyEngineFailure(error);
      console.error(`[claude] automatic resume failed: ${classified.code}${classified.statusCode !== undefined ? ` HTTP ${classified.statusCode}` : ""}`);
      this.terminalError = new ClaudeStoppedError("while idle", failure, true);
    }
  }

  async *runTurn(input: string, options: RunTurnOptions): AsyncIterable<AgentEvent> {
    let inputDispatched = false;
    let notSentReported = false;
    const reportNotSent = (): void => {
      if (!inputDispatched && !notSentReported) {
        notSentReported = true;
        options.onInputNotSent?.();
      }
    };
    let resumeAttempted = this.idleFailure !== null || !!this.client.terminalFailure;
    const turn = ++this.turnNumber;
    if ((this.client.terminalFailure || this.readyFrame?.done) && !this.turnActive && !this.terminalError && !this.replacement) {
      this.idleFailure ??= this.client.terminalFailure ?? new Error("Claude exited while idle");
    }
    if (this.retireBeforeSend && !options.signal.aborted && !this.replacement && !this.terminalError && !this.disposed) {
      this.retireBeforeSend = false;
      resumeAttempted = true;
      await this.retireUnconfirmedTransport();
    }
    if (this.idleFailure && !options.signal.aborted && !this.replacement) {
      resumeAttempted = true;
      await this.resumeIdleTransport();
    }
    if ((this.replacement !== null || this.orchestrationState === "transitioning") && this.terminalError === null && !this.disposed) {
      // No transport owns this input yet. Keep it recoverable without marking
      // the live engine dead or interfering with its replacement.
      reportNotSent();
      yield { type: "turn_start", turn };
      yield warning("Claude transport is restarting. The message was not sent; retry after the restart completes.");
      yield { type: "turn_end", turn, finishReason: "other" };
      yield { type: "loop_end", reason: "cancelled", turns: turn };
      return;
    }
    if (this.orchestrationState === "quarantined") {
      reportNotSent();
      yield { type: "turn_start", turn };
      yield warning("Claude recovery is quarantined. Repair the configuration and reopen the session before sending messages.");
      yield { type: "turn_end", turn, finishReason: "other" };
      yield { type: "loop_end", reason: "cancelled", turns: turn };
      return;
    }
    if (this.terminalError !== null || this.disposed) {
      reportNotSent();
      const error = this.terminalError ?? new Error("Claude engine is closed");
      const suppress = error instanceof ClaudeStoppedError && this.stoppedErrorReported;
      this.stoppedErrorReported = true;
      yield* this.terminalEvents(turn, error, !suppress);
      return;
    }
    const abort = watchAbort(options.signal);
    const translator = new ClaudeTurnTranslator({
      turn,
      onInit: (init) => this.onSystemInit(init),
      onResult: (result) => this.onResult(result, true),
      ...(this.takePresentation !== undefined ? { takePresentation: this.takePresentation } : {}),
      subagents: this.subagentTasks,
      nativeBackgroundTasks: this.nativeBackgroundTasks,
    });
    this.interruptSent = false;
    // Reserve stream ownership before the first yield or await, so a paused
    // turn_start cannot let replacement retire this turn's transport.
    // The epoch bump also makes any in-flight idle callback a no-op.
    this.stopIdleReader();
    this.turnActive = true;
    // turn-scoped reset — see lastTurnTokenUsage's own doc comment.
    this.resetTurnTokenUsage();
    let abortObserved = false;
    let settle: SettleDeadline | null = null;
    let terminal = false;
    // After a notification, an init may belong either to its autonomous turn
    // or to an owner message sent concurrently. The terminal origin resolves
    // that ambiguity; until then neither translator may claim the frames.
    let candidateFrames: ClaudeStreamMessage[] | null = null;
    let previewTranslator: ClaudeTurnTranslator | null = null;
    let previewText = "";
    let previewVisible = false;
    const previewTools = new Map<string, { id: string; name: string; status: "preparing" | "requested" | "completed" | "failed" }>();
    let ownerEchoSeen = false;
    let ownerCommittedEarly = false;
    let absorbingCandidate = false;
    let absorbedOwnerEcho = false;
    /** A report is never replayed, so nothing shows the CLI folding it into an autonomous turn. */
    const awaitsUnreplayedTurn = options.origin === "system";
    /** Armed after an absorbed autonomous turn while an unreplayed input still waits for its answer. */
    let reportReconcile: SettleDeadline | null = null;
    const cancelReconcile = (): void => { reportReconcile?.cancel(); reportReconcile = null; };
    const armReconcile = (): void => { reportReconcile?.cancel(); reportReconcile = deadline(this.bounds.unconfirmedInputQuietMs); };
    const reconcileArmed = (): boolean => reportReconcile !== null;
    const reconcileRacers = (): Promise<{ kind: "report-quiet" }>[] =>
      reportReconcile === null ? [] : [reportReconcile.promise.then(() => ({ kind: "report-quiet" as const }))];
    /** Ends this turn without the input's own result: not an engine failure. */
    const unattributedTurnEnd = (): AgentEvent[] => {
      console.error("[claude] a turn result could not be attributed to the sent input");
      cancelReconcile();
      this.retireBeforeSend = true;
      return [
        warning("Claude answered in a turn AnyCode could not attribute to this message, so its output is not shown here. The message may still have reached Claude."),
        ...translator.finishTerminal("cancelled"),
      ];
    };
    const sentContent = userMessageContent(options.origin === "system" ? neutralizeSystemOriginSlashes(input) : input, options.attachments);
    // the run-turn-local PENDING COMPLETION slot for a mid-turn
    // context refresh. Distinct from the engine-level physical in-flight guard
    // (`contextUsageInFlight`): this one is consumed by the loop below and
    // dropped with the turn, so a read that settles after the turn ended can
    // never deliver a stale event into a LATER turn. Resolves
    // `{kind:"usage", event}` — never rejects; a settled completion stays
    // parked here until the loop's next race consumes it (never cleared from a
    // promise callback).
    let pendingUsage: Promise<{ kind: "usage"; event: AgentEvent | null }> | null = null;
    let usageDeliveryActive = true;

    /** Latched Stop: settle any parked approval, then interrupt exactly once. */
    const beginInterrupt = (): void => {
      settle ??= deadline(this.bounds.postInterruptSettleMs);
      // The CLI withdraws its own pending `can_use_tool` via
      // `control_cancel_request` (hazard (d)); this only closes OUR modal.
      this.approvals?.denyAll("Claude turn was cancelled", "turn_cancelled");
      void this.sendInterruptOnce();
    };
    const settleRacers = (): Promise<{ kind: "settle-timeout" }>[] => (settle === null ? [] : [settle.promise]);
    // Read through a closure: `settle` is only ever assigned inside
    // `beginInterrupt`, which control-flow analysis cannot see, so a direct
    // `settle?.cancel()` in `finally` narrows to `never`.
    const cancelSettle = (): void => settle?.cancel();

    try {
      yield { type: "turn_start", turn };
      // ── the SEND BARRIER. The owner input is sent only from a
      // synchronous segment whose START was re-verified: every await or yield
      // (frame drain, notice delivery, foreign-turn wait) restarts the whole
      // barrier so nothing that arrived while the generator was suspended can
      // slip past classification into the owner turn, and a dispose or Stop
      // that landed in any such gap cancels BEFORE the send — the owner input
      // is never injected after either.
      let sendCancelled = false;
      barrier: for (;;) {
        if (this.disposed) { sendCancelled = true; break barrier; }
        if (!abortObserved && options.signal.aborted) {
          if (!this.foreignTurn) { sendCancelled = true; break barrier; }
          abortObserved = true;
          usageDeliveryActive = false;
          beginInterrupt();
          break barrier; // fall into the owner loop WITHOUT sending
        }
        // (a) Pre-send classification of ALREADY-ARRIVED frames. The cached
        // read's fulfillment lands in `readyFrame` in a microtask; the
        // checkpoint below lets an already-resolved (or buffered-and-
        // immediately-resolved) read land there, while a not-yet-resolved one
        // leaves it null — nothing parks. Every ready frame is classified
        // (absorbIdleFrame — including init, which reconciles state), NEVER
        // handed to the owner translator.
        let drained: "ok" | "stream-end" | "disposed" = "ok";
        for (;;) {
          this.takeFrame();
          await Promise.resolve(); // microtask checkpoint only — never parks
          if (this.disposed) { drained = "disposed"; break; }
          const ready = this.readyFrame;
          if (ready === null) break; // nothing has arrived — stop draining
          this.frameConsumed();
          if (ready.done) { drained = "stream-end"; break; }
          this.absorbIdleFrame(ready.value);
        }
        if (drained === "disposed") { sendCancelled = true; break barrier; }
        if (drained === "stream-end") {
          if (!resumeAttempted && !this.foreignTurn && this.transportFactory) {
            resumeAttempted = true;
            this.idleFailure = this.client.terminalFailure ?? new Error("Claude exited while idle");
            this.turnActive = false;
            await this.resumeIdleTransport();
            this.stopIdleReader();
            this.turnActive = true;
            if (!this.terminalError) continue barrier;
          }
          throw this.terminalError ?? new ClaudeStoppedError("while idle", this.client.terminalFailure ?? undefined);
        }
        // Notices — yielding one suspends this generator for an unbounded
        // time, so the whole barrier re-runs on resume (drain again, dispose
        // and Stop checks again) before any send.
        const notices = this.drainNotices();
        // bridge events queued BEFORE the turn (a bridge call
        // from a prior CLI turn, or a detach whose report events raced the
        // next owner turn) flush here — before the owner input is sent, same
        // re-run discipline notices use.
        // Both batches are yielded before re-running the barrier: a batch
        // drained here and not yielded would be lost.
        const queued = this.drainBridgeEvents();
        if (notices.length > 0 || queued.length > 0) {
          for (const notice of notices) yield notice;
          for (const ev of queued) yield ev;
          continue barrier;
        }
        // (b) Wait out a STILL-RUNNING foreign turn. NO TIMER, NO
        //     AUTO-INTERRUPT: normal unsolicited work may run arbitrarily
        //     long. While waiting, the OWNER is the single reader: every
        //     arriving frame is classified by absorbIdleFrame (a foreign
        //     `result` closes foreignTurn and ends the wait). Adjacent
        //     foreign turns loop back through the barrier before any send.
        if (this.foreignTurn !== null) {
          // The disposal wait is created BEFORE the notice yield: a dispose
          // that lands while the generator is suspended at that yield resolves
          // THIS promise (dispose's resolver is a no-op if nobody parked yet,
          // so creating it lazily after the yield would miss the disposal
          // entirely), and the race below wakes cancelled instead of falling
          // through to the closed stream's error path.
          const disposal = this.ensureDisposalWait();
          yield { type: "engine_notice", level: "info",
            message: "Claude is finishing a turn it started on its own; your message will be sent when it finishes." };
          const foreignDone = this.foreignTurn.done.promise;
          let waitWhy: "abort" | "dispose" | "done" | "stream-end" | null = null;
          while (waitWhy === null) {
            // Disposal and abort are registered BEFORE the frame arm: when
            // the generator resumes after a dispose that already closed the
            // stream, several arms are settled at once and Promise.race
            // settles in registration order — the frame arm (done:true from
            // close()) must not outrank the disposal wake.
            const raced = await Promise.race([
              disposal.then(() => ({ kind: "dispose" as const })),
              abort.promise.then(() => ({ kind: "abort" as const })),
              foreignDone.then(() => ({ kind: "foreign-done" as const })),
              this.takeFrame().then(
                (value) => ({ kind: "notification" as const, value }),
                (error: unknown) => ({ kind: "rejected" as const, error }),
              ),
            ]);
            if (raced.kind === "abort") { waitWhy = "abort"; break; }
            if (raced.kind === "dispose") { waitWhy = "dispose"; break; }
            if (raced.kind === "foreign-done") { waitWhy = "done"; break; }
            if (raced.kind === "rejected") {
              if (this.disposed) { waitWhy = "dispose"; break; } // the closed stream, not a turn failure
              throw this.terminalError ?? (raced.error instanceof Error ? raced.error : new Error(String(raced.error)));
            }
            if (raced.value.done) {
              // A stream end observed under dispose is the disposal itself
              // (dispose closes the transport), not a mid-turn transport death.
              if (this.disposed) { waitWhy = "dispose"; break; }
              waitWhy = "stream-end"; break;
            }
            this.frameConsumed();
            this.absorbIdleFrame(raced.value.value); // a result here resolves foreignTurn
          }
          if (waitWhy === "dispose") {
            reportNotSent();
            for (const event of translator.finishTerminal("cancelled")) yield event;
            return;                                    // finally still runs: turnActive=false, etc.
          }
          if (waitWhy === "stream-end") {
            throw this.terminalError ?? new Error("Claude exited during a turn");
          }
          if (waitWhy === "abort") {
            // Owner Stop during the foreign wait. The turn being interrupted
            // is the CLI's own: interrupt immediately (mid-turn Stop
            // semantics), NEVER send the owner input (the user stopped —
            // nothing to inject). The interrupted foreign turn's terminal
            // result{terminal_reason:"aborted_streaming"} is consumed HERE
            // (the owner translator never sees foreign frames); if it does
            // not settle in time, the EXISTING settle deadline
            // terminalizes cancelled. The foreign-turn state is cleared so a
            // later owner turn cannot wait forever for a result already
            // consumed.
            abortObserved = true;
            usageDeliveryActive = false;
            beginInterrupt();
            const open = this.foreignTurn!;
            const settleDeadline = settle!; // beginInterrupt just installed it
            // Keep READING while the interrupted foreign turn settles — its
            // terminal result is consumed by absorbIdleFrame (which resolves
            // `open.done`); the settle deadline is the backstop.
            let stopped: "done" | "settle-timeout" | "stream-end" | "failed" = "done";
            while (open === this.foreignTurn) {
              const why = await Promise.race([
                this.takeFrame().then(
                  (value) => ({ kind: "frame" as const, value }),
                  (error: unknown) => ({ kind: "failed" as const, error }),
                ),
                open.done.promise.then(() => ({ kind: "done" as const })),
                settleDeadline.promise,
              ]);
              if (why.kind === "done") break;
              if (why.kind === "settle-timeout") { stopped = "settle-timeout"; break; }
              if (why.kind === "failed") { stopped = "failed"; this.terminalError ??= why.error instanceof Error ? why.error : new Error(String(why.error)); break; }
              if (why.value.done) { stopped = "stream-end"; break; }
              this.frameConsumed();
              this.absorbIdleFrame(why.value.value);
            }
            this.foreignTurn = null;
            // Every way out but "done" leaves the CLI closed or gone: its
            // agents can no longer report, so their cards settle here.
            if (stopped !== "done") this.settleOrphanedTasks();
            if (stopped === "settle-timeout") {
              const settledError = new Error(
                `Claude did not settle the interrupted turn within ${this.bounds.postInterruptSettleMs}ms; the session was closed. Start a new session to continue.`,
              );
              this.terminalError = settledError;
              void this.client.close().catch(() => {});
              yield {
                type: "engine_notice",
                level: "info",
                message: "Stopped; the engine was still finishing a running command, so this session was closed. Start a new session to continue.",
              };
              // the transport is closed and no live engine remains —
              // signal actual death to Session (the cancelled loop status
              // below is unchanged; this is additive, never an error terminal).
              yield { type: "error", error: settledError, safe: engineDeathSafe(settledError) };
            }
            reportNotSent();
            for (const event of translator.finishTerminal("cancelled")) yield event;
            return; // finally still runs: turnActive=false, reader restart guard, etc.
          }
          // waitWhy === "done": foreign settled normally — the barrier
          // re-runs (drain any backlog buffered behind its result; adjacent
          // foreign turns re-enter the wait above) before any send.
          continue barrier;
        }
        // FINAL SEGMENT — no await or yield from here to the send: readiness,
        // disposal and Stop are re-inspected synchronously. A frame that
        // landed during the last checkpoint's microtask gap is classified
        // before a re-run instead of leaking into the owner turn; a dispose or
        // Stop that landed there cancels instead of injecting owner input.
        if (this.readyFrame !== null) continue barrier;
        if (this.disposed) { sendCancelled = true; break barrier; }
        if (!abortObserved && options.signal.aborted) {
          if (!this.foreignTurn) { sendCancelled = true; break barrier; }
          abortObserved = true;
          usageDeliveryActive = false;
          beginInterrupt();
          break barrier; // fall into the owner loop WITHOUT sending
        }
        // A turn IS a user message on the shared stdin — one process, one
        // session, many turns (probe #1). There is no per-turn request/response.
        // F2: a system-origin frame is HOST/MODEL-authored text, never human
        // input — its line-start slashes are de-fanged so the root session's
        // slash interpretation (w0-17) cannot execute a model-authored
        // command. Human input goes out byte-identical.
        options.onInputDispatched?.();
        inputDispatched = true;
        this.client.sendUserMessage(sentContent);
        break barrier;
      }
      if (sendCancelled) {
        reportNotSent();
        for (const event of translator.finishTerminal("cancelled")) yield event;
        return; // finally still runs: turnActive=false, reader restart guard, etc.
      }

      while (!terminal) {
        const raced = await Promise.race([
          this.takeFrame().then(
            (value) => ({ kind: "notification" as const, value }),
            (error: unknown) => ({ kind: "rejected" as const, error }),
          ),
          ...(abortObserved ? [] : [abort.promise.then(() => ({ kind: "abort" as const }))]),
          // A settled mid-turn context read wakes the race on its own — that
          // is the whole point: the event must surface during a quiet period,
          // with no further stream frame to carry it.
          ...(usageDeliveryActive && !abortObserved && pendingUsage !== null
            ? [pendingUsage.then((completion) => ({ kind: "usage" as const, completion }))]
            : []),
          // a live bridge subagent_* event wakes the race on
          // its own — same quiet-period discipline as the usage arm. The
          // promise is cached in the `bridgePending` slot until the loop body
          // consumes it (a losing arm re-arms the same promise), so an event
          // that resolved a losing arm is never stranded; a `null` resolution
          // (dispose, or a swept turn) is harmlessly skipped below.
          this.nextBridgeEvent().then((event) => ({ kind: "bridge-event" as const, event })),
          ...settleRacers(),
          ...reconcileRacers(),
        ]);
        if (raced.kind === "report-quiet") {
          // The CLI went quiet after an autonomous turn without starting one
          // for this unreplayed input: it was folded into that turn, or its
          // answer is still to come (the send barrier fences that answer).
          reportReconcile = null;
          (settle as SettleDeadline | null)?.cancel();
          for (const event of unattributedTurnEnd()) {
            if (event.type === "loop_end") terminal = true;
            yield event;
          }
          continue;
        }
        if (raced.kind === "bridge-event") {
          // Consume the cached slot EXACTLY once, before touching raced.value
          // — same discipline as the `usage` arm above. A `null` here is a
          // wake with nothing to deliver (dispose, or an event consumed by an
          // earlier arm of this same race): skip and re-arm.
          this.consumeBridgeSlot();
          if (raced.event !== null) yield raced.event;
          continue;
        }
        if (raced.kind === "usage") {
          // Consume the local slot EXACTLY once, before touching raced.value.
          pendingUsage = null;
          if (raced.completion.event !== null) yield raced.completion.event;
          continue;
        }
        if (raced.kind === "abort") {
          abortObserved = true;
          if (previewVisible) { previewVisible = false; yield { type: "claude_turn_preview", preview: null }; }
          // an observed Stop disables mid-turn usage delivery — a
          // measurement settling after the abort must never surface as a
          // context_usage of the dying turn.
          usageDeliveryActive = false;
          beginInterrupt();
          continue;
        }
        if (raced.kind === "settle-timeout") {
          // a Stop that cannot settle in time is cancellation.
          // Close the unsettled transport so a late result cannot end a
          // subsequent turn; the terminal latch requires a new session.
          if (abortObserved) {
            const settledError = new Error(
              `Claude did not settle the interrupted turn within ${this.bounds.postInterruptSettleMs}ms; the session was closed. Start a new session to continue.`,
            );
            this.terminalError = settledError;
            void this.client.close().catch(() => {});
            this.settleOrphanedTasks();
            yield {
              type: "engine_notice",
              level: "info",
              message: "Stopped; the engine was still finishing a running command, so this session was closed. Start a new session to continue.",
            };
            // additive death signal — see the foreign-turn branch above.
            yield { type: "error", error: settledError, safe: engineDeathSafe(settledError) };
            reportNotSent();
            for (const event of translator.finishTerminal("cancelled")) yield event;
            return;
          }
          throw new Error(`Claude did not settle the interrupted turn within ${this.bounds.postInterruptSettleMs}ms`);
        }
        if (raced.kind === "rejected") {
          // the cached read rejected — same terminal path the old
          // `await next` rejection took (the catch below owns it).
          throw raced.error;
        }
        if (raced.value.done) {
          // Transport closed under a pending Stop (e.g. Stop then tab close):
          // that is the cancellation the user asked for, not an engine error.
          if (abortObserved) {
            this.settleOrphanedTasks();
            reportNotSent();
            for (const event of translator.finishTerminal("cancelled")) yield event;
            return;
          }
          throw this.terminalError ?? new Error("Claude exited during a turn");
        }
        // the slot's frame is consumed by THIS loop iteration; the
        // next iteration's takeFrame() re-parks. Exactly one read in flight.
        this.frameConsumed();
        const frame = raced.value.value;
        // Only a frame that proves a turn is running settles the reconcile
        // window; noise between turns (rate limits, task status) restarts it.
        if (reconcileArmed()) {
          const turnFrame = frame.type === "assistant" || frame.type === "stream_event" || frame.type === "result" || frame.type === "user" || (frame.type === "system" && frame.subtype === "init");
          if (turnFrame) cancelReconcile();
          else armReconcile();
        }
        const ownerEcho = frame.type === "user" && frame.isReplay === true && (frame.session_id === undefined || frame.session_id === this.sessionRef) && matchesUserReplay(frame.message?.content, sentContent);
        if (ownerEcho) ownerEchoSeen = true;
        this.observeNotificationReplay(frame);
        // A candidate whose size outgrew the buffer was handed to the idle
        // classifier; it keeps every frame up to that turn's result.
        if (absorbingCandidate) {
          if (ownerEcho) absorbedOwnerEcho = true;
          this.absorbIdleFrame(frame, true);
          if (frame.type !== "result") continue;
          absorbingCandidate = false;
          this.nativeAmbiguous = false;
          if (taskNotificationRunId(frame) !== undefined && !absorbedOwnerEcho) {
            if (awaitsUnreplayedTurn) armReconcile();
            continue;
          }
          for (const event of unattributedTurnEnd()) {
            if (event.type === "loop_end") terminal = true;
            yield event;
          }
          continue;
        }
        // A task-triggered CLI turn can begin after the owner's input was
        // sent. Its init and result do not settle that owner input.
        if (candidateFrames !== null || (frame.type === "system" && frame.subtype === "init" && (this.pendingNotifications.length > 0 || this.unmatchedNotification)) || this.nativeArmed) {
          if (candidateFrames === null) {
            candidateFrames = [];
            previewTranslator = new ClaudeTurnTranslator({ turn });
            previewText = "";
            previewTools.clear();
          }
          candidateFrames.push(frame);
          // The CLI replays an owner input when the turn consuming it takes it
          // (CLI 2.1.330): after the init of a turn it starts for it, or in the
          // middle of an autonomous turn it folds the input into. Either way an
          // echo inside an open candidate makes the candidate the owner's turn,
          // so it streams now instead of waiting for the terminal origin.
          const ownerIdentified = ownerEcho;
          const overflow = candidateFrames.length > 20_000;
          if (frame.type !== "result" && !ownerIdentified && !overflow) {
            let changed = false;
            if (frame.type === "stream_event" && frame.event.type === "content_block_start") {
              const block = frame.event.content_block;
              if (block && typeof block === "object") {
                const value = block as Record<string, unknown>;
                if (value.type === "tool_use" && typeof value.id === "string" && typeof value.name === "string" && previewTools.size < 100) {
                  previewTools.set(value.id, { id: value.id, name: value.name.slice(0, 200), status: "preparing" }); changed = true;
                }
              }
            }
            for (const event of previewTranslator!.onMessage(frame)) {
              if (event.type === "text_delta" && event.text && previewText.length < 64_000) {
                previewText = (previewText + event.text).slice(0, 64_000); changed = true;
              } else if (event.type === "tool_input_start" && previewTools.size < 100) {
                previewTools.set(event.id, { id: event.id, name: event.toolName.slice(0, 200), status: "preparing" }); changed = true;
              } else if (event.type === "tool_execution_start" && (previewTools.has(event.toolCallId) || previewTools.size < 100)) {
                previewTools.set(event.toolCallId, { id: event.toolCallId, name: event.toolName.slice(0, 200), status: "requested" }); changed = true;
              } else if (event.type === "tool_result") {
                const tool = previewTools.get(event.outcome.toolCallId);
                if (tool) { previewTools.set(tool.id, { ...tool, status: event.outcome.status === "success" ? "completed" : "failed" }); changed = true; }
              }
            }
            if (changed && !abortObserved) {
              previewVisible = true;
              yield { type: "claude_turn_preview", preview: { text: previewText, tools: [...previewTools.values()] } };
            }
            continue;
          }
          if (previewVisible) { previewVisible = false; yield { type: "claude_turn_preview", preview: null }; }
          // The CLI tags every autonomous turn's result and never tags the turn
          // of an input written to stdin (see taskNotificationRunId), and the
          // transport is retired after any turn whose input stayed unconfirmed
          // (retireBeforeSend), so no earlier input's answer is still owed.
          // An untagged result is therefore this input's answer: a human input
          // is also identified by its echo, while a report sent by
          // AnyCode (system origin) carries a <task-notification> block, which
          // the CLI never replays.
          const untaggedIsOwner = ownerEchoSeen || options.origin === "system";
          let decision: "owner" | "background" | "unattributed";
          if (ownerIdentified) decision = "owner";
          // Outgrown buffer: only the owner's own echo may claim it before its result.
          else if (frame.type !== "result") decision = ownerEchoSeen ? "owner" : "background";
          else if (taskNotificationRunId(frame) !== undefined) decision = "background";
          else if ((frame as Record<string, unknown>).origin == null && untaggedIsOwner) decision = "owner";
          else decision = "unattributed";
          const candidates = candidateFrames;
          candidateFrames = null;
          if (decision === "owner") {
            this.nativeArmed = false;
            this.armedNotification = null;
            if (frame.type !== "result") ownerCommittedEarly = true;
            for (const candidate of candidates) {
              if (candidate.type === "assistant" || candidate.type === "stream_event" || (candidate.type === "system" && candidate.subtype === "init")) options.onInputAccepted?.();
              if (!this.trackNotification(candidate)) continue;
              const translated = translator.onMessage(candidate);
              for (const event of translated) {
                if (event.type === "loop_end") terminal = true;
                yield event;
              }
            }
          } else if (decision === "background" && frame.type !== "result") {
            // Too long to keep buffering, with no sign of the owner: the idle
            // classifier takes it from here until its result.
            console.error("[claude] candidate turn exceeded the frame buffer; classifying it as background");
            for (const candidate of candidates) this.absorbIdleFrame(candidate, true);
            absorbingCandidate = true;
          } else if (decision === "background") {
            for (const candidate of candidates) this.absorbIdleFrame(candidate, true);
            // The native turn already reported its own failure; the owner input is unaffected.
            if (this.nativeAmbiguous) console.error("[claude] background turn result was ambiguous");
            this.nativeAmbiguous = false;
            // An unreplayed input may have been folded into the turn that just
            // ended: if the CLI now goes quiet, its answer was that turn's.
            if (awaitsUnreplayedTurn) armReconcile();
          } else {
            // A result with an origin this engine does not know. Not an engine
            // failure: keep the output out of this transcript, leave the input
            // unconfirmed, and keep the engine.
            for (const candidate of candidates) {
              this.absorbIdleFrame(candidate, true);
              this.nativeArmed = false;
              this.armedNotification = null;
            }
            this.nativeAmbiguous = false;
            for (const event of unattributedTurnEnd()) {
              if (event.type === "loop_end") terminal = true;
              yield event;
            }
          }
          candidateFrames = null;
          continue;
        }
        if (frame.type === "result" && (frame as Record<string, unknown>).origin != null) {
          const origin = (frame as Record<string, unknown>).origin as Record<string, unknown>;
          // An owner turn identified by its echo may still end tagged as the
          // notification turn the CLI folded the owner's input into.
          if (!((ownerCommittedEarly || ownerEchoSeen) && origin.kind === "task-notification")) {
            // Frames of this turn already streamed; end it without its result
            // instead of failing the engine, and fence any answer still owed.
            for (const event of unattributedTurnEnd()) {
              if (event.type === "loop_end") terminal = true;
              yield event;
            }
            continue;
          }
          this.consumeNotificationRun(origin.runId);
        }
        // at user/tool-result and assistant boundaries, kick off a
        // throttled, non-overlapping mid-turn context refresh. Never awaited
        // here — the completion rides the race above.
        if (!abortObserved && (raced.value.value.type === "user" || raced.value.value.type === "assistant")) {
          if (pendingUsage === null && this.contextUsageInFlight === null) {
            const now = Date.now();
            if (this.lastMidTurnUsageReadAt === null || now - this.lastMidTurnUsageReadAt >= this.bounds.midTurnContextUsageIntervalMs) {
              this.lastMidTurnUsageReadAt = now;
              pendingUsage = this.readMidTurnContextUsage();
            }
          }
        }
        const ownerSession = frame.session_id === undefined || frame.session_id === this.sessionRef;
        if (inputDispatched && ownerSession && frame.parent_tool_use_id == null &&
          (frame.type === "stream_event" || frame.type === "assistant" || (frame.type === "system" && frame.subtype === "init"))) options.onInputAccepted?.();
        reportNotSent();
        if (!this.trackNotification(frame)) continue;
        const translated = translator.onMessage(raced.value.value);
        for (const event of translated) {
          if (event.type === "loop_end") terminal = true;
          yield event;
        }
        // MCP failure notices from THIS turn's own init are
        // yielded inside the same turn (a notice only travels inside a turn;
        // queueing them into settings.notices would defer them to the next
        // turn's pre-send drain).
        if (this.mcpStatusNotices.length > 0) {
          for (const notice of this.mcpStatusNotices.splice(0)) yield notice;
        }
      }

      // The ctx meter, AFTER the terminal result and only for a turn that
      // actually ran (cut §1.4 table: "result -> turn_end + loop_end; followed by
      // context meter"). Session drains the full iterable, so an event yielded
      // after loop_end still reaches the UI. the final read is
      // UNCONDITIONAL — never throttled by, and never merged with, a mid-turn
      // refresh. Any physical request still in flight is awaited first (it
      // never rejects) so the two can never overlap; the turn-local pending
      // event is discarded here so it cannot fire after this point.
      pendingUsage = null;
      usageDeliveryActive = false;
      await this.awaitContextUsageInFlight();
      const usage = await this.readContextUsage();
      if (usage !== null) yield usage;
      // session-cumulative token accounting, next to the context
      // meter read above. `lastTurnTokenUsage` is null when this turn's
      // `result.usage` was absent/malformed — no event this turn (fail-soft,
      // never invents a number). CUMULATIVE by contract (events.ts's own
      // `engine_session_tokens` doc): the telemetry tap (records.ts,
      // `buildEngineTelemetryTap`) is the ONLY code allowed to diff this
      // against a previous snapshot.
      const turnTokens = this.consumeLastTurnTokenUsage();
      if (turnTokens !== null) {
        this.cumulativeInputTokens += turnTokens.input;
        this.cumulativeOutputTokens += turnTokens.output;
        this.cumulativeCachedInputTokens += turnTokens.cached ?? 0;
        yield {
          type: "engine_session_tokens",
          input: this.cumulativeInputTokens,
          output: this.cumulativeOutputTokens,
          total: this.cumulativeInputTokens + this.cumulativeOutputTokens,
          ...(turnTokens.cached !== undefined ? { cachedInput: this.cumulativeCachedInputTokens } : {}),
        };
      }
    } catch (error) {
      if (previewVisible) { previewVisible = false; yield { type: "claude_turn_preview", preview: null }; }
      const terminalError = this.terminalError ?? (error instanceof Error ? error : new Error(String(error)));
      this.terminalError = !inputDispatched && this.foreignTurn
        ? new ClaudeStoppedError("while idle", terminalError)
        : inputDispatched && this.client.terminalFailure
          ? new ClaudeStoppedError("during a turn", this.client.terminalFailure) : terminalError;
      this.approvals?.denyAll("Claude transport failed", "turn_cancelled");
      // A turn that lost its transport releases the child.
      void this.client.close().catch(() => {});
      this.settleOrphanedTasks();
      yield { type: "error", error: this.terminalError, safe: engineDeathSafe(this.terminalError) };
      reportNotSent();
      this.stoppedErrorReported = this.terminalError instanceof ClaudeStoppedError;
      yield* this.terminalEvents(turn, this.terminalError, false);
    } finally {
      if (inputDispatched && !this.disposed && this.terminalError === null) this.scheduleQuotaRefresh();
      this.turnActive = false;
      // An agent still running now (run_in_background) belongs to no later
      // turn: whatever it reports from here on rides the detached channel.
      this.subagentTasks.detachLive();
      for (const task of this.nativeBackgroundTasks.retireOwnerForeground(taskId => this.subagentTasks.hasLiveBackgroundLineage(taskId))) {
        this.emitDetached(task);
      }
      if (!inputDispatched) reportNotSent();
      cancelSettle();
      abort.dispose();
      // cross-review P1: a turn that terminalized without the
      // paired top-level tool_result (cancelled/dying) must not leave the
      // bridge's stamped presentation behind in the host's map for the
      // process's lifetime — drop what the translator's single terminal path
      // recorded as abandoned. MCP tool_use ids are per-call, so a later turn
      // can never legitimately consume them.
      if (this.dropPresentations !== undefined && translator.abandonedToolUseIds().length > 0) {
        try {
          this.dropPresentations(translator.abandonedToolUseIds());
        } catch {
          // A host-side sweep failure must never fail the turn's cleanup.
        }
      }
      // settle the bridge-event seam with the turn — wake a
      // still-parked waiter with the spurious `null` and re-queue any
      // resolved-but-unconsumed event, so the next turn's send barrier (not a
      // dead arm of THIS turn) delivers anything that lands after this point.
      this.sweepBridgeSlot();
      // drop the turn-local mid-turn refresh state. The local
      // completion slot dies with the turn; a still-running PHYSICAL guard
      // (`contextUsageInFlight`) is deliberately NOT cleared — it settles
      // silently on its own and emits nothing into later turns.
      pendingUsage = null;
      usageDeliveryActive = false;
      // restart the idle reader for the between-turns window. Safe
      // even if the turn threw: takeFrame() re-parks on the (possibly closed)
      // stream and the done path parks the reader.
      if (!this.disposed && this.terminalError === null) this.runIdleReader();
    }
  }

  /**
   * manual compaction over the allowlisted slash passthrough. The
   * engine spawn omits `--disable-slash-commands` (see `connectClaudeEngine`),
   * and the CLI interprets a leading `/command` in a stream-json user frame
   * (w0-17 evidence, committed fixture) — so the whole native compaction
   * cycle is driven by ONE host-built frame: `CLAUDE_SLASH_ALLOWLIST[0]`,
   * never a free-form string. The ambient catalog that the missing flag also
   * exposes is NEVER surfaced or proxied: AnyCode shows its own SLASH_COMMANDS
   * registry, and this method is the only slash frame host code ever builds.
   *
   * Mirrors `runTurn`'s proven skeleton: single-owner stream takeover
   * one abort race per await, a settle-deadline backstop after an
   * interrupt, idle-reader restore in `finally`. Like `AgentLoop.compactNow`
   * it never throws — every failure surfaces as `compaction_end { ok:false }`.
   */
  async *compactNow(options: { signal: AbortSignal }): AsyncIterable<AgentEvent> {
    if (this.terminalError !== null || this.disposed || this.replacement !== null || this.orchestrationState !== "off") {
      yield { type: "compaction_end", ok: false, preTokens: 0, durationMs: 0, error: "engine closed" };
      return;
    }
    if (this.settings?.slashPassthrough !== true) {
      // The CLI was spawned with --disable-slash-commands: /compact would
      // reach the model as ordinary text, not run a compaction.
      yield { type: "compaction_end", ok: false, preTokens: 0, durationMs: 0, error: "manual compaction unavailable in this session" };
      return;
    }
    this.stopIdleReader();
    this.turnActive = true;
    yield { type: "compaction_start", trigger: "manual" };
    const startedAt = Date.now();
    const abort = watchAbort(options.signal);
    this.interruptSent = false;
    let ok = false;
    let error: string | undefined;
    let preTokens = 0;
    let terminal = false;
    let abortObserved = false;
    let cancelledBeforeSend = false;
    let notificationFrames: ClaudeStreamMessage[] | null = this.nativeArmed ? [] : null;
    // The manual boundary is the fallback for older or unknown CLI versions.
    let compactionBegan = false;
    const replayedRuns = new Set<string>();
    const observeCompactionReplay = (frame: ClaudeStreamMessage): void => {
      const runId = this.observeNotificationReplay(frame);
      if (runId !== undefined) replayedRuns.add(runId);
    };
    const discardNotificationFrames = (): void => {
      for (const candidate of notificationFrames ?? []) observeCompactionReplay(candidate);
      notificationFrames = null;
    };
    let settle: SettleDeadline | null = null;
    const cancelSettle = (): void => settle?.cancel();

    // The pre-compaction meter reading, taken BEFORE the frame is sent (the
    // swap invalidates any later reading as a "pre" number). Fail-soft: an
    // unusable reading yields preTokens 0, never blocks the compaction.
    try {
      await this.awaitContextUsageInFlight();
      const reading = await this.client.getContextUsage();
      const event = this.mapContextUsageReading(reading, false);
      if (event !== null && event.type === "context_usage") preTokens = event.estimatedTokens;
    } catch {
      // preTokens stays 0 — same fail-soft posture as mapContextUsageReading.
    }

    try {
      // ── cross-review F4: the SEND BARRIER, `runTurn`'s own discipline. The
      // /compact frame is sent only once no CLI-self-started (foreign) turn
      // is still running: without the wait, the compaction's loop treats the
      // FIRST `result` it sees as its terminal verdict — the FOREIGN turn's,
      // whose subtype says nothing about compaction (a wrong ok either way,
      // while two turns' frames interleave on one stream). While waiting,
      // THIS loop is the single reader and every arriving frame is classified
      // by absorbIdleFrame (a foreign `result` closes foreignTurn and ends
      // the wait). NO TIMER, NO AUTO-INTERRUPT — an unsolicited turn may run
      // arbitrarily long; the user's abort below and the settle deadline
      // remain the only bounds.
      while (this.foreignTurn !== null) {
        yield { type: "engine_notice", level: "info",
          message: "Claude is finishing a turn it started on its own; the compaction will run when it finishes." };
        const foreignDone = this.foreignTurn.done.promise;
        const raced = await Promise.race([
          abort.promise.then(() => ({ kind: "abort" as const })),
          foreignDone.then(() => ({ kind: "foreign-done" as const })),
          this.takeFrame().then(
            (value) => ({ kind: "notification" as const, value }),
            (error_: unknown) => ({ kind: "rejected" as const, error: error_ }),
          ),
        ]);
        if (raced.kind === "abort") {
          // The user's Stop outranks the wait — and, exactly like runTurn's
          // barrier, it means NEVER send: the compaction never started, so
          // nothing is interrupted (the foreign turn is the CLI's own and
          // keeps running; the idle reader restarted below absorbs it). A
          // /compact sent after Stop would queue behind the foreign turn and
          // run a compaction the user cancelled, unobserved (
          // review).
          cancelledBeforeSend = true;
          break;
        }
        if (raced.kind === "foreign-done") continue; // re-check: an adjacent foreign turn may have opened
        if (raced.kind === "rejected") throw raced.error;
        this.frameConsumed();
        if (raced.value.done) throw this.terminalError ?? new Error("Claude exited during compaction");
        this.absorbIdleFrame(raced.value.value); // a result here resolves foreignTurn
      }

      // A compaction turn reuses the ordinary frame vocabulary: `--replay-user-messages`
      // echoes the /compact frame (discarded like any user echo), `system` init /
      // `status:"compacting"` pings are ignored, and the terminal `result` decides.
      // (F3: INSIDE the try — the client's write guard can throw when stdin is
      // already gone or the client latched a terminal error in the window
      // between the engine's idle checks and this send; the catch below turns
      // that into an honest compaction_end{ok:false} instead of a throw out
      // of the generator after compaction_start was already yielded.)
      if (cancelledBeforeSend) {
        terminal = true; // ok stays false
        error = "cancelled";
      } else {
        this.client.sendUserMessage(CLAUDE_SLASH_ALLOWLIST[0]);
      }

      while (!terminal) {
        const raced = await Promise.race([
          this.takeFrame().then(
            (value) => ({ kind: "notification" as const, value }),
            (error_: unknown) => ({ kind: "rejected" as const, error: error_ }),
          ),
          ...(abortObserved ? [] : [abort.promise.then(() => ({ kind: "abort" as const }))]),
          ...(settle === null ? [] : [settle.promise]),
        ]);
        if (raced.kind === "abort") {
          abortObserved = true;
          // NOT sendInterruptOnce — that helper is turn-latched via
          // interruptSent/turnActive and was reset above; call the client
          // directly so exactly one interrupt goes out for this cycle.
          try {
            await this.client.interrupt();
          } catch {
            // Best-effort: the settle deadline below is the backstop.
          }
          settle = deadline(this.bounds.postInterruptSettleMs);
          continue;
        }
        if (raced.kind === "settle-timeout") {
          // The interrupted compaction never settled — close with an honest
          // failure. The transport stays open (unlike runTurn's settle path):
          // a wedged compaction is not proof the SESSION is dead.
          terminal = true;
          ok = false;
          error = "interrupt settle timeout";
          break;
        }
        if (raced.kind === "rejected") {
          throw raced.error;
        }
        if (raced.value.done) {
          throw this.terminalError ?? new Error("Claude exited during compaction");
        }
        this.frameConsumed();
        const frame = raced.value.value;
        // An auto-compaction inside a report turn emits the same frames with another trigger, and does not begin this one.
        if (frame.type === "system" && frame.subtype === "compact_boundary" && (frame.compact_metadata as { trigger?: unknown } | undefined)?.trigger === "manual") compactionBegan = true;
        if (isClaudeSubagentFrame(frame)) {
          // An agent the CLI keeps running (run_in_background) reports during
          // the summarization turn too; no turn carries its card here.
          this.absorbDetachedTaskFrame(frame);
          continue;
        }
        const taggedRun = taskNotificationRunId(frame);
        // w0-29's ordinary result omits local_command. On a CLI that emits
        // the marker, a tagged report result never ends the compaction; an
        // untagged one still does, so a failed /compact without the marker
        // cannot leave the compaction waiting.
        if (frame.type === "result" && frame.local_command !== "compact" &&
          ((this.expectsCompactResultMarker && taggedRun !== undefined) || "local_command" in frame || (taggedRun !== undefined && !compactionBegan))) {
          for (const candidate of notificationFrames ?? []) this.absorbIdleFrame(candidate);
          notificationFrames = null;
          this.absorbIdleFrame(frame);
          continue;
        }
        // An init can belong to either turn. Keep its payload until the
        // tagged result identifies an autonomous answer.
        if (frame.type === "system" && frame.subtype === "init") {
          this.expectsCompactResultMarker ||= hasCompactResultMarker(frame.claude_code_version);
          discardNotificationFrames();
          notificationFrames = this.pendingNotifications.length > 0 ? [frame] : null;
        } else if (frame.type !== "result" && notificationFrames) {
          if (notificationFrames.length < 20_000) notificationFrames.push(frame);
          else discardNotificationFrames();
        }
        // A replayed notification the idle path would count is counted here too, unless a held turn replays it later.
        if (notificationFrames === null) observeCompactionReplay(frame);
        if (frame.type === "system") {
          continue; // init re-emit or status ping — state, not compaction outcome
        }
        if (frame.type === "result") {
          discardNotificationFrames();
          if (taggedRun !== undefined) {
            // A replay for this run already settled it. A second lookup could
            // consume an unrelated older-CLI notification without a run id.
            if (!replayedRuns.has(taggedRun)) this.consumeNotificationRun(taggedRun);
            this.armedNotification = null;
            this.nativeArmed = false;
          }
          terminal = true;
          // cross-review F7: cost IS session state — a manual compaction runs
          // a REAL summarization model call, and its `total_cost_usd`/`usage`
          // feed the session-cumulative counters exactly like any foreign
          // turn's result (absorbIdleFrame's own result branch routes through
          // onResult too). NO engine_session_tokens is emitted for a
          // compaction (deliberate: REPLACE-semantics consumer — see the
          // comment at the compaction_end yield); the counters are simply
          // kept honest so the next owner turn's cumulative report includes
          // the summarization call's tokens.
          this.onResult(frame as unknown as ClaudeResultMessage);
          this.consumeCompactionTokenUsage();
          // Tolerant subtype read: the pinned union names "success" today, but
          // a compaction result may carry a success variant we have not pinned
          // (e.g. "success_clears") — anything success-prefixed is a pass,
          // never an invented subtype on the wire out.
          const subtype = (frame as ClaudeResultMessage).subtype;
          const subtypeText = typeof subtype === "string" ? subtype : "unknown";
          ok = subtypeText === "success" || subtypeText.startsWith("success_");
          if (!ok) error = subtypeText;
          continue;
        }
        // Everything else (the replayed /compact user echo, assistant frames
        // of the summarization turn, stream_events) is discarded silently.
      }
    } catch (error_) {
      // A rejected takeFrame is terminal engine state — copy runTurn's catch.
      const terminalError = this.terminalError ?? (error_ instanceof Error ? error_ : new Error(String(error_)));
      this.terminalError = terminalError;
      this.approvals?.denyAll("Claude transport failed", "turn_cancelled");
      void this.client.close().catch(() => {});
      this.settleOrphanedTasks();
      ok = false;
      error = terminalError.message;
    } finally {
      this.turnActive = false;
      this.interruptSent = false;
      cancelSettle();
      abort.dispose();
    }

    yield { type: "compaction_end", ok, preTokens, durationMs: Date.now() - startedAt, ...(error !== undefined ? { error } : {}) };
    // Post-swap meter refresh, mirroring the turn-end read: the compacted
    // window's own accounting is only readable AFTER the CLI swapped it in.
    if (!this.disposed && this.terminalError === null) {
      const usage = await this.readContextUsage();
      if (usage !== null) yield usage;
    }
    if (!this.disposed && this.terminalError === null) this.runIdleReader();
  }

  dispose(_reason: "session-close" | "host-shutdown"): Promise<void> {
    this.disposed = true;
    this.failNativeTurn();
    this.transportGeneration += 1;
    this.replacementAbort?.abort(new ClaudeTransportAbortError("claude_transport_retired"));
    this.approvals?.denyAll("Claude engine is shutting down", "shutdown");
    this.settleOrphanedTasks();
    this.subagentTasks.dispose();
    // epoch bump + wake stops the idle reader; the disposal wait
    // settles a waiting owner turn, which terminalizes cancelled.
    this.stopIdleReader();
    this.resolveDisposalWait();
    // wake the parked bridge-event race arm (it resolves `null`
    // against the now-emptied queue, so its turn loop just continues into the
    // disposal/terminal path) and drop the queue itself — no parked promise
    // leaks and a detached child's late progress cannot surface into a future
    // turn.
    this.bridgeEvents = [];
    const bridgeWaiters = this.bridgeWaiters;
    this.bridgeWaiters = [];
    for (const w of bridgeWaiters) w.resolve(null);
    void this.sendInterruptOnce();
    const closed = this.closeTransport();
    const probes = this.planAliasProbes.map(probe => probe.close());
    return Promise.allSettled([closed, this.replacement, ...probes]).then(() => {});
  }

  /**
   * the shared mapping/validation half of `readContextUsage`. When
   * `applyModel` is set (the FINAL read only — a mid-turn refresh must never
   * patch `liveModel` from a reading whose turn may already be closed), a
   * string `usage.model` is applied to `liveModel` BEFORE the numeric gate,
   * exactly the final-read ordering. Invalid numbers return
   * `null`; the caller decides whether that is silent (mid-turn) or logged
   * (final, fail-soft).
   */
  private importContext: {model:string;available:number} | undefined;
  importBudgetBytes(): number | undefined {
    return this.importContext?.model === this.snapshot().model ? this.importContext.available : undefined;
  }

  private mapContextUsageReading(usage: Record<string, unknown>, applyModel: boolean): AgentEvent | null {
    const totalTokens = usage.totalTokens;
    const maxTokens = usage.maxTokens;
    if (applyModel && typeof usage.model === "string") this.liveModel = usage.model;
    if (
      typeof totalTokens !== "number" || !Number.isFinite(totalTokens) || totalTokens < 0 ||
      typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0
    ) {
      return null;
    }
    this.importContext = {model:this.snapshot().model,available:Math.max(0,maxTokens - totalTokens - 1024)};
    return { type: "context_usage", estimatedTokens: totalTokens, budgetTokens: maxTokens, source: "provider" };
  }

  /**
   * a mid-turn context refresh. Fully SILENT — a failed or malformed
   * reading emits nothing, logs nothing, and never disrupts the turn. The
   * returned promise never rejects. It also installs/holds the engine-level
   * physical in-flight guard until the underlying request actually settles.
   */
  private readMidTurnContextUsage(): Promise<{ kind: "usage"; event: AgentEvent | null }> {
    const request = this.client.getContextUsage().then(
      (usage) => this.mapContextUsageReading(usage, false),
      () => null,
    );
    this.contextUsageInFlight = request;
    void request.then(() => {
      // Promise identity check: only the request that installed the guard
      // clears it — a late callback from an earlier request cannot lift the
      // guard for a newer one.
      if (this.contextUsageInFlight === request) this.contextUsageInFlight = null;
    });
    return request.then((event) => ({ kind: "usage" as const, event }));
  }

  /** waits out any physically in-flight context read (never rejects). */
  private async awaitContextUsageInFlight(): Promise<void> {
    while (this.contextUsageInFlight !== null) {
      try {
        await this.contextUsageInFlight;
      } catch {
        // The mid-turn path never rejects; this is belt-and-braces so the
        // final unconditional read can never be skipped by a throw.
      }
      // Loop: the await may have observed a request that was already replaced.
    }
  }

  /**
   * The $0 context read (`get_context_usage`) that feeds the meter. Its
   * `totalTokens`/`maxTokens` are the CLI's OWN accounting of the model's
   * window — the one thing a host-side sum of `result.usage` can never get
   * right (the window size is not on the result frame at all).
   */
  async initialContextUsage(): Promise<{ estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" } | undefined> {
    const event = await this.readContextUsage();
    return event?.type === "context_usage" ? { estimatedTokens: event.estimatedTokens, budgetTokens: event.budgetTokens, source: event.source } : undefined;
  }

  private async readContextUsage(): Promise<AgentEvent | null> {
    try {
      const usage = await this.client.getContextUsage();
      const event = this.mapContextUsageReading(usage, true);
      if (event === null) {
        // Shape drift is the other way this read dies silently: the request
        // succeeded, so the catch below never fires, yet the meter stays blank.
        // Only the two numbers are logged — the rest of the payload carries
        // custody-sensitive metadata (memoryFiles[] paths, C2).
        const totalTokens = usage.totalTokens;
        const maxTokens = usage.maxTokens;
        console.error(
          `[claude] get_context_usage returned an unusable reading: totalTokens=${JSON.stringify(totalTokens)} maxTokens=${JSON.stringify(maxTokens)}`,
        );
        return null;
      }
      return event;
    } catch (error) {
      // A failed read leaves the meter at its last value rather than painting a
      // wrong one; it is never a turn failure. Logged rather than swallowed
      // silently: a meter that never appears is otherwise indistinguishable
      // from one the engine never tried to read, and this catch is the only
      // place the difference is observable.
      console.error(`[claude] get_context_usage failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** `system/init` arrives on EVERY turn (probe #1) — repeated inits refresh state silently. */
  private onSystemInit(init: ClaudeSystemInitMessage): void {
    this.sessionId = init.session_id;
    this.liveModel = init.model;
    this.expectsCompactResultMarker ||= hasCompactResultMarker(init.claude_code_version);
    this.livePermissionMode = init.permissionMode;
    this.liveMcpServerNames = parseClaudeInitMcpServerNames(init.mcp_servers);
    // a failed/needs-auth MCP server must be VISIBLE, not just
    // present in the name list (the old parsing dropped `status`, so a failed
    // "anycode" counted as healthy). One notice per server name per session —
    // init repeats every turn, the warning must not.
    this.liveMcpServerStatuses = parseClaudeInitMcpServerStatuses(init.mcp_servers);
    for (const entry of this.liveMcpServerStatuses) {
      if (entry.status !== "failed" && entry.status !== "needs-auth") continue;
      if (this.reportedMcpFailures.has(entry.name)) continue;
      this.reportedMcpFailures.add(entry.name);
      console.warn(`[claude] mcp server "${entry.name}" status ${entry.status}`);
      // Single-entry call: the notice is guaranteed to be this server's own.
      this.mcpStatusNotices.push(...mcpServerFailureNotices([entry]));
    }
    this.nativeMaterialized = true;
    const presetBefore = this.activePresetId;
    const wasProvisional = this.presetProvisional;
    this.reconcileFromInit(init);
    this.presetProvisional = false;
    if (wasProvisional || this.activePresetId !== presetBefore) this.notifyPeerAuthority();
    // GitHub #3: a server can connect on one turn and fail on a later one, so
    // every init is news. Observers get the same payload as the first-init latch
    // below, once per init — BEFORE the latch so a one-shot listener's failure
    // (it is wrapped, but still) can never swallow the live update.
    const report: ClaudeSystemInitReport = {
      sessionId: init.session_id,
      model: init.model,
      permissionMode: init.permissionMode,
      mcpServerNames: this.liveMcpServerNames,
      mcpServerStatuses: this.liveMcpServerStatuses,
    };
    for (const listener of this.everyInitListeners) {
      try {
        listener(report);
      } catch {
        // A status observer is a side-channel; it can never fail a turn.
      }
    }
    if (!this.firstInitSeen) {
      this.firstInitSeen = true;
      for (const listener of this.firstInitListeners) {
        try {
          listener(report);
        } catch {
          // A first-init observer is a side-channel (row materialization,
          // resume settle); it can never fail a turn.
        }
      }
      this.firstInitListeners.clear();
    }
  }

  /**
   * Adopts the CLI's OWN posture into the engine's settings (cut §1.5 hazard
   * (b): the first `system/init` of a resumed session is the truth, not our
   * persisted row). Runs on every init, which is a no-op for a fresh session
   * that already spawned under exactly this posture.
   *
   * The model comparison is deliberately RESOLVED-vs-RESOLVED. `init.model` is
   * a resolved id (`claude-opus-5-5`) while the catalog value we hold is
   * the selectable alias (`opus`), and several aliases DO share one
   * resolved id (for example `default` and `opus` can both resolve to
   * `claude-opus-5-5`) — so adopting on every init would flip a perfectly
   * correct `opus` selection to whichever alias is listed first. The
   * current selection is therefore kept whenever it already resolves to what
   * the CLI reports; only a genuine divergence adopts a new entry, and
   * `selectableForResolved` then picks a concrete alias over `default`.
   */
  private reconcileFromInit(init: ClaudeSystemInitMessage): void {
    if (this.orchestrationState !== "off") return;
    const settings = this.settings;
    if (settings === undefined) return;
    if (this.offBootVerified) {
      try { this.checkOffInit?.(init); }
      catch (error) { this.offBootVerified = false; this.orchestrationState = "quarantined"; throw error; }
    }
    settings.model = settings.catalog.modelAfterReadBack(settings.model, init.model, init.permissionMode);
    const preset = findClaudePresetByMode(init.permissionMode);
    if (preset !== undefined) settings.preset = preset;
  }

  /**
   * Fires ONCE, on the first turn-scoped `system/init` this engine observes —
   * the moment the native session provably materialized (probe #1: init is
   * emitted per TURN, never at handshake, so nothing before this proves a
   * resumable native session exists). The host uses it for native-first row
   * creation and the resume settle-patch (cut §1.5 hazard (a)/(b)). A listener
   * registered after the first init has already been seen is invoked
   * immediately with the latched values.
   */
  onFirstSystemInit(listener: (init: ClaudeSystemInitReport) => void): void {
    if (this.firstInitSeen) {
      if (this.sessionId !== null && this.liveModel !== null && this.livePermissionMode !== null) {
        listener({
          sessionId: this.sessionId,
          model: this.liveModel,
          permissionMode: this.livePermissionMode,
          mcpServerNames: this.liveMcpServerNames ?? [],
          mcpServerStatuses: this.liveMcpServerStatuses ?? [],
        });
      }
      return;
    }
    this.firstInitListeners.add(listener);
  }

  /**
   * Fires on EVERY turn-scoped `system/init`, with that frame's own facts. The
   * CLI re-emits init each turn (probe #1), and its MCP report is per-turn news:
   * a server that connected on the first turn and died on a later one only says
   * so in the later init. A live view (the host's MCP pane) must therefore
   * follow this hook, not `onFirstSystemInit`. Unlike the first-init latch this
   * never replays — a listener registered mid-session sees the next init.
   */
  onEverySystemInit(listener: (init: ClaudeSystemInitReport) => void): void {
    this.everyInitListeners.add(listener);
  }

  /**
   * turn-scoped reset for `lastTurnTokenUsage`, called at the top
   * of `runTurn`. Factored into its own method rather than a direct
   * `this.lastTurnTokenUsage = null` inline in `runTurn` — with the direct
   * form, this TypeScript toolchain's flow analysis anchors the field's
   * narrowed type on that literal reset and never widens it back across the
   * turn's later `await`s/`yield`s (even though `onResult` below reassigns
   * it in between), so the later read sees a bogus `never`. Routing the
   * write and the read (`consumeLastTurnTokenUsage` below) through their own
   * methods keeps `runTurn`'s own body free of any direct assignment to this
   * field, which sidesteps the false narrowing (verified: the same
   * class-shape repro type-checks with this split, not with the inline form).
   */
  private resetTurnTokenUsage(): void {
    this.lastTurnTokenUsage = null;
  }

  /** reads AND clears `lastTurnTokenUsage` — see resetTurnTokenUsage's doc comment for why this is a method, not an inline `this.lastTurnTokenUsage` read. */
  private consumeLastTurnTokenUsage(): { input: number; output: number; cached?: number } | null {
    const value = this.lastTurnTokenUsage;
    this.lastTurnTokenUsage = null;
    return value;
  }

  /**
   * cross-review F7: a manual compaction's own `result.usage` (set by the
   * `onResult` call on the compaction's result branch) folds into the
   * SESSION-CUMULATIVE counters immediately — the summarization call's tokens
   * must not silently vanish from the session's accounting — but emits NO
   * `engine_session_tokens` event: that event's consumer (the renderer's
   * sessionTokens chip, store.ts) REPLACES its snapshot, and a compaction is
   * not a turn — the next owner turn's cumulative report carries the sum.
   * Same method-split discipline as consumeLastTurnTokenUsage above.
   */
  private consumeCompactionTokenUsage(): void {
    const value = this.lastTurnTokenUsage;
    this.lastTurnTokenUsage = null;
    if (value !== null) {
      this.cumulativeInputTokens += value.input;
      this.cumulativeOutputTokens += value.output;
      this.cumulativeCachedInputTokens += value.cached ?? 0;
    }
  }

  private costObserver?: (result: ClaudeResultMessage, belongsToTurn: boolean) => void;
  onCostResult(observer: (result: ClaudeResultMessage, belongsToTurn: boolean) => void): void { this.costObserver = observer; }
  private onResult(result: ClaudeResultMessage, belongsToTurn = false): void {
    this.costObserver?.(result, belongsToTurn);
    if (typeof result.total_cost_usd === "number" && Number.isFinite(result.total_cost_usd)) {
      this.totalCostUsd += result.total_cost_usd;
    }
    // Claude reports uncached input, cache reads and cache writes separately.
    const usage = result.usage;
    const count = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const input = count(usage?.input_tokens);
    const output = count(usage?.output_tokens);
    const cached = count(usage?.cache_read_input_tokens);
    const write = count(usage?.cache_creation_input_tokens);
    if (input !== undefined && output !== undefined &&
        (usage?.cache_read_input_tokens === undefined || cached !== undefined) &&
        (usage?.cache_creation_input_tokens === undefined || write !== undefined)) {
      const total = input + (cached ?? 0) + (write ?? 0);
      if (Number.isSafeInteger(total)) {
        this.lastTurnTokenUsage = { input: total, output, ...(cached !== undefined ? { cached } : {}) };
      }
    }
  }

  /** The CLI's own session id, once a turn has produced a `system/init`. */
  nativeSessionId(): string | null {
    return this.sessionId;
  }

  /** The model the CLI reports it is actually running (a RESOLVED id — compare via the catalog, never by string equality with the request). */
  resolvedModel(): string | null {
    return this.liveModel;
  }

  /** The wire-level permission mode the CLI reports it is actually running (CC-D resume settle). */
  resolvedPermissionMode(): ClaudeWirePermissionMode | null {
    return this.livePermissionMode;
  }

  /**
   * Queues a notice for the NEXT turn's stream (same drain path boot notices
   * use — an `AgentEvent` only travels inside a turn). Used by the
   * Claude-settings-seam glue (CC-D-min, cut §1.5) to surface an async
   * set_model/set_permission_mode ack-failure that happens BETWEEN turns,
   * when there is no live stream to emit it on directly.
   */
  queueNotice(notice: AgentEvent): void {
    this.settings?.notices.push(notice);
  }

  /**
   * the host's bridge `callTool` pushes live subagent_* events
   * here mid-turn (core's `runAgentBridgeCall` stamps every progress event
   * through `deps.onEvent`). A live turn's race drains them between stream
   * frames; events pushed with NO live turn (a detached child's post-turn
   * progress, or between turns) simply wait in `bridgeEvents` — flushed by the
   * NEXT turn's send barrier. Waking all waiters (not one) is deliberate: each
   * parked arm re-checks the queue itself, so arms woken after their event was
   * taken by an earlier arm resolve `null` and are skipped — never a
   * double-delivery.
   */
  pushBridgeEvent(event: AgentEvent): void {
    // Direct hand to the parked waiter when one exists (the slot's promise
    // stays cached until the winning loop body consumes it); otherwise buffer
    // for the next `nextBridgeEvent()` call or the next turn's send-barrier
    // flush. Queue and parked waiter are mutually exclusive at rest, so the
    // barrier's splice can never race a handoff.
    const waiter = this.bridgeWaiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(event);
      return;
    }
    this.bridgeEvents.push(event);
  }

  /**
   * take one buffered bridge event, or `null` when none is
   * queued. A waiter woken after its event was consumed (drained by the send
   * barrier) must resolve `null`, never resurrect a drained event.
   */
  private takeBridgeEvent(): AgentEvent | null {
    return this.bridgeEvents.shift() ?? null;
  }

  /**
   * the owner loop's bridge race arm — resolves one event, or
   * `null` on a wake with nothing to deliver (dispose, or a swept turn). The
   * promise is cached in the `bridgePending` slot until the loop body consumes
   * the slot: a losing arm of one iteration re-arms the SAME promise the next
   * iteration, so an event resolved into an arm that lost its race is never
   * stranded, and exactly one loop body ever yields it. Resolving (not
   * rejecting) is what lets `dispose`/the turn's sweep wake a parked arm
   * without failing the turn.
   */
  private nextBridgeEvent(): Promise<AgentEvent | null> {
    if (this.bridgePending === null) {
      const now = this.takeBridgeEvent();
      if (now !== null) {
        const promise = Promise.resolve(now);
        this.bridgePending = { promise, settled: true, event: now };
      } else {
        let parkedResolve!: (event: AgentEvent | null) => void;
        const promise = new Promise<AgentEvent | null>((resolve) => {
          parkedResolve = resolve;
        });
        const slot = { promise, settled: false as boolean, event: null as AgentEvent | null };
        this.bridgePending = slot;
        this.bridgeWaiters.push({
          resolve: (event) => {
            slot.settled = true;
            slot.event = event;
            parkedResolve(event);
          },
        });
      }
    }
    return this.bridgePending.promise;
  }

  /**
   * the loop body's slot consumption — called ONLY after a
   * `bridge-event` raced result, for `null` and event alike. Clearing on
   * `null` matters as much as on an event: a resolved-`null` promise left in
   * the slot would win every later race immediately and spin the loop.
   */
  private consumeBridgeSlot(): void {
    this.bridgePending = null;
  }

  /**
   * settle the turn's bridge state — called from `runTurn`'s
   * `finally`. A waiter parked by the final race iteration is woken with the
   * harmless spurious `null` (its dead arm resolves and is never awaited
   * again), so an event pushed after the turn ended cannot be captured by a
   * waiter of a finished turn — it stays queued for the next turn's send
   * barrier. An event-resolved slot the loop never consumed (the turn
   * terminalized on another arm in the same race tick) is re-queued AHEAD of
   * the buffer (it is the oldest), so nothing is lost either way.
   */
  private sweepBridgeSlot(): void {
    const slot = this.bridgePending;
    this.bridgePending = null;
    for (const waiter of this.bridgeWaiters.splice(0)) waiter.resolve(null);
    if (slot !== null && slot.settled && slot.event !== null) {
      this.bridgeEvents.unshift(slot.event);
    }
  }

  /** splice ALL queued bridge events (the send-barrier flush). */
  private drainBridgeEvents(): AgentEvent[] {
    return this.bridgeEvents.splice(0);
  }

  /**
   * Exactly one `interrupt` per turn. A second one could only add an
   * unanswerable pending request while the turn settles; the bounded settle
   * deadline in `runTurn` remains the terminal backstop.
   */
  private async sendInterruptOnce(): Promise<void> {
    if (this.interruptSent || !this.turnActive) return;
    this.interruptSent = true;
    try {
      await this.client.interrupt();
    } catch {
      // The receipt is best-effort: the turn's own terminal `result` (or the
      // settle deadline) still closes the turn.
    }
  }

  // ── single-owner notification stream ─────────────────────────────

  /** Exactly ONE pending read of the stream exists at any moment. The read is
   *  created once and cached; its fulfillment lands in `readyFrame` (the only
   *  `.then` handler runs in a microtask, which is what `readyFrame`'s
   *  checkpoint relies on), while a REJECTION stays
   *  parked in `pendingNext` for the next owner turn's catch to observe — it
   *  is never silently cleared by idle code. */
  private takeFrame(): Promise<IteratorResult<ClaudeStreamMessage>> {
    if (this.pendingNext === null) {
      const generation = this.transportGeneration;
      const read = this.client.notifications()[Symbol.asyncIterator]().next();
      this.pendingNext = read;
      read.then(
        (value) => {
          if (generation === this.transportGeneration && this.pendingNext === read) this.readyFrame = value;
        },
        () => {
          // Rejection stays parked in the slot; only the OWNER loop awaits it
          // (the idle reader treats a rejected read as "drop and park" without
          // clearing it — clearing would assume the next read also fails).
        },
      );
    }
    return this.pendingNext;
  }

  /** Called only after a frame (or done) has been fully consumed by its reader. */
  private frameConsumed(): void {
    this.pendingNext = null;
    this.readyFrame = null;
  }

  /** does this frame PROVE the CLI is running a turn we did not ask
   *  for? Deliberately narrow: assistant and genuine (non-replay) user and
   *  stream_event only. Idle noise (system status, rate_limit_event) is not a
   *  turn; a replay/local-command user echo is OUR OWN input coming back, not
   *  evidence of a new CLI turn; see event-translator's onUser). */
  private isForeignTurnFrame(frame: ClaudeStreamMessage): boolean {
    if (frame.type === "assistant" || frame.type === "stream_event") return true;
    if (frame.type === "user") {
      const user = frame as { isReplay?: boolean; message?: { content?: unknown } };
      if (user.isReplay === true) return false;
      // A bare-string user frame is our own input echo (or a local-command
      // stdout acknowledgement without the replay marker) — idle noise here.
      return Array.isArray(user.message?.content);
    }
    return false;
  }

  /** classification applied by BOTH idle and pre-send drains. Returns
   *  nothing; mutates engine state only. Foreign frames NEVER reach an owner
   *  turn's translator. */
  private absorbIdleFrame(frame: ClaudeStreamMessage, observed = false): void {
    try {
      // runTurn observes every frame as it arrives; a candidate replayed here must not count twice.
      if (!observed) this.observeNotificationReplay(frame);
      if (frame.type === "system" && (frame as { subtype?: string }).subtype === "init") {
        if (this.pendingNotifications.length > 0 && this.foreignTurn === null) {
          this.nativeArmed = !this.unmatchedNotification;
          if (this.unmatchedNotification) console.error("[claude] background turn has an unrecognised task notification");
          // The entry stays pending until this turn's result names its run:
          // the CLI may run a later notification's turn first.
          this.armedNotification = this.pendingNotifications[0] ?? null;
        }
        if (!this.nativeTurn) this.unmatchedNotification = false;
        // Live posture is state, not transcript: reconcile even mid-foreign-turn.
        this.onSystemInit(frame as unknown as ClaudeSystemInitMessage);
        // an init absorbed OUTSIDE an owner turn has no live
        // stream to yield MCP failure notices on, so they take the boot-notice
        // path (queueNotice -> next turn's pre-send barrier drain). The
        // owner-turn case does NOT route through settings.notices — that path
        // only drains pre-send, which would defer the warning to the SECOND
        // turn; runTurn's own drain yields them in the current turn instead.
        if (this.mcpStatusNotices.length > 0) {
          for (const notice of this.mcpStatusNotices.splice(0)) this.queueNotice(notice);
        }
        return;
      }
      if (isClaudeSubagentFrame(frame)) {
        // A subagent's own frames and the CLI's task_* lifecycle belong to an
        // agent the CLI is still running, not to a turn: a `run_in_background`
        // agent keeps working after its parent turn's result. They must never
        // open a foreign turn — the next owner send would then wait for a
        // result the agent never produces.
        this.absorbDetachedTaskFrame(frame);
        return;
      }
      if (frame.type === "result") {
        // A result belonging to no owner turn: closes the open foreign turn
        // (if any). Cost IS session state (onResult); the turn-local usage it
        // set is NOT — an absorbed turn owns no meter/token accounting, so the
        // owner turn's own top-of-turn reset is re-asserted here (onResult
        // sets lastTurnTokenUsage; the owner's numbers must stay its own).
        const native = this.nativeTurn;
        if (!native && this.nativeArmed) this.nativeArmed = false;
        const resultRun = taskNotificationRunId(frame);
        const knownResult = resultRun !== undefined && this.pendingNotifications.some(entry => entry.runId === resultRun || entry.runId === undefined);
        if (!native || knownResult) this.settleNotificationResult(frame);
        else this.armedNotification = null;
        if (native) {
          if (native.cancelTimer) clearTimeout(native.cancelTimer);
          const origin = (frame as Record<string, unknown>).origin;
          const fields = origin && typeof origin === "object" ? origin as Record<string, unknown> : undefined;
          if (native.cancelled) {
            for (const event of native.translator.finishTerminal("cancelled")) native.stream.push(event);
          } else if (knownResult && fields?.kind === "task-notification" && fields.producer === "session-task" && typeof fields.runId === "string" && fields.runId.length > 0) {
            native.events.push(...native.translator.onMessage(frame));
            for (const event of native.events) native.stream.push(event);
            // This turn ran independently of runTurn's post-turn refresh.
            this.scheduleQuotaRefresh();
          } else {
            if (this.turnActive) this.nativeAmbiguous = true;
            console.error("[claude] autonomous turn result did not identify a task notification");
            native.stream.push({ type: "error", error: new Error("Claude could not identify the background turn result") });
            for (const event of native.translator.finishTerminal("error")) native.stream.push(event);
          }
          native.stream.close();
          this.nativeTurn = null;
          this.unmatchedNotification = false;
        }
        this.onResult(frame as unknown as ClaudeResultMessage);
        this.resetTurnTokenUsage();
        const open = this.foreignTurn;
        this.foreignTurn = null;
        open?.done.resolve();
        return;
      }
      if (this.foreignTurn === null && this.isForeignTurnFrame(frame)) {
        let settle: () => void = () => {};
        const promise = new Promise<void>((resolve) => { settle = resolve; });
        this.foreignTurn = { done: { promise, resolve: settle } };
        if (!this.nativeArmed || !this.onNativeTurn) this.queueNotice({
          type: "engine_notice", level: "info",
          message: "Claude started a turn on its own (likely a cross-session notice); its output is kept out of this transcript.",
        });
      }
      if (this.nativeArmed && !this.nativeTurn && this.onNativeTurn && (frame.type === "assistant" || frame.type === "stream_event") && (frame.session_id === undefined || frame.session_id === this.sessionRef)) {
        this.nativeArmed = false;
        const turn = ++this.turnNumber;
        const stream = new NativeTurn(() => {
          if (!this.nativeTurn || this.nativeTurn.cancelTimer) return;
          this.nativeTurn.cancelled = true;
          this.approvals?.denyAll("Claude turn was cancelled", "turn_cancelled");
          void this.client.interrupt().catch(() => {});
          this.nativeTurn.cancelTimer = setTimeout(() => {
            this.terminalError = new Error("Claude did not settle the cancelled background turn");
            this.failNativeTurn();
            void this.client.close().catch(() => {});
          }, this.bounds.postInterruptSettleMs);
          this.nativeTurn.cancelTimer.unref?.();
        });
        this.nativeTurn = { stream, translator: new ClaudeTurnTranslator({ turn, subagents: this.subagentTasks, nativeBackgroundTasks: this.nativeBackgroundTasks }), events: [] };
        stream.push({ type: "turn_start", turn });
        try { this.onNativeTurn(stream); }
        catch { console.error("[claude] unable to admit background turn"); this.failNativeTurn(); }
      }
      if (this.nativeTurn) {
        this.nativeTurn.events.push(...this.nativeTurn.translator.onMessage(frame));
        if (this.nativeTurn.events.length > 20_000) {
          console.error("[claude] background turn exceeded the event buffer limit");
          this.failNativeTurn();
        }
      }
      // Everything else — including frames while a foreign turn is already
      // open — is absorbed silently. rate_limit_event quota state is NOT
      // merged (the quota tap is turn-scoped in this cut; a documented
      // limitation, not silently pretended).
    } catch {
      // An absorption bug must never surface as an unhandled rejection from
      // an idle callback; the next owner turn still owns the stream.
    }
  }

  /** the between-turns (and pre-first-turn) reader. Catches its own
   *  rejection; NEVER lets a transport error become an unhandled rejection —
   *  idle deaths are remembered for one bounded resume on the next send. */
  private runIdleReader(): void {
    if (this.idleReading || this.disposed || this.terminalError !== null || this.turnActive) return;
    this.idleReading = true;
    const step = (): void => {
      if (this.disposed || this.terminalError !== null || this.turnActive) { this.idleReading = false; return; }
      const epoch = ++this.idleEpoch;
      const wake = new Promise<null>((resolve) => { this.idleWake = () => resolve(null); });
      void Promise.race([this.takeFrame().then((value) => value, (error: unknown) => {
        if (epoch === this.idleEpoch) {
          this.idleFailure = error instanceof Error ? error : new Error("Claude transport failed");
          this.failNativeTurn();
          this.settleOrphanedTasks();
        }
        return null;
      }), wake])
        .then((value) => {
          // An old epoch's callback returns BEFORE touching shared state: a
          // newer reader (owner turn or a restarted idle reader) owns it now.
          if (epoch !== this.idleEpoch) return;
          this.idleWake = null;
          if (value === null) {
            // Rejected read: drop it here, but DO NOT clear the slot — the
            // rejection stays observable by the next owner runTurn. Park.
            this.idleReading = false;
            return;
          }
          if (value.done) {
            this.idleFailure = this.client.terminalFailure ?? new Error("Claude exited while idle");
            this.failNativeTurn();
            this.settleOrphanedTasks();
            this.idleReading = false;
            return;
          }
          this.frameConsumed();
          this.absorbIdleFrame(value.value);
          step();
        })
        .catch(() => { if (epoch === this.idleEpoch) this.idleReading = false; });
    };
    step();
  }

  /** bump the epoch (handoff took over), wake the parked race, and
   *  mark the reader stopped so `runIdleReader` can restart from a turn's
   *  finally. */
  private stopIdleReader(): void {
    this.idleEpoch += 1;
    this.idleReading = false;
    this.idleWake?.();
    this.idleWake = null;
  }

  /** lazily-created, never-rejecting disposal wait (E7). */
  private ensureDisposalWait(): Promise<void> {
    this.disposalWait ??= new Promise<void>((resolve) => { this.resolveDisposalWait = resolve; });
    return this.disposalWait;
  }

  /** Boot-time notices have no wire of their own — an AgentEvent only travels inside a turn, so they are flushed here, once. */
  private drainNotices(): AgentEvent[] {
    const settings = this.settings;
    if (settings === undefined || settings.notices.length === 0) return [];
    return settings.notices.splice(0, settings.notices.length);
  }

  private *terminalEvents(turn: number, error: Error, includeError = true): Generator<AgentEvent> {
    if (includeError) yield { type: "error", error, safe: engineDeathSafe(error) };
    yield { type: "turn_end", turn, finishReason: "error" };
    yield { type: "loop_end", reason: "error", turns: turn };
  }
}

/** Every preset id the frozen table exposes — used by the renderer's draft mirror and by host-side validation. */
export const CLAUDE_PRESET_IDS = CLAUDE_PERMISSION_PRESETS.map((preset) => preset.id);
