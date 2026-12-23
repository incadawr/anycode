import { runWithPerfLabel } from "./perf-journal.js";
import { validateActivitySnapshot } from "./activity-snapshot.js";
import { sep } from "node:path";
import { settleChildWorktree } from "./child-worktree-cleanup.js";
import type { ChildWorktreeResources, ChildWorktreeReceipt } from "./child-worktree-resource.js";
import { REASONING_REPLAY_REJECTED } from "../shared/reasoning-replay.js";
import { createSessionPeerTurns } from "./session-peer-turns.js";
import type { PeerHost } from "./session-peers.js";
import type { SessionPeerResponse } from "../shared/session-peers.js";
import { normalizePeerWorkspaceKey } from "./session-peer-policy.js";
import { CLAUDE_ORCHESTRATE_ARG } from "../shared/claude-orchestration-feature.js";
import { EngineSwitchCoordinator } from "./engine-switch-coordinator.js";
import { ENGINE_SWITCH_CONTROL, ENGINE_SWITCH_RESPONSE, engineSwitchControlSchema, type EngineSwitchIdentity, type EngineSwitchLaunch } from "../shared/engine-switch-control.js";
import type { EngineSwitchTarget } from "../shared/protocol.js";
import { hostFailure } from "./host-failure.js";
import { noteWireMessage, type DiagnosticsRing } from "../shared/diagnostics-ring.js";
import type { HostFailure } from "../shared/host-failure.js";
import type { AgentDelivery, SessionActivityState, SessionActivitySnapshot } from "../shared/communication.js";
/**
 * TabHostManager (design/phase-2.md §2.2): the multi-host generalization of the
 * MVP single-host lifecycle. One window / one renderer / N host utilityProcesses
 * — one per tab, each with its own MessageChannelMain. Main stays thin: no agent
 * logic, only host lifecycle + channel routing + the session<->tab binding.
 *
 * The MVP module-level singletons (`host`, `hostSpawnedAt`, `rapidRespawns`,
 * `workspace`, `quitting`) collapse into a `TabHost` record + this manager. Each
 * tab carries its own circuit-breaker state; a global storm-breaker sits on top.
 *
 * Runtime-electron-free by construction: every Electron value (utilityProcess,
 * MessageChannelMain, the BrowserWindow) is INJECTED via `TabHostManagerDeps`,
 * and Electron is referenced type-only. That is what lets the breaker/accounting
 * logic (`decideRespawn`) and the manager itself be unit-tested under node
 * (vitest) with a fake fork, without ever spawning a real process.
 */

import { randomUUID } from "node:crypto";
import { fstatSync, realpathSync, statSync } from "node:fs";
import type { MessagePortMain, UtilityProcess } from "electron";
import { DEFAULT_SUBAGENT_MAX_TURNS } from "@anycode/core";
import type { PermissionMode, ReasoningEffort } from "@anycode/core";
import type { AgentEnvelope } from "../shared/communication.js";
import {
  CREDENTIAL_REQUEST_TYPE,
  CREDENTIAL_RESPONSE_TYPE,
  type CredentialResponse,
} from "../shared/credentials.js";
import { HOST_EXITED_ENVELOPE_TYPE, PORT_ENVELOPE_TYPE, TAB_CLOSED_ENVELOPE_TYPE } from "../shared/envelopes.js";
import type { HostFailureReason } from "../host/error-diagnostics.js";
import {
  CHILD_PROGRESS_TYPE,
  CHILD_READY_TYPE,
  CHILD_RUNS_GLOBAL_MAX,
  CHILD_RUNS_PER_PARENT_MAX,
  CHILD_RUN_CANCEL_TYPE,
  CHILD_RUN_EVENT_TYPE,
  CHILD_RUN_SEND_TYPE,
  CHILD_SPAWN_QUEUE_MAX,
  CHILD_SPAWN_REQUEST_TYPE,
  CHILD_START_DEADLINE_MS,
  CHILD_START_TYPE,
  CHILD_TERMINAL_TYPE,
  isValidEffectiveChildMaxTurns,
  parseChildProgress,
  parseChildReady,
  parseChildRunCancel,
  parseChildRunSend,
  parseChildSpawnRequest,
  parseChildTerminal,
  type ChildProgress,
  type ChildRunCancel,
  type ChildRunEvent,
  type ChildRunRejectReason,
  type ChildRunSend,
  type ChildRunStatus,
  type ChildSpawnRequest,
  type ChildStart,
  type ChildTerminal,
} from "../shared/child-sessions.js";
import {
  PREVIEW_ARTIFACTS_TYPE,
  PREVIEW_REQUEST_TYPE,
  type PreviewArtifactsMessage,
  type PreviewRequestMessage,
} from "../shared/preview.js";
import { PROVIDER_HEALTH_EVENT_TYPE, type ProviderHealthEvent } from "../shared/provider-health.js";
import { PROVIDER_QUOTA_EVENT_TYPE } from "../shared/provider-quota.js";
import { childSessionLimitMessage, clampSessionLimit, SESSION_LIMIT_RANGES } from "../shared/session-limits.js";
import type { RecognizerConfigChanged } from "../shared/recognizer.js";
import { evaluateManagedStartupTransition } from "./managed-child-startup.js";
import { ENV_CONNECTION_ID, ENV_MODEL, ENV_REASONING_EFFORT, ENV_REASONING_EFFORT_MODEL, ENV_SUBAGENT_MAX_TURNS } from "./host-env.js";
import type { CloseTabResult } from "../shared/tabs.js";
import { noteFsEvent } from "./fs-watchdog.js";
import { sessionToolEnv } from "../shared/session-env.js";
import { ENV_MCP_SECRETS } from "../shared/mcp-secrets.js";
import {
  ENGINE_PROCESS_REGISTRATION_TYPE,
  ENV_ENGINE,
  type EngineId,
  type EngineProcessRegistration,
} from "../shared/engines.js";
import { TERMINAL_INIT_MESSAGE_TYPE, TERMINAL_PORT_ENVELOPE_TYPE } from "../shared/terminal.js";
import { BROWSER_FULL_ACCESS_ENV } from "../shared/browser-access.js";
import {
  WORKSPACE_TRUST_ONCE_ENV,
  WORKSPACE_TRUST_PENDING_MESSAGE_TYPE,
} from "../shared/workspace-trust.js";
import {
  WORKTREE_CLEANUP_ENV,
  WORKTREE_TRANSITION_MESSAGE_TYPE,
  type WorktreeCleanupIntent,
  type WorktreeIdentity,
  type WorktreeTransitionMessage,
} from "../shared/worktrees.js";

/**
 * Control-plane message types on the main<->host parentPort channel (mirrors the
 * MVP constants that lived in main/index.ts). The host matches `shutdown` on
 * `data.type` (load-bearing); it ignores the init `type` and reads only
 * `event.ports[0]`, so `init` is cosmetic to it but kept for parity.
 */
const tabPreparedProfile = new WeakMap<TabHost, { id?: string; home?: string; authLink?: string }>();
const HOST_INIT_MESSAGE_TYPE = "anycode:init";
const HOST_SHUTDOWN_MESSAGE_TYPE = "shutdown";

/**
 * Model-visible rejection/terminal texts for the child-session admission path
 * (CUT-S2 §2.6.4/§2.7/§10.8.2). Every text below is now VERBATIM-
 * frozen by a cut authority — review checks byte-for-byte equality, not
 * paraphrase: recursion/the provider-not-ready
 * template/closing/spawn_failed/the crash text are §2.7's own wording (the
 * model reads them through `tools/agent.ts`'s outcome mapping);
 * CHILD_ENGINE_NOT_READY_MESSAGE and CHILD_START_TIMEOUT_MESSAGE are
 * §10.8.2 items 1 and 2: ratified REPLACEMENTS of the original S2b build-report
 * wording (that wording stated a fact with no actionable next step); and
 * CHILD_CANCELLED_MESSAGE and CHILD_DUPLICATE_SPAWN_MESSAGE are §10.8.2
 * items 3 and 4: ratifications of the S2b wording AS-IS. None of these four is a
 * main-side style choice. The child-limit messages use the current wording
 * documented for users.
 */
/** The engine a host authority report is tagged with; untagged reports are Core's. */
// `engine: null` or an absent tag both mean Core (the host always tags native reports).
function reportEngine(message: unknown): unknown {
  return (message as { engine?: unknown }).engine ?? "core";
}

function childLimitGlobalMessage(limit: number): string {
  return `Agent: application-wide child session limit reached (${limit} running child ${limit === 1 ? "session" : "sessions"}). No child was started. Wait for one to finish, or use tier "inline".`;
}
const CHILD_RECURSION_MESSAGE = 'Agent: a child session cannot spawn its own child sessions. Use tier "inline".';
const CHILD_CLOSING_MESSAGE = "Agent: the child session could not be started (host is closing).";
const CHILD_SPAWN_FAILED_MESSAGE = "Agent: the child session failed to start.";
const CHILD_HOST_EXITED_MESSAGE = "Agent: the child session host exited before completing.";
/** a ChildTerminal that failed fail-closed parsing — the run is finalized, never left running. */
const CHILD_MALFORMED_TERMINAL_MESSAGE =
  "Agent: the child session reported a malformed terminal message and was shut down; its result could not be trusted. Retry the task.";
/**
 * §10.8.2 item 1 — ratified verbatim replacement for the builder's fact-only
 * draft: the model gets an explicit next step (only the EXPLICIT-`provider`
 * not_ready variant, `childProviderNotReadyMessage` below, had its own
 * §2.7 template before this ratification).
 */
const CHILD_ENGINE_NOT_READY_MESSAGE =
  'Agent: the core engine is not available in this host, so a child session could not be started. Use tier "inline".';
/**
 * CUT-S4 §3.2 item 2: the core text above stays byte-identical (it is
 * ratified §10.8.2 item 1 wording), so a non-core engine gets its OWN not_ready
 * text that actually names the engine — the core text's "the core engine" is
 * simply false for a claude/codex child.
 */
/** The fork-env entry for the MCP secret hand-off: nothing when there is no value. */
function mcpSecretsFork(value: string | undefined): NodeJS.ProcessEnv {
  return value !== undefined && value !== "" ? { [ENV_MCP_SECRETS]: value } : {};
}

function childEngineNotReadyMessage(engine: EngineId): string {
  if (engine === "core") {
    return CHILD_ENGINE_NOT_READY_MESSAGE;
  }
  return `Agent: the "${engine}" engine is not available in this host, so a child session could not be started. Use tier "inline".`;
}
/**
 * A codex child of a tab with no profile of its own runs on the DEFAULT Codex
 * account; when that account cannot be resolved there is nothing honest to
 * spawn, and the ambient `~/.codex` plan is never the fallback.
 */
function childCodexAccountNotReadyMessage(): string {
  return 'Agent: the default Codex account is not available (it may have been removed or signed out). Pick an account in Settings → Codex, or use tier "inline".';
}
/**
 * CUT-S4 §3.2 item 3: main never trusts payload identity (file header)
 * — an engine child is core-side already refused a `provider` (tools/agent.ts
 * §2.2 item 1), and main refuses it independently here rather than resolving it.
 */
const CHILD_ENGINE_PROVIDER_MESSAGE =
  'Agent: "provider" is not valid for an engine child — it runs on its own CLI account, not an AnyCode provider connection.';
/** an explicit exact-connection selection is core-only, same rationale as provider above. */
const CHILD_ENGINE_CONNECTION_MESSAGE =
  'Agent: a connection selection is not valid for an engine child — it runs on its own CLI account, not an AnyCode provider connection.';
/** both selectors on one spawn name the same thing twice — refused before anything forks. */
const CHILD_PROVIDER_CONNECTION_CONFLICT_MESSAGE =
  'Agent: "provider" and "connectionId" are mutually exclusive on one spawn; the profile selects its own connection — omit "provider".';
/** a profile-declared exact connection id is unknown in this host. */
function childConnectionNotReadyMessage(connectionId: string): string {
  return `Agent: connection "${connectionId}" declared by this profile is not available in this host. Fix or remove the profile's "connection:" frontmatter.`;
}
/** the connection existed but could not be prepared (deleted mid-spawn, or its fork env is unavailable). */
function childConnectionPrepareFailedMessage(connectionId: string): string {
  return `Agent: connection "${connectionId}" could not be prepared for this child (deleted or its fork env is unavailable). Retry, or pick another connection.`;
}
/**
 * §10.8.2 item 2 — ratified verbatim replacement: names the load-bearing fact
 * that the builder's draft lost — the prompt only ships to the child on
 * `child-ready` (§2.6.4, held in the ledger until then), so a deadline-miss
 * means the task GUARANTEED never started, and retrying is therefore safe.
 */
const CHILD_START_TIMEOUT_MESSAGE =
  'Agent: the child session did not become ready in time and was shut down; it never started on the task. Retry, or use tier "inline".';
/** §10.8.2 item 3 — ratified verbatim as-is; reused for both the drain-cascade and the explicit `child-run-cancel` path. */
const CHILD_CANCELLED_MESSAGE = "Agent: the child session was cancelled.";
const childStartupRecoveryFailedMessage = (path: string, detail: string): string =>
  `Agent: the child session could not start in its worktree (${detail}). The checkout is retained at ${path}.`;
/**
 * §10.11.2's ratified tombstone text for the ADMINISTRATIVE reap: a
 * `drainChildren` deadline expiring on a child whose host was force-killed
 * but never actually exited (or a ghost `childTabId` `cancelChildRun` can
 * never otherwise finalize, cut §0.7's carve-out). Text fixed by the
 * ratification — not a main-side style choice.
 */
const CHILD_UNREAPED_MESSAGE =
  "Agent: the child session was cancelled; its host process did not exit and was abandoned.";
/**
 * §10.8.2 item 4 — ratified verbatim as-is. CUT-S2 §10.5 item 3's
 * in-flight admission-time dedup of a `(parentSessionId, spawnToolCallId)`
 * pair (see `childSpawnKeys` below). Reuses the existing `spawn_failed`
 * reason (§10.5 item 3 names it explicitly) rather than minting a new
 * `ChildRunRejectReason` member.
 */
const CHILD_DUPLICATE_SPAWN_MESSAGE =
  "Agent: a session-subagent for this Agent tool call is already running. Wait for it to finish before retrying.";

/**
 * Follow-up refusals for `ChildSpawnRequest.resumeChildSessionId`. The unknown
 * text deliberately does not say which check failed (foreign parent, engine
 * child, never spawned, or spawned before this app run) — same discipline as
 * the child-history `not_found`.
 */
const CHILD_RESUME_UNKNOWN_MESSAGE =
  "Agent: that child session cannot be continued — only a finished AnyCode (core) child spawned by this session during the current app run can. Start a new call instead.";
const CHILD_RESUME_BUSY_MESSAGE =
  "Agent: that child session is still running or open. Wait for its report before sending a follow-up.";
const CHILD_RESUME_OVERRIDE_MESSAGE =
  "Agent: a continued child keeps its own connection and model; omit provider/model when continuing.";
/**
 * wire: `ChildRunSend` refusals. The not-yours text
 * deliberately covers both a foreign parent's child and a CHILD tab trying
 * to send at all (recursion lock #3 symmetry: a child tab has `childOf` set,
 * so it can never pass the sender check regardless of the target).
 */
const CHILD_SEND_NOT_YOURS_MESSAGE =
  "Agent: that child session cannot be addressed — only a still-running AnyCode (core) child spawned by this session can.";
const CHILD_SEND_NOT_RUNNING_MESSAGE =
  "Agent: that child session is not running. Wait for its report and use a follow-up instead.";
const CHILD_SEND_STARTING_MESSAGE =
  "Agent: that child session is still starting and is not running yet; retry the send in a moment.";
const CHILD_SEND_HOST_UNREACHABLE_MESSAGE =
  "Agent: the child session host could not be reached for delivery; the message was not delivered.";
/** Core-only slice (out-of-scope #2): engine children are not addressable yet. */
const CHILD_SEND_ENGINE_MESSAGE =
  "Agent: running engine children are not addressable yet; only AnyCode (core) children accept a running follow-up.";
/** Bound on the finished-children memory below; the oldest entries are forgotten first. */
const RESUMABLE_CHILDREN_MAX = 64;
/** Bound on follow-up card aliases (`followUpChildSessionId`); the oldest are forgotten first. */
const FOLLOW_UP_ALIASES_MAX = 256;

function childProviderNotReadyMessage(provider: string): string {
  return `Agent: no provider connection matches providerId "${provider}". "provider" takes the CATALOG provider id (for example "z-ai", "kimi", "custom:<uuid>"), not the connection id from the connection list. Omit "provider" to use the parent session's connection.`;
}

/**
 * Composite in-flight-dedup key for a `(parentSessionId, spawnToolCallId)`
 * pair (CUT-S2 §10.5 item 3). `\u0000` (NUL) is a safe join
 * character: `shared/child-sessions.ts`'s `isIdString` forbids C0 control
 * characters (including NUL) anywhere inside an id-shaped string, so
 * neither `parentSessionId` (main-minted via `genId()`) nor a well-formed
 * `spawnToolCallId` can ever itself contain one — no ambiguous collision
 * between e.g. `("ab", "c")` and `("a", "bc")` is possible.
 */
function childSpawnKey(parentSessionId: string, spawnToolCallId: string): string {
  return `${parentSessionId}\u0000${spawnToolCallId}`;
}

/**

 * them; production uses the defaults.
 *  - minHealthyUptimeMs / maxRapidRespawns: the MVP per-tab circuit breaker
 *    (RESPAWN_MIN_HEALTHY_UPTIME_MS=2000 / MAX_RAPID_RESPAWNS=5).
 *  - globalMaxRapidRespawns: the storm-breaker cap on total forks within one
 *    storm window across ALL tabs (a broken build crashes every tab at once;
 *    12 ≈ two tabs each maxing their per-tab budget of 6 forks).


 *    >= SIGKILL_GRACE_MS 750 + teardown headroom, preserved per-tab).
 */
export interface BreakerLimits {
  minHealthyUptimeMs: number;
  maxRapidRespawns: number;
  globalMaxRapidRespawns: number;
  maxTabs: number;
  exitDeadlineMs: number;
}

// Git status, registration checks and non-force removal can exceed host teardown.
export const CHILD_WORKTREE_CLEANUP_DEADLINE_MS = 30000;
const CHILD_FINAL_TEXT_LIMIT = 24000;
const CHILD_DRAIN_RECHECK_MS = 25;

export const DEFAULT_BREAKER_LIMITS: BreakerLimits = {
  minHealthyUptimeMs: 2000,
  maxRapidRespawns: 5,
  globalMaxRapidRespawns: 12,
  maxTabs: SESSION_LIMIT_RANGES.maxTabs.default,
  exitDeadlineMs: 2000,
};

/**
 * Bounds `drainChildren`'s cascade (review T1) against a child whose process
 * was force-killed but never actually emits "exit" — `finalizeChildRun` then
 * never runs, the sibling set never empties, and an unbounded loop would
 * revisit it forever, one real macrotask at a time, pinning whichever caller
 * is awaiting the drain (`closeTab`, `relocateTab`) indefinitely. A generous
 * multiple of the per-child force-kill deadline: a healthy shutdown/force-kill
 * sequence resolves well within `exitDeadlineMs` alone.
 */
const DRAIN_CHILDREN_DEADLINE_MULTIPLIER = 5;

/**
 * Synchronous refcount of pinned connections a resume has RESERVED but not yet
 * registered a live tab for (W10-FIX F3, layer a). `resolveResumePin`
 * reserves a pin BEFORE the first await of its env-prime and releases it once
 * `manager.createTab` has registered the tab (or on any failure), so the pin is
 * continuously "in use" — reserved OR registered — with no TOCTOU gap a
 * concurrent connection-delete could slip through. Kept a pure factory (no
 * Electron) so the refcount semantics are unit-testable directly; `main/index.ts`
 * owns the single instance and unions it with the registered set for the
 * delete-guard (`connectionInUse` = registered ∪ pending).
 */
export interface PinReservations {
  /** Reserves one in-flight hold on `connectionId` (refcount +1). */
  reserve(connectionId: string): void;
  /** Releases one hold (refcount -1; the key is dropped at zero). Never goes negative. */
  release(connectionId: string): void;
  /** True while at least one hold is outstanding for `connectionId`. */
  has(connectionId: string): boolean;
}

export function createPinReservations(): PinReservations {
  const counts = new Map<string, number>();
  return {
    reserve(connectionId: string): void {
      counts.set(connectionId, (counts.get(connectionId) ?? 0) + 1);
    },
    release(connectionId: string): void {
      const next = (counts.get(connectionId) ?? 0) - 1;
      if (next > 0) {
        counts.set(connectionId, next);
      } else {
        counts.delete(connectionId);
      }
    },
    has(connectionId: string): boolean {
      return (counts.get(connectionId) ?? 0) > 0;
    },
  };
}

/** Bounds a draft engine id before it becomes argv; mirrors the host-side parser's own bound. */
const MAX_ENGINE_ARG_LENGTH = 128;

/**
 * An id-shaped argv value, or null. This is a SHAPE guard, not a validation: main
 * has no catalog and no preset table, and must not pretend to — an id that
 * survives this is still checked by the host against the live catalog/table
 * (host-authoritative, DoD-4). It only refuses values that could not be
 * an id at all (empty, oversized, whitespace-bearing) so junk never reaches argv.
 */
function argvId(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ENGINE_ARG_LENGTH || /\s/.test(trimmed)) return null;
  return trimmed;
}

/**
 * GitHub #6: true when a tab's workspace folder is gone (deleted, moved, or
 * replaced by a non-directory) — the one case where forking the host is
 * pointless: the fork's cwd does not exist, so the host can never boot. Only
 * ENOENT/ENOTDIR mean "gone": any other stat error (EACCES, ELOOP, ...) keeps
 * the old fail-open path, where the fork outcome itself is the verdict.
 */
export function workspaceMissing(workspace: string): boolean {
  try {
    return !statSync(workspace).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export function canonicalWorkspace(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

/** A tab's host process + its lifecycle/breaker state (design §2.2). */
export interface TabHost {
  /** uuid, lives from createTab to closeTab. */
  tabId: string;
  /** = host cwd, known before fork. */
  workspace: string;
  peerWorkspaceKey?: string;
  /** Last validated permission mode reported by the current host incarnation. */
  permissionMode?: PermissionMode;
  orchestrate?: boolean;
  /**
   * GitHub #6: the workspace folder was gone when a host spawn was attempted,
   * so no host was forked. Sticky until a later spawn actually reaches a fork;
   * it turns the tab's port delivery into an error the renderer can show.
   */
  missingWorkspace?: boolean;
  /** Stable project grouping identity while workspace may relocate. */
  projectRoot: string;
  worktree?: WorktreeIdentity;
  /** Main-only, app-run policy for future session children. Absent means OFF. */
  childWorktreePolicy?: boolean;
  childWorktreeRefusal?: string;
  childWorktree?: ChildWorktreeReceipt;
  /** Delivered once to the first host booted after an exit transition. */
  pendingWorktreeCleanup?: WorktreeCleanupIntent;
  /* */
  sessionId: string;
  activityState?: SessionActivityState;
  activitySnapshot?: SessionActivitySnapshot;
  lastCommunicationStatus?: Record<string, unknown>;
  /**
   * The provider connection pinned to this session (W10, core engine
   * only). Fixed at createTab from the active connection (new) or the session's
   * stored connectionId (resume), and retained across every respawn — a respawn
   * never silently follows a default-switch to another account. Absent = a
   * legacy/unpinned tab (env-override boot, or a pre-W10 resumed session):
   * the host runs on the current default and no ANYCODE_CONNECTION_ID is stamped.
   */
  connectionId?: string;
  /**
   * A per-fork ANYCODE_MODEL override (codex-profiles S4-1 arm 2, W4-F1). Set
   * ONLY on the first resume of a rollout-imported session, from the model the
   * user picked in the import dialog: the base fork env's ANYCODE_MODEL is the
   * ACTIVE connection's model (core resume takes the live model from the env, not
   * the session row — global by-design behaviour), so without this stamp the
   * imported tab would boot on the wrong model. Lives on the tab object, so it
   * rides every respawn. Absent = no override (every non-import spawn), stamping
   * nothing — byte-identical to today.
   */
  modelOverride?: string;
  /**
   * Per-fork ANYCODE_REASONING_EFFORT for a core child whose profile declares
   * `effort:` (stamped over the connection's own tier, resolved host-side
   * against the child model's tiers). Absent = the connection's default.
   */
  effortOverride?: ReasoningEffort | "xhigh";
  /** Engine choice is main-owned and retained across every host respawn. */
  engine: EngineId;
  /**
   * The draft (pre-session) engine model/preset choice, forwarded to the host as
   * argv on the FIRST spawn of a NEW session only (cut §3.8). Never on a
   * resume or a respawn: from then on the session row is the authority, and
   * re-imposing a stale draft would silently undo a mid-session change the user
   * made. Both are opaque ids here — main validates NOTHING; the host checks them
   * against the live model catalog / frozen preset table (host-authoritative).
   */
  engineModel: string | null;
  enginePreset: string | null;
  /**
   * The draft (pre-session) engine EFFORT choice for an engine child whose
   * profile declares `effort:` — forwarded to the host as `--engine-effort`
   * argv on the FIRST spawn of a NEW session only, exactly like
   * `engineModel` above. null = core engine or no profile effort.
   */
  engineEffort: string | null;
  /**
   * The resolved Codex account-profile argv (codex-profiles cut §3.3,
   * READY values from main's profile registry (lane A resolves the
   * renderer's opaque `codexProfileId`; tabs.ts only forwards). Unlike
   * `engineModel`/`enginePreset` above this rides argv on EVERY spawn —
   * respawns included — because `CODEX_HOME` is frozen into the session (cut
   * §2.6.4) and no session row records it: a respawn without the profile
   * would resume the native thread against the ambient home, i.e. the wrong
   * account. Values are forwarded verbatim (argv is an array, no shell); the
   * HOST is the single fail-closed validation authority (host/engines/codex/
   * codex-home.ts refuses any malformed value instead of falling back to the
   * ambient account). null = the `system` pseudo-profile (no argv delta).
   */
  codexProfile: { id?: string; home?: string; authLink?: string } | null;
  proc: UtilityProcess | null;
  /** Monotonic generation of this tab's utility-process instance. */
  hostGeneration: number;
  /** A future external-engine child group, accepted only for this exact host generation. */
  engineProcess: EngineProcessRegistration | null;
  activeRuntimeId?: string;
  candidateEngineProcesses?: Map<string, EngineProcessRegistration[]>;
  retiringEngineProcesses?: EngineProcessRegistration[];
  auxiliaryEngineProcesses?: EngineProcessRegistration[];
  switchCoordinator?: EngineSwitchCoordinator;
  /** Wall-clock spawn time of the current host, for the per-tab breaker. */
  spawnedAt: number;
  /** Consecutive rapid (sub-healthy-uptime) crashes; reset by any healthy run. */
  rapidRespawns: number;
  /**
   * the undecided/changed workspace-trust hash the CURRENT host
   * reported on the control channel. The decide handler keys its answer on this
   * (never on anything the renderer sends). Cleared on every fork.
   */
  workspaceTrustPending?: { hash: string };
  state: "running" | "crash_looped" | "closing";
  hostFailure?: HostFailure;
  /**
   * Whether this tab was opened as a resume (first spawn uses --resume) vs a new

   */
  initialResume: boolean;
  /**
   * Present ONLY on a child-session tab (CUT-S2 §2.6.4): the whole
   * non-recursion lock #3 and the cascade/quota machinery key off this field's
   * presence, never off anything in an inbound message's payload. `requestId`
   * correlates this tab's OWN control-plane messages (ChildReady/Progress/
   * Terminal) back to its `ChildRunLedgerEntry` — a child never states its own
   * ids on the wire (shared/child-sessions.ts's file header). `permissionMode`
   * is the §0.8 snapshot, carried here (rather than only inside the ledger
   * entry, which is deleted on the terminal transition) so `spawnTabHost` can
   * read it for the child's ONE fork's `--child-mode` argv regardless of when
   * that fork happens relative to ledger bookkeeping.
   */
  childOf?: {
    parentTabId: string;
    parentSessionId: string;
    spawnToolCallId: string;
    requestId: string;
    permissionMode: PermissionMode;
    restrictions?: import("@anycode/core").SessionProfileRestrictions;
    /**
     * the CREATING spawn's turn budget (from the profile's
     * frontmatter, req.maxTurns). A resumed child uses the saved creating
     * budget. Rides argv on each host boot, as
     * `--child-max-turns <n>`, with the child linkage arguments.
     */
    maxTurns?: number;
  };
}

/**
 * One admitted (or starting) child-session run, keyed by `requestId` in
 * `TabHostManager.childRuns` (CUT-S2 §2.6.4). Its mere PRESENCE in
 * that map is the quota reservation — `state` distinguishes "still occupies
 * the slot" (starting/running/cancelling, cut §0.7) from "gone" (removed by
 * `finalizeChildRun`, exactly once, freeing the slot). `prompt` is held here
 * (never sent to the child at spawn time) until `child-ready` releases it as
 * a `ChildStart` message (§2.6.2/§2.6.4's "prompt is kept in the ledger until this
 * moment"). `spawnToolCallId` (added CUT-S2 §10.5) is carried here — not
 * merely on the child `TabHost.childOf` — so `finalizeChildRun` can release
 * this entry's `childSpawnKeys` reservation without a second `tabs` lookup.
 */
interface ChildRunLedgerEntry {
  requestId: string;
  parentTabId: string;
  parentSessionId: string;
  spawnToolCallId: string;
  childTabId: string;
  childSessionId: string;
  state: "starting" | "running" | "cancelling";
  prompt: string;
  /** Cleared (and the field deleted) on `child-ready`; fires `handleChildStartTimeout` otherwise. */
  startDeadline?: ReturnType<typeof setTimeout>;
  /**
   * Startup workspace recovery (managed children only): "recovering" while the
   * first host is being replaced, "used" once the single replacement fork was
   * made. A second mismatch never recovers again.
   */
  startupRecovery?: "recovering" | "used";
}

/**
 * A finished core child main itself spawned during this app run, remembered so
 * the same parent session can continue it (`resumeChildSessionId`). Main's own
 * memory is the ownership authority — never the payload, never a DB lookup —
 * so a follow-up can only ever reach a child this parent really had.
 */
interface ResumableChild {
  maxTurns?: number;
  restrictions?: import("@anycode/core").SessionProfileRestrictions;
  parentSessionId: string;
  connectionId?: string;
  modelOverride?: string;
  effortOverride?: ReasoningEffort | "xhigh";
  /** Settles once the finished host has exited, i.e. its history is flushed. */
  reaped: Promise<void>;
  reapPending: boolean;
}

/**
 * One spawn request parked past the per-parent/global cap (slice 1),
 * keyed by `requestId` in `TabHostManager.childSpawnWaiters` and ordered by
 * `childSpawnQueue`. Unlike `ChildRunLedgerEntry`, a waiter never held a fork
 * — it is pure bookkeeping for a request `spawnChild` has neither accepted
 * nor rejected yet, so it carries the ORIGINAL `req` verbatim (needed intact
 * once `admitChildSpawn` finally runs) and `spawnKey`, which is ALREADY
 * reserved in `childSpawnKeys` from the moment this waiter is created — the
 * in-flight dedup check must see a still-queued request exactly as it sees a
 * running one ("spawn dedup still holds"). `parentTabId` is all
 * that is needed to re-resolve the live `TabHost` at wake time (never a
 * captured `TabHost` reference, which a respawn would make stale).
 */
interface ChildSpawnWaiter {
  managedWorktree: boolean;
  requestId: string;
  parentTabId: string;
  spawnKey: string;
  req: ChildSpawnRequest;
  /**
   * the ORIGINAL sending host, captured so a queued request's
   * generation can be re-checked after its preparation await — a respawn while
   * it waited must never let a stale sender fork.
   */
  sender: UtilityProcess;
}

/**
 * Pure respawn decision + counter accounting for a single host exit (design

 * the current per-tab + global-storm counters, applies the returned counters,
 * and performs (or skips) the fork.
 *
 * Semantics:
 *  - Healthy run (uptime >= minHealthyUptimeMs): always respawn; clears BOTH the
 *    per-tab counter and the global storm window (`resetStorm`).
 *  - Rapid crash: per-tab counter increments; exceeding maxRapidRespawns gives
 *    up on THIS tab. Otherwise, if the global storm window has already reached
 *    globalMaxRapidRespawns forks, give up (storm). Otherwise respawn.
 *
 * The global storm counter is a fork counter, not a crash counter: the caller
 * increments it on every actual fork (spawnTabHost), so a rapid crash-loop
 * across N tabs performs at most globalMaxRapidRespawns total forks before every
 * tab gives up. A healthy run of any tab opens a fresh window.
 */
export type RespawnDecision =
  | { action: "respawn"; rapidRespawns: number; resetStorm: boolean }
  | {
      action: "give_up";
      reason: "per_tab_crash_loop" | "global_storm";
      rapidRespawns: number;
      resetStorm: boolean;
    };

export function decideRespawn(args: {
  uptimeMs: number;
  rapidRespawns: number;
  stormForks: number;
  limits?: Partial<BreakerLimits>;
}): RespawnDecision {
  const limits = { ...DEFAULT_BREAKER_LIMITS, ...args.limits };
  if (args.uptimeMs >= limits.minHealthyUptimeMs) {
    return { action: "respawn", rapidRespawns: 0, resetStorm: true };
  }
  const rapidRespawns = args.rapidRespawns + 1;
  if (rapidRespawns > limits.maxRapidRespawns) {
    return { action: "give_up", reason: "per_tab_crash_loop", rapidRespawns, resetStorm: false };
  }
  if (args.stormForks >= limits.globalMaxRapidRespawns) {
    return { action: "give_up", reason: "global_storm", rapidRespawns, resetStorm: false };
  }
  return { action: "respawn", rapidRespawns, resetStorm: false };
}

/** Fork options for the host utilityProcess (cwd = the tab's workspace). */
export interface HostForkOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore", "pipe", "pipe"];
}

/** Injected wrapper over utilityProcess.fork (real) / a fake (tests). */
export type HostForkFn = (
  entry: string,
  args: readonly string[],
  opts: HostForkOptions,
) => UtilityProcess;

/** A fresh MessageChannel: port1 -> host, port2 -> renderer. */
export interface TabChannel {
  port1: MessagePortMain;
  port2: MessagePortMain;
}

/** Minimal structural view of the window the manager posts envelopes into. */
export interface WebContentsLike {
  postMessage(channel: string, message: unknown, transfer?: MessagePortMain[]): void;
  send(channel: string, ...args: unknown[]): void;
}
export interface WindowLike {
  isDestroyed(): boolean;
  webContents: WebContentsLike;
}

export interface TabLogger {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export function hostOutputUsable(stream: NodeJS.WriteStream): boolean {
  if (process.platform !== "win32") return true;
  const fd = (stream as NodeJS.WriteStream & { fd?: number }).fd;
  if (stream.destroyed || !stream.writable || typeof fd !== "number") return false;
  try {
    const stat = fstatSync(fd);
    return stat.isFile() || stat.isFIFO() || stat.isSocket() || stat.isCharacterDevice();
  } catch {
    return false;
  }
}

const hostOutputFailures = new WeakMap<NodeJS.WriteStream, { failed: boolean }>();

export function guardedHostForwarder(stream: NodeJS.WriteStream, usable: boolean): (chunk: Buffer) => void {
  if (!usable) return () => {};
  let state = hostOutputFailures.get(stream);
  if (!state) {
    state = { failed: false };
    const captured = state;
    stream.on("error", () => { captured.failed = true; });
    hostOutputFailures.set(stream, state);
  }
  return (chunk) => {
    if (state.failed) return;
    try { stream.write(chunk); } catch { state.failed = true; }
  };
}

export interface TabHostManagerDeps {
  /** Allow closing the last healthy root; defaults to false for desktop. */
  closeLastRootAllowed?: boolean;
  /** Persist close intent before sealing or stopping an agent-owned root. */
  beforeRootClose?: (session: { sessionId: string; workspace: string }) => void;
  readSessionTitles?(id: string): import("../shared/tabs.js").TabTitleSnapshot;
  readSessionSelection?(id: string): Promise<{ connectionId?: string; model: string } | null>;
  clearUnmaterializedSessionUserTitle?(id: string): void;
  shouldRefreshRuntimeIdentity?: (sessionId: string) => boolean;
  refreshRuntimeIdentity?: (sessionId: string) => Promise<{identity: Pick<TabHost,"engine" | "engineModel" | "enginePreset" | "modelOverride" | "connectionId" | "codexProfile">;release?: () => void} | undefined>;
  hostOutputUsable?: (stream: NodeJS.WriteStream) => boolean;
  hostLogStream?: (stream: "stdout" | "stderr") => ((chunk: Buffer) => void) & { end(): void };
  /**
   * GitHub #18: bounded control-plane ring for the diagnostics export. Fed
   * with message SHAPES only (`type`/`kind`), never payloads. Absent in
   * legacy tests.
   */
  diagnosticsRing?: DiagnosticsRing;
  perfDirectory?: () => string | undefined;
  perfRecord?: (record: Record<string, string | number>) => void;
  /**
   * called once a tab (root or child) is registered, so main can
   * ensure its per-session Sessions API switch exists (a child inherits its
   * parent's). Absent in legacy tests.
   */
  onSessionRegistered?: (info: { sessionId: string; parentSessionId?: string }) => void | (() => void);
  /**
   * Called with the tab every time a fresh MessageChannel is delivered to its
   * host (initial spawn, respawn, resume, renderer reload) — one delivery per
   * host GENERATION. Main retries a retained agent title here: a push that
   * lost its host (exit, timeout, boot race) gets another chance on the next
   * generation instead of being forgotten. Absent in legacy tests.
   */
  onTabPortDelivered?: (tab: { tabId: string; sessionId: string; workspace: string }) => void;
  /** Main-owned resource journal, absent when allocation is unavailable. */
  childWorktrees?: Pick<ChildWorktreeResources, "snapshot" | "allocate" | "update" | "read"> & Partial<Pick<ChildWorktreeResources, "findForSession" | "appRunId">>;
  /** utilityProcess.fork (or a fake). */
  fork: HostForkFn;
  /**
   * GitHub #6: reports whether the tab's workspace folder is gone (default:
   * never — a spawn always reaches the fork). Production passes `tabs.ts`'s
   * own `workspaceMissing`; tests opt in.
   */
  workspaceMissing?: (workspace: string) => boolean;
  /**
   * the in-memory "trust once" hash approved for a workspace in this
   * app run (never persisted). Stamped into the fork env as
   * ANYCODE_WORKSPACE_TRUST_ONCE; absent/undefined = no approval.
   */
  workspaceTrustOnce?: (workspace: string) => string | undefined;
  /**
   * part C: the JSON `{NAME: value}` of the MCP secrets this
   * workspace's configs reference, prepared by main (mcp-secret-fork-cache.ts) before
   * the tab is created. Synchronous by design: spawnTabHost cannot await. Absent or
   * undefined => the var is not set.
   */
  mcpSecretsEnv?: (workspace: string) => string | undefined;
  /** Prepare a private MCP hand-off for each root host fork. */
  prepareHostSecrets?: (workspace: string) => Promise<string | undefined>;
  /**
   * the tab's EFFECTIVE "Full browser access" value at fork time.
   * ON stamps ANYCODE_BROWSER_FULL_ACCESS=1; OFF stamps nothing. main deletes any
   * inherited value from its own env at startup, so an OFF host never sees one.
   */
  browserFullAccess?: (tabId: string) => boolean;
  /** the host reported a trust question for this tab (its effective browser access just dropped to OFF). */
  onWorkspaceTrustPending?: (tabId: string) => void;
  /** Resolved host entry script path. */
  hostEntry: string;
  /** new MessageChannelMain() (or a fake). */
  createChannel: () => TabChannel;
  /** The renderer window, or null when there is none (destroyed/pre-create). */
  getWindow: () => WindowLike | null;
  /**

   * its current host env so a key rotation persisted to the vault is picked up by
   * the next respawn without a manager restart. Defaults to `() => process.env`.
   *
   * W10: main resolves the env for a SPECIFIC pinned connection id when
   * given one (a resumed non-active connection, or a tab whose default has since
   * changed), falling back to the active-connection env for `undefined`. Called
   * at every spawn/respawn with `tab.connectionId`, so a mutation-refreshed
   * per-connection env (fresh key after a replace) is picked up on respawn.
   *
   * W10-FIX F3 (layer c, fail-closed fork): returns `undefined` for a
   * pinned NON-active connection whose per-connection env is unavailable (its
   * connection was deleted out from under a mid-flight resume). The spawn path
   * REFUSES to fork on `undefined` rather than falling back to the active
   * connection's env — forking with one connection's credentials while stamping
   * ANOTHER connection's ANYCODE_CONNECTION_ID is the custody defect this closes.
   */
  env?: (connectionId?: string) => NodeJS.ProcessEnv | undefined;
  waitForHostEnv?: (connectionId?: string) => Promise<void> | undefined;
  /**

   * refuses with `not_ready` instead of spawning a keyless host. Absent = always
   * ready (preserves the pre-2.2 behaviour).
   */
  providerReady?: () => boolean;
  /**
   * Availability of a reviewed non-core engine; defaults fail-closed. Codex
   * readiness is per PROFILE (codex-profiles cut §4.2): the optional
   * `codexProfileId` is the profile the spawn will actually run under — the
   * draft's pick on a new tab, the persisted meta pick on a resume — so the gate
   * answers about THAT account, not merely the active one. Absent id = the
   * active profile answers (today's single-profile behaviour; no symmetry).
   */
  engineReady?: (engine: EngineId, codexProfileId?: string) => boolean;
  /**
   * Resolves the DEFAULT Codex account (`settings.codex.activeProfileId`) for a
   * codex child whose parent tab carries no profile of its own — a core or
   * claude tab spawning a Codex subagent. The child must spend the same account
   * a pick-less tab would, never the ambient `~/.codex` plan. Absent = such a
   * child stays ambient. `{ ok: false }` refuses the spawn instead of falling
   * back silently.
   */
  resolveDefaultCodexProfile?: () => Promise<
    { ok: true; codexProfile?: { id?: string; home?: string; authLink?: string } } | { ok: false }
  >;
  engineSwitchEnabled?: () => boolean;
  /** Main-owned Claude orchestration launch intent for root hosts only. */
  claudeOrchestrateEnabled?: () => boolean;
  prepareEngineSwitch?: (target: EngineSwitchTarget, tab: TabHost) => Promise<{ launch: EngineSwitchLaunch; release?: () => void }>;
  commitEngineSwitchIdentity?: (sessionId: string, expectedEngine: EngineId, target: EngineSwitchTarget, identity: EngineSwitchIdentity, workspace: string) => void;
  /** Fresh, engine-specific host-env overlay. It must contain no credentials. */
  engineEnv?: (engine: EngineId, generation: number) => NodeJS.ProcessEnv;
  /**
   * Platform-specific group reaper. Not wired until W0 process-tree evidence
   * exists; tests inject it to prove ownership and stale-message rejection.
   */
  reapEngineProcess?: (registration: EngineProcessRegistration) => void;
  /**
   * Resolves a fresh credential for a host's credential-request (design §3.3,
   * slice 2.5). main injects `() => TokenBroker.getAccessToken(selectedOauthId)`;
   * the resolved token is posted back to the SAME host process (per-proc routing —
   * the host is tab-agnostic). Absent OR resolving `undefined` -> the response
   * carries no `apiKey` and the host falls back to its fork's static env key.
   * Only oauth-mode hosts ever send a request; api_key hosts never do.
   *
   * W10: called with the requesting tab's pinned `connectionId` so the
   * fresh oauth token is minted for THAT connection, not merely the current
   * active one (a resumed session stays on its own account).
   */
  resolveCredential?: (connectionId?: string) => Promise<string | undefined>;
  /**
   * A core host's real request outcome for its pinned connection (W11:
   * runtime auth failure/rate limit/network-server error/successful generation).
   * Called ONLY for a tab with a `connectionId` — an unpinned (legacy) tab has no
   * saved plaquette to paint, so its event is dropped here rather than forwarded
   * with an undefined id. Absent = health tracking off (legacy tests unaffected).
   */
  onProviderHealthEvent?: (connectionId: string, event: ProviderHealthEvent) => void;
  /**
   * A core host's provider-reported quota observation for its pinned
   * connection (response-header quota the model port parsed).
   * Same custody rule as `onProviderHealthEvent` above — called ONLY for a
   * tab with a `connectionId` (the RAW message; main/connection-quota.ts
   * validates the payload at the process boundary before anything reaches
   * settings.json). Absent = quota persistence off (legacy tests unaffected).
   */
  onProviderQuotaEvent?: (connectionId: string, message: unknown) => void;
  /** Replay rejection from the live host, bound to its pinned connection.
   * Main validates the narrow observation before persisting it. */
  onReasoningReplayRejection?: (connectionId: string, message: unknown) => void;
  /**
   * Resolves the immutable providerId of a pinned connection for the tab-port
   * envelope (W10-FIX F2): main injects `(id) => connectionById(...)?.providerId`.
   * Absent OR returning undefined -> the envelope omits BOTH pin fields (an
   * unpinned/legacy tab, or a since-deleted connection), and the renderer's
   * ModelPill falls back to the active connection's catalog + write-target.
   */
  describeConnection?: (connectionId: string) => { providerId: string } | undefined;
  /**
   * Resolves an EXPLICIT `Agent(tier:"session", provider:…)` request's provider
   * id to a live connection id (CUT-S2 §2.6.4), called synchronously
   * from inside the admission section — main already holds the connections
   * registry in memory (the same fact `env(connectionId)` relies on), so this
   * never needs to be async. Returning `undefined` (unknown/deleted provider
   * id) fails the spawn closed with `not_ready` (§2.7) rather than silently
   * falling back to the parent's own connection. Absent = no explicit
   * `provider` request can ever succeed (every `provider` value is treated as
   * unresolvable) — every test/host that never wires this simply cannot honor
   * a cross-connection spawn, which is the safe default.
   */
  resolveProviderConnection?: (provider: string) => string | undefined;
  resolveChildRoute?: (value: string) => { ok: true; connectionId: string; model?: string } | { ok: false; detail: string };
  /** Existence check against the live connections registry for a profile-declared exact connection id. */
  resolveChildConnection?: (connectionId: string) => string | undefined;
  /**
   * Prepares ONE already-resolved connection id for a child fork, resolveResumePin's
   * protocol: synchronous existence check + pin reservation, await env priming,
   * post-await existence re-check. ok:true carries a release() the caller MUST
   * invoke after the child tab is registered (or on any failure). Never re-resolves.
   */
  prepareChildConnection?: (connectionId: string) =>
    Promise<{ ok: true; release: () => void } | { ok: false }>;
  /** Reject a core model override before creating a child or sending a request. */
  validateChildModel?: (model: string, connectionId: string | undefined) => string | void;
  onFileActivityLifecycle?: (tabId: string) => void;
  onFileActivity?: (tabId: string, proc: UtilityProcess, message: unknown) => boolean;
  registerPeerDrain?: (envelope: AgentDelivery["envelope"], recipient: PeerHost) => boolean;
  onSessionPeerDrain?: (proc: UtilityProcess, request: unknown) => Promise<unknown>;
  releasePeerDrain?: (proc: UtilityProcess, request: unknown) => void;
  onSessionPeerRequest?: (tabId: string, proc: UtilityProcess, request: unknown) => Promise<SessionPeerResponse | null>;
  /**
   * Preview control-plane delegate (night-track wave-1 cut §2.3/§2.5,
   * 96-A): main routes a host's `PREVIEW_REQUEST_TYPE`/`PREVIEW_ARTIFACTS_TYPE`
   * control-plane messages here unchanged, tabId-scoped — `main/index.ts` binds
   * both to the same `PreviewHost` instance (`preview/preview-host.ts`). Neither
   * is awaited here: `PreviewHost.handleRequest` never rejects (it always posts
   * its own correlated response) and `handleArtifacts` is fire-and-forget by
   * design (turn-end auto-open is best-effort). Absent = preview support is not
   * wired (both messages are silently dropped, matching every other
   * as-yet-unhandled control-plane type here).
   */
  onPreviewRequest?: (tabId: string, message: PreviewRequestMessage) => void;
  onPreviewArtifacts?: (tabId: string, message: PreviewArtifactsMessage) => void;
  /**
   * Fires once a tab is actually gone (closeTab, NOT a host respawn — the two
   * are never the same thing here, design §2.2). main wires this to
   * `PreviewHost.closeForTab`, so a closed tab's preview windows never outlive
   * it. Absent = no-op (every pre-96-A caller/test).
   */
  onTabClosed?: (tabId: string) => void;
  /** fires after a tab is registered (the service supervisor reconciles on it). Absent = no-op. */
  onTabOpened?: (tabId: string) => void;
  /** accepted handle pinned as the agent tab title. */
  agentTitleOf?: (sessionId: string) => string | undefined;
  /** stamps `openedByAgent` on root tab-port envelopes. Absent = never. */
  isAgentOpenedSession?: (sessionId: string) => boolean;
  now?: () => number;
  genId?: () => string;
  limits?: Partial<BreakerLimits>;
  /** LIVE limit values read from settings. `undefined` (unset/unreadable) falls back to `limits`/constants VERBATIM — the explicit-injection path is never clamped. */
  maxTabs?: () => number | undefined;
  /**
   * GitHub #17 slice B: resolved for the OWNING tab's project root
   * (the reader receives the workspace string), because the effective cap
   * depends on the project's selected role profile. Functions that ignore the
   * argument remain valid test doubles (an untyped `() => number | undefined`
   * satisfies `(workspace: string) => number | undefined`).
   */
  childRunsPerParentMax?: (workspace: string) => number | undefined;
  childRunsGlobalMax?: () => number | undefined;
  logger?: TabLogger;
  /**
   * records a safe, fixed-vocabulary reason into the SAME
   * per-session diagnostics file the host writes, for the two cases where no
   * host process survives to write one itself (a fail-closed fork refusal and
   * a breaker give-up). Main owns the diagnostics directory; absent in legacy
   * tests.
   */
  recordHostFailure?: (sessionId: string, reason: HostFailureReason, exitCode?: number, stderr?: string, signal?: string) => void;
}

export type CreateTabResult =
  /**
   * `deferred` means the first fork is parked in `waitForHostEnv` (a provider
   * refresh) and has not run yet. `createTabAwaitingInitialSpawn` resolves it
   * before reporting (GitHub #6) — that is the entry point every NEW-session
   * caller uses; only `createTab` returns it unresolved.
   */
  | { ok: true; tab: TabHost; deferred?: boolean }
  | {
      ok: false;
      reason: "max_tabs" | "already_open" | "not_ready" | "folder_not_found" | "worktree_unavailable";
      worktreePath?: string;
      detail?: string;
      focusTabId?: string;
      openTabs?: number;
      maxTabs?: number;
      /** folder_not_found: the workspace path whose directory is gone (GitHub #6). */
      workspace?: string;
    };

/**
 * GitHub #6: how a NEW session's deferred first fork ended. A deferred fork is
 * the one createTab used to report as an immediate success, which let the
 * workspace folder disappear during the provider refresh without anyone
 * noticing in time to keep the caller's draft (or the Sessions API's answer).
 */
export type DeferredInitialSpawnOutcome =
  | { ok: true; tab: TabHost }
  | { ok: false; reason: "folder_not_found" | "not_ready"; workspace?: string };

/** The arguments of `createTab` / `createTabAwaitingInitialSpawn`. */
export interface CreateTabParams {
  /** Main custody guard, re-run immediately before a deferred first fork. */
  initialSpawnAllowed?: () => boolean;
  workspace: string;
  projectRoot?: string;
  worktree?: WorktreeIdentity;
  childWorktree?: ChildWorktreeReceipt;
  sessionId: string;
  resume: boolean;
  historyOnly?: boolean;
  engine?: EngineId;
  /** Draft engine model/preset ids. Opaque here; the host validates them. */
  engineModel?: string;
  enginePreset?: string;
  /**
   * Resolved Codex profile argv values (`codex-profiles`) — id plus, when the
   * registry says so, a linkedHome path (`home`) or an auth-link target.
   * Already resolved/validated by main's registry; the host re-validates
   * fail-closed. See TabHost.codexProfile.
   */
  codexProfile?: { id?: string; home?: string; authLink?: string };
  /** Pinned provider connection (core only); stamped into the fork env + persisted by the host. */
  connectionId?: string;
  /** Per-fork ANYCODE_MODEL override (S4-1 arm 2): the imported-session model pick; see TabHost.modelOverride. */
  modelOverride?: string;
  resumeForkModel?: "import" | "rebind";
  onDeferredInitialSpawn?: () => void;
  /**
   * GitHub #6: runs synchronously immediately BEFORE a deferred first fork
   * delivers its port. `deliverTabPort` builds that envelope from live state
   * (`isAgentOpenedSession`/`agentTitleOf`), so attribution a caller registers
   * only after `createTabAwaitingInitialSpawn` reports would miss the FIRST
   * envelope — no agent badge, wrong sidebar title. Registering it here puts it
   * in that envelope without moving the delivery (the await resolves a microtask
   * later, strictly after the port already went out).
   */
  beforeDeferredPortDelivery?: (tab: TabHost) => void;
  deferPublication?: boolean;
}

export type { CloseTabResult };

/**
 * Read-only main-plane view of one live tab (design/phase-2-smoke-channel.md
 * §3.1/§4.1): the smoke channel puts this beside the renderer-plane snapshot so
 * a divergence is itself assertable. `pid` (the host utilityProcess pid) lets
 * the smoke matrix target a specific tab's host with `kill -9` in the crash
 * cases (V8), and `state` exposes the breaker verdict (running/crash_looped/
 * closing) that the renderer never sees.
 */
export interface TabSummary {
  tabId: string;
  workspace: string;
  sessionId: string;
  /** Present only when the session runs in a worktree of a different project folder. */
  projectRoot?: string;
  state: TabHost["state"];
  activityState?: SessionActivityState;
  activitySnapshot?: SessionActivitySnapshot;
  hostFailure?: HostFailure;
  missingWorkspace?: boolean;
  engine?: EngineId;
  pid: number | null;
  /**
   * Present only for a child-session tab (CUT-S2 §2.6.4's "listTabs()
   * — add the childOf projection"), for the automation `/state` projection
   * (S2d, not this slice) — never surfaced to the ordinary renderer, which
   * only ever sees root tabs via the port-envelope/tab-registry path.
   */
  childOf?: { parentTabId: string; requestId: string };
}

/**
 * Read-only projection of one admitted child-session run (CUT-S2
 * §2.6.4 S2d, `automation/handlers.ts`'s `GET /state` `childRuns`): a
 * field-for-field read of the manager's private `childRuns` ledger entry,
 * excluding what does not belong outside the manager (the held `prompt`,
 * the internal `startDeadline` timer) and adding the child tab's own live
 * host `pid` (joined off `tabs`), which the ledger entry itself does not
 * carry. Declared structurally identical to (but independent of)
 * `automation/handlers.ts`'s own local `ChildRunSummary` — that module
 * cannot import this one without a circular dependency (tabs.ts sits below
 * automation/).
 */
export interface ChildRunSummary {
  requestId: string;
  parentSessionId: string;
  childTabId: string;
  childSessionId: string;
  state: "starting" | "running" | "cancelling";
  pid: number | null;
  /** Effective stamped budget and model override for dev automation. */
  maxTurns?: number;
  model?: string;
  /**
   * GitHub #17 slice F: the child tab's ACTUAL fork time on
   * this manager's injected clock (`tabs.get(...).spawnedAt`), so the live
   * acceptance driver can measure fork→tool-result delivery. `null` for a
   * provider preparation that has not registered a child tab yet. Read-only
   * dev-automation projection only — never added to the production
   * ChildRunEvent protocol.
   */
  forkedAt: number | null;
}

export class TabHostManager {
  private readonly perfSpawns = new WeakMap<TabHost, { child?: UtilityProcess; start: number; started?: number; delivered?: number; resume: number }>();
  private readonly tabs = new Map<string, TabHost>();
  private readonly pendingCoreRebinds = new WeakMap<TabHost, {
    priorEffort?: ReasoningEffort;
    outcome: Promise<boolean>;
    finish: (committed: boolean) => void;
  }>();
  private readonly closingTabs = new Set<string>();
  /**
   * Tabs created with `deferPublication` (Sessions API session creation with an
   * explicit effort): fully live hosts that are NOT yet part of the application
   * or public API surface. They occupy capacity and hold their session binding,
   * but are hidden from `listTabs()`, never get a renderer port, and never run
   * the publication hooks — so no first message, restored prompt or renderer
   * prompt can start before the effort is configured. Main publishes with
   * `publishPreparedTab()` or discards with `abortPreparedTab()`.
   */
  private readonly unpublishedTabs = new Set<string>();
  /* */
  private readonly bindings = new Map<string, string>();
  /**
   * parentTabId -> the set of that parent's currently-tracked child tabIds
   * (CUT-S2 §2.6.4). A childTabId lives in this set for EXACTLY the
   * same span it lives in `childRuns` under its own requestId (added
   * together at admission, removed together by `finalizeChildRun`) — this is
   * the per-parent quota index AND the drain-cascade's iteration surface.
   */
  private readonly childrenByParentTab = new Map<string, Set<string>>();
  /** requestId -> the one admitted run it correlates (§2.6.4); its SIZE is the global quota's live count. */
  private readonly childRuns = new Map<string, ChildRunLedgerEntry>();
  /**
   * `childSpawnKey(parentSessionId, spawnToolCallId)` -> the one live
   * requestId currently holding that pair (CUT-S2 §10.5 item 3). The
   * SQLite v13 unique index (`idx_sessions_parent_spawn`) only guards the
   * DURABLE row once a child session has actually been persisted — it
   * cannot see a second spawn for the SAME pair racing the first inside
   * this process's memory, before either child's row exists yet. This map
   * is `childRuns`'s admission-time twin for that pair: reserved in the
   * exact same synchronous admission section (`spawnChild`) that reserves
   * `childRuns`/`childrenByParentTab`, and released by the exact same single
   * `finalizeChildRun` (or `spawnChild`'s own fork-failure rollback) — so a
   * pair can never outlive the run it names, on ANY of the terminal paths
   * (completed/error/cancelled/crash/start-deadline) that lead there.
   *
   * slice 1 amendment: `spawnChild` now reserves a pair's entry HERE
   * the moment the dedup check passes — one step BEFORE it is known whether
   * the request will admit immediately or park in `childSpawnQueue` — rather
   * than only once `childRuns`/`childrenByParentTab` are also written. A
   * parked request is therefore just as dedup-protected as a running one; it
   * is released by the same `finalizeChildRun`/rollback paths above, plus
   * `purgeChildSpawnWaiters` for a waiter that dies before ever admitting.
   */
  private readonly childSpawnKeys = new Map<string, string>();
  /** childSessionId -> finished core child (insertion order = age), see `ResumableChild`. */
  private readonly resumableChildren = new Map<string, ResumableChild>();
  /**
   * `childSpawnKey(parent, follow-up spawnToolCallId)` -> the continued child's
   * session id. The child's row keeps its FIRST spawn's call id, so a
   * follow-up card's transcript lookup needs this alias (app-run lifetime).
   */
  private readonly followUpAliases = new Map<string, string>();
  /**
   * FIFO arrival order of currently-queued `requestId`s (slice 1) — 
   * one manager-wide queue, not one per parent: a slot freed by ANY parent's
   * `finalizeChildRun` can admit a waiter belonging to a DIFFERENT parent
   * (it was blocked on the GLOBAL cap, not its own per-parent one), so
   * wake-up must scan arrival order across every parent at once rather than
   * only the freed parent's own backlog. Bounded by `CHILD_SPAWN_QUEUE_MAX`.
   */
  private readonly childSpawnQueue: string[] = [];
  /** requestId -> the parked spawn request `childSpawnQueue` orders (slice 1); see `ChildSpawnWaiter`'s own doc for why this is not simply folded into `childRuns`. */
  private readonly childSpawnWaiters = new Map<string, ChildSpawnWaiter>();
  /**
   * Parent tabIds with a `drainChildren` pass currently in flight, refcounted
   * because two teardown paths can legally overlap on one tab (`handleExit`
   * fires its drain with `void` and does not await it, so a `closeTab` or
   * `rebindTab` arriving mid-respawn starts a second pass while the first is
   * still awaiting reaps) — a plain Set would let whichever pass finished
   * first clear the flag out from under the other.
   *
   * A drain is exactly the window in which the per-parent cap is guaranteed
   * FULL and yet meaningless: every child is `cancelling`, and §0.7 has
   * `cancelling` hold its slot until a real reap. Parking a request there
   * would therefore park it in every case rather than the rare one, and the
   * waiter would then be admitted by `pumpChildSpawnQueue` as those very
   * reaps land — forking a brand-new child into a parent that is midway
   * through being torn down, rebound to a different account, or rehosted to
   * a different workspace. `rebindTab` and the rehost path hold no `closing`
   * seal while they drain (only `closeTab` does, and `handleExit` instead
   * nulls `proc`), so tab state alone cannot distinguish this window.
   */
  private readonly drainingParents = new Map<string, number>();
  private readonly rebindings = new Set<string>();
  private readonly deferredRegistrationRollbacks = new Map<string, () => void>();
  /**
   * GitHub #6: one waiter per NEW session whose first fork is parked in
   * `waitForHostEnv` — resolved by that fork's own completion (success, refusal
   * or a folder that vanished during the wait) so `createTabAwaitingInitialSpawn`
   * reports the real outcome instead of a premature success.
   */
  private readonly deferredInitialSpawnWaiters = new Map<string, (outcome: DeferredInitialSpawnOutcome) => void>();
  private readonly spawnAttempts = new WeakMap<TabHost, number>();
  /**
   * `UtilityProcess` references whose `shutdownTabHost` call hit its
   * `exitDeadlineMs` timeout and force-killed rather than seeing a real exit
   * (fix-wave F2), mapped to whatever `tab.engineProcess`
   * registration existed for that tab AT THE MOMENT of the force-kill (`null`
   * if none) — review T3's snapshot, taken before `shutdownTabHost` nulls
   * `tab.proc` and before any later respawn could reset `tab.engineProcess`
   * out from under it. Populated right before that same nulling — the moment
   * `handleChildExit`'s (children) and `reapEngineProcess`'s (all tabs)
   * ordinary `tab.proc !== child` staleness guards would otherwise treat the
   * process's LATE, genuinely-still-pending exit as belonging to an
   * already-superseded generation and drop it: for a child, never calling
   * `finalizeChildRun` (the slot/dedup-key leak, F2); for any tab with an
   * external engine, never reaping it (the orphaned process-group leak, T3).
   * Consumed (and removed) the first time that late exit is actually
   * processed by `handleExit`, whether the tab turns out to be a child or a
   * root — a root's OWN `state === "closing"` respawn-suppression guard
   * never needed the F2 half of this (children never respawn, so `forceKilled`
   * is the only legitimate cause of staleness there), but a root CAN carry an
   * `engineProcess`, so the T3 half applies to roots specifically.
   */
  private readonly forceKilledExits = new Map<UtilityProcess, EngineProcessRegistration[] | null>();
  private readonly limits: BreakerLimits;
  private readonly maxTabsReader?: () => number | undefined;
  private readonly childPerParentReader?: (workspace: string) => number | undefined;
  private readonly childGlobalReader?: () => number | undefined;
  private readonly env: (connectionId?: string) => NodeJS.ProcessEnv | undefined;
  private readonly isReady: () => boolean;
  private readonly isEngineReady: (engine: EngineId, codexProfileId?: string) => boolean;
  private readonly now: () => number;
  private readonly genId: () => string;
  private readonly logger: TabLogger;
  private readonly forwardStdout: (chunk: Buffer) => void;
  private readonly forwardStderr: (chunk: Buffer) => void;
  /** Fork count within the current storm window; reset by any healthy run. */
  private stormForks = 0;
  /**
   * utility processes killed on purpose to apply a trust decision.
   * Their exit re-forks WITHOUT rapid-respawn or storm accounting (restartTabHost).
   */
  private readonly deliberateRestarts = new Set<UtilityProcess>();
  /** Set once quit begins: suppresses all respawn and host-exited notifications. */
  private quitting = false;

  constructor(private readonly deps: TabHostManagerDeps) {
    const usable = deps.hostOutputUsable ?? hostOutputUsable;
    this.forwardStdout = guardedHostForwarder(process.stdout, usable(process.stdout));
    this.forwardStderr = guardedHostForwarder(process.stderr, usable(process.stderr));
    this.limits = { ...DEFAULT_BREAKER_LIMITS, ...deps.limits };
    this.maxTabsReader = deps.maxTabs;
    this.childPerParentReader = deps.childRunsPerParentMax;
    this.childGlobalReader = deps.childRunsGlobalMax;
    this.env = deps.env ?? (() => process.env);
    this.isReady = deps.providerReady ?? (() => true);
    this.isEngineReady = deps.engineReady ?? ((engine) => engine === "core" && this.isReady());
    this.now = deps.now ?? Date.now;
    this.genId = deps.genId ?? randomUUID;
    this.logger = deps.logger ?? console;
  }

  /**
   * Number of live ROOT tabs (CUT-S2 §2.6.4: "atCapacity()/count()
   * — roots only"). A child session is not an application "tab" from
   * MAX_TABS's perspective — it never counted against it, and never will.
   */
  count(): number {
    return this.rootCount();
  }

  /** Host processes currently attached, hidden child tabs included. */
  liveHostCount(): number {
    return [...this.tabs.values()].filter(tab => tab.proc).length;
  }

  private rootCount(): number {
    let n = 0;
    for (const tab of this.tabs.values()) {
      if (tab.childOf === undefined) {
        n++;
      }
    }
    return n;
  }

  /**
   * Read-only snapshot of every live tab's main-plane facts (design
   * §3.1/§4.1), root AND child alike — the automation server's `GET /state`
   * (S2d, not this slice) needs to see children too, tagged via `childOf`, to
   * project the child-run ledger next to the renderer's (child-blind) store.
   */
  private readonly peerTurns = createSessionPeerTurns();
  private readonly peerTerminalListeners = new Set<(sessionId: string, event: import("../shared/session-peers.js").SessionPeerTurnEvent) => void>();
  onSessionPeerTerminal(listener: (sessionId: string, event: import("../shared/session-peers.js").SessionPeerTurnEvent) => void): () => void {
    this.peerTerminalListeners.add(listener);
    return () => { this.peerTerminalListeners.delete(listener); };
  }
  private readonly communicationListeners = new Set<(sessionId: string, delivery: AgentDelivery) => void>();
  onCommunicationDelivery(listener: (sessionId: string, delivery: AgentDelivery) => void): () => void {
    this.communicationListeners.add(listener);
    return () => { this.communicationListeners.delete(listener); };
  }

  /**
   * Narrow production RPC; pins both tab and process generation at dispatch.
   * `allowNonRunning` (GitHub #18) is for read-only diagnostics reads that
   * must also work on a host that is still starting or whose boot failed:
   * without it, an export could not ask the very host it needs to describe.
   */
  communicationRequest(
    sessionId: string,
    operation: string,
    payload?: unknown,
    expectedWorkspace?: string,
    // Optional per-request bound (session preparation must never outlive its
    // own deadline by a single request's default timeout).
    requestOptions?: { timeoutMs?: number; allowNonRunning?: boolean },
  ): Promise<unknown> {
    const tab = [...this.tabs.values()].find((t) => t.sessionId === sessionId);
    const stateOk = tab !== undefined && (requestOptions?.allowNonRunning === true || tab.state === "running");
    if (!tab?.proc || !stateOk || (expectedWorkspace !== undefined && tab.workspace !== expectedWorkspace)) return Promise.reject(new Error("Session host unavailable"));
    const proc = tab.proc;
    if (this.deps.onSessionPeerRequest && operation === "send_message") {
      const envelope = payload as AgentDelivery["envelope"];
      if (envelope?.recipientSessionId === sessionId && typeof envelope.messageId === "string") this.peerTurns.expectMessage(proc, envelope.messageId);
    }
    const peerDrainRegistered = operation === "send_message" && this.deps.registerPeerDrain?.(payload as AgentDelivery["envelope"], this.peerHost(tab.tabId)!) === true;
    const requestId = randomUUID();
    const timeoutMs = requestOptions?.timeoutMs !== undefined ? Math.max(1, requestOptions.timeoutMs) : 20000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Host response timed out; delivery unknown")), timeoutMs);
      const onMessage = (raw: unknown) => {
        const message = raw as { type?: string; requestId?: string; result?: unknown; error?: string };
        if (message?.type !== "communication_response" || message.requestId !== requestId) return;
        const result = message.result as { ok?: boolean; status?: unknown } | undefined;
        const status = operation === "get_session_status" ? result
          : (operation === "set_session_effort" || operation === "set_session_model" || operation === "set_session_mode" || operation === "set_session_options") && result?.ok === true ? result.status : undefined;
        if (!message.error && tab.proc === proc && status && typeof status === "object") {
          const fields = status as Record<string, unknown>;
          if (fields.mode !== undefined && fields.pendingMode === undefined && tab.lastCommunicationStatus) {
            delete tab.lastCommunicationStatus.pendingMode;
          }
          tab.lastCommunicationStatus = { ...tab.lastCommunicationStatus, ...Object.fromEntries(
            ["model", "mode", "pendingMode", "effort", "steering", "supportedEfforts", "appliedEffort", "effortPending"]
              .filter((key) => fields[key] !== undefined).map((key) => [key, fields[key]]),
          ) };
        }
        finish(message.error ? new Error(message.error) : undefined, message.result);
      };
      const onExit = () => finish(new Error("Host disconnected; delivery unknown"));
      const finish = (error?: Error, result?: unknown) => {
        clearTimeout(timer);
        proc.removeListener("message", onMessage);
        proc.removeListener("exit", onExit);
        if (error) reject(error); else resolve(result);
      };
      proc.on("message", onMessage);
      proc.once("exit", onExit);
      try { proc.postMessage({ type: "communication_request", requestId, operation, payload, ...(peerDrainRegistered ? { peerDrainRegistered: true } : {}) }); }
      catch (error) { finish(error instanceof Error ? error : new Error("Host unavailable")); }
    });
  }

  /** Main-owned metadata and the last host status survive host restarts. */
  communicationStatusDetails(sessionId: string): Record<string, unknown> {
    const tab = [...this.tabs.values()].find((t) => t.sessionId === sessionId);
    if (!tab) return {};
    const model = tab.modelOverride ?? (tab.engine === "core" || !tab.initialResume ? tab.engineModel : null);
    const effort = tab.effortOverride ?? (!tab.initialResume ? tab.engineEffort : null);
    return { engine: tab.engine, ...(model != null ? { model } : {}),
      ...(effort != null ? { effort } : {}), ...tab.lastCommunicationStatus };
  }

  peerHost(tabId: string): PeerHost | undefined {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.engine === "acp" || this.unpublishedTabs.has(tabId)) return undefined;
    return { tabId, sessionId: tab.sessionId, proc: tab.proc, generation: tab.hostGeneration,
      turnContext: tab.proc ? this.peerTurns.active(tab.proc) : undefined,
      workspace: tab.workspace, workspaceKey: tab.peerWorkspaceKey ?? "",
      live: tab.state === "running" && tab.proc !== null, root: !tab.childOf,
      // Every engine reports its Core-equivalent authority through mode_changed and
      // orchestrate_changed: Core its live mode, Claude/Codex the mapped preset
      // (narrower of applied and pending). Unknown or absent reports stay read-only.
      restricted: !!tab.childOf, readOnly:
        !(tab.orchestrate === true || tab.permissionMode === "build" || tab.permissionMode === "edit" ||
          tab.permissionMode === "auto" || tab.permissionMode === "yolo"),
      title: this.deps.agentTitleOf?.(tab.sessionId),
      model: tab.modelOverride ?? (tab.engine === "core" || !tab.initialResume ? tab.engineModel : undefined) ?? undefined,
      effort: tab.effortOverride ?? (!tab.initialResume ? tab.engineEffort : undefined) ?? undefined,
      engine: tab.engine, activity: tab.activityState ?? "idle" };
  }

  listTabs(): ReadonlyArray<TabSummary> {
    return [...this.tabs.values()]
      // A prepared (unpublished) tab is not a session anyone may see yet: the
      // Sessions API must not be able to address it, and the renderer never
      // received a port for it.
      .filter((tab) => !this.unpublishedTabs.has(tab.tabId))
      .map((tab) => ({
      tabId: tab.tabId,
      workspace: tab.workspace,
      sessionId: tab.sessionId,
      ...(tab.projectRoot !== tab.workspace ? { projectRoot: tab.projectRoot } : {}),
      state: tab.state,
      activityState: tab.activityState ?? "idle",
      ...(tab.activitySnapshot ? { activitySnapshot: tab.activitySnapshot } : {}),
      pid: tab.proc?.pid ?? null,
      ...(tab.hostFailure ? { hostFailure: tab.hostFailure, engine: tab.engine } : {}),
      ...(tab.missingWorkspace ? { missingWorkspace: true, engine: tab.engine } : {}),
      ...(tab.childOf !== undefined
        ? { childOf: { parentTabId: tab.childOf.parentTabId, requestId: tab.childOf.requestId } }
        : {}),
    }));
  }

  /**
   * Read-only snapshot of every live admitted child-session run (design
   * §3.1/§4.1, CUT-S2 §2.6.4 S2d), for the automation server's
   * `GET /state` `childRuns` projection — the ledger's own admission
   * `state` ("starting"|"running"|"cancelling"), not a tab's breaker
   * `state` ("running"|"crash_looped"|"closing").
   */
  listChildRuns(): ReadonlyArray<ChildRunSummary> {
    return [...this.childRuns.values()].map((e) => ({
      requestId: e.requestId,
      parentSessionId: e.parentSessionId,
      childTabId: e.childTabId,
      childSessionId: e.childSessionId,
      state: e.state,
      pid: this.tabs.get(e.childTabId)?.proc?.pid ?? null,
      forkedAt: this.tabs.get(e.childTabId)?.spawnedAt ?? null,
      ...(this.tabs.get(e.childTabId)?.childOf?.maxTurns !== undefined ? { maxTurns: this.tabs.get(e.childTabId)!.childOf!.maxTurns } : {}),
      ...(this.tabs.get(e.childTabId)?.modelOverride !== undefined ? { model: this.tabs.get(e.childTabId)!.modelOverride } : {}),
    }));
  }

  private readonly observedExits = new WeakSet<UtilityProcess>();
  private readonly crashedWorktrees = new WeakMap<TabHost, string>();
  private readonly uncertainWorktreeWriters = new WeakSet<TabHost>();
  private readonly worktreeHosts = new WeakMap<TabHost, UtilityProcess>();
  private readonly hostShutdowns = new WeakMap<UtilityProcess, Promise<void>>();
  /** Hosts being replaced by a startup recovery: their exit is expected and never finalizes the run. */
  private readonly recoveringHosts = new WeakSet<UtilityProcess>();
  private readonly worktreeSettlements = new WeakMap<ChildWorktreeReceipt, Promise<{ phase: string; reason: string }>>();
  private readonly settlingChildRuns = new Map<string, Promise<void>>();

  /** Shared by terminal, close, quit and failed creation; never retried on late exit. */
  settleManagedWorktree(receipt: ChildWorktreeReceipt, tab?: TabHost): Promise<{ phase: string; reason: string }> {
    const existing = this.worktreeSettlements.get(receipt);
    if (existing) return existing;
    const settle = async () => {
      const resources = this.deps.childWorktrees;
      if (!resources) return { phase: "unknown", reason: "Resource journal unavailable" };
      const host = tab && this.worktreeHosts.get(tab);
      if (!tab || !host) {
        await resources.update(receipt, "retained", "Creation did not start a host; checkout and branch retained");
        return { phase: "retained", reason: "Creation did not start a host; checkout and branch retained" };
      }
      const crash = this.crashedWorktrees.get(tab);
      if (this.engineRegistrations(tab).length > 0) this.uncertainWorktreeWriters.add(tab);
      if (!this.observedExits.has(host)) await this.shutdownTabHost(tab);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<{ phase: string; reason: string }>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          const reason = "Settlement deadline expired; inspect checkout and branch manually";
          void resources.update({ ...receipt }, "unknown", reason).catch(() => {});
          resolve({ phase: "unknown", reason });
        }, CHILD_WORKTREE_CLEANUP_DEADLINE_MS);
      });
      const cleanup = crash
        ? resources.update({ ...receipt }, "unknown", crash).then(() => ({ phase: "unknown", reason: crash }),
          () => ({ phase: "unknown", reason: `${crash}; receipt update failed` }))
        : settleChildWorktree({ resources, receipt, signal: controller.signal,
        permission: { appRunId: receipt.appRunId, childSessionId: tab.sessionId,
          actualExit: this.observedExits.has(host), admissionStopped: tab.state === "closing",
          writersStopped: this.observedExits.has(host) && !this.uncertainWorktreeWriters.has(tab) && this.engineRegistrations(tab).length === 0 },
        hasOtherClaims: async () => [...this.tabs.values()].some(other => other !== tab &&
          (other.workspace === receipt.path || other.workspace.startsWith(receipt.path + sep) || other.childWorktree?.id === receipt.id)),
      });
      try { return await Promise.race([cleanup, deadline]); }
      finally { if (timer !== undefined) clearTimeout(timer); }
    };
    const pending = settle().catch(() => ({ phase: "unknown", reason: "Settlement failed; inspect the receipt and checkout manually" }))
      .then(disposition => {
        receipt.phase = disposition.phase as ChildWorktreeReceipt["phase"];
        receipt.reason = disposition.reason;
        return disposition;
      });
    this.worktreeSettlements.set(receipt, pending);
    return pending;
  }

  private readonly managedSessions = new Map<string, ChildWorktreeReceipt>();

  managedContinuationRefusal(sessionId: string, workspace?: string): { detail: string; worktreePath?: string } | undefined {
    try {
      const receipt = this.managedSessions.get(sessionId) ?? this.deps.childWorktrees?.findForSession?.(sessionId, workspace);
      if (!receipt) return undefined;
      const stale = this.deps.childWorktrees?.appRunId !== receipt.appRunId && ["intent", "active"].includes(receipt.phase);
      const recovery = stale
        ? `Previous app run; completion unconfirmed. Inspect manually at ${receipt.path} (${receipt.branch}); no automatic cleanup.`
        : receipt.phase === "active"
        ? `The existing session is not continued; ${this.sessionOpenInTab(sessionId, true) ? "switch to its open tab" : "no open tab is available"}.`
        : receipt.phase === "retained"
          ? `Inspect retained work at ${receipt.path} (${receipt.branch}).`
          : receipt.phase === "removed"
            ? `The folder was removed (${receipt.path}); branch ${receipt.branch} was kept.`
            : receipt.phase === "not-created" || receipt.phase === "intent"
              ? "Inspect the resource journal; checkout creation was not confirmed."
              : `Inspect the resource journal and check whether any work remains at ${receipt.path} (${receipt.branch}).`;
      return { worktreePath: ["intent", "not-created"].includes(receipt.phase) ? undefined : receipt.path, detail: `Managed worktree sessions cannot resume or reopen. Start a new session. ${recovery}` };
    } catch (error) { return { detail: error instanceof Error ? error.message : "Worktree receipts could not be verified. Inspect the resource journal before starting a new session." }; }
  }

  get childWorktreeResources() { return this.deps.childWorktrees; }

  atCapacity(): boolean {
    return this.rootCount() >= this.effectiveMaxTabs();
  }

  /**
   * How many live child sessions (background executors or session-tier
   * subagents) are currently tracked under `parentTabId` (GitHub #33).
   *
   * Read straight off `childrenByParentTab`, the same index `drainChildren`
   * empties: an entry exists from `admitChildSpawn` until `finalizeChildRun`
   * releases it, so the count is exactly the set a rebind/close/relocate
   * would cancel — nothing more (a queued waiter has no host to cancel and
   * is reported as 0 here) and nothing less (a child still tearing down is
   * still a child that would be cut off).
   */
  runningChildCount(parentTabId: string): number {
    return this.childrenByParentTab.get(parentTabId)?.size ?? 0;
  }

  /** Settings value -> clamped; NO reader value -> `limits.maxTabs` verbatim (test injection of 1/3 must survive). */
  private effectiveMaxTabs(): number {
    const configured = this.maxTabsReader?.();
    return configured === undefined
      ? this.limits.maxTabs
      : clampSessionLimit("maxTabs", configured) ?? this.limits.maxTabs;
  }

  /** capacity facts for the refusal copy. */
  capacity(): { open: number; max: number } {
    return { open: this.rootCount(), max: this.effectiveMaxTabs() };
  }

  /** Projection for start-screen intent, independent of native readiness. */
  claudeOrchestrationIntentEnabled(): boolean {
    return this.deps.claudeOrchestrateEnabled?.() === true;
  }

  /**

   * the tab-ipc create path can refuse `not_ready` BEFORE prompting for a
   * workspace; createTab enforces it authoritatively regardless.
   */
  canSpawn(engine: EngineId = "core", codexProfileId?: string): boolean {
    // SLICE-CC C5 (cut §1.4): the CC-A hard refusal of `claude` is REMOVED here
    // now that `host/index.ts`'s boot() switch dispatches a real `bootClaude`
    // branch — a claude spawn can no longer land on the core boot path. Claude
    // now answers from the same authority every other engine does:
    // `isEngineReady`, which main/index.ts wires to the doctor's confirmed
    // readiness (version-compatible AND signed in).
    return this.isEngineReady(engine, codexProfileId);
  }

  getTab(tabId: string): TabHost | undefined {
    return this.tabs.get(tabId);
  }

  /** The continued child session a follow-up run's card (its own spawnToolCallId) refers to, if any. */
  followUpChildSessionId(parentSessionId: string, spawnToolCallId: string): string | undefined {
    return this.followUpAliases.get(childSpawnKey(parentSessionId, spawnToolCallId));
  }

  /* */
  sessionOpenInTab(sessionId: string, publishedRunningOnly = false): string | undefined {
    const id = this.bindings.get(sessionId);
    if (publishedRunningOnly && (id === undefined || this.unpublishedTabs.has(id) || this.tabs.get(id)?.state !== "running")) return undefined;
    return id;
  }

  /**
   * The set of provider connection ids pinned to a LIVE session (W10).
   * Main reads it to (a) keep each pinned connection's fork-env fresh across a
   * settings mutation, and (b) refuse deleting a connection an open session still
   * depends on (delete-guard). Excludes legacy/unpinned tabs (no connectionId).
   */
  pinnedConnectionIds(): Set<string> {
    const ids = new Set<string>();
    for (const tab of this.tabs.values()) {
      if (tab.connectionId !== undefined) {
        ids.add(tab.connectionId);
      }
    }
    return ids;
  }

  /**
   * Creates a tab, binds its session, and spawns the first host. Enforces the
   * session->tab binding (already_open) and MAX_TABS. Does NOT deliver the port
   * — the caller does that once (createTab flow) after the renderer exists.
   */
  createTab(params: CreateTabParams): CreateTabResult {
    if (params.resume) {
      const refusal = this.managedContinuationRefusal(params.sessionId, params.workspace);
      if (refusal) return { ok: false, reason: "worktree_unavailable", ...refusal };
    }

    // secret-clear on an open window lets `+` spawn a host with no provider key.
    const engine = params.engine ?? "core";
    // Gate on the profile this spawn will actually run under (codex-profiles
    // S3-1), not merely the active one — a ready non-active pick must be able to
    // spawn even while the active account is signed out.
    if (!params.historyOnly && !this.canSpawn(engine, params.codexProfile?.id)) {
      return { ok: false, reason: "not_ready" };
    }
    const existing = this.bindings.get(params.sessionId);
    if (existing !== undefined) {
      return { ok: false, reason: "already_open", focusTabId: existing };
    }
    if (this.atCapacity()) {
      return { ok: false, reason: "max_tabs", openTabs: this.rootCount(), maxTabs: this.effectiveMaxTabs() };
    }
    if (params.childWorktree) this.managedSessions.set(params.sessionId, params.childWorktree);
    const workspace = canonicalWorkspace(params.workspace);
    const projectRoot = canonicalWorkspace(params.projectRoot ?? params.workspace);
    const worktree = params.worktree === undefined
      ? undefined
      : { ...params.worktree, path: canonicalWorkspace(params.worktree.path) };
    const tab: TabHost = {
      tabId: this.genId(),
      workspace,
      projectRoot,
      ...(worktree !== undefined ? { worktree } : {}),
      ...(params.childWorktree ? { childWorktree: params.childWorktree } : {}),
      sessionId: params.sessionId,
      ...(params.connectionId !== undefined ? { connectionId: params.connectionId } : {}),
      ...(params.modelOverride !== undefined ? { modelOverride: params.modelOverride } : {}),
      engine,
      engineModel: argvId(params.engineModel),
      enginePreset: argvId(params.enginePreset),
      engineEffort: null,
      codexProfile: params.codexProfile ?? null,
      proc: null,
      hostGeneration: 0,
      engineProcess: null,
      spawnedAt: 0,
      rapidRespawns: 0,
      state: "running",
      initialResume: params.resume,
    };
    this.tabs.set(tab.tabId, tab);
    this.bindings.set(params.sessionId, tab.tabId);
    const deferPublication = params.deferPublication === true;
    if (deferPublication) this.unpublishedTabs.add(tab.tabId);
    const spawn = this.spawnTabHost(tab, {
      firstSpawn: true,
      resumeForkModel: params.resumeForkModel,
      initialSpawnAllowed: params.initialSpawnAllowed,
      onDeferredInitialSpawn: params.onDeferredInitialSpawn,
      beforeDeferredPortDelivery: params.beforeDeferredPortDelivery,
    });
    if (spawn === false) {
      this.tabs.delete(tab.tabId);
      this.bindings.delete(params.sessionId);
      this.managedSessions.delete(params.sessionId);
      this.unpublishedTabs.delete(tab.tabId);
      return { ok: false, reason: "not_ready" };
    }
    // GitHub #6: a NEW session whose folder is already gone has nothing to show
    // an error against — no session exists yet, so keeping a dead tab would only
    // make the caller queue its first prompt (and drop the user's draft) into a
    // host that never boots. Roll the half-made tab and its binding back and
    // report the missing folder instead. A RESUME keeps its tab: that session
    // already exists, and the error tab is how restore tells the user the folder
    // moved (#6's original symptom).
    if (!params.resume && tab.missingWorkspace === true) {
      this.logger.error(`[main] tab ${tab.tabId} workspace folder is missing (${workspace}); refusing the new session`);
      this.tabs.delete(tab.tabId);
      this.bindings.delete(params.sessionId);
      this.managedSessions.delete(params.sessionId);
      this.unpublishedTabs.delete(tab.tabId);
      return { ok: false, reason: "folder_not_found", workspace };
    }
    // Publication hooks are deferred for a prepared tab: the session switch, the
    // browser-access registration and the renderer's tab list must not learn
    // about a session that is still being configured.
    if (!deferPublication) {
      this.deps.onTabOpened?.(tab.tabId);
      const rollback = this.deps.onSessionRegistered?.({ sessionId: params.sessionId });
      if (spawn === "deferred" && rollback) this.deferredRegistrationRollbacks.set(tab.tabId, rollback);
    }
    return { ok: true, tab, ...(spawn === "deferred" ? { deferred: true } : {}) };
  }

  /**
   * GitHub #6: `createTab` for a NEW session, with the deferred first fork
   * RESOLVED before reporting. A provider refresh can park that fork in
   * `waitForHostEnv` for as long as the refresh takes; the folder can be deleted
   * or moved inside that window. Reporting success there made both callers act
   * on a session that could never boot: the start screen queued the first prompt
   * (and its attachments) into it and discarded the user's draft, and the
   * Sessions API registered and answered with a session that had no host while
   * spending a creation slot. Awaiting the fork's own outcome means the folder
   * check runs at the moment that matters and `folder_not_found` comes back
   * exactly like the synchronous path (tab, binding and registration rolled
   * back). A resume is never awaited — an existing session keeps its error tab.
   *
   * The wait is the one the fork itself would already perform (the
   * `waitForHostEnv` promise settles when the provider refresh does); no fork
   * runs and no port is delivered while it is pending. On success the caller
   * must NOT deliver the port again: the deferred completion already did, which
   * `deferred: true` in the returned result records.
   */
  async createTabAwaitingInitialSpawn(params: CreateTabParams): Promise<CreateTabResult> {
    const result = this.createTab(params);
    if (!result.ok || result.deferred !== true) return result;
    const outcome = await new Promise<DeferredInitialSpawnOutcome>((resolve) => {
      // Registered in the same synchronous turn the deferred fork was armed in,
      // so its continuation (a microtask) can never settle before this waiter
      // exists.
      this.deferredInitialSpawnWaiters.set(result.tab.tabId, resolve);
    });
    return outcome.ok ? { ok: true, tab: outcome.tab, deferred: true } : outcome;
  }

  /** Resolves (and forgets) the one waiter a deferred NEW-session fork may have. */
  private settleDeferredInitialSpawn(tabId: string, outcome: DeferredInitialSpawnOutcome): void {
    const waiter = this.deferredInitialSpawnWaiters.get(tabId);
    if (waiter === undefined) return;
    this.deferredInitialSpawnWaiters.delete(tabId);
    waiter(outcome);
  }

  /**
   * Publishes a tab created with `deferPublication`: runs the registration and
   * open hooks the normal creation path runs, exactly once. Returns false when
   * the tab is unknown, already published, or its host is not alive — the
   * caller then aborts instead of publishing a dead session.
   *
   * The port is deliberately NOT delivered here: the creation path delivers it
   * after its own bookkeeping (sharing, handle), mirroring the normal flow.
   */
  publishPreparedTab(tabId: string): boolean {
    if (!this.unpublishedTabs.has(tabId)) return false;
    const tab = this.tabs.get(tabId);
    if (tab === undefined || tab.proc === null || tab.state !== "running") return false;
    this.unpublishedTabs.delete(tabId);
    this.deps.onTabOpened?.(tabId);
    // The host is already alive, so the registration is permanent: there is no
    // deferred-spawn rollback to hold on to.
    this.deps.onSessionRegistered?.({ sessionId: tab.sessionId });
    return true;
  }

  /**
   * Discards an unpublished tab: shuts down and reaps its host, drops the
   * binding and the deferred state. Deliberately NOT `closeTab`: there is no
   * last-tab refusal here (an abandoned creation attempt must always be able
   * to dispose of itself) and no renderer notification — the renderer never
   * knew this tab existed.
   *
   * The teardown is SEALED synchronously, before any await: the prepared
   * marker stays for the whole teardown (so `listTabs()` can never expose a
   * half-dismantled session), and `closing` is what `handleExit`'s own guard
   * reads — a host that exits during the drain is therefore neither
   * respawned nor reported as a crash.
   *
   * `onExited` runs exactly ONCE and only when the host process is CONFIRMED
   * gone: immediately when it was already dead (or the shutdown drained it),
   * otherwise from a one-shot exit handler registered here. A hung host can
   * outlive BOTH reap deadlines (its force kill included), and the caller
   * deletes this session's database row in that callback — so the row must
   * never go before the exit, however long it takes. Until then the tab stays
   * TRACKED (capacity, session binding, unpublished marker, `closing` state),
   * which also keeps `handleExit` from respawning it.
   *
   * Resolves with `true` once the abort is settled AND the host is gone (so
   * `onExited` has already run), `false` when only the deferred exit handler
   * is left to finish it.
   */
  async abortPreparedTab(tabId: string, onExited?: () => void | Promise<void>): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) {
      // Nothing tracked can write any more: there is no host left to defer to.
      await this.settlePreparedTab(tabId, null, onExited);
      return true;
    }
    if (!this.unpublishedTabs.has(tabId)) return false;
    const child = tab.proc;
    let exited = child === null;
    // Registered before ANY await: the process can exit while the child drain
    // below is still running, and a listener attached afterwards would wait
    // forever for an event that already fired.
    const exit = child === null
      ? null
      : new Promise<void>((resolve) => {
        child.once("exit", () => {
          exited = true;
          resolve();
        });
      });
    this.closingTabs.add(tabId);
    tab.state = "closing";
    this.pendingCoreRebinds.get(tab)?.finish(false);
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await this.settlePreparedTab(tabId, tab.sessionId, onExited);
    };
    try {
      await this.drainChildren(tab);
      // An already-exited host has nothing left to signal — and asking
      // `shutdownTabHost` would burn its whole deadline waiting for an exit
      // that already landed.
      if (exit === null || !exited) {
        await this.shutdownTabHost(tab);
      }
      // A graceful exit already resolved `exit` above; only the force-killed
      // case gets here still waiting. Bounded like every other reap — and if
      // even that bound expires, the exit handler below stays armed instead of
      // releasing the tab (and the caller's row) while the host may live.
      if (exit !== null && !exited) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), this.limits.exitDeadlineMs);
        });
        const result = await Promise.race([exit.then(() => "exited" as const), deadline]);
        if (timer !== undefined) clearTimeout(timer);
        if (result === "timeout") {
          this.logger.warn(
            `[main] prepared tab ${tabId} host still had not exited ${this.limits.exitDeadlineMs}ms after the force kill; keeping it tracked until the real exit`,
          );
          if (tab.childWorktree) await this.settleManagedWorktree(tab.childWorktree, tab);
          void exit.then(release);
          return false;
        }
      }
    } catch (error) {
      this.logger.warn(`[main] prepared tab ${tabId} teardown failed`, error);
      if (exit !== null && !exited) {
        void exit.then(release);
        return false;
      }
    }
    if (tab.childWorktree) await this.settleManagedWorktree(tab.childWorktree, tab);
    await release();
    return true;
  }

  /**
   * Releases a prepared tab's bookkeeping, then (exactly once per abort) runs
   * the caller's host-gone callback. Split out so the deferred path — the host
   * exits long after `abortPreparedTab` returned — releases exactly what the
   * immediate path releases.
   */
  private async settlePreparedTab(
    tabId: string,
    sessionId: string | null,
    onExited?: () => void | Promise<void>,
  ): Promise<void> {
    this.tabs.delete(tabId);
    if (sessionId !== null) { this.bindings.delete(sessionId); this.managedSessions.delete(sessionId); }
    this.deferredRegistrationRollbacks.delete(tabId);
    this.closingTabs.delete(tabId);
    this.unpublishedTabs.delete(tabId);
    if (onExited === undefined) return;
    try {
      await onExited();
    } catch (error) {
      this.logger.warn(`[main] prepared tab ${tabId} exit cleanup failed`, error);
    }
  }

  /** Reconcile an ambiguous acknowledgement after the destination host can no longer write. */
  async completeCoreRebind(tab: TabHost): Promise<boolean | undefined> {
    if (await this.pendingCoreRebinds.get(tab)?.outcome) return true;
    if (tab.missingWorkspace) return false;
    const writer = tab.proc;
    await this.shutdownTabHost(tab);
    if (this.quitting || this.closingTabs.has(tab.tabId) || this.tabs.get(tab.tabId) !== tab) return undefined;
    if (writer && !this.observedExits.has(writer) && !await this.waitForObservedExit(writer, this.limits.exitDeadlineMs)) {
      // Prepared-tab cleanup must retain the binding until this writer exits.
      if (this.unpublishedTabs.has(tab.tabId)) tab.proc = writer;
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure("spawn_refused");
      return undefined;
    }
    let saved: { connectionId?: string; model: string } | null | undefined;
    try {
      saved = await this.deps.readSessionSelection?.(tab.sessionId);
    } catch (error) {
      this.logger.error(`[main] tab ${tab.tabId} could not read the committed rebind`, error);
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure("spawn_refused");
      return undefined;
    }
    if (!saved || saved.connectionId !== tab.connectionId) return false;
    if (this.quitting || this.closingTabs.has(tab.tabId) || this.tabs.get(tab.tabId) !== tab) return true;
    tab.engineModel = saved.model;
    delete tab.lastCommunicationStatus;
    tab.state = "running";
    this.spawnTabHost(tab, { firstSpawn: false, identityRefreshed: true });
    return true;
  }

  private beginCoreRebind(tab: TabHost, priorEffort?: ReasoningEffort): void {
    if (this.pendingCoreRebinds.has(tab)) return;
    let resolve!: (committed: boolean) => void;
    const outcome = new Promise<boolean>(done => { resolve = done; });
    const finish = (committed: boolean) => {
      if (this.pendingCoreRebinds.get(tab)?.finish !== finish) return;
      clearTimeout(timer);
      this.pendingCoreRebinds.delete(tab);
      resolve(committed);
    };
    const timer = setTimeout(() => finish(false), 30_000);
    timer.unref();
    this.pendingCoreRebinds.set(tab, { priorEffort, outcome, finish });
  }

  /** First spawn uses `--session <id>` for new sessions. Reopens and respawns use `--resume <id>`. */
  private spawnTabHost(
    tab: TabHost,
    opts: {
      firstSpawn: boolean;
      initialSpawnAllowed?: () => boolean;
      identityRefreshed?: boolean;
      secretsPrepared?: boolean;
      preparedSecrets?: string;
      priorEffort?: ReasoningEffort;
      resumeForkModel?: "import" | "rebind";
      onDeferredInitialSpawn?: () => void;
      onDeferredFinished?: () => void;
      beforeDeferredPortDelivery?: (tab: TabHost) => void;
    },
  ): void | false | "deferred" {
    if (opts.resumeForkModel === "rebind") this.beginCoreRebind(tab, opts.priorEffort);
    const pendingRebind = this.pendingCoreRebinds.get(tab);
    const resumeForkModel = pendingRebind ? "rebind" : opts.resumeForkModel;
    const priorEffort = pendingRebind?.priorEffort ?? opts.priorEffort;
    if (opts.firstSpawn && opts.initialSpawnAllowed?.() === false) {
      pendingRebind?.finish(false);
      return false;
    }
    // GitHub #6: never fork into a cwd that does not exist — the host could not
    // boot, and the tab would sit in "Connecting to host…" with no error. The
    // tab stays (so the user can see which folder is gone and close it) and
    // `deliverTabPort` hands the renderer an error to show instead of a host.
    if (this.deps.workspaceMissing?.(tab.workspace)) {
      this.logger.error(`[main] tab ${tab.tabId} workspace folder is missing (${tab.workspace}); refusing to spawn`);
      pendingRebind?.finish(false);
      tab.missingWorkspace = true;
      delete tab.hostFailure;
      tab.state = "crash_looped";
      tab.proc = null;
      this.deps.onFileActivityLifecycle?.(tab.tabId);
      return;
    }
    if (this.deps.onSessionPeerRequest || this.deps.onFileActivity) {
      try { tab.peerWorkspaceKey = normalizePeerWorkspaceKey(realpathSync(tab.workspace)) ?? ""; }
      catch { tab.peerWorkspaceKey = ""; }
    }
    delete tab.missingWorkspace;
    const attempt = (this.spawnAttempts.get(tab) ?? 0) + 1;
    this.spawnAttempts.set(tab, attempt);
    if (!opts.firstSpawn) this.deferredRegistrationRollbacks.delete(tab.tabId);
    const resume = tab.initialResume || !opts.firstSpawn;
    // GitHub #6: `firstSpawn` is also true for a resume/reopen — it means "this
    // tab's first fork", not "this fork creates the session". Only a session
    // this very tab is creating has nothing to show a missing-folder error
    // against, so only it may be rolled back to keep the caller's draft.
    const newSession = !resume;
    const refresh = resume && resumeForkModel === undefined && !opts.identityRefreshed && tab.childOf === undefined && this.deps.shouldRefreshRuntimeIdentity?.(tab.sessionId) !== false
      ? this.deps.refreshRuntimeIdentity?.(tab.sessionId).then(result => {
          if (!result) return;
          try {
            if (this.spawnAttempts.get(tab) !== attempt || this.quitting || this.tabs.get(tab.tabId) !== tab || tab.state !== "running" || tab.proc !== null) throw new Error("Stale runtime identity refresh");
            Object.assign(tab,result.identity);
          } finally { result.release?.(); }
        }) : undefined;
    const args = resume ? ["--resume", tab.sessionId] : ["--session", tab.sessionId];
    if (tab.childOf === undefined && this.deps.claudeOrchestrateEnabled?.() === true) args.push(CLAUDE_ORCHESTRATE_ARG);
    // the draft choice rides argv only on the spawn that CREATES the
    // session. Every later spawn is a `--resume`, where the persisted session row
    // is the authority — replaying the draft there would resurrect it over a
    // mid-session change. argv is an array (no shell), and the ids were bounded
    // at createTab; the host validates them regardless.
    if (!resume) {
      if (tab.engineModel !== null) args.push("--engine-model", tab.engineModel);
      if (tab.enginePreset !== null) args.push("--engine-preset", tab.enginePreset);
      if (tab.engineEffort !== null) args.push("--engine-effort", tab.engineEffort);
    }
    // Codex-profiles (cut §2.6.4): the profile rides EVERY spawn —
    // resume and respawn included — because CODEX_HOME is frozen into the
    // session and no session row records it; a respawn without these flags
    // would resume the thread against the ambient (wrong) account. Values go
    // out verbatim: the host's codex-home.ts is the fail-closed authority.
    if (tab.codexProfile !== null) {
      if (tab.codexProfile.id !== undefined) args.push("--codex-profile", tab.codexProfile.id);
      if (tab.codexProfile.home !== undefined) args.push("--codex-home", tab.codexProfile.home);
      if (tab.codexProfile.authLink !== undefined) args.push("--codex-auth-link", tab.codexProfile.authLink);
    }
    // CUT-S2 §2.6.2/§2.6.4: a child session's ONE spawn (children
    // never respawn, cut §0.6) carries its parent linkage + inherited
    // permission-mode snapshot as argv, for the child host's boot
    // (`parseHostArgs`/`resolveBootSession`, S2b/B4) to create its session row
    // with `parentSessionId`/`spawnToolCallId` and the correct initial mode.
    if (tab.childOf !== undefined) {
      args.push(
        "--child-parent",
        tab.childOf.parentSessionId,
        "--child-spawn-call",
        tab.childOf.spawnToolCallId,
        "--child-mode",
        tab.childOf.permissionMode,
      );
      if (tab.childOf.restrictions !== undefined) {
        args.push("--child-restrictions", JSON.stringify(tab.childOf.restrictions));
      }
      // the creating spawn's turn budget rides argv only when the
      // child has one (fresh child of a profile with a budget). Follow-up
      // children and ordinary tabs never get it; children never respawn, so
      // it is stamped exactly once.
      if (tab.childOf.maxTurns !== undefined) {
        args.push("--child-max-turns", String(tab.childOf.maxTurns));
      }
    }
    // W10-FIX F3 (layer c): resolve the pinned base env BEFORE forking. A
    // `undefined` here means the tab is pinned to a connection whose per-connection
    // env is no longer available (deleted mid-resume). Refuse to fork rather than
    // silently fall back to the active connection's env while still stamping this
    // pin's ANYCODE_CONNECTION_ID — that would run the WRONG account's credentials
    // under this pin (the custody defect). Surface it as a host-exit so the
    // renderer's replacement flow (F1) can recover; never respawn a refused fork.
    const baseEnv = this.env(tab.connectionId);
    const secretPreparation = tab.childOf === undefined && !opts.secretsPrepared
      ? this.deps.prepareHostSecrets?.(tab.workspace) : undefined;
    if (refresh || secretPreparation || baseEnv === undefined) {
      const envPending = baseEnv === undefined && !refresh ? this.deps.waitForHostEnv?.(tab.connectionId) : undefined;
      const pending = baseEnv === undefined && !envPending && !refresh ? undefined : Promise.all([refresh, secretPreparation, envPending]);
      if (pending) {
        void pending.then(([, secrets]) => {
          if (this.spawnAttempts.get(tab) !== attempt || this.quitting || this.tabs.get(tab.tabId) !== tab || tab.state !== "running" || tab.proc !== null) {
            // Nothing else will ever run this fork, so an awaited new session
            // must not be left waiting on it (GitHub #6).
            this.settleDeferredInitialSpawn(tab.tabId, { ok: false, reason: "not_ready" });
            opts.onDeferredFinished?.();
            return;
          }
          const result = this.spawnTabHost(tab, {...opts,identityRefreshed:opts.identityRefreshed || refresh !== undefined,
            secretsPrepared: opts.secretsPrepared || secretPreparation !== undefined,
            preparedSecrets: secretPreparation !== undefined ? secrets : opts.preparedSecrets });
          if (result === false) {
            // A fork that cannot run at all leaves no tab to retry against (the
            // binding would answer `already_open`), resume included.
            if (opts.firstSpawn) this.rollbackDeferredCreation(tab);
            this.settleDeferredInitialSpawn(tab.tabId, { ok: false, reason: "not_ready" });
            opts.onDeferredFinished?.();
            return;
          }
          if (result === "deferred") return;
          // GitHub #6: the folder can be deleted or moved WHILE this refresh is
          // pending — the whole window this wait opens. The retry then refuses to
          // fork and marks the tab `missingWorkspace`; a NEW session has nothing
          // to show that error against and its caller is still awaiting this
          // outcome. Roll the tab, its binding and its registration back and
          // report the missing folder, exactly like the synchronous path. A
          // RESUME falls through to `deliverTabPort` below, which is how its
          // renderer learns the folder is gone instead of the tab vanishing.
          if (newSession && tab.missingWorkspace === true) {
            this.logger.error(`[main] tab ${tab.tabId} workspace folder is missing (${tab.workspace}); refusing the new session`);
            const workspace = tab.workspace;
            this.rollbackDeferredCreation(tab);
            this.settleDeferredInitialSpawn(tab.tabId, { ok: false, reason: "folder_not_found", workspace });
            opts.onDeferredFinished?.();
            return;
          }
          if (opts.firstSpawn && tab.proc !== null) {
            this.deferredRegistrationRollbacks.delete(tab.tabId);
            opts.onDeferredInitialSpawn?.();
            this.settleDeferredInitialSpawn(tab.tabId, { ok: true, tab });
          }
          // GitHub #6: the envelope built here is the FIRST one the renderer
          // sees, and it carries whatever attribution is registered by now.
          if (!this.unpublishedTabs.has(tab.tabId)) {
            opts.beforeDeferredPortDelivery?.(tab);
            this.deliverTabPort(tab);
          }
          opts.onDeferredFinished?.();
        }).catch((error) => {
          if (this.spawnAttempts.get(tab) !== attempt || this.tabs.get(tab.tabId) !== tab || tab.state !== "running") {
            this.settleDeferredInitialSpawn(tab.tabId, { ok: false, reason: "not_ready" });
            opts.onDeferredFinished?.();
            return;
          }
          pendingRebind?.finish(false);
          this.logger.error(`[main] tab ${tab.tabId} host environment preparation failed`, error);
          tab.state = "crash_looped";
          tab.hostFailure = hostFailure("spawn_refused");
          this.deps.recordHostFailure?.(tab.sessionId, "connection_env_unavailable");
          this.notifyHostExited(tab.tabId);
          if (opts.firstSpawn) this.rollbackDeferredCreation(tab);
          this.settleDeferredInitialSpawn(tab.tabId, { ok: false, reason: "not_ready" });
          opts.onDeferredFinished?.();
        });
        return "deferred";
      }
      pendingRebind?.finish(false);
      this.logger.error(
        `[main] tab ${tab.tabId} pinned to unavailable connection ${tab.connectionId ?? "?"} (deleted); refusing to spawn`,
      );
      // no host forks here, so nothing else can record the cause
      // (the 0.0.45 crash_looped tab left only an inherited-stdio log line).
      this.deps.recordHostFailure?.(tab.sessionId, "connection_env_unavailable");
      tab.proc = null;
      this.deps.onFileActivityLifecycle?.(tab.tabId);
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure("spawn_refused");
      this.notifyHostExited(tab.tabId);
      return false;
    }
    // S4 gate-fix (F4, latent): resolve the engine env overlay BEFORE
    // forking, same layer as the baseEnv check above. registry.ts's
    // `selectEnginePlugin` treats an absent ANYCODE_ENGINE as core, SILENTLY —
    // an `engineEnv` dep that is absent or omits it would otherwise fork a
    // non-core tab as a full core session on the ambient connection, with
    // every card/quota/terminal staying green. Refuse to fork rather than let
    // that downgrade happen unnoticed (production's own `engineEnv` always
    // stamps it, main/index.ts:1462, so this only ever trips a missing/broken
    // overlay). The generation is computed but NOT yet committed to `tab`, so
    // a refusal here leaves the tab's breaker state exactly as a rejected
    // baseEnv check would.
    const nextGeneration = tab.hostGeneration + 1;
    const engineEnvOverlay = this.deps.engineEnv?.(tab.engine, nextGeneration) ?? {};
    if (tab.engine !== "core" && engineEnvOverlay[ENV_ENGINE] !== tab.engine) {
      this.logger.error(
        `[main] tab ${tab.tabId} engine ${tab.engine} but the composed fork env omits/mismatches ANYCODE_ENGINE; refusing to spawn`,
      );
      tab.proc = null;
      this.deps.onFileActivityLifecycle?.(tab.tabId);
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure("spawn_refused");
      this.notifyHostExited(tab.tabId);
      return false;
    }
    tab.hostGeneration = nextGeneration;
    tab.switchCoordinator?.close();
    tab.switchCoordinator = undefined;
    tab.engineProcess = null;
    tab.activeRuntimeId = "boot";
    tab.candidateEngineProcesses = new Map();
    tab.retiringEngineProcesses = [];
    tab.auxiliaryEngineProcesses = [];
    const cleanup = tab.pendingWorktreeCleanup;
    delete tab.workspaceTrustPending;
    let child: UtilityProcess;
    if (this.deps.perfRecord) {
      this.finishStartup(tab, "replaced");
      this.perfSpawns.set(tab, { start: performance.now(), resume: resume ? 1 : 0 });
    }
    try {
      child = this.deps.fork(this.deps.hostEntry, args, {
        cwd: tab.workspace,
        env: {
          // Base env resolved for THIS tab's pinned connection (main
          // keeps a per-connection env fresh across mutations); ANYCODE_CONNECTION_ID
          // is stamped per-fork from `tab.connectionId` (never baked into the shared
          // base env — a legacy/unpinned tab must not inherit another tab's pin).
          ...baseEnv,
          ...(priorEffort !== undefined || baseEnv.ANYCODE_SWITCH_PRIOR_EFFORT !== undefined
            ? { ANYCODE_SWITCH_PRIOR_EFFORT: priorEffort ?? "" } : {}),
          ...(tab.connectionId !== undefined ? { [ENV_CONNECTION_ID]: tab.connectionId } : {}),
          // S4-1 arm 2 (W4-F1): an imported session's picked model, stamped over
          // the base env's ANYCODE_MODEL (the active connection's model). Per-fork
          // like ANYCODE_CONNECTION_ID above and rides every respawn (lives on the
          // tab). Absent for every non-import spawn ⇒ nothing stamped.
          ...(tab.modelOverride !== undefined ? { [ENV_MODEL]: tab.modelOverride } : {}),
          ...(resume && tab.modelOverride !== undefined ? { ANYCODE_CORE_RESUME_DEFAULT_MODEL: baseEnv[ENV_MODEL] ?? "" } : {}),
          // Core children retain the selected tier; absent keeps
          // the absent-field behavior (nothing stamped).
          ...(tab.effortOverride !== undefined
            ? { [ENV_REASONING_EFFORT]: tab.effortOverride, [ENV_REASONING_EFFORT_MODEL]: "" }
            : {}),
          ...engineEnvOverlay,
          // The session's tools identify their session. Stamped
          // AFTER baseEnv/engineEnvOverlay so no inherited value overrides it, and
          // per fork so a respawn carries the same pair. Empty values are omitted.
          ...sessionToolEnv(tab.sessionId, tab.workspace),
          ...(tab.childWorktree || baseEnv.ANYCODE_MANAGED_CHILD_WORKTREE !== undefined ||
              engineEnvOverlay.ANYCODE_MANAGED_CHILD_WORKTREE !== undefined
            ? { ANYCODE_MANAGED_CHILD_WORKTREE: tab.childWorktree ? "1" : "" } : {}),
          // The referenced MCP secret values for this workspace.
          // Consumed and deleted by the host right after its MCP config load.
          ...mcpSecretsFork(opts.secretsPrepared ? opts.preparedSecrets : this.deps.mcpSecretsEnv?.(tab.workspace)),
          ...(cleanup !== undefined ? { [WORKTREE_CLEANUP_ENV]: JSON.stringify(cleanup) } : {}),
          ...(resumeForkModel !== undefined || baseEnv.ANYCODE_CORE_RESUME_FORK_MODEL !== undefined
            ? { ANYCODE_CORE_RESUME_FORK_MODEL: resumeForkModel ?? "" } : {}),
          // A main-approved "trust once" for this workspace, this app run only.
          ...this.workspaceTrustOnceEnv(tab.workspace),
          ...this.browserFullAccessEnv(tab.tabId),
          ...(this.deps.perfDirectory ? { ANYCODE_PERF_DIR: this.deps.perfDirectory() ?? "" } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      this.finishStartup(tab, "fork_failed");
      tab.proc = null;
      this.deps.onFileActivityLifecycle?.(tab.tabId);
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure("spawn_refused");
      pendingRebind?.finish(false);
      this.logger.error(`[main] tab ${tab.tabId} host spawn failed`, error);
      this.deps.recordHostFailure?.(tab.sessionId, "host_crash_loop");
      this.notifyHostExited(tab.tabId);
      return false;
    }
    const startup = this.perfSpawns.get(tab);
    if (startup) startup.child = child;
    let startupStderr = "";
    const logStdout = this.deps.hostLogStream?.("stdout");
    const logStderr = this.deps.hostLogStream?.("stderr");
    child.stdout?.on("data", (chunk: Buffer) => {
      this.forwardStdout(chunk);
      try { logStdout?.(chunk); } catch { /* logging is best effort */ }
    });
    child.stdout?.on("end", () => { try { logStdout?.end(); } catch { /* best effort */ } });
    child.stderr?.on("end", () => { try { logStderr?.end(); } catch { /* best effort */ } });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.forwardStderr(chunk);
      try { logStderr?.(chunk); } catch { /* logging is best effort */ }
      startupStderr = (startupStderr + chunk.toString()).slice(-16384);
    });
    delete tab.permissionMode;
    delete tab.orchestrate;
    tab.proc = child;
    delete tab.hostFailure;
    // Crash disposition is persisted at settlement; restart presents old active
    // receipts as unknown. Replacement clears the crash, not uncertain writers.
    this.crashedWorktrees.delete(tab);
    tab.spawnedAt = this.now();
    tab.state = "running";
    this.deps.onFileActivityLifecycle?.(tab.tabId);
    delete tab.pendingWorktreeCleanup;
    this.stormForks += 1;


    child.on("spawn", () => {
      noteFsEvent("hostSpawn");
      const span = this.perfSpawns.get(tab);
      if (span?.child === child) span.started = performance.now();
      this.logger.log(`[main] tab ${tab.tabId} host spawned (pid ${child.pid ?? "?"})`);
    });
    this.worktreeHosts.set(tab, child);
    child.once("exit", (code: number) => {
      noteFsEvent("hostExit");
      this.observedExits.add(child);
      if (tab.childWorktree && (code !== 0 || tab.state !== "closing" || this.engineRegistrations(tab).length > 0)) this.uncertainWorktreeWriters.add(tab);
      this.handleExit(tab, child, code, startupStderr);
    });
    // Credential channel (design §3.3): an oauth-mode host asks main for a fresh
    // access token per attempt; main answers THIS proc (per-proc routing).
    child.on("message", (message: unknown) => {
      void this.handleHostMessage(tab, child, message);
    });
  }

  private finishStartup(tab: TabHost, outcome: "ready" | "exit" | "closed" | "replaced" | "fork_failed", child?: UtilityProcess) {
    const span = this.perfSpawns.get(tab);
    if (!span || (child && child !== span.child)) return;
    this.perfSpawns.delete(tab);
    const totalMs = Math.round(performance.now() - span.start);
    this.deps.perfRecord?.({ t: "hostStartup", outcome, resume: span.resume, totalMs,
      ...(span.started === undefined ? {} : { hostStartedMs: Math.round(span.started - span.start) }),
      ...(span.delivered === undefined ? {} : { portDeliveredMs: Math.round(span.delivered - span.start) }),
      ...(outcome === "ready" ? { hostReadyMs: totalMs } : {}) });
  }

  /**
   * Answers a host's control-plane message on the parentPort channel. Only the
   * credential-request is handled (anything else is ignored); main resolves the
   * token via the injected `resolveCredential` and posts a CREDENTIAL_RESPONSE

   * on the response, correlated by `requestId`.
   */
  private async handleHostMessage(tab: TabHost, child: UtilityProcess, message: unknown): Promise<void> {
    if (message === null || typeof message !== "object") {
      return;
    }
    const data = message as { type?: unknown; requestId?: unknown };
    if (data.type === "perf_host_ready" && tab.proc === child) {
      this.finishStartup(tab, "ready", child);
      return;
    }
    // GitHub #18: record the wire SHAPE (type/kind only) for the diagnostics
    // export. Never the payload — noteWireMessage reads those two fields.
    noteWireMessage(this.deps.diagnosticsRing, "in", message);
    if (data.type === "core_rebind_committed" || data.type === "core_rebind_failed") {
      const rebind = tab.proc === child ? this.pendingCoreRebinds.get(tab) : undefined;
      if (rebind) {
        const model = (message as { model?: unknown }).model;
        if (data.type === "core_rebind_committed" && typeof model === "string") {
          tab.engineModel = model;
          delete tab.lastCommunicationStatus;
        }
        rebind.finish(data.type === "core_rebind_committed");
      }
      return;
    }
    if (data.type === "orchestrate_changed") {
      const enabled = (message as { enabled?: unknown }).enabled;
      if (tab.proc === child && reportEngine(message) === tab.engine && typeof enabled === "boolean") tab.orchestrate = enabled;
      return;
    }
    if (data.type === "mode_changed") {
      const mode = (message as { mode?: unknown }).mode;
      if (tab.proc === child && reportEngine(message) === tab.engine &&
        (mode === "plan" || mode === "build" || mode === "edit" || mode === "auto" || mode === "yolo")) tab.permissionMode = mode;
      return;
    }
    if (data.type === "file_activity" || data.type === "shell_activity") {
      if (tab.proc === child) this.deps.onFileActivity?.(tab.tabId, child, message);
      return;
    }
    if (data.type === "session_peer_turn" || data.type === "session_peer_terminal") {
      if (!this.deps.onSessionPeerRequest) return;
      const event = this.peerTurns.accept({ proc: tab.proc, generation: tab.hostGeneration }, child, message);
      if (event?.type === "session_peer_terminal") for (const listener of this.peerTerminalListeners) {
        try { listener(tab.sessionId, event); } catch { /* independent observers */ }
      }
      return;
    }
    if (data.type === "session_peer_drain_release") {
      if (tab.proc === child) this.deps.releasePeerDrain?.(child, message);
      return;
    }
    if (data.type === "session_peer_drain_request") {
      if (tab.proc !== child || !this.deps.onSessionPeerDrain) return;
      const generation = tab.hostGeneration, workspace = tab.workspace;
      const permit = await this.deps.onSessionPeerDrain(child, message);
      if (permit && tab.proc === child && tab.hostGeneration === generation && tab.workspace === workspace) {
        try { child.postMessage(permit); } catch { /* disconnected origin */ }
      }
      return;
    }
    if (data.type === "session_peers_request") {
      if (tab.proc !== child || !this.deps.onSessionPeerRequest) return;
      const generation = tab.hostGeneration;
      const request = (message as { request?: unknown }).request;
      const result = await this.deps.onSessionPeerRequest(tab.tabId, child, request);
      if (result && tab.proc === child && tab.hostGeneration === generation) {
        try { child.postMessage({ type: "session_peers_response", requestId: (request as { requestId: string }).requestId, result }); }
        catch { /* disconnected host */ }
      }
      return;
    }
    if (data.type === "session_activity") {
      const state = (message as { state?: unknown }).state;
      if (tab.proc === child && (state === "idle" || state === "running" || state === "waiting_approval" || state === "waiting_network" || state === "closing")) {
        tab.activityState = state;
        tab.activitySnapshot = validateActivitySnapshot((message as { snapshot?: unknown }).snapshot, state);
      }
      return;
    }
    if (data.type === WORKSPACE_TRUST_PENDING_MESSAGE_TYPE) {
      this.recordWorkspaceTrustPending(tab, child, message);
      return;
    }
    if (data.type === "communication_delivery") {
      const delivery = (message as { delivery?: AgentDelivery }).delivery;
      if (tab.proc !== child || !delivery || delivery.envelope?.recipientSessionId !== tab.sessionId) return;
      for (const listener of this.communicationListeners) { try { listener(tab.sessionId, delivery); } catch { /* independent observers */ } }
      return;
    }
    if (data.type === WORKTREE_TRANSITION_MESSAGE_TYPE) {
      await this.relocateTab(tab, child, message as WorktreeTransitionMessage);
      return;
    }
    if (data.type === ENGINE_SWITCH_CONTROL) {
      if (tab.proc !== child || !this.deps.engineSwitchEnabled?.()) return;
      if (tab.childWorktree) {
        const parsed = engineSwitchControlSchema.safeParse(message);
        if (parsed.success) child.postMessage({ type: ENGINE_SWITCH_RESPONSE, requestId: parsed.data.requestId,
          generation: tab.hostGeneration, phase: parsed.data.phase, ok: false,
          reason: "Managed worktree sessions cannot switch engines. Start a new session with the desired engine." });
        return;
      }
      const generation = tab.hostGeneration;
      tab.switchCoordinator ??= new EngineSwitchCoordinator({
        generation,
        current: () => tab.proc === child && tab.hostGeneration === generation && tab.state === "running",
        admissible: () => !tab.childWorktree && !tab.childOf && !this.rebindings.has(tab.tabId) && !this.drainingParents.has(tab.tabId) && this.runningChildCount(tab.tabId) === 0,
        prepare: async target => {
          if (!this.deps.prepareEngineSwitch) throw new Error("Engine switching is unavailable");
          const prepared = await this.deps.prepareEngineSwitch(target, tab);
          prepared.launch.env = { ...prepared.launch.env, ...this.deps.engineEnv?.(target.engine, generation), ...sessionToolEnv(tab.sessionId, tab.workspace) };
          return prepared;
        },
        commit: (target, identity, requestId) => {
          if (!this.deps.commitEngineSwitchIdentity) throw new Error("Identity persistence is unavailable");
          const candidates = tab.candidateEngineProcesses?.get(requestId) ?? [];
          const transport = candidates.findLast(item => !item.auxiliary);
          if (target.engine !== "core" && !transport) throw new Error("Candidate process is unregistered");
          this.deps.commitEngineSwitchIdentity(tab.sessionId, tab.engine, target, identity, tab.workspace);
          const retiring = tab.retiringEngineProcesses ??= [];
          if (tab.engineProcess) retiring.push(tab.engineProcess);
          retiring.push(...(tab.auxiliaryEngineProcesses ?? []), ...candidates.filter(item => !item.auxiliary && item !== transport));
          tab.auxiliaryEngineProcesses = candidates.filter(item => item.auxiliary);
          tab.engineProcess = transport ?? null;
          tab.candidateEngineProcesses?.delete(requestId);
          tab.activeRuntimeId = requestId;
          delete tab.permissionMode;
          delete tab.orchestrate;
          tab.engine = target.engine;
          tab.engineModel = identity.model;
          tab.enginePreset = identity.mode;
          tab.modelOverride = target.engine === "core" ? identity.model : undefined;
          // Native engines keep the logical session pin for future core children.
          // Mirror the durable identity transaction's COALESCE(connection_id).
          if (target.engine === "core") tab.connectionId = target.connectionId;
          tab.codexProfile = target.engine === "codex" ? tabPreparedProfile.get(tab) ?? null : null;
          tab.initialResume = true;
          tab.lastCommunicationStatus = {};
        },
        abort: requestId => {
          for (const registration of tab.candidateEngineProcesses?.get(requestId) ?? []) this.deps.reapEngineProcess?.(registration);
          tab.candidateEngineProcesses?.delete(requestId);
          tabPreparedProfile.delete(tab);
        },
        retire: () => {
          for (const registration of tab.retiringEngineProcesses ?? []) this.deps.reapEngineProcess?.(registration);
          tab.retiringEngineProcesses = [];
          tabPreparedProfile.delete(tab);
        },
        send: response => {
          if (response.launch?.codexProfile) tabPreparedProfile.set(tab, response.launch.codexProfile);
          if (tab.proc === child) child.postMessage(response);
        },
      });
      await tab.switchCoordinator.handle(message);
      return;
    }
    if (data.type === ENGINE_PROCESS_REGISTRATION_TYPE) {
      this.registerEngineProcess(tab, child, message);
      return;
    }
    if (data.type === PREVIEW_REQUEST_TYPE) {
      this.deps.onPreviewRequest?.(tab.tabId, message as PreviewRequestMessage);
      return;
    }
    if (data.type === PREVIEW_ARTIFACTS_TYPE) {
      this.deps.onPreviewArtifacts?.(tab.tabId, message as PreviewArtifactsMessage);
      return;
    }
    if (data.type === PROVIDER_HEALTH_EVENT_TYPE) {
      // W11: bind to THIS proc's pinned connectionId — never the active
      // one, never a sibling tab's. No pin (legacy/env-override boot) -> nothing
      // to paint, the event is dropped.
      if (tab.connectionId !== undefined) {
        this.deps.onProviderHealthEvent?.(tab.connectionId, message as ProviderHealthEvent);
      }
      return;
    }
    if (data.type === REASONING_REPLAY_REJECTED) {
      // Only the live host can report for this pinned tab; drop retired processes.
      if (tab.proc === child && tab.connectionId !== undefined) this.deps.onReasoningReplayRejection?.(tab.connectionId, message);
      return;
    }
    if (data.type === PROVIDER_QUOTA_EVENT_TYPE) {
      // identical targeting rule to health above — the quota
      // belongs to THIS proc's pinned connection (its key + endpoint), never
      // to a sibling on the same host. An unpinned tab has no connection
      // record to persist onto, so the event is dropped here.
      if (tab.connectionId !== undefined) {
        this.deps.onProviderQuotaEvent?.(tab.connectionId, message);
      }
      return;
    }
    // CUT-S2 §2.6.4: the child-session control plane. Every parser
    // below is fail-closed (shared/child-sessions.ts) — a malformed message is
    // silently dropped, same discipline as every other as-yet-unrecognized
    // control-plane type on this channel. `spawnChild`/the handlers do their
    // OWN sender-authority checks (tab.proc === sender, tab.childOf presence)
    // — never trust anything about identity from the payload itself.
    if (data.type === CHILD_SPAWN_REQUEST_TYPE) {
      const req = parseChildSpawnRequest(message);
      if (req !== null) {
        this.spawnChild(tab, child, req);
      }
      return;
    }
    if (data.type === CHILD_RUN_CANCEL_TYPE) {
      const cancel = parseChildRunCancel(message);
      if (cancel !== null) {
        this.handleChildRunCancel(tab, child, cancel);
      }
      return;
    }
    if (data.type === CHILD_RUN_SEND_TYPE) {
      // wire: a parent host's follow-up to its OWN
      // RUNNING child. Same fail-closed discipline as the ops above; the
      // handler re-derives ownership from `childOf` (file header) — the
      // payload's `childSessionId` is only a lookup key, never an authority.
      const send = parseChildRunSend(message);
      if (send !== null) {
        this.handleChildRunSend(tab, child, send);
      }
      return;
    }
    if (data.type === CHILD_READY_TYPE) {
      const ready = parseChildReady(message);
      if (ready !== null) {
        this.handleChildReady(tab, child);
      }
      return;
    }
    if (data.type === CHILD_PROGRESS_TYPE) {
      const progress = parseChildProgress(message);
      if (progress !== null) {
        this.handleChildProgress(tab, child, progress);
      }
      return;
    }
    if (data.type === CHILD_TERMINAL_TYPE) {
      if (this.recoveringHosts.has(child)) return;
      const terminal = parseChildTerminal(message);
      if (terminal !== null) {
        this.handleChildTerminal(tab, child, terminal);
      } else {
        this.handleChildTerminalMalformed(tab, child);
      }
      return;
    }
    if (data.type !== CREDENTIAL_REQUEST_TYPE || typeof data.requestId !== "string") {
      return;
    }
    const requestId = data.requestId;
    let apiKey: string | undefined;
    try {
      apiKey =
        this.deps.resolveCredential !== undefined ? await this.deps.resolveCredential(tab.connectionId) : undefined;
    } catch (error) {
      this.logger.warn(`[main] credential resolution failed`, error);
      apiKey = undefined;
    }
    const response: CredentialResponse = {
      type: CREDENTIAL_RESPONSE_TYPE,
      requestId,
      ...(apiKey !== undefined ? { apiKey } : {}),
    };
    try {
      child.postMessage(response);
    } catch (error) {
      this.logger.warn(`[main] failed to post credential response`, error);
    }
  }

  /** Posts one `ChildRunEvent` to a tab's live process; best-effort (swallows a dead-proc postMessage throw). */
  private replyChildRunEvent(tab: TabHost, event: ChildRunEvent): void {
    if (tab.proc === null) {
      return;
    }
    noteWireMessage(this.deps.diagnosticsRing, "out", event);
    try {
      tab.proc.postMessage(event);
    } catch (error) {
      this.logger.warn(`[main] failed to relay child-run event to tab ${tab.tabId}`, error);
    }
  }

  stopPerformance(): void {
    if (!this.deps.perfRecord) return;
    delete this.deps.perfRecord;
    for (const tab of this.tabs.values()) {
      this.perfSpawns.delete(tab);
      try { tab.proc?.postMessage({ type: "perf_stop" }); } catch { /* already exiting */ }
    }
  }

  /**
   * Pushes a fresh (or cleared) vision-fallback recognizer endpoint to every
   * live ROOT core tab (E1 §1.2) — filtered to `engine === "core"`
   * and no `childOf`: a child-session tab has no media/vision wiring of its
   * own (fallback is wired only in the core branch), and codex/claude engines
   * have no vision-fallback machinery to receive this at all. There is no
   * `sendChildRunEvent`/generic broadcast helper for this — main iterates
   * tabs itself here (same style as `deliverAllTabPorts` below) rather than
   * generalizing `replyChildRunEvent`, which is typed to one message kind and
   * stays that way. A dead/respawning proc (`tab.proc === null`) is silently
   * skipped, and a live proc's `postMessage` throw is swallowed — the same
   * best-effort discipline as `replyChildRunEvent`.
   */
  broadcastRecognizerConfig(event: RecognizerConfigChanged): void {
    for (const tab of this.tabs.values()) {
      if (tab.engine !== "core" || tab.childOf !== undefined || tab.proc === null) {
        continue;
      }
      try {
        tab.proc.postMessage(event);
      } catch (error) {
        this.logger.warn(`[main] failed to relay recognizer config to tab ${tab.tabId}`, error);
      }
    }
  }

  /**
   * Admits, queues, or refuses a session-tier `Agent` spawn request from a
   * root tab (CUT-S2 §2.6.4, slice 1). Everything from the
   * stale-sender check through either the fork attempt or the park decision
   * below is ONE synchronous section — no `await` anywhere in it — so that
   * two spawn requests processed back to back (the SAME parent issuing
   * several `Agent(tier:"session")` calls in one turn) always see each
   * other's reservation: admission atomicity (cut §5.9) depends on there
   * being no yield point between "check the quota" and "reserve the slot",
   * and that now applies equally to a request that ends up queued rather
   * than forked immediately.
   */
  private spawnChild(parentTab: TabHost, sender: UtilityProcess, req: ChildSpawnRequest): void {
    const managedWorktree = parentTab.childWorktreePolicy === true;
    const reject = (reason: ChildRunRejectReason, message: string, worktreeRefusal = false): void => {
      if (worktreeRefusal && this.tabs.get(parentTab.tabId) === parentTab) parentTab.childWorktreeRefusal = message;
      this.replyChildRunEvent(parentTab, {
        type: CHILD_RUN_EVENT_TYPE,
        requestId: req.requestId,
        kind: "rejected",
        reason,
        message,
      });
    };

    if (parentTab.proc !== sender || this.tabs.get(parentTab.tabId) !== parentTab) {
      // Stale-generation sender (the tab respawned since this message was
      // sent) — not even a reply, mirroring registerEngineProcess's precedent
      // for a stale/foreign control-plane message.
      return;
    }
    if (parentTab.childOf !== undefined) {
      // Non-recursion lock #3 (cut §0.2): main refuses a spawn from a tab that
      // is ITSELF a child, regardless of what locks #1/#2 (restricted schema,
      // absent ctx.sessionSubagents) already should have prevented core-side.
      reject("recursion", CHILD_RECURSION_MESSAGE);
      return;
    }
    if (this.quitting || parentTab.state !== "running") {
      reject("closing", CHILD_CLOSING_MESSAGE);
      return;
    }
    // GitHub #33: a re-bind replaces this tab's host and drains its children;
    // a drain (closeTab / relocateTab / crash cascade) is already tearing them
    // down. A child admitted now could only ever be cancelled by that drain —
    // a cancellation the user, at best, consented to for the children that
    // existed when they were asked. Refusing here is what makes every child
    // gate FINAL: while `rebindings` or `drainingParents` holds this tab, no
    // new reservation can reach `childrenByParentTab`. Same refusal a closing
    // parent gets — the tab is being torn down (and, for a rebind, re-created).
    if (parentTab.switchCoordinator?.pending || this.rebindings.has(parentTab.tabId) || this.drainingParents.has(parentTab.tabId)) {
      reject("closing", CHILD_CLOSING_MESSAGE);
      return;
    }
    if (req.resumeChildSessionId !== undefined) {
      const refusal = this.managedContinuationRefusal(req.resumeChildSessionId);
      if (refusal) {
        parentTab.childWorktreeRefusal = refusal.detail;
        reject("not_ready", refusal.detail);
        return;
      }
      // A follow-up must not boot a second host on the child's session while
      // the finished one is still flushing/exiting: re-enter once it is gone,
      // through every check above again (the parent may have died meanwhile).
      const resumable = this.resumableChildren.get(req.resumeChildSessionId);
      if (resumable?.reapPending === true && resumable.parentSessionId === parentTab.sessionId) {
        void resumable.reaped.then(() => this.spawnChild(parentTab, sender, req));
        return;
      }
    }
    // In-flight dedup of the (parentSessionId, spawnToolCallId) pair (cut
    // §10.5 item 3): `parentSessionId` is the ACTUAL sender's tab, never
    // `req`'s payload (same law as everything else in this section) —
    // `spawnToolCallId` is the only piece that comes from `req`, and it is
    // exactly the durable spawn identity §10.5 established. A second spawn
    // for a pair whose first run is still starting/running/cancelling — OR
    // still QUEUED (slice 1: `childSpawnKeys` is reserved the moment
    // a waiter parks, below) — is refused HERE, synchronously, rather than
    // being left to the SQLite v13 unique index (which only fires once a
    // child session row exists) or the 30s start-deadline path.
    const spawnKey = childSpawnKey(parentTab.sessionId, req.spawnToolCallId);
    if (this.childSpawnKeys.has(spawnKey)) {
      reject("spawn_failed", CHILD_DUPLICATE_SPAWN_MESSAGE);
      return;
    }
    const capBlock = this.childSpawnCapBlock(parentTab);
    if (capBlock !== undefined) {
      // GitHub #17 slice B: a DETACHED over-cap request is
      // refused IMMEDIATELY — it is never queued. A parked detached request
      // sends no `accepted` until capacity frees, so the parent's step would
      // await a tool call that main has not answered (the sync-join the
      // detach flag exists to avoid). The existing FIFO queue stays for
      // explicitly synchronous callers only.
      if (req.detach === true || req.fallbackAtCapacity === true) {
        reject(managedWorktree ? "not_ready" : capBlock.reason, capBlock.message, managedWorktree);
        return;
      }
      // slice 1: the cap itself is unchanged (`childSpawnCapBlock`
      // runs the EXACT same two checks the pre-queue code ran inline here) —
      // only the RESPONSE to hitting it changes, from an immediate reject to
      // a park, UNLESS the queue itself is already full, in which case this
      // request gets the same honest refusal a cap-exceeding request always
      // got (the two frozen texts stay reachable exactly on this path).
      // A parent mid-drain refuses exactly as it did before this task: its
      // cap is full only because every child is `cancelling`, and admitting
      // the waiter once those reaps land would fork a child into a parent
      // that is already being torn down (see `drainingParents`). The
      // immediate, under-cap path is deliberately NOT gated on draining —
      // that behaviour stays byte-identical.
      if (this.childSpawnQueue.length >= CHILD_SPAWN_QUEUE_MAX || this.drainingParents.has(parentTab.tabId)) {
        reject(managedWorktree ? "not_ready" : capBlock.reason, capBlock.message, managedWorktree);
        return;
      }
      this.childSpawnKeys.set(spawnKey, req.requestId);
      this.childSpawnWaiters.set(req.requestId, {
        requestId: req.requestId,
        parentTabId: parentTab.tabId,
        spawnKey,
        req,
        sender,
        managedWorktree,
      });
      this.childSpawnQueue.push(req.requestId);
      // No reply yet: this request has been neither accepted nor rejected —
      // `pumpChildSpawnQueue` (from `finalizeChildRun`) or
      // `purgeChildSpawnWaiters` (parent death) settles it later.
      return;
    }

    this.childSpawnKeys.set(spawnKey, req.requestId);
    void this.admitChildSpawn(parentTab, sender, req, spawnKey, managedWorktree);
  }

  /**
   * The per-parent/global cap check (slice 1 extraction — byte-
   * identical to the two checks `spawnChild` ran inline before this task):
   * shared by `spawnChild`'s own immediate admission and by
   * `pumpChildSpawnQueue`'s per-waiter check, so a queued request is
   * evaluated against EXACTLY the rule an immediate one is, never a
   * relaxed or stricter twin.
   */
  private childSpawnCapBlock(
    parentTab: TabHost,
  ): { reason: "limit_parent" | "limit_global"; message: string } | undefined {
    const perParent = this.childrenByParentTab.get(parentTab.tabId)?.size ?? 0;
    // GitHub #17 slice B: the effective per-parent cap is
    // resolved for the OWNING tab's project root (the selected role profile can
    // lower it per project). The reader receives the stable project root.
    const perParentMax =
      clampSessionLimit("childSessionsPerParentMax", this.childPerParentReader?.(parentTab.projectRoot)) ??
      CHILD_RUNS_PER_PARENT_MAX;
    if (perParent >= perParentMax) {
      return { reason: "limit_parent", message: childSessionLimitMessage(perParent) };
    }
    const globalMax = clampSessionLimit("childSessionsGlobalMax", this.childGlobalReader?.()) ?? CHILD_RUNS_GLOBAL_MAX;
    if (this.childRuns.size >= globalMax) {
      return { reason: "limit_global", message: childLimitGlobalMessage(globalMax) };
    }
    return undefined;
  }

  /**
   * Runs the engine-readiness/provider-resolution/fork sequence for a spawn
   * request that has ALREADY cleared the per-parent/global cap (
   * slice 1 extraction) — either because `spawnChild` found it under cap
   * immediately, or because `pumpChildSpawnQueue` just dequeued it once a
   * slot freed. `spawnKey` is ALREADY reserved in `childSpawnKeys` by the
   * caller in both cases. Checking engine-readiness/provider resolution HERE
   * rather than at park time is deliberate: a request that waited is
   * re-checked against whatever is true NOW — an engine that came up or went
   * down, a provider connection that was deleted, while it sat in the queue
   * — never against a stale answer computed before the wait began.
   */
  private async admitChildSpawn(
    parentTab: TabHost,
    sender: UtilityProcess,
    req: ChildSpawnRequest,
    spawnKey: string,
    managedWorktree: boolean,
  ): Promise<void> {
    const generation = parentTab.hostGeneration;
    let receipt: ChildWorktreeReceipt | undefined;
    const reject = (reason: ChildRunRejectReason, message: string, worktreeRefusal = false): void => {
      this.childSpawnKeys.delete(spawnKey);
      if (receipt) message += ` Worktree retained: ${receipt.path} (${receipt.branch}).`;
      if (managedWorktree && (parentTab.proc !== sender || parentTab.hostGeneration !== generation)) return;
      if ((worktreeRefusal || receipt !== undefined) && this.tabs.get(parentTab.tabId) === parentTab) parentTab.childWorktreeRefusal = message;
      this.replyChildRunEvent(parentTab, {
        type: CHILD_RUN_EVENT_TYPE,
        requestId: req.requestId,
        kind: "rejected",
        reason,
        message,
      });
    };

    // generation custody at entry, before resolution or
    // reservation. Both callers check synchronously just before this, but a
    // stale sender or a replaced/missing parent has no reachable live host to
    // reply to, so drop silently (mirrors spawnChild's own stale-sender
    // precedent); a quitting/non-running parent gets the closing refusal.
    if (parentTab.proc !== sender || this.tabs.get(parentTab.tabId) !== parentTab) {
      this.childSpawnKeys.delete(spawnKey);
      return;
    }
    if (this.quitting || parentTab.state !== "running") {
      reject("closing", CHILD_CLOSING_MESSAGE);
      return;
    }

    // CUT-S4 §3.2 items 1-2: `req.engine` chooses which readiness
    // authority gates this spawn — the SAME `isEngineReady` a root tab's
    // `createTab` consults, never a second authority. Absent = core, byte-
    // compatible with every S2 producer.
    const engine: EngineId = req.engine ?? "core";
    if (managedWorktree && (engine !== "core" || req.resumeChildSessionId !== undefined || !this.deps.childWorktrees)) {
      reject("not_ready", engine !== "core"
        ? "Agent: worktree session children require Core; choose a Core child."
        : req.resumeChildSessionId !== undefined
          ? "Agent: worktree follow-up is unavailable. Start a new session; to continue an existing shared child, disable worktree policy."
          : "Agent: worktree allocation is unavailable. Start a new Core child when the allocator is ready.", true);
      return;
    }
    // A Codex child's account, resolved ONCE: the parent tab's own profile
    // verbatim — a tab on the System account keeps System, default profile or
    // not — or, for a parent that has no Codex account at all (core/claude),
    // the DEFAULT account a pick-less tab would get. Both the readiness gate
    // below and the child's argv read this one value.
    let childCodexProfile: { id?: string; home?: string; authLink?: string } | null = null;
    if (engine === "codex") {
      if (parentTab.engine === "codex") {
        childCodexProfile = parentTab.codexProfile;
      } else if (this.deps.resolveDefaultCodexProfile !== undefined) {
        let resolved: { ok: true; codexProfile?: { id?: string; home?: string; authLink?: string } } | { ok: false };
        try {
          resolved = await this.deps.resolveDefaultCodexProfile();
        } catch {
          resolved = { ok: false };
        }
        // Generation custody after the await: a closed/replaced parent, a quit,
        // or a request another funnel already settled must not fork.
        if (this.childSpawnKeys.get(spawnKey) !== req.requestId) return;
        if (
          this.tabs.get(parentTab.tabId) !== parentTab ||
          parentTab.proc !== sender || parentTab.hostGeneration !== generation ||
          parentTab.state !== "running" ||
          this.quitting
        ) {
          this.childSpawnKeys.delete(spawnKey);
          return;
        }
        if (!resolved.ok) {
          reject("not_ready", childCodexAccountNotReadyMessage());
          return;
        }
        childCodexProfile = resolved.codexProfile ?? null;
      }
    }
    // The profile id is passed only when there is one: an ambient/system child
    // keeps the single-argument call every non-Codex spawn already makes.
    const codexChildProfileId = childCodexProfile?.id;
    const engineSpawnable =
      codexChildProfileId === undefined
        ? this.isEngineReady(engine)
        : this.isEngineReady(engine, codexChildProfileId);
    if (!engineSpawnable) {
      reject("not_ready", childEngineNotReadyMessage(engine));
      return;
    }
    // Follow-up to a finished child: checked HERE (not only in spawnChild) so a
    // request that waited in the queue is judged against what is true now.
    let resumable: ResumableChild | undefined;
    if (req.resumeChildSessionId !== undefined) {
      resumable = this.resumableChildren.get(req.resumeChildSessionId);
      if (engine !== "core" || resumable === undefined || resumable.parentSessionId !== parentTab.sessionId) {
        reject("not_ready", CHILD_RESUME_UNKNOWN_MESSAGE);
        return;
      }
      if (req.provider !== undefined || req.model !== undefined || req.connectionId !== undefined) {
        reject("not_ready", CHILD_RESUME_OVERRIDE_MESSAGE);
        return;
      }
      if (resumable.reapPending || this.isChildSessionLive(req.resumeChildSessionId)) {
        reject("spawn_failed", CHILD_RESUME_BUSY_MESSAGE);
        return;
      }
    }
    // two ways to name one connection on one spawn is refused
    // before anything is resolved (defensive — the wire parser and the host
    // port already reject it; a direct caller must not slip through).
    if (req.provider !== undefined && req.connectionId !== undefined) {
      reject("not_ready", CHILD_PROVIDER_CONNECTION_CONFLICT_MESSAGE);
      return;
    }
    if (req.provider !== undefined && engine !== "core") {
      // §3.2 item 3: an engine child runs on its own CLI account — "provider" is
      // a core-connection concept and is meaningless here. core-side already
      // refuses it (tools/agent.ts §2.2 item 1); main refuses independently.
      reject("not_ready", CHILD_ENGINE_PROVIDER_MESSAGE);
      return;
    }
    if (req.connectionId !== undefined && engine !== "core") {
      // Same law as provider above: an engine child's account is ambient, never
      // an AnyCode provider connection.
      reject("not_ready", CHILD_ENGINE_CONNECTION_MESSAGE);
      return;
    }
    let connectionId = resumable !== undefined ? resumable.connectionId : parentTab.connectionId;
    let resolvedProviderModel: string | undefined;
    if (req.provider !== undefined && this.deps.resolveChildRoute !== undefined) {
      const resolved = this.deps.resolveChildRoute(req.provider);
      if (!resolved.ok) {
        reject("not_ready", `Agent: ${resolved.detail}`);
        return;
      }
      connectionId = resolved.connectionId;
      resolvedProviderModel = resolved.model;
    } else if (req.provider !== undefined) {
      // Explicit resolve, synchronous (deps doc: main already holds the
      // connections registry in memory) — an unknown/deleted provider id
      // fails closed rather than silently falling back to the parent's own
      // connection (cut §2.6.4's "unknown provider ⇒ not_ready").
      const resolved = this.deps.resolveProviderConnection?.(req.provider);
      if (resolved === undefined) {
        reject("not_ready", childProviderNotReadyMessage(req.provider));
        return;
      }
      connectionId = resolved;
    } else if (req.connectionId !== undefined) {
      // the profile declared an EXACT connection id; resolve it
      // against the live registry. Unknown/deleted ⇒ an honest not_ready naming
      // the connection, never a silent fallback to the parent's connection.
      const resolved = this.deps.resolveChildConnection?.(req.connectionId);
      if (resolved === undefined) {
        reject("not_ready", childConnectionNotReadyMessage(req.connectionId));
        return;
      }
      connectionId = resolved;
    }

    let requestedModel = req.model ?? resolvedProviderModel ?? req.inheritedModel;
    if (engine === "core" && requestedModel !== undefined) {
      let detail: string | void;
      try { detail = this.deps.validateChildModel?.(requestedModel, connectionId); }
      catch { detail = "Model validation failed."; }
      if (detail !== undefined) {
        if (req.inheritedModel !== undefined && req.model === undefined && resolvedProviderModel === undefined) {
          requestedModel = undefined;
        } else {
          reject("not_ready", `Agent: this model is not available on the selected connection; select a matching provider/connection. ${detail}`);
          return;
        }
      }
    }

    // Reservation: the child's tabId/sessionId are minted and the ledger
    // entry + per-parent index are written HERE, before the fork is even
    // attempted — the slot exists from this point regardless of whether the
    // fork below succeeds (a throw rolls it back explicitly). `spawnKey`
    // itself is NOT (re-)written here — the caller already holds it, from
    // before this request was even known to fit under cap (slice 1).
    const childTabId = this.genId();
    const childSessionId = req.resumeChildSessionId ?? this.genId();
    const modelOverride = resumable !== undefined ? resumable.modelOverride : requestedModel;
    // A follow-up keeps the tier its child was started on, like the model.
    const effortOverride = resumable !== undefined ? resumable.effortOverride : req.effort;
    const entry: ChildRunLedgerEntry = {
      requestId: req.requestId,
      parentTabId: parentTab.tabId,
      parentSessionId: parentTab.sessionId,
      spawnToolCallId: req.spawnToolCallId,
      childTabId,
      childSessionId,
      state: "starting",
      prompt: req.prompt,
    };
    this.childRuns.set(req.requestId, entry);
    let siblings = this.childrenByParentTab.get(parentTab.tabId);
    if (siblings === undefined) {
      siblings = new Set<string>();
      this.childrenByParentTab.set(parentTab.tabId, siblings);
    }
    siblings.add(childTabId);
    let admissionTab: TabHost | undefined;
    let residueRecorded = false;
    const retainResource = (): void => {
      if (!receipt || residueRecorded) return;
      residueRecorded = true;
      // Allocation already durably journaled the resource. Keep that receipt
      // even if recording the failed admission's disposition fails.
      void this.settleManagedWorktree(receipt, admissionTab)
        .catch(() => {});
    };
    const rollback = (): void => {
      retainResource();
      this.childRuns.delete(req.requestId);
      this.childSpawnKeys.delete(spawnKey);
      // a previously captured `siblings` set may have been
      // REPLACED during a preparation await (the parent's set deleted and
      // recreated by another spawn). Touch only the CURRENT set, and only this
      // entry's own childTabId — never another request's reservations.
      const current = this.childrenByParentTab.get(parentTab.tabId);
      if (current !== undefined) {
        current.delete(childTabId);
        if (current.size === 0) {
          this.childrenByParentTab.delete(parentTab.tabId);
        }
      }
    };

    if (managedWorktree) {
      const source = parentTab.workspace, projectRoot = parentTab.projectRoot;
      const current = (): boolean => {
        if (this.childRuns.get(req.requestId) !== entry) { retainResource(); return false; }
        if (this.tabs.get(parentTab.tabId) === parentTab && parentTab.proc === sender &&
            parentTab.hostGeneration === generation && parentTab.workspace === source &&
            parentTab.projectRoot === projectRoot && parentTab.state === "running" &&
            !this.quitting && !this.drainingParents.has(parentTab.tabId) && entry.state === "starting") return true;
        rollback();
        reject("closing", CHILD_CLOSING_MESSAGE);
        this.pumpChildSpawnQueue();
        return false;
      };
      try {
        const resources = this.deps.childWorktrees!;
        const snapshot = await resources.snapshot(source, projectRoot);
        if (!current()) return;
        receipt = await resources.allocate(snapshot, { parentSessionId: parentTab.sessionId, childSessionId });
        this.managedSessions.set(childSessionId, receipt);
        if (!current()) return;
      } catch (error) {
        if (!current()) return;
        rollback();
        reject("not_ready", error instanceof Error ? error.message : "Agent: worktree allocation failed.", true);
        this.pumpChildSpawnQueue();
        return;
      }
    }

    // ── Preparation ──
    // A child that selects its own connection (an explicit provider/connectionId,
    // or a resumed child pinned to a connection other than the parent's) must
    // have that connection prepared — its env primed and a pin held — BEFORE the
    // fork, so the fork cannot fail closed on an absent env and a concurrent
    // deletion cannot release the pin mid-spawn. The exact id is FROZEN here:
    // never re-resolved after this point. An unrouted fresh spawn keeps the
    // pre-4269 synchronous inheritance path untouched (no await, no pin).
    let releasePrepared: () => void = () => {};
    const needsPrepare =
      engine === "core" &&
      (req.provider !== undefined ||
        req.connectionId !== undefined ||
        (resumable !== undefined && connectionId !== parentTab.connectionId));
    if (needsPrepare) {
      const prepare = this.deps.prepareChildConnection;
      if (connectionId === undefined || prepare === undefined) {
        // A selected target MUST be a defined string, and a missing preparation
        // dependency is an honest failure — never a successful no-op.
        rollback();
        reject("not_ready", childConnectionPrepareFailedMessage(req.connectionId ?? connectionId ?? ""));
        this.pumpChildSpawnQueue();
        return;
      }
      const frozenConnectionId = connectionId;
      let prepared: { ok: true; release: () => void } | { ok: false };
      try {
        prepared = await prepare(frozenConnectionId);
      } catch {
        prepared = { ok: false };
      }
      let released = false;
      releasePrepared = (): void => {
        if (!released && prepared.ok) {
          released = true;
          prepared.release();
        }
      };
      let keepPin = false;
      try {
        // Generation custody AFTER the await (precedes BOTH success and failure
        // handling): another funnel may have finalized this entry, or the parent
        // generation may have gone, while we awaited.
        if (this.childRuns.get(req.requestId) !== entry) {
          retainResource();
          // Tombstoned by another funnel — release any pin we took and return;
          // never rollback or emit a second outcome for a gone entry.
          return;
        }
        if (
          this.tabs.get(parentTab.tabId) !== parentTab ||
          parentTab.proc !== sender || parentTab.hostGeneration !== generation ||
          parentTab.state !== "running" ||
          this.quitting ||
          this.drainingParents.has(parentTab.tabId)
        ) {
          rollback();
          reject("closing", CHILD_CLOSING_MESSAGE);
          this.pumpChildSpawnQueue();
          return;
        }
        if (entry.state !== "starting") {
          retainResource();
          // Another funnel owns this entry's outcome now.
          return;
        }
        if (!prepared.ok) {
          rollback();
          reject("not_ready", childConnectionPrepareFailedMessage(frozenConnectionId));
          this.pumpChildSpawnQueue();
          return;
        }
        // Existence is not availability: the env must actually be present for
        // this frozen id, or the fork would fail closed with no explanation.
        if (this.env(frozenConnectionId) === undefined) {
          rollback();
          reject("not_ready", childConnectionPrepareFailedMessage(frozenConnectionId));
          this.pumpChildSpawnQueue();
          return;
        }
        keepPin = true; // success: the pin stays held through the fork below
      } finally {
        if (!keepPin) {
          releasePrepared();
        }
      }
    }

    // Main NEVER trusts payload identity (cut §2.3's own header): workspace,
    // projectRoot and the parent linkage below all come from the ACTUAL
    // parentTab record, never from `req`. Managed checkouts have a separate
    // receipt. Children never respawn; the one exception to "never resumes" is a
    // follow-up run (`resumable`), which boots a NEW host once on the finished
    // child's own session, connection and model — still one spawn per run. CUT-S4 §3.2 item 4: a
    // CORE child keeps every S2 field byte-identical (modelOverride,
    // connectionId inherited); an ENGINE child instead carries its model as
    // `engineModel` (rides `--engine-model` on the child's one, always-first
    // spawn) and NEVER an `enginePreset`/`connectionId` — the preset comes
    // from `--child-mode` (§4.2, host-side), and `connectionId` is "Never
    // consulted for a non-core engine" (tab-ipc law).
    //
    // A CODEX child INHERITS its parent tab's resolved profile: the account is
    // part of the tab's identity, so a subagent must spend the same
    // subscription the user chose (and the same default the tab resolved),
    // never the ambient `~/.codex` one. A core parent carries no profile (core
    // owns no Codex account), so its codex child takes the DEFAULT account —
    // resolved before the readiness gate above, so gate and argv agree.
    // The creating budget is saved and reused on resume, and used for the argv stamp
    // (childOf.maxTurns, below) and for the accepted event's effective-cap
    // carry (4820 F1, at admit).
    const stampedMaxTurns = resumable === undefined
      ? engine === "core" ? this.resolveAcceptedChildMaxTurns(req.maxTurns, this.env(connectionId)) : req.maxTurns
      : resumable.maxTurns;
    const childTab: TabHost = {
      tabId: childTabId,
      workspace: receipt?.path ?? parentTab.workspace,
      ...(receipt ? { childWorktree: receipt } : {}),
      projectRoot: parentTab.projectRoot,
      sessionId: childSessionId,
      ...(engine === "core" && connectionId !== undefined ? { connectionId } : {}),
      ...(engine === "core" && modelOverride !== undefined ? { modelOverride } : {}),
      ...(engine === "core" && effortOverride !== undefined ? { effortOverride } : {}),
      engine,
      engineModel: engine !== "core" ? (req.model ?? null) : null,
      enginePreset: null,
      // Engine children carry the profile's declared effort VERBATIM (xhigh
      // included); the core path keeps its existing effortOverride gate above.
      engineEffort: engine !== "core" ? (req.effort ?? null) : null,
      // The account resolved above (parent's own, or the default for a
      // profile-less parent) — the same value the readiness gate judged.
      codexProfile: engine === "codex" ? childCodexProfile : null,
      proc: null,
      hostGeneration: 0,
      engineProcess: null,
      spawnedAt: 0,
      rapidRespawns: 0,
      state: "running",
      initialResume: resumable !== undefined,
      childOf: {
        parentTabId: parentTab.tabId,
        parentSessionId: parentTab.sessionId,
        spawnToolCallId: req.spawnToolCallId,
        requestId: req.requestId,
        permissionMode: req.permissionMode,
        ...((resumable !== undefined ? resumable.restrictions : req.restrictions) !== undefined
          ? { restrictions: resumable !== undefined ? resumable.restrictions : req.restrictions } : {}),
        // A follow-up reuses the budget saved from the creating run.
        ...(stampedMaxTurns !== undefined ? { maxTurns: stampedMaxTurns } : {}),
      },
    };

    admissionTab = childTab;

    // ── Fork and registration ──
    // the prepared connection's pin is held through `tabs.set`;
    // after that the registered tab protects it via `pinnedConnectionIds`. The
    // `finally` runs `releasePrepared` exactly once (idempotent) on every exit —
    // a throwing fork, a null child proc, or successful registration.
    try {
      if (this.env(childTab.connectionId) === undefined) {
        const pending = this.deps.waitForHostEnv?.(childTab.connectionId);
        if (pending) {
          try { await pending; } catch {
            if (this.childRuns.get(req.requestId) !== entry) { retainResource(); return; }
            rollback();
            reject("spawn_failed", CHILD_SPAWN_FAILED_MESSAGE);
            this.pumpChildSpawnQueue();
            return;
          }
          if (this.childRuns.get(req.requestId) !== entry) { retainResource(); return; }
          if (this.tabs.get(parentTab.tabId) !== parentTab || parentTab.proc !== sender || parentTab.hostGeneration !== generation || parentTab.state !== "running" || this.quitting || this.drainingParents.has(parentTab.tabId) || entry.state !== "starting") {
            rollback();
            reject("closing", CHILD_CLOSING_MESSAGE);
            this.pumpChildSpawnQueue();
            return;
          }
        }
      }
      try {
        if (this.spawnTabHost(childTab, { firstSpawn: true }) === false) {
          rollback();
          reject("spawn_failed", CHILD_SPAWN_FAILED_MESSAGE);
          this.pumpChildSpawnQueue();
          return;
        }
      } catch (error) {
        rollback();
        this.logger.error(`[main] child spawn threw for request ${req.requestId}`, error);
        reject("spawn_failed", CHILD_SPAWN_FAILED_MESSAGE);
        this.pumpChildSpawnQueue();
        return;
      }
      if (childTab.proc === null) {
        // spawnTabHost's own fail-closed path (W10-FIX F3: the resolved
        // connection's env is unavailable) already logged and marked
        // crash_looped without throwing — treat it the same as a throwing fork.
        rollback();
        reject("spawn_failed", CHILD_SPAWN_FAILED_MESSAGE);
        this.pumpChildSpawnQueue();
        return;
      }

      delete parentTab.childWorktreeRefusal;
      this.tabs.set(childTabId, childTab);
      // a child session registers with its parent's Sessions API switch.
      this.deps.onSessionRegistered?.({ sessionId: childSessionId, parentSessionId: parentTab.sessionId });
      if (resumable !== undefined) {
        this.followUpAliases.set(spawnKey, childSessionId);
        while (this.followUpAliases.size > FOLLOW_UP_ALIASES_MAX) {
          this.followUpAliases.delete(this.followUpAliases.keys().next().value as string);
        }
      }
      // slice 1: this timer starts HERE, at the REAL fork, whether the
      // request forked immediately or spent time queued first — never at
      // park/enqueue time. A long wait therefore never eats into the window a
      // child gets to answer `child-ready` once it actually starts.
      entry.startDeadline = setTimeout(() => this.handleChildStartTimeout(req.requestId), CHILD_START_DEADLINE_MS);
      // GitHub #17 slice A: the accepted acknowledgement is
      // posted BEFORE the child's renderer port is delivered, and never
      // awaited — a detached waiter must settle at accept regardless of
      // whether the channel delivery below succeeds. If delivery throws, the
      // fork, registration, start deadline and the existing cancellation/reap
      // machinery all stay intact (a later startup failure is terminal; no
      // contradictory rejected event may follow an accepted one).
      const effectiveMaxTurns = engine === "core" ? this.resolveAcceptedChildMaxTurns(stampedMaxTurns, this.env(connectionId)) : undefined;
      // S4 gate-fix (L1): connectionId is "Never consulted for a
      // non-core engine" (§1249's own law) — an engine child's omitted model
      // reports the SAME placeholder describeChildModel falls back to, never
      // the parent connection's ANYCODE_MODEL (describeChildModel(connectionId)
      // would read a CORE model string for an engine that has none, since an
      // omitted req.model boots the engine host with no --engine-model at all).
      this.replyChildRunEvent(parentTab, {
        type: CHILD_RUN_EVENT_TYPE,
        requestId: req.requestId,
        kind: "accepted",
        childSessionId,
        childTabId,
        model: modelOverride ?? (engine === "core" ? this.describeChildModel(connectionId) : "default"),
        // GitHub #17 slice A + the previous review: the
        // child's EFFECTIVE turn cap as THIS fork resolved it — the stamped
        // `--child-max-turns` when the creating spawn had a budget, else the
        // host env's resolved ANYCODE_MAX_TURNS off the SAME env() the fork
        // itself used. Included ONLY when defined (main never emits a key for
        // an invalid/absent effective cap, so it can never invalidate the
        // accepted event or suppress the acknowledgement).
        ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
      });
      try {
        this.deliverTabPort(childTab);
      } catch (error) {
        this.logger.error(`[main] child renderer-port delivery failed for request ${req.requestId}`, error);
      }
    } finally {
      releasePrepared();
    }
  }

  /**
   * Tries to admit as many queued spawn requests as currently fit, in FIFO
   * arrival order (slice 1) — called from `finalizeChildRun`, the
   * ONLY honest slot-release point. A single freed slot can unblock a waiter
   * belonging to a DIFFERENT parent than the one whose child just finished
   * (the waiter was blocked on the GLOBAL cap, not its own per-parent one),
   * so this scans the WHOLE queue in arrival order rather than only the
   * freed parent's own backlog — skipping (not stopping at) a waiter that
   * still does not fit, so one parent's still-full per-parent cap can never
   * starve a different parent's otherwise-eligible waiter behind it. Each
   * admission consumes exactly the capacity it needed, updating the very
   * maps `childSpawnCapBlock` reads, so a later waiter's check in the SAME
   * pass automatically reflects it — no separate "how many slots freed"
   * bookkeeping is needed. Caps are read live (slice 2) at each waiter's
   * check; lowering one never cancels admitted runs.
   */
  private pumpChildSpawnQueue(): void {
    if (this.quitting) {
      // Mirrors `spawnChild`'s own immediate-path guard: never fork a NEW
      // child once shutdown has been signalled. `shutdownAllTabHosts`
      // already purges the whole queue before this could matter in
      // practice; this is a defensive second guard, not the primary one.
      return;
    }
    let i = 0;
    while (i < this.childSpawnQueue.length) {
      const requestId = this.childSpawnQueue[i]!;
      const waiter = this.childSpawnWaiters.get(requestId);
      if (waiter === undefined) {
        // Already purged (parent closed/quit) but not yet spliced out here.
        this.childSpawnQueue.splice(i, 1);
        continue;
      }
      const parentTab = this.tabs.get(waiter.parentTabId);
      if (parentTab === undefined || parentTab.state !== "running" || this.drainingParents.has(waiter.parentTabId)) {
        // Should not happen — `purgeChildSpawnWaiters` runs synchronously
        // before any parent state change that would cause this — but fail
        // closed rather than fork against a dead/foreign tab.
        this.childSpawnQueue.splice(i, 1);
        this.childSpawnWaiters.delete(requestId);
        this.childSpawnKeys.delete(waiter.spawnKey);
        continue;
      }
      if (this.rebindings.has(waiter.parentTabId)) {
        // GitHub #33: the parent is mid-rebind, and a rebind drains the
        // children it finds. Admitting a waiter now would put it into that
        // drain — cancelled either under a consent that only covered the
        // children the user was shown, or (with no consent) not at all, but
        // only after the switch's own child gate had already passed and its
        // model write had landed. `spawnChild` refuses a fresh request for the
        // same reason; the queue is the second door into `admitChildSpawn`, so
        // it is held to the same rule. The waiter STAYS queued (not dropped):
        // `drainChildren`'s synchronous prefix purges it with a `closing`
        // refusal, and `releaseRebind` pumps once more for the path where the
        // rebind refused before any drain.
        i += 1;
        continue;
      }
      if (this.childSpawnCapBlock(parentTab) !== undefined) {
        i += 1;
        continue;
      }
      this.childSpawnQueue.splice(i, 1);
      this.childSpawnWaiters.delete(requestId);
      void this.admitChildSpawn(parentTab, waiter.sender, waiter.req, waiter.spawnKey, waiter.managedWorktree);
      // Do not advance `i` — the next element has shifted into this index.
    }
  }

  /**
   * Rejects (reason `closing`, the existing verbatim text) and releases
   * every currently-queued spawn request belonging to `parentTabId` — or, if
   * omitted, every queued request application-wide (slice 1's
   * "Cancellability": a waiter must die with its parent, exactly like a
   * running/starting child already does via the cascade below it). Called
   * from `drainChildren`'s own synchronous prefix (so it runs before ANY of
   * that same call's awaits — before a respawn's `spawnTabHost` could ever
   * observe a stale waiter surviving a generation change, the same
   * synchronous-prefix discipline `handleExit`'s own comment relies on for
   * `drainChildren` itself) and from `shutdownAllTabHosts` (no
   * `parentTabId` — the whole app is going down). A waiter never held a
   * `childRuns`/`childrenByParentTab` reservation (only `admitChildSpawn`
   * writes those), so releasing `childSpawnKeys` plus the queue/map
   * bookkeeping here is this function's entire cleanup — there is no ledger
   * entry to finalize.
   */
  private purgeChildSpawnWaiters(parentTabId?: string): void {
    if (this.childSpawnQueue.length === 0) {
      return;
    }
    const remaining: string[] = [];
    for (const requestId of this.childSpawnQueue) {
      const waiter = this.childSpawnWaiters.get(requestId);
      if (waiter === undefined) {
        continue;
      }
      if (parentTabId !== undefined && waiter.parentTabId !== parentTabId) {
        remaining.push(requestId);
        continue;
      }
      this.childSpawnWaiters.delete(requestId);
      this.childSpawnKeys.delete(waiter.spawnKey);
      const parentTab = this.tabs.get(waiter.parentTabId);
      if (parentTab !== undefined) {
        if (waiter.managedWorktree) parentTab.childWorktreeRefusal = "Worktree child creation cancelled because the parent is closing. Start a new child from a running session.";
        // Best-effort, same discipline as `finalizeChildRun`'s own terminal
        // relay: the parent may already be gone (dead-generation crash path,
        // where `tab.proc` is already null and `replyChildRunEvent` no-ops).
        this.replyChildRunEvent(parentTab, {
          type: CHILD_RUN_EVENT_TYPE,
          requestId,
          kind: "rejected",
          reason: "closing",
          message: CHILD_CLOSING_MESSAGE,
        });
      }
    }
    this.childSpawnQueue.length = 0;
    this.childSpawnQueue.push(...remaining);
  }

  /**
   * The model string reported on `accepted` when the request omitted an
   * explicit `model` (cut §2.6.4's "model — the existing ENV_MODEL mechanism
   * modelOverride"): the resolved connection's OWN currently-configured
   * model, read off the same `env()` the fork itself just used — not a
   * value main invents. Falls back to a placeholder only if the connection's
   * env carries no model at all (an incompletely configured connection).
   */
  private describeChildModel(connectionId: string | undefined): string {
    const env = this.env(connectionId);
    const model = env?.[ENV_MODEL];
    return typeof model === "string" && model.length > 0 ? model : "default";
  }

  /** Match the creating core child's subagent budget and its argv stamp. */
  private resolveAcceptedChildMaxTurns(stamped: number | undefined, env: NodeJS.ProcessEnv | undefined): number | undefined {
    if (stamped !== undefined) {
      // GitHub #17 slice A: a stamped request budget keeps its
      // request > env precedence, but only survives when it is a positive safe
      // integer — main never acknowledges a malformed/out-of-range effective
      // cap (a non-conforming value is omitted, never allowed to suppress the
      // accepted acknowledgement itself).
      return isValidEffectiveChildMaxTurns(stamped) ? stamped : undefined;
    }
    const raw = env?.[ENV_SUBAGENT_MAX_TURNS];
    const parsed = raw === undefined || raw.trim() === "" ? DEFAULT_SUBAGENT_MAX_TURNS : Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_SUBAGENT_MAX_TURNS;
  }

  /** requestId -> its owning parent's cancel of a still-live run (Agent tool abort/timeout, cut §0.5's ctx.abortSignal). */
  private handleChildRunCancel(tab: TabHost, sender: UtilityProcess, msg: ChildRunCancel): void {
    if (tab.proc !== sender) {
      return;
    }
    const entry = this.childRuns.get(msg.requestId);
    // Authorization by ownership, not merely existence: a tab can only cancel
    // a run IT spawned. Since only a root tab can ever be a run's
    // `parentTabId` (recursion lock #3 above), this also naturally rejects a
    // child tab that tries to cancel anything — no separate childOf check needed.
    if (entry === undefined || entry.parentTabId !== tab.tabId) {
      return;
    }
    void this.cancelChildRun(entry.childTabId);
  }

  /**
   * wire: delivers a follow-up to the sender's OWN
   * STILL-RUNNING core child (`ChildRunSend`). Never spawns, never resumes.
   * The message is an `AgentEnvelope` (mode "steer", sender
   * `parent-session:<id>`) sent to the child host through
   * `communicationRequest`; the child's Core steering seam injects it at its
   * next legal loop boundary, so it does NOT go through `agentInbox` and is
   * not a next turn. Ownership is re-derived from `childOf`, never from the
   * payload: the sender must be the parent's live proc AND a root tab
   * (recursion lock #3 symmetry — a child tab's send is refused), and the
   * target must be a child tab of THIS parent, running (ledger "running",
   * not starting/cancelling), core-engine.
   *
   * One message id is minted before dispatch; it rides the envelope and comes
   * back on the ack. A `queued`/`acknowledged` delivery becomes the
   * `{ kind: "sent", state, messageId, deliveryKind?, detail? }` receipt
   * (the child's later transitions travel the communication observer
   * channel; main keeps no delivery ledger of its own). `rejected`/`unknown`
   * stay `rejected` with the `spawn_failed` reason and their own text.
   *
   * Main sends exactly once. When the child's Core seam is not active yet
   * (no running turn) the CHILD HOST accepts the steer from its owning parent
   * as next_turn under the same id, so the ack arrives as `queued` with
   * `deliveryKind: "next_turn"` and is forwarded as is. Terminal/posture/
   * closed refusals stay rejected.
   */
  private handleChildRunSend(parentTab: TabHost, sender: UtilityProcess, msg: ChildRunSend): void {
    const fail = (message: string): void => {
      this.replyChildRunEvent(parentTab, { type: CHILD_RUN_EVENT_TYPE, requestId: msg.requestId, kind: "rejected", reason: "spawn_failed", message });
    };
    if (parentTab.proc !== sender || parentTab.childOf !== undefined) return fail(CHILD_SEND_NOT_YOURS_MESSAGE);
    const childTab = [...this.tabs.values()].find((t) => t.sessionId === msg.childSessionId && t.childOf !== undefined);
    if (childTab === undefined || childTab.proc === null || childTab.state !== "running") return fail(CHILD_SEND_NOT_RUNNING_MESSAGE);
    if (childTab.childOf!.parentTabId !== parentTab.tabId) return fail(CHILD_SEND_NOT_YOURS_MESSAGE);
    // The tab is "running" from fork on, but the RUN is only addressable once
    // child-ready released its initial prompt (ledger "running"): a send
    // during "starting" would let the follow-up drain as the child's FIRST
    // turn, ahead of its own task; a "cancelling" run would ack "sent" for a
    // message its shutdown is about to reject.
    const run = this.childRuns.get(childTab.childOf!.requestId);
    if (run?.state === "starting") return fail(CHILD_SEND_STARTING_MESSAGE);
    if (run?.state !== "running") return fail(CHILD_SEND_NOT_RUNNING_MESSAGE);
    // Out-of-scope #2 (core-only slice): an engine child's host steers its CLI
    // differently; the receiveAgentMessage/agentInbox path is a core contract.
    if (childTab.engine !== "core") return fail(CHILD_SEND_ENGINE_MESSAGE);
    // ONE message id per delivery attempt: it rides on the envelope AND comes
    // back on the `sent` ack, so the parent can ask the transport later what
    // became of this exact message. The child's own delivery transitions
    // (queued -> acknowledged / rejected) ride the EXISTING communication
    // observer channel (host -> main -> the communication ledger); main keeps
    // NO second ledger of delivery states for this path.
    const reject = (message: string): void =>
      this.replyChildRunEvent(parentTab, { type: CHILD_RUN_EVENT_TYPE, requestId: msg.requestId, kind: "rejected", reason: "spawn_failed", message });
    const attempt = (): void => {
      const messageId = randomUUID();
      void this.communicationRequest(
        msg.childSessionId,
        "send_message",
        {
          messageId,
          sender: `parent-session:${parentTab.sessionId}`,
          recipientSessionId: msg.childSessionId,
          payload: msg.text,
          // A parent follow-up to a RUNNING core child is a mid-turn steer:
          // the child receives it at its next legal loop seam. Main never
          // waits for that seam — the child's transport answers `queued` at
          // once. A seam that is not active yet is downgraded to next_turn by
          // the child host itself, never by a second send from here.
          mode: "steer",
          kind: "agent_message",
          createdAt: new Date().toISOString(),
        } satisfies AgentEnvelope,
      )
        .then((delivery) => {
          const d = delivery as AgentDelivery;
          // Only a state that PROVES the message was accepted may become a
          // successful send. A rejected/unknown outcome keeps its own honest
          // reason and never becomes "sent" — the receipt would then claim a
          // delivery the transport refused to make.
          if (d.state === "queued" || d.state === "acknowledged") {
            this.replyChildRunEvent(parentTab, {
              type: CHILD_RUN_EVENT_TYPE,
              requestId: msg.requestId,
              kind: "sent",
              state: d.state,
              messageId,
              ...(d.deliveryKind !== undefined ? { deliveryKind: d.deliveryKind } : {}),
              ...(d.detail !== undefined ? { detail: d.detail } : {}),
            });
            return;
          }
          reject(`Agent: delivery state "${d.state}"${d.detail ? ` (${d.detail})` : ""}.`);
        })
        .catch(() => reject(CHILD_SEND_HOST_UNREACHABLE_MESSAGE));
    };
    attempt();
  }

  /**
   * Marks a run `cancelling` (idempotent) and starts shutting down its
   * child's host. `cancelling` holds the quota slot (cut §0.7's "holds the slot
   * until the real reap") — this does NOT touch `childRuns`/`childrenByParentTab`;
   * only `finalizeChildRun` (on the child's actual terminal transition, or
   * §10.11.2's ratified carve-out: `drainChildren`'s own deadline branch
   * administratively finalizing a child whose real reap never lands) does.
   * For a LIVE child, `cancelChildRun` itself never releases anything; the
   * unknown-tab branch below is the ONE exception — an unreapable ghost is
   * tombstoned immediately through the same `finalizeChildRun` funnel
   * (§10.12.5).
   */
  private cancelChildRun(childTabId: string): Promise<void> {
    const childTab = this.tabs.get(childTabId);
    if (childTab === undefined) {
      // A childTabId with no tab can never finalize itself (no host, no
      // late exit ever coming) — tombstone it now through the SAME single
      // release funnel §10.11.2 established for `drainChildren`'s own
      // deadline branch (Luna review R4 / N5), rather than only scrubbing
      // the sibling set below and leaving `childRuns`/`childSpawnKeys`/the
      // ledger entry's start-deadline timer to leak the quota slot forever.
      const requestId = this.findChildRunRequestId(childTabId);
      if (requestId !== undefined) {
        this.finalizeChildRun(requestId, {
          status: "cancelled",
          finalText: CHILD_UNREAPED_MESSAGE,
          truncated: false,
          turns: 0,
          toolCalls: 0,
          durationMs: 0,
        });
      } else {
        // A genuine ghost (no ledger entry either) — drop it from
        // whichever parent's sibling set still names it, rather than let
        // `drainChildren` revisit this ghost on every pass.
        for (const [parentTabId, siblings] of this.childrenByParentTab) {
          if (siblings.delete(childTabId) && siblings.size === 0) {
            this.childrenByParentTab.delete(parentTabId);
          }
        }
      }
      // Settle via a REAL macrotask, for the identical reason the "already
      // closing" branch below does (review T1): a bare `Promise.resolve()`
      // here feeds straight back into `drainChildren`'s `for(;;)` loop and
      // starves the event loop on THIS branch exactly as F1 fixed on that one.
      return new Promise<void>((resolve) => setImmediate(resolve));
    }
    const requestId = childTab.childOf?.requestId;
    const entry = requestId !== undefined ? this.childRuns.get(requestId) : undefined;
    if (entry !== undefined) {
      entry.state = "cancelling";
    }
    if (childTab.state === "closing") {
      // Managed settlement is bounded independently. Wait for it instead of
      // spinning while the parent drains; allow shutdown to start it first.
      if (childTab.childWorktree) return (requestId && this.settlingChildRuns.get(requestId)) ||
        new Promise<void>(resolve => setTimeout(resolve, CHILD_DRAIN_RECHECK_MS));
      return new Promise<void>(resolve => setImmediate(resolve));
    }
    return this.shutdownTabHost(childTab).then(async () => {
      if (childTab.childWorktree) {
        const id = childTab.childOf?.requestId;
        if (id) {
          this.finalizeChildRun(id, { status: "cancelled", finalText: CHILD_CANCELLED_MESSAGE,
            truncated: false, turns: 0, toolCalls: 0, durationMs: Math.max(0, this.now() - childTab.spawnedAt) });
          await this.settlingChildRuns.get(id);
        }
      }
    });
  }

  /**
   * Cancels every child currently tracked under `parentTab`, looping until
   * the index is empty (cut §2.6.4's cascade "snapshot cycle"): a snapshot,
   * not a live iteration, so a run that finalizes mid-batch cannot corrupt
   * the `Set` this function is reading. Reused by `closeTab` (parent closing
   * gracefully), a crashed root's `handleExit` (parent gone unexpectedly),
   * and `relocateTab` (parent about to move workspaces) — same mechanism,
   * cut §0.6's "sync-join is unrecoverable" applies equally to all three.
   *
   * Postcondition (§10.11.2, ratified): this NEVER returns while
   * `parentTab`'s entry in `childrenByParentTab` is non-empty. A reap
   * deadline expiring on a child whose host never actually exits is an
   * ADMINISTRATIVE reap, not a silent "the next drain retries it" — there
   * may BE no next drain for this child (`closeTab`'s very next line deletes
   * the parent). Every remaining child is tombstoned via `finalizeChildRun`,
   * the SAME single release funnel every other terminal path already uses —
   * §0.7's carve-out: this is the one place a `cancelling` slot is released
   * without a real process reap ever landing.
   *
   * slice 1: also purges `parentTab`'s own queued (not yet
   * admitted) spawn requests, synchronously, as the very first thing this
   * function does — before the loop below, before this call's own first
   * `await`. A waiter is not a running child (it has no host to cancel), so
   * it needs none of the cascade below; it only needs to stop existing.
   */
  private async drainChildren(parentTab: TabHost): Promise<void> {
    this.purgeChildSpawnWaiters(parentTab.tabId);
    this.drainingParents.set(parentTab.tabId, (this.drainingParents.get(parentTab.tabId) ?? 0) + 1);
    try {
      return await this.drainChildrenInner(parentTab);
    } finally {
      const depth = (this.drainingParents.get(parentTab.tabId) ?? 1) - 1;
      if (depth <= 0) this.drainingParents.delete(parentTab.tabId);
      else this.drainingParents.set(parentTab.tabId, depth);
    }
  }

  /** The cascade itself; `drainChildren` wraps it only to hold the `drainingParents` window across every one of its exits. */
  private async drainChildrenInner(parentTab: TabHost): Promise<void> {
    const deadline = this.now() + this.limits.exitDeadlineMs * DRAIN_CHILDREN_DEADLINE_MULTIPLIER;
    for (;;) {
      const childIds = this.childrenByParentTab.get(parentTab.tabId);
      if (childIds === undefined || childIds.size === 0) {
        return;
      }
      if (this.now() >= deadline) {
        // §10.11.2: administrative reap, not a silent continue. Every
        // remaining child (already had its own shutdown/force-kill started
        // by `cancelChildRun` above) is tombstoned here, synchronously,
        // through `finalizeChildRun` — no parallel manual map cleanup, the
        // one release funnel stays the one release funnel.
        const unreaped = childIds.size;
        for (const childTabId of [...childIds]) {
          const requestId = this.findChildRunRequestId(childTabId);
          if (requestId !== undefined) {
            const childTab = this.tabs.get(childTabId);
            this.finalizeChildRun(requestId, {
              status: "cancelled",
              finalText: CHILD_UNREAPED_MESSAGE,
              truncated: false,
              turns: 0,
              toolCalls: 0,
              durationMs: childTab !== undefined ? Math.max(0, this.now() - childTab.spawnedAt) : 0,
            });
          } else {
            // A genuine ghost (no tab, no ledger entry either) — nothing
            // will ever finalize it; drop it directly, same as
            // `cancelChildRun`'s own ghost branch below.
            const siblings = this.childrenByParentTab.get(parentTab.tabId);
            if (siblings?.delete(childTabId) === true && siblings.size === 0) {
              this.childrenByParentTab.delete(parentTab.tabId);
            }
          }
        }
        this.logger.error(
          `[main] drainChildren for tab ${parentTab.tabId}: reap deadline (${this.limits.exitDeadlineMs * DRAIN_CHILDREN_DEADLINE_MULTIPLIER}ms) expired; ${unreaped} child(ren) administratively finalized (cancelled)`,
        );
        await Promise.allSettled([...this.settlingChildRuns.values()]);
        return;
      }
      const snapshot = [...childIds];
      await Promise.allSettled(snapshot.map((childTabId) => this.cancelChildRun(childTabId)));
    }
  }

  /**
   * Resolves a childTabId to its owning run's requestId without trusting the
   * tab to still exist (§10.11.2's administrative-reap lookup, shared by
   * `drainChildren`'s deadline branch and `cancelChildRun`'s unknown-tab
   * branch below — the same lookup, not a second one per caller): the tab's
   * own `childOf.requestId` when the tab is still live, else a scan of
   * `childRuns` for the matching `childTabId` (the ghost case — tab already
   * gone, ledger entry not yet finalized).
   */
  private findChildRunRequestId(childTabId: string): string | undefined {
    const childTab = this.tabs.get(childTabId);
    if (childTab?.childOf !== undefined) {
      return childTab.childOf.requestId;
    }
    for (const entry of this.childRuns.values()) {
      if (entry.childTabId === childTabId) {
        return entry.requestId;
      }
    }
    return undefined;
  }

  /**
   * The ONE place a child run's quota slot AND its in-flight
   * `(parentSessionId, spawnToolCallId)` dedup key (cut §10.5 item 3) are freed,
   * and its `terminal` event is relayed to the parent — called at most once
   * per `requestId` (an entry already gone is a no-op, the first-wins
   * discipline that makes a ChildTerminal-message-vs-process-exit race
   * harmless regardless of which arrives first, cut §0.6/anti-facade §5.12).
   * Every terminal path funnels through here — the happy `ChildTerminal`
   * (`handleChildTerminal`), an unreaped crash (`handleChildExit`'s
   * fallback), and a missed `child-ready` (`handleChildStartTimeout`) — so
   * `childSpawnKeys` can never carry a zombie entry past any of them; the
   * ONLY other place that entry is released is `spawnChild`'s own
   * fork-failure `rollback`, for a run that never got this far. Reaps the
   * child's host (fire-and-forget `shutdownTabHost` — skipped if the process
   * is already gone) and removes the child tab from `tabs`: a finished child
   * never holds a live utilityProcess (cut §0's "A finished child does NOT
   * hold a utilityProcess").
   *
   * slice 1: this is also the ONE honest slot-release point the
   * queue wakes up on — `pumpChildSpawnQueue` runs at the very end, after
   * every map above has already reached its new steady state, so the
   * waiter(s) it may admit see the SAME freed capacity a caller reading the
   * maps right after this function returns would see.
   */
  private finalizeChildRun(
    requestId: string,
    terminal: {
      status: ChildRunStatus;
      finalText: string;
      truncated: boolean;
      turns: number;
      toolCalls: number;
      durationMs: number;
      /** Additive (CUT-S2 §10.7 item 4/§10.8.2); present only when the caller relays one (>0 at the source). */
      activitySuppressed?: number;
      /** Present only when the child's final turn_end carried finishReason "length" (output-token ceiling cut). */
      finalTurnFinishReason?: "length";
      /** Additive; present only when true. */
      declaredDoneAtCeiling?: boolean;
      /** Additive; the child host's active session model, relayed verbatim when present. */
      model?: string;
      /** Additive; the child's dedicated-port provider claim, relayed verbatim when present. */
      responseModel?: string;
    },
    settled = false,
  ): void {
    const entry = this.childRuns.get(requestId);
    if (entry === undefined) return;
    const managedTab = this.tabs.get(entry.childTabId);
    if (managedTab?.childWorktree && !settled) {
      if (this.settlingChildRuns.has(requestId)) return;
      if (entry.startDeadline !== undefined) clearTimeout(entry.startDeadline);
      const receipt = managedTab.childWorktree;
      const pending = this.settleManagedWorktree(receipt, managedTab).then(disposition => {
        const prefix = `Worktree ${disposition.phase}: ${receipt.path}\nBranch: ${receipt.branch}\n${disposition.reason}\n\n`;
        const finalText = (prefix + terminal.finalText).slice(0, CHILD_FINAL_TEXT_LIMIT);
        this.finalizeChildRun(requestId, { ...terminal, finalText,
          truncated: terminal.truncated || prefix.length + terminal.finalText.length > CHILD_FINAL_TEXT_LIMIT }, true);
      }).finally(() => { this.settlingChildRuns.delete(requestId); });
      this.settlingChildRuns.set(requestId, pending);
      return;
    }
    this.childRuns.delete(requestId);
    this.childSpawnKeys.delete(childSpawnKey(entry.parentSessionId, entry.spawnToolCallId));
    if (entry.startDeadline !== undefined) {
      clearTimeout(entry.startDeadline);
    }
    const siblings = this.childrenByParentTab.get(entry.parentTabId);
    siblings?.delete(entry.childTabId);
    if (siblings !== undefined && siblings.size === 0) {
      this.childrenByParentTab.delete(entry.parentTabId);
    }

    const parentTab = this.tabs.get(entry.parentTabId);
    if (parentTab !== undefined) {
      // Best-effort: the parent may already be gone (a drain-cascade running
      // because the parent itself is closing/crashed, cut §2.6.4's "the parent
      // is closing anyway").
      this.replyChildRunEvent(parentTab, {
        type: CHILD_RUN_EVENT_TYPE,
        requestId,
        kind: "terminal",
        childSessionId: entry.childSessionId,
        ...terminal,
      });
    }

    // fix-wave F3: tell the renderer THIS tab's host is done, same
    // channel `handleExit` uses for a root — without it, a finished child's
    // `ChildRelation.live` flag in the UI never flips false (no root-tab
    // path ever sends this for a child; the only other caller of this
    // channel is gated behind `tab.childOf === undefined`).
    this.notifyHostExited(entry.childTabId);

    const childTab = this.tabs.get(entry.childTabId);
    if (childTab !== undefined) {
      this.tabs.delete(entry.childTabId);
      this.managedSessions.delete(childTab.sessionId);
      const reaped = childTab.proc !== null ? this.shutdownTabHost(childTab) : Promise.resolve();
      if (childTab.engine === "core" && !childTab.childWorktree) {
        this.rememberResumableChild(entry, childTab, reaped);
      }
    }

    this.pumpChildSpawnQueue();
  }

  /** Records a finished core child as continuable by its own parent session (bounded, oldest forgotten first). */
  private rememberResumableChild(entry: ChildRunLedgerEntry, childTab: TabHost, reaped: Promise<void>): void {
    const record: ResumableChild = {
      parentSessionId: entry.parentSessionId,
      ...(childTab.childOf?.maxTurns !== undefined ? { maxTurns: childTab.childOf.maxTurns } : {}),
      ...(childTab.childOf?.restrictions !== undefined ? { restrictions: childTab.childOf.restrictions } : {}),
      ...(childTab.connectionId !== undefined ? { connectionId: childTab.connectionId } : {}),
      ...(childTab.modelOverride !== undefined ? { modelOverride: childTab.modelOverride } : {}),
      ...(childTab.effortOverride !== undefined ? { effortOverride: childTab.effortOverride } : {}),
      reaped,
      reapPending: true,
    };
    record.reaped = reaped.then(
      () => { record.reapPending = false; },
      () => { record.reapPending = false; },
    );
    this.resumableChildren.delete(entry.childSessionId);
    this.resumableChildren.set(entry.childSessionId, record);
    while (this.resumableChildren.size > RESUMABLE_CHILDREN_MAX) {
      const oldest = this.resumableChildren.keys().next().value as string;
      this.resumableChildren.delete(oldest);
    }
  }

  /** True while an admitted run exists for exactly this (parent, spawn) pair — its session row may not exist yet. */
  hasAdmittedChildRun(parentSessionId: string, spawnToolCallId: string): boolean {
    for (const run of this.childRuns.values()) {
      if (run.parentSessionId === parentSessionId && run.spawnToolCallId === spawnToolCallId) return true;
    }
    return false;
  }

  /** True while some admitted run (any parent) or an open tab holds this child session id. */
  isChildSessionLive(childSessionId: string): boolean {
    for (const run of this.childRuns.values()) {
      if (run.childSessionId === childSessionId) return true;
    }
    return this.bindings.has(childSessionId);
  }

  /** No `child-ready` within CHILD_START_DEADLINE_MS of a successful fork (cut §2.3/§2.6.4). */
  private handleChildStartTimeout(requestId: string): void {
    const entry = this.childRuns.get(requestId);
    if (entry === undefined) {
      return; // already finalized (ready arrived just as the timer fired, or otherwise)
    }
    const childTab = this.tabs.get(entry.childTabId);
    const durationMs = childTab !== undefined ? Math.max(0, this.now() - childTab.spawnedAt) : 0;
    this.finalizeChildRun(requestId, {
      status: "error",
      finalText: CHILD_START_TIMEOUT_MESSAGE,
      truncated: false,
      turns: 0,
      toolCalls: 0,
      durationMs,
    });
  }

  /** child host -> main: sent on the child Session's first ui_ready (§2.6.3), releasing the held initial prompt. */
  private handleChildReady(tab: TabHost, sender: UtilityProcess): void {
    if (tab.proc !== sender || tab.childOf === undefined) {
      return;
    }
    const entry = this.childRuns.get(tab.childOf.requestId);
    if (entry === undefined || entry.state !== "starting" || entry.startupRecovery === "recovering") {
      // Unknown (already finalized), or a late/duplicate ready after the run
      // already moved on (e.g. a cancel raced in) — never restart a run that
      // is not, in fact, still starting.
      return;
    }
    if (entry.startDeadline !== undefined) {
      clearTimeout(entry.startDeadline);
      delete entry.startDeadline;
    }
    entry.state = "running";
    const startMsg: ChildStart = { type: CHILD_START_TYPE, prompt: entry.prompt };
    try {
      tab.proc?.postMessage(startMsg);
    } catch (error) {
      this.logger.warn(`[main] failed to post child-start to tab ${tab.tabId}`, error);
    }
  }

  /** child host -> main: coarse progress, relayed to the parent verbatim (minus the ids main already owns). */
  private handleChildProgress(tab: TabHost, sender: UtilityProcess, msg: ChildProgress): void {
    if (tab.proc !== sender || tab.childOf === undefined) {
      return;
    }
    const entry = this.childRuns.get(tab.childOf.requestId);
    if (entry === undefined) {
      return; // already finalized; drop stray progress from a child mid-teardown
    }
    const parentTab = this.tabs.get(entry.parentTabId);
    if (parentTab === undefined) {
      return;
    }
    const base = { type: CHILD_RUN_EVENT_TYPE, requestId: entry.requestId } as const;
    let event: ChildRunEvent;
    switch (msg.kind) {
      case "progress":
        event = {
          ...base,
          kind: "progress",
          turns: msg.turns,
          toolCalls: msg.toolCalls,
          ...(msg.lastTool !== undefined ? { lastTool: msg.lastTool } : {}),
        };
        break;
      case "activity":
        event = { ...base, kind: "activity", toolName: msg.toolName, summary: msg.summary };
        break;
      case "status":
        event = { ...base, kind: "status", itemKind: msg.itemKind, text: msg.text, ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}) };
        break;
      case "attention":
        event = {
          ...base,
          kind: "attention",
          waiting: msg.waiting,
          ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
          ...(msg.subject !== undefined ? { subject: msg.subject } : {}),
        };
        break;
      default: {
        // Exhaustiveness guard (mirrors host/child-session-port.ts's own):
        // a new ChildProgress kind fails to compile here.
        const _exhaustive: never = msg;
        void _exhaustive;
        return;
      }
    }
    this.replyChildRunEvent(parentTab, event);
  }

  /**
   * child host -> main: sent exactly once, only after the child's history is
   * durably flushed (cut §0.5). This is the HAPPY/ERROR/self-reported-cancel
   * path; a child that dies WITHOUT ever sending this is caught by
   * `handleChildExit`'s fallback below instead — whichever arrives first
   * finalizes (first-wins, see `finalizeChildRun`).
   */
  private handleChildTerminal(tab: TabHost, sender: UtilityProcess, msg: ChildTerminal): void {
    if (tab.proc !== sender || tab.childOf === undefined) {
      return;
    }
    const requestId = tab.childOf.requestId;
    // fix-wave F6: a self-reported ChildTerminal can race an
    // in-flight `child-run-cancel` — the child's own turn finished (or was
    // already computing its result) right as main told it to stop. Once the
    // ledger has moved to `cancelling`, main already committed to cancelling
    // this run; the child's self-reported status must not un-commit that,
    // or the parent sees a stale "completed"/"error" terminal for a run it
    // was just told is cancelled.
    const cancelling = this.childRuns.get(requestId)?.state === "cancelling";
    this.finalizeChildRun(requestId, {
      status: cancelling ? "cancelled" : msg.status,
      finalText: cancelling ? CHILD_CANCELLED_MESSAGE : msg.finalText,
      truncated: msg.truncated,
      turns: msg.turns,
      toolCalls: msg.toolCalls,
      durationMs: msg.durationMs,
      // Verbatim passthrough (CUT-S2 §10.7 item 4/§10.8.2's §3 B3 relay matrix):
      // main never recomputes or reinterprets the count, it only relays what
      // the child itself reported. Not overridden by the cancel-race above:
      // it is orthogonal to `status`/`finalText`, both of which the cut's
      // §10.8.2 item 3 wording ratifies verbatim for a cancelled run.
      ...(msg.activitySuppressed !== undefined ? { activitySuppressed: msg.activitySuppressed } : {}),
      ...(msg.finalTurnFinishReason !== undefined ? { finalTurnFinishReason: msg.finalTurnFinishReason } : {}),
      // A cancel-race overrides status, so the "done at ceiling" claim no longer applies.
      ...(msg.declaredDoneAtCeiling === true && !cancelling ? { declaredDoneAtCeiling: true } : {}),
      // verbatim passthrough of the child's own model facts.
      ...(msg.model !== undefined ? { model: msg.model } : {}),
      ...(msg.responseModel !== undefined ? { responseModel: msg.responseModel } : {}),
      // verbatim passthrough of the child's own ceiling summary.
      ...(msg.ceiling !== undefined ? { ceiling: msg.ceiling } : {}),
      // N1 (re-review #3): the redacted safe error descriptor
      // rides verbatim to the parent host's infra classifier (R2). A
      // cancel-race turns the terminal into "cancelled", which has no
      // descriptor, so it is dropped there.
      ...(msg.errorDescriptor !== undefined && !cancelling ? { errorDescriptor: msg.errorDescriptor } : {}),
    });
  }

  /**
   * a child tab's ChildTerminal failed fail-closed parsing
   * (malformed KNOWN field — unknown additive keys are stripped by the
   * parser and never land here). Leaving the run "running" on a terminal we
   * cannot trust would leak the ledger slot until app quit; instead warn
   * once, truthfully naming the outcome, and finalize through the same
   * funnel handleChildExit uses. Sender-authority, stale- and duplicate-run
   * guards mirror handleChildTerminal/handleChildExit.
   */
  private handleChildTerminalMalformed(tab: TabHost, sender: UtilityProcess): void {
    if (tab.proc !== sender || tab.childOf === undefined) {
      return;
    }
    const requestId = tab.childOf.requestId;
    const entry = this.childRuns.get(requestId);
    if (entry === undefined) {
      return; // already finalized — a late/duplicate malformed terminal is a no-op
    }
    const cancelling = entry.state === "cancelling";
    this.logger.warn(
      `[main] malformed ChildTerminal from child tab ${tab.tabId}; finalizing run ${requestId} as ${cancelling ? "cancelled" : "error"}`,
    );
    this.finalizeChildRun(requestId, {
      status: cancelling ? "cancelled" : "error",
      finalText: cancelling ? CHILD_CANCELLED_MESSAGE : CHILD_MALFORMED_TERMINAL_MESSAGE,
      truncated: false,
      turns: 0,
      toolCalls: 0,
      durationMs: Math.max(0, this.now() - tab.spawnedAt),
    });
  }

  /**
   * A child tab's host exited without ever sending its own `ChildTerminal`
   * (crash, or a force-kill past `shutdownTabHost`'s deadline). Children
   * NEVER respawn (cut §0.6) — this is the fallback finalize, not a
   * decision point. `cancelling` at the time of exit means WE killed it
   * (cascade/explicit cancel) -> `cancelled`; any other state means it died
   * on its own -> `error` (cut §2.7's crash text).
   */
  private handleChildExit(tab: TabHost, child: UtilityProcess, code: number, stderr: string, forceKilled = false): void {
    if (tab.proc !== child && !forceKilled) {
      // Stale-generation exit from an already-superseded reference — UNLESS
      // this is the late, real exit of a process `shutdownTabHost`'s own
      // timeout branch force-killed and pre-emptively nulled `tab.proc` for
      // (fix-wave F2). A child tab never respawns, so `forceKilled`
      // is the ONLY legitimate reason `tab.proc` can differ from `child`
      // here while this is still the exit we are waiting on.
      return;
    }
    const wasClosing = tab.state === "closing";
    tab.proc = null;
    this.deps.onFileActivityLifecycle?.(tab.tabId);
    tab.state = "closing";
    const requestId = tab.childOf?.requestId;
    if (requestId === undefined) {
      this.tabs.delete(tab.tabId); // defensive; a child tab always carries childOf
      return;
    }
    const entry = this.childRuns.get(requestId);
    if (entry === undefined) {
      // Already finalized via ChildTerminal (or a previous exit) — this is
      // the fire-and-forget reap's own exit landing; nothing left to do
      // beyond making sure the tab is not left registered.
      this.tabs.delete(tab.tabId);
      return;
    }
    if (!this.quitting && !forceKilled && !wasClosing && entry.state !== "cancelling") {
      this.deps.recordHostFailure?.(tab.sessionId, "host_unexpected_exit", code, stderr);
    }
    const status: ChildRunStatus = entry.state === "cancelling" ? "cancelled" : "error";
    const finalText = entry.state === "cancelling" ? CHILD_CANCELLED_MESSAGE : CHILD_HOST_EXITED_MESSAGE;
    this.finalizeChildRun(requestId, {
      status,
      finalText,
      truncated: false,
      turns: 0,
      toolCalls: 0,
      durationMs: Math.max(0, this.now() - tab.spawnedAt),
    });
  }

  /**
   * Re-binds a running tab to another provider connection (cut-2 §D1):
   * the provider is baked into the fork env (base env, `ANYCODE_API_KEY`,
   * `ANYCODE_MODEL`, the proxy family — measured that mutating
   * a live process's env does NOT take effect), so the only honest switch is the
   * one `relocateTab` already performs for a workspace move — drain children,
   * shut the host down, mutate the tab's own fields, re-spawn on the resume path,
   * deliver a fresh port. The session id, tab row, and terminal panel all survive;
   * the transcript re-hydrates from history exactly as it does after a respawn.
   *
   * Fail-closed BEFORE any mutation: a target whose per-connection fork env is not
   * primed refuses `not_ready` with the tab still running on its original host —
   * mutating first would leave the tab shut down and unspawnable (`spawnTabHost`
   * refuses a missing env, W10-FIX F3), i.e. a broken tab as the price of a typo.
   *
   * The breakers do not count this: `shutdownTabHost` marks the tab `closing`, and
   * `handleExit` returns on that guard before `decideRespawn` ever runs.
   * `rapidRespawns` is reset for the same reason `relocateTab` resets it — a new
   * process on a new account is a new epoch, not a continuation of a crash streak.
   *
   * GitHub #33: `opts.cancelChildren` is the user's consent to the cancellation
   * the drain performs. Without it a tab with live children refuses
   * `children_running` (with the count) BEFORE the drain starts, so nothing is
   * lost. The check is synchronous and sits immediately before `drainChildren`,
   * and admission is refused for the whole `rebindings` window (see
   * `spawnChild`), so no child can slip in between the check and the drain.
   */
  /** Acquire the per-tab rebind operation before asynchronous preparation. */
  acquireRebind(tabId: string): boolean {
    if (this.tabs.get(tabId)?.switchCoordinator?.pending || this.rebindings.has(tabId)) return false;
    this.rebindings.add(tabId);
    return true;
  }

  releaseRebind(tabId: string): void {
    this.rebindings.delete(tabId);
    // GitHub #33: the queue pump leaves this tab's waiters parked while the
    // lock is held (they must not join the set being drained). Settle them now
    // that the switch is over — the same `closing` refusal / silent drop a
    // waiter gets when its parent's host was replaced, never a fork into a
    // dead generation.
    this.pumpChildSpawnQueue();
  }

  async rebindTab(
    tab: TabHost,
    connectionId: string,
    priorEffort?: ReasoningEffort,
    opts?: { cancelChildren?: boolean },
  ): Promise<{ ok: true } | { ok: false; reason: "not_ready" | "spawn_failed" | "children_running"; runningChildren?: number }> {
    if (this.env(connectionId) === undefined) {
      this.logger.error(
        `[main] tab ${tab.tabId} rebind to ${connectionId} refused: no primed fork env for that connection`,
      );
      return { ok: false, reason: "not_ready" };
    }
    if (this.pendingCoreRebinds.has(tab)) return { ok: false, reason: "not_ready" };
    // GitHub #33: a rebind is as terminal for an in-flight child as a rehost is
    // (cut §0.6) — the parent is about to run on a different account entirely.
    // That is the mechanism's contract, but it is terminal for work the user
    // may not see, so it needs their explicit consent. Synchronous, immediately
    // before the drain: admission for this tab is refused while `rebindings`
    // holds the operation (see `spawnChild`), so the set read here is the set
    // the drain takes — nothing can appear in between.
    const runningChildren = this.runningChildCount(tab.tabId);
    if (runningChildren > 0 && opts?.cancelChildren !== true) {
      return { ok: false, reason: "children_running", runningChildren };
    }
    await this.drainChildren(tab);
    await this.shutdownTabHost(tab);
    if (this.quitting || this.closingTabs.has(tab.tabId) || this.tabs.get(tab.tabId) !== tab) return { ok: false, reason: "not_ready" };
    const previousConnectionId = tab.connectionId;
    const previousModelOverride = tab.modelOverride;
    const previousEffortOverride = tab.effortOverride;
    tab.connectionId = connectionId;
    // The target connection's own env model is the authority for the new host
    // for this rebind; a stale per-fork
    // override from an imported session must not follow the tab to another account.
    delete tab.modelOverride;
    delete tab.effortOverride;
    tab.initialResume = true;
    tab.rapidRespawns = 0;
    tab.state = "running";
    const spawn = this.spawnTabHost(tab, { firstSpawn: false, resumeForkModel: "rebind", priorEffort });
    const committed = spawn === false ? false : await this.completeCoreRebind(tab);
    if (committed === undefined) {
      this.deliverTabPort(tab);
      return { ok: false, reason: "not_ready" };
    }
    if (!committed) {
      tab.connectionId = previousConnectionId;
      tab.modelOverride = previousModelOverride;
      tab.effortOverride = previousEffortOverride;
      if (spawn === false) return { ok: false, reason: "spawn_failed" };
      if (!this.quitting && !this.closingTabs.has(tab.tabId) && this.tabs.get(tab.tabId) === tab) {
        tab.state = "running";
        if (this.spawnTabHost(tab, { firstSpawn: false }) !== false) this.deliverTabPort(tab);
      }
      return { ok: false, reason: "not_ready" };
    }
    this.deliverTabPort(tab);
    return { ok: true };
  }

  /**
   * A managed child's host booted somewhere other than its allocated checkout
   * and found the persisted workspace to be that checkout. While the run is
   * still `starting` this is repaired exactly once: the old host is shut down,
   * then ONE replacement resumes the same session with cwd = the receipt path.
   * Every other transition (any other target, a started run, a closing parent, a
   * second mismatch) is not relocated: the run fails with the reason and the
   * checkout stays retained. Never publishes child-ready or releases the held
   * prompt; the replacement host does that itself on its own ready.
   */
  private async recoverManagedChildStartup(tab: TabHost, oldHost: UtilityProcess, message: WorktreeTransitionMessage): Promise<void> {
    const requestId = tab.childOf?.requestId;
    const entry = requestId !== undefined ? this.childRuns.get(requestId) : undefined;
    const receipt = tab.childWorktree;
    if (requestId === undefined || entry === undefined || receipt === undefined || entry.startupRecovery === "recovering") return;
    const parent = this.tabs.get(entry.parentTabId);
    const verdict = evaluateManagedStartupTransition({
      message, sessionId: tab.sessionId, parentSessionId: entry.parentSessionId,
      tabWorkspace: tab.workspace, tabProjectRoot: tab.projectRoot,
      receipt: this.managedSessions.get(tab.sessionId) === receipt ? receipt : undefined,
      runState: entry.state, recoveryUsed: entry.startupRecovery === "used",
      parentClosing: this.quitting || parent === undefined || parent.state !== "running" ||
        this.drainingParents.has(parent.tabId) || this.closingTabs.has(parent.tabId),
      receiptSettling: this.settlingChildRuns.has(requestId) || this.worktreeSettlements.has(receipt) || tab.pendingWorktreeCleanup !== undefined,
    });
    const elapsed = (): number => Math.max(0, this.now() - tab.spawnedAt);
    if (!verdict.ok) {
      this.logger.warn(`[main] child ${tab.tabId} startup transition not recovered: ${verdict.reason}`);
      if (entry.state === "starting") {
        this.crashedWorktrees.set(tab, "Startup recovery failed; checkout and branch require inspection");
        this.finalizeChildRun(requestId, { status: "error", finalText: childStartupRecoveryFailedMessage(receipt.path, verdict.reason),
          truncated: false, turns: 0, toolCalls: 0, durationMs: elapsed() });
      }
      return;
    }
    // Synchronous from the verdict to here: nothing can interleave before the marks.
    entry.startupRecovery = "recovering";
    this.recoveringHosts.add(oldHost);
    await this.shutdownTabHost(tab);
    // A shutdown that hit its deadline force-killed the host without seeing it exit;
    // give the kill one more bounded window before deciding about a second writer.
    const oldHostExited = this.observedExits.has(oldHost) || await this.waitForObservedExit(oldHost, this.limits.exitDeadlineMs);
    if (this.childRuns.get(requestId) !== entry || this.settlingChildRuns.has(requestId) || this.tabs.get(tab.tabId) !== tab || this.quitting) return;
    const live = this.tabs.get(entry.parentTabId);
    if (entry.state !== "starting" || live === undefined || live.state !== "running" || this.drainingParents.has(live.tabId)) {
      this.finalizeChildRun(requestId, { status: "cancelled", finalText: CHILD_CANCELLED_MESSAGE, truncated: false, turns: 0, toolCalls: 0, durationMs: elapsed() });
      return;
    }
    if (!oldHostExited) {
      // Single writer: no replacement while the old host's exit is unconfirmed.
      this.logger.error(`[main] child ${tab.tabId} startup recovery: old host exit not confirmed; not forking a replacement`);
      this.crashedWorktrees.set(tab, "Startup recovery failed; checkout and branch require inspection");
      this.finalizeChildRun(requestId, { status: "error", finalText: childStartupRecoveryFailedMessage(receipt.path, "the previous host did not confirm that it stopped"),
        truncated: false, turns: 0, toolCalls: 0, durationMs: elapsed() });
      return;
    }
    entry.startupRecovery = "used";
    tab.workspace = verdict.target;
    tab.initialResume = true;
    let forked = false;
    try { forked = this.spawnTabHost(tab, { firstSpawn: false }) !== false && tab.proc !== null; }
    catch (error) { this.logger.error(`[main] child ${tab.tabId} startup recovery fork threw`, error); }
    if (!forked) {
      this.crashedWorktrees.set(tab, "Startup recovery failed; checkout and branch require inspection");
      this.finalizeChildRun(requestId, { status: "error", finalText: childStartupRecoveryFailedMessage(receipt.path, "the replacement host did not start"),
        truncated: false, turns: 0, toolCalls: 0, durationMs: elapsed() });
      return;
    }
    this.deliverTabPort(tab);
  }

  /** Resolves true once `host` emits its exit, false after `ms`; the listener and timer never outlive the wait. */
  private waitForObservedExit(host: UtilityProcess, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const onExit = (): void => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => { host.removeListener("exit", onExit); resolve(false); }, ms);
      host.once("exit", onExit);
    });
  }

  /** Gracefully replaces one host with a resume host rooted at the transition target. */
  private async relocateTab(
    tab: TabHost,
    child: UtilityProcess,
    message: WorktreeTransitionMessage,
  ): Promise<void> {
    if (tab.proc === child && tab.childWorktree) {
      tab.childWorktreeRefusal = "Managed worktree sessions cannot relocate. Start a new session in the desired checkout.";
      this.logger.warn(tab.childWorktreeRefusal);
      if (tab.childOf !== undefined) await this.recoverManagedChildStartup(tab, child, message);
      return;
    }
    const current = tab.proc === child;
    const entering = message.worktree !== undefined;
    const cleanupShapeValid = message.cleanup === undefined || (
      message.cleanup.path === message.fromWorkspace &&
      (!message.cleanup.ownedByAnyCode || message.cleanup.branch === undefined || (
        tab.worktree?.ownedByAnyCode === true &&
        message.cleanup.branch === tab.worktree.branch
      ))
    );
    const shapeValid = entering
      ? message.toWorkspace === message.worktree!.path && message.cleanup === undefined
      : message.toWorkspace === message.projectRoot &&
        cleanupShapeValid;
    const valid =
      current && !tab.childWorktree &&
      !tab.switchCoordinator?.pending &&
      tab.state === "running" &&
      message.sessionId === tab.sessionId &&
      message.fromWorkspace === tab.workspace &&
      message.projectRoot === tab.projectRoot &&
      shapeValid &&
      typeof message.toWorkspace === "string" &&
      message.toWorkspace.length > 0 &&
      typeof message.projectRoot === "string" &&
      message.projectRoot.length > 0;
    if (!valid) {
      this.logger.warn(`[main] rejected stale or malformed worktree transition for tab ${tab.tabId}`);
      return;
    }
    // fix-wave F5 / cut §0.6: a rehost is, from the CHILD's point of
    // view, exactly as terminal as a graceful close or a crash — the master
    // is about to run at a different workspace/branch entirely, so any
    // in-flight child must be cancelled first (`closeTab` and the crashed-
    // root respawn path in `handleExit` both already do this; only this
    // rehost path was missing it, leaving live children running against a
    // parent that has since moved on).
    await this.drainChildren(tab);
    await this.shutdownTabHost(tab);
    if (this.quitting || this.closingTabs.has(tab.tabId) || this.tabs.get(tab.tabId) !== tab) return;
    tab.workspace = message.toWorkspace;
    tab.projectRoot = message.projectRoot;
    if (message.worktree !== undefined) tab.worktree = message.worktree;
    else delete tab.worktree;
    if (message.cleanup !== undefined && message.cleanup.mode !== "keep") {
      tab.pendingWorktreeCleanup = message.cleanup;
    } else {
      delete tab.pendingWorktreeCleanup;
    }
    tab.initialResume = true;
    tab.rapidRespawns = 0;
    tab.state = "running";
    if (this.spawnTabHost(tab, { firstSpawn: false }) === false) return;
    this.deliverTabPort(tab);
  }

  /**
   * Host exit handler (per-tab, mirrors the MVP single-host logic). Ignores
   * expected exits (quit / graceful close) and stale exits from an
   * already-replaced host; otherwise notifies the page, runs the breaker, and
   * respawns (with a fresh channel) unless a per-tab or global breaker tripped.
   */
  private handleExit(tab: TabHost, child: UtilityProcess, code: number, startupStderr: string): void {
    this.finishStartup(tab, "exit", child);
    const deliberate = this.deliberateRestarts.delete(child);
    // fix-wave F2 / review T3: read the snapshot BEFORE deleting —
    // consumed once, regardless of root/child. A root never needed the F2
    // half (its own `state === "closing"` guard below already short-circuits
    // before any staleness check), but must not leave a stale entry behind
    // either; the T3 half (the engine-process registration snapshot) applies
    // to roots specifically, since only a root ever carries one.
    const forceKilledRegistration = this.forceKilledExits.get(child);
    const forceKilled = this.forceKilledExits.delete(child);
    this.reapEngineProcess(tab, child, forceKilledRegistration);
    if (this.recoveringHosts.delete(child)) {
      // The startup recovery replaces this host; its own exit is not the run's.
      if (tab.proc === child) {
        tab.proc = null;
        this.deps.onFileActivityLifecycle?.(tab.tabId);
      }
      return;
    }
    if (tab.childOf !== undefined) {
      // CUT-S2 §2.6.4: a child tab's exit is never a respawn
      // decision — it is caught (and finalized) here unconditionally,
      // regardless of `quitting`/`state`, since there is no "unexpected
      // respawn" to guard against for a tab that never respawns.
      this.handleChildExit(tab, child, code, startupStderr, forceKilled);
      return;
    }
    if (this.quitting || tab.state === "closing") {
      this.logger.log(`[main] tab ${tab.tabId} host exited during shutdown (code ${code})`);
      return;
    }
    if (tab.proc !== child) {
      // Stale exit from an already-replaced host; ignore.
      return;
    }
    if (tab.childWorktree && !deliberate) {
      // Settlement writes the durable crash disposition; until then the receipt
      // stays active. After restart a previous-run active receipt displays unknown.
      this.crashedWorktrees.set(tab, "Host exited unexpectedly; checkout and branch require inspection");
    }
    tab.proc = null;
    this.deps.onFileActivityLifecycle?.(tab.tabId);
    tab.activityState = "idle";
    tab.activitySnapshot = undefined;

    if (this.unpublishedTabs.has(tab.tabId)) {
      this.pendingCoreRebinds.get(tab)?.finish(false);
      // A prepared host died before anyone could use it. There is nothing to
      // respawn: the creation attempt that owns this tab is still waiting on
      // its own readiness probe, and a respawn loop inside that window would
      // fork an unbounded number of doomed hosts. Mark it failed and leave the
      // teardown to `abortPreparedTab` (the owner's failure path). No renderer
      // notification — the tab was never announced there.
      tab.state = "crash_looped";
      this.logger.error(`[main] prepared tab ${tab.tabId} host exited before publication (code ${code}); not respawning`);
      this.deps.recordHostFailure?.(tab.sessionId, "host_crash_loop", code, startupStderr);
      return;
    }

    if (deliberate) {
      // a restart we asked for (a trust decision was recorded). Not a
      // crash: no rapid-respawn or storm accounting, and the same resume path re-forks.
      void this.drainChildren(tab);
      this.notifyHostExited(tab.tabId);
      const spawn = this.spawnTabHost(tab, { firstSpawn: false });
      // xfix m1: spawnTabHost may have refused (deleted connection / engine-env
      // guard) WITHOUT incrementing, so the compensating decrement is clamped —
      // a negative counter would hand a genuine crash storm one respawn beyond
      // globalMaxRapidRespawns until real forks climbed back above zero.
      this.stormForks = Math.max(0, this.stormForks - 1);
      if (spawn !== false) this.deliverTabPort(tab);
      return;
    }

    // CUT-S2 §0.6: a dead root cannot resume its children's
    // sync-join ("sync-join is unrecoverable") — cancel them before any
    // respawn attempt, whether respawn actually happens or the breaker gives
    // up below. Fire-and-forget: an async function's synchronous PREFIX
    // (state flip + shutdown postMessage for every currently-tracked child)
    // runs to completion before this call returns control here — JS runs an
    // async function body synchronously up to its first `await` — so this
    // reliably precedes `spawnTabHost` below without making `handleExit`
    // itself async (every synchronous respawn assertion in this suite
    // depends on `handleExit` staying fully synchronous end to end).
    void this.drainChildren(tab);

    const uptime = this.now() - tab.spawnedAt;
    const decision = decideRespawn({
      uptimeMs: uptime,
      rapidRespawns: tab.rapidRespawns,
      stormForks: this.stormForks,
      limits: this.limits,
    });
    tab.rapidRespawns = decision.rapidRespawns;
    if (decision.resetStorm) {
      this.stormForks = 0;
    }


    // its host-exited banner and awaits the replacement port below.
    if (decision.action === "give_up") {
      this.pendingCoreRebinds.get(tab)?.finish(false);
      tab.state = "crash_looped";
      tab.hostFailure = hostFailure(decision.reason, startupStderr, code);
      this.notifyHostExited(tab.tabId);
      this.logger.error(
        `[main] tab ${tab.tabId} host giving up respawn (${decision.reason}, code ${code})`,
      );
      // the exit code alone named no cause; record the verdict.
      this.deps.recordHostFailure?.(tab.sessionId, /(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|Cannot find package)/i.test(startupStderr) ? "host_module_load" : /SyntaxError/.test(startupStderr) ? "host_syntax_error" : /(?:ERR_DLOPEN_FAILED|dlopen|shared librar(?:y|ies))/i.test(startupStderr) ? "host_native_load" : "host_crash_loop", code, startupStderr);
      return;
    }

    this.deps.recordHostFailure?.(tab.sessionId, "host_unexpected_exit", code, startupStderr);
    this.notifyHostExited(tab.tabId);
    this.logger.error(`[main] tab ${tab.tabId} host exited unexpectedly (code ${code}); respawning`);
    if (this.spawnTabHost(tab, { firstSpawn: false }) === false) return;
    this.deliverTabPort(tab);
  }

  /**
   * Registers an external engine process only if the reporting utility process
   * is still this tab's live child and its host pid/generation agree. A stale
   * child cannot replace the new generation's reaper target.
   */
  private registerEngineProcess(tab: TabHost, child: UtilityProcess, message: unknown): void {
    const data = message as Partial<EngineProcessRegistration>;
    const valid =
      typeof data.hostPid === "number" &&
      typeof data.generation === "number" &&
      typeof data.enginePid === "number" &&
      typeof data.pgid === "number" &&
      Number.isInteger(data.hostPid) &&
      Number.isInteger(data.generation) &&
      Number.isInteger(data.enginePid) &&
      Number.isInteger(data.pgid) &&
      data.hostPid > 0 &&
      data.enginePid > 0 &&
      data.pgid > 0 && data.pgid === data.enginePid && data.enginePid !== data.hostPid && (data.exited === undefined || data.exited === true);
    if (!valid || tab.proc !== child || child.pid !== data.hostPid || tab.hostGeneration !== data.generation) {
      this.logger.warn(`[main] rejected stale or malformed engine-process registration for tab ${tab.tabId}`);
      return;
    }
    if (data.runtimeId !== undefined && (typeof data.runtimeId !== "string" || !data.runtimeId || data.runtimeId.length > 128)) return;
    const runtimeId = data.runtimeId ?? "boot";
    if (data.exited) {
      const matches = (item: EngineProcessRegistration) => item.runtimeId === runtimeId && item.enginePid === data.enginePid && item.pgid === data.pgid;
      if (tab.engineProcess && matches(tab.engineProcess)) tab.engineProcess = null;
      tab.auxiliaryEngineProcesses = tab.auxiliaryEngineProcesses?.filter(item => !matches(item));
      tab.retiringEngineProcesses = tab.retiringEngineProcesses?.filter(item => !matches(item));
      const candidates = tab.candidateEngineProcesses?.get(runtimeId);
      if (candidates) tab.candidateEngineProcesses!.set(runtimeId, candidates.filter(item => !matches(item)));
      return;
    }
    const registration: EngineProcessRegistration = { hostPid: data.hostPid!, generation: data.generation!, enginePid: data.enginePid!, pgid: data.pgid!, runtimeId,
      ...(data.auxiliary === true ? { auxiliary: true } : {}) };
    if (runtimeId === (tab.activeRuntimeId ?? "boot")) {
      if (registration.auxiliary) {
        const auxiliary = tab.auxiliaryEngineProcesses ??= [];
        if (!auxiliary.some(item => item.enginePid === registration.enginePid)) auxiliary.push(registration);
        return;
      }
      if (tab.engineProcess && tab.engineProcess.enginePid !== registration.enginePid) (tab.retiringEngineProcesses ??= []).push(tab.engineProcess);
      tab.engineProcess = registration;
    } else if (tab.switchCoordinator?.acceptsCandidate(runtimeId)) {
      const registrations = (tab.candidateEngineProcesses ??= new Map<string, EngineProcessRegistration[]>()).get(runtimeId) ?? [];
      if (!registrations.some(item => item.enginePid === registration.enginePid)) registrations.push(registration);
      tab.candidateEngineProcesses.set(runtimeId, registrations);
    } else {
      this.logger.warn(`[main] rejected stale engine runtime registration for tab ${tab.tabId}`);
    }
  }

  /**
   * `forceKilledRegistration` is `undefined` for an ordinary (non-force-
   * killed) exit — the ordinary `tab.proc === child` staleness check below
   * applies. It is `EngineProcessRegistration | null` for a force-killed
   * exit (review T3): `tab.proc` was already nulled by `shutdownTabHost`'s
   * timeout branch, before this late exit ever arrived, so `tab.proc ===
   * child` can never be true for it again — that check would otherwise
   * always fail closed and leak the external engine process group forever.
   * Reap the SNAPSHOT taken at force-kill time instead: it names exactly the
   * child that was force-killed, so it can never be confused with a newer
   * (respawned) generation's own engine — that one gets reaped on ITS OWN
   * eventual exit, off ITS OWN snapshot, never this one.
   */
  private reapEngineProcess(
    tab: TabHost,
    child: UtilityProcess,
    forceKilledRegistration?: EngineProcessRegistration[] | null,
  ): void {
    if (forceKilledRegistration !== undefined) {
      for (const registration of forceKilledRegistration ?? []) {
        try { this.deps.reapEngineProcess?.(registration); } catch (error) { this.logger.warn("[main] engine reap failed", error); }
      }
      return;
    }
    if (tab.proc !== child) return;
    const registrations = this.engineRegistrations(tab).filter(item => child.pid === item.hostPid && tab.hostGeneration === item.generation);
    tab.switchCoordinator?.close(false);
    tab.engineProcess = null;
    tab.candidateEngineProcesses?.clear();
    tab.retiringEngineProcesses = [];
    tab.auxiliaryEngineProcesses = [];
    for (const registration of registrations) {
      try { this.deps.reapEngineProcess?.(registration); } catch (error) { this.logger.warn("[main] engine reap failed", error); }
    }
  }

  private engineRegistrations(tab: TabHost): EngineProcessRegistration[] {
    return [...(tab.engineProcess ? [tab.engineProcess] : []), ...(tab.retiringEngineProcesses ?? []), ...(tab.auxiliaryEngineProcesses ?? []), ...[...(tab.candidateEngineProcesses?.values() ?? [])].flat()]
      .filter((item, index, all) => all.findIndex(other => other.enginePid === item.enginePid) === index);
  }

  private rollbackDeferredCreation(tab: TabHost): void {
    if (this.tabs.get(tab.tabId) !== tab) return;
    const unpublished = this.unpublishedTabs.delete(tab.tabId);
    this.tabs.delete(tab.tabId);
    this.bindings.delete(tab.sessionId);
    this.managedSessions.delete(tab.sessionId);
    this.deferredRegistrationRollbacks.get(tab.tabId)?.();
    this.deferredRegistrationRollbacks.delete(tab.tabId);
    // A prepared tab was never announced: there is nothing for the renderer to
    // close and no publication hook to unwind.
    if (unpublished) return;
    if (!tab.childOf) this.cleanupUserTitle(tab.sessionId);
    this.deps.onTabClosed?.(tab.tabId);
    const win = this.deps.getWindow();
    if (win !== null && !win.isDestroyed()) {
      win.webContents.send(TAB_CLOSED_ENVELOPE_TYPE, { tabId: tab.tabId });
    }
  }

  private cleanupUserTitle(id: string): void {
    try { this.deps.clearUnmaterializedSessionUserTitle?.(id); }
    catch (error) { this.logger.warn(`[main] user title cleanup failed: ${String(error)}`); }
  }

  private notifyHostExited(tabId: string): void {
    const win = this.deps.getWindow();
    if (win === null || win.isDestroyed()) {
      return;
    }
    const failure = this.tabs.get(tabId)?.hostFailure;
    win.webContents.send(HOST_EXITED_ENVELOPE_TYPE, { tabId, ...(failure ? { hostFailure: failure } : {}) });
  }

  /**
   * Delivers a fresh MessageChannel to one tab's host + the renderer (design
   * §2.2, former deliverPorts): port1 -> host over parentPort (init), port2 ->
   * renderer via webContents.postMessage carrying { tabId, workspace } (§3.1).
   *
   * Slice 2.4.2 (design §3.2): additively delivers a SECOND, disjoint
   * MessageChannel for the per-tab terminal alongside the UI one above — same
   * guards (no proc / no window -> skip BOTH), same redelivery points (initial
   * delivery, respawn, deliverAllTabPorts), zero changes to the UI channel's
   * bytes. term-port1 goes to the host tagged with TERMINAL_INIT_MESSAGE_TYPE
   * (host/terminal.ts, task 2.4.3, recognizes the marker and binds the port);
   * term-port2 goes to the renderer as a { tabId }-keyed envelope on the
   * TERMINAL_PORT_ENVELOPE_TYPE channel (renderer routing is task 2.4.4). The
   * host stays tab-agnostic on the term channel — no tabId travels on it.
   */
  deliverTabPort(tab: TabHost): void {
    if (this.pendingCoreRebinds.has(tab)) return;
    // A prepared tab has no renderer surface yet: delivering a port would
    // register a tab the application has not announced (and let the renderer
    // send a prompt before the session is configured).
    if (this.unpublishedTabs.has(tab.tabId)) {
      this.logger.log(`[main] deliverTabPort deferred: tab ${tab.tabId} is not published yet`);
      return;
    }
    if (tab.proc === null && !tab.missingWorkspace && !tab.hostFailure) {
      this.logger.warn(`[main] deliverTabPort skipped: tab ${tab.tabId} has no host`);
      return;
    }
    const win = this.deps.getWindow();
    if (win === null || win.isDestroyed()) {
      this.logger.warn(`[main] deliverTabPort skipped: no window`);
      return;
    }
    const channel = this.deps.createChannel();
    if (tab.proc !== null) {
      tab.proc.postMessage({ type: HOST_INIT_MESSAGE_TYPE }, [channel.port1]);
    }
    // W10-FIX F2: additive control-plane pin metadata. Both fields ride
    // together or not at all — a since-deleted pin (describeConnection -> undefined)
    // omits both so the renderer falls back to the active connection rather than
    // targeting a dead one. This is NOT the session-stream (protocol.ts untouched).
    const pin =
      tab.connectionId !== undefined ? this.deps.describeConnection?.(tab.connectionId) : undefined;
    let titles: import("../shared/tabs.js").TabTitleSnapshot | undefined;
    try { if (!tab.childOf) titles = this.deps.readSessionTitles?.(tab.sessionId); }
    catch (error) { this.logger.warn(`[main] user title read failed: ${String(error)}`); }
    win.webContents.postMessage(
      PORT_ENVELOPE_TYPE,
      {
        tabId: tab.tabId,
        workspace: tab.workspace,
        ...(titles ? { titles } : {}),
        ...(tab.childWorktree ? { childWorktree: {
          id: tab.childWorktree.id, path: tab.childWorktree.path, branch: tab.childWorktree.branch,
          baseRef: tab.childWorktree.baseSha, ownedByAnyCode: false,
          parentSessionId: tab.childWorktree.parentSessionId,
        } } : {}),
        ...(tab.missingWorkspace ? { missingWorkspace: true } : {}),
        ...(tab.hostFailure ? { hostFailure: tab.hostFailure } : {}),
        ...(tab.connectionId !== undefined && pin !== undefined
          ? { connectionId: tab.connectionId, providerId: pin.providerId }
          : {}),
        // CUT-S2 §2.5: stamped ONLY for a child-session tab — this is
        // what lets `tab-registry.registerPort` (S2c) classify the port as a
        // child and skip ordinary root-tab registration (no addTab, no
        // Sidebar/StartScreen/CommandPalette visibility, §0.4's skip-hide
        // contract). `childSessionId` is this tab's OWN sessionId.
        ...(tab.childOf !== undefined
          ? {
              child: {
                parentTabId: tab.childOf.parentTabId,
                parentSessionId: tab.childOf.parentSessionId,
                spawnToolCallId: tab.childOf.spawnToolCallId,
                childSessionId: tab.sessionId,
              },
            }
          : this.deps.isAgentOpenedSession?.(tab.sessionId) === true
            ? { openedByAgent: true, ...(this.deps.agentTitleOf?.(tab.sessionId) !== undefined ? { agentTitle: this.deps.agentTitleOf(tab.sessionId) } : {}) }
            : {}),
      },
      [channel.port2],
    );
    const perfSpan = this.perfSpawns.get(tab);
    if (perfSpan?.child === tab.proc && perfSpan.delivered === undefined) perfSpan.delivered = performance.now();
    this.logger.log(`[main] delivered fresh MessageChannel to tab ${tab.tabId}`);
    try {
      this.deps.onTabPortDelivered?.({ tabId: tab.tabId, sessionId: tab.sessionId, workspace: tab.workspace });
    } catch (error) {
      this.logger.warn(`[main] onTabPortDelivered callback failed for tab ${tab.tabId}`, error);
    }

    // Everything below binds the term channel to `tab.proc`; an error tab got
    // its whole delivery (the UI envelope above) and has no PTY to attach.
    if (tab.proc === null) return;
    if (tab.childOf !== undefined) {
      // CUT-S2 §2.5: "The terminal port is NOT delivered to the child" — a
      // child session has no PTY-backed tab surface, so main simply never
      // sends this second channel for one (mirrors how every other
      // as-yet-unwired control-plane message is just not sent).
      return;
    }

    const termChannel = this.deps.createChannel();
    tab.proc.postMessage({ type: TERMINAL_INIT_MESSAGE_TYPE }, [termChannel.port1]);
    win.webContents.postMessage(TERMINAL_PORT_ENVELOPE_TYPE, { tabId: tab.tabId }, [
      termChannel.port2,
    ]);
    this.logger.log(`[main] delivered fresh terminal MessageChannel to tab ${tab.tabId}`);
  }

  /**
   * Fresh channel to EVERY live host (design §2.2, on did-finish-load) — plus
   * every missing-workspace tab, whose reload needs the same error envelope
   * (GitHub #6).
   */
  deliverAllTabPorts(): void {
    for (const tab of this.tabs.values()) {
      if (tab.proc !== null || tab.missingWorkspace || tab.hostFailure) {
        this.deliverTabPort(tab);
      }
    }
  }

  /**

   * up to exitDeadlineMs for the exit, then force-kill. Marks the tab "closing"
   * first so the exit handler does not respawn it. The host aborts its turn
   * (starting core's SIGTERM->SIGKILL child kill-chain at t=0), so a force-kill
   * at the deadline cannot orphan Bash children.
   */
  shutdownTabHost(tab: TabHost): Promise<void> {
    this.finishStartup(tab, "closed");
    const host = tab.proc;
    if (!tab.childWorktree || !host) return this.shutdownTabHostOnce(tab);
    const existing = this.hostShutdowns.get(host);
    if (existing) return existing;
    const pending = this.shutdownTabHostOnce(tab);
    this.hostShutdowns.set(host, pending);
    return pending;
  }

  private async shutdownTabHostOnce(tab: TabHost): Promise<void> {
    const child = tab.proc;
    tab.state = "closing";
    this.deps.onFileActivityLifecycle?.(tab.tabId);
    if (child === null) {
      return;
    }
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    try {
      child.postMessage({ type: HOST_SHUTDOWN_MESSAGE_TYPE });
    } catch (error) {
      this.logger.error(`[main] tab ${tab.tabId} shutdown: failed to signal host`, error);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.limits.exitDeadlineMs);
    });
    const result = await Promise.race([exited.then(() => "exited" as const), deadline]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (result === "timeout") {
      // Review T2: two `shutdownTabHost` calls can overlap on the same
      // `child` (an explicit parent cancel racing a self-reported
      // ChildTerminal's own reap call, both capturing `child = tab.proc`
      // before either nulls it). If the OTHER call already force-killed and
      // nulled `tab.proc`, this one is the loser of that race — its own
      // deadline elapsing here says nothing new; the process is already
      // being torn down. Only the call that still recognizes the tab's
      // CURRENT process does the force-kill bookkeeping, so a losing racer
      // cannot redundantly re-kill an already-dying process.
      if (tab.proc === child) {
        this.logger.error(
          `[main] tab ${tab.tabId} host did not exit within ${this.limits.exitDeadlineMs}ms; force killing`,
        );
        // fix-wave F2 / review T3: `tab.proc` is about to be nulled
        // below even though `child` has not actually exited yet — record the
        // reference so its late, real "exit" is still recognized as current
        // (not stale) by `handleChildExit` when it eventually lands, paired
        // with a snapshot of whatever engine-process registration this tab
        // carried AT THIS EXACT MOMENT (before any later respawn could reset
        // `tab.engineProcess` out from under it), so `reapEngineProcess` can
        // still reap it off that late exit instead of leaking it forever.
        if (tab.childWorktree) this.uncertainWorktreeWriters.add(tab);
        this.forceKilledExits.set(child, this.engineRegistrations(tab));
        tab.switchCoordinator?.close(false);
        child.kill();
        // Luna review R2 MAJOR (N4): this null belongs ONLY to the call that
        // still recognizes `tab.proc` as ITS `child` — the exact same
        // condition already guarding the force-kill above. A losing racer
        // (this guard false) must not null out a NEWER generation's `proc`
        // that a respawn/relocate already installed while this call was
        // still waiting on its own, now-irrelevant deadline.
        tab.proc = null;
        this.deps.onFileActivityLifecycle?.(tab.tabId);
      }
    } else {
      this.logger.log(`[main] tab ${tab.tabId} host exited gracefully within deadline`);
      // Same guard as the timeout branch above (N4): only the call whose
      // own `child` is still the tab's CURRENT process may clear it.
      if (tab.proc === child) {
        tab.proc = null;
        this.deps.onFileActivityLifecycle?.(tab.tabId);
      }
    }
    if (tab.proc === null) { tab.activityState = "idle"; tab.activitySnapshot = undefined; }
  }

  /**
   * Closes a single tab: refuses the last healthy tab and unknown ids; a
   * failed last tab can be closed. Drops the tab and its binding after shutdown.
   */
  async closeTab(tabId: string): Promise<CloseTabResult> {
    const perfStart = performance.now();
    const tab = this.tabs.get(tabId);
    // CUT-S2 §2.6.4: a child session is not externally addressable —
    // closing one by id reads as "no such tab" to the public API, exactly
    // like a genuinely-unknown id (children are invisible outside the
    // manager, §0.4's skip-hide contract extended to the close path).
    if (tab === undefined || tab.childOf !== undefined) {
      return { ok: false, reason: "unknown_tab" };
    }
    // last_tab counts ROOTS only (§2.6.4): a root with live children is
    // still the application's only root and must not be closable, and
    // conversely a root's children must never inflate the denominator into
    // falsely allowing (or blocking) a close.
    if (!this.deps.closeLastRootAllowed && this.rootCount() <= 1 && tab.state !== "crash_looped") {
      return { ok: false, reason: "last_tab" };
    }
    this.deps.beforeRootClose?.({ sessionId: tab.sessionId, workspace: tab.workspace });
    // Seal FIRST, synchronously, before any await (cut §2.6.4/anti-facade
    // §5.8): a spawn request racing in after this line sees `state !==
    // "running"` and is rejected `closing` by `spawnChild`'s admission
    // section. Anything admitted BEFORE this line is already registered in
    // `childrenByParentTab` and is swept by the drain below.
    const stages: Record<string, number> = {};
    let outcome = "error";
    const stage = async (name: string, operation: () => Promise<unknown>) => {
      const start = performance.now();
      try { await runWithPerfLabel("closeTab." + name, operation); }
      finally { stages[name + "Ms"] = Math.round(performance.now() - start); }
    };
    try {
      this.finishStartup(tab, "closed");
      this.closingTabs.add(tabId);
      tab.state = "closing";
      this.pendingCoreRebinds.get(tab)?.finish(false);
      // GitHub #6: a close while the first fork is still parked in the env wait
      // must not leave that fork's awaiting caller hanging — report the same clean
      // refusal a dead deferred fork gets.
      this.settleDeferredInitialSpawn(tabId, { ok: false, reason: "not_ready" });
      if (this.deps.perfRecord) {
        await stage("drainChildren", () => this.drainChildren(tab));
        await stage("shutdownTabHost", () => this.shutdownTabHost(tab));
        if (tab.childWorktree) await stage("settleManagedWorktree", () => this.settleManagedWorktree(tab.childWorktree!, tab));
        else stages.settleManagedWorktreeMs = 0;
      } else {
        await this.drainChildren(tab);
        await this.shutdownTabHost(tab);
        if (tab.childWorktree) await this.settleManagedWorktree(tab.childWorktree, tab);
      }
      this.tabs.delete(tabId);
      this.deferredRegistrationRollbacks.delete(tabId);
      this.closingTabs.delete(tabId);
      this.bindings.delete(tab.sessionId);
      this.managedSessions.delete(tab.sessionId);
      // Preview windows belong to the TAB, not the host proc — a respawn must
      // never close them, but a real close (here) must always destroy them.
      this.cleanupUserTitle(tab.sessionId);
      if (this.deps.perfRecord) {
        const start = performance.now();
        try { runWithPerfLabel("closeTab.onTabClosed", () => this.deps.onTabClosed?.(tabId)); }
        finally { stages.onTabClosedMs = Math.round(performance.now() - start); }
      } else this.deps.onTabClosed?.(tabId);
      outcome = "ok";
      return { ok: true };
    } finally {
      this.deps.perfRecord?.({ t: "closeTab", outcome, ...stages, totalMs: Math.round(performance.now() - perfStart) });
    }
  }

  /**
   * Shuts every host down in PARALLEL (design §2.2): quit with 8 tabs costs the
   * same ~2s wall-clock as one, because each host aborts its own turn and runs
   * its own SIGTERM->SIGKILL child chain from t=0. Called by before-quit.
   *
   * slice 1: also purges EVERY queued spawn request application-wide
   * (no `parentTabId` filter — the whole app is going down), synchronously,
   * before any of the `shutdownTabHost` calls below even start their async
   * work — unlike a single tab's `drainChildren`, this function never visits
   * `drainChildren` per tab (it shuts every host down directly), so nothing
   * else would ever purge a waiter here.
   */
  async shutdownAllTabHosts(): Promise<void> {
    this.quitting = true;
    for (const tab of this.tabs.values()) this.pendingCoreRebinds.get(tab)?.finish(false);
    this.purgeChildSpawnWaiters();
    await Promise.allSettled([...this.tabs.values()].map(async tab => {
      const run = tab.childOf && this.childRuns.get(tab.childOf.requestId);
      if (tab.childWorktree && run) run.state = "cancelling";
      await this.shutdownTabHost(tab);
      if (tab.childWorktree) await this.settleManagedWorktree(tab.childWorktree, tab);
      if (!tab.childOf && !this.unpublishedTabs.has(tab.tabId)) this.cleanupUserTitle(tab.sessionId);
      const id = tab.childOf?.requestId;
      if (id) this.finalizeChildRun(id, { status: "cancelled", finalText: CHILD_CANCELLED_MESSAGE,
        truncated: false, turns: 0, toolCalls: 0, durationMs: 0 });
    }));
    await Promise.allSettled([...this.settlingChildRuns.values()]);
  }

  /**
   * FIX-A dev-only smoke lever: force-kills the tab's current host
   * child WITHOUT marking it "closing" first, so `handleExit`'s normal
   * unexpected-exit path runs unmodified — the exact respawn (breaker
   * accounting, fresh port pair, `--resume`) a real crash triggers. Deliberately
   * distinct from `shutdownTabHost` (which sets `state = "closing"` precisely
   * to SUPPRESS that respawn); this route exists to force the respawn, not
   * avoid it. `tab.proc` can already be null between an exit and its respawn
   * landing — a no-op kill in that narrow window is fine, the respawn is
   * already in flight.
   */
  /**
   * deliberately restarts a root tab's host so the boot re-decides
   * the workspace trust gate after the user answered. Not a crash: the exit is
   * re-forked with the resume path and no rapid-respawn or storm accounting.
   *
   * xfix D3: the stop is the SAME graceful shutdown handshake
   * `shutdownTabHost` uses — post HOST_SHUTDOWN (the host aborts its turn and
   * starts core's SIGTERM->SIGKILL child kill-chain at t=0), await exit within
   * `exitDeadlineMs`, force-kill on timeout — instead of a bare `child.kill()`
   * that could orphan the host's own Bash/engine children mid-turn. The tab
   * stays `running` (NOT `closing`) and rides `deliberateRestarts`, so
   * `handleChildExit` re-forks with `--resume` and no breaker accounting.
   */
  async restartTabHost(tabId: string): Promise<{ ok: true } | { ok: false; reason: "unknown_tab" | "not_running" }> {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) {
      return { ok: false, reason: "unknown_tab" };
    }
    const child = tab.proc;
    if (child === null || tab.childOf !== undefined || tab.state !== "running" || this.quitting) {
      return { ok: false, reason: "not_running" };
    }
    this.finishStartup(tab, "replaced", child);
    this.deliberateRestarts.add(child);
    // Graceful stop, `shutdownTabHost`'s exact sequence but WITHOUT marking
    // the tab `closing` (that would suppress the deliberate respawn):
    // signal, await exit up to exitDeadlineMs, force-kill on timeout. The
    // exit itself is handled by handleChildExit under the deliberate exemption.
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    try {
      child.postMessage({ type: HOST_SHUTDOWN_MESSAGE_TYPE });
    } catch (error) {
      this.logger.error(`[main] tab ${tab.tabId} restart: failed to signal host`, error);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.limits.exitDeadlineMs);
    });
    const result = await Promise.race([exited.then(() => "exited" as const), deadline]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (result === "timeout") {
      this.logger.error(
        `[main] tab ${tab.tabId} restart: host did not exit within ${this.limits.exitDeadlineMs}ms; force killing`,
      );
      child.kill();
    } else {
      this.logger.log(`[main] tab ${tab.tabId} restart: host exited gracefully within deadline`);
    }
    return { ok: true };
  }

  /** the trust question the tab's current host reported, or why there is none. */
  workspaceTrustPendingFor(
    tabId: string,
  ): { workspace: string; hash: string } | "unknown_tab" | "no_pending" {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) return "unknown_tab";
    if (tab.workspaceTrustPending === undefined || tab.childOf !== undefined) return "no_pending";
    return { workspace: tab.workspace, hash: tab.workspaceTrustPending.hash };
  }

  /** forgets the reported question once the user answered it. */
  clearWorkspaceTrustPending(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (tab !== undefined) delete tab.workspaceTrustPending;
  }

  private recordWorkspaceTrustPending(tab: TabHost, child: UtilityProcess, message: unknown): void {
    const hash = (message as { hash?: unknown }).hash;
    if (tab.proc !== child || tab.childOf !== undefined) return;
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return;
    tab.workspaceTrustPending = { hash };
    this.deps.onWorkspaceTrustPending?.(tab.tabId);
  }

  /** stamps the flag only when the tab's effective switch is on. */
  private browserFullAccessEnv(tabId: string): NodeJS.ProcessEnv {
    return this.deps.browserFullAccess?.(tabId) === true ? { [BROWSER_FULL_ACCESS_ENV]: "1" } : {};
  }

  private workspaceTrustOnceEnv(workspace: string): NodeJS.ProcessEnv {
    const hash = this.deps.workspaceTrustOnce?.(workspace);
    return hash !== undefined && hash !== "" ? { [WORKSPACE_TRUST_ONCE_ENV]: hash } : {};
  }

  killHost(tabId: string): { ok: true } | { ok: false; reason: "unknown_tab" } {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) {
      return { ok: false, reason: "unknown_tab" };
    }
    tab.proc?.kill();
    return { ok: true };
  }
}
