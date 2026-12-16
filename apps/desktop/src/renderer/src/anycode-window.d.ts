import type { ChildWorktreeRequest, ChildWorktreeView } from "../../shared/child-worktree-view.js";
/**
 * Canonical ambient type for preload's contextBridge surface (design
 * phase-2.md §3.2). Task 2.1.4 (App.tsx) and task 2.1.5 (SessionPicker.tsx)
 * each declared their own local `declare global` for `window.anycode` while
 * building in parallel against the same frozen shared/tabs.ts contract —
 * task 2.1.6 dedupes both into this single ambient module, typed directly
 * against the real preload implementation (preload/index.ts).
 *
 * A `.d.ts` with a top-level `import type` is itself a module, so the
 * augmentation must be wrapped in `declare global` + a top-level `export {}`
 * to actually merge into the global `Window` interface.
 */
// duplicated from main/artifacts-ipc.ts's result shapes (preload's
// own copies are not exported to the renderer tsconfig; same "duplicated on
// purpose" convention as preload's channel literals).
type ArtifactReadImageResult =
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

type ArtifactActionResult =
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

// duplicated from main/artifacts-ipc.ts's ArtifactAllowResult (and
// preload's own mirror of it) — same "duplicated on purpose" convention.
type ArtifactAllowResult = { ok: true; realPath: string } | { ok: false; reason: "no_workspace" | "not_found" };

// slice 2: duplicated from main/artifacts-ipc.ts's previewable-probe
// result (and preload's own mirror of it) — same "duplicated on purpose"
// convention. `paths` is the subset of the CALLER'S OWN strings that
// verified — never a resolved realpath.
type ArtifactPreviewableResult = { paths: string[] };

import type { PreviewOpenSuccess, PreviewResult } from "../../shared/preview";
// CUT.md §2.1/§3 96-P2: mirrors the SAME preview-panel wire types declared in
// shared/preview-panel.ts (a frozen shared/** contract, imported directly —
// unlike the Codex/Claude/etc. shapes above, which are DUPLICATED because
// their source of truth lives in a main/**-only file this bundle can't import).
import type {
  PreviewChangedPayload,
  PreviewContainerKind,
  PreviewPanelBounds,
  PreviewPanelStatePayload,
  PreviewSetContainerResult,
} from "../../shared/preview-panel";
// M1: native DOM markdown preview's doc-read contract — a frozen
// shared/** contract, imported directly (same convention as preview-panel above).
import type { MdDocReadResult } from "../../shared/md-preview";
import type {
  AvailableEngines,
  CloseTabResult,
  CreateTabRequest,
  CreateTabResult,
  DeleteSessionResult,
  DeleteSessionsOlderResult,
  SessionSummary,
  TabRebindRequest,
  TabRebindResult,
  WorkspacePickResult,
} from "../../shared/tabs";
// CUT-S2 §2.5/§10.8.1: `WireHistoryItem` read type-only off
// shared/protocol.ts (unrestricted read access; only EDITING
// apps/desktop/src/shared/** is out of this slice's fence).
import type { WireHistoryItem } from "../../shared/protocol";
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
  ProviderConnection,
  SecretKey,
  SettingsMutationResult,
  SettingsPatch,
  SettingsSnapshot,
} from "../../shared/settings";
// the proxy-registry contract (a frozen shared/** module, imported
// directly — same convention as preview-panel/md-preview above).
import type {
  ProxyCheckRequest,
  ProxyCheckResult,
  ProxyProfileDeleteRequest,
  ProxyProfileDeleteResult,
  ProxyProfileUpsertRequest,
  ProxyRefSetRequest,
} from "../../shared/proxy";
// the vision-fallback recognizer's probe + save/off contracts (a
// frozen shared/** module, imported directly — same convention as
// preview-panel/md-preview above).
import type { RecognizerProbeRequest, RecognizerProbeResult, RecognizerSetRequest } from "../../shared/recognizer";
import type {
  AgentProjectsGetResult,
  AgentProjectsListResult,
  CommunicationCopyClient,
  CommunicationCopyConfigResult,
  CommunicationGetResult,
  CommunicationHandleResult,
  CommunicationMutationResult,
  CommunicationRegenerateResult,
} from "../../shared/communication-config";
import type { ScopeWorkspacesListResult } from "../../shared/scope-workspaces";
import type { PathRootsResult } from "../../shared/path-roots";
import type {
  BrowserAccessChangedPayload,
  BrowserAccessGetResult,
  BrowserAccessSetResult,
} from "../../shared/browser-access";
import type {
  WorkspaceTrustDecideRequest,
  WorkspaceTrustDecideResult,
  WorkspaceTrustForgetRequest,
  WorkspaceTrustForgetResult,
  WorkspaceTrustListResult,
} from "../../shared/workspace-trust";

import type {
  McpConfigDeleteRequest,
  McpConfigGetRequest,
  McpConfigOpenFileRequest,
  McpConfigOpenFileResult,
  McpConfigMutationResult,
  McpConfigPromoteCompatRequest,
  McpConfigSetEnabledRequest,
  McpConfigSnapshot,
  McpConfigUpsertRequest,
  McpImportApplyRequest,
  McpImportApplyResult,
  McpImportScanRequest,
  McpImportScanResult,
} from "../../shared/mcp-config";
import type { McpSecretMutationResult, McpSecretsListResult } from "../../shared/mcp-secrets";
// Settings → Language servers invoke-API (mirror of preload's
// `lspConfig.*` wrappers over shared/lsp-config.ts).
import type {
  LspCatalogStatusRequest,
  LspConfigStatus,
  LspCustomUpsertRequest,
  LspDisableRequest,
  LspEnableRequest,
  LspMutationResult,
} from "../../shared/lsp-config";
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
} from "../../shared/skills-config";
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
} from "../../shared/subagents-config";
import type {
  PluginInstallSourceRequest,
  PluginsApproveMcpRequest,
  PluginsChangedReason,
  PluginsCheckUpdatesRequest,
  PluginsCheckUpdatesResult,
  PluginsInstallCommitRequest,
  PluginsInstallCommitResult,
  PluginsInstallPrepareRequest,
  PluginsInstallPrepareResult,
  PluginsListRequest,
  PluginsMutationResult,
  PluginsRemoveRequest,
  PluginsRevealRequest,
  PluginsRevealResult,
  PluginsRollbackRequest,
  PluginsSetAutoUpdateRequest,
  PluginsSetEnabledRequest,
  PluginsSetPinnedRequest,
  PluginsSnapshot,
  PluginsUpdateRequest,
  PluginServiceView,
} from "../../shared/plugins-config";
import type {
  ProfileRevealDirResult,
  ProfileStatsCachedResult,
  ProfileStatsResult,
  ProfileTelemetrySetResult,
} from "../../shared/profile-config";
import type { UpdateActionResult, UpdateStatus } from "../../shared/updates";
import type { DiagnosticsExportRequest, DiagnosticsPreviewResult, DiagnosticsSaveResult } from "../../shared/diagnostics";
import type { DesktopPlatform, WindowState } from "../../shared/window";
import type { CodexDoctorReport } from "../../shared/codex-doctor";
import type { ClaudeDoctorReport } from "../../shared/claude-doctor";

// (design/slice-codex-fixes-cut.md §2(g)/§3.8): mirrors the SAME
// duplicated shapes declared in preload/index.ts (that file's own header
// explains why — `shared/**` froze read-only after block C0, so these small
// wire interfaces are kept in sync by contract, the same "duplicated on
// purpose" precedent as every channel-name literal in this codebase that
// crosses a layering boundary shared/** can no longer mediate).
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

// (codex-profiles cut §2/§4, amended §A1): mirrors the SAME
// duplicated shapes declared in preload/index.ts and main/codex-ipc.ts.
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

// (codex-profiles cut §7, amended §A4): mirrors main/codex-install.ts.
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

// (codex-profiles cut §8.8): mirrors the SAME duplicated shapes
// declared in preload/index.ts (that file's own header explains why
// `CodexRolloutImportReportView` deliberately narrows main's own
// `RolloutImportReport` — it omits `items`, an `@anycode/core` type this
// bundle never imports; the renderer only ever needs the preview's
// stats/warnings/meta).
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

// (cut §9.2/§13.1): mirrors the SAME duplicated shapes declared in
// preload/index.ts and main/provider-ipc.ts. `CustomProviderRecord` itself
// IS a frozen shared/** type, imported above.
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
  | "empty_models"
  | "read_only"
  | "stale_fetch";

// a successful fetch may carry live per-model capabilities
// (OpenRouter-style reasoning meta); both fields are optional additive metadata.
export type FetchModelsOutcome =
  | { ok: true; models: { id: string; reasoning?: boolean; effortLevels?: string[]; imageInput?: true; contextWindow?: number; maxOutputTokens?: number; pricing?: { input: number; cachedInput: number; output: number } }[]; incompatibleModels?: string[]; source?: { guard: string; targetUrl: string; baseUrl: string; transport: ProviderTransportId | ""; modelRoutes?: ProviderConnection["modelRoutes"] } }
  | { ok: false; reason: FetchModelsFailureReason };

export interface CustomProviderCreateRequest {
  name: string;
  baseUrl: string;
  kind: CustomProviderRecord["kind"];
  // optional — a keyless local endpoint sets `authOptional: true`
  // instead. A non-empty key is authoritative (see main/provider-ipc.ts).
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

// SLICE-CC A4 (cut §1.2): mirrors the SAME duplicated shapes declared in
// preload/index.ts and main/claude-ipc.ts.
export interface ClaudeOnboardingSnapshot {
  report: ClaudeDoctorReport;
  binaryPath: string | null;
  source: "env" | "settings" | "path" | "common" | "picker" | "none";
  checkedAt: string;
}

export type ClaudePickBinaryResult =
  | { ok: true; snapshot: ClaudeOnboardingSnapshot }
  | { ok: false; reason: "cancelled" | "invalid" };

// SLICE-CC-LOGIN (cut §4): mirrors the SAME duplicated shape
// declared in preload/index.ts and main/claude-ipc.ts.
export type ClaudeLoginStartResult =
  | { ok: true; snapshot: ClaudeOnboardingSnapshot }
  | { ok: false; reason: "busy" | "unsupported" | "cancelled" | "timeout" | "failed" };

// CUT-S2 §2.5/§10.8.1 (slice S2c C4): mirrors the SAME duplicated
// shape declared in preload/index.ts and main/tab-ipc.ts.
export type ChildHistoryResult =
  | { ok: true; items: WireHistoryItem[]; running?: true }
  | { ok: false; reason: "invalid_id" | "not_found" };

declare global {
  interface Window {
    anycode: {
      childWorktrees(request: ChildWorktreeRequest): Promise<ChildWorktreeView>;
      getPathForFile: (file: File) => string;
      homeDirectory(): Promise<string>;
      renameSession(request: import("../../shared/tabs.js").SessionRenameRequest): Promise<import("../../shared/tabs.js").SessionRenameResult>;
      tabBootstrap(): Promise<import("../../shared/tabs.js").TabBootstrap>;
      selectTab(tabId: string): void;
      createTab(request: CreateTabRequest): Promise<CreateTabResult>;
      closeTab(tabId: string): Promise<CloseTabResult>;
      // cut-2: re-bind a running tab's session to another provider
      // connection (drill-down pick on the model chip). Fail-closed — every
      // refusal leaves the tab on its original connection.
      tabRebind(request: TabRebindRequest): Promise<TabRebindResult>;
      listSessions(limit?: number): Promise<SessionSummary[]>;
      // hard-delete one persisted session + its cascade; main's
      // active-session gate (`reason:"active"`) is the authority.
      deleteSession(sessionId: string): Promise<DeleteSessionResult>;
      // bulk delete-older; `dryRun` counts without deleting.
      deleteSessionsOlder(workspace: string, olderThanDays: number, dryRun?: boolean): Promise<DeleteSessionsOlderResult>;
      // CUT-S2 §2.5/§10.8.1 (slice S2c C4): the read-only
      // completed-child transcript lookup — main authorizes by
      // (parentSessionId, spawnToolCallId) relationship before touching
      // persistence; no childSessionId ever crosses this bridge.
      childHistory(parentSessionId: string, spawnToolCallId: string): Promise<ChildHistoryResult>;
      pickWorkspace(): Promise<WorkspacePickResult>;
      listAvailableEngines(): Promise<AvailableEngines>;
      // (design/slice-codex-fixes-cut.md §5.5): push fired after any
      // step that could flip `listAvailableEngines()`'s result. No payload —
      // returns an unsubscribe, same shape as `updates.onUpdateStatus`/
      // `window.onWindowState` below.
      onEnginesChanged(callback: () => void): () => void;
      // (design/slice-codex-fixes-cut.md §2(g)): Codex onboarding
      // invoke-API. No token/credential value ever crosses this bridge in
      // either direction — every result carries only status/version/account
      // type+plan (custody).
      codex: {
        // `profileId` (cut §4.2): omitted diagnoses/signs into the
        // ACTIVE profile. `force` true bypasses main's doctor TTL
        // cache (explicit "Recheck all"); omitted reuses a fresh cached verdict.
        recheck(profileId?: string, force?: boolean): Promise<CodexOnboardingSnapshot>;
        pickBinary(): Promise<CodexPickBinaryResult>;
        // adopt a path main itself listed as an
        // alternate in its latest doctor report — the error card's
        // "Use <path>" buttons. A user gesture per switch; never a silent
        // substitution.
        useBinary(binaryPath: string): Promise<CodexUseBinaryResult>;
        loginStart(profileId?: string, mode?: import("../../shared/codex-login.js").CodexLoginMode): Promise<CodexLoginStartResult>;
        onLoginProgress(callback: (progress: import("../../shared/codex-login.js").CodexDeviceCodeProgress) => void): () => void;
        loginCancel(): Promise<void>;
        loginOpenDevicePage(): Promise<void>;
        // (cut §2/§4): the profile control-plane — settings/fs
        // mutations only, no spawns. No credential value ever crosses this
        // bridge (custody, cut §4.4).
        listProfiles(): Promise<CodexProfilesSnapshot>;
        createProfile(request: CodexProfileCreateRequest): Promise<CodexProfileCreateResult>;
        deleteProfile(id: string): Promise<CodexProfileGuardResult>;
        setActiveProfile(id: string): Promise<CodexProfileGuardResult>;
        repairProfileLink(id: string): Promise<CodexProfileGuardResult>;
        // Session account line (context popover): the account THIS tab runs on
        // — registry id + label + whether it is the default for new sessions.
        // Read-only presentation data; never a credential or a path.
        tabAccount(tabId: string): Promise<import("../../shared/codex-account.js").CodexTabAccountResult>;
        /**
         * Usage-limit escape hatch: copy this thread's rollout into `accountId`'s
         * own Codex home and open a NEW tab resuming the thread there. The
         * current tab keeps its account. `detail` is a sentence to show as-is.
         */
        continueOnAccount(tabId: string, accountId: string): Promise<import("../../shared/codex-account.js").CodexContinueResult>;
        // (cut §7, amended §A4): the binary/manifest control plane.
        install(version?: string): Promise<CodexInstallResult>;
        acceptRisk(version: string): Promise<{ ok: boolean; error?: string }>;
        supportStatus(): Promise<CodexSupportStatusResult>;
        manifestRefresh(): Promise<CodexManifestRefreshResult>;
        // (cut §8.8): the rollout-import control plane — a profile's
        // sessions dir is resolved main-side from `profileId` alone, never a
        // renderer-supplied path. `rolloutImport`'s `model` is the one piece
        // of new-session identity the renderer supplies (continuing an
        // imported conversation on a different model is the whole point).
        rolloutList(profileId: string): Promise<CodexRolloutListResult>;
        rolloutPreview(profileId: string, fileName: string): Promise<CodexRolloutPreviewResult>;
        rolloutImport(profileId: string, fileName: string, model: string): Promise<CodexRolloutImportResult>;
        // (D-S4-8): the consent-card "Trust this binary" action.
        // `path` ONLY — the fingerprint is computed entirely main-side.
        trustBinary(path: string): Promise<SettingsMutationResult>;
      };
      // SLICE-CC A4 (cut §1.2): Claude onboarding invoke-API — a minimal
      // subset of `codex` above (no login/profile/quota surface in CC-A). No
      // token/credential/account value ever crosses this bridge in either
      // direction — every result carries only status/version (custody).
      claude: {
        recheck(): Promise<ClaudeOnboardingSnapshot>;
        pickBinary(): Promise<ClaudePickBinaryResult>;
        // SLICE-CC-LOGIN (cut §4): the native subscription-login
        // invoke-API — no token/credential value ever crosses this bridge.
        loginStart(): Promise<ClaudeLoginStartResult>;
        loginCancel(): Promise<void>;
        // (D-S4-8): the consent-card "Trust this binary" action —
        // the codex mirror, same GRANT channel (engine-agnostic, D-S4-1).
        trustBinary(path: string): Promise<SettingsMutationResult>;
        // Doctor-spawn-loop fix: pushes the fresh snapshot itself after every
        // recheck/pick/login step — same "thin unsubscribe-returning wrapper"
        // shape as `onProviderHealthChanged` below, but payload-carrying (same
        // shape as `updates.onUpdateStatus`/`window.onWindowState`).
        onSnapshotChanged(callback: (snapshot: ClaudeOnboardingSnapshot) => void): () => void;
      };
      // the answer to a folder's project-trust question (tab id + decision only).
      // Settings list/forget — forget takes ONLY a key main listed.
      workspaceTrust: {
        decide(request: WorkspaceTrustDecideRequest): Promise<WorkspaceTrustDecideResult>;
        list(): Promise<WorkspaceTrustListResult>;
        forget(request: WorkspaceTrustForgetRequest): Promise<WorkspaceTrustForgetResult>;
      };
      // GitHub #18: Environment menu -> "Export diagnostics…" for the active
      // session. The request names the tree root only; preview returns the
      // already-anonymised text, save opens the native dialog.
      diagnostics: {
        exportPerformance(): Promise<{ path?: string; canceled?: boolean; error?: string }>;
        preview(request: DiagnosticsExportRequest): Promise<DiagnosticsPreviewResult>;
        save(request: DiagnosticsExportRequest): Promise<DiagnosticsSaveResult>;
      };
      // Slice 2.2 (design §3): settings + secret-vault invoke-API. A decrypted
      // secret is never returned — setSecret is the only value-carrying call.
      settings: {
        setupExport(): Promise<{ ok?: true; canceled?: true; error?: string }>;
        setupPreview(): Promise<{ ok?: true; canceled?: true; error?: string; connections?: Array<{ name: string; matches: string[]; baseUrl: string; existingBaseUrls: string[]; runtimeBaseUrl: string; canUpdate: boolean }>; roleProfiles?: Array<{ name: string; matches: string[] }> }>;
        setupApply(choices: { connections: Record<string, "update-existing" | "add-copy" | "skip">; roleProfiles: Record<string, "update-existing" | "add-copy" | "skip"> }): Promise<{ ok?: true; error?: string; addedIds?: string[] }>;
        refreshMiniMaxQuota(connectionId?: string): Promise<void>;
        refreshOpenCodeGoQuota(connectionId?: string): Promise<void>;
        refreshGlmQuota(connectionId?: string): Promise<void>;
        get(): Promise<SettingsSnapshot>;
        set(patch: SettingsPatch): Promise<SettingsMutationResult>;
        setSecret(key: SecretKey, value: string): Promise<SettingsMutationResult>;
        clearSecret(key: SecretKey): Promise<SettingsMutationResult>;
        addRule(rule: PermissionRuleAddRequest): Promise<SettingsMutationResult>;
        // (D-S4-7): revokes ONE trusted-binary consent by path.
        binaryTrustRevoke(path: string): Promise<SettingsMutationResult>;
        // Slice 2.5 (design §4.5): interactive OAuth sign-in / cancel. No token
        // ever returns — oauthStart resolves with a fresh snapshot on success.
        // `connectionId` (W12-FIX §1, additive/optional): scopes the
        // sign-in to one connection; omitted preserves the legacy provider-scoped
        // findOrCreate behavior byte-for-byte.
        oauthStart(providerId: string, connectionId?: string): Promise<OAuthStartResult>;
        oauthCancel(providerId: string): Promise<void>;
        // W10: main-authoritative connection metadata update (ModelPill's
        // model/effort write path, off the v1-patch shim). Never carries a secret.
        connectionUpdate(req: ConnectionUpdateRequest): Promise<SettingsMutationResult>;
        // W12: the connections grid/drawer's remaining CRUD surface.
        // Never carries a secret; resolves with a fresh snapshot.
        connectionCreate(req: ConnectionCreateRequest): Promise<SettingsMutationResult>;
        connectionSetActive(req: ConnectionSetActiveRequest): Promise<SettingsMutationResult>;
        connectionDelete(req: ConnectionDeleteRequest): Promise<SettingsMutationResult>;
        connectionCheck(req: ConnectionCheckRequest): Promise<SettingsMutationResult>;
        // W11-FIX (W13 live-dogfood finding): push fired after a real
        // request outcome updates a connection's advisory health — no payload,
        // same shape as `onEnginesChanged` above.
        onProviderHealthChanged(callback: () => void): () => void;
        // push fired after main's throttled `lastQuota` write
        // lands (connection-quota.ts) — same payload-less shape as
        // `onProviderHealthChanged` above.
        onProviderQuotaChanged(callback: () => void): () => void;
        // the named proxy registry (shared/proxy.ts). `upsert`
        // without an id CREATES and reports the minted id back as
        // `createdProxyProfileId`; `delete` REFUSES while any scope still
        // references the profile and names the consumers in the refusal;
        // `refSet` points ONE app/engine scope at a profile (a connection's ref
        // rides connection-create/update instead); `check` spawns a probe child
        // with the profile's materialised env.
        //
        // The password action on `upsert` and the target/verdict shape on
        // `check` are written out here rather than imported: they are the two
        // contracts the design review reshaped (H-01, B-11) after lane A froze
        // its first cut, and this is the same "duplicated on purpose"
        // convention this file already uses for shapes it cannot import. The
        // upsert/check REQUEST types are intersected with the shared ones, so
        // the mirrors collapse into them the moment lane A lands the reshape.
        proxyProfileUpsert(req: ProxyProfileUpsertRequest): Promise<SettingsMutationResult>;
        proxyProfileDelete(req: ProxyProfileDeleteRequest): Promise<ProxyProfileDeleteResult>;
        proxyRefSet(req: ProxyRefSetRequest): Promise<SettingsMutationResult>;
        proxyCheck(req: ProxyCheckRequest): Promise<ProxyCheckResult>;
        // slice E2: the Vision panel's "Probe" button — resolves a
        // {connectionId, modelId} pair (not necessarily saved yet) through the
        // SAME production ladder a live run uses. Always resolves a tagged
        // `RecognizerProbeResult`, never rejects.
        recognizerProbe(req: RecognizerProbeRequest): Promise<RecognizerProbeResult>;
        // the Vision panel's save/off write — a SEPARATE channel
        // from `settings.set` because the generic merge can never DELETE a
        // key (shared/recognizer.ts's own docstring on `RECOGNIZER_SET_CHANNEL`
        // spells out why); `{recognizer: null}` is the only way to turn the
        // fallback off.
        recognizerSet(req: RecognizerSetRequest): Promise<SettingsMutationResult>;
      };
      // (cut §9.2/§13.1): custom OpenAI-compatible model-provider
      // CRUD + guarded `/v1/models` preview fetch (main/provider-ipc.ts owns
      // the URL/redirect/body-cap threat model + vault custody). No
      // credential ever crosses back — every result carries only the
      // persisted record (never a key); `create`/`update` are the only two
      // directions a plaintext key ever travels, main-bound, once per call.
      customProvider: {
        create(req: CustomProviderCreateRequest): Promise<CustomProviderMutationResult>;
        update(req: CustomProviderUpdateRequest): Promise<CustomProviderMutationResult>;
        delete(req: { id: string }): Promise<CustomProviderMutationResult>;
        fetchModels(
          req:
            | { id: string }
            | { connectionId: string; addModels: string[] }
            | { connectionId: string; preview?: true }
            | { baseUrl: string; apiKey?: string; kind?: CustomProviderRecord["kind"]; draft?: true; catalogProviderId?: string; useCatalogModelsUrl?: boolean; transport?: "anthropic-messages" | "openai-chat-completions" | "openai-responses"; proxyRef?: string },
        ): Promise<FetchModelsOutcome>;
      };
      // P7.19/F22 (design/slice-P7.19-cut.md §3/§4 W2-W3, W3-FIX): MCP config
      // management invoke-API. `get` returns the joined project/user/compat
      // view (env/header VALUES never cross — envKeys names only, custody
      // §3); upsert/delete mutate one scope's config file; setEnabled (W3-FIX)
      // patches ONLY the `enabled` field — lossless even for a server with a
      // cwd/secret env values, unlike upsert's full-replace; importScan/
      // importApply drive the explicit-trust import from foreign harness
      // configs. Every mutator resolves a fresh snapshot on success.
      mcpConfig: {
        openFile(req: McpConfigOpenFileRequest): Promise<McpConfigOpenFileResult>;
        get(req?: McpConfigGetRequest): Promise<McpConfigSnapshot>;
        upsert(req: McpConfigUpsertRequest): Promise<McpConfigMutationResult>;
        delete(req: McpConfigDeleteRequest): Promise<McpConfigMutationResult>;
        setEnabled(req: McpConfigSetEnabledRequest): Promise<McpConfigMutationResult>;
        promoteCompat(req: McpConfigPromoteCompatRequest): Promise<McpConfigMutationResult>;
        importScan(req?: McpImportScanRequest): Promise<McpImportScanResult>;
        importApply(req: McpImportApplyRequest): Promise<McpImportApplyResult>;
      };
      // write-only MCP secret store. list/set/delete return names only.
      mcpSecrets: {
        list(): Promise<McpSecretsListResult>;
        set(req: { name: string; value: string }): Promise<McpSecretMutationResult>;
        delete(req: { name: string }): Promise<McpSecretMutationResult>;
      };
      // language-server management invoke-API. `status` returns
      // the joined catalog/detection/config/trust view (detection answers
      // carry only booleans + a coarse source — never a resolved binary
      // path); enable writes a catalog preset into a scope's `lspServers`,
      // disable removes one by name, customUpsert adds or replaces a
      // non-catalog entry. Every mutator resolves a fresh status on success.
      // the Sessions API (local MCP for external agents). No path
      // and no token cross this bridge; copyConfig returns JSON the renderer
      // writes to the clipboard and never persists.
      agentMessageLinks: import("../../shared/agent-message-links.js").AgentMessageLinksBridge;
      sessionPeers: import("../../shared/session-peer-view.js").SessionPeerBridge;
      communication: {
        get(): Promise<CommunicationGetResult>;
        setEnabled(enabled: boolean): Promise<CommunicationMutationResult>;
        setPort(port: number | null): Promise<CommunicationMutationResult>;
        regenerateToken(): Promise<CommunicationRegenerateResult>;
        copyConfig(client: CommunicationCopyClient): Promise<CommunicationCopyConfigResult>;
        setDefaultAccess(access: "off" | "on"): Promise<CommunicationMutationResult>;
        setAgentTaskApprovals(enabled: boolean): Promise<CommunicationMutationResult>;
        setSessionAccess(tabId: string, enabled: boolean): Promise<CommunicationMutationResult>;
        setSessionHandle(tabId: string, handle: string | null): Promise<CommunicationHandleResult>;
        setSessionApprovals(tabId: string, enabled: boolean): Promise<CommunicationMutationResult>;
        agentProjectsGet(workspace: string): Promise<AgentProjectsGetResult>;
        agentProjectsSetEscalation(workspace: string, enabled: boolean): Promise<CommunicationMutationResult>;
        agentProjectsSet(workspace: string, enabled: boolean): Promise<CommunicationMutationResult>;
        agentProjectsList(): Promise<AgentProjectsListResult>;
        agentProjectsOff(key: string): Promise<CommunicationMutationResult>;
      };
      // the Settings scope dropdown's folder list (opaque ids only).
      scopeWorkspaces: {
        list(): Promise<ScopeWorkspacesListResult>;
        resolve(ref: string): Promise<string | null>;
      };
      // "Full browser access" per session. Only the user can set it (the
      // main window's sender is checked); set/get resolve the EFFECTIVE value.
      browserAccess: {
        get(): Promise<BrowserAccessGetResult>;
        set(tabId: string, enabled: boolean): Promise<BrowserAccessSetResult>;
        onChanged(callback: (payload: BrowserAccessChangedPayload) => void): () => void;
      };
      lspConfig: {
        status(req?: LspCatalogStatusRequest): Promise<LspConfigStatus>;
        enable(req: LspEnableRequest): Promise<LspMutationResult>;
        disable(req: LspDisableRequest): Promise<LspMutationResult>;
        customUpsert(req: LspCustomUpsertRequest): Promise<LspMutationResult>;
      };
      // P7.20/F23 (design/slice-P7.20-cut.md §5 W2-W3): skills management
      // invoke-API. `list` returns the joined project/user/plugin view (a
      // filesystem PATH never crosses back in a request — every mutator/
      // reveal identifies a skill by name alone, design §4 path custody);
      // setEnabled/delete/create mutate one scope's catalog; importScan/
      // importApply drive the explicit-selection import from foreign harness
      // skill catalogs. Every mutator resolves a fresh snapshot on success.
      skills: {
        list(req?: SkillsListRequest): Promise<SkillsSnapshot>;
        setEnabled(req: SkillsSetEnabledRequest): Promise<SkillsMutationResult>;
        delete(req: SkillsDeleteRequest): Promise<SkillsMutationResult>;
        create(req: SkillsCreateRequest): Promise<SkillsMutationResult>;
        reveal(req: SkillsRevealRequest): Promise<SkillsRevealResult>;
        importScan(req?: SkillsImportScanRequest): Promise<SkillsImportScanResult>;
        importApply(req: SkillsImportApplyRequest): Promise<SkillsImportApplyResult>;
      };
      // P7.21/F21 (design/slice-P7.21-cut.md §4 W2-W3): subagents editor
      // invoke-API. `list` returns the joined built-in/project/user/plugin
      // view (a filesystem PATH never crosses back in a request — every
      // read/save/delete/reveal identifies a profile by name+sourceKind alone,
      // design §2-D7 path custody); save/create/delete mutate one own-catalog
      // profile; preview computes the REAL final child system prompt a draft
      // would spawn with. Every mutator resolves a fresh snapshot on success.
      subagents: {
        list(req?: SubagentsListRequest): Promise<SubagentsSnapshot>;
        read(req: SubagentsReadRequest): Promise<SubagentReadResult>;
        save(req: SubagentsSaveRequest): Promise<SubagentsMutationResult>;
        create(req: SubagentsCreateRequest): Promise<SubagentsMutationResult>;
        delete(req: SubagentsDeleteRequest): Promise<SubagentsMutationResult>;
        reveal(req: SubagentsRevealRequest): Promise<SubagentsRevealResult>;
        preview(req: SubagentsPreviewRequest): Promise<SubagentsPreviewResult>;
      };
      // S1-C (design 4732 §6/§7): plugins management invoke-API.
      // `list` returns the joined installed/available view; install is
      // two-phase (prepare returns a single-use token + consent preview,
      // commit applies it, optionally allowing MCP servers). A filesystem
      // PATH never crosses in a request — file/folder sources take no
      // argument (main opens its own picker) and every per-plugin action
      // identifies by `name` alone (path custody, design §4).
      // `onChanged` returns an unsubscribe, same shape as
      // `updates.onUpdateStatus`.
      accountSources: {
        get(): Promise<{ snapshot: import("../../shared/account-sources.js").AccountSourcesSnapshot; candidates: import("../../shared/account-sources.js").AccountSourceCandidateView[] }>;
        preview(key: import("../../shared/account-sources.js").AccountSourceKey, connectionId: string): Promise<import("../../shared/account-sources.js").AccountSourcePreviewResult>;
        bind(token: string): Promise<boolean>;
        unbind(key: import("../../shared/account-sources.js").AccountSourceKey): Promise<void>;
        reset(key: import("../../shared/account-sources.js").AccountSourceKey): Promise<void>;
        refresh(key: import("../../shared/account-sources.js").AccountSourceKey): Promise<void>;
        onCatalogChanged(callback: () => void): () => void;
        onChanged(callback: (snapshot: import("../../shared/account-sources.js").AccountSourcesSnapshot) => void): () => void;
      };
      plugins: {
        list(req?: PluginsListRequest): Promise<PluginsSnapshot>;
        checkUpdates(req?: PluginsCheckUpdatesRequest): Promise<PluginsCheckUpdatesResult>;
        installPrepare(req: PluginsInstallPrepareRequest): Promise<PluginsInstallPrepareResult>;
        installCommit(req: PluginsInstallCommitRequest): Promise<PluginsInstallCommitResult>;
        update(req: PluginsUpdateRequest): Promise<PluginsMutationResult>;
        rollback(req: PluginsRollbackRequest): Promise<PluginsMutationResult>;
        setPinned(req: PluginsSetPinnedRequest): Promise<PluginsMutationResult>;
        setEnabled(name: string, value: boolean): Promise<PluginsMutationResult>;
        remove(req: PluginsRemoveRequest): Promise<PluginsMutationResult>;
        approveMcp(req: PluginsApproveMcpRequest): Promise<PluginsMutationResult>;
        /** name only — main computes the current servicesHash itself. */
        approveServices(name: string): Promise<PluginsMutationResult>;
        /** supervised state per declared service (no argv, env, or paths). */
        services(): Promise<PluginServiceView[]>;
        /** bounded plain-text log, newest last. */
        serviceLogs(plugin: string, name: string): Promise<string[]>;
        serviceOpen(plugin: string, name: string): Promise<PluginsMutationResult>;
        serviceRestart(plugin: string, name: string): Promise<PluginsMutationResult>;
        reveal(req: PluginsRevealRequest): Promise<PluginsRevealResult>;
        setAutoUpdate(req: PluginsSetAutoUpdateRequest): Promise<PluginsMutationResult>;
        onChanged(callback: (payload: PluginsChangedReason) => void): () => void;
      };
      // P7.22/F19 (design/slice-P7.22-cut.md §2-D5 W2-W3): Profile-stats
      // invoke-API. `getStats`/`revealDir` take no argument at all — main
      // resolves the user-scope dir itself (never a renderer-supplied path);
      // `setTelemetry` patches ONLY the user-scope `telemetry.enabled` flag
      // and resolves with a fresh stats view on success.
      profile: {
        getStats(): Promise<ProfileStatsResult>;
        /** S3: the instant view rebuilt from main's aggregation
         *  cache, with no directory scan; `{ok:false, reason:"no_cache"}`
         *  before the first pass has ever completed. */
        getStatsCached(): Promise<ProfileStatsCachedResult>;
        /** S3: discard the aggregation cache and re-enter the normal
         *  incremental cycle from empty — budget-cut like any other pass, so
         *  the first answer carries a backlog rather than blocking. */
        rebuildStats(): Promise<ProfileStatsResult>;
        setTelemetry(enabled: boolean): Promise<ProfileTelemetrySetResult>;
        revealDir(): Promise<ProfileRevealDirResult>;
      };
      // Slice 2.6 (design §6): auto-updater. Three fixed no-argument invoke
      // wrappers (no renderer-supplied URL/channel ever crosses the bridge)
      // plus a status subscription; `onUpdateStatus` returns an unsubscribe.
      updates: {
        check(): Promise<UpdateActionResult>;
        download(): Promise<UpdateActionResult>;
        install(): Promise<UpdateActionResult>;
        // defect 2: darwin honest-manual-path action.
        openReleasesPage(): Promise<UpdateActionResult>;
        onUpdateStatus(callback: (status: UpdateStatus) => void): () => void;
      };
      // Custom titlebar (design/ui-track custom-titlebar §4): the platform the
      // renderer branches chrome on + the caption-button invoke-API. First three
      // take no argument; `onWindowState` returns an unsubscribe.
      platform: DesktopPlatform;
      // Entry names under the filesystem root, for the composer's slash guard
      // (main/path-roots-ipc.ts). No argument goes out and no path comes back.
      paths: {
        roots(): Promise<PathRootsResult>;
      };
      // chat-artifact invoke-API (inline image preview + open/reveal
      // for transcript file links). The renderer supplies only tabId + the
      // model-authored path; main re-checks containment + the image-extension
      // allowlist before any read/open/reveal (main/artifacts-ipc.ts).
      claudeTaskOutput: { read(request: { taskId: string; sessionRef: string; outputFile?: string }): Promise<{ ok: true; content: string; truncated: boolean } | { ok: false; reason: "unavailable" }>; open(request: { taskId: string; sessionRef: string; outputFile?: string }): Promise<{ ok: boolean }> };
      artifacts: {
        readImage(tabId: string, path: string): Promise<ArtifactReadImageResult>;
        open(tabId: string, path: string): Promise<ArtifactActionResult>;
        reveal(tabId: string, path: string): Promise<ArtifactActionResult>;
        // explicit per-path consent for a path outside the
        // allowed roots (main/artifacts-ipc.ts's ArtifactConsentStore).
        allow(tabId: string, path: string): Promise<ArtifactAllowResult>;
        // Night-track wave-1: user click on a local .html/.htm/.md artifact
        // link opens/reopens it in the PreviewHost window.
        preview(tabId: string, path: string): Promise<PreviewResult<PreviewOpenSuccess>>;
        // slice 2: batched yes/no existence-and-containment probe
        // for path candidates a plain-text scan found (markdown/path-
        // spans.ts) — never opens/reads/reveals anything, unlike `preview`
        // above, so it is safe to call on every render.
        previewable(tabId: string, paths: string[]): Promise<ArtifactPreviewableResult>;
      };
      // CUT.md §2.1/§3 96-P2: the preview-panel control plane — NOT under
      // `artifacts.preview` above (different plane: panel-gating/bounds/
      // select/close/list/transfer, not the click-to-open window preview).
      // `setBounds` is a deliberate one-way send (D9), not invoke — no reply.
      // `setContainer` is exposed here but its main handler lands in 96-P3
      // (CUT §3 96-P2 rule: no P2 renderer call site invokes it yet).
      previewPanel: {
        setState(payload: PreviewPanelStatePayload): Promise<void>;
        setBounds(bounds: PreviewPanelBounds): void;
        select(tabId: string, previewId: string): Promise<{ ok: boolean; error?: string }>;
        close(tabId: string, previewId: string): Promise<{ ok: boolean; error?: string }>;
        list(tabId: string): Promise<PreviewChangedPayload>;
        setContainer(tabId: string, previewId: string, container: PreviewContainerKind): Promise<PreviewSetContainerResult>;
        onChanged(callback: (payload: PreviewChangedPayload) => void): () => void;
      };
      // the native DOM markdown preview's doc control plane
      // (CUT.md CONTRACTS). `read` (M1) is also what a Reload click
      // re-invokes — main never caches, so there is no separate "reload"
      // method. `navigate` (M2) follows a local `.md` link, replacing the
      // preview's content in place (same `previewId`, no history stack).
      mdPreview: {
        read(tabId: string, previewId: string): Promise<MdDocReadResult>;
        navigate(tabId: string, previewId: string, href: string): Promise<MdDocReadResult>;
      };
      window: {
        minimize(): Promise<void>;
        toggleMaximize(): Promise<void>;
        close(): Promise<void>;
        getState(): Promise<WindowState>;
        onWindowState(callback: (state: WindowState) => void): () => void;
      };
    };
  }
}

export {};
