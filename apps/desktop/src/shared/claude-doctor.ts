/**
 * Result shape of a bounded "claude doctor" run (SLICE-CC A3, cut §1.2 mirror
 * of shared/codex-doctor.ts): a one-shot probe (spawn -> control-protocol
 * `initialize` handshake -> EOF, no user turn ever sent) that answers "is a
 * working, signed-in, version-compatible Claude Code CLI reachable at this
 * binary path". Produced by main/claude-doctor.ts, consumed by main/claude-ipc.ts
 * and renderer/src/components/ClaudeEnginePane.tsx — VALUE-ONLY module, zero
 * runtime imports, so it is safe to import from main/**, host/** (from CC-B
 * onward), and the renderer bundle.
 *
 * CUSTODY (cut §0.2 invariant 2, tighter than Codex's own report): the
 * `initialize` control-response carries `account.email`/`account.organization`/
 * `account.subscriptionType` live, un-gated by `--setting-sources` (W0 probe
 * #2, `w0-13-authprobe-signedin.jsonl`) — NONE of that may ever reach this
 * type. `ClaudeDoctorReport` adds only an opaque identity digest and sanitized model
 * choices to status/version/error. Raw account fields remain in main memory.
 */

import type { EngineModelChoice } from "./protocol.js";

export interface ClaudeModelCache {
  identity: string;
  models: EngineModelChoice[];
}

/**
 * Status-machine states for the Settings Claude card. `not_installed`/
 * `update_required` are binary-level (profile-independent); `signed_out`/
 * `ready` are the AnyCode default-profile's auth-probe verdict (cut §0.3-7:
 * multi-profile UI is CC-E, so CC-A only ever diagnoses one profile).
 */
export type ClaudeDoctorStatus = "not_installed" | "update_required" | "signed_out" | "ready" | "error";

/**
 * Result of one bounded doctor run. `error` carries a human-readable,
 * credential-free diagnostic — the doctor never persists or logs a token,
 * email, or subscription tier (sentinel-leak PoC, cut §1.2 DoD-4). When a
 * failed `--version` run contributes the CLI's own last stderr line as the
 * cause, it is redacted STRUCTURALLY before it reaches this field: any
 * `key=value` / `"key": value` pair whose key reads secret is removed whatever
 * the value looks like, and well-known token shapes, long opaque runs and
 * e-mail addresses are masked too; the text is then bounded.
 */
export interface ClaudeDoctorReport {
  /** Opaque account + trusted CLI/version digest; never raw account fields. */
  catalogIdentity?: string;
  models?: EngineModelChoice[];
  /** The configured default, when initialize confirms the alias belongs to this catalog. */
  configuredModel?: string;
  status: ClaudeDoctorStatus;
  version?: string;
  error?: string;
  /**
   * Present when the refusal came from the binary-trust gate:
   * `binaryPath` is the gate's RESOLVED path — the file execve reads — and is
   * the path a grant pins (D-S4-14); present only for CONSENTABLE refusals
   * (D-S4-13); never present for a missing path (D-S4-18). The consent card
   * renders from THIS, never from string-matching `error`. Never persisted —
   * lastCheck projections carry status/version/at only.
   */
  trustRefusal?: { binaryPath: string; reason: string; staleConsent: boolean };
}
