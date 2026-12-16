import { NetworkWaitState } from "./network-wait-state.js";
import { PERMISSION_MODES, runtimeSettingsSchema } from "@anycode/core";
import { checkedNativeBase, savedNativeRecovery } from "./native-base.js";
import type { ClaudeSubagentTranscriptResult } from "../shared/claude-subagent-transcript.js";
import type { EngineSwitchIdentity } from "../shared/engine-switch-control.js";
import type { RuntimeSessionHistory } from "./runtime-session-history.js";
import { manualCompactionUnavailableReason } from "../shared/manual-compaction.js";
import { PresentationJournal } from "./presentation-journal.js";
import type { CompactionRecordSeam } from "./compaction-records.js";
import type { SessionPeerTurnPublication } from "../shared/session-peers.js";
import { agentMessageText, type AgentEnvelope, type AgentDelivery, type AgentDisplayCard, type SessionPublicResult, type SessionStatus, type SessionActivityState, type SessionActivitySnapshot, type SetSessionEffortOutcome, type SetSessionFastOutcome, type SetSessionModelOutcome } from "../shared/communication.js";
import { normalizeEffortLevels, validateSessionEffort } from "../shared/session-effort.js";
import { safeFailureMessage } from "./safe-failure.js";
import { claudeNativeChildRecord } from "./claude-usage.js";
/**
 * Host session: the protocol server tying the UI wire to the core agent loop
 * (design §2/§3/§4/§5). One workspace, one session, one turn at a time.
 *
 * Responsibilities:
 *  - Outbound: sanitize + serialize-safe post of every HostToUiMessage, plus a
 *    bounded replay ring buffer re-sent on every `ui_ready` (survives a renderer
 *    reload / crash — the model history lives in AgentLoop, the transcript here).
 *  - Resume hydration (design §3.3): on every `ui_ready`, AFTER host_ready and
 *    BEFORE replay(), emit `session_history` (the boot snapshot of persisted
 *    history projected to WireHistoryItem, last 500) when a resumed session
 *    boots with prior history.
 *  - Session-meta persistence (design §4.2, via an injected narrow callback):
 *    derive the title from the first user message (once), persist mode on
 *    a between-turns set_mode so a resume restores it.
 *  - Turn lifecycle: busy gate (a second user_message while a turn is running ->
 *    turn_rejected "busy"), per-turn AbortController + turnId, turn_started.
 *  - Stream bridge: for await (loop.runTurn) -> agent_event{turnId} with error
 *    sanitization; a successful Write/Edit tool_result triggers an "after"
 *    file_snapshot (the "before" one comes from the PreToolUse snapshot hook).
 *  - Cancel: cancel_turn -> abort the turn AND broker.denyAll("turn cancelled")
 *    so parked asks release; the loop then ends the turn as cancelled.
 *  - Routing: zod-validate incoming UiToHostMessage (garbage dropped with warn),
 *    dispatch ui_ready / user_message / cancel_turn / permission_response /
 *    set_mode (mode change only allowed between turns).
 *  - Always-allow remember (slice 2.2.3, design §5): a `permission_response`
 *    carrying `remember` on an "allow" adds a rule to the session's
 *    `SessionPermissionRules` (the same store the RuleAwarePermissionEngine
 *    wrapping ctx.permissionEngine reads) BEFORE the response is applied to the
 *    broker, so a subsequent matching call in THIS session auto-allows without
 *    another ask. toolName is read from the broker's still-pending ask (its
 *    `pendingToolName` accessor) — `handleResponse` settles and removes the
 *    entry, so the lookup must happen first. Only "allow" adds a rule: the
 *    engine only ever downgrades an "ask" ruling to "allow" (never touches
 *    "deny"), so a plan-mode / hook denial stays a hard deny regardless of any
 *    stored rule — remembering on "deny" would be a no-op for THIS call and
 *    nonsensical for future ones, so it is simply ignored.
 */

import type {
  AgentEvent,
  BackgroundTaskNotice,
  BackgroundTaskSnapshot,
  CeilingRefusalReason,
  CheckpointMeta,
  CodexRateLimitsWire,
  CommandHookDeclaration,
  CompactionRecord,
  FileSystemPort,
  FinalTextAccumulator,
  HistoryItem,
  TurnErrorRecord,
  ImageAttachment,
  LspServerStatus,
  PermissionMode,
  ProviderUsageRecord,
  ReasoningEffort,
  RecognizerEndpoint,
  RewindResult,
  RewindScope,
  SessionPermissionRules,
  TelemetryStatus,
  TokenUsage,
  ToolCallOutcome,
} from "@anycode/core";
import {
  SESSION_TITLE_MAX_LENGTH,
  SUBAGENT_ACTIVITY_MAX_EVENTS,
  SUBAGENT_WRAPUP_FAILED_NOTICE,
  appendFinalText,
  childTurnLimitNotice,
  createFinalTextAccumulator,
  deriveSessionTitle,
  finalizeFinalText,
  fixateFinalText,
  summarizeChildToolCall,
  sanitizeAndCap,
  sanitizeStatusText,
  withBackgroundTaskNotices,
  withPlanModeReminder,
  withOrchestrateReminder,
  withCodeModeReminder,
} from "@anycode/core";
import { createHash, randomUUID } from "node:crypto";
import { OrchestrationAdmission, type AdmissionResponse } from "./orchestration-admission.js";
import { OrchestrationController, type OrchestrationPolicy } from "./orchestration-policy.js";
import { codexAgentPermissionMode } from "./engines/codex/dynamic-tool-bridge.js";
import type {
  EngineCapabilitiesProjection,
  EngineModelChoice,
  EnginePermissionPreset,
  HostToUiMessage,
  EnginePresentation,
  ShellCapabilitiesProjection,
  UiToHostMessage,
  WireAgentEvent,
  WireBackgroundChild,
  WireCheckpointMeta,
  WireEnvStatus,
  WireHistoryItem,
  WirePort,
} from "../shared/protocol.js";
import { uiToHostMessageSchema } from "../shared/protocol.js";
import { CHILD_STEER_QUEUE_MAX, type ChildCeilingSummary, type ChildRunStatus } from "../shared/child-sessions.js";
import type { GitUiBridge } from "./git-bridge.js";
import type { ExternalAnswer, IpcPermissionBroker } from "./permission-broker.js";
import { describeApproval, scrubApprovalText } from "./approval-summary.js";
import { SessionEventFeed } from "./session-event-feed.js";
import { z } from "zod";
import { extractSnapshotPath, isSnapshotTool, readSnapshot } from "./snapshot-hook.js";
import { PreviewArtifactCollector } from "./preview-artifacts.js";
import { describeError, sanitizeAgentEvent } from "./serialize.js";
import { recordErrorDiagnostic } from "./error-diagnostics.js";
import { toWireToolMeta, workspaceWriteInside } from "./permission-broker.js";
import type { SessionEngine } from "./engines/session-engine.js";
import { wakeNetworkWaiters } from "./network-wait.js";
import { ENGINE_SWITCH_TURN_ID, planEngineSwitchImport, renderImportPrompt } from "./engine-switch.js";
import type { EngineId } from "./engines/session-engine.js";
import { nativePeerAuthorityMode } from "./engines/child-permission-map.js";

/** Cap on the replay ring buffer; older messages roll off (design §3). */
export const REPLAY_BUFFER_CAP = 5_000;

/**
 * checkpoint: bound on `session_checkpoint.countedSteps`. A finish
 * older than the replay ring's capacity can never replay again, so carrying
 * more keys than the ring could hold is pure wire weight. Slightly above
 * REPLAY_BUFFER_CAP to cover handshakes/status sends interleaved between
 * finishes.
 */
const CHECKPOINT_COUNTED_STEPS_MAX = REPLAY_BUFFER_CAP + 512;

/** Cap on hydrated `session_history` items; only the last N are shipped (design §3.3). */
export const SESSION_HISTORY_MAX_ITEMS = 500;

/**
 * (2026-10-04 product defect): grace window between the CURRENT UI
 * port's close and the fail-closed denyAll("ui disconnected"). A renderer
 * reload closes the old port and main re-posts a fresh one on
 * did-finish-load (deliverAllTabPorts) — AFTER the close is observed — so
 * the window keeps a parked permission ask alive across that gap while the
 * ask's own authoritative TTL keeps applying. Bounded: expiry with no
 * successor denies exactly as before (origin "disconnect"). Sized to cover a
 * full dev-page reload cycle with margin (observed live: port re-post landed
 * ~1s after the close).
 */
export const UI_RECONNECT_GRACE_MS = 5_000;

/**
 * A manual compaction (`onCompact`) runs BETWEEN turns — no real
 * turn is ever opened for it (`this.turnId` is left untouched), but the
 * wire's `agent_event` envelope still requires a `turnId` string. This
 * sentinel fills it; the renderer's turn-scoped drop guard is taught to
 * exempt `compaction_start`/`compaction_end` by event type (store.ts, the
 * same exemption shape as `context_usage`/`preview_console`), so the literal
 * value here is never matched against the active turn — it only needs to
 * satisfy the wire schema. Mirror of `index.ts`'s `PREVIEW_CONSOLE_TURN_ID`.
 */
export const MANUAL_COMPACTION_TURN_ID = "manual-compaction";

/** Defensive reply for an engine that does not expose core context accounting. */
const ZERO_CONTEXT_BREAKDOWN = {
  messagesTokens: 0,
  systemToolsTokens: 0,
  mcpToolsTokens: 0,
  skillsTokens: 0,
  systemPromptTokens: 0,
  metaTokens: 0,
  totalEstimatedTokens: 0,
};

function worktreeExitSystemContext(projectRoot: string): string {
  return `Worktree exited. The session is now back in the main project at ${projectRoot}.`;
}

/** A provider-originated non-error event proves the augmented request reached the model stream. */
function isSuccessfulModelDeliveryEvent(event: AgentEvent): boolean {
  switch (event.type) {
    case "start":
    case "text_start":
    case "text_delta":
    case "text_end":
    case "reasoning_start":
    case "reasoning_delta":
    case "reasoning_end":
    case "tool_input_start":
    case "tool_input_delta":
    case "tool_input_end":
    case "tool_call":
    case "finish":
      return true;
    default:
      return false;
  }
}

/**
 * The engine's OWN model/permission controls (cut §3.1/§2(d)), exposed
 * to Session as a narrow structural seam — exactly like `git`/`checkpoints`/
 * `tasks` above, and for the same reason: Session must never import an engine
 * implementation. Only a non-core engine that owns a native catalog and a native
 * policy vocabulary supplies one; core does not, so the core wire is unchanged.
 *
 * The contract that makes this safe (and is asserted by the tests):
 *  - `selectModel`/`selectPreset` are SYNCHRONOUS and send NOTHING. They only
 *    validate host-side and record the choice; the engine puts it on the next
 *    `turn/start`. A rejected choice therefore costs no RPC and no turn.
 *  - `snapshot()` is the engine's own persisted intent, never a server echo.
 *  - `onSettingsApplied` fires when a `turn/start` has actually carried the
 *    change — the only honest "applied" signal that exists (the app-server sends
 *    no settings-updated notification at all).
 */
export type EngineSettingsChange =
  | { ok: true; model: string; activePresetId: string; effort?: string; fast?: boolean; resetFast?: boolean }
  | { ok: false; reason: string };

export interface EngineSettingsSeam {
  onModelCatalogChanged?(listener: (models: EngineModelChoice[]) => void): () => void;
  onSettingsRejected?(listener: (reason: string) => void): () => void;
  models(): EngineModelChoice[];
  presets(): EnginePermissionPreset[];
  /** The APPLIED settings — what a `turn/start` actually carried. Never a merely-chosen value (see `pendingSnapshot`). */
  snapshot(): { model: string; activePresetId: string; effort?: string; fast?: boolean };
  selectModel(id: string): EngineSettingsChange;
  selectPreset(id: string): EngineSettingsChange;
  selectPresetAndWait?(id: string): Promise<EngineSettingsChange>;
  selectEffort?(effort: string): EngineSettingsChange;
  selectFast?(fast: boolean): EngineSettingsChange;
  /** Explicit next-turn override, distinct from the server-reported effective tier. */
  fastOverride?(): boolean | undefined;
  /**
   * Maps a caller-requested model id onto a choice this session can actually
   * run, or null when it offers nothing under that id (`set_session_model`).
   *
   * It exists because a request may name a model in the engine's OWN
   * vocabulary rather than the wire's: Claude's live catalog carries a `value`
   * to send (`haiku`) and a full `resolvedModel` the CLI reports
   * (`claude-haiku-5-5`), and both are honest names for the same model. The
   * engine is the only authority on that mapping, so the lookup lives there.
   * Absent -> the request is matched against `models()` ids exactly.
   */
  resolveModelId?(requested: string): string | null;
  /**
   * The ACKNOWLEDGED form of `selectModel`, for an engine that applies a model
   * change over its own control request (Claude). Resolves only once the engine
   * has confirmed the change; a refusal or a timeout resolves `{ ok: false }`
   * and leaves the previously applied model in place — never a thrown error.
   * Absent for an engine whose change rides the next `turn/start` (codex),
   * where the synchronous `selectModel` IS the honest end of the operation.
   */
  selectModelAndWait?(id: string): Promise<EngineSettingsChange>;
  /**
   * The ACKNOWLEDGED form of `selectEffort`, for an engine that applies a
   * change over its own control request (Claude). Resolves only once the
   * engine has confirmed the change — the same settlement `selectEffort`'s
   * fire-and-forget promise already runs on, just exposed. Absent for an
   * engine whose change rides the next `turn/start` (codex), where "selected"
   * IS the honest end of the operation.
   *
   * A rejection or timeout clears the pending choice, retains the prior
   * applied effort, and resolves `{ ok: false }` — never a thrown error.
   */
  selectEffortAndWait?(effort: string): Promise<EngineSettingsChange>;
  waitForModelChanges?(): Promise<void>;
  waitForSettingsChanges?(): Promise<void>;
  onSettingsApplied(listener: (snapshot: { model: string; activePresetId: string; effort?: string; fast?: boolean }) => void): () => void;
  /**
   * The chosen-but-not-yet-applied delta, or null. Re-asserted on every
   * `ui_ready` so a renderer reload cannot lose (or mis-fold) the pending badge:
   * the original `state:"pending"` message is a one-shot in the replay ring.
   * Optional — an engine with no two-phase ack simply has nothing pending.
   */
  pendingSnapshot?(): { model: string; activePresetId: string; effort?: string; fast?: boolean } | null;
  /**
   * True when the engine applies a settings change over its OWN acknowledged
   * control request instead of on the next `turn/start` (Claude, SLICE-CC
   * §1.5). Session then records the choice ONLY from `onSettingsApplied`.
   *
   * Accept-time persistence is correct for codex — nothing was sent, so the
   * choice cannot have been refused, and the engine re-asserts it on every
   * turn/start. It is UNSAFE for an immediate-apply engine: the control
   * request can be rejected or time out, leaving the CLI on its previous
   * posture while the row already holds the new one. A later resume then
   * spawns under a preset the engine never adopted — silently WIDENING
   * permissions (`ask` -> `workspace`). Retaining the prior row on failure is
   * therefore by construction here: the write simply never happens until the
   * ack lands.
   *
   * Absent/false keeps the pre-SLICE-CC accept-time path byte-identical.
   */
  persistsOnApply?: boolean;
  /**
   * False while the applied preset is only a persisted guess that the engine
   * has not yet confirmed with its own runtime (a resumed Claude session before
   * its first init). Peer authority stays closed until it is true. Absent =
   * always verified.
   */
  presetVerified?(): boolean;
  /**
   * True once the engine has quarantined its own runtime (a Claude recovered
   * OFF posture drifted at init), a state that never passes through the
   * Session's orchestration controller. Peer authority stays closed; only a
   * new runtime clears it. Absent = never quarantined by the engine.
   */
  runtimeQuarantined?(): boolean;
  /**
   * Fires whenever the engine reconciles its settings with the runtime's own
   * report (Claude native init), a change that never goes through
   * `onSettingsApplied`, and whenever `runtimeQuarantined()` changes. Session
   * republishes peer authority from it.
   */
  onSettingsReconciled?(listener: () => void): () => void;
  /**
   * The engine's latest merged subscription-quota snapshot (codex-profiles
   * cut §6.1), read into `EnginePresentation.quota` on every `ui_ready` — a
   * renderer reload gets the freshest snapshot without any bind-time push.
   * Optional/null — an engine without quota reporting keeps the projection
   * byte-identical (the field is simply absent).
   */
  quotaSnapshot?(): CodexRateLimitsWire | null;
}

/** Only external engines carry this additive wire projection; core stays byte-identical. */
function enginePresentation(engine: SessionEngine, settings?: EngineSettingsSeam): EnginePresentation | undefined {
  if (engine.id === "core") return undefined;
  const capabilities = engine.capabilities;
  // The two additive blocks appear only when the engine actually has a
  // catalog/preset table: an engine without one keeps the projection
  // byte-identical, and a renderer that sees no `model`/`permissions` hides the
  // pickers rather than guessing.
  const models = settings?.models() ?? [];
  const presets = settings?.presets() ?? [];
  const snapshot = settings?.snapshot();
  // Codex-profiles cut §3.5/§6.1: the starting quota snapshot (additive; live
  // updates ride `engine_quota` AgentEvents inside turns). Rebuilt on every
  // ui_ready, so a reconnecting renderer sees everything merged so far.
  const quota = settings?.quotaSnapshot?.() ?? null;
  return {
    id: engine.id,
    ...(engine.recovery !== undefined ? { recovery: engine.recovery } : {}),
    capabilities: {
      supportsCorePermissions: capabilities.supportsCorePermissions,
      supportsRewind: capabilities.supportsRewind,
      supportsWorkflow: capabilities.supportsWorkflow,
      supportsGitMutations: capabilities.supportsGitMutations,
      supportsContextUsage: capabilities.supportsContextUsage,
      supportsContextBreakdown: capabilities.supportsContextBreakdown,
      supportsInteractiveApprovals: capabilities.supportsInteractiveApprovals,
      costAccounting: capabilities.costAccounting,
      supportsModelSelection: capabilities.supportsModelSelection,
      supportsReasoningEffort: capabilities.supportsReasoningEffort,
      ...(capabilities.supportsDeferredEffortChange !== undefined ? { supportsDeferredEffortChange: capabilities.supportsDeferredEffortChange } : {}),
      supportsImages: capabilities.supportsImages,
      supportsTasks: capabilities.supportsTasks,
      supportsFileSnapshots: capabilities.supportsFileSnapshots,
      supportsManualCompact: capabilities.supportsManualCompact,
    },
    ...(snapshot !== undefined && models.length > 0 ? { model: { current: snapshot.model, available: models, ...(snapshot.effort !== undefined ? { effort: snapshot.effort } : {}) } } : {}),
    ...(snapshot !== undefined && presets.length > 0
      ? { permissions: { presets, activePresetId: snapshot.activePresetId } }
      : {}),
    ...(snapshot?.fast !== undefined ? { fast: snapshot.fast } : {}),
    ...(quota !== null ? { quota } : {}),
  };
}

function isGitMutation(command: Extract<UiToHostMessage, { type: "git_command" }>["command"]): boolean {
  return !["refresh", "branches", "log", "diff"].includes(command.op);
}

// SESSION_TITLE_MAX_LENGTH and deriveSessionTitle moved to
// packages/core/src/context/session-title.ts (Phase 4 slice 4.4-T, for CLI
// parity) and are re-exported below, byte-identical, so existing importers of
// "./session.js" (e.g. host/resume.test.ts) keep working unchanged.
export { SESSION_TITLE_MAX_LENGTH, deriveSessionTitle };

/**
 * Buffered, serialize-safe sender for host -> UI messages. Records into a bounded
 * ring buffer (for replay) and posts to the currently attached WirePort. The

 * message is replaced by a `fatal` rather than crashing the host.
 */
/** Bounded per-session turn result memory for message-level waits (oldest evicted). */
const SESSION_TURN_RESULTS_CAP = 32;
const SESSION_RESULT_LIMITATION = "Latest completed public text block only. History recovery cannot establish terminal status or turn/message correlation. Completion does not prove a message was applied.";

export class Outbound {
  private readonly buffer: HostToUiMessage[] = [];
  private readonly settledRequests = new Set<string>();
  private port: WirePort | null = null;
  private observer: ((message: HostToUiMessage) => void) | undefined;
  /** Public event stream of the Sessions API; fed from every emission. */
  readonly eventFeed = new SessionEventFeed();

  observeEmissions(observer: ((message: HostToUiMessage) => void) | undefined): void { this.observer = observer; }

  constructor(private readonly cap: number = REPLAY_BUFFER_CAP) {}

  /** Retargets the sink to a new port (initial connect or renderer reload). */
  attach(port: WirePort): void {
    this.port = port;
  }

  /** A settled request must not resurrect an older refusal during replay. */
  settleRequest(requestId: string): void {
    this.settledRequests.delete(requestId);
    this.settledRequests.add(requestId);
    while (this.settledRequests.size > this.cap) this.settledRequests.delete(this.settledRequests.values().next().value!);
  }

  /** Buffered send: recorded for replay and posted to the current port. */
  emit(message: HostToUiMessage): void {
    if (message.type === "turn_started") this.settleRequest(message.requestId);
    this.observer?.(message);
    this.eventFeed.record(message);
    this.recordForReplay(message);
    this.write(message);
  }

  private recordForReplay(message: HostToUiMessage): void {
    this.buffer.push(message);
    if (this.buffer.length > this.cap) {
      this.buffer.shift();
    }
  }

  /** Move an idle card's buffered events to the journal when its turn settles. */
  takeDetachedClaudeCardEvents(toolCallId: string): WireAgentEvent[] {
    const events: WireAgentEvent[] = [];
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const message = this.buffer[i]!;
      if (message.type !== "agent_event" || message.turnId !== "detached-subagent") continue;
      const event = message.event;
      if ((event.type === "subagent_start" || event.type === "subagent_progress" ||
        event.type === "subagent_activity" || event.type === "subagent_end") && event.toolCallId === toolCallId) {
        events.push(event);
        this.buffer.splice(i, 1);
      }
    }
    return events.reverse();
  }

  /** Un-buffered send, for handshake meta regenerated per connect (host_ready). */
  sendDirect(message: HostToUiMessage): void {
    this.write(message);
    if (message.type === "host_ready") {
      if (process.env.ANYCODE_PERF_DIR) try { process.parentPort?.postMessage({ type: "perf_host_ready" }); } catch { /* diagnostics are best effort */ }
    }
  }

  /**
   * Re-posts the whole ring buffer to the current port (on ui_ready), except the Claude background commands: ui_ready re-sends the
   * latest state of each remembered command right after, and a ring copy would replay its history first (running, then completed),
   * which a renderer that just reloaded reads as a command that finished while nobody looked. That holds for a command started
   * inside a turn as much as for a detached one.
   */
  replay(): void {
    for (const message of this.buffer) {
      if (message.type === "steer_requeued" && this.settledRequests.has(message.requestId)) continue;
      if (message.type === "agent_event" && message.event.type === "claude_background_task") continue;
      this.write(message);
    }
  }

  /**
   * acceptance defect 1: read-only view of the current ring, in
   * emission order (oldest first). Used ONLY by pushSessionCheckpoint to
   * compute, per open partial stream, how much of its delta text the ring
   * still holds (the replay suffix a reconnecting renderer is about to
   * receive again) — the buffer itself stays private; no mutation path.
   */
  ringView(): readonly HostToUiMessage[] {
    return this.buffer;
  }

  /**
   * Drops the entire replay ring (slice P7.26/R2, design §3 drift-flag-1). After a
   * conversation-restoring rewind the pre-rewind turn events (turn_started /
   * agent_event / …) must NOT resurrect on a renderer re-handshake via replay();
   * the truncated `session_history` is re-sent instead. `buffer` is private, so
   * this is the only eviction API — new post-rewind turns re-fill the emptied ring
   * normally.
   */
  clear(): void {
    this.buffer.length = 0;
    this.settledRequests.clear();
  }

  /** Drop readings from the previous engine while retaining transcript events. */
  clearContextUsage(): void {
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const message = this.buffer[i];
      if (message?.type === "agent_event" && message.event.type === "context_usage") this.buffer.splice(i, 1);
    }
  }

  private write(message: HostToUiMessage): void {
    if (!this.port) {
      return;
    }
    try {
      this.port.post(message);
    } catch (error) {

      // surface a fatal instead, and give up silently if even that cannot post.
      const fatal: HostToUiMessage = {
        type: "fatal",
        message: `non-serializable ${message.type} message dropped: ${describeError(error)}`,
      };
      try {
        this.port.post(fatal);
      } catch {
        // Nothing more we can safely do; the transport itself is broken.
      }
    }
  }
}

// ── child-mode support (CUT-S2 §2.6.3, slice S2b B4) ──

/**
 * The child-mode terminal report Session hands to `ChildSessionOptions.
 * onTerminal` — everything `apps/desktop/src/host/index.ts`'s child branch
 * needs to build a `ChildTerminal` wire message (shared/child-sessions.ts),
 * minus the `type` discriminant: posting to `process.parentPort` is that
 * file's job, not Session's (Session never imports `process.parentPort`).
 */
export interface ChildTerminalReport {
  status: ChildRunStatus;
  finalText: string;
  truncated: boolean;
  turns: number;
  toolCalls: number;
  durationMs: number;
  /**
   * Count of eligible tool_result calls withheld past `SUBAGENT_ACTIVITY_MAX_EVENTS`
   * over the child's WHOLE turn chain (CUT-S2 §10.7 item 4, parity with
   * `runner.ts:573`'s inline `activitySuppressed`). Present only when >0.
   */
  activitySuppressed?: number;
  /** Present only when the child's final turn_end carried finishReason "length" (output-token ceiling cut). */
  finalTurnFinishReason?: "length";
  /** the last loop_end's ceiling verdict declared the work done. Present only when true. */
  declaredDoneAtCeiling?: boolean;
  /**
   * The child host's ACTIVE session model at terminal — the literal
   * configured/sent model (this.model), not the request's `model:` nor the
   * parent's pre-boot accepted label. Always present: a terminal is only
   * reported for a session that actually ran.
   */
  model: string;
  /**
   * The provider's own model CLAIM, read off the child's dedicated model
   * port at terminal (via `ChildSessionOptions.responseModel`). Optional:
   * absent when no dedicated-port claim is available (engine children,
   * inherited/shared ports, providers that expose no raw claim).
   */
  responseModel?: string;
  /**
   * the child session's own ceiling ladder summary, folded
   * from its ceiling_grant/ceiling_refused events. Optional: absent when the
   * child never tripped the ceiling.
   */
  ceiling?: ChildCeilingSummary;
  /**
   * R2 (cross-review): the redacted SAFE error descriptor of an
   * `error` terminal — the first line of finalText, carried separately so the
   * parent host's infra-failure classifier never runs over the child's free
   * model text. Present only on error terminals; absent everywhere else.
   */
  errorDescriptor?: string;
}

/**
 * The child-mode activity/progress report Session hands to
 * `ChildSessionOptions.onProgress` (CUT-S2 §10.7 item 7) — mirrors
 * `ChildProgress`'s (shared/child-sessions.ts) "progress" and "activity"
 * variants minus the `type` discriminant, exactly like `ChildTerminalReport`
 * above mirrors `ChildTerminal`. "attention" is deliberately NOT a variant
 * here: that boundary is produced by the permission-tap (`tapChildPermissions`
 * below) wrapping the broker's `emit`, not by Session's turn-event loop.
 */
export type ChildProgressReport =
  | { kind: "progress"; turns: number; toolCalls: number; lastTool?: string }
  | { kind: "activity"; toolName: string; summary: string }
  | { kind: "status"; itemKind: "assistant" | "tool" | "result" | "reset"; text: string; toolName?: string };

/**
 * Child-mode options (CUT-S2 §2.6.3). Presence of this option is what turns
 * an otherwise-ordinary `Session` into a child-mode one: title derivation
 * becomes a no-op (§5.14 — a child has no name), a `user_message` received
 * while busy is queued (bounded by `CHILD_STEER_QUEUE_MAX`) instead of
 * rejected, and `startProgrammaticTurn` becomes available to kick off the
 * child's one and only externally-triggered turn chain.
 */
export interface ChildSessionOptions {
  /**
   * The owning parent's session id. Only a steer stamped
   * `parent-session:<this id>` may be accepted as next_turn when the Core
   * seam is not active yet; without it no steer is ever downgraded.
   */
  parentSessionId?: string;
  /**
   * DI seam for the turn-limit wrap-up rescue. CORE-ONLY: a callback
   * exists only when the child runs the core loop with an in-process ModelPort
   * (host/index.ts wires it to core's runWrapUp). CLI-engine children
   * (codex/claude) have no core loop/model to run the tool-free wrap-up call
   * against, so they pass no callback and their empty max_turns terminal gets
   * the explicit childTurnLimitNotice fallback instead. Returns the rescue
   * report text; a blank/throwing result degrades to the failure notice.
   */
  wrapUpRescue?: () => Promise<string>;
  /**
   * Fires exactly once, on this session's FIRST `ui_ready` — never before
   * (the renderer/relay is not listening yet) and never again on a later
   * reconnect (CUT-S2 §2.6.3: "the child host sends on the FIRST ui_ready").
   */
  onReady: () => void;
  /**
   * Durably flushes the child's history sink (the SAME `flushChecked()` a
   * durable transcript read — CUT-S2 §0.5/§2.6.3's ordering guarantee: the
   * terminal report is handed to `onTerminal` ONLY after this resolves. A
   * rejection produces an `error` terminal instead (an honest failure beats
   * a "completed" card whose "Open" reads an empty transcript).
   */
  flushHistory: () => Promise<void>;
  /**
   * Reads the child's dedicated model port's last provider claim at
   * terminal, for `ChildTerminalReport.responseModel`. Optional: absent on
   * hosts with no attributable core claim (engine children, shared ports).
   * Called at most once per terminal report, on the reporting path only.
   */
  responseModel?: () => string | undefined;
  /**
   * Invoked exactly once per host lifetime: after the steer queue has
   * fully drained (CUT-S2 §5.16 — a terminal published while the queue is
   * non-empty would make steering a dead facade) AND `flushHistory` has
   * resolved.
   */
  onTerminal: (report: ChildTerminalReport) => void;
  /**
   * Fires on every activity/progress boundary the child's turn-event loop
   * crosses (CUT-S2 §10.7 item 7) — a buffered `tool_execution_start`/
   * `tool_result` pair for "activity", and a leading-edge 1000ms-throttled
   * `tool_result`/`turn_end` boundary for "progress". REQUIRED, not
   * optional: §10.7 item 7 calls out that an easily-forgotten optional seam here
   * is the same defect class as the rejected `includeChildren?` (§0.4) — a
   * host that constructs a child Session and forgets to wire this would lose
   * the whole live activity/progress feed silently instead of a compile
   * error.
   */
  onProgress: (report: ChildProgressReport) => void;
  /**
   * DI clock for the progress throttle (CUT-S2 §10.7 item 3): defaults to
   * `Date.now`. Injected by tests for deterministic leading-edge 1000ms
   * boundary assertions; never used outside the progress-throttle path.
   */
  now?: () => number;
}

/** what a child's pending approval is about, for the parent-visible notice. */
export interface ChildApprovalAsk {
  toolName: string;
  subject: string;
}

/**
 * the tool name plus its one-line subject (file path or command),
 * capped to the wire limits of `ChildProgress{kind:"attention"}`.
 *
 * Review F3: a COMMAND subject rides through the parent-visible approval
 * notice, so it is scrubbed with the same `scrubApprovalText` the Sessions
 * API's approval summaries use (approval-summary.ts) — Bearer headers,
 * --password/-p-style flag values, token=/key=-style assignments and long
 * base64/hex-ish runs become `[redacted]`. Only the `command` key is
 * scrubbed: a file path identifies the ask and is not a credential (same
 * posture as `describeApproval`'s file-tool branch), while scrubbing it
 * anyway would redact long path SEGMENTS to uselessness. Whitespace and
 * newlines are collapsed to single spaces before the cap (review F4) so the
 * one-line wire field never carries raw line breaks.
 */
export function describeChildApprovalAsk(toolName: string, input: unknown): ChildApprovalAsk {
  let subject = "";
  let isCommand = false;
  if (input !== null && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    for (const key of ["file_path", "notebook_path", "path", "command"]) {
      const value = rec[key];
      if (typeof value === "string" && value !== "") {
        subject = value;
        isCommand = key === "command";
        break;
      }
    }
  }
  // Review F4: collapse BEFORE the cap (and before the scrub) — a multi-line
  // command's 160-char budget must hold 160 chars of CONTENT, not newlines
  // and indentation.
  const flat = subject.replace(/\s+/g, " ").trim();
  const shown = isCommand ? scrubApprovalText(flat) : flat;
  return { toolName: toolName.slice(0, 80) || "unknown", subject: shown.slice(0, 160) };
}

/**
 * Permission-tap for a child session's broker (CUT-S2 §0.8/§2.6.3): wraps
 * the `emit` closure an `IpcPermissionBroker` is constructed with (host/
 * index.ts's child branch does the wrapping, since that is where the
 * broker itself is built) so an "attention" signal reaches main — relayed
 * over `process.parentPort` as `ChildProgress{kind:"attention"}` — around
 * every permission ask: `true` right before a `permission_request` is
 * forwarded, `false` right before a `permission_settled` is. Every message
 * the broker ever emits (there are no other `HostToUiMessage` types an
 * `IpcPermissionBroker` produces) is forwarded to the wrapped `emit`
 * completely UNCHANGED — `onAttention` is a pure side effect that never
 * alters, drops, or reorders what the UI wire itself sees.
 */
export function tapChildPermissions(
  emit: (message: HostToUiMessage) => void,
  onAttention: (waiting: boolean, ask?: ChildApprovalAsk) => void,
): (message: HostToUiMessage) => void {
  return (message: HostToUiMessage): void => {
    if (message.type === "permission_request") {
      onAttention(true, describeChildApprovalAsk(message.toolName, message.input));
    } else if (message.type === "permission_settled") {
      onAttention(false);
    }
    emit(message);
  };
}

/**
 * Narrow persistence callback injected into Session (design §4.2): Session
 * persists session-meta patches (title on the first user message, mode on a
 * between-turns set_mode) WITHOUT ever receiving the whole PersistencePort.
 * Fire-and-forget for the turn paths — it must never throw into or block a
 * turn. A caller that needs the write to have LANDED (the Sessions API
 * `set_agent_title`, whose ack promises persistence) awaits the returned
 * promise instead; implementations therefore return the real write.
 */
export interface SessionPersistence {
  /**
   * `enginePreset` (cut §2(k).4) is deliberately its OWN field rather
   * than being smuggled through `mode`: a Codex preset id is not a core
   * PermissionMode, and the two vocabularies must not be conflated in the type
   * system even though they share the `mode` COLUMN in the session row (which
   * is a plain TEXT column — no migration, cut §2(k).4). The host maps it to
   * that column at the persistence boundary, where the cast is visible.
   */
  touch(patch: { title?: string; mode?: PermissionMode; model?: string; enginePreset?: string; codexFast?: boolean | null }): void | Promise<void>;
  /**
   * Writes a title whose caller must be able to CONFIRM it — the Sessions API
   * `set_agent_title` acknowledgement promises the next boot reads this title
   * back, so a failure has to reach that caller instead of dying in a log
   * line. Implementations REJECT when the write did not commit (a missing row,
   * a failed INSERT, a failed UPDATE). `touch` keeps its fail-soft posture: a
   * turn is never failed by its own title write. Absent = the seam is not
   * wired (tests, engines without a session row), and the write falls back to
   * `touch`.
   */
  commitTitle?(title: string): Promise<void>;
}

/**
 * the host's write-behind recorder for the persistent
 * per-step provider-usage audit. Fed from the SAME finish-capture
 * site that folds checkpointSessionTokens (engine gating, step identity and
 * reconnect-dedup context are shared), one call per completed core model
 * step. The SQLite PK (session_id, turn_id, step) + INSERT OR IGNORE make a
 * replayed/duplicate finish after a reconnect write nothing new.
 */
export interface ProviderUsageAudit {
  /**
   * Fire-and-forget, never blocks or fails the turn (write-behind, invariant 3).
   *
   * `finishedAt` is the instant the MODEL STEP finished, captured when its
   * finish event arrived — not when this call happens. A step with tool calls
   * is staged at finish and flushed only after the tools (and any approval)
   * complete, so a writer that prices by its own clock would bill a 03:59 UTC
   * step at the off-peak rate. Absent ⇒ the writer's own clock.
   */
  record(record: Omit<ProviderUsageRecord, "sessionId" | "createdAt">, finishedAt?: number, endpointSnapshot?: import("@anycode/core").UsageEndpointSnapshot): void;
  /**
   * cross-review finding 4: OPTIONAL drain of the write-behind
   * queue — resolves once every record() handed over so far has settled.
   * Awaited by shutdown() so a finish captured in the shutdown window cannot
   * fire an unbounded write against a database the host is about to close
   * (mirrors historySink.flush() in the same drain sequence). Absent (test
   * sinks, foreign boots) -> shutdown simply skips the drain.
   */
  flush?(): Promise<void>;
}

/** read side — the durable step list + honest totals for hydration. */
export interface ProviderUsageSummaryPort {
  summary(): Promise<{
    steps: ProviderUsageRecord[];
    totals: { generationTokensPerSecond?: number; input: number; output: number; total: number; stepsReported: number; stepsWithCache: number; costUsd?: number; cacheSavingsUsd?: number; unknownSavingsSteps?: number; priceBasisIds?: string[]; unpricedSteps?: number; subscriptionSteps?: number; subagentCostUsd?: number; subagentUnpriced?: number; subagentSubscription?: number; subagentIncludedInReportedCost?: boolean; subagentCount?: number } | null;
  }>;
}

/**
 * pure fold over the durable step list (host/index.ts
 * wires it behind the summary port; exported for unit tests). Sums ONLY
 * defined values (a NULL column is "provider did not report", never 0);
 * `stepsReported` counts steps with any token field, `stepsWithCache` counts
 * steps with `cachedInputTokens !== undefined`. An empty list is honestly
 * `{ steps: [], totals: null }`.
 */
export function summarizeProviderUsage(steps: ProviderUsageRecord[]): {
  steps: ProviderUsageRecord[];
  totals: { generationTokensPerSecond?: number; input: number; output: number; total: number; stepsReported: number; stepsWithCache: number; costUsd?: number; cacheSavingsUsd?: number; unknownSavingsSteps?: number; priceBasisIds?: string[]; unpricedSteps?: number; subscriptionSteps?: number; subagentCostUsd?: number; subagentUnpriced?: number; subagentSubscription?: number; subagentIncludedInReportedCost?: boolean; subagentCount?: number } | null;
} {
  if (steps.length === 0) {
    return { steps, totals: null };
  }
  let input = 0;
  let output = 0;
  let total = 0;
  let stepsReported = 0;
  let stepsWithCache = 0;
  for (const step of steps) {
    if (step.inputTokens !== undefined) input += step.inputTokens;
    if (step.outputTokens !== undefined) output += step.outputTokens;
    if (step.totalTokens !== undefined) total += step.totalTokens;
    if (
      step.inputTokens !== undefined ||
      step.cachedInputTokens !== undefined ||
      step.outputTokens !== undefined ||
      step.totalTokens !== undefined
    ) {
      stepsReported += 1;
    }
    if (step.cachedInputTokens !== undefined) {
      stepsWithCache += 1;
    }
  }
  const timed = steps.filter((step) => step.outputTokens !== undefined && Number.isFinite(step.outputTokens) && step.outputTokens >= 0 && step.generationDurationMs !== undefined && Number.isFinite(step.generationDurationMs) && step.generationDurationMs > 0);
  const generationTokensPerSecond = timed.length ? 1000 * timed.reduce((sum, step) => sum + step.outputTokens!, 0) / timed.reduce((sum, step) => sum + step.generationDurationMs!, 0) : undefined;
  const subscriptionSteps = steps.filter((step) => step.priceBasisId === "subscription").length;
  const priced = steps.filter((step) => step.costUsd !== undefined);
  const savings = steps.filter((step) => step.cacheSavingsUsd !== undefined);
  const costs = priced.length === 0 ? {} : {
    costUsd: priced.reduce((sum, step) => sum + step.costUsd!, 0),
    priceBasisIds: [...new Set(priced.flatMap((step) => step.priceBasisId === undefined ? [] : [step.priceBasisId]))],
    ...(savings.length ? { cacheSavingsUsd: savings.reduce((sum, step) => sum + step.cacheSavingsUsd!, 0) } : {}),

  };
  return { steps, totals: { input, output, total, stepsReported, stepsWithCache, ...(generationTokensPerSecond !== undefined ? { generationTokensPerSecond } : {}), ...costs, ...(steps.length > priced.length + subscriptionSteps ? { unpricedSteps: steps.length - priced.length - subscriptionSteps } : {}), ...(priced.length || subscriptionSteps ? { unknownSavingsSteps: steps.length - savings.length - subscriptionSteps } : {}), ...(subscriptionSteps ? { subscriptionSteps } : {}) } };
}

/** Runtime-owned services prepared together and installed only at commit. */
export interface SwitchRuntime {
  engine: SessionEngine;
  engineSettings?: EngineSettingsSeam;
  identity?: EngineSwitchIdentity;
  presentation?: Pick<SessionOptions, "shell" | "imageInputEnabled" | "imageFallbackAvailable" | "contextWindowAssumed" | "modelSettingsConnectionId"> & { pinnedConnection?: { connectionId: string; providerId: string } | null };
  backgroundChildren?: SessionOptions["backgroundChildren"];
  /** The background task manager the new runtime's tools start commands on (core); replaces the boot one on commit. */
  tasks?: SessionOptions["tasks"];
  onOrchestrateChanged?: SessionOptions["onOrchestrateChanged"];
  callbacks?: Pick<SessionOptions, "persistence" | "usageAudit" | "effortResolution" | "savePendingCoreSelection" | "saveTurnError" | "saveContextUsage" | "reportProviderHealth" | "reportProviderQuota" | "refineTitle" | "restoreHistoryAndTurnErrors" | "currentTurnErrorIds" | "compactionRecords" | "orchestratorRouteCheck" | "applyRecognizerConfig" | "checkpoints">;
}

export interface SessionOptions {
  /** Live check that the REPL tool is offered; gates the Code Mode user-turn reminder. */
  codeModeReminderActive?: () => boolean;
  outbound: Outbound;
  /** The host-selected agent runtime; Session never imports an external engine. */
  engine: SessionEngine;
  /** Prepare a replacement without changing session-owned services. */
  switchEngineFactory?: (engine: EngineId, model: string) => Promise<SessionEngine | SwitchRuntime>;
  engineSwitchCoordinator?: {
    generation: number;
    prepare(request: Extract<UiToHostMessage, { type: "engine_switch_request" }>): Promise<NonNullable<SessionOptions["switchEngineFactory"]>>;
    commit(requestId: string, identity: EngineSwitchIdentity): Promise<void>;
    abort(requestId: string): Promise<void>;
    retire(requestId: string): Promise<void>;
  };
  runtimeHistory?: RuntimeSessionHistory;
  /**
   * the engine's own model catalog + permission presets. Absent for
   * core (and for any engine without native controls) -> `set_engine_preset` is
   * a no-op, `set_model` keeps its legacy core path, and `host_ready.engine`
   * carries no `model`/`permissions` block.
   */
  engineSettings?: EngineSettingsSeam;
  broker: IpcPermissionBroker;
  /**
   * (2026-10-04 product defect) TEST SEAM: overrides the
   * close→denyAll grace window (see Session.reconnectGraceTimer). Absent ->
   * production default; ONLY tests inject a value to pin the expiry path
   * without real-time waits. Never read from the environment.
   */
  reconnectGraceMs?: number;
  /** Adapter for reading "after" snapshots (design §5). */
  fs: FileSystemPort;
  workspace: string;
  /** Stable project identity while workspace may be a relocated worktree. */
  projectRoot?: string;
  /** Persisted worktree identity, emitted before any resumed continuation. */
  worktree?: import("../shared/protocol.js").WorktreeProjection;
  /** Durable boot token set by a terminal transition. */
  continuationPending?: boolean;
  continuationMode?: "model" | "none";
  /** Durable one-shot created only by the chrome's direct Exit Worktree action. */
  worktreeExitNoticePending?: boolean;
  /** Clears that durable marker after the augmented input reaches a core model stream. */
  consumeWorktreeExitNotice?: () => Promise<void>;
  /** Called once after host_ready, before the resumed model segment starts. */
  onContinuationReady?: () => Promise<void>;
  /** Clears the durable continuation claim only after its segment completes. */
  onContinuationComplete?: () => Promise<void>;
  /** Durability-gated handoff to desktop main. */
  onWorkspaceTransition?: (
    transition: import("@anycode/core").WorkspaceTransition,
  ) => Promise<void>;
  /** Same host-owned port used by ExitWorktree; chrome exposes auto/keep only. */
  worktreeControl?: import("@anycode/core").WorktreeControlPort;
  model: string;
  /** Persistence session id, known at boot; echoed in host_ready (design §3.3). */
  sessionId: string;
  initialContextUsage?: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" };
  saveContextUsage?: (snapshot: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate"; engine: string; model: string } | null) => Promise<void>;
  /**
   * Boot snapshot of the persisted history (post-repair) for transcript
   * hydration of a resumed session; emitted as `session_history` on every
   * ui_ready (design §3.3). Empty for a fresh session -> no emission.
   */
  bootHistory?: ReturnType<SessionEngine["historyItems"]>;
  bootTurnErrors?: readonly TurnErrorRecord[];
  /**
   * Dev/automation-ONLY override for `SESSION_HISTORY_MAX_ITEMS` (
   * S4): a replay recording needs a long session hydrated in full. Resolved
   * ONCE in the composition root (`host/index.ts`, `resolveSessionHistoryMaxItems`)
   * from `ANYCODE_SESSION_HISTORY_MAX_ITEMS` — `Session` inspects no runtime
   * environment variables itself. Defaults to `SESSION_HISTORY_MAX_ITEMS` when absent.
   */
  historyMaxItems?: number;
  /** Whether the boot session already had a title -> skip title derivation (design §4.2). */
  hasTitle?: boolean;
  /**
   * GitHub #19: the persisted session title, supplied at host boot from the
   * actual `sessions.title` row. Re-asserted on every `ui_ready` so a renderer
   * reload rehydrates the visible tab title even when the original
   * `title_changed` event aged out of the replay ring (or a resumed host never
   * emitted one in this process). Nonblank only; `Untitled task` is never a
   * persisted title.
   */
  initialTitle?: string;
  /** Narrow persistence callback for title/mode patches (design §4.2). */
  persistence?: SessionPersistence;
  saveTurnError?: (record: TurnErrorRecord, input?: string) => Promise<void>;
  restoreHistoryAndTurnErrors?: (history: readonly HistoryItem[], errorIds?: readonly string[], runtimeBoundary?: import("@anycode/core").RuntimeCheckpointBoundary) => Promise<string[]>;
  currentTurnErrorIds?: () => Promise<string[]>;
  /**
   * GitHub #36: the durable presentation records of this session's compactions
   * (host/compaction-records.ts). Wired for the core boot, whose `compaction_end`
   * is the only one that can carry a summary/prompt/model. Absent (every test,
   * and the native-engine boots) -> compaction rows stay live-only, exactly as
   * before, and no wire field changes.
   */
  compactionRecords?: CompactionRecordSeam;
  /**
   * the persistent per-step provider-usage audit
   * (SQLite provider_usage, migration v19). Wired ONLY for the core engine's
   * boot (host/index.ts) — a foreign engine's usage arrives as cumulative
   * REPLACE snapshots, not per-step finishes, so mapping it would be
   * dishonest; those engines keep engine_session_tokens semantics. Absent
   * (every legacy test, codex/claude boots) -> the write-behind recorder,
   * the session_checkpoint.usageAudit hydration field and the
   * usage_audit_request reply are all inert, byte-identical.
   *
   * Append-only across rewinds (cross-review finding 2): the audit is a
   * SPEND LEDGER — the provider genuinely billed every audited step, so a
   * conversation-restoring rewind truncates history but deliberately never
   * these rows (the live counterpart, checkpointSessionTokens, IS rewound;
   * the two surfaces answer different questions by design). Post-rewind
   * totals therefore still include pre-rewind steps — honest spend.
   */
  usageAudit?: { sink: ProviderUsageAudit; summary: ProviderUsageSummaryPort };
  /**
   * Tier-2 LLM title refinement one-shot (Phase 4 slice 4.4-T, design

   * rather than read from `config.modelPort` directly so tests that don't pass
   * it (every pre-existing session/resume test, using ScriptedModelPort) never
   * see a refinement call consume one of their scripted steps. `host/index.ts`
   * wires the real implementation (`generateSessionTitle` + `config.modelPort`).
   */
  refineTitle?: (text: string) => Promise<string | null>;
  /**
   * The SAME `SessionPermissionRules` instance the caller wrapped into
   * `config.permissionEngine` (RuleAwarePermissionEngine) — Session adds a rule
   * to it on a `remember`ed allow (design §5, slice 2.2.3). Boot seeds it from
   * settings.json (host/boot.ts's `seedAlwaysAllowRules`); Session only ever
   * appends to it.
   */
  rules: SessionPermissionRules;
  /**
   * GitBridge seam (slice 5.7): the executor of the renderer's user-initiated
   * git commands. Absent in legacy tests -> a `git_command` falls into a no-op
   * (in production the bridge is always constructed — the boot gate is
   * unconditional). Session holds only the narrow `GitUiBridge` interface
   * (import type), mirroring the `SessionPersistence` narrow-seam posture (ruling

   */
  git?: GitUiBridge;
  /**
   * Shell (AnyCode chrome) capability projection (design §2(f)):
   * independent of the active engine's own tool capabilities. Absent (core,
   * and any engine that hasn't wired one) defaults every shell feature to
   * enabled -- byte-identical to the behavior, where a
   * user-initiated `git_command` mutation was gated on
   * `engine.capabilities.supportsGitMutations` (always `true` for `CoreEngine`).
   * That flag now describes ONLY the agent's own tool-mutation capability;
   * `shell.gitUserMutations` is the genuinely separate, host-computed gate
   * for the AnyCode-owned Review panel's user-initiated mutations (see the
   * `git_command` case in `route()` below). Echoed on `host_ready.shell`
   * ONLY alongside a present `engine` (never for core -- §3.2 contract).
   */
  shell?: ShellCapabilitiesProjection;
  /**
   * Background-task notice seam (slice 6.DP-2, 5.5-R2 host-half): drained at
   * the top of every ACCEPTED turn (strictly after the busy gate and the
   * raw-text title derivation, strictly before runTurn) and appended to the
   * turn input as a <system-reminder> block — the desktop's "next turn" seam,
   * mirroring cli/main.ts's REPL injection point byte-for-byte (the shared
   * withBackgroundTaskNotices). Absent in legacy tests -> turn input passes
   * through untouched (byte-identical to pre-6.DP-2).
   */
  tasks?: {
    drainNotices(): BackgroundTaskNotice[];
    list?(): BackgroundTaskSnapshot[];
    readOutput?(taskId: string): { snapshot: BackgroundTaskSnapshot; newOutput: string } | undefined;
    /** Non-consuming whole-buffer read: preferred over readOutput so the UI never advances the model's BashOutput cursor. */
    peekOutput?(taskId: string): { snapshot: BackgroundTaskSnapshot; output: string } | undefined;
    kill?(taskId: string): boolean;
    /** "a background task just started" registration: the panel and the deck learn of a start mid-turn. */
    onTaskStarted?(listener: (snapshot: BackgroundTaskSnapshot) => void): () => void;
    /**
     * "a background task just left running" registration.
     * Fires at the settle moment itself (finalize — natural exit, timeout,
     * kill, spawn error), NOT only at turn teardown, so an IDLE session's
     * task_list push (see the constructor subscription) reaches an
     * already-ui_ready renderer immediately. Optional (mirrors
     * `lsp.onStatusChange`/`backgroundChildren.onChange`): absent seam
     * (legacy tests/fakes) -> no live push, the turn-teardown push stands.
     */
    onTaskSettled?(listener: (notice: BackgroundTaskNotice) => void): () => void;
  };
  /**
   * slice 3 §2/§3: narrow read/cancel seam onto the host's own
   * detached-children registry (host/child-session-port.ts's `ChildSessionPort`,
   * core-engine-only — absent for a claude/codex-master boot, which never wires
   * `config.sessionSubagents` at all, spec §5). Mirrors the `tasks`/`lsp`
   * seams above: Session holds only this narrow interface, never the whole
   * port. `onChange` is optional-but-present here (host/index.ts always wires
   * it when this seam exists), mirroring `lsp.onStatusChange`'s live-push
   * discipline: a child admitting or reaching its terminal live-pushes an
   * updated `background_children` snapshot to an already-`ui_ready` renderer,
   * not just on the next reconnect. `cancelAll` backs slice 3 §3 (session
   * shutdown explicitly sweeping every live background child — see
   * `shutdown()` below); it is a distinct, explicit call, never a side effect
   * of `this.abort.abort()`.
   */
  backgroundChildren?: {
    list(): WireBackgroundChild[];
    cancel(childSessionId: string): boolean;
    cancelAll(): void;
    moveAgent?(spawnToolCallId: string): boolean;
    onChange?(listener: () => void): () => void;
  };
  /**
   * the supervisor idle-watchdog seam. Absent in every legacy/
   * test harness (and every child-session boot) -> the feature is entirely
   * off and every turn is byte-identical to pre-4181. When present, Session
   * feeds it exactly two signals, both already computed here for other
   * consumers: `noteTurnStarted` where `turn_started` is emitted in `runTurn`,
   * and `noteTurnSettled(lastPublicText)` in `acceptUserMessage`'s finally
   * teardown next to the ROOT `busy = false` branch — root sessions only,
   * never a child boot (a child is supervised by its parent's watchdog, it
   * never supervises anything itself). The watchdog object itself (thresholds,
   * marker list, live-children feed, delivery) is host/index.ts's business,
   * exactly like every other narrow seam on this options bag.
   */
  supervisorIdle?: {
    /** The turn settled; `lastPublicText` is the turn's final assistant text. */
    noteTurnSettled(lastPublicText: string): void;
    /** A new turn started — the supervisor woke on its own. */
    noteTurnStarted(): void;
  };
  /**
   * §3.6: the orchestrator-route turn-start check. Called at
   * turn accept (before busy=true) ONLY while orchestrate is on and
   * roles.orchestrator.primary targets the tab's ACTIVE connection: the host
   * checks the entry's health and, when it is unhealthy and a healthy
   * fallback exists, returns the model selection and engine_notice line.
   * Null/undefined return => no notice, no switch. Absent seam (legacy tests) => byte-identical turns.
   */
  orchestratorRouteCheck?: () => string | { notice: string; model: string; effort?: ReasoningEffort } | undefined;
  /**
   * §3.7: host callback fired on every orchestrate TRANSITION
   * (after the mode switch + ack emit). The host copies the flag onto the
   * AgentLoopConfig (`config.orchestrate`), which the loop threads into the
   * dispatch context and the dispatcher into every ToolContext — the Agent
   * tool reads it for orchestrate default-detach (§3.3). Absent (legacy
   * tests) => the loop flag never flips; the tab simply runs without the
   * detach default.
   */
  onOrchestrateChanged?: (enabled: boolean) => void;
  /**
   * Renderer Panels sub-slice A: narrow read-only LSP status seam. Slice
   * P7.25/F3 adds an optional `onStatusChange` subscription so the host can
   * live-push `lsp_status` on every server state transition (coalesced upstream
   * in LspManager). Returns an unsubscribe fn; absent -> pull-only (legacy
   * tests/harness stay byte-identical, no live push).
   */
  lsp?: {
    status(): LspServerStatus[];
    onStatusChange?(listener: () => void): () => void;
    /** Environment menu Restart; absent seam → no-op */
    restart?(): void;
  };
  /** Renderer Panels sub-slice B: static command-hook config list seam. */
  hooksList?: { list(): readonly CommandHookDeclaration[]; configError?: string };
  /**
   * the pending workspace-trust prompt for this host, or undefined
   * when the folder is decided. Re-sent on every ui_ready while pending so a
   * reloaded renderer always sees the question. Absent seam = no prompt.
   */
  workspaceTrustRequired?: () => HostToUiMessage | undefined;
  /**

   * telemetry + repo-map status seam, mirroring the `lsp` seam above. Absent
   * in legacy tests/harness -> `pushEnvStatus` is a no-op (zero new
   * `env_status` messages — byte-identical to pre-P7.8 for every caller that
   * doesn't wire this).
   */
  envStatus?: {
    telemetry(): TelemetryStatus | null;
    repoMap(): WireEnvStatus["repoMap"];
    /**
     * Codex-P2 fix (slice P7.8): waits for in-flight telemetry appends to
     * settle before the teardown push reads `written`/`dropped`, so the
     * panel reflects the turn that just finished rather than the previous
     * one. Optional -> absent seam / legacy harness stays a no-op.
     */
    flushTelemetry?(): Promise<void>;
  };
  /**
   * Slice P7.26/R2 (design §2.1): narrow read-only + rewind checkpoint seam,
   * mirroring the `tasks`/`lsp` seams above. Structurally satisfied by the
   * `ShadowGitCheckpoints` service R1 already builds (host passes the SAME
   * instance it threads into config.checkpoints). Absent seam (legacy tests / no
   * runBinary) -> `checkpoint_list` replies `{checkpoints:[]}` and a
   * `rewind_request` replies `{ok:false, reason:"checkpoints unavailable"}`
   * (fail-closed, DoD-5). The service never touches live history — Session owns
   * `loop.history.replaceAll` on a conversation restore (CLI-mirror).
   */
  checkpoints?: {
    list(opts?: { limit?: number }): Promise<CheckpointMeta[]>;
    rewind(
      id: string,
      opts: {
        scope: RewindScope;
        currentHistory: readonly HistoryItem[];
        /** GitHub #36: boundary for the pre-rewind safety checkpoint (absent = no records to judge). */
        compactionSeq?: number;
        turnErrorIds?: readonly string[];
      },
    ): Promise<RewindResult>;
  };
  /** Multimodal send-path capability gate, mirroring the CLI image staging guard. */
  imageInputEnabled?: () => boolean;
  /**
   * slice C (plan §1.3/§3/§4): live verdict for the vision fallback —
   * true exactly when a recognizer endpoint is currently configured for this
   * session, independent of `imageInputEnabled` above (a blind model can
   * still accept an attachment through the fallback). Re-evaluated per call,
   * same discipline as `imageInputEnabled`. Absent (codex/claude engine
   * boots, and every pre-existing test) is the fail-closed default — no
   * fallback — so the turn-accept gate below stays byte-identical to
   * wherever this seam is not wired.
   */
  imageFallbackAvailable?: () => boolean;
  /**
   * true while the active model's context window is the assumed
   * unknown-model fallback (not catalog, not an explicit override). Re-read per
   * emit (host_ready / model_changed). Absent (codex/claude, legacy tests) ->
   * the wire field is omitted and the UI shows no hint.
   */
  contextWindowAssumed?: () => boolean;
  modelSettingsConnectionId?: string | null;
  /**
   * slice C (plan §1.3): host-owned commit for a live recognizer-
   * config push (main's RecognizerConfigChanged, E1). Session's own
   * `applyRecognizerConfig` public method decides WHEN to call this (now, if
   * idle; deferred to the next busy->idle boundary, last-value-wins,
   * otherwise) — this callback decides HOW: swap the resolved
   * `RecognizerEndpoint`, (de)register InspectImage, and recompose the
   * system prompt when its registration actually changed (host/index.ts).
   * Absent (codex/claude engine boots, and every pre-existing test) makes
   * `applyRecognizerConfig` a no-op — the plan's "codex/claude NOT affected
   * (the closure is not installed)".
   */
  applyRecognizerConfig?: (endpoint: RecognizerEndpoint | null) => void;
  /**
   * W11: reports a real request outcome for the connection this session
   * is pinned to (a runtime auth failure, rate limit, network/server error, or a
   * successful generation) so main can classify + persist advisory connection
   * health. `code` mirrors core's `ProviderFailureCode` (provider/failure.ts) as
   * a plain string — the SAME classification `classifyProviderFailure` already
   * attached to the event's `safe` field (never reclassified here). Host/index.ts
   * wires this ONLY for the core engine (Codex owns its own account, outside the
   * core provider catalog) by posting a `ProviderHealthEvent` on parentPort; main
   * (tabs.ts) resolves the CALLER's pinned connectionId, so Session itself stays
   * connection-agnostic. Absent in every legacy test -> a silent no-op.
   */
  reportProviderHealth?: (event: { kind: "success" } | { kind: "failure"; code: string }) => void;
  /**
   * (follow-up): reports the PRIMARY window of a
   * provider-reported quota observation (`provider_quota` ModelStreamEvent —
   * response-header quota, parsed by core's provider/quota.ts) so MAIN can
   * persist it onto the tab's pinned connection (`lastQuota`, throttled
   * sparse write under the settings lock — main/connection-quota.ts). Same
   * custody shape as `reportProviderHealth` above: host/index.ts wires this
   * ONLY for the core engine, main (tabs.ts) resolves the CALLER's pinned
   * connectionId, Session itself stays connection-agnostic, and absent in
   * every legacy test the observer is a silent no-op. The renderer gets the
   * live value through the agent-event stream itself; this side channel
   * exists purely for the durable write (main is the sole settings writer).
   */
  reportProviderQuota?: (quota: {
    family?: string;
    usedPercent: number;
    windowDurationMins?: number;
    resetsAt?: number;
  }, source: string) => void;
  /** Capability gate: false for a known catalog model without reasoning support. */
  reasoningSupported?: boolean;
  /** Effort levels the boot model supports (for the UI selector + set_reasoning_effort validation). */
  availableEffortLevels?: ReasoningEffort[];
  bootEffortAdjustment?: { from: ReasoningEffort; to: ReasoningEffort };
  /**
   * Core's own effort resolution, for the models `sessionEffortState()` has to
   * describe (host/index.ts threads `resolveEffortLevels` +
   * `resolveReasoningEffort`, the identical rules core applies). Needed because
   * `availableEffortLevels` describes ONE model: a queued `set_model` and a
   * selected tier the new model does not support must both be answered for the
   * SELECTED model, not the running one. Absent in legacy tests -> the declared
   * vocabulary is taken at face value.
   */
  effortResolution?: {
    /** `resolveEffortLevels(model)` — undefined when the model has no reasoning support. */
    levels(model: string): ReasoningEffort[] | undefined;
    /** `resolveReasoningEffort(model, tier)` — what the engine would actually send, if anything. */
    effective(model: string, tier: ReasoningEffort | undefined, vocabulary?: { levels: ReasoningEffort[] | undefined }): ReasoningEffort | undefined;
    withRouteSnapshot?<T>(read: () => T): T;
  };
  savePendingCoreSelection?(choice: { model?: string; effort?: ReasoningEffort; sourceModel?: string } | null): void;
  preserveStoredCoreSelection?(): boolean;
  /**
   * Slice P7.15 (F14): the user-selected effort tier at boot (mirror of the CLI's
   * selectedReasoningEffort seed). Tracked across a model switch so switching to
   * a non-reasoning model and back restores the tier. set_reasoning_effort keeps
   * it in sync. Defaults to the resolved boot effort (or "off").
   */
  selectedEffort?: ReasoningEffort;
  /**
   * Slice P7.15 (F14, design §2.1): mid-session model-switch callback (mirror of
   * the CLI's deps.model.set). Runs the host-side re-budget recipe — setPort,
   * systemPromptEnv.modelId, context window / maxOutput / effort re-resolution,
   * repo-map re-render, loop.setContextWindow, touchSession — and returns the
   * re-resolved effort state for the `model_changed` emit. Absent in legacy
   * tests -> `set_model` is a silent no-op (no switch factory available).
   */
  /**
   * Turn-end auto-open signal (night-track wave-1 cut §1(a)/§2.3,
   * 96-E): posts a `PreviewArtifactsMessage` over the host<->main control
   * plane (`process.parentPort`, wired by host/index.ts mirroring
   * `sendPreviewRequest`/`sendCredentialRequest`) once per turn teardown, iff
   * the PreviewArtifactCollector captured at least one qualifying Write/Edit
   * this turn. Absent in every legacy test -> the collector still runs (zero
   * cost) but nothing is ever posted.
   */
  postPreviewArtifacts?: (paths: string[]) => void;
  /**
   * CUT-S2 §2.6.3: present ONLY for a child-mode host (host/index.ts's
   * child branch). Absent -> every child-only branch below is inert and this
   * Session is byte-identical to the pre-S2 root session (every legacy test
   * omits this field).
   */
  child?: ChildSessionOptions;
  /**
   * slice 2: the host-side pending-report queue seam
   * (child-report-queue.ts's `ChildReportQueue`, wired only where a
   * `sessionSubagents` port was also wired — host/index.ts, always the ROOT
   * engine construction site, never a child-mode one, mirroring the
   * non-recursion lock on `config.sessionSubagents` itself). Absent in every
   * legacy test/child-mode Session -> `ui_ready` and `child_report_ack` are
   * both silent no-ops for this concern, byte-identical to pre-slice-2.
   */
  pendingChildReports?: PendingChildReportsOptions;
  /**
   * the ONLY telemetry seam a foreign-engine (codex/claude) boot
   * has — those engines wrap their own CLI protocol and never instantiate
   * AgentLoop, so `AgentLoopConfig.eventTap` (the core path's telemetry
   * attachment point, records.ts's `buildTelemetryTap`) is physically
   * unreachable for them. Called for EVERY event `runTurn` observes,
   * including a `continueTurn` resumption (same for-await loop below) —
   * wrapped in try/catch so a throwing tap can never break a turn, mirroring
   * the observer contract AgentLoop's own eventTap already holds
   * (agent-loop.ts ~:455).
   *
   * INVARIANT — never pass this on the core-path boot: `boot()`'s core
   * branch (host/index.ts) already taps AgentLoopConfig.eventTap for every
   * AgentEvent the loop produces; passing BOTH here and there would record
   * every event twice into the same session file. Only `bootCodexSession`/
   * `bootClaudeSession` may wire this option — see the comment at their two
   * `new Session({...})` call sites.
   */
  eventTap?: (event: AgentEvent) => void;
  observeFileActivity?: (event: AgentEvent) => void;
}

/**
 * slice 2: Session's own narrow view of the host's pending
 * detached-child-report queue — mirrors the `SessionPersistence`/`tasks`/`lsp`
 * seam posture (a small closure-based interface, not the whole queue object)
 * so Session never needs to import `child-report-queue.ts` itself.
 */
export interface PendingChildReportsOptions {
  /**
   * Re-sends every still-unacknowledged detached-child report to the
   * (re)attached renderer. Called on every `ui_ready`, right after
   * `outbound.replay()` — the SAME "a fresh connect gets the full picture"
   * discipline every other post-ui_ready push in this class already follows
   * (session_history, git snapshot, lsp status, hooks list).
   */
  resendAll: () => void;
  /** Clears one report the renderer has confirmed it enqueued (wire: `child_report_ack.id`). */
  ack: (id: string) => void;
}

/** asks that need a human reading or typing stay in AnyCode. */
function isAnswerableApproval(toolName: string): boolean {
  return toolName !== "ExitPlanMode" && toolName !== "AskUserQuestion";
}

const readSessionEventsSchema = z.object({
  sessionId: z.string().optional(),
  cursor: z.string().max(200).optional(),
  tail: z.boolean().optional(),
  waitMs: z.number().int().min(0).max(25000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();

const answerApprovalSchema = z.object({
  approvalId: z.string().min(1).max(100),
  decision: z.enum(["allow", "deny"]),
}).strict();

export class Session {
  private readonly presentationJournal: PresentationJournal;
  private readonly detachedCardStates = new Map<string, { start?: WireAgentEvent; startInRing?: boolean; latest?: WireAgentEvent; finished: boolean }>();
  private readonly claudeBackgroundTasks = new Map<string, Extract<WireAgentEvent, { type: "claude_background_task" }>>();
  /** Latest background-agent count of the engine (Claude CLI today); replayed as a single event, never as history. */
  private engineBackgroundAgentCount = 0;
  /** The agents of the last reported count that wait on their own background command; replayed with it. */
  private engineBackgroundAgentWaiting: NonNullable<Extract<AgentEvent, { type: "engine_background_agents" }>["waiting"]> = [];
  private claudeTurnPreview: { turnId: string; event: Extract<WireAgentEvent, { type: "claude_turn_preview" }> } | null = null;
  private readonly outbound: Outbound;
  /**
   * NOT readonly — the engine_swap_request handler re-assigns
   * this between turns (old engine disposed only after the replacement is
   * live). Every reader goes through `this.engine` live, so a swap
   * re-projects host_ready/engine notices correctly by construction.
   */
  private engine: SessionEngine;
  /**
   * Builds the replacement engine for engine_switch_request.
   * Injected by the composition root; absent -> the message is refused with
   * reason "engine switch is not available in this host".
   */
  private readonly engineSwitchCoordinator: SessionOptions["engineSwitchCoordinator"];
  private readonly runtimeHistory: SessionOptions["runtimeHistory"];
  private runtimeHydrationSequence = 0;
  private runtimeHydration: Promise<void> | null = null;
  private readonly runtimeHydrationInbound: {raw:unknown; generation:string | null}[] = [];
  private readonly engineSwitchRequestIds = new Set<string>();
  private readonly switchEngineFactory: ((engine: EngineId, model: string) => Promise<SessionEngine | SwitchRuntime>) | undefined;
  /**
   * engine-native model/preset controls; undefined -> the engine has
   * none. NOT readonly — a successful engine swap resets this to
   * undefined (the new engine's settings seam needs per-engine re-bootstrapping,
   * §7 Q2 follow-up); host_ready then legally omits the engine.model block.
   */
  private engineSettings: EngineSettingsSeam | undefined;
  /** Releases the `onSettingsApplied` subscription at shutdown (no push-after-dispose). */
  private engineSettingsUnsubscribe: (() => void) | undefined;
  /**
   * one-shot import prompt for the FIRST turn after an engine
   * switch. runTurn consumes it by PREPENDING it to the user's own turn input
   * for exactly that one engine call.
   */
  private engineSwitchImportPending: { prompt: string } | null = null;
  /** set once an engine_switch_request succeeded (freezes the core ui_ready history rebuild). */
  private engineSwitched = false;
  /**
   * cross-review: the canonical transcript carried across the
   * LAST successful switch. A switched-to engine's live history holds only its
   * OWN post-switch items, so the next switch prepends this instead of
   * re-reading (and losing) everything that came before.
   */
  private readonly switchBoundaries: Extract<HostToUiMessage, { type: "agent_event" }>[] = [];
  private switchedPin: { connectionId: string; providerId: string } | null = null;
  private switchCarriedHistory: readonly HistoryItem[] = [];
  private readonly broker: IpcPermissionBroker;
  private readonly fs: FileSystemPort;
  private readonly workspace: string;
  private readonly projectRoot: string;
  private readonly worktree: import("../shared/protocol.js").WorktreeProjection | undefined;
  private continuationPending: boolean;
  private readonly continuationMode: "model" | "none";
  private worktreeExitNoticePending: boolean;
  private readonly consumeWorktreeExitNotice: (() => Promise<void>) | undefined;
  private readonly onContinuationReady: (() => Promise<void>) | undefined;
  private readonly onContinuationComplete: (() => Promise<void>) | undefined;
  private readonly onWorkspaceTransition: SessionOptions["onWorkspaceTransition"];
  private readonly worktreeControl: SessionOptions["worktreeControl"];
  /** W11: undefined for Codex / every legacy test -> no-op. */
  private reportProviderHealth: SessionOptions["reportProviderHealth"];
  private reportProviderQuota: SessionOptions["reportProviderQuota"];
  // Slice P7.15 (F14): mutable — a mid-session set_model updates the live model.
  private model: string;
  private readonly sessionId: string;
  private persistence: SessionPersistence | undefined;
  private saveTurnError: SessionOptions["saveTurnError"];
  private bootTurnErrors: readonly TurnErrorRecord[];
  private restoreHistoryAndTurnErrors: SessionOptions["restoreHistoryAndTurnErrors"];
  private currentTurnErrorIds: SessionOptions["currentTurnErrorIds"];
  /** GitHub #36: durable compaction rows; see SessionOptions.compactionRecords. */
  private compactionRecords: CompactionRecordSeam | undefined;
  /**
   * The trigger of the compaction currently in flight, captured from its
   * `compaction_start` (the `compaction_end` event does not repeat it). Null
   * between compactions, so a record never borrows a neighbouring trigger.
   */
  private compactionTrigger: "auto" | "manual" | null = null;
  /** see SessionOptions.usageAudit's own doc. */
  private usageAudit: SessionOptions["usageAudit"];
  private readonly rules: SessionPermissionRules;
  private readonly git: GitUiBridge | undefined;
  /** Design §2(f): shell capability projection; undefined -> every shell feature defaults to enabled. */
  private shell: ShellCapabilitiesProjection | undefined;
  private tasks: SessionOptions["tasks"];
  /** the renderer's own read cursor per background task (see pushTaskOutput). */
  private readonly uiTaskOutputCursors = new Map<string, number>();
  /** slice 3 §2/§3: see SessionOptions.backgroundChildren's own doc. */
  private backgroundChildren: SessionOptions["backgroundChildren"];
  private readonly codeModeReminderActive: SessionOptions["codeModeReminderActive"];
  /** §3.7: host callback on every orchestrate transition (loop-config copy). */
  private onOrchestrateChanged: SessionOptions["onOrchestrateChanged"];
  /** §3.6: turn-start orchestrator-route health check (host-owned health cache). */
  private orchestratorRouteCheck: SessionOptions["orchestratorRouteCheck"];  /** see SessionOptions.supervisorIdle's own doc. */
  private readonly supervisorIdle: SessionOptions["supervisorIdle"];
  /**
   * the latest turn's final assistant text, captured in
   * runTurn's recordResult so the acceptUserMessage teardown can hand it to
   * the supervisor idle-watchdog without a runTurn signature change.
   */
  private lastTurnPublicText: string | undefined;
  private readonly lsp: SessionOptions["lsp"];
  private readonly hooksList: SessionOptions["hooksList"];
  private readonly workspaceTrustRequired: SessionOptions["workspaceTrustRequired"];
  private readonly envStatus: SessionOptions["envStatus"];
  /** Slice P7.26/R2: rewind/list seam (undefined -> checkpoints disabled, fail-closed). */
  private checkpoints: SessionOptions["checkpoints"];
  private imageInputEnabled: (() => boolean) | undefined;
  /** slice C: see SessionOptions.imageFallbackAvailable's own doc. */
  private imageFallbackAvailable: (() => boolean) | undefined;
  private contextWindowAssumed: (() => boolean) | undefined;
  private modelSettingsConnectionId: string | null | undefined;
  /** slice C: see SessionOptions.applyRecognizerConfig's own doc. */
  private applyRecognizerConfigImpl: ((endpoint: RecognizerEndpoint | null) => void) | undefined;
  /**
   * slice C (plan §1.3): the last recognizer-config push received
   * while `busy` — last-value-wins, applied at the very next busy->idle
   * boundary. `undefined` means nothing is pending (the initial state, and
   * the state right after a commit); wrapped in an object so `{endpoint:
   * null}` (an explicit disable) is distinguishable from "nothing pending".
   */
  private pendingRecognizerConfig: { endpoint: RecognizerEndpoint | null } | undefined;
  private refineTitle: ((text: string) => Promise<string | null>) | undefined;
  // Slice P7.15 (F14): mutable — re-resolved per new model on a set_model switch.
  private reasoningSupported: boolean;
  private availableEffortLevels: ReasoningEffort[] | undefined;
  private bootEffortAdjustment: { from: ReasoningEffort; to: ReasoningEffort } | undefined;
  private effortResolution: SessionOptions["effortResolution"];
  private savePendingCoreSelection: SessionOptions["savePendingCoreSelection"];
  private preserveStoredCoreSelection: SessionOptions["preserveStoredCoreSelection"];
  /** Slice P7.15 (F14): the user-selected effort tier, persisted across a model switch. */
  private selectedEffort: ReasoningEffort;
  /**
   * a CORE-engine `set_model` / `set_reasoning_effort` that
   * arrived while a turn was running. The running turn keeps the model it
   * started with — the pick is queued here (last-value-wins per axis) and
   * applied at the turn boundary, so it rides the NEXT turn and never races
   * the running turn's model calls. `undefined` = nothing queued (the initial
   * state and the state right after every apply/clear).
   */
  private pendingModel: string | undefined;
  private pendingEffort: ReasoningEffort | undefined;
  private pendingModelRequestId: string | undefined;
  private pendingEffortRequestId: string | undefined;
  private pendingEngineEffort: { effort: string; model: string; seam: EngineSettingsSeam; engine: SessionEngine } | undefined;
  private pendingEnginePreset: { id: string; seam: EngineSettingsSeam; engine: SessionEngine } | undefined;
  private pendingEngineFast: { fast: boolean; model: string; seam: EngineSettingsSeam; engine: SessionEngine } | undefined;
  private inFlightEngineEffort: typeof this.pendingEngineEffort;
  private settingsBarrier: Promise<void> = Promise.resolve();
  private settingsBarrierActive = false;
  private settingsGeneration = 0;

  /**
   * Prebuilt `session_history` payload (mapping + 500-cap applied once at
   * construction), re-sent verbatim on every ui_ready; null when the boot
   * history was empty (fresh session — nothing to hydrate). Slice P7.26/R2
   * (drift-flag-1): mutable — a conversation-restoring rewind REBUILDS this from
   * the truncated `loop.history.items` so a renderer re-handshake after a rewind
   * rehydrates the rewound-away transcript, not the dead pre-rewind one.
   */
  private sessionHistory: { items: WireHistoryItem[]; truncated: boolean } | null;

  /**
   * Resolved cap for `sessionHistory` (S4): `options.historyMaxItems`
   * when the composition root supplied a dev/automation override, else
   * `SESSION_HISTORY_MAX_ITEMS`. Read by every `buildSessionHistory` call
   * (boot and post-rewind rebuild) so the two stay in lockstep.
   */
  private readonly historyMaxItems: number;

  /** Set once the session has a title (from boot meta or the first user message) — title is derived exactly once. */
  private titleSet: boolean;

  /**
   * GitHub #19: the current authoritative title (persisted boot title, then
   * the latest heuristic/refined title). Re-asserted on every ui_ready via
   * `title_changed`; undefined until a title exists.
   */
  private currentTitle: string | undefined;

  /**
   * The raw text of the user message the heuristic just titled, held until the
   * first turn's teardown so the tier-2 refinement can run over it exactly
   * once (Phase 4 slice 4.4-T, design §3). Null whenever there is nothing
   * pending: before the heuristic ever fires, and again immediately after the
   * refinement attempt consumes it — so a later turn can never re-trigger it.
   */
  private pendingTitleRefineText: string | null = null;
  private agentTitlePinned = false;

  /** Target file paths captured on tool_execution_start, consumed by the "after" snapshot. */
  private readonly snapshotPaths = new Map<string, string>();

  /** Turn-scoped auto-open collector (cut §1(a), 96-E) — drained at every turn teardown. */
  private readonly previewArtifacts = new PreviewArtifactCollector();
  /** Injected turn-end poster; undefined in legacy tests -> the collector still runs, nothing is ever sent. */
  private readonly sendPreviewArtifacts: SessionOptions["postPreviewArtifacts"];

  private busyValue = false;
  private activityListener?: (state: SessionActivityState, snapshot?: SessionActivitySnapshot) => void;
  private readonly networkWaitState = new NetworkWaitState();
  private lastProviderActivityAt: number | null = null;
  private permissionModeListener?: (mode: PermissionMode, engine: EngineId) => void;
  private orchestrateListener?: (enabled: boolean, engine: EngineId) => void;
  /** Host control-plane authority, independent of renderer connect/replay. */
  observePermissionMode(listener: (mode: PermissionMode, engine: EngineId) => void, orchestrateListener?: (enabled: boolean, engine: EngineId) => void): void {
    this.permissionModeListener = listener;
    this.orchestrateListener = orchestrateListener;
    this.publishPermissionAuthority();
  }
  /**
   * True while a native root must hold no peer authority: the restore is still
   * in progress, the orchestration state is quarantined (posture, controller or
   * the engine's own runtime), or the engine has not yet verified its preset (a
   * resumed Claude session's persisted preset is provisional until its first
   * init). The host bridge and the published report share this.
   */
  peerAuthorityClosed(): boolean {
    if (this.engine.id === "core") return false;
    if (this.orchestrationPosture !== "stable" || this.orchestrationController?.state.status === "quarantined") return true;
    if (this.engineSettings?.runtimeQuarantined?.() === true) return true;
    return this.engineSettings?.presetVerified?.() === false;
  }
  /**
   * The Core-equivalent authority a peer caller holds. Core reports its live
   * mode; a native engine's own display mode is not authority, so it reports
   * the mapped preset (narrower of applied and pending). Fails closed (plan)
   * whenever `peerAuthorityClosed()` holds.
   */
  private peerAuthorityMode(): PermissionMode {
    const engine = this.engine;
    if (engine.id === "core") return engine.mode();
    if (engine.id === "acp") return "plan";
    if (this.engineSettings === undefined || this.peerAuthorityClosed()) return "plan";
    return nativePeerAuthorityMode(engine.id, this.engineSettings.snapshot().activePresetId, this.engineSettings.pendingSnapshot?.()?.activePresetId);
  }
  private publishPermissionAuthority(): void {
    const engine = this.engine.id;
    this.permissionModeListener?.(this.peerAuthorityMode(), engine);
    this.orchestrateListener?.(this.peerAuthorityClosed() ? false : this.orchestrate, engine);
  }
  /** Posture changes that only matter to a native root; Core's authority is its live mode. */
  private republishNativeAuthority(): void {
    if (this.engine.id !== "core") this.publishPermissionAuthority();
  }
  private get busy(): boolean { return this.busyValue; }
  private set busy(value: boolean) {
    this.busyValue = value;
    this.publishActivity();
  }
  private publishActivity(): void {
    this.activityListener?.(this.communicationState(), this.activitySnapshot());
  }
  observeActivity(listener: (state: SessionActivityState, snapshot?: SessionActivitySnapshot) => void): void {
    this.activityListener = listener;
    this.publishActivity();
  }
  /**
   * §2.2/§3.7: per-session orchestrate flag — a TAB-level state,
   * never a PermissionMode. Enabling it (a) switches the mode to `plan` (the
   * orchestrator's own tools become read-only via the existing engine), (b)
   * sets this flag, (c) replaces the plan-mode reminder with the orchestrate
   * reminder. `preOrchestrateMode` remembers the mode the user had before, so
   * a disable restores it and child spawns keep running under it (A1).
   */
  private orchestrate = false;
  // Dormant foundation: no production transition sets this field yet.
  // Activation requires renderer posture handling and a reviewed admission
  // ledger; tests inject it to exercise the real Session boundaries.
  private orchestrationPosture: "stable" | "transitioning" | "quarantined" = "stable";
  private orchestrationController?: OrchestrationController;
  private orchestrationAdmission?: OrchestrationAdmission;
  private postureBlocked(includeAdmission = true): boolean {
    const state = this.orchestrationController?.state.status;
    return this.orchestrationPosture !== "stable" || state === "transitioning" || state === "quarantined" || (includeAdmission && this.orchestrationAdmission?.locked === true);
  }
  /** The mode the user had BEFORE orchestrate was enabled; null while off. */
  private preOrchestrateMode: PermissionMode | null = null;
  /** Permanent source-host latch once a durable relocation handoff begins. */
  private relocating = false;
  private abort: AbortController | null = null;
  private turnId: string | null = null;
  private latestTurnId: string | null = null;
  private lastNativeTurnId: string | null = null;
  private nativeUsageStep = 0;
  /** Epoch ms the live turn began (host clock) — rides every turn_started, including the per-connect re-assertion. */
  private turnStartedAt: number | undefined = undefined;
  /**
   * the CURRENT outer turn's pending prompt, recorded by
   * `acceptUserMessage` the moment a turn is admitted (BEFORE runTurn) and
   * cleared on EVERY terminal boundary of that turn: the turn's own teardown
   * (finally), any pre-append refusal (unsupported_images / busy / not_ready
   * rejects below), cancel, shutdown, rewind success (the turn never
   * happened), and BEFORE a continuation or a new turn's first turn_start.
   * Owner-checked by turnId+requestId so a stale older child finalizer can
   * never clear a newer turn's prompt. Emits `pending_prompt` (sendDirect —
   * regenerated per ui_ready, never ring-buffered) so a reconnecting
   * renderer can render the in-flight prompt bubble ONLY while its turn is
   * genuinely live and no durable user item (turnId, step 0) exists yet.
   */
  private pendingPrompt: { turnId: string; requestId: string; text: string; images?: ImageAttachment[] } | null = null;
  /**
   * the CURRENT outer turn's inner request ordinal (core's
   * `turn_start.turn`, 1-based, reset per outer turn). Maintained inside
   * runTurn's event loop; undefined outside a turn / for foreign engines.
   */
  private currentStep: number | undefined;
  private currentAttempt = 0;
  /**
   * `stream_retry` events observed for the CURRENT
   * core step — the transport-retry count the usage audit row for that step
   * carries (a step with no retry records 0). Reset beside `currentStep`
   * (turn start/teardown) and after each audit record (per-step scope).
   */
  private finishRetries = 0;
  /**
   * cross-review: the PROVISIONAL audit row for the current
   * core step — the finish capture stages it here instead of writing it
   * through, because a stall-retried step can emit TWO finishes for one
   * (turnId, step): the port re-yields the ABANDONED attempt's finish
   * verbatim before `stream_retry` + replay, and the agent loop bills only
   * the winner (`usage = {}` reset on stream_retry, agent-loop.ts). The
   * abandoned finish's slot is DISCARDED here on stream_retry too, so the
   * sink sees exactly one row per step: the last (winning) attempt's usage
   * with the step's full retry count. Flush (stage-through to the sink)
   * happens when the step is CERTAIN — its turn_end arrives, the turn ends
   * without one (abort/error boundary: the loop's `usage = {}` reset only
   * ever fires on stream_retry, so a finish already staged is the step's
   * honest record even then), or the Session tears down / shuts down.
   * Reconnect-safe: the SQLite PK (session_id, turn_id, step) + INSERT OR
   * IGNORE make a replayed finish after a flush a storage no-op.
   */
  private pendingUsageAuditRow: (Omit<ProviderUsageRecord, "sessionId" | "createdAt"> & { finishedAt: number; endpointSnapshot?: import("@anycode/core").UsageEndpointSnapshot }) | null = null;
  /**
   * the last audit summary the hydration path has
   * read (pushSessionCheckpoint is sync; the summary port is async, so the
   * ui_ready cascade kicks the read and re-pushes when it lands). Null
   * before the first read (the checkpoint then ships without usageAudit
   * when the summary hasn't landed yet — additive-optional field).
   */
  private lastUsageSummary: Awaited<ReturnType<ProviderUsageSummaryPort["summary"]>> | null = null;
  /**
   * the live outer turn's requestId (pair with this.turnId), kept
   * only while the turn is in flight — the ui_ready cascade re-asserts
   * `turn_started` as sendDirect handshake meta so a reconnecting renderer
   * opens the turn even when the ring's buffered copy has been evicted.
   */
  private lastTurnRequest: { requestId: string; turnId: string } | undefined;
  /**
   * control/accounting checkpoint: cumulative session token totals,
   * captured AT EMISSION TIME from every core `finish` AgentEvent (SUM
   * semantics mirroring the renderer's accumulateSessionTokens) because
   * durable history carries NO usage fields — once the replay ring evicts a
   * finish (REPLAY_BUFFER_CAP overflow), this is the ONLY record of what the
   * renderer's sessionTokens already counted. Null until the first finish.
   * A later session_checkpoint REPLACES the fresh store's value with exactly
   * this number (never re-adds), so live finishes after the reconnect stay
   * exactly-once on top of it. Core-engine events only (foreign engines own
   * their REPLACE-semantics engine_session_totals on the ring, untouched).
   */
  private checkpointSessionTokens: { input: number; output: number; total: number; latestCacheRead?: number; latestCacheInput?: number } | null = null;
  /**
   * checkpoint dedup: the fold keys (`${turnId}:${step}`) of every
   * core finish accumulated into checkpointSessionTokens, newest-first.
   * Shipped as `session_checkpoint.countedSteps` so the renderer can drop a
   * REPLAYED finish by exact key instead of by durability coverage — the
   * finish-yielded-before-append window (core yields finish BEFORE history.
   * append makes the step durable) means an uncovered replay is possible,
   * and coverage alone would re-add it on top of the REPLACE (double
   * count). Bounded: entries older than the ring capacity cannot still
   * replay, so the tail is trimmed to CHECKPOINT_COUNTED_STEPS_MAX.
   */
  private readonly checkpointCountedSteps: string[] = [];
  /**
   * control/accounting checkpoint: the LATEST core context_usage
   * reading (latest-wins scalar), captured at emission for the same reason
   * as checkpointSessionTokens above. Null until the first reading.
   */
  private saveContextUsage: SessionOptions["saveContextUsage"];
  private contextWriteTail: Promise<void> = Promise.resolve();
  private checkpointContextUsage: { estimatedTokens: number; budgetTokens: number; source: "provider" | "estimate" } | null = null;
  /**
   * acceptance defect 1: the LIVE turn's currently-open partial
   * streams, folded at emission time from the raw stream events (BEFORE
   * sanitizeAgentEvent strips nothing here — text/reasoning stream ids are
   * wire-safe). Keyed `${turnId}:${step}:${streamId}` (SDK stream ids are
   * reused across steps of one outer turn — the same scope the renderer's
   * openStreamBlocks keys by); the value carries the FULL accumulated body
   * plus the block kind, and a `settled` flag set on stream END (text_end /
   * reasoning_end). acceptance defect 3: an ENDED stream is NOT
   * dropped at emission time — core appends the assistant item only after
   * the model stream's finish settles, so the end-to-append gap is exactly
   * the reconnect window where the streamed text exists NOWHERE else (the
   * ring may have evicted its start/deltas; the snapshot has no item yet).
   * pushSessionCheckpoint ships an ended entry ONLY while its (turnId,
   * step) is still missing from the engine's durable history; once the
   * append lands the entry stops riding. Turn teardown (`liveStreams.clear()`
   * beside snapshotPaths.clear()) bounds the lifetime from above, so cancel
   * and ownership never leak a partial past the turn. Core-engine events
   * only (captured under the same `engine.id === "core"` gate as the other
   * checkpoint fields — foreign engines ride the ring).
   */
  private readonly liveStreams = new Map<string, { turnId: string; step: number; attempt: number; streamId: string; kind: "text" | "reasoning"; text: string; settled?: boolean }>();
  /**
   * supervisor correction defect 1: the LIVE turn's tool calls whose
   * `tool_execution_start` has been emitted but whose `tool_result` has not
   * landed yet — keyed by toolCallId. Captured AT EMISSION TIME (before any
   * ring cap could evict the start event) for the same reason as the other
   * checkpoint fields: the assistant item carrying the tool_call IS durable
   * (core appends it BEFORE dispatch), so a fresh store hydrates the card as
   * `proposed`, and the ring-replayed `tool_execution_start` is the ONLY
   * thing that flips it to `running` — once the ring evicts that event the
   * card reads `proposed` forever with the tool genuinely executing. The
   * checkpoint ships this set so a reconnect restores `running`. Cleared per
   * settled result and wholesale at turn teardown (beside liveStreams.clear()).
   * Core-engine events only (captured under the same `engine.id === "core"`
   * gate); a permission-PARKED call is deliberately NOT here — its start has
   * not been emitted yet (dispatch is gated behind the ask), so its card is
   * honestly `proposed` until allowed.
   */
  private readonly runningTools = new Map<string, true>();
  private currentTurn: Promise<void> | null = null;
  private readonly pendingClaudeTurns: Array<{ engine: SessionEngine; stream: AsyncIterable<AgentEvent> & { cancel(): void } }> = [];

  acceptClaudeNativeTurn(engine: SessionEngine, stream: AsyncIterable<AgentEvent> & { cancel(): void }): void {
    if (!this.ownsRuntime(engine)) { stream.cancel(); return; }
    this.pendingClaudeTurns.push({ engine, stream });
    this.drainClaudeNativeTurns();
  }

  private drainClaudeNativeTurns(): void {
    if (this.busy || this.shuttingDown || this.pendingClaudeTurns.length === 0) return;
    const next = this.pendingClaudeTurns.shift()!;
    if (!this.ownsRuntime(next.engine) || !next.engine.recordNativeTurn) { next.stream.cancel(); this.drainClaudeNativeTurns(); return; }
    this.busy = true;
    const promise = this.runTurn(randomUUID(), undefined, undefined, false, undefined, undefined, next.stream).finally(() => {
      this.broker.endTurn();
      this.busy = false;
      this.abort = null;
      this.turnId = null;
      this.currentStep = undefined;
      this.lastTurnRequest = undefined;
      this.liveStreams.clear();
      this.runningTools.clear();
      if (this.currentTurn === promise) this.currentTurn = null;
      this.drainClaudeNativeTurns();
      if (!this.busy && this.steerQueue.length > 0) this.startNextQueuedSteerTurn();
      this.drainAgentInbox();
    });
    this.currentTurn = promise;
  }

  /**
   * CUT-S2 §10.12.1: flipped as the FIRST step of `shutdown()`,
   * strictly before `abort.abort()`/`denyAll`/`dispose` so any teardown woken
   * by the abort below already observes it. A SEMANTIC gate (distinct from
   * the reentrant `currentTurn` wait in `shutdown()` below, which is a
   * STRUCTURAL guarantee): once set, no NEW turn or tracked maintenance op
   * (worktree exit, rewind, continuation) may ever be admitted — enforced at
   * exactly four audited points: `route()`'s default-deny shutdown funnel
   * (every wire message, future types included by construction),
   * `startProgrammaticTurn`, and both child drain points
   * (`onChildTurnSettled`, `finalizeChildTerminal`'s healthy-path re-check).
   * Never cleared — a Session is never un-shut-down.
   */
  private shuttingDown = false;

  /**
   * (2026-10-04 product defect): the port the UI wire is currently
   * bound to (the latest bindPort argument). Lets the onClose handler tell a
   * STALE predecessor port's late close (a successor is already bound — the
   * reload completed) apart from the CURRENT port dying. Identity is the
   * WirePort reference itself — the same production seam every teardown path
   * goes through; no new persistence identity.
   */
  private boundPort: WirePort | null = null;
  /** Per-Session incarnation and per-bind token; neither is an auth credential. */
  private readonly hostIncarnation = randomUUID();
  private boundGeneration: string | null = null;
  /**
   * armed when the CURRENT port closes with no successor bound —
   * a renderer reload closes the old port and main re-posts a fresh one on
   * did-finish-load (index.ts deliverAllTabPorts), i.e. AFTER the close is
   * observed here, so the close handler cannot know at that moment whether a
   * reconnect is in flight. The grace window holds the fail-closed deny;
   * bindPort (reload completed) and shutdown (terminal settlement owns it)
   * clear it. If no successor binds within the window the parked asks are
   * denied exactly as before (origin "disconnect") — fail-closed with a
   * bounded delay, never an indefinite permission.
   */
  private reconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * the grace window's length. Default covers a renderer reload's
   * full cycle (old port close -> fresh page load -> did-finish-load port
   * re-post -> ui_ready) with margin; injectable ONLY as a test seam
   * (SessionOptions.reconnectGraceMs) so the expiry path stays pinned
   * without real-time waits. Production takes the default, never env-tunable.
   */
  private readonly reconnectGraceMs: number;

  /**

   * The LSP live-push listener drops every fire before this — an unsolicited
   * push must never race a not-yet-mounted renderer (5.7-hostfix bind-race
   * lesson), and the ui_ready case itself pushes the current snapshot.
   */
  private uiReady = false;
  /**
   * Capabilities advertised at the last host_ready/engine push. An engine may
   * revoke one mid-session (Codex flips `supportsManualCompact` off when the
   * app-server answers `thread/compact/start` with -32601/-32000); onCompact
   * diffs against this and pushes `engine_capabilities_changed` so the
   * renderer stops offering the revoked command for THIS session.
   */
  private advertisedCapabilities: EngineCapabilitiesProjection | undefined;
  /** Slice P7.25/F3: unsubscribes the LSP status listener on shutdown (no leaked listener, no push-after-dispose). */
  private lspUnsubscribe: (() => void) | undefined;
  /** slice 2: host's pending-report queue seam; undefined for a child-mode host/legacy test (doc on SessionOptions.pendingChildReports). */
  private readonly pendingChildReports: PendingChildReportsOptions | undefined;
  private readonly observeFileActivity: SessionOptions["observeFileActivity"];
  /** see SessionOptions.eventTap's own doc — undefined for core (byte-identical to pre-159). */
  private readonly eventTap: SessionOptions["eventTap"];
  /** slice 3 §2: unsubscribes the background-children live-push listener on shutdown (mirror of lspUnsubscribe). */
  private backgroundChildrenUnsubscribe: (() => void) | undefined;
  /**
   * unsubscribes the tasks port's settled listener on shutdown
   * (mirror of lspUnsubscribe) — no push-after-dispose, no leaked listener.
   */
  private tasksSettledUnsubscribe: (() => void) | undefined;
  private taskListDeferred = false;
  private taskListRequested = false;

  // ── child-mode state (CUT-S2 §2.6.3); every field below is inert
  // (never read or mutated) whenever `this.child === undefined`. ──

  private readonly child: ChildSessionOptions | undefined;
  /** Latches once `child.onReady()` has fired, so a later reconnect's ui_ready never fires it twice. */
  private childReadySent = false;
  /** Latches once `startProgrammaticTurn` has been called, so a second call is a refusal (one initial turn per host lifetime). */
  private programmaticTurnStarted = false;
  /** Host-side steer queue (§1.1/§2.6.3): a `user_message` received while busy is parked here instead of rejected, bounded by `CHILD_STEER_QUEUE_MAX`. */
  /**
   * bounded ring of the last plain HUMAN user-message texts this
   * session accepted (<= 3 entries x 500 chars), fed from onUserMessage's
   * accepted path. Sole consumer: `recentHumanUserTurns()` — the host index
   * hands that getter to the classifying broker decorator so ENGINE-SESSION
   * (Codex/Claude) asks are classified against the human's turns. Never
   * assistant text, tool output, or injected frames — same discipline as
   * core's recentUserTurns.
   *
   * xfix D2: model-authored text never enters, on any session.
   * The parent agent's spawn prompt (startProgrammaticTurn), a
   * SessionSubagentPort.send follow-up the renderer drains, and an
   * agent-inbox delivery all arrive with origin "system" and are never
   * recorded — that is the exact injection channel this fix closes (the
   * same discipline core's agent-loop.ts:1171 applies to inline children).
   * A human-typed steer on a live child's own surface IS recorded; the
   * engine-session broker wiring (host/index.ts) additionally answers
   * userContext [] for an engine child regardless, so even a polluted child
   * ring can never reach a classifier.
   */
  private readonly humanTurnRing: string[] = [];
  private readonly steerQueue: Array<{ requestId: string; text: string; images?: ImageAttachment[]; origin?: "system"; fromQueue?: true }> = [];
  /** Final-text accumulator over the WHOLE child session's turn chain (packages/core/src/subagents/final-text.ts — the same reset/append/fixate semantics runner.ts applies to an inline subagent). */
  private childFinalText: FinalTextAccumulator = createFinalTextAccumulator();
  private childContinueText = false;
  private childStepHadTools = false;
  private childStepPrefix = "";
  private childStatusTextAt: number | undefined;
  private childStatusTextSnapshot = "";
  /** Cumulative turn count across every runTurn() call this child session has made (summed from each call's own loop_end.turns). */
  private childTurns = 0;
  /** Cumulative tool_result count across the whole child session's turn chain. */
  private childToolCalls = 0;
  /** The last loop_end's status (workspace_transition mapped to "error" — a child never actually relocates); undefined until the first loop_end. */
  private childLoopStatus: ChildRunStatus | undefined;
  /** The last loop_end's `declaredDoneAtCeiling`. */
  private childDeclaredDoneAtCeiling = false;
  /** the child's ceiling ladder, folded for the terminal summary. */
  private childCeilingRounds = 0;
  private childCeilingGrantedTurns = 0;
  private childCeilingLastRefusal: CeilingRefusalReason | undefined;
  private childSafeError: string | undefined;
  /** latched when an engine error event carried safe.code "engine_dead" — no live engine remains, so queued steers are rejected, never drained into a turn that can only die again. */
  private childEngineDead = false;
  private claudeRestartAvailable = false;
  /** Once-latch (F7): true once `finalizeChildTerminal` has actually invoked `child.onTerminal` (or handed off an error terminal) — guards its docstring's "exactly once" contract against a second concurrent call. */
  private childTerminalFinalized = false;
  private childFinalTurnFinishReason: "length" | undefined;
  /** Wall-clock start of the child's turn chain, set once by startProgrammaticTurn — the terminal report's durationMs baseline. */
  private childStartedAt = 0;
  /**
   * DI clock for the progress leading-edge throttle (CUT-S2 §10.7 item 3);
   * defaults to `Date.now`, overridable via `child.now` for deterministic
   * tests. Inert (never called) whenever `this.child === undefined`.
   */
  private readonly now: () => number;
  /**
   * Buffers a validated child tool call's name+input from
   * `tool_execution_start` until its paired `tool_result` arrives (mirrors
   * `runner.ts`'s `pendingChildCalls`, W1-FIX) — keyed by toolCallId so
   * multiple in-flight starts before any result cannot collide.
   */
  private readonly pendingChildCalls = new Map<string, { toolName: string; input: unknown }>();
  /** Per-child-session activity-event emission counter (CUT-S2 §10.7 item 3), capped at `SUBAGENT_ACTIVITY_MAX_EVENTS` over the WHOLE turn chain — never reset per turn. */
  private childActivityEmitted = 0;
  /** Count of eligible tool_result calls withheld past the activity cap (CUT-S2 §10.7 item 4) — reported on the terminal only when >0. */
  private childActivitySuppressed = 0;
  /** New counter (CUT-S2 §10.7 item 3): count of `turn_end` events over the whole turn chain — the progress report's `turns` field, mirroring inline's local `turnEndCount` (runner.ts). Distinct from `childTurns`, which sums `loop_end.turns`. */
  private childTurnEndCount = 0;
  /**
   * review F2: model rounds counted via `engine_model_round`
   * (one per assistant message on a claude child). Once ANY round arrives,
   * this child's `turns` metric is round-based — the per-runTurn `turn_end`
   * stops incrementing `childTurnEndCount` (the rounds already counted every
   * assistant message, turn_end's own round included) so a 40-round claude
   * runTurn reports 40, not 1-and-then-2. Zero for a core child (the core
   * loop never emits the variant): its `turns` stays the turn_end count.
   */
  private childModelRounds = 0;
  /** The most recent tool_result's outcome.toolName, updated UNCONDITIONALLY (even on invalid_input) — mirrors `runner.ts:502`. */
  private childLastTool: string | undefined;
  /** Wall-clock (per `this.now`) of the last emitted progress report — `undefined` until the first boundary, so the first boundary always emits (leading edge). */
  private childLastProgressEmitAt: number | undefined;
  private childProgressTimer: ReturnType<typeof setTimeout> | null = null;
  /** True once the CURRENT port has closed and no successor is bound — progress has nowhere to go. */
  private childPortClosed = false;
  /**
   * review F3: liveness interval armed while a child tool call
   * is EXECUTING (dispatch crossed one boundary; the result may be minutes
   * away). Re-crosses the throttled progress boundary every 60s so the
   * parent-side SubagentStallClock keeps being re-armed — a long-but-working
   * tool call is never silence. Cleared when the last pending call settles
   * (tool_result), on turn_end/error terminal shapes, in shutdown(), and on
   * port close; the boundary itself stays throttled, so the interval can
   * never add pushes beyond one per second.
   */
  private childToolLivenessTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionOptions) {
    this.outbound = options.outbound;
    this.outbound.observeEmissions((message) => {
      if (this.engine.id === "core") {
        if (message.type === "mode_changed") this.permissionModeListener?.(message.mode, "core");
        if (message.type === "orchestrate_changed") this.orchestrateListener?.(message.enabled, "core");
      } else if (message.type === "engine_settings_changed" || message.type === "orchestrate_changed") {
        // A native mode_changed is display-only; the mapped preset is what counts.
        this.publishPermissionAuthority();
      }
      if (message.type === "file_snapshot" && this.turnId !== null) this.presentationJournal.recordFileSnapshot(this.turnId, message);
    });
    this.engine = options.engine;
    this.switchEngineFactory = options.switchEngineFactory;
    this.engineSwitchCoordinator = options.engineSwitchCoordinator;
    this.runtimeHistory = options.runtimeHistory;
    if (this.runtimeHistory) {
      const state = this.runtimeHistory.state();
      if (savedNativeRecovery(state.segments.find(segment => segment.id === state.activeSegmentId))) this.orchestrationPosture = "transitioning";
    }
    this.engineSettings = options.engineSettings;
    this.broker = options.broker;
    this.broker.observeActivity(() => this.publishActivity());
    this.reconnectGraceMs = options.reconnectGraceMs ?? UI_RECONNECT_GRACE_MS;
    this.fs = options.fs;
    this.workspace = options.workspace;
    this.projectRoot = options.projectRoot ?? options.workspace;
    this.worktree = options.worktree;
    this.continuationPending = options.continuationPending ?? false;
    this.continuationMode = options.continuationMode ?? "model";
    this.worktreeExitNoticePending = options.worktreeExitNoticePending ?? false;
    this.consumeWorktreeExitNotice = options.consumeWorktreeExitNotice;
    this.onContinuationReady = options.onContinuationReady;
    this.onContinuationComplete = options.onContinuationComplete;
    this.onWorkspaceTransition = options.onWorkspaceTransition;
    this.worktreeControl = options.worktreeControl;
    this.reportProviderHealth = options.reportProviderHealth;
    this.reportProviderQuota = options.reportProviderQuota;
    this.model = options.engineSettings?.snapshot().model ?? options.model;
    this.sessionId = options.sessionId;
    this.saveContextUsage = options.saveContextUsage;
    this.checkpointContextUsage = options.initialContextUsage ?? null;
    this.persistence = options.persistence;
    this.saveTurnError = options.saveTurnError;
    this.bootTurnErrors = options.bootTurnErrors ?? [];
    this.restoreHistoryAndTurnErrors = options.restoreHistoryAndTurnErrors;
    this.currentTurnErrorIds = options.currentTurnErrorIds;
    this.compactionRecords = options.compactionRecords;
    this.usageAudit = options.usageAudit;
    this.rules = options.rules;
    this.git = options.git;
    this.shell = options.shell;
    this.tasks = options.tasks;
    this.backgroundChildren = options.backgroundChildren;
    this.codeModeReminderActive = options.codeModeReminderActive;
    this.onOrchestrateChanged = options.onOrchestrateChanged;
    this.orchestratorRouteCheck = options.orchestratorRouteCheck;
    this.supervisorIdle = options.supervisorIdle;
    this.lsp = options.lsp;
    this.hooksList = options.hooksList;
    this.workspaceTrustRequired = options.workspaceTrustRequired;
    this.envStatus = options.envStatus;
    this.checkpoints = options.checkpoints;
    this.imageInputEnabled = options.imageInputEnabled;
    this.imageFallbackAvailable = options.imageFallbackAvailable;
    this.contextWindowAssumed = options.contextWindowAssumed;
    this.modelSettingsConnectionId = options.modelSettingsConnectionId;
    this.applyRecognizerConfigImpl = options.applyRecognizerConfig;
    this.refineTitle = options.refineTitle;
    this.reasoningSupported = options.reasoningSupported ?? true;
    this.availableEffortLevels = options.availableEffortLevels;
    this.bootEffortAdjustment = options.bootEffortAdjustment;
    this.effortResolution = options.effortResolution;
    this.savePendingCoreSelection = options.savePendingCoreSelection;
    this.preserveStoredCoreSelection = options.preserveStoredCoreSelection;
    this.selectedEffort = options.selectedEffort ?? this.engine.reasoningEffort() ?? "off";
    this.sendPreviewArtifacts = options.postPreviewArtifacts;
    this.child = options.child;
    this.pendingChildReports = options.pendingChildReports;
    this.eventTap = options.eventTap;
    this.observeFileActivity = options.observeFileActivity;
    this.now = options.child?.now ?? Date.now;
    const initialTitle = typeof options.initialTitle === "string" ? options.initialTitle.trim() : "";
    this.currentTitle = initialTitle.length > 0 ? options.initialTitle : undefined;
    this.titleSet = this.currentTitle !== undefined || (options.hasTitle ?? false);
    this.historyMaxItems = options.historyMaxItems ?? SESSION_HISTORY_MAX_ITEMS;
    this.presentationJournal = new PresentationJournal(this.historyMaxItems, REPLAY_BUFFER_CAP);
    this.sessionHistory = buildSessionHistory(options.bootHistory ?? [], this.historyMaxItems, this.bootTurnErrors);
    const publicHistory = options.bootHistory ?? this.engine.historyItems();
    this.latestTurnId = [...publicHistory].reverse().find((item) => item.turnId !== undefined)?.turnId ?? null;
    for (const item of [...publicHistory].reverse()) {
      if (item.message.role !== "assistant" || (item.kind !== undefined && item.kind !== "normal")) continue;
      const text = item.message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      if (!text) continue;
      this.latestPublicResult = { source: "history_recovery", turnId: null, requestId: null, nativeTurnId: null, historyItemId: item.id, terminalReason: "unknown", publicAnswer: text.slice(0, 32000), truncated: text.length > 32000, completedAt: null };
      break;
    }
    const lastError = this.bootTurnErrors.at(-1);
    const orderedHistory = this.sessionHistory?.items ?? [];
    const errorIndex = lastError ? orderedHistory.findIndex((item) => item.id === lastError.id) : -1;
    if (lastError && errorIndex >= 0 && !orderedHistory.slice(errorIndex + 1).some((item) => item.kind !== "turn_error" && item.kind !== "compact_summary" && (item.message.role === "user" || (item.message.role === "assistant" && item.message.content.some((part) => part.type === "text"))))) {
      this.latestPublicResult = { source: "history_recovery", turnId: lastError.turnId, requestId: null, nativeTurnId: null, historyItemId: lastError.id, terminalReason: "error", publicAnswer: lastError.error.message.slice(0, 32000), truncated: lastError.error.message.length > 32000, completedAt: lastError.createdAt };
    }
    // Slice P7.25/F3: subscribe to live LSP status transitions. The listener is

    // ready; unsubscribe on shutdown prevents a leaked listener / push-after-
    // dispose. Absent seam (legacy tests) -> no subscription, pull-only.
    this.lspUnsubscribe = this.lsp?.onStatusChange?.(() => {
      if (this.uiReady) this.pushLspStatus();
    });
    // slice 3 §2: live-push background_children on registry change
    // (a detached child admitted or reaching its terminal), mirroring the LSP
    // subscription immediately above. Absent seam (claude/codex-master boot,
    // or a legacy test) -> no subscription, ui_ready-only pull.
    this.backgroundChildrenUnsubscribe = this.backgroundChildren?.onChange?.(() => {
      if (this.uiReady) this.pushBackgroundChildren();
    });
    // a background task that finishes BETWEEN turns (the
    // session idle, no turn teardown pending) must still refresh the
    // renderer's panel — the same task_list status push the turn teardown
    // already makes, moved to the moment the manager actually settles the
    // task. Gated exactly like the other live-push subscriptions (ui_ready,
    // sendDirect), so an absent seam (legacy tests/fakes) and a
    // not-yet-ready renderer see zero new messages; supportsTasks is implicit
    // — engines without the tasks capability never wire this seam.
    this.tasksSettledUnsubscribe = this.subscribeTaskChanges();
    // Phase 2 of the settings ack (cut §2(k).3). This fires from inside
    // the engine's turn/start, i.e. always while a turn is running and therefore
    // always after ui_ready; it is `emit` (buffered), not sendDirect, so the ack
    // survives a renderer reload via replay rather than racing it.
    this.engineSettingsUnsubscribe = this.subscribeEngineSettings(this.engineSettings);
  }

  /** Live task_list pushes when a task starts or settles, so the renderer never waits for the turn teardown. */
  private subscribeTaskChanges(): (() => void) | undefined {
    const push = () => {
      if (this.uiReady && this.engine.capabilities.supportsTasks) this.pushTaskList();
    };
    const settled = this.tasks?.onTaskSettled?.(push);
    const started = this.tasks?.onTaskStarted?.(push);
    if (settled === undefined && started === undefined) return undefined;
    return () => { settled?.(); started?.(); };
  }

  ownsRuntime(engine: SessionEngine): boolean { return !this.shuttingDown && this.engine === engine; }

  private orchestrationRestore?: Promise<void>;

  private orchestrationWriteActive = false;
  private persistRuntimeSettings(checked = false): void {
    if (!checked && (this.orchestrationWriteActive || this.postureBlocked())) return;
    if (!this.runtimeHistory) return;
    const applied = this.engineSettings?.snapshot();
    const selectedBase = this.engineSettings?.persistsOnApply ? applied : this.engineSettings?.pendingSnapshot?.() ?? applied;
    const deferredFast = this.pendingEngineFast;
    const selected = deferredFast && deferredFast.engine === this.engine && deferredFast.seam === this.engineSettings && selectedBase?.model === deferredFast.model
      ? { ...selectedBase, fast: deferredFast.fast } : selectedBase;
    const settings = (value: typeof applied) => value
      ? {model:value.model,mode:value.activePresetId,...(value.effort !== undefined ? {effort:value.effort} : {}),...(value.fast !== undefined ? {fast:value.fast} : {})}
      : {model:this.model,mode:this.engine.mode(),effort:this.selectedEffort};
    const overlay = this.orchestrate ? this.runtimeOrchestrationSettings(this.engine,this.preOrchestrateMode ?? "plan") : {};
    const override = this.engine.id === "codex" ? deferredFast?.fast ?? this.engineSettings?.fastOverride?.() ?? null : undefined;
    try { this.runtimeHistory.settings({...settings(selected),...overlay},{...settings(applied),...overlay},this.preserveStoredCoreSelection?.(),override); }
    catch (error) { if (checked) throw error; console.error("[host] runtime settings write failed",error); }
  }

  private runtimeOrchestrationSettings(engine: SessionEngine, baseMode: PermissionMode) {
    if (engine.id === "acp") throw new Error("ACP orchestration is unavailable");
    const base = engine.orchestrationPolicy?.nativeBase?.();
    if (engine.id !== "core" && this.runtimeHistory && !base) throw new Error("Verified native base is required before saving ON");
    return { orchestration: { enabled: true as const, baseMode,
      ...(base && engine.id !== "core" ? { nativeBase: checkedNativeBase(base,engine.id) } : {}) } };
  }

  private subscribeEngineSettings(
    seam: EngineSettingsSeam | undefined,
    engine = this.engine,
    generation = this.settingsGeneration,
    catalogAnnounced = () => true,
  ): (() => void) | undefined {
    if (!seam) return;
    const current = () => this.ownsRuntime(engine) && this.engineSettings === seam && this.settingsGeneration === generation;
    const appliedSubscription = seam.onSettingsApplied((applied) => {
      if (!current()) return;
      const clearContextUsage = this.model !== applied.model;
      if (clearContextUsage) this.updateContextUsage(null);
      this.model = applied.model;
      // SLICE-CC §1.5: for an immediate-apply seam THIS is the only honest
      // moment to persist — the engine has now acknowledged the change, so the
      // row can no longer describe a posture the CLI refused (see
      // `persistsOnApply`). A rejected/timed-out change never reaches here, so
      // the prior row simply stands.
      if (this.engineSettings?.persistsOnApply === true) {
        this.persistence?.touch({ model: applied.model, enginePreset: applied.activePresetId });
      }
      this.persistRuntimeSettings();
      this.outbound.emit({
        type: "engine_settings_changed",
        ...(this.imageInputEnabled ? {imageInput:this.imageInputEnabled()} : {}),...(this.imageFallbackAvailable ? {imageFallback:this.imageFallbackAvailable()} : {}),
        ...(clearContextUsage ? { clearContextUsage: true } : {}),
        model: applied.model,
        activePresetId: applied.activePresetId,
        ...(applied.effort !== undefined ? { effort: applied.effort } : {}),
        ...(applied.fast !== undefined ? { fast: applied.fast } : {}),
        state: "applied",
        appliesFrom: "next_turn",
      });
      if (this.mergedEngineSettings() !== null) this.publishPendingEngineSettings();
    });
    const rejectedSubscription = seam.onSettingsRejected?.(reason => {
      if (!current()) return;
      this.outbound.emit({type:"mode_change_rejected",reason});
      this.outbound.emit({type:"engine_settings_changed",...seam.snapshot(),...(this.imageInputEnabled ? {imageInput:this.imageInputEnabled()} : {}),...(this.imageFallbackAvailable ? {imageFallback:this.imageFallbackAvailable()} : {}),state:"applied",appliesFrom:"next_turn"});
      this.pushPendingEngineSettings();
    });
    const reconciledSubscription = seam.onSettingsReconciled?.(() => {
      if (current()) this.publishPermissionAuthority();
    });
    const catalogSubscription = seam.onModelCatalogChanged?.(models => {
      // host_ready already carries the current catalog on UI reconnect.
      if (current() && catalogAnnounced()) this.outbound.sendDirect({ type: "engine_model_catalog_changed", models });
    });
    return () => { appliedSubscription(); rejectedSubscription?.(); reconciledSubscription?.(); catalogSubscription?.(); };
  }

  /** Attaches (or retargets) the UI wire: routes inbound messages, denies on close. */
  interactiveUiAvailable(): boolean { return this.uiReady && !this.childPortClosed && !this.shuttingDown; }

  bindPort(port: WirePort): void {
    const generation = randomUUID();
    // Slice P7.25/F3 W1-FIX: a freshly (re)attached port is not-yet-ready by
    // definition — a renderer reconnect (reload/crash) calls bindPort with a
    // NEW port before it has sent its own ui_ready. Without this reset the

    // an LSP transition in that window pushes lsp_status onto the not-yet-
    // mounted new renderer — the same not-yet-mounted-renderer race class the
    // 5.7-hostfix git_status fix addressed (host/session.ts git_status push).
    this.uiReady = false;
    // (2026-10-04 product defect): remember WHICH port is current so
    // a stale predecessor's late 'close' can be told apart from the CURRENT
    // port dying, and disarm any pending grace deny — a port arriving here
    // IS the successor of a completed renderer reload, so its predecessor's
    // close described the reload, not a dead session.
    this.boundPort = port;
    this.boundGeneration = generation;
    this.childPortClosed = false;
    if (this.reconnectGraceTimer !== null) {
      clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = null;
    }
    this.outbound.attach(port);
    port.onMessage((raw) => {
      // A predecessor can still have queued inbound messages after rebind.
      // Fence before parsing, acknowledgement, broker, or other side effects.
      if (this.boundPort !== port || this.boundGeneration !== generation) return;
      this.route(raw);
    });
    port.onClose(() => {
      if (this.boundPort !== port || this.boundGeneration !== generation) return;
      this.boundGeneration = null;
      // review F3: a closed port can deliver no further
      // progress — the liveness interval stops speaking for a dead wire.
      // (Before the reload-grace branch below: even a reload-adjacent close
      // must not keep pushing while no port is bound.)
      this.disarmChildToolLiveness();
      this.cancelChildProgressTimer();
      if (this.boundPort === port) this.childPortClosed = true;
      // the old unconditional denyAll here destroyed the parked
      // ask mid-reload (live S2: "ui disconnected" deny + no_pending_request
      // 1.3s after a Page.reload — the close is observed BEFORE main re-posts
      // the new port on did-finish-load, so at this instant the reload is
      // indistinguishable from a dead session). Two closes must NOT settle:
      //  - a STALE predecessor port (a successor is already bound): its
      //    close describes the completed reload, not a dead session;
      //  - a close during SHUTDOWN: shutdown() owns the terminal settlement
      //    (denyAll("shutting down", "shutdown")) — a disconnect-origin
      //    settle here would race it and misattribute the denial.
      if (this.shuttingDown) {
        return;
      }
      // ACP one-shot questions cannot survive a lost interactive client.
      if (this.engine.id === "acp") this.broker.denyAll("ui disconnected", "disconnect");
      // Current port closed and no successor bound yet. The reload fix:
      // instead of settling NOW, arm the bounded grace window — bindPort of
      // a successor cancels it; expiry denies exactly as before (fail-closed
      // origin "disconnect"). The parked asks' own authoritative TTL still
      // applies throughout — the window never extends a permission.
      this.uiReady = false;
      if (this.reconnectGraceTimer === null) {
        this.reconnectGraceTimer = setTimeout(() => {
          this.reconnectGraceTimer = null;
          // Still no successor and not shutting down -> genuinely dead.
          this.broker.denyAll("ui disconnected", "disconnect");
        }, this.reconnectGraceMs);
      }
    });
  }

  /**
   * CUT-S2 §10.14.3 BLOCKER-1: arms the admission funnel BEFORE the
   * rest of host teardown runs, closing the window between `handleShutdown`'s
   * first step and its eventual `shutdown()` call during which the funnel
   * (route()'s `this.shuttingDown` check) was ungated — a `rewind_request` or
   * `user_message` arriving mid-teardown was still admitted against managers
   * already being torn down. Idempotent with `shutdown()`'s own assignment
   * below: no code path early-returns on the flag, so the real teardown still
   * runs in full.
   */
  private latestPublicResult: SessionPublicResult | null = null;
  private readonly messageTurns = new Map<string, { hostTurnId: string | null; nativeTurnId?: string }>();
  /**
   * Cross-review F3 (2026-10-24): this tab's UI steers accepted into the
   * running core turn's injection queue but not yet flushed at the seam, in
   * send order. Mirrors's `pendingPrompt` discipline (host-owned
   * truth a reconnecting renderer cannot reconstruct) at the breadth the
   * 4110 seam needs (SEVERAL steers may pend at once). Cleared on delivery
   * (handleUiSteerMessage's then), on refusal (its catch/emit paths), and
   * swept at turn teardown (a frame that never flushed rejects through the
   * engine and rides steer_requeued instead).
   */
  private pendingUiSteers: { requestId: string; text: string }[] = [];

  /**
   * A child's UI steers are host-owned work that gates its terminal: a
   * steer promise may still reject (and fall back into the child steer
   * queue) after the loop ended. A settlement check that finds one pending
   * parks here and is re-run by `resumeChildUiSettlement` once the LAST
   * steer settled; the parked caller keeps awaiting, so teardown (and a
   * shutdown waiting on it) covers the re-run too.
   */
  private childUiSettlementWaiters: Array<(result: "terminal" | "drained" | "blocked") => void> = [];

  /** Terminal result per live turn, keyed by host turn id. Bounded (LRU-ish, oldest evicted) so a long-running session cannot grow it. */
  private readonly turnResults = new Map<string, SessionPublicResult>();

  private rememberTurnResult(turnId: string, result: SessionPublicResult): void {
    this.turnResults.delete(turnId);
    this.turnResults.set(turnId, result);
    while (this.turnResults.size > SESSION_TURN_RESULTS_CAP) this.turnResults.delete(this.turnResults.keys().next().value as string);
  }

  private deliveredIdsFor(result: SessionPublicResult): string[] {
    return [...this.messageTurns.entries()].filter(([, identity]) =>
      (result.turnId !== null && identity.hostTurnId === result.turnId) ||
      (result.nativeTurnId !== null && identity.nativeTurnId === result.nativeTurnId)
    ).map(([id]) => id);
  }

  private activitySnapshot(): SessionActivitySnapshot {
    const networkWait = this.networkWaitState.summary;
    return { state: this.communicationState(), ...(networkWait ? { networkWait } : {}), turnStartedAt: this.turnId ? this.turnStartedAt ?? null : null, lastProviderActivityAt: this.lastProviderActivityAt };
  }

  private observeNetworkEvent(event: AgentEvent): void {
    if (this.networkWaitState.observe(event)) this.publishActivity();
  }

  private clearActivityTelemetry(): void {
    this.networkWaitState.clear();
    this.lastProviderActivityAt = null;
    this.turnStartedAt = undefined;
  }

  /** Shared activity state for status and result projections. */
  private communicationState(): SessionActivityState {
    return this.shuttingDown ? "closing" : this.broker.isAwaitingApproval ? "waiting_approval" : this.networkWaitState.summary ? "waiting_network" : this.busy ? "running" : "idle";
  }

  communicationResult() {
    const latest = this.latestPublicResult;
    const deliveredMessageIds = latest ? this.deliveredIdsFor(latest) : [];
    return {
      sessionId: this.sessionId,
      state: this.communicationState(),
      availability: this.busy ? "pending" : latest ? latest.source === "history_recovery" ? "recovered_unverified" : "available" : "unavailable",
      activeTurnId: this.busy ? this.turnId : null,
      latestResult: latest ? { ...latest, deliveredMessageIds, correlationMeaning: "transport_delivery_only" } : null,
      limitation: SESSION_RESULT_LIMITATION,
    };
  }

  /**
   * Per-message terminal state for `wait_for_result`. `done` reads the result
   * of the turn that consumed THIS message (turnResults), so a later turn that
   * overwrote latestPublicResult cannot hide it.
   */
  communicationMessageResult(messageId: string):
    | { state: "unknown_message" }
    | { state: "rejected"; detail?: string }
    | { state: "queued" }
    | { state: "unknown"; detail: string }
    | { state: "running"; turnId: string }
    | { state: "done"; latestResult: SessionPublicResult & { deliveredMessageIds: string[]; correlationMeaning: "transport_delivery_only" }; limitation: string } {
    const delivery = this.agentDeliveries.get(messageId);
    if (!delivery) return { state: "unknown_message" };
    if (delivery.state === "rejected") return { state: "rejected", detail: delivery.detail };
    if (delivery.state === "queued") return { state: "queued" };
    if (delivery.state === "unknown") return { state: "unknown", detail: delivery.detail ?? "Delivery cannot be confirmed" };
    const identity = this.messageTurns.get(messageId);
    if (!identity?.hostTurnId) return { state: "unknown", detail: "No turn recorded for this message" };
    const result = this.turnResults.get(identity.hostTurnId);
    if (result) return { state: "done", latestResult: { ...result, deliveredMessageIds: this.deliveredIdsFor(result), correlationMeaning: "transport_delivery_only" }, limitation: SESSION_RESULT_LIMITATION };
    if (this.busy && this.turnId === identity.hostTurnId) return { state: "running", turnId: identity.hostTurnId };
    return { state: "unknown", detail: "Turn ended without a recorded result" };
  }

  private readonly agentInbox: AgentEnvelope[] = [];
  private readonly agentDeliveries = new Map<string, AgentDelivery>();
  /**
   * In-flight CORE seam injections, keyed by message id.
   *
   * A Core steer is a NONBLOCKING injection: the envelope is queued into the
   * RUNNING turn's injection queue and the caller's answer returns at once
   * (`queued`), long before the loop reaches the seam. This registry holds
   * the fate of that promise until it settles: the frame either landed at
   * the seam (`acknowledged`/`core_seam`) or the turn ended before it could
   * (`rejected`). Exactly ONE settlement wins per message — the first
   * reason to settle ends the injection, so a late promise can neither
   * resurrect a rejected delivery nor bind a LATER turn's identity.
   */
  private readonly pendingCoreInjections = new Map<string, { envelope: AgentEnvelope; hostTurnId: string | null }>();

  communicationStatus(): SessionStatus {
    const effort = this.sessionEffortState();
    const mode = this.engineSettings?.snapshot().activePresetId ?? this.engine.mode();
    const selectedMode = this.mergedEngineSettings()?.activePresetId ?? mode;
    return {
      sessionId: this.sessionId,
      engine: this.engine.id,
      ...this.activitySnapshot(),
      steering: this.engine.steeringStatus?.() ?? { supported: false, ready: false },
      model: effort.model,
      mode,
      ...(selectedMode !== mode ? { pendingMode: selectedMode } : {}),
      effort: effort.effort,
      supportedEfforts: effort.supportedEfforts,
      appliedEffort: effort.appliedEffort,
      effortPending: effort.model !== effort.appliedModel || effort.effort !== effort.appliedEffort,
    };
  }

  /**
   * The ONE source of effort truth, read by both the status projection and the
   * `set_session_effort` validation — they can never disagree about which model
   * is selected or which vocabulary applies to it.
   *
   * Native branch (codex/claude): the seam's APPLIED snapshot plus its optional
   * pending delta. The chosen pair is what the next turn carries; the applied
   * effort is what the last applied snapshot carried. The vocabulary is the
   * selected model's own advertised list — a model absent from the engine's
   * catalog therefore reports an EMPTY vocabulary rather than a guessed one.
   *
   * Core branch: core has no seam. The selected model/effort are the live
   * pending pick (a mid-turn queue) falling back to the effective values, and
   * the vocabulary is the provider-declared level list. `off` is only ever part
   * of that list when the provider actually declared it.
   */
  private sessionEffortState(): {
    model: string;
    effort: string | null;
    appliedModel: string;
    appliedEffort: string | null;
    supportedEfforts: string[];
  } {
    if (this.engineSettings !== undefined) {
      const applied = this.engineSettings.snapshot();
      const pending = this.engineSettings.pendingSnapshot?.() ?? null;
      const chosen = this.mergedEngineSettings() ?? pending ?? applied;
      const supportedEfforts = normalizeEffortLevels(
        this.engineSettings.models().find((model) => model.id === chosen.model)?.efforts ?? [],
      );
      return {
        model: chosen.model,
        effort: chosen.effort ?? null,
        appliedModel: applied.model,
        appliedEffort: applied.effort ?? null,
        supportedEfforts,
      };
    }
    const readCoreStatus = () => this.coreSessionEffortState();
    const withSnapshot = this.effortResolution?.withRouteSnapshot;
    return withSnapshot ? withSnapshot(readCoreStatus) : readCoreStatus();
  }

  private coreSessionEffortState() {
    /**
     * Core: the SELECTED pair is resolved against the SELECTED model's own
     * capabilities, not reported as remembered. Core deliberately keeps the
     * user's tier when a model does not support it (a switch to a lower-effort
     * model must not discard the choice), so the remembered tier is NOT what
     * the next request carries: `resolveReasoningEffort` may drop it entirely.
     * The vocabulary includes `off` when the model can disable reasoning
     * explicitly or uses omission for that tier. A queued change uses the queued model's vocabulary.
     */
    const pendingLevels = this.pendingCoreEffortLevels();
    const model = this.pendingModel ?? this.model;
    const levels = this.pendingModel === undefined ? this.coreEffortLevelsFor(model) : pendingLevels ?? undefined;
    const vocabulary = { levels };
    const effective = this.coreEffectiveEffortFor(model, this.pendingEffort ?? this.selectedEffort, vocabulary);
    return {
      model,
      effort: effective,
      appliedModel: this.model,
      // The engine's OWN applied value — never the remembered tier standing in
      // for one the engine is not using.
      appliedEffort: this.engine.reasoningEffort() ?? null,
      supportedEfforts: this.coreApplicableEffortLevels(model, vocabulary),
    };
  }

  /** The vocabulary declared for `model` (the SELECTED one, which a queued switch may have moved). */
  private coreEffortLevelsFor(model: string): ReasoningEffort[] | undefined {
    if (this.effortResolution !== undefined) return this.effortResolution.levels(model);
    // Unwired (legacy test): the boot vocabulary describes THIS model; nothing
    // describes another one, so a queued change advertises nothing.
    return model === this.model ? this.availableEffortLevels : undefined;
  }

  /**
   * The levels that can actually be applied on `model`: the declared vocabulary
   * minus anything the engine's own resolver would silently drop.
   */
  private coreApplicableEffortLevels(model: string, vocabulary: { levels: ReasoningEffort[] | undefined }): string[] {
    const declared = normalizeEffortLevels(vocabulary.levels ?? []);
    if (this.effortResolution === undefined) return declared;
    const resolution = this.effortResolution;
    // The vocabulary is core's own literal list, so the cast names exactly what
    // the resolver itself accepts.
    return declared.filter((level) => resolution.effective(model, level as ReasoningEffort, vocabulary) !== undefined);
  }

  /** What the next turn on `model` will actually carry for the selected tier — `null` when nothing is carried. */
  private coreEffectiveEffortFor(model: string, tier: ReasoningEffort | undefined, vocabulary?: { levels: ReasoningEffort[] | undefined }): string | null {
    if (this.effortResolution !== undefined) return this.effortResolution.effective(model, tier, vocabulary) ?? null;
    if (tier === undefined) return null;
    return (vocabulary ? vocabulary.levels : this.coreEffortLevelsFor(model))?.includes(tier) === true ? tier : null;
  }

  /** Select the Codex speed before a newly created session is published. */
  async communicationSetFast(payload: unknown): Promise<SetSessionFastOutcome> {
    if (typeof payload !== "boolean") return { ok: false, reason: "invalid_argument", detail: "fast must be a boolean" };
    if (this.shuttingDown || this.relocating || this.busy || this.agentInbox.length > 0 ||
        this.engine.id !== "codex" || !this.engineSettings?.selectFast ) {
      return { ok: false, reason: "not_ready", detail: "Codex speed control unavailable" };
    }
    const result = this.engineSettings.selectFast(payload);
    if (!result.ok) return { ok: false, reason: "invalid_argument", detail: result.reason };
    this.onEngineSettingsChange(result, { fast: payload });
    return { ok: true };
  }

  async communicationSetMode(requested: unknown, allowEscalation = false): Promise<{ ok: true; status: SessionStatus } | { ok: false; reason: "invalid_mode" | "not_ready" | "not_allowed"; detail: string }> {
    const seam = this.engineSettings;
    const allowed: readonly string[] = seam ? seam.presets().map(p => p.id) : PERMISSION_MODES;
    if (typeof requested !== "string" || !allowed.includes(requested)) return { ok: false, reason: "invalid_mode", detail: `engine=${this.engine.id}; mode=${JSON.stringify(requested)}; allowed=${JSON.stringify(allowed)}` };
    if (this.shuttingDown || this.relocating || this.busy || this.agentInbox.length || this.postureBlocked() || this.orchestrate || this.child !== undefined) return { ok: false, reason: "not_ready", detail: "session posture cannot be changed now" };
    const current = this.mergedEngineSettings()?.activePresetId ?? seam?.snapshot().activePresetId ?? this.engine.mode();
    // Sharing a session grants messaging, not authority to widen its posture.
    if (!allowEscalation && requested !== current && requested !== (seam ? "read-only" : "plan")) return { ok: false, reason: "not_allowed", detail: "enable Allow agents to raise permission mode in the project menu or select the mode in the UI" };
    if (seam?.persistsOnApply && seam.pendingSnapshot?.() && requested !== "read-only") return { ok: false, reason: "not_ready", detail: "native settings are awaiting confirmation" };
    if (!seam) {
      this.onSetMode(requested as PermissionMode);
    } else {
      const result = seam.selectPresetAndWait ? await seam.selectPresetAndWait(requested) : seam.selectPreset(requested);
      if (!result.ok) return { ok: false, reason: "not_ready", detail: result.reason };
      this.onEngineSettingsChange(result, { presetId: requested });
    }
    return { ok: true, status: this.communicationStatus() };
  }

  async communicationSetOptions(payload: { effort?: unknown; mode?: unknown; allowEscalation?: boolean }): Promise<{ ok: true; result: "applied" | "pending"; status: SessionStatus } | { ok: false; reason: string; detail: string }> {
    if (payload.effort === undefined && payload.mode === undefined) return { ok: false, reason: "invalid_argument", detail: "provide effort or mode" };
    if (this.shuttingDown || this.relocating || this.postureBlocked() || this.orchestrate) return { ok: false, reason: "not_ready", detail: "session posture is unavailable" };
    if (!this.busy && (this.agentInbox.length > 0 || this.settingsBarrierActive)) return { ok: false, reason: "not_ready", detail: "session posture is unavailable" };
    const seam = this.engineSettings;
    if (payload.mode !== undefined) {
      const allowed: readonly string[] = seam ? seam.presets().map(p => p.id) : PERMISSION_MODES;
      if (typeof payload.mode !== "string" || !allowed.includes(payload.mode)) return { ok: false, reason: "invalid_mode", detail: `engine=${this.engine.id}; mode=${JSON.stringify(payload.mode)}; allowed=${JSON.stringify(allowed)}` };
      if (this.child !== undefined) return { ok: false, reason: "not_allowed", detail: "child session posture is frozen" };
      const current = this.mergedEngineSettings()?.activePresetId ?? seam?.snapshot().activePresetId ?? this.engine.mode();
      if (payload.allowEscalation !== true && payload.mode !== current && payload.mode !== (seam ? "read-only" : "plan")) return { ok: false, reason: "not_allowed", detail: "enable Allow agents to raise permission mode in the project menu or select the mode in the UI" };
      if (seam?.persistsOnApply && seam.pendingSnapshot?.() && payload.mode !== "read-only") return { ok: false, reason: "not_ready", detail: "native settings are awaiting confirmation" };
    }
    if (payload.effort !== undefined) {
      const state = this.sessionEffortState();
      const valid = validateSessionEffort(payload.effort, { engine: this.engine.id, model: state.model, levels: state.supportedEfforts });
      if (!valid.ok) return { ok: false, reason: "invalid_effort", detail: valid.detail };
      if (seam && !seam.selectEffort) return { ok: false, reason: "not_ready", detail: "this engine has no effort control" };
      if (this.busy && seam && !this.engine.capabilities.supportsDeferredEffortChange) return { ok: false, reason: "not_ready", detail: "this engine cannot defer effort changes" };
    }
    if (this.busy) {
      if (!seam && payload.effort !== undefined) {
        try { this.savePendingCoreSelection?.({ model: this.pendingModel, effort: payload.effort as ReasoningEffort, sourceModel: this.model }); }
        catch (error) { return { ok: false, reason: "not_ready", detail: describeError(error) }; }
      }
      if (payload.mode !== undefined) {
        const mode = payload.mode as string;
        if (seam) {
          const base = seam.pendingSnapshot?.() ?? seam.snapshot();
          this.pendingEnginePreset = mode === base.activePresetId ? undefined : { id: mode, seam, engine: this.engine };
        } else {
          this.onSetMode(mode as PermissionMode);
        }
      }
      if (payload.effort !== undefined) {
        const effort = payload.effort as string;
        if (seam) {
          const selectedBase = seam.pendingSnapshot?.() ?? seam.snapshot();
          const selected = this.inFlightEngineEffort?.seam === seam && this.inFlightEngineEffort.model === selectedBase.model
            ? { ...selectedBase, effort: this.inFlightEngineEffort.effort } : selectedBase;
          this.pendingEngineEffort = effort === selected.effort ? undefined : { effort, model: selected.model, seam, engine: this.engine };
        } else {
          this.pendingEffort = effort as ReasoningEffort;
          this.pendingEffortRequestId = undefined;
          this.outbound.emit({ type: "reasoning_effort_pending", effort: this.pendingEffort });
        }
      }
      if (seam) this.publishPendingEngineSettings();
      return { ok: true, result: seam || payload.effort !== undefined ? "pending" : "applied", status: this.communicationStatus() };
    }
    const apply = async (): Promise<{ ok: true; result: "applied"; status: SessionStatus } | { ok: false; reason: string; detail: string }> => {
      if (payload.mode !== undefined) {
        if (seam) {
          const result = seam.selectPresetAndWait ? await seam.selectPresetAndWait(payload.mode as string) : seam.selectPreset(payload.mode as string);
          if (!result.ok) return { ok: false, reason: "not_ready", detail: result.reason };
          this.onEngineSettingsChange(result, { presetId: payload.mode as string });
        } else this.onSetMode(payload.mode as PermissionMode);
      }
      if (payload.effort !== undefined) {
        if (seam) {
          const result = seam.selectEffortAndWait ? await seam.selectEffortAndWait(payload.effort as string) : seam.selectEffort!(payload.effort as string);
          if (!result.ok) return { ok: false, reason: "not_ready", detail: result.reason };
          this.onEngineSettingsChange(result, { effort: payload.effort as string });
        } else {
          try { this.applyReasoningEffort(payload.effort as ReasoningEffort, undefined, true); }
          catch (error) { return { ok: false, reason: "not_ready", detail: describeError(error) }; }
        }
      }
      return { ok: true, result: "applied", status: this.communicationStatus() };
    };
    // Block new inputs while Claude's asynchronous controls are acknowledged.
    this.settingsBarrierActive = true;
    const operation = apply();
    const barrier = operation.then(() => {}).finally(() => { if (this.settingsBarrier === barrier) this.settingsBarrierActive = false; });
    this.settingsBarrier = barrier;
    return operation;
  }

  /**
   * The Sessions API's session-wide effort configuration (`set_session_effort`,
   * internal main→host op). It exists so a session created with an explicit
   * effort can be configured BEFORE anything (firstMessage, a restored prompt,
   * the renderer) can start a turn.
   *
   * Refusals are structured, never thrown: `invalid_effort` carries the shared
   * validator's complete detail, and everything the host cannot safely perform
   * right now is `not_ready`. Nothing is mutated before validation passes, and
   * a failed native mutation leaves the previously applied effort in place.
   */
  async communicationSetEffort(payload: unknown): Promise<SetSessionEffortOutcome> {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload) || !("effort" in payload)) {
      return { ok: false, reason: "not_ready", detail: "set_session_effort expects an effort value" };
    }
    const requested = (payload as { effort?: unknown }).effort;
    if (this.shuttingDown) return { ok: false, reason: "not_ready", detail: "session is shutting down" };
    if (this.relocating) return { ok: false, reason: "not_ready", detail: "session is relocating" };
    if (this.busy) return { ok: false, reason: "not_ready", detail: "session is busy; stop the turn first" };
    if (this.agentInbox.length > 0) {
      return { ok: false, reason: "not_ready", detail: "a queued turn is waiting; stop it before changing effort" };
    }
    const state = this.sessionEffortState();
    const validation = validateSessionEffort(requested, {
      engine: this.engine.id,
      model: state.model,
      levels: state.supportedEfforts,
    });
    if (!validation.ok) return { ok: false, reason: "invalid_effort", detail: validation.detail };

    if (this.engine.id === "core") {
      // Membership was just proven against the provider-declared levels, so the
      // string IS one of core's own literals here.
      try { this.applyReasoningEffort(validation.effort as ReasoningEffort, undefined, true); }
      catch (error) { return { ok: false, reason: "not_ready", detail: describeError(error) }; }
      return { ok: true, status: this.communicationStatus() };
    }

    const seam = this.engineSettings;
    if (seam === undefined || seam.selectEffort === undefined) {
      return { ok: false, reason: "not_ready", detail: "this engine has no effort control" };
    }
    if (seam.selectEffortAndWait !== undefined) {
      const applied = await seam.selectEffortAndWait(validation.effort);
      if (!applied.ok) return { ok: false, reason: "not_ready", detail: applied.reason };
      return { ok: true, status: this.communicationStatus() };
    }
    // Codex: "selected" is the honest end of the operation — the choice rides
    // the next turn/start, so it stays pending until that turn carries it.
    const change = seam.selectEffort(validation.effort);
    if (!change.ok) return { ok: false, reason: "not_ready", detail: change.reason };
    this.onEngineSettingsChange(change, { effort: validation.effort });
    return { ok: true, status: this.communicationStatus() };
  }

  /**
   * The Sessions API's session-wide model configuration (`set_session_model`,
   * internal main→host op). It is the model twin of `communicationSetEffort`:
   * a session created with an explicit model must be running it BEFORE anything
   * (firstMessage, a restored prompt, the renderer) can start a turn.
   *
   * Why it exists at all: the model a caller names for `create_session` used to
   * be handed to the host as argv and then resolved privately at boot, where a
   * value the live catalog could not match was silently replaced by the
   * engine's default — the caller was told its model was accepted while the
   * session actually ran something else. Now the SAME request is applied and
   * CONFIRMED here: an id the session's own catalog offers nothing for is a
   * structured `invalid_model` refusal (with the ids it does offer), never a
   * quiet default.
   *
   * Refusals are structured, never thrown, and nothing is mutated before
   * validation passes: a failed native mutation leaves the previously applied
   * model in place.
   */
  async communicationSetModel(payload: unknown): Promise<SetSessionModelOutcome> {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload) || !("model" in payload)) {
      return { ok: false, reason: "not_ready", detail: "set_session_model expects a model value" };
    }
    const requested = (payload as { model?: unknown }).model;
    if (this.shuttingDown) return { ok: false, reason: "not_ready", detail: "session is shutting down" };
    if (this.relocating) return { ok: false, reason: "not_ready", detail: "session is relocating" };
    if (this.busy) return { ok: false, reason: "not_ready", detail: "session is busy; stop the turn first" };
    if (this.agentInbox.length > 0) {
      return { ok: false, reason: "not_ready", detail: "a queued turn is waiting; stop it before changing model" };
    }
    const seam = this.engineSettings;
    if (this.engine.id === "core" || seam === undefined) {
      return { ok: false, reason: "not_ready", detail: "this engine has no model control" };
    }
    const available = seam.models().map((choice) => choice.id);
    const refuse = (reason: "invalid_type" | "no_models" | "not_advertised"): SetSessionModelOutcome => ({
      ok: false,
      reason: "invalid_model",
      detail: `engine=${this.engine.id}; model=${JSON.stringify(requested)}; available=${JSON.stringify(available)}; reason=${reason}`,
    });
    // An empty or whitespace-only request is a malformed value, not a model the
    // account failed to offer.
    if (typeof requested !== "string" || requested.trim() === "") return refuse("invalid_type");
    if (available.length === 0) return refuse("no_models");
    // The engine maps the request onto its OWN vocabulary: Claude's catalog
    // carries both the wire `value` (`haiku`) and the full `resolvedModel` the
    // CLI reports (`claude-haiku-5-5`), and either names the same model. An
    // engine with no mapping keeps the exact-membership rule.
    const resolved = seam.resolveModelId !== undefined
      ? seam.resolveModelId(requested)
      : (available.includes(requested) ? requested : null);
    if (resolved === null) return refuse("not_advertised");

    if (seam.selectModelAndWait !== undefined) {
      // Claude: the change is applied over an acknowledged control request, so
      // "configured" means the CLI really adopted it.
      const applied = await seam.selectModelAndWait(resolved);
      if (!applied.ok) return { ok: false, reason: "not_ready", detail: applied.reason };
      return { ok: true, status: this.communicationStatus() };
    }
    // Codex: "selected" is the honest end of the operation — the choice rides
    // the next turn/start, so it stays pending until that turn carries it.
    const change = seam.selectModel(resolved);
    if (!change.ok) return { ok: false, reason: "not_ready", detail: change.reason };
    this.onEngineSettingsChange(change, { model: resolved });
    return { ok: true, status: this.communicationStatus() };
  }

  /**
   * Sessions API `cancel_turn`. The Stop button's own path
   * (onCancel) with an explicit answer for the states where there is nothing
   * to stop. Idle is not an error, and a second call during one turn is safe.
   */
  communicationCancelTurn(): { cancelled: boolean; reason?: "idle" | "closing" | "relocating"; turnId?: string } {
    if (this.shuttingDown) return { cancelled: false, reason: "closing" };
    if (this.relocating) return { cancelled: false, reason: "relocating" };
    if (!this.busy) return { cancelled: false, reason: "idle" };
    const turnId = this.turnId ?? undefined;
    this.onCancel();
    return turnId === undefined ? { cancelled: true } : { cancelled: true, turnId };
  }

  /** Sessions API `read_session_events`: long-poll over this session's public event stream. */
  communicationReadEvents(raw: unknown, signal?: AbortSignal): Promise<import("@anycode/core/sessions-api-contract").SessionEventsPage> {
    return this.outbound.eventFeed.read(readSessionEventsSchema.parse(raw), signal);
  }

  /**
   * parked approvals for the Sessions API. `description` is the
   * scrubbed one-line summary (never the raw input); `answerable` is false for
   * the two asks that need a human reading or typing in AnyCode.
   */
  communicationPendingApprovals(): Array<{ approvalId: string; tool: string; description: string; presented: boolean; expiresInMs: number | null; answerable: boolean }> {
    return this.broker.pendingSnapshot().map((ask) => ({
      approvalId: ask.requestId,
      tool: ask.toolName,
      description: describeApproval(ask.toolName, ask.input),
      presented: ask.presented,
      expiresInMs: ask.expiresInMs,
      answerable: isAnswerableApproval(ask.toolName),
    }));
  }

  /**
   * an answer from the Sessions API. A not-answerable ask is
   * refused WITHOUT settling, so the UI modal stays the only way to answer it.
   */
  communicationAnswerApproval(raw: unknown): ExternalAnswer | { result: "not_answerable" } {
    const input = answerApprovalSchema.parse(raw);
    const tool = this.broker.pendingToolName(input.approvalId);
    if (tool !== undefined && !isAnswerableApproval(tool)) return { result: "not_answerable" };
    return this.broker.respondExternal(input.approvalId, input.decision);
  }

  private peerDrain?: Pick<ReturnType<typeof import("./session-peer-drain.js").createSessionPeerDrainTransport>, "request" | "consume" | "discard">;
  private readonly registeredPeerMessages = new Set<string>();
  private peerDrainPending = false;
  configurePeerDrain(port: NonNullable<Session["peerDrain"]>): void { this.peerDrain = port; }
  private peerTurnSequence = 0;
  private peerTurnObserver?: (event: SessionPeerTurnPublication) => void;
  observePeerTurns(observer: (event: SessionPeerTurnPublication) => void): void { this.peerTurnObserver = observer; }
  private publishPeerTurn(event: SessionPeerTurnPublication): void {
    try { this.peerTurnObserver?.(event); } catch { /* observation cannot interrupt the turn */ }
  }

  private agentDeliveryObserver?: (delivery: AgentDelivery) => void;
  observeAgentDeliveries(observer: (delivery: AgentDelivery) => void): void { this.agentDeliveryObserver = observer; }

  private publishAgentDelivery(delivery: AgentDelivery): void {
    if (delivery.state === "rejected") {
      this.registeredPeerMessages.delete(delivery.envelope.messageId);
      // Every rejection of a queued downgraded envelope (Stop, close, terminal
      // drain, refused turn) retires its marker; the drain path reads it first.
      this.nextTurnDowngrades.delete(delivery.envelope.messageId);
    }
    this.agentDeliveries.set(delivery.envelope.messageId, { ...delivery });
    this.outbound.emit({ type: "agent_message", delivery: { ...delivery } });
    try { this.agentDeliveryObserver?.({ ...delivery }); } catch { /* persistence observation cannot affect delivery */ }
  }

  /**
   * Settles ONE in-flight Core seam injection.
   *
   * Returns false when the injection was already settled (Stop, the close or
   * the child terminal rejected it first): the late promise is then dropped
   * on purpose — a stale settlement must never reopen a finished delivery.
   * On the acknowledged path the message is bound to the turn that was
   * running WHEN THE ENVELOPE ARRIVED (`hostTurnId`), never to a turn that
   * started later.
   */
  private settleCoreInjection(
    messageId: string,
    outcome: { state: "acknowledged"; nativeTurnId: string } | { state: "rejected"; detail: string },
  ): boolean {
    const pending = this.pendingCoreInjections.get(messageId);
    if (pending === undefined) return false;
    this.pendingCoreInjections.delete(messageId);
    if (outcome.state === "acknowledged") {
      this.messageTurns.set(messageId, { hostTurnId: pending.hostTurnId, nativeTurnId: outcome.nativeTurnId });
      this.publishAgentDelivery({
        envelope: pending.envelope,
        state: "acknowledged",
        // The frame is IN the model's input; nothing proves the model read
        // or obeyed it. The wording says exactly that.
        detail: "Inserted at Core loop boundary; model application unverified",
        deliveryKind: "core_seam",
      });
      return true;
    }
    this.publishAgentDelivery({ envelope: pending.envelope, state: "rejected", detail: outcome.detail });
    return true;
  }

  /**
   * Rejects every in-flight Core injection with ONE honest reason: a
   * terminal boundary (Stop, the close, the child terminal) took the turn
   * away before the frame could reach the seam. The envelope is NOT
   * silently re-run as a next turn — an undelivered steer belongs to the
   * caller, which may retry it explicitly.
   */
  private rejectPendingCoreInjections(detail: string): void {
    for (const messageId of [...this.pendingCoreInjections.keys()]) {
      this.settleCoreInjection(messageId, { state: "rejected", detail });
    }
  }

  /**
   * The Core-only gate for a mid-turn injection.
   *
   * A seam exists only while a Core turn is RUNNING and the loop itself
   * reports itself ready for an injection. Every other state is an honest
   * refusal WITH its reason — never a silent drop and never a fabricated
   * acceptance.
   */
  private coreSeamRefusal(): { detail: string; reasonCode?: "core_seam_inactive" } | undefined {
    if (this.shuttingDown || this.relocating) return { detail: "Session unavailable" };
    if (this.child !== undefined && this.childTerminalFinalized) return { detail: "Session unavailable" };
    if (this.postureBlocked(false)) return { detail: "Session posture unavailable" };
    // The three seam-inactive refusals: a next_turn send would be accepted.
    if (!this.busy) return { detail: "Core steering requires a running core turn; use next_turn", reasonCode: "core_seam_inactive" };
    if (!this.engine.steer) return { detail: "Core steering is unavailable; use next_turn", reasonCode: "core_seam_inactive" };
    if (!this.engine.steeringStatus?.().ready) return { detail: "Core steering is not ready for injection; use next_turn", reasonCode: "core_seam_inactive" };
    return undefined;
  }

  /**
   * rework (Opus defects 1+3): the UI's own steer_message —
   * core-engine only, and NEVER through the agent_message delivery protocol,
   * whose transcript blocks would render Codex-worded "Delivery:
   * acknowledged — app-server accepted input…" prose and delete the
   * just-rendered user_injected bubble. Codex UI steers keep their
   * pre-branch route (receiveAgentMessage) verbatim — codex behaviour is
   * unchanged from this branch.
   *
   * Never loses a message: on core, every path that cannot deliver into the
   * running turn (idle, relocating, engine refusal — Stop, ceiling,
   * deadline, pre-loop failure, superseded text) replies `steer_requeued`;
   * the renderer moves the pending bubble into its prompt queue, which the
   * existing drainer delivers as the next turn. On success the steer resolves
   * only when the loop actually flushed the frame at the legal seam — the
   * user_injected event owns the transcript side. If the turn ends before
   * the seam (final text-only step, cancel), the renderer's loop_end re-queue
   * picks the still-pending bubble up and the later steer_requeued is a no-op
   * (opus2 F1: the renderer records the id as already re-queued).
   */
  private handleUiSteerMessage(requestId: string, text: string): void {
    if (this.engine.id === "acp") {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "not_ready" });
      return;
    }
    if (this.postureBlocked()) {
      // Frame diagnostic only: no terminal claim and no automatic requeue.
      this.outbound.sendDirect({ type: "user_message_unavailable", requestId, reason: "posture_unavailable" });
      return;
    }
    if (this.engine.id !== "core" || this.engine.steer === undefined) {
      // Non-core engines keep the pre-branch envelope route verbatim.
      void this.receiveAgentMessage({ messageId: requestId, sender: "local-supervisor-ui", recipientSessionId: this.sessionId, kind: "agent_message", payload: text, mode: "steer", createdAt: new Date().toISOString() });
      return;
    }
    if (this.child !== undefined && !this.shuttingDown && (!this.busy || this.relocating)) {
      // A child surface has no renderer prompt queue to drain a `steer_requeued`
      // text, and its composer can send a steer from a stale host_ready verdict,
      // e.g. before the child's first turn has started. A steer that reaches a
      // child with no running turn is the ordinary user message it would have
      // been: the host starts the turn (or refuses it) under the same request
      // id, exactly once. After a turn the child stays busy through teardown or
      // is terminal-latched, where onUserMessage answers `turn_rejected`.
      this.onUserMessage(requestId, text);
      return;
    }
    if (this.shuttingDown || !this.busy || this.relocating) {
      // Cross-review F2: the text rides the refusal so a renderer that
      // reloaded between send and refusal (its pendingSteers entry died with
      // performReset) can still re-queue the user's words from the replayed
      // message.
      this.outbound.emit({ type: "steer_requeued", requestId, reason: this.shuttingDown ? "shutting down" : "No active core turn", text });
      return;
    }
    const receivingTurnId = this.turnId;
    // Cross-review F3: remember the accepted-but-undelivered steer so the
    // per-connect session_checkpoint can project it to a reconnecting
    // renderer (pendingSteers). Cleared ONLY here, by this steer's own
    // promise settling: on delivery (the then() below), on refusal (the
    // catch() below — steer_requeued carries the text). There is NO separate
    // turn-teardown sweep: a frame that never flushes at the seam rejects
    // through the ENGINE (the loop's failUndeliveredSteers/onDelivered(-1)
    // path fires the catch below), which is what empties the slot.
    this.pendingUiSteers.push({ requestId, text });
    void this.engine
      .steer(text)
      .then((ack) => {
        // Delivered into the running turn at the legal seam. The
        // user_injected event owns the transcript; messageTurns keeps the
        // correlation for status consumers.
        this.pendingUiSteers = this.pendingUiSteers.filter((entry) => entry.requestId !== requestId);
        this.outbound.settleRequest(requestId);
        this.messageTurns.set(requestId, { hostTurnId: receivingTurnId, nativeTurnId: ack.turnId });
        this.resumeChildUiSettlement();
      })
      .catch(() => {
        // Honest loss report — CoreEngine rejects only when the frame cannot
        // land in THIS turn (Stop, ceiling/deadline, pre-loop failure,
        // superseded, turn raced to idle). The renderer re-queues the text.
        if (this.child !== undefined && !this.shuttingDown && !this.childTerminalFinalized) {
          if (!this.steerQueue.some(entry => entry.requestId === requestId)) this.enqueueSteerMessage(requestId, text);
          if (this.steerQueue.some(entry => entry.requestId === requestId)) {
            this.outbound.emit({ type: "steer_requeued", requestId, reason: "core turn ended before injection", text, hostQueued: true });
          }
        } else if (this.child !== undefined) {
          this.outbound.emit({ type: "turn_rejected", requestId, reason: "not_ready" });
        } else {
          this.outbound.emit({ type: "steer_requeued", requestId, reason: "core turn ended before injection", text });
        }
        this.pendingUiSteers = this.pendingUiSteers.filter((entry) => entry.requestId !== requestId);
        this.resumeChildUiSettlement();
      });
  }

  private deferChildUiSettlement(): Promise<"terminal" | "drained" | "blocked"> {
    return new Promise((resolve) => {
      this.childUiSettlementWaiters.push(resolve);
    });
  }

  /**
   * Re-runs the parked terminal/queue-settlement check once the last
   * in-flight UI steer settled (delivered, or moved into the child steer
   * queue). Never awaited from the turn whose end rejects the steer.
   */
  private resumeChildUiSettlement(): void {
    if (this.pendingUiSteers.length > 0 || this.childUiSettlementWaiters.length === 0) return;
    const waiters = this.childUiSettlementWaiters.splice(0);
    const release = (result: "terminal" | "drained" | "blocked"): void => {
      for (const waiter of waiters) waiter(result);
    };
    let rerun: Promise<"terminal" | "drained" | "blocked"> | undefined;
    try {
      rerun = this.onChildTurnSettled();
    } catch (error) {
      console.error(`[host] child settlement re-run threw: ${describeError(error)}`);
      release("blocked");
      return;
    }
    // undefined = a queued steer started its own turn, which owns `busy`.
    if (rerun === undefined) release("drained");
    else void rerun.then(release, () => release("blocked"));
  }

  /** Messages accepted as next_turn after a seam-inactive steer; they keep their kind on the later acknowledgement. */
  private nextTurnDowngrades = new Set<string>();

  /**
   * True only for a steer from THIS child's owning parent (main stamps
   * `parent-session:<parent id>`; peers and every other sender never match)
   * that the Core seam refuses solely because it is not active yet. Terminal,
   * posture and closed refusals carry no `core_seam_inactive` code and stay
   * rejected.
   */
  private downgradesSteerToNextTurn(envelope: AgentEnvelope): boolean {
    if (envelope.mode !== "steer" || this.engine.id !== "core") return false;
    const parent = this.child?.parentSessionId;
    if (parent === undefined || envelope.sender !== `parent-session:${parent}`) return false;
    return this.coreSeamRefusal()?.reasonCode === "core_seam_inactive";
  }

  async receiveAgentMessage(envelope: AgentEnvelope, mainRegistered = false): Promise<AgentDelivery> {
    const existing = this.agentDeliveries.get(envelope.messageId);
    if (existing) return existing;
    if (this.postureBlocked(false)) {
      const delivery: AgentDelivery = { envelope, state: "rejected", detail: "Session posture unavailable" };
      this.publishAgentDelivery(delivery);
      return delivery;
    }
    if (envelope.recipientSessionId !== this.sessionId || this.shuttingDown || this.relocating || (this.child !== undefined && this.childTerminalFinalized)) {
      const delivery: AgentDelivery = { envelope, state: "rejected", detail: "Session unavailable" };
      this.publishAgentDelivery(delivery);
      return delivery;
    }
    if (this.downgradesSteerToNextTurn(envelope)) {
      // The owning parent's steer met a Core seam that is not active yet (no
      // running turn): accept it on the next_turn path under the SAME id, as
      // ONE ledger record. No rejected record is ever published first.
      if (this.agentInbox.length >= 32) {
        this.publishAgentDelivery({ envelope, state: "rejected", detail: "Inbox full" });
        return this.agentDeliveries.get(envelope.messageId)!;
      }
      this.nextTurnDowngrades.add(envelope.messageId);
      this.publishAgentDelivery({ envelope, state: "queued", deliveryKind: "next_turn" });
      this.agentInbox.push(envelope);
      this.drainAgentInbox();
      return this.agentDeliveries.get(envelope.messageId)!;
    }
    const delivery: AgentDelivery = { envelope, state: "queued" };
    this.publishAgentDelivery(delivery);
    if (envelope.mode === "steer") {
      if (this.engine.id === "core") {
        // CORE: the envelope is injected into the RUNNING turn at the
        // loop's legal seam (right before the next provider request), never
        // by aborting or restarting a healthy turn. The answer returns at
        // ONCE (`queued`) so the caller's own request cannot expire while a
        // long tool is still running; the eventual delivery is published on
        // the observer/ledger channel when the frame lands or the turn ends.
        const refusal = this.coreSeamRefusal();
        if (refusal !== undefined) {
          delivery.state = "rejected";
          delivery.detail = refusal.detail;
          if (refusal.reasonCode !== undefined) delivery.reasonCode = refusal.reasonCode;
          this.publishAgentDelivery(delivery);
          return this.agentDeliveries.get(envelope.messageId)!;
        }
        const receivingTurnId = this.turnId;
        this.pendingCoreInjections.set(envelope.messageId, { envelope, hostTurnId: receivingTurnId });
        const engine = this.engine;
        const settleRejected = (error: unknown): void => {
          // No silent next-turn fallback for an EXPLICIT steer: the caller
          // asked for a mid-turn injection and the host reports honestly
          // that the frame did not reach the model.
          this.settleCoreInjection(envelope.messageId, { state: "rejected", detail: describeError(error) });
        };
        try {
          void engine.steer!(agentMessageText(envelope)).then(
            (ack) => {
              this.settleCoreInjection(envelope.messageId, { state: "acknowledged", nativeTurnId: ack.turnId });
            },
            settleRejected,
          );
        } catch (error) {
          // An engine that refuses SYNCHRONOUSLY must still settle the
          // delivery — a queued injection may never stay queued forever.
          settleRejected(error);
        }
        return this.agentDeliveries.get(envelope.messageId)!;
      }
      // Agent-to-agent steers into a NATIVE engine
      // keep the PRE-BRANCH protocol and timing verbatim — the native
      // app-server takes the input on its own channel.
      if (!this.busy || !this.engine.steer) {
        delivery.state = "rejected";
        delivery.detail = "Steering requires an active supported Codex turn; use next_turn";
      } else {
        try {
          const receivingTurnId = this.turnId;
          const ack = await this.engine.steer(agentMessageText(envelope));
          this.messageTurns.set(envelope.messageId, { hostTurnId: receivingTurnId, nativeTurnId: ack.turnId });
          delivery.state = "acknowledged";
          delivery.detail = `app-server accepted input for turn ${ack.turnId}; model application unverified`;
        } catch (error) {
          delivery.state = (error as { deliveryState?: string }).deliveryState === "unknown" ? "unknown" : "rejected";
          delivery.detail = describeError(error);
        }
      }
      this.publishAgentDelivery(delivery);
    } else if (this.agentInbox.length >= 32) {
      delivery.state = "rejected";
      delivery.detail = "Inbox full";
      this.publishAgentDelivery(delivery);
    } else {
      if (mainRegistered) this.registeredPeerMessages.add(envelope.messageId);
      this.agentInbox.push(envelope);
      this.drainAgentInbox();
    }
    return this.agentDeliveries.get(envelope.messageId)!;
  }

  private agentDisplayCards: AgentDisplayCard[] = [];

  restoreAgentDisplay(cards: AgentDisplayCard[]): void {
    this.agentDisplayCards = cards;
    this.outbound.sendDirect({ type: "agent_message_display", cards });
  }

  restoreAgentMessages(deliveries: AgentDelivery[]): void {
    for (const delivery of deliveries) {
      if (delivery.envelope.recipientSessionId === this.sessionId && !this.agentDeliveries.has(delivery.envelope.messageId)) this.publishAgentDelivery(delivery);
    }
  }

  agentMessageStatus(messageId: string): AgentDelivery | undefined {
    return this.agentDeliveries.get(messageId);
  }

  private drainAgentInbox(settledChild = false): boolean {
    if (this.postureBlocked()) return false;
    if ((!settledChild && (this.busy || this.currentTurn !== null)) || this.shuttingDown || this.relocating || this.childTerminalFinalized) return false;
    // Settlement must finish synchronously before the child terminal is latched.
    // Refuse marked heads rather than leave work awaiting a future idle boundary.
    while (settledChild && this.agentInbox[0] && this.registeredPeerMessages.has(this.agentInbox[0].messageId)) {
      const envelope = this.agentInbox.shift()!;
      this.registeredPeerMessages.delete(envelope.messageId);
      this.publishAgentDelivery({ envelope, state: "rejected", detail: "Session unavailable before peer drain" });
    }
    if (this.peerDrainPending && !settledChild) return false;
    const head = this.agentInbox[0];
    if (head && this.registeredPeerMessages.has(head.messageId)) {
      this.peerDrainPending = true;
      const port = this.peerDrain;
      void (async () => {
        const permit = await port?.request(head.messageId).catch(() => null);
        this.peerDrainPending = false;
        const retained = this.agentInbox[0] === head;
        if (!retained || this.busy || this.currentTurn !== null || this.shuttingDown || this.relocating || this.childTerminalFinalized || this.postureBlocked()) {
          if (permit) port?.discard(permit);
          if (retained && !this.busy && this.currentTurn === null) {
            this.agentInbox.shift(); this.registeredPeerMessages.delete(head.messageId);
            this.publishAgentDelivery({ envelope: head, state: "rejected", detail: "Session unavailable before peer drain" });
          }
          return;
        }
        this.agentInbox.shift(); this.registeredPeerMessages.delete(head.messageId);
        const started = !!permit && !!port?.consume(permit) && this.acceptUserMessage(head.messageId, agentMessageText(head), undefined, "system");
        if (started) this.messageTurns.set(head.messageId, { hostTurnId: this.turnId });
        this.publishAgentDelivery({ envelope: head, state: started ? "acknowledged" : "rejected", detail: started ? "Host started a next turn; model application unverified" : "Peer drain authorization refused" });
        if (!started) this.drainAgentInbox();
      })();
      return false;
    }
    const envelope = this.agentInbox.shift();
    if (!envelope) return false;
    if (settledChild) this.busy = false;
    const started = this.acceptUserMessage(envelope.messageId, agentMessageText(envelope), undefined, "system");
    if (started) this.messageTurns.set(envelope.messageId, { hostTurnId: this.turnId });
    const downgraded = this.nextTurnDowngrades.delete(envelope.messageId);
    this.publishAgentDelivery({
      envelope,
      state: started ? "acknowledged" : "rejected",
      detail: started ? "Host started a next turn; model application unverified" : "Turn refused",
      ...(started && downgraded ? { deliveryKind: "next_turn" as const } : {}),
    });
    return started;
  }

  closeAdmissions(): void {
    this.shuttingDown = true;
    this.clearActivityTelemetry();
    this.orchestrationController?.invalidate();
    this.publishActivity();
    this.pendingEngineEffort = undefined;
    this.pendingEngineFast = undefined;
    this.inFlightEngineEffort = undefined;
    this.settingsGeneration++;
    // same disarm as shutdown() — once admissions close, the
    // session is on its terminal path and the disconnect grace timer must
    // never fire past the real settlement.
    if (this.reconnectGraceTimer !== null) {
      clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = null;
    }
    // A blocked posture cannot safely turn retained work into a terminal
    // result. Keep the in-memory inbox; shutdown does not make it durable.
    while (!this.postureBlocked() && this.agentInbox.length > 0) {
      const envelope = this.agentInbox.shift();
      if (envelope) this.publishAgentDelivery({ envelope, state: "rejected", detail: "Session closing before queued delivery" });
    }
  }

  /** Graceful shutdown: abort the turn, release parked asks, await turn teardown. */
  async shutdown(): Promise<void> {
    // CUT-S2 §10.11.1 N1: flipped FIRST, strictly before abort/
    // denyAll/dispose below, so teardown woken by the abort already sees it.
    this.closeAdmissions();
    // review F3: the in-tool liveness interval must not survive
    // the session — clear it before any teardown await can interleave.
    this.disarmChildToolLiveness();
    this.cancelChildProgressTimer();
    // shutdown is the terminal settlement — disarm the reconnect
    // grace window so its timer can never fire a disconnect-origin denyAll
    // after (or beside) the shutdown settlement below.
    if (this.reconnectGraceTimer !== null) {
      clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = null;
    }
    // shutdown is a terminal boundary — the live turn's pending
    // prompt dies with it (a respawned host re-derives nothing). "cancelled":
    // an in-flight prompt's frame may never land; retire the bubble.
    this.pendingPrompt = null;
    this.pushPendingPrompt("cancelled");
    // Slice P7.25/F3: release the LSP status subscription so no transition after
    // this point can push onto a shut-down session, and no listener reference
    // leaks past the session's life. (The host reaps lspManager BEFORE calling
    // shutdown, so the final "all disposed" snapshot already rode out as a valid
    // push; this guards everything strictly after teardown begins.) uiReady is
    // flipped false as a belt-and-braces gate for any in-flight microtask.
    this.uiReady = false;
    this.lspUnsubscribe?.();
    this.lspUnsubscribe = undefined;
    this.backgroundChildrenUnsubscribe?.();
    this.backgroundChildrenUnsubscribe = undefined;
    // release the tasks settled listener with the same
    // push-after-dispose discipline as the LSP/background-children seams above.
    this.tasksSettledUnsubscribe?.();
    this.tasksSettledUnsubscribe = undefined;
    this.engineSettingsUnsubscribe?.();
    this.engineSettingsUnsubscribe = undefined;
    // slice 3 §3: closing this session's tab is a deliberate decision
    // to give up on any detached background child it spawned — nobody
    // remains to receive an eventual report, and an orphaned child process is
    // worse than a lost report. This is now an EXPLICIT registry sweep, not a
    // side effect of `this.abort.abort()` below: slice 3 disarms a detached
    // child's abort listener at admit time (child-session-port.ts) precisely
    // so that Stop-cancelling the turn that spawned it no longer cancels the
    // child — shutdown is the one place that still deliberately does.
    this.backgroundChildren?.cancelAll();
    if (this.abort) {
      this.abort.abort();
    }
    this.broker.denyAll("shutting down", "shutdown");
    // Disposal starts before awaiting the turn. External engines may need this
    // escalation to make an abort-observing generator terminate within main's
    // host force-kill deadline.
    let disposal: Promise<void>;
    try {
      disposal = this.engine.dispose("host-shutdown");
    } catch (error) {
      // Engine adapters are required to return a bounded promise, but host
      // shutdown must remain fail-soft if a future adapter throws before it
      // can do so. The turn is still awaited below.
      console.error(`[host] engine dispose threw during shutdown: ${describeError(error)}`);
      disposal = Promise.resolve();
    }
    // CUT-S2 §10.12.1/§10.12.2: a snapshot-await of `this.currentTurn`
    // (the pre-fix shape) misses a FRESH turn a drain synchronously
    // re-points it to (onChildTurnSettled / finalizeChildTerminal's
    // re-check) — that new turn's own teardown (including its own
    // finalizeChildTerminal/flushHistory) would run on the disposed engine,
    // unobserved. Reentrant wait instead: loop until the SAME promise is
    // observed twice in a row (or null). Termination: admission happens at
    // exactly four gated points (route() funnel / startProgrammaticTurn /
    // both drain points), so no NEW op is admitted after the flag is set;
    // `currentTurn` is the SINGLE wait primitive — it tracks turn teardown,
    // worktree exits, rewinds and continuations — so iterations are bounded
    // by ops admitted before the flag, plus one. The loop (vs a snapshot) is
    // the STRUCTURAL backstop for an admission point a future audit misses —
    // pinned by §10.12.2's white-box test.
    let seen: Promise<void> | null = null;
    while (this.currentTurn !== null && this.currentTurn !== seen) {
      seen = this.currentTurn;
      await Promise.allSettled([seen]);
    }
    await Promise.allSettled([disposal]);
    await this.contextWriteTail;
    // cross-review finding 4: the LAST finish a settling turn
    // emitted may still be STAGED for the usage audit (cross-review finding
    // 1 made the write provisional until the step is certain) — hand it to
    // the write-behind sink and AWAIT the sink's queue drain, so the write
    // settles strictly before the host's shutdown sequence closes the
    // database (mirrors historySink.flush() in the same drain window). Both
    // steps are fail-soft: the flush helper contains a throwing sink, and a
    // drain failure/rejection is swallowed — teardown must never hang here.
    this.flushPendingUsageAuditRow();
    try {
      await this.usageAudit?.sink.flush?.();
    } catch (error) {
      console.error(`[host] usage audit flush failed: ${describeError(error)}`);
    }
    // GitHub #36: compaction rows are presentation, but a row written here is
    // the ONLY copy of a failed compaction's reason — drain its queue in the
    // same pre-close window as the sinks above (fail-soft, never hangs).
    try {
      await this.compactionRecords?.flush();
    } catch (error) {
      console.error(`[host] compaction record flush failed: ${describeError(error)}`);
    }
    this.outbound.observeEmissions(undefined);
    this.permissionModeListener = undefined;
    this.orchestrateListener = undefined;
    this.presentationJournal.clear();
    this.detachedCardStates.clear();
    this.claudeBackgroundTasks.clear();
    this.engineBackgroundAgentCount = 0;
    this.engineBackgroundAgentWaiting = [];
  }

  private route(raw: unknown, canonicalHydrated = false): void {
    const parsed = uiToHostMessageSchema.safeParse(raw);
    if (!parsed.success) {
      // A valid bounded correlation ID lets the caller recover its whole draft.
      // Never reflect malformed payloads or unbounded data into a response.
      if (raw !== null && typeof raw === "object" && "type" in raw && raw.type === "user_message" && "requestId" in raw && typeof raw.requestId === "string" && raw.requestId.length > 0 && raw.requestId.length <= 128) {
        this.outbound.sendDirect({ type: "user_message_invalid", requestId: raw.requestId });
      }
      if (raw !== null && typeof raw === "object" && "type" in raw && raw.type === "engine_switch_request" && "requestId" in raw && typeof raw.requestId === "string" && raw.requestId.length > 0 && raw.requestId.length <= 128) {
        this.failEngineSwitch(raw.requestId,"Invalid engine switch selection.");
      }
      // Fail-closed: garbage can never grant a permission or start a turn.
      console.warn("[host] dropped invalid UI message:", parsed.error.issues);
      return;
    }
    const message = parsed.data;
    if (!this.shuttingDown && this.runtimeHydration && !canonicalHydrated && message.type !== "cancel_turn" && message.type !== "permission_response") {
      // Preserve wire order while a checked native read is outstanding. A
      // delayed snapshot must never replace a turn admitted after ui_ready.
      this.runtimeHydrationInbound.push({raw,generation:this.boundGeneration});
      return;
    }
    // CUT-S2 §10.12.1: the SINGLE admission funnel for every wire
    // message once shutdown has begun — default-deny: new message types are
    // shutdown-safe by construction, not by a per-case audit (the class of
    // bug this replaces: §10.11.1's own point-gates missed ui_ready's
    // continuation, exit_worktree, and rewind_request). Three carve-outs get
    // an honest reply (each starts trackable work the caller is owed an
    // answer about); everything else is a silent drop (the renderer is
    // attached to a dying host — replies to informational requests are moot).
    if (this.shuttingDown) {
      switch (message.type) {
        case "engine_switch_request":
          this.failEngineSwitch(message.requestId,"The session is closing. Reconnect and try again.");
          break;
        case "steer_message":
        // 4110 rework: core gets an honest re-queue reply — the dying host
        // can no longer inject; the renderer keeps the text in its prompt
        // queue. Non-core engines keep the pre-branch envelope route.
        this.handleUiSteerMessage(message.requestId, message.text);
        return;
      case "user_message":
          if (message.orchestrate !== undefined) this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "orchestrate_unavailable" });
          else if (this.postureBlocked()) this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "posture_unavailable" });
          else this.outbound.emit({ type: "turn_rejected", requestId: message.requestId, reason: "not_ready" });
          break;
        case "set_orchestrate":
          if (message.requestId !== undefined) this.outbound.sendDirect({ type: "orchestrate_result", requestId: message.requestId, outcome: "rejected", reason: "unavailable" });
          break;
        case "exit_worktree":
          this.outbound.sendDirect({
            type: "worktree_notice",
            message: "Cannot exit the worktree: the session is shutting down.",
          });
          break;
        case "rewind_request":
          this.outbound.sendDirect({
            type: "rewind_result",
            requestId: message.requestId,
            ok: false,
            reason: "shutting down",
            conversationRestored: false,
            restoredPaths: null,
          });
          break;
        case "compact_request":
          // GitHub #14: the caller asked for a manual compaction the dying
          // host can no longer start — an honest, visible refusal (same reply
          // shape onCompact itself sends, but reached here before the main
          // switch because this funnel returns early).
          this.outbound.sendDirect({ type: "compact_rejected", reason: "This session is closing." });
          break;
        default:
          break;
      }
      return;
    }
    if (message.type === "ui_ready" && this.runtimeHistory && !canonicalHydrated) {
      const sequence = ++this.runtimeHydrationSequence;
      const generation = this.boundGeneration;
      const engine = this.engine;
      const priorTurn = this.currentTurn;
      const hydration = Promise.resolve(priorTurn).then(() => this.restoreRuntimeOrchestration()).then(() => this.runtimeHistory!.hydrate(engine)).then(state => {
        if (this.shuttingDown || sequence !== this.runtimeHydrationSequence || generation !== this.boundGeneration) return;
        if (engine !== this.engine) { this.route(raw); return; }
        this.sessionHistory = buildSessionHistory(state.items,this.historyMaxItems,this.bootTurnErrors);
        this.switchBoundaries.splice(0,this.switchBoundaries.length,...state.boundaries.map(boundary => ({
          type:"agent_event" as const,turnId:ENGINE_SWITCH_TURN_ID,boundaryId:boundary.id,
          ...(boundary.afterItemId ? {boundaryAfter:boundary.afterItemId} : {}),
          event:{type:"engine_notice" as const,level:"info" as const,message:boundary.text},
        })));
        this.route(raw,true);
        this.pushRuntimeInputRecovery();
      }).catch(error => {
        if (!this.shuttingDown && sequence === this.runtimeHydrationSequence && generation === this.boundGeneration) {
          // A native read may be unavailable after Stop or transport close. Keep
          // the durable conversation usable and expose the unresolved delivery.
          const state = this.runtimeHistory!.state();
          this.sessionHistory = buildSessionHistory(state.items,this.historyMaxItems,this.bootTurnErrors);
          this.route(raw,true);
          this.pushRuntimeInputRecovery();
          this.outbound.sendDirect({type:"agent_event",turnId:ENGINE_SWITCH_TURN_ID,event:{type:"engine_notice",level:"warning",message:`Could not refresh native history: ${describeError(error)}`}});
        }
      }).finally(() => {
        if (this.runtimeHydration !== hydration) return;
        this.runtimeHydration = null;
        const queued = this.runtimeHydrationInbound.splice(0);
        for (const entry of queued) if (!this.shuttingDown && entry.generation === this.boundGeneration) this.route(entry.raw);
      });
      this.runtimeHydration = hydration;
      return;
    }
    switch (message.type) {
      case "runtime_input_discard":
        this.runtimeHistory?.discard(message.turnId);
        return;
      case "ui_ready":

        // status pushes are safe from here on. Set BEFORE the snapshot cascade
        // below (which already pushes the current lsp_status).
        this.uiReady = true;
        // a (re)attaching renderer starts with empty task output.
        this.uiTaskOutputCursors.clear();
        // CUT-S2 §2.6.3: child-ready fires on the FIRST ui_ready only —
        // never before (nothing was listening yet) and never again on a later
        // reconnect (Open re-attaching to an already-running child).
        if (this.child !== undefined && !this.childReadySent) {
          this.childReadySent = true;
          this.child.onReady();
        }
        const presentation = enginePresentation(this.engine, this.engineSettings);
        this.advertisedCapabilities = presentation?.capabilities;
        const bootEffortAdjustment = this.bootEffortAdjustment;
        this.bootEffortAdjustment = undefined;
        this.outbound.sendDirect({
          type: "host_ready",
          ...(this.engineSwitchCoordinator ? { engineSwitch: { enabled: true as const, generation: this.engineSwitchCoordinator.generation } } : {}),
          workspace: this.workspace,
          ...(this.projectRoot !== this.workspace ? { projectRoot: this.projectRoot } : {}),
          ...(this.worktree !== undefined ? { worktree: this.worktree } : {}),
          mode: this.engine.mode(),
          model: this.model,
          sessionId: this.sessionId,
          ...(this.turnId !== null && this.lastTurnRequest !== undefined ? { activeTurn: { turnId: this.turnId, requestId: this.lastTurnRequest.requestId, ...(this.turnStartedAt !== undefined ? { startedAt: this.turnStartedAt } : {}) } } : {}),
          orchestration: { ...(message.orchestrationProtocol === 1 ? { revision: ++this.orchestrationRevision } : {}), enabled: this.orchestrate, available: this.orchestrationAvailable() && !this.postureBlocked(), ...(!this.orchestrationAvailable() ? { reason: "unavailable" } : {}), posture: this.orchestrationPosture !== "stable" ? this.orchestrationPosture : this.orchestrationController?.state.status ?? (this.orchestrate ? "on" : "off") },
          ...(message.orchestrationProtocol === 1 && this.boundGeneration !== null ? { orchestrationProtocol: { version: 1 as const, hostIncarnation: this.hostIncarnation, connectionId: this.boundGeneration, atomicSubmit: this.orchestrationAvailable(), correlatedToggle: this.orchestrationAvailable() } } : {}),
          ...(this.checkpointContextUsage !== null ? { contextUsage: this.checkpointContextUsage } : {}),
          reasoningEffort: this.engine.reasoningEffort() ?? "off",
          ...(bootEffortAdjustment !== undefined ? { effortAdjustment: bootEffortAdjustment } : {}),
          ...(this.availableEffortLevels !== undefined ? { availableEffortLevels: this.availableEffortLevels } : {}),
          // W2: live image-input verdict for the CURRENT model (the
          // seam is a closure over the active model, host/index.ts). Rides
          // beside the `engine` block — a model-level fact, not an engine
          // capability. Absent seam (legacy hosts/tests) -> field absent, so
          // the renderer applies no model-level attachment gating.
          ...(this.imageInputEnabled !== undefined ? { imageInput: this.imageInputEnabled() } : {}),
          // slice C: the vision-fallback verdict, same additive-
          // optional discipline as imageInput above — absent seam (codex/
          // claude, legacy tests) -> field absent, no fallback-aware gating.
          ...(this.imageFallbackAvailable !== undefined ? { imageFallback: this.imageFallbackAvailable() } : {}),
          ...(this.contextWindowAssumed !== undefined ? { contextWindowAssumed: this.contextWindowAssumed() } : {}),
          ...(this.modelSettingsConnectionId !== undefined ? { modelSettingsConnectionId: this.modelSettingsConnectionId } : {}),
          // the engine's live steering verdict —
          // additive-optional, absent on legacy hosts/engines without the seam
          // (mirrors imageInput/imageFallback's discipline above). 4110
          // rework: CORE ONLY by decision — codex must not advertise
          // `steering` from this branch (its composer route and labels keep
          // their pre-branch behaviour), so the spread is gated on the engine
          // id, not on the method's presence.
          ...(this.engine.id === "core" && this.engine.steeringStatus ? { steering: this.engine.steeringStatus() } : {}),
          ...(presentation !== undefined ? { engine: presentation } : {}),
          // Design §2(f)/§3.2: shell is emitted ONLY alongside a
          // present `engine` (never for core), so the core wire stays
          // byte-identical by construction.
          ...(presentation !== undefined && this.shell !== undefined ? { shell: this.shell } : {}),
        });
        // Phase-2 §3.3: session_history (transcript hydration of a resumed
        // session) is emitted AFTER host_ready and BEFORE replay(). sendDirect
        // (not buffered). the snapshot is REBUILT from the engine's
        // current durable history on EVERY ui_ready — not the boot-frozen
        // snapshot from the constructor — so a renderer reconnecting after the
        // Outbound replay ring has overflowed still sees the latest persisted
        // transcript, not a stale host-start snapshot. The fresh snapshot is
        // coherent with the events replayed after it (those are only newer),
        // so no dedupe/watermarking of the ring is needed. CORE ONLY
        // (phase-1 defect 2): the causal-stamp fold is a core contract; a
        // native Codex/Claude host keeps the FIXED constructor boot snapshot
        // — COMPLETE later-completed replay rides the ring exactly as
        // before (native compat), and the rebuild gate must never touch
        // their history projection.
        // after an in-session engine switch the live engine's
        // history holds only post-switch turns — rebuilding from it would drop
        // the pre-switch transcript; keep the switch-time snapshot (the ring
        // carries everything newer, the native-engine discipline).
        if (!this.runtimeHistory && (this.engine.id === "core" || this.engine.id === "acp") && !this.engineSwitched) {
          this.sessionHistory = buildSessionHistory([...this.engine.historyItems()], this.historyMaxItems, this.bootTurnErrors);
        }
        this.sendSessionHistory();
        const historyTracksTurns = this.runtimeHistory !== undefined || ((this.engine.id === "core" || this.engine.id === "acp") && !this.engineSwitched);
        const journalSnapshot = this.presentationJournal.snapshot(
          historyTracksTurns ? (this.runtimeHistory ? this.runtimeHistory.state().items : this.engine.historyItems()) : undefined,
          this.turnId ?? undefined,
        );
        if (journalSnapshot.coveredTurnIds.length > 0) {
          this.outbound.sendDirect({
            type: "presentation_snapshot",
            turns: journalSnapshot.turns,
            coveredTurnIds: journalSnapshot.coveredTurnIds,
            items: this.sessionHistory?.items ?? [],
            truncated: this.sessionHistory?.truncated ?? false,
            ...this.compactionRecordsField(),
            historyTracksTurns,
            ...(this.turnId !== null ? { liveTurnId: this.turnId } : {}),
          });
        }
        // the pending-prompt state rides the same per-connect
        // cascade — a reconnecting renderer re-renders the in-flight prompt
        // bubble (or clears it) BEFORE the replay ring's turn events land.
        this.pushPendingPrompt();
        // a LIVE outer turn's `turn_started` is re-asserted
        // per-connect as handshake meta (sendDirect, regenerated on every
        // ui_ready — never ring-buffered). Without it, a turn whose buffered
        // turn_started has been evicted from the replay ring (REPLAY_BUFFER_CAP
        // overflow) delivers its live agent_events to a fresh store that
        // never saw the turn open — the renderer's turn-scoped guard drops
        // every one, and the visible transcript freezes (the original
        // symptom). Idempotent on the renderer: the handler sets the
        // same running-turn state; the ring's own copy (if still present)
        // replays to the same effect. Emitted for ANY engine's live turn —
        // the wire contract for turn_started is engine-agnostic.
        if (this.turnId !== null && this.lastTurnRequest !== undefined) {
          this.outbound.sendDirect({
            type: "turn_started",
            requestId: this.lastTurnRequest.requestId,
            turnId: this.turnId,
            ...(this.turnStartedAt !== undefined ? { startedAt: this.turnStartedAt } : {}),
          });
        }
        // control/accounting checkpoint: re-assert the wire state
        // the ring may have evicted (cumulative finish totals, latest
        // context_usage, the parked permission ask) BEFORE replay() — the
        // fresh store's slots are then already correct, and any ring copy
        // that still replays is idempotent (permission set-slot, finish
        // once-per-step fold, context_usage latest-wins).
        // kick the DURABLE audit-summary read ONCE
        // per ui_ready, BEFORE the direct checkpoint push — pushSessionCheckpoint
        // is sync, so it ships without usageAudit when the summary hasn't
        // landed yet; the second push (if any) is just another checkpoint
        // (renderer REPLACE semantics tolerate it). Failures are swallowed
        // (write-behind posture: audit I/O never breaks a handshake).
        void this.usageAudit?.summary
          .summary()
          .then((s) => {
            this.lastUsageSummary = s;
            // Legacy histories may not carry turn stamps; use the latest durable
            // parent usage only when no newer admitted or restored turn is known.
            this.latestTurnId ??= s.steps.filter((step) => step.subagentId === undefined).at(-1)?.turnId ?? null;
            this.pushSessionCheckpoint();
          })
          .catch(() => {});
        this.pushSessionCheckpoint();
        if (journalSnapshot.coveredTurnIds.length > 0) this.outbound.sendDirect({ type: "presentation_replay_start" });
        for (const boundary of this.switchBoundaries) this.outbound.sendDirect(boundary);
        this.outbound.replay();
        if (journalSnapshot.coveredTurnIds.length > 0) this.outbound.sendDirect({ type: "presentation_replay_end" });
        if (this.claudeTurnPreview && this.claudeTurnPreview.turnId === this.turnId) this.outbound.sendDirect({ type: "agent_event", ...this.claudeTurnPreview });
        for (const state of this.detachedCardStates.values()) {
          const start = state.finished && state.start?.type === "subagent_start" && state.start.claudeBackground ? undefined : state.start;
          for (const event of [start, state.latest]) {
            if (event) this.outbound.sendDirect({ type: "agent_event", turnId: "detached-subagent", event });
          }
        }
        for (const event of this.claudeBackgroundTasks.values()) this.outbound.sendDirect({ type: "agent_event", turnId: "detached-subagent", event });
        if (this.engineBackgroundAgentCount > 0) this.outbound.sendDirect({ type: "agent_event", turnId: "detached-subagent", event: { type: "engine_background_agents", count: this.engineBackgroundAgentCount, abandoned: false, ...(this.engineBackgroundAgentWaiting.length === 0 ? {} : { waiting: this.engineBackgroundAgentWaiting }) } });
        this.outbound.sendDirect(this.broker.approvalState());
        this.outbound.sendDirect({ type: "context_usage_checkpoint", contextUsage: this.checkpointContextUsage });
        // GitHub #19: re-assert the authoritative title on every ui_ready, as
        // an un-buffered sendDirect AFTER replay(). This covers a resumed host
        // whose persisted title never produced an event in this process AND a
        // long-lived host whose original title_changed aged out of the replay
        // ring — the renderer always rehydrates the correct visible title.
        if (this.currentTitle !== undefined) {
          this.outbound.sendDirect({ type: "title_changed", title: this.currentTitle });
        }
        this.pushTodoReminderSnapshot();
        for (const delivery of this.agentDeliveries.values()) this.outbound.sendDirect({ type: "agent_message", delivery });
        if (this.agentDisplayCards.length) this.outbound.sendDirect({ type: "agent_message_display", cards: this.agentDisplayCards });
        // slice 2: re-post every still-unacknowledged detached-child
        // report to the just-(re)attached renderer — covers the race the
        // outer `sendDirect` at delivery time cannot: a renderer that was
        // reloading/disconnected exactly when the report was first sent. See
        // PendingChildReportsOptions.resendAll's own doc for ordering.
        this.pendingChildReports?.resendAll();
        // Slice 5.7-hostfix: the per-connect git_status snapshot fires HERE, not
        // at physical port bind — sendDirect is un-buffered, and a bind-time
        // post raced a not-yet-mounted renderer (lost with no recovery; R8 live
        // smoke). ui_ready is the renderer's proven-ready signal (same gate as
        // host_ready/replay above). Placed after replay() so the fresh snapshot
        // lands after any buffered turn-time git_status (freshest wins). Still
        // sendDirect inside the bridge — never enters the replay ring (ruling

        this.git?.pushSnapshot();
        this.pushLspStatus();
        this.pushHooksList();
        this.pushWorkspaceTrustRequired();
        if (this.engine.capabilities.supportsTasks) this.pushTaskList();
        this.pushEnvStatus();
        this.pushPendingEngineSettings();
        this.pushClaudeRestartState();
        // slice 3 §2: always pushed, unconditionally — unlike
        // pushTaskList's `supportsTasks` gate (an ENGINE capability), a
        // detached child is a CORE-engine-only feature (spec §5: claude/codex
        // masters have no Agent tool at all) already expressed by the seam's
        // own presence/absence (`this.backgroundChildren`, wired only for a
        // core-engine boot, host/index.ts). `?? []` makes this a no-op push
        // of an empty list for every other engine/legacy test.
        this.pushBackgroundChildren();
        if (this.continuationPending && !this.postureBlocked()) {
          this.continuationPending = false;
          this.currentTurn = this.startContinuation().catch((error) => {
            this.outbound.emit({ type: "fatal", message: `worktree continuation failed: ${describeError(error)}` });
          });
        }
        break;
      case "steer_message":
        // rework: the UI's own steer takes a core-only route
        // that NEVER renders as an agent_message transcript block (Opus
        // defect 3) and never drops the text: every path that cannot
        // deliver into the running turn ends in steer_requeued, and the
        // renderer's prompt queue owns next-turn delivery.
        this.handleUiSteerMessage(message.requestId, message.text);
        return;
      case "user_message":
        if (message.orchestrate !== undefined) {
          this.submitOrchestration(message);
          break;
        }
        if (this.postureBlocked()) {
          this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "posture_unavailable" });
          break;
        }
        // Typed input is proof that a human is at the screen: it
        // disarms the broker's unattended latch, so a session that went quiet
        // long enough to expire an ask starts asking again once its owner is back.
        //
        // slices 2+3 (merged): `message.origin === "system"` marks a
        // `user_message` the renderer auto-drained from its own prompt queue
        // rather than a human actually typing (today: a detached child's
        // report, slice 1's `child_report` -> `enqueuePrompt` path). ONE field
        // carries both meanings the two slices needed independently: how the
        // block renders in the transcript (slice 2, threaded on to
        // `onUserMessage` below) and whether it counts as human presence
        // (slice 3, the gate here). A background wake-up is NOT proof anyone is
        // watching the screen, so it must not rearm's unattended
        // latch on an autonomous run nobody is actually attending.
        if (message.origin !== "system") {
          this.broker.noteHumanPresent();
        }
        this.onUserMessage(message.requestId, message.text, message.images, message.origin, message.fromQueue);
        break;
      case "cancel_turn":
        this.onCancel();
        break;
      case "network_retry_now":
        // the Retry-now control wakes every parked network probe of this host.
        wakeNetworkWaiters();
        break;
      case "exit_worktree":
        if (this.postureBlocked()) {
          this.outbound.sendDirect({ type: "worktree_notice", message: "Cannot exit the worktree while session posture is unavailable." });
          break;
        }
        if (this.relocating) {
          this.outbound.sendDirect({
            type: "worktree_notice",
            message: "A workspace transition is already in progress.",
          });
          break;
        }
        if (this.busy) {
          this.outbound.sendDirect({
            type: "worktree_notice",
            message: "Cannot exit the worktree while the session is busy.",
          });
          break;
        }
        if (this.worktreeControl === undefined) {
          this.outbound.sendDirect({
            type: "worktree_notice",
            message: "Worktree exit is unavailable for this session.",
          });
          break;
        }
        this.busy = true;
        const controller = new AbortController();
        this.abort = controller;
        this.currentTurn = this.worktreeControl
          .exit({ cleanup: message.cleanup, continueAfterRehost: false }, { signal: controller.signal })
          .then(async (result) => {
            if (!result.ok) throw new Error(result.error);
            if (result.message !== undefined) {
              this.outbound.sendDirect({ type: "worktree_notice", message: result.message });
            }
            this.relocating = true;
            if (this.onWorkspaceTransition === undefined) throw new Error("workspace transition handoff is unavailable");
            if (this.engine.id === "core") this.applyPendingModelSelection();
            await this.onWorkspaceTransition(result.transition);
          })
          .catch((error) => {
            this.relocating = false;
            this.outbound.emit({ type: "fatal", message: `exit worktree failed: ${describeError(error)}` });
          })
          .finally(() => {
            this.busy = false;
            this.abort = null;
            this.currentTurn = null;
          });
        break;
      case "approval_visibility":
        this.broker.setApprovalVisibility(message.requestId, message.visible);
        break;
      case "approval_recover":
        this.broker.noteHumanPresent();
        this.outbound.sendDirect(this.broker.approvalState());
        break;
      case "approval_retry": {
        // The user approved the expired ask again: the identical call goes through once, until the retry's turn ends. Another
        // request id (a stale banner) grants nothing and leaves the latch as it was. The reply says which happened.
        const approved = this.broker.approveExpiredOnce(message.requestId, message.prompt);
        this.outbound.sendDirect({ ...this.broker.approvalState(), retry: { requestId: message.requestId, approved } });
        break;
      }
      case "permission_response":
        if (!this.engine.capabilities.supportsInteractiveApprovals) {
          break;
        }
        // no longer gated on `supportsCorePermissions`. That gate was
        // honest while a stored rule could only be honoured by
        // RuleAwarePermissionEngine — remembering in a session that had no such
        // engine wrote a rule nothing would ever read. The engine boots now hand
        // their rule store to the IpcPermissionBroker itself (host/index.ts), so
        // the store is consulted on BOTH paths and a remembered allow is
        // meaningful in every session that reaches here.
        this.maybeRemember(message.requestId, message.behavior, message.remember);
        this.broker.handleResponse(message.requestId, message.behavior, message.updatedInput);
        break;
      case "set_mode":
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "mode_change_rejected", reason: "Session posture unavailable" }); break; }
        this.onSetMode(message.mode);
        break;
      case "set_orchestrate":
        if (this.orchestrationPosture !== "stable") {
          if (message.requestId !== undefined) this.outbound.sendDirect({ type: "orchestrate_result", requestId: message.requestId, outcome: "rejected", reason: "unavailable" });
          break;
        }
        {
          const replyGeneration = this.boundGeneration;
          const connectionId = message.requestId === undefined ? this.boundGeneration ?? "" : message.connectionId ?? "";
          const id = message.requestId ?? randomUUID();
          const transition = this.admission().toggle(id, connectionId, message.enabled);
          if (this.orchestrationController?.state.status === "transitioning") this.pushOrchestrationState();
          void transition.then(result => {
            this.drainAgentInbox();
            this.pushOrchestrationState();
            if (message.requestId !== undefined && this.boundGeneration === replyGeneration && replyGeneration !== null) this.sendOrchestrationResult(id, replyGeneration, result);
          });
        }
        break;
      case "set_reasoning_effort": {
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "mode_change_rejected", reason: "Session posture unavailable" }); break; }
        // The picker may still be showing the running model while a switch is
        // queued. Accept either model's tiers and normalize when the switch runs.
        const pendingLevels = this.pendingCoreEffortLevels();
        if (pendingLevels === null) break;
        if (
          this.engine.capabilities.supportsReasoningEffort &&
          (pendingLevels?.includes(message.effort) || (this.availableEffortLevels?.includes(message.effort) ??
            (message.effort === "off" || this.reasoningSupported)))
        ) {
          if (!this.busy || this.relocating) {
            try { this.applyReasoningEffort(message.effort, message.requestId); }
            catch (error) { this.reportModelSwitchFailure(error); }
            break;
          }
          // the CORE engine queues a mid-turn pick instead of
          // dropping it — it applies at the turn boundary (never to the turn
          // that is running), see `applyPendingModelSelection`. A foreign
          // engine keeps its own between-turns discipline (its effort picker
          // is `set_engine_effort`, not this message).
          if (this.engine.id === "core") {
            try {
              this.savePendingCoreSelection?.({ model: this.pendingModel, effort: message.effort, sourceModel: this.model });
              this.pendingEffort = message.effort;
              this.pendingEffortRequestId = message.requestId;
              this.outbound.emit({ type: "reasoning_effort_pending", effort: message.effort });
            } catch (error) { this.reportModelSwitchFailure(error); }
          }
        }
        break;
      }
      case "set_model": {
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "mode_change_rejected", reason: "Session posture unavailable" }); break; }
        // Slice P7.15 (F14, design §2.1): mid-session model switch. Mirror of
        // the CLI /model ambiguity rules: a non-empty trimmed id with no
        // internal whitespace. No switch factory wired (legacy tests) ->
        // silent no-op.
        const id = message.model.trim();
        if (!this.engine.capabilities.supportsModelSelection || id.length === 0 || /\s/.test(id)) {
          break;
        }
        // an engine with its OWN catalog validates the id against it
        // (never against AnyCode's provider catalog) and answers on the engine
        // settings channel. Reusing `set_model` rather than inventing a second
        // ui->host message keeps one model-switch verb on the wire for every
        // engine; only the host-side handling differs. Its between-turns
        // discipline is unchanged (busy => silent drop).
        if (this.engineSettings !== undefined) {
          if (this.busy) break;
          this.queueIdleEngineSetting((seam) => {
            const before = seam.pendingSnapshot?.() ?? seam.snapshot();
            const result = seam.selectModel(id);
            const hadPending = result.ok && result.model !== before.model && this.pendingEngineEffort !== undefined;
            if (hadPending) this.pendingEngineEffort = undefined;
            this.onEngineSettingsChange(result, { model: id });
            if (hadPending) this.publishPendingEngineSettings();
          });
          break;
        }
        if (this.engine.switchModel === undefined) {
          break;
        }
        // the CORE engine queues a mid-turn pick instead of
        // dropping it. Messages route sequentially, so a pick arriving after
        // an accepted user_message sees busy=true; it is applied at that
        // turn's boundary, never to the running turn. A foreign engine (or a
        // core-shaped test double) keeps the historical silent drop.
        if (this.busy && !this.relocating) {
          if (this.engine.id === "core") {
            try {
              this.coreEffortLevelsFor(id);
              this.savePendingCoreSelection?.({ model: id, effort: this.pendingEffort });
              this.pendingModel = id;
              this.pendingModelRequestId = message.requestId;
            } catch (error) { this.reportModelSwitchFailure(error); }
          }
          break;
        }
        try { this.applyModelSwitch(id, false, message.requestId); }
        catch (error) { this.reportModelSwitchFailure(error); }
        break;
      }
      case "set_engine_preset":
        if (this.relocating) { this.outbound.emit({ type: "mode_change_rejected", reason: "Cannot change permission preset during workspace relocation" }); break; }
        // (cut §2(d)/§3.3): the ONLY way a Codex permission posture is
        // expressible from the renderer — a preset id, checked for membership in
        // the engine's own frozen table. No sandbox object, no approvalPolicy, no
        // raw config JSON is accepted from the renderer, by construction of this
        // message (DoD-4). Between-turns discipline mirrors set_model.
        if (this.orchestrate || this.postureBlocked()) { this.outbound.emit({ type: "mode_change_rejected", reason: "Permission presets cannot change during orchestration. Turn Orchestrate off first, then change the preset." }); break; }
        if (this.engineSettings === undefined) break;
        // cross-review finding 2: an engine CHILD's posture is
        // FROZEN. The child tab renders the same SessionSurface (and therefore
        // the same preset picker) a root tab does, so without this gate one
        // click in a `child-ask`-booted codex child's tab widens it to
        // `full-access` — no sandbox, no approvals — on a session whose
        // posture nobody deliberately chose: it was derived from the parent's
        // snapshotted mode by child-permission-map at boot (CUT-S4 §4.2).
        // Children never respawn (cut §0.6), have no between-turns owner
        // standing to re-derive the posture from, and a refusal is
        // recoverable-informational (mode_change_rejected), the same shape a
        // mid-turn attempt already gets — so freezing is fail-closed in both
        // directions: neither narrowing (`child-ask` on any session — which
        // stays reachable for a ROOT via nothing, by design) nor widening
        // (`full-access`) is expressible for a child.
        if (this.child !== undefined) {
          this.outbound.emit({
            type: "mode_change_rejected",
            reason: "permission presets are frozen for a child session",
          });
          break;
        }
        if (this.busy) {
          const seam = this.engineSettings;
          if (!seam.presets().some(preset => preset.id === message.presetId)) {
            this.outbound.emit({ type: "mode_change_rejected", reason: `Unknown permission preset "${message.presetId}"` });
            break;
          }
          const base = seam.pendingSnapshot?.() ?? seam.snapshot();
          this.pendingEnginePreset = message.presetId === base.activePresetId ? undefined : { id: message.presetId, seam, engine: this.engine };
          this.publishPendingEngineSettings();
          break;
        }
        this.queueIdleEngineSetting((seam) => this.onEngineSettingsChange(seam.selectPreset(message.presetId), { presetId: message.presetId }));
        break;
      case "set_engine_fast": {
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "mode_change_rejected", reason: "Session posture unavailable" }); break; }
        if (this.busy) {
          const seam = this.engineSettings;
          if (this.engine.id !== "codex" || !seam?.selectFast) break;
          const base = seam.pendingSnapshot?.() ?? seam.snapshot();
          if (!seam.models().find(model => model.id === base.model)?.supportsFast) {
            this.outbound.emit({ type: "mode_change_rejected", reason: "Cannot change speed during a turn" });
            break;
          }
          // An unknown tier is displayed as off. Returning to that position
          // cancels the choice instead of inventing an explicit default tier.
          const cancelled = message.fast === (base.fast ?? false);
          this.pendingEngineFast = cancelled ? undefined : { fast: message.fast, model: base.model, seam, engine: this.engine };
          const override = cancelled ? seam.fastOverride?.() ?? null : message.fast;
          if (this.runtimeHistory) {
            try { this.runtimeHistory.codexFast(cancelled ? base.fast : message.fast, override); }
            catch (error) { console.error("[host] runtime settings write failed", error); }
          } else {
            this.persistence?.touch({ codexFast: override });
          }
          this.publishPendingEngineSettings();
          break;
        }
        this.queueIdleEngineSetting((seam) => {
          if (seam.selectFast) this.onEngineSettingsChange(seam.selectFast(message.fast), { fast: message.fast });
        });
        break;
      }
      case "set_engine_effort": {
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "mode_change_rejected", reason: "Session posture unavailable" }); break; }
        const seam = this.engineSettings;
        if (seam === undefined || seam.selectEffort === undefined) break;
        if (this.busy) {
          if (!this.engine.capabilities.supportsDeferredEffortChange) break;
          const selectedBase = seam.pendingSnapshot?.() ?? seam.snapshot();
          const selected = this.inFlightEngineEffort?.seam === seam && this.inFlightEngineEffort.model === selectedBase.model
            ? { ...selectedBase, effort: this.inFlightEngineEffort.effort }
            : selectedBase;
          const levels = seam.models().find((model) => model.id === selected.model)?.efforts ?? [];
          if (!levels.includes(message.effort)) {
            this.outbound.emit({ type: "mode_change_rejected", reason: `Effort ${message.effort} is not supported by ${selected.model}` });
            this.publishPendingEngineSettings();
            break;
          }
          const baseline = selected.effort;
          this.pendingEngineEffort = message.effort === baseline ? undefined : { effort: message.effort, model: selected.model, seam, engine: this.engine };
          this.publishPendingEngineSettings();
          break;
        }
        this.queueIdleEngineSetting((current) => {
          if (current.selectEffort !== undefined) this.onEngineSettingsChange(current.selectEffort(message.effort), { effort: message.effort });
        });
        break;
      }
      case "git_command":
        // Slice 5.7 / (design §2(f)): user-initiated git command. The
        // bridge validates nothing (the zod schema already ran in `route`
        // above) and never throws into the session. A MUTATION is gated on
        // the SHELL's own capability (`shell.gitUserMutations`) -- a
        // genuinely separate decision from `engine.capabilities.
        // supportsGitMutations`, which now describes only the active agent's
        // OWN tool-mutation capability and no longer gates the Review
        // panel's user-initiated mutations. Absent shell (core, or a future
        // engine that hasn't wired one) defaults to `true`, byte-identical
        // to the unconditional-for-core routing (CoreEngine's
        // supportsGitMutations was always `true`).
        // CUT-S2 §10.14.3 BLOCKER-2(b): a MUTATION admitted after the
        // handoff has begun would write to the ABANDONED workspace main is
        // about to `git worktree remove` — gated the same way as the
        // gitUserMutations permission above (mutation branch only; read-only
        // ops stay admitted, they are harmless and the renderer is leaving
        // this workspace anyway). No git_result refusal reply exists at this
        // gate (git_result is only ever emitted deep inside GitBridge after a
        // command actually runs) — a silent drop mirrors the existing
        // gitUserMutations refusal on this exact line.
        if (!isGitMutation(message.command) || (this.engine.id !== "acp" && (this.shell?.gitUserMutations ?? true) && !this.relocating)) {
          this.git?.handleCommand(message);
        }
        break;
      case "lsp_status_request":
        this.pushLspStatus();
        break;
      case "lsp_restart_request":
        this.lsp?.restart?.();
        this.pushLspStatus();
        break;
      case "claude_commands_request": {
        const engine = this.engine;
        const generation = this.boundGeneration;
        const list = (engine as typeof engine & { listClaudeCommands?: () => Promise<import("../shared/claude-commands.js").ClaudeCommandRow[]> }).listClaudeCommands;
        if (engine.id !== "claude" || this.relocating || this.postureBlocked() || !list) break;
        void list.call(engine).then(rows => {
          if (!this.shuttingDown && !this.relocating && !this.postureBlocked() && this.engine === engine && this.boundGeneration === generation)
            this.outbound.sendDirect({ type: "claude_commands_result", requestId: message.requestId, rows });
        }).catch(() => {});
        break;
      }
      case "usage_audit_request":
        this.pushUsageAudit();
        break;
      case "context_breakdown_request":
        if (this.engine.capabilities.supportsContextBreakdown) this.pushContextBreakdown();
        break;
      case "claude_restart_request":
        if (this.busy || this.turnId !== null || this.shuttingDown || this.postureBlocked() || this.engine.id !== "claude") break;
        if (!this.engine.restartStopped) {
          this.outbound.emit({ type: "agent_event", turnId: "claude-restart", event: {
            type: "engine_notice", level: "warning",
            message: "Claude cannot restart here. Close and reopen this session; your unsent message is saved.",
          } });
          break;
        }
        this.busy = true;
        void this.engine.restartStopped().then(ok => {
          if (ok) { this.childEngineDead = false; this.claudeRestartAvailable = false; }
          this.pushClaudeRestartState();
          this.outbound.emit({ type: "agent_event", turnId: "claude-restart", event: {
            type: "engine_notice", level: ok ? "info" : "warning",
            message: ok ? "Claude restarted. Restore the saved message to send it." : "Claude could not restart. Close and reopen this session; your unsent message is saved.",
          } });
        }).finally(() => { this.busy = false; });
        break;
      case "compact_request":
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "compact_rejected", reason: "Session posture unavailable" }); break; }
        // GitHub #14: NO silent early drop here. `onCompact` owns the full
        // gate order (shutting down -> unsupported method/child -> relocating
        // -> busy) and answers each refusal with a visible `compact_rejected`
        // reply instead of swallowing the request. `void`: onCompact holds
        // `busy` across an await; route() itself never awaits.
        void this.onCompact();
        break;
      case "engine_switch_request":
        if (this.postureBlocked()) { this.failEngineSwitch(message.requestId,"Session posture unavailable"); break; }
        // async handler holds `busy` across the factory await —
        // the exact rewind pattern (route() itself never awaits). The handler
        // re-checks its own gates (messages route synchronously, but this
        // mirrors onCompact's defensive-net discipline).
        void this.onEngineSwitch(message);
        break;
      case "task_list_request":
        if (this.taskListDeferred) this.taskListRequested = true;
        else if (this.engine.capabilities.supportsTasks) this.pushTaskList();
        break;
      case "task_output_request":
        if (this.engine.capabilities.supportsTasks) this.pushTaskOutput(message.taskId);
        break;
      case "claude_task_output_request": {
        const engine = this.engine;
        const task = this.claudeBackgroundTasks.get(message.taskId);
        const ref = (engine as SessionEngine & { sessionRef?: unknown }).sessionRef;
        const sessionRef = engine.id === "claude" && typeof ref === "string" && task ? ref : undefined;
        this.outbound.sendDirect({ type: "claude_task_output", taskId: message.taskId, requestId: message.requestId, ...(sessionRef ? { sessionRef } : {}) });
        break;
      }
      case "claude_subagent_transcript_request": {
        const engine = this.engine as SessionEngine & { readSubagentTranscript?: (toolCallId: string) => Promise<ClaudeSubagentTranscriptResult> };
        const { requestId, toolCallId } = message;
        const reply = (result: ClaudeSubagentTranscriptResult) => this.outbound.sendDirect({ type: "claude_subagent_transcript", requestId, toolCallId, result });
        if (engine.id !== "claude" || typeof engine.readSubagentTranscript !== "function") { reply({ ok: false, reason: "unavailable" }); break; }
        void engine.readSubagentTranscript(toolCallId).then(reply, () => reply({ ok: false, reason: "unavailable" }));
        break;
      }
      case "task_kill_request":
        if (this.engine.capabilities.supportsTasks) this.onTaskKillRequest(message.requestId, message.taskId);
        break;
      case "checkpoint_list_request":
        if (this.engine.capabilities.supportsRewind) void this.pushCheckpointList();
        break;
      case "rewind_request":
        if (this.postureBlocked()) { this.outbound.sendDirect({ type: "rewind_result", requestId: message.requestId, ok: false, reason: "Session posture unavailable", conversationRestored: false, restoredPaths: null }); break; }
        // Async (awaits store + git spawns); onRewind holds this.busy for its
        // duration so a concurrent user_message/set_mode/set_model hits the
        // existing busy gate (drift-flag-3). void: route() never awaits.
        void this.onRewind(message);
        break;
      case "child_report_ack":
        // slice 2: no reply of its own — the renderer already has
        // what it needs (the enqueued/deduped item). Undefined seam (child-
        // mode host, legacy test) -> silent no-op, same posture as every
        // other optional seam this switch reads.
        this.pendingChildReports?.ack(message.id);
        break;
      case "background_agent_request":
        for (const id of message.spawnToolCallIds) this.backgroundChildren?.moveAgent?.(id);
        break;
      case "background_children_request":
        this.pushBackgroundChildren();
        break;
      case "background_child_cancel_request":
        this.onBackgroundChildCancelRequest(message.requestId, message.childSessionId);
        break;
    }
  }

  /**
   * applies the core model/effort change queued by a mid-turn
   * pick (see `pendingModel`/`pendingEffort`).
   *
   * Called at every root busy->idle boundary (the turn teardown, a manual
   * compaction's and a rewind's finally, and the continuation path),
   * SYNCHRONOUSLY and before `busy` relaxes: by then the running turn has
   * fully resolved, so the switch cannot race its own model calls, and no
   * inbound message can slip a new turn in between. A model switch re-resolves
   * the effective effort from the SELECTED tier, so a queued tier travels as
   * that tier's input rather than as a second ack — one `model_changed`
   * carries both axes atomically, which is exactly what the renderer's
   * ack-gated persist reads.
   */
  private applyPendingModelSelection(): void {
    const preset = this.pendingEnginePreset;
    this.pendingEnginePreset = undefined;
    if (preset && preset.engine === this.engine && preset.seam === this.engineSettings && !this.shuttingDown) {
      this.queueIdleEngineSetting(seam => this.onEngineSettingsChange(seam.selectPreset(preset.id), { presetId: preset.id }));
      if (preset.seam.waitForSettingsChanges) {
        this.settingsBarrierActive = true;
        const barrier = this.settingsBarrier.then(() => preset.seam.waitForSettingsChanges!()).finally(() => {
          if (this.settingsBarrier === barrier) this.settingsBarrierActive = false;
        });
        this.settingsBarrier = barrier;
      }
    }
    this.applyPendingEngineEffort();
    const fast = this.pendingEngineFast;
    this.pendingEngineFast = undefined;
    if (fast && fast.engine === this.engine && fast.seam === this.engineSettings && !this.shuttingDown) {
      this.queueIdleEngineSetting(seam => {
        const selected = seam.pendingSnapshot?.() ?? seam.snapshot();
        if (selected.model === fast.model && seam.models().find(model => model.id === fast.model)?.supportsFast && seam.selectFast) {
          this.onEngineSettingsChange(seam.selectFast(fast.fast), { fast: fast.fast });
        }
      });
    }
    const model = this.pendingModel;
    const effort = this.pendingEffort;
    const modelRequestId = this.pendingModelRequestId;
    const effortRequestId = this.pendingEffortRequestId;
    this.pendingModelRequestId = undefined;
    this.pendingEffortRequestId = undefined;
    this.pendingModel = undefined;
    this.pendingEffort = undefined;
    if (model === undefined && effort === undefined) return;
    const previousEffort = this.selectedEffort;
    try {
      if (model !== undefined) {
        if (effort !== undefined) this.selectedEffort = effort;
        if (this.applyModelSwitch(model, effort !== undefined, modelRequestId, effortRequestId)) return;
      }
      if (effort !== undefined && this.coreEffortLevelsFor(this.model)?.includes(effort) !== false) {
        this.applyReasoningEffort(effort, effortRequestId);
      }
    } catch (error) {
      this.selectedEffort = previousEffort;
      this.reportModelSwitchFailure(error);
    } finally {
      this.clearStoredPendingCoreSelection();
      this.outbound.emit({ type: "reasoning_effort_pending", effort: null });
    }
  }

  restorePendingCoreSelection(choice: { model?: string; effort?: ReasoningEffort }): void {
    this.pendingModel = choice.model;
    this.pendingEffort = choice.effort;
    this.applyPendingModelSelection();
  }

  private clearStoredPendingCoreSelection(): void {
    try { this.savePendingCoreSelection?.(null); }
    catch (error) { console.error("[host] queued Core selection clear failed", error); }
  }

  private pendingCoreEffortLevels(): ReasoningEffort[] | undefined | null {
    if (this.pendingModel === undefined) return undefined;
    try {
      return this.coreEffortLevelsFor(this.pendingModel);
    } catch (error) {
      this.clearPendingModelSelection();
      this.clearStoredPendingCoreSelection();
      this.reportModelSwitchFailure(error);
      return null;
    }
  }

  /** drops a queued mid-turn pick — used when the engine itself is about to be replaced (the pick was made against the old one). */
  private clearPendingModelSelection(): void {
    this.pendingModelRequestId = undefined;
    this.pendingEffortRequestId = undefined;
    this.pendingModel = undefined;
    this.pendingEffort = undefined;
    this.outbound.emit({ type: "reasoning_effort_pending", effort: null });
  }

  /**
   * Slice P7.15 (F14) — the between-turns model switch, verbatim, now shared by
   * the idle route and the turn-boundary apply. Returns false when
   * no switch factory is wired (a legacy engine/test double: a silent no-op).
   */
  /** Host-only refresh at the start of a new core turn, before its first model call. */
  refreshModelSettings(): void {
    if (this.engine.id === "core") this.applyModelSwitch(this.model);
  }

  private applyModelSwitch(id: string, effortExplicit = false, requestId?: string, effortRequestId?: string): boolean {
    if (this.engine.switchModel === undefined) {
      return false;
    }
    // switchModel runs the full re-budget recipe host-side and returns the
    // effort state re-resolved for the NEW model. Core also returns that
    // model's restored selected tier, independently of its effective effort.
    const requestedEffort = effortExplicit ? this.selectedEffort : undefined;
    const result = effortExplicit
      ? this.engine.switchModel(id, this.selectedEffort, true)
      : this.engine.switchModel(id, this.selectedEffort);
    if (result.selectedReasoningEffort !== undefined) this.selectedEffort = result.selectedReasoningEffort;
    const oldModel = this.model;
    this.model = result.model;
    const contextUsage = this.engine.id === "core" && (result.previousModel ?? oldModel) === this.model && result.contextUsage?.source === "estimate" && this.checkpointContextUsage?.source === "provider"
      ? { ...this.checkpointContextUsage, budgetTokens: result.contextUsage.budgetTokens }
      : result.contextUsage;
    if (contextUsage !== undefined) this.updateContextUsage(contextUsage);
    else if (oldModel !== this.model) this.updateContextUsage(null);
    this.availableEffortLevels = result.availableEffortLevels;
    this.reasoningSupported = result.availableEffortLevels !== undefined;
    this.outbound.emit({
      type: "model_changed",
      ...(requestId !== undefined ? { requestId } : {}),
      ...(effortRequestId !== undefined ? { effortRequestId } : {}),
      ...(contextUsage !== undefined ? {contextUsage} : {}),
      ...(result.selectedReasoningEffort !== undefined ? {selectedReasoningEffort: result.selectedReasoningEffort} : {}),
      ...(requestedEffort !== undefined ? { requestedReasoningEffort: requestedEffort } : {}),
      ...(result.effortAdjustment !== undefined ? { effortAdjustment: result.effortAdjustment } : {}),
      model: result.model,
      reasoningEffort: result.reasoningEffort,
      ...(result.availableEffortLevels !== undefined ? { availableEffortLevels: result.availableEffortLevels } : {}),
      // W2: the verdict re-read for the NEW model — switchModel has
      // already advanced the closure's current model above, so the push
      // reflects the switched-to model (upfront re-gate on vision -> non-
      // vision, mirror of the availableEffortLevels re-resolution).
      ...(this.imageInputEnabled !== undefined ? { imageInput: this.imageInputEnabled() } : {}),
      // slice C: same additive-optional discipline as imageInput above.
      ...(this.imageFallbackAvailable !== undefined ? { imageFallback: this.imageFallbackAvailable() } : {}),
      ...(this.contextWindowAssumed !== undefined ? { contextWindowAssumed: this.contextWindowAssumed() } : {}),
    });
    this.pushTodoReminderSnapshot();
    this.persistRuntimeSettings();
    return true;
  }

  private reportModelSwitchFailure(error: unknown): void {
    this.outbound.emit({ type: "agent_event", turnId: ENGINE_SWITCH_TURN_ID, event: {
      type: "engine_notice", level: "info", message: error instanceof Error ? error.message : String(error),
    } });
  }

  private pushTodoReminderSnapshot(): void {
    if (this.engine.todoReminderSnapshot !== undefined) {
      this.outbound.sendDirect({ type: "todo_reminder_snapshot", state: this.engine.todoReminderSnapshot() });
    }
  }

  /** the effort half of the same recipe — remembered as the user's SELECTED tier, applied to the engine, acked to the renderer. */
  private applyReasoningEffort(effort: ReasoningEffort, requestId?: string, requireSaved = false): void {
    // Slice P7.15 (F14): remember the user-selected tier so a later model
    // switch re-resolves effort against it (a non-reasoning model drops it,
    // but switching back restores it).
    if (this.engine.setSelectedReasoningEffort) this.engine.setSelectedReasoningEffort(effort, requireSaved);
    else this.engine.setReasoningEffort(effort === "off" ? undefined : effort);
    this.selectedEffort = effort;
    this.persistRuntimeSettings();
    this.outbound.emit({
      type: "reasoning_effort_changed",
      ...(requestId !== undefined ? { requestId } : {}),
      effort,
      ...(this.availableEffortLevels !== undefined ? { availableEffortLevels: this.availableEffortLevels } : {}),
    });
  }

  private pushLspStatus(): void {
    this.outbound.sendDirect({ type: "lsp_status", servers: this.lsp?.status() ?? [] });
  }

  /**
   * A native engine reports usage per model request with no host turn of its
   * own. While such a request belongs to the live turn, stamp it with the very
   * turn id the host reported in `turn_started` — that is the id the context
   * popover filters by — and number its steps in arrival order. Requests that
   * belong to no turn (compaction, an absorbed foreign turn) keep a standalone
   * identity so they never show up as part of the user's turn.
   */
  recordNativeUsage(row: Omit<Parameters<ProviderUsageAudit["record"]>[0], "turnId" | "step">, belongsToTurn: boolean): void {
    const turnId = belongsToTurn ? this.turnId : null;
    this.recordUsageAuditRow({ ...row, turnId: turnId ?? randomUUID(), step: turnId === null ? 1 : ++this.nativeUsageStep });
  }

  /** Accounting must never terminate a turn when a sink throws synchronously. */
  private recordUsageAuditRow(row: Parameters<ProviderUsageAudit["record"]>[0], finishedAt?: number, endpointSnapshot?: import("@anycode/core").UsageEndpointSnapshot): void {
    try {
      this.usageAudit?.sink.record(row, finishedAt, endpointSnapshot);
    } catch (e) {
      console.error(`[host] usage audit write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * cross-review finding 1: hands the staged per-step audit row
   * (see pendingUsageAuditRow) to the write-behind sink. Fail-soft in the
   * SAME two layers the original emission-time write had: a missing slot is
   * a no-op (most events flush nothing — the slot fills only on a core
   * finish), and a synchronously-throwing sink is contained + logged so the
   * turn (or the teardown calling here) never fails (invariant 3).
   * Clears the slot — one row is written exactly once per flush trigger.
   */
  private flushPendingUsageAuditRow(): void {
    const staged = this.pendingUsageAuditRow;
    if (staged === null) {
      return;
    }
    this.pendingUsageAuditRow = null;
    // The instant travels WITH the staged row: a tool round-trip or an
    // approval can push the flush across a tariff boundary, and the step is
    // still billed at the moment it finished.
    const { finishedAt, endpointSnapshot, ...row } = staged;
    this.recordUsageAuditRow(row, finishedAt, endpointSnapshot);
  }

  /**
   * answers a `usage_audit_request` with the durable
   * audit list (newest-first, retaining the complete current turn) + totals. Any
   * engine with an audit port answers; an unwired host answers nothing. A read
   * failure answers an empty list (honest "nothing loaded" instead of a hang)
   * and logs to the process console; never throws into the wire loop.
   */
  private async pushUsageAudit(): Promise<void> {
    if (this.usageAudit === undefined) {
      return;
    }
    try {
      const s = await this.usageAudit.summary.summary();
      this.lastUsageSummary = s;
      const latestTurnId = s.steps.at(-1)?.turnId;
      const start = Math.min(Math.max(0, s.steps.length - 50), s.steps.findIndex((step) => step.turnId === latestTurnId));
      this.outbound.sendDirect({ type: "usage_audit", steps: s.steps.slice(Math.max(0, start)).reverse(), totals: s.totals });
    } catch (e) {
      console.error(`[host] usage audit read failed: ${e instanceof Error ? e.message : String(e)}`);
      this.outbound.sendDirect({ type: "usage_audit", steps: [], totals: null });
    }
  }

  /**
   * pushes the current pending-prompt state to the attached
   * renderer. sendDirect (never ring-buffered — regenerated on every
   * ui_ready). Only meaningful for a CORE host (its renderer owns the
   * pending-bubble/pending_prompt folding; the capture itself is core-gated
   * at admission, so a foreign engine never has a payload). `outcome`
   * rides only the TERMINAL clears (see the protocol type's doc) — the
   * per-connect state push carries none.
   */
  private pushPendingPrompt(outcome?: "settled" | "cancelled"): void {
    // phase-1 defect 1: the pending_prompt wire contract is CORE
    // ONLY — a foreign engine's renderer has no pending-bubble field at all,
    // so it must never receive even a bare field-clear (the per-connect
    // snapshot push below) or a terminal clear ("cancelled" would strip a
    // block by turnId on a store that never had the field). The capture gate
    // at admission already keeps pendingPrompt null on foreign engines; this
    // guard makes the METHOD itself core-exclusive so no call site can leak a
    // core-only message onto a native wire.
    if (this.engine.id !== "core") {
      return;
    }
    const pending = this.pendingPrompt;
    // phase-1 defect 2: `outcome` rides ONLY the terminal clears —
    // the per-connect state push is a pure snapshot and must never retire a
    // live bubble ("cancelled" removes the renderer's block). Foreign
    // engines have no payload ever (capture is core-gated), and a core host
    // with nothing in flight still sends the bare field-clear so a
    // reconnecting renderer cannot resurrect a stale pendingPrompt field.
    if (pending === null && outcome !== undefined) {
      this.outbound.sendDirect({ type: "pending_prompt", ...(outcome !== undefined ? { outcome } : {}) });
      return;
    }
    this.outbound.sendDirect({
      type: "pending_prompt",
      ...(pending !== null
        ? { turnId: pending.turnId, requestId: pending.requestId, text: pending.text, ...(pending.images?.length ? { images: pending.images } : {}) }
        : {}),
    });
  }

  /**
   * the ONE exact-owner terminal clear, extracted VERBATIM from
   * the turn teardown's `.finally` (behavior-identical: same owner equality
   * on the captured requestId + outer turn UUID pair, same
   * durability-derived outcome) so the regression for a stale older
   * finalizer can invoke the REAL production guard against a NEWER
   * admission-shaped pending record instead of a test replica. The owner
   * check makes a stale clear a no-op: only the exact holder (the admission
   * that minted the pair) may retire the slot; a NEWER turn's record always
   * survives an older turn's terminal.
   */
  clearPendingPromptIfOwner(
    requestId: string,
    turnId: string,
    outcome: "settled" | "cancelled",
  ): void {
    if (this.pendingPrompt !== null && this.pendingPrompt.requestId === requestId && this.pendingPrompt.turnId === turnId) {
      this.pendingPrompt = null;
      this.pushPendingPrompt(outcome);
    }
  }

  /**
   * Slice P7.17 (F12, design §2.2): mirror of pushLspStatus — a pure read served
   * on demand, even mid-turn (contextBreakdown() never touches history/model/
   * events, safe to call while busy). sendDirect, never buffered: this is a
   * request/response, not a replayed snapshot, so no byte-locked flow carries it.
   * The core ContextBreakdown is structurally the wire WireContextBreakdown
   * (flat numbers) — shipped as-is.
   */
  private pushContextBreakdown(): void {
    this.outbound.sendDirect({ type: "context_breakdown", breakdown: this.engine.contextBreakdown?.() ?? ZERO_CONTEXT_BREAKDOWN });
  }

  /**
   * control/accounting checkpoint: ONE sendDirect snapshot re-sent
   * on EVERY ui_ready (never ring-buffered), carrying exactly the wire state
   * the replay ring may have evicted: cumulative finish totals, the latest
   * context_usage reading, and the broker's CURRENTLY-SHOWN parked ask.
   * Native engines receive only the latest context reading. Core accounting
   * and transcript checkpoint fields retain their existing capture gates.
   * Additive-optional fields: whatever has not been captured yet is simply
   * absent from the message (an older renderer / nothing-in-flight changes
   * nothing). The permission re-assert re-sends the SAME
   * `permission_request` payload the broker originally presented — the
   * store's handler is idempotent (set-permission-slot), so a renderer that
   * DID see the original (ring intact) just re-sets the same value.
   */
  private updateContextUsage(usage: SessionOptions["initialContextUsage"] | null): void {
    if (usage !== null && usage !== undefined && (!Number.isFinite(usage.estimatedTokens) || usage.estimatedTokens < 0 || !Number.isFinite(usage.budgetTokens) || usage.budgetTokens <= 0 || (usage.source !== "provider" && usage.source !== "estimate"))) return;
    this.checkpointContextUsage = usage ?? null;
    const snapshot = usage ? { ...usage, engine: this.engine.id, model: this.model } : null;
    if (this.saveContextUsage) {
      const save = this.saveContextUsage;
      const generation = this.settingsGeneration;
      this.contextWriteTail = this.contextWriteTail.then(() => generation === this.settingsGeneration ? save(snapshot) : undefined).catch((error) => {
        console.error(`[host] context usage write failed: ${describeError(error)}`);
      });
    }
  }

  private pushSessionCheckpoint(): void {
    if (this.engine.id !== "core") {
      // Native context telemetry needs reconnect custody without core accounting.
      if (this.checkpointContextUsage !== null) {
        this.outbound.sendDirect({ type: "session_checkpoint", contextUsage: this.checkpointContextUsage });
      }
      if (this.lastUsageSummary !== null) this.outbound.sendDirect({
        type: "session_checkpoint",
        ...(this.latestTurnId !== null ? { latestTurnId: this.latestTurnId } : {}),
        usageAudit: { lastStep: this.lastUsageSummary.steps.at(-1) ?? null, totals: this.lastUsageSummary.totals, totalSteps: this.lastUsageSummary.steps.length },
      });
      return;
    }
    const shown = this.broker.pendingShownRequest();
    // acceptance defect 1: for each open partial stream, count how
    // much of its delta text the ring STILL HOLDS — the exact suffix the
    // replay is about to redeliver to the fresh store. The fresh store's
    // checkpoint re-open carries the FULL partial; the replayed suffix must
    // not append again, so the ship carries `replayChars` = that suffix's
    // length and the renderer consumes exactly that many chars of replayed
    // deltas for this stream (see applyStreamDelta — an EXACT host-computed
    // count, not a renderer-side prefix guess, because the ring holds an
    // arbitrary SUFFIX of the stream, not its beginning).
    const ring = this.outbound.ringView();
    const replayCharsByKey = new Map<string, number>();
    for (const message of ring) {
      if (
        message.type === "agent_event" &&
        message.step !== undefined &&
        (message.event.type === "text_delta" || message.event.type === "reasoning_delta")
      ) {
        const key = `${message.turnId}:${message.step}:${message.attempt ?? 0}:${message.event.id}`;
        replayCharsByKey.set(key, (replayCharsByKey.get(key) ?? 0) + message.event.text.length);
      }
    }
    // acceptance defect 3: a SETTLED stream (text_end/reasoning_end
    // seen, assistant append still pending behind the model finish) rides
    // the checkpoint ONLY while its step has no durable assistant item yet —
    // once the append lands the renderer re-opens from `session_history`
    // hydration (the hydrated block owns the rendering), so shipping the
    // settled partial would stack a twin block beside it. `settled === false`
    // (mid-stream) always rides: the step is still being written.
    const durableStepKeys = new Set<string>();
    for (const item of this.engine.historyItems()) {
      if (item.turnId !== undefined && item.step !== undefined && item.message.role === "assistant") {
        durableStepKeys.add(`${item.turnId}:${item.step}`);
      }
    }
    const streams = [...this.liveStreams.values()].filter(
      (stream) => stream.settled !== true || !durableStepKeys.has(`${stream.turnId}:${stream.step}`),
    );
    // acceptance defect 1 (strict ownership vs new turns): when the
    // last session_history was TRUNCATED, compute the set of turns it cut
    // away ENTIRELY — present in durable history, absent from the snapshot
    // the renderer holds, and not the live turn. The renderer's below-cut
    // guard uses this as the positive discriminator for events whose turnId
    // has no boundary entry (a NEW post-handshake turn is unknown to BOTH
    // sets and must render). Same history the snapshot was built from, read
    // at push time, so the two can never disagree.
    let cutTurnIds: string[] | undefined;
    if (this.sessionHistory?.truncated === true) {
      const snapshotted = new Set(
        this.sessionHistory.items.filter((item) => item.turnId !== undefined).map((item) => item.turnId as string),
      );
      const cut = new Set<string>();
      for (const item of this.engine.historyItems()) {
        if (item.turnId !== undefined && item.turnId !== this.turnId && !snapshotted.has(item.turnId)) {
          cut.add(item.turnId);
        }
      }
      // acceptance defect 1: on a truncated snapshot the field is
      // ALWAYS shipped — an EMPTY list is authoritative ("the cut landed
      // within turns; no whole turnId vanished") and must reach the renderer
      // distinctly from an OMITTED one (untruncated history / older host),
      // because the renderer's below-cut guard falls back to the LEGACY
      // suppress-unless-live rule when the field is absent. Pre-fix the
      // `cut.size > 0` gate made a truncated-but-no-whole-turn-cut
      // checkpoint indistinguishable from a legacy one, so a NEW turn
      // admitted after that handshake never rendered.
      cutTurnIds = [...cut];
    }
    this.outbound.sendDirect({
      type: "session_checkpoint",
      ...(this.latestTurnId !== null ? { latestTurnId: this.latestTurnId } : {}),
      // acceptance defect 2: the authoritative live turn id — see
      // the protocol field's doc (the renderer's cut-replay guard exempts
      // exactly this id, never a ring-replayed turn_started's).
      ...(this.turnId !== null ? { liveTurnId: this.turnId } : {}),
      ...(cutTurnIds !== undefined ? { cutTurnIds } : {}),
      ...(this.currentStep !== undefined && this.turnId !== null ? { currentAttempt: { step: this.currentStep, attempt: this.currentAttempt } } : {}),
      // acceptance defect 1: the currently-open partial streams ride
      // the same per-connect checkpoint — an EMPTY liveStreams (idle turn)
      // omits the field entirely, so an older renderer / an idle host sees a
      // byte-identical message to before.
      ...(streams.length > 0
        ? {
            streams: streams.map(({ turnId, step, attempt, streamId, kind, text }) => ({
              attempt,
              step,
              streamId,
              kind,
              text,
              replayChars: replayCharsByKey.get(`${turnId}:${step}:${attempt}:${streamId}`) ?? 0,
            })),
          }
        : {}),
      // supervisor correction defect 1: the currently-executing tool
      // calls — each id flips the reconnected store's hydrated `proposed`
      // card to `running` (the ring-replayed tool_execution_start is the only
      // other source, and a >CAP overflow evicts it). Absent when nothing is
      // executing (idle turn / older renderer changes nothing).
      ...(this.runningTools.size > 0 ? { runningTools: [...this.runningTools.keys()] } : {}),
      // Cross-review F3 (2026-10-24): this tab's undelivered UI steers, so a
      // reconnecting renderer re-renders its pending-steer rows (its own
      // pendingSteers died with performReset). Absent when nothing is pending
      // — an older renderer ignores it, and an idle turn never holds one.
      ...(this.pendingUiSteers.length > 0 ? { pendingSteers: [...this.pendingUiSteers] } : {}),
      ...(this.checkpointSessionTokens !== null
        ? { sessionTokens: this.checkpointSessionTokens, ...(this.checkpointCountedSteps.length > 0 ? { countedSteps: [...this.checkpointCountedSteps] } : {}) }
        : {}),
      ...(this.checkpointContextUsage !== null ? { contextUsage: this.checkpointContextUsage } : {}),
      // the durable audit slice — present only when
      // the option is wired AND a summary has landed (async read kicked per
      // ui_ready). Additive-optional: an older renderer / unwired host
      // changes nothing.
      ...(this.usageAudit !== undefined && this.lastUsageSummary !== null
        ? {
            usageAudit: {
              lastStep: this.lastUsageSummary.steps.at(-1) ?? null,
              totals: this.lastUsageSummary.totals,
              totalSteps: this.lastUsageSummary.steps.length,
            },
          }
        : {}),
      ...(shown !== null
        ? {
            permission: {
              deadline: this.broker.approvalState().pending?.deadline,
              requestId: shown.requestId,
              toolName: shown.request.toolName,
              input: shown.request.input,
              mode: shown.request.mode,
              metadata: toWireToolMeta(shown.request.metadata),
              orchestrate: shown.request.orchestrate,
              workspaceWriteInside: workspaceWriteInside(shown.request),
            },
          }
        : {}),
    });
  }

  /** re-asserts the pending workspace-trust question on every ui_ready (no-op when decided). */
  private pushWorkspaceTrustRequired(): void {
    const message = this.workspaceTrustRequired?.();
    if (message !== undefined) {
      this.outbound.sendDirect(message);
    }
  }

  private pushHooksList(): void {
    const hooks = [...(this.hooksList?.list() ?? [])];
    this.outbound.sendDirect({
      type: "hooks_list",
      hooks,
      ...(this.hooksList?.configError !== undefined ? { configError: this.hooksList.configError } : {}),
    });
  }

  private pushTaskList(): void {
    if (this.taskListDeferred) return;
    this.outbound.sendDirect({ type: "task_list", tasks: this.tasks?.list?.() ?? [] });
  }

  /**
   * slice 3 §2: mirror of pushTaskList/pushHooksList — a pure read of
   * the host's own detached-children registry. Pushed on ui_ready, in
   * response to a background_children_request, on registry change (the
   * `backgroundChildrenUnsubscribe` listener above), and after handling a
   * background_child_cancel_request (mirrors onTaskKillRequest's own
   * pushTaskList() call — an immediate refreshed snapshot beside the ack).
   */
  private pushBackgroundChildren(): void {
    this.outbound.sendDirect({ type: "background_children", children: this.backgroundChildren?.list() ?? [] });
  }

  /**
   * slice 3 §2(a): mirror of onTaskKillRequest. `ok:false` covers an
   * unknown/already-finished childSessionId — not a refusal on the merits,
   * same discipline as task_kill_result's own reason text.
   */
  private onBackgroundChildCancelRequest(requestId: string, childSessionId: string): void {
    const ok = this.backgroundChildren?.cancel(childSessionId) ?? false;
    this.outbound.sendDirect({
      type: "background_child_cancel_result",
      requestId,
      ok,
      ...(ok ? {} : { reason: "no such background child (already finished, or never existed)" }),
    });
    this.pushBackgroundChildren();
  }

  /**

   * `pushLspStatus`'s `?? []` — no `envStatus` seam (legacy tests/harness)
   * means zero new `env_status` messages, protecting exact-sequence
   * assertions over the ui_ready cascade / turn teardown.
   */
  private pushEnvStatus(): void {
    if (!this.envStatus) return;
    this.outbound.sendDirect({
      type: "env_status",
      status: {
        telemetry: this.envStatus.telemetry(),
        repoMap: this.envStatus.repoMap(),
      },
    });
  }

  private pushTaskOutput(taskId: string): void {
    // the UI keeps its OWN per-task cursor over a non-consuming
    // peek — `readOutput` would advance the cursor the model's BashOutput tool
    // reads, so a user clicking "Output" would make the agent miss output.
    // The buffer is append-only (capped, never a ring), so a length cursor is
    // valid; ui_ready resets these cursors (a fresh renderer store starts empty).
    const peek = this.tasks?.peekOutput;
    let result: { snapshot: BackgroundTaskSnapshot; newOutput: string } | undefined;
    if (peek !== undefined) {
      const peeked = peek.call(this.tasks, taskId);
      if (peeked !== undefined) {
        const from = this.uiTaskOutputCursors.get(taskId) ?? 0;
        this.uiTaskOutputCursors.set(taskId, peeked.output.length);
        result = { snapshot: peeked.snapshot, newOutput: peeked.output.slice(from) };
      }
    } else {
      result = this.tasks?.readOutput?.(taskId);
    }
    this.outbound.sendDirect({
      type: "task_output",
      taskId,
      snapshot: result?.snapshot ?? null,
      newOutput: result?.newOutput ?? "",
    });
  }

  private onTaskKillRequest(requestId: string, taskId: string): void {
    const ok = this.tasks?.kill?.(taskId) ?? false;
    this.outbound.sendDirect({
      type: "task_kill_result",
      requestId,
      ok,
      ...(ok ? {} : { reason: "task is not running or does not exist" }),
    });
    this.pushTaskList();
  }

  /**
   * Slice P7.26/R2 (design §2.1): the checkpoint timeline snapshot, served on
   * demand — a pure store read (listCheckpoints), safe mid-turn like
   * pushContextBreakdown. sendDirect, never buffered: request/response, no
   * byte-locked flow carries it. Absent seam -> `{checkpoints:[]}` (fail-closed).
   * Maps core CheckpointMeta -> WireCheckpointMeta (drops sessionId/commitHash).
   */
  private async pushCheckpointList(): Promise<void> {
    const metas = (await this.checkpoints?.list()) ?? [];
    const checkpoints: WireCheckpointMeta[] = metas.map((meta) => ({
      id: meta.id,
      label: meta.label,
      createdAt: meta.createdAt,
      reason: meta.reason,
    }));
    this.outbound.sendDirect({ type: "checkpoint_list", checkpoints });
  }

  /**
   * Slice P7.26/R2 (design §1/§2.2/§2.3): rewind this session to a checkpoint.
   *
   * Guards (all reply with a rewind_result — the timeline needs a non-silent
   * refusal, unlike set_model's silent drop, DoD-5):
   *  - busy -> {ok:false, reason:"a turn is running"} (mirror set_model's check +
   *    task_kill_result's reply).
   *  - no checkpoints seam -> {ok:false, reason:"checkpoints unavailable"}.
   *
   * On an accepted rewind, HOLD this.busy for the whole async operation
   * (drift-flag-3) so a mid-rewind user_message/set_model hits the busy
   * gate — restored in `finally`. Since, `set_mode` is no longer in
   * this list: it is accepted during a rewind too (D-S3-4a — harmless, a
   * rewind neither reads nor writes mode). The service writes the mandatory fail-closed
   * pre-rewind safety checkpoint + two-tree file restore internally; the host only
   * applies the returned conversation snapshot (`loop.history.replaceAll`, exactly
   * the CLI's /rewind path, cli/main.ts).
   *
   * Emit order on a conversation-restoring rewind (design §1 — in-order delivery,
   * same as the ui_ready cascade): rewind_result FIRST, then the truncated
   * `session_history` rebuilt from the now-restored history. Before emitting, the
   * re-handshake state is rebuilt (drift-flag-1): `sessionHistory` is regenerated
   * from the truncated history and the replay ring is dropped (`Outbound.clear()`),
   * so a renderer reload after a rewind rehydrates the truncated transcript with
   * no pre-rewind turn events.
   */
  private async onRewind(message: Extract<UiToHostMessage, { type: "rewind_request" }>): Promise<void> {
    const { requestId, checkpointId, scope } = message;
    // CUT-S2 §10.14.3 BLOCKER-2(a): a rewind after the handoff has
    // begun would restore the ABANDONED workspace main is about to `git
    // worktree remove` — `busy` alone does not catch this window (relocating
    // outlives the turn that set it; see onUserMessage's own gate above).
    if (this.relocating) {
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: false,
        reason: "workspace transition in progress",
        conversationRestored: false,
        restoredPaths: null,
      });
      return;
    }
    if (this.busy) {
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: false,
        reason: "a turn is running",
        conversationRestored: false,
        restoredPaths: null,
      });
      return;
    }
    if (!this.engine.capabilities.supportsRewind || this.checkpoints === undefined) {
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: false,
        reason: "checkpoints unavailable",
        conversationRestored: false,
        restoredPaths: null,
      });
      return;
    }
    if (this.engine.replaceHistory === undefined) {
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: false,
        reason: "rewind unavailable with this engine",
        conversationRestored: false,
        restoredPaths: null,
      });
      return;
    }
    // Hold busy for the whole rewind (drift-flag-3): concurrent turn-starting /
    // model messages observe busy=true while the store+git spawns run. Since
    // mode messages are no longer in this list (D-S3-4a).
    // CUT-S2 §10.12.1 (b): rewind is not abort-aware and a
    // destructive two-tree git-restore split in half by shutdown is worse
    // than one shutdown() awaits to completion — routed through
    // `currentTurn`, the session's single wait primitive, via a
    // self-managed deferred (no real turn promise exists to reuse here).
    // Assignment can PREEMPT `currentTurn` from the tail of a prior turn's
    // own teardown still in flight (the busy=false/tail-in-flight window) —
    // an accepted trade: an awaited telemetry tail becomes an awaited
    // destructive restore instead.
    this.busy = true;
    let release!: () => void;
    const op = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.currentTurn = op;
    try {
      const res = await this.checkpoints.rewind(checkpointId, {
        scope,
        currentHistory: [...this.engine.historyItems()],
        ...(this.currentTurnErrorIds ? { turnErrorIds: await this.currentTurnErrorIds() } : {}),
        // GitHub #36: the pre-rewind SAFETY checkpoint is a checkpoint the user
        // can rewind TO later, so it must carry the same boundary type as any
        // other — the sequence as it stands right now.
        ...(this.compactionRecords !== undefined
          ? { compactionSeq: this.compactionRecords.sequence() }
          : {}),
      });
      if (!res.ok) {
        this.outbound.sendDirect({
          type: "rewind_result",
          requestId,
          ok: false,
          reason: res.reason,
          conversationRestored: false,
          restoredPaths: null,
        });
        return;
      }
      let restoredHistory = res.historyItems;
      const conversationRestored = restoredHistory !== null;
      if (restoredHistory !== null) {
        const removedErrors = new Set(await this.restoreHistoryAndTurnErrors?.(restoredHistory, res.turnErrorIds, res.runtimeBoundary) ?? []);
        if (this.runtimeHistory) {
          const retained = this.runtimeHistory.state().items;
          restoredHistory = restoredHistory.map(item => {
            const canonical = retained.find(value => value.sourceItemId === (item.sourceItemId ?? item.id) && value.turnId === item.turnId && value.createdAt === item.createdAt);
            return canonical ? {...item,segmentId:canonical.segmentId,sourceItemId:canonical.sourceItemId} : item;
          });
        }
        this.bootTurnErrors = this.bootTurnErrors.filter((record) => !removedErrors.has(record.id));
        if (this.latestPublicResult && (removedErrors.has(this.latestPublicResult.historyItemId ?? "") ||
          (this.latestPublicResult.source !== "history_recovery" && this.latestPublicResult.turnId !== null && !restoredHistory.some((item) => item.turnId === this.latestPublicResult!.turnId)))) {
          this.latestPublicResult = null;
        }
        // GitHub #36 review 4: the compaction rows are records OF this
        // conversation, so a rewind must drop the ones belonging to the part it
        // throws away — and the checkpoint's recorded SEQUENCE says exactly
        // which those are (everything recorded after its turn-start snapshot;
        // `res.compactionSeq` is absent on a checkpoint written before that
        // field, where the restored history is the fallback). Neither a clock
        // nor the newest history item can answer it: the capture is lazy, and a
        // FAILED compaction changes no history at all. Dropped from the live
        // cache AND storage BEFORE the re-handshake below, so neither the
        // truncated `session_history` nor a later reopen brings one back.
        this.compactionRecords?.truncate(restoredHistory, res.compactionSeq);
        // The durable restore has already committed when the persistence seam
        // is present; update the live history without queuing a second write.
        this.engine.replaceHistory(restoredHistory, this.restoreHistoryAndTurnErrors === undefined);
        this.updateContextUsage(null);
        // drift-flag-1: rebuild the re-handshake snapshot from the TRUNCATED
        // history and drop the pre-rewind replay ring BEFORE re-sending, so a
        // renderer reload never resurrects the rewound-away conversation.
        this.sessionHistory = buildSessionHistory([...this.engine.historyItems()], this.historyMaxItems, this.bootTurnErrors);
        this.outbound.clear();
        this.presentationJournal.clear();
        // rewind success retires any leftover pending prompt — the
        // rewound-to state owns the transcript tail now (rewind runs
        // between turns, so this is normally already null; belt-and-braces
        // for a rewind racing a just-admitted turn's early window).
        // "cancelled": the rewound-away turn never happened.
        this.pendingPrompt = null;
        this.pushPendingPrompt("cancelled");
      }
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: true,
        conversationRestored,
        restoredPaths: res.restoredPaths,
        safetyCheckpointId: res.safetyCheckpointId,
      });
      // §1 ordering: the truncated session_history rides AFTER rewind_result on
      // the same port. Null when the rewound-to history is empty (rewind-to-empty
      // = correct empty transcript; the renderer's transcript-scoped clear already
      // emptied it) — skip the emit then, UNLESS records survived the cutoff
      // below it (GitHub #36): those rows still belong to the rewound-to state.
      if (conversationRestored) {
        this.sendSessionHistory();
      }
    } catch (error) {
      // rewind() never throws by contract (fail-soft RewindResult), but routing
      // must never crash — surface a fail-closed reply if it ever does.
      this.outbound.sendDirect({
        type: "rewind_result",
        requestId,
        ok: false,
        reason: `rewind failed: ${describeError(error)}`,
        conversationRestored: false,
        restoredPaths: null,
      });
    } finally {
      // the rewind held `busy`, so a mid-rewind model/effort
      // pick was queued — apply it at this idle boundary (a maintenance op
      // ends here; there is no turn for it to disturb).
      this.applyPendingModelSelection();
      this.busy = false;
      if (this.currentTurn === op) this.currentTurn = null;
      this.drainAgentInbox();
      release();
    }
  }

  /**
   * Manual compaction: mirrors `onRewind`'s busy-holding deferred
   * (a compaction is an inter-turn maintenance op, not a real turn) plus
   * `runTurn`'s AbortController (so `cancel_turn` -> `onCancel` ->
   * `this.abort.abort()` reaches `AgentLoop.compactNow` exactly like it
   * reaches a real turn). Deliberately does NOT touch `this.turnId` — no turn
   * is opened, so every `agent_event` this emits rides the
   * `MANUAL_COMPACTION_TURN_ID` sentinel instead of a real turn id.
   *
   * GitHub #14: this method now OWNS the whole gate order (`route()` no longer
   * pre-drops `compact_request`) and answers every refusal with a visible
   * `compact_rejected` reply instead of a silent drop. The renderer checks
   * idle before sending, but a turn can start in the gap — that busy race is
   * exactly what the host-side re-check here is for. There is no pending
   * compaction, no queue and no fallback to `runTurn`.
   */
  private async onCompact(): Promise<void> {
    const refuse = (reason: string): void => {
      this.outbound.sendDirect({ type: "compact_rejected", reason });
    };
    // GitHub #14: the renderer checks idle before sending, but a turn can
    // become busy in the gap (the busy race). Refuse visibly instead of the
    // old silent drop; there is no fallback to runTurn and no pending queue.
    if (this.shuttingDown) {
      return refuse("This session is closing.");
    }
    if (this.child !== undefined) return refuse(manualCompactionUnavailableReason(this.engine.id, true));
    if (this.engine.compactNow === undefined) return refuse(manualCompactionUnavailableReason(this.engine.id, false));
    if (this.relocating) {
      return refuse("Wait for the workspace move to finish before compacting.");
    }
    if (this.busy) {
      return refuse("Cannot compact while this session is busy. Try again after this turn.");
    }
    // Bound to `this.engine` (NOT extracted into a local const): CoreEngine's
    // compactNow reads `this.options.loop` internally — detaching the method
    // from its receiver would call it with `this` undefined.
    const engine = this.engine;
    engine.onMaintenanceEvent?.((event) => {
      if (this.engine !== engine || this.shuttingDown) return;
      this.outbound.emit({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: sanitizeAgentEvent(event) });
      if (event.type === "context_usage") this.checkpointContextUsage = { estimatedTokens: event.estimatedTokens, budgetTokens: event.budgetTokens, source: event.source };
    });
    this.busy = true;
    let release!: () => void;
    const op = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.currentTurn = op;
    const controller = new AbortController();
    this.abort = controller;
    try {
      for await (const event of engine.compactNow!({ signal: controller.signal })) {
        if (event.type === "compaction_start" && engine.id === "core") this.presentationJournal.observeHistory(engine.historyItems(), this.turnId ?? undefined);
        // `emit` (not `sendDirect`): a reconnect mid-compaction must replay
        // the start/end pair from the ring buffer exactly like a real turn's
        // events do — a fresh renderer attach should never see a half-open
        // "Compacting…" toast with no matching end.
        this.outbound.emit({ type: "agent_event", turnId: MANUAL_COMPACTION_TURN_ID, event: this.recordCompactionOutcome(sanitizeAgentEvent(event, this.engine.id)) });
        // supervisor correction defect 2: the manual compaction's
        // post-swap context_usage is the LATEST session-scoped reading — fold
        // it into the emission-time checkpoint exactly like runTurn's loop
        // does, so a reconnect whose >CAP overflow evicted the ring copy
        // (sentinel-turnId event, plain emit) still restores the POST-swap
        // meter instead of a stale pre-compaction one. Latest-wins scalar,
        // same shape as checkpointContextUsage's other writers.
        if (event.type === "compaction_end" && event.ok) this.updateContextUsage(null);
        if (event.type === "context_usage") {
          this.updateContextUsage({ estimatedTokens: event.estimatedTokens, budgetTokens: event.budgetTokens, source: event.source });
        }
      }
    } catch (error) {
      // compactNow (AgentLoop.compactNow) is designed never to throw — a
      // failed compaction is reported as compaction_end{ok:false} — so this
      // is a defensive net mirroring runTurn's own catch above.
      this.outbound.emit({ type: "fatal", message: `compaction failed: ${describeError(error)}` });
    } finally {
      // Manual-compaction review minor: the engine may have REVOKED a
      // capability during the attempt above (Codex flips
      // `supportsManualCompact` off when the app-server refuses
      // `thread/compact/start` with -32601/-32000). Diff the LIVE
      // capabilities against the ones the renderer learned at session start
      // and push an additive `engine_capabilities_changed` when they drifted,
      // so the UI stops offering `/compact` for THIS session instead of
      // re-refusing on every try. sendDirect, not emit: it is a present-tense
      // fact, not replayable history — a reconnecting renderer re-reads the
      // fresh host_ready projection instead.
      if (this.advertisedCapabilities !== undefined && this.engine.id !== "core") {
        const live = enginePresentation(this.engine, this.engineSettings)?.capabilities;
        if (live !== undefined && live !== this.advertisedCapabilities) {
          this.advertisedCapabilities = live;
          this.outbound.sendDirect({ type: "engine_capabilities_changed", capabilities: live });
        }
      }
      this.applyPendingModelSelection();
      this.busy = false;
      this.abort = null;
      if (this.currentTurn === op) this.currentTurn = null;
      release();
      this.drainClaudeNativeTurns();
      this.drainAgentInbox();
    }
  }

  private failEngineSwitch(requestId: string, reason: string): void {
    this.outbound.sendDirect({type:"engine_switch_failed",requestId,reason,...(this.engineSwitchCoordinator ? {generation:this.engineSwitchCoordinator.generation} : {})});
  }

  /**
   * (review 23.08 narrowing): swap the active
   * SessionEngine BETWEEN turns — in place, no session respawn, no N×N
   * transcript transportation (frozen by review). Ordering contract
   * (frame "do not destroy the old session until the new one has
   * started successfully"): the old engine is disposed ONLY after the factory
   * resolved, the new engine was assigned, the transcript continuity snapshot
   * was rebuilt and the engine_notice was emitted — on ANY earlier failure the
   * old engine stays live and untouched.
   *
   * Transcript continuity: `sessionHistory` is rebuilt from the canonical
   * items captured BEFORE the swap, so the UI transcript stays rendered from
   * the same items across the boundary; the new engine's NATIVE context
   * starts empty and its first turn receives the rendered import prompt
   * (runTurn consumes `engineSwitchImportPending` one-shot).
   *
   * Busy-holding mirrors onRewind/onCompact: a self-managed deferred routed
   * through `currentTurn` (shutdown waits it out), `busy` released in the
   * finally — never between the factory await and the dispose.
   */
  private async onEngineSwitch(message: Extract<UiToHostMessage, { type: "engine_switch_request" }>): Promise<void> {
    const fail = (reason: string) => this.failEngineSwitch(message.requestId,reason);
    if (this.engineSwitchCoordinator && message.generation !== this.engineSwitchCoordinator.generation) return fail("stale host generation");
    if (this.engineSwitchRequestIds.has(message.requestId)) return fail("duplicate engine switch request");
    this.engineSwitchRequestIds.add(message.requestId);
    if (this.engine.id === "acp") return fail("ACP engine switching is unavailable");
    if (this.engineSwitchRequestIds.size > 1024) {
      const oldest = this.engineSwitchRequestIds.values().next().value;
      if (oldest !== undefined) this.engineSwitchRequestIds.delete(oldest);
    }
    if (this.busy || this.currentTurn !== null || this.relocating || this.broker.pendingCount > 0 || this.continuationPending) return fail("a turn is running");
    if (this.child !== undefined) return fail("a child session is attached");
    if (this.runningChildren()) return fail("children are running");
    if (this.engine.id === message.engine) return fail(`already running the "${message.engine}" engine`);
    if (this.switchEngineFactory === undefined) return fail("engine switch is not available in this host");
    this.busy = true;
    let release!: () => void;
    const op = new Promise<void>((r) => (release = r));
    this.currentTurn = op;
    let candidate: SessionEngine | undefined;
    let candidateSettingsUnsubscribe: (() => void) | undefined;
    let candidateChildrenUnsubscribe: (() => void) | undefined;
    let committed = false;
    let announceSwitch: (() => void) | undefined;
    let catalogAnnounced = false;
    const previousEngine = this.engine;
    let prepared = false;
    let nextRuntime: SwitchRuntime | undefined;
    const unsubscribe = (callback: (() => void) | undefined) => {
      try { callback?.(); } catch (error) { console.error(`[host] engine switch subscription cleanup failed: ${describeError(error)}`); }
    };
    try {
      const generation = this.boundGeneration;
      if (this.shuttingDown || this.engine !== previousEngine || this.boundGeneration !== generation) throw new Error("session changed during engine switch");
      this.persistRuntimeSettings();
      // Canonical transcript captured BEFORE anything else. A native engine's
      // `historyItems()` is only its BOOT snapshot (codex) or `[]` (claude);
      // codex can re-read the live thread, so prefer that when available —
      // otherwise the import would silently omit every turn of this launch.
      // cross-review: after an earlier switch the live engine's
      // items are only its own post-switch turns, so the carried pre-switch
      // transcript is the prefix (a double switch with no turn between would
      // otherwise import 0 items and blank the reload snapshot).
      let liveItems: HistoryItem[] = [...previousEngine.historyItems()];
      if (this.runtimeHistory || previousEngine.readTranscript !== undefined) {
        try {
          liveItems = [...(await (this.runtimeHistory ? this.runtimeHistory.readTranscript(previousEngine) : previousEngine.readTranscript!()))];
        } catch (error) {
          fail(`could not read current transcript: ${describeError(error)}`);
          return;
        }
      }
      const durableSource = this.runtimeHistory?.snapshot(liveItems);
      this.runtimeHistory?.assertSettled();
      const canonical: HistoryItem[] = durableSource?.items ?? [...this.switchCarriedHistory, ...liveItems];
      let next: SessionEngine;
      let nextSettings: EngineSettingsSeam | undefined;
      try {
        prepared = this.engineSwitchCoordinator !== undefined;
        const factory = this.engineSwitchCoordinator ? await this.engineSwitchCoordinator.prepare(message) : this.switchEngineFactory;
        const runtime = await factory(message.engine, message.model);
        nextRuntime = "engine" in runtime ? runtime : { engine: runtime };
        next = "engine" in runtime ? runtime.engine : runtime;
        nextSettings = "engine" in runtime ? runtime.engineSettings : undefined;
        candidate = next;
      } catch (error) {
        // Old engine untouched — frame: a failed start leaves the
        // session exactly as it was, next turn still runs on the old engine.
        fail(error instanceof Error ? error.message : String(error));
        return;
      }
      if (next.id !== message.engine) {
        await next.dispose("session-close").catch(() => {});
        candidate = undefined;
        fail("prepared engine does not match the requested engine");
        return;
      }
      // Shutdown raced the factory await: shutdown() already disposed the OLD
      // engine and is waiting on `currentTurn`; the freshly started engine
      // would otherwise never be disposed (orphaned engine process).
      const invalid = () => this.shuttingDown || this.relocating || this.boundGeneration !== generation || this.engine !== previousEngine || this.runningChildren();
      if (invalid()) {
        await next.dispose(this.shuttingDown ? "host-shutdown" : "session-close").catch((error) =>
          console.error(`[host] switched-to engine dispose threw during shutdown: ${describeError(error)}`),
        );
        candidate = undefined;
        fail("session changed during engine switch");
        return;
      }
      let targetBase: PermissionMode = "plan";
      await nextSettings?.waitForSettingsChanges?.();
      if (invalid()) throw new Error("session changed during engine switch");
      if (this.orchestrate) {
        try {
          if (!this.runtimeCompositionReady(next)) throw new Error("target orchestration composition unavailable");
          // Each engine owns its base; source authority cannot authorize a target.
          const base = targetBase = next.id === "core" ? next.mode() : next.orchestrationComposition?.baseMode() ?? "plan";
          if (next.id === "core") {
            if (!next.capabilities.supportsCorePermissions || !next.setMode || !next.setCoreOrchestrate) throw new Error("target orchestration policy unavailable");
            next.setMode("plan");
            if (next.mode() !== "plan" || !next.setCoreOrchestrate(true)) throw new Error("target orchestration policy unconfirmed");
          } else {
            const policy = next.orchestrationPolicy;
            if (!policy?.availability().supported) throw new Error("target orchestration policy unavailable");
            const authority = { mode: base };
            const result = await policy.apply(true, authority);
            if (!result.enabled || result.baseAuthority !== authority) throw new Error("target orchestration policy unconfirmed");
          }
          next.orchestrationComposition?.capture(base);
          if (invalid()) throw new Error("session changed during engine switch");
        } catch (error) {
          await next.dispose("session-close").catch(() => {});
          candidate = undefined;
          fail(error instanceof Error ? error.message : String(error));
          return;
        }
      }
      // The import prompt is rendered from `canonical` alone (the old
      // engine's items captured above) — nothing else feeds the render.
      const plan = planEngineSwitchImport(canonical);
      const pendingImport = {
        prompt: renderImportPrompt(previousEngine.id, next.id, plan, this.workspace,next.importBudgetBytes?.()),
      };
      // Permission posture survives the swap: when both engines run OUR
      // permission modes, the new one must not silently start in its default
      // (e.g. a plan-mode session becoming build after the switch).
      if (
        !this.orchestrate &&
        previousEngine.capabilities.supportsCorePermissions &&
        next.capabilities.supportsCorePermissions &&
        next.setMode !== undefined &&
        next.mode() !== previousEngine.mode()
      ) {
        next.setMode(previousEngine.mode());
      }
      // Subscribe before committing so a broken settings seam leaves the source active.
      await nextSettings?.waitForSettingsChanges?.();
      if (invalid()) throw new Error("session changed during engine switch");
      candidateSettingsUnsubscribe = this.subscribeEngineSettings(nextSettings, next, this.settingsGeneration + 1, () => catalogAnnounced);
      candidateChildrenUnsubscribe = nextRuntime?.backgroundChildren?.onChange?.(() => this.pushBackgroundChildren());
      const nextHistory = buildSessionHistory(canonical, this.historyMaxItems);
      const nextMode = next.mode();
      const appliedSettings = nextSettings?.snapshot();
      const selectedSettings = nextSettings?.persistsOnApply ? appliedSettings : nextSettings?.pendingSnapshot?.() ?? appliedSettings;
      const runtimeSettings = (value: typeof appliedSettings) => ({...(value
        ? {model:value.model,mode:value.activePresetId,...(value.effort !== undefined ? {effort:value.effort} : {}),...(value.fast !== undefined ? {fast:value.fast} : {})}
        : {model:message.model,mode:nextMode,...(next.reasoningEffort() !== undefined ? {effort:next.reasoningEffort()} : {})}),...(this.orchestrate ? this.runtimeOrchestrationSettings(next,targetBase) : {})});
      const previousMode = previousEngine.mode();
      const boundaryText = plan.items.length > 0
        ? `Session switched from the "${previousEngine.id}" engine to the "${next.id}" engine. Native engine context was not transferred; the next turn receives a text import of this conversation.`
        : `Session switched from the "${previousEngine.id}" engine to the "${next.id}" engine. Native engine context was not transferred and no conversation history could be imported; the new engine starts without prior context.`;
      const preparedPresentation = nextRuntime?.presentation;
      const projection = {
        // Computed before commit so a broken seam still aborts the switch.
        engine: enginePresentation(next, nextSettings) ?? null, shell: next.id === "core" ? null : preparedPresentation?.shell ?? null,
        model: nextRuntime?.identity?.model ?? message.model, mode: nextMode, reasoningEffort: next.reasoningEffort() ?? "off",
        availableEffortLevels: nextRuntime?.callbacks?.effortResolution?.levels(message.model),
        imageInput: preparedPresentation?.imageInputEnabled?.() ?? next.capabilities.supportsImages,
        imageFallback: preparedPresentation?.imageFallbackAvailable?.() ?? false,
        contextWindowAssumed: preparedPresentation?.contextWindowAssumed?.() ?? false,
        modelSettingsConnectionId: preparedPresentation?.modelSettingsConnectionId ?? null,
        steering: next.id === "core" ? next.steeringStatus?.() ?? null : null,
        orchestration: { enabled: this.orchestrate, available: this.runtimePolicyAvailable(next) },
        pinnedConnection: preparedPresentation?.pinnedConnection ?? null,
      };
      if (invalid()) throw new Error("session changed during engine switch");
      const preparedIdentity = nextRuntime?.identity ?? { model: message.model, mode: nextMode };
      const identity = next.id === "core" ? { ...preparedIdentity, mode: nextMode } : preparedIdentity;
      await this.engineSwitchCoordinator?.commit(message.requestId, { ...identity, ...(durableSource ? {runtime:{
        expectedRevision:durableSource.revision,sourceSegmentId:durableSource.activeSegmentId,sourceItems:liveItems,
        segment:{id:message.requestId,engine:next.id,accountScope:"",nativeState:"fresh",...(identity.externalSessionRef ? {nativeRef:identity.externalSessionRef} : {}),selected:runtimeSettings(selectedSettings),applied:runtimeSettings(appliedSettings),startedAt:Date.now(),coverage:"available_history"},
        boundary:{id:message.requestId,segmentId:message.requestId,...(canonical.at(-1) ? {afterItemId:canonical.at(-1)!.id} : {}),text:boundaryText,createdAt:Date.now()},
        handoff:{id:message.requestId,segmentId:message.requestId,sourceWatermark:canonical.at(-1)?.id ?? null,payload:pendingImport.prompt,digest:createHash("sha256").update(pendingImport.prompt).digest("hex"),state:"pending"},
      }} : {}) });
      committed = true;
      candidate = undefined;
      this.engine = next;
      announceSwitch = () => {
        // Probes can complete during commit or retirement. The first projection
        // absorbs those updates before the candidate can publish catalog events.
        // After commit the switch must still be announced, so a refresh failure
        // falls back to the pre-commit presentation.
        let engine = projection.engine;
        try { engine = enginePresentation(next, nextSettings) ?? null; }
        catch (error) { console.error(`[host] switched engine presentation refresh failed: ${describeError(error)}`); }
        catalogAnnounced = true;
        this.outbound.sendDirect({
          type: "engine_switched", requestId: message.requestId, engine: next.id, previousEngine: previousEngine.id,
          ...(this.engineSwitchCoordinator ? { generation: this.engineSwitchCoordinator.generation } : {}),
          projection: { ...projection, engine },
        });
      };
      this.claudeRestartAvailable = false;
      this.pushClaudeRestartState();
      this.preOrchestrateMode = this.orchestrate ? targetBase : null;
      this.orchestrationRestore = Promise.resolve();
      this.pendingEngineEffort = undefined;
      this.pendingEngineFast = undefined;
      this.inFlightEngineEffort = undefined;
      this.settingsGeneration++;
      this.preserveStoredCoreSelection = undefined;
      if (nextRuntime?.callbacks) {
        this.persistence = nextRuntime.callbacks.persistence;
        this.usageAudit = nextRuntime.callbacks.usageAudit;
        this.effortResolution = nextRuntime.callbacks.effortResolution;
        this.savePendingCoreSelection = nextRuntime.callbacks.savePendingCoreSelection;
        this.saveTurnError = nextRuntime.callbacks.saveTurnError;
        this.saveContextUsage = nextRuntime.callbacks.saveContextUsage;
        this.reportProviderHealth = nextRuntime.callbacks.reportProviderHealth;
        this.reportProviderQuota = nextRuntime.callbacks.reportProviderQuota;
        this.refineTitle = nextRuntime.callbacks.refineTitle;
        this.restoreHistoryAndTurnErrors = nextRuntime.callbacks.restoreHistoryAndTurnErrors;
        this.currentTurnErrorIds = nextRuntime.callbacks.currentTurnErrorIds;
        this.checkpoints = nextRuntime.callbacks.checkpoints;
        this.compactionRecords = nextRuntime.callbacks.compactionRecords;
        this.orchestratorRouteCheck = nextRuntime.callbacks.orchestratorRouteCheck;
        this.applyRecognizerConfigImpl = nextRuntime.callbacks.applyRecognizerConfig;
        this.pendingRecognizerConfig = undefined;
        this.onOrchestrateChanged = nextRuntime.onOrchestrateChanged;
      }
      this.selectedEffort = next.reasoningEffort() ?? "off";
      this.reasoningSupported = next.capabilities.supportsReasoningEffort;
      this.bootEffortAdjustment = undefined;
      this.settingsBarrier = Promise.resolve();
      this.settingsBarrierActive = false;
      this.updateContextUsage(null);
      this.model = nextRuntime?.identity?.model ?? message.model;
      this.availableEffortLevels = nextRuntime?.callbacks?.effortResolution?.levels(message.model);
      if (next.id === "core") this.reasoningSupported = this.availableEffortLevels !== undefined;
      const presentation = nextRuntime?.presentation;
      this.shell = presentation?.shell;
      this.imageInputEnabled = presentation?.imageInputEnabled ?? (() => next.capabilities.supportsImages);
      this.imageFallbackAvailable = presentation?.imageFallbackAvailable ?? (() => false);
      this.contextWindowAssumed = presentation?.contextWindowAssumed ?? (() => false);
      this.modelSettingsConnectionId = presentation?.modelSettingsConnectionId ?? null;
      this.switchedPin = presentation?.pinnedConnection ?? null;
      unsubscribe(this.backgroundChildrenUnsubscribe);
      if (nextRuntime?.backgroundChildren) {
        this.backgroundChildren = nextRuntime.backgroundChildren;
        this.backgroundChildrenUnsubscribe = candidateChildrenUnsubscribe;
        candidateChildrenUnsubscribe = undefined;
      } else if (this.engineSwitchCoordinator) { this.backgroundChildren = undefined; this.backgroundChildrenUnsubscribe = undefined; }
      // The task manager follows the runtime: a switched-in core runtime starts its commands on its own manager, so the
      // session must list, read, kill and drain notices there, not on the boot one (whose tasks retire with its runtime).
      if (nextRuntime?.tasks || this.engineSwitchCoordinator) {
        // Hold replacement snapshots (including live updates and requests) until the renderer has the new engine.
        this.taskListDeferred = true;
        unsubscribe(this.tasksSettledUnsubscribe);
        this.tasks = nextRuntime?.tasks;
        this.uiTaskOutputCursors.clear();
        this.tasksSettledUnsubscribe = this.subscribeTaskChanges();
      }
      if (nextRuntime?.onOrchestrateChanged) this.onOrchestrateChanged = nextRuntime.onOrchestrateChanged;
      this.engineSwitchImportPending = this.runtimeHistory ? null : pendingImport;
      this.orchestrationController?.invalidate();
      this.orchestrationController = undefined;
      this.orchestrationAdmission = undefined;
      this.lastNativeTurnId = null;
      this.checkpointContextUsage = null;
      this.outbound.clearContextUsage();
      this.engineSwitched = !this.runtimeHistory;
      this.switchCarriedHistory = this.runtimeHistory ? [] : canonical;
      unsubscribe(this.engineSettingsUnsubscribe);
      this.engineSettings = nextSettings;
      this.engineSettingsUnsubscribe = candidateSettingsUnsubscribe;
      candidateSettingsUnsubscribe = undefined;
      // Transcript continuity: the reload snapshot is rebuilt from the
      // canonical items. cross-review: when that snapshot carries
      // any transcript, the pre-switch turn events in the replay ring must
      // go too — otherwise a renderer reload renders them twice (snapshot +
      // replay), exactly the rewind discipline. With an EMPTY canonical (a
      // native engine with no readable transcript) the ring is still the only
      // record of this launch's turns, so it is kept.
      if (canonical.length > 0) {
        this.presentationJournal.clear();
        this.outbound.clear();
      }
      this.sessionHistory = nextHistory;
      const boundary: Extract<HostToUiMessage, { type: "agent_event" }> = {
        type: "agent_event",
        boundaryId: message.requestId,
        ...(canonical.at(-1) ? { boundaryAfter: canonical.at(-1)!.id } : {}),
        turnId: ENGINE_SWITCH_TURN_ID,
        event: {
          type: "engine_notice",
          level: "info",
          message: boundaryText,
        },
      };
      this.switchBoundaries.push(boundary);
      this.outbound.emit(boundary);
      if (nextMode !== previousMode) {
        this.outbound.emit({ type: "mode_changed", mode: nextMode });
      }
      // Main cleared authority at identity commit; republish even if the display mode is unchanged.
      this.publishPermissionAuthority();
    } catch (error) {
      unsubscribe(candidateSettingsUnsubscribe);
      unsubscribe(candidateChildrenUnsubscribe);
      if (candidate !== undefined) {
        await candidate.dispose("session-close").catch((disposeError) =>
          console.error(`[host] candidate engine disposal failed: ${describeError(disposeError)}`),
        );
      }
      if (!committed) fail(`engine switch failed: ${describeError(error)}`);
      else console.error(`[host] committed engine switch cleanup failed: ${describeError(error)}`);
    } finally {
      if (committed) {
        try { await previousEngine.dispose("session-close"); }
        catch (error) { console.error(`[host] previous engine dispose threw: ${describeError(error)}`); }
        try { await this.engineSwitchCoordinator?.retire(message.requestId); }
        catch (error) { console.error(`[host] engine retirement acknowledgement failed: ${describeError(error)}`); }
      }
      // Once committed, publish the engine before its task list even if cleanup failed.
      try { announceSwitch?.(); }
      catch (error) { console.error(`[host] engine switch announcement failed: ${describeError(error)}`); }
      if (this.taskListDeferred) {
        this.taskListDeferred = false;
        const requested = this.taskListRequested;
        this.taskListRequested = false;
        if (committed && (this.uiReady || requested)) {
          try { this.pushTaskList(); }
          catch (error) { console.error(`[host] switched task list push failed: ${describeError(error)}`); }
        }
      }
      if (prepared && !committed) await this.engineSwitchCoordinator?.abort(message.requestId).catch(() => {});
      if (committed && this.shuttingDown) await this.engine.dispose("host-shutdown").catch(() => {});
      release();
      if (this.currentTurn === op) this.currentTurn = null;
      // a pick queued during the switch was made against the
      // PREVIOUS engine, so it must not be replayed onto the new one.
      if (!committed && (this.pendingModel !== undefined || this.pendingEffort !== undefined)) this.clearStoredPendingCoreSelection();
      this.clearPendingModelSelection();
      this.busy = false;
      this.drainAgentInbox();
    }
  }

  private onUserMessage(requestId: string, text: string, images?: ImageAttachment[], origin?: "system", fromQueue?: true): void {
    if (this.engine.recovery === "read_only") {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "not_ready" });
      return;
    }
    if (this.runtimeHistory?.requiresRecovery()) {
      this.outbound.sendDirect({type:"turn_rejected",requestId,reason:"not_ready"});
      this.pushRuntimeInputRecovery();
      return;
    }
    if (this.child === undefined && this.presentationJournal.snapshot().turns.some(turn => turn.requestId === requestId)) {
      this.outbound.sendDirect({ type: "user_message_unavailable", requestId, reason: "posture_unavailable" });
      return;
    }
    if (this.relocating) {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "not_ready" });
      return;
    }
    // CUT-S2 §10.10.1 item 5: a completed child is READ-ONLY (§6) —
    // once the terminal has been dispatched there is no live turn chain left
    // for a late message to join. Checked BEFORE the busy gate below because
    // `busy` is already false by the time the terminal has committed (see
    // acceptUserMessage's finally) — without this gate a late message would
    // fall straight through into a real second turn whose result can never
    // reach anyone (the child tab is already gone/closing).
    if (this.child !== undefined && this.childTerminalFinalized) {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "not_ready" });
      return;
    }
    if (this.busy) {
      // CUT-S2 §1.1/§2.6.3: a child session queues a busy-time
      // user_message (steer) instead of rejecting it — the composer of a live
      // child's own surface docks new instructions onto the running turn
      // chain rather than losing them. 4730 xfix D3: the entry carries its
      // `origin` so a system-origin message (agent-inbox delivery, detached
      // report) drained later is still not recorded as human context.
      if (this.engine.id !== "acp" && (fromQueue || this.child !== undefined || (this.engine.id === "claude" && this.turnId !== null))) {
        // The renderer may drain after completed while the host is still
        // settling, or a Sessions API next_turn may win admission. Retain
        // that dispatch exactly once on every engine until the next seam.
        if (this.steerQueue.some(entry => entry.requestId === requestId)) return;
        this.enqueueSteerMessage(requestId, text, images, origin, fromQueue);
        return;
      }
      // Protocol guard (the UI also blocks the composer): one turn at a time.
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "busy" });
      return;
    }
    this.acceptUserMessage(requestId, text, images, origin);
  }

  /**
   * slice C (plan §3 gate table): the model-level half of the
   * image-attachment gate — true when the current model can see images
   * itself, OR the vision fallback is available (a recognizer is currently
   * configured for this session). `engine.capabilities.supportsImages` (the
   * ENGINE-level half) is checked separately by both call sites, unchanged.
   * `imageFallbackAvailable` absent (codex/claude, legacy tests) makes this
   * identical to the pre-`imageInputEnabled?.() === true` check.
   */
  private imagesAccepted(): boolean {
    return this.imageInputEnabled?.() === true || this.imageFallbackAvailable?.() === true;
  }

  /** Send detached events without attributing live activity to the current turn. */
  emitDetachedSubagentEvent(event: AgentEvent): void {
    const wire = sanitizeAgentEvent(event, this.engine.id);
    if (wire.type === "engine_background_agents") {
      this.engineBackgroundAgentCount = wire.count;
      this.engineBackgroundAgentWaiting = wire.waiting ?? [];
      this.outbound.sendDirect({ type: "agent_event", turnId: "detached-subagent", event: wire });
      return;
    }
    if (wire.type === "claude_background_task") {
      this.rememberClaudeBackgroundTask(wire);
      this.presentationJournal.recordDetachedClaudeBash(wire);
      // Live only, like the count: ui_ready re-sends the latest state of every remembered task, so a ring copy would replay the
      // whole history (running, then completed) into a renderer that just reloaded, and the sidebar would read it as a command that
      // finished while nobody looked.
      this.outbound.sendDirect({ type: "agent_event", turnId: "detached-subagent", event: wire });
      return;
    }
    let journaled = false;
    if (wire.type === "subagent_start" || wire.type === "subagent_progress" || wire.type === "subagent_activity" || wire.type === "subagent_end") {
      if (this.engine.id === "claude") journaled = this.presentationJournal.recordDetachedClaudeCard(wire);
    }
    if (wire.type === "subagent_start" || wire.type === "subagent_progress" || wire.type === "subagent_end") {
      const state = this.detachedCardStates.get(wire.toolCallId) ?? { finished: false };
      if (wire.type === "subagent_start") {
        state.start = wire;
        if (this.engine.id === "claude") state.startInRing = state.startInRing || !journaled;
        state.finished = false;
        delete state.latest;
      } else if (wire.type === "subagent_end") {
        state.latest = wire;
        state.finished = true;
        if (this.engine.id !== "claude") this.presentationJournal.recordDetachedTerminal(wire);
      } else if (!state.finished) state.latest = wire;
      this.detachedCardStates.delete(wire.toolCallId);
      this.detachedCardStates.set(wire.toolCallId, state);
      const finished = [...this.detachedCardStates].filter(([, value]) => value.finished);
      if (finished.length > 500) this.detachedCardStates.delete(finished[0]![0]);
    }
    const message = { type: "agent_event", turnId: "detached-subagent", event: wire } as const;
    if (journaled) this.outbound.sendDirect(message);
    else this.outbound.emit(message);
  }

  private rememberClaudeBackgroundTask(event: Extract<WireAgentEvent, { type: "claude_background_task" }>): void {
    this.claudeBackgroundTasks.delete(event.taskId);
    if (event.foreground === true) return;
    this.claudeBackgroundTasks.set(event.taskId, event);
    if (this.claudeBackgroundTasks.size > 100) {
      const finished = [...this.claudeBackgroundTasks].find(([, task]) => task.status !== "running");
      if (finished) this.claudeBackgroundTasks.delete(finished[0]);
    }
  }

  /**
   * emits ONE agent event to the renderer exactly the way the
   * session's own agent_event path does. Callers: the classifying broker
   * decorator's `permission_auto_decided` journal event (the decorator is
   * wired in host/index.ts BEFORE the Session exists, so it receives this
   * method as a late-bound thunk) and the host boot's classifier-config
   * notices (4730 xfix D4's engine_notice when a pinned connection cannot
   * be resolved).
   */
  emitAgentEvent(event: AgentEvent): void {
    if (this.turnId !== null) this.observeNetworkEvent(event);
    // The live turn id when one is open, else the engine-switch sentinel:
    // journal frames are only ever read as history, never as live-stream
    // deltas, so a stable non-null id is enough (renderer groups by turnId).
    const turnId = this.turnId ?? ENGINE_SWITCH_TURN_ID;
    const wireEvent = sanitizeAgentEvent(event, this.engine.id);
    if (this.turnId !== null) this.presentationJournal.record(turnId, wireEvent, this.currentStep, this.currentAttempt);
    this.outbound.emit({ type: "agent_event", turnId, event: wireEvent });
  }

  /** appends one human turn to the bounded ring (<= 3 x 500 chars). */
  private noteHumanUserTurn(text: string): void {
    const capped = text.length > 500 ? text.slice(0, 500) : text;
    this.humanTurnRing.push(capped);
    while (this.humanTurnRing.length > 3) {
      this.humanTurnRing.shift();
    }
  }

  /**
   * the last accepted HUMAN user turns, oldest first — the
   * userContext source for the classifying broker decorator on engine-session
   * (Codex/Claude) approval bridges. A defensive copy, so the ring can never
   * be mutated through the getter.
   */
  recentHumanUserTurns(): string[] {
    return [...this.humanTurnRing];
  }

  /**
   * Parks a busy-time user_message in the child's host-side steer queue
   * (CUT-S2 §1.1: the RENDERER prompt-queue is never used for a child
   * surface — steering must affect the sync-join result, so it lives here,
   * host-side, gating the terminal itself). Rejected exactly like a normal
   * busy user_message would be once the bound is reached (§2.3's
   * `CHILD_STEER_QUEUE_MAX`) or when the attachment isn't supported —
   * neither consumes a queue slot.
   */
  private enqueueSteerMessage(requestId: string, text: string, images?: ImageAttachment[], origin?: "system", fromQueue?: true): void {
    const attachments = images?.length ? [...images] : undefined;
    if (attachments !== undefined && (!this.engine.capabilities.supportsImages || !this.imagesAccepted())) {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "unsupported_images" });
      return;
    }
    if (this.steerQueue.length >= CHILD_STEER_QUEUE_MAX) {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "busy" });
      return;
    }
    const entry: { requestId: string; text: string; images?: ImageAttachment[]; origin?: "system" } =
      attachments !== undefined ? { requestId, text, images: attachments } : { requestId, text };
    if (origin !== undefined) entry.origin = origin;
    this.steerQueue.push({ ...entry, ...(fromQueue ? { fromQueue } : {}) });
  }

  /** Return unstarted composer dispatches after a real stop/error, never on a busy race. */
  private rejectQueuedComposerMessages(queuePauseReason: "cancelled" | "error" | "max_turns"): void {
    const held = this.steerQueue.filter(entry => entry.fromQueue);
    for (const entry of held) this.steerQueue.splice(this.steerQueue.indexOf(entry), 1);
    for (const entry of held) this.outbound.emit({ type: "turn_rejected", requestId: entry.requestId, reason: "not_ready", queuePauseReason });
  }

  private diagnoseBlockedSteerFrames(): void {
    for (const queued of this.steerQueue) {
      this.outbound.sendDirect({ type: "user_message_unavailable", requestId: queued.requestId, reason: "posture_unavailable" });
    }
  }

  /**
   * Stable shutdown/flush failure rejects and removes queued work. Blocked
   * posture instead sends frame diagnostics and retains the in-memory queue:
   * an ID may already belong to a started turn and memory is not durable.
   */
  private rejectQueuedSteerMessages(): "rejected" | "blocked" {
    if (this.postureBlocked()) {
      this.diagnoseBlockedSteerFrames();
      return "blocked";
    }
    while (this.agentInbox.length > 0) {
      if (this.postureBlocked()) { this.diagnoseBlockedSteerFrames(); return "blocked"; }
      const envelope = this.agentInbox.shift();
      if (envelope) this.publishAgentDelivery({ envelope, state: "rejected", detail: "Child session cannot accept queued delivery" });
    }
    while (this.steerQueue.length > 0) {
      if (this.postureBlocked()) {
        this.diagnoseBlockedSteerFrames();
        return "blocked";
      }
      const queued = this.steerQueue.shift();
      if (queued !== undefined) {
        this.outbound.emit({ type: "turn_rejected", requestId: queued.requestId, reason: "not_ready" });
      }
    }
    return "rejected";
  }

  /**
   * Starts an ACCEPTED turn (the caller has already resolved relocating/busy
   * and, for a steer message, the queue-admission checks). Shared by the
   * direct `onUserMessage` path, the steer-queue drain (`onChildTurnSettled`),
   * and `startProgrammaticTurn` — a child's programmatic initial turn goes
   * through the EXACT same plan-mode-reminder/background-notices machinery a
   * real user message would (CUT-S2 §2.6.3: "plan-reminder — needed: mode
   * may be plan"), only title derivation is skipped for a child (§5.14 —
   * a child never gets a name, on neither its initial turn nor a steer one).
   *
   * Returns whether a turn actually started (§10.11.1 N7): `false` on the
   * `unsupported_images` refusal below — the ONLY way this can decline to
   * start a turn — lets a caller draining a queued message (`finalizeChildTerminal`)
   * tell "started, own `currentTurn` now covers it" apart from "refused, this
   * queued item is fully spent and produced nothing to wait on."
   */
  private acceptUserMessage(requestId: string, text: string, images?: ImageAttachment[], origin?: "system", ownsAdmission = false): boolean {
    if (this.postureBlocked(!ownsAdmission)) return false;
    // record the RAW human turn for the ask-zone classifier's
    // engine-session coverage (classifying-broker.ts). Only genuinely human
    // turns: origin "system" never enters — that is the parent agent's spawn
    // text (startProgrammaticTurn), a SessionSubagentPort.send follow-up, or
    // an agent-inbox delivery, all model-authored (4730 xfix D2/D3). A
    // human-typed steer on the child's own surface keeps origin undefined
    // and IS recorded. Recorded at admission, BEFORE any
    // plan-reminder/notice augmentation, so the classifier sees what the
    // user typed. Bounded: keep the last 3, 500 chars each. Belt-and-braces:
    // the engine-session broker wiring answers userContext [] for a child
    // session regardless (host/index.ts), so even a polluted child ring can
    // never reach a classifier.
    if (origin !== "system") {
      this.noteHumanUserTurn(text);
    }
    const attachments = images?.length ? [...images] : undefined;
    if (attachments !== undefined && (!this.engine.capabilities.supportsImages || !this.imagesAccepted())) {
      this.outbound.emit({ type: "turn_rejected", requestId, reason: "unsupported_images" });
      return false;
    }
    // phase-1 defect 3: the pending RAW prompt is captured HERE —
    // at admission, AFTER the unsupported_images refusal (a refused message
    // never becomes pending) and BEFORE the title derivation / hook /
    // notices awaits below — owned by the outer turn UUID + requestId pair
    // this method mints, so every later clear is an exact-owner check. CORE
    // ONLY by construction: a foreign engine's renderer has no pending
    // bubble contract, so it must never receive a payload-bearing
    // pending_prompt (the capture gate, not a renderer-side engine guard).
    // The RAW text is recorded — title/notices/plan-reminder augmentation is
    // model-facing, never what the user typed.
    const turnId = randomUUID();
    const pendingTurnIdHolder: { turnId: string; originalText: string } = { turnId, originalText: text };
    if (this.engine.id === "core") {
      this.pendingPrompt = {
        turnId,
        requestId,
        text,
        ...(attachments?.length ? { images: attachments } : {}),
      };
      this.pushPendingPrompt();
    }
    // Title derivation (design §4.2): the first accepted user message in a
    // title-less session names it (the picker is useless without titles). Done
    // exactly once per session — the flag is set on the first attempt. A
    // child session skips this unconditionally (CUT-S2 §5.14): it has no
    // name, on neither its programmatic initial turn nor a later steer one.
    if (this.child === undefined) {
      this.maybeDeriveTitle(text);
    }
    // Background-task completion notices (slice 6.DP-2, mirror of
    // cli/main.ts:1328-1340): drained (not peeked) so a notice is delivered
    // exactly once; injected strictly AFTER the raw-text title derivation above
    // (a notice never leaks into the title) and only on an ACCEPTED turn (the
    // busy gate already returned) — a rejected message drains nothing. A turn
    // with no notices keeps `turnInput === text`, byte-identical to pre-6.DP-2.
    let turnInput = text;
    // Plan-mode reminder (mirror of cli/main.ts's REPL branch): the
    // system prompt is static and shared, so the model is told it is in plan
    // mode — and that ExitPlanMode exists — once per plan-mode turn. Injected
    // AFTER the raw-text title derivation above (a reminder never leaks into
    // the title) and BEFORE the background notices below, matching the CLI's
    // plan -> notices tag order exactly.
    //
    // `engine.mode()` is the live source of truth: an approved ExitPlanMode
    // already advanced it mid-turn, so the very next turn drops the reminder
    // on its own. Gated on supportsCorePermissions because that is precisely
    // the set of engines whose plan mode WE run — Claude and Codex own their
    // own plan handling and must never be handed our tool's rules.
    //
    // §3.7: while the tab is orchestrate, the ORCHESTRATE
    // reminder replaces the plan reminder entirely (never both) — an
    // orchestrate parent sits in plan mode, but its discipline is delegation,
    // not planning.
    if (this.engine.capabilities.supportsCorePermissions && this.engine.mode() === "plan") {
      turnInput = this.orchestrate
        ? withOrchestrateReminder(turnInput)
        : withPlanModeReminder(turnInput);
    }
    // Code Mode reminder (mirror of cli/main.ts): appended once per accepted
    // user turn, right after the plan reminder and before background notices.
    // Only the Native (core) engine whose registry actually offers REPL gets it;
    // Codex/Claude tabs are excluded by the
    // engine check, and an orchestrate parent keeps its delegation-only
    // discipline. Continue/replay turns never reach this accept path.
    if (
      this.engine.id === "core" &&
      this.engine.capabilities.supportsCorePermissions &&
      !this.orchestrate &&
      this.codeModeReminderActive?.() === true
    ) {
      turnInput = withCodeModeReminder(turnInput);
    }
    // §3.6/§2.6: the orchestrator role resolves at turn START
    // only (never mid-turn). While orchestrate is on and the configured
    // primary targets the tab's ACTIVE connection, the host checks entry
    // health HERE — strictly before busy=true — and switches to the first
    // healthy fallback when the primary is down, surfacing an engine_notice
    // line. The check runs ONLY in this idle accept path.
    if (this.orchestrate) {
      const route = this.orchestratorRouteCheck?.();
      if (route !== undefined) {
        const notice = typeof route === "string" ? route : route.notice;
        if (typeof route !== "string") {
          if (route.effort !== undefined) this.selectedEffort = route.effort;
          this.applyModelSwitch(route.model, route.effort !== undefined);
        }
        this.outbound.emit({
          type: "agent_event",
          turnId: this.turnId ?? "orchestrate-route",
          event: { type: "engine_notice", level: "info", message: notice },
        });
      }
    }
    const carriesWorktreeExitNotice = this.worktreeExitNoticePending;
    if (this.engine.capabilities.supportsTasks && this.tasks) {
      const notices = this.tasks.drainNotices();
      if (notices.length > 0) {
        turnInput = withBackgroundTaskNotices(turnInput, notices);
      }
    }
    if (this.peerTurnObserver && this.agentDeliveries.has(requestId)) this.messageTurns.set(requestId, { hostTurnId: turnId });
    this.busy = true;
    // A one-time approval given for a retry is armed by the turn that starts with the prompt it was given for.
    // A message that is not from the user (an agent's, a child's) never arms one.
    if (origin !== "system") this.broker.beginTurn(text);
    const turn: Promise<void> = this.runTurn(requestId, turnInput, attachments, carriesWorktreeExitNotice, origin, pendingTurnIdHolder).finally(
      async () => {
        // A one-time approval given for a retry ends with the turn it was given for.
        this.broker.endTurn();
        // clear the pending prompt at this turn's terminal via the
        // REAL exact-owner guard (`clearPendingPromptIfOwner` — extracted
        // verbatim from this teardown, behavior-identical, so the guard is
        // the one and only clear path). Outcome by DURABILITY, not by
        // loop_end reason: a seen inner turn_start (currentStep set) PROVES
        // the user frame was appended (core appends it before the first
        // model request), so the renderer keeps the bubble as the rendering
        // record ("settled") — without it the frame never landed and the
        // bubble must be retired ("cancelled"), whatever ended the turn.
        this.clearPendingPromptIfOwner(
          requestId,
          pendingTurnIdHolder.turnId,
          this.currentStep !== undefined ? "settled" : "cancelled",
        );
        // a core model/effort pick made DURING this turn applies
        // HERE — synchronously, before `busy` relaxes, so it can never race
        // the turn's own model calls and no next turn can overtake it.
        this.applyPendingModelSelection();
        // CUT-S2 §10.10.1 O1: `busy` means something different for a
        // root session than for a child, and that asymmetry is now explicit
        // instead of one flag doing two incompatible jobs. ROOT: `busy` means
        // "a model turn is in flight" and clears as the very FIRST step of
        // teardown, before any await below — the renderer's contract is
        // "input is accepted right after loop_end" (P7.14's pause-on-reject
        // exists for a genuine mid-stream anomaly, not for the host itself
        // holding the gate across its own telemetry/fs tail). CHILD `busy`
        // additionally guards the terminal-finalize window and is cleared by
        // the branch at the end of this callback instead — F7's "root half"
        // of holding busy across the whole teardown was overreach (STATE.md
        // only ever described the child-side pause) and is reverted here.
        this.clearActivityTelemetry();
        if (this.child === undefined) {
          this.busy = false;
          // the supervisor idle-watchdog's turn-settled signal,
          // at the ROOT busy->idle boundary — the moment a supervisor's turn
          // has fully ended. The watchdog itself decides whether the final
          // text's terminal marker (READY/BLOCKED/DONE/ACCEPT) disarms it or
          // the 15-minute idle countdown arms. Root sessions only: a child
          // boot is supervised by its parent, never supervises anything
          // itself. Absent seam -> no-op, byte-identical turn teardown.
          this.supervisorIdle?.noteTurnSettled(this.lastTurnPublicText ?? "");
          // slice C (plan §1.3): the ONE pending recognizer-config
          // commit (if any), applied HERE — the exact "busy=false" boundary
          // the plan names, strictly before every teardown await below.
          // Last-value-wins: a push received while this turn ran overwrote
          // any earlier pending one (Session.applyRecognizerConfig), so
          // there is at most one commit per boundary regardless of how many
          // pushes arrived mid-turn.
          if (this.pendingRecognizerConfig !== undefined) {
            const pending = this.pendingRecognizerConfig;
            this.pendingRecognizerConfig = undefined;
            this.commitRecognizerConfig(pending.endpoint);
          }
        }
        this.abort = null;
        this.turnId = null;
        this.currentStep = undefined;
        this.finishRetries = 0;
        // cross-review finding 1: a turn that ended WITHOUT a
        // turn_end for its last step (abort/error boundary) still flushes
        // that step's staged audit row — a finish that arrived is the step's
        // honest record (the loop's usage reset only ever fires on
        // stream_retry, and that path already discarded the staged row).
        this.flushPendingUsageAuditRow();
        this.lastTurnRequest = undefined;
        this.snapshotPaths.clear();
        // acceptance defect 1: the partial-stream checkpoint dies with
        // its turn — a settled turn's streams are finished (or dropped), so a
        // later reconnect's session_checkpoint must not re-open a block for a
        // stream nobody is emitting into anymore.
        this.liveStreams.clear();
        // supervisor correction defect 1: the running-tool set dies
        // with its turn — no call of a settled turn is executing anymore.
        this.runningTools.clear();
        this.flushPreviewArtifacts();
        // Tier-2 title refinement (design §3): fired after the FIRST turn's
        // teardown only (maybeRefineTitle no-ops once pendingTitleRefineText has
        // been consumed) — fire-and-forget, never awaited here.
        this.maybeRefineTitle();
        // Slice 5.7: push a fresh git_status after the turn so a file the turn
        // changed is reflected in the pill. Fire-and-forget — must NEVER block or
        // throw into the turn (the bridge coalesces + swallows failures internally).
        this.git?.refreshAfterTurn();
        if (this.engine.capabilities.supportsTasks) this.pushTaskList();
        // Stream ownership and turn-local state are now released. Drain before
        // the first teardown await so a new owner cannot overtake queued input.
        const settled = this.latestPublicResult;
        if (this.child === undefined && settled?.turnId === pendingTurnIdHolder.turnId &&
          (settled.terminalReason === "cancelled" || settled.terminalReason === "error" || settled.terminalReason === "max_turns")) {
          this.rejectQueuedComposerMessages(settled.terminalReason);
        }
        this.drainClaudeNativeTurns();
        if (this.child === undefined && !this.busy && this.steerQueue.length > 0) {
          if (this.shuttingDown) this.rejectQueuedSteerMessages();
          else this.startNextQueuedSteerTurn();
        }
        // Codex-P2 fix (slice P7.8): wait for in-flight telemetry appends to
        // settle before reading written/dropped counters, otherwise the panel
        // shows the previous turn's counts (fail-soft: a flush error/timeout
        // must never block the teardown push).
        try {
          await this.envStatus?.flushTelemetry?.();
        } catch {
          // flushTelemetry never rejects by contract (node-telemetry.ts); this
          // guard exists only to keep teardown byte-identical if that changes.
        }
        // Slice P7.8: refresh written/dropped telemetry counters after each turn
        // (mirror of the pushTaskList refresh above) — seam-gated, no-op in
        // legacy tests/harness.
        this.pushEnvStatus();
        // CUT-S2 §10.10.1 O7/O2: a queued steer message is drained into a
        // brand-new turn (busy=true, a fresh currentTurn already assigned by
        // ITS OWN acceptUserMessage call) before this turn is allowed to be
        // "done" — publishing a terminal while the queue is non-empty would
        // make steering a dead facade (§5.16). `busy` clears here only when
        // finalizeChildTerminal actually committed a terminal ("terminal",
        // not "drained") — a drained turn already owns `busy` itself and this
        // callback must never clobber that back to false.
        if (this.child !== undefined) {
          const settling = this.onChildTurnSettled();
          if (settling !== undefined && (await settling) === "terminal") {
            this.busy = false;
          }
        }
        // Identity-guarded (§10.10.1 O2): only THIS turn's own promise clears
        // currentTurn — a plain unconditional null here (the naive fix the
        // architect explicitly rejected) would clobber the FRESH currentTurn
        // a synchronously-drained steer turn (onChildTurnSettled above)
        // already assigned to itself. Moved to the very end of teardown (was
        // the unconditional `this.currentTurn = null` ahead of the child
        // branch) so shutdown()'s `await this.currentTurn` (`:914`) now
        // covers the WHOLE teardown — including the child terminal
        // finalize/flushHistory above — not just runTurn() itself.
        if (this.currentTurn === turn) {
          this.currentTurn = null;
        }
        this.drainAgentInbox();
      },
    );
    this.currentTurn = turn;
    return true;
  }

  /**
   * Starts a child session's ONE externally-triggered turn chain (CUT-S2
   * §2.6.3: main's `child-start`, released once `child-ready` was sent).
   * Guarded against a repeat call — a child gets exactly one initial turn
   * per host lifetime; any further input arrives as a steer message through
   * the normal `user_message` route instead. Goes through the SAME
   * plan-mode-reminder/background-notices machinery a real user message
   * would (`acceptUserMessage`); only title derivation differs, and that is
   * already unconditionally skipped for a child there.
   */
  startProgrammaticTurn(prompt: string): { ok: true } | { ok: false; reason: string } {
    if (this.postureBlocked()) return { ok: false, reason: "Session posture unavailable" };
    if (this.child === undefined) {
      return { ok: false, reason: "not a child session" };
    }
    // CUT-S2 §10.11.1 N1: a child-start that lands after shutdown()
    // has begun must never start a turn on an engine already mid-dispose.
    if (this.shuttingDown) {
      return { ok: false, reason: "shutting down" };
    }
    if (this.programmaticTurnStarted) {
      return { ok: false, reason: "programmatic turn already started" };
    }
    if (this.busy) {
      return { ok: false, reason: "session is busy" };
    }
    this.programmaticTurnStarted = true;
    this.childStartedAt = Date.now();
    // 4730 xfix D2: the parent agent's spawn text is model-authored — it is
    // the exact injection channel this fix closes, so it enters the turn
    // machinery with origin "system" semantics for the ring (acceptUserMessage
    // records nothing for a child anyway; this is belt-and-braces and keeps
    // system semantics if the child suppression is ever relaxed).
    this.acceptUserMessage(randomUUID(), prompt, undefined, "system");
    return { ok: true };
  }

  /**
   * CUT-S2 §10.12.3: shifts queued steer messages until one
   * actually STARTS a turn (`started` — the new turn owns busy/currentTurn),
   * the queue runs out (`empty`), or posture holds it (`blocked`). A refusal from `acceptUserMessage`
   * (`unsupported_images` — it already emitted its own `turn_rejected`)
   * spends the message and moves on: this is the N7 discipline
   * ("a refusal from acceptUserMessage is never a live hand-off"), now
   * shared by BOTH drain sites (`onChildTurnSettled` and
   * `finalizeChildTerminal`'s healthy-path re-check) instead of duplicated.
   */
  private startNextQueuedSteerTurn(): "started" | "empty" | "blocked" {
    if (this.postureBlocked()) return "blocked";
    // a dead engine (claude latched its terminal error and closed the transport)
    // must never be handed a queued steer — the drain would start a turn that can only
    // error again (the incident's double "Claude exited during a turn"). Reject honestly;
    // every caller (onChildTurnSettled AND finalizeChildTerminal's two re-checks) then
    // falls through to committing the terminal with the real reason. Core recoverable
    // provider errors set no such safe code and keep the drain-into-retry behavior.
    if (this.childEngineDead) return this.rejectQueuedSteerMessages() === "blocked" ? "blocked" : "empty";
    // cross-review F4: a chain that starts here is a NEW run
    // of the ladder — the refusal latched by an earlier chain ended THAT
    // chain, not this one. Cleared only once a chain actually started, so a
    // rejected drain never loses the refusal the terminal still reports.
    // Root inbox admission requires its normal peer permit after teardown;
    // the settled-child path below can reject registered messages permanently.
    if (this.child !== undefined && this.drainAgentInbox(true)) {
      this.childCeilingLastRefusal = undefined;
      return "started";
    }
    if (this.postureBlocked()) return "blocked";
    let next = this.steerQueue.shift();
    while (next !== undefined) {
      // 4730 xfix D3: the queued entry's `origin` survives into the turn it
      // becomes — a "system" entry (an agent-inbox delivery the renderer
      // drained, a detached-report delivery) keeps its system semantics here
      // exactly as a direct delivery would, and `acceptUserMessage` will not
      // record it in the human-turn ring.
      if (this.acceptUserMessage(next.requestId, next.text, next.images, next.origin)) {
        this.childCeilingLastRefusal = undefined;
        return "started";
      }
      if (this.postureBlocked()) return "blocked";
      next = this.steerQueue.shift();
    }
    return "empty";
  }

  /**
   * Runs after EVERY turn a child session completes (the programmatic
   * initial one, and every steer-triggered one) — `acceptUserMessage`'s
   * finally calls this unconditionally when `this.child` is set. Chains the
   * next queued steer message if one is waiting; otherwise this IS the
   * terminal moment (CUT-S2 §5.16: publishing a terminal while the queue is
   * non-empty would make steering a dead facade — a message queued during
   * the LAST turn's run must always get its own turn before the child ever
   * reports done).
   *
   * F7 fix, return type widened under CUT-S2 §10.10.1 O7: returns `undefined`
   * when it drained a queued steer message (the new turn already set
   * `busy=true` itself — the caller must leave `busy` alone) and
   * `finalizeChildTerminal()`'s own `"terminal" | "drained" | "blocked"` promise
   * otherwise — `finalizeChildTerminal` can ALSO decide to drain (a message
   * queued strictly during its `flushHistory` await, arriving too late for
   * the top-level check right above), so the caller only clears `busy` when
   * the settled value is literally `"terminal"` (§10.10.1's call-site
   * contract), never on `"drained"` or `"blocked"`.
   *
   * §10.12.1/§10.12.3: the drain above only runs while `!this.shuttingDown`
   * — once shutdown has begun, no new turn may start (the engine is already
   * mid-dispose), so this goes straight to `finalizeChildTerminal()`, which
   * empties the queue in stable posture instead (§10.10.1 O7b). Blocked
   * posture retains it and returns `blocked`. `startNextQueuedSteerTurn()`
   * (§10.12.3) is shared with
   * `finalizeChildTerminal`'s own re-check below, so a refusal from
   * `acceptUserMessage` here is spent and moved past exactly like it is
   * there — this call site used to invoke `acceptUserMessage` directly and
   * trust its return value blindly, which stranded the child forever
   * (`busy` held, no terminal ever published) the moment a queued message's
   * OWN admission was refused (e.g. images support revoked between enqueue
   * and drain) — the shared helper is what closes that hole on both sites.
   *
   * An in-flight UI steer gates the terminal too: its promise can still
   * reject (and fall back into `steerQueue`) after the loop ended. While one
   * is pending the check parks (`deferChildUiSettlement`) and the caller
   * keeps awaiting; `resumeChildUiSettlement` re-runs it from the top once
   * the last steer settled.
   */
  private onChildTurnSettled(): Promise<"terminal" | "drained" | "blocked"> | undefined {
    if (this.pendingUiSteers.length > 0) return this.deferChildUiSettlement();
    if (!this.shuttingDown) {
      const result = this.startNextQueuedSteerTurn();
      if (result === "started") return undefined;
      if (result === "blocked") return Promise.resolve("blocked");
    }
    return this.finalizeChildTerminal();
  }

  /**
   * The child-mode terminal tap (CUT-S2 §0.5/§2.6.3): flushes the durable
   * history sink BEFORE ever calling `onTerminal` — a durable "Open
   * completed" transcript is the whole reason a child terminal is trusted at
   * all — then hands off the accumulated final text/counters/status. A
   * flush failure produces an honest `error` terminal (never a "completed"
   * card whose durable transcript the flush never actually wrote).
   *
   * Healthy-path re-check (§10.10.1 O7): a steer message can arrive strictly
   * DURING the `flushHistory` await above — too late for `onChildTurnSettled`'s
   * own top-level queue check, and (pre-fix) past the once-latch too, so it
   * would sit in the queue forever, never drained, never rejected (a literal
   * facade of §5.16's "no terminal while the queue is non-empty"). Re-reading
   * the queue here, AFTER the flush but BEFORE committing to a terminal,
   * closes that window: non-empty ⇒ drain into a new turn and return
   * `"drained"` instead — cheap and idempotent, the next settle re-runs this
   * whole method (including `flushHistory`) from the top.
   *
   * §10.12.1: the re-check above only DRAINS while `!this.shuttingDown` —
   * once shutdown has begun no new turn may ever start (the engine is
   * already mid-dispose), so the queue is instead emptied with honest
   * `turn_rejected "not_ready"` replies via `rejectQueuedSteerMessages()`,
   * the SAME helper the flush-failure path below uses. Shutdown is therefore
   * a SECOND legal path to committing a terminal while the queue was
   * non-empty at some point — symmetric with the flush-failure path
   * (§10.10.1 O7b): both mean "no more turns will ever run against this
   * child," so both drain honestly instead of leaving messages stranded.
   *
   * §10.12.3: `acceptUserMessage` can itself refuse a queued message
   * (currently only `unsupported_images`) without ever starting a turn — it
   * already emitted its own `turn_rejected` for that one, but returning
   * `"drained"` on its say-so alone would leave `busy` held with nothing
   * left to ever clear it and no terminal ever published (the queued
   * message lost AND the terminal silently withheld forever). The SHARED
   * `startNextQueuedSteerTurn()` helper (both drain sites, §10.12.3) keeps
   * trying the REST of the queue until one message actually starts a turn
   * (a real `"drained"`) or the queue empties (falls through to committing
   * the terminal below, exactly like an already-empty queue) — this is what
   * makes `finalizeChildTerminal`'s "never reject" contract true: every path
   * either hands off a live turn or reaches a terminal, never neither.
   *
   * Once-latch (F7, moved under O7): `childTerminalFinalized` is set
   * SYNCHRONOUSLY, with no await in between, immediately before each
   * `onTerminal` call on both the healthy and flush-failure paths below —
   * required so the re-check above can decide to drain WITHOUT having
   * already committed to a terminal. `busy` spanning the whole child
   * teardown (this callback included) means a second settle cannot start
   * while this one is still in flight, so true concurrent re-entry no longer
   * exists by construction; the latch remains as defense against a call
   * arriving strictly AFTER the terminal already committed, not as a mutex
   * against a race that can no longer happen.
   *
   * O3: `onTerminal` never propagates a throw — wrapped in try/catch on both
   * paths (console.error, same discipline as the `flushTelemetry` guard
   * above) — since the real call site never wraps `await settling` in a try,
   * and by the time it runs `currentTurn` may already be nulled elsewhere;
   * an unguarded throw here becomes an unhandled rejection that kills the
   * host.
   */
  private async finalizeChildTerminal(): Promise<"terminal" | "drained" | "blocked"> {
    if (this.pendingUiSteers.length > 0) return this.deferChildUiSettlement();
    if (this.child === undefined || this.childTerminalFinalized) {
      return "terminal";
    }
    const childResult = this.childLoopStatus === "error"
      ? { ...this.childFinalText, final: `${this.childSafeError ?? safeFailureMessage("unknown")}\n\n${this.childFinalText.final}` }
      : this.childFinalText;
    // R2 (cross-review): the INFRA-FAILURE CLASSIFIER downstream
    // (host role-route.ts decideRoutedTerminal) must see ONLY the redacted
    // safe descriptor — the free model text below it legitimately discusses
    // "forbidden", auth code, proxies or "rate limits" of the task domain, and
    // classifying the whole finalText respawned children whose actual failure
    // was unrelated. The onTerminal.error seam therefore carries the safe
    // descriptor as a separate field; finalText keeps its full
    // descriptor + report shape for the orchestrator/human.
    const errorDescriptor = this.childLoopStatus === "error"
      ? this.childSafeError ?? safeFailureMessage("unknown")
      : undefined;
    let { text: finalText, truncated } = finalizeFinalText(childResult);
    try {
      await this.child.flushHistory();
    } catch (error) {
      if (this.postureBlocked()) { if (this.shuttingDown) this.diagnoseBlockedSteerFrames(); return "blocked"; }
      // Flush-failure path (§10.10.1 O7b): the durable sink is broken, so
      // running more steer turns against it is pointless — every message
      // parked during the flush is rejected honestly instead of silently
      // lost (the O7 bug), and the error terminal publishes as-is.
      const flushDurationMs = Date.now() - this.childStartedAt;
      if (this.rejectQueuedSteerMessages() === "blocked") return "blocked";
      this.cancelChildProgressTimer();
      this.childTerminalFinalized = true;
      // Read the dedicated-port claim ONCE for the terminal being reported.
      const responseModel = this.child.responseModel?.();
      try {
        this.child.onTerminal({
          status: "error",
          finalText: `Child session history failed to persist durably: ${describeError(error)}`,
          truncated: false,
          turns: this.childTurns,
          toolCalls: this.childToolCalls,
          durationMs: flushDurationMs,
          model: this.model,
          ...(responseModel !== undefined ? { responseModel } : {}),
          ...(this.childActivitySuppressed > 0 ? { activitySuppressed: this.childActivitySuppressed } : {}),
        });
      } catch (onTerminalError) {
        console.error(`[host] child.onTerminal threw (error terminal): ${describeError(onTerminalError)}`);
      }
      return "terminal";
    }
    if (this.pendingUiSteers.length > 0) return this.deferChildUiSettlement();
    if (this.postureBlocked()) { if (this.shuttingDown) this.diagnoseBlockedSteerFrames(); return "blocked"; }
    if (this.shuttingDown) {
      // §10.12.1: shutdown = the second legal drain path (see docstring
      // above) — reject-empty rather than start anything new.
      if (this.rejectQueuedSteerMessages() === "blocked") return "blocked";
    } else {
      const result = this.startNextQueuedSteerTurn();
      if (result === "started") return "drained";
      if (result === "blocked") return "blocked";
    }
    // turn-limit rescue: a max_turns child with at least one
    // completed turn and NO report text gets one bounded tool-free wrap-up
    // BEFORE the terminal is latched/published — placed AFTER the steer
    // drain above so a discarded terminal attempt never triggers a second
    // rescue. Never runs when shutting down (no model call may outlive the
    // host) and never revises status/counters.
    //
    // The rescue `await` OPENS a lifecycle gap: a user_message or shutdown
    // can arrive while it is pending, exactly like during `flushHistory`
    // above (§10.10.1 O7). The post-rescue re-check below closes that gap
    // with the SAME drain-or-reject behavior — a queued steer drains into a
    // live turn (returning "drained" discards the stale rescued report; the
    // next settle re-runs this whole method, including a fresh rescue, from
    // the top), and shutdown rejects the queue instead of starting anything.
    if (
      !this.shuttingDown &&
      this.childLoopStatus === "max_turns" &&
      this.childTurns > 0 &&
      finalText.trim().length === 0
    ) {
      const rescued = await this.rescueTurnLimitReport();
      if (rescued !== undefined) {
        const cappedRescue = finalizeFinalText(
          { ...this.childFinalText, final: rescued },
        );
        finalText = cappedRescue.text;
        truncated = cappedRescue.truncated;
      }
      if (this.pendingUiSteers.length > 0) return this.deferChildUiSettlement();
      // Post-rescue re-check: mirror of the pre-rescue handling
      // — never latch the terminal while the queue holds an undrained steer
      // or shutdown has begun mid-rescue.
      if (this.shuttingDown) {
        if (this.rejectQueuedSteerMessages() === "blocked") return "blocked";
      } else {
        const result = this.startNextQueuedSteerTurn();
        if (result === "started") return "drained";
        if (result === "blocked") return "blocked";
      }
    }
    // Measured AFTER the rescue so the reported duration includes it.
    const durationMs = Date.now() - this.childStartedAt;
    this.cancelChildProgressTimer();
    this.childTerminalFinalized = true;
    // Read the dedicated-port claim ONCE for the terminal being reported.
    const responseModel = this.child.responseModel?.();
    try {
      this.child.onTerminal({
        status: this.childLoopStatus ?? "error",
        finalText,
        truncated,
        // R2: the safe descriptor rides separately (see errorDescriptor above)
        // so the respawn classifier never runs over the child's free text.
        ...(errorDescriptor !== undefined ? { errorDescriptor } : {}),
        turns: this.childTurns,
        toolCalls: this.childToolCalls,
        durationMs,
        model: this.model,
        ...(responseModel !== undefined ? { responseModel } : {}),
        ...(this.childActivitySuppressed > 0 ? { activitySuppressed: this.childActivitySuppressed } : {}),
        ...(this.childFinalTurnFinishReason !== undefined ? { finalTurnFinishReason: this.childFinalTurnFinishReason } : {}),
        ...(this.childDeclaredDoneAtCeiling && this.childLoopStatus === "max_turns" ? { declaredDoneAtCeiling: true } : {}),
        ...(this.childCeilingRounds > 0 || this.childCeilingGrantedTurns > 0 || this.childCeilingLastRefusal !== undefined
          ? {
              ceiling: {
                rounds: this.childCeilingRounds,
                grantedTurns: this.childCeilingGrantedTurns,
                ...(this.childCeilingLastRefusal !== undefined ? { lastRefusal: this.childCeilingLastRefusal } : {}),
              },
            }
          : {}),
      });
    } catch (error) {
      console.error(`[host] child.onTerminal threw: ${describeError(error)}`);
    }
    return "terminal";
  }

  /**
   * resolves the report text for a max_turns child that produced
   * no final text. With a `wrapUpRescue` callback (core-engine children:
   * host/index.ts wires it to core's runWrapUp), awaits it — non-whitespace
   * text is the report; a throw or blank result degrades to the shared
   * failure notice. Without a callback (CLI-engine children: no core loop,
   * no in-process model to run the tool-free wrap-up against), returns the
   * explicit turn-limit notice carrying the child's last activity.
   * Returning undefined is not part of the contract — every caller gets a
   * non-empty report.
   */
  private async rescueTurnLimitReport(): Promise<string> {
    const rescue = this.child?.wrapUpRescue;
    if (rescue === undefined) {
      return childTurnLimitNotice(this.childLastTool);
    }
    try {
      const text = await rescue();
      return text.trim().length > 0 ? text : SUBAGENT_WRAPUP_FAILED_NOTICE;
    } catch {
      return SUBAGENT_WRAPUP_FAILED_NOTICE;
    }
  }

  /**
   * Feeds one turn event into the child-mode accumulators (CUT-S2 §2.6.3).
   * Called from `runTurn`'s event loop for every event, for a child session
   * only — mirrors runner.ts's own local `currentTurnText`/`finalText`/
   * `toolCalls`/`loopReason` bookkeeping (subagents/runner.ts), just spread
   * across possibly-many `runTurn()` calls instead of one.
   *
   * CUT-S2 §10.7 additions: `tool_execution_start` buffers name+input by
   * toolCallId; `tool_result` updates `childLastTool` UNCONDITIONALLY (even
   * on invalid_input, mirroring `runner.ts:502`), then crosses the
   * leading-edge-throttled progress boundary, then resolves the buffered
   * pair into an activity report (skipped for invalid_input, capped at
   * `SUBAGENT_ACTIVITY_MAX_EVENTS` over the whole turn chain); `turn_end`
   * increments the NEW `childTurnEndCount` (the progress report's `turns`,
   * distinct from `childTurns`) and crosses the same progress boundary.
   *
   * additions: `text_delta`, `reasoning_delta` and
   * `tool_execution_start` ALSO cross the (throttled) progress boundary —
   * liveness pushes only, never tool facts or activity reports — so a child
   * streaming a long model turn or sitting inside one long tool call keeps
   * feeding the parent-side SubagentStallClock's noteProgress and never
   * false-stalls (the 25.10 triage incident). The 1000ms leading-edge
   * throttle bounds the push rate at one per second during streaming.
   */
  private observeChildEvent(event: AgentEvent): void {
    switch (event.type) {
      case "turn_start":
        this.childStatusTextSnapshot = "";
        this.childStepPrefix = this.childContinueText ? this.childFinalText.final : "";
        this.childFinalText = { ...this.childFinalText, current: this.childStepPrefix };
        this.childStepHadTools = false;
        this.childSafeError = undefined;
        break;
      case "error": {
        const wire = sanitizeAgentEvent(event, this.engine.id);
        if (wire.type === "error") this.childSafeError = wire.error.message;
        if (event.safe?.code === "engine_dead") this.childEngineDead = true;
        break;
      }
      case "text_delta":
        this.childFinalText = appendFinalText(this.childFinalText, event.text);
        if (this.childStatusTextAt === undefined || this.now() - this.childStatusTextAt >= 1000) {
          this.childStatusTextAt = this.now();
          this.childStatusTextSnapshot = this.childFinalText.current;
          this.child?.onProgress({ kind: "status", itemKind: "assistant", text: sanitizeStatusText(this.childFinalText.current, 160, true) });
        }
        // a streaming turn is a sign of life — crosses the
        // throttled boundary so the parent-side stall clock keeps getting
        // re-armed while the child is mid-answer (a long model turn is not
        // silence; the 25.10 triage false-stall was exactly this gap).
        this.emitChildProgressBoundary();
        break;
      case "stream_retry":
        this.childStatusTextSnapshot = "";
        this.child?.onProgress({ kind: "status", itemKind: "reset", text: "" });
        this.childFinalText = { ...this.childFinalText, current: this.childStepPrefix };
        break;
      // same rationale as text_delta — a model emitting
      // reasoning frames is mid-turn, not hung.
      case "reasoning_delta":
        this.emitChildProgressBoundary();
        break;
      case "tool_execution_start":
        this.childStepHadTools = true;
        this.child?.onProgress({ kind: "status", itemKind: "tool", text: sanitizeAndCap(event.toolName, 160), toolName: sanitizeAndCap(event.toolName, 40) || "tool" });
        this.pendingChildCalls.set(event.toolCallId, { toolName: event.toolName, input: event.input });
        // dispatch itself is a sign of life — a child inside
        // one long-running tool call (a 15-min Bash, a slow web fetch) is
        // working, not stalled. Liveness push only: `childLastTool` stays
        // result-based and the activity bridge stays result-paired.
        this.emitChildProgressBoundary();
        // review F3: ONE boundary at dispatch is not enough —
        // a tool call longer than the parent-side stall timeout then looks
        // like silence. Arm the 60s liveness interval until the result.
        this.armChildToolLiveness();
        break;
      case "tool_result":
        this.childStepHadTools = true;
        this.child?.onProgress({ kind: "status", itemKind: "result", text: sanitizeAndCap(`${event.outcome.toolName}: ${event.outcome.status}`, 160), toolName: sanitizeAndCap(event.outcome.toolName, 40) || "tool" });
        this.childToolCalls += 1;
        this.childLastTool = event.outcome.toolName;
        // F3: the paired result settles the last open call — the liveness
        // interval has nothing left to vouch for.
        this.disarmChildToolLiveness();
        this.emitChildProgressBoundary();
        this.emitChildActivity(event.outcome.toolCallId, event.outcome.status);
        break;
      // review F2: one `engine_model_round` == one assistant
      // message == one model round on a claude child. Counted FIRST (before
      // any turn_end of the same round can arrive) and crossed through the
      // throttled boundary so the parent sees the round land mid-runTurn —
      // this is the count the approaching-budget latch compares against the
      // child's cap, so it must move DURING a long runTurn, not once at its
      // end. A core child never sees this variant (the core loop never
      // emits it), so its `turns` stays the turn_end count.
      case "engine_model_round":
        this.childModelRounds += 1;
        this.emitChildProgressBoundary();
        break;
      case "turn_end":
        if (this.childFinalText.current !== this.childStatusTextSnapshot) this.child?.onProgress({ kind: "status", itemKind: "assistant", text: sanitizeStatusText(this.childFinalText.current, 160, true) });
        this.childFinalText = fixateFinalText(this.childFinalText);
        this.childContinueText = event.finishReason === "length" && !this.childStepHadTools;
        // review F2: for a claude child counting model rounds,
        // turn_end (once per runTurn) is already covered by the rounds that
        // preceded it — incrementing here too would double-count the final
        // assistant message. A core child has no rounds and keeps counting
        // turn_ends, exactly as before.
        if (this.childModelRounds === 0) {
          this.childTurnEndCount += 1;
        }
        this.childFinalTurnFinishReason = event.finishReason === "length" ? "length" : undefined;
        // F3: the turn ended — no tool call is executing anymore.
        this.disarmChildToolLiveness();
        this.emitChildProgressBoundary();
        break;
      case "loop_end":
        this.childContinueText = false;
        // A child config never receives a WorktreeControlPort (buildChildConfig
        // never sets `ports.worktrees`), so `workspace_transition` cannot
        // actually happen here; treated defensively as an error rather than
        // widening ChildRunStatus, mirroring runner.ts's own precedent.
        this.childLoopStatus = event.reason === "workspace_transition" ? "error" : event.reason;
        this.childTurns += event.turns;
        this.childDeclaredDoneAtCeiling = event.declaredDoneAtCeiling === true;
        break;
      // fold the child session's own ceiling ladder into the
      // terminal summary — same closed shape (numbers + refusal enum) as
      // runner.ts's in-process fold, no model text crosses the boundary.
      case "ceiling_grant":
        this.childCeilingRounds = Math.max(this.childCeilingRounds, event.round);
        this.childCeilingGrantedTurns += event.granted;
        break;
      case "ceiling_refused":
        this.childCeilingLastRefusal = event.reason;
        break;
      default:
        break;
    }
  }

  /**
   * Resolves a buffered `tool_execution_start` against its paired
   * `tool_result` into one activity report (CUT-S2 §10.7 item 3, 1:1 with
   * `runner.ts:516-529`). Skipped entirely — consuming no cap slot and never
   * incrementing `activitySuppressed` — when there was no matching start
   * (a call that never actually dispatched) or the outcome is
   * `invalid_input` (an SDK/dispatcher parse failure; the call never ran).
   * Past `SUBAGENT_ACTIVITY_MAX_EVENTS` (counted over the WHOLE turn chain,
   * never reset per turn), the event is withheld and `childActivitySuppressed`
   * increments instead — the terminal report surfaces that count honestly.
   */
  private emitChildActivity(toolCallId: string, status: ToolCallOutcome["status"]): void {
    const pending = this.pendingChildCalls.get(toolCallId);
    this.pendingChildCalls.delete(toolCallId);
    if (!pending || status === "invalid_input") {
      return;
    }
    if (this.childActivityEmitted < SUBAGENT_ACTIVITY_MAX_EVENTS) {
      this.childActivityEmitted += 1;
      this.child?.onProgress({
        kind: "activity",
        toolName: pending.toolName,
        summary: summarizeChildToolCall(pending.toolName, pending.input),
      });
    } else {
      this.childActivitySuppressed += 1;
    }
  }

  /**
   * Crosses a progress-report boundary (CUT-S2 §10.7 item 3: `tool_result` and
   * `turn_end`, mirroring the inline runner's own two `onProgress({kind:
   * "progress",…})` call sites, runner.ts:503/537; additionally
   * `text_delta`/`reasoning_delta`/`tool_execution_start` — streaming and
   * dispatch are signs of life, see observeChildEvent). Leading-edge throttled
   * at 1000ms via the injected `this.now` — the FIRST boundary this session
   * ever crosses always emits (`childLastProgressEmitAt` starts `undefined`);
   * boundaries within that window schedule a trailing report with current counts.
   */
  private emitChildProgressBoundary(): void {
    if (this.shuttingDown || this.childTerminalFinalized || this.childPortClosed) return;
    const now = this.now();
    if (this.childLastProgressEmitAt !== undefined && now - this.childLastProgressEmitAt < 1000) {
      if (this.childProgressTimer === null) {
        this.childProgressTimer = setTimeout(() => {
          this.childProgressTimer = null;
          if (!this.shuttingDown && !this.childTerminalFinalized && !this.childPortClosed) this.sendChildProgress();
        }, 1000 - (now - this.childLastProgressEmitAt));
      }
      return;
    }
    this.cancelChildProgressTimer();
    this.sendChildProgress();
  }

  private cancelChildProgressTimer(): void {
    if (this.childProgressTimer !== null) clearTimeout(this.childProgressTimer);
    this.childProgressTimer = null;
  }

  private sendChildProgress(): void {
    this.childLastProgressEmitAt = this.now();
    this.child?.onProgress({
      kind: "progress",
      // review F2: model rounds once any were seen (a claude
      // child — the metric the budget latch compares against the cap);
      // otherwise the turn_end count (a core child), unchanged.
      turns: this.childModelRounds > 0 ? this.childModelRounds : this.childTurnEndCount,
      toolCalls: this.childToolCalls,
      ...(this.childLastTool !== undefined ? { lastTool: this.childLastTool } : {}),
    });
  }

  /**
   * review F3: arms the in-tool liveness interval (see the
   * field's own doc). Idempotent — a second concurrent tool call keeps the
   * ONE interval (the boundary re-cross is per-session, not per-call).
   * `unref`-less on purpose: Electron's main-thread host has no exit-to-war
   * concern, and Node tests drive it with fake timers; the disarm sites
   * (result/turn_end/shutdown/port-close) bound its lifetime.
   */
  private armChildToolLiveness(): void {
    if (this.childToolLivenessTimer !== null) {
      return;
    }
    this.childToolLivenessTimer = setInterval(() => {
      // Still-executing calls only: the interval speaks for work in flight.
      if (this.pendingChildCalls.size === 0) {
        this.disarmChildToolLiveness();
        return;
      }
      this.emitChildProgressBoundary();
    }, 60_000);
  }

  /**
   * review F3: clears the liveness interval. Called on the
   * paired tool_result, on turn_end, in shutdown(), and on port close —
   * never a push after the session's life or the call's settle.
   */
  private disarmChildToolLiveness(): void {
    if (this.childToolLivenessTimer !== null) {
      clearInterval(this.childToolLivenessTimer);
      this.childToolLivenessTimer = null;
    }
  }

  private async runTurn(
    requestId: string,
    text: string | undefined,
    attachments?: ImageAttachment[],
    carriesWorktreeExitNotice = false,
    origin?: "system",
    pendingTurnIdHolder?: { turnId: string; originalText: string },
    nativeStream?: AsyncIterable<AgentEvent> & { cancel(): void },
  ): Promise<void> {
    // phase-1 defect 3: the outer turn UUID is minted by
    // `acceptUserMessage` at ADMISSION (captured there into pendingPrompt,
    // before any await) and threaded in via the holder — runTurn only
    // adopts it here. Continuations (no holder: startContinuation's direct
    // call) never carry a pending prompt.
    const turnId = pendingTurnIdHolder?.turnId ?? randomUUID();
    const controller = new AbortController();
    if (nativeStream) controller.signal.addEventListener("abort", () => nativeStream.cancel(), { once: true });
    this.turnId = turnId;
    this.latestTurnId = turnId;
    this.nativeUsageStep = 0;
    this.currentStep = undefined;
    this.finishRetries = 0;
    // cross-review finding 1: a new turn starting with a staged
    // audit row means the prior turn's teardown missed it (a drain can
    // preempt the teardown tail) — flush rather than silently drop; the
    // SQLite PK keeps any double flush a storage no-op.
    this.flushPendingUsageAuditRow();
    this.abort = controller;
    this.networkWaitState.clear();
    this.lastProviderActivityAt = null;
    this.turnStartedAt = Date.now();
    // The `busy` publish ran before the turn identity existed: publish once more so
    // the cached activity carries this turn's start instead of null.
    this.publishActivity();
    this.presentationJournal.start(turnId, requestId, this.turnStartedAt, text, attachments, origin);
    this.outbound.emit({ type: "turn_started", requestId, turnId, startedAt: this.turnStartedAt });
    // the supervisor idle-watchdog's turn-start signal, fired at
    // the exact `turn_started` emission — a turn beginning proves the
    // supervisor woke on its own, so any pending idle reminder disarms. Absent
    // seam (every legacy harness, every child boot) -> no-op.
    this.supervisorIdle?.noteTurnStarted();
    // remember the live turn's requestId for the per-connect
    // turn_started re-assertion (see ui_ready) — the ring copy alone is not
    // survivable past REPLAY_BUFFER_CAP overflow.
    this.lastTurnRequest = { requestId, turnId };
    const peerSequence = this.peerTurnObserver ? ++this.peerTurnSequence : 0;
    const peerDeliveredMessageIds = this.peerTurnObserver
      ? [...this.messageTurns].filter(([, identity]) => identity.hostTurnId === turnId).map(([id]) => id) : [];
    if (this.peerTurnObserver) this.publishPeerTurn({ type: "session_peer_turn", sequence: peerSequence, turnId, requestId, deliveredMessageIds: peerDeliveredMessageIds });
    const publicText = new Map<string, { text: string; truncated: boolean }>();
    let lastCompletedText: { text: string; truncated: boolean } | null = null;
    let peerTextIsFinal = true;
    let nativeTurnId: string | null = null;
    let turnErrorText: string | null = null;
    let turnError: { name: string; message: string; code?: string } | undefined;
    const persistTurnError = async () => {
      if (!this.saveTurnError) return;
      const redact = (value: string) => value.replace(/\bsk-[a-z0-9_-]+/gi, "[redacted]").replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]");
      const error = turnError ?? { name: "AgentError", message: "The agent request failed." };
      const afterItemId = this.engine.historyItems().at(-1)?.id;
      const afterNativeTurnId = this.engine.id === "codex" && nativeTurnId === null ? this.lastNativeTurnId : null;
      const record: TurnErrorRecord = { kind: "turn_error", id: randomUUID(), createdAt: Date.now(), turnId, engine: this.engine.id, model: redact(this.model), ...(afterItemId ? { afterItemId } : {}), ...(nativeTurnId ? { nativeTurnId } : {}), ...(afterNativeTurnId ? { afterNativeTurnId } : {}), error: { name: error.name, message: redact(error.message), ...(error.code && /^[a-z_0-9]{1,80}$/.test(error.code) && !/^sk-/i.test(error.code) ? { code: error.code } : {}) } };
      try { await this.saveTurnError(record, text); } catch (error) { console.error(`[host] turn error persistence failed: ${describeError(error)}`); }
    };
    let peerTerminalPublished = false;
    const recordResult = (terminalReason: SessionPublicResult["terminalReason"]) => {
      this.latestPublicResult = { source: "live_turn", turnId, requestId, nativeTurnId, terminalReason, publicAnswer: lastCompletedText?.text ?? ((this.engine.id === "codex" || this.engine.id === "core") && terminalReason === "error" ? turnErrorText : null), truncated: lastCompletedText?.truncated ?? false, completedAt: Date.now() };
      this.rememberTurnResult(turnId, this.latestPublicResult);
      if (this.peerTurnObserver && !peerTerminalPublished) {
        peerTerminalPublished = true;
        this.publishPeerTurn({ type: "session_peer_terminal", sequence: peerSequence, turnId, requestId,
        deliveredMessageIds: peerDeliveredMessageIds,
        result: { ...this.latestPublicResult, publicAnswer: peerTextIsFinal ? this.latestPublicResult.publicAnswer : null, source: "live_turn", turnId, requestId, completedAt: this.latestPublicResult.completedAt! } });
      }
      // thread this turn's final assistant text OUT of runTurn
      // for the supervisor idle-watchdog's noteTurnSettled call — the accept
      // -UserMessage teardown (outside this method) reads the private field.
      // Stored ONLY when non-empty: an aborted/quiet turn must not clobber a
      // previous turn's marker-bearing text.
      if (lastCompletedText?.text) {
        this.lastTurnPublicText = lastCompletedText.text;
      }
    };

    try {
      if (this.settingsBarrierActive && !controller.signal.aborted) {
        await new Promise<void>((resolve) => {
          const abort = () => resolve();
          controller.signal.addEventListener("abort", abort, { once: true });
          void this.settingsBarrier.finally(() => { controller.signal.removeEventListener("abort", abort); resolve(); });
        });
      }
      // This turn already owns admission; only policy state can block it here.
      if (this.postureBlocked(false)) {
        if (this.peerTurnObserver) recordResult("cancelled");
        return;
      }
      if (controller.signal.aborted || this.shuttingDown) {
        recordResult("cancelled");
        if ((this.engine.id === "claude" || this.engine.id === "acp") && text !== undefined) {
          this.outbound.emit({ type: "turn_rejected", requestId, reason: "input_not_sent" });
        }
        if (!this.shuttingDown) {
          const event = { type: "loop_end" as const, reason: "cancelled" as const, turns: 0 };
          const at = Date.now();
          this.presentationJournal.record(turnId, event, undefined, undefined, at);
          this.outbound.emit({ type: "agent_event", turnId, event, at });
        }
        return;
      }
      // consume the one-shot engine-switch import prompt BEFORE
      // the engine call — the import is PREPENDED to the user's own turn
      // input (typed text + any plan/notice augmentation) for exactly this one
      // engine call; nothing else carries the user's message to the engine,
      // so replacing it would silently drop what the user just asked. Only on
      // the text branch (a continueTurn has no fresh user frame).
      let deliveryHooks: Pick<import("./engines/session-engine.js").RunTurnOptions,"onInputDispatched" | "onInputAccepted" | "onInputNotSent"> = {};
      if (this.runtimeHistory && text !== undefined) {
        const prepared = this.runtimeHistory.prepare(turnId,pendingTurnIdHolder?.originalText ?? text,text,origin !== "system",this.engine.importBudgetBytes?.());
        text = prepared.text;
        deliveryHooks = prepared.hooks;
      }
      if (this.engineSwitchImportPending !== null && text !== undefined && origin !== "system") {
        text = `${this.engineSwitchImportPending.prompt}\n\n# user (current message)\n${text}`;
        this.engineSwitchImportPending = null;
      }
      if ((this.engine.id === "claude" || this.engine.id === "acp") && text !== undefined) {
        // Keep the pending journal row durable; link the renderer draft so
        // the later recovery announcement merges with it instead of duplicating it.
        const notSent = deliveryHooks.onInputNotSent;
        deliveryHooks.onInputNotSent = () => {
          notSent?.();
          this.outbound.emit({ type: "turn_rejected", requestId, reason: "input_not_sent",
            ...(this.runtimeHistory ? { runtimeRecoveryTurnId: turnId } : {}),
          });
        };
        const accepted = deliveryHooks.onInputAccepted;
        let reported = false;
        deliveryHooks.onInputAccepted = (nativeTurnId) => {
          accepted?.(nativeTurnId);
          if (reported) return;
          reported = true;
          this.outbound.emit({ type: "user_message_accepted", requestId, turnId });
        };
      }
      const options = {
        signal: controller.signal,
        ...(attachments?.length ? { attachments } : {}),
        ...(carriesWorktreeExitNotice
          ? { systemContext: worktreeExitSystemContext(this.projectRoot) }
          : {}),
        // slice 2: harmless on the `continueTurn` (text===undefined)
        // branch below — that path never appends a synthetic user frame at
        // all (its own doc comment), so AgentLoop.continueTurn's forwarded
        // `origin` is simply never read.
        ...(origin !== undefined ? { origin } : {}),
        // causal stamp: the outer turn UUID rides into CoreEngine ->
        // AgentLoop so every HistoryItem this turn appends (user frame step 0,
        // assistant/tool items per inner step ordinal, cancelled stragglers
        // included) carries {turnId, step}. Foreign engines ignore it.
        turnId,
        ...deliveryHooks,
      };
      const stream = nativeStream ? this.engine.recordNativeTurn?.(nativeStream, turnId) : text === undefined ? this.engine.continueTurn?.(options) : this.engine.runTurn(text, options);
      if (stream === undefined) {
        throw new Error("active engine cannot continue a relocated turn");
      }
      let noticeConsumeAttempted = false;
      for await (const event of stream) {
        // Provisional content is neither history nor replayable presentation.
        if (event.type === "claude_turn_preview") {
          this.claudeTurnPreview = event.preview ? { turnId, event } : null;
          this.outbound.sendDirect({ type: "agent_event", turnId, event });
          continue;
        }
        this.observeNetworkEvent(event);
        if (this.engine.id === "core" && (event.type === "text_delta" || event.type === "reasoning_delta" || event.type === "tool_input_start" || event.type === "tool_input_delta" || event.type === "tool_input_end" || event.type === "tool_call" || event.type === "finish")) {
          this.lastProviderActivityAt = Date.now();
          if (event.type === "finish") this.publishActivity();
        }
        nativeTurnId ??= this.engine.steeringStatus?.().nativeTurnId ?? null;
        if (this.engine.id === "codex" && nativeTurnId !== null) this.lastNativeTurnId = nativeTurnId;
        if (this.peerTurnObserver) {
          if (event.type === "tool_execution_start") peerTextIsFinal = false;
          if (event.type === "text_end" || (event.type === "finish" && publicText.size > 0)) peerTextIsFinal = true;
        }
        if (event.type === "text_start") publicText.set(event.id, { text: "", truncated: false });
        if (event.type === "text_delta") {
          const current = publicText.get(event.id) ?? { text: "", truncated: false };
          const combined = current.text + event.text;
          current.text = combined.slice(0, 32000); current.truncated ||= combined.length > 32000;
          publicText.set(event.id, current);
        }
        if (event.type === "text_end") {
          const complete = publicText.get(event.id);
          if (complete?.text) lastCompletedText = { ...complete };
          publicText.delete(event.id);
        }
        if (event.type === "finish" && event.finishReason !== "error") {
          // Core providers can finish a text stream without a separate text_end.
          for (const complete of publicText.values()) if (complete.text) lastCompletedText = { ...complete };
          publicText.clear();
        }
        if (event.type === "error") {
          if (this.engine.id === "claude" && event.safe?.code === "engine_dead") {
            this.claudeRestartAvailable = true;
            this.pushClaudeRestartState();
          }
          const wire = sanitizeAgentEvent(event, this.engine.id);
          if (wire.type === "error") { turnErrorText = wire.error.message; turnError = wire.error; }
        }
        if (event.type === "loop_end") {
          recordResult(event.reason);
          if (event.reason === "error") await persistTurnError();
        }
        try { this.observeFileActivity?.(event); } catch { /* isolated observer */ }
        // the foreign-engine telemetry seam — see SessionOptions.
        // eventTap's own doc/invariant comment. Fires for every event this
        // loop observes (covers continueTurn too, since it drives the same
        // for-await), before any other per-event handling below, and never
        // allowed to affect the turn.
        try {
          this.eventTap?.(event);
        } catch (error) {
          console.error(`[host] eventTap failed: ${describeError(error)}`);
        }
        if (
          carriesWorktreeExitNotice &&
          !noticeConsumeAttempted &&
          isSuccessfulModelDeliveryEvent(event)
        ) {
          noticeConsumeAttempted = true;
          try {
            await this.consumeWorktreeExitNotice?.();
            this.worktreeExitNoticePending = false;
          } catch (error) {
            // Keep the in-memory + durable marker for a later real turn. A
            // persistence outage must not discard the notice or kill this turn.
            console.error(`[host] worktree exit notice consume failed: ${describeError(error)}`);
          }
        }
        if (event.type === "workspace_transition") {
          this.relocating = true;
          try {
            if (this.onWorkspaceTransition === undefined) throw new Error("workspace transition handoff is unavailable");
            // The terminal tool has finished. Commit a queued Core selection
            // before main can start the replacement and load the session row.
            if (this.engine.id === "core") this.applyPendingModelSelection();
            await this.onWorkspaceTransition(event.transition);
          } catch (error) {
            this.relocating = false;
            throw error;
          }
          continue;
        }
        // Native Codex collab children do not have AnyCode session rows or
        // separate usage reports. Keep their cost explicitly unknown instead
        // of presenting the parent as having no children.
        if (this.engine.id === "codex" && event.type === "subagent_start" && event.agentType === "codex subagent") {
          const childId = `codex-native:${event.toolCallId}`;
          this.recordUsageAuditRow({ turnId: childId, subagentId: childId, step: 1, model: event.model, finishReason: "unknown", transportRetries: 0 });
        }
        // Claude's native Agent/Task tool does not expose per-child cost.
        // The CLI's result cost can already include this child, so retain an
        // unknown marker without adding any amount to the parent or guessing.
        if (this.engine.id === "claude" && event.type === "tool_call" && (event.toolCall.name === "Agent" || event.toolCall.name === "Task")) {
          this.recordUsageAuditRow(claudeNativeChildRecord(event.toolCall.id));
        }
        this.captureSnapshotPath(event);
        this.previewArtifacts.observeStart(event);
        // GitHub #36: the durable record is written (and its id stamped on the
        // event) BEFORE journaling/emitting, so the live row and the replayed
        // one are the same row.
        const wireEvent = this.recordCompactionOutcome(sanitizeAgentEvent(event, this.engine.id));
        if (wireEvent.type === "claude_background_task") this.rememberClaudeBackgroundTask(wireEvent);
        if (wireEvent.type === "subagent_start" && wireEvent.claudeBackground) {
          const previous = this.detachedCardStates.get(wireEvent.toolCallId);
          if (previous?.finished && previous.startInRing) {
            for (const earlier of this.outbound.takeDetachedClaudeCardEvents(wireEvent.toolCallId)) {
              this.presentationJournal.record(turnId, earlier, this.currentStep, this.currentAttempt);
            }
          }
          this.detachedCardStates.set(wireEvent.toolCallId, {
            start: wireEvent, startInRing: previous?.startInRing && !previous.finished, finished: false,
          });
        } else if (wireEvent.type === "subagent_end") {
          if (this.engine.id === "claude" && this.detachedCardStates.get(wireEvent.toolCallId)?.startInRing) {
            // Replay the idle start and activity with this terminal, before
            // any subsequent journaled run can reuse the tool call ID.
            for (const earlier of this.outbound.takeDetachedClaudeCardEvents(wireEvent.toolCallId)) {
              this.presentationJournal.record(turnId, earlier, this.currentStep, this.currentAttempt);
            }
          }
          this.detachedCardStates.delete(wireEvent.toolCallId);
        }
        // track the inner request ordinal (core's turn_start.turn,
        // reset per outer turn) and stamp it onto the envelope for core
        // turns — the renderer's fold checkpoint keys events and durable
        // history items by `${turnId}:${step}`.
        if (event.type === "turn_start") {
          this.currentStep = event.turn;
          this.currentAttempt = 0;
          // phase-1 defect 3: the FIRST core turn_start of the turn
          // owning the pending slot hands ownership to DURABILITY — core
          // appends the user frame strictly BEFORE the first model request,
          // so generation starting proves the frame landed. Exact-owner
          // check (turnId): a stale foreign/older event can never clear a
          // newer turn's prompt. The renderer keeps its bubble as the live
          // rendering record (host field cleared; no wire push here).
          if (this.engine.id === "core" && this.pendingPrompt !== null && this.pendingPrompt.turnId === turnId) {
            this.pendingPrompt = null;
          }
        }
        // count this step's transport retries for the
        // usage audit row (reset per finish capture and per turn boundary).
        // Cross-review finding 1: a stall-retried step re-yields the ABANDONED
        // attempt's finish BEFORE the retry (the port replays both finishes
        // verbatim) — discard that attempt's staged audit row so only the
        // eventual winner's usage is ever flushed (mirrors the loop's own
        // `usage = {}` reset on this same event).
        if (this.engine.id === "core" && event.type === "stream_retry") {
          this.currentAttempt = event.attempt;
          for (const [key, stream] of this.liveStreams) {
            if (stream.turnId === turnId && stream.step === this.currentStep && stream.kind === "reasoning") this.liveStreams.delete(key);
          }
          this.finishRetries += 1;
          this.pendingUsageAuditRow = null;
        }
        if (this.engine.id === "core" && (event.type === "turn_end" || event.type === "loop_end" || event.type === "compaction_start")) {
          this.presentationJournal.observeHistory(this.engine.historyItems(), this.turnId ?? undefined);
        }
        const eventStep = this.engine.id === "core" ? this.currentStep : undefined;
        const eventAttempt = eventStep !== undefined ? this.currentAttempt : undefined;
        const eventAt = event.type === "loop_end" ? Date.now() : undefined;
        this.presentationJournal.record(turnId, wireEvent, eventStep, eventAttempt, eventAt);
        this.outbound.emit({
          type: "agent_event",
          turnId,
          ...(eventStep !== undefined ? { step: eventStep, attempt: eventAttempt } : {}),
          ...(eventAt !== undefined ? { at: eventAt } : {}),
          event: wireEvent,
        });
        if (this.child !== undefined) {
          this.observeChildEvent(event);
        }
        if (event.type === "error") {
          // DoD-c: the raw provider failure reaches the process log
          // (stdio:"inherit" -> app log), not only the transcript block.
          if (wireEvent.type === "error") {
            console.error(`[host] provider stream error: ${wireEvent.error.code ?? "unknown"}`);
            recordErrorDiagnostic(process.env.ANYCODE_DIAGNOSTICS_DIR, this.sessionId, wireEvent.error.code ?? "unknown", event.safe?.statusCode);
          }
          // W11: relay the core loop's OWN classification (event.safe.code)
          // verbatim — never reclassified here. Absent `safe` (a legacy/foreign
          // producer) defaults to "unknown" rather than dropping the signal.
          this.reportProviderHealth?.({ kind: "failure", code: event.safe?.code ?? "unknown" });
        }
        // forward the observation to main for the durable
        // `lastQuota` write (the PRIMARY window is the tightest constraint —
        // the one the connect card renders). The wire event above already
        // carries the live value to the renderer; this side channel exists
        // only for persistence, so it observes at emission time like the
        // health signal and never mutates the event itself.
        if (event.type === "provider_quota" && event.quota.primary !== undefined) {
          this.reportProviderQuota?.(event.quota.primary, event.quota.primarySource ?? "");
        }
        // control/accounting checkpoint: capture the wire state AT
        // EMISSION TIME (before any ring cap/cut could evict it). Core-only:
        // a finish's usage sums onto the cumulative session totals (mirrors
        // the renderer's accumulateSessionTokens — the checkpoint REPLACES a
        // fresh store's slot with exactly this, so the same finish can never
        // double-count across a reconnect), and a context_usage reading is a
        // latest-wins scalar. History items carry no usage fields, so after a
        // ring overflow this host-side capture is the only surviving record.
        if (this.engine.id === "core" && event.type === "finish") {
          this.checkpointSessionTokens = accumulateCheckpointTokens(this.checkpointSessionTokens, event.usage);
          // cross-review finding 5: currentStep is set by every
          // core turn_start (the loop yields it before the model call), but a
          // future engine variant emitting finish without one must not write
          // `step: undefined` into a NOT NULL PK — the guard costs nothing.
          // Finding 1: STAGE, don't write — see pendingUsageAuditRow's own
          // doc; the fail-soft try/catch now lives in
          // flushPendingUsageAuditRow (where the sink is actually called).
          if (this.currentStep !== undefined) {
            this.pendingUsageAuditRow = {
              // Captured HERE, at the finish event — never when the staged row
              // is finally flushed (see ProviderUsageAudit.record).
              finishedAt: Date.now(),
              turnId,
              step: this.currentStep,
              model: event.endpointSnapshot?.model ?? this.model,
              ...(event.endpointSnapshot ? { endpointSnapshot: event.endpointSnapshot } : {}),
              reasoningEffort: this.selectedEffort,
              costUsd: event.usage.costUsd,
              inputTokens: event.usage.inputTokens,
              cachedInputTokens: event.usage.cachedInputTokens,
              cacheWriteTokens: event.usage.cacheWriteTokens,
              outputTokens: event.usage.outputTokens,
              totalTokens: event.usage.totalTokens,
              finishReason: event.finishReason,
              ...(event.generationDurationMs !== undefined ? { generationDurationMs: event.generationDurationMs } : {}),
              ...(event.timeToFirstEventMs !== undefined ? { timeToFirstEventMs: event.timeToFirstEventMs } : {}),
              transportRetries: this.finishRetries,
            };
          }
          this.finishRetries = 0;
          // Newest-first; trimmed to the bounded window (an entry older
          // than the ring capacity can never replay again).
          if (this.currentStep !== undefined) {
            this.checkpointCountedSteps.unshift(`${turnId}:${this.currentStep}`);
            if (this.checkpointCountedSteps.length > CHECKPOINT_COUNTED_STEPS_MAX) {
              this.checkpointCountedSteps.length = CHECKPOINT_COUNTED_STEPS_MAX;
            }
          }
        }
        if (event.type === "compaction_end" && event.ok) this.updateContextUsage(null);
        if (event.type === "context_usage") {
          this.updateContextUsage({ estimatedTokens: event.estimatedTokens, budgetTokens: event.budgetTokens, source: event.source });
        }
        // cross-review finding 1: the step's turn_end proves the
        // attempt was NOT stall-discarded (a retry never yields turn_end for
        // the abandoned attempt) — flush the staged audit row through to the
        // write-behind sink now. See pendingUsageAuditRow's own doc.
        if (this.engine.id === "core" && event.type === "turn_end") {
          this.flushPendingUsageAuditRow();
        }
        // acceptance defect 1: fold the partial-stream checkpoint AT
        // EMISSION TIME (before any ring cap could evict the stream's
        // text_start). One Map entry per OPEN stream, keyed by the same
        // `${turnId}:${step}:${streamId}` scope the renderer's
        // openStreamBlocks uses; the value accumulates the FULL body so a
        // reconnecting renderer can re-open the block and REPLACE with the
        // complete partial (never re-append the already-streamed prefix).
        // text_end/reasoning_end delete the entry below — only genuinely
        // unfinished streams ride the checkpoint.
        if (this.engine.id === "core" && this.currentStep !== undefined) {
          if (event.type === "text_start") {
            this.liveStreams.set(`${turnId}:${this.currentStep}:${event.id}`, { turnId, step: this.currentStep, attempt: this.currentAttempt, streamId: event.id, kind: "text", text: "" });
          } else if (event.type === "text_delta") {
            const entry = this.liveStreams.get(`${turnId}:${this.currentStep}:${event.id}`);
            if (entry !== undefined) {
              entry.text += event.text;
            }
          } else if (event.type === "text_end") {
            // acceptance defect 3: do NOT delete on text_end — core
            // appends the assistant item only AFTER the model stream's finish
            // settles, so a reconnect inside that gap would otherwise see no
            // checkpoint stream AND no durable item (and no ring text_start
            // after >CAP): the fully-streamed text vanished. The entry rides
            // until its step becomes DURABLE (pushSessionCheckpoint filters
            // against engine history) or the turn's teardown clears it.
            const endedText = this.liveStreams.get(`${turnId}:${this.currentStep}:${event.id}`);
            if (endedText !== undefined) {
              endedText.settled = true;
            }
          } else if (event.type === "reasoning_start") {
            this.liveStreams.set(`${turnId}:${this.currentStep}:${event.id}`, { turnId, step: this.currentStep, attempt: this.currentAttempt, streamId: event.id, kind: "reasoning", text: "" });
          } else if (event.type === "reasoning_delta") {
            const entry = this.liveStreams.get(`${turnId}:${this.currentStep}:${event.id}`);
            if (entry !== undefined) {
              entry.text += event.text;
            }
          } else if (event.type === "reasoning_end") {
            // acceptance defect 3: same retention as text_end above
            // — completed reasoning is never a durable item of its own; only
            // the assistant append (after finish) makes the step durable.
            const endedReasoning = this.liveStreams.get(`${turnId}:${this.currentStep}:${event.id}`);
            if (endedReasoning !== undefined) {
              endedReasoning.settled = true;
            }
          }
        }
        if (event.type === "finish") {
          // W11: a model step that reached a finish reason completed a
          // real request against the pinned connection's credential/endpoint.
          this.reportProviderHealth?.({ kind: "success" });
        }
        // supervisor correction defect 1: fold the running-tool set AT
        // EMISSION TIME (before any ring cap could evict the start event) —
        // added on tool_execution_start, removed on its paired tool_result, so
        // the set always reads "executing right now" at any later checkpoint
        // push. Mirrors the liveStreams/checkpoint fields' capture discipline.
        if (this.engine.id === "core" && event.type === "tool_execution_start") {
          this.runningTools.set(event.toolCallId, true);
        }
        if (this.engine.id === "core" && event.type === "tool_result") {
          this.runningTools.delete(event.outcome.toolCallId);
        }
        if (event.type === "tool_result") {
          await this.emitAfterSnapshot(event.outcome);
          this.previewArtifacts.observeResult(event.outcome);
        }
      }
    } catch (error) {
      // runTurn is designed never to throw (it maps failures to loop_end), so
      // this is a defensive net; the host must not crash on a rogue turn.
      const wire = sanitizeAgentEvent({ type: "error", error }, this.engine.id);
      if (wire.type === "error") { turnError = wire.error; turnErrorText = wire.error.message; }
      recordResult("error");
      await persistTurnError();
      this.outbound.emit({ type: "fatal", message: `turn failed: ${describeError(error)}` });
    } finally {
      if (this.engine.id === "claude") {
        this.claudeTurnPreview = null;
        this.outbound.sendDirect({ type: "agent_event", turnId, event: { type: "claude_turn_preview", preview: null } });
      }
      if (this.peerTurnObserver && !peerTerminalPublished) {
        lastCompletedText = null; peerTextIsFinal = false;
        recordResult("unknown");
      }
      if (this.runtimeHistory) {
        try { await this.runtimeHistory.hydrate(this.engine); }
        catch { /* An unavailable native mirror is unresolved delivery, not session death. */ }
        this.pushRuntimeInputRecovery();
      }
    }
  }

  private pushClaudeRestartState(): void {
    this.outbound.sendDirect({ type: "claude_restart_state", available: this.engine.id === "claude" && this.claudeRestartAvailable });
  }

  private pushRuntimeInputRecovery(): void {
    for (const input of this.runtimeHistory?.recoveries() ?? []) this.outbound.sendDirect({
      type:"runtime_input_recovery",turnId:input.turnId,text:input.text,status:input.state === "pending" ? "pending" : "uncertain",
    });
  }

  private async startContinuation(): Promise<void> {
    if (this.busy || this.postureBlocked()) return;
    this.busy = true;
    try {
      await this.onContinuationReady?.();
      if (this.postureBlocked()) { this.continuationPending = true; return; }
      if (this.continuationMode === "model") {
        // a continuation has NO prompt — clear any stale pending
        // state BEFORE the first turn_start of the resumed segment.
        // "cancelled": nothing is in flight; retire any bubble outright.
        this.pendingPrompt = null;
        this.pushPendingPrompt("cancelled");
        await this.runTurn(randomUUID(), undefined);
      }
      if (!this.relocating) {
        await this.onContinuationComplete?.();
      }
    } finally {
      // idle-boundary apply, same contract as the turn teardown
      // (a resumed segment is a turn like any other).
      this.broker.endTurn();
      this.applyPendingModelSelection();
      this.clearActivityTelemetry();
      this.busy = false;
      this.abort = null;
      this.turnId = null;
      this.currentStep = undefined;
      this.finishRetries = 0;
      // cross-review finding 1: same boundary flush as
      // acceptUserMessage's turn teardown — see flushPendingUsageAuditRow.
      this.flushPendingUsageAuditRow();
      this.lastTurnRequest = undefined;
      this.snapshotPaths.clear();
      this.liveStreams.clear();
      // supervisor correction defect 1: same teardown bound as
      // acceptUserMessage's — the running set never outlives its turn.
      this.runningTools.clear();
      this.flushPreviewArtifacts();
      this.currentTurn = null;
      this.drainAgentInbox();
    }
  }

  /**
   * Ships the hydrated history and the durable compaction rows (GitHub #36).
   *
   * Sent when there is a history snapshot OR at least one compaction record —
   * NOT only for a non-empty history. A manual compaction on an EMPTY
   * conversation is recorded (it did happen: `compaction_end { ok:false }`,
   * "no prefix before the keep-recent window") and its row must survive a
   * reopen even though nothing else about that session is durable. The two
   * payload halves are independent: `items: []` is a perfectly good history.
   */
  private sendSessionHistory(): void {
    const items = this.sessionHistory?.items ?? [];
    const records = this.compactionRecordsField().compactions;
    if (items.length === 0 && records === undefined) {
      return;
    }
    this.outbound.sendDirect({
      type: "session_history",
      sessionId: this.sessionId,
      items,
      truncated: this.sessionHistory?.truncated ?? false,
      ...(records !== undefined ? { compactions: records } : {}),
    });
  }

  /**
   * GitHub #36: the durable compaction rows riding a history handshake. Omitted
   * entirely when there is nothing to say, so a session that never compacted
   * sends exactly the message it always did.
   */
  private compactionRecordsField(): { compactions?: CompactionRecord[] } {
    const records = this.compactionRecords?.list() ?? [];
    return records.length > 0 ? { compactions: [...records] } : {};
  }

  /**
   * GitHub #36: persists one compaction outcome and stamps its durable record id
   * onto the wire event. Returns the event unchanged whenever there is nothing
   * to record (no seam, or not a `compaction_end`), so a session without the
   * wiring is byte-identical to before.
   *
   * MUST run before the event is journaled or emitted: the replayed copy has to
   * carry the same `recordId` as the row hydration restores, or a reconnect
   * cannot tell the two apart and would show one compaction twice.
   */
  private recordCompactionOutcome(event: WireAgentEvent): WireAgentEvent {
    if (event.type === "compaction_start") {
      this.compactionTrigger = event.trigger;
      return event;
    }
    if (event.type !== "compaction_end" || this.compactionRecords === undefined) {
      return event;
    }
    const trigger = this.compactionTrigger;
    this.compactionTrigger = null;
    const record: CompactionRecord = {
      id: globalThis.crypto.randomUUID(),
      createdAt: Date.now(),
      ok: event.ok,
      ...(trigger !== null ? { trigger } : {}),
      preTokens: event.preTokens,
      ...(event.postTokens !== undefined ? { postTokens: event.postTokens } : {}),
      durationMs: event.durationMs,
      ...(event.error !== undefined ? { error: event.error } : {}),
      // UI audit v0.0.49 §C3: persisted with the reason so a reopened row keeps
      // reading as a plain no-op statement rather than as a refusal.
      ...(event.skipped === true ? { skipped: true as const } : {}),
      // A failed/native compaction has no summary to record — never invent one.
      ...(event.ok && event.summary !== undefined ? { summary: event.summary } : {}),
      ...(event.summaryItemId !== undefined ? { summaryItemId: event.summaryItemId } : {}),
      ...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
      ...(event.model !== undefined ? { model: event.model } : {}),
    };
    this.compactionRecords.record(record);
    return { ...event, recordId: record.id };
  }

  private captureSnapshotPath(event: AgentEvent): void {
    if (this.engine.capabilities.supportsFileSnapshots && event.type === "tool_execution_start" && isSnapshotTool(event.toolName)) {
      const path = extractSnapshotPath(event.input);
      if (path !== null) {
        this.snapshotPaths.set(event.toolCallId, path);
      }
    }
  }

  /**
   * Turn-end auto-open (cut §1(a)/§2.3, 96-E): drains the collector and posts
   * `PREVIEW_ARTIFACTS` iff a qualifying Write/Edit landed this turn. Runs in
   * EVERY teardown path (normal completion, provider error, AND
   * cancellation/abort alike — both call sites sit beside `snapshotPaths.clear()`,
   * which shares that exact "always runs" discipline) so a cancelled turn never
   * leaks a dangling collected path into the next one.
   */
  private flushPreviewArtifacts(): void {
    const paths = this.previewArtifacts.drain();
    if (paths.length > 0) {
      this.sendPreviewArtifacts?.(paths);
    }
  }

  private async emitAfterSnapshot(outcome: ToolCallOutcome): Promise<void> {
    const path = this.snapshotPaths.get(outcome.toolCallId);
    this.snapshotPaths.delete(outcome.toolCallId);
    if (!this.engine.capabilities.supportsFileSnapshots || !isSnapshotTool(outcome.toolName) || outcome.status !== "success" || path === undefined) {
      return;
    }
    try {
      const snapshot = await readSnapshot(this.fs, path);
      this.outbound.emit({
        type: "file_snapshot",
        toolCallId: outcome.toolCallId,
        path,
        phase: "after",
        content: snapshot.content,
        truncated: snapshot.truncated,
      });
    } catch {
      // The after-snapshot is best-effort diff data; never let it break a turn.
    }
  }

  /**
   * Adds a session rule when a `permission_response` carried `remember` on an
   * "allow" (design §5, slice 2.2.3). MUST run BEFORE `broker.handleResponse`:
   * `pendingToolName` reads the still-parked ask, which `handleResponse`
   * settles and removes. A "deny" (or no `remember`) is a no-op — the invariant
   * that a stored rule only ever escalates a future "ask" ruling to "allow"
   * (RuleAwarePermissionEngine, packages/core/src/permissions/rules.ts) is
   * preserved unconditionally here: this method never touches deny outcomes,
   * so plan-mode / hook denials stay denied regardless of any rule added.
   */
  private maybeRemember(
    requestId: string,
    behavior: "allow" | "deny",
    remember: { pattern?: string } | undefined,
  ): void {
    if (behavior !== "allow" || !remember || this.broker.isOneShot(requestId)) {
      return;
    }
    const toolName = this.broker.pendingToolName(requestId);
    if (toolName === undefined) {
      // Unknown/already-settled requestId: handleResponse below will also
      // ignore it (fail-quiet, first-response-wins) — nothing to remember.
      return;
    }
    this.rules.add(remember.pattern !== undefined ? { toolName, pattern: remember.pattern } : { toolName });
  }

  private onCancel(): void {
    if (this.child === undefined) this.rejectQueuedComposerMessages("cancelled");
    for (const envelope of this.agentInbox.splice(0)) this.publishAgentDelivery({ envelope, state: "rejected", detail: "Cancelled by Stop before queued delivery" });
    // Stop is a terminal boundary for an in-flight Core injection too: the
    // abort lands BEFORE the loop's seam, so a queued frame can no longer
    // reach the model. The delivery is rejected HERE (the engine's own
    // rejection arrives later and is dropped as a stale settlement), and the
    // child is never silently re-run as a next turn.
    this.rejectPendingCoreInjections("Cancelled by Stop before injection");
    if (this.abort) {
      this.abort.abort();
    }
    // cancel is a terminal boundary for the pending prompt — the
    // turn's teardown will also clear it, but clearing HERE covers the
    // pre-append window (UserPromptSubmit hook await) where no teardown has
    // started yet... teardown runs regardless; this early clear keeps a
    // reconnect mid-cancel from resurrecting the bubble. "cancelled": the
    // frame may never have become durable — the bubble must be retired, not
    // kept as a rendering record.
    this.pendingPrompt = null;
    this.pushPendingPrompt("cancelled");
    // Release parked asks so the dispatcher unblocks; the loop then ends the turn
    // as cancelled (design §4.4 — the broker gets no AbortSignal by contract).
    this.broker.denyAll("turn cancelled", "turn_cancelled");
  }

  /**
   * Phase 1 of the two-phase, host-authoritative settings ack (cut
   * §2(k).3). There IS no server-side ack channel — the app-server never sends a
   * settings-updated notification (L6) — so the host answers on its own:
   *
   *  - REJECT (an id absent from the engine's catalog/preset table) -> a
   *    `mode_change_rejected` notice. Nothing was sent to the server, so nothing
   *    has to be undone and no turn was burned (L7): the failure is recoverable
   *    and the session keeps running on its previous settings. This reuses the
   *    existing settings-refusal channel the renderer already surfaces as a
   *    toast, rather than minting a second rejection message.
   *  - ACCEPT -> `state:"pending"`, because the change is genuinely not in force
   *    yet: the engine applies it via the per-turn override, so it takes effect
   *    at the NEXT turn/start (`appliesFrom:"next_turn"`). The matching
   *    `state:"applied"` is emitted from the engine's onSettingsApplied hook when
   *    that turn/start is actually accepted.
   *
   * The choice is persisted at accept-time (not at apply-time) so that quitting
   * between the choice and the next turn still resumes under the chosen posture —
   * the re-assertion on every turn/start then makes it effective (cut §2(k).1).
   */
  /**
   * Re-asserts an un-applied model/preset delta on every ui_ready, AFTER
   * replay() (cut §2(k).3). `sendDirect`, exactly like the git_status snapshot
   * push above: it is regenerated per connect and must never enter the replay
   * ring. Without it a renderer reload shows a pending change as ACTIVE — the
   * announcing message is a one-shot that the ring can evict, and `host_ready`
   * carries only the applied snapshot. ZERO wire delta: this is the same
   * `engine_settings_changed{state:"pending"}` the change itself emits.
   */
  private mergedEngineSettings(): { model: string; activePresetId: string; effort?: string; fast?: boolean } | null {
    const seam = this.engineSettings;
    if (seam === undefined) return null;
    const nativePending = seam.pendingSnapshot?.() ?? null;
    const preset = this.pendingEnginePreset;
    const pending = preset?.seam === seam && preset.engine === this.engine
      ? { ...(nativePending ?? seam.snapshot()), activePresetId: preset.id } : nativePending;
    const deferred = this.pendingEngineEffort ?? this.inFlightEngineEffort;
    const fast = this.pendingEngineFast;
    let merged = pending;
    if (deferred?.seam === seam && deferred.engine === this.engine) {
      const base = merged ?? seam.snapshot();
      if (base.model === deferred.model) merged = { ...base, effort: deferred.effort };
    }
    if (fast?.seam === seam && fast.engine === this.engine) {
      const base = merged ?? seam.snapshot();
      if (base.model === fast.model) merged = { ...base, fast: fast.fast };
    }
    return merged;
  }

  private publishPendingEngineSettings(direct = false): void {
    const pending = this.mergedEngineSettings() ?? this.engineSettings?.snapshot();
    if (pending === undefined || this.shuttingDown) return;
    const message = { type: "engine_settings_changed" as const, ...pending, ...((this.pendingEngineEffort ?? this.inFlightEngineEffort) !== undefined ? { deferredEffort: true } : {}), state: "pending" as const, appliesFrom: "next_turn" as const };
    if (direct) this.outbound.sendDirect(message);
    else this.outbound.emit(message);
  }

  private pushPendingEngineSettings(): void {
    if (this.pendingEffort !== undefined) this.outbound.sendDirect({ type: "reasoning_effort_pending", effort: this.pendingEffort });
    if (this.mergedEngineSettings() !== null) this.publishPendingEngineSettings(true);
  }

  private queueIdleEngineSetting(operation: (seam: EngineSettingsSeam) => void | Promise<void>): void {
    const seam = this.engineSettings;
    const engine = this.engine;
    const generation = this.settingsGeneration;
    if (seam === undefined) return;
    if (!this.settingsBarrierActive) { operation(seam); return; }
    const barrier = this.settingsBarrier.then(async () => {
      if (!this.shuttingDown && generation === this.settingsGeneration && this.engine === engine && this.engineSettings === seam) {
        await operation(seam);
        await seam.waitForSettingsChanges?.();
      }
    }).finally(() => {
      if (generation === this.settingsGeneration && this.settingsBarrier === barrier) this.settingsBarrierActive = false;
    });
    this.settingsBarrier = barrier;
  }

  private applyPendingEngineEffort(): void {
    const pending = this.pendingEngineEffort;
    this.pendingEngineEffort = undefined;
    if (pending === undefined || this.shuttingDown || pending.seam !== this.engineSettings || pending.engine !== this.engine) return;
    const selected = pending.seam.pendingSnapshot?.() ?? pending.seam.snapshot();
    if (selected.model !== pending.model || !pending.seam.models().find((model) => model.id === pending.model)?.efforts?.includes(pending.effort)) {
      this.outbound.emit({ type: "mode_change_rejected", reason: "The selected model no longer supports this effort" });
      this.publishPendingEngineSettings();
      return;
    }
    const generation = this.settingsGeneration;
    if (pending.seam.selectEffortAndWait === undefined) {
      const result = pending.seam.selectEffort?.(pending.effort);
      if (result !== undefined) this.onEngineSettingsChange(result, { effort: pending.effort });
      return;
    }
    this.inFlightEngineEffort = pending;
    this.settingsBarrierActive = true;
    const barrier = this.settingsBarrier.then(async () => {
      if (this.shuttingDown || generation !== this.settingsGeneration || this.engineSettings !== pending.seam || this.engine !== pending.engine) return;
      await pending.seam.waitForModelChanges?.();
      if (this.shuttingDown || generation !== this.settingsGeneration || this.engineSettings !== pending.seam || this.engine !== pending.engine) return;
      if (pending.seam.snapshot().model !== pending.model || !pending.seam.models().find((model) => model.id === pending.model)?.efforts?.includes(pending.effort)) {
        if (this.inFlightEngineEffort === pending) this.inFlightEngineEffort = undefined;
        this.outbound.emit({ type: "mode_change_rejected", reason: "The selected model no longer supports this effort" });
        this.publishPendingEngineSettings();
        return;
      }
      const operation = pending.seam.selectEffortAndWait;
      if (operation === undefined) return;
      const result = await operation.call(pending.seam, pending.effort);
      if (this.shuttingDown || generation !== this.settingsGeneration || this.engineSettings !== pending.seam || this.engine !== pending.engine) return;
      if (this.inFlightEngineEffort === pending) this.inFlightEngineEffort = undefined;
      if (!result.ok) this.outbound.emit({ type: "mode_change_rejected", reason: result.reason });
      this.publishPendingEngineSettings();
    }).catch((error: unknown) => {
      if (!this.shuttingDown && generation === this.settingsGeneration) {
        if (this.inFlightEngineEffort === pending) this.inFlightEngineEffort = undefined;
        this.outbound.emit({ type: "mode_change_rejected", reason: String(error) });
        this.publishPendingEngineSettings();
      }
    }).finally(() => {
      if (generation === this.settingsGeneration && this.settingsBarrier === barrier) this.settingsBarrierActive = false;
    });
    this.settingsBarrier = barrier;
  }

  private onEngineSettingsChange(result: EngineSettingsChange, intent: { model?: string; presetId?: string; effort?: string; fast?: boolean }): void {
    if (!result.ok) {
      this.outbound.emit({ type: "mode_change_rejected", reason: result.reason });
      return;
    }
    // An immediate-apply engine records the choice from its ack instead
    // (SLICE-CC §1.5) — writing it here would outlive a REJECTED change and
    // resume the session under a posture the engine never adopted.
    if (this.engineSettings?.persistsOnApply !== true) {
      this.persistRuntimeSettings();
      if (intent.model !== undefined) {
        // `this.model` is the ACTIVE model echoed in host_ready — advancing it
        // here would present a merely-CHOSEN model as active on the next
        // handshake. It advances in the `onSettingsApplied` hook instead, when a
        // turn/start has actually carried it. Persistence is unchanged: the
        // choice is still recorded at ACCEPT time (cut §2(k).4), so quitting
        // before the next turn still resumes under the chosen posture.
        this.persistence?.touch({ model: result.model });
      }
      if (intent.fast !== undefined) this.persistence?.touch({ codexFast: intent.fast });
      else if (result.resetFast) this.persistence?.touch({ codexFast: null });
      if (intent.presetId !== undefined) {
        this.persistence?.touch({ enginePreset: result.activePresetId });
      }
    }
    this.outbound.emit({
      type: "engine_settings_changed",
      ...(this.imageInputEnabled ? {imageInput:this.imageInputEnabled()} : {}),...(this.imageFallbackAvailable ? {imageFallback:this.imageFallbackAvailable()} : {}),
      model: result.model,
      activePresetId: result.activePresetId,
      ...(result.effort !== undefined ? { effort: result.effort } : {}),
      ...(result.fast !== undefined ? { fast: result.fast } : {}),
      state: "pending",
      appliesFrom: "next_turn",
    });
  }

  /**
   * User-initiated permission-mode change: accepted while busy — the
   * mode is policy for the NEXT permission decision, which CoreEngine delivers
   * into the running loop (AgentLoop.setMode). An open permission ask is
   * untouched (snapshot semantics): it completes under the mode captured in
   * its PermissionRequest. Engines that manage their own permission posture
   * still reject regardless of busy state.
   */
  private onSetMode(mode: PermissionMode, fromOrchestrateTransition = false): void {
    if (!this.engine.capabilities.supportsCorePermissions || this.engine.setMode === undefined) {
      this.outbound.emit({
        type: "mode_change_rejected",
        reason: "permission modes are managed by this engine",
      });
      return;
    }
    // R5 (cross-review): orchestrate IS the plan-mode posture —
    // a user set_mode that moves the tab OUT of plan while orchestrate is on
    // would leave a writable orchestrator behind, so it is an implicit
    // orchestrate-off. orchestrate's OWN internal switches pass
    // fromOrchestrateTransition and are exempt (they manage the flag themselves).
    if (!fromOrchestrateTransition && mode !== "plan") {
      this.clearOrchestrateForLeavingPlan();
    }
    this.engine.setMode(mode);
    this.persistRuntimeSettings();
    // Persist the mode so a resume restores it (design §4.2); fire-and-forget.
    this.persistence?.touch({ mode });
    this.outbound.emit({ type: "mode_changed", mode });
  }

  /**
   * A1 (review): the permission mode CHILD sessions run under.
   * While orchestrate is on: the PRE-orchestrate mode, with `plan` coerced to
   * `build` (an orchestrate parent sits in plan, but its executor children
   * MUST be able to write) and `yolo` preserved only if the user was already
   * yolo. Otherwise: the LIVE mode — the pre-4704 inherit-parent contract
   * (cut §0.8 "a snapshot of the parent's mode at the moment Agent was
   * invoked"). The host's child-session port derives the same answer from its
   * own cells (F1: this method once took an override thunk that the host's
   * late-binding cell bounced back into — infinite recursion; the override is
   * gone and this method is the Session's own derivation, mirrored host-side).
   */
  childSpawnMode(): PermissionMode {
    if (!this.orchestrate) {
      return this.engine.mode();
    }
    const pre = this.preOrchestrateMode;
    return pre === null ? "plan" : pre === "plan" ? "build" : pre;
  }

  /**
   * R1 (cross-review): the pre-orchestrate mode the host's
   * late-binding spawn-mode cell consults when onOrchestrateChanged fires
   * after the mode already flipped to plan. The Session captured the true
   * pre-orchestrate mode BEFORE the flip (onSetOrchestrate), so this — not
   * config.mode — is the honest answer. Undefined only while orchestrate is
   * off (nothing consults it then).
   */
  childSpawnPreOrchestrateMode(): PermissionMode | undefined {
    if (!this.orchestrate) return undefined;
    return this.preOrchestrateMode ?? undefined;
  }

  private orchestrationRevision = 0;

  private pushOrchestrationState(): void {
    if (!this.uiReady || this.boundGeneration === null) return;
    const posture = this.orchestrationPosture !== "stable" ? this.orchestrationPosture : this.orchestrationController?.state.status ?? (this.orchestrate ? "on" : "off");
    this.outbound.sendDirect({ type: "orchestration_state", connectionId: this.boundGeneration, revision: ++this.orchestrationRevision, enabled: this.orchestrate, available: this.orchestrationAvailable() && !this.postureBlocked(), posture });
  }

  private orchestrationAvailable(): boolean {
    if (this.child !== undefined || this.shuttingDown || this.relocating) return false;
    return this.runtimePolicyAvailable(this.engine);
  }

  /** One controller owns all UI paths; the engine overlay is never bypassed. */
  private runtimeCompositionReady(engine: SessionEngine): boolean {
    const composition = engine.orchestrationComposition;
    return composition ? composition.ownerSessionId === this.sessionId && composition.ready() : engine.orchestrationCompositionReady === true;
  }

  private runtimePolicyAvailable(engine: SessionEngine): boolean {
    if (engine.orchestrationComposition && !this.runtimeCompositionReady(engine)) return false;
    return engine.id === "core" ? engine.capabilities.supportsCorePermissions && engine.setMode !== undefined
      : engine.orchestrationPolicy?.availability().supported === true;
  }

  private runningChildren(): boolean {
    return (this.backgroundChildren?.list().length ?? 0) > 0 || this.engine.orchestrationComposition?.hasRunningChildren() === true;
  }

  private restoreRuntimeOrchestration(): Promise<void> {
    if (this.orchestrationRestore) return this.orchestrationRestore;
    const state = this.runtimeHistory!.state();
    const active = state.segments.find(segment => segment.id === state.activeSegmentId);
    if (!savedNativeRecovery(active)) return this.orchestrationRestore = Promise.resolve();
    const parsed = runtimeSettingsSchema.safeParse(active?.applied);
    const saved = parsed.success ? parsed.data.orchestration : undefined;
    const baseMode = this.engine.id === "core" ? saved?.baseMode ?? "plan" : this.nativeChildBaseMode();
    const engine = this.engine;
    const composition = engine.orchestrationComposition;
    let nativeAuthority: { mode: PermissionMode } | undefined;
    let saving = false;
    // A saved overlay already starts the posture at transitioning (constructor); publish only a real change.
    if (this.orchestrationPosture === "stable") { this.orchestrationPosture = "transitioning"; this.republishNativeAuthority(); }
    this.orchestrationPosture = "transitioning";
    const proveOff = async () => {
      if (engine.id === "core") {
        if (!engine.setCoreOrchestrate?.(false) || !engine.setMode) throw new Error("Core OFF rollback unavailable");
        engine.setMode(baseMode);
        if (engine.mode() !== baseMode) throw new Error("Core OFF rollback unconfirmed");
      } else {
        if (nativeAuthority) {
          const snapshot = await engine.orchestrationPolicy!.apply(false,nativeAuthority);
          if (snapshot.enabled || snapshot.baseAuthority !== nativeAuthority) throw new Error("Native OFF rollback unconfirmed");
        }
        if (!engine.verifyOrchestrationOff) throw new Error("Native OFF proof unavailable");
        await engine.verifyOrchestrationOff();
      }
      if (!this.ownsRuntime(engine)) throw new Error("Runtime changed during OFF proof");
    };
    this.orchestrationRestore = (async () => {
      if (engine.id !== "core") await proveOff();
      if (!saved || engine.id !== "core" && (!saved.nativeBase || saved.nativeBase.engine !== engine.id)) throw new Error("Saved native base is unavailable");
      if (!composition || composition.ownerSessionId !== this.sessionId || !composition.ready() || !this.runtimePolicyAvailable(engine)) throw new Error("Saved orchestration requires a verified runtime policy and routing");
      await this.engineSettings?.waitForSettingsChanges?.();
      if (!this.ownsRuntime(engine) || engine.orchestrationComposition !== composition || !composition.ready()) throw new Error("Runtime changed during orchestration restore");
      if (engine.id === "core") {
        engine.setMode!("plan");
        if (engine.mode() !== "plan" || !engine.setCoreOrchestrate?.(true)) throw new Error("Core orchestration restore was not confirmed");
      } else {
        const authority = nativeAuthority = { mode: baseMode };
        const result = await engine.orchestrationPolicy!.apply(true,authority);
        if (!this.ownsRuntime(engine) || !result.enabled || result.baseAuthority !== authority) throw new Error("Orchestration restore was not confirmed");
      }
      if (!this.ownsRuntime(engine) || engine.orchestrationComposition !== composition || !composition.ready()) throw new Error("Runtime changed during orchestration restore");
      composition.capture(baseMode);
      this.preOrchestrateMode = baseMode;
      this.orchestrate = true;
      saving = true;
      this.persistRuntimeSettings(true);
      saving = false;
      this.orchestrationPosture = "stable";
      this.onOrchestrateChanged?.(true);
      this.publishPermissionAuthority();
    })().catch(async error => {
      if (!this.ownsRuntime(engine)) return;
      console.warn("[host] saved orchestration could not be restored",error);
      this.orchestrationPosture = "quarantined";
      this.republishNativeAuthority();
      let message = "Orchestration recovery requires a verified OFF runtime and a successful settings save. Close and reopen this conversation to retry.";
      let clearing = false;
      try {
        await proveOff();
        this.orchestrate = false;
        this.preOrchestrateMode = null;
        composition?.clear();
        if (saving) throw new Error("Orchestration settings save failed; recovery required");
        clearing = true;
        this.persistRuntimeSettings(true);
        this.orchestrationPosture = "stable";
        this.onOrchestrateChanged?.(false);
        this.publishPermissionAuthority();
        const reason = !saved || engine.id !== "core" && !saved.nativeBase ? "The saved native base is unavailable." : "The runtime policy or routing could not restore the saved overlay.";
        message = `Orchestration was turned off after verification. ${reason} You can continue this conversation.`;
      } catch (recoveryError) {
        if (saving || clearing) message = "Orchestration settings could not be saved. Conversation admission is closed; close and reopen to retry recovery.";
        console.error("[host] orchestration recovery failed",recoveryError);
      }
      this.outbound.emit({ type:"agent_event",turnId:ENGINE_SWITCH_TURN_ID,event:{type:"engine_notice",level:"warning",message} });
    });
    return this.orchestrationRestore;
  }

  private admission(): OrchestrationAdmission {
    if (this.orchestrationAdmission) return this.orchestrationAdmission;
    const engine = this.engine;
    const policy: OrchestrationPolicy = {
      availability: () => this.engine === engine && this.orchestrationAvailable()
        ? { supported: true } : { supported: false, reason: "unavailable" },
      apply: async (enabled, baseAuthority) => {
        if (this.settingsBarrierActive) await this.settingsBarrier;
        await this.engineSettings?.waitForSettingsChanges?.();
        if (this.shuttingDown || this.engine !== engine || this.relocating || this.orchestrationController?.state.status !== "transitioning") throw new Error("Session changed during orchestration transition");
        if (engine.id === "core") {
          this.onSetOrchestrate(enabled);
          if (this.orchestrate !== enabled) throw new Error("Core orchestration transition failed");
          return { enabled, baseAuthority };
        }
        // Capture the preset after queued settings have settled, before the
        // overlay can change the effective posture. The holder's identity is
        // retained by the controller across both transitions.
        const nativeAuthority = baseAuthority as { mode: PermissionMode };
        if (enabled) nativeAuthority.mode = this.nativeChildBaseMode();
        const snapshot = await engine.orchestrationPolicy!.apply(enabled, baseAuthority);
        if (this.shuttingDown || this.engine !== engine || this.orchestrationController?.state.status !== "transitioning") throw new Error("Session changed during orchestration transition");
        if (snapshot.enabled !== enabled || !Object.is(snapshot.baseAuthority, baseAuthority)) throw new Error("Unconfirmed orchestration transition");
        if (!enabled && this.runtimeHistory) {
          if (!engine.verifyOrchestrationOff) throw new Error("Native OFF proof unavailable");
          await engine.verifyOrchestrationOff();
          if (this.shuttingDown || this.engine !== engine || this.orchestrationController?.state.status !== "transitioning") throw new Error("Session changed during OFF proof");
        }
        if (enabled) engine.orchestrationComposition?.capture(nativeAuthority.mode); else engine.orchestrationComposition?.clear();
        this.preOrchestrateMode = enabled ? nativeAuthority.mode : null;
        this.orchestrate = enabled;
        this.onOrchestrateChanged?.(enabled);
        this.persistRuntimeSettings(true);
        this.outbound.emit({ type: "orchestrate_changed", enabled });
        return snapshot;
      },
    };
    const controller = new OrchestrationController(policy);
    this.orchestrationController = controller;
    // Every real entry into quarantine revokes peer authority at once.
    controller.onQuarantine = () => { if (this.orchestrationController === controller && this.engine === engine) this.republishNativeAuthority(); };
    if (this.orchestrate) this.orchestrationController.state = { status: "on", baseAuthority: engine.id !== "core" ? { mode: this.preOrchestrateMode ?? "plan" } : this.preOrchestrateMode ?? "plan" };
    this.orchestrationAdmission = new OrchestrationAdmission({
      controller: this.orchestrationController,
      connectionId: () => this.boundGeneration,
      busy: () => this.busy || this.currentTurn !== null || this.broker.pendingCount > 0 || this.shuttingDown || this.relocating || this.child !== undefined || this.continuationPending || this.orchestrationPosture !== "stable",
      baseAuthority: () => this.engine.id !== "core" ? { mode: this.nativeChildBaseMode() } : this.engine.mode(),
      timeoutMs: 120_000,
    });
    return this.orchestrationAdmission;
  }

  private nativeChildBaseMode(): PermissionMode {
    if (this.engine.orchestrationComposition) return this.engine.orchestrationComposition.baseMode();
    const settings = this.engineSettings;
    return this.engine.id !== "codex" || settings === undefined ? "plan" : codexAgentPermissionMode((settings.pendingSnapshot?.() ?? settings.snapshot()).activePresetId);
  }

  private sendOrchestrationResult(requestId: string, connectionId: string, result: AdmissionResponse): void {
    if (this.boundGeneration !== connectionId || this.shuttingDown) return;
    if ("kind" in result) {
      this.outbound.sendDirect({ type: "orchestrate_frame_diagnostic", requestId, reason: result.reason });
    } else {
      this.outbound.sendDirect({ type: "orchestrate_result", requestId, connectionId, ...result });
    }
  }

  private submitOrchestration(message: Extract<UiToHostMessage, { type: "user_message" }>): void {
    const connectionId = message.connectionId ?? "";
    if (connectionId !== this.boundGeneration) {
      this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "orchestrate_unavailable" });
      return;
    }
    // The presentation journal is the existing bounded delivery record. An ID
    // already used by an ordinary turn must never acquire a new rejection.
    if (this.presentationJournal.snapshot().turns.some(turn => turn.requestId === message.requestId)) {
      this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "orchestrate_unavailable" });
      return;
    }
    const fingerprint = createHash("sha256").update(JSON.stringify([message.text, message.images, message.origin])).digest("hex");
    const transition = this.admission().submit(message.requestId, connectionId, () => {
      if (message.origin !== "system") this.broker.noteHumanPresent();
      // acceptUserMessage claims busy synchronously, before admission resolves.
      this.acceptUserMessage(message.requestId, message.text, message.images, message.origin, true);
    }, fingerprint);
    if (this.orchestrationController?.state.status === "transitioning") this.pushOrchestrationState();
    void transition.then(result => {
      if (!("kind" in result) && result.outcome === "unknown" && result.reason === "admission") this.orchestrationController?.quarantine("Turn admission was not confirmed");
      this.drainAgentInbox();
      this.pushOrchestrationState();
      if (this.boundGeneration !== connectionId || this.shuttingDown) return;
      if ("kind" in result || result.outcome === "unknown") {
        this.outbound.sendDirect({ type: "user_message_unavailable", requestId: message.requestId, reason: "orchestrate_unavailable" });
      } else if (result.outcome === "rejected") {
        this.outbound.emit({ type: "turn_rejected", requestId: message.requestId, reason: result.reason === "busy" ? "busy" : "not_ready" });
      }
    });
  }

  /**
   * §2.2/§3.7: `set_orchestrate` — between-turns only (busy =>
   * silent drop, the set_mode/set_model discipline). On enable: remember the
   * current mode (preOrchestrateMode), switch the mode to `plan` (the
   * orchestrator's own tools become read-only via the existing engine), set
   * the flag. On disable: restore preOrchestrateMode ?? "build", clear the
   * flag (and the remembered mode). Both branches ack with
   * `orchestrate_changed` so the renderer keeps tab-scoped state in sync.
   */
  private onSetOrchestrate(enabled: boolean): void {
    if (this.busy || (enabled && (this.relocating || this.child !== undefined || this.engine.id !== "core" || !this.engine.capabilities.supportsCorePermissions || this.engine.setMode === undefined))) {
      // Silent drop, exactly like a mid-turn set_mode/set_model — the
      // authoritative host-side refusal; the renderer disables the row too.
      return;
    }
    if (enabled === this.orchestrate) {
      this.outbound.emit({ type: "orchestrate_changed", enabled: this.orchestrate });
      return;
    }
    this.orchestrationWriteActive = true;
    try {
      if (this.engine.id === "core" && this.engine.setCoreOrchestrate && !this.engine.setCoreOrchestrate(enabled)) {
        throw new Error("Core orchestration transition failed");
      }
      if (enabled) {
        this.preOrchestrateMode = this.engine.mode();
        this.orchestrate = true;
        this.onSetMode("plan", true);
      } else {
        this.orchestrate = false;
        const restore = this.preOrchestrateMode ?? "plan";
        this.preOrchestrateMode = null;
        // A session may have switched engines since enable. Clearing the flag
        // must remain possible even when the current engine owns its modes.
        if (this.engine.id === "core" && this.engine.capabilities.supportsCorePermissions && this.engine.setMode !== undefined) this.onSetMode(restore, true);
      }
      // §3.7: the host copies the flag onto the AgentLoopConfig (the dispatcher
      // threads it into every ToolContext — the Agent tool's default-detach).
      if (this.orchestrate) this.engine.orchestrationComposition?.capture(this.preOrchestrateMode!); else this.engine.orchestrationComposition?.clear();
      this.onOrchestrateChanged?.(this.orchestrate);
      this.persistRuntimeSettings(true);
      this.outbound.emit({ type: "orchestrate_changed", enabled: this.orchestrate });
    } catch (error) {
      this.orchestrationPosture = "quarantined";
      this.republishNativeAuthority();
      throw error;
    } finally { this.orchestrationWriteActive = false; }
  }

  /**
   * Mode advance driven by the LOOP, not the UI: the single
   * sanctioned mid-turn transition an approved ExitPlanMode performs, delivered
   * through `AgentLoopConfig.onModeChange`. It deliberately differs from
   * `onSetMode` above in both directions:
   *
   *  - it never calls `engine.setMode` — the loop already mutated `config.mode`
   *    before notifying, so setting it again would be a redundant second write;
   *  - it never consults `this.busy` — it fires from INSIDE a running turn
   *    (and since, `onSetMode` accepts mid-turn changes too; the two
   *    paths still differ in who calls `engine.setMode` and who emits).
   *
   * Everything downstream is unchanged: the same `mode_changed` message the UI
   * store already handles (the mode chip recolors itself), and the same
   * persistence touch that lets a resume restore the mode.
   */
  notifyModeChanged(mode: PermissionMode): void {
    // R5 (re-review #3): an approved ExitPlanMode leaves plan
    // mode, and orchestrate IS the plan posture — leaving plan turns
    // orchestrate off exactly like a user set_mode would, so an approved
    // orchestrator never keeps running writable with the flag still on.
    if (mode !== "plan") {
      this.clearOrchestrateForLeavingPlan();
    }
    this.persistence?.touch({ mode });
    this.outbound.emit({ type: "mode_changed", mode });
  }

  /**
   * R5 (re-review #3): the single orchestrate-off path for a
   * transition OUT of plan (user set_mode or approved ExitPlanMode). Clears the
   * flag through the same route set_orchestrate(false) takes — the host's
   * loop-config copy plus the orchestrate_changed ack — so default-detach
   * turns off, the plan reminder is restored and children inherit the live mode.
   */
  private clearOrchestrateForLeavingPlan(): void {
    if (!this.orchestrate) return;
    this.engine.setCoreOrchestrate?.(false);
    this.orchestrate = false;
    this.orchestrationController?.coreModeExited();
    this.preOrchestrateMode = null;
    this.onOrchestrateChanged?.(false);
    this.outbound.emit({ type: "orchestrate_changed", enabled: false });
  }

  /**
   * Live recognizer-config push from main (slice C, plan §1.3):
   * called by host/index.ts's parentPort handler on every
   * `RecognizerConfigChanged`. Applies immediately while idle; while a turn
   * is running, stashes it as the ONE pending value (overwriting any earlier
   * pending push — last-write-wins) and defers the actual commit to the very
   * next busy->idle boundary (this class's own teardown, strictly before any
   * await there). A session with no wiring at all (codex/claude engine
   * boots, and every pre-existing test) is a safe no-op — the plan's
   * "codex/claude NOT affected (closure not installed)".
   */
  applyRecognizerConfig(endpoint: RecognizerEndpoint | null): void {
    if (this.applyRecognizerConfigImpl === undefined) {
      return;
    }
    if (this.busy) {
      this.pendingRecognizerConfig = { endpoint };
      return;
    }
    this.commitRecognizerConfig(endpoint);
  }

  /**
   * Runs the host-owned apply (swap the endpoint, (de)register InspectImage,
   * recompose the prompt when needed — host/index.ts) and, ONLY after that
   * commit actually lands, emits `image_fallback_changed` with the FULL
   * live verdict re-read post-commit (never a bare echo of `endpoint`'s
   * presence on the wire) — mirrors `model_changed`'s own re-read of
   * `imageInputEnabled` after `switchModelImpl` has already run.
   */
  private commitRecognizerConfig(endpoint: RecognizerEndpoint | null): void {
    this.applyRecognizerConfigImpl!(endpoint);
    this.outbound.emit({
      type: "image_fallback_changed",
      imageFallback: this.imageFallbackAvailable?.() === true,
    });
  }

  /**
   * Persist the accepted create_session handle as the session title before
   * admitting its first message. Resolves only once the title write has
   * COMMITTED, so the caller's acknowledgement (the Sessions API
   * `set_agent_title`) never claims a title the next boot cannot read back.
   * REJECTS when that write did not commit — a swallowed failure would tell
   * main the title is durable and drop the only copy of the handle.
   */
  async setAgentTitle(title: string): Promise<void> {
    this.titleSet = true;
    this.agentTitlePinned = true;
    this.pendingTitleRefineText = null;
    const commit = this.persistence?.commitTitle;
    if (commit !== undefined) {
      // A REJECTED commit is exactly the case the caller must see: main then
      // keeps the handle retained and retries on the tab's next host.
      await commit.call(this.persistence, title);
    } else {
      await this.persistence?.touch({ title });
    }
    this.currentTitle = title;
    this.outbound.emit({ type: "title_changed", title });
  }

  /**
   * Derives the session title from the first user message's first line
   * (design §4.2; Phase 4 slice 4.4-T additionally sanitizes reminder tags
   * and emits `title_changed` + arms the tier-2 refinement). `sanitizeTitleSource`
   * is defensive here — the raw pre-hook text this is called with never
   * actually carries a `<hook-context>`/`<plan-mode-reminder>` tag (those are
   * injected later, inside the loop) — but it's cheap insurance against a
   * future caller that forwards already-wrapped text.
   */
  private maybeDeriveTitle(text: string): void {
    if (this.titleSet) {
      return;
    }
    // One attempt, regardless of outcome — never re-derive on later turns.
    this.titleSet = true;
    const title = deriveSessionTitle(text);
    if (title.length > 0) {
      this.currentTitle = title;
      this.persistence?.touch({ title });
      this.outbound.emit({ type: "title_changed", title });
      // Arms the tier-2 refinement below, over the SAME raw text — only ever
      // set when this run's own heuristic just wrote a title.
      this.pendingTitleRefineText = text;
    }
  }

  /**

   * run from the first turn's teardown. Consumes `pendingTitleRefineText`
   * unconditionally so it can never fire twice, whether or not a `refineTitle`
   * callback was injected; a null/failed refinement leaves the heuristic title
   * standing (fail-soft — never surfaces in the transcript or crashes the turn).
   */
  private maybeRefineTitle(): void {
    if (this.pendingTitleRefineText === null) {
      return;
    }
    const text = this.pendingTitleRefineText;
    this.pendingTitleRefineText = null;
    if (!this.refineTitle) {
      return;
    }
    void this.refineTitle(text)
      .then((title) => {
        if (title && !this.agentTitlePinned) {
          this.currentTitle = title;
          this.persistence?.touch({ title });
          this.outbound.emit({ type: "title_changed", title });
        }
      })
      .catch(() => {
        // Fail-soft: a refinement error/timeout never surfaces; the heuristic
        // title written by maybeDeriveTitle above stands.
      });
  }
}

/**
 * Projects the boot history snapshot into the `session_history` payload (design
 * §3.3): HistoryItem -> WireHistoryItem (drop tokenEstimate), keeping only the
 * last `maxItems` (+truncated). Returns null for an empty snapshot (nothing to
 * hydrate). `maxItems` is `SESSION_HISTORY_MAX_ITEMS` unless the composition
 * root resolved a dev/automation override (S4, Session.historyMaxItems).
 */
/**
 * control/accounting checkpoint: SUMs one core `finish` AgentEvent's
 * TokenUsage onto the host-side cumulative totals — the EXACT semantics of
 * the renderer's `accumulateSessionTokens` (store.ts), duplicated host-side
 * by design: durable history carries no usage fields, so after a replay-ring
 * overflow this accumulation is the only surviving record of what a fresh
 * store must start from (the session_checkpoint REPLACES the fresh store's
 * slot with this value; live finishes after the reconnect then stay
 * exactly-once on top of it). Missing TokenUsage fields count as 0; `total`
 * prefers the provider's own total when present, else input+output.
 */
function accumulateCheckpointTokens(
  prev: { input: number; output: number; total: number; latestCacheRead?: number; latestCacheInput?: number } | null,
  usage: TokenUsage,
): { input: number; output: number; total: number; latestCacheRead?: number; latestCacheInput?: number } {
  const base = prev ?? { input: 0, output: 0, total: 0 };
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const total = usage.totalTokens ?? input + output;
  return {
    input: base.input + input,
    output: base.output + output,
    total: base.total + total,
    ...(usage.cachedInputTokens !== undefined
      ? { latestCacheRead: usage.cachedInputTokens, latestCacheInput: input }
      : {}),
  };
}

function buildSessionHistory(
  bootHistory: readonly HistoryItem[],
  maxItems: number,
  errors: readonly TurnErrorRecord[] = [],
): { items: WireHistoryItem[]; truncated: boolean } | null {
  if (bootHistory.length === 0 && errors.length === 0) {
    return null;
  }
  const items: WireHistoryItem[] = bootHistory.map((item) => ({
    id: item.id,
    createdAt: item.createdAt,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    ...(item.origin !== undefined ? { origin: item.origin } : {}),
    // phase-1 defect 2: the causal stamps ride verbatim — the
    // renderer decides from the HANDSHAKE's engine discriminator whether
    // they mean durable coverage (core) or are inert hydration data (a
    // native host's fixed boot snapshot may carry stamped items through the
    // shared projection), never from the stamps' presence/absence alone.
    ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
    ...(item.step !== undefined ? { step: item.step } : {}),
    message: item.message,
  }));
  for (const record of errors) {
    const nativeAnchor = record.nativeTurnId ?? record.afterNativeTurnId;
    let index = items.findLastIndex((item) => item.turnId === record.turnId || (nativeAnchor !== undefined && item.id.startsWith(`${nativeAnchor}:`)));
    if (index < 0 && record.afterItemId) index = items.findLastIndex((item) => item.id === record.afterItemId);
    if (index < 0) {
      // Compaction can remove the anchor while keeping later turns. Summaries
      // are created at compaction time but stand before the retained tail.
      const next = items.findIndex((item) => item.kind !== "turn_error" && item.kind !== "compact_summary" && item.createdAt > record.createdAt);
      index = next < 0 ? items.length - 1 : next - 1;
    }
    while (items[index + 1]?.kind === "turn_error") index++;
    items.splice(index + 1, 0, { id: record.id, createdAt: record.createdAt, kind: "turn_error", turnId: record.turnId, error: record.error, message: { role: "assistant", content: [] } });
  }
  const truncated = items.length > maxItems;
  return { items: truncated ? items.slice(-maxItems) : items, truncated };
}
