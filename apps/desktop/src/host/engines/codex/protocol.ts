/**
 * Narrow JSON-RPC vocabulary pinned to W0 evidence from codex-cli 0.144.1.
 * This is intentionally transport-only: no approval acceptance, model override,
 * or event-to-AgentEvent translation is implied by these shapes.
 */

export const SUPPORTED_CODEX_VERSION = "<0.178.0";

export interface CodexVersion {
  major: number;
  minor: number;
  patch: number;
}

export class EngineVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineVersionError";
  }
}

/** W0 observed exact preflight shape: `codex-cli 0.144.1`. */
export function parseCodexVersion(output: string): CodexVersion | null {
  const match = /^codex-cli (\d+)\.(\d+)\.(\d+)\s*$/.exec(output);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * Exclusive ceiling, PARSED from `SUPPORTED_CODEX_VERSION` rather than
 * restated. The predicate used to be hardcoded (`minor === 144`) while the
 * constant above was a display string only: the two could disagree silently,
 * and widening the string alone would have advertised a version the code
 * still refused. One edit now moves both.
 *
 * (owner decision, 2026-08-29): dropped the FLOOR that used to pair
 * with this ceiling. Support is no longer a closed range ("island") — any
 * codex-cli build below the ceiling is accepted by version number, however
 * old. The ceiling itself stays because it is a real measurement: real
 * 0.152.1, 0.153.4 and 0.154.0 binaries were unpacked and their app-server
 * schemas compared against the pinned contract (`contract/README.md`), so
 * 0.160.0 also passed the real contract and live GUI smoke on 2026-10-03;
 * 0.161.0 passed the same real-contract check and live GUI smoke on 2026-10-08,
 * 0.162.0 on 2026-10-09, 0.164.0 on 2026-10-24 (0.163.x by contract diff only);
 * 0.165.0 through 0.168.0 passed the real-contract check (live smoke
 * pending for 0.165.0 through 0.167.0, not run for 0.168.0), and 0.169.0
 * passed it too with a live GUI smoke of 5/10, then 10/10 twice (see the README);
 * 0.170.0 passed the real contract and live GUI smoke 10/10 on 2026-11-18.
 * 0.171.0 passed both on 2026-11-20, and 0.172.0 on 2026-11-24.
 * 0.173.0 through 0.177.3 passed real contract checks; 0.177.3 passed the
 * live GUI smoke 10/10 on 2026-12-12. A
 * build old enough to actually lack the consumed wire shapes fails on its own
 * later — an unparseable/missing response at whichever call first needs the
 * missing shape — rather than being preemptively refused here by version
 * number alone.
 */
const SUPPORTED_CEILING = parseSupportedCeiling(SUPPORTED_CODEX_VERSION);

function parseSupportedCeiling(range: string): CodexVersion {
  const match = /^<(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (match === null) throw new Error(`unsupported SUPPORTED_CODEX_VERSION form: ${range}`);
  const [, a, b, c] = match;
  return { major: Number(a), minor: Number(b), patch: Number(c) };
}

function compareCodexVersions(left: CodexVersion, right: CodexVersion): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function isSupportedCodexVersion(version: CodexVersion): boolean {
  return compareCodexVersions(version, SUPPORTED_CEILING) < 0;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export interface JsonRpcServerRequest extends JsonRpcNotification {
  id: number | string;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  id: number | string;
  result?: unknown;
  error?: JsonRpcError;
}

export interface InitializeParams {
  clientInfo: { name: string; version: string; title?: string };
  capabilities?: { experimentalApi?: boolean };
}

/** Observed W0 initialize response; it has no protocol-version field. */
export interface InitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

export interface ThreadStartResult {
  thread: { id: string };
  model: string;
  approvalPolicy: string;
}

/** W0 observed command approval; W1 additionally evidenced decline/cancel (L1/L2). */
export const OBSERVED_COMMAND_APPROVAL_METHOD = "item/commandExecution/requestApproval";
/** W0 observed this file-change approval request; W1 evidenced decline for it too (L1). */
export const OBSERVED_FILE_CHANGE_APPROVAL_METHOD = "item/fileChange/requestApproval";

/**
 * Windows sandbox is its own protocol family — a
 * SEPARATE set of wire methods from the sandbox POLICY fields the thread
 * params already carry. Probe-only: `windowsSandbox/readiness` is sent on
 * win32 boot and its status decoded; `windowsSandbox/setupStart` is
 * deliberately NEVER sent (auto-setup is an owner decision that waits for
 * the live Windows measurement).
 */
export const WINDOWS_SANDBOX_READINESS_METHOD = "windowsSandbox/readiness";
/**
 * Setup-completed notification; passively observed, never requested. AnyCode
 * never starts a setup, so this can only echo an out-of-band one.
 */
export const WINDOWS_SANDBOX_SETUP_COMPLETED_METHOD = "windowsSandbox/setupCompleted";
export type WindowsSandboxReadinessStatus = "ready" | "notConfigured" | "updateRequired";
/**
 * Decoder for the readiness result (`v2/WindowsSandboxReadinessResponse`):
 * unknown shapes degrade to `undefined`, never throw — an old binary that
 * predates the method answers with an arbitrary shape and must not crash boot.
 */
export function decodeWindowsSandboxReadiness(result: unknown): WindowsSandboxReadinessStatus | undefined {
  const status = (result as { status?: unknown } | null)?.status;
  return status === "ready" || status === "notConfigured" || status === "updateRequired" ? status : undefined;
}

/**
 * The only approval decisions AnyCode ever sends (live-evidenced, cut §2(c)):
 *
 *  - `accept`  — user allowed the request.
 *  - `decline` — user denied it. The server accepts `decline` for BOTH approval
 *    families and continues the turn to a normal `completed` (L1), and it does
 *    so even when `decline` is absent from that request's `availableDecisions`.
 *    No `availableDecisions` intersection/fallback logic exists, deliberately.
 *  - `cancel`  — the user pressed Stop while an approval was parked: denies the
 *    request AND interrupts the turn (L2). Never sent for a plain deny.
 *
 * `acceptForSession` and the execpolicy/network amendments are never sent
 * automatically (residual, cut §8).
 */
export type CodexApprovalDecision = "accept" | "decline" | "cancel";

/** Safe default for an unhandled server request: JSON-RPC error, never an allow. */
export const UNHANDLED_SERVER_REQUEST_ERROR: JsonRpcError = {
  code: -32001,
  message: "AnyCode Codex transport has no handler for this server request",
};

export const CODEX_THREAD_COMPACT_START_METHOD = "thread/compact/start";
export interface ThreadCompactStartParams { threadId: string }
export type ThreadCompactStartResponse = Record<string, never>;
