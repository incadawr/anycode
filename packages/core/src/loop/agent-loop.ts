/**
 * Hand-written agent loop (no SDK multi-step magic). runTurn drives a for(;;):
 *   - UserPromptSubmit hooks run at entry, before the user message is written;
 *     any additionalContext is appended inside a <hook-context> tag (§2.10).
 *   - at the start of each iteration the ContextManager runs microcompact then
 *     (if over budget) transactional LLM auto-compaction (§2.6); the turn signal
 *     is linked so a Stop during compaction is a clean cancel (history untouched).
 *   - each iteration performs exactly ONE ModelPort.streamText step (the port
 *     pins stopWhen: stepCountIs(1)); stream events are re-emitted as they arrive.
 *   - after finish: provider usage is recorded (noteUsage) and a context_usage
 *     event is emitted (§2.5).
 *   - proposed tool calls are appended as the assistant message (invalid calls
 *     sanitized to input:{}), then dispatched: invalid calls (§2.9) get a
 *     synthesized invalid_input outcome, valid calls run through runToolBatches
 *     (§2.7, parallel read-only batches). Every outcome is written to history in
 *     PROPOSAL order, one tool-role message per call.
 *   - Stop hooks run before every loop_end (fail-open, never block completion).
 *
 * THE INVARIANT (§2.10, closes the latent MVP defect R3): every exit path after
 * an assistant message carrying tool_calls writes an outcome (real or a
 * synthesized cancelled) for EVERY call before loop_end. runToolBatches returns
 * one outcome per call (cancelled included), all are appended before any exit,
 * and emitLoopEnd is a final net that closes any straggler so
 * history.unansweredToolCallIds() is [] at every loop_end.
 *
 * History speaks the own envelope (ConversationHistory / ChatMessage, §2.1-2.2);
 * the system prompt travels per-call as ModelRequest.system.
 */

import type {
  AgentEvent,
  CompactionPressure,
  FinishReason,
  LoopEndReason,
  ProposedToolCall,
  TokenUsage,
} from "../types/events.js";
import type { AssistantPart, ChatMessage } from "../types/history.js";
import { ReasoningCompactionError } from "../provider/reasoning-compactor.js";
import { ReasoningCapture } from "./reasoning-capture.js";
import type { ImageAttachment } from "../types/images.js";
import type { ToolCallOutcome } from "../types/tools.js";
import type { HookRunner } from "../types/hooks.js";
import type { PermissionBroker, PermissionEngine, PermissionMode } from "../types/permissions.js";
import type { CorePorts, ModelPort } from "../ports/index.js";
import type { SubagentPort } from "../ports/subagent.js";
import type { SessionSubagentPort } from "../ports/session-subagent.js";
import type { SkillPort } from "../ports/skills.js";
import type { WorkflowPort } from "../ports/workflow.js";
import type { BackgroundTaskPort } from "../ports/tasks.js";
import type { LspPort } from "../ports/lsp.js";
import type { MediaCapabilityPort } from "../ports/media.js";
import type { WorktreeControlPort } from "../ports/worktrees.js";
import type { PreviewPort } from "../ports/preview.js";
import type { ArtifactContext } from "../ports/artifacts.js";
import type { CheckpointCapturer, CheckpointCaptureResult } from "../ports/checkpoints.js";
import type { ToolRegistry } from "../tools/registry.js";
import { ConversationHistory, INTERRUPTED_REPL_MESSAGE } from "../context/history.js";
import {
  ASK_CLASSIFIER_USER_TURNS,
  ASK_CLASSIFIER_USER_TURN_MAX_CHARS,
  recentUserTurns,
  type AskClassifier,
} from "../permissions/ask-classifier.js";
import { ContextManager } from "../context/manager.js";
import {
  compactThresholdTokens,
  effectiveWindowTokens,
  MAX_OUTPUT_RESERVE_WINDOW_FRACTION,
  resolveContextBudgetConfig,
  type ContextBudgetConfig,
} from "../context/budget.js";
import { HeuristicTokenizer, type Tokenizer } from "../context/tokenizer.js";
import {
  DEFAULT_TOOL_CONCURRENCY,
  MAX_CEILING_ROUNDS,
  type ReasoningEffort,
} from "../types/config.js";
import { DegenerationDetector } from "./degeneration-detector.js";
import {
  acceptCeilingVerdict,
  adaptiveGrantForRound,
  ceilingGrant,
  ceilingWindowMs,
  isProductiveToolCall,
  requestCeilingVerdict,
  type CeilingConfig,
} from "./ceiling.js";
import {
  TodoReminderTracker,
  isTodoMutation,
  resolveTodoReminderEvery,
  type TodoReminderConfig,
} from "./todo-reminder.js";
import type { DispatchContext } from "../dispatch/dispatcher.js";
import { runToolBatches, type ToolSchedulerConfig } from "../dispatch/scheduler.js";
import { ForegroundRuns, boundForegroundJoin } from "../subagents/foreground-runs.js";
import { toToolDeclarations } from "../tools/to-model-tools.js";
import {
  estimateToolDeclarationTokens,
  splitToolDeclarationsByMcpPrefix,
} from "../context/tokens.js";
import { blocksAutomaticReplay, classifyProviderFailure, isModelOutputEvent } from "../provider/failure.js";
import { linkAbortSignal } from "../util/abort.js";
import {
  ask,
  AskCache,
  buildAskCacheKey,
  formatImageStub,
  imageDimensions,
  OVERVIEW_QUESTION,
  type RecognizerEndpoint,
} from "../vision/index.js";

function appendSystemContext(systemPrompt: string | undefined, systemContext: string | undefined): string | undefined {
  if (systemContext === undefined || systemContext.length === 0) return systemPrompt;
  if (systemPrompt === undefined || systemPrompt.length === 0) return systemContext;
  return `${systemPrompt}\n\n${systemContext}`;
}

/**
 * checkpoint signal: the stored item count a successful
 * TodoWrite reported (`{ todos, count }` — tools/todo-write.ts), or undefined
 * for any other outcome/shape. Read structurally (never `as`): only a numeric
 * `count` on an ok result counts, so a malformed or foreign payload is simply
 * not a checkpoint.
 */
function todoWriteCount(outcome: ToolCallOutcome): number | undefined {
  if (outcome.toolName !== "TodoWrite" || outcome.result?.ok !== true) {
    return undefined;
  }
  const count = (outcome.result.output as { count?: unknown } | undefined)?.count;
  return typeof count === "number" && Number.isFinite(count) ? count : undefined;
}

/**
 * Terminal metadata for an `{type:"error"}` event (W7b / W7b-FIX #2):
 * BOTH the retry counters AND the redacted `safe` descriptor, derived from ONE
 * `classifyProviderFailure` call so the two can never diverge. Called at yield
 * time for every error event this turn — terminality is not knowable yet (a
 * `finish` may still arrive and forgive it), so every passing error event gets
 * the CURRENT per-turn counters, not just the last one. The RAW error stays on
 * the event for host-local diagnosis; every trust boundary renders `safe`.
 */
function buildErrorMetadata(
  error: unknown,
  attemptsMade: number,
  maxAttempts: number | undefined,
  hadModelOutput: boolean,
  replayBlocked: boolean,
): {
  retry: { attemptsMade: number; maxAttempts?: number; retryable: boolean; hadModelOutput: boolean; code: string; replayStopped?: "output_started" };
  safe: { code: string; message: string; statusCode?: number };
} {
  const classification = classifyProviderFailure(error);
  return {
    retry: {
      attemptsMade,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      retryable: classification.retryable,
      hadModelOutput,
      ...(replayBlocked ? { replayStopped: "output_started" as const } : {}),
      code: classification.code,
    },
    safe: classification.safe,
  };
}

/**
 * Per-image deadline for the bootstrap overview caption (plan §5's
 * CAPTION_TIMEOUT_MS — the overview is itself one "caption" call). Shorter
 * than vision/recognizer.ts's own ASK_TIMEOUT_MS default: a live turn is
 * waiting on this, whereas InspectImage's own follow-up questions (slice B2)
 * are not.
 */
const OVERVIEW_CAPTION_TIMEOUT_MS = 20_000;

/**
 * Turn-wide deadline for ALL of a turn's bootstrap overview captions combined
 * (plan §11 "Ceiling and time budget"). Without this, a strictly sequential
 * loop each awaiting its own OVERVIEW_CAPTION_TIMEOUT_MS could block the turn
 * for up to N * 20s on N attachments — the plan calls this out by name as the
 * product defect this budget exists to prevent ("8 × 20 s = 160 s blocked
 * — product defect"), not a figure to reach for. Applied via ONE shared
 * AbortController (describeImagesForBlindModel) so a slow image can still be
 * individually capped at OVERVIEW_CAPTION_TIMEOUT_MS while the batch as a
 * whole never runs past this ceiling.
 */
const CAPTIONS_TURN_BUDGET_MS = 30_000;

/**
 * Concurrent overview-caption calls in flight at once (plan §11). Bounds the
 * "a burst of 8 billable calls" the plan also calls out — a burst of N
 * simultaneous provider calls on N attachments — while still finishing well
 * inside CAPTIONS_TURN_BUDGET_MS.
 */
const CAPTIONS_CONCURRENCY = 2;

/**
 * Nudge appended when a step was cut off by the provider's output-token
 * ceiling (finishReason "length"). Such a step did not choose to stop — it
 * was truncated mid-answer, often mid-way through writing a tool call — so
 * the loop gives the model a bounded chance to finish instead of ending the
 * turn as "completed".
 */
const LENGTH_CONTINUE_MESSAGE =
  "Your previous response was cut off by the output token limit before it finished. " +
  "Continue from where you stopped, but be concise: either make the next tool call or give a short final answer. " +
  "Do not repeat what you already wrote.";

/**
 * Text appended after every image stub, telling the model the tool's exact
 * name and how to address the image (plan §5's "strongest signal").
 * Deliberately literal: `formatImageStub`'s output plus this line is what a
 * blind model actually reads before deciding whether to call InspectImage.
 */
function buildInspectImageFollowup(ref: number): string {
  return `Call InspectImage({image:"#${ref}", question}) to look closer.`;
}

/**
 * Vision-fallback wiring bundle (plan §1/§2/§3, slice B1). See
 * AgentLoopConfig.recognizer's own doc for the field-level contract.
 */
export interface AgentLoopRecognizerConfig {
  /**
   * ports/persistence.ts's reserveImageRef, closed over the session id by
   * the wiring layer (host over its live persistence port, CLI over its own
   * SqlitePersistenceAdapter instance) — an atomic counter, never a history
   * scan (plan §2 finding: a scan would reuse a number after compaction
   * drops the highest-ref image).
   */
  reserveRef: () => Promise<number>;
  /**
   * Present only when a recognizer is actually configured. Absent means
   * images still get a ref but never a stub/overview caption — the
   * combination "blind model + no configured recognizer" cannot reach this
   * loop anyway, since host/session.ts's turn gate (slice C) never accepts
   * an attachment for it in the first place.
   */
  endpoint?: RecognizerEndpoint;
  /** Shared cache instance (plan §7, vision/ask-cache.ts); a fresh one is built when omitted. */
  cache?: AskCache;
  /** Test seam threaded straight into every ask() call (vision/recognizer.ts's own portFactory); production wiring never sets this. */
  portFactory?: (endpoint: RecognizerEndpoint) => ModelPort;
}

/** Tri-state ceiling decision: granted an extension, refused, or the verdict declared the work done. */
type CeilingDecision = "granted" | "refused" | "done";

export interface AgentLoopConfig {
  modelPort: ModelPort;
  registry: ToolRegistry;
  hooks: HookRunner;
  permissionEngine: PermissionEngine;
  permissionBroker: PermissionBroker;
  /**
   * Stage 1: optional ask-zone classifier (default off). Threaded
   * to the dispatcher only. INLINE subagent children now inherit
   * it via buildChildConfig — but with the ROOT's human-derived `userContext`
   * thunk when the wiring supplied one: a child's OWN history is model-authored
   * (its "user" messages are the parent model's prompts — an injection
   * channel), so a child must never feed its own turns to the classifier.
   * Absent thunk => the loop derives from its own history (pre-4730 shape,
   * used by the root loop itself).
   */
  askClassifier?: { classifier: AskClassifier; timeoutMs?: number; userContext?: () => string[] };
  mode: PermissionMode;
  ports: CorePorts;
  cwd: string;
  /** Turn budget for one runTurn call; unlimited when omitted. */
  maxTurns?: number;
  /**
   * Turn budget handed to subagent children spawned from this loop
   * (ANYCODE_SUBAGENT_MAX_TURNS / `tools.subagentMaxTurns`); a spawn request
   * with its own maxTurns still wins. DEFAULT_SUBAGENT_MAX_TURNS when omitted.
   * Read by buildChildConfig — this loop's own budget is `maxTurns` above and
   * is never inherited by children.
   */
  subagentMaxTurns?: number;
  subagentContextWindowTokens?: number;
  /**
   * Silence threshold handed to an inline child's SubagentStallClock
   * (ANYCODE_SUBAGENT_STALL_MS / `tools.subagentStallTimeoutMs`,
   * slice 1). SUBAGENT_STALL_TIMEOUT_MS when omitted. Read by
   * subagents/runner.ts, exactly parallel to `subagentMaxTurns` above — this
   * loop's own config carries the field only so the wiring layer has one
   * place to set it; AgentLoop itself never reads it.
   */
  subagentStallTimeoutMs?: number;
  /**
   * learned base-budget port for inline children (adaptive mode
   * only). `learned` reads the base budget for a role/model key (undefined
   * when there is too little history); `record` appends one ACCEPTED child
   * run (the runner applies the training filter before calling it). Core does
   * no I/O; the desktop host implements this over its history file. Absent =>
   * no learning, the default budget chain is unchanged.
   */
  subagentBudget?: {
    learned(key: { role: string; model?: string }): number | undefined;
    record(entry: { role: string; model?: string; turns: number }): void;
  };

  /**
   * Absolute epoch-ms after which runTurnInner must not start another model
   * step; the check sits beside the maxTurns check and exits the same way
   * (loop_end "max_turns" — budget exhausted). A turn already in flight when it
   * expires plays out to the end, so the history stays balanced. Unset => no
   * deadline (parent loops are byte-identical to behaviour). Set by
   * the subagent runner from the wall-clock budget of one spawn; the value is
   * absolute rather than a duration because the anchor is SubagentPort.run
   * entry — a child that spent its budget parked in the concurrency semaphore
   * is entitled only to the remainder.
   */
  deadlineAt?: number;
  /**
   * Turn-ceiling decision ladder (cut-1). Omitted => the defaults
   * apply: the ladder is ON, its window is CEILING_DECISION_TIMEOUT_MS and it
   * may hand out at most `maxTurns` extra turns in total, over at most
   * MAX_CEILING_ROUNDS rounds. `{ enabled: false }` restores the
   * wall. The subagent runner also passes its outcome deadline.
   */
  ceiling?: CeilingConfig;
  /**
   * Degenerate-generation guard: a per-turn DegenerationDetector
   * on each of the text/reasoning stream channels aborts the model request
   * and cuts the turn when it catches a tandem-repeat loop. Omitted => ON,
   * matching the ladder's own default-on posture. `{ enabled: false }`
   * disables both channels and restores behaviour byte-for-byte.
   * Exempt on a supervised root
   * (`ceiling.supervisedRoot() === true`, checked live at the moment a
   * verdict fires) — a human watching the screen can just press Stop.
   */
  degenerationGuard?: { enabled?: boolean };
  /**
   * Stale-plan reminder: the loop counts settled tool calls
   * since the last successful TodoWrite; once `everyToolCalls` (default 10)
   * pass with at least one unfinished item in THIS loop's own plan, a
   * `<system-reminder>` nudge is appended to the last tool result in history
   * (history only — the yielded tool_result events keep the original text).
   * Omitted => ON with the default period; `{ enabled: false }` or a
   * non-integer / < 1 `everyToolCalls` disables it. Subagent children keep
   * the default but run against their own fresh empty store, so without a
   * plan of their own they never fire.
   */
  todoReminder?: TodoReminderConfig;
  /** Passed out-of-band as ModelRequest.system on every step; never enters history. */
  systemPrompt?: string;
  maxOutputTokens?: number;
  /**
   * Headless structured output only: a step that breaks after streaming text
   * but before any tool call may be replayed; the partial text is dropped on
   * `stream_retry` (see ModelRequest.discardablePartialOutput).
   */
  discardPartialOutputOnRetry?: boolean;
  reasoningEffort?: ReasoningEffort;
  /** Injected for session resume (design §2.10); a fresh empty history when omitted. */
  history?: ConversationHistory;
  /**
   * Token estimator shared by the history and the context manager. When omitted
   * a HeuristicTokenizer is used; the wiring layer (cli/main.ts) injects the
   * higher-fidelity createDefaultTokenizer result and MUST hand the same
   * instance to any pre-built `history` so per-item estimates stay consistent.
   */
  tokenizer?: Tokenizer;
  /** Overrides over the default context budget (design §2.5). */
  context?: Partial<ContextBudgetConfig>;
  /**
   * Rolling width for a run of parallel-safe tool calls (DEFAULT_TOOL_CONCURRENCY
   * when omitted). a batch is a bounded FIFO slot pool — as soon as ANY
   * safe handler finishes, the next waiting call starts; it need not wait for the
   * whole group. Solo barriers (destructive/unknown/non-concurrentSafe/terminal
   * control) still drain completely before the next group. This is a SEPARATE
   * ceiling from the inline subagent runner's own `maxConcurrent` option /
   * `ANYCODE_SUBAGENT_CONCURRENCY` env: an inline Agent handler waiting on the
   * child semaphore HOLDS this tool slot, so the effective inline admission width
   * in one step is min(toolConcurrency, child width) — raising only the child
   * width cannot exceed the tool width. Child loops inherit no `toolConcurrency`
   * and keep their own, so this multiplies potential TOOL handlers, never model
   * streams. Session-tier/engine agents route through the session tier (bypassing
   * the inline semaphore) and detached children outlive their handlers, so neither
   * ceiling bounds detached lifetimes or host session concurrency.
   */
  toolConcurrency?: number;
  /**
   * In-process subagent entry (design §3.1). Placed into the DispatchContext so
   * the Agent tool can spawn child loops; the emitted subagent_* events flow
   * back out through runToolBatches and are re-yielded by this loop unchanged.
   * Attached via withSubagents(config) before `new AgentLoop`; omitted for a
   * child loop (non-recursion lock). Type-only reference — the loop never
   * imports the runner (subagents/ -> loop/, no back-edge).
   */
  subagents?: SubagentPort;
  /**
   * Session-tier subagent entry (CUT-S2 §2.2/§0.2). Placed into the
   * DispatchContext (right alongside `subagents` above) so the Agent tool's
   * `tier:"session"` branch can spawn a full child session in its own
   * process. Attached by the desktop root host's wiring ONLY (host/index.ts,
   * S2b) — never set for a child loop's own config (buildChildConfig does not
   * copy it), which is non-recursion lock #2 of 3 (CUT-S2 §0.2). Type-only
   * reference — the loop never imports the RPC client that implements it.
   */
  sessionSubagents?: SessionSubagentPort;
  /** Root-only peer capability; omitted from inline child configs. */
  sessionPeers?: import("../ports/session-peers.js").SessionPeersPort;
  /**
   * Discovered-skills entry (design §2.2/§3.3). Placed into the DispatchContext
   * so the Skill tool can load a body lazily. Attached by the CLI/host wiring;
   * omitted for a child loop (children do not inherit skills in v1). Absence is
   * the Skill tool's fail-closed "unavailable" lock.
   */
  skills?: SkillPort;
  /**
   * Declarative-workflow entry (design §2.1/§2.10). Placed into the
   * DispatchContext so the Workflow tool can start a run; the emitted workflow_*
   * events flow back out through runToolBatches and are re-yielded by this loop
   * unchanged. Attached via withWorkflows(config) AFTER withSubagents (the
   * engine runs steps through the parent's SubagentPort); omitted for a child
   * loop (non-recursion lock). Type-only reference — the loop never imports the
   * engine (workflow/ -> loop/, no back-edge).
   */
  workflows?: WorkflowPort;
  /**

   * Placed into the DispatchContext so background-capable Bash / BashOutput /
   * BashKill can reach the session's tasks. Attached by the CLI wiring only

   * (buildChildConfig does not copy it), so children fail closed. Type-only
   * reference — the loop never constructs the manager.
   */
  tasks?: BackgroundTaskPort;
  /**

   * the DispatchContext so the diagnostics-wrapped Edit/Write can query the
   * session's language servers after a successful write. Attached by the CLI

   * does not copy it, so children fail soft. Type-only reference — the loop never
   * constructs the manager.
   */
  lsp?: LspPort;
  /**
   * Live image-capability verdict for the current session model (design

   * image-wrapped Read attaches a picture only when the current model is marked
   * image-capable. Attached by the CLI wiring only (never desktop today);
   * buildChildConfig does not copy it, so a child's Read never attaches an image.
   * Type-only reference — the loop never constructs the closure.
   */
  media?: MediaCapabilityPort;
  /**
   * Vision-fallback wiring (plan §1/§2/§3, slice B1) — the ONLY new
   * AgentLoopConfig field the feature adds. `reserveRef` is called for
   * EVERY image this loop appends (a user attachment or a tool-result),
   * regardless of `endpoint`'s presence or the current model's sightedness,
   * so a live recognizer/model switch mid-session never encounters an
   * un-numbered image from earlier in the SAME session (plan §2 "assigned
   * ALWAYS", §9). Absent entirely keeps every image byte-identical to
   * pre-feature behaviour (no ref, no stub, no overview caption). Never
   * copied by buildChildConfig — a subagent's own images are never
   * fallback-annotated (§3: media/recognizer wiring stays parent-only).
   */
  recognizer?: AgentLoopRecognizerConfig;
  /**
   * Parent-host worktree relocation port. Deliberately omitted by child-loop
   * config builders, so only the owning session can relocate itself.
   */
  worktrees?: WorktreeControlPort;
  /**
   * Host-owned browser-preview control plane (night-track wave-1 cut §2.1).
   * Deliberately omitted by child-loop config builders (buildChildConfig is
   * an explicit object): a child's Browser* calls always fail closed, so
   * window-focus/consent races between parallel children never arise.
   */
  preview?: PreviewPort;
  /**
   * Artifact store + owning session for oversized tool results.
   * Supplied by the host wiring; absence keeps every result truncated exactly
   * as before. UNLIKE the fail-closed ports above, children DO inherit this one
   * (buildChildConfig copies it): a subagent's oversized Bash run is as
   * unrecoverable as the parent's without it, and writing under the parent's
   * session directory is safe because tool-call ids are globally unique.
   */
  artifacts?: ArtifactContext;
  /**
   * Target mode an approved ExitPlanMode advances to (design slice-4.3-cut.md
   * §2.3). Set => the loop builds a PlanModeControl each turn and threads it
   * through the DispatchContext; unset (desktop today, every child via
   * buildChildConfig) => ToolContext.planMode is absent and the tool fails
   * closed. "plan"/"yolo" are excluded by the type: the transition can neither
   * loop back onto itself nor escalate into the broker-less yolo mode.
   */
  planExitMode?: Exclude<PermissionMode, "plan" | "yolo">;
  /**
   * §3.3: true while this session tab runs in orchestrate mode.
   * The loop copies it into the DispatchContext; the dispatcher copies it into
   * every ToolContext; the Agent tool reads it (sole consumer) to default a
   * `tier:"session"` call with no explicit detach/send_to/continue_session to
   * `detach:true`. NOT copied by buildChildConfig — a child loop is never
   * orchestrate (children do work; only the orchestrator tab delegates).
   */
  orchestrate?: boolean;
  /**
   * Notifies the client of a mode change made by the exit arc (CLI:
   * touchSession; desktop: since the exit arc was wired). Never fired by setMode() — a
   * user-initiated mid-turn mode change owns its own notification
   * via its caller (desktop: Session.onSetMode).
   */
  onModeChange?: (mode: PermissionMode) => void;
  /**
   * Lazy per-turn workspace checkpoint (design slice-4.7-cut.md §2.4): built ONLY
   * when the wiring supplied a capturer; absence keeps the turn byte-identical.
   * The loop threads a promise-memoized TurnCheckpointControl through the
   * DispatchContext so the FIRST write-effect tool of the turn (post-permission)
   * captures exactly one checkpoint. Children do NOT inherit it (buildChildConfig
   * is an explicit object): a child's writes are already covered by a checkpoint

   */
  checkpoints?: CheckpointCapturer;
  /**
   * GitHub #36 (review 4): the session's compaction-record sequence as it
   * stands RIGHT NOW. Read once per turn at the same moment the pre-turn
   * history is snapshotted, and carried into that turn's lazy checkpoint, so a
   * rewind to it can tell "recorded before this snapshot" from "recorded
   * after" exactly — which neither a clock nor the newest history item can.
   * Absent (the CLI, and every loop without durable compaction rows): the
   * checkpoint records no boundary and the rewind falls back.
   */
  compactionBoundary?: () => number;
  turnErrorBoundary?: () => Promise<readonly string[]>;
  /**
   * Fire-and-forget observer of every event yielded by runTurn/compactNow
   * (slice 6.6 telemetry seam). Called synchronously immediately before each
   * yield; exceptions are swallowed (an observer can never break a turn); MUST
   * NOT block. Attached by the CLI/host wiring only; buildChildConfig does not
   * copy it, so a child loop never reports directly — child activity reaches
   * the tap as the parent's subagent_* events. Absent => the generators
   * delegate straight through (byte-identical behaviour).
   */
  eventTap?: (event: AgentEvent) => void;
  /**
   * Telemetry track (§2.2): factory for an inline subagent's child
   * eventTap, keyed by the spawn about to run. NEVER called by AgentLoop
   * itself — read only by subagents/runner.ts's buildChildConfig, which
   * composes the returned closure into the CHILD config's own `eventTap`.
   * Handing a FACTORY (not a TelemetryPort) into core preserves the
   * ports/telemetry.ts custody invariant: CorePorts still does not carry
   * telemetry, so tool handlers cannot write arbitrary records — only the
   * wiring layer (cli/main.ts, desktop host) that built this closure can.
   * Attached by the CLI/host wiring only, same as eventTap; absent => a
   * child loop gets no eventTap at all, byte-identical to
   * behaviour (its activity still reaches the parent's own tap as
   * subagent_start/subagent_end events, exactly as before).
   */
  subagentEventTap?: (spawn: { agentType: string; model?: string }) => (event: AgentEvent) => void;
  /**
   * Accounting-only section boundaries of `systemPrompt` (design
   * slice-P7.17-cut.md §2.1, ctx-breakdown). NEVER used to build the prompt
   * itself — `systemPrompt` remains the single string passed to the model
   * unchanged; this is purely metadata for contextBreakdown() to split the
   * base into named categories by subtracting each component's token count
   * from the full systemPrompt estimate. Absent => contextBreakdown()
   * collapses the whole systemPrompt into one "System prompt" category
   * (backward-compatible).
   */
  systemPromptComponents?: ReadonlyArray<{
    /** "mcp": the connected MCP servers' instructions; counts as meta like the others. */
    kind: "memory" | "skills" | "workflows" | "profiles" | "mcp" | "repoMap";
    text: string;
  }>;
}

/** Live token-budget snapshot for /context (slice 6.4). Pure read — no event, no history touch. */
export interface ContextInfo {
  estimatedTokens: number;
  source: "provider" | "estimate";
  contextWindowTokens: number;
  outputReserveTokens: number;
  /** The context_usage denominator: effectiveWindowTokens(budget). */
  effectiveWindowTokens: number;
  compactThresholdTokens: number;
  /** True when the auto-compact circuit breaker has tripped (manual /compact still works). */
  breakerTripped: boolean;
}

/**
 * Per-category token breakdown for the ctx-meter hover popover (design
 * slice-P7.17-cut.md §2.1, P7.17/F12 W1-FIX P2). Pure read, mirrors
 * ContextInfo's contract (no event, no history/model touch, safe mid-turn).
 * `totalEstimatedTokens` is PROVIDER-ANCHORED — the exact same number
 * ContextInfo.estimatedTokens reports (the ctx-ring/headline total). Each
 * leaf below is a raw local-tokenizer estimate that is then proportionally
 * rescaled so the six leaves sum to that anchor exactly: per-category
 * tokenization is not additive (Σ estimate(part) ≠ estimate(concat)), so the
 * breakdown is a DECOMPOSITION of the anchored total, never an independent
 * sum that could drift above/below it.
 */
export interface ContextBreakdown {
  /** Proportional share of history.totalTokenEstimate() — the conversation messages sent to the model. */
  messagesTokens: number;
  /** Proportional share of builtin (non-mcp__) tool declarations currently in the registry. */
  systemToolsTokens: number;
  /** Proportional share of tool declarations bridged from MCP servers (mcp__ name prefix). */
  mcpToolsTokens: number;
  /** Proportional share of systemPromptComponents entries with kind "skills"; 0 when components are absent. */
  skillsTokens: number;
  /**
   * Proportional share of the system-prompt base. With systemPromptComponents
   * configured, the pre-scale raw value is max(0, tok(config.systemPrompt) −
   * Σ tok(all component texts)) — a subtraction, not a separate base string,
   * so prompt-concatenation drift never desyncs the categories; clamped to 0
   * so it can never go negative. Without systemPromptComponents: the WHOLE
   * systemPrompt (backward-compatible collapse — every section falls into
   * this one category).
   */
  systemPromptTokens: number;
  /** Proportional share of systemPromptComponents entries with kind "memory" | "workflows" | "profiles" | "mcp" | "repoMap". */
  metaTokens: number;
  /**
   * Provider-anchored total — identical to contextInfo().estimatedTokens.
   * Invariant: messagesTokens + systemToolsTokens + mcpToolsTokens +
   * skillsTokens + systemPromptTokens + metaTokens === totalEstimatedTokens
   * (exact, via an integer-rounding remainder folded into messagesTokens;
   * see contextBreakdown() for the one degenerate clamp-to-0 exception).
   */
  totalEstimatedTokens: number;
}

export class AgentLoop {
  /**
   * Conversation history in the own envelope (design §2.1). User/assistant/
   * tool messages only; the system prompt travels per-call as
   * ModelRequest.system.
   */
  readonly history: ConversationHistory;

  /** Compaction + token-budget manager, bound to this loop's history (design §2.6). */
  private readonly context: ContextManager;
  /** Budget denominator reported in context_usage: the effective input window. Recomputed by setContextWindow (slice 6.4). */
  private budgetTokens: number;
  private readonly schedulerConfig: ToolSchedulerConfig;
  /** Same instance handed to history/context; reused by contextBreakdown() (design slice-P7.17-cut.md §2.1). */
  private readonly tokenizer: Tokenizer;
  /**
   * DispatchContext of the in-flight turn; null between turns. Set by
   * runTurnInner immediately after the context is constructed, cleared in its
   * finally (identity-guarded so a hypothetical interleaved successor turn can
   * never be cleared by a predecessor's teardown; turns are sequential per
   * session today, so the guard is defensive). Enables the user-initiated
   * mid-turn mode change to reach the running turn's permission
   * gate, exactly as the ExitPlanMode arc's dispatchCtx.mode mutation does.
   */
  private activeDispatchCtx: DispatchContext | null = null;

  /**
   * (rework): user frames scheduled for injection
   * between the CURRENT turn's steps. Written by `queueInjection` from
   * outside the generator (host CoreEngine.steer), flushed at the single
   * legal seam — after step N's tool results are ALL appended, the loop
   * has decided to continue and every exit gate of step N+1 has passed,
   * immediately before step N+1's model request — so a tool_call/tool_result
   * pair is never split and a flushed frame is always seen by the model. FIFO by contract (Opus review
   * defect 1): every frame queued during a step is delivered in send order,
   * one appended user frame + one `user_injected` event each. Frames still
   * pending when the turn ends (sentinel, transition, cancel, error, ceiling,
   * deadline — every exit) die with it WITHOUT being appended: the engine
   * layer observes the loss via each frame's `onDelivered(-1)` and re-queues
   * the text for the NEXT turn (4110: an undelivered steer is never lost).
   */
  private injectionQueue: { text: string; onDelivered?: (step: number) => void }[] = [];
  /**
   * true exactly while a runTurn/continueTurn
   * generator of this loop is active (set at runTurnInner entry, cleared in
   * its `finally`). `queueInjection`'s honest gate: a caller sees false and
   * must not queue (the frame could never land in a turn).
   */
  private turnActive = false;

  /**
   * Ceiling-ladder state (cut-1). It lives on the LOOP, not inside one
   * runTurnInner, because MAX_CEILING_ROUNDS bounds the extensions of a SESSION:
   * kept locally, a follow-up user message would start with a fresh round
   * counter and the ladder could be walked again by simply sending "continue".
   *
   * `ceilingRounds` counts GRANTED rounds (a refused round ends the run, so it
   * never needs a number); `ceilingGrantedTurns` is their sum and is what raises
   * the effective turn cap; `ceilingPreviousRemaining` is the length of the last
   * granted verdict's remaining list, which the next round must beat;
   * `ceilingSuccessfulToolCalls` counts successful tool results SINCE the last
   * grant — the per-round "did anything actually happen" measure.
   */
  private ceilingRounds = 0;
  private ceilingGrantedTurns = 0;
  private ceilingPreviousRemaining: number | undefined;
  private ceilingSuccessfulToolCalls = 0;
  /**
   * successful NON-read-only tool calls since the last grant —
   * the adaptive mode's progress measure (a successful file read alone is not
   * progress). Same lifecycle as `ceilingSuccessfulToolCalls`: incremented on
   * the same append pass, reset at the same grant.
   */
  private ceilingProductiveToolCalls = 0;
  /**
   * checkpoint signal: the item count of the last successful
   * TodoWrite this session (TodoWrite is deliberately readOnly — session
   * state, not workspace — so the pure isProductiveToolCall check does not
   * cover it). A successful TodoWrite whose list SHRANK is progress even with
   * no writes yet: the run is checking off plan items, not restating them.
   */
  private ceilingTodoCount: number | undefined;

  /**
   * Stale-plan reminder; null when disabled. Loop-instance
   * state (like the ceiling fields above), so the counters survive across
   * runTurn calls.
   */
  private readonly todoReminder: TodoReminderTracker | null;

  todoReminderSnapshot(): { count: number; threshold: number } | null {
    return this.todoReminder?.snapshot() ?? null;
  }

  setTodoReminderEvery(every: number | undefined): void {
    const resolved = resolveTodoReminderEvery({ everyToolCalls: every });
    if (resolved !== null) this.todoReminder?.setThreshold(resolved);
  }

  /** Vision-fallback overview-caption cache (plan §7); shared when the wiring supplies one, private to this loop otherwise. */
  private readonly askCache: AskCache;
  /**
   * this loop's OWN human-context thunk for the ask-zone
   * classifier (recentUserTurns over the live history), memoized on first use
   * so `humanUserContext()` below hands children the SAME function the root's
   * dispatch context uses — without mutating the shared AgentLoopConfig.
   */
  private rootUserContext: (() => string[]) | undefined;

  constructor(private readonly config: AgentLoopConfig) {
    const tokenizer = config.tokenizer ?? new HeuristicTokenizer();
    this.tokenizer = tokenizer;
    this.history = config.history ?? new ConversationHistory({ tokenizer });
    const budget = resolveContextBudgetConfig({ ...(config.modelPort.goLimits?.context !== undefined ? { contextWindowTokens: config.modelPort.goLimits.context } : {}), ...config.context });
    this.budgetTokens = effectiveWindowTokens(budget);
    this.context = new ContextManager({
      history: this.history,
      tokenizer,
      modelPort: config.modelPort,
      reasoningEffort: () => config.reasoningEffort,
      config: budget,
      requestOverheadTokens: () => tokenizer.count(config.systemPrompt ?? "") +
        estimateToolDeclarationTokens(toToolDeclarations(config.registry), tokenizer),
    });
    // rolling admission width for a run of parallel-safe calls. The
    // scheduler normalizes non-finite values to DEFAULT_TOOL_CONCURRENCY and
    // floors/clamps finite ones >= 1; see AgentLoopConfig.toolConcurrency for
    // how this interacts with the separate inline child semaphore.
    this.schedulerConfig = {
      maxConcurrency: config.toolConcurrency ?? DEFAULT_TOOL_CONCURRENCY,
    };
    this.askCache = config.recognizer?.cache ?? new AskCache();
    // resolved once here; `null` means the reminder is off.
    const every = resolveTodoReminderEvery(config.todoReminder);
    this.todoReminder = every === null ? null : new TodoReminderTracker(every);
    // hand this loop's human-context thunk to the subagent port
    // so inline children classify asks against the HUMAN's turns. Runs only
    // when a classifier is configured; without one humanUserContext() is
    // undefined and nothing changes (byte-identical pre-4730).
    if (config.askClassifier !== undefined) {
      config.subagents?.registerHumanUserContext?.(this.humanUserContext()!);
    }
  }

  /**
   * the ROOT human-context thunk for the ask-zone classifier —
   * recentUserTurns over THIS loop's live history, memoized so every consumer
   * (this loop's dispatch context, and the inline children spawned from it via
   * the runner's child-config copy) shares ONE function. Returns undefined
   * when no classifier is configured, so callers keep the field absent and the
   * behavior stays byte-identical to pre-4730.
   */
  humanUserContext(): (() => string[]) | undefined {
    if (this.config.askClassifier === undefined) return undefined;
    this.rootUserContext ??= () =>
      recentUserTurns(this.history.items, ASK_CLASSIFIER_USER_TURNS, ASK_CLASSIFIER_USER_TURN_MAX_CHARS);
    return this.rootUserContext;
  }

  /**
   * Resolves a `#N` ref against the LIVE history (plan §2): reads
   * `this.history.items` at call time, never a snapshot, so a ref cleared
   * by a compaction that ran AFTER a tool's ToolContext was built still
   * correctly reads back undefined — an honest "no longer available", not
   * a stale hit. Scans both user-message attachments and tool-result
   * images (the same two append sites stampImageRefs numbers).
   */
  private resolveImageRef(ref: number): ImageAttachment | undefined {
    for (const item of this.history.items) {
      if (item.message.role === "user" && item.message.images !== undefined) {
        const found = item.message.images.find((image) => image.ref === ref);
        if (found !== undefined) return found;
      }
      if (item.message.role === "tool") {
        for (const part of item.message.content) {
          if (part.images === undefined) continue;
          const found = part.images.find((image) => image.ref === ref);
          if (found !== undefined) return found;
        }
      }
    }
    return undefined;
  }

  /** True exactly when the current model can't see images itself but a recognizer is configured to look on its behalf (plan §3's stub/overview gate). */
  private blindWithRecognizer(): boolean {
    return this.config.media?.imageInputEnabled() === false && this.config.recognizer?.endpoint !== undefined;
  }

  /**
   * Stamps `ref` on every image in array order (plan §2's atomic persistent
   * counter — never a re-implemented history scan). Sequential awaits, not
   * Promise.all: the array's own order is the intended numbering order, and
   * reserveImageRef is one atomic counter step per call.
   */
  private async stampImageRefs(images: readonly ImageAttachment[]): Promise<ImageAttachment[]> {
    const reserveRef = this.config.recognizer?.reserveRef;
    if (reserveRef === undefined) {
      return [...images];
    }
    const stamped: ImageAttachment[] = [];
    for (const image of images) {
      stamped.push({ ...image, ref: await reserveRef() });
    }
    return stamped;
  }

  /**
   * One bootstrap overview caption (plan §1 step 4 / §3): a single ask()
   * call with the fixed OVERVIEW_QUESTION, cached by image + recognizer
   * identity + focus (vision/ask-cache.ts). A failure or timeout degrades to
   * the bare stub (plan §3 "didn't finish/crashed") — the fallback feature must
   * never be able to kill the turn. `turnSignal` is linked into the ask()
   * deadline (not passed to ask() alone, which would then wait forever
   * absent a cancel) so an aborted turn actually cancels an in-flight
   * caption instead of leaving it running for up to OVERVIEW_CAPTION_TIMEOUT_MS
   * after the caller has already moved on.
   */
  private async describeImageForBlindModel(
    image: ImageAttachment,
    focus: string | undefined,
    turnSignal: AbortSignal | undefined,
  ): Promise<string> {
    const endpoint = this.config.recognizer?.endpoint;
    const dimensions = imageDimensions(Buffer.from(image.data, "base64"));
    const stub = formatImageStub({
      ref: image.ref!,
      mediaType: image.mediaType,
      data: image.data,
      dimensions,
      sourcePath: image.sourcePath,
    });
    const followup = buildInspectImageFollowup(image.ref!);
    if (endpoint === undefined) {
      return `${stub}\n${followup}`;
    }
    const cacheKey = buildAskCacheKey({ endpoint, image, question: OVERVIEW_QUESTION, focus });
    let result = this.askCache.get(cacheKey);
    if (result === undefined) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException("overview caption timed out", "TimeoutError")),
        OVERVIEW_CAPTION_TIMEOUT_MS,
      );
      const disposeLink = turnSignal ? linkAbortSignal(turnSignal, controller) : () => {};
      try {
        result = await ask({
          endpoint,
          image,
          question: OVERVIEW_QUESTION,
          focus,
          scale:
            dimensions !== undefined
              ? {
                  pixelWidth: dimensions.width,
                  pixelHeight: dimensions.height,
                  ...(image.cssSize !== undefined
                    ? { cssWidth: image.cssSize.width, cssHeight: image.cssSize.height }
                    : {}),
                }
              : undefined,
          signal: controller.signal,
          portFactory: this.config.recognizer?.portFactory,
        });
      } finally {
        clearTimeout(timer);
        disposeLink();
      }
      this.askCache.set(cacheKey, result);
    }
    if (!result.ok) {
      return `${stub}\n${followup}`;
    }
    return `${stub}\noverview: ${result.text}\n${followup}`;
  }

  /**
   * Runs describeImageForBlindModel for every attachment of a turn under ONE
   * shared deadline (plan §11): CAPTIONS_TURN_BUDGET_MS total, at most
   * CAPTIONS_CONCURRENCY calls in flight at once. An indexed worker pool
   * (not Promise.all over the whole array) so exactly CAPTIONS_CONCURRENCY
   * calls are ever in flight regardless of attachment count, while writing
   * each result to its own array slot keeps the returned order identical to
   * `images`'s order even though completion order can differ.
   *
   * One AbortController per batch: `turnSignal` is linked into it (so an
   * aborted turn still cancels in-flight captions) and a CAPTIONS_TURN_BUDGET_MS
   * timer aborts it too; ITS signal — not the raw `turnSignal` — is what gets
   * passed down to each describeImageForBlindModel call, so a per-image call
   * still gets its own OVERVIEW_CAPTION_TIMEOUT_MS deadline while none of
   * them can outlive the shared budget. describeImageForBlindModel's own
   * contract (ask() never throws, a timed-out/aborted call degrades to the
   * bare stub) is unchanged — exhausting the batch budget just means more
   * calls degrade that way.
   */
  private async describeImagesForBlindModel(
    images: readonly ImageAttachment[],
    focus: string | undefined,
    turnSignal: AbortSignal | undefined,
  ): Promise<string[]> {
    const results: string[] = new Array(images.length);
    const batchController = new AbortController();
    const timer = setTimeout(
      () => batchController.abort(new DOMException("captions turn budget exceeded", "TimeoutError")),
      CAPTIONS_TURN_BUDGET_MS,
    );
    const disposeLink = turnSignal ? linkAbortSignal(turnSignal, batchController) : () => {};
    try {
      let nextIndex = 0;
      const runWorker = async (): Promise<void> => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= images.length) return;
          results[index] = await this.describeImageForBlindModel(images[index]!, focus, batchController.signal);
        }
      };
      const workerCount = Math.min(CAPTIONS_CONCURRENCY, images.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
      clearTimeout(timer);
      disposeLink();
    }
    return results;
  }

  /**
   * Tool-result image stub (plan §3): reserves refs, then appends one stub
   * line per image to the outcome's modelText. No ask() call — owner
   * decision: only user-attached images get a bootstrap overview caption.
   * Ref reservation itself is gated on `recognizer` being wired at all
   * (independent of the current model's sightedness, plan §2 "assigned
   * ALWAYS"); the stub text is gated separately on blindWithRecognizer().
   */
  private async annotateToolResultImages(outcome: ToolCallOutcome): Promise<ToolCallOutcome> {
    const images = outcome.result?.images;
    if (images === undefined || images.length === 0 || this.config.recognizer === undefined) {
      return outcome;
    }
    const stamped = await this.stampImageRefs(images);
    const nextResult = { ...outcome.result!, images: stamped };
    if (!this.blindWithRecognizer()) {
      return { ...outcome, result: nextResult };
    }
    const stubs = stamped.map((image) =>
      formatImageStub({
        ref: image.ref!,
        mediaType: image.mediaType,
        data: image.data,
        dimensions: imageDimensions(Buffer.from(image.data, "base64")),
        sourcePath: image.sourcePath,
      }),
    );
    return { ...outcome, result: nextResult, modelText: [outcome.modelText, ...stubs].join("\n") };
  }

  async *runTurn(
    userInput: string,
    options?: {
      signal?: AbortSignal;
      mode?: PermissionMode;
      attachments?: ImageAttachment[];
      /** Ephemeral context added to this turn's system prompt, never history. */
      systemContext?: string;
      /** slice 2: stamps the appended user HistoryItem's `origin` (host-injected, not human-typed). See HistoryItem.origin's doc. */
      origin?: "system";
      /** outer turn UUID stamp threaded onto every HistoryItem this turn appends (see runTurnInner's own doc). */
      turnId?: string;
    },
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const tap = this.config.eventTap;
    if (tap === undefined) {
      yield* this.runTurnInner(userInput, options);
      return;
    }
    for await (const event of this.runTurnInner(userInput, options)) {
      try {
        tap(event);
      } catch {
        // An observer must never break the loop (slice 6.6 eventTap contract).
      }
      yield event;
    }
  }

  /**
   * Resume an already-balanced conversation after a host relocation. Unlike
   * runTurn, this does not run UserPromptSubmit hooks and does not append a
   * synthetic user message; the first model request sees the persisted history
   * exactly as the prior host segment left it.
   */
  async *continueTurn(
    options?: { signal?: AbortSignal; mode?: PermissionMode; turnId?: string },
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const tap = this.config.eventTap;
    if (tap === undefined) {
      yield* this.runTurnInner(undefined, options);
      return;
    }
    for await (const event of this.runTurnInner(undefined, options)) {
      try {
        tap(event);
      } catch {
        // An observer must never break the resumed loop segment.
      }
      yield event;
    }
  }

  /**
   * (rework): schedules `text` for injection between
   * the current turn's steps, at the single legal seam (all of step N's tool
   * results appended, loop continuing). Returns false when no turn is
   * running — callers must not queue in that state (the frame could never
   * land). FIFO by contract (4110 rework, Opus review defect 1): every send
   * during a step lands in send order — nothing is overwritten, nothing is
   * dropped; several sends within one step are all delivered at the seam as
   * separate appended frames + `user_injected` events, in order.
   */
  queueInjection(text: string, onDelivered?: (step: number) => void): boolean {
    if (!this.turnActive) {
      return false;
    }
    this.injectionQueue.push({ text, ...(onDelivered !== undefined ? { onDelivered } : {}) });
    return true;
  }

  /**
   * (rework): drains every still-pending injection
   * frame WITHOUT appending (the turn ended before its seam could flush —
   * sentinel exit, cancel, error, transition, ceiling or deadline refusal)
   * and reports each waiter with `onDelivered(-1)` in send order. The
   * engine layer turns each -1 into an honest rejection; the UI layer
   * re-queues the text for the NEXT turn: an undelivered steer is NEVER
   * lost. Idempotent by construction (the queue is spliced empty).
   */
  takeUndeliveredInjections(): { text: string }[] {
    const frames = this.injectionQueue.splice(0);
    for (const frame of frames) {
      frame.onDelivered?.(-1);
    }
    return frames;
  }

  /** true exactly while a turn generator of this loop is active. */
  hasActiveTurn(): boolean {
    return this.turnActive;
  }

  private async *runTurnInner(
    userInput: string | undefined,
    options?: {
      signal?: AbortSignal;
      mode?: PermissionMode;
      attachments?: ImageAttachment[];
      systemContext?: string;
      origin?: "system";
      /**
       * causal stamps (optional, presentation-only): the HOST-OWNED
       * outer turn UUID this run belongs to. When present, every HistoryItem
       * this run appends is stamped with it plus the item's inner step
       * ordinal (user frame = 0, assistant/tool = the emitting step's
       * `turn_start.turn`, including cancelled stragglers). Absent (CLI,
       * foreign engines, subagent children — every pre-117 caller) leaves
       * every append byte-identical to before.
       */
      turnId?: string;
    },
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const signal = options?.signal;
    const maxTurns = this.config.maxTurns;
    const deadlineAt = this.config.deadlineAt;
    const turnId = options?.turnId;

    // the turn is active for the WHOLE generator
    // lifetime (cleared in the finally below) — queueInjection's honest gate.
    this.turnActive = true;

    // Pre-aborted: end immediately, before hooks or any model call.
    if (signal?.aborted) {
      yield* this.emitLoopEnd("cancelled", 0, signal);
      return;
    }

    // UserPromptSubmit hooks (design §2.10) run BEFORE the user message is
    // written; their additionalContext is appended inside a structural tag.
    // runUserPromptSubmit is fail-open for hook failures and only throws on an
    // external abort — treat that as a clean cancel.
    // Pre-turn history snapshot for lazy checkpointing, before a normal turn's
    // user frame is appended. A continuation has no new frame, so this is also
    // exactly the persisted pre-resume history.
    const preTurnItems = this.config.checkpoints !== undefined ? [...this.history.items] : [];
    // GitHub #36: the compaction boundary belongs to THIS moment, not to the
    // lazy capture below — an auto compaction of this same turn records its
    // outcome after the snapshot but before the first write-effect tool.
    const preTurnErrorIds = this.config.checkpoints !== undefined ? await this.config.turnErrorBoundary?.() : undefined;
    const preTurnCompactionSeq = this.config.checkpoints !== undefined ? this.config.compactionBoundary?.() : undefined;

    let turnStartItemId: string | undefined;
    if (userInput !== undefined) {
      let promptText = userInput;
      try {
        const submitted = await this.config.hooks.runUserPromptSubmit(
          { prompt: userInput },
          { signal },
        );
        if (submitted.additionalContext) {
          promptText = `${userInput}\n<hook-context>\n${submitted.additionalContext}\n</hook-context>`;
        }
      } catch {
        yield* this.emitLoopEnd("cancelled", 0, signal);
        return;
      }

      // Vision fallback (plan §2/§3, slice B1): ref reservation is
      // unconditional whenever the wiring supplied `recognizer` at all —
      // independent of the CURRENT model's sightedness, so a later live
      // model/recognizer switch never finds an un-numbered image from
      // earlier in this session. The stub + overview caption text is a
      // SEPARATE, narrower gate (blind model AND a configured endpoint).
      // `config.recognizer === undefined` (every pre-feature caller/test)
      // takes neither branch, keeping this byte-identical to before.
      let attachments = options?.attachments;
      if (attachments !== undefined && attachments.length > 0 && this.config.recognizer !== undefined) {
        attachments = await this.stampImageRefs(attachments);
        if (this.blindWithRecognizer()) {
          const notes = await this.describeImagesForBlindModel(attachments, userInput, signal);
          promptText = `${promptText}\n\n${notes.join("\n\n")}`;
        }
      }

      turnStartItemId = this.history.append(
        {
          role: "user",
          content: promptText,
          ...(attachments?.length ? { images: attachments } : {}),
        },
        { origin: options?.origin, ...(turnId !== undefined ? { turnId, step: 0 } : {}) },
      ).id;
    }

    const foregroundRuns = new ForegroundRuns();
    const cancelForeground = () => foregroundRuns.close(signal?.reason);
    signal?.addEventListener("abort", cancelForeground, { once: true });
    if (signal?.aborted) cancelForeground();

    // Two sanctioned mid-turn mode mutations exist: (1) a broker-approved
    // ExitPlanMode advancing plan -> planExitMode (design slice-4.3-cut.md
    // §2.3), applied via the PlanModeControl mutation below rather than by
    // re-reading config; (2) the user-initiated setMode() which
    // reaches this same running turn via activeDispatchCtx. The mode is read
    // HERE — after the UserPromptSubmit await above, not at generator entry —
    // and consumed by the context literal below in the same synchronous
    // stretch as the activeDispatchCtx publish, so a setMode() landing during
    // the hook await lands in config.mode and this read picks it up
    // (ARBITRATION-S3-W1 D-S3-16: reading it before the await silently
    // reverted a user's mid-turn switch for the whole turn). No await may be
    // introduced between this line and the publish.
    const mode = options?.mode ?? this.config.mode;
    const config = this.config;

    let admittedSubagents = 0;
    const dispatchCtx: DispatchContext = {
      admitSubagent: () => admittedSubagents < 4 ? (++admittedSubagents, true) : false,
      foregroundRuns,
      registry: this.config.registry,
      hooks: this.config.hooks,
      permissionEngine: this.config.permissionEngine,
      permissionBroker: this.config.permissionBroker,
      mode,
      get orchestrate() { return config.orchestrate; },
      ports: this.config.ports,
      cwd: this.config.cwd,
      subagents: this.config.subagents,
      sessionPeers: this.config.sessionPeers,
      sessionSubagents: this.config.sessionSubagents,
      skills: this.config.skills,
      workflows: this.config.workflows,
      tasks: this.config.tasks,
      lsp: this.config.lsp,
      media: this.config.media,
      // Vision-fallback image lookup (plan §2, slice B1): a closure
      // over THIS history, resolved live on every call — never a snapshot —
      // so a ref cleared by a LATER compaction correctly reads back
      // undefined. Present whenever the wiring supplied `recognizer` at
      // all, mirroring `media` above; InspectImage (slice B2) is the actual
      // gate on whether anyone ever calls it.
      images: this.config.recognizer !== undefined ? { resolve: (ref) => this.resolveImageRef(ref) } : undefined,
      worktrees: this.config.worktrees,
      preview: this.config.preview,
      artifacts: this.config.artifacts,
    };
    // the optional ask-zone classifier rides the dispatch context
    // as a plain assignment (the prologue guard forbids spreads in this stretch).
    // The user context is a thunk over the live history, read at ask time, and
    // carries human turns only (recentUserTurns). a config-supplied
    // thunk (a child's inherited ROOT thunk) wins over deriving from this loop's
    // own history — a child's "user" messages are the parent model's prompts.
    const askClassifierConfig = this.config.askClassifier;
    if (askClassifierConfig !== undefined) {
      // Memoized on the loop (plain field reads only — the prologue guard
      // forbids calls in this stretch).
      const inheritedUserContext = askClassifierConfig.userContext ?? this.rootUserContext;
      dispatchCtx.askClassifier = {
        classifier: askClassifierConfig.classifier,
        timeoutMs: askClassifierConfig.timeoutMs,
        userContext:
          inheritedUserContext ??
          (this.rootUserContext = () =>
            recentUserTurns(this.history.items, ASK_CLASSIFIER_USER_TURNS, ASK_CLASSIFIER_USER_TURN_MAX_CHARS)),
      };
    }

    // Plan-mode exit arc (design slice-4.3-cut.md §2.3): built ONLY when the
    // wiring opted in via planExitMode. exitPlan is ONE of the two sanctioned
    // mid-turn mode mutations (the other is the user-initiated setMode(),
    // it advances dispatchCtx.mode (so later tool calls THIS turn
    // gate under the target) and config.mode (so later turns and lazily-spawned
    // children inherit it), then notifies the client. When planExitMode is unset
    // this block does not run, so dispatchCtx.planMode stays absent and the turn
    // is byte-identical to a pre-4.3 turn.
    if (this.config.planExitMode !== undefined) {
      dispatchCtx.planMode = {
        currentMode: () => dispatchCtx.mode,
        exitPlan: () => {
          if (dispatchCtx.mode !== "plan") {
            return null;
          }
          const target = this.config.planExitMode!;
          dispatchCtx.mode = target;
          this.config.mode = target;
          this.config.onModeChange?.(target);
          return target;
        },
      };
    }

    // Auto-checkpoint arc (design slice-4.7-cut.md §2.4): built ONLY when the

    // batch (Agent is concurrentSafe, so two Agent calls of one step run at once)
    // awaits ONE in-flight capture rather than spawning a second. `announced`
    // makes only the first ensure() this turn carry the result to the emitter;
    // any later write-effect tool of the same turn gets null. When checkpoints is
    // unset this block does not run, dispatchCtx.checkpoint stays absent, and the
    // turn is byte-identical to a pre-4.7 turn.
    if (this.config.checkpoints !== undefined) {
      const capturer = this.config.checkpoints;
      let pending: Promise<CheckpointCaptureResult> | null = null;
      let announced = false;
      dispatchCtx.checkpoint = {
        ensure: async () => {
          pending ??= capturer.capture({
            userInput: userInput ?? "",
            historySnapshot: preTurnItems,
            ...(preTurnErrorIds !== undefined ? { turnErrorIds: preTurnErrorIds } : {}),
            ...(preTurnCompactionSeq !== undefined ? { compactionSeq: preTurnCompactionSeq } : {}),
          });
          const result = await pending;
          if (announced) return null;
          announced = true;
          return result;
        },
      };
    }

    // Published in the same synchronous stretch as the mode read above — no
    // await between them (ARBITRATION-S3-W1 D-S3-16).
    this.activeDispatchCtx = dispatchCtx;
    try {
      let turn = 0;
      let foregroundParkRounds = 0;
      let lengthContinueRounds = 0;
      for (;;) {
        if (signal?.aborted) {
          yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
          return;
        }

        turn += 1;
        yield { type: "turn_start", turn };

        // Budget exhaustion, two kinds — and since they exit
        // differently. Both are checked here — after turn_start, before
        // compaction and the model step — so a turn already in flight finishes
        // its tool dispatch and no tool_call is left unanswered.
        //
        // The wall-clock deadline stays a WALL the ladder never extends (spec
        // p.8): the budget it guards is time already spent, and for a child it
        // is what the parent is waiting on. It remains a COOPERATIVE exit
        // sharing the turn cap's loop_end on purpose: aborting the turn signal
        // on a timer would report `cancelled` (indistinguishable from a user
        // cancel) and would leave the history mid-turn.
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          yield* this.emitLoopEnd("max_turns", turn - 1, signal, turnId, turn - 1 >= 1 ? turn - 1 : undefined);
          return;
        }

        // The turn cap, by contrast, is a DECISION POINT: one structured verdict
        // (loop/ceiling.ts) decides whether this run earns a smaller-than-last
        // extension. Every refusal path — ladder disabled, rounds spent, no
        // successful tool call in the round, no grant budget left, no window,
        // an unreadable verdict — falls through to the same loop_end the cap
        // produced before the slice.
        if (maxTurns !== undefined && turn > maxTurns + this.ceilingGrantedTurns && this.config.ceiling?.supervisedRoot?.() !== true) {
          const ceiling = yield* this.tryCeilingGrant(maxTurns, signal, turn - 1);
          if (ceiling !== "granted") {
            yield* this.emitLoopEnd(
              "max_turns",
              turn - 1,
              signal,
              turnId,
              turn - 1 >= 1 ? turn - 1 : undefined,
              ceiling === "done",
            );
            return;
          }
        }

        // Compaction at iteration start (design §2.6): microcompact first, then
        // token-pressure LLM auto-compaction. The turn signal is linked so Stop
        // during compaction cancels cleanly and leaves the history untouched.
        const micro = this.context.maybeMicrocompact(turnId, turnStartItemId);
        if (micro) {
          yield {
            type: "microcompact",
            clearedToolResults: micro.clearedToolResults,
            savedTokens: micro.savedTokens,
          };
        }
        const pressure = this.context.autoCompactionPressure();
        if (pressure) {
          const compacted = yield* this.runCompactionCycle("auto", signal, pressure);
          // Repeated compaction failures under pressure would otherwise retry
          // every turn while the context keeps growing past the window. Once
          // the breaker has tripped, stop the turn with a diagnosable error
          // instead of running until the provider rejects an overflowed
          // request (rendered from `safe`, never the raw error).
          if (compacted === false && this.context.breakerTripped()) {
            yield* this.stopForTrippedBreaker(turn, signal, turnId);
            return;
          }
        }
        if (signal?.aborted) {
          yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
          return;
        }
        // A tripped breaker disables shouldAutoCompact() for the rest of the
        // session, so the block above can never fire again — a user who keeps
        // prompting would otherwise grow the history silently until the
        // provider rejects an overflowed request (the original endgame shape,
        // re-entered with no second stop). Re-stop while still at/above the
        // compaction threshold; microcompact ran first, so a turn it relieved
        // below the threshold still proceeds.
        if (
          this.context.breakerTripped() &&
          this.context.estimate().tokens >= compactThresholdTokens(this.context.getBudgetConfig())
        ) {
          yield* this.stopForTrippedBreaker(turn, signal, turnId);
          return;
        }

        // the injection seam. Placed AFTER every exit
        // gate of this iteration (cancel, wall-clock deadline, turn ceiling,
        // compaction-cancel) and immediately before the model request, so a
        // flushed frame is ALWAYS carried by the very next streamText call: a
        // frame is either in history AND in front of the model, or still in
        // the queue — never both "appended" and "undelivered" (an exit right
        // after a flush would otherwise leave it in history while the UI
        // re-queues it — a double send). The previous step's tool results are
        // all appended by now, so no tool_call/result pair is split. FIFO:
        // every frame queued so far is appended in send order, one
        // `user_injected` each; `step` is the ordinal of the step whose results
        // precede the frame (`turn - 1`; 0 = before the first model step). The
        // frame carries the outer turnId and keeps `origin` off — a steer is
        // human-typed input, not a system report.
        const injections = this.injectionQueue.splice(0);
        for (const injection of injections) {
          const afterStep = turn - 1;
          this.history.append(
            { role: "user", content: injection.text },
            ...(turnId !== undefined ? [{ turnId, step: afterStep }] as const : []),
          );
          yield { type: "user_injected", step: afterStep, text: injection.text };
          injection.onDelivered?.(afterStep);
        }

        const textParts: string[] = [];
        const toolCalls: ProposedToolCall[] = [];
        const reasoningCapture = new ReasoningCapture();
        let finishReason: FinishReason = "unknown";
        let usage: TokenUsage = {};
        let streamErrored = false;
        let sawFinish = false;
        // Terminal-retry metadata counters (W7b): attemptsMade counts
        // stream_retry events seen THIS TURN, and hadModelOutput records whether any
        // model output reached the consumer this turn. Unlike the content
        // accumulators below, NEITHER is reset on stream_retry — a retry increments
        // attemptsMade, and once output was delivered hadModelOutput stays true
        // across the retry (W7b-FIX #3: the stall retry may fire after output).
        let attemptsMade = 0;
        let maxAttempts: number | undefined;
        let hadModelOutput = false;
        let replayBlocked = false;

        // Degenerate-generation guard: a per-turn AbortController
        // separate from the caller's own `signal` — linked FROM it, never
        // reused directly — so cutting a degenerate loop never gets
        // misclassified as a user cancellation by the `signal?.aborted`
        // checks below (loop_end must read "completed", not "cancelled").
        // Linking preserves the existing Stop-button path: a real caller
        // abort still propagates down into turnAbort and, from there, into
        // the provider's own attemptController (model-port.ts). Disposed in
        // the `finally` below on every exit from this turn's model step.
        const turnAbort = new AbortController();
        const disposeTurnAbortLink = signal ? linkAbortSignal(signal, turnAbort) : () => {};
        const degenerationGuardEnabled = this.config.degenerationGuard?.enabled !== false;
        const textDegenerationDetector = new DegenerationDetector();
        const reasoningDegenerationDetector = new DegenerationDetector();
        let degenerationVerdict: { channel: "text" | "reasoning"; period: number; repeats: number } | null = null;

        try {
          try {
            const modelRequest = {
              system: appendSystemContext(this.config.systemPrompt, options?.systemContext),
              messages: this.history.toModelMessages(),
              tools: toToolDeclarations(this.config.registry).filter((tool) => !this.config.orchestrate || tool.name !== "ExitPlanMode"),
              maxOutputTokens: this.config.maxOutputTokens,
              reasoningEffort: this.config.reasoningEffort,
              abortSignal: turnAbort.signal,
              ...(this.config.discardPartialOutputOnRetry ? { discardablePartialOutput: true } : {}),
            };
            const stream = this.config.modelPort.streamText({ ...modelRequest, contextWindowTokens: this.context.getBudgetConfig().contextWindowTokens });
            for await (const event of stream) {
              if (event.type === "reasoning_replay_metadata") {
                reasoningCapture.observe(event);
                continue;
              }
              if (event.type === "error") {
                const { retry, safe } = buildErrorMetadata(event.error, attemptsMade, maxAttempts, hadModelOutput, replayBlocked);
                yield { ...event, retry, safe };
              } else {
                yield event;
              }
              if (blocksAutomaticReplay(event, this.config.discardPartialOutputOnRetry === true)) replayBlocked = true;
              if (isModelOutputEvent(event)) {
                hadModelOutput = true;
              }
              reasoningCapture.observe(event);
              switch (event.type) {
                case "text_delta": {
                  textParts.push(event.text);
                  if (degenerationGuardEnabled) {
                    const verdict = textDegenerationDetector.feed(event.text);
                    // Supervised-root exemption checked LIVE at the moment of
                    // the verdict, not cached — same predicate and the same
                    // reasoning as the turn-ceiling ladder (agent-loop.ts
                    // `effectiveMaxTurns` check above): a human watching the
                    // screen can press Stop, so the guard stays fully inert
                    // (no abort, no event) rather than acting for them.
                    if (verdict && this.config.ceiling?.supervisedRoot?.() !== true) {
                      degenerationVerdict = { channel: "text", period: verdict.period, repeats: verdict.repeats };
                    }
                  }
                  break;
                }
                case "reasoning_delta": {
                  if (degenerationGuardEnabled) {
                    const verdict = reasoningDegenerationDetector.feed(event.text);
                    if (verdict && this.config.ceiling?.supervisedRoot?.() !== true) {
                      degenerationVerdict = {
                        channel: "reasoning",
                        period: verdict.period,
                        repeats: verdict.repeats,
                      };
                    }
                  }
                  break;
                }
                case "tool_call":
                  toolCalls.push(event.toolCall);
                  break;
                case "finish":
                  finishReason = event.finishReason;
                  usage = event.usage;
                  sawFinish = event.finishReason !== "error";
                  break;
                case "error":
                  streamErrored = true;
                  break;
                case "stream_retry":
                  replayBlocked = false;
                  attemptsMade += 1;
                  maxAttempts = event.maxAttempts;
                  // Observability remains cumulative; only attempt-local content
                  // and detectors are cleared before the replay.
                  textParts.length = 0;
                  toolCalls.length = 0;
                  reasoningCapture.reset();
                  finishReason = "unknown";
                  usage = {};
                  streamErrored = false;
                  sawFinish = false;
                  // The replayed attempt repeats the same content from scratch, so
                  // without this a genuinely healthy retry would look to the
                  // detector like a 2x (soon 3x) tandem repeat of itself and
                  // false-positive (plan §8).
                  textDegenerationDetector.reset();
                  reasoningDegenerationDetector.reset();
                  break;
                default:
                  break;
              }
              if (degenerationVerdict) {
                // Abort BEFORE break: breaking alone does not stop the paid
                // HTTP request (the port's generator finally only disposes the
                // abort-signal LINK, model-port.ts) — the signal itself must
                // fire so the provider stream actually stops being consumed.
                turnAbort.abort("degenerate-generation-loop");
                break;
              }
            }
            if (degenerationVerdict) {
              // The step proposed while mid-loop is not trustworthy — discard
              // it rather than dispatch a tool call the model never finished
              // reasoning its way to (plan §3).
              toolCalls.length = 0;
              finishReason = "degenerate";
              yield {
                type: "degeneration",
                channel: degenerationVerdict.channel,
                period: degenerationVerdict.period,
                repeats: degenerationVerdict.repeats,
                turn,
              };
            }
          } catch (error) {
            // The stream iterator threw. An abort is a clean cancellation; anything
            // else is an unrecoverable stream error — surfaced as an {type:"error"}
            // event (transcript block / CLI line / host log) before loop_end so the
            // real provider failure is diagnosable (DoD-c), never swallowed.
            if (signal?.aborted) {
              yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
            } else {
              const { retry, safe } = buildErrorMetadata(error, attemptsMade, maxAttempts, hadModelOutput, replayBlocked);
              yield { type: "error", error, retry, safe };
              // The consumer may abort while paused on the yielded error event
              // (before this generator resumes) — re-check so a synchronous
              // abort there still ends the loop as "cancelled", not "error".
              if (signal?.aborted) {
                yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
              } else {
                yield* this.emitLoopEnd("error", turn, signal, turnId, turn);
              }
            }
            return;
          }
        } finally {
          disposeTurnAbortLink();
        }

        const factualCompaction = this.config.modelPort
          .reasoningReplaySource?.(this.config.reasoningEffort)?.replayFactual === true;
        if (signal?.aborted && (!sawFinish || !factualCompaction)) {
          yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
          return;
        }

        // Fail-closed at the RIGHT granularity: a mid-stream error event
        // is fatal only when the step's finish never arrived (usage/stop_reason
        // lost — the assistant frame is not trustworthy). When finish WAS received
        // the frame is complete; the error (already re-yielded above as a visible
        // event) is a provider artifact — the turn continues instead of dying.
        // A synthetic SDK finish with finishReason "error" does not count as a real finish.
        //
        // (codex review finding): `!degenerationVerdict` is REQUIRED
        // here, not cosmetic. The guard's own cutoff never produces a real
        // `finish` either (the stream is aborted mid-attempt), so an attempt
        // that saw a forgiven `error` event BEFORE the loop started would
        // otherwise satisfy `streamErrored && !sawFinish` and get misreported
        // as loop_end "error" — losing the more precise diagnosis. Degeneration
        // wins: it is the guard's OWN classification of why the stream ended,
        // and the error (still visible upstream, never swallowed) was already
        // being forgiven by construction before the loop was even noticed.
        if (streamErrored && !sawFinish && !degenerationVerdict) {
          yield* this.emitLoopEnd("error", turn, signal, turnId, turn);
          return;
        }

        // Record provider usage against the pre-assistant history so its input
        // count anchors the delta correctly (design §2.5), then append the
        // assistant message and report context_usage.
        this.context.noteUsage(usage);
        let assistantParts = degenerationVerdict
          ? buildAssistantParts(textParts.join(""), toolCalls)
          : reasoningCapture.weave(buildAssistantParts(textParts.join(""), toolCalls));
        let reasoningCompactorStatus: "failed" | "cancelled" | undefined;
        let reasoningCompactorUsage: TokenUsage[] = [];
        try {
          if (signal?.aborted) throw signal.reason;
          if (this.config.modelPort.compactReasoning !== undefined) {
            assistantParts = await this.config.modelPort.compactReasoning(assistantParts, signal);
          }
          reasoningCompactorUsage = assistantParts.flatMap(part =>
            // Empty usage marks reasoning replayed without a compactor call.
            part.type === "reasoning" && part.factualSummary !== undefined &&
            Object.keys(part.factualSummary.usage).length > 0
              ? [part.factualSummary.usage] : [],
          );
        } catch (error) {
          // A completed response must survive compactor failure, including cancellation.
          reasoningCompactorStatus = signal?.aborted ? "cancelled" : "failed";
          if (error instanceof ReasoningCompactionError) {
            if (error.usage !== undefined) reasoningCompactorUsage = [error.usage];
            if (!signal?.aborted && factualCompaction && error.fallback !== undefined) assistantParts = error.fallback;
          }
        }
        if (assistantParts.length > 0) this.history.append(
          {
            role: "assistant",
            // A degenerate step's reasoning is a loop, not worth replaying.
            content: assistantParts,
          },
          ...(turnId !== undefined ? [{ turnId, step: turn }] as const : []),
        );
        const usageEstimate = this.context.estimate();
        yield {
          type: "context_usage",
          ...(reasoningCompactorUsage.length > 0 ? { reasoningCompactorUsage } : {}),
          ...(reasoningCompactorStatus !== undefined ? { reasoningCompactorStatus } : {}),
          estimatedTokens: usageEstimate.tokens,
          budgetTokens: this.budgetTokens,
          source: usageEstimate.source,
        };

        if (signal?.aborted) {
          yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
          return;
        }

        // Sentinel: a step with no proposed tool calls ends the loop.
        if (toolCalls.length === 0) {
          yield { type: "turn_end", turn, finishReason };
          if (signal?.aborted) {
            yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
            return;
          }
          // A step cut by the output-token ceiling did not choose to stop; give
          // the model a bounded chance to finish instead of ending the turn.
          if (finishReason === "length" && lengthContinueRounds < 2) {
            lengthContinueRounds += 1;
            this.history.append(
              { role: "user", content: LENGTH_CONTINUE_MESSAGE },
              { origin: "system", ...(turnId !== undefined ? { turnId, step: turn } : {}) },
            );
            continue;
          }
          if (foregroundRuns.hasLive) {
            if (foregroundParkRounds >= 3) {
              foregroundRuns.close("foreground wait limit reached");
              const message = "Foreground work did not finish within the turn's waiting limit and was cancelled.";
              yield { type: "error", error: new Error(message), safe: { code: "unknown", message } };
              yield* this.emitLoopEnd("error", turn, signal, turnId, turn);
              return;
            }
            foregroundParkRounds += 1;
            let frames;
            try { frames = await foregroundRuns.checkpoint(); } catch {
              yield* this.emitLoopEnd(signal?.aborted ? "cancelled" : "error", turn, signal, turnId, turn);
              return;
            }
            if (signal?.aborted) {
              yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
              return;
            }
            const message = foregroundRuns.hasLive
              ? "Foreground work is still owned by this turn. Inspect progress and join it before finishing: "
              : "Foreground work finished during the wait. Results: ";
            this.history.append({ role: "user", content: message + JSON.stringify(frames.map(boundForegroundJoin)) },
              { origin: "system", ...(turnId !== undefined ? { turnId, step: turn } : {}) });
            continue;
          }
          if (finishReason === "length") {
            const message = "The response was cut off by the output token limit after the continuation limit was reached.";
            yield { type: "error", error: new Error(message), safe: { code: "unknown", message } };
            yield* this.emitLoopEnd(signal?.aborted ? "cancelled" : "error", turn, signal, turnId, turn);
            return;
          }
          yield* this.emitLoopEnd("completed", turn, signal, turnId, turn);
          return;
        }

        lengthContinueRounds = 0;

        // Dispatch. Invalid calls (§2.9) never reach the scheduler: they get a
        // synthesized invalid_input outcome. Valid calls flow through
        // runToolBatches, which returns exactly one outcome per call (cancelled
        // included) in proposal order. Every outcome is appended before any exit.
        const outcomeById = new Map<string, ToolCallOutcome>();

        for (const call of toolCalls) {
          if (!call.invalid) {
            continue;
          }
          const outcome = synthesizeInvalidOutcome(call);
          outcomeById.set(call.id, outcome);
          yield { type: "tool_execution_start", toolCallId: call.id, toolName: call.name, input: {} };
          yield { type: "tool_result", outcome };
        }

        const validCalls = toolCalls.filter((call) => !call.invalid);
        if (validCalls.length > 0) {
          // Every parent call in this assistant message shares the same
          // durable write. A checked flush reports a write failure only once.
          let replHistoryFlush: Promise<void> | undefined;
          dispatchCtx.flushReplHistory = () => (replHistoryFlush ??= this.history.flushChecked());
          const batches = runToolBatches(dispatchCtx, validCalls, this.schedulerConfig, signal);
          let next = await batches.next();
          while (!next.done) {
            yield next.value;
            next = await batches.next();
          }
          for (const outcome of next.value) {
            outcomeById.set(outcome.toolCallId, outcome);
          }
        }

        // Append every result in PROPOSAL order (invariant: full pairing). The
        // ceiling ladder's per-round activity measure is counted on the same
        // pass: only `success` counts (§1.6) — denied, error,
        // timed_out, cancelled, invalid_input and max_turns are all outcomes in
        // which nothing was established, and a round of those earns no
        // extension.
        // feed the stale-plan reminder counter with the same
        // settled calls, then append the nudge (if due) to the LAST appended
        // tool result in history only — the yielded tool_result events keep the
        // original outcome text.
        if (this.todoReminder !== null) {
          for (const call of toolCalls) {
            const outcome = outcomeById.get(call.id);
            if (outcome) this.todoReminder.observe(call.name, outcome.status, isTodoMutation(call.name, call.input));
          }
          yield { type: "todo_reminder_state", ...this.todoReminder.snapshot() };
        }
        const todos = this.config.ports.todos as CorePorts["todos"] | undefined;
        const reminder = this.todoReminder?.take(() => todos?.read() ?? []) ?? null;
        let lastAppendedIdx = -1;
        toolCalls.forEach((call, idx) => {
          if (outcomeById.has(call.id)) lastAppendedIdx = idx;
        });
        for (const [idx, call] of toolCalls.entries()) {
          const outcome = outcomeById.get(call.id);
          if (outcome) {
            const annotated = await this.annotateToolResultImages(outcome);
            const forHistory =
              reminder !== null && idx === lastAppendedIdx
                ? { ...annotated, modelText: `${annotated.modelText}\n\n${reminder}` }
                : annotated;
            this.history.append(
              buildToolResultMessage(call, forHistory),
              ...(turnId !== undefined ? [{ turnId, step: turn }] as const : []),
            );
            const replMadeProgress = call.name === "REPL" && annotated.result?.presentation?.repl?.calls.some(
              nested => nested.status === "success" && isProductiveToolCall(nested.toolName, this.config.registry),
            );
            if (replMadeProgress) this.ceilingProductiveToolCalls += 1;
            if (annotated.status === "success") {
              this.ceilingSuccessfulToolCalls += 1;
              // only non-read-only successes count as PRODUCTIVE
              // progress, with one carve-out — a successful Agent/Workflow
              // DISPATCH counts too (follow-up: an orchestrator's
              // whole round can be nothing but dispatches). Unknown tools and
              // other readOnly tools fail closed inside the helper.
              if (isProductiveToolCall(call.name, this.config.registry)) {
                this.ceilingProductiveToolCalls += 1;
              }
              // checkpoint: a successful TodoWrite whose list
              // shrank counts as productive progress for the ROUND gate below
              // (TodoWrite is readOnly by design, so the check above does not
              // cover it). Counting, not gating, happens here.
              const todoCount = todoWriteCount(annotated);
              if (todoCount !== undefined) {
                if (this.ceilingTodoCount !== undefined && todoCount < this.ceilingTodoCount) {
                  this.ceilingProductiveToolCalls += 1;
                }
                this.ceilingTodoCount = todoCount;
              }
            }
          }
        }

        const transition = toolCalls
          .map((call) => outcomeById.get(call.id))
          .find(
            (outcome) =>
              outcome?.status === "success" &&
              outcome.result?.ok === true &&
              outcome.result.control?.type === "workspace_transition",
          )?.result?.control?.transition;

        if (transition !== undefined) {
          yield { type: "turn_end", turn, finishReason };
          yield { type: "workspace_transition", transition };
          yield* this.emitLoopEnd("workspace_transition", turn, signal, turnId, turn);
          return;
        }

        // Cancellation mid-dispatch: history is now balanced (all outcomes written),
        // so this exit satisfies the no-dangling-tool_call invariant.
        if (signal?.aborted) {
          yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
          return;
        }

        yield { type: "turn_end", turn, finishReason };
      }
    } finally {
      signal?.removeEventListener("abort", cancelForeground);
      foregroundRuns.close();
      if (this.activeDispatchCtx === dispatchCtx) {
        this.activeDispatchCtx = null;
      }
      // (rework): the turn ends — frames still pending
      // in the injection queue die with it (never appended on an exit path:
      // the seam sits after every exit gate, so nothing is ever both appended
      // and reported undelivered); each waiter is told so via onDelivered(-1)
      // in send order and the host re-queues the text for the NEXT turn.
      // turnActive clears so queueInjection honestly reports false again.
      for (const frame of this.injectionQueue.splice(0)) {
        frame.onDelivered?.(-1);
      }
      this.turnActive = false;
    }
  }

  /**
   * One round of the turn-ceiling ladder (cut-1). Returns a tri-state
   * CeilingDecision: "granted" when a grant was issued (the effective cap is
   * raised and `ceiling_grant` has been emitted), "done" when the verdict was
   * a readable done:true declaration that the work is finished (event-free),
   * and "refused" when the ladder declined to extend the run — each refusal
   * emits exactly one `ceiling_refused` event immediately before the paired
   * `loop_end`, so consumers can tell "asked and was told no" (and why) apart
   * from the plain turn cap the caller's `loop_end`/`max_turns` already
   * reports.
   *
   * The cheap gates run BEFORE the model call: a ladder that spends a call to
   * discover it had no round, no successful tool call or no grant budget left
   * would bill the user for a decision it could not act on either way.
   */
  private async *tryCeilingGrant(
    maxTurns: number,
    signal: AbortSignal | undefined,
    turn: number,
  ): AsyncGenerator<AgentEvent, CeilingDecision, unknown> {
    const config = this.config.ceiling;
    // adaptive mode swaps the progress measure (productive, not
    // any-success) and the grant math (progress-scaled, not decreasing); every
    // other gate, clamp and refusal path below is shared with the ladder.
    const adaptive = config?.adaptive === true;
    const round = this.ceilingRounds + 1;
    if (config?.enabled === false) {
      yield { type: "ceiling_refused", reason: "ladder_disabled", turn, round };
      return "refused";
    }
    if (this.ceilingRounds >= MAX_CEILING_ROUNDS) {
      yield { type: "ceiling_refused", reason: "rounds_exhausted", turn, round };
      return "refused";
    }
    // Round 1 gates on the verdict alone: "at least one successful tool call
    // since the previous ceiling" has no previous ceiling to measure from, and
    // requiring it would make the ladder unreachable for a run that spent its
    // whole budget on a single long-running dispatch (§1.5).
    //
    // the cheap gate KEEPS the any-success measure in adaptive
    // mode too — a read-only round is not a priori disqualifying, because the
    // decision it is about to buy can still honestly report done:true. The
    // PRODUCTIVE judgment happens at the verdict itself: a readable
    // continuation request from a round with zero productive calls refuses as
    // "stalled" (below), which is the distinction asked for.
    if (round >= 2 && this.ceilingSuccessfulToolCalls <= 0) {
      yield { type: "ceiling_refused", reason: "no_successful_tool_calls", turn, round };
      return "refused";
    }
    const grant = ceilingGrant(round, maxTurns, this.ceilingGrantedTurns, config, adaptive);
    if (grant <= 0) {
      yield { type: "ceiling_refused", reason: "grant_budget_exhausted", turn, round };
      return "refused";
    }
    const windowMs = ceilingWindowMs(config, Date.now());
    if (windowMs === null) {
      yield { type: "ceiling_refused", reason: "window_collapsed", turn, round };
      return "refused";
    }

    const verdict = await requestCeilingVerdict({
      modelPort: this.config.modelPort,
      system: this.config.systemPrompt,
      // Read-only: the instruction lives in the decision request alone, so the
      // transcript this run continues with is the one the loop already built.
      messages: this.history.toModelMessages(),
      maxOutputTokens: this.config.maxOutputTokens,
      reasoningEffort: this.config.reasoningEffort,
      round,
      maxRounds: MAX_CEILING_ROUNDS,
      previousRemaining: this.ceilingPreviousRemaining,
      ...(adaptive ? { adaptive: true } : {}),
      windowMs,
      signal,
    });
    if (verdict === null) {
      yield { type: "ceiling_refused", reason: "unreadable_verdict", turn, round };
      return "refused";
    }
    if (verdict.done) {
      return "done";
    }
    if (
      !acceptCeilingVerdict({
        verdict,
        round,
        previousRemaining: this.ceilingPreviousRemaining,
        successfulToolCalls: this.ceilingSuccessfulToolCalls,
        ...(adaptive
          ? { productiveToolCalls: this.ceilingProductiveToolCalls, adaptive: true }
          : {}),
      })
    ) {
      // in adaptive mode a readable verdict rejected SOLELY
      // because the round produced no productive work is a STALL, not a bad
      // verdict — the budget was not too small, the run just was not doing
      // anything with it. Any other rejection (round 3's missing nextAction,
      // an empty remaining list, ...) stays verdict_rejected.
      // Only round 2+ gates on productive progress, and an empty remaining
      // list is a bad verdict whatever the counters say — neither is a stall.
      const stalled = adaptive && round >= 2 && verdict.remaining.length > 0 && this.ceilingProductiveToolCalls <= 0;
      yield {
        type: "ceiling_refused",
        reason: stalled ? "stalled" : "verdict_rejected",
        turn,
        round,
      };
      return "refused";
    }

    this.ceilingRounds = round;
    this.ceilingGrantedTurns += grant;
    this.ceilingPreviousRemaining = verdict.remaining.length;
    // The grant event reports the counters of the round JUST SPENT — capture
    // them before the resets below make the per-round lifecycle visible.
    const roundSuccessfulToolCalls = this.ceilingSuccessfulToolCalls;
    const roundProductiveToolCalls = this.ceilingProductiveToolCalls;
    // "Successful tool call" is measured PER ROUND: the counter restarts with
    // the turns this grant just bought. The productive counter restarts with
    // it (same round, same lifecycle).
    this.ceilingSuccessfulToolCalls = 0;
    this.ceilingProductiveToolCalls = 0;
    yield {
      type: "ceiling_grant",
      round,
      granted: grant,
      totalGranted: this.ceilingGrantedTurns,
      remaining: [...verdict.remaining],
      ...(verdict.nextAction !== undefined ? { nextAction: verdict.nextAction } : {}),
      // which grant path produced this round, plus the round's
      // own activity measures (successful vs productive). Additive-optional
      // fields — the wire envelope and legacy consumers ignore them.
      ...(adaptive ? { mode: "adaptive" as const } : { mode: "ladder" as const }),
      progress: {
        successfulToolCalls: roundSuccessfulToolCalls,
        productiveToolCalls: roundProductiveToolCalls,
      },
    };
    return "granted";
  }

  /**
   * Manual compaction (the CLI's `/compact`, the desktop's Compact row): runs
   * the SAME compaction machinery as the auto path (context.runCompaction; the
   * ContextManager itself is unchanged) but bypasses shouldAutoCompact
   * entirely — it does not consult the threshold or the auto-compact circuit
   * breaker, so a manual compaction still reaches the model even right after
   * the breaker has tripped. A successful manual compaction resets the
   * breaker's failure counter (runCompaction's own success path), so it also
   * "heals" auto-compaction for the rest of the session.
   *
   * Event sequence: compaction_start, compaction_end, and — only when the
   * compaction succeeded — the post-swap context_usage (see compactNowInner).
   */
  async *compactNow(opts?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent, void, unknown> {
    const tap = this.config.eventTap;
    if (tap === undefined) {
      yield* this.compactNowInner(opts);
      return;
    }
    for await (const event of this.compactNowInner(opts)) {
      try {
        tap(event);
      } catch {
        // An observer must never break the loop (slice 6.6 eventTap contract).
      }
      yield event;
    }
  }

  private async *compactNowInner(opts?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent, void, unknown> {
    const ok = yield* this.runCompactionCycle("manual", opts?.signal);
    if (!ok) {
      // A failed/skipped cycle left the history untouched, so the last reported
      // reading still holds — reporting it again would be noise.
      return;
    }
    // The auto path reports the post-compaction context on the model step that
    // follows it inside the same turn; a manual compaction has no following
    // step, so the reading is reported here or not at all (a consumer
    // whose ctx meter is driven by context_usage — the desktop renderer — would
    // otherwise keep showing the pre-compaction number until the next turn).
    // runCompaction cleared the stale provider baseline before returning, so
    // this estimate is already the post-swap one (context/manager.ts).
    const estimate = this.context.estimate();
    yield {
      type: "context_usage",
      estimatedTokens: estimate.tokens,
      budgetTokens: this.budgetTokens,
      source: estimate.source,
    };
  }

  contextInfo(): ContextInfo {
    const estimate = this.context.estimate();
    const budget = this.context.getBudgetConfig();
    return {
      estimatedTokens: estimate.tokens,
      source: estimate.source,
      contextWindowTokens: budget.contextWindowTokens,
      outputReserveTokens: Math.min(budget.outputReserveTokens, Math.floor(budget.contextWindowTokens * MAX_OUTPUT_RESERVE_WINDOW_FRACTION)),
      effectiveWindowTokens: this.budgetTokens,
      compactThresholdTokens: compactThresholdTokens(budget),
      breakerTripped: this.context.breakerTripped(),
    };
  }

  /**
   * Per-category token breakdown for the ctx-meter hover popover (design
   * slice-P7.17-cut.md §2.1). Pure read: never touches history, the model, or
   * config.systemPromptComponents' base semantics (§2.1) — the tool registry
   * and system prompt are read live, so a late-connected MCP server or a
   * mid-turn call are both reflected/safe.
   */
  contextBreakdown(): ContextBreakdown {
    const rawMessagesTokens = this.history.totalTokenEstimate();

    const decls = toToolDeclarations(this.config.registry);
    const { systemTools, mcpTools } = splitToolDeclarationsByMcpPrefix(decls);
    const rawSystemToolsTokens = estimateToolDeclarationTokens(systemTools, this.tokenizer);
    const rawMcpToolsTokens = estimateToolDeclarationTokens(mcpTools, this.tokenizer);

    const fullPromptTokens = this.tokenizer.count(this.config.systemPrompt ?? "");
    const components = this.config.systemPromptComponents;
    let rawSkillsTokens = 0;
    let rawMetaTokens = 0;
    let rawSystemPromptTokens = fullPromptTokens;
    if (components !== undefined) {
      let componentsTotal = 0;
      for (const component of components) {
        const tokens = this.tokenizer.count(component.text);
        componentsTotal += tokens;
        if (component.kind === "skills") {
          rawSkillsTokens += tokens;
        } else {
          rawMetaTokens += tokens;
        }
      }
      // Subtraction, not a separate base string (design §2.1): the base is
      // whatever full systemPrompt tokens remain once every known component
      // is accounted for, clamped so concatenation drift never goes negative.
      rawSystemPromptTokens = Math.max(0, fullPromptTokens - componentsTotal);
    }

    const rawTotal =
      rawMessagesTokens + rawSystemToolsTokens + rawMcpToolsTokens + rawSkillsTokens + rawSystemPromptTokens + rawMetaTokens;

    // Provider-anchored total: the SAME field ContextInfo.estimatedTokens
    // reports (the number that drives the ctx-ring/headline), not an
    // independent re-sum of the categories below.
    const anchor = this.context.estimate().tokens;

    if (rawTotal === 0) {
      // No div-by-0 on an empty prompt with zero components (and empty
      // history/tools): every category collapses to 0 while the total still
      // tracks the anchor.
      return {
        messagesTokens: 0,
        systemToolsTokens: 0,
        mcpToolsTokens: 0,
        skillsTokens: 0,
        systemPromptTokens: 0,
        metaTokens: 0,
        totalEstimatedTokens: anchor,
      };
    }

    // Per-category tokenization is NOT additive (Σ estimate(part) ≠
    // estimate(concat)), so the six independently-estimated raw categories
    // are proportionally rescaled to sum to `anchor` — the breakdown is a
    // DECOMPOSITION of the provider-anchored total, never an independent sum
    // that can drift above/below it (P7.17/F12 W1-FIX P2).
    const scale = anchor / rawTotal;
    const systemToolsTokens = Math.round(rawSystemToolsTokens * scale);
    const mcpToolsTokens = Math.round(rawMcpToolsTokens * scale);
    const skillsTokens = Math.round(rawSkillsTokens * scale);
    const systemPromptTokens = Math.round(rawSystemPromptTokens * scale);
    const metaTokens = Math.round(rawMetaTokens * scale);
    const roundedMessagesTokens = Math.round(rawMessagesTokens * scale);

    // Rounding to integers can leave an off-by-a-few remainder; it is folded
    // into the largest bucket (messages) so Σ leaves === anchor exactly,
    // keeping the popover in lockstep with the ctx-ring. In the degenerate
    // case where that would drive messages negative, clamp to 0 instead (the
    // leaves then legitimately fall a little short of anchor).
    const roundedSum =
      roundedMessagesTokens + systemToolsTokens + mcpToolsTokens + skillsTokens + systemPromptTokens + metaTokens;
    const messagesTokens = Math.max(0, roundedMessagesTokens + (anchor - roundedSum));

    return {
      messagesTokens,
      systemToolsTokens,
      mcpToolsTokens,
      skillsTokens,
      systemPromptTokens,
      metaTokens,
      totalEstimatedTokens: anchor,
    };
  }

  /** Discard a provider reading when the model identity changes. */
  invalidateProviderAnchor(): void {
    this.context.invalidateProviderAnchor();
  }

  /**
   * Mid-session context-window re-resolution (slice 6.4: the /model switch).
   * Applies the new window over the CURRENT budget config between turns; the
   * manager's compaction threshold and the context_usage denominator follow on
   * the next turn. Estimate anchor and breaker state are preserved (A1).
   */
  setContextWindow(tokens: number): void {
    const next = { ...this.context.getBudgetConfig(), contextWindowTokens: tokens };
    this.context.setBudgetConfig(next);
    this.budgetTokens = effectiveWindowTokens(next);
  }

  /**
   * User-initiated permission-mode change, valid between turns AND
   * mid-turn. Always mutates config.mode (later turns and lazily-spawned
   * children read it); when a turn is in flight, also mutates the live
   * DispatchContext's mode, so the NEXT not-yet-taken permission check gates
   * under the new mode. An already-escalated ask is untouched by construction
   * (snapshot semantics, track DV-1): its PermissionRequest captured `mode` at
   * dispatch time and is never rebuilt. A call landing during the runTurn
   * prologue (before activeDispatchCtx is published) is not lost either: the
   * prologue reads config.mode AFTER its UserPromptSubmit await, in the same
   * synchronous stretch as the publish (ARBITRATION-S3-W1 D-S3-16), so the
   * config half of this write is what that turn gates under. Deliberately
   * does NOT fire
   * config.onModeChange — that callback is the loop-INITIATED notification
   * channel (the ExitPlanMode arc); a user-initiated caller owns its own
   * persistence and notification (desktop: Session.onSetMode).
   */
  setMode(mode: PermissionMode): void {
    this.config.mode = mode;
    if (this.activeDispatchCtx !== null) {
      this.activeDispatchCtx.mode = mode;
    }
  }

  /**
   * The tripped-breaker stop: a diagnosable error (rendered from `safe`,
   * never the raw error) followed by loop_end. Shared by the turn where the
   * breaker trips and by every later turn still at/above the compaction
   * threshold (see the runTurn re-check).
   */
  private async *stopForTrippedBreaker(
    turn: number,
    signal: AbortSignal | undefined,
    turnId?: string,
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const max = this.context.getBudgetConfig().maxConsecutiveCompactionFailures;
    // No /compact advice: whether it can help depends on WHY the
    // breaker tripped (a structural skip fails identically by hand), and the
    // message cannot tell the two apart.
    const message =
      (this.context.compactionStalled()
        ? "Auto-compaction completed but the context is still above the compaction threshold; "
        : `Auto-compaction failed ${max} times in a row with the context still above the compaction threshold; `) +
      "this turn is stopped before the context window overflows. Start a new session or reduce the context.";
    yield { type: "error", error: new Error(message), safe: { code: "unknown", message } };
    // The consumer may abort while paused on the yielded error event
    // (before this generator resumes) — re-check so a synchronous
    // abort there still ends the loop as "cancelled", not "error".
    if (signal?.aborted) {
      yield* this.emitLoopEnd("cancelled", turn, signal, turnId, turn);
    } else {
      yield* this.emitLoopEnd("error", turn, signal, turnId, turn);
    }
  }

  /**
   * Shared compaction_start/runCompaction/compaction_end + durationMs
   * bookkeeping for BOTH the auto (runTurn) and manual (compactNow) triggers —
   * the only difference between them is this `trigger` label and whether
   * shouldAutoCompact gated the call before it got here.
   *
   * Returns whether the cycle actually swapped the history (compaction_end's
   * `ok`): the manual path reports the post-swap context_usage only on success,
   * while the auto path discards the value.
   */
  private async *runCompactionCycle(
    trigger: "auto" | "manual",
    signal: AbortSignal | undefined,
    pressure?: CompactionPressure,
  ): AsyncGenerator<AgentEvent, boolean, unknown> {
    yield { type: "compaction_start", trigger, ...(pressure ? { pressure } : {}) };
    const startedAt = Date.now();
    const result = await this.context.runCompaction({ signal, trigger, pressure });
    if (result.ok) {
      yield {
        type: "compaction_end",
        ok: true,
        preTokens: result.preTokens,
        postTokens: result.postTokens,
        durationMs: Date.now() - startedAt,
        // GitHub #36: what replaced the prefix rides the outcome, so the
        // transcript row can show it without reading the DB.
        summary: result.summary,
        summaryItemId: result.summaryItemId,
        prompt: result.prompt,
        ...(result.model !== undefined ? { model: result.model } : {}),
      };
    } else {
      yield {
        type: "compaction_end",
        ok: false,
        preTokens: result.preTokens,
        durationMs: Date.now() - startedAt,
        error: result.error,
        // UI audit v0.0.49 §C3: a structural no-op says so, so consumers do not
        // have to parse the reason string to know nothing was attempted.
        ...(result.skipped === true ? { skipped: true as const } : {}),
        prompt: result.prompt,
        // GitHub #36: the model that was asked is known even when the call
        // failed, so a failed row names it instead of showing only a duration.
        ...(result.model !== undefined ? { model: result.model } : {}),
      };
    }
    return result.ok;
  }

  /**
   * Emits loop_end after running Stop hooks (fail-open) and, as a final net for
   * the §2.10 invariant, closing any assistant tool_call that reached here
   * unanswered with a synthesized cancelled tool_result. In correct control flow
   * there are never any stragglers (the dispatch path writes every outcome), so
   * this loop is a no-op on all well-behaved paths; it exists so a persisted
   * history can never carry a dangling tool_use that would 400 a resumed turn.
   */
  private async *emitLoopEnd(
    reason: LoopEndReason,
    turns: number,
    signal: AbortSignal | undefined,
    turnId?: string,
    step?: number,
    declaredDoneAtCeiling?: boolean,
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const dangling = this.history.unansweredToolCallIds();
    if (dangling.length > 0) {
      const names = this.toolCallNames();
      for (const toolCallId of dangling) {
        const toolName = names.get(toolCallId) ?? "unknown";
        const outcome: ToolCallOutcome = {
          toolCallId,
          toolName,
          status: "cancelled",
          modelText: toolName === "REPL"
            ? INTERRUPTED_REPL_MESSAGE
            : `Tool ${toolName} was cancelled before it produced a result.`,
          durationMs: 0,
        };
        yield { type: "tool_result", outcome };
        this.history.append(
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId,
                toolName,
                text: outcome.modelText,
                status: "cancelled",
              },
            ],
          },
          ...(turnId !== undefined && step !== undefined ? [{ turnId, step }] as const : []),
        );
      }
    }

    // Stop hooks (design §2.10): fail-open, must never block completion. A hook
    // failure is swallowed by runObservers; an aborted turn signal makes it
    // throw before running any hook — caught here so cancel still reaches loop_end.
    try {
      await this.config.hooks.runObservers(
        "Stop",
        { reason, turns },
        signal ? { signal } : undefined,
      );
    } catch {
      // fail-open (design §2.11).
    }

    yield { type: "loop_end", reason, turns, ...(declaredDoneAtCeiling ? { declaredDoneAtCeiling: true } : {}) };
  }

  /** Map of toolCallId -> toolName from every assistant tool_call in history. */
  private toolCallNames(): Map<string, string> {
    const names = new Map<string, string>();
    for (const item of this.history.items) {
      if (item.message.role === "assistant") {
        for (const part of item.message.content) {
          if (part.type === "tool_call") {
            names.set(part.toolCallId, part.toolName);
          }
        }
      }
    }
    return names;
  }
}

/**
 * Assembles the assistant message parts: text (when present) followed by the
 * tool calls. Invalid calls (§2.9) are written with input sanitized to {} — a
 * valid JSON object — so a strict endpoint never receives malformed arguments on
 * the next step.
 */
function buildAssistantParts(text: string, toolCalls: ProposedToolCall[]): AssistantPart[] {
  const parts: AssistantPart[] = [];
  if (text.trim().length > 0) {
    parts.push({ type: "text", text });
  }
  for (const call of toolCalls) {
    parts.push({
      type: "tool_call",
      toolCallId: call.id,
      toolName: call.name,
      input: call.invalid ? {} : call.input,
    });
  }
  return parts;
}

/**
 * Synthesizes the invalid_input outcome for a tool call whose arguments failed
 * to parse at the SDK level (design §2.9). The model gets a chance to retry with
 * valid arguments; the history stays valid (paired with the sanitized tool_call).
 */
function synthesizeInvalidOutcome(call: ProposedToolCall): ToolCallOutcome {
  const reason = call.invalid?.reason ?? "unparseable arguments";
  return {
    toolCallId: call.id,
    toolName: call.name,
    status: "invalid_input",
    modelText: `Tool ${call.name} arguments were malformed JSON; retry with valid arguments. (${reason})`,
    durationMs: 0,
  };
}

/** Wraps a dispatch outcome as a tool-role message so the model sees the result on the next step. */
function buildToolResultMessage(call: ProposedToolCall, outcome: ToolCallOutcome): ChatMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool_result",
        toolCallId: call.id,
        toolName: call.name,
        text: outcome.modelText,
        status: outcome.status,
        ...(outcome.result?.images?.length ? { images: outcome.result.images } : {}),
        ...(outcome.result?.presentation !== undefined ? { presentation: outcome.result.presentation } : {}),
      },
    ],
  };
}
