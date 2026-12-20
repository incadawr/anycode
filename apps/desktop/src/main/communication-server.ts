import { validateActivitySnapshot } from "./activity-snapshot.js";
import { creationAdmissionFor, CREATE_SESSION_RATE_LIMIT, CREATE_SESSION_RATE_WINDOW_MS } from "./communication-creation-admission.js";
export { CREATE_SESSION_RATE_LIMIT, CREATE_SESSION_RATE_WINDOW_MS, MAX_AGENT_OPENED_TABS } from "./communication-creation-admission.js";
/** Production, opt-in, local-only MCP. Independent of automation and CDP. */
import { createServer, request as httpRequest, type ClientRequest } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, unlinkSync } from "node:fs";
import { readFile, rm, realpath, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { PRODUCTION_DISCOVERY_FILE_NAME } from "./dev-profile.js";
import { Server, StreamableHTTPServerTransport, CallToolRequestSchema, ListToolsRequestSchema } from "@anycode/core/communication-mcp";
import { z } from "zod";
import { applyDeliveryUpdate, writePrivateFile, type CommunicationRecord } from "./communication-ledger.js";
import { createCommunicationBroker, type CommunicationBroker } from "./communication-broker.js";
export { writePrivateFile } from "./communication-ledger.js";
import type { AgentDelivery, SessionActivityState } from "../shared/communication.js";

export interface CommunicationManager {
  listTabs(): ReadonlyArray<{ sessionId: string; workspace: string; projectRoot?: string; state: string; activityState?: SessionActivityState; activitySnapshot?: import("../shared/communication.js").SessionActivitySnapshot; engine?: string; missingWorkspace?: boolean; hostFailure?: import("../shared/host-failure.js").HostFailure; pid?: number | null; childOf?: { parentTabId: string; requestId?: string } }>;
  onSessionPeerTerminal?(listener: (sessionId: string, event: import("../shared/session-peers.js").SessionPeerTurnEvent) => void): () => void;
  onCommunicationDelivery?(listener: (sessionId: string, delivery: AgentDelivery) => void): () => void;
  communicationStatusDetails?(sessionId: string): Record<string, unknown>;
  communicationRequest(sessionId: string, operation: string, payload?: unknown, expectedWorkspace?: string, requestOptions?: { timeoutMs?: number }): Promise<unknown>;
}
/**
 * One schema for both config sources. The env file (`configFile`) additionally
 * requires at least one folder (its contract predates the Settings UI); the live
 * `config` object may carry an EMPTY folder list, meaning "no folder restriction":
 * the per-session switch alone gates exposure (owner amendment).
 */
const configSchema = z.object({
  workspaces: z.array(z.string()),
  port: z.number().int().min(0).max(65535).default(0),
  discoveryFile: z.string().optional(),
}).strict();
/** Live (settings-driven) communication config, validated by the same schema. */
export type LiveCommunicationConfig = z.input<typeof configSchema>;
const sessionSchema = z.object({ sessionId: z.string().min(1) }).strict();
const readEventsSchema = z.object({
  sessionId: z.string().min(1),
  cursor: z.string().max(200).optional(),
  tail: z.boolean().optional(),
  waitMs: z.number().int().min(0).max(25000).default(15000),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();
const listSessionOptionsSchema = z.object({ workspace: z.string().min(1) }).strict();
/** Concurrent long-polling `read_session_events` calls across all clients. */
const MAX_EVENT_READERS = 8;
const sessionOptionsSchema = z.object({ sessionId: z.string().min(1), effort: z.unknown().optional(), mode: z.unknown().optional() }).strict();
const messageSchema = z.object({
  sessionId: z.string().min(1), payload: z.string().min(1).max(32000),
  mode: z.enum(["next_turn", "steer"]), kind: z.enum(["agent_message", "task_result"]).default("agent_message"),
  correlationId: z.string().max(200).optional(), replyTo: z.string().max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();
/** `create_session` input. `firstMessage` rides the same next_turn path as `send_message`. */
const createSessionSchema = z.object({
  workspace: z.string().min(1).max(4096),
  engine: z.enum(["core", "codex", "claude"]).optional(),
  model: z.string().min(1).max(128).optional(),
  connection: z.string().min(1).max(128).optional(),
  /**
   * Codex account for the new session — a profile id or its label, exactly as
   * listed in Settings → Codex. Resolved against main's own registry (labels
   * may repeat, so an ambiguous one is refused `invalid_account` with the
   * candidates); only meaningful for `engine: "codex"`, where omitting it
   * starts on the configured default account.
   */
  account: z.string().min(1).max(128).optional(),
  /**
   * Reasoning effort for the new session. Deliberately `unknown`: the allowed
   * values are MODEL-dependent (native engines advertise free-form strings), so
   * they cannot be a static enum here. The raw value travels to the host's
   * shared validator, which classifies a malformed one as `invalid_effort`
   * exactly like an unadvertised one — a zod refinement would turn it into an
   * unclassified schema error instead.
   */
  effort: z.unknown().optional(),
  mode: z.unknown().optional(),
  fast: z.boolean().optional(),
  handle: z.string().max(200).optional(),
  firstMessage: z.string().min(1).max(32000).optional(),
}).strict();
const statusSchema = z.object({ messageId: z.string().min(1) }).strict();
/** Long-poll input: exactly one of messageId / correlationId; the wait is capped at 120 s (clients keep a longer request timeout or loop on `pending`). */
const waitSchema = z.object({
  sessionId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  correlationId: z.string().max(200).optional(),
  timeoutMs: z.number().int().min(1).max(120000).default(25000),
}).strict().refine((v) => (v.messageId !== undefined) !== (v.correlationId !== undefined), { message: "Provide messageId or correlationId" });
/** Concurrent wait_for_result calls across all clients; the 33rd is refused. */
const MAX_WAITERS = 32;
/** stable refusal codes for agent-owned tab closing. */
export type CloseSessionRefusal = "not_allowed" | "not_found" | "not_agent_opened" | "busy" | "last_tab";
export type CloseSessionOutcome = { ok: true } | { ok: false; reason: CloseSessionRefusal };
const CLOSE_REFUSAL_TEXT: { [K in CloseSessionRefusal]: string } = {
  not_allowed: "closing agent tabs is unavailable",
  last_tab: "the last remaining tab cannot be closed; open another tab first",
  not_found: "the session is unknown or not shared",
  not_agent_opened: "only tabs opened through create_session can be closed",
  busy: "the session is busy or its host is not ready; use cancel_turn first",
};
const closeRefusal = (code: CloseSessionRefusal) => new Error(`close_session ${code}: ${CLOSE_REFUSAL_TEXT[code]}`);
/** fixed create_session refusal codes, prefixed in error text. */
export type CreateSessionRefusal = "not_allowed" | "project_not_enabled" | "not_trusted" | "folder_not_found" | "rate_limited" | "too_many" | "not_ready" | "invalid_model" | "invalid_effort" | "invalid_mode" | "invalid_account" | "invalid_argument";
export type CreateSessionRequest = {
  workspace: string;
  engine?: "core" | "codex" | "claude";
  model?: string;
  connection?: string;
  /** Codex profile id or label (`engine: "codex"`); omitted = the default account. */
  account?: string;
  /** Kept raw until the shared validator classifies it (see `createSessionSchema`). */
  effort?: unknown;
  mode?: unknown;
  fast?: boolean;
  handle?: string;
  firstMessage?: string;
};
/**
 * a refusal MAY carry a `detail` sentence that main already made
 * human-readable (the `invalid_model` candidate list). It is appended after the
 * fixed code text, never in place of it.
 */
export type CreateSessionOutcome = { ok: true; sessionId: string; tabId: string; handle?: string; delivery?: { state: string; messageId?: string } } | { ok: false; reason: CreateSessionRefusal; detail?: string; sessionId?: string; tabId?: string };
const CREATE_REFUSAL_TEXT: { [K in CreateSessionRefusal]: string } = {
  project_not_enabled: "the project does not allow agents to open tasks here; turn on 'Allow agents to open tasks here' in the sidebar project menu",
  not_allowed: "the project does not allow agents to open tasks; enable 'Allow agents to open tasks here' in the sidebar project menu",
  not_trusted: "the folder is not trusted in AnyCode; use the project sidebar menu to turn on 'Allow agents to open tasks here' and trust the folder, or open the folder and approve its project settings",
  folder_not_found: "the workspace folder does not exist",
  rate_limited: `at most ${CREATE_SESSION_RATE_LIMIT} sessions per minute`,
  too_many: "tab capacity reached",
  not_ready: "AnyCode could not open the tab right now (engine not signed in or tab limit reached)",
  invalid_model: "the requested model is not one this session can run (for the core engine, model picks exactly one provider connection — by connection id, its label, providerId/model, or a model id the connection offers; for codex/claude it must be a model the engine's account offers, by alias or full id)",
  invalid_effort: "reasoning effort is not supported",
  invalid_mode: "permission mode is not supported",
  invalid_argument: "the requested argument is not supported",
  invalid_account: "the requested Codex account does not name exactly one configured account (pass a profile id or its label from Settings → Codex; omitting it uses the default account)",
};
const createRefusal = (code: CreateSessionRefusal, detail?: string) => {
  // A posture refusal carries actionable mode guidance; the admission default
  // instead tells the caller how to enable opening tasks in the project.
  const message = code === "not_allowed" && detail ? detail
    : `${CREATE_REFUSAL_TEXT[code]}${detail === undefined || detail === "" ? "" : ` — ${detail}`}`;
  return new Error(`create_session ${code}: ${message}`);
};
/** the one message the approval tools use when the per-session switch is off. Clients match on it. */
export const EXTERNAL_APPROVAL_OFF = "External approval is off for this session";
/** most approvals one `list_pending_approvals` call returns. */
const APPROVAL_LIMIT = 50;
const listApprovalsSchema = z.object({ sessionId: z.string().min(1).optional() }).strict();
const answerApprovalSchema = z.object({
  sessionId: z.string().min(1),
  approvalId: z.string().min(1).max(100),
  decision: z.enum(["allow", "deny"]),
}).strict();
const tools = [
  { name: "list_sessions", description: "List allowed live GUI sessions; no transcript or credentials.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "get_session_status", description: "Get engine and running/idle status for an allowed session.", inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"], additionalProperties: false } },
  { name: "set_session_options", description: "Set effort and/or permission mode on a shared session. During a busy turn Core mode changes apply immediately; native preset and effort changes wait for the next turn. The result is applied or pending. Permission widening requires a UI selection or the project setting Allow agents to raise permission mode; otherwise not_allowed. Invalid values report the allowed list.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, effort: { type: "string" }, mode: { type: "string" } }, required: ["sessionId"], additionalProperties: false } },
  { name: "get_session_result", description: "Read only latest completed public assistant text and terminal/turn identity. No reasoning or transcript. History recovery is unverified; delivery correlation does not prove application.", inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"], additionalProperties: false } },
  { name: "send_message", description: "Send an authenticated agent envelope. next_turn queues for the following turn; Core steer is queued first and injected at the next loop boundary, and Stop can reject it before insertion. Replies may carry deliveryKind (core_seam, next_turn or native_input: where the message went) and, on a refused steer, reasonCode (core_seam_inactive). Acknowledged does not prove the model read or obeyed it.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, payload: { type: "string", minLength: 1, maxLength: 32000 }, mode: { enum: ["next_turn", "steer"] }, kind: { enum: ["agent_message", "task_result"] }, correlationId: { type: "string" }, replyTo: { type: "string" }, idempotencyKey: { type: "string" } }, required: ["sessionId", "payload", "mode"], additionalProperties: false } },
  { name: "get_message_status", description: "Read delivery state (including deliveryKind and reasonCode when the recipient reported them). Unknown means do not blindly retry; the model may have received it.", inputSchema: { type: "object", properties: { messageId: { type: "string" } }, required: ["messageId"], additionalProperties: false } },
  { name: "wait_for_result", description: "Long-poll until the turn that consumed the message reaches a terminal state. Returns the same shape as get_session_result plus status. On timeout returns {status:'pending'}; call again.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, messageId: { type: "string" }, correlationId: { type: "string", maxLength: 200 }, timeoutMs: { type: "integer", minimum: 1, maximum: 120000, default: 25000 } }, required: ["sessionId"], additionalProperties: false } },
  { name: "list_pending_approvals", description: "List tool requests waiting for an answer, for sessions whose External approvals switch is on. Shows tool and a short scrubbed description, never file contents or raw input. Omit sessionId to list every approving session. Asks that need a human reading or typing (ExitPlanMode, AskUserQuestion) are listed with answerable:false.", inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, additionalProperties: false } },
  { name: "answer_approval", description: "Allow or deny one pending tool request of a session whose External approvals switch is on. First answer wins (UI or this tool); a later answer reports already_answered. No 'always allow' from outside AnyCode.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, approvalId: { type: "string", minLength: 1, maxLength: 100 }, decision: { enum: ["allow", "deny"] } }, required: ["sessionId", "approvalId", "decision"], additionalProperties: false } },
  { name: "read_session_events", description: "Long-poll the public event stream of a session opened through create_session: text and reasoning deltas, tool calls and results, plan, pending approvals, mode changes and turn_end (with the requestId of the message that started the turn). Pass the nextCursor of the previous page; tail:true returns an empty page positioned at the end of the buffer. reset:true means events were missed. Errors start with a code: not_found / not_exposed / project_not_enabled, not_agent_opened (user tabs are never readable). At most 8 concurrent waits; a newer wait on the same session replaces the older one.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, cursor: { type: "string" }, tail: { type: "boolean" }, waitMs: { type: "integer", minimum: 0, maximum: 25000 }, limit: { type: "integer", minimum: 1, maximum: 500 } }, required: ["sessionId"], additionalProperties: false } },
  { name: "list_session_options", description: "Read-only catalog for create_session in an enabled project: engines, connections or accounts, models with their efforts, and permission modes. No secrets. Errors start with a code: project_not_enabled, not_trusted, folder_not_found, not_allowed (catalog unavailable, e.g. env-file mode).", inputSchema: { type: "object", properties: { workspace: { type: "string" } }, required: ["workspace"], additionalProperties: false } },
  { name: "cancel_turn", description: "Stop the running turn of an allowed session, like the Stop button: queued agent messages are rejected and parked approvals are denied. Idle is not an error (cancelled:false, reason:idle). Needs only the Sessions API switch.", inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"], additionalProperties: false } },
  { name: "list_agent_projects", description: "Read-only discovery for create_session: lists the folders whose canonical path has 'Allow agents to open tasks here' switched on (sidebar project menu, off by default). Answers an empty list when the store is not wired (env-file mode).", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "create_session", description: "Open a new tab in a project where the user switched on 'Allow agents to open tasks here' (sidebar project menu, off by default; trusted folders only; at most 5 per minute and a configurable limit on active agent-opened tabs (default 8); only successful creations count towards the per-minute limit). The new session is shared immediately. Optional connection selects a core connection by id; model then selects a model offered by that connection. Without connection, model keeps its legacy behavior. model picks what the new session runs: for engine \"core\" (the default) it selects the configured provider connection — by connection id, its label, providerId/model, or a model id that connection offers — and an unknown or ambiguous value is refused with invalid_model, whose text lists the candidates; omit model to use the active connection. For \"codex\"/\"claude\" model is applied and confirmed on that engine before the session is shared: either id its catalog carries is accepted (the short alias or the full model id), and a value the account does not offer is refused with invalid_model, whose text lists the ids it does offer — never a silent switch to the engine default. Optional account (engine \"codex\" only) picks the Codex account the session runs on: a profile id or its label from Settings → Codex; an unknown or ambiguous value is refused with invalid_account, whose text lists the candidates; omit it to start on the account marked as default. Optional effort sets the session's reasoning effort for the whole session (a string; the allowed values are model-dependent, so there is no fixed list here) — it is validated exactly against the selected model's advertised levels and an unsupported or malformed value is refused with invalid_effort, whose text names the engine, model, requested value and the complete allowed list; a model that advertises no levels refuses every explicit effort. Omitting effort keeps the engine's own default and the connection's settings. Optional mode selects an engine permission mode; unsupported values return invalid_mode with allowed ids, and widening permissions requires a UI selection or the project setting Allow agents to raise permission mode. Optional fast (Codex only) enables or disables Fast mode for this session; Fast is quicker but consumes the usage limit faster. Optional firstMessage is delivered like send_message next_turn and returns messageId (explicit error, naming the session and tab ids, if the host was not ready within 10 s or the delivery failed; the tab exists then). Errors start with a code: not_allowed, project_not_enabled (the project's \"Allow agents to open tasks here\" is off), not_trusted, folder_not_found, rate_limited, too_many, not_ready, invalid_model, invalid_effort, invalid_mode, invalid_account, invalid_argument.", inputSchema: { type: "object", properties: { workspace: { type: "string", minLength: 1, maxLength: 4096 }, engine: { enum: ["core", "codex", "claude"] }, model: { type: "string", minLength: 1, maxLength: 128 }, connection: { type: "string", minLength: 1, maxLength: 128 }, effort: { type: "string", minLength: 1, maxLength: 64 }, mode: { type: "string", minLength: 1, maxLength: 64 }, fast: { type: "boolean" }, account: { type: "string", minLength: 1, maxLength: 128 }, handle: { type: "string", maxLength: 200 }, firstMessage: { type: "string", minLength: 1, maxLength: 32000 } }, required: ["workspace"], additionalProperties: false } },
  { name: "close_session", description: "Close a shared tab opened by create_session, through the same path as closing it in the UI. A running turn must be stopped with cancel_turn first. Errors start with a code: not_allowed (including env-file mode), not_found (unknown, closing or not shared), not_agent_opened (user tab), busy (running turn or host not ready), last_tab (open another tab first).", inputSchema: { type: "object", properties: { sessionId: { type: "string", minLength: 1 } }, required: ["sessionId"], additionalProperties: false } },
];

export interface CommunicationServerOptions {
  getBroker?: (discoveryFile: string) => Promise<CommunicationBroker>;
  manager: CommunicationManager;
  userData: string;
  /** Per-session exposure gate, read on every request (live switch changes need no restart). Absent = every session. */
  isSessionExposed?: (sessionId: string) => boolean;
  /**
   * Per-project switch ("Allow agents to open tasks here"), read on every request.
   * When present it gates listing, status, send_message, create_session and
   * message status for every session whose folder is not an enabled project.
   * Absent (legacy env-file mode, standalone embedders) = no project gate.
   */
  isProjectEnabled?: (workspace: string) => boolean;
  isProjectEscalationAllowed?: (workspace: string) => boolean;
  /** Session handle of a session (main-owned). Absent = `list_sessions` carries no `handle` key at all. */
  handleOf?: (sessionId: string) => string | undefined;
  /** Delay between host polls inside wait_for_result (tests shorten it). */
  pollMs?: number;
  /**
   * the per-session External approvals switch, read on every
   * request. FAIL CLOSED: absent means OFF for every session (the opposite of
   * isSessionExposed). The legacy env-file mode passes none, so it never allows approvals.
   */
  isExternalApprovalEnabled?: (sessionId: string) => boolean;
  /**
   * opens a tab for `create_session`. Main owns the per-project
   * switch, the trust check and tab creation. FAIL CLOSED: absent (the legacy
   * env-file mode) means `create_session` always answers not_allowed.
   */
  createSessionByAgent?: (request: CreateSessionRequest) => Promise<CreateSessionOutcome>;
  /**
   * canonical keys with the per-project agent switch on, for `list_agent_projects`.
   * FAIL CLOSED: absent (the legacy env-file mode) means the tool answers an empty list.
   */
  listAgentProjects?: () => string[];
  /** Main-owned bookkeeping shared by admission, the alive cap and close_session. */
  agentOpenedSessions?: Set<string>;
  /** Catalog for `list_session_options`. FAIL CLOSED: absent (env-file mode) means not_allowed. */
  /** Folder-trust gate for `list_session_options`, the same one `create_session` applies. Absent = no trust gate. */
  isFolderTrusted?: (workspace: string) => Promise<boolean>;
  listSessionOptions?: (workspace: string) => Promise<import("@anycode/core/sessions-api-contract").SessionOptionsCatalog>;
  /** Creator owns admission by default; false opts standalone embedders into the adapter. */
  creatorOwnsAdmission?: boolean;
  closeSessionByAgent?: (sessionId: string) => Promise<CloseSessionOutcome>;
  /** Clock for the creation rate window (tests inject it). */
  now?: () => number;
  /** How long `create_session` waits for the new host before it returns without messageId, and the poll step (tests shorten both). */
  readyTimeoutMs?: number;
  readyPollMs?: number;
  /** Dispatch deadline for one ledger record, from its own `createdAt` (tests shorten it). */
  dispatchTimeoutMs?: number;
  /** Seam for the durable ledger write; tests hold it open to reproduce a slow disk between the record and the envelope post. */
  writeLedger?: (path: string, text: string) => Promise<void>;
  /** Main's log, used for the one startup warning about allowed folders that are missing right now. */
  warn?: (message: string) => void;
  /**
   * Canonical-path resolver for every authorisation check. Defaults to node's
   * realpath; tests inject a controllable seam to order overlapping resolutions.
   */
  realpath?: (path: string) => Promise<string>;
  /**
   * File name of the discovery file inside `userData`, used only when the
   * config carries no explicit `discoveryFile`. An unpackaged run sharing the
   * installed app's `userData` passes the dev name, so it can neither
   * overwrite nor delete the file the installed app's MCP clients read.
   */
  discoveryFileName?: string;
  /** How often a running server re-checks that its discovery file still describes it (tests shorten it). */
  discoveryHealIntervalMs?: number;
  /**
   * Liveness probe for a discovery record this server does not own: true when
   * something answers at the numeric loopback `endpoint` (any HTTP status
   * counts), false when nothing does. Tests inject it.
   */
  probeDiscoveryEndpoint?: (endpoint: LocalEndpoint, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
  /**
   * Seam for preparing the temporary file of a restore (mode 0600, exclusive
   * create). Tests park it between preparation and the atomic publish to prove
   * a close() in that window publishes nothing.
   */
  prepareDiscoveryRestore?: (temporary: string, text: string) => Promise<void>;
}

/** How often a running server re-checks that its discovery file still describes it. */
const DISCOVERY_HEAL_INTERVAL_MS = 5000;
/** How long a foreign endpoint gets to answer before its discovery file counts as dead. */
const DISCOVERY_PROBE_TIMEOUT_MS = 1000;

/** A numeric loopback address with a port: the only endpoint shape AnyCode ever publishes. */
export interface LocalEndpoint { host: string; port: number }

/**
 * Parses the `url` of a discovery record into the endpoint a probe may contact,
 * or `undefined` when the value is not an AnyCode local endpoint: a missing or
 * unparsable URL, a scheme other than `http`, a name that needs DNS (`localhost`),
 * any non-loopback address, no explicit port, or credentials in the URL. Such a
 * record is unusable for clients, so the caller restores its own instead of
 * probing or logging it.
 */
export function parseLocalEndpoint(raw: unknown): LocalEndpoint | undefined {
  if (typeof raw !== "string") return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return undefined;
  // WHATWG drops the default port (`http://127.0.0.1:80` parses with an empty
  // `port`), so the explicit port is read from the authority: `:80` stays the
  // effective port 80, while a URL without any port stays unacceptable.
  const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
  const explicit = /^(?:\[[0-9a-fA-F:]+\]|[^:/?#]+):(\d{1,5})$/.exec(authority);
  if (!explicit) return undefined;
  const port = Number(explicit[1]);
  if (port < 1 || port > 65535) return undefined;
  return { host: url.hostname === "[::1]" ? "::1" : url.hostname, port };
}

/**
 * Liveness of an endpoint this server does not own: any HTTP answer (even
 * 401/403) means a server is there. The request goes straight to the numeric
 * loopback address — no proxy agent, no credentials, no redirect following, and
 * nothing from the record beyond host and port (not its path or query).
 */
function probeLocalEndpoint(endpoint: LocalEndpoint, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let request: ClientRequest | undefined;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      request?.destroy();
      resolve(alive);
    };
    const onAbort = () => done(false);
    signal.addEventListener("abort", onAbort, { once: true });
    request = httpRequest({ host: endpoint.host, port: endpoint.port, path: "/", method: "GET", agent: false }, (response) => { response.resume(); done(true); });
    request.on("error", () => done(false));
    timer = setTimeout(() => done(false), timeoutMs);
    request.end();
  });
}

/**
 * A listed folder that is not there right now (deleted, renamed, or a removed
 * git worktree). Only these codes are tolerated at startup: the folder is a
 * separate, self-healing problem. Any other `realpath` failure (EACCES, ELOOP,
 * EIO) still fails the start, because a listed folder that exists but cannot be
 * resolved is a broken configuration the user has to see.
 */
const MISSING_FOLDER_CODES = new Set(["ENOENT", "ENOTDIR"]);
const isMissingFolder = (error: unknown): boolean =>
  MISSING_FOLDER_CODES.has(String((error as NodeJS.ErrnoException | undefined)?.code));

/** Exactly one source: an env config FILE (legacy) or a live config OBJECT (Settings). */
export type CommunicationServerSource = { configFile: string } | { config: LiveCommunicationConfig };

export async function communicationDiscoveryFile(userData: string, configFile?: string, discoveryFileName: string = PRODUCTION_DISCOVERY_FILE_NAME): Promise<string> {
  const config = configFile ? configSchema.parse(JSON.parse(await readFile(configFile, "utf8"))) : undefined;
  if (config && (!config.workspaces.length || config.workspaces.some((path) => !isAbsolute(path)))) throw new Error("Invalid communication workspaces");
  const file = config?.discoveryFile ?? `${userData}/${discoveryFileName}`;
  if (!isAbsolute(file)) throw new Error("Communication discoveryFile must be absolute");
  return file;
}

export async function startCommunicationServer(options: CommunicationServerOptions & CommunicationServerSource): Promise<{ close(): Promise<void>; url: string; discoveryFile: string }> {
  const hasFile = "configFile" in options;
  if (hasFile === ("config" in options)) throw new Error("Communication server needs exactly one of configFile or config");
  const config = configSchema.parse("configFile" in options ? JSON.parse(await readFile(options.configFile, "utf8")) : options.config);
  if (hasFile && config.workspaces.length === 0) throw new Error("Communication workspaces must not be empty");
  if (config.workspaces.some((path) => !isAbsolute(path))) throw new Error("Communication workspaces must be absolute");
  const restricted = config.workspaces.length > 0;
  /**
   * The allowed set compares CANONICAL paths only. A listed folder that does not
   * resolve right now is kept aside in `unresolved` (its raw string, used only
   * as a candidate to resolve again) instead of failing the whole server: one
   * deleted folder must not take the Sessions API down for every other folder.
   * It grants nothing while it is missing — there is no path-string fallback, so
   * a folder later created (or symlinked) at that same string is authorised only
   * if its canonical path is in `allowed`. Unresolved entries are retried lazily
   * at request-time authorisation checks only (never from the reconciliation
   * timer), so a folder that comes back works again in the same server
   * instance, without a restart. The discovery file is written at startup
   * (canonical paths as resolved then) and only ever rewritten by the
   * self-heal tick below, which never writes once close() has begun — so a
   * recovery can never overwrite the next server's URL and token.
   */
  const resolvePath = options.realpath ?? realpath;
  const allowed = new Set<string>();
  const unresolved = new Set<string>();
  for (const path of config.workspaces) {
    try { allowed.add(await resolvePath(path)); }
    catch (error) {
      if (!isMissingFolder(error)) throw error;
      unresolved.add(path);
    }
  }
  if (unresolved.size > 0) {
    // One line per start, count plus the local paths: enough to fix the list, no token.
    options.warn?.(`[main] Sessions API: ${unresolved.size} of ${config.workspaces.length} allowed folders are missing (${[...unresolved].join(", ")}); the other folders keep working, and a folder is allowed again once it is back`);
  }
  /**
   * Re-resolves missing entries; a no-op (no syscall) once every entry is present
   * again. Single-flight: concurrent request-time checks share one pass, so two
   * overlapping resolutions of the same entry can never authorise two different
   * canonical targets. A result is added only if its entry is still unresolved
   * when it settles; an entry another pass already settled grants nothing more.
   */
  let resolving: Promise<void> | undefined;
  const resolveMissing = (): Promise<void> => {
    if (resolving) return resolving;
    if (unresolved.size === 0) return Promise.resolve();
    const pass = (async () => {
      for (const path of [...unresolved]) {
        try {
          const canonical = await resolvePath(path);
          if (!unresolved.has(path)) continue; // settled meanwhile: the other target is not authorised
          allowed.add(canonical);
          unresolved.delete(path);
        } catch { /* still missing: still grants nothing */ }
      }
    })();
    resolving = pass;
    pass.then(() => { resolving = undefined; }, () => { resolving = undefined; });
    return pass;
  };
  /** Canonical-path membership; a missing entry is retried only while one remains. */
  const isAllowed = async (canonical: string): Promise<boolean> => {
    if (allowed.has(canonical)) return true;
    if (unresolved.size === 0) return false;
    await resolveMissing();
    return allowed.has(canonical);
  };
  const discoveryFile = config.discoveryFile ?? `${options.userData}/${options.discoveryFileName ?? PRODUCTION_DISCOVERY_FILE_NAME}`;
  if (!isAbsolute(discoveryFile)) throw new Error("Communication discoveryFile must be absolute");
  const ledgerFile = `${discoveryFile}.messages`;
  const token = randomBytes(32).toString("hex");
  const broker = options.getBroker ? await options.getBroker(discoveryFile) : await createCommunicationBroker({ ...options, ledgerFile });
  const { ledger, markLostGeneration } = broker;
  const { messages, persist } = ledger;
  /**
   * `retryMissing` is set by request-time authorisation checks only: the 1 s
   * reconciliation timer passes false, so an idle server never resolves a
   * missing path.
   */
  /**
   * One project identity: the switch of a session is the switch of its canonical project folder, the
   * same one the sidebar uses (the project root of a worktree, else the workspace).
   */
  const projectOn = (tab: { workspace: string; projectRoot?: string }): boolean =>
    !options.isProjectEnabled || options.isProjectEnabled(tab.projectRoot ?? tab.workspace);
  const tabs = async (retryMissing: boolean) => {
    const result = [];
    // One re-resolution per request at most, and none while every entry is present.
    if (retryMissing && unresolved.size > 0) await resolveMissing();
    for (const tab of options.manager.listTabs()) {
      if (options.isSessionExposed && !options.isSessionExposed(tab.sessionId)) continue;
      if (!projectOn(tab)) continue;
      if (!restricted) { result.push(tab); continue; }
      let path: string;
      try { path = await resolvePath(tab.workspace); } catch { continue; }
      if (allowed.has(path)) result.push(tab);
    }
    const current = new Map(options.manager.listTabs().map((tab) => [tab.sessionId, tab]));
    return result.flatMap((tab) => {
      const latest = current.get(tab.sessionId);
      return latest && latest.workspace === tab.workspace && (!options.isSessionExposed || options.isSessionExposed(tab.sessionId)) ? [latest] : [];
    });
  };
  /**
   * Why a session id is not reachable: the cases an agent must tell apart to know what to flip.
   * The legacy env-file mode (no project switch) keeps its single combined text.
   */
  const unreachable = async (sessionId: string): Promise<Error> => {
    if (!options.isProjectEnabled) return new Error("Session unavailable or outside authorized workspace");
    const tab = options.manager.listTabs().find((t) => t.sessionId === sessionId);
    if (!tab) return new Error("not_found: no open session with this id");
    if (options.isSessionExposed && !options.isSessionExposed(sessionId)) return new Error("not_exposed: this session is not shared with external agents (its Sessions API switch is off)");
    if (!projectOn(tab)) return new Error(`project_not_enabled: the project ${tab.projectRoot ?? tab.workspace} is not enabled for agents ('Allow agents to open tasks here' is off)`);
    return new Error("Session unavailable or outside authorized workspace");
  };
  const requireSession = async (sessionId: string) => {
    const tab = (await tabs(true)).find((t) => t.sessionId === sessionId);
    if (!tab) throw await unreachable(sessionId);
    return tab;
  };
  const terminalState = (tab: { missingWorkspace?: boolean; hostFailure?: unknown }) =>
    tab.missingWorkspace ? "missing_workspace" : tab.hostFailure ? "crash_looped" : undefined;
  const publicTab = (tab: Awaited<ReturnType<typeof requireSession>>) => {
    const { activityState, activitySnapshot, projectRoot: _projectRoot, ...rest } = tab;
    return { ...rest, ...activitySnapshot, state: terminalState(tab) ?? activityState ?? "idle" };
  };
  const resolveStatus = async (tab: Awaited<ReturnType<typeof requireSession>>) => {
    if (terminalState(tab)) return { ...options.manager.communicationStatusDetails?.(tab.sessionId), ...publicTab(tab) };
    let status: unknown;
    if (tab.pid !== null) {
      try {
        status = await options.manager.communicationRequest(tab.sessionId, "get_session_status", undefined, tab.workspace, { timeoutMs: 1500 });
      } catch { /* Use main's last known details while the host is unavailable. */ }
    }
    const current = await requireSession(tab.sessionId);
    if (terminalState(current)) return { ...options.manager.communicationStatusDetails?.(current.sessionId), ...publicTab(current) };
    const snapshot = validateActivitySnapshot(status);
    const { state: _state, networkWait: _wait, turnStartedAt: _start, lastProviderActivityAt: _activity, ...metadata } = status && typeof status === "object" ? status as Record<string, unknown> : {};
    const base = publicTab(current);
    if (snapshot) {
      delete base.networkWait; delete base.turnStartedAt; delete base.lastProviderActivityAt;
    }
    return { ...metadata, ...options.manager.communicationStatusDetails?.(current.sessionId), ...base, ...snapshot };
  };
  const approvalOn = (sessionId: string): boolean => options.isExternalApprovalEnabled?.(sessionId) === true;
  /** Access first (an unshared session never reveals anything), then the approval switch. */
  const requireApprovalSession = async (sessionId: string) => {
    const tab = await requireSession(sessionId);
    if (!approvalOn(sessionId)) throw new Error(EXTERNAL_APPROVAL_OFF);
    return tab;
  };
  /** Only the whitelisted fields of a host approval; nothing from the host payload rides along (no input, no updatedInput). */
  const approvalsOf = async (tab: { sessionId: string; workspace: string; childOf?: { parentTabId: string; requestId?: string } }, limit: number): Promise<{ items: unknown[]; truncated: boolean }> => {
    const raw = await options.manager.communicationRequest(tab.sessionId, "list_pending_approvals", undefined, tab.workspace);
    const hostItems: unknown[] = Array.isArray(raw) ? raw : [];
    const items = hostItems.slice(0, limit).map((item) => {
      const a = (item ?? {}) as { [key: string]: unknown };
      return {
        sessionId: tab.sessionId,
        approvalId: String(a.approvalId ?? ""),
        tool: String(a.tool ?? ""),
        description: String(a.description ?? ""),
        presented: a.presented === true,
        expiresInMs: typeof a.expiresInMs === "number" ? a.expiresInMs : null,
        answerable: a.answerable === true,
        ...(tab.childOf ? { childOf: { parentTabId: tab.childOf.parentTabId, ...(tab.childOf.requestId !== undefined ? { requestId: tab.childOf.requestId } : {}) } } : {}),
      };
    });
    return { items, truncated: hostItems.length > limit };
  };
  const agentOpenedSessions = options.agentOpenedSessions ?? new Set<string>();
  const admission = creationAdmissionFor(agentOpenedSessions, () => options.manager.listTabs(), options.now);
  const parseOr = <T>(schema: z.ZodType<T>, raw: unknown, hint: string): T => {
    try { return schema.parse(raw); } catch (error) { if (error instanceof z.ZodError) throw new Error(hint); throw error; }
  };
  const sendMessage = (input: z.infer<typeof messageSchema>, signal?: AbortSignal) => broker.send({ kind: "external" }, input, requireSession, signal);
  // Every in-flight wait, so close() can abort them all (no leaked timers or hosts polled after close).
  const waiters = new Set<AbortController>();
  /** Long-polling event reads, one per session: a newer read replaces the older. */
  const eventReaders = new Map<string, AbortController>();
  let closing = false;
  const pollMs = options.pollMs ?? 500;
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Wait aborted")); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Error("Wait aborted")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  /** Resolves the target ledger record for a wait; only records addressed to this session qualify. */
  const resolveWaitTarget = (input: z.infer<typeof waitSchema>): CommunicationRecord | undefined => {
    if (input.messageId !== undefined) {
      const record = messages.get(input.messageId);
      return record && record.envelope.recipientSessionId === input.sessionId ? record : undefined;
    }
    // Newest wins: the ledger is in creation order, so the last match is the newest.
    let found: CommunicationRecord | undefined;
    for (const record of messages.values()) if (record.envelope.recipientSessionId === input.sessionId && record.envelope.correlationId === input.correlationId) found = record;
    return found;
  };
  const waitForResult = async (input: z.infer<typeof waitSchema>, target: CommunicationRecord, workspace: string, signal: AbortSignal): Promise<unknown> => {
    const messageId = target.envelope.messageId;
    const deadline = Date.now() + input.timeoutMs;
    for (;;) {
      if (closing) throw new Error("Wait aborted");
      // Re-authorize on every round: a session closed or unshared mid-wait ends the wait.
      await requireSession(input.sessionId);
      let current: { state: string; [key: string]: unknown };
      try {
        current = await options.manager.communicationRequest(input.sessionId, "get_message_result", messageId, workspace) as typeof current;
      } catch {
        throw new Error("Session closed");
      }
      const base = { sessionId: input.sessionId, messageId };
      if (current.state === "done") {
        const done = current as unknown as { latestResult: unknown; limitation: string };
        return { status: "done", ...base, availability: "available", activeTurnId: null, latestResult: done.latestResult, limitation: done.limitation };
      }
      if (current.state === "rejected") return { status: "rejected", ...base, detail: current.detail };
      if (current.state === "unknown") return { status: "unknown", ...base, detail: current.detail === "Dispatch pending" && target.detail !== "Dispatch pending" ? target.detail : current.detail };
      if (current.state === "unknown_message") return { status: "unknown", ...base, detail: target.detail };
      if (Date.now() >= deadline) return { status: "pending", ...base };
      await sleep(Math.max(0, Math.min(pollMs, deadline - Date.now())), signal);
    }
  };
  const call = async (name: string, raw: unknown, signal: AbortSignal = new AbortController().signal): Promise<unknown> => {
    switch (name) {
      case "list_sessions": {
        z.object({}).strict().parse(raw);
        const sessions = (await tabs(true)).map(publicTab);
        // externalApproval is reported only when the switch is wired at all.
        const withApproval = (tab: (typeof sessions)[number]) => options.isExternalApprovalEnabled ? { ...tab, externalApproval: approvalOn(tab.sessionId) } : tab;
        if (!options.handleOf) return { sessions: sessions.map(withApproval) };
        return { sessions: sessions.map((tab) => { const handle = options.handleOf!(tab.sessionId); const row = withApproval(tab); return handle === undefined ? row : { ...row, handle }; }) };
      }
      case "list_pending_approvals": {
        const input = listApprovalsSchema.parse(raw);
        if (input.sessionId !== undefined) {
          const tab = await requireApprovalSession(input.sessionId);
          let page: { items: unknown[]; truncated: boolean };
          try { page = await approvalsOf(tab, APPROVAL_LIMIT); } catch { throw new Error("Session closed"); }
          return { approvals: page.items, truncated: page.truncated };
        }
        // Aggregate: only sessions whose access AND approval switches are both on; a failing tab is skipped.
        const approvals: unknown[] = [];
        let truncated = false;
        for (const tab of (await tabs(true)).filter((t) => approvalOn(t.sessionId))) {
          let page: { items: unknown[]; truncated: boolean };
          try { page = await approvalsOf(tab, APPROVAL_LIMIT - approvals.length); } catch { continue; }
          approvals.push(...page.items);
          if (page.truncated) { truncated = true; break; }
        }
        return { approvals, truncated };
      }
      case "answer_approval": {
        const input = answerApprovalSchema.parse(raw);
        const tab = await requireApprovalSession(input.sessionId);
        let answer: { result?: unknown; settledBy?: unknown } | undefined;
        try {
          answer = await options.manager.communicationRequest(input.sessionId, "answer_approval", { approvalId: input.approvalId, decision: input.decision }, tab.workspace) as typeof answer;
        } catch {
          throw new Error("Session closed");
        }
        const base = { sessionId: input.sessionId, approvalId: input.approvalId };
        switch (answer?.result) {
          case "answered": return { ...base, status: "answered", decision: input.decision };
          case "already_answered": return { ...base, status: "already_answered", settledBy: typeof answer.settledBy === "string" ? answer.settledBy : "unknown" };
          case "not_answerable": return { ...base, status: "not_answerable" };
          default: return { ...base, status: "not_found" };
        }
      }
      case "wait_for_result": {
        const input = waitSchema.parse(raw);
        // Session authorization FIRST: an unshared or unknown session never reveals whether a message exists.
        const tab = await requireSession(input.sessionId);
        const target = resolveWaitTarget(input);
        if (!target) throw new Error("Message unavailable");
        if (waiters.size >= MAX_WAITERS) throw new Error("Too many waiters");
        const controller = new AbortController();
        waiters.add(controller);
        const onRequestGone = () => controller.abort();
        signal.addEventListener("abort", onRequestGone, { once: true });
        try {
          return await waitForResult(input, target, tab.workspace, controller.signal);
        } finally {
          signal.removeEventListener("abort", onRequestGone);
          waiters.delete(controller);
        }
      }
      case "read_session_events": {
        const input = readEventsSchema.parse(raw);
        const tab = await requireSession(input.sessionId);
        if (!agentOpenedSessions.has(input.sessionId)) throw new Error("read_session_events not_agent_opened: only sessions opened through create_session expose their event stream");
        const polling = input.tail !== true && input.waitMs > 0;
        const controller = new AbortController();
        const onRequestGone = () => controller.abort();
        if (polling) {
          if (!eventReaders.has(input.sessionId) && eventReaders.size >= MAX_EVENT_READERS) throw new Error("Too many waiters");
          eventReaders.get(input.sessionId)?.abort();
          eventReaders.set(input.sessionId, controller);
          signal.addEventListener("abort", onRequestGone, { once: true });
        }
        const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error(closed ? "Session closed" : "read_session_events superseded: a newer read of this session replaced this wait")), { once: true }));
        aborted.catch(() => undefined);
        try {
          const page = await Promise.race([
            options.manager.communicationRequest(input.sessionId, "read_session_events", { cursor: input.cursor, tail: input.tail, waitMs: input.waitMs, limit: input.limit }, tab.workspace, { timeoutMs: input.waitMs + 5000 }) as Promise<{ events?: Array<{ type?: unknown }> } & Record<string, unknown>>,
            aborted,
          ]);
          const externalApproval = approvalOn(input.sessionId);
          const events = (page.events ?? []).map((event) => event.type === "approval_pending" ? { ...event, externalApproval } : event);
          return { ...page, sessionId: input.sessionId, events };
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("read_session_events")) throw error;
          if (error instanceof Error && error.message === "Session closed") throw error;
          // The host call outlived its deadline: say so instead of claiming the session closed.
          if (error instanceof Error && /time(d)? ?out/i.test(error.message)) throw new Error(`read_session_events timeout: ${error.message}`);
          throw new Error("Session closed");
        } finally {
          signal.removeEventListener("abort", onRequestGone);
          if (eventReaders.get(input.sessionId) === controller) eventReaders.delete(input.sessionId);
        }
      }
      case "list_session_options": {
        const input = listSessionOptionsSchema.parse(raw);
        const refuse = (code: string, text: string) => new Error(`list_session_options ${code}: ${text}`);
        if (!options.listSessionOptions) throw refuse("not_allowed", "the options catalog is unavailable");
        if (!isAbsolute(input.workspace)) throw refuse("folder_not_found", "workspace must be an absolute path");
        let resolved: string;
        try { resolved = await resolvePath(input.workspace); } catch { throw refuse("folder_not_found", "the folder does not exist"); }
        const enabled = options.isProjectEnabled ? options.isProjectEnabled(resolved) : true;
        if (!enabled || (restricted && !(await isAllowed(resolved)))) throw refuse("project_not_enabled", `the project ${resolved} is not enabled for agents ('Allow agents to open tasks here' is off)`);
        if (options.isFolderTrusted && !(await options.isFolderTrusted(resolved))) throw refuse("not_trusted", "the folder is not trusted in AnyCode");
        return options.listSessionOptions(resolved);
      }
      case "cancel_turn": {
        const input = sessionSchema.parse(raw); const tab = await requireSession(input.sessionId);
        let result: { cancelled?: unknown; reason?: unknown; turnId?: unknown } | undefined;
        try {
          result = await options.manager.communicationRequest(input.sessionId, "cancel_turn", undefined, tab.workspace) as typeof result;
        } catch {
          throw new Error("Session closed");
        }
        return {
          sessionId: input.sessionId,
          cancelled: result?.cancelled === true,
          ...(typeof result?.reason === "string" ? { reason: result.reason } : {}),
          ...(typeof result?.turnId === "string" ? { turnId: result.turnId } : {}),
        };
      }
      case "get_session_status": {
        const input = sessionSchema.parse(raw); const tab = await requireSession(input.sessionId);
        return resolveStatus(tab);
      }
      case "set_session_options": {
        const input = sessionOptionsSchema.parse(raw);
        const tab = await requireSession(input.sessionId);
        const outcome = await options.manager.communicationRequest(input.sessionId, name, { ...(input.effort !== undefined ? { effort: input.effort } : {}), ...(input.mode !== undefined ? { mode: input.mode } : {}), allowEscalation: options.isProjectEnabled?.(tab.projectRoot ?? tab.workspace) === true && options.isProjectEscalationAllowed?.(tab.projectRoot ?? tab.workspace) === true }, tab.workspace) as { ok: boolean; result?: string; status?: unknown; reason?: string; detail?: string };
        if (!outcome?.ok) throw new Error(`set_session_options ${outcome?.reason ?? "not_ready"}: ${outcome?.detail ?? "session unavailable"}`);
        return { sessionId: input.sessionId, result: outcome.result, status: outcome.status };
      }
      case "get_session_result": {
        const input = sessionSchema.parse(raw); const tab = await requireSession(input.sessionId);
        const result = await options.manager.communicationRequest(input.sessionId, name, undefined, tab.workspace);
        // The result tool promises text and turn identity only: keep the internal activity cache out.
        const { activityState: _state, activitySnapshot: _snapshot, ...identity } = tab;
        return { ...identity, ...(result as object) };
      }
      case "send_message": {
        return sendMessage(parseOr(messageSchema, raw, 'send_message expects sessionId, payload (1..32000 chars) and mode ("next_turn" or "steer"); optional: kind, correlationId, replyTo, idempotencyKey'), signal);
      }
      case "list_agent_projects": {
        z.object({}).strict().parse(raw);
        // The list must match exactly what `create_session` will accept: rows
        // outside the Sessions API folders list are filtered out through the
        // same `isAllowed` gate (which retries missing entries), so /projects
        // never advertises a folder the create would refuse and never
        // discloses paths outside the configured share scope.
        const projects: Array<{ workspace: string }> = [];
        for (const key of options.listAgentProjects?.() ?? []) {
          if (!restricted || await isAllowed(key)) projects.push({ workspace: key });
        }
        return { projects };
      }
      case "close_session": {
        const input = sessionSchema.parse(raw);
        if (!options.closeSessionByAgent) throw closeRefusal("not_allowed");
        try { await requireSession(input.sessionId); } catch { throw closeRefusal("not_found"); }
        let outcome: CloseSessionOutcome;
        try { outcome = await options.closeSessionByAgent(input.sessionId); }
        catch { throw closeRefusal("not_allowed"); }
        if (!outcome.ok) throw closeRefusal(outcome.reason);
        // Main already removes it from the shared Set. Keep fallback server-local
        // bookkeeping consistent when an embedder supplies its own close hook.
        agentOpenedSessions.delete(input.sessionId);
        return { sessionId: input.sessionId, closed: true };
      }
      case "create_session": {
        const input = parseOr(createSessionSchema, raw, "create_session expects workspace (absolute path); optional: engine (core|codex|claude), model, effort, account (Codex profile id or label), handle, firstMessage (1..32000 chars)");
        if (!options.createSessionByAgent) throw createRefusal("not_allowed");
        const createByAgent = options.createSessionByAgent;
        if (!isAbsolute(input.workspace)) throw createRefusal("folder_not_found");
        let resolved: string;
        try { resolved = await resolvePath(input.workspace); } catch { throw createRefusal("folder_not_found"); }
        if (restricted && !(await isAllowed(resolved))) throw createRefusal("not_allowed");
        if (options.isProjectEnabled && !options.isProjectEnabled(resolved)) throw createRefusal("project_not_enabled", resolved);
        const create = async () => {
          let created: CreateSessionOutcome;
          try {
            created = await createByAgent({ workspace: resolved, ...(input.engine ? { engine: input.engine } : {}), ...(input.model ? { model: input.model } : {}), ...(input.effort !== undefined ? { effort: input.effort } : {}), ...(input.mode !== undefined ? { mode: input.mode } : {}), ...(input.fast !== undefined ? { fast: input.fast } : {}), ...(input.account !== undefined ? { account: input.account } : {}), ...(input.handle !== undefined ? { handle: input.handle } : {}) });
          } catch { throw createRefusal("not_ready"); }
          return created;
        };
        const outcome = await (options.creatorOwnsAdmission !== false ? create() : admission.run(create));
        if (!outcome.ok) throw createRefusal(outcome.reason, outcome.detail);
        let messageId: string | undefined;
        if (input.firstMessage !== undefined) {
          // (review F1): the new tab must be INSIDE the folders list for firstMessage
          // (its delivery rides list_sessions' requireSession). A tab outside the list can appear
          // when the creator lands it on another workspace; waiting the full readiness timeout and
          // then omitting messageId would silently drop the message. Refuse up front instead — the
          // tab exists, so the error names its ids rather than hiding them.
          const tabWorkspace = options.manager.listTabs().find((t) => t.sessionId === outcome.sessionId)?.workspace;
          if (tabWorkspace !== undefined) {
            let landed: string;
            try { landed = await resolvePath(tabWorkspace); } catch { landed = tabWorkspace; }
            if (restricted && !(await isAllowed(landed))) {
              throw new Error(`create_session not_allowed: the new session opened in a workspace excluded by the Sessions API configuration, so firstMessage cannot be delivered; the tab exists — sessionId ${outcome.sessionId}, tabId ${outcome.tabId}`);
            }
          }
          const deadline = Date.now() + (options.readyTimeoutMs ?? 10_000);
          const step = options.readyPollMs ?? 250;
          for (;;) {
            if (closing || signal.aborted) throw new Error(`create_session firstMessage delivery aborted; sessionId ${outcome.sessionId}, tabId ${outcome.tabId}`);
            let ready = false;
            try { await options.manager.communicationRequest(outcome.sessionId, "get_session_status", undefined, resolved); ready = true; }
            catch { /* host still booting */ }
            if (ready) {
              // A refusal here (for example the project was switched off while the tab opened) must still
              // name the tab: it exists and the caller needs its ids to find or close it.
              const delivery = await sendMessage({ sessionId: outcome.sessionId, payload: input.firstMessage, mode: "next_turn", kind: "agent_message" })
                .catch((error: unknown) => { throw new Error(`${error instanceof Error ? error.message : "create_session firstMessage delivery failed"}; the tab exists — sessionId ${outcome.sessionId}, tabId ${outcome.tabId}`); });
              if (delivery.state !== "queued" && delivery.state !== "acknowledged") throw new Error(`create_session firstMessage delivery failed: ${delivery.detail ?? delivery.state}; sessionId ${outcome.sessionId}, tabId ${outcome.tabId}`);
              messageId = delivery.envelope.messageId;
              break;
            }
            if (Date.now() >= deadline) throw new Error(`create_session not_ready: firstMessage not delivered; sessionId ${outcome.sessionId}, tabId ${outcome.tabId}`);
            await sleep(step, signal).catch(() => {});
          }
        }
        return { sessionId: outcome.sessionId, tabId: outcome.tabId, ...(outcome.handle !== undefined ? { handle: outcome.handle } : {}), ...(messageId !== undefined ? { messageId } : {}) };
      }
      case "get_message_status": {
        const { messageId } = statusSchema.parse(raw); const record = messages.get(messageId);
        if (!record) throw new Error("Message unavailable");
        if (options.isSessionExposed && !options.isSessionExposed(record.envelope.recipientSessionId)) throw new Error("Message unavailable");
        // Records saved before the project root was stored name only the workspace, which for a worktree
        // is not the project: a live session resolves to its current project, a closed one keeps the workspace.
        const recordLive = options.manager.listTabs().find((t) => t.sessionId === record.envelope.recipientSessionId);
        const recordProject = record.projectRoot ?? (recordLive !== undefined ? recordLive.projectRoot ?? recordLive.workspace : record.workspace);
        if (recordProject && options.isProjectEnabled && !options.isProjectEnabled(recordProject)) throw new Error(`project_not_enabled: the project ${recordProject} is not enabled for agents ('Allow agents to open tasks here' is off)`);
        if (record.workspace) { if (restricted && !(await isAllowed(record.workspace))) throw new Error("Message outside authorized workspace"); }
        else await requireSession(record.envelope.recipientSessionId);
        if (!await markLostGeneration(record)) {
          try {
            const tab = await requireSession(record.envelope.recipientSessionId);
            const wasQueued = record.state === "queued";
            const current = await options.manager.communicationRequest(record.envelope.recipientSessionId, name, messageId, tab.workspace) as AgentDelivery | undefined;
            if ((!wasQueued || record.state === "queued") && !await markLostGeneration(record) && current && current.detail !== "Dispatch pending") { applyDeliveryUpdate(record, current); await persist(); }
          } catch { await markLostGeneration(record); }
        }
        return record;
      }
      default: throw new Error("Unknown tool");
    }
  };
  const http = createServer(async (req, res) => {
    const deny = (status: number) => { res.writeHead(status); res.end(); };
    // Browser origins are deliberately disallowed, including localhost browser apps.
    if (req.headers.origin || req.url !== "/mcp" || !req.headers.host?.match(/^127\.0\.0\.1:\d+$/)) { deny(403); return; }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { deny(401); return; }
    if (req.method !== "POST") { deny(405); return; }
    let size = 0; const chunks: Buffer[] = [];
    const requestGone = new AbortController();
    try {
      for await (const chunk of req) { size += chunk.length; if (size > 65536) { deny(413); return; } chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const server = new Server({ name: "anycode-communication", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        try { return { content: [{ type: "text" as const, text: JSON.stringify(await call(request.params.name, request.params.arguments ?? {}, requestGone.signal)) }] }; }
        catch (error) { return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Communication request failed" }] }; }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { requestGone.abort(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch { if (!res.headersSent) deny(400); else res.end(); }
  });
  http.requestTimeout = 30000;
  try { await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(config.port, "127.0.0.1", resolve); }); }
  catch (error) { if (!options.getBroker) await broker.dispose(); throw error; }
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Communication listener unavailable");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  /** Exactly what a client needs to reach THIS server; rewritten verbatim whenever the file has to be restored. */
  const discoveryText = JSON.stringify({ url, token, workspaces: [...allowed] });
  // A start publishes unconditionally — the newest start owns the path. Only the
  // heal tick below checks ownership before it restores, and only a shutdown
  // removes a record that still carries this server's token.
  try { await writePrivateFile(discoveryFile, discoveryText); }
  catch (error) { http.closeAllConnections(); http.close(); if (!options.getBroker) await broker.dispose(); throw error; }
  const stopObserving = broker.observe({ tabs, requireSession });
  let closed = false;
  /**
   * Discovery-file self-heal. The file is what every MCP client reads to find
   * this server, and nothing but a start wrote it — so one deleted or
   * overwritten file left every client refused until the next restart.
   *
   * One read per tick (no separate stat) decides:
   *  - the record is exactly what we published — our token AND our full URL,
   *    path and query included — → healthy, nothing to do;
   *  - the file is gone, unparsable, or carries no usable AnyCode endpoint
   *    (`parseLocalEndpoint`) → restore our record;
   *  - the record still belongs to this server — our token on any URL, or any
   *    token on our own listener (host/port) → restore without probing;
   *  - a foreign record on another numeric loopback endpoint → probe it: alive
   *    means another live server owns the path (one warning line, no token, no
   *    takeover), dead means restore.
   *
   * Ownership is re-checked at the moment of the change: the temporary file is
   * prepared first, and the final snapshot comparison, the close check and the
   * atomic rename then run in ONE synchronous section, so a record another
   * instance published while we probed or prepared is never overwritten and
   * close() can never start between the check and the publish. There are no
   * cross-process locks: a START still publishes unconditionally (the newest
   * start wins), and a shutdown removes only a record that still carries our
   * token, re-read immediately before the unlink.
   *
   * Nothing is published once close() has begun; a cancelled restore removes its
   * temporary file, close() aborts an in-flight probe, waits for the tick (so no
   * temporary file outlives it) and returns the same promise on repeated calls.
   */
  const ownEndpoint: LocalEndpoint = { host: "127.0.0.1", port: address.port };
  const probe = options.probeDiscoveryEndpoint ?? probeLocalEndpoint;
  const prepareRestore = options.prepareDiscoveryRestore ?? ((temporary: string, text: string) => writeFile(temporary, text, { mode: 0o600, flag: "wx" }));
  const probeAbort = new AbortController();
  let lastReport: string | undefined;
  const report = (key: string, message: string) => {
    if (lastReport === key) return;
    lastReport = key;
    options.warn?.(message);
  };
  const sameEndpoint = (a: LocalEndpoint, b: LocalEndpoint) => a.host === b.host && a.port === b.port;
  /** Publishes our record over `snapshot`, unless the file changed meanwhile or we started closing. */
  const publish = async (snapshot: string | undefined): Promise<void> => {
    if (closed || closing) return;
    const temporary = `${discoveryFile}.${randomUUID()}.tmp`;
    try {
      // Prepare first: the window in which another instance may publish is
      // everything up to the synchronous section below.
      await prepareRestore(temporary, discoveryText);
      // Final ownership + close check AND the atomic publish in ONE synchronous
      // section: no await between them, so neither a competing publish nor the
      // start of close() can slip in after the check.
      if (closed || closing) return;
      let current: string | undefined;
      try { current = readFileSync(discoveryFile, "utf8"); } catch { current = undefined; }
      if (current !== snapshot) return; // another instance published meanwhile: its record wins this tick
      renameSync(temporary, discoveryFile);
    } finally {
      await rm(temporary, { force: true }); // a cancelled write's leftover (a published temp no longer exists)
    }
    report("restored", `[main] Sessions API: rewrote its discovery file ${discoveryFile}`);
  };
  const healDiscoveryFile = async (): Promise<void> => {
    let snapshot: string | undefined;
    try { snapshot = await readFile(discoveryFile, "utf8"); } catch { snapshot = undefined; }
    if (closed || closing) return;
    if (snapshot === undefined) { await publish(snapshot); return; } // the file is gone
    let record: { token?: string; url?: string; endpoint?: LocalEndpoint } = {};
    try {
      const parsed = JSON.parse(snapshot) as { token?: unknown; url?: unknown } | null;
      record = {
        token: typeof parsed?.token === "string" ? parsed.token : undefined,
        url: typeof parsed?.url === "string" ? parsed.url : undefined,
        endpoint: parseLocalEndpoint(parsed?.url),
      };
    } catch { /* unparsable content: no client can reach any server through it */ }
    // Healthy: our token on exactly the URL we published (path and query included —
    // this server answers `/mcp` only). Anything else that is still ours — our
    // token, or any token on our own listener — is restored without probing.
    if (record.token === token && record.url === url) { lastReport = undefined; return; }
    if (record.token === token || (record.endpoint !== undefined && sameEndpoint(record.endpoint, ownEndpoint))) { await publish(snapshot); return; }
    if (record.endpoint === undefined) { await publish(snapshot); return; } // not an AnyCode local endpoint
    let alive = true;
    try { alive = await probe(record.endpoint, DISCOVERY_PROBE_TIMEOUT_MS, probeAbort.signal); } catch { alive = false; }
    if (closed || closing) return;
    if (alive) {
      report("foreign-live", `[main] Sessions API: the discovery file ${discoveryFile} is held by another running server at ${record.endpoint.host}:${record.endpoint.port}; leaving it untouched`);
      return;
    }
    await publish(snapshot);
  };
  let healInFlight: Promise<void> | undefined;
  const healTimer = setInterval(() => {
    if (closed || closing || healInFlight) return;
    healInFlight = healDiscoveryFile().catch(() => { /* keep serving; the next tick retries */ }).finally(() => { healInFlight = undefined; });
  }, options.discoveryHealIntervalMs ?? DISCOVERY_HEAL_INTERVAL_MS);
  healTimer.unref();
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => (closePromise ??= (async () => {
    closed = true;
    closing = true;
    clearInterval(healTimer);
    probeAbort.abort(); // a parked probe resolves now instead of holding close() for up to a second
    await healInFlight; // a tick that already passed its last check finishes before we read and remove
    for (const waiter of waiters) waiter.abort();
    for (const reader of eventReaders.values()) reader.abort();
    stopObserving();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    if (!options.getBroker) await broker.dispose(); else await ledger.flush();
    // Remove only a record that is still ours: the final read and the unlink run in ONE
    // synchronous section, exactly like a restore's publish, so nothing can publish in between.
    try {
      const current = JSON.parse(readFileSync(discoveryFile, "utf8")) as { token?: unknown };
      if (current.token === token) unlinkSync(discoveryFile);
    } catch { /* ENOENT: already removed; anything else: the record is not ours to remove, and a shutdown never fails over it */ }
  })());
  return { url, discoveryFile, close };
}
