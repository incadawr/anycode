import { CHILD_WORKTREE_CHANNEL, type ChildWorktreeRequest, type ChildWorktreeView } from "../shared/child-worktree-view.js";
import { AGENT_MESSAGE_LOOKUP_CHANNEL, AGENT_MESSAGE_FOCUS_CHANNEL, type AgentMessageLinksBridge } from "../shared/agent-message-links.js";
/**

 * concerns:
 *
 * 1. Port/host-exited forwarding (unchanged MVP mechanism): contextBridge cannot
 *    carry a MessagePort, so the documented Electron pattern is to receive it on
 *    the classic ipcRenderer channel and re-post it via window.postMessage with
 *    the transferred ports; the renderer picks it up from MessageEvent.ports.
 *    Both envelopes now carry a { tabId } routing key (§3.1); the port envelope
 *    also carries { workspace }. Preload re-stamps the `type` and re-posts.
 *
 * 2. Tab control-plane invoke-API (Phase-2 §3.2, NEW): the FIRST contextBridge
 *    surface — `window.anycode` with three thin ipcRenderer.invoke wrappers over

 *    no secrets, no arbitrary channels cross the bridge — only these three.
 *
 * Sandboxed CJS build — nothing else belongs here.
 */
import { SESSION_PEER_VIEW_CHANNEL, SESSION_PEER_SET_CHANNEL, type SessionPeerBridge } from "../shared/session-peer-view.js";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { isRendererUrl } from "../main/main-navigation.js";
import { ACCOUNT_SOURCES_BIND_CHANNEL, ACCOUNT_SOURCES_CATALOG_CHANGED_CHANNEL, ACCOUNT_SOURCES_CHANGED_CHANNEL, ACCOUNT_SOURCES_GET_CHANNEL, ACCOUNT_SOURCES_PREVIEW_CHANNEL, ACCOUNT_SOURCES_REFRESH_CHANNEL, ACCOUNT_SOURCES_RESET_CHANNEL, ACCOUNT_SOURCES_UNBIND_CHANNEL, type AccountSourceKey, type AccountSourcePreviewResult, type AccountSourcesSnapshot, type AccountSourceCandidateView } from "../shared/account-sources.js";
import { TAB_CLOSED_ENVELOPE_TYPE, HOST_EXITED_ENVELOPE_TYPE, PORT_ENVELOPE_TYPE, type PortEnvelope } from "../shared/envelopes.js";
import {
  MCP_CONFIG_DELETE_CHANNEL,
  MCP_CONFIG_GET_CHANNEL,
  MCP_CONFIG_OPEN_FILE_CHANNEL,
  type McpConfigOpenFileRequest,
  type McpConfigOpenFileResult,
  MCP_CONFIG_PROMOTE_COMPAT_CHANNEL,
  MCP_CONFIG_SET_ENABLED_CHANNEL,
  MCP_CONFIG_UPSERT_CHANNEL,
  MCP_IMPORT_APPLY_CHANNEL,
  MCP_IMPORT_SCAN_CHANNEL,
} from "../shared/mcp-config.js";
// Settings → Language servers channels (same thin-wrapper rule
// as mcpConfig above; main owns zod validation + path custody in
// main/lsp-config-ipc.ts).
import {
  COMMUNICATION_AGENT_PROJECTS_ESCALATION_CHANNEL,
  COMMUNICATION_AGENT_PROJECTS_GET_CHANNEL,
  COMMUNICATION_AGENT_PROJECTS_LIST_CHANNEL,
  COMMUNICATION_AGENT_PROJECTS_OFF_CHANNEL,
  COMMUNICATION_AGENT_PROJECTS_SET_CHANNEL,
  COMMUNICATION_COPY_CONFIG_CHANNEL,
  COMMUNICATION_GET_CHANNEL,
  COMMUNICATION_REGENERATE_TOKEN_CHANNEL,
  COMMUNICATION_SET_DEFAULT_ACCESS_CHANNEL,
  COMMUNICATION_SET_AGENT_TASK_APPROVALS_CHANNEL,
  COMMUNICATION_SET_ENABLED_CHANNEL,
  COMMUNICATION_SET_PORT_CHANNEL,
  COMMUNICATION_SET_SESSION_ACCESS_CHANNEL,
  COMMUNICATION_SET_SESSION_APPROVALS_CHANNEL,
  COMMUNICATION_SET_SESSION_HANDLE_CHANNEL,
  type CommunicationCopyClient,
  type CommunicationCopyConfigResult,
  type AgentProjectsGetResult,
  type AgentProjectsListResult,
  type CommunicationGetResult,
  type CommunicationHandleResult,
  type CommunicationMutationResult,
  type CommunicationRegenerateResult,
} from "../shared/communication-config.js";
import { SCOPE_WORKSPACES_LIST_CHANNEL, SCOPE_WORKSPACES_RESOLVE_CHANNEL, type ScopeWorkspacesListResult } from "../shared/scope-workspaces.js";
import { PATH_ROOTS_CHANNEL, type PathRootsResult } from "../shared/path-roots.js";
import type { CodexContinueResult, CodexTabAccountResult } from "../shared/codex-account.js";
import {
  BROWSER_ACCESS_CHANGED_CHANNEL,
  BROWSER_ACCESS_GET_CHANNEL,
  BROWSER_ACCESS_SET_CHANNEL,
  type BrowserAccessChangedPayload,
  type BrowserAccessGetResult,
  type BrowserAccessSetResult,
} from "../shared/browser-access.js";
import {
  LSP_CATALOG_STATUS_CHANNEL,
  LSP_CUSTOM_UPSERT_CHANNEL,
  LSP_DISABLE_CHANNEL,
  LSP_ENABLE_CHANNEL,
} from "../shared/lsp-config.js";
import type {
  LspCatalogStatusRequest,
  LspConfigStatus,
  LspCustomUpsertRequest,
  LspDisableRequest,
  LspEnableRequest,
  LspMutationResult,
} from "../shared/lsp-config.js";
import {
  SKILLS_CREATE_CHANNEL,
  SKILLS_DELETE_CHANNEL,
  SKILLS_IMPORT_APPLY_CHANNEL,
  SKILLS_IMPORT_SCAN_CHANNEL,
  SKILLS_LIST_CHANNEL,
  SKILLS_REVEAL_CHANNEL,
  SKILLS_SET_ENABLED_CHANNEL,
} from "../shared/skills-config.js";
import {
  SUBAGENTS_CREATE_CHANNEL,
  SUBAGENTS_DELETE_CHANNEL,
  SUBAGENTS_LIST_CHANNEL,
  SUBAGENTS_PREVIEW_CHANNEL,
  SUBAGENTS_READ_CHANNEL,
  SUBAGENTS_REVEAL_CHANNEL,
  SUBAGENTS_SAVE_CHANNEL,
} from "../shared/subagents-config.js";
import {
  PLUGINS_APPROVE_MCP_CHANNEL,
  PLUGINS_APPROVE_SERVICES_CHANNEL,
  PLUGINS_SERVICES_CHANNEL,
  PLUGINS_SERVICE_LOGS_CHANNEL,
  PLUGINS_SERVICE_OPEN_CHANNEL,
  PLUGINS_SERVICE_RESTART_CHANNEL,
  PLUGINS_CHANGED_CHANNEL,
  PLUGINS_CHECK_UPDATES_CHANNEL,
  PLUGINS_INSTALL_COMMIT_CHANNEL,
  PLUGINS_INSTALL_PREPARE_CHANNEL,
  PLUGINS_LIST_CHANNEL,
  PLUGINS_REMOVE_CHANNEL,
  PLUGINS_REVEAL_CHANNEL,
  PLUGINS_ROLLBACK_CHANNEL,
  PLUGINS_SET_AUTO_UPDATE_CHANNEL,
  PLUGINS_SET_ENABLED_CHANNEL,
  PLUGINS_SET_PINNED_CHANNEL,
  PLUGINS_UPDATE_CHANNEL,
  type PluginInstallPrepareResult,
  type PluginInstallSource,
  type PluginsChangedReason,
  type PluginsMutationResult,
  type PluginsSnapshot,
  type PluginsListRequest,
  type PluginServiceView,
} from "../shared/plugins-config.js";
import type {
  McpConfigDeleteRequest,
  McpConfigGetRequest,
  McpConfigMutationResult,
  McpConfigPromoteCompatRequest,
  McpConfigSetEnabledRequest,
  McpConfigSnapshot,
  McpConfigUpsertRequest,
  McpImportApplyRequest,
  McpImportApplyResult,
  McpImportScanRequest,
  McpImportScanResult,
} from "../shared/mcp-config.js";
import { ENGINES_LIST_CHANNEL, type AvailableEngines } from "../shared/tabs.js";
import {
  MCP_SECRETS_LIST_CHANNEL,
  MCP_SECRET_DELETE_CHANNEL,
  MCP_SECRET_SET_CHANNEL,
  type McpSecretMutationResult,
  type McpSecretsListResult,
} from "../shared/mcp-secrets.js";
import type { CodexDoctorReport } from "../shared/codex-doctor.js";
import type { ClaudeDoctorReport } from "../shared/claude-doctor.js";
import type {
  SkillsCreateRequest,
  SkillsDeleteRequest,
  SkillsImportApplyRequest,
  SkillsImportApplyResult,
  SkillsImportScanRequest,
  SkillsImportScanResult,
  SkillsListRequest,
  SkillsMutationResult,
  SkillsRevealRequest,
  SkillsRevealResult,
  SkillsSetEnabledRequest,
  SkillsSnapshot,
} from "../shared/skills-config.js";
import type {
  SubagentReadResult,
  SubagentsCreateRequest,
  SubagentsDeleteRequest,
  SubagentsListRequest,
  SubagentsMutationResult,
  SubagentsPreviewRequest,
  SubagentsPreviewResult,
  SubagentsReadRequest,
  SubagentsRevealRequest,
  SubagentsRevealResult,
  SubagentsSaveRequest,
  SubagentsSnapshot,
} from "../shared/subagents-config.js";
import {
  PROFILE_REVEAL_DIR_CHANNEL,
  PROFILE_STATS_CACHED_CHANNEL,
  PROFILE_STATS_GET_CHANNEL,
  PROFILE_STATS_REBUILD_CHANNEL,
  PROFILE_TELEMETRY_SET_CHANNEL,
} from "../shared/profile-config.js";
import type {
  ProfileRevealDirResult,
  ProfileStatsCachedResult,
  ProfileStatsResult,
  ProfileTelemetrySetRequest,
  ProfileTelemetrySetResult,
} from "../shared/profile-config.js";
import { TERMINAL_PORT_ENVELOPE_TYPE, type TerminalPortEnvelope } from "../shared/terminal.js";
import {
  PROXY_CHECK_CHANNEL,
  PROXY_PROFILE_DELETE_CHANNEL,
  PROXY_PROFILE_UPSERT_CHANNEL,
  PROXY_REF_SET_CHANNEL,
} from "../shared/proxy.js";
import type {
  ProxyCheckRequest,
  ProxyCheckResult,
  ProxyProfileDeleteRequest,
  ProxyProfileDeleteResult,
  ProxyProfileUpsertRequest,
  ProxyRefSetRequest,
} from "../shared/proxy.js";
import { RECOGNIZER_PROBE_CHANNEL, RECOGNIZER_SET_CHANNEL } from "../shared/recognizer.js";
// GitHub #18: Environment menu -> "Export diagnostics…". The only value that
// crosses this bridge is the session id whose tree is exported; main builds,
// anonymises and saves the bundle.
import {
  DIAGNOSTICS_PREVIEW_CHANNEL,
  DIAGNOSTICS_SAVE_CHANNEL,
  type DiagnosticsExportRequest,
  type DiagnosticsPreviewResult,
  type DiagnosticsSaveResult,
} from "../shared/diagnostics.js";
import {
  WORKSPACE_TRUST_DECIDE_CHANNEL,
  WORKSPACE_TRUST_FORGET_CHANNEL,
  WORKSPACE_TRUST_LIST_CHANNEL,
} from "../shared/workspace-trust-channels.js";
import type {
  WorkspaceTrustDecideRequest,
  WorkspaceTrustDecideResult,
  WorkspaceTrustForgetRequest,
  WorkspaceTrustForgetResult,
  WorkspaceTrustListResult,
} from "../shared/workspace-trust.js";
import type { RecognizerProbeRequest, RecognizerProbeResult, RecognizerSetRequest } from "../shared/recognizer.js";
import {
  BINARY_TRUST_GRANT_CHANNEL,
  BINARY_TRUST_REVOKE_CHANNEL,
  CONNECTION_CHECK_CHANNEL,
  CONNECTION_CREATE_CHANNEL,
  CONNECTION_DELETE_CHANNEL,
  CONNECTION_SET_ACTIVE_CHANNEL,
  CONNECTION_UPDATE_CHANNEL,
  OAUTH_CANCEL_CHANNEL,
  OAUTH_START_CHANNEL,
  PERMISSION_RULE_ADD_CHANNEL,
  SECRET_CLEAR_CHANNEL,
  SECRET_SET_CHANNEL,
  SETTINGS_GET_CHANNEL,
  SETTINGS_SET_CHANNEL,
} from "../shared/settings.js";
import type {
  CodexProfileRecord,
  ConnectionCheckRequest,
  ConnectionCreateRequest,
  ConnectionDeleteRequest,
  ConnectionSetActiveRequest,
  ConnectionUpdateRequest,
  CustomProviderRecord,
  OAuthStartResult,
  PermissionRuleAddRequest,
  SecretKey,
  SettingsMutationResult,
  SettingsPatch,
  SettingsSnapshot,
} from "../shared/settings.js";
import {
  SESSIONS_LIST_CHANNEL,
  SESSIONS_DELETE_OLDER_CHANNEL,
  SESSION_DELETE_CHANNEL,
  TAB_CLOSE_CHANNEL,
  TAB_CREATE_CHANNEL,
  SESSION_RENAME_CHANNEL,
  TAB_BOOTSTRAP_CHANNEL,
  TAB_SELECT_CHANNEL,
  TAB_REBIND_CHANNEL,
  WORKSPACE_PICK_CHANNEL,
} from "../shared/tabs.js";
import type {
  CloseTabResult,
  TabBootstrap,
  CreateTabRequest,
  CreateTabResult,
  DeleteSessionResult,
  DeleteSessionsOlderResult,
  SessionSummary,
  TabRebindRequest,
  TabRebindResult,
  WorkspacePickResult,
} from "../shared/tabs.js";
// CUT-S2 §2.5/§10.8.1: `WireHistoryItem` read type-only off
// shared/protocol.ts (unrestricted read access; only EDITING
// apps/desktop/src/shared/** is out of this slice's fence) — the same import
// store.ts already uses for the live session_history hydration path.
import type { WireHistoryItem } from "../shared/protocol.js";
import {
  UPDATE_CHECK_CHANNEL,
  UPDATE_DOWNLOAD_CHANNEL,
  UPDATE_INSTALL_CHANNEL,
  UPDATE_OPEN_RELEASES_CHANNEL,
  UPDATE_STATUS_CHANNEL,
} from "../shared/updates.js";
import type { UpdateActionResult, UpdateStatus } from "../shared/updates.js";
import {
  WINDOW_CLOSE_CHANNEL,
  WINDOW_MINIMIZE_CHANNEL,
  WINDOW_STATE_CHANNEL,
  WINDOW_STATE_GET_CHANNEL,
  WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
} from "../shared/window.js";
import type { DesktopPlatform, WindowState } from "../shared/window.js";
// Night-track wave-1: `PreviewResult`/`PreviewOpenSuccess` are a pure,
// zero-import `shared/**` contract (see shared/preview.ts's own header) —
// safe to import directly here rather than duplicating, same as every other
// `shared/**` type this file imports above.
import type { PreviewOpenSuccess, PreviewResult } from "../shared/preview.js";
// CUT.md §2.1/§3 96-P2: the preview-panel control plane (renderer split +
// panel header UI). `setBounds` is the ONE deliberate `ipcRenderer.send` in
// this file (not invoke) — D9's rAF-coalesced high-frequency bounds updates
// are fire-and-forget by design, no reply needed. `setContainer`'s constant
// is exported by shared/preview-panel.ts for both P1 and P2 to reference, but
// its main handler lands in 96-P3 — no renderer call site in THIS slice
// invokes it (PreviewPanel.tsx's header has no "Open in window" button yet).
import {
  PREVIEW_CHANGED_CHANNEL,
  PREVIEW_CLOSE_CHANNEL,
  PREVIEW_LIST_CHANNEL,
  PREVIEW_PANEL_SELECT_CHANNEL,
  PREVIEW_PANEL_SET_BOUNDS_CHANNEL,
  PREVIEW_PANEL_SET_STATE_CHANNEL,
  PREVIEW_SET_CONTAINER_CHANNEL,
} from "../shared/preview-panel.js";
import type {
  PreviewChangedPayload,
  PreviewContainerKind,
  PreviewPanelBounds,
  PreviewPanelStatePayload,
  PreviewSetContainerResult,
} from "../shared/preview-panel.js";
// native DOM markdown preview's doc-read (M1) + navigate (M2)
// channels (CUT.md CONTRACTS) — mirrors the `previewPanel.setContainer`
// style just above: shared constant, typed invoke wrapper, zero logic in
// this file.
import { MD_PREVIEW_NAVIGATE_CHANNEL, MD_PREVIEW_READ_CHANNEL, MD_PREVIEW_WINDOW_ARGV_FLAG } from "../shared/md-preview.js";
import type { MdDocReadResult } from "../shared/md-preview.js";
import { exposeMdPreviewBridge } from "./md-preview-bridge.js";

// (design/slice-codex-fixes-cut.md §2(g)/§3.8): Codex onboarding
// invoke/push channels. Duplicated literals, not `shared/**` exports — every
// lane in this track froze `shared/**` as read-only after block C0 (design
// cut §4 disjointness rules); main/codex-ipc.ts holds the byte-identical
// source of truth, kept in sync by contract (same "duplicated on purpose"
// precedent as `buildCodexChildEnv` in main/codex-doctor.ts). The result
// shapes below mirror main/codex-ipc.ts's `CodexOnboardingSnapshot` /
// `CodexPickBinaryResult` / `CodexLoginStartResult` — `CodexDoctorReport`
// itself IS a frozen `shared/**` type, imported (never edited) above.
const CODEX_RECHECK_CHANNEL = "anycode:codex-recheck";
const CODEX_PICK_BINARY_CHANNEL = "anycode:codex-pick-binary";
// the "use this alternate binary" invoke — the error
// card's candidate buttons. main/codex-ipc.ts holds the byte-identical source
// of truth, same duplicated-literal convention as the two channels above.
const CODEX_USE_BINARY_CHANNEL = "anycode:codex-use-binary";
const CODEX_LOGIN_START_CHANNEL = "anycode:codex-login-start";
import { CODEX_LOGIN_PROGRESS_CHANNEL, type CodexDeviceCodeProgress, type CodexLoginMode } from "../shared/codex-login.js";
const CODEX_LOGIN_CANCEL_CHANNEL = "anycode:codex-login-cancel";
const CODEX_LOGIN_OPEN_DEVICE_PAGE_CHANNEL = "anycode:codex-login-open-device-page";
const ENGINES_CHANGED_CHANNEL = "anycode:engines-changed";
// (codex-profiles cut §2/§4, amended §A1): the profile control-plane
// channels — main/codex-ipc.ts holds the byte-identical source of truth, same
// duplicated-literal convention as the four channels above.
const CODEX_PROFILE_LIST_CHANNEL = "anycode:codex-profile-list";
const CODEX_PROFILE_CREATE_CHANNEL = "anycode:codex-profile-create";
const CODEX_PROFILE_DELETE_CHANNEL = "anycode:codex-profile-delete";
const CODEX_PROFILE_SET_ACTIVE_CHANNEL = "anycode:codex-profile-set-active";
const CODEX_PROFILE_REPAIR_LINK_CHANNEL = "anycode:codex-profile-repair-link";
/** Read-only "which Codex account is this tab on" (main/codex-tab-account.ts is the byte-identical source of truth). */
const CODEX_TAB_ACCOUNT_CHANNEL = "anycode:codex-tab-account";
/** "Continue this thread on another account" (main/codex-continue.ts is the byte-identical source of truth). */
const CODEX_CONTINUE_CHANNEL = "anycode:codex-continue";
// (codex-profiles cut §7, amended §A4): the binary/manifest control
// plane — main/codex-install.ts holds the byte-identical source of truth.
const CODEX_INSTALL_CHANNEL = "anycode:codex-install";
const CODEX_RISK_ACCEPT_CHANNEL = "anycode:codex-risk-accept";
const CODEX_SUPPORT_STATUS_CHANNEL = "anycode:codex-support-status";
const CODEX_MANIFEST_REFRESH_CHANNEL = "anycode:codex-manifest-refresh";
// (codex-profiles cut §8.8, lane W3-H): the rollout-import control
// plane — main/codex-rollout-ipc.ts holds the byte-identical source of truth,
// same duplicated-literal convention as every other channel above.
const CODEX_ROLLOUT_LIST_CHANNEL = "anycode:codex-rollout-list";
const CODEX_ROLLOUT_PREVIEW_CHANNEL = "anycode:codex-rollout-preview";
const CODEX_ROLLOUT_IMPORT_CHANNEL = "anycode:codex-rollout-import";
// SLICE-CC A4 + SLICE-CC-LOGIN (cut §1.2/§4): Claude onboarding
// channels — main/claude-ipc.ts holds the byte-identical source of truth,
// same duplicated-literal convention as every Codex channel above.
const CLAUDE_RECHECK_CHANNEL = "anycode:claude-recheck";
const CLAUDE_PICK_BINARY_CHANNEL = "anycode:claude-pick-binary";
const CLAUDE_LOGIN_START_CHANNEL = "anycode:claude-login-start";
const CLAUDE_LOGIN_CANCEL_CHANNEL = "anycode:claude-login-cancel";
// Doctor-spawn-loop fix: the dedicated snapshot push — main/claude-ipc.ts's
// `CLAUDE_SNAPSHOT_CHANGED_CHANNEL` holds the byte-identical source of truth.
const CLAUDE_SNAPSHOT_CHANGED_CHANNEL = "anycode:claude-snapshot-changed";
// W11-FIX (W13 live-dogfood finding): `applyConnectionHealthEvent`
// (main/settings-ipc.ts) persists a real request outcome's advisory health
// deliberately WITHOUT firing the normal `onMutation` broadcast (health must
// never trigger the readiness/host-env/auto-tab side effects a real settings
// mutation does) — but with zero push at all, an already-loaded renderer's
// settings-store snapshot never reflected it live; only an UNRELATED settings
// mutation happening to refresh the snapshot ever repainted a tile. Same
// "duplicated on purpose" precedent as `ENGINES_CHANGED_CHANNEL` above
// (main/index.ts holds the byte-identical source of truth).
const PROVIDER_HEALTH_CHANGED_CHANNEL = "anycode:provider-health-changed";
const PROVIDER_QUOTA_CHANGED_CHANNEL = "anycode:provider-quota-changed";
// (cut §9.2/§13.1): the custom OpenAI-compatible model-provider CRUD
// + guarded models-fetch channels — main/provider-ipc.ts holds the
// byte-identical source of truth, same "duplicated on purpose" convention as
// every other channel literal in this file.
const CUSTOM_PROVIDER_CREATE_CHANNEL = "anycode:custom-provider-create";
const CUSTOM_PROVIDER_UPDATE_CHANNEL = "anycode:custom-provider-update";
const CUSTOM_PROVIDER_DELETE_CHANNEL = "anycode:custom-provider-delete";
const CUSTOM_PROVIDER_FETCH_MODELS_CHANNEL = "anycode:custom-provider-fetch-models";
// the chat-artifact control plane (inline image preview + open/
// reveal for transcript file links) — main/artifacts-ipc.ts holds the
// byte-identical source of truth, same duplicated-literal convention as
// every other channel in this file.
const ARTIFACT_READ_IMAGE_CHANNEL = "anycode:artifact-read-image";
const ARTIFACT_OPEN_CHANNEL = "anycode:artifact-open";
const ARTIFACT_REVEAL_CHANNEL = "anycode:artifact-reveal";
/** per-tab, per-path consent grant for a previously-blocked path. */
const ARTIFACT_ALLOW_CHANNEL = "anycode:artifact-allow";
/** Night-track wave-1: user click on a local .html/.htm/.md artifact link opens/reopens it in PreviewHost. */
const ARTIFACT_PREVIEW_CHANNEL = "anycode:artifact-preview";
/** slice 2: batched existence/containment probe for path candidates the renderer's plain-text scan finds outside real markdown links. */
const ARTIFACT_PREVIEWABLE_CHANNEL = "anycode:artifact-previewable";
// CUT-S2 §2.5/§10.8.1 (slice S2c C4): the read-only completed-child
// history channel — main/tab-ipc.ts holds the byte-identical source of truth
// for both the channel literal and `ChildHistoryResult`'s shape, same
// duplicated-literal convention as every other channel in this file (the
// natural shared home, apps/desktop/src/shared/**, is frozen for this slice).
const CHILD_HISTORY_CHANNEL = "anycode:child-history";

export type ChildHistoryResult =
  | { ok: true; items: WireHistoryItem[]; running?: true }
  | { ok: false; reason: "invalid_id" | "not_found" };

export interface CodexOnboardingSnapshot {
  report: CodexDoctorReport;
  binaryPath: string | null;
  source: "env" | "settings" | "path" | "common" | "installed" | "picker" | "none";
  checkedAt: string;
  /** alternate-binary candidates the error card may offer — absent when the ladder found none. */
  alternates?: Array<{ path: string; source: "env" | "settings" | "path" | "common" | "installed" | "picker" | "none" }>;
}

export type CodexPickBinaryResult =
  | { ok: true; snapshot: CodexOnboardingSnapshot }
  | { ok: false; reason: "cancelled" | "invalid" };

export type CodexUseBinaryResult =
  | { ok: true; snapshot: CodexOnboardingSnapshot }
  | { ok: false; reason: "busy" | "invalid" | "unlisted" };

export type CodexLoginStartResult =
  | { ok: true; snapshot: CodexOnboardingSnapshot }
  /**
   * `detail` is a short, non-secret explanation of a `failed`
   * outcome (which branch refused, and why) — it exists so the UI can say
   * something more useful than "Sign-in failed. Try again.", and so the main
   * log carries a breadcrumb. Never a token/credential; absent when there is
   * nothing to add (cancel, busy, a plain timeout).
   */
  | { ok: false; reason: "busy" | "unsupported" | "cancelled" | "timeout" | "failed"; detail?: string };

// (codex-profiles cut §2/§4, amended §A1): duplicated from
// main/codex-ipc.ts's own `CodexProfilesSnapshot`/`CodexProfileCreateResult`/
// `CodexProfileGuardResult` — same "shared/** froze read-only after C0"
// reasoning as the onboarding shapes above. `CodexProfileRecord` itself IS a
// frozen shared/** type, imported (never edited) above.
export interface CodexProfilesSnapshot {
  profiles: Array<{ profile: CodexProfileRecord; report?: CodexDoctorReport }>;
  activeProfileId: string;
}

export interface CodexProfileCreateRequest {
  label: string;
  authLink?: string;
  linkedHome?: string;
}

export type CodexProfileCreateResult =
  | { ok: true; profile: CodexProfileRecord }
  | { ok: false; reason: "invalid" | "limit" | "failed"; message?: string };

export type CodexProfileGuardResult = { ok: true } | { ok: false; reason: string };

// (codex-profiles cut §7, amended §A4): duplicated from
// main/codex-install.ts's own `CodexInstallControllerResult`/`supportStatus`/
// `refreshManifest` return shapes.
export type CodexInstallResult =
  | { ok: true; version: string; binaryPath: string; report: CodexDoctorReport }
  | { ok: false; error: string };

export interface CodexSupportStatusResult {
  supportedRange: string;
  recommended: string;
  riskAcceptedVersions: string[];
}

export interface CodexManifestRefreshResult {
  source: "network" | "cache" | "bundled";
  supportedRange: string;
}

// (codex-profiles cut §8.8): duplicated from main/codex-rollout-ipc.ts's
// own `CodexRolloutEntry`/`CodexRolloutListResult`/`CodexRolloutPreviewResult`/
// `CodexRolloutImportResult` (same "shared/** froze read-only after C0"
// reasoning as every other Codex shape above). `CodexRolloutImportReportView`
// is a DELIBERATELY NARROWER duplicate of main's own `RolloutImportReport`
// (main/codex-rollout.ts): it omits `items` (`HistoryItem[]`, an
// `@anycode/core` type this sandboxed CJS bundle never imports) — the
// renderer only ever displays the preview's stats/warnings/meta, never the
// raw imported history, which reaches its tab the same way any other
// resumed session's history does (the normal `session_history` wire message,
// not this preview channel).
export interface CodexRolloutEntry {
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  cwd?: string;
  firstUserMessage?: string;
}

export type CodexRolloutListResult =
  | { ok: true; rollouts: CodexRolloutEntry[] }
  | { ok: false; reason: "profile_not_found" | "not_readable" };

export interface CodexRolloutImportStats {
  messages: number;
  toolPairs: number;
  reasoningDropped: number;
  developerDropped: number;
  imagesDropped: number;
  orphansSynthesized: number;
  collapsedToText: number;
  malformedLines: number;
  unknownRecordsSkipped: number;
  unknownItemsSkipped: number;
  unknownPartsSkipped: number;
}

export interface CodexRolloutImportReportView {
  stats: CodexRolloutImportStats;
  meta: { cwd?: string; cliVersion?: string; model?: string; startedAt?: string };
  warnings: string[];
}

export type CodexRolloutPreviewResult =
  | { ok: true; report: CodexRolloutImportReportView }
  | { ok: false; reason: "profile_not_found" | "invalid_file_name" | "not_readable" | "too_large" | "invalid_model" };

export type CodexRolloutImportResult =
  | { ok: true; sessionId: string; workspace: string; report: CodexRolloutImportReportView }
  | { ok: false; reason: "profile_not_found" | "invalid_file_name" | "not_readable" | "too_large" | "invalid_model" };

// (cut §9.2/§13.1): duplicated from main/provider-ipc.ts's own
// `CustomProviderMutationResult`/`FetchModelsOutcome`/handle*-request shapes
// (same "shared/** froze read-only after C0" reasoning as the Codex shapes
// above). `CustomProviderRecord` itself IS a frozen shared/** type, imported
// above.
export type CustomProviderMutationReason = "invalid" | "read_only" | "not_found" | "needs_api_key" | "weak_storage_needs_consent";
export type CustomProviderMutationResult =
  | { ok: true; providers: CustomProviderRecord[] }
  | { ok: false; reason: CustomProviderMutationReason };

export type FetchModelsFailureReason =
  | "invalid_request"
  | "invalid_url"
  | "redirect_blocked"
  | "http_error"
  | "models_not_supported"
  | "response_too_large"
  | "timeout"
  | "network_error"
  | "invalid_response"
  | "error_payload"
  | "empty_models";

export type FetchModelsOutcome = { ok: true; models: { id: string }[] } | { ok: false; reason: FetchModelsFailureReason };

export interface CustomProviderCreateRequest {
  name: string;
  baseUrl: string;
  kind: CustomProviderRecord["kind"];
  // optional — a keyless local endpoint sets `authOptional: true`.
  apiKey?: string;
  authOptional?: boolean;
  models?: string[];
}

export interface CustomProviderUpdateRequest {
  id: string;
  name?: string;
  baseUrl?: string;
  kind?: CustomProviderRecord["kind"];
  apiKey?: string;
  authOptional?: boolean;
  models?: string[];
}

// duplicated from main/artifacts-ipc.ts's result shapes (same
// "shared/** frozen" reasoning as every other shape above). The renderer
// supplies only tabId + the model-authored path; main re-checks containment
// and the image-extension allowlist before any read/open/reveal.
export type ArtifactReadImageResult =
  | { ok: true; mime: string; dataBase64: string; sizeBytes: number }
  | {
      ok: false;
      reason:
        | "invalid"
        | "no_workspace"
        | "not_found"
        | "outside_allowed_roots"
        | "not_previewable"
        | "too_large"
        | "io_error";
    };

export type ArtifactActionResult =
  | { ok: true; resolvedTo?: "reveal" }
  | {
      ok: false;
      reason:
        | "invalid"
        | "no_workspace"
        | "not_found"
        | "outside_allowed_roots"
        | "declined"
        | "not_openable"
        | "io_error";
    };

/**
 * result of an Allow click. An outside-roots path is exactly what
 * this channel exists to unlock, so it is NEVER a refusal reason here — only
 * a missing workspace (unknown tab) or a path that does not resolve at all
 * can fail.
 */
export type ArtifactAllowResult = { ok: true; realPath: string } | { ok: false; reason: "no_workspace" | "not_found" };

/**
 * slice 2: result of the previewable-probe batch. `paths` is the
 * SUBSET of the request's own strings that verified (real, in-bounds,
 * previewable-extension, regular file) — never a resolved realpath, since
 * the renderer matches spans against the exact string it sent.
 */
export type ArtifactPreviewableResult = { paths: string[] };

// SLICE-CC A4 (cut §1.2): duplicated from main/claude-ipc.ts's own
// `ClaudeOnboardingSnapshot`/`ClaudePickBinaryResult` (same "shared/** froze
// read-only" reasoning as every Codex shape above). `ClaudeDoctorReport`
// itself IS a frozen shared/** type, imported (never edited) above.
export interface ClaudeOnboardingSnapshot {
  report: ClaudeDoctorReport;
  binaryPath: string | null;
  source: "env" | "settings" | "path" | "common" | "picker" | "none";
  checkedAt: string;
}

export type ClaudePickBinaryResult =
  | { ok: true; snapshot: ClaudeOnboardingSnapshot }
  | { ok: false; reason: "cancelled" | "invalid" };

// SLICE-CC-LOGIN (cut §4): duplicated from main/claude-ipc.ts's own
// `ClaudeLoginStartResult` (same "shared/** froze read-only" reasoning as
// every shape above).
export type ClaudeLoginStartResult =
  | { ok: true; snapshot: ClaudeOnboardingSnapshot }
  | { ok: false; reason: "busy" | "unsupported" | "cancelled" | "timeout" | "failed" };

// §3.1: forward the main-side payload as-is. The port envelope carries
// { tabId, workspace }, the host-exited envelope carries { tabId }; preload just
// re-stamps the `type` and re-posts (still window.postMessage, since

const rendererUrl = process.argv.find((arg) => arg.startsWith("--anycode-renderer-url="))?.slice("--anycode-renderer-url=".length);
// The detached md popout (main/md-window-adapter.ts stamps the flag into its
// argv) must NOT get this full app surface: it takes the NARROW document
// bridge of md-preview-bridge.ts instead (preview-ipc-risk F2 — no
// settings/plugins/trust/tab/proxy method even exists in that window).
const mdPreviewWindow = process.argv.includes(MD_PREVIEW_WINDOW_ARGV_FLAG);
if (rendererUrl && !mdPreviewWindow && isRendererUrl(window.location.href, rendererUrl)) {
ipcRenderer.on(
  PORT_ENVELOPE_TYPE,
  (
    event,
    payload: {
      tabId: string;
      workspace: string;
      connectionId?: string;
      providerId?: string;
      // CUT-S2 §2.5 (review wave R, F10 fix): present ONLY for a
      // child-session tab's port delivery (`deliverTabPort`, main/tabs.ts).
      // Forwarded untouched below, same as connectionId/providerId — this
      // module does not decide root vs. child, it only relays what main
      // stamped (`classifyPortEnvelope`, child-sessions.ts, decides that).
      child?: PortEnvelope["child"];
      // relayed untouched (root tabs a Sessions API agent opened).
      openedByAgent?: PortEnvelope["openedByAgent"];
      titles?: PortEnvelope["titles"];
      agentTitle?: string;
      childWorktree?: PortEnvelope["childWorktree"];
      missingWorkspace?: boolean;
      hostFailure?: PortEnvelope["hostFailure"];
    },
  ) => {
    // W10-FIX F2: forward the additive pin metadata (connectionId/providerId)
    // when present — additive control-plane, no session-stream change. Both fields
    // ride together (main only sets them together) or are absent for an unpinned tab.
    window.postMessage(
      {
        type: PORT_ENVELOPE_TYPE,
        tabId: payload.tabId,
        workspace: payload.workspace,
        ...(payload.missingWorkspace === true ? { missingWorkspace: true } : {}),
        ...(payload.hostFailure ? { hostFailure: payload.hostFailure } : {}),
        ...(payload.connectionId !== undefined && payload.providerId !== undefined
          ? { connectionId: payload.connectionId, providerId: payload.providerId }
          : {}),
        // CUT-S2 §2.5 (F10 fix): without this, EVERY child-session
        // port envelope loses its `child` field crossing this bridge, so
        // `tab-registry.ts`'s `classifyPortEnvelope` always saw "root" —
        // every child registered as an ordinary visible tab, the exact
        // facade §5.3/§0.4 forbid.
        ...(payload.child !== undefined ? { child: payload.child } : {}),
        ...(payload.childWorktree !== undefined ? { childWorktree: payload.childWorktree } : {}),
        ...(payload.titles !== undefined ? { titles: payload.titles } : {}),
        ...(payload.agentTitle !== undefined ? { agentTitle: payload.agentTitle } : {}),
        ...(payload.openedByAgent === true ? { openedByAgent: true as const } : {}),
      },
      "*",
      event.ports,
    );
  },
);

ipcRenderer.on(TAB_CLOSED_ENVELOPE_TYPE, (_event, payload: { tabId: string }) => {
  window.postMessage({ type: TAB_CLOSED_ENVELOPE_TYPE, tabId: payload.tabId }, "*");
});

ipcRenderer.on(HOST_EXITED_ENVELOPE_TYPE, (_event, payload: { tabId: string; hostFailure?: PortEnvelope["hostFailure"] }) => {
  window.postMessage({ type: HOST_EXITED_ENVELOPE_TYPE, tabId: payload.tabId, ...(payload.hostFailure ? { hostFailure: payload.hostFailure } : {}) }, "*");
});

// Slice 2.4.2 (design §3.4): the term-port envelope, exact copy of the
// PORT_ENVELOPE_TYPE pattern above — contextBridge cannot transfer a
// MessagePort, so forward the { tabId }-keyed payload via window.postMessage
// carrying the transferred term-port. Renderer routing is task 2.4.4.
ipcRenderer.on(TERMINAL_PORT_ENVELOPE_TYPE, (event, payload: { tabId: string }) => {
  window.postMessage(
    { type: TERMINAL_PORT_ENVELOPE_TYPE, tabId: payload.tabId } satisfies TerminalPortEnvelope,
    "*",
    event.ports,
  );
});

// §3.2: the tab invoke-API. Each method is a thin invoke wrapper — main owns the
// zod validation and all lifecycle logic (main/tab-ipc.ts).
//
// Slice 2.2 (design §3, ruling §4.5): `settings.*` — five more thin invoke
// wrappers over the frozen settings channels (main owns validation + all vault

// no ports, no arbitrary channels, no decrypted secret ever crosses back — a
// value only travels in via setSecret.
contextBridge.exposeInMainWorld("anycode", {
  childWorktrees: (request: ChildWorktreeRequest): Promise<ChildWorktreeView> => ipcRenderer.invoke(CHILD_WORKTREE_CHANNEL, request),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  homeDirectory: () => ipcRenderer.invoke("anycode:home-directory") as Promise<string>,
  // the answer to a folder's project-trust question. The payload is a
  // tab id and a decision ONLY; main resolves the folder and the hash itself.
  // list/forget for Settings → Permissions. The renderer can only
  // send a key main itself listed (S1); main never resolves it as a path.
  workspaceTrust: {
    decide: (request: WorkspaceTrustDecideRequest): Promise<WorkspaceTrustDecideResult> =>
      ipcRenderer.invoke(WORKSPACE_TRUST_DECIDE_CHANNEL, request) as Promise<WorkspaceTrustDecideResult>,
    list: (): Promise<WorkspaceTrustListResult> =>
      ipcRenderer.invoke(WORKSPACE_TRUST_LIST_CHANNEL) as Promise<WorkspaceTrustListResult>,
    forget: (request: WorkspaceTrustForgetRequest): Promise<WorkspaceTrustForgetResult> =>
      ipcRenderer.invoke(WORKSPACE_TRUST_FORGET_CHANNEL, request) as Promise<WorkspaceTrustForgetResult>,
  },
  // GitHub #18: the anonymised diagnostics bundle of ONE session tree.
  // Preview returns the already-scrubbed text; save opens the native dialog
  // in main.
  // The only thing the renderer names is the session whose TREE is exported;
  // main resolves the directory, builds, anonymises and writes it.
  diagnostics: {
    exportPerformance: (): Promise<{ path?: string; canceled?: boolean; error?: string }> => ipcRenderer.invoke("anycode:perf-export"),
    preview: (request: DiagnosticsExportRequest): Promise<DiagnosticsPreviewResult> =>
      ipcRenderer.invoke(DIAGNOSTICS_PREVIEW_CHANNEL, request) as Promise<DiagnosticsPreviewResult>,
    save: (request: DiagnosticsExportRequest): Promise<DiagnosticsSaveResult> =>
      ipcRenderer.invoke(DIAGNOSTICS_SAVE_CHANNEL, request) as Promise<DiagnosticsSaveResult>,
  },
  renameSession: (request: import("../shared/tabs.js").SessionRenameRequest): Promise<import("../shared/tabs.js").SessionRenameResult> => ipcRenderer.invoke(SESSION_RENAME_CHANNEL, request),
  tabBootstrap: (): Promise<TabBootstrap> => ipcRenderer.invoke(TAB_BOOTSTRAP_CHANNEL) as Promise<TabBootstrap>,
  selectTab: (tabId: string): void => ipcRenderer.send(TAB_SELECT_CHANNEL, tabId),
  createTab: (req: CreateTabRequest): Promise<CreateTabResult> =>
    ipcRenderer.invoke(TAB_CREATE_CHANNEL, req) as Promise<CreateTabResult>,
  closeTab: (tabId: string): Promise<CloseTabResult> =>
    ipcRenderer.invoke(TAB_CLOSE_CHANNEL, { tabId }) as Promise<CloseTabResult>,
  // cut-2: re-bind a running tab's session to another provider
  // connection. The tab/session/terminal survive; main replaces the host
  // with a resume host on the target connection's fork env. Every refusal is
  // fail-closed and leaves the tab on its original connection.
  tabRebind: (request: TabRebindRequest): Promise<TabRebindResult> =>
    ipcRenderer.invoke(TAB_REBIND_CHANNEL, request) as Promise<TabRebindResult>,
  listSessions: (limit?: number): Promise<SessionSummary[]> =>
    ipcRenderer.invoke(SESSIONS_LIST_CHANNEL, limit !== undefined ? { limit } : undefined) as Promise<SessionSummary[]>,
  // hard-delete one persisted session (its children ride
  // the cascade). Main refuses a session that is open in a tab / whose
  // project has a live tab (`reason:"active"`) — the renderer only offers
  // the affordance on idle resumable rows and surfaces the refusal as a
  // notice, main's gate stays the authority.
  deleteSession: (sessionId: string): Promise<DeleteSessionResult> =>
    ipcRenderer.invoke(SESSION_DELETE_CHANNEL, { sessionId }) as Promise<DeleteSessionResult>,
  // bulk-delete one project's sessions older than N whole days.
  // `dryRun: true` counts the candidates WITHOUT deleting — the confirm
  // dialog quotes that exact number before the committing call.
  deleteSessionsOlder: (workspace: string, olderThanDays: number, dryRun?: boolean): Promise<DeleteSessionsOlderResult> =>
    ipcRenderer.invoke(SESSIONS_DELETE_OLDER_CHANNEL, {
      workspace,
      olderThanDays,
      ...(dryRun === undefined ? {} : { dryRun }),
    }) as Promise<DeleteSessionsOlderResult>,
  // CUT-S2 §2.5/§10.8.1 (slice S2c C4): the read-only completed-child
  // transcript lookup — main authorizes by (parentSessionId, spawnToolCallId)
  // relationship (`getChildSession`) before ever touching `loadHistory`; no
  // childSessionId ever crosses this bridge (the renderer does not need one).
  childHistory: (parentSessionId: string, spawnToolCallId: string): Promise<ChildHistoryResult> =>
    ipcRenderer.invoke(CHILD_HISTORY_CHANNEL, { parentSessionId, spawnToolCallId }) as Promise<ChildHistoryResult>,
  pickWorkspace: (): Promise<WorkspacePickResult> =>
    ipcRenderer.invoke(WORKSPACE_PICK_CHANNEL) as Promise<WorkspacePickResult>,
  listAvailableEngines: (): Promise<AvailableEngines> =>
    ipcRenderer.invoke(ENGINES_LIST_CHANNEL) as Promise<AvailableEngines>,
  // (design/slice-codex-fixes-cut.md §5.5): push fired after any
  // change that could flip `listAvailableEngines()`'s result (today: every
  // Codex onboarding step). No payload — listeners re-invoke
  // `listAvailableEngines`/`codex.recheck`, same "thin unsubscribe-returning
  // wrapper" shape as `updates.onUpdateStatus`/`window.onWindowState` below.
  onEnginesChanged: (callback: () => void): (() => void) => {
    function listener(): void {
      callback();
    }
    ipcRenderer.on(ENGINES_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(ENGINES_CHANGED_CHANNEL, listener);
  },
  // (design/slice-codex-fixes-cut.md §2(g)/§5.5): Codex onboarding
  // invoke-API — main owns the discovery ladder, the bounded doctor, and the
  // native login flow (main/codex-ipc.ts). `recheck` re-runs discovery+
  // diagnosis now (used both by a "Recheck" button and by the Settings pane
  // on mount); `pickBinary` opens a native file dialog for the explicit
  // ladder rung; `loginStart`/`loginCancel` drive the native ChatGPT sign-in.
  // No token/credential value ever crosses this bridge in either direction
  // (custody, cut §2(g)) — every result carries only status/version/account
  // type+plan, never a raw auth value.
  codex: {
    // `profileId` (cut §4.2): omitted diagnoses/signs into the
    // ACTIVE profile — main's own default, unchanged for every pre-existing
    // caller of these two methods.
    // `force` true bypasses main's doctor TTL cache (the explicit
    // "Recheck all"); omitted/false lets a re-check inside the TTL reuse the
    // cached verdict — byte-identical payload to before for every existing
    // caller that passes neither argument.
    recheck: (profileId?: string, force?: boolean): Promise<CodexOnboardingSnapshot> =>
      ipcRenderer.invoke(
        CODEX_RECHECK_CHANNEL,
        profileId !== undefined || force ? { ...(profileId !== undefined ? { profileId } : {}), ...(force ? { force: true } : {}) } : undefined,
      ) as Promise<CodexOnboardingSnapshot>,
    pickBinary: (): Promise<CodexPickBinaryResult> =>
      ipcRenderer.invoke(CODEX_PICK_BINARY_CHANNEL) as Promise<CodexPickBinaryResult>,
    useBinary: (binaryPath: string): Promise<CodexUseBinaryResult> =>
      ipcRenderer.invoke(CODEX_USE_BINARY_CHANNEL, { binaryPath }) as Promise<CodexUseBinaryResult>,
    loginStart: (profileId?: string, mode: CodexLoginMode = "device"): Promise<CodexLoginStartResult> =>
      ipcRenderer.invoke(CODEX_LOGIN_START_CHANNEL, { ...(profileId ? { profileId } : {}), mode }) as Promise<CodexLoginStartResult>,
    onLoginProgress: (callback: (progress: CodexDeviceCodeProgress) => void): (() => void) => {
      const listener = (_event: unknown, progress: CodexDeviceCodeProgress) => callback(progress);
      ipcRenderer.on(CODEX_LOGIN_PROGRESS_CHANNEL, listener);
      return () => ipcRenderer.removeListener(CODEX_LOGIN_PROGRESS_CHANNEL, listener);
    },
    loginCancel: (): Promise<void> =>
      ipcRenderer.invoke(CODEX_LOGIN_CANCEL_CHANNEL) as Promise<void>,
    loginOpenDevicePage: (): Promise<void> =>
      ipcRenderer.invoke(CODEX_LOGIN_OPEN_DEVICE_PAGE_CHANNEL) as Promise<void>,
    // (cut §2/§4): the profile control-plane — settings/fs mutations
    // only, no spawns. No credential value ever crosses this bridge in either
    // direction (custody, cut §4.4) — `listProfiles` carries only the
    // persisted record (id/label/createdAt/linkedHome/authLink/lastCheck)
    // plus the in-memory doctor report (status/version/account/rateLimits),
    // never a token.
    listProfiles: (): Promise<CodexProfilesSnapshot> =>
      ipcRenderer.invoke(CODEX_PROFILE_LIST_CHANNEL) as Promise<CodexProfilesSnapshot>,
    createProfile: (request: CodexProfileCreateRequest): Promise<CodexProfileCreateResult> =>
      ipcRenderer.invoke(CODEX_PROFILE_CREATE_CHANNEL, request) as Promise<CodexProfileCreateResult>,
    deleteProfile: (id: string): Promise<CodexProfileGuardResult> =>
      ipcRenderer.invoke(CODEX_PROFILE_DELETE_CHANNEL, { id }) as Promise<CodexProfileGuardResult>,
    setActiveProfile: (id: string): Promise<CodexProfileGuardResult> =>
      ipcRenderer.invoke(CODEX_PROFILE_SET_ACTIVE_CHANNEL, { id }) as Promise<CodexProfileGuardResult>,
    repairProfileLink: (id: string): Promise<CodexProfileGuardResult> =>
      ipcRenderer.invoke(CODEX_PROFILE_REPAIR_LINK_CHANNEL, { id }) as Promise<CodexProfileGuardResult>,
    // Session account line (context popover): the account THIS tab runs on —
    // id + registry label + whether it is the default. Never a credential, never
    // a path (main resolves it from its own live tab/registry state).
    tabAccount: (tabId: string): Promise<CodexTabAccountResult> =>
      ipcRenderer.invoke(CODEX_TAB_ACCOUNT_CHANNEL, tabId) as Promise<CodexTabAccountResult>,
    // The usage-limit banner's action: copy the thread's rollout into the
    // target account's home and open a NEW tab resuming it there. Never swaps
    // the live tab's account. Refusals carry a user-facing `detail`.
    continueOnAccount: (tabId: string, accountId: string): Promise<CodexContinueResult> =>
      ipcRenderer.invoke(CODEX_CONTINUE_CHANNEL, { tabId, accountId }) as Promise<CodexContinueResult>,
    // (cut §7, amended §A4): the binary/manifest control plane.
    install: (version?: string): Promise<CodexInstallResult> =>
      ipcRenderer.invoke(CODEX_INSTALL_CHANNEL, version ? { version } : undefined) as Promise<CodexInstallResult>,
    acceptRisk: (version: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(CODEX_RISK_ACCEPT_CHANNEL, { version }) as Promise<{ ok: boolean; error?: string }>,
    supportStatus: (): Promise<CodexSupportStatusResult> =>
      ipcRenderer.invoke(CODEX_SUPPORT_STATUS_CHANNEL) as Promise<CodexSupportStatusResult>,
    manifestRefresh: (): Promise<CodexManifestRefreshResult> =>
      ipcRenderer.invoke(CODEX_MANIFEST_REFRESH_CHANNEL) as Promise<CodexManifestRefreshResult>,
    // (cut §8.8): the rollout-import control plane — a profile's
    // sessions dir is resolved main-side from `profileId` alone, never a
    // renderer-supplied path (`main/codex-rollout-ipc.ts`'s own path custody).
    // `rolloutImport`'s `model` is the ONE piece of new-session identity the
    // renderer supplies — the whole point of the feature is continuing an
    // imported conversation on a different model (cut §8.8).
    rolloutList: (profileId: string): Promise<CodexRolloutListResult> =>
      ipcRenderer.invoke(CODEX_ROLLOUT_LIST_CHANNEL, { profileId }) as Promise<CodexRolloutListResult>,
    rolloutPreview: (profileId: string, fileName: string): Promise<CodexRolloutPreviewResult> =>
      ipcRenderer.invoke(CODEX_ROLLOUT_PREVIEW_CHANNEL, { profileId, fileName }) as Promise<CodexRolloutPreviewResult>,
    rolloutImport: (profileId: string, fileName: string, model: string): Promise<CodexRolloutImportResult> =>
      ipcRenderer.invoke(CODEX_ROLLOUT_IMPORT_CHANNEL, { profileId, fileName, model }) as Promise<CodexRolloutImportResult>,
    // (D-S4-8): the consent-card "Trust this binary" action. `path`
    // ONLY — the fingerprint is computed entirely main-side
    // (handleBinaryTrustGrant); this bridge never carries or constructs one.
    trustBinary: (path: string): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(BINARY_TRUST_GRANT_CHANNEL, { path }) as Promise<SettingsMutationResult>,
  },
  // SLICE-CC A4 (cut §1.2): Claude onboarding invoke-API — a minimal subset of
  // the codex bridge above (no login/profile/quota surface in CC-A). No
  // token/credential/account value ever crosses this bridge in either
  // direction — every result carries only status/version (custody).
  claude: {
    recheck: (): Promise<ClaudeOnboardingSnapshot> => ipcRenderer.invoke(CLAUDE_RECHECK_CHANNEL) as Promise<ClaudeOnboardingSnapshot>,
    pickBinary: (): Promise<ClaudePickBinaryResult> =>
      ipcRenderer.invoke(CLAUDE_PICK_BINARY_CHANNEL) as Promise<ClaudePickBinaryResult>,
    // SLICE-CC-LOGIN (cut §4): the native subscription-login
    // invoke-API. No token/credential value ever crosses this bridge in
    // either direction (custody) — `loginStart` resolves with only
    // status/version (via the same `ClaudeOnboardingSnapshot` recheck uses).
    loginStart: (): Promise<ClaudeLoginStartResult> =>
      ipcRenderer.invoke(CLAUDE_LOGIN_START_CHANNEL) as Promise<ClaudeLoginStartResult>,
    loginCancel: (): Promise<void> => ipcRenderer.invoke(CLAUDE_LOGIN_CANCEL_CHANNEL) as Promise<void>,
    // (D-S4-8): the consent-card "Trust this binary" action — the
    // exact codex mirror above, same GRANT channel (the record is
    // engine-agnostic, D-S4-1), same path-only payload.
    trustBinary: (path: string): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(BINARY_TRUST_GRANT_CHANNEL, { path }) as Promise<SettingsMutationResult>,
    // Doctor-spawn-loop fix: pushes the fresh snapshot itself after every
    // recheck/pick/login step, so the Settings pane can apply it directly
    // instead of answering the shared `engines-changed` push with another
    // recheck — same "thin unsubscribe-returning wrapper" shape as
    // `updates.onUpdateStatus`/`window.onWindowState` below. No token/account
    // value crosses this bridge — same `ClaudeOnboardingSnapshot` `recheck` returns.
    onSnapshotChanged: (callback: (snapshot: ClaudeOnboardingSnapshot) => void): (() => void) => {
      function listener(_event: unknown, snapshot: ClaudeOnboardingSnapshot): void {
        callback(snapshot);
      }
      ipcRenderer.on(CLAUDE_SNAPSHOT_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(CLAUDE_SNAPSHOT_CHANGED_CHANNEL, listener);
    },
  },
  // S1-B (design §7): `plugins.*` — thin invoke wrappers over
  // the plugins control-plane channels in main/plugins-ipc.ts. Same narrow
  // rule as skills/subagents: the renderer sends NAMEs and_KIND sources only
  // — never filesystem paths (path custody, design §4). install is two-phase:
  // prepare returns a preview + token; commit sends the token back.
  accountSources: {
    get: (): Promise<{ snapshot: AccountSourcesSnapshot; candidates: AccountSourceCandidateView[] }> => ipcRenderer.invoke(ACCOUNT_SOURCES_GET_CHANNEL),
    preview: (key: AccountSourceKey, connectionId: string): Promise<AccountSourcePreviewResult> => ipcRenderer.invoke(ACCOUNT_SOURCES_PREVIEW_CHANNEL, { key, connectionId }),
    bind: (token: string): Promise<boolean> => ipcRenderer.invoke(ACCOUNT_SOURCES_BIND_CHANNEL, token),
    unbind: (key: AccountSourceKey): Promise<void> => ipcRenderer.invoke(ACCOUNT_SOURCES_UNBIND_CHANNEL, key),
    reset: (key: AccountSourceKey): Promise<void> => ipcRenderer.invoke(ACCOUNT_SOURCES_RESET_CHANNEL, key),
    refresh: (key: AccountSourceKey): Promise<void> => ipcRenderer.invoke(ACCOUNT_SOURCES_REFRESH_CHANNEL, key),
    onCatalogChanged: (callback: () => void): (() => void) => { const listener = () => callback(); ipcRenderer.on(ACCOUNT_SOURCES_CATALOG_CHANGED_CHANNEL, listener); return () => ipcRenderer.removeListener(ACCOUNT_SOURCES_CATALOG_CHANGED_CHANNEL, listener); },
    onChanged: (callback: (snapshot: AccountSourcesSnapshot) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: AccountSourcesSnapshot) => callback(snapshot);
      ipcRenderer.on(ACCOUNT_SOURCES_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(ACCOUNT_SOURCES_CHANGED_CHANNEL, listener);
    },
  },
  plugins: {
    list: (req?: PluginsListRequest): Promise<PluginsSnapshot> =>
      ipcRenderer.invoke(PLUGINS_LIST_CHANNEL, req) as Promise<PluginsSnapshot>,
    checkUpdates: (): Promise<PluginsSnapshot> =>
      ipcRenderer.invoke(PLUGINS_CHECK_UPDATES_CHANNEL) as Promise<PluginsSnapshot>,
    installPrepare: (source: PluginInstallSource): Promise<PluginInstallPrepareResult> =>
      ipcRenderer.invoke(PLUGINS_INSTALL_PREPARE_CHANNEL, { source }) as Promise<PluginInstallPrepareResult>,
    installCommit: (token: string, source: PluginInstallSource, allowMcp?: boolean): Promise<{ ok: true; snapshot: PluginsSnapshot } | { ok: false; reason: string; detail?: string }> =>
      ipcRenderer.invoke(PLUGINS_INSTALL_COMMIT_CHANNEL, { token, source, allowMcp }),
    update: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_UPDATE_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    rollback: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_ROLLBACK_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    setPinned: (name: string, value: boolean): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_SET_PINNED_CHANNEL, { name, value }) as Promise<PluginsMutationResult>,
    setEnabled: (name: string, value: boolean): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_SET_ENABLED_CHANNEL, { name, value }) as Promise<PluginsMutationResult>,
    remove: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_REMOVE_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    approveMcp: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_APPROVE_MCP_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    // services consent + supervised state, logs and restart. Every payload is a name only.
    approveServices: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_APPROVE_SERVICES_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    services: (): Promise<PluginServiceView[]> =>
      ipcRenderer.invoke(PLUGINS_SERVICES_CHANNEL) as Promise<PluginServiceView[]>,
    serviceLogs: (plugin: string, name: string): Promise<string[]> =>
      ipcRenderer.invoke(PLUGINS_SERVICE_LOGS_CHANNEL, { plugin, name }) as Promise<string[]>,
    serviceOpen: (plugin: string, name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_SERVICE_OPEN_CHANNEL, { plugin, name }) as Promise<PluginsMutationResult>,
    serviceRestart: (plugin: string, name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_SERVICE_RESTART_CHANNEL, { plugin, name }) as Promise<PluginsMutationResult>,
    reveal: (name: string): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_REVEAL_CHANNEL, { name }) as Promise<PluginsMutationResult>,
    setAutoUpdate: (value: boolean): Promise<PluginsMutationResult> =>
      ipcRenderer.invoke(PLUGINS_SET_AUTO_UPDATE_CHANNEL, { value }) as Promise<PluginsMutationResult>,
    onChanged: (callback: (reason: PluginsChangedReason) => void): (() => void) => {
      function listener(_event: unknown, payload: { reason: PluginsChangedReason }): void {
        callback(payload.reason);
      }
      ipcRenderer.on(PLUGINS_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PLUGINS_CHANGED_CHANNEL, listener);
    },
  },
  settings: {
    setupExport: () => ipcRenderer.invoke("anycode:setup-export"),
    setupPreview: () => ipcRenderer.invoke("anycode:setup-preview"),
    setupApply: (choices: unknown) => ipcRenderer.invoke("anycode:setup-apply", choices),
    refreshMiniMaxQuota: (connectionId?: string): Promise<void> =>
      ipcRenderer.invoke("anycode:minimax-quota-refresh", connectionId) as Promise<void>,
    refreshOpenCodeGoQuota: (connectionId?: string): Promise<void> =>
      ipcRenderer.invoke("anycode:opencode-go-quota-refresh", connectionId) as Promise<void>,
    refreshGlmQuota: (connectionId?: string): Promise<void> =>
      ipcRenderer.invoke("anycode:glm-quota-refresh", connectionId) as Promise<void>,
    get: (): Promise<SettingsSnapshot> =>
      ipcRenderer.invoke(SETTINGS_GET_CHANNEL) as Promise<SettingsSnapshot>,
    set: (patch: SettingsPatch): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(SETTINGS_SET_CHANNEL, patch) as Promise<SettingsMutationResult>,
    setSecret: (key: SecretKey, value: string): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(SECRET_SET_CHANNEL, { key, value }) as Promise<SettingsMutationResult>,
    clearSecret: (key: SecretKey): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(SECRET_CLEAR_CHANNEL, { key }) as Promise<SettingsMutationResult>,
    addRule: (rule: PermissionRuleAddRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(PERMISSION_RULE_ADD_CHANNEL, rule) as Promise<SettingsMutationResult>,
    // (D-S4-7): revokes ONE trusted-binary consent by path — the
    // Permissions pane's "Trusted binaries" section's only mutating call.
    binaryTrustRevoke: (path: string): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(BINARY_TRUST_REVOKE_CHANNEL, { path }) as Promise<SettingsMutationResult>,
    // Slice 2.5 (design §4.5): OAuth sign-in/cancel — two more thin invoke

    // token ever crosses back (oauthStart resolves with a snapshot whose
    // SecretStatus flips to set:true, never the token itself).
    // `connectionId` (W12-FIX §1, additive/optional): scopes the
    // sign-in to one connection; omitted preserves the legacy provider-scoped
    // findOrCreate behavior byte-for-byte.
    oauthStart: (providerId: string, connectionId?: string): Promise<OAuthStartResult> =>
      ipcRenderer.invoke(OAUTH_START_CHANNEL, {
        providerId,
        ...(connectionId ? { connectionId } : {}),
      }) as Promise<OAuthStartResult>,
    oauthCancel: (providerId: string): Promise<void> =>
      ipcRenderer.invoke(OAUTH_CANCEL_CHANNEL, { providerId }) as Promise<void>,
    // W10: ModelPill's model/effort write, main-authoritative by connection
    // id (off the v1-patch shim). Returns a fresh snapshot; never carries a secret.
    connectionUpdate: (req: ConnectionUpdateRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(CONNECTION_UPDATE_CHANNEL, req) as Promise<SettingsMutationResult>,
    // the named proxy registry. Four thin invoke wrappers, no logic.
    // The password rides the UPSERT itself as a `{action}` field rather than the
    // generic `setSecret` bridge — that bridge REFUSES `proxy.profile.*` keys, so
    // that a password and the profile it belongs to can never land as two
    // separately-failing writes. Nothing here carries a password BACK: the editor
    // learns only `passwordSet` from the snapshot's SecretStatus list.
    proxyProfileUpsert: (req: ProxyProfileUpsertRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(PROXY_PROFILE_UPSERT_CHANNEL, req) as Promise<SettingsMutationResult>,
    proxyProfileDelete: (req: ProxyProfileDeleteRequest): Promise<ProxyProfileDeleteResult> =>
      ipcRenderer.invoke(PROXY_PROFILE_DELETE_CHANNEL, req) as Promise<ProxyProfileDeleteResult>,
    proxyRefSet: (req: ProxyRefSetRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(PROXY_REF_SET_CHANNEL, req) as Promise<SettingsMutationResult>,
    proxyCheck: (req: ProxyCheckRequest): Promise<ProxyCheckResult> =>
      ipcRenderer.invoke(PROXY_CHECK_CHANNEL, req) as Promise<ProxyCheckResult>,
    // W12: the connections grid/drawer's CRUD surface — main-authoritative,
    // additive. No credential ever crosses these (create/update payloads are
    // `.strict()`-refused if they carry one); a value only ever travels via
    // `setSecret`.
    connectionCreate: (req: ConnectionCreateRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(CONNECTION_CREATE_CHANNEL, req) as Promise<SettingsMutationResult>,
    connectionSetActive: (req: ConnectionSetActiveRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(CONNECTION_SET_ACTIVE_CHANNEL, req) as Promise<SettingsMutationResult>,
    connectionDelete: (req: ConnectionDeleteRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(CONNECTION_DELETE_CHANNEL, req) as Promise<SettingsMutationResult>,
    connectionCheck: (req: ConnectionCheckRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(CONNECTION_CHECK_CHANNEL, req) as Promise<SettingsMutationResult>,
    // slice E2: the Vision panel's "Probe" button — resolves a
    // {connectionId, modelId} pair (not necessarily saved yet) through the
    // SAME production ladder a live run uses and sends one real vision
    // question through it. Always resolves a tagged `RecognizerProbeResult`,
    // never rejects (main/recognizer-probe.ts's own contract).
    recognizerProbe: (req: RecognizerProbeRequest): Promise<RecognizerProbeResult> =>
      ipcRenderer.invoke(RECOGNIZER_PROBE_CHANNEL, req) as Promise<RecognizerProbeResult>,
    // the Vision panel's save/off write — a SEPARATE channel from
    // `settings.set` because the generic merge can never DELETE a key
    // (shared/recognizer.ts's own docstring on this channel spells out why);
    // `{recognizer: null}` is the only way to turn the fallback off.
    recognizerSet: (req: RecognizerSetRequest): Promise<SettingsMutationResult> =>
      ipcRenderer.invoke(RECOGNIZER_SET_CHANNEL, req) as Promise<SettingsMutationResult>,
    // W11-FIX (W13 live-dogfood finding): push fired after a real
    // request outcome updates a connection's advisory health (main's
    // `onProviderHealthEvent`). No payload — same "thin unsubscribe-returning
    // wrapper" shape as `onEnginesChanged` above; the listener re-invokes
    // `settings.get()` (settings-store.ts's `subscribeProviderHealth`).
    onProviderHealthChanged: (callback: () => void): (() => void) => {
      function listener(): void {
        callback();
      }
      ipcRenderer.on(PROVIDER_HEALTH_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PROVIDER_HEALTH_CHANGED_CHANNEL, listener);
    },
    // same payload-less push shape as `onProviderHealthChanged`
    // above — fired after main's throttled `lastQuota` write lands
    // (connection-quota.ts). The listener re-invokes `settings.get()`, so a
    // snapshot refresh now RE-SHOWS the line from the persisted document
    // instead of wiping the renderer's in-memory paint.
    onProviderQuotaChanged: (callback: () => void): (() => void) => {
      function listener(): void {
        callback();
      }
      ipcRenderer.on(PROVIDER_QUOTA_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PROVIDER_QUOTA_CHANGED_CHANNEL, listener);
    },
  },
  // (cut §9.2/§13.1): `customProvider.*` — four thin invoke wrappers
  // over the custom OpenAI-compatible model-provider CRUD + guarded
  // `/v1/models` preview fetch (main owns the URL/redirect/body-cap threat
  // model + vault custody in main/provider-ipc.ts). No credential ever
  // crosses back — every result carries only the persisted record (never a
  // key); `create`/`update` are the only two directions a plaintext key ever
  // travels, main-bound, exactly once per call.
  customProvider: {
    create: (req: CustomProviderCreateRequest): Promise<CustomProviderMutationResult> =>
      ipcRenderer.invoke(CUSTOM_PROVIDER_CREATE_CHANNEL, req) as Promise<CustomProviderMutationResult>,
    update: (req: CustomProviderUpdateRequest): Promise<CustomProviderMutationResult> =>
      ipcRenderer.invoke(CUSTOM_PROVIDER_UPDATE_CHANNEL, req) as Promise<CustomProviderMutationResult>,
    delete: (req: { id: string }): Promise<CustomProviderMutationResult> =>
      ipcRenderer.invoke(CUSTOM_PROVIDER_DELETE_CHANNEL, req) as Promise<CustomProviderMutationResult>,
    fetchModels: (
      req:
        | { id: string }
        | { connectionId: string }
        | { baseUrl: string; apiKey?: string; kind?: CustomProviderRecord["kind"]; draft?: true; catalogProviderId?: string; useCatalogModelsUrl?: boolean; transport?: "anthropic-messages" | "openai-chat-completions" | "openai-responses"; proxyRef?: string },
    ): Promise<FetchModelsOutcome> =>
      ipcRenderer.invoke(CUSTOM_PROVIDER_FETCH_MODELS_CHANNEL, req) as Promise<FetchModelsOutcome>,
  },
  // P7.19/F22 W2 (design/slice-P7.19-cut.md §3/§4): `mcpConfig.*` — five more
  // thin invoke wrappers over the MCP config-management channels (main owns


  // crosses the bridge (only tabId + scope + name/entry), and — custody §3 —
  // an env/header VALUE never crosses back in a get/scan response; a value
  // only travels in via upsert/edit `entry` payloads (write-only) or the
  // import-apply consent flag (values copied main-side, foreign file -> ours).
  mcpConfig: {
    openFile: (req: McpConfigOpenFileRequest): Promise<McpConfigOpenFileResult> =>
      ipcRenderer.invoke(MCP_CONFIG_OPEN_FILE_CHANNEL, req) as Promise<McpConfigOpenFileResult>,
    get: (req: McpConfigGetRequest = {}): Promise<McpConfigSnapshot> =>
      ipcRenderer.invoke(MCP_CONFIG_GET_CHANNEL, req) as Promise<McpConfigSnapshot>,
    upsert: (req: McpConfigUpsertRequest): Promise<McpConfigMutationResult> =>
      ipcRenderer.invoke(MCP_CONFIG_UPSERT_CHANNEL, req) as Promise<McpConfigMutationResult>,
    delete: (req: McpConfigDeleteRequest): Promise<McpConfigMutationResult> =>
      ipcRenderer.invoke(MCP_CONFIG_DELETE_CHANNEL, req) as Promise<McpConfigMutationResult>,
    setEnabled: (req: McpConfigSetEnabledRequest): Promise<McpConfigMutationResult> =>
      ipcRenderer.invoke(MCP_CONFIG_SET_ENABLED_CHANNEL, req) as Promise<McpConfigMutationResult>,
    promoteCompat: (req: McpConfigPromoteCompatRequest): Promise<McpConfigMutationResult> =>
      ipcRenderer.invoke(MCP_CONFIG_PROMOTE_COMPAT_CHANNEL, req) as Promise<McpConfigMutationResult>,
    importScan: (req: McpImportScanRequest = {}): Promise<McpImportScanResult> =>
      ipcRenderer.invoke(MCP_IMPORT_SCAN_CHANNEL, req) as Promise<McpImportScanResult>,
    importApply: (req: McpImportApplyRequest): Promise<McpImportApplyResult> =>
      ipcRenderer.invoke(MCP_IMPORT_APPLY_CHANNEL, req) as Promise<McpImportApplyResult>,
  },
  // `mcpSecrets.*` — write-only MCP secret store. `list` returns
  // names; `set`/`delete` return names. No channel returns a value.
  mcpSecrets: {
    list: (): Promise<McpSecretsListResult> =>
      ipcRenderer.invoke(MCP_SECRETS_LIST_CHANNEL) as Promise<McpSecretsListResult>,
    set: (req: { name: string; value: string }): Promise<McpSecretMutationResult> =>
      ipcRenderer.invoke(MCP_SECRET_SET_CHANNEL, req) as Promise<McpSecretMutationResult>,
    delete: (req: { name: string }): Promise<McpSecretMutationResult> =>
      ipcRenderer.invoke(MCP_SECRET_DELETE_CHANNEL, req) as Promise<McpSecretMutationResult>,
  },
  // `lspConfig.*` — four thin invoke wrappers over the
  // language-server management channels (catalog+detection+config status,
  // preset enable, disable, custom upsert). The renderer sends only
  // tabId/presetId/name/entry — never a path; detection answers carry only
  // booleans and a coarse source, never a resolved binary path.
  lspConfig: {
    status: (req: LspCatalogStatusRequest = {}): Promise<LspConfigStatus> =>
      ipcRenderer.invoke(LSP_CATALOG_STATUS_CHANNEL, req) as Promise<LspConfigStatus>,
    enable: (req: LspEnableRequest): Promise<LspMutationResult> =>
      ipcRenderer.invoke(LSP_ENABLE_CHANNEL, req) as Promise<LspMutationResult>,
    disable: (req: LspDisableRequest): Promise<LspMutationResult> =>
      ipcRenderer.invoke(LSP_DISABLE_CHANNEL, req) as Promise<LspMutationResult>,
    customUpsert: (req: LspCustomUpsertRequest): Promise<LspMutationResult> =>
      ipcRenderer.invoke(LSP_CUSTOM_UPSERT_CHANNEL, req) as Promise<LspMutationResult>,
  },
  agentMessageLinks: {
    lookup: request => ipcRenderer.invoke(AGENT_MESSAGE_LOOKUP_CHANNEL, request),
    focus: request => ipcRenderer.invoke(AGENT_MESSAGE_FOCUS_CHANNEL, request),
  } satisfies AgentMessageLinksBridge,
  sessionPeers: {
    get: (tabId) => ipcRenderer.invoke(SESSION_PEER_VIEW_CHANNEL, { tabId }),
    set: (change) => ipcRenderer.invoke(SESSION_PEER_SET_CHANNEL, change),
  } satisfies SessionPeerBridge,
  // `communication.*` — the Sessions API (local MCP for external
  // agents) control plane. The renderer sends a tabId for the per-session
  // switch; no path and no token ever cross this bridge.
  communication: {
    get: (): Promise<CommunicationGetResult> =>
      ipcRenderer.invoke(COMMUNICATION_GET_CHANNEL, {}) as Promise<CommunicationGetResult>,
    setEnabled: (enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_ENABLED_CHANNEL, { enabled }) as Promise<CommunicationMutationResult>,
    setPort: (port: number | null): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_PORT_CHANNEL, { port }) as Promise<CommunicationMutationResult>,
    regenerateToken: (): Promise<CommunicationRegenerateResult> =>
      ipcRenderer.invoke(COMMUNICATION_REGENERATE_TOKEN_CHANNEL, {}) as Promise<CommunicationRegenerateResult>,
    copyConfig: (client: CommunicationCopyClient): Promise<CommunicationCopyConfigResult> =>
      ipcRenderer.invoke(COMMUNICATION_COPY_CONFIG_CHANNEL, { client }) as Promise<CommunicationCopyConfigResult>,
    setDefaultAccess: (access: "off" | "on"): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_DEFAULT_ACCESS_CHANNEL, { access }) as Promise<CommunicationMutationResult>,
    setAgentTaskApprovals: (enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_AGENT_TASK_APPROVALS_CHANNEL, { enabled }) as Promise<CommunicationMutationResult>,
    setSessionAccess: (tabId: string, enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_SESSION_ACCESS_CHANNEL, { tabId, enabled }) as Promise<CommunicationMutationResult>,
    setSessionHandle: (tabId: string, handle: string | null): Promise<CommunicationHandleResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_SESSION_HANDLE_CHANNEL, { tabId, handle }) as Promise<CommunicationHandleResult>,
    setSessionApprovals: (tabId: string, enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_SET_SESSION_APPROVALS_CHANNEL, { tabId, enabled }) as Promise<CommunicationMutationResult>,
    // per-project "Allow agents to open tasks here". The sidebar sends its workspace identity (main canonicalises); Settings sends only main-listed exact keys.
    agentProjectsGet: (workspace: string): Promise<AgentProjectsGetResult> =>
      ipcRenderer.invoke(COMMUNICATION_AGENT_PROJECTS_GET_CHANNEL, { workspace }) as Promise<AgentProjectsGetResult>,
    agentProjectsSetEscalation: (workspace: string, enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_AGENT_PROJECTS_ESCALATION_CHANNEL, { workspace, enabled }) as Promise<CommunicationMutationResult>,
    agentProjectsSet: (workspace: string, enabled: boolean): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_AGENT_PROJECTS_SET_CHANNEL, { workspace, enabled }) as Promise<CommunicationMutationResult>,
    agentProjectsList: (): Promise<AgentProjectsListResult> =>
      ipcRenderer.invoke(COMMUNICATION_AGENT_PROJECTS_LIST_CHANNEL, {}) as Promise<AgentProjectsListResult>,
    agentProjectsOff: (key: string): Promise<CommunicationMutationResult> =>
      ipcRenderer.invoke(COMMUNICATION_AGENT_PROJECTS_OFF_CHANNEL, { key }) as Promise<CommunicationMutationResult>,
  },
  // the Settings scope dropdown's folder list. Opaque ids and
  // display fields only; no path is ever sent back through this bridge.
  scopeWorkspaces: {
    list: (): Promise<ScopeWorkspacesListResult> =>
      ipcRenderer.invoke(SCOPE_WORKSPACES_LIST_CHANNEL, {}) as Promise<ScopeWorkspacesListResult>,
    resolve: (ref: string): Promise<string | null> => ipcRenderer.invoke(SCOPE_WORKSPACES_RESOLVE_CHANNEL, { ref }) as Promise<string | null>,
  },
  // `browserAccess.*` — the per-session "Full browser access" switch.
  // The renderer names a tabId and a boolean only; main resolves the session, checks
  // the sender is the main window, and answers with the EFFECTIVE (trust-gated) value.
  browserAccess: {
    get: (): Promise<BrowserAccessGetResult> =>
      ipcRenderer.invoke(BROWSER_ACCESS_GET_CHANNEL, {}) as Promise<BrowserAccessGetResult>,
    set: (tabId: string, enabled: boolean): Promise<BrowserAccessSetResult> =>
      ipcRenderer.invoke(BROWSER_ACCESS_SET_CHANNEL, { tabId, enabled }) as Promise<BrowserAccessSetResult>,
    onChanged: (callback: (payload: BrowserAccessChangedPayload) => void): (() => void) => {
      function listener(_event: unknown, payload: BrowserAccessChangedPayload): void {
        callback(payload);
      }
      ipcRenderer.on(BROWSER_ACCESS_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(BROWSER_ACCESS_CHANGED_CHANNEL, listener);
    },
  },
  // P7.20/F23 W2 (design/slice-P7.20-cut.md §5): `skills.*` — seven thin invoke
  // wrappers over the skills management channels (main owns zod validation +
  // path custody + scope resolution in main/skills-ipc.ts). Same narrow rule

  // tabId + scope + candidate ids for import) — every mutator/reveal resolves
  // the real path main-side from its own fresh scan.
  skills: {
    list: (req: SkillsListRequest = {}): Promise<SkillsSnapshot> =>
      ipcRenderer.invoke(SKILLS_LIST_CHANNEL, req) as Promise<SkillsSnapshot>,
    setEnabled: (req: SkillsSetEnabledRequest): Promise<SkillsMutationResult> =>
      ipcRenderer.invoke(SKILLS_SET_ENABLED_CHANNEL, req) as Promise<SkillsMutationResult>,
    delete: (req: SkillsDeleteRequest): Promise<SkillsMutationResult> =>
      ipcRenderer.invoke(SKILLS_DELETE_CHANNEL, req) as Promise<SkillsMutationResult>,
    create: (req: SkillsCreateRequest): Promise<SkillsMutationResult> =>
      ipcRenderer.invoke(SKILLS_CREATE_CHANNEL, req) as Promise<SkillsMutationResult>,
    reveal: (req: SkillsRevealRequest): Promise<SkillsRevealResult> =>
      ipcRenderer.invoke(SKILLS_REVEAL_CHANNEL, req) as Promise<SkillsRevealResult>,
    importScan: (req: SkillsImportScanRequest = {}): Promise<SkillsImportScanResult> =>
      ipcRenderer.invoke(SKILLS_IMPORT_SCAN_CHANNEL, req) as Promise<SkillsImportScanResult>,
    importApply: (req: SkillsImportApplyRequest): Promise<SkillsImportApplyResult> =>
      ipcRenderer.invoke(SKILLS_IMPORT_APPLY_CHANNEL, req) as Promise<SkillsImportApplyResult>,
  },
  // P7.21/F21 W2 (design/slice-P7.21-cut.md §4): `subagents.*` — seven thin
  // invoke wrappers over the subagents editor channels (main owns zod
  // validation + path custody in main/subagents-ipc.ts). Same narrow rule

  // sourceKind (read/save/delete/reveal identity) or tabId + scope + draft
  // (create); preview carries only the draft being edited (no identity).
  subagents: {
    list: (req: SubagentsListRequest = {}): Promise<SubagentsSnapshot> =>
      ipcRenderer.invoke(SUBAGENTS_LIST_CHANNEL, req) as Promise<SubagentsSnapshot>,
    read: (req: SubagentsReadRequest): Promise<SubagentReadResult> =>
      ipcRenderer.invoke(SUBAGENTS_READ_CHANNEL, req) as Promise<SubagentReadResult>,
    save: (req: SubagentsSaveRequest): Promise<SubagentsMutationResult> =>
      ipcRenderer.invoke(SUBAGENTS_SAVE_CHANNEL, req) as Promise<SubagentsMutationResult>,
    create: (req: SubagentsCreateRequest): Promise<SubagentsMutationResult> =>
      ipcRenderer.invoke(SUBAGENTS_CREATE_CHANNEL, req) as Promise<SubagentsMutationResult>,
    delete: (req: SubagentsDeleteRequest): Promise<SubagentsMutationResult> =>
      ipcRenderer.invoke(SUBAGENTS_DELETE_CHANNEL, req) as Promise<SubagentsMutationResult>,
    reveal: (req: SubagentsRevealRequest): Promise<SubagentsRevealResult> =>
      ipcRenderer.invoke(SUBAGENTS_REVEAL_CHANNEL, req) as Promise<SubagentsRevealResult>,
    preview: (req: SubagentsPreviewRequest): Promise<SubagentsPreviewResult> =>
      ipcRenderer.invoke(SUBAGENTS_PREVIEW_CHANNEL, req) as Promise<SubagentsPreviewResult>,
  },
  // P7.22/F19 W2 (design/slice-P7.22-cut.md §2-D5): `profile.*` — three thin
  // invoke wrappers over the Profile-stats channels (main owns zod validation
  // + the user-scope dir resolution in main/profile-ipc.ts). Same narrow rule

  // no argument at all — main resolves the dir itself from its own home +
  // config read; setTelemetry carries only a boolean).
  profile: {
    getStats: (): Promise<ProfileStatsResult> =>
      ipcRenderer.invoke(PROFILE_STATS_GET_CHANNEL) as Promise<ProfileStatsResult>,
    // S3: the instant, cache-only view (no directory scan main-side).
    getStatsCached: (): Promise<ProfileStatsCachedResult> =>
      ipcRenderer.invoke(PROFILE_STATS_CACHED_CHANNEL) as Promise<ProfileStatsCachedResult>,
    // S3: drop the cache and start over — still budget-cut, so this
    // returns promptly with a backlog rather than blocking on the whole dir.
    rebuildStats: (): Promise<ProfileStatsResult> =>
      ipcRenderer.invoke(PROFILE_STATS_REBUILD_CHANNEL) as Promise<ProfileStatsResult>,
    setTelemetry: (enabled: boolean): Promise<ProfileTelemetrySetResult> =>
      ipcRenderer.invoke(PROFILE_TELEMETRY_SET_CHANNEL, { enabled } satisfies ProfileTelemetrySetRequest) as Promise<ProfileTelemetrySetResult>,
    revealDir: (): Promise<ProfileRevealDirResult> =>
      ipcRenderer.invoke(PROFILE_REVEAL_DIR_CHANNEL) as Promise<ProfileRevealDirResult>,
  },
  // Slice 2.6 (design §6): auto-updater — three FIXED invoke wrappers (no

  // status subscription. `onUpdateStatus` is the one callback-shaped surface
  // here: contextBridge proxies the callback itself (not a MessagePort, so
  // this does NOT need the window.postMessage port-forwarding dance above),
  // and returns an unsubscribe that removes the underlying ipcRenderer
  // listener — the standard secure pattern for a push channel across the
  // bridge (never expose raw `ipcRenderer.on` to the renderer).
  updates: {
    check: (): Promise<UpdateActionResult> =>
      ipcRenderer.invoke(UPDATE_CHECK_CHANNEL) as Promise<UpdateActionResult>,
    download: (): Promise<UpdateActionResult> =>
      ipcRenderer.invoke(UPDATE_DOWNLOAD_CHANNEL) as Promise<UpdateActionResult>,
    install: (): Promise<UpdateActionResult> =>
      ipcRenderer.invoke(UPDATE_INSTALL_CHANNEL) as Promise<UpdateActionResult>,
    // defect 2: darwin honest-manual-path action — opens the fixed
    // GitHub Releases URL (main-side constant, no argument crosses here).
    openReleasesPage: (): Promise<UpdateActionResult> =>
      ipcRenderer.invoke(UPDATE_OPEN_RELEASES_CHANNEL) as Promise<UpdateActionResult>,
    onUpdateStatus: (callback: (status: UpdateStatus) => void): (() => void) => {
      function listener(_event: unknown, status: UpdateStatus): void {
        callback(status);
      }
      ipcRenderer.on(UPDATE_STATUS_CHANNEL, listener);
      return () => ipcRenderer.removeListener(UPDATE_STATUS_CHANNEL, listener);
    },
  },
  // Custom titlebar (design/ui-track custom-titlebar §4): the platform the
  // renderer branches its chrome on (clamped to the 3 desktop platforms), plus
  // the caption-button invoke-API. First three take NO argument (main reads only

  // `updates.onUpdateStatus` above — subscribe to the push channel, return an
  // unsubscribe that removes the underlying listener (never expose raw
  // `ipcRenderer.on` to the renderer).
  platform: (["darwin", "win32", "linux"].includes(process.platform)
    ? process.platform
    : "linux") as DesktopPlatform,
  // Entry NAMES under the filesystem root, for the composer's slash guard: it
  // is what tells an absolute path (`/tmp`, `/Users`) from a mistyped command
  // (`/foo`). No argument is sent and no path comes back (main/path-roots-ipc.ts).
  paths: {
    roots: (): Promise<PathRootsResult> => ipcRenderer.invoke(PATH_ROOTS_CHANNEL) as Promise<PathRootsResult>,
  },
  // `artifacts.*` — the chat-artifact control plane. The renderer
  // supplies only tabId + the model-authored path from the transcript; main
  // (main/artifacts-ipc.ts) re-checks containment (workspace / ~/.anycode /
  // tmpdir, symlink-resolved) and the image-extension allowlist before any
  // read/open/reveal. Image bytes cross back base64-encoded (a `file://`
  // URL would never pass CSP); `open` is gated main-side on the image allowlist.
  // The one other `shell.openPath` caller is `claudeTaskOutput.open` below: it takes ids (+ an optional path hint)
  // and main re-validates the file lives in Claude's own tasks dir, is user-owned and non-executable.
  claudeTaskOutput: {
    read: (request: { taskId: string; sessionRef: string; outputFile?: string }): Promise<{ ok: true; content: string; truncated: boolean } | { ok: false; reason: "unavailable" }> => ipcRenderer.invoke("anycode:claude-task-output-read", request),
    open: (request: { taskId: string; sessionRef: string; outputFile?: string }): Promise<{ ok: boolean }> => ipcRenderer.invoke("anycode:claude-task-output-open", request),
  },
  artifacts: {
    readImage: (tabId: string, path: string): Promise<ArtifactReadImageResult> =>
      ipcRenderer.invoke(ARTIFACT_READ_IMAGE_CHANNEL, { tabId, path }) as Promise<ArtifactReadImageResult>,
    open: (tabId: string, path: string): Promise<ArtifactActionResult> =>
      ipcRenderer.invoke(ARTIFACT_OPEN_CHANNEL, { tabId, path }) as Promise<ArtifactActionResult>,
    reveal: (tabId: string, path: string): Promise<ArtifactActionResult> =>
      ipcRenderer.invoke(ARTIFACT_REVEAL_CHANNEL, { tabId, path }) as Promise<ArtifactActionResult>,
    // explicit per-path consent that unlocks preview (and skips
    // main's OS-confirmation modal for the SAME path on a later Open) for a
    // path outside the allowed roots. Never widens the extension/size gates.
    allow: (tabId: string, path: string): Promise<ArtifactAllowResult> =>
      ipcRenderer.invoke(ARTIFACT_ALLOW_CHANNEL, { tabId, path }) as Promise<ArtifactAllowResult>,
    // Night-track wave-1 (owner ask): user click on a local .html/.htm/.md
    // artifact link opens/reopens it in the PreviewHost window — the only
    // way back in once the user has closed it, short of an agent turn.
    preview: (tabId: string, path: string): Promise<PreviewResult<PreviewOpenSuccess>> =>
      ipcRenderer.invoke(ARTIFACT_PREVIEW_CHANNEL, { tabId, path }) as Promise<PreviewResult<PreviewOpenSuccess>>,
    // slice 2: batched yes/no probe for path candidates a plain-text
    // scan found (markdown/path-spans.ts) — never opens/reads/reveals
    // anything, so it's safe to call on every render, unlike `preview` above.
    previewable: (tabId: string, paths: string[]): Promise<ArtifactPreviewableResult> =>
      ipcRenderer.invoke(ARTIFACT_PREVIEWABLE_CHANNEL, { tabId, paths }) as Promise<ArtifactPreviewableResult>,
  },
  // CUT.md §2.1/§3 96-P2: `window.anycode.previewPanel` — NOT under the
  // existing `artifacts.preview` click-to-open method above (different
  // plane: that one opens/reopens a click-to-open window preview; this group
  // is the panel-gating/bounds/select/close/list/transfer control plane).
  previewPanel: {
    setState: (payload: PreviewPanelStatePayload): Promise<void> =>
      ipcRenderer.invoke(PREVIEW_PANEL_SET_STATE_CHANNEL, payload) as Promise<void>,
    // Deliberate one-way send (D9) — no invoke round trip for a
    // high-frequency, fire-and-forget bounds report.
    setBounds: (bounds: PreviewPanelBounds): void => {
      ipcRenderer.send(PREVIEW_PANEL_SET_BOUNDS_CHANNEL, bounds);
    },
    select: (tabId: string, previewId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(PREVIEW_PANEL_SELECT_CHANNEL, { tabId, previewId }) as Promise<{ ok: boolean; error?: string }>,
    close: (tabId: string, previewId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(PREVIEW_CLOSE_CHANNEL, { tabId, previewId }) as Promise<{ ok: boolean; error?: string }>,
    list: (tabId: string): Promise<PreviewChangedPayload> =>
      ipcRenderer.invoke(PREVIEW_LIST_CHANNEL, { tabId }) as Promise<PreviewChangedPayload>,
    // Exposed here (P2); the main handler lands in 96-P3 (CUT §2.1/§3) — no
    // caller in this slice's renderer UI invokes it yet.
    setContainer: (
      tabId: string,
      previewId: string,
      container: PreviewContainerKind,
    ): Promise<PreviewSetContainerResult> =>
      ipcRenderer.invoke(PREVIEW_SET_CONTAINER_CHANNEL, { tabId, previewId, container }) as Promise<PreviewSetContainerResult>,
    onChanged: (callback: (payload: PreviewChangedPayload) => void): (() => void) => {
      function listener(_event: unknown, payload: PreviewChangedPayload): void {
        callback(payload);
      }
      ipcRenderer.on(PREVIEW_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PREVIEW_CHANGED_CHANNEL, listener);
    },
  },
  // `window.anycode.mdPreview` — the native DOM markdown preview's
  // doc control plane (CUT.md CONTRACTS). `read` (M1) is also what a Reload
  // click re-invokes — main never caches, so there is no separate "reload"
  // method. `navigate` (M2) follows a local `.md` link, replacing the
  // preview's content in place (same `previewId`, no history stack).
  mdPreview: {
    read: (tabId: string, previewId: string): Promise<MdDocReadResult> =>
      ipcRenderer.invoke(MD_PREVIEW_READ_CHANNEL, { tabId, previewId }) as Promise<MdDocReadResult>,
    navigate: (tabId: string, previewId: string, href: string): Promise<MdDocReadResult> =>
      ipcRenderer.invoke(MD_PREVIEW_NAVIGATE_CHANNEL, { tabId, previewId, href }) as Promise<MdDocReadResult>,
  },
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke(WINDOW_MINIMIZE_CHANNEL) as Promise<void>,
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke(WINDOW_TOGGLE_MAXIMIZE_CHANNEL) as Promise<void>,
    close: (): Promise<void> => ipcRenderer.invoke(WINDOW_CLOSE_CHANNEL) as Promise<void>,
    getState: (): Promise<WindowState> => ipcRenderer.invoke(WINDOW_STATE_GET_CHANNEL) as Promise<WindowState>,
    onWindowState: (callback: (state: WindowState) => void): (() => void) => {
      function listener(_event: unknown, state: WindowState): void {
        callback(state);
      }
      ipcRenderer.on(WINDOW_STATE_CHANNEL, listener);
      return () => ipcRenderer.removeListener(WINDOW_STATE_CHANNEL, listener);
    },
  },
});
}

// The detached md popout's NARROW document bridge — behind the SAME
// isRendererUrl gate as the full bridge above, so it exists only while this
// window shows the app's own renderer; a document that somehow navigated
// away has no `window.anycode` at all (md-preview-bridge.ts).
if (rendererUrl && mdPreviewWindow && isRendererUrl(window.location.href, rendererUrl)) {
  exposeMdPreviewBridge();
}
