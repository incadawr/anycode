/**
 * Interactive permission broker (design §4, §2.12). Replaces the core's
 * DenyPermissionBroker with a round-trip over the UI wire: an "ask" ruling from
 * ModePermissionEngine escalates here, which posts a `permission_request` to the
 * renderer and parks a Promise until the UI answers, a timeout fires, or the
 * session force-denies (turn cancel / disconnect / shutdown).
 *
 * Fail-closed invariant (same as DenyPermissionBroker, made dynamic): whenever
 * there is no live interactive client to answer, every ask resolves to DENY.
 *
 *   | Event                         | Result                                    |
 *   |-------------------------------|-------------------------------------------|
 *   | always-allow rule matches     | allow, never parked, no UI event          |
 *   | UI allow/deny                 | that decision, origin "ui"                |
 *   | timeout PERMISSION_ASK_TIMEOUT| deny, origin "timeout"                    |
 *   | turn cancel (session.denyAll) | deny, origin "turn_cancelled"             |
 *   | port closed (session.denyAll) | deny, origin "disconnect"                 |
 *   | shutdown (session.denyAll)    | deny, origin "shutdown"                   |
 *   | unknown / repeated requestId  | ignored (first response wins)             |
 *   | garbage response              | ignored -> eventually times out -> deny   |
 *

 * so the session owns the turn AbortController and calls denyAll() on abort to
 * release any parked asks; the dispatcher then observes the denied outcome and
 * the loop finishes the turn as cancelled.
 *
 * FIFO presentation queue (design §2.12, R7): the core contract tolerates
 * concurrent `requestPermission` calls (parallel read-only tool batches can
 * escalate several asks at once, design §2.7) but the MVP renderer only has a
 * one-slot modal (`store.permission`, a single object, not a list) — sending a
 * second `permission_request` before the first settles would clobber that
 * slot and strand the first ask's resolve until it times out. So at most one
 * `permission_request` is ever in flight to the UI: every ask is parked in
 * `pending` immediately (so denyAll/handleResponse can always address it by
 * id), but only the head of a FIFO `queue` is actually presented — the rest
 * wait, un-timed, until `presentNext()` pops them in arrival order after the
 * shown request settles. The 120s deadline is therefore armed in `present()`,
 * i.e. at the moment the request is actually sent to the UI, not when
 * `requestPermission` is called — a request stuck behind others in the queue
 * cannot time out before a human ever sees it. `denyAll` drains both: queued
 * asks are settled directly (never presented, since they'd just be denied
 * immediately after), then the shown request (if any) is settled without
 * triggering `presentNext()` (there is nothing left worth showing).
 */

import { randomUUID } from "node:crypto";
import {
  WORKSPACE_CONFINED_WRITE_TOOLS,
  isPlaqueCommandLineTool,
  isProvablyInsideWorkspace,
  isWithinWorkspace,
  NodeFileSystemAdapter,
} from "@anycode/core";
import type {
  PermissionBroker,
  PermissionDecision,
  PermissionRequest,
  ToolMetadata,
} from "@anycode/core";
import type { HostToUiMessage, WireExpiredApproval, WireToolMeta } from "../shared/protocol.js";

export function workspaceWriteInside(request: PermissionRequest): boolean | undefined {
  const facts = request.workspace;
  return facts ? isWithinWorkspace(facts.resolvedPath, facts.root) : undefined;
}

/** Ask deadline; a request with no answer by then is denied (fail-closed). */
export const PERMISSION_ASK_TIMEOUT_MS = 120_000;

/**
 * (cross-review F1): tools whose always-allow rules the BROKER's
 * rule seam confines to the session workspace. Core's
 * WORKSPACE_CONFINED_WRITE_TOOLS (Write/Edit/MultiEdit) plus the codex bridge's
 * CodexApplyPatch — a file write whose input carries a `paths[]` array and no
 * single subject, so the only rule a user can create for it is the bare
 * tool-level `{toolName}` (permission-pattern.ts), i.e. exactly the blanket
 * shape the confinement exists for. It is not added to core's set: the core
 * dispatcher never dispatches CodexApplyPatch (no subject field to mint facts
 * from), and core's engine-side set is load-bearing for other consumers.
 */
export function brokerConfinedWriteTool(toolName: string): boolean {
  // review: Claude's NotebookEdit is a file write too (target in
  // `notebook_path`, no rule subject => only the blanket `{toolName}` rule shape
  // exists for it); the claude approval bridge mints facts for it.
  return toolName === "CodexApplyPatch" || toolName === "NotebookEdit" || WORKSPACE_CONFINED_WRITE_TOOLS.has(toolName);
}

/**
 * Deny reasons for the two "nobody answered" paths. These strings are
 * read by a MODEL, not by a human: the dispatcher hands the deny reason back as
 * the tool result. The previous wording ("permission request timed out after
 * 120000ms") read like an infrastructure hiccup, and a live run showed what that
 * costs — the model retried four spellings of the same command and then started
 * debugging its PATH, burning 120 s per attempt. So both texts state three things
 * explicitly: the refusal is not on the merits, the command itself did not fail,
 * and rephrasing it will not help.
 */
/**
 * a live run showed a child whose Write approval expired redoing
 * the same write through a Bash `cat >` redirect. Both "nobody answered" texts
 * forbid that explicitly: the approval gate guards the EFFECT, not the tool.
 */
const NO_BYPASS_CLAUSE =
  `Do NOT achieve the same effect through another tool (a Bash/shell redirect, tee, cp, mv, sed -i, ` +
  `a script that writes the file, etc.) — that circumvents the approval policy. `;

function unansweredDenyReason(toolName: string, timeoutMs: number): string {
  const seconds = Math.ceil(timeoutMs / 1000);
  const duration = seconds % 60 === 0 ? `${seconds / 60} ${seconds === 60 ? "minute" : "minutes"}` : `${seconds} seconds`;
  return (
    `${toolName}: the approval request expired unanswered after ${duration}. ` +
    `This is NOT a refusal on the merits and NOT a failure of the command. ` +
    `Retrying this command, or a rephrased equivalent, will be denied the same way. ` +
    NO_BYPASS_CLAUSE +
    `Continue with work that needs no approval, or stop and report exactly what is blocked.`
  );
}

function unattendedDenyReason(toolName: string): string {
  return (
    `${toolName}: denied without asking — an earlier approval request in this session expired unanswered, ` +
    `so the session is treated as unattended. This is NOT a refusal on the merits and NOT a failure of the command. ` +
    `Asking resumes as soon as a human interacts with the session. ` +
    NO_BYPASS_CLAUSE +
    `Continue with work that needs no approval, or stop and report exactly what is blocked.`
  );
}

/**
 * Deadline for an ExitPlanMode ask. The generic 120 s suits a
 * one-glance "allow this command?"; an ExitPlanMode ask is a human READING a
 * complete implementation plan, and a fail-closed deny mid-read would be
 * reported to the model as a rejected plan. Still fail-closed, just on a human
 * reading timescale.
 */
export const PLAN_APPROVAL_ASK_TIMEOUT_MS = 900_000;

/**
 * Per-tool ask deadline. Only ExitPlanMode differs, and only ever upward —
 * `Math.max` makes the plan deadline a FLOOR, so a host (or test) configured
 * with a longer generic deadline keeps it and no configuration can shorten a
 * plan review below the reading budget.
 */
export function resolveAskTimeoutMs(toolName: string, defaultTimeoutMs: number): number {
  return toolName === "ExitPlanMode"
    ? Math.max(defaultTimeoutMs, PLAN_APPROVAL_ASK_TIMEOUT_MS)
    : defaultTimeoutMs;
}

/** Reason a parked ask was settled, surfaced to the UI in permission_settled. */
export type SettleOrigin = "ui" | "external" | "timeout" | "turn_cancelled" | "disconnect" | "shutdown";

/** how many recently settled asks remain addressable for `respondExternal`. */
const SETTLED_RECORD_CAP = 64;

/** one parked ask as the Sessions API sees it (copies only, no settle handle). */
export interface PendingAskSnapshot {
  requestId: string;
  toolName: string;
  input: unknown;
  /** True for the ask currently in front of the UI; false while it waits in the queue. */
  presented: boolean;
  /** Remaining ask deadline when presented; null while queued (the clock starts at presentation). */
  expiresInMs: number | null;
}

/** outcome of an answer that arrives from outside the UI. */
export type ExternalAnswer =
  | { result: "answered" }
  | { result: "already_answered"; settledBy: SettleOrigin }
  | { result: "not_found" };

/** Projects the core ToolMetadata down to the UI-safe flat subset (no schemas/handlers). */
export function toWireToolMeta(metadata: ToolMetadata): WireToolMeta {
  return {
    name: metadata.name,
    description: metadata.description,
    readOnly: metadata.readOnly,
    destructive: metadata.destructive,
    riskLevel: metadata.riskLevel,
    sideEffectScope: metadata.sideEffectScope,
    ...(metadata.mandatoryApproval ? { mandatoryApproval: true } : {}),
  };
}

/**
 * The always-allow store, as the one method this broker needs.
 * Structurally satisfied by core's `SessionPermissionRules`; kept as a narrow
 * interface so the broker never imports the class, mirroring the
 * `SessionPersistence`/`GitUiBridge` narrow-seam posture elsewhere in the host.
 *
 * WHO PASSES ONE, AND WHO MUST NOT:
 *
 *  - **Engine boots (codex, claude) DO.** `supportsCorePermissions` is false
 *    for both (claude-engine.ts / codex-engine.ts), so their approval bridges
 *    call `requestPermission` DIRECTLY — core's permission engine, and with it
 *    `RuleAwarePermissionEngine`, is not in the path at all. Without this seam
 *    a persisted `alwaysAllow` rule cannot reach an engine session by
 *    construction, which is the whole defect names.
 *  - **The core boot does NOT**, and this is load-bearing rather than an
 *    omission. On the core path a rule has already been applied upstream
 *    (`RuleAware(SafeCommand(Mode))`, host/index.ts), so re-checking here would
 *    be redundant for every ordinary call — but NOT inert: the dispatcher
 *    merges the engine ruling with a PreToolUse hook's by DECISION_RANK
 *    (dispatch/dispatcher.ts), so a hook may raise an already-rule-allowed call
 *    back up to `ask`. That upgrade is exactly the documented invariant "a
 *    PreToolUse hook can still ask/deny regardless of a session rule"
 *    (permissions/rules.ts header). A broker-side check would silently undo it.
 */
export interface PermissionRuleMatcher {
  matches(toolName: string, input: unknown): boolean;
  matchesRequest?(request: PermissionRequest): boolean;
}

/** A one-time approval of an identical call; see `approveExpiredOnce`. */
interface OnceGrant {
  toolName: string;
  inputKey: string;
  /** The user message whose turn arms it. */
  prompt: string;
  /** The latest time the retry turn can start. */
  deadline: number;
  mode: PermissionRequest["mode"];
  orchestrate: PermissionRequest["orchestrate"];
  cwd: string | undefined;
  resolvedPath: string | undefined;
  inside: boolean | undefined;
  armed: boolean;
}

/**
 * The ask that armed the latch, kept so the UI can name it and offer its retry. What "the identical call" means for the retry is
 * fixed here, when the ask expires, from what the user was shown: not from a live object that may change before they decide.
 */
interface ExpiredAsk {
  requestId: string;
  request: PermissionRequest;
  expiredAt: number;
  inputKey: string | null;
  mode: PermissionRequest["mode"];
  orchestrate: PermissionRequest["orchestrate"];
  cwd: string | undefined;
  resolvedPath: string | undefined;
  inside: boolean | undefined;
  /** Whether the user can approve its retry once from the banner. */
  canApproveOnce: boolean;
}

/**
 * Top-level input fields that are only a human label for the tool that has them: a retry may word them differently without
 * changing what runs. Every other field, and every other tool's `description`, is content and stays in the key.
 */
const LABEL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["description"],
  Agent: ["description"],
  Task: ["description"],
  CodexExec: ["description"],
};

/**
 * The same value for the same content whatever the key order: what "the identical call" means for a retry approval. Null for an
 * input that cannot be keyed (circular, BigInt): such a call gets no one-time approval.
 */
function stableInputKey(toolName: string, value: unknown): string | null {
  try {
    const sortKeys = (inner: unknown): unknown =>
      inner !== null && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
        : inner;
    const labels = LABEL_FIELDS[toolName] ?? [];
    const top = value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !labels.includes(key)))
      : value;
    return JSON.stringify(top, (_key, inner: unknown) => sortKeys(inner)) ?? "undefined";
  } catch {
    return null;
  }
}

/** A top-level string field above this is cut for the wire (a nested one is not): the window shows the start, and the host keeps the real call. */
const WIRE_STRING_MAX = 20_000;

/** The input as the window can show it, and whether it had to be cut. A cut input cannot be approved from the window: the user would approve what they did not see. */
function clipForWire(input: unknown): { input: unknown; clipped: boolean } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { input, clipped: false };
  let clipped = false;
  const shown = Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, value]) => {
    if (typeof value !== "string" || value.length <= WIRE_STRING_MAX) return [key, value];
    clipped = true;
    return [key, `${value.slice(0, WIRE_STRING_MAX)}\n… (${value.length - WIRE_STRING_MAX} more characters)`];
  }));
  return { input: shown, clipped };
}

function toWireExpired(expired: ExpiredAsk): WireExpiredApproval {
  const { request, mode, orchestrate } = expired;
  return {
    requestId: expired.requestId,
    ...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
    toolName: request.toolName,
    input: clipForWire(request.input).input,
    mode,
    metadata: toWireToolMeta(request.metadata),
    ...(orchestrate !== undefined ? { orchestrate } : {}),
    workspaceWriteInside: workspaceWriteInside(request),
    expiredAt: expired.expiredAt,
    canApproveOnce: expired.canApproveOnce,
  };
}

interface PendingAsk {
  resolve: (decision: PermissionDecision) => void;
  resolveOnce?: (decision: PermissionDecision, origin: SettleOrigin) => void;
  request: PermissionRequest;
  /** Armed only once `present()` sends the request to the UI; null while queued. */
  timer: ReturnType<typeof setTimeout> | null;
  /** when the ask was parked. */
  createdAt: number;
  /** when `present()` showed it to the UI; null while queued. */
  presentedAt: number | null;
  /** the deadline armed at presentation (per-tool), used for `expiresInMs`. */
  presentedTimeoutMs: number | null;
  remainingTimeoutMs: number | null;
}

/**
 * the structural subset of the broker the ENGINE approval
 * bridges consume (denyAll + requestPermission + the two latches). Named so
 * the engine option types can accept the classifying DECORATOR
 * (classifying-broker.ts) next to the real IpcPermissionBroker without a
 * cast — the decorator forwards everything to the wrapped broker.
 */
export type EngineBridgeBroker = Pick<
  IpcPermissionBroker,
  "requestPermission" | "denyAll" | "isUnattended" | "isAwaitingApproval"
>;

export class IpcPermissionBroker implements PermissionBroker {
  /** Every parked ask, queued or shown — the single source of truth for denyAll/handleResponse addressing. */
  private readonly pending = new Map<string, PendingAsk>();
  private readonly activityListeners = new Set<() => void>();

  observeActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  private activityChanged(): void {
    for (const listener of this.activityListeners) listener();
  }
  /** requestIds waiting their turn, in arrival order; the head is presented once the shown request settles. */
  private readonly queue: string[] = [];
  /** requestId of the single `permission_request` currently in front of the UI, or null when the slot is free. */
  private current: string | null = null;

  /**
   * "Nobody is at the screen" latch. Armed by the first ask that
   * expires unanswered, disarmed by a deliberate human act — answering a
   * permission prompt or typing a message. A UI merely attaching is NOT such a
   * proof: a renderer re-attaching on its own would disarm the latch on a run
   * nobody is actually watching. While armed, an ask is denied
   * immediately instead of being presented: waiting a second full deadline for
   * an answer that already failed to arrive buys nothing and costs the run its
   * wall clock — the observed failure mode was four serial asks burning 120 s
   * each, and a subagent losing its whole 600 s budget to unanswered asks.
   *
   * Fail-closed either way: the latch only ever turns a slow deny into a fast
   * one, never an ask into an allow.
   */
  private unattended = false;
  /** The ask that expired unanswered and armed the latch (later ones count as denied); the UI names it and offers its retry. */
  private expired: ExpiredAsk | null = null;
  /** Asks denied without asking since the latch armed. */
  private deniedWhileUnattended = 0;
  private deniedCountTimer: ReturnType<typeof setTimeout> | undefined;
  /** One-time approvals of an identical call. Each is armed by the turn that starts with the prompt it was given for, and ends with that turn. */
  private readonly onceGrants: OnceGrant[] = [];

  /**
   * bounded record of recently settled asks, so an answer that
   * arrives after the fact can say WHO settled it (`already_answered`) instead
   * of the ask looking like it never existed. Oldest evicted past the cap.
   */
  private readonly settled = new Map<string, SettleOrigin>();
  private readonly settledOneShots = new Set<string>();

  constructor(
    private readonly emit: (message: HostToUiMessage) => void,
    private readonly timeoutMs: number = PERMISSION_ASK_TIMEOUT_MS,
    private readonly rules: PermissionRuleMatcher | null = null,
    private readonly deferPresentation = false,
  ) {}

  requestPermission(request: PermissionRequest): Promise<PermissionDecision> {
    // Always-allow, engine edition. Answered here rather than parked,
    // and silently — a rule-allowed call produces no `permission_request`, so
    // the UI never sees a modal it would have to auto-dismiss. Mirrors
    // RuleAwarePermissionEngine's own posture exactly: `ask` -> `allow`, never
    // `deny` -> anything (a bridge that has already refused a call — Claude's
    // read-only ExitPlanMode / AskUserQuestion denials — answers without ever
    // reaching this method).
    //
    // Ordered BEFORE the unattended latch on purpose. The latch
    // answers "nobody is at the screen to resolve an ask"; a rule-matched call
    // is not an ask — the human resolved it in advance, once, durably. Checking
    // the latch first would switch every always-allow rule off the moment the
    // latch arms, which is precisely the unattended run the rules exist to
    // serve. This mirrors the core path, where RuleAware sits upstream of
    // everything the broker does.
    if (this.ruleAllows(request)) {
      return Promise.resolve({ behavior: "allow" });
    }
    if (this.consumeOnceGrant(request)) {
      return Promise.resolve({ behavior: "allow" });
    }
    if (this.unattended) {
      this.deniedWhileUnattended += 1;
      this.scheduleDeniedCount();
      return Promise.resolve({
        behavior: "deny",
        reason: unattendedDenyReason(request.toolName),
      });
    }
    const requestId = randomUUID();
    return new Promise<PermissionDecision>((resolve) => {
      const entry: PendingAsk = { resolve, request, timer: null, createdAt: Date.now(), presentedAt: null, presentedTimeoutMs: null, remainingTimeoutMs: null };
      this.pending.set(requestId, entry);
      this.activityChanged();
      if (this.current === null) {
        this.present(requestId, entry);
      } else {
        this.queue.push(requestId);
      }
    });
  }

  /** External protocol asks never consult or create reusable grants. */
  requestPermissionOnce(request: PermissionRequest): Promise<{ decision: PermissionDecision; origin: SettleOrigin }> {
    if (this.unattended) return Promise.resolve({ decision: { behavior: "deny", reason: "unattended" }, origin: "timeout" });
    const requestId = randomUUID();
    return new Promise(resolve => {
      const entry: PendingAsk = {
        resolve: () => {}, resolveOnce: (decision, origin) => resolve({ decision, origin }), request,
        timer: null, createdAt: Date.now(), presentedAt: null, presentedTimeoutMs: null, remainingTimeoutMs: null,
      };
      this.pending.set(requestId, entry);
      this.activityChanged();
      if (this.current === null) this.present(requestId, entry);
      else this.queue.push(requestId);
    });
  }

  isOneShot(requestId: string): boolean { return this.pending.get(requestId)?.resolveOnce !== undefined; }

  /**
   * rule matching with a scoped CodexExec compatibility retry. The
   * original toolName/raw input is tried FIRST so a CodexExec-specific rule
   * keeps working; only when that misses, and only for a CodexExec request
   * that carries a string `command` and is NOT a stdin write, is the matcher
   * retried as ("Bash", {command}) — so a persisted `Bash: git *` rule can
   * vouch for a codex `git status` approval. This is broker-side ONLY (engine
   * boots): core matching semantics, upstream hooks, and the core path's
   * rule-before-hook ordering are untouched. Pattern semantics stay the
   * existing per-segment fail-closed matcher, so `git status && npm install`
   * does not slip through a `git *` rule; a deliberate patternless owner rule
   * retains its existing broad scope.
   */
  private ruleAllows(request: PermissionRequest): boolean {
    // A mandatory-approval tool has no always-allow shortcut at all — the ask
    // reaches the UI even with a bare, already-persisted matching rule.
    if (request.metadata.mandatoryApproval) return false;
    if (this.rules === null) return false;
    // Use the core request matcher for write rules, including resolved path masks.
    if (WORKSPACE_CONFINED_WRITE_TOOLS.has(request.toolName) && this.rules.matchesRequest) {
      return this.rules.matchesRequest(request);
    }
    if (brokerConfinedWriteTool(request.toolName) && !isProvablyInsideWorkspace(request.workspace)) {
      return false;
    }
    if (this.rules.matches(request.toolName, request.input)) return true;
    if (request.toolName !== "CodexExec") return false;
    const input = request.input;
    if (input === null || typeof input !== "object") return false;
    const command = (input as Record<string, unknown>).command;
    if (typeof command !== "string") return false;
    if ((input as Record<string, unknown>).kind === "writeStdin") return false;
    return this.rules.matches("Bash", { command });
  }

  /**
   * Applies a UI response. An unknown or already-settled requestId is ignored
   * (first response wins). `updatedInput` rides along on allow; the core
   * dispatcher re-validates it against the tool schema.
   */
  handleResponse(requestId: string, behavior: "allow" | "deny", updatedInput?: unknown): void {
    if (this.settledOneShots.has(requestId)) return;
    // A click is proof of a human — disarm before settling, and do it even for an
    // unknown/already-settled requestId, since the click happened either way.
    this.noteHumanPresent();
    const decision: PermissionDecision =
      behavior === "allow"
        ? updatedInput !== undefined
          ? { behavior: "allow", updatedInput }
          : { behavior: "allow" }
        : { behavior: "deny", reason: "denied by user" };
    this.settle(requestId, decision, "ui");
  }

  /**
   * the answer from outside the UI (Sessions API `answer_approval`).
   * Settles through the same `settle` path as a UI click, so exactly one of the
   * two wins: the loser sees `already_answered` with the winner's origin. Never
   * carries `updatedInput` and never touches the always-allow rules.
   */
  respondExternal(requestId: string, behavior: "allow" | "deny"): ExternalAnswer {
    if (this.pending.has(requestId)) {
      this.noteHumanPresent();
      const decision: PermissionDecision = behavior === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", reason: "denied from the Sessions API" };
      this.settle(requestId, decision, "external");
      return { result: "answered" };
    }
    const settledBy = this.settled.get(requestId);
    if (settledBy !== undefined) return { result: "already_answered", settledBy };
    return { result: "not_found" };
  }

  /**
   * copies of every parked ask, the shown one first, then the
   * queue in arrival order. Mutating a returned object never reaches the broker.
   */
  pendingSnapshot(): PendingAskSnapshot[] {
    const now = Date.now();
    const toSnapshot = (requestId: string, entry: PendingAsk, presented: boolean): PendingAskSnapshot => {
      let input: unknown;
      try { input = structuredClone(entry.request.input); } catch { input = undefined; }
      const expiresInMs = presented && entry.presentedAt !== null && entry.presentedTimeoutMs !== null
        ? Math.max(0, entry.presentedAt + entry.presentedTimeoutMs - now)
        : null;
      return { requestId, toolName: entry.request.toolName, input, presented, expiresInMs };
    };
    const out: PendingAskSnapshot[] = [];
    if (this.current !== null) {
      const shown = this.pending.get(this.current);
      if (shown) out.push(toSnapshot(this.current, shown, true));
    }
    for (const requestId of this.queue) {
      const entry = this.pending.get(requestId);
      if (entry) out.push(toSnapshot(requestId, entry, false));
    }
    return out;
  }

  /**
   * Force-denies every parked ask (turn cancel / disconnect / shutdown):
   * drains the queue directly (those were never shown, so there is nothing to
   * settle "in front of" the UI — presenting them now just to immediately
   * deny them would be pure churn), then denies whatever is currently shown,
   * if any, without presenting a replacement.
   */
  denyAll(reason: string, origin: SettleOrigin): void {
    // A turn cancel, a closed port or a shutdown ends the retry approvals too: nothing is left to retry.
    this.onceGrants.length = 0;
    const queued = this.queue.splice(0, this.queue.length);
    for (const requestId of queued) {
      const entry = this.pending.get(requestId);
      if (entry) {
        this.settleEntry(requestId, entry, { behavior: "deny", reason }, origin);
      }
    }
    if (this.current !== null) {
      const requestId = this.current;
      const entry = this.pending.get(requestId);
      this.current = null;
      if (entry) {
        this.settleEntry(requestId, entry, { behavior: "deny", reason }, origin);
      }
    }
  }

  /**
   * Disarms the unattended latch. Called on a deliberate human act —
   * answering a permission prompt (below) or typing a message (session.ts).
   * Idempotent and safe to call when the latch was never armed.
   */
  noteHumanPresent(): void {
    if (this.unattended) {
      this.unattended = false;
      this.expired = null;
      this.deniedWhileUnattended = 0;
      this.emitApprovalState();
    }
  }

  /**
   * The user approved the expired ask `requestId` again: the identical call is allowed once in the same permission context
   * during the turn started by `prompt`. The approval must be armed before its deadline. Ends the unattended latch.
   * Returns false for a stale or ineligible request or an empty prompt.
   */
  approveExpiredOnce(requestId: string, prompt: string): boolean {
    const expired = this.expired;
    if (expired === null || expired.requestId !== requestId || !expired.canApproveOnce || expired.inputKey === null || prompt === "") return false;
    this.onceGrants.push({
      toolName: expired.request.toolName, inputKey: expired.inputKey, prompt, deadline: Date.now() + PERMISSION_ASK_TIMEOUT_MS,
      mode: expired.mode, orchestrate: expired.orchestrate,
      cwd: expired.cwd, resolvedPath: expired.resolvedPath, inside: expired.inside, armed: false,
    });
    this.noteHumanPresent();
    return true;
  }

  /**
   * The count of asks denied while unattended reaches the UI at most once a second, without the expired ask: a model that keeps
   * retrying would otherwise put one `approval_state` (which carries that ask's input) per denied ask into the replay buffer.
   */
  private scheduleDeniedCount(): void {
    if (this.deniedCountTimer !== undefined) return;
    this.deniedCountTimer = setTimeout(() => {
      this.deniedCountTimer = undefined;
      if (this.unattended) this.emit(this.approvalState({ countOnly: true }));
    }, 1000);
    this.deniedCountTimer.unref?.();
  }

  /**
   * A user turn arms unexpired approvals for exactly its prompt and drops other unarmed approvals.
   * Turns without a user prompt (a native Claude turn, a continuation) arm nothing.
   */
  beginTurn(userText?: string): void {
    if (userText === undefined) return;
    const now = Date.now();
    for (let i = this.onceGrants.length - 1; i >= 0; i -= 1) {
      const grant = this.onceGrants[i]!;
      if (grant.armed) continue;
      if (grant.deadline <= now || grant.prompt !== userText) this.onceGrants.splice(i, 1);
      else grant.armed = true;
    }
  }

  /** A turn ended: the one-time approvals it had armed end with it, used or not. */
  endTurn(): void {
    for (let i = this.onceGrants.length - 1; i >= 0; i -= 1) {
      if (this.onceGrants[i]!.armed) this.onceGrants.splice(i, 1);
    }
  }

  /**
   * The first ask of the retry turn decides: the identical call uses the armed approval up; any other ask means the agent did
   * something else first, so the armed approvals end and the ask is put to the user as usual. The turn is the model's, and what
   * the call does can change under it.
   */
  private consumeOnceGrant(request: PermissionRequest): boolean {
    if (!this.onceGrants.some((grant) => grant.armed)) return false;
    const key = request.metadata.mandatoryApproval ? null : stableInputKey(request.toolName, request.input);
    // A write that was inside the workspace when approved must still be, and the directory and the resolved path must be
    // the ones the user was shown: the same text can name another place after a worktree change or a retargeted symlink.
    const inside = workspaceWriteInside(request);
    const resolvedPath = request.workspace?.resolvedPath;
    const index = key === null ? -1 : this.onceGrants.findIndex((grant) =>
      grant.armed && grant.toolName === request.toolName && grant.inputKey === key
      && grant.mode === request.mode && grant.orchestrate === request.orchestrate
      && (grant.inside !== true || inside === true)
      && grant.cwd === request.cwd && grant.resolvedPath === resolvedPath);
    if (index >= 0) {
      this.onceGrants.splice(index, 1);
      return true;
    }
    this.endTurn();
    return false;
  }

  approvalState(options: { countOnly?: boolean } = {}): Extract<HostToUiMessage, { type: "approval_state" }> {
    const shown = this.pendingShownRequest();
    const entry = this.current === null ? undefined : this.pending.get(this.current);
    const pending = shown && entry
      ? {
          requestId: shown.requestId,
          ...(shown.request.toolCallId !== undefined ? { toolCallId: shown.request.toolCallId } : {}),
          toolName: shown.request.toolName,
          input: shown.request.input,
          mode: shown.request.mode,
          orchestrate: shown.request.orchestrate,
          metadata: toWireToolMeta(shown.request.metadata),
          workspaceWriteInside: workspaceWriteInside(shown.request),
          ...(entry.presentedAt !== null && entry.presentedTimeoutMs !== null
            ? { deadline: entry.presentedAt + entry.presentedTimeoutMs } : {}),
        }
      : null;
    const expired = this.unattended ? this.expired : null;
    return {
      type: "approval_state",
      unattended: this.unattended,
      pending,
      ...(expired === null || options.countOnly === true ? {} : { expired: toWireExpired(expired) }),
      ...(this.unattended && this.deniedWhileUnattended > 0 ? { deniedWhileUnattended: this.deniedWhileUnattended } : {}),
    };
  }

  private emitApprovalState(): void {
    this.emit(this.approvalState());
  }

  /** Whether asks are currently short-circuited because nobody answered (diagnostics / tests). */
  get isUnattended(): boolean {
    return this.unattended;
  }

  /** Number of asks currently awaiting a decision — shown + queued (diagnostics / tests). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Core PermissionBroker.isAwaitingApproval (slice 1): true while at
   * least one ask is parked, shown or queued. The INLINE subagent stall clock
   * (subagents/runner.ts) polls this to know whether a child sharing THIS
   * broker instance is currently blocked on a human — there is no push event
   * for that on the inline tier (a session-tier child has its own broker and
   * gets a pushed `attention` event instead; this getter exists for the
   * inline case, which has no such event to hook a pause on).
   */
  get isAwaitingApproval(): boolean {
    return this.pending.size > 0;
  }

  /**
   * Read-only accessor for the `toolName` of a still-pending ask (slice 2.2.3,
   * design §5): Session reads this to resolve the toolName for a `remember`
   * rule BEFORE calling `handleResponse` (which settles and removes the entry).
   * Undefined for an unknown/already-settled requestId — same fail-quiet
   * posture as `handleResponse` itself.
   */
  pendingToolName(requestId: string): string | undefined {
    return this.pending.get(requestId)?.request.toolName;
  }

  /**
   * checkpoint: SNAPSHOT of the currently-SHOWN ask (the one a
   * renderer's `permission` slot points at), or null when the slot is free.
   * Copy only — the caller can never settle or mutate the entry through it.
   * Read by Session's ui_ready cascade to re-assert the parked ask onto a
   * reconnected renderer whose replay ring may have evicted the original
   * `permission_request` (REPLAY_BUFFER_CAP overflow). Only the SHOWN ask is
   * checkpointed (the queue holds asks the renderer has never seen — a fresh
   * store re-renders them when the broker presents them after the current
   * one settles, exactly as it would live).
   */
  pendingShownRequest(): { requestId: string; request: PermissionRequest } | null {
    if (this.current === null) {
      return null;
    }
    const entry = this.pending.get(this.current);
    if (!entry) {
      return null;
    }
    return { requestId: this.current, request: { ...entry.request } };
  }

  /** Sends `entry`'s request to the UI and arms its timeout; marks it as the shown request. */
  private present(requestId: string, entry: PendingAsk): void {
    this.current = requestId;
    if (!this.deferPresentation) this.armTimer(requestId, entry);
    this.emit({
      type: "permission_request",
      ...(entry.presentedAt !== null && entry.presentedTimeoutMs !== null
        ? { deadline: entry.presentedAt + entry.presentedTimeoutMs } : {}),
      requestId,
      ...(entry.request.toolCallId !== undefined ? { toolCallId: entry.request.toolCallId } : {}),
      toolName: entry.request.toolName,
      input: entry.request.input,
      mode: entry.request.mode,
      orchestrate: entry.request.orchestrate,
      metadata: toWireToolMeta(entry.request.metadata),
      workspaceWriteInside: workspaceWriteInside(entry.request),
    });
  }

  /** Child requests count down only while the parent presents this request. */
  setApprovalVisibility(requestId: string, visible: boolean): void {
    if (!this.deferPresentation || this.current !== requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    if (visible && entry.timer === null) {
      this.armTimer(requestId, entry);
      this.emitApprovalState();
    } else if (!visible && entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.remainingTimeoutMs = Math.max(0, entry.presentedAt! + entry.presentedTimeoutMs! - Date.now());
      entry.timer = null;
      entry.presentedAt = null;
      entry.presentedTimeoutMs = null;
      this.emitApprovalState();
    }
  }

  private armTimer(requestId: string, entry: PendingAsk): void {
    const timeoutMs = resolveAskTimeoutMs(entry.request.toolName, this.timeoutMs);
    const remainingMs = entry.remainingTimeoutMs ?? timeoutMs;
    entry.presentedAt = Date.now();
    entry.presentedTimeoutMs = remainingMs;
    entry.timer = setTimeout(() => {
      // The ask that armed the latch is the one the banner names; asks that expire after it were denied while unattended.
      // A new expiry ends every one-time approval: nobody was there for this one either.
      this.onceGrants.length = 0;
      if (this.unattended && this.expired !== null) this.deniedWhileUnattended += 1;
      else {
        const { request } = entry;
        const inputKey = stableInputKey(request.toolName, request.input);
        // A shell command can affect a different target after an auto-allowed directory change.
        const unpinnedCommand = request.cwd === undefined && isPlaqueCommandLineTool(request.toolName);
        this.expired = {
          requestId, request, expiredAt: Date.now(), inputKey,
          mode: request.mode, orchestrate: request.orchestrate,
          cwd: request.cwd, resolvedPath: request.workspace?.resolvedPath, inside: workspaceWriteInside(request),
          canApproveOnce: !entry.resolveOnce && !unpinnedCommand && request.metadata.mandatoryApproval !== true && inputKey !== null && !clipForWire(request.input).clipped,
        };
        this.deniedWhileUnattended = 0;
      }
      this.unattended = true;
      this.emitApprovalState();
      this.settle(requestId, { behavior: "deny", reason: unansweredDenyReason(entry.request.toolName, timeoutMs) }, "timeout");
    }, remainingMs);
  }

  /** Pops the next queued ask (if any) and presents it, freeing the shown slot for it. */
  private presentNext(): void {
    const nextId = this.queue.shift();
    if (nextId === undefined) {
      return;
    }
    const entry = this.pending.get(nextId);
    if (!entry) {
      // Defensive: settled-but-still-queued should never happen (settle()
      // always removes from the queue too), but don't stall the slot if it does.
      this.presentNext();
      return;
    }
    this.present(nextId, entry);
  }

  /**
   * Normal settle path (UI response / timeout): removes `requestId` from
   * whichever of {shown, queued} it occupies, resolves it, and — only when it
   * was the shown request — advances the queue to present the next one.
   */
  private settle(requestId: string, decision: PermissionDecision, origin: SettleOrigin): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      // Unknown or already-settled requestId: ignore (first response wins).
      return;
    }
    const wasShown = this.current === requestId;
    if (wasShown) {
      this.current = null;
    } else {
      const idx = this.queue.indexOf(requestId);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
      }
    }
    this.settleEntry(requestId, entry, decision, origin);
    if (wasShown) {
      this.presentNext();
    }
  }

  /** Bare resolution: clears the timer (if armed), removes from `pending`, emits, resolves. No queue bookkeeping. */
  private settleEntry(
    requestId: string,
    entry: PendingAsk,
    decision: PermissionDecision,
    origin: SettleOrigin,
  ): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    this.pending.delete(requestId);
    this.activityChanged();
    this.settled.set(requestId, origin);
    if (entry.resolveOnce) this.settledOneShots.add(requestId);
    if (this.settled.size > SETTLED_RECORD_CAP) {
      const oldest = this.settled.keys().next().value;
      if (oldest !== undefined) { this.settled.delete(oldest); this.settledOneShots.delete(oldest); }
    }
    this.emit({
      type: "permission_settled",
      requestId,
      behavior: decision.behavior,
      origin,
    });
    if (entry.resolveOnce) entry.resolveOnce(decision, origin);
    else entry.resolve(decision);
  }
}
