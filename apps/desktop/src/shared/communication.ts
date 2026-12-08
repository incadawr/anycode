/** No client-supplied role or identity: main stamps the authenticated principal. */
export interface SessionMessagePrincipal { kind: "session"; sessionId: string; tabId: string }
export interface AgentEnvelope {
  principal?: SessionMessagePrincipal;
  messageId: string;
  sender: string;
  recipientSessionId: string;
  correlationId?: string;
  replyTo?: string;
  kind: "agent_message" | "task_result";
  payload: string;
  mode: "next_turn" | "steer";
  createdAt: string;
}
export interface AgentDelivery {
  envelope: AgentEnvelope;
  state: "queued" | "acknowledged" | "rejected" | "unknown";
  detail?: string;
  /**
   * Additive: WHICH seam actually carried the message into the recipient's
   * input. `core_seam` means the message was injected into the model input
   * at a legal tool/model boundary; `next_turn` means it was accepted as the
   * recipient's next turn input; `native_input` means the engine's own input
   * channel took it. Absent on deliveries that predate this field — an
   * absent kind is UNKNOWN, never "native_input" by default.
   *
   * It says WHERE the message went, never WHETHER it was read: an
   * `acknowledged`/`core_seam` delivery means the message was injected into
   * the model input, not that the model read or obeyed it.
   */
  deliveryKind?: "core_seam" | "next_turn" | "native_input";
  /**
   * Additive: a stable machine reason next to the human `detail` of a
   * `rejected` delivery. `core_seam_inactive` means the recipient refused a
   * steer ONLY because its Core steering seam is not active yet (no running
   * turn, steering unavailable or not ready) — a next_turn send would be
   * accepted. Terminal, posture and closed refusals never carry it.
   */
  reasonCode?: "core_seam_inactive";
}
/** Ledger projection for display only; never an inbox or model input. */
export interface AgentDisplayCard extends AgentDelivery {
  direction: "incoming" | "outgoing";
}
/**
 * The delivery wrapper's first line prefix: the only title text that is never
 * user-chosen, so a stored title that starts with it can be repaired back to
 * the session's handle without guessing. Shared so the writer and the repair
 * cannot drift apart.
 */
export const AGENT_MESSAGE_HEADER_PREFIX = "[AnyCode authenticated agent message ";
export type SessionActivityState = "idle" | "running" | "waiting_approval" | "waiting_network" | "closing";
export type SessionApiState = SessionActivityState | "crash_looped" | "missing_workspace";

/**
 * What `get_session_status` answers (Sessions API). The model/effort block is
 * additive to the pre-existing state/steering fields and describes TWO things
 * explicitly, because a native engine applies a pick on its next turn:
 *
 *  - `model`/`effort` — the pair SELECTED for the next turn;
 *  - `appliedEffort` — the effort the current applied snapshot carries;
 *  - `effortPending` — true while those two disagree;
 *  - `supportedEfforts` — the selected model's own advertised vocabulary
 *    (native strings preserved verbatim, `[]` when it advertises none).
 *
 * `null` means the effective effort is unknown or absent — a model default is
 * never invented here.
 */
export interface SessionNetworkWait {
  startedAt?: number;
  deadlineAt?: number;
  failureCode?: string;
  source: "parent" | "subagent";
}

export interface SessionActivitySnapshot {
  state: SessionActivityState;
  networkWait?: SessionNetworkWait;
  turnStartedAt?: number | null;
  lastProviderActivityAt?: number | null;
}

export interface SessionStatus extends SessionActivitySnapshot {
  sessionId: string;
  engine: string;
  state: SessionActivityState;
  steering: { supported: boolean; ready: boolean; nativeTurnId?: string };
  model: string;
  /** Applied permission mode (native engines expose their preset id). */
  mode: string;
  /** Selected permission mode when it differs from the applied mode. */
  pendingMode?: string;
  effort: string | null;
  supportedEfforts: string[];
  appliedEffort: string | null;
  effortPending: boolean;
}

export interface TerminalSessionStatus {
  sessionId: string;
  engine: string;
  state: "crash_looped";
  hostFailure: import("./host-failure.js").HostFailure;
}

export interface MissingWorkspaceSessionStatus {
  sessionId: string;
  engine: string;
  state: "missing_workspace";
  missingWorkspace: true;
}

/** Internal main→host operation name (never a public MCP tool). */
export const SET_SESSION_EFFORT_OPERATION = "set_session_effort";
export const SET_SESSION_FAST_OPERATION = "set_session_fast";

export type SetSessionFastOutcome =
  | { ok: true }
  | { ok: false; reason: "invalid_argument" | "not_ready"; detail?: string };

/** Payload of `set_session_effort`. `effort` stays `unknown` until the shared validator classifies it. */
export interface SetSessionEffortPayload {
  effort: unknown;
}

/**
 * Discriminated result of `set_session_effort`. `ok:false` is a STRUCTURED
 * value (not a thrown error) so the refusal survives IPC with its code intact:
 * a validation failure is `invalid_effort` with the validator's own detail, and
 * anything the host could not safely perform (busy, shutting down, a control
 * request the engine refused or timed out) is `not_ready` — never an invented
 * unsupported-value verdict.
 */
export type SetSessionEffortOutcome =
  | { ok: true; status: SessionStatus }
  | { ok: false; reason: "invalid_effort"; detail: string }
  | { ok: false; reason: "not_ready"; detail?: string };

/**
 * Internal main→host operation name (never a public MCP tool) configuring the
 * session's model — the Sessions API's `create_session {model}` for a native
 * engine. It exists for the same reason `set_session_effort` does: a value the
 * caller asked for must be CONFIRMED on the real session before the session is
 * published, and a value the engine cannot run must be a STRUCTURED refusal
 * (never a quiet fall back to the engine's default).
 */
export const SET_SESSION_MODEL_OPERATION = "set_session_model";

/** Payload of `set_session_model`. `model` stays `unknown` until the host classifies it. */
export interface SetSessionModelPayload {
  model: unknown;
}

/**
 * Discriminated result of `set_session_model`. `invalid_model` means the
 * session's own live catalog offers nothing under that id (the detail carries
 * the available ids, never a guess); everything the host could not safely
 * perform right now — a control request the engine refused or timed out, a
 * busy/shutting-down session — is `not_ready`.
 */
export type SetSessionModelOutcome =
  | { ok: true; status: SessionStatus }
  | { ok: false; reason: "invalid_model"; detail: string }
  | { ok: false; reason: "not_ready"; detail?: string };

export function agentMessageText(e: AgentEnvelope): string {
  return `${AGENT_MESSAGE_HEADER_PREFIX}${JSON.stringify({ messageId: e.messageId, sender: e.sender, recipientSessionId: e.recipientSessionId, kind: e.kind, correlationId: e.correlationId, replyTo: e.replyTo })}]\n${e.payload}`;
}

/** Public assistant text only; no reasoning, tool payloads, or transcript export. */
export interface SessionPublicResult {
  source: "live_turn" | "history_recovery";
  turnId: string | null;
  requestId: string | null;
  nativeTurnId: string | null;
  historyItemId?: string;
  terminalReason: "completed" | "max_turns" | "cancelled" | "error" | "workspace_transition" | "unknown";
  publicAnswer: string | null;
  truncated: boolean;
  completedAt: number | null;
}
