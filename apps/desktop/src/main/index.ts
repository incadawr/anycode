import { registerClaudeTaskOutputIpc } from "./claude-task-output-ipc.js";
import { registerChildWorktreeIpc } from "./child-worktree-ipc.js";
import { ChildWorktreeResources } from "./child-worktree-resource.js";
import { recordReasoningReplayRejection } from "./reasoning-replay.js";
import { registerSettingsIpcWithProbe } from "./connection-probe.js";
import { registerAgentMessageLinks } from "./agent-message-links.js";
import { createSessionPeerDrain } from "./session-peer-drain.js";
import { createSessionPeerReplyCoordinator } from "./session-peer-reply-coordinator.js";
import { createSessionPeerReplies } from "./session-peer-replies.js";
import { createFileActivityIngress } from "./file-activity-ingress.js";
import { createSessionPeersHandler } from "./session-peers.js";
import { createSessionPeerAccess } from "./session-peer-access.js";
import { registerSessionPeerIpc } from "./session-peer-ipc.js";
import { createSessionPeerPolicyStore } from "./session-peer-policy.js";
import { nativeSessionsEnabledForBoot } from "./host-env.js";
import { claudeOrchestrationEnabled } from "./claude-orchestration-feature.js";
import { connectionContextWindow } from "../shared/connection-context-window.js";
import type { RecognizerCatalogInfo } from "./host-env.js";
import { automaticGoBootRoute } from "./go-route.js";
import { installProcessDiagnostics } from "./process-diagnostics.js";
import { startLocalCrashReporting } from "./crash-reporting.js";
import { createDiagnosticLog, installConsoleLog } from "./diagnostic-log.js";
import { providerProxyConfig } from "./provider-proxy-config.mjs";
import { createMiniMaxQuotaService } from "./minimax-quota.js";
import { createOpenCodeGoQuotaService } from "./opencode-go-quota.js";
import { createGlmQuotaService } from "./glm-quota.js";
import { protectMainNavigation } from "./main-navigation.js";
import { resolveCoreConnectionForModel } from "../shared/core-model-connection.js";
import { initializeIsolatedSmoke, isolatedNativeBinaryFs, isolatedSmokeStorage } from "./isolated-smoke.js";
import { closeSessionForAgent } from "./communication-close-session.js";
import { TAB_CLOSED_ENVELOPE_TYPE } from "../shared/envelopes.js";
import { applyInputFromBlock, createCommunicationController, type CommunicationController } from "./communication-controller.js";
import { createSessionAccessStore, defaultSessionAccessFromSettingsFile, normalizeHandle, type SessionAccessStore } from "./communication-sessions.js";
import { registerCommunicationIpc } from "./communication-ipc.js";
import { createAgentProjectsStore, type AgentProjectsStore } from "./communication-agent-projects.js";
import { createBrowserAccessStore, defaultBrowserFullAccessFromSettingsFile, type BrowserAccessStore } from "./browser-access.js";
import { attachNetworkHintForwarders, type NetHintSource } from "./network-hints.js";
import {
  createBrowserAccessNotifier,
  effectiveTabState,
  registerBrowserAccessIpc,
  type BrowserAccessIpcDeps,
  type BrowserAccessNotifier,
} from "./browser-access-ipc.js";
import { BROWSER_ACCESS_CHANGED_CHANNEL, BROWSER_ACCESS_HOST_MESSAGE_TYPE } from "../shared/browser-access.js";
import { stdioAdapterForHost } from "./communication-adapter.js";
import { createSelfCheckProfile, selfCheckEnvironment, runSelfCheck, selfCheckStorage, selfCheckBinaryFs, checkReloadProtection, checkBuiltinPolicyWorker } from "./self-check.js";
import { buildApplicationMenuTemplate, confirmReloadIfBusy, isReloadAccelerator } from "./application-menu.js";
import { assertChildModel, connectionChildModels, connectionRoutingSettings } from "../shared/child-model.js";
/**

 * thin process: no agent logic. It owns the window, workspace/env resolution,
 * the SQLite persistence connection (picker reads + migration ordering), the N
 * host utilityProcess lifecycles (delegated to TabHostManager), and the two
 * control planes (main<->host over parentPort, main<->renderer over ipc).
 *
 * Responsibilities:

 *    must be present before spawning; otherwise an error dialog and clean exit.

 *    spawn, so main migrates and every host then opens an already-migrated
 *    schema (WAL: main's long-lived reader never blocks the host writers). The
 *    connection also backs the session picker's reads (tab-ipc sessions-list).

 *    ANYCODE_WORKSPACE starts one tab. A normal GUI launch starts with zero tabs
 *    and opens the folder dialog only after the user asks for a new session.
 *  - Multi-host lifecycle: TabHostManager (main/tabs.ts) owns Map<tabId,
 *    TabHost>, spawn/respawn (per-tab + global storm breaker), channel delivery,
 *    and parallel graceful shutdown. Main injects the real Electron primitives.
 *  - Tab control plane: registerTabIpc (main/tab-ipc.ts) wires create/close/list.
 */
import { randomUUID } from "node:crypto";
import { CODEX_LOGIN_PROGRESS_CHANNEL } from "../shared/codex-login.js";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch as fsWatch } from "node:fs";
import { access, chmod, realpath as fsRealpath, stat as fsStat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  nodeTrustStoreFs,
  queueStoreMutation,
  offerEmptyFolderTrust,
  confirmEmptyFolderTrust,
  registerWorkspaceTrustIpc,
  workspaceTrustOnceFor,
} from "./workspace-trust-ipc.js";
import { canonicalWorkspaceKey, defaultTrustStorePath, migrateTrustStoreKeys, readTrustStore, resolveWorkspaceTrust } from "@anycode/core/workspace-trust";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BrowserWindow,
  crashReporter,
  Menu,
  MessageChannelMain,
  app,
  dialog,
  nativeImage,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
} from "electron";
import type { MessageBoxOptions } from "electron";
// electron-updater is CJS and exposes `autoUpdater` via a dynamic getter that
// Node's cjs-module-lexer cannot see as a named export; a named ESM import
// (`import { autoUpdater }`) throws at module-link time and blocks boot. The
// default-import + destructure is the supported CJS-interop shape.
import electronUpdater from "electron-updater";
const { autoUpdater } = electronUpdater;
import { SqlitePersistenceAdapter } from "@anycode/core/persistence";
import { NodeExecutionAdapter } from "@anycode/core/node-execution";
import { NodeGitAdapter } from "@anycode/core/node-git";
// value imports from the core ROOT barrel (main
// deliberately avoids whole-runtime subpaths elsewhere; the root barrel is the
// sanctioned route for these two symbols — see core/src/index.ts).
import { ARTIFACT_MAX_AGE_MS, NodeArtifactStore } from "@anycode/core";
import { artifactsRootFor } from "../shared/artifacts-root.js";
import {
  closeProxyRelay,
  closeUnreferencedProxyRelays,
  credentialedProxyValuesForRelay,
  proxyRelayUrl,
  relayRegistryKey,
  resolveProxyRelay,
} from "@anycode/core/proxy-relay";
import {
  catalogProviderIds,
  findCatalogEntry,
  getBuiltinCatalog,
  isCustomProvider,
  resolveEndpoint,
} from "@anycode/core/catalog";
import type { FileIoLogger } from "../settings/files.js";
import { defaultSecretsPath, defaultSettingsPath, loadSettings, readTrustedBinaryConsentsSync, saveSettings, withSettingsFileLock } from "../settings/files.js";
import { grandfatherPluginsMcpConsent, setPluginsMcpConsent, upsertPluginServiceConsent } from "./plugins/consent-settings.js";
import { createServiceSupervisor, type ServiceSupervisor } from "./plugins/service-supervisor.js";
import { spawnServiceProcess } from "./plugins/service-process.js";
import { isWorkspaceTrustedFor, listServiceCandidates } from "./plugins/service-candidates.js";
import type { AnycodeSettings, SecretKey } from "../shared/settings.js";
import {
  activeConnection,
  activeProviderView,
  connectionById,
  isCodexContinueEnabled,
  resolveProviderConnection,
} from "../shared/settings.js";
// `create_session {engine:"core", model}` resolves to a provider
// CONNECTION (the core engine has no engine-model argv), never a silent fallback.
import { primeNewSessionPin } from "./session-pin.js";
import { forgetClosedAgentOpeners } from "./communication-creation-admission.js";
import { createSessionPeerOpener } from "./session-peer-open.js";
import { createSessionForAgent as createSessionForAgentImpl, type CreateSessionByAgentDeps } from "./create-session-by-agent.js";
import { createAgentTitlePushes, createAgentTitleRecoveryDeps, recoverAgentSessionTitleOnRegister, type AgentTitlePushes, type AgentTitleRecoveryDeps } from "./agent-session-title.js";
import type { CreateSessionRequest } from "./communication-server.js";
import { rebuildHostEnvCache } from "./host-env-cache.js";
import { recordHostFailure } from "../host/error-diagnostics.js";
import {
  RECOGNIZER_CONFIG_CHANGED_TYPE,
  recognizerFingerprint,
  recognizerFingerprintsEqual,
  recognizerSecretTargetKey,
  type RecognizerFingerprint,
} from "../shared/recognizer.js";
import {
  ENV_APP_VERSION,
  applyCodexProfilesHomeOverride,
  applySubagentsHomeOverride,
  buildHostEnv,
  resolveProxyFor,
  computeProviderReady,
  computeProviderReadiness,
  connectionSecretKey,
  acceptsKeylessTransport,
  customKindDefaultTransport,
  customProviderIds,
  customProviderSecretKey,
  customSupportedTransports,
  applyConnectionProxy,
  engineProxyCarrierValue,
  engineProxyCarriers,
  findCustomProviderRecord,
  isCustomProviderRecordId,
  resolveEffectiveTransport,
  resolveRecognizerConfig,
  scrubSecretEnv,
  shellOwnsProxyFamily,
  shouldSkipConnectionHealthBinding,
  snapshotBootEnv,
  type ProxyMaterializationDeps,
  type ResolvedProviderSelection,
} from "./host-env.js";
import { registerNetworkIpc } from "./network-ipc.js";
import {
  createProxyChainFetch,
  decideUpdaterRoute,
  makeUpdaterLoginHandler,
  ProxyMisconfiguredError,
  type ProxyRequestFactory,
} from "./provider-proxy-fetch.js";
import { spawnProxyProbe } from "./proxy-probe.js";
import { spawnRecognizerProbeChild } from "./recognizer-probe.js";
import { registerRecognizerProbeIpc } from "./recognizer-probe-ipc.js";
import { createSystemProxyResolver, type SystemProxyCache } from "./system-proxy.js";
import { migrateLegacyProxyUrls, type LegacyProxyImportDeps } from "./proxy-scopes.js";
import { sendToMainWindow } from "./main-window-send.js";
import { NodeMcpConfigFs, registerMcpConfigIpc } from "./mcp-config-ipc.js";
import { createScopeWorkspaceRegistry } from "./scope-workspaces.js";
import { migrateAllowedFolders } from "./communication-workspaces-migration.js";
import { registerScopeWorkspacesIpc } from "./scope-workspaces-ipc.js";
import { registerPathRootsIpc } from "./path-roots-ipc.js";
import { McpSecretForkCache } from "./mcp-secret-fork-cache.js";
import { registerMcpSecretsIpc } from "./mcp-secrets-ipc.js";
// Settings → Language servers control plane (same deps-bag shape
// as the MCP registration above; detection is existence-only, nothing spawns).
import { NodeLspConfigFs, registerLspConfigIpc } from "./lsp-config-ipc.js";
import { NodeProfileFs, registerProfileIpc, resolveProfileDir } from "./profile-ipc.js";
import { registerDiagnosticsIpc, writeDiagnosticsFile } from "./diagnostics-ipc.js";
import { buildDiagnosticsBundle, collectHostRingEntries } from "./diagnostics-export.js";
import { createDiagnosticsRing } from "../shared/diagnostics-ring.js";
// (old): telemetry-directory retention sweep.
import { startTelemetryRetention, type TelemetryRetentionHandle } from "./telemetry-retention.js";
import { NodeSkillsFs, registerSkillsIpc } from "./skills-ipc.js";
import { NodePluginsFs } from "./plugins-fs.js";
import { activePluginsWorkspace, registerPluginsIpc, type PluginsIpc } from "./plugins-ipc.js";
import {
  gcStore,
  legacyMcpGrandfathering,
  wipeStaging,
  statePath as pluginStatePath,
} from "./plugins/store.js";
import { createPluginsScheduler, type PluginsScheduler } from "./plugins/scheduler.js";
import { isOfficialChannelConfigured } from "../shared/plugin-trust.js";
import { buildHostBuiltinSkills } from "../host/builtin-skills.js";
import { listPersonaNames } from "@anycode/core/subagents-admin";
import { pluginsDiscoveryWiring, skillsPaneDiscoveryOptions } from "../host/plugin-wiring.js";
import { NodeSubagentsFs, registerSubagentsIpc } from "./subagents-ipc.js";
import {
  ArtifactConsentStore,
  WorkspaceTailIndex,
  NodeArtifactsFs,
  registerArtifactsIpc,
  resolveArtifactPath,
  resolveContainedPath,
  type ArtifactsIpcDeps,
} from "./artifacts-ipc.js";
// night-track wave-1 cut §2.5 (96-A): PreviewHost is the main-side half
// of the host<->main preview control plane (shared/preview.ts §2.3); the
// electron-adapter is the ONLY file that touches real Electron primitives, so
// preview-host.ts itself stays unit-testable off plain fakes.
import { registerPreviewHost, type PreviewHostHandle } from "./preview/preview-host.js";
import { buildFileResourceRoots, canonicalWorkspaceForTab, defaultTempRoots } from "./preview/file-resource-roots.js";
import { createElectronPreviewWindow, wrapCapturedImage } from "./preview/electron-adapter.js";
import { createElectronPanelView } from "./preview/panel-adapter.js";
// M3 (CUT.md GAP 1): the md-preview WINDOW container adapter — a
// second real BrowserWindow loading the SAME trusted renderer bundle under a
// `?view=md-preview` query route (loadMdPreviewWindow below is the
// "renderer-URL/query construction closed over at the wiring site" half
// CONTRACTS calls for).
import { createMdPreviewWindow } from "./preview/md-window-adapter.js";
import { mdWindowDocumentQuery, readAppliedAppearance } from "./preview/md-window-appearance.js";
import { registerPreviewPanelIpc } from "./preview/panel-ipc.js";
import { PREVIEW_CHANGED_CHANNEL } from "../shared/preview-panel.js";
// M1: native DOM markdown preview's doc-read IPC (CUT.md CONTRACTS) —
// registered right next to registerPreviewPanelIpc, closing over the SAME
// live `previewHost` handle via `getMdDocRef`.
import { registerMdDocIpc } from "./preview/md-doc-ipc.js";
import type { MdDocDeps } from "./preview/md-doc.js";
import { OAuthEngine, oauthConfigFromEntry } from "./oauth.js";
import { guardedIpcHandle, setIpcGuardMainWindow } from "./ipc-guard.js";
import { registerSetupIpc } from "./setup-ipc.js";
import { registerProviderIpc } from "./provider-ipc.js";
import { registerAccountSourcesIpc } from "./account-sources/ipc.js";
import { flushPendingConnectionQuota, handleProviderQuotaMessage } from "./connection-quota.js";
import {
  applyConnectionHealthEvent,
  handleConnectionUpdate,
  handleSet,
  handleSwapCodexBinaryPath,
  projectCatalogSummary,
  sanitizeProviderFailureCode,
  type SettingsIpcDeps,
} from "./settings-ipc.js";
import type { ProviderHealthEvent } from "../shared/provider-health.js";
import { TabHostManager, canonicalWorkspace, createPinReservations, workspaceMissing } from "./tabs.js";
import { createChildConnectionPreparer } from "./child-connection-preparation.js";
import { TokenBroker, resolveProviderSelection, type CatalogSelectionInfo } from "./token-broker.js";
import { handleCreate, registerTabIpc, type ResolveCodexProfileResult, type TabIpcDeps } from "./tab-ipc.js";
import { runtimeResumeIdentity } from "./runtime-resume.js";
import { ENV_CODEX_BIN, ENV_ENGINE, ENV_HOST_GENERATION, type EngineId } from "../shared/engines.js";
// SLICE-CC A1 (cut §1.2): new import line — ENV_CLAUDE_BIN mirrors ENV_CODEX_BIN above.
import { ENV_CLAUDE_BIN } from "../shared/engines.js";
// Context-window LIMIT carrier (settings.claude.contextWindowTokens) — rides the same every-fork overlay as ENV_CLAUDE_BIN.
import { ENV_CLAUDE_CONTEXT_WINDOW } from "../shared/engines.js";
import { readSessionLimits, resolveChildSessionsPerParentMax } from "../shared/session-limits.js";
import { resolveProfileRoles } from "../shared/role-profiles.js";
// F1: `stripEngineProxyCarriers` keeps an AMBIENT carrier out of main's
// own live env, so main stays the sole author of that namespace. The carrier
// NAMES are no longer needed here — the doctor/login deps below read their value
// through `engineProxyCarrierValue`, which is also where shell-wins is decided.
import { stripEngineProxyCarriers } from "../shared/engines.js";
import { proxyProfileSecretKey, hostForkProxyChain, engineProxyChain, type MaterializedProxy, type SystemProxyResolver } from "../shared/proxy.js";
import {
  ENGINES_CHANGED_CHANNEL,
  codexDoctorSourceEnv,
  registerCodexIpc,
  type CodexOnboardingController,
} from "./codex-ipc.js";
// SLICE-CC A3 (cut §1.2): new import line — mirrors the codex-ipc import above.
// Doctor-spawn-loop fix: the dedicated snapshot push + its material-change
// gate (see the `claudeOnboarding` `onSnapshot` wiring below).
import {
  CLAUDE_SNAPSHOT_CHANGED_CHANNEL,
  isClaudeSnapshotChangeMaterial,
  registerClaudeIpc,
  type ClaudeOnboardingController,
  type ClaudeOnboardingSnapshot,
} from "./claude-ipc.js";
import { SYSTEM_PROFILE_ID, codexProfilesRoot, resolveCodexProfile } from "./codex-profiles.js";
import { SYSTEM_CODEX_ACCOUNT, type CodexAccountOption } from "../shared/codex-account.js";
import { CODEX_TAB_ACCOUNT_CHANNEL, handleCodexTabAccount } from "./codex-tab-account.js";
import { registerCodexContinueIpc } from "./codex-continue.js";
import { registerCodexRolloutIpc } from "./codex-rollout-ipc.js";
import { registerCodexInstallIpc } from "./codex-install.js";
import { runCodexManagedUpgrade } from "./codex-managed-upgrade.js";
import {
  activeCodexVersionPolicy,
  codexSupportPolicyFor,
  createCodexManifestRefusalRefresh,
  refreshCodexManifest,
  setActiveCodexVersionPolicy,
  startCodexManifestRefreshSchedule,
  type CodexManifestRefreshScheduleHandle,
} from "./codex-manifest.js";
// the main->host carrier for the version-support policy; shared/ so
// the host side can read it without importing main/**.
import { ENV_CODEX_SUPPORT_POLICY, encodeCodexSupportPolicy } from "../shared/codex-version-policy.js";
import { closeAllCodexChildren, installCodexChildExitGuard, liveCodexChildCount } from "./codex-children.js";
import { createEngineProcessReaper } from "./engine-reaper.js";
import { registerUpdater, type UpdaterController } from "./updater.js";
import { runWorktreeJanitor } from "./worktree-janitor.js";

/** Replaced by electron-vite: true in `dev`, false in production builds. */
declare const __ANYCODE_DEV_AUTOMATION__: boolean;
import { registerWindowIpc, wireWindowStateEvents, readWindowState } from "./window-ipc.js";
import { WINDOW_STATE_CHANNEL } from "../shared/window.js";
import { Vault } from "./vault.js";
import {
  applyUserDataOverride,
  communicationDiscoveryFileName,
  DEV_ADAPTER_DIR_NAME,
  DEV_DISCOVERY_FILE_NAME,
  isRefusedUserDataOverride,
  resolveMcpImportHome,
  resolveSecretsPathOverride,
  resolveSettingsPathOverride,
  resolveSkillsProfileHome,
  sharesInstalledUserData,
} from "./dev-profile.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// W11-FIX (W13 live-dogfood finding): push-only, no payload — the
// renderer re-fetches via `settings.get()` (settings-store.ts's
// `subscribeProviderHealth`). Duplicated literal, not a `shared/**` export
// (preload/index.ts holds the byte-identical copy) — same "duplicated on
// purpose" precedent as `ENGINES_CHANGED_CHANNEL`.
const PROVIDER_HEALTH_CHANGED_CHANNEL = "anycode:provider-health-changed";
/**
 * payload-less push fired after a `lastQuota` write lands (the
 * `PROVIDER_HEALTH_CHANGED_CHANNEL` precedent — quota writes deliberately
 * never fire the settings `onMutation` broadcast). The renderer's listener
 * re-invokes `settings.get()` and repaints from the persisted document.
 */
const PROVIDER_QUOTA_CHANGED_CHANNEL = "anycode:provider-quota-changed";

/**
 * Normalizes a raw host-reported `ProviderHealthEvent` into the shape
 * `applyConnectionHealthEvent` accepts, or `undefined` to drop it entirely
 * (W11-FIX H1). `tabs.ts` casts the parentPort message to
 * `ProviderHealthEvent` with NO runtime shape validation, so at the process
 * boundary `kind` can be any string despite the type-level `"success" |
 * "failure"` union (only a first-party host is the real producer, but the
 * boundary itself must not trust that). A `kind` outside the two known
 * literals is DROPPED rather than coerced to failure — coercing an
 * unrecognised shape into "failure" would paint a healthy connection red on
 * a signal the host was never meant to send. `code` is sanitized via
 * `sanitizeProviderFailureCode` so an arbitrary/leaked string can never reach
 * persisted `lastHealth.safeCode`.
 */
function normalizeProviderHealthEvent(
  event: ProviderHealthEvent,
): { kind: "success" } | { kind: "failure"; code: string } | undefined {
  if (event.kind === "success") {
    return { kind: "success" };
  }
  if (event.kind === "failure") {
    return { kind: "failure", code: sanitizeProviderFailureCode(event.code) };
  }
  return undefined;
}

/**
 * Dev-only override for the subagents editor's `home` (design/slice-P7.21-cut.md
 * §4 W2), same dev/automation gate as the skills profile resolver
 * (`ANYCODE_SUBAGENTS_HOME`, local to this registration site). Same double
 * gate: `ANYCODE_AUTOMATION==="1" && !isPackaged`, plus a non-empty ABSOLUTE
 * path — a packaged production build NEVER honors the var, so `home()` always
 * falls back to `os.homedir()` there. Points `scanAgentProfilesAdmin`'s
 * user-scope root at a disposable fixture directory instead of the real `~`
 * (the subagents-ui-smoke harness, W4).
 */
function resolveSubagentsHome(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  if (env.ANYCODE_AUTOMATION !== "1" || isPackaged) {
    return null;
  }
  const raw = env.ANYCODE_SUBAGENTS_HOME;
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || !isAbsolute(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Dev-only override for the Profile-stats pane's `home` (design/slice-P7.22-
 * cut.md §2-D2/D5 W2), same "duplicated on purpose" rule as
 * `resolveSkillsProfileHome` (`ANYCODE_PROFILE_HOME`, local to this
 * registration site). Same double gate: `ANYCODE_AUTOMATION==="1" &&
 * !isPackaged`, plus a non-empty ABSOLUTE path — a packaged production build
 * NEVER honors the var, so `home()` always falls back to `os.homedir()` there.
 * Points the user-scope telemetry-config/sink-dir resolution at a disposable
 * fixture directory instead of the real `~` (the profile-ui-smoke harness, W4)
 * — Profile has no per-tab workspace concept at all (D2), so unlike skills/
 * subagents this is the ONLY home lever the pane needs.
 */
function resolveProfileHome(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  if (env.ANYCODE_AUTOMATION !== "1" || isPackaged) {
    return null;
  }
  const raw = env.ANYCODE_PROFILE_HOME;
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || !isAbsolute(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Dev-only override for the user home the Codex profile tree
 * (`<home>/.anycode/codex/…`) lives under (codex-profiles W4-F0, findings
 * S1-2), same "duplicated on purpose" rule as `resolveProfileHome` above
 * (`ANYCODE_CODEX_PROFILES_HOME`, local to this module). Same double gate:
 * `ANYCODE_AUTOMATION==="1" && !isPackaged` — a packaged production build
 * NEVER honors the var (and never throws on it), so every consumer falls
 * back to the real `os.homedir()` there. Lets a live smoke mint
 * `plain`/`authLink` profiles in a disposable root instead of writing into
 * the owner's real `~/.anycode/codex` (W4-S1b/S2/S3/S4).
 *
 * Write-plane delta from the read-plane sibling levers above (W4-F0d, Fable
 * ruling iter-11): gate satisfied + var present + malformed (empty or
 * relative after trim) THROWS instead of returning null. This base is where
 * the profile registry / install plane CREATE directories, so a silent
 * null-fallback would route every write into the owner's real
 * `~/.anycode/codex` on a mere operator typo (unexpanded `~`, relative path,
 * empty string) — the forbidden write, masked as a green smoke run. The
 * message family matches the host-side reader
 * (`resolveCodexProfilesHomeOverride`, host/engines/codex/codex-home.ts) by
 * contract — grep parity. Gate-refused and var-absent still resolve to
 * `null` with no throw: ambient garbage never breaks a normal dev launch or
 * a packaged build, and an automation run without the lever keeps the
 * production byte-path.
 */
function resolveCodexProfilesHome(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
  if (env.ANYCODE_AUTOMATION !== "1" || isPackaged) {
    return null;
  }
  const raw = env.ANYCODE_CODEX_PROFILES_HOME;
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(
      "ANYCODE_CODEX_PROFILES_HOME is set but empty under automation; refusing to boot instead of falling back to the real home",
    );
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(
      `ANYCODE_CODEX_PROFILES_HOME must be an absolute path under automation, got ${JSON.stringify(trimmed)}; refusing to boot instead of falling back to the real home`,
    );
  }
  return trimmed;
}

/**
 * The W4-F0 codex profiles-home lever (findings S1-2), resolved ONCE at
 * module scope (W4-F0d eager fail-fast, Fable ruling iter-11): a malformed
 * value under the automation gate throws HERE — a synchronous boot refusal
 * with a non-zero exit, before a single mkdir of ANY plane (including the
 * userData override below) and before the whenReady registration ever runs
 * (a throw inside the whenReady callback would be an unhandled rejection and
 * a half-alive windowless app instead). This single resolution is the one
 * truth consumed by BOTH sites: `buildHostEnvFor`'s set-or-DELETE host-fork
 * scrub and the whenReady codex registration site (profile registry /
 * install plane / manifest cache / rollout resolver /
 * `resolveCodexProfileForTab`), so the main-plane resolutions of one record
 * can never disagree. `undefined` (production / gate-refused / var-absent)
 * leaves every consumer on its real `homedir()` default.
 */
const isolatedSmoke = initializeIsolatedSmoke(app, process.env);
const nativeFixtureFs = isolatedSmoke && process.env.ANYCODE_ISOLATED_NATIVE_FIXTURES === "1" ? isolatedNativeBinaryFs(process.env.ANYCODE_ISOLATED_ROOT!) : undefined;
if (isolatedSmoke && process.argv.includes("--self-check")) throw new Error("Incompatible automation modes");
const selfCheckProfile = createSelfCheckProfile(process.argv);
if (selfCheckProfile !== undefined) {
  const isolatedEnv = selfCheckEnvironment(process.env, selfCheckProfile);
  for (const key of Object.keys(process.env)) if (!(key in isolatedEnv)) delete process.env[key];
  Object.assign(process.env, isolatedEnv);
  app.setPath("userData", join(selfCheckProfile, "user-data"));
}

const codexProfilesHome: string | undefined = selfCheckProfile ?? resolveCodexProfilesHome(process.env, app.isPackaged) ?? undefined;

// Dev-only automation profile isolation (design/slice-P7.H-cut.md §4.2): must
// run at module top level, BEFORE `app.whenReady()` registration below —
// Electron decides the userData/localStorage partition at ready time, so a
// whenReady-callback repoint is already too late. Double-gated dev-only
// (fail-closed for a packaged build) and off by default: a normal dev launch
// with no automation env is byte-identical to before this slice.
// The override is only ISOLATION when the profile provably points at another
// DIRECTORY: an accepted path whose mkdir or `setPath` throws leaves the app on
// the default profile (design codex finding P7.H-4: graceful degradation, not an
// uncaught throw at module top level), and so does a `setPath` that succeeded
// without moving — the same directory under another spelling, or a symlink to
// it. Both are the same profile an installed app uses. The original path is
// read through a callback, only once the gate accepted an override, so an
// unavailable default profile cannot abort boot before the override is applied.
const userDataRedirect = isolatedSmoke || selfCheckProfile !== undefined
  ? { accepted: null, isolated: true }
  : applyUserDataOverride(process.env, app.isPackaged, {
    before: () => app.getPath("userData"),
    apply: (dir) => {
      mkdirSync(dir, { recursive: true });
      app.setPath("userData", dir);
    },
    after: () => app.getPath("userData"),
  });
if (userDataRedirect.isolated && userDataRedirect.accepted !== null) {
  console.log(`[main] userData overridden (automation dev profile): ${userDataRedirect.accepted}`);
} else if (userDataRedirect.reason === "apply-failed") {
  console.warn(
    `[main] failed to apply automation dev profile override (${userDataRedirect.accepted}); falling back to the default userData profile`,
    userDataRedirect.error,
  );
} else if (userDataRedirect.reason === "same-profile") {
  console.warn(
    `[main] automation dev profile override (${userDataRedirect.accepted}) resolves to the profile already in use; treating this run as sharing the installed app's userData`,
  );
} else if (userDataRedirect.reason === "unverified") {
  console.warn(
    `[main] could not verify that automation dev profile override (${userDataRedirect.accepted}) left the profile already in use; treating this run as sharing the installed app's userData`,
    userDataRedirect.error,
  );
} else if (!isolatedSmoke && isRefusedUserDataOverride(process.env, app.isPackaged)) {
  console.warn("[main] ANYCODE_USER_DATA_DIR set but refused (packaged build, or a relative path)");
}

/**
 * ONE fact — does this run's `userData` provably point at a directory other
 * than the one it started on — decides every Sessions API path below: the
 * discovery file name, the ledger that follows it, and the directory of the
 * copied stdio adapter. An unpackaged run still on the installed app's profile
 * gets its own names and can neither overwrite nor, on exit, delete what the
 * installed app's MCP clients read.
 */
const userDataIsolated = userDataRedirect.isolated;
const sharedUserDataProfile = sharesInstalledUserData(app.isPackaged, userDataIsolated);
if (sharedUserDataProfile) {
  console.log(
    `[main] unpackaged run on the default userData profile: Sessions API discovery uses ${DEV_DISCOVERY_FILE_NAME} and the adapter copy ${DEV_ADAPTER_DIR_NAME}/`,
  );
}

// Configure crash collection before any windows or utility processes are created.
// The crash service keeps dumps on this machine; no upload endpoint is configured.
try {
  startLocalCrashReporting(app, crashReporter);
} catch (error) {
  console.warn("[main] could not start local crash reporting", error);
}

const diagnosticLog = createDiagnosticLog(join(app.getPath("userData"), "logs"));
installConsoleLog(diagnosticLog);
installProcessDiagnostics(app, (line) => diagnosticLog.write("main", line));
console.info("AnyCode started");

/**
 * Environment variable names. These mirror the contract of core's
 * provider/env.ts (loadEnvConfig requires API_KEY + MODEL, DB_PATH defaults):
 * duplicated as local string literals on purpose rather than value-importing
 * @anycode/core, which would bundle the whole core runtime into the thin main
 * process. Kept in sync with that module by contract.
 */
const ENV_WORKSPACE = "ANYCODE_WORKSPACE";
const ENV_DB_PATH = "ANYCODE_DB_PATH";
/** Phase-2 §4.1: desktop --resume mirror via env (GUI launches have no argv). */
const ENV_RESUME = "ANYCODE_RESUME";
/**
 * Dev-only settings.json path override (design/slice-P7.15-cut.md §2.6),
 * forwarded verbatim into the host fork's env below so `host/boot.ts`'s
 * `seedAlwaysAllowRules` reads the SAME already-gated path (the host process
 * has no `isPackaged` signal of its own to re-derive the gate).
 */
const ENV_SETTINGS_PATH = "ANYCODE_SETTINGS_PATH";

let win: BrowserWindow | null = null;
/**
 * Persistence connection (§2.3), opened once at boot before the first host
 * spawn. Held module-level so before-quit can close it after the hosts stop.
 */
let persistence: SqlitePersistenceAdapter | null = null;
/** Multi-host lifecycle manager (§2.2); null until boot wires it. */
let manager: TabHostManager | null = null;
/**
 * GitHub #18: bounded main-process control-plane ring (message shapes only,
 * no payloads) — one of the sources of the diagnostics export. Lives for the
 * app's lifetime and costs O(1) per message.
 */
const mainDiagnosticsRing = createDiagnosticsRing({ scope: "main" });
/** the Sessions API live controller and its per-session switch store (boot-wired). */
let communicationController: CommunicationController | null = null;
let communicationSessions: SessionAccessStore | null = null;
/** per-session External approvals switch (default OFF, never inherited by a fresh root tab). */
let communicationApprovals: SessionAccessStore | null = null;
/** per-project "Allow agents to open tasks here" switch (default OFF everywhere) and the sessions an agent opened (drives the "agent" marker). */
let communicationAgentProjects: AgentProjectsStore | null = null;
const agentOpenedSessions = new Set<string>();
const agentSessionOpeners = new Map<string, string>();
/**
 * The handle a session's tab is titled with. Kept for the tab's lifetime (the
 * sidebar reads it), and mirrored into the session row by `agentTitlePushes`
 * so the title survives a restart — a session created before that existed is
 * repaired from the handles file when it is resumed (`recoverAgentSessionTitle`).
 */
const agentSessionTitles = new Map<string, string>();
/** Delay before a retained agent title is pushed again (see `agentTitlePushes`). */
const AGENT_TITLE_RETRY_MS = 5_000;
const agentTitlePushes: AgentTitlePushes = createAgentTitlePushes({
  titleOf: (sessionId) => agentSessionTitles.get(sessionId),
  request: (sessionId, title) => {
    if (manager === null) return Promise.reject(new Error("No tab manager"));
    return manager.communicationRequest(sessionId, "set_agent_title", title);
  },
  warn: (message, error) => console.warn(message, error),
  // Durable marker: this session's stored title is the handle a host committed.
  // Recorded only after the RPC resolved, so it never claims a failed write.
  confirmed: (sessionId, title) => communicationSessions?.confirmTitle(sessionId, title),
  // A push can lose its host while the tab boots and no new generation may
  // come for hours; the retained title retries itself until a host commits it.
  retryDelayMs: () => AGENT_TITLE_RETRY_MS,
  schedule: (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
});
/**
 * The resume-time repair wiring: `onSessionRegistered` runs it for every tab
 * create, so a resumed session is repaired (only a raw delivery-envelope title
 * is) without stating anything about the session beyond what the handles file,
 * the confirmation marker and the row itself already say.
 */
const agentTitleRecovery: AgentTitleRecoveryDeps = createAgentTitleRecoveryDeps({
  sessions: () => communicationSessions,
  persistence: () => persistence,
  titles: agentSessionTitles,
  pushes: agentTitlePushes,
  warn: (message, error) => console.warn(message, error),
});
// the per-session "Full browser access" switch and the notifier that pushes
// each tab's EFFECTIVE value (renderer + host flag) exactly once per change.
let browserAccessStore: BrowserAccessStore | null = null;
let browserAccessNotifier: BrowserAccessNotifier | null = null;

/** Live inputs of the browser-access IPC and the preview policy: the store, the tab list, trust, and the main window sender. */
function browserAccessIpcDeps(): Omit<BrowserAccessIpcDeps, "onChanged"> | null {
  const store = browserAccessStore;
  if (store === null) return null;
  return {
    store,
    tabs: () => (manager?.listTabs() ?? []).map((tab) => ({ tabId: tab.tabId, sessionId: tab.sessionId })),
    trustPendingFor: (tabId) => manager?.workspaceTrustPendingFor(tabId) ?? "unknown_tab",
    isMainWindowSender: (sender) => win !== null && !win.isDestroyed() && sender === win.webContents,
  };
}

/** The EFFECTIVE (trust-gated) browser-access state of one tab, or undefined for an unknown tab or before the store exists. */
function browserAccessEffectiveTab(tabId: string) {
  const deps = browserAccessIpcDeps();
  return deps === null ? undefined : effectiveTabState(deps, tabId);
}
// "trust once" approvals for this app run only (folder -> hash). Never persisted.
const workspaceTrustOnceApprovals = new Map<string, string>();
/**
 * (old): telemetry-directory retention handle. Boot
 * wires it right after registerProfileIpc (skipped under self-check); quit
 * stops both timers via `shutdownEverything`.
 */
let telemetryRetention: TelemetryRetentionHandle | null = null;
/** Live for the whole app lifetime once boot() constructs it (registerPreviewHost never returns null). */
let previewHost: PreviewHostHandle | null = null;
/**
 * Codex onboarding control plane. Held module-level for the SAME
 * reason `manager` is: quit must be able to tear down what it spawned. Its
 * doctor/login/preflight children are `detached` process-group leaders, so they
 * survive an Electron exit that does not await their teardown (W2-review
 * Critical) — `before-quit`/`will-quit` below await `shutdown()`.
 */
let codexOnboarding: CodexOnboardingController | null = null;
/** the periodic manifest-refresh schedule handle (boot wires it; shutdown stops it). */
let codexManifestRefreshSchedule: CodexManifestRefreshScheduleHandle | null = null;
/**
 * Claude onboarding control plane (SLICE-CC A3, cut §1.2 mirror of
 * `codexOnboarding` above). Its doctor children are bounded, short-lived
 * one-shot probes (main/claude-doctor.ts) that tear themselves down before
 * their own promise settles — unlike Codex's login flow, CC-A has no
 * long-lived detached child that could outlive quit, so `shutdown()` here is
 * a lighter hook (see claude-ipc.ts's own doc comment).
 */
let claudeOnboarding: ClaudeOnboardingController | null = null;
/** Discovery ladder's last winning candidate for the Claude engine (mirrors `codexBinaryPath` below). */
let claudeBinaryPath: string | null = null;
/** Doctor-spawn-loop fix: the last snapshot `claudeOnboarding`'s `onSnapshot` saw, for `isClaudeSnapshotChangeMaterial`'s comparison. */
let lastClaudeSnapshot: ClaudeOnboardingSnapshot | undefined;
/** Set once quit begins, to gate the before-quit handler's second pass. */
let quitting = false;
/**
 * the resolved settings path (null until boot finishes) so the
 * before-quit teardown can flush the quota persister's pending trailing
 * values against the SAME file every runtime write used — never a raw
 * `defaultSettingsPath()` re-derivation, which a dev profile override would
 * silently diverge from.
 */
let settingsPathForQuitFlush: string | null = null;
/** Auto-updater controller (W15) — held module-level so before-quit can clear its armed schedule timer. Null until boot registers it. */
let updaterController: UpdaterController | null = null;
/** S1-B: the plugins control-plane handle (shutdown cancel + snapshot push). */
let pluginsIpc: PluginsIpc | undefined;
/** S1-B: the periodic official-index check scheduler (cancelled at quit). */
let pluginsScheduler: PluginsScheduler | undefined;
/** supervised plugin background services (stopped at quit). */
let serviceSupervisor: ServiceSupervisor | undefined;
/** Every trigger (tabs, trust, consent, sessions API, plugin mutations) funnels here; never throws. */
function reconcileServices(): void {
  void serviceSupervisor?.reconcile();
}



/**
 * Immutable boot-env snapshot (ruling §3.3), captured BEFORE the live
 * `process.env` is scrubbed of SECRET_ENV_KEYS. Every provider-env read in main
 * (host fork env, envOverrides, readiness) uses this, so the scrub is invisible
 * to them while a Bash child of main can no longer inherit the key.
 */
let bootEnv: NodeJS.ProcessEnv = {};
/** The isolated self-check boot never starts session peers, whatever the platform default is. */
const nativeSessionsOn = (): boolean => selfCheckProfile === undefined && nativeSessionsEnabledForBoot(bootEnv);
/** Loaded settings (source of provider defaults + consent flag). */
let settings: AnycodeSettings | null = null;
/** True when settings.json existed but could not be read or validated at this start. */
let settingsLoadFailed = false;
/** Current readiness = apiKey(env|vault) && model(env|settings); gates host spawns. */
let providerReady = false;
/**
 * Codex onboarding state (cut §2(g)): `codexBinaryPath` is the
 * discovery ladder's last winning candidate (informational — its mere
 * presence no longer implies readiness), updated by codex-ipc's `onSnapshot`
 * callback, fired after every recheck/pick-binary/login-success, so a Codex
 * tab can be created the moment onboarding completes — no app restart.
 * Readiness itself is PER PROFILE (codex-profiles cut §4.2: a function of
 * (binary, profile), not one global boolean) — `engineReady("codex")` reads
 * `codexOnboarding.readyFor(...)` directly off the controller's in-memory
 * per-profile report cache.
 */
let codexBinaryPath: string | null = null;
/**
 * The host fork env, rebuilt async on every successful mutation and read

 * up by the next respawn.
 */
let currentHostEnv: NodeJS.ProcessEnv = {};
let currentHostEnvSettings: AnycodeSettings | null = null;
const hostEnvSettings = new WeakMap<NodeJS.ProcessEnv, { settings: AnycodeSettings; epoch: number }>();
let providerRefreshEpoch = 0;
let currentHostEnvEpoch = -1;
/**
 * Per-pinned-connection host env (W10). A tab pinned to a connection that
 * is NOT the current active one (a resumed non-active connection, or one whose
 * default has since changed) forks with the env resolved for ITS connection, so
 * a default-switch never retargets a live session's account. Rebuilt on every
 * `refreshProviderState` for the connections the manager reports as live-pinned,
 * so a key-replace on a pinned connection is picked up on its next respawn. A
 * pin equal to the active connection resolves to `currentHostEnv` (always fresh).
 */
let hostEnvByConnection = new Map<string, NodeJS.ProcessEnv>();
/**
 * In-flight pinned-connection reservations (W10-FIX F3, layer a). A resume
 * synchronously reserves its pin BEFORE priming the env and releases it once the
 * tab is registered (or on failure), so the delete-guard's `connectionInUse` sees
 * the pin as in-use across the whole window — registered ∪ pending — closing the
 * resume/delete TOCTOU with no lock in the resume path (the §3.2 deadlock).
 */
const pinReservations = createPinReservations();
/**
 * A `--resume`/ANYCODE_RESUME id parked while unconfigured: consumed by the
 * first explicit initial-tab launch (ready boot or the deferred flow).
 */
let parkedResumeId: string | undefined;

const fileLogger: FileIoLogger = {
  warn: (message, err) => console.warn(`[main] ${message}`, err ?? ""),
};

function resolvePreloadPath(): string {
  return join(__dirname, "../preload/index.cjs");
}

function resolveHostEntry(): string {
  return join(__dirname, "host.js");
}

/** Same dev-vs-packaged idiom as `resolveHostEntry` above — electron-vite emits both entries into the same output directory in either mode, so ONE path resolution serves both. */
function resolveRecognizerProbeChildEntry(): string {
  return join(__dirname, "recognizer-probe-child.js");
}

function resolveRendererIndex(): string {
  return join(__dirname, "../renderer/index.html");
}

function resolveRendererUrl(): string {
  return process.env["ELECTRON_RENDERER_URL"] ?? pathToFileURL(resolveRendererIndex()).href;
}

/**
 * M3 (CUT.md GAP 1): loads the md-preview WINDOW's `BrowserWindow`
 * with the SAME renderer bundle `createWindow()` loads for the main window,
 * under a `?view=md-preview&tabId=...&previewId=...` query route —
 * `main.tsx` branches on that query BEFORE mounting `<App/>`. Dev mirrors
 * `createWindow()`'s own `ELECTRON_RENDERER_URL` branch exactly (query
 * string appended); packaged mirrors its `loadFile(resolveRendererIndex())`
 * branch, using Electron's own `{ query }` option instead of hand-building a
 * `file://...?...` string. This is the "renderer-URL/query construction
 * closed over at the wiring site" half of CONTRACTS' `md-window-adapter.ts`
 * doc comment — the adapter itself never decides dev vs packaged.
 *
 * The query also carries the appearance handoff (md-window-appearance.ts):
 * the narrowed popout has no settings family on its bridge and its
 * in-memory partition starts with empty localStorage, so main resolves the
 * theme/accent/density from the main window's applied `<html>` stamps and
 * passes them beside the routing triple. The probe is one async
 * round-trip to the main window, so the actual navigation runs fire-and-
 * forget (same posture as the old synchronous `void win.loadURL`); a popout
 * that closes mid-probe skips its load.
 */
function loadMdPreviewWindow(popout: BrowserWindow, opts: { previewId: string; tabId: string }): void {
  void loadMdPreviewWindowDocument(popout, opts);
}

async function loadMdPreviewWindowDocument(popout: BrowserWindow, opts: { previewId: string; tabId: string }): Promise<void> {
  // The probe reads the MAIN window's applied stamps (module `win`) — a
  // BrowserWindow exposes executeJavaScript on its webContents, so the source
  // is wrapped structurally and stays null when the main window is gone.
  const mainWindow = win;
  const appearance = await readAppliedAppearance(mainWindow === null ? null : {
    executeJavaScript: (script) => mainWindow.webContents.executeJavaScript(script),
  });
  if (popout.isDestroyed()) {
    return;
  }
  const query = mdWindowDocumentQuery(opts, appearance);
  const rendererDevServerUrl = process.env["ELECTRON_RENDERER_URL"];
  try {
    if (rendererDevServerUrl !== undefined) {
      const params = new URLSearchParams(query);
      await popout.loadURL(`${rendererDevServerUrl}?${params.toString()}`);
    } else {
      await popout.loadFile(resolveRendererIndex(), { query });
    }
  } catch {
    // The popout can be destroyed (fast close/transfer) between the probe
    // and the navigation — the same benign race the old fire-and-forget
    // loadURL swallowed.
  }
}

/** DB path: ANYCODE_DB_PATH env -> ~/.anycode/anycode.sqlite (same default as host/CLI). */
function resolveDbPath(): string {
  const fromEnv = process.env[ENV_DB_PATH];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return fromEnv;
  }
  return join(homedir(), ".anycode", "anycode.sqlite");
}

/** Workspace supplied explicitly by the environment, if any. */
function resolveWorkspaceFromEnv(): string | undefined {
  const fromEnv = process.env[ENV_WORKSPACE];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return fromEnv;
  }
  return undefined;
}

/** Workspace: ANYCODE_WORKSPACE env -> optional open-directory dialog -> null. */
function resolveWorkspace(opts: { prompt: boolean }): string | null {
  const fromEnv = resolveWorkspaceFromEnv();
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  if (!opts.prompt) {
    return null;
  }
  const picked = dialog.showOpenDialogSync({ properties: ["openDirectory"], defaultPath: homedir() });
  if (picked !== undefined && picked.length > 0 && picked[0] !== undefined) {
    return picked[0];
  }
  return null;
}

/**
 * Parses --resume <id> | --resume=<id> from argv (mirror of core's parseCliArgs,
 * cli/main.ts:91-101). Scans the whole argv so it is robust to Electron's
 * [electron, appPath, ...userArgs] shape.
 */
function parseResumeArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--resume") {
      const value = argv[i + 1];
      if (value !== undefined) {
        return value;
      }
      continue;
    }
    if (arg.startsWith("--resume=")) {
      return arg.slice("--resume=".length);
    }
  }
  return undefined;
}

/** The resume session id from argv or ANYCODE_RESUME (argv wins), if any. */
function resolveResumeId(): string | undefined {
  const fromArgv = parseResumeArg(process.argv);
  if (fromArgv !== undefined && fromArgv.trim() !== "") {
    return fromArgv;
  }
  const fromEnv = process.env[ENV_RESUME];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return fromEnv;
  }
  return undefined;
}

/** Compile-time + packaged gate: dev-only menu entries and automation are
 * enabled only in an unpackaged development build. `app.isPackaged` is read
 * live (not captured at module load) so the wiring tests can flip it. */
function isDevelopmentBuild(): boolean {
  return __ANYCODE_DEV_AUTOMATION__ && !app.isPackaged;
}

/** Guards against a double-click on a dev reload item while a confirmation dialog is open. */
let reloadConfirmPending = false;

/** Re-checks `win` after the awaited guard, then reloads the main renderer. */
function reloadMainWindow(force: boolean): void {
  const target = win;
  if (target === null) return;
  if (force) target.webContents.reloadIgnoringCache();
  else target.webContents.reload();
}

/**
 * Menu-initiated dev reload: confirm first if any live root/child turn is busy
 * (or its busy state cannot be established), then reload only if `win` is still
 * present. Crash recovery and forced CDP reloads never route through here.
 */
async function requestDevReload(force: boolean): Promise<void> {
  if (reloadConfirmPending) return;
  reloadConfirmPending = true;
  try {
    const proceed = await confirmReloadIfBusy({
      listTabs: () => manager?.listTabs() ?? [],
      status: (sessionId, workspace) =>
        manager!.communicationRequest(sessionId, "get_session_status", undefined, workspace),
      confirm: (options) => dialog.showMessageBox(win!, options),
    });
    if (proceed) reloadMainWindow(force);
  } finally {
    reloadConfirmPending = false;
  }
}

function createWindow(): void {
  // Custom titlebar (design/ui-track custom-titlebar §4): frameless chrome so the
  // renderer draws the caption buttons + drag regions itself. macOS keeps its
  // native traffic lights via titleBarStyle:"hidden" (positioned into the
  // sidebar cap); win32 hides its caption bar; every other platform is fully
  // frameless. backgroundColor kills the white flash on a frameless resize.
  const platform = process.platform;
  const rendererDevServerUrl = process.env["ELECTRON_RENDERER_URL"];
  const rendererUrl = resolveRendererUrl();
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: "#161616",
    ...(platform === "darwin"
      ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 17 } }
      : platform === "win32"
        ? { titleBarStyle: "hidden" as const }
        : { frame: false }),
    webPreferences: {
      preload: resolvePreloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [`--anycode-renderer-url=${rendererUrl}`],
    },
  });

  protectMainNavigation(win.webContents, rendererUrl, shell.openExternal);

  win.on("closed", () => {
    // Preview windows are their own real BrowserWindows: with any still open,
    // Electron would NOT consider "all windows closed" once the main window
    // goes away, so `window-all-closed` (below) would never fire and the app
    // would linger. Destroying them here first (cut §2.5) keeps the existing
    // single-window-MVP quit-on-close behavior intact.
    //
    // The reference is dropped BEFORE that teardown, not after: the window is
    // already destroyed by the time this fires, and `closeAll()` calls back
    // into this file (onPreviewsChanged) once per destroyed preview. Nulling
    // second left a non-null-but-dead `win` visible to those callbacks for the
    // whole teardown.
    win = null;
    previewHost?.closeAll();
  });

  // Forward maximize/fullscreen transitions to the renderer so the custom
  // titlebar can flip its Maximize<->Restore glyph and drag-region clearance.
  wireWindowStateEvents(win);

  // GitHub #19: a production build has no reload menu entry, but a stray
  // accelerator could still reach the default key path — swallow the two
  // reload accelerators at the main webContents. The preview window's own
  // menus and website controls are left alone. Dev builds route their reload
  // shortcuts through the application-menu guard instead (no listener here).
  if (!isDevelopmentBuild()) {
    win.webContents.on("before-input-event", (event, input) => {
      if (isReloadAccelerator(input, process.platform)) event.preventDefault();
    });
  }

  // Re-deliver a fresh port to every live tab on every load, not just the first:
  // a vite reload or a renderer crash re-loads the page and each tab must get a

  // once, for the same reload-resilience reason: a reloaded renderer boots with
  // no state and must be told the live maximize/fullscreen values immediately.
  win.webContents.on("did-finish-load", () => {
    manager?.deliverAllTabPorts();
    sendToMainWindow(win, WINDOW_STATE_CHANNEL, readWindowState(win));
    // panel-track CUT.md D7: a reloaded/crashed renderer boots with no panel
    // state at all — reset every panel to hidden until the fresh renderer
    // republishes its own setPanelState/setPanelBounds. A reloaded renderer
    // can never sit under a stale floating view.
    previewHost?.setPanelState({ activeTabId: null, panelMounted: false, overlayOpen: false });
    previewHost?.setPanelBounds(null);
  });

  if (rendererDevServerUrl !== undefined) {
    void win.loadURL(rendererDevServerUrl);
  } else {
    void win.loadFile(resolveRendererIndex());
  }
}

/** Vault decrypt accessor; null vault (pre-boot) yields no value. */
let vault: Vault | null = null;
/**
 * part C: the MCP secret values each workspace's configs reference,
 * prepared before a tab is created (tab-ipc `primeMcpSecrets`) and refreshed on
 * every secret mutation. spawnTabHost reads it synchronously. Only names that are
 * referenced AND set are included; nothing here is logged.
 */
const mcpSecretCache = new McpSecretForkCache({
  vault: {
    listMcpSecretNames: () => (vault === null ? Promise.resolve([]) : vault.listMcpSecretNames()),
    getMcpSecretValues: (names) => (vault === null ? Promise.resolve({}) : vault.getMcpSecretValues(names)),
  },
  fs: new NodeMcpConfigFs(),
  home: () => selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir(),
  logger: (line) => console.warn(line),
});
const getSecret = (key: Parameters<Vault["getSecretValue"]>[0]): Promise<string | undefined> =>
  vault === null ? Promise.resolve(undefined) : vault.getSecretValue(key);



/** TokenBroker + OAuth engine; null until boot wires them (need the vault). */
let tokenBroker: TokenBroker | null = null;
let oauthEngine: OAuthEngine | null = null;

/**
 * Core-backed catalog projection for host-env (which is core-free): a catalog id
 * -> {baseUrl, authKind, isCustom}, or undefined for an unknown id (legacy
 * fallback). baseUrl is the resolveEndpoint projection; a `custom` entry has an
 * empty baseUrl and the caller substitutes settings.provider.baseUrl.
 */
function resolveCatalog(id: string): (CatalogSelectionInfo & RecognizerCatalogInfo) | undefined {
  const entry = findCatalogEntry(id);
  if (entry === undefined) {
    return undefined;
  }
  return {
    contextWindowFor: (connection, model) => connectionContextWindow(connection, model, entry).tokens,
    baseUrl: resolveEndpoint(entry, "", "").baseUrl,
    authKind: entry.auth.kind,
    isCustom: isCustomProvider(id),
    needsBaseUrl: entry.baseUrl === "",
    defaultTransport: entry.defaultTransport,
    supportedTransports: entry.supportedTransports,
  };
}

/** Auth kind of a catalog id (undefined = unknown id). */
function authKindFor(id: string): "api_key" | "oauth" | undefined {
  return findCatalogEntry(id)?.auth.kind;
}

/**
 * The active connection's credential key (v2): its own connection key.
 * `{}` when no connection is active.
 *
 * FX4: a `custom:*` providerId routes at the custom provider's OWN shared
 * vault key (`provider.<custom-id>.apiKey`, host-env.ts's
 * `customProviderSecretKey`) instead of the connection key — mirroring
 * `buildHostEnv`'s custom-provider route, which never reads the connection
 * key for a custom id. Deliberately NO record look-up: a deleted custom
 * provider still yields its (now-orphaned) secret key, so the vault read
 * naturally comes back unset and the fail-closed default gate does the rest.
 */
function activeCredential(current: AnycodeSettings): { credentialKey?: SecretKey } {
  const connection = activeConnection(current);
  if (connection === undefined) {
    return {};
  }
  const providerId = connection.providerId;
  if (isCustomProviderRecordId(providerId)) {
    return { credentialKey: customProviderSecretKey(providerId) };
  }
  const kind = providerId === "" ? undefined : authKindFor(providerId);
  const authKind: "api_key" | "oauth" = kind === "oauth" ? "oauth" : "api_key";
  return { credentialKey: connectionSecretKey(connection.id, authKind) };
}

/**
 * buildHostEnv's legacy/custom/no-active branch credential: the active
 * connection's api-key connection key. An oauth connection never reaches this
 * branch (it takes the catalog path).
 */
const resolveActiveCredential = (current: AnycodeSettings): (() => Promise<string | undefined>) => {
  const spec = activeCredential(current);
  return () => (spec.credentialKey === undefined ? Promise.resolve(undefined) : getSecret(spec.credentialKey));
};

/** Fresh OAuth access token via the broker (blob by connectionId, config by providerId); undefined pre-boot / not signed in. */
const getAccessTokenFor = (connectionId: string, providerId: string): Promise<string | undefined> =>
  tokenBroker === null ? Promise.resolve(undefined) : tokenBroker.getAccessToken(connectionId, providerId);

/**
 * Auth-policy + transport-guard inputs for `computeProviderReady` (W5,
 * cut Risk #3) — the core-aware counterpart of settings-ipc.ts's own
 * `selectedTransportInfo` (that module stays core-free, so it re-derives the
 * same thing off the projected `CatalogSummary` instead of `findCatalogEntry`).
 * `authOptional` is true either statically (a catalog entry marked
 * `authOptional`, e.g. vLLM) or dynamically for `custom` once its resolved
 * transport is an OpenAI-family one (mirrors core's `loadEnvConfig`), or —
 * since — by the ACTIVE CONNECTION's own `authOptional` declaration
 * — but that connection-level waiver is TRANSPORT-GATED the same way
 * (`acceptsKeylessTransport`, mirroring core's `loadEnvConfig`: no key only
 * on OpenAI-family transports, never on undefined or anthropic-messages, so
 * the gate can never say "ready" for a fork core would refuse to boot).
 * The catalog branch also mirrors `buildHostEnv`'s keyless-sentinel default
 * rung: a bare `custom` sentinel with authOptional and no explicit transport
 * resolves `openai-chat-completions` as its default, so readiness and the
 * fork env see the SAME transport.
 *
 * FX4: a `custom:*` providerId with a live record resolves its OWN kind-implied
 * ladder (`customKindDefaultTransport`/`customSupportedTransports`, mirroring
 * `buildHostEnv`'s custom-provider route) BEFORE `findCatalogEntry` is even
 * consulted — `findCatalogEntry` only knows builtin ids, so it would otherwise
 * fall through to the generic no-catalog-entry branch below (no supported-
 * transport guard, `authOptional` always false, wrongly blocking a keyless
 * openai-family custom provider). A deleted record (providerId still
 * `custom:*` but no matching entry in `settings.provider.custom[]`) falls
 * through unchanged to that same generic fail-closed branch.
 */
function selectedTransportInfo(current: AnycodeSettings): {
  authOptional: boolean;
  resolvedTransport?: string;
  supportedTransports?: readonly string[];
} {
  const view = activeProviderView(current);
  const id = view.id;
  // the active connection's own "no API key" declaration waives auth
  // — but TRANSPORT-GATED exactly like core's own rule (`acceptsKeylessTransport`):
  // only when the transport the host will actually get is OpenAI-family, never
  // on undefined or anthropic-messages (core's loadEnvConfig demands a key in
  // both of those, so an ungated waiver here would let the gate say "ready"
  // for a fork core refuses to boot).
  const connectionAuthOptional = view.authOptional === true;
  const goRoute = automaticGoBootRoute(activeConnection(current), bootEnv);
  if (goRoute) return goRoute.kind === "route"
    ? { authOptional: false, resolvedTransport: goRoute.route.transport, supportedTransports: [goRoute.route.transport] }
    : { authOptional: false, resolvedTransport: "unavailable-model", supportedTransports: [] };
  // Legacy / no-catalog branches: still apply the env rung over the active
  // connection's transport, but there is no catalog entry to validate against.
  const resolveLegacy = (): string | undefined =>
    resolveEffectiveTransport({ bootEnv, settingsTransport: view.transport }).value;
  if (id === undefined || id.trim() === "") {
    return { authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()), resolvedTransport: resolveLegacy() };
  }
  const customRecord = isCustomProviderRecordId(id) ? findCustomProviderRecord(current, id) : undefined;
  if (customRecord !== undefined) {
    // resolvedTransport is always defined here: customKindDefaultTransport
    // always supplies a defaultTransport rung, so resolveEffectiveTransport's
    // ladder never falls through to "unset".
    const resolvedTransport = resolveEffectiveTransport({
      bootEnv,
      settingsTransport: view.transport,
      defaultTransport: customKindDefaultTransport(customRecord.kind),
    }).value;
    return {
      authOptional:
        (connectionAuthOptional && acceptsKeylessTransport(resolvedTransport)) ||
        resolvedTransport !== "anthropic-messages",
      resolvedTransport,
      supportedTransports: customSupportedTransports(customRecord.kind),
    };
  }
  if (isCustomProviderRecordId(id)) {
    // W4-R3-1: a `custom:*` id with NO live record (deleted while a connection
    // still names it — e.g. removed via the generic settings-patch channel,
    // which skips handleCustomProviderDelete's clear-first, leaving an orphaned
    // vault key). `buildHostEnv` fail-closes here (neither baseUrl nor key), so
    // readiness MUST be false even if that orphaned key or ANYCODE_API_KEY is
    // present. An empty supportedTransports set trips computeProviderReady's
    // transport guard — but only when resolvedTransport is defined, so pin a
    // non-empty sentinel when neither env nor the connection selects one (a bare
    // resolveLegacy() can be undefined, which would SKIP the guard entirely).
    // The connection-level waiver still ORs in here (transport-gated),
    // but it cannot rescue readiness: the empty supportedTransports guard above
    // is what keeps this branch fail-closed, and it trips regardless of authOptional.
    return {
      authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()),
      resolvedTransport: resolveLegacy() ?? "custom-provider-deleted",
      supportedTransports: [],
    };
  }
  const entry = findCatalogEntry(id);
  if (entry === undefined) {
    return { authOptional: connectionAuthOptional && acceptsKeylessTransport(resolveLegacy()), resolvedTransport: resolveLegacy() };
  }
  // Env-inclusive ladder (env > active-connection transport > catalog default)
  // so the readiness guard + the custom auth-waiver see the SAME transport the
  // fork runs. (b): the bare `custom` sentinel with authOptional and
  // no higher rung resolves the keyless OpenAI-compatible default instead of
  // the entry's anthropic-messages default — mirroring `buildHostEnv`'s own
  // keyless-sentinel default rung, so the gate and the fork env agree. The
  // ladder's precedence (env > settings > default) already guarantees explicit
  // choices win.
  const resolvedTransport = resolveEffectiveTransport({
    bootEnv,
    settingsTransport: view.transport,
    defaultTransport:
      isCustomProvider(id) && connectionAuthOptional
        ? customKindDefaultTransport("openai-compatible")
        : entry.defaultTransport,
  }).value;
  const authOptional =
    (connectionAuthOptional && acceptsKeylessTransport(resolvedTransport)) ||
    entry.authOptional === true ||
    (isCustomProvider(id) && acceptsKeylessTransport(resolvedTransport));
  return { authOptional, resolvedTransport, supportedTransports: entry.supportedTransports };
}

/** Current settings, or the empty v2 default (pre-load / fresh install). */
function currentSettings(): AnycodeSettings {
  return (
    settings ?? {
      version: 2,
      provider: { connections: [] },
      tools: {},
      permissions: { alwaysAllow: [] },
      ui: { theme: "system" },
      security: { allowWeakSecretStorage: false },
    }
  );
}

/**
 * Sentinel set by `noteRecognizerSecretWrite` when a secret write targets the
 * recognizer's credential — the next `refreshRecognizerFallback` pushes
 * unconditionally. Undefined still means never-pushed/off.
 */
const RECOGNIZER_FORCE_PUSH = Symbol("recognizer-force-push");

/**
 * Last recognizer fingerprint pushed to hosts (E1 §1.2/§7) —
 * undefined means "never pushed yet" AND "fallback currently off", so the
 * first push after boot only fires once a recognizer is actually configured.
 * Comparing against this (rather than recomputing from settings alone) is
 * what makes an UNRELATED mutation a no-op: the decrypted secret is resolved
 * and the wire message built ONLY when the fingerprint actually moved.
 */
let lastRecognizerFingerprint: RecognizerFingerprint | typeof RECOGNIZER_FORCE_PUSH | undefined;

/**
 * Settings+key arithmetic only (recognizerSecretTargetKey) — never a vault
 * read. Called from the `onSecretWritten` hooks both secret-write channels
 * fire BEFORE their onMutation, so a credential rotation that no fingerprint
 * field can see still forces the next live push.
 */
function noteRecognizerSecretWrite(key: SecretKey, fresh: AnycodeSettings): void {
  if (recognizerSecretTargetKey(fresh, key)) {
    lastRecognizerFingerprint = RECOGNIZER_FORCE_PUSH;
  }
}

/**
 * Recomputes the vision-fallback recognizer's resolved endpoint after a
 * settings/connection/custom-provider mutation and pushes it to every live
 * root core tab WHEN — and only when — its fingerprint actually changed
 * (E1 §1.2, finding #7: a resolved secret must never ride an
 * unrelated mutation's wire). Called from BOTH `onMutation` hooks below
 * (settings-ipc's generic-patch + connection-CRUD path, AND provider-ipc's
 * custom-provider CRUD path) — either can change what `settings.recognizer`
 * currently resolves to. `manager` may be null pre-boot; the push is then
 * simply skipped (there are no tabs yet to receive it) — the NEXT fork picks
 * up the fresh settings from disk regardless (recovery path, finding #1).
 */
async function refreshRecognizerFallback(): Promise<void> {
  const current = currentSettings();
  const fingerprint = recognizerFingerprint(current);
  if (
    lastRecognizerFingerprint !== RECOGNIZER_FORCE_PUSH &&
    recognizerFingerprintsEqual(fingerprint, lastRecognizerFingerprint)
  ) {
    return;
  }
  lastRecognizerFingerprint = fingerprint;
  const endpoint = await resolveRecognizerConfig(current, getSecret, authKindFor, resolveCatalog);
  manager?.broadcastRecognizerConfig({
    type: RECOGNIZER_CONFIG_CHANGED_TYPE,
    endpoint: endpoint ?? null,
  });
}

/**
 * The allow-list `isKnownSecretKey`/`Vault.statuses` (via settingsIpcDeps)
 * check a `provider.<id>.{apiKey,oauth}` vault key against: every builtin
 * catalog id, unioned with every custom-provider id currently in `current`
 * (host-env.ts's `customProviderIds` seam). Recomputed — not a
 * boot-time snapshot — so a custom provider created/renamed/deleted after
 * boot is reflected on its very next settings/provider IPC call.
 */
function catalogIdsFor(current: AnycodeSettings): string[] {
  return [...catalogProviderIds(), ...customProviderIds(current)];
}

/**
 * The two main-side caches the SYNCHRONOUS proxy call sites read through
 * (§4/§5): the last Chromium answer for a `mode:"system"` profile, and
 * the plaintext password of a profile (the vault is async; `engineEnv` and the
 * doctor stubs are not).
 *
 * Lane A ships both as "no value", and that is a MEANINGFUL default, not a stub
 * that fails: a system profile with nothing resolved materialises as DIRECT
 * (before `app.whenReady` there is no session to ask, and inventing a proxy is
 * worse than not using one), and a profile with no cached password materialises
 * without userinfo. Lane B (main/system-proxy.ts) replaces these two bodies and
 * adds the refreshes — on boot, in `refreshProviderState`, and fire-and-forget
 * after every fork — so the NEXT spawn sees a network change.
 */
let systemProxyCache: SystemProxyCache | null = null;

/**
 * Plaintext passwords of the registry's profiles, keyed by profile id.
 *
 * A cache exists at all because the vault is async while `engineEnv` and the
 * doctor stubs are not; it is refreshed by `refreshProxyPasswordCache` on every
 * proxy mutation BEFORE the mutation event reaches the renderer, so the first
 * spawn after a save already carries the new credential.
 */
const proxyPasswords = new Map<string, string>();

/**
 * Delegates to `systemProxyCache` rather than being it: `session.defaultSession`
 * does not exist until `app.whenReady`, while this object is read by call sites
 * that run before it (the boot-time env composition). An unresolved answer
 * materialises DIRECT — the same meaningful default, not a failure.
 */
const systemProxyDelegate: SystemProxyResolver = {
  cached: (targetUrl) => systemProxyCache?.cached(targetUrl) ?? { kind: "unresolved" },
  resolve: async (targetUrl) =>
    systemProxyCache === null ? { kind: "unresolved" } : systemProxyCache.resolve(targetUrl),
};

const proxyMaterialization: ProxyMaterializationDeps = {
  systemProxy: systemProxyDelegate,
  proxyPassword: (profileId) => proxyPasswords.get(profileId),
  // rework: main's per-upstream relay REGISTRY lookup. Engine
  // carriers materialised through these deps swap a credentialed url for the
  // relay OF THAT VALUE (blocker B2: a relay fronting a different upstream
  // would silently re-route the child's traffic) — fail-closed to `direct`
  // when no relay serves that upstream.
  get relayFor() {
    return relayUrlForUpstream;
  },
};

/**
 * rework: the relay URL for ONE credentialed upstream, from the
 * core registry (`@anycode/core/proxy-relay`). SYNC by necessity — the engine
 * carriers materialise on the spawn path — so it answers only relays the
 * prewarm already started; `prewarmProxyRelays` is the async half that keeps
 * the registry ahead of the sync reads.
 */
function relayUrlForUpstream(upstreamUrl: string): string | undefined {
  if (!upstreamUrl.includes("@")) {
    return undefined;
  }
  return proxyRelayUrl(upstreamUrl);
}

/**
 * rework: starts relays for every credentialed upstream the
 * CURRENT settings + boot env can materialise, BEFORE any spawn reads the
 * registry through `relayUrlForUpstream`. Distinct upstreams (a profile's
 * proxy and a shell proxy, or two profiles on two scopes) each get their own
 * lazily-cached relay (`resolveProxyRelay` is idempotent per upstream);
 * refused upstreams (https://, no port, bind failure) warn once each and the
 * corresponding carriers degrade fail-closed to `direct`. Fire-and-forget on
 * boot; awaited inside `refreshProviderState` so a settings change re-warms
 * before the mutation event reaches the renderer.
 *
 * Cross-review F3/F5b (opus2): the shell upstream uses the PLURAL scan (each
 * distinct credentialed shell upstream gets its relay), and a relay whose
 * upstream is no longer referenced by the CURRENT settings + boot env is
 * CLOSED here — a changed profile password/url otherwise left the OLD relay
 * listening on its loopback port, still fronting the OLD credential, while
 * the sync sites silently read the new one (or nothing). Every non-refused
 * upstream in this pass is referenced by definition; everything else in the
 * registry is stale.
 */
async function prewarmProxyRelays(current: AnycodeSettings): Promise<void> {
  const upstreams = new Set<string>();
  const collect = (proxy: MaterializedProxy | undefined): void => {
    if (proxy !== undefined && proxy.url.includes("@")) {
      upstreams.add(proxy.url);
    }
  };
  // The shell's own credentialed proxies (if any) need their relays too: the
  // doctor/login children main spawns read `bootEnv`'s proxy family through
  // the passthrough allowlist, and `doctorRelayUrl` below swaps exactly these
  // values for their relays (F5b: ALL of them, not only the first).
  for (const shellUpstream of credentialedProxyValuesForRelay(bootEnv)) {
    upstreams.add(shellUpstream);
  }
  // Every scope the ladder can resolve for the CURRENT document: the app
  // rung, both engine rungs (engine-only and engine+app), and every
  // connection's rung (engine chains are covered by the engine+app pass).
  collect(resolveProxyFor(current, [{ kind: "app" }], proxyMaterializationFor(undefined)));
  for (const engine of ["codex", "claude"] as const) {
    collect(resolveProxyFor(current, engineProxyChain(engine, false), proxyMaterializationFor(undefined)));
    collect(resolveProxyFor(current, engineProxyChain(engine, true), proxyMaterializationFor(undefined)));
  }
  for (const connection of current.provider.connections) {
    collect(resolveProxyFor(current, hostForkProxyChain(connection.id), proxyMaterializationFor(undefined)));
  }
  await Promise.all(
    [...upstreams].map((upstream) => resolveProxyRelay(upstream).catch(() => undefined)),
  );
  // F3: close relays whose upstream fell out of reference (a rotated profile
  // password/url, a deleted profile, an edited shell). The map from registry
  // key to handle lives behind `closeUnreferencedProxyRelays` (core); refused
  // upstreams are NOT closed-around — their warn memory stays so a refused
  // upstream does not re-warn on every pass.
  closeUnreferencedProxyRelays([...upstreams].map((upstream) => relayRegistryKey(upstream)).filter((key) => key !== undefined));
}

/**
 * rework: the relay URL the doctor/login children's env builder
 * swaps a credentialed proxy for. Their source env is `bootEnv` (the engine
 * carrier, when one applies, is already de-credentialised through
 * `relayFor` before it ever reaches them), so the value being swapped is the
 * SHELL's credentialed proxy — and per blocker B2 the swap must be THAT
 * value's relay, never a relay fronting some other upstream.
 */
function doctorRelayUrl(): string | undefined {
  const upstream = credentialedProxyValuesForRelay(bootEnv)[0];
  return upstream === undefined ? undefined : proxyRelayUrl(upstream);
}

/**
 * Reloads the plaintext proxy-password cache `proxyMaterialization.proxyPassword`
 * answers from (§5, design review H-01).
 *
 * Wired into `settingsIpcDeps.refreshProxySecrets`, which every proxy mutation
 * calls after its vault write and BEFORE the mutation event — so the first spawn
 * after a save already carries the new credential instead of racing the refresh.
 * Lane A's cache is empty by construction, so the body is a no-op TODAY; the
 * CALL ORDER is the part that has to exist now, because it is the part a later
 * change can silently lose.
 */
async function refreshProxyPasswordCache(): Promise<void> {
  const profiles = settings?.network?.proxyProfiles ?? [];
  const loaded = await Promise.all(
    profiles.map(async (profile) => [profile.id, await getSecret(proxyProfileSecretKey(profile.id))] as const),
  );
  // Rebuilt rather than merged: a profile deleted from the registry, or one
  // whose password was cleared, must lose its cached credential here too —
  // merging would keep handing a deleted profile's password to any scope still
  // pointing at its id.
  proxyPasswords.clear();
  for (const [id, password] of loaded) {
    if (password !== undefined) {
      proxyPasswords.set(id, password);
    }
  }
}

/**
 * The same caches, told which TARGET this materialisation is for (design review
 * B-10). A system-proxy answer is only meaningful relative to a host — a PAC may
 * route two connections through two different proxies — so every call site that
 * KNOWS its target passes it, and the resolver is asked for that target alone.
 *
 * `buildHostEnv` derives its own target from the endpoint it just composed
 * (`ANYCODE_BASE_URL`), so the fork path needs nothing here.
 */
function proxyMaterializationFor(targetUrl: string | undefined): ProxyMaterializationDeps {
  return targetUrl === undefined ? proxyMaterialization : { ...proxyMaterialization, targetUrl };
}

// main's own provider requests ride per-credential partition
// sessions via net.request (per-request `login` = proxy auth), never env
// mutation.
const proxyRequestFactory: ProxyRequestFactory = ({ url, method, headers, partition, redirect }) =>
  net.request({ url, method, headers, partition, redirect, session: session.fromPartition(partition, { cache: false }) });
const fetchForProxyChain = createProxyChainFetch({
  readSettings: () => settings,
  materializationFor: proxyMaterializationFor,
  requestFactory: proxyRequestFactory,
  setProxyFor: (partition, rules) =>
    session.fromPartition(partition, { cache: false }).setProxy(providerProxyConfig(rules)),
});
const connectionProxyFetch = (connectionId: string) => fetchForProxyChain(hostForkProxyChain(connectionId));

// updater routing — decided at REQUEST time (beforeNetwork), never
// at boot only. No setFeedURL wiring exists anywhere in main (verified by
// grep): the feed is electron-builder's `publish` config surfaced through
// app-update.yml, so no feed URL is ever fabricated here.
const UPDATER_PARTITION = "electron-updater"; // what electron-updater's own executor resolves (verified)
let updaterPartitionManaged = false; // "we ever setProxy'd the updater partition"
let updaterProxyCreds: { login: string; password: string; host: string; port: number } | undefined;
let updaterLastProxyKey: string | undefined;
const updaterBeforeNetwork = async (): Promise<void> => {
  const current = settings;
  if (current === null) {
    return; // nothing loaded — untouched
  }
  // Stale creds cleared on EVERY decision, before the route is even computed.
  updaterProxyCreds = undefined;
  let decisionResult: Awaited<ReturnType<typeof decideUpdaterRoute>>;
  try {
    decisionResult = await decideUpdaterRoute(current, proxyMaterializationFor(undefined), undefined);
  } catch (err) {
    // Sanitized: a raw resolver error could quote an authenticated proxy URL.
    void err;
    throw new Error("updater proxy route decision failed");
  }
  const { decision, creds } = decisionResult;
  // Config identity INCLUDES credentials (a password rotation at the same
  // host:port must flush Chromium's session auth cache — rules alone would
  // hash identically and the cached old credential would ride on).
  const configKey =
    decision.kind === "fixed"
      ? `${decision.rules}\n${decision.bypass ?? ""}\n${creds?.login ?? ""}\n${creds?.password ?? ""}`
      : undefined;
  const updaterSession = (): Electron.Session => session.fromPartition(UPDATER_PARTITION, { cache: false });
  /** Changed config (rules/bypass/credentials) must not ride a warm session: flush sockets + auth cache. */
  const flushIfChanged = async (): Promise<void> => {
    if (updaterPartitionManaged && configKey !== updaterLastProxyKey) {
      await flushSession(updaterSession());
      updaterLastProxyKey = undefined;
    }
  };
  const applyProxy = async (config: Electron.ProxyConfig): Promise<void> => {
    try {
      await updaterSession().setProxy(config);
    } catch (err) {
      // Sanitized: a setProxy rejection could quote the rules string.
      void err;
      throw new Error("updater proxy session configuration failed");
    }
  };
  /**
   * Sanitized session flush (defect 3): closeAllConnections /
   * clearAuthCache rejections propagate as FIXED messages — a raw session
   * error could quote the authenticated proxy URL. Fail-closed: the gate
   * still rejects, so no updater request rides a stale/failed flush.
   */
  const flushSession = async (ses: Electron.Session): Promise<void> => {
    try {
      await ses.closeAllConnections();
    } catch (err) {
      void err;
      throw new Error("updater proxy session flush failed");
    }
    // clearAuthCache exists on the real Electron Session type; structural
    // fakes in wiring tests may not carry it.
    const clearer = (ses as Partial<Electron.Session>).clearAuthCache;
    if (typeof clearer === "function") {
      try {
        await clearer.call(ses);
      } catch (err) {
        void err;
        throw new Error("updater proxy session flush failed");
      }
    }
  };
  switch (decision.kind) {
    case "untouched": {
      // "Untouched" = never configured AND never managed only. If WE managed
      // the partition and the config was since removed, reset the owned
      // session back to Chromium's system default (flushing auth first — the
      // old config's credentials must not survive the reset).
      if (updaterPartitionManaged) {
        await flushSession(updaterSession());
        await applyProxy({ mode: "system" });
        updaterPartitionManaged = false;
        updaterLastProxyKey = undefined;
      }
      return;
    }
    case "system": {
      await flushIfChanged();
      await applyProxy({ mode: "system" });
      updaterPartitionManaged = true;
      updaterLastProxyKey = undefined;
      return;
    }
    case "direct": {
      // Explicit-direct / dangling / '*'-exemption: mode "direct" (NOT
      // "system" — the OS proxy setting itself could route elsewhere).
      await flushIfChanged();
      await applyProxy({ mode: "direct" });
      updaterPartitionManaged = true;
      updaterLastProxyKey = undefined;
      return;
    }
    case "misconfigured": {
      if (updaterPartitionManaged) {
        await flushSession(updaterSession());
        await applyProxy({ mode: "system" });
        updaterPartitionManaged = false;
        updaterLastProxyKey = undefined;
      }
      throw new ProxyMisconfiguredError(); // fixed message, credential-free
    }
    case "fixed": {
      await flushIfChanged();
      await applyProxy({
        mode: "fixed_servers",
        proxyRules: decision.rules,
        ...(decision.bypass !== undefined ? { proxyBypassRules: decision.bypass } : {}),
      });
      updaterPartitionManaged = true;
      updaterLastProxyKey = configKey as string;
      if (creds !== undefined && decision.rules !== "") {
        try {
          const parsed = new URL(decision.rules);
          // Default port by SCHEME: 443 for https proxies, 80 for http.
          const defaultPort = parsed.protocol === "https:" ? 443 : 80;
          updaterProxyCreds = {
            ...creds,
            host: parsed.hostname.replace(/^\[|\]$/g, ""), // normalize IPv6 brackets away
            port: Number(parsed.port !== "" ? parsed.port : defaultPort),
          };
        } catch {
          updaterProxyCreds = undefined;
        }
      }
      return;
    }
  }
};


/**
 * The endpoint the ENGINE carriers of a given settings view are resolved
 * against: the active connection's effective base url, when there is one.
 *
 * NAMED LIMITATION (design review B-10): this is the endpoint of ANYCODE's own
 * traffic, not of the engine CLI's — Codex talks to OpenAI and Claude Code to
 * Anthropic regardless of which connection a tab is pinned to, and neither
 * endpoint is modelled anywhere in this app. Using the fork's target is the
 * closest honest approximation for a tab child (it rides that fork's env), and
 * for the connection-less doctor stubs there is no target at all, so a `system`
 * profile there materialises DIRECT. Both facts are limitations of the env-proxy
 * model, not defects of the cache.
 */
function engineProxyTargetUrl(current: AnycodeSettings): string | undefined {
  const baseUrl = activeProviderView(current).baseUrl;
  return baseUrl !== undefined && baseUrl.trim() !== "" ? baseUrl : undefined;
}

/**
 * The effective engine proxy for the codex children MAIN itself spawns — the
 * doctor, `codex login`, and the post-install gate doctor (§2 case
 * (e), §2 case (f)). Read back out of the ONE authority that also
 * decides shell-wins, rather than re-reading the setting behind a second copy of
 * that gate. Fresh per call for the same reason `readBinaryPathSetting` is: an
 * edited proxy applies to the next spawn, with no cache to invalidate.
 * `settings` is null until boot loads it, and that window means "no engine
 * proxy".
 *
 * The ladder here includes the APP rung (`includeApp: true`), unlike the
 * per-fork carriers: a doctor has no connection rung by construction and no host
 * fork env to inherit from, so the application default reaches it through this
 * value or not at all.
 */
function codexEngineProxyUrl(): string | undefined {
  return settings === null ? undefined : engineProxyCarrierValue(settings, bootEnv, "codex", true, proxyMaterialization);
}

/** Claude mirror of `codexEngineProxyUrl` (its only consumer is the claude doctor — claude login opens a real Terminal.app and is out of reach by construction). */
function claudeEngineProxyUrl(): string | undefined {
  return settings === null
    ? undefined
    : engineProxyCarrierValue(settings, bootEnv, "claude", true, proxyMaterialization);
}

/**
 * A copy of `current` with the active connection overridden to `connectionId`
 * (W10): routes every existing active-connection resolver
 * (resolveProviderSelection / activeCredential / activeProviderView) at the
 * PINNED connection without duplicating any of that logic. Used to build a fork
 * env for a session pinned to a non-active connection (resume / post-switch).
 */
function settingsPinnedTo(current: AnycodeSettings, connectionId: string): AnycodeSettings {
  return { ...current, provider: { ...current.provider, activeConnectionId: connectionId } };
}

/**
 * Builds the host fork env for a given settings view (its active connection).
 * Shared by the active-connection env (`currentHostEnv`) and every pinned
 * connection env — same core-free resolution path, just a different view.
 */
async function buildHostEnvFor(current: AnycodeSettings): Promise<NodeJS.ProcessEnv> {
  const resolveSelection = (): Promise<ResolvedProviderSelection | undefined> =>
    resolveProviderSelection({
      settings: current,
      bootEnv,
      resolveCatalog,
      getApiKey: (connectionId) => getSecret(connectionSecretKey(connectionId, "api_key")),
      getAccessToken: getAccessTokenFor,
    });
  const env = await buildHostEnv({
    nativeSessionsEnabled: nativeSessionsOn(),
    bootEnv,
    settings: current,
    getSecret,
    resolveSelection,
    resolveActiveCredential: resolveActiveCredential(current),
    // this is the ASYNC path, so it is the one place lane B awaits a
    // FRESH `session.resolveProxy` before composing the env (§4); the sync call
    // sites below can only read the cache these deps expose.
    proxy: proxyMaterialization,
    // E1: host-env stays core-free, so the catalog auth-kind lookup
    // for the recognizer's OWN (separate) connection is injected the same way
    // as every other catalog-backed dep on this call.
    recognizerAuthKindFor: authKindFor,
    // Live-run fix (follow-up): the recognizer's baseUrl/transport
    // fallback for a CATALOG connection is the SAME projection the primary
    // provider ladder above already resolves through — no second catalog dep.
    recognizerCatalogFor: resolveCatalog,
  });
  const skillsHome = selfCheckProfile ?? resolveSkillsProfileHome(bootEnv, app.isPackaged);
  applySubagentsHomeOverride(env, skillsHome);
  delete env.ANYCODE_SKILLS_IMPORT_HOME;
  // W4-F0b host lever forward (Fable ruling iter-10): set-or-DELETE, so a raw
  // ambient var can never ride the bootEnv spread into a host fork ungated.
  // Consumes the module-scope `codexProfilesHome` const (W4-F0d single eager
  // resolution) — F0b's stateless per-rebuild re-resolve is gone: module
  // scope initializes before whenReady, so the ordering hazard it defended
  // against (refreshProviderState racing a whenReady-time assignment) no
  // longer exists by construction.
  applyCodexProfilesHomeOverride(env, codexProfilesHome ?? null);
  env.ANYCODE_DIAGNOSTICS_DIR = hostDiagnosticsDir();
  // S1-B (design §7): the app-version carrier for the host's
  // plugin engines gating — app.getVersion() stamped into every fork env.
  env[ENV_APP_VERSION] = app.getVersion();
  const connection = activeConnection(current);
  const custom = current.provider.custom?.find(entry => entry.id === connection?.providerId);
  const catalog = getBuiltinCatalog().providers.find(entry => entry.id === connection?.providerId);
  env.ANYCODE_CHILD_MODELS = JSON.stringify(connectionChildModels(connection, custom?.models ?? [], catalog?.models.map(model => model.id) ?? [], env.ANYCODE_MODEL, env.ANYCODE_AUTOMATIC_MODEL_ROUTING !== "1"));
  return env;
}

/**
 * the ONE diagnostics directory. Every host fork receives it as
 * ANYCODE_DIAGNOSTICS_DIR, and main writes the same per-session files itself
 * when no host survives to record a cause (a fail-closed fork refusal or a
 * breaker give-up).
 */
function hostDiagnosticsDir(): string {
  return join(app.getPath("userData"), "diagnostics");
}

/**
 * Recomputes the host fork env + readiness from the current settings/vault so a
 * scrub never changes the outcome. Also rebuilds the per-pinned-connection env
 * cache (W10) for every connection a live tab is pinned to that is NOT
 * the active one, so a resumed/pinned session keeps its own account and a
 * key-replace on that connection is honoured on its next respawn.
 */
let providerRefreshTail: Promise<void> = Promise.resolve();

function refreshProviderState(): Promise<void> {
  providerRefreshEpoch++;
  const refresh = providerRefreshTail.then(rebuildProviderState);
  providerRefreshTail = refresh.catch(() => undefined);
  return refresh;
}

async function rebuildProviderState(): Promise<void> {
  const current = currentSettings();
  const epoch = providerRefreshEpoch;
  // §4/§5: the system-resolve and password caches
  // `proxyMaterialization` exposes are refreshed HERE, before the env below is
  // composed and — since every mutating handler calls this through `onMutation`
  // — before the renderer is told the mutation landed. Refreshing after would
  // let the first spawn following a save go out on the previous value.
  //
  // Neither refresh may abort the state rebuild: a proxy the OS cannot be asked
  // about, or a vault read that fails, must leave the app running on its last
  // good answer rather than leaving `currentHostEnv` stale forever.
  await refreshProxyPasswordCache().catch(() => undefined);
  // rework: prewarm the per-upstream relay registry before the
  // env below is composed, so the engine carriers `buildHostEnv` materialises
  // through `relayFor` find their relays already started (the sync lookup
  // answers only started relays). Fail-soft per upstream: a refusal (https://,
  // no port, bind failure) warns once and that upstream's carriers go
  // fail-closed `direct` — never a credentialed URL across the boundary.
  await prewarmProxyRelays(current).catch(() => undefined);
  await (systemProxyCache?.refreshAll() ?? Promise.resolve());
  const nextHostEnv = await buildHostEnvFor(current);
  currentHostEnv = nextHostEnv;
  const transportInfo = selectedTransportInfo(current);
  const credential = activeCredential(current);
  providerReady = await computeProviderReady({
    bootEnv,
    settings: current,
    getSecret,
    credentialKey: credential.credentialKey,
    authOptional: transportInfo.authOptional,
    resolvedTransport: transportInfo.resolvedTransport,
    supportedTransports: transportInfo.supportedTransports,
  });

  const activeId = current.provider.activeConnectionId;
  // the pin set is snapshotted inside the rebuild BEFORE its
  // awaits; a pin reserved or registered mid-rebuild is absent from that
  // snapshot, so the result is MERGED over the live cache instead of replacing
  // it wholesale — a refresh can never drop a newer primed/live env.
  const cacheAtStart = new Map(hostEnvByConnection);
  const rebuiltCache = await rebuildHostEnvCache({
    previous: hostEnvByConnection,
    pinned: manager?.pinnedConnectionIds() ?? new Set<string>(),
    ...(activeId !== undefined ? { activeConnectionId: activeId } : {}),
    // A pin equal to the active connection uses `currentHostEnv`; a deleted pin
    // (blocked from deletion while live, but defensive) has no env to build.
    connectionExists: (id) => connectionById(current, id) !== undefined,
    buildEnv: async (id) => {
      const env = await buildHostEnvFor(settingsPinnedTo(current, id));
      hostEnvSettings.set(env, { settings: current, epoch });
      return env;
    },
    reserved: (id) => pinReservations.has(id),
    livePin: (id) => manager?.pinnedConnectionIds().has(id) ?? false,
  });
  for (const [id, env] of hostEnvByConnection) {
    if ((pinReservations.has(id) || manager?.pinnedConnectionIds().has(id)) &&
        (!rebuiltCache.has(id) || cacheAtStart.get(id) !== env)) rebuiltCache.set(id, env);
  }
  hostEnvByConnection = rebuiltCache;
  currentHostEnvSettings = current;
  currentHostEnvEpoch = epoch;
}

/**
 * The fork base env for a tab pinned to `connectionId` (W10). Active pin
 * (or none) -> the always-fresh `currentHostEnv`; a non-active pin -> its cached
 * per-connection env.
 *
 * W10-FIX F3 (layer c, fail-closed): a cache-MISS for a pinned non-active
 * id returns `undefined` — NEVER `currentHostEnv`. The only way a live-pinned
 * non-active connection is absent from the cache is that its connection was
 * deleted (`refreshProviderState` drops deleted pins), so falling back to the
 * active env would run the wrong account's credentials under this pin's
 * ANYCODE_CONNECTION_ID. The spawn path (main/tabs.ts) refuses to fork on
 * `undefined` instead. A healthy pin is always primed by `ensurePinnedEnv` /
 * `refreshProviderState` before it spawns, so this only ever bites the deleted case.
 */
function hostEnvForConnection(connectionId?: string): NodeJS.ProcessEnv | undefined {
  const current = currentSettings();
  if (currentHostEnvSettings === current && currentHostEnvEpoch === providerRefreshEpoch && (connectionId === undefined || connectionId === currentHostEnvSettings.provider.activeConnectionId)) {
    return currentHostEnv;
  }
  if (connectionId === undefined) return undefined;
  const env = hostEnvByConnection.get(connectionId);
  const version = env && hostEnvSettings.get(env);
  return version?.settings === current && version.epoch === providerRefreshEpoch ? env : undefined;
}

/**
 * Primes the per-connection env cache for a pinned connection before its tab
 * spawns. A missing connection has already been refused by the caller.
 */
async function ensurePinnedEnv(connectionId: string): Promise<void> {
  for (;;) {
    const current = currentSettings();
    const epoch = providerRefreshEpoch;
    if (connectionById(current, connectionId) === undefined) return;
    const env = await buildHostEnvFor(settingsPinnedTo(current, connectionId));
    // A settings mutation can complete while the vault or proxy lookup awaits.
    if (currentSettings() !== current || providerRefreshEpoch !== epoch) continue;
    hostEnvSettings.set(env, { settings: current, epoch });
    hostEnvByConnection.set(connectionId, env);
    return;
  }
}

/**
 * Resolves a resumed session's pinned connection (W10 resume matrix):
 *  - no pin (legacy session) -> ok, no connection id (resume on current default);
 *  - pin still exists -> reserve + prime its env + ok with the id;
 *  - pin deleted -> refusal carrying the missing id (renderer replacement flow).
 *
 * W10-FIX F3 (layer a): the existence check and the reservation are done
 * SYNCHRONOUSLY (before the first `await`, one microtask — JS atomicity), so a
 * concurrent `handleConnectionDelete` either sees the reservation and refuses
 * `connection_in_use`, or has already removed the connection so this refuses
 * `connection_missing`. The `ok` result carries a `release` the caller invokes in
 * a `finally` AFTER `manager.createTab` (by which point the pin is visible via the
 * registered tab) and on every failure path, so the pin is never briefly
 * unguarded. Deliberately takes NO settings lock (the §3.2 re-entrant deadlock).
 */
async function resolveResumePin(meta: {
  connectionId?: string;
}): Promise<{ ok: true; connectionId?: string; release: () => void } | { ok: false; connectionId: string }> {
  const pinnedId = meta.connectionId;
  if (pinnedId === undefined) {
    return { ok: true, release: () => {} };
  }
  // Synchronous check + reserve (no await between them): the reservation makes the
  // pin `connectionInUse` for any delete that races past this point.
  if (connectionById(currentSettings(), pinnedId) === undefined) {
    return { ok: false, connectionId: pinnedId };
  }
  pinReservations.reserve(pinnedId);
  try {
    await ensurePinnedEnv(pinnedId);
  } catch (error) {
    pinReservations.release(pinnedId);
    throw error;
  }
  // W11-FIX M4-narrowing: `ensurePinnedEnv`'s vault reads are the
  // longest await in this path, so a concurrent `handleConnectionDelete` can
  // finish entirely (including its `onMutation` refresh, which drops this
  // pin from `hostEnvByConnection`) while priming was in flight. Re-checking
  // existence here narrows the dead-tab window down to this sub-await gap: a
  // pin that died mid-prime now refuses `connection_missing` immediately
  // (the caller's already-reserved slot is released) instead of registering
  // a tab that would only die on its first respawn. Custody stays with layer
  // (c) (main/tabs.ts) for whatever residual window remains — no settings
  // lock is taken here (the §3.2 re-entrant deadlock).
  if (connectionById(currentSettings(), pinnedId) === undefined) {
    pinReservations.release(pinnedId);
    return { ok: false, connectionId: pinnedId };
  }
  return { ok: true, connectionId: pinnedId, release: () => pinReservations.release(pinnedId) };
}

/**
 * Main's Codex account list as a caller may name it: the always-present
 * `system` pseudo-account plus every persisted profile. Read fresh off the
 * in-memory settings the onMutation reload maintains — a profile created or
 * deleted a second ago is already reflected. Labels are the user's own; ids are
 * the registry's (never paths).
 */
function listCodexAccounts(): CodexAccountOption[] {
  return [SYSTEM_CODEX_ACCOUNT, ...(settings?.codex?.profiles ?? []).map((profile) => ({ id: profile.id, label: profile.label }))];
}

/**
 * WHERE an account keeps its native Codex state: the `sessions/` directory of
 * its `CODEX_HOME`. `system` is the ambient home (`$CODEX_HOME` when the shell
 * exported one, else `~/.codex`); a saved profile is its own managed or linked
 * home, derived here through the SAME W4-F0-aware resolver the registry uses.
 * `null` = the id names no account we can place on disk.
 *
 * One function, two readers: the "Import a session" picker and the
 * "continue on another account" rollout copy must agree on the tree — asking a
 * different path is how a thread appears importable but not continuable.
 */
function codexSessionsDirForAccount(accountId: string): string | null {
  if (accountId === SYSTEM_PROFILE_ID) {
    const ambient = process.env.CODEX_HOME;
    const systemHome = ambient !== undefined && ambient !== "" ? ambient : join(homedir(), ".codex");
    return join(systemHome, "sessions");
  }
  const record = settings?.codex?.profiles?.find((profile) => profile.id === accountId);
  if (record === undefined) return null;
  const resolution = resolveCodexProfile(record, codexProfilesHome);
  if (!resolution.ok || resolution.profile.codexHome === undefined) return null;
  return join(resolution.profile.codexHome, "sessions");
}

/**
 * Resolves an opaque Codex profile id — a new tab's draft pick, or a resumed
 * session's persisted `codexProfileId` — against the profile registry
 * (codex-profiles cut §3.3, W3-F) into the argv facts main/tabs.ts forwards.
 * `system` (never persisted as a real record) is the one deliberate ambient
 * case: `{ok:true}` with no `codexProfile` at all, byte-identical to today's
 * behaviour. Any OTHER id absent from the registry refuses `{ok:false}`
 * fail-closed — a deleted/renamed real profile must never silently fall back
 * to the ambient account (same custody rule as `resolveResumePin`'s
 * connection refusal above).
 *
 * `undefined` asks for the DEFAULT account (`settings.codex.activeProfileId`,
 * set by Settings → Codex's "Make default", else `system`). This is the one
 * resolution every pick-less Codex session — the start screen and the Sessions
 * API — goes through, so "no explicit pick" can no longer mean "the user's
 * ambient ~/.codex plan". A Codex subagent's tab inherits its parent tab's
 * resolved profile verbatim (main/tabs.ts); a parent with no profile of its own
 * (core/claude) asks for THIS same default instead of resolving its own.
 */
async function resolveCodexProfileForTab(profileId: string | undefined): Promise<ResolveCodexProfileResult> {
  const wanted = profileId ?? settings?.codex?.activeProfileId ?? SYSTEM_PROFILE_ID;
  if (wanted === SYSTEM_PROFILE_ID) {
    return { ok: true };
  }
  const record = settings?.codex?.profiles?.find((profile) => profile.id === wanted);
  if (record === undefined) {
    return { ok: false };
  }
  // Resolved against the SAME home the registry uses (W4-F0 lever,
  // `codexProfilesHome` — undefined in production): the argv facts this
  // produces (linked --codex-home, expanded --codex-auth-link) must agree
  // with what the registry created/asserted for this record.
  const resolution = resolveCodexProfile(record, codexProfilesHome);
  if (!resolution.ok || resolution.profile.codexHome === undefined) {
    return { ok: false };
  }
  const { profile } = resolution;
  return {
    ok: true,
    codexProfile: {
      id: profile.id,
      ...(profile.linked ? { home: profile.codexHome } : {}),
      ...(profile.authLink !== undefined ? { authLink: profile.authLink } : {}),
    },
  };
}

/**
 * Launches an explicit initial tab. Resolves the session from a parked resume id
 * or ANYCODE_WORKSPACE; normal GUI launch no longer prompts here. `deliverNow`
 * posts the port immediately (the deferred flow runs after did-finish-load, which
 * would otherwise never re-fire); the ready-boot flow lets did-finish-load deliver.
 */
async function startInitialTab(opts: {
  onNoWorkspace: "quit" | "stay";
  deliverNow: boolean;
  promptForWorkspace: boolean;
}): Promise<void> {
  if (manager === null || persistence === null) {
    return;
  }
  const resumeId = parkedResumeId;
  parkedResumeId = undefined;

  const resumed = resumeId !== undefined ? await persistence.getRootSession(resumeId) : null;
  if (resumeId !== undefined && resumed === null) {
    console.warn(`[main] no session found for --resume ${resumeId}; starting a new session`);
  }

  let workspace: string;
  let sessionId: string;
  let resume: boolean;
  // W10: the initial tab pins to a connection too. A resume re-pins to
  // the session's stored connection (a deleted pin is NOT silently switched to
  // the default — the tab is skipped so the picker surfaces the replacement); a
  // new session pins to the current active connection.
  let connectionId: string | undefined;
  // W10-FIX F3: released once the tab is registered (or on any early return) so
  // the resume/delete reservation never outlives the window it guards.
  let releasePin: (() => void) | undefined;
  // Codex-profiles W3-F: the initial (app-launch) resume re-resolves the
  // session's persisted profile too, same fail-closed rule as the tab-ipc.ts
  // resume branch — undefined for a legacy/system session (ambient CODEX_HOME).
  let codexProfileParam: { id?: string; home?: string; authLink?: string } | undefined;
  if (resumed !== null) {
    const pin = await resolveResumePin(resumed);
    if (!pin.ok) {
      console.warn(
        `[main] session ${resumed.id} is pinned to a deleted connection (${pin.connectionId}); not auto-resuming — choose a replacement in the session picker`,
      );
      return;
    }
    if (resumed.engineId === "codex") {
      const resolvedProfile = await resolveCodexProfileForTab(resumed.codexProfileId ?? SYSTEM_PROFILE_ID);
      if (!resolvedProfile.ok) {
        console.warn(
          `[main] session ${resumed.id} is pinned to a missing Codex profile (${resumed.codexProfileId}); not auto-resuming`,
        );
        pin.release?.();
        return;
      }
      codexProfileParam = resolvedProfile.codexProfile;
    }
    workspace = resumed.workspace;
    sessionId = resumed.id;
    resume = true;
    connectionId = pin.connectionId;
    releasePin = pin.release;
    console.log(`[main] resuming session ${resumed.id} in ${resumed.workspace}`);
  } else {
    const resolvedWorkspace = resolveWorkspace({ prompt: opts.promptForWorkspace });
    if (resolvedWorkspace === null) {
      if (opts.onNoWorkspace === "quit") {
        console.error("[main] no workspace selected; quitting");
        app.quit();
      } else {
        console.log("[main] no workspace selected; staying in Welcome");
      }
      return;
    }
    workspace = resolvedWorkspace;
    sessionId = randomUUID();
    resume = false;
    connectionId = settings?.provider.activeConnectionId;
    console.log(`[main] workspace: ${workspace}`);
  }

  // part C: the hand-off for this workspace is ready before the fork.
  await mcpSecretCache.prime(workspace);
  try {
    const created = manager.createTab({
      workspace,
      sessionId,
      resume,
      ...(resumed !== null ? runtimeResumeIdentity(resumed) : {}),
      ...(connectionId !== undefined ? { connectionId } : {}),
      ...(codexProfileParam !== undefined ? { codexProfile: codexProfileParam } : {}),
    });
    if (!created.ok) {
      console.error(`[main] failed to create initial tab: ${created.reason}`);
      return;
    }
    if (opts.deliverNow) {
      manager.deliverTabPort(created.tab);
    }
  } finally {
    // The tab (if created) is now registered, so its pin is guarded by the
    // registered set — safe to drop the in-flight reservation.
    releasePin?.();
  }
}

void app.whenReady().then(async () => {
  // §4: the system-proxy cache can only be built now — `resolveProxy`
  // lives on a session, and no session exists before `whenReady`. Everything
  // that read `proxyMaterialization.systemProxy` before this point got
  // `unresolved` (⇒ direct), which is the named first-spawn window.
  //
  // The resolve is delegated as a closure rather than by handing the session in:
  // main/system-proxy.ts must stay Electron-free so its tests can run in the
  // node environment this package's vitest uses.
  systemProxyCache = createSystemProxyResolver({
    resolveProxy: (targetUrl) => session.defaultSession.resolveProxy(targetUrl),
    onError: (targetUrl, error) => {
      console.warn(`[main] system proxy resolve failed for ${targetUrl}: ${String(error)}`);
    },
  });

  // Dev dock icon (macOS): a packaged .app draws its Dock/Cmd-Tab icon from the
  // bundled icon.icns, but `electron-vite dev` runs the generic Electron binary,
  // so the Dock shows the default Electron icon. Point it at the app icon in dev
  // only; the packaged path is covered by electron-builder's mac.icon.
  if (process.platform === "darwin" && !app.isPackaged) {
    const devIcon = nativeImage.createFromPath(join(app.getAppPath(), "build", "icon.png"));
    if (!devIcon.isEmpty()) app.dock?.setIcon(devIcon);
  }

  // boot-env snapshot BEFORE anything spawns, then scrub the secret keys from the

  // respawn key-rotation are preserved, but a Bash child spawned by main can no
  // longer inherit ANYCODE_API_KEY. Non-secret ANYCODE_* (incl. the automation
  // gate) stay in the live env.
  bootEnv = snapshotBootEnv(process.env);
  scrubSecretEnv(process.env);
  // F1: the engine-proxy carriers are main's private main→child
  // transport, so an ambient one from the owner's shell is deleted from the LIVE
  // env too — `snapshotBootEnv` above already dropped it from the snapshot, and
  // this closes the second door: the doctor/login child-env builders fall back
  // to `options.env ?? process.env` (codex-doctor.ts, claude-doctor.ts,
  // codex-login.ts), which would otherwise honour an ambient carrier on any
  // spawn path that forgot to thread a source env.
  stripEngineProxyCarriers(process.env);
  // Codex discovery+diagnosis itself is wired further below (registerCodexIpc
  // + the fire-and-forget initial recheck), once `settings` is loaded — the
  // discovery ladder's "settings" rung needs `settings.codex.binaryPath`,
  // which does not exist yet at this point in boot.


  // and migrates once (a read forces open()+migrate()), then hosts open the
  // already-migrated schema. WAL keeps main's long-lived reader from blocking
  // the host writers.
  const dbPath = resolveDbPath();
  persistence = new SqlitePersistenceAdapter(dbPath);
  // Maintenance selection (S2a §2.4): a physical read that forces
  // open()+migrate() to run now, not a UX selection — the boot-critical part
  // is ANY query reaching the adapter (migrate() runs inside open() before
  // this or any other statement executes, regardless of which query
  // triggered it), not that this specific query returns every row. `limit:1`
  // (S2 review MINOR, opus) keeps the probe O(1) at startup instead
  // of pulling and projecting the whole sessions table — which grows with
  // every child session S2 introduces — on every launch.
  await persistence.listSessionsForMaintenance({ limit: 1 });
  console.log(`[main] persistence opened + migrated: ${dbPath}`);

  // age-based GC of spilled artifacts, once per app
  // start, fire-and-forget — never blocks the first window. This — not any
  // per-session removeSession — is the collector that holds: crashed sessions
  // never reach a cleanup path. Mirrors cli/main.ts's boot sweep.
  const artifactStore = new NodeArtifactStore(artifactsRootFor(dbPath, homedir()));
  void artifactStore.sweepExpired(ARTIFACT_MAX_AGE_MS).catch(() => {});

  // One global, ledger-driven pass before any tab host can mutate worktree
  // state. It never discovers deletion authority from a namespace/prefix: only
  // exact durable cleanup records are eligible, and every ambiguity is retained.
  try {
    const janitorExec = new NodeExecutionAdapter();
    const janitor = await runWorktreeJanitor({
      persistence,
      gitForWorkspace: (cwd) => new NodeGitAdapter({ exec: janitorExec, cwd }),
      exists: async (target) => {
        try {
          await access(target);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      },
      log: (message) => console.log(message),
    });
    if (janitor.examined > 0) {
      console.log(
        `[main] worktree janitor complete: examined=${janitor.examined} cleaned=${janitor.cleaned} retained=${janitor.retained}`,
      );
    }
  } catch (error) {
    // Cleanup is fail-safe. A DB/Git outage leaves ledgers intact for the next
    // startup or the owning session's normal continuation path.
    console.warn("[main] worktree janitor skipped:", error instanceof Error ? error : undefined);
  }


  // safeStorage holder, and compute the initial host env + readiness from the
  // boot snapshot.
  // Dev-only settings/secrets path isolation (design/slice-P7.15-cut.md §2.6):
  // mirrors the userData override above — double-gated
  // (`ANYCODE_AUTOMATION==="1" && !isPackaged`), fail-closed, off by default,
  // so a normal launch resolves the exact same ~/.anycode paths as before.
  const settingsPath = selfCheckProfile !== undefined ? join(selfCheckProfile, "settings.json") : resolveSettingsPathOverride(process.env, app.isPackaged) ?? defaultSettingsPath();
  const secretsPath = selfCheckProfile !== undefined ? join(selfCheckProfile, "secrets.json") : resolveSecretsPathOverride(process.env, app.isPackaged) ?? defaultSecretsPath();
  // Propagate the already-vetted settings path into the boot-env snapshot so
  // every host fork below (buildHostEnv spreads `bootEnv`) sees the identical
  // path `seedAlwaysAllowRules` should read — never a raw, ungated env value.
  bootEnv[ENV_SETTINGS_PATH] = settingsPath;
  settingsPathForQuitFlush = settingsPath;
  const loaded = await loadSettings(settingsPath, fileLogger);
  settings = loaded.settings;
  settingsLoadFailed = loaded.loadFailed === true;
  vault = new Vault({ safeStorage: isolatedSmoke ? isolatedSmokeStorage : selfCheckProfile === undefined ? safeStorage : selfCheckStorage, secretsPath, logger: fileLogger });
  // Boot-time scrub of stale v1 provider secrets (W9 §2): W9′ keys every
  // credential by connection, so a leftover legacy `provider.apiKey` /
  // `provider.<id>.{apiKey,oauth}` would lie to readiness/status projections.
  // Deletes ONLY the two exact legacy forms (enumerate-good — connection keys and
  // unrecognized keys are untouched), idempotent + fail-soft internally. It
  // touches secrets.json, not settings.json, so no read_only gate is needed.
  await vault.scrubLegacyProviderKeys(catalogProviderIds());
  // boot-time legacy migration: every CREDENTIALED legacy
  // `proxyUrl` string (connection / codex / claude) becomes a registry profile
  // with the password in the vault — the string keeps working, but the secret
  // stops living in a 0644 settings.json. Fail-soft overall (a corrupt proxy
  // string never breaks boot) and per scope (a vault failure skips that scope;
  // its legacy string keeps working). `allowWeak: true` is deliberate: a
  // headless boot cannot prompt for weak-storage consent, and refusing keeps
  // the password in the 0644 file — strictly worse than an OS-tier-encrypted
  // (worst case 0600 plaintext) vault entry.
  const bootVault = vault;
  const legacyMigrationDeps: LegacyProxyImportDeps & { writeSecret: (key: SecretKey, value: string) => Promise<void> } = {
    readPassword: async (profileId) => {
      const probe = await bootVault.probeSecret(proxyProfileSecretKey(profileId));
      return probe.state === "value" ? { state: "value", value: probe.value } : { state: probe.state };
    },
    writeSecret: async (key, value) => {
      const result = await bootVault.setSecret(key, value, { allowWeak: true });
      if (!result.ok) {
        // Surface the refusal so the per-scope fail-soft skips THIS scope —
        // a silently-unwritten password would leave a profile that
        // authenticates against nothing.
        throw new Error(`vault setSecret refused (${result.reason ?? "unknown"})`);
      }
    },
  };
  // A newer-than-CURRENT settings.json loads read-only: this binary must never
  // rewrite it (the IPC writers refuse `read_only` the same way), so the
  // migration — which saves — is skipped entirely (review).
  const migration = loaded.readOnly ? undefined : await migrateLegacyProxyUrls(settings!, legacyMigrationDeps).catch(() => undefined);
  if (migration?.changed) {
    await withSettingsFileLock(settingsPath, () => saveSettings(settingsPath, settings!));
    await refreshProxyPasswordCache().catch(() => undefined);
  }
  // TokenBroker + OAuth engine (slice 2.5 §3.2/§3.3): main-owned custody. The
  // broker refreshes/rotates oauth tokens (single-flight); the engine runs the
  // loopback+PKCE sign-in. Both read weak-storage consent fresh from settings.
  tokenBroker = new TokenBroker({
    vault,
    resolveConfig: (id) => oauthConfigFromEntry(findCatalogEntry(id)),
    allowWeak: () => settings?.security.allowWeakSecretStorage ?? false,
    fetchFor: connectionProxyFetch,
    logger: fileLogger,
  });
  oauthEngine = new OAuthEngine({
    vault,
    openExternal: (url) => shell.openExternal(url),
    fetchFor: connectionProxyFetch,
    logger: fileLogger,
  });
  parkedResumeId = resolveResumeId();
  await refreshProviderState();

  // Chat-artifact containment deps, hoisted here (was inline at
  // `registerArtifactsIpc` below) so `resolveContainedPath` can be reused for
  // PreviewHost's `resolveArtifact` — the SAME allowed-roots policy governs
  // both what bytes the chat-artifact reader may return and what a preview
  // window may load/navigate to.
  // per-tab, per-path consent grants (in-memory, main-side — never
  // the renderer, never persisted; see artifacts-ipc.ts's threat-model
  // comment). A grant must not outlive the tab it was given to: cleared via
  // the manager's `onTabClosed` hook below, which fires only on a REAL close,
  // never on a host respawn.
  const artifactConsentStore = new ArtifactConsentStore();
  const artifactsIpcDeps: ArtifactsIpcDeps = {
    home: () => (selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged)) ?? homedir(),
    tmpdir: () => tmpdir(),
    workspaceForTab: (tabId) => manager?.getTab(tabId)?.workspace,
    fs: new NodeArtifactsFs(),
    openPath: (path) => shell.openPath(path),
    reveal: (path) => shell.showItemInFolder(path),
    consent: artifactConsentStore,
    tailIndex: new WorkspaceTailIndex(),
    // Night-track wave-1 (owner ask): routes a click-to-preview request into
    // the SAME PreviewHost instance turn-end auto-open uses, via
    // `openForPathClick` (not `openForTab` directly) — the owner smoke-test
    // defect fix that reuses/refreshes/focuses a click's already-open
    // preview for the SAME realpath instead of stacking a new one on every
    // click. `previewHost` is assigned just below (`registerPreviewHost`,
    // still in this same boot() call) — a forward reference is safe here
    // because this closure is never actually invoked until a renderer
    // request arrives, long after boot() finishes (same precedent as
    // `onProviderHealthEvent`'s `settingsIpcDeps` closure further down this
    // function).
    openPreview: (tabId, realPath) =>
      previewHost !== null
        ? previewHost.openForPathClick(tabId, realPath)
        : Promise.resolve({ ok: false, error: "preview host not ready", errorKind: "unavailable" }),
    // The md popout's own-document reload (artifacts-ipc.ts's preview
    // channel): after the popout's path passed its own-preview cap, the
    // reload/focus must address exactly the registered (tabId, previewId) —
    // `openForPathClick` matches by realpath and would reload the FIRST
    // preview of that document, which need not be the popout that asked.
    // Same forward-reference posture as `openPreview` above.
    openPreviewForId: (tabId, previewId, realPath) =>
      previewHost !== null
        ? previewHost.openForPreviewId(tabId, previewId, realPath)
        : Promise.resolve({ ok: false, error: "preview host not ready", errorKind: "unavailable" }),
    // The md popout's preview-channel binding (md-window-targets.ts): the
    // CURRENT realpath of the popout's own dom-md document, re-read live on
    // every invoke. Same forward-reference posture as `openPreview` above —
    // `previewHost` is assigned just below, before any renderer can invoke.
    mdPreviewRealSourcePath: (tabId, previewId) => previewHost?.getMdDocRef(tabId, previewId)?.realSourcePath,
    // Opening OUTSIDE the allowed roots is permitted, but only through this
    // modal: `cancelId`/`defaultId` both point at Cancel, so a stray Return or
    // a dismissed sheet reads as "no". The full path is spelled out — the
    // location is the whole reason we are asking. this modal is
    // skipped entirely (deps.consent checked in artifacts-ipc.ts) once the
    // SAME resolved path already has an Allow grant from the blocked-chip.
    confirmOpen: async (path) => {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const options: MessageBoxOptions = {
        type: "warning",
        buttons: ["Cancel", "Open"],
        defaultId: 0,
        cancelId: 0,
        title: "Open file outside the workspace?",
        message: "This file is outside the workspace, ~/.anycode and the temp dir.",
        detail: `${path}\n\nIt will be opened with the system default application.`,
      };
      const { response } = parent === undefined
        ? await dialog.showMessageBox(options)
        : await dialog.showMessageBox(parent, options);
      return response === 1;
    },
  };

  // PreviewHost (cut §2.5): registered before TabHostManager so the manager's
  // `onPreviewRequest`/`onPreviewArtifacts`/`onTabClosed` deps below can close
  // over it directly. `resolveArtifact` reuses the exact chat-artifact
  // containment resolver above (workspace / `<home>/.anycode` / tmpdir) — a
  // preview may only ever load a file the chat-artifact reader would also be
  // willing to serve bytes for.
  // `autoOpenEnabled` (96-E, cut §2.7): a LIVE read of `settings.preview.autoOpen`
  // — `settings` is the same module-level variable every other live-settings
  // read in this file closes over (e.g. `activeConnectionId` below), so a
  // later settings mutation (the SettingsScreen checkbox) takes effect on the
  // very next auto-open without any additional wiring. Absent key -> ON
  // (owner default), matching the pre-96-E hardwired-true behavior byte-for-
  // byte when the setting has never been touched.
  previewHost = registerPreviewHost({
    createWindow: (opts) => createElectronPreviewWindow(opts),
    // panel-track CUT.md §2.2/§3 96-P1: the container abstraction's other
    // half — a real WebContentsView attached to the SAME main window,
    // byte-identical frozen webPreferences/partition scheme (D2/D3).
    createPanelView: (opts) => createElectronPanelView(opts, { getWindow: () => win }),
    // M3 (CUT.md GAP 1/CONTRACTS): the md-preview window container —
    // SAME preload path as the main window (resolvePreloadPath()), dev/
    // packaged URL construction closed over via loadMdPreviewWindow above.
    createMdWindow: (opts) => createMdPreviewWindow(opts, { preloadPath: resolvePreloadPath(), rendererUrl: resolveRendererUrl(), loadRenderer: loadMdPreviewWindow }),
    // D4: live read of settings.preview.displayMode, consulted only when
    // openForTab creates a NEW record. Absent -> "panel" (task decision),
    // same absent-default posture as autoOpenEnabled below.
    displayMode: () => settings?.preview?.displayMode ?? "panel",
    // LIVE read at every decision (never cached on a record). Trust-gated; child sessions inherit only an ON parent.
    fullAccess: (tabId) => browserAccessEffectiveTab(tabId)?.fullAccess === true,
    // D7: pushes the tab's current preview set to the renderer on every
    // record-set mutation (open-settle, status change, select, close, tab
    // close). It also runs under `closeAll()`, i.e. INSIDE the main window's
    // own `closed` handler, where the window is already destroyed — reading
    // `.webContents` off it throws `Object has been destroyed`, which in main
    // is a modal error dialog. `sendToMainWindow` is what makes a gone window
    // a no-op there; an optional-chained send guards only the NULL case.
    onPreviewsChanged: (payload) => {
      sendToMainWindow(win, PREVIEW_CHANGED_CHANNEL, payload);
    },
    resolveArtifact: (tabId, path) => resolveContainedPath(artifactsIpcDeps, tabId, path),
    // File-subresource policy (preview/file-resource-policy.ts): a `file:`
    // preview may load only its OWN tree (plus the workspace) — the app
    // profile (`<home>/.anycode`), the home dir and the shared temp dirs are
    // broad roots a document may NOT walk into, even though the artifact
    // resolver would happily serve them. The tab's workspace is the ONE
    // widening the policy allows (a workspace == the home dir widens
    // nothing — the policy itself refuses that).
    workspaceForTab: canonicalWorkspaceForTab((tabId) => manager?.getTab(tabId)?.workspace),
    fileResourceRoots: () =>
      // CANONICALIZED roots (realpath'd) AND the raw spellings kept
      // alongside them: the policy compares them against REALPATH'd
      // requests, so an uncanonical root (e.g. the macOS temp dir
      // `/var/folders/…` vs its realpath `/private/var/folders/…`) would
      // silently stop being a broad root — and the temp tree would become
      // readable from a document that sits directly in it.
      buildFileResourceRoots(artifactsIpcDeps.home(), defaultTempRoots()),
    // M4 (CUT.md GAP 2): the SAME `fsStat`/`NodeArtifactsFs.readFileNoFollow`
    // primitives registerMdDocIpc's own `MdDocDeps` below binds for the
    // renderer's MD_PREVIEW_READ/Reload channel — one fs implementation, two
    // binding sites, so BrowserRead's dom-md branch (preview-host.ts's
    // `readMarkdownSource`) never re-implements the O_NOFOLLOW read itself.
    statMdSource: async (realPath) => {
      try {
        const s = await fsStat(realPath);
        return { size: s.size, isFile: s.isFile() };
      } catch {
        return undefined;
      }
    },
    readMdSourceNoFollow: (realPath) => artifactsIpcDeps.fs.readFileNoFollow(realPath),
    // M4 (CUT.md GAP 2): a panel-container dom-md screenshot has no
    // `webContents` of its own to capture — `capturePage(rect)` of the MAIN
    // window over the host's own `panelBounds` is the only capture surface.
    // `null` (no live main window) mirrors every other `win?.…` optional-
    // main-window call site in this file.
    captureMainWindowRect: async (rect) => {
      if (win === null || win.isDestroyed()) {
        return null;
      }
      return wrapCapturedImage(await win.webContents.capturePage(rect));
    },
    autoOpenEnabled: () => settings?.preview?.autoOpen ?? true,
    // stage 4: live read, same posture as autoOpenEnabled above.
    liveReloadEnabled: () => settings?.preview?.liveReload ?? true,
    // Raw fs.watch: rename/change both schedule a debounced reload; watcher
    // loss (ENOENT mid-save, unlink) degrades to a disarmed watcher, never
    // a crash. No chokidar — fs.watch suffices at this scale (≤3 watched
    // files per tab, owner question Q1, recommendation followed).
    watchFile: (path, onEvent, onError) => {
      let watcher: import("node:fs").FSWatcher;
      try {
        watcher = fsWatch(path, (event) => {
          if (event === "change" || event === "rename") onEvent(event);
        });
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
        return { close: () => {} };
      }
      watcher.on("error", (error) => onError(error instanceof Error ? error : new Error(String(error))));
      return { close: () => { watcher.close(); } };
    },
    postToHost: (tabId, message) => {
      const proc = manager?.getTab(tabId)?.proc;
      if (proc === null || proc === undefined) {
        return false;
      }
      try {
        proc.postMessage(message);
        return true;
      } catch (error) {
        console.warn(`[main] failed to post preview message to tab ${tabId}`, error);
        return false;
      }
    },
    logger: console,
    now: () => Date.now(),
  });

  // IPC sender guard: wire the main-window source ONCE, BEFORE the first
  // register*Ipc call below. The closure reads the module-level nullable `win`
  // live per event (never captured), so window recreation needs no re-wiring.
  // From here on every privileged anycode:* channel is served only to the main
  // window's top frame (plus windows explicitly allow-listed at creation, the
  // detached Markdown popout today); subframes, preview views and foreign
  // windows are refused.
  setIpcGuardMainWindow(() => (win !== null && !win.isDestroyed() ? win.webContents : null));

  // Panel-side preview IPC (panel-track CUT.md §3 96-P1 item 4): SET_STATE/
  // SET_BOUNDS/SELECT/CLOSE/LIST. Registered right after previewHost so its
  // handlers close over the SAME live handle every other preview wiring
  // uses. SET_CONTAINER's handler is NOT registered until 96-P3.
  registerPreviewPanelIpc({ host: previewHost });

  // M1: native DOM markdown preview's MD_PREVIEW_READ handler
  // (CUT.md CONTRACTS) — `getRecordRef` closes over the SAME live
  // `previewHost`; `resolveArtifact` re-runs the exact allowed-roots
  // containment policy every other preview/artifact surface uses, mapped to
  // md-doc.ts's narrower typed refusal (`not_found`/`outside_roots`) via
  // `resolveArtifactPath`'s own richer `{realPath, contained}` shape;
  // `stat`/`readFileNoFollow` reuse the SAME O_NOFOLLOW read primitive
  // artifacts-ipc.ts's `NodeArtifactsFs` uses for chat-artifact images.
  // M5: pulled into a NAMED variable (not inlined into the
  // `registerMdDocIpc` call below) so the automation-only navigate route
  // (main/automation/server.ts + handlers.ts, dev-gated) can drive the
  // EXACT SAME `navigateMdDoc` chain the renderer's MdLink click uses,
  // rather than re-declaring a second copy of this deps bag.
  const mdDocDeps: MdDocDeps = {
    getRecordRef: (tabId, previewId) => previewHost?.getMdDocRef(tabId, previewId),
    resolveArtifact: async (tabId, path) => {
      const resolved = await resolveArtifactPath(artifactsIpcDeps, tabId, path);
      if ("failure" in resolved) {
        return { failure: "not_found" };
      }
      return resolved.contained ? { realPath: resolved.realPath } : { failure: "outside_roots" };
    },
    stat: async (path) => {
      const s = await fsStat(path);
      return { size: s.size, isFile: s.isFile(), mtimeMs: s.mtimeMs };
    },
    readFileNoFollow: (path) => artifactsIpcDeps.fs.readFileNoFollow(path),
    // M2: NAVIGATE's record-mutation half — closes over the SAME
    // live `previewHost` the READ lookup above does.
    commitNavigate: (tabId, previewId, fields) => previewHost?.commitMdNavigate(tabId, previewId, fields),
  };
  registerMdDocIpc(mdDocDeps);

  // the per-session Sessions API switch (main-owned, 0600 beside
  // the user data) and the live controller that owns the one communication server.
  communicationSessions = createSessionAccessStore({
    file: join(app.getPath("userData"), "communication-sessions.json"),
    defaultOn: () => defaultSessionAccessFromSettingsFile(settingsPath),
    handlesFile: join(app.getPath("userData"), "communication-handles.json"),
    titleConfirmationsFile: join(app.getPath("userData"), "communication-agent-titles.json"),
  });
  communicationApprovals = createSessionAccessStore({
    file: join(app.getPath("userData"), "communication-approvals.json"),
    defaultOn: () => false,
  });
  communicationAgentProjects = createAgentProjectsStore({
    file: join(app.getPath("userData"), "communication-agent-projects.json"),
    realpathSync,
  });
  // an inherited ANYCODE_BROWSER_FULL_ACCESS must never reach a tab host;
  // the host flag is only ever stamped by main (tabs.ts) from the live switch.
  delete process.env.ANYCODE_BROWSER_FULL_ACCESS;
  browserAccessStore = createBrowserAccessStore({
    file: join(app.getPath("userData"), "browser-access.json"),
    defaultOn: () => defaultBrowserFullAccessFromSettingsFile(settingsPath),
  });
  browserAccessNotifier = createBrowserAccessNotifier({
    effective: (tabId) => browserAccessEffectiveTab(tabId),
    push: (state) => {
      sendToMainWindow(win, BROWSER_ACCESS_CHANGED_CHANNEL, state);
      // The host reads the flag only to skip approval prompts; main stays authoritative.
      try {
        manager?.getTab(state.tabId)?.proc?.postMessage({ type: BROWSER_ACCESS_HOST_MESSAGE_TYPE, fullAccess: state.fullAccess });
      } catch (error) {
        console.warn(`[main] failed to post browser access to tab ${state.tabId}`, error);
      }
    },
  });
  // OS connectivity hints (net online, resume, unlock-screen) reach
  // every tab host, where a turn parked waiting for the network re-probes at once.
  // Persistent `.on` listeners registered once here (never `once`: a hint can fire
  // many times over the app's life).
  // Best-effort: the hints only shorten a wait, so a missing OS source must never block boot.
  try {
    attachNetworkHintForwarders({
      // Electron's typings omit the net module's `online` event (see NetHintSource).
      net: net as unknown as NetHintSource,
      powerMonitor,
      postAll: (message) => {
        for (const tab of manager?.listTabs() ?? []) {
          try {
            manager?.getTab(tab.tabId)?.proc?.postMessage(message);
          } catch (error) {
            console.warn(`[main] failed to post network hint to tab ${tab.tabId}`, error);
          }
        }
      },
    });
  } catch (error) {
    console.warn("[main] network hint forwarders not attached", error);
  }
  communicationController = createCommunicationController({
    nativeSessionsEnabled: nativeSessionsOn(),
    manager: () => manager,
    userData: app.getPath("userData"),
    discoveryFileName: communicationDiscoveryFileName(app.isPackaged, userDataIsolated),
    logger: { warn: (message) => console.warn(message), error: (message) => console.error(message) },
    env: () => process.env.ANYCODE_COMMUNICATION_CONFIG,
    isSessionExposed: (sessionId) => communicationSessions?.isExposed(sessionId) ?? false,
    handleOf: (sessionId) => communicationSessions?.getHandle(sessionId),
    countExposed: () => communicationSessions?.exposedCount() ?? 0,
    isExternalApprovalEnabled: (sessionId) => communicationApprovals?.isExposed(sessionId) ?? false,
    creatorOwnsAdmission: true,
    createSessionByAgent: (request) => createSessionForAgent(request),
    listAgentProjects: () => communicationAgentProjects?.allowedKeys() ?? [],
    isProjectEnabled: (workspace) => communicationAgentProjects?.isAllowed(workspace) ?? false,
    isProjectEscalationAllowed: (workspace) => communicationAgentProjects?.isEscalationAllowed(workspace) ?? false,
    agentOpenedSessions,
    closeSessionByAgent: (sessionId) => closeSessionForAgent(manager, agentOpenedSessions, sessionId, (tabId) => {
      agentSessionTitles.delete(sessionId);
      agentTitlePushes.forget(sessionId);
      sendToMainWindow(win, TAB_CLOSED_ENVELOPE_TYPE, { tabId });
    }),
  });

  /**
   * the Sessions API `create_session` hook. Main owns every gate
   * (per-project switch, workspace trust, capacity, engine readiness) and the
   * core `model` -> provider connection resolution; the logic lives in
   * `create-session-by-agent.ts` so the production path is directly testable.
   */
  const createSessionDeps: CreateSessionByAgentDeps = {
    projects: communicationAgentProjects,
    manager: () => manager,
    sessions: () => communicationSessions,
    realpathSync,
    readTrustStore: () => readTrustStore(nodeTrustStoreFs, defaultTrustStorePath(selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir())),
    mcpSecretPrime: (key) => mcpSecretCache.prime(key),
    currentSettings,
    primeNewSessionPin,
    resolveResumePin,
    // The Sessions API's Codex account: an explicit `account` (id or label)
    // matched against this same list; omitted ⇒ `resolveCodexProfile(undefined)`
    // = the default account chosen in Settings → Codex.
    resolveCodexProfile: resolveCodexProfileForTab,
    listCodexAccounts: async () => listCodexAccounts(),
    randomUUID,
    agentOpenedSessions,
    canViewAgentTab: async (opener, target) => {
      const caller = currentPeer(opener), recipient = currentPeer(target);
      if (!caller || !recipient || !peerAccess || !await peerAccess.canAccess(caller, recipient, "list")) return false;
      const freshCaller = currentPeer(opener), freshRecipient = currentPeer(target);
      return !!freshCaller && !!freshRecipient && freshCaller.proc === caller.proc && freshRecipient.proc === recipient.proc &&
        freshCaller.generation === caller.generation && freshRecipient.generation === recipient.generation &&
        freshCaller.workspaceKey === caller.workspaceKey && freshRecipient.workspaceKey === recipient.workspaceKey &&
        await peerAccess.canAccess(freshCaller, freshRecipient, "list");
    },
    agentSessionTitles,
    agentSessionOpeners,
    pushAgentTitle: (sessionId) => agentTitlePushes.retain(sessionId),
    listTabs: () => manager?.listTabs() ?? [],
    // A prepared creation that fails after the host forked drops the row it
    // just allocated, so the picker never shows a session nobody can reach.
    // Called only after the host is gone — deferred to its real exit event when
    // it outlives the abort's reap deadlines (the ordering lives in
    // create-session-by-agent.ts).
    deleteSessionRow: async (sessionId) => {
      if (persistence === null) return;
      await persistence.deleteSession(sessionId);
    },
  };
  const createSessionForAgent = (request: CreateSessionRequest) =>
    createSessionForAgentImpl(request, createSessionDeps);

  const validateChildModel = (model: string, connectionId: string | undefined): string | void => {
      const current = currentSettings();
      const connection = connectionId === undefined ? activeConnection(current) : connectionById(current, connectionId);
      const custom = current.provider.custom?.find(entry => entry.id === connection?.providerId);
      const catalog = getBuiltinCatalog().providers.find(entry => entry.id === connection?.providerId);
      const models = connectionChildModels(connection, custom?.models ?? [], catalog?.models.map(item => item.id) ?? [], connection?.id === current.provider.activeConnectionId ? bootEnv.ANYCODE_MODEL : undefined, !!bootEnv.ANYCODE_BASE_URL?.trim() || !!bootEnv.ANYCODE_PROVIDER_TRANSPORT?.trim());
      try { assertChildModel(model, models); }
      catch {
        const result = resolveCoreConnectionForModel({ provider: { ...current.provider, connections: connection ? [{ ...connection, models }] : [] } }, model);
        return result.ok ? `Model ${JSON.stringify(model)} is unavailable on this connection.` : result.detail;
      }
    };
  const peerEnabled = nativeSessionsOn();
  const peerPolicy = createSessionPeerPolicyStore({ file: join(app.getPath("userData"), "session-peer-policy.json") });
  const peerTrusted = async (workspace: string) => (await resolveWorkspaceTrust(new NodeLspConfigFs(), {
    workspace, home: selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir(),
    storePath: defaultTrustStorePath(selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir()),
    realpathSync, onceHash: workspaceTrustOnceFor(workspaceTrustOnceApprovals, workspace, realpathSync),
  })).projectTrusted;
  const preparePeerTrust = async () => {};
  const peerAccess = peerEnabled ? createSessionPeerAccess({ enabled: () => peerEnabled, policy: peerPolicy, isTrusted: peerTrusted, realpathSync, statSync }) : undefined;
  const currentPeer = (id: string) => {
    const tab = manager?.listTabs().find(t => t.sessionId === id);
    return tab ? manager?.peerHost(tab.tabId) : undefined;
  };
  const peerSnapshots = new WeakMap<object, { sender: import("./session-peers.js").PeerHost; recipient: import("./session-peers.js").PeerHost }>();
  let peerDrain: ReturnType<typeof createSessionPeerDrain> | undefined;
  let peerReplies: ReturnType<typeof createSessionPeerReplies> | undefined;
  let peerBroker: Awaited<ReturnType<CommunicationController["broker"]>> | undefined;
  if (peerEnabled) app.once("before-quit", () => peerDrain?.dispose());
  const fileActivity = createFileActivityIngress(peerEnabled, tabId => manager?.peerHost(tabId));
  if (fileActivity) app.on("before-quit", () => fileActivity.dispose());
  const peerHandler = peerEnabled ? createSessionPeersHandler({
    open: createSessionPeerOpener(createSessionDeps),
    files: fileActivity?.index,
    send: async (caller, input, authorize) => {
      const broker = await communicationController!.broker();
      peerBroker = broker;
      peerDrain ??= createSessionPeerDrain({ lookup: id => broker.ledger.messages.get(id), current: currentPeer,
        prepare: preparePeerTrust, access: peerAccess! });
      const pin = (record: import("./communication-ledger.js").CommunicationRecord, sender: import("./session-peers.js").PeerHost, recipient: import("./session-peers.js").PeerHost) => {
        for (const pinned of [sender, recipient]) {
          const live = currentPeer(pinned.sessionId);
          if (!live?.live || !live.root || live.restricted || (pinned === sender && live.readOnly) ||
              live.proc !== pinned.proc || live.generation !== pinned.generation || live.tabId !== pinned.tabId ||
              live.workspace !== pinned.workspace || live.workspaceKey !== pinned.workspaceKey) throw new Error("Peer generation changed");
        }
        peerSnapshots.set(record, { sender: { ...sender }, recipient: { ...recipient } });
      };
      if (!peerReplies) {
        const coordinator = createSessionPeerReplyCoordinator(broker, { current: currentPeer, sendAuto: async (sender, source, payload) => {
          await preparePeerTrust();
          let autoRecipient: import("./session-peers.js").PeerHost | undefined;
          const authorizeAuto = async (id: string) => {
            const now = currentPeer(sender.sessionId), target = currentPeer(id);
            if (!now || now.proc !== sender.proc || now.generation !== sender.generation || now.workspace !== sender.workspace ||
                now.workspaceKey !== sender.workspaceKey || !target || !await peerAccess!.canAccess(now, target, "send")) throw new Error("Peer access refused");
            if (currentPeer(sender.sessionId)?.proc !== sender.proc || currentPeer(id)?.proc !== target.proc) throw new Error("Peer generation changed");
            autoRecipient = target;
            return target;
          };
          return peerReplies!.auto(sender, source, payload, async id => {
            const host = await authorizeAuto(id);
            const tab = manager?.listTabs().find(t => t.sessionId === id && t.tabId === host.tabId);
            if (!tab) throw new Error("Peer unavailable");
            return tab;
          }, undefined, record => pin(record, sender, autoRecipient!));
        } });
        peerReplies = createSessionPeerReplies(broker, Date.now, coordinator);
      }
      let recipient: import("./session-peers.js").PeerHost | undefined;
      return peerReplies.send(caller, input, async id => {
        const host = await authorize(id);
        recipient = host;
        const tab = manager?.listTabs().find(t => t.sessionId === id && t.tabId === host.tabId);
        if (!tab) throw new Error("Peer unavailable");
        return tab;
      }, undefined, record => pin(record, caller, recipient!));
    },
    current: tabId => manager?.peerHost(tabId),
    targets: () => (manager?.listTabs() ?? []).flatMap(tab => {
      const host = manager?.peerHost(tab.tabId); return host ? [host] : [];
    }),
    prepare: preparePeerTrust,
    access: peerAccess!,
  }) : undefined;
  const childWorktreeRunId = randomUUID();
  const childWorktrees = new ChildWorktreeResources({ userData: app.getPath("userData"), appRunId: childWorktreeRunId });
  manager = new TabHostManager({
    readSessionTitles: id => persistence!.readSessionTitles(id),
    clearUnmaterializedSessionUserTitle: id => persistence!.clearUnmaterializedSessionUserTitle(id),
    childWorktrees,
    onFileActivity: fileActivity?.accept,
    onFileActivityLifecycle: fileActivity?.sync,
    onSessionPeerRequest: peerHandler,
    registerPeerDrain: peerEnabled ? (envelope, recipient) => {
      const record = peerBroker?.ledger.messages.get(envelope.messageId);
      const pinned = record && peerSnapshots.get(record);
      if (!record?.peer) return false;
      if (record.envelope !== envelope || !pinned || !recipient || pinned.recipient.proc !== recipient.proc || !peerDrain?.register(record, pinned.sender, pinned.recipient)) throw new Error("Peer drain registration refused");
      return true;
    } : undefined,
    onSessionPeerDrain: peerEnabled ? async (proc, raw) => peerDrain?.request(proc, raw) : undefined,
    releasePeerDrain: peerEnabled ? (proc, raw) => { peerDrain?.release(proc, raw); } : undefined,
    diagnosticsRing: mainDiagnosticsRing,
    agentTitleOf: (sessionId) => agentSessionTitles.get(sessionId),
    // Every spawn, respawn and resume delivers a fresh port: that is the moment a
    // title push that lost its host gets another chance.
    onTabPortDelivered: (tab) => { fileActivity?.sync(tab.tabId); agentTitlePushes.retry(tab.sessionId); },
    isAgentOpenedSession: (sessionId) => agentOpenedSessions.has(sessionId),
    onSessionRegistered: (info) => {
      const sessionsAdded = communicationSessions?.register(info);
      const approvalsAdded = communicationApprovals?.register(info);
      const browserAdded = browserAccessStore?.register(info);
      // A session created before handles were persisted keeps the payload-derived
      // title in SQLite; the saved handle repairs it as soon as its tab is back —
      // but only when the stored title is still the raw delivery header, never a
      // title that was chosen (in particular not after the user changed the
      // handle of an agent-opened session).
      void recoverAgentSessionTitleOnRegister(agentTitleRecovery, info);
      return () => {
        if (sessionsAdded) communicationSessions?.remove(info.sessionId);
        if (approvalsAdded) communicationApprovals?.remove(info.sessionId);
        if (browserAdded) browserAccessStore?.remove(info.sessionId);
      };
    },
    // the fork env carries the EFFECTIVE flag ("1"/"0"); the seed keeps the notifier's last-sent value in step.
    browserFullAccess: (tabId) => {
      const on = browserAccessEffectiveTab(tabId)?.fullAccess === true;
      browserAccessNotifier?.seed(tabId, on);
      return on;
    },
    onWorkspaceTrustPending: (tabId) => browserAccessNotifier?.refresh(tabId),
    workspaceMissing,
    hostLogStream: (stream) => diagnosticLog.stream(`host ${stream}`),
    fork: (entry, args, opts) => utilityProcess.fork(entry, [...args], opts),
    workspaceTrustOnce: (workspace) => workspaceTrustOnceFor(workspaceTrustOnceApprovals, workspace, realpathSync),
    mcpSecretsEnv: (workspace) => mcpSecretCache.get(workspace),
    hostEntry: resolveHostEntry(),
    createChannel: () => new MessageChannelMain(),
    getWindow: () => win,

    // Live ceilings read off the module-scope `settings`
    // that settingsIpcDeps.onMutation reloads after every mutation — undefined
    // (section absent / settings not yet loaded) falls back to the defaults.
    maxTabs: () => readSessionLimits(settings?.sessionLimits).maxTabs,
    // GitHub #17 slice B: the SAME effective per-parent cap the
    // host resolves — the session setting, optionally LOWERED by the owning
    // project's EXPLICIT selected role profile. The reader receives the
    // workspace so the project's own profile selection is honoured. Settings
    // not loaded yet => both inputs undefined => the shared default (3).
    childRunsPerParentMax: (workspace) => {
      if (settings === null) return resolveChildSessionsPerParentMax(undefined, undefined);
      return resolveChildSessionsPerParentMax(
        settings.sessionLimits,
        resolveProfileRoles(settings, workspace)?.maxParallelChildren,
      );
    },
    childRunsGlobalMax: () => readSessionLimits(settings?.sessionLimits).childSessionsGlobalMax,


    // W10: fork env resolved for the tab's PINNED connection (session
    // pinning), not merely the current active one.
    env: (connectionId) => hostEnvForConnection(connectionId),
    waitForHostEnv: (connectionId) => (currentHostEnvSettings !== currentSettings() || currentHostEnvEpoch !== providerRefreshEpoch) ? (async () => {
      while (currentHostEnvSettings !== currentSettings() || currentHostEnvEpoch !== providerRefreshEpoch) {
        await providerRefreshTail;
        if (currentHostEnvSettings !== currentSettings() || currentHostEnvEpoch !== providerRefreshEpoch) await refreshProviderState();
      }
      if (connectionId !== undefined && hostEnvForConnection(connectionId) === undefined) await ensurePinnedEnv(connectionId);
    })() : undefined,
    // a tab whose host never ran (fail-closed fork refusal, or a
    // breaker give-up after repeated exits) still gets a safe cause recorded in
    // the same per-session diagnostics file the host writes its own into.
    recordHostFailure: (sessionId, reason, exitCode, stderr, signal) => recordHostFailure(hostDiagnosticsDir(), sessionId, reason, exitCode, stderr, signal),
    // W10-FIX F2: the pinned connection's immutable providerId for the
    // tab-port envelope, so the renderer's ModelPill targets the PINNED
    // connection's catalog + write-target. Undefined for a since-deleted pin.
    describeConnection: (connectionId) => {
      if (settings === null) return undefined;
      const connection = connectionById(settings, connectionId);
      return connection === undefined ? undefined : { providerId: connection.providerId };
    },
    // CUT-S2 §10.9.3 (F4): an EXPLICIT `Agent(tier:"session",
    // provider:…)` request's provider-id -> connection-id resolution, wired
    // to the pure policy in shared/settings.ts. This dep was previously
    // ABSENT here, so every explicit cross-connection child spawn was
    // rejected with `not_ready` in the built app regardless of policy.
    validateChildModel,
    resolveChildRoute: (value) => resolveCoreConnectionForModel(connectionRoutingSettings(currentSettings(), currentSettings().provider.activeConnectionId, bootEnv.ANYCODE_MODEL, !!bootEnv.ANYCODE_BASE_URL?.trim() || !!bootEnv.ANYCODE_PROVIDER_TRANSPORT?.trim()), value),
    resolveProviderConnection: (provider) =>
      settings === null ? undefined : resolveProviderConnection(settings, provider)?.id,
    // a profile's EXACT `connection:` id, checked against the live
    // registry (the same snapshot the other deps read). Identity on success so
    // main/tabs.ts can keep the frozen resolved id; undefined ⇒ not_ready.
    resolveChildConnection: (connectionId) =>
      settings === null || connectionById(settings, connectionId) === undefined ? undefined : connectionId,
    // prepares ONE already-resolved connection id for a child
    // fork — resolveResumePin's exact protocol (extracted, see
    // ./child-connection-preparation.ts): a SYNCHRONOUS existence check + pin
    // reservation (one microtask, JS atomicity), then awaited env priming, then
    // a post-await existence re-check. A concurrent delete after the
    // reservation sees the pin and refuses `connection_in_use`; a delete before
    // it leaves that to fail `{ ok: false }`. Reads `currentSettings()` (not
    // the captured `settings`) so a mid-preparation edit is observed, mirroring
    // resolveResumePin.
    prepareChildConnection: createChildConnectionPreparer({
      connectionExists: (connectionId) => connectionById(currentSettings(), connectionId) !== undefined,
      reserve: (connectionId) => pinReservations.reserve(connectionId),
      release: (connectionId) => pinReservations.release(connectionId),
      ensurePinnedEnv: (connectionId) => ensurePinnedEnv(connectionId),
      hostEnvAvailable: (connectionId) => hostEnvForConnection(connectionId) !== undefined,
    }),
    providerReady: () => providerReady,
    // Codex has no dependency on AnyCode's provider settings. Its main-plane
    // readiness fact is the codex-doctor-CONFIRMED status (version-compatible
    // AND signed in, items 2/3) — a merely-discovered-but-unchecked or
    // stale-cached path is never enough to let a tab spawn. Readiness is
    // per PROFILE (codex-profiles cut §4.2): the tab layer threads the profile
    // the spawn will run under as the optional second argument (S3-1 — the
    // draft's pick on a new tab, the persisted meta pick on a resume); absent,
    // the ACTIVE profile answers — today's single-profile behavior.
    // SLICE-CC A1 (cut §1.2): the claude disjunct is prepended; the core/codex
    // expression after it is byte-identical to its pre-SLICE-CC form, so a
    // parallel track touching it merges add/add. Claude tracks REAL doctor
    // readiness even though main/tabs.ts's canSpawn("claude") refuses every
    // spawn unconditionally until CC-C — CC-C then only removes that hard
    // block, since this readiness fact is already wired correctly.
    engineReady: (engine: EngineId, codexProfileId?: string) =>
      (engine === "claude" && (claudeOnboarding?.readyFor() ?? false)) ||
      (engine === "core" ? providerReady : engine === "codex" && (codexOnboarding?.readyFor(codexProfileId) ?? false)),
    // A codex child whose parent tab carries no profile of its own (a core or
    // claude tab) spends the DEFAULT account — the same resolution a pick-less
    // tab goes through — instead of silently falling back to the ambient
    // `~/.codex` plan.
    resolveDefaultCodexProfile: () => resolveCodexProfileForTab(undefined),
    claudeOrchestrateEnabled: () => claudeOrchestrationEnabled(bootEnv),
    engineSwitchEnabled: () => bootEnv.ANYCODE_ENGINE_SWITCH_ENABLED === "1",
    shouldRefreshRuntimeIdentity: (sessionId: string) =>
      bootEnv.ANYCODE_ENGINE_SWITCH_ENABLED === "1" || (persistence?.loadRuntimeSession(sessionId)?.revision ?? 0) > 0,
    readSessionSelection: (sessionId) => persistence!.getRootSession(sessionId),
    refreshRuntimeIdentity: async (sessionId: string) => {
      const row = await persistence?.getRootSession(sessionId);
      if (!row) throw new Error("Session is missing");
      const identity = runtimeResumeIdentity(row);
      const {engine} = identity;
      const pin = await resolveResumePin(row);
      if (!pin.ok) throw new Error("Session connection is unavailable");
      try {
        let codexProfile: {id?:string;home?:string;authLink?:string} | null = null;
        if (engine === "codex") {
          const resolved = await resolveCodexProfileForTab(row.codexProfileId ?? SYSTEM_PROFILE_ID);
          if (!resolved.ok) throw new Error("Session profile is unavailable");
          codexProfile = resolved.codexProfile ?? null;
        }
        return {identity:{...identity,connectionId:pin.connectionId,codexProfile},release:pin.release};
      } catch (error) { pin.release?.(); throw error; }
    },
    prepareEngineSwitch: async (target, tab) => {
      let release: (() => void) | undefined;
      try {
        let codexProfile: { id?: string; home?: string; authLink?: string } | undefined;
        if (target.engine === "core") {
          if (!connectionById(currentSettings(), target.connectionId)) throw new Error("Connection unavailable");
          pinReservations.reserve(target.connectionId);
          release = () => pinReservations.release(target.connectionId);
          await ensurePinnedEnv(target.connectionId);
          if (!connectionById(currentSettings(), target.connectionId)) throw new Error("Connection unavailable");
          const reason = validateChildModel(target.model, target.connectionId);
          if (reason) throw new Error(reason);
        } else if (target.engine === "codex") {
          const profileId = target.codexProfileId ?? settings?.codex?.activeProfileId ?? SYSTEM_PROFILE_ID;
          const resolved = await resolveCodexProfileForTab(profileId);
          if (!resolved.ok || !(codexOnboarding?.readyFor(profileId) ?? false) || !(await codexOnboarding?.verifySpawnFreshness(profileId))) throw new Error("Codex unavailable");
          codexProfile = resolved.codexProfile;
        } else if (!(claudeOnboarding?.readyFor() ?? false)) throw new Error("Claude unavailable");
        const env = hostEnvForConnection(target.engine === "core" ? target.connectionId : tab.connectionId) ?? (target.engine !== "core" ? currentHostEnv : undefined);
        if (!env) throw new Error("Connection environment unavailable");
        return { launch: { claudeOrchestrateEnabled: claudeOrchestrationEnabled(bootEnv), target: target.engine === "codex" ? { ...target, codexProfileId: codexProfile?.id ?? SYSTEM_PROFILE_ID } : target, env: { ...env, ANYCODE_ENGINE: target.engine, ANYCODE_MODEL: target.model }, ...(codexProfile ? { codexProfile } : {}) }, release };
      } catch (error) { release?.(); throw error; }
    },
    commitEngineSwitchIdentity: (sessionId, expectedEngine, target, identity, workspace) => {
      if (!persistence) throw new Error("Persistence unavailable");
      const runtime = identity.runtime;
      if (!runtime || runtime.segment.engine !== target.engine || runtime.segment.selected.model !== identity.model || runtime.segment.nativeRef !== identity.externalSessionRef) throw new Error("Runtime transaction identity mismatch");
      const profileId = target.engine === "codex" ? target.codexProfileId ?? SYSTEM_PROFILE_ID : undefined;
      persistence.commitRuntimeSwitch(sessionId,expectedEngine,{...runtime,segment:{...runtime.segment,
        connectionId:target.engine === "core" ? target.connectionId : undefined,
        profileId,accountScope:profileId ?? "",
      }});
    },
    // Both validated binary paths ride EVERY host's env, regardless of which
    // engine this particular session runs on: a core/codex session's Agent
    // tool can spawn a Claude subagent (and a claude/core session a Codex
    // one) via host/engine-children.ts, which reads ENV_CLAUDE_BIN/
    // ENV_CODEX_BIN independent of ENV_ENGINE. Each is still gated on its own
    // doctor-confirmed path (`!== null`) — an unconfigured engine simply never
    // gets a key, same fail-soft posture as before this widened from
    // engine-conditional to unconditional.
    // both engine-proxy carriers ride every fork for exactly the
    // reason the two binary paths above do — a subagent of the OTHER engine can
    // be spawned from any tab. The overlay is rebuilt per spawn off the live
    // module-scope `settings`, so a respawn picks up an edited proxy with no
    // cache to invalidate; a session already running keeps its old one, the same
    // semantics the connection-level field has.
    engineEnv: (engine: EngineId, generation: number) => ({
      [ENV_ENGINE]: engine,
      [ENV_HOST_GENERATION]: String(generation),
      ...(codexBinaryPath !== null ? { [ENV_CODEX_BIN]: codexBinaryPath } : {}),
      ...(claudeBinaryPath !== null ? { [ENV_CLAUDE_BIN]: claudeBinaryPath } : {}),
      // `settings.claude.contextWindowTokens` — the session context-window
      // limit, consumed by buildClaudeChildEnv (the CLI's
      // CLAUDE_CODE_AUTO_COMPACT_WINDOW). Stamped UNCONDITIONALLY ("not
      // configured" is the empty string, which the builder drops): an env
      // name main sometimes omits is a name an ambient shell export could
      // occupy, since a fork env starts as a spread of the boot snapshot —
      // same reason ENV_CODEX_SUPPORT_POLICY above never skips its key.
      // Rebuilt per spawn off the live settings like the proxy carriers
      // below, so an edit reaches the NEXT Claude session with no cache to
      // invalidate.
      [ENV_CLAUDE_CONTEXT_WINDOW]: settings?.claude?.contextWindowTokens !== undefined ? String(settings.claude.contextWindowTokens) : "",
      // the ACTIVE codex version-support policy — the same manifest
      // ranges Settings displays and the same `riskAcceptedVersions` the "use
      // it anyway" button writes. Without it the host preflight judged by a
      // compile-time constant and refused versions this app itself installed
      // (issue #4), while a risk acceptance reached nothing that spawns an
      // engine. Rides EVERY fork for the same reason the two binary paths
      // above do (a codex subagent can be spawned from any tab), and is
      // stamped UNCONDITIONALLY — an env name main sometimes omits is a name
      // an ambient shell export could occupy, since a fork env starts as a
      // spread of the boot snapshot.
      [ENV_CODEX_SUPPORT_POLICY]: encodeCodexSupportPolicy(codexSupportPolicyFor(activeCodexVersionPolicy())),
      // `settings` is null until boot finishes loading it; an early fork must
      // spread `{}` rather than dereference it.
      ...(settings === null
        ? {}
        : engineProxyCarriers(settings, bootEnv, proxyMaterializationFor(engineProxyTargetUrl(settings)))),
    }),
    reapEngineProcess: createEngineProcessReaper(),
    // Credential channel (slice 2.5 §3.3 + W10): an oauth-mode host asks
    // main for a fresh access token per attempt; resolve it for the tab's PINNED
    // connection (its own account across a default-switch), falling back to the
    // active one for an unpinned/legacy tab. Undefined for api_key / legacy ->
    // the host keeps its static env key.
    resolveCredential: async (connectionId) => {
      if (settings === null) {
        return undefined;
      }
      const connection =
        connectionId !== undefined ? connectionById(settings, connectionId) : activeConnection(settings);
      if (connection === undefined || connection.providerId === "" || authKindFor(connection.providerId) !== "oauth") {
        return undefined;
      }
      return getAccessTokenFor(connection.id, connection.providerId);
    },
    // W11: a core host's real request outcome for its pinned connection.
    // `settingsIpcDeps` is declared further below in this SAME function scope —
    // this callback only ever fires long after boot() has finished (the next
    // agent_event/finish on a live tab), by which point it is long since
    // assigned (same forward-reference precedent as `connectionInUse` above
    // closing over `manager`). Env-override (`ANYCODE_API_KEY` in the boot
    // snapshot) means the pinned connection's OWN credential is not what
    // actually ran — its saved plaquette must not be painted from a request
    // that used a different, ephemeral key (cut §W11 env-override rule).
    onProviderHealthEvent: (connectionId, event) => {
      if (shouldSkipConnectionHealthBinding(bootEnv)) {
        return;
      }
      const healthEvent = normalizeProviderHealthEvent(event);
      if (healthEvent === undefined) {
        console.warn(`[main] dropping malformed provider-health event (kind=${JSON.stringify(event.kind)})`);
        return;
      }
      // W11-FIX (W13 live-dogfood finding): `applyConnectionHealthEvent`
      // deliberately never fires the normal `onMutation` broadcast (health
      // must not trigger the readiness/host-env/auto-tab cascade a real
      // settings mutation does) — but that also meant zero renderer push at
      // all, so an already-loaded app's connection tile stayed on a stale
      // reading until an unrelated mutation happened to refresh it. Pushed
      // ONLY after the write actually lands (never on a failed persist —
      // there is nothing new to reflect). No-op outcomes (read-only settings,
      // connection deleted mid-flight) resolve `false` and do not push.
      void applyConnectionHealthEvent(settingsIpcDeps, connectionId, healthEvent)
        .then((persisted) => {
          if (persisted) {
            sendToMainWindow(win, PROVIDER_HEALTH_CHANGED_CHANNEL);
          }
        })
        .catch((error) => {
          console.error(`[main] failed to record connection health`, error);
        });
    },
    // follow-up: a core host's provider-reported quota for its
    // pinned connection. `settingsIpcDeps` closes over the same deps bag as
    // health above (same forward-reference precedent); the persister
    // (connection-quota.ts) validates the raw parentPort payload itself,
    // throttle-gates to one write per 30 s per connection, sparse-merges
    // `lastQuota` under the settings lock and never fires `onMutation` — the
    // push below is the renderer's only signal, exactly like health above.
    onReasoningReplayRejection: (connectionId, message) => {
      void recordReasoningReplayRejection({ settingsPath, logger: fileLogger }, connectionId, message)
        .then(persisted => { if (persisted) sendToMainWindow(win, PROVIDER_QUOTA_CHANGED_CHANNEL); })
        .catch(error => fileLogger.warn?.("[main] failed to record replay rejection", error));
    },
    onProviderQuotaEvent: (connectionId, message) => {
      handleProviderQuotaMessage(
        { settingsPath, logger: fileLogger },
        connectionId,
        message,
        () => {
          sendToMainWindow(win, PROVIDER_QUOTA_CHANGED_CHANNEL);
        },
      );
    },
    // Preview control plane (cut §2.3/§2.5): tabId-scoped delegates to the
    // PreviewHost constructed just above. Neither is awaited — `handleRequest`
    // never rejects (always posts its own correlated response) and turn-end
    // auto-open is fire-and-forget by design.
    onPreviewRequest: (tabId, message) => {
      void previewHost?.handleRequest(tabId, message);
    },
    onPreviewArtifacts: (tabId, message) => {
      previewHost?.handleArtifacts(tabId, message);
    },
    // Respawn is NOT a close (design §2.2) — this fires only from a REAL
    // `closeTab`, so preview windows never outlive the tab that owned them,
    // and neither do the tab's artifact consent grants.
    onTabClosed: (tabId) => {
      const liveSessions = new Set(manager?.listTabs().map((tab) => tab.sessionId));
      forgetClosedAgentOpeners(agentSessionOpeners, liveSessions);
      for (const id of agentOpenedSessions) {
        if (!liveSessions.has(id)) {
          agentOpenedSessions.delete(id);
          agentSessionTitles.delete(id);
          agentTitlePushes.forget(id);
        }
      }
      // A repaired (resumed) tab is titled without being in `agentOpenedSessions`,
      // so its retained title is dropped here too — a closed tab has no host to
      // acknowledge it, and retrying forever would be pure noise.
      for (const id of [...agentSessionTitles.keys()]) {
        if (!liveSessions.has(id)) {
          agentSessionTitles.delete(id);
          agentTitlePushes.forget(id);
        }
      }
      previewHost?.closeForTab(tabId);
      browserAccessNotifier?.forget(tabId);
      artifactConsentStore.clearTab(tabId);
      reconcileServices();
    },
    // a newly opened folder may bring project-tier services into scope.
    onTabOpened: () => reconcileServices(),
  });

  // S4-1 arm 2 (W4-F1): the rollout-import IPC (registered further below, once
  // persistence exists) owns the ephemeral import-model map; its consume-once
  // reader is captured into this holder there and read lazily here, so the resume
  // path can override the fork model. The holder is filled at boot wiring — long
  // before any user-driven resume can run — so the lazy indirection never races.
  let consumeImportModel: ((sessionId: string) => string | undefined) | undefined;
  // L4·1 peek-then-confirm: the resume path PEEKS the pick (read-only) to stamp
  // the override, then consumes it (holder above) only after createTab commits.
  let peekImportModel: ((sessionId: string) => string | undefined) | undefined;
  // Named rather than inlined: the "continue on another account" handler below
  // re-uses this exact deps bag to open the new tab through tab-ipc's own
  // resume path (same priming, same readiness gate, same argv resolution).
  const tabIpcDeps: TabIpcDeps = {
    manager,
    persistence,
    readSessionTitles: id => persistence!.readSessionTitles(id),
    setSessionUserTitle: (id, title, allow) => persistence!.setSessionUserTitle(id, title, allow),
    dialog,
    // part C: prime the MCP secret hand-off before the tab is created.
    primeMcpSecrets: (workspace) => mcpSecretCache.prime(workspace),
    // best-effort removal of hard-deleted sessions'
    // artifact directories (removeSession per id — never throws by contract).
    removeSessionArtifacts: async (ids) => {
      await Promise.all(ids.map((id) => artifactStore.removeSession(id)));
    },
    providerReadiness: async (connectionId) => {
      const current = currentSettings();
      const target = connectionId && connectionById(current, connectionId)
        ? settingsPinnedTo(current, connectionId) : current;
      const transport = selectedTransportInfo(target);
      return computeProviderReadiness({
        bootEnv, settings: target, getSecret,
        credentialKey: activeCredential(target).credentialKey,
        authOptional: transport.authOptional,
        resolvedTransport: transport.resolvedTransport,
        supportedTransports: transport.supportedTransports,
      });
    },
    // W10: a NEW core session pins to the active connection; a RESUMED
    // one re-pins to its stored connection (or refuses `connection_missing`).
    activeConnectionId: () => settings?.provider.activeConnectionId,
    // cut-1 stage A: the New Session picker's explicit connection
    // pick is validated against this live registry BEFORE tab-ipc trusts it
    // (same source `connectionById` every other connection-identity check in
    // this file already reads).
    connectionExists: (id) => settings !== null && connectionById(settings, id) !== undefined,
    // cut-1 review fix (P1, owner live smoke): primes the fork env for
    // an explicit New Session connection pick — the same function the resume
    // path (`resolveResumePin` above) already uses to prime a stored pin, so a
    // non-active pick is no longer the only pin path that skips priming.
    ensureConnectionEnv: ensurePinnedEnv,
    // cut-2 (design doc §D3/D5): the model the TARGET connection is
    // currently configured with — handleTabRebind stamps it over the session
    // row together with the new pin, so the row answers the posture the
    // re-bound host actually boots (the core resume boot reads its model off
    // the fork env, which after the rebind IS this connection's model).
    // GitHub #33: the re-bind writes the target connection's model itself,
    // through the SAME settings writer the renderer's connection-update channel
    // uses (`handleConnectionUpdate` — one settings.json writer, so the write
    // keeps its health-invalidation, host-env rebuild and readiness refresh).
    // It runs inside the rebind's locked window: after the child gate, before
    // the fork env is primed. `settingsIpcDeps` is declared further below in
    // this same function scope, and this callback can only fire after boot has
    // finished — the same forward-reference precedent `connectionInUse` and
    // `onProviderHealthEvent` above already rely on.
    writeConnectionModel: (id, model) =>
      handleConnectionUpdate(settingsIpcDeps, { id, model }).then((result) => result.ok),
    // S4-1 arm 2: consume-once import-model override for the first resume of an
    // imported session (see the holder above). Undefined until the rollout IPC
    // wires it below; harmless (no override) for any resume before then.
    consumePendingImportModel: (sessionId) => consumeImportModel?.(sessionId),
    // L4·1: read-only peek of the import pick, burned via consume above only on a
    // successful createTab (see the holders above; wired below with the rollout IPC).
    peekPendingImportModel: (sessionId) => peekImportModel?.(sessionId),
    resolveResumePin,
    resolveCodexProfile: resolveCodexProfileForTab,
    // the boot-time Codex recheck is fire-and-forget, so a session
    // clicked before its first doctor snapshot lands (or pinned to a profile
    // nobody diagnosed since boot) would read the fail-closed default as "not
    // configured". The gate splits that UNKNOWN from a KNOWN not-ready and
    // awaits the first verdict instead of falsely refusing. Core readiness is
    // settled at boot before IPC registers, so it is always known here.
    // SLICE-CC A1 (cut §1.2): additive claude disjunct, mirroring codex's — a
    // session pinned to claude nobody diagnosed yet is UNKNOWN, not known-bad,
    // even though canSpawn refuses it unconditionally regardless
    // (main/tabs.ts). The core/codex expression is left exactly as it was.
    engineReadyKnown: (engine, codexProfileId) =>
      (engine === "claude" && (claudeOnboarding?.hasVerdictFor() ?? false)) ||
      (engine === "core" ? true : engine === "codex" && (codexOnboarding?.hasVerdictFor(codexProfileId) ?? false)),
    hydrateEngineReady: async (engine, codexProfileId) => {
      if (engine === "codex" && codexOnboarding !== null) {
        // resolve UNKNOWN through the ONE TTL-guarded path. If the boot
        // prime already landed a fresh verdict for this profile the doctor does
        // NOT re-run (cache hit); if the boot run is still in flight the same
        // per-profile coalescence shares it — at most one doctor inside the TTL.
        await codexOnboarding.ensureChecked(codexProfileId);
      }
      // SLICE-CC A1 (cut §1.2): claude has no profiles yet (CC-E), so there is
      // nothing to key a recheck by.
      if (engine === "claude" && claudeOnboarding !== null) {
        await claudeOnboarding.recheck();
      }
    },
    // read-only access to the doctor's cached verdict so a
    // not_ready refusal can carry the exact status. Closure over the nullable
    // holder — registration happens before codex onboarding initialization.
    latestCodexReport: (codexProfileId) => codexOnboarding?.lastReportFor(codexProfileId),
    // spawn-freshness guard: re-validate a KNOWN-READY codex
    // verdict against the binary's current {size, mtimeMs} stamp before the
    // spawn may proceed. Absent controller (pre-boot) = allow (legacy).
    verifyCodexSpawn: async (codexProfileId) => codexOnboarding?.verifySpawnFreshness(codexProfileId) ?? true,
    validateWorktreeResume: async (meta) => {
      if (meta.worktree === undefined || meta.projectRoot === undefined) return false;
      try {
        const root = await fsRealpath(meta.projectRoot);
        const target = await fsRealpath(meta.worktree.path);
        const rel = relative(root, target);
        if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
        const git = new NodeGitAdapter({ exec: new NodeExecutionAdapter(), cwd: root });
        const listed = await git.worktreeList?.();
        if (!listed?.ok) return false;
        for (const item of listed.value) {
          if (item.isMain || item.branch !== meta.worktree.branch) continue;
          try {
            if ((await fsRealpath(item.path)) === target) return true;
          } catch {
            // Ignore stale registrations; another entry may still match.
          }
        }
        return false;
      } catch {
        return false;
      }
    },
  };
  registerTabIpc(tabIpcDeps);
  registerChildWorktreeIpc({ userData: app.getPath("userData"), appRunId: childWorktreeRunId,
    resources: childWorktrees, getTab: id => manager?.getTab(id) });

  // "Continue this Codex thread on another account" (`codex-continue.ts`): the
  // usage-limit banner's action. The target account is validated here, the
  // thread's rollout is copied into that account's own `CODEX_HOME`, and the
  // new tab goes through tab-ipc's resume path — the same gate (readiness,
  // capacity, argv resolution) a tab reopened from the session list takes.
  // The exhausted tab is untouched: its account cannot change under a live host.
  registerCodexContinueIpc({ handle: guardedIpcHandle }, () => {
    const store = persistence;
    if (store === null) return null;
    return {
      tab: (tabId) => manager?.getTab(tabId),
      session: (sessionId) => store.getRootSession(sessionId),
      accounts: async () => listCodexAccounts(),
      sessionsDir: async (accountId) => codexSessionsDirForAccount(accountId),
      createSessionFromSource: (sourceId, meta) => store.createSessionFromSource(sourceId, meta),
      // The kill switch is read per request, so flipping it needs no restart.
      // On by default: continuation shipped and worked in 0.0.60, and making it
      // opt-in would take the action away from users who already had it. `"off"`
      // is there to pause it a settings write away, not to gate first use.
      enabled: () => isCodexContinueEnabled(settings),
      claimContinuation: (threadId, accountId, ttlMs) => store.claimContinuation(threadId, accountId, ttlMs),
      holdsContinuation: (threadId, accountId, token) => store.holdsContinuation(threadId, accountId, token),
      releaseContinuation: (threadId, accountId, token) => store.releaseContinuation(threadId, accountId, token),
      deleteSession: (sessionId) => store.deleteSession(sessionId),
      openResumeTab: async (sessionId) => {
        const created = await handleCreate(tabIpcDeps, { kind: "resume", sessionId });
        return created.ok ? { ok: true, tabId: created.tabId } : { ok: false, reason: created.reason };
      },
      // A thread already resumed by a live root tab on the target account is
      // refused: a second continue would fork a second host on one rollout.
      isThreadOpen: async (threadId, accountId) => {
        for (const summary of manager?.listTabs() ?? []) {
          if (summary.childOf !== undefined) continue;
          const host = manager?.getTab(summary.tabId);
          if (host?.engine !== "codex") continue;
          if ((host.codexProfile?.id ?? SYSTEM_CODEX_ACCOUNT.id) !== accountId) continue;
          const row = await store.getRootSession(summary.sessionId);
          if (row?.externalSessionRef === threadId) return true;
        }
        return false;
      },
      randomUUID,
    };
  });

  // Window control plane (design/ui-track custom-titlebar §4): the four caption
  // handlers the renderer's custom titlebar drives. getWindow mirrors the
  // module-level nullable `win`, the same accessor seam the manager/updater use.
  registerWindowIpc({ getWindow: () => win });

  // Settings control plane (ruling §4). After every successful mutation main
  // rebuilds the host env + readiness. Normal GUI launch stays at zero tabs;
  // only explicit initial targets (`--resume`/ANYCODE_RESUME or ANYCODE_WORKSPACE)
  // are started after a readiness flip. Named (not inlined) so codex-ipc's
  // `writeCodexSettings` below can reuse the EXACT SAME deps bag through
  // settings-ipc's own exported `handleSet` — one settings.json writer.
  let accountSources: ReturnType<typeof registerAccountSourcesIpc> | undefined;
  const settingsIpcDeps: Omit<SettingsIpcDeps, "vault"> & { vault: Vault } = {
    vault,
    bootEnv,
    settingsPath,
    logger: fileLogger,
    // Slice 2.5: catalog allow-list + projection + oauth wiring (additive).
    // unioned with custom-provider ids so their vault keys are
    // recognized too; kept in sync post-boot by both onMutation hooks below.
    catalogIds: catalogIdsFor(currentSettings()),
    // Carry `isCustom` (W5-FIX #2/#5): core has no literal field, so it
    // is derived per entry from `isCustomProvider` and folded into the projected
    // summary the renderer consumes for credential-slot + fallback decisions.
    catalog: projectCatalogSummary(
      getBuiltinCatalog().providers.map((entry) => ({ ...entry, isCustom: isCustomProvider(entry.id) })),
    ),
    authKindFor,
    isCustom: isCustomProvider,
    // dev = apps/desktop/package.json's version, packaged = the bundled version.
    getAppVersion: () => app.getVersion(),
    oauth: oauthEngine,
    oauthConfigFor: (id) => oauthConfigFromEntry(findCatalogEntry(id)),
    // W10 delete-guard: refuse deleting a connection an open session is
    // pinned to (it still resolves that connection's credential on every respawn).
    // W10-FIX F3: "in use" is registered ∪ pending — a resume that has RESERVED a
    // pin but not yet registered its tab counts too, closing the resume/delete race.
    connectionInUse: (connectionId) =>
      (manager?.pinnedConnectionIds().has(connectionId) ?? false) ||
      pinReservations.has(connectionId) ||
      // E1: the recognizer's own connection is also "in use" — its
      // credential/baseUrl is resolved on demand from THIS connection, so
      // deleting it out from under a stable `connectionId` would silently
      // turn the fallback off rather than refusing the delete with a reason.
      currentSettings().recognizer?.connectionId === connectionId,
    // (D-S4-5): the grant handler's fingerprint seam — main
    // computes it from the LIVE filesystem at grant time, synchronously
    // (realpathSync -> statSync), never accepting one from the renderer.
    statBinaryForTrust: (path: string) => {
      try {
        const resolvedPath = realpathSync(path);
        const stat = statSync(resolvedPath);
        return {
          ok: true as const,
          resolvedPath,
          stat: { isFile: stat.isFile(), mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size, mtimeMs: stat.mtimeMs },
        };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    },
    platform: process.platform,
    uid: process.getuid?.() ?? -1,
    // §5 / design review H-01: refreshed after the vault write and
    // before the renderer hears about the mutation.
    refreshProxySecrets: refreshProxyPasswordCache,
    // The save-time guard re-check must resolve a `system` rung with the same
    // OS answer the fetch used, or a fetched list could never be saved.
    systemProxy: systemProxyDelegate,
    // fired after a successful secret write/clear, BEFORE onMutation
    // (same ordering discipline as refreshProxySecrets just above).
    onSecretWritten: (key, fresh) => { noteRecognizerSecretWrite(key, fresh); void accountSources?.secretWritten(key); },
    onMutation: async () => {
      settings = (await loadSettings(settingsPath, fileLogger)).settings;
      void accountSources?.reconcile();
      // `provider.custom` is schema-reachable through this generic
      // patch channel too, so re-derive the union defensively here as well
      // (not just from registerProviderIpc's own onMutation below).
      settingsIpcDeps.catalogIds = catalogIdsFor(settings);
      // E1: covers both a direct `recognizer` patch AND a connection
      // CRUD mutation (settings-ipc.ts owns both channels) that changes what
      // an EXISTING recognizer selection resolves to.
      await refreshRecognizerFallback();
      await refreshProviderState();
      if (
        providerReady &&
        manager !== null &&
        manager.count() === 0 &&
        !quitting &&
        (parkedResumeId !== undefined || resolveWorkspaceFromEnv() !== undefined)
      ) {
        await startInitialTab({ onNoWorkspace: "stay", deliverNow: true, promptForWorkspace: false });
      }
    },
  };
  registerSettingsIpcWithProbe(settingsIpcDeps, {
    settings: async () => (await loadSettings(settingsPath)).settings,
    vault, systemProxy: systemProxyDelegate,
    fetch: route => fetchForProxyChain([], route),
  });
  registerSetupIpc(settingsIpcDeps);
  registerClaudeTaskOutputIpc();
  // the per-tab workspace-trust answer. Main resolves folder + hash
  // from the tab's own record; the renderer sends a tab id and a decision only.
  // folder keys are realpath-canonical (symlink and target share
  // one record) and the store mutators (decide/forget/migrate) are serialised
  // through one queue inside the module.
  registerWorkspaceTrustIpc({
    fs: nodeTrustStoreFs,
    home: selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir(),
    tabs: {
      workspaceTrustPendingFor: (tabId) => manager?.workspaceTrustPendingFor(tabId) ?? "unknown_tab",
      clearWorkspaceTrustPending: (tabId) => {
        manager?.clearWorkspaceTrustPending(tabId);
        browserAccessNotifier?.refresh(tabId);
      },
      restartTabHost: async (tabId) => {
        const result = (await manager?.restartTabHost(tabId)) ?? { ok: false, reason: "unknown_tab" };
        browserAccessNotifier?.refresh(tabId);
        return result;
      },
    },
    onceApprovals: workspaceTrustOnceApprovals,
    logger: { error: (message) => console.error(message) },
    realpathSync,
    // a trust decision moves project-tier services in or out of scope.
    onDecided: () => reconcileServices(),
  });
  // one-shot migration of legacy non-realpath keys to real
  // keys. Best-effort and inside the module's serialisation queue: errors are
  // logged and ignored, and the read-side legacy fallback keeps old keys
  // working either way.
  queueStoreMutation(() =>
    migrateTrustStoreKeys(nodeTrustStoreFs, defaultTrustStorePath(selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir()), realpathSync),
  )
    .then(({ migrated }) => {
      if (migrated > 0) {
        console.log(`[main] workspace trust: migrated ${migrated} legacy folder key(s) to realpath keys`);
      }
    })
    .catch((error) => {
      console.error(
        "[main] workspace trust key migration skipped:", error instanceof Error ? error : undefined,
      );
    });

  // §6: "Check connection" for a proxy profile. The probe is a SPAWNED
  // child (`process.execPath` + ELECTRON_RUN_AS_NODE=1), never a fetch from
  // main: main's own network stack is Chromium's and obeys neither the env
  // proxy family nor NO_PROXY, so a fetch here would answer a question nobody
  // asked. `composeProbeEnv` routes through the same `applyConnectionProxy` a
  // real fork takes, so the probe cannot drift into testing an env nothing else
  // builds — the shell-wins gate included.
  registerNetworkIpc({
    readSettings: () => settings,
    bootEnv,
    execPath: process.execPath,
    systemProxy: systemProxyDelegate,
    readPassword: (profileId) => getSecret(proxyProfileSecretKey(profileId)),
    composeProbeEnv: (proxy) => {
      const env = { ...bootEnv };
      stripEngineProxyCarriers(env);
      applyConnectionProxy(env, bootEnv, proxy);
      return env;
    },
    spawn: spawnProxyProbe,
    // The canonical gate, not a copy: the probe's shell-wins answer must read
    // the same predicate the fork's env materialisation (`applyConnectionProxy`)
    // uses. NODE_USE_ENV_PROXY is left entirely to that path — a shell
    // HTTPS_PROXY stays inert for the core fork unless the shell itself sets
    // the flag, with no implicit activation here.
    shellOwnsProxyFamily,
  });

  // slice E2: the Vision panel's "Probe" button. Same spawned-child
  // canon as the proxy probe just above (`process.execPath` +
  // ELECTRON_RUN_AS_NODE=1), but the candidate is resolved through
  // `resolveRecognizerConfig` (the SAME ladder the live recognizer fork-env
  // and live-push both use) rather than a network target string — `env` here
  // is the plain boot snapshot, not `composeProbeEnv`'s proxy materialisation,
  // because a recognizer endpoint carries no per-connection proxy field
  // (coordinator ruling, plan §1/§6): it rides the host process's own ambient
  // proxy, same as every other recognizer call.
  registerRecognizerProbeIpc({
    readSettings: () => settings,
    getSecret,
    authKindFor,
    catalogFor: resolveCatalog,
    execPath: process.execPath,
    childEntry: resolveRecognizerProbeChildEntry(),
    env: bootEnv,
    spawn: spawnRecognizerProbeChild,
  });

  // Custom OpenAI-compatible model-provider control plane (cut
  // §9.2/§13.1): CRUD for `settings.provider.custom[]` + the guarded
  // `/v1/models` preview fetch, behind its own four invoke channels. Mirrors
  // settingsIpcDeps.onMutation immediately above — provider-ipc.ts already
  // hands back the POST-mutation `AnycodeSettings` (not a projected
  // snapshot), so no re-load from disk is needed here, unlike that hook.
  const miniMaxQuota = createMiniMaxQuotaService({
    settingsPath, vault, systemProxy: systemProxyDelegate,
    fetch: route => fetchForProxyChain([], route),
    onPersisted: () => sendToMainWindow(win, PROVIDER_QUOTA_CHANGED_CHANNEL),
  });
  guardedIpcHandle("anycode:minimax-quota-refresh", (_event, id: unknown) => {
    if (id !== undefined && (typeof id !== "string" || id.length > 256)) return;
    void miniMaxQuota.refresh(id);
  });
  // GLM coding-plan quota (Z.AI): the same poll/record/notify chain pointed
  // at api.z.ai's monitor endpoint; the service self-gates to coding-plan
  // bases (api.z.ai + /api/anthropic), so a pay-as-you-go key never polls.
  const glmQuota = createGlmQuotaService({
    settingsPath, vault, systemProxy: systemProxyDelegate,
    fetch: route => fetchForProxyChain([], route),
    onPersisted: () => sendToMainWindow(win, PROVIDER_QUOTA_CHANGED_CHANNEL),
  });
  guardedIpcHandle("anycode:glm-quota-refresh", (_event, id: unknown) => {
    if (id !== undefined && (typeof id !== "string" || id.length > 256)) return;
    void glmQuota.refresh(id);
  });
  const goQuota = createOpenCodeGoQuotaService({
    settingsPath, vault, systemProxy: systemProxyDelegate,
    fetch: route => fetchForProxyChain([], route),
    onPersisted: () => sendToMainWindow(win, PROVIDER_QUOTA_CHANGED_CHANNEL),
  });
  guardedIpcHandle("anycode:opencode-go-quota-refresh", (_event, id: unknown) => {
    if (id !== undefined && (typeof id !== "string" || id.length > 256)) return;
    void goQuota.refresh(id);
  });
  registerProviderIpc({
    vault,
    settingsPath,
    logger: fileLogger,
    bootEnv,
    connectionFetch: connectionProxyFetch,
    preparedConnectionFetch: (route) => fetchForProxyChain([], route),
    // The same OS answer every other proxy consumer reads: a `system` profile
    // must materialize through it, not degrade to direct.
    systemProxy: systemProxyDelegate,
    // Connection-scoped fetch-models resolution (structural, same discipline
    // as settingsIpcDeps' catalog injection): only id/baseUrl/defaultTransport
    // ever cross this seam.
    catalogEntryById: (id) => {
      const entry = findCatalogEntry(id);
      return entry === undefined
        ? undefined
        : { id: entry.id, baseUrl: entry.baseUrl, defaultTransport: entry.defaultTransport };
    },
    // same hook as settingsIpcDeps's — a custom-record key write
    // must be able to force the recognizer push before onMutation runs.
    onSecretWritten: (key, fresh) => { noteRecognizerSecretWrite(key, fresh); void accountSources?.secretWritten(key); },
    onMutation: async (fresh) => {
      settings = fresh;
      void accountSources?.reconcile();
      settingsIpcDeps.catalogIds = catalogIdsFor(fresh);
      // E1 §1.2: wired here too (both mutation hooks).
      //
      // fixed: the fingerprint now carries the custom record's
      // baseUrl, and a secret write targeting the recognizer's key (either
      // channel, via `onSecretWritten`) force-pushes past the comparison —
      // still no vault read on the fingerprint path.
      await refreshRecognizerFallback();
      await refreshProviderState();
      if (
        providerReady &&
        manager !== null &&
        manager.count() === 0 &&
        !quitting &&
        (parkedResumeId !== undefined || resolveWorkspaceFromEnv() !== undefined)
      ) {
        await startInitialTab({ onNoWorkspace: "stay", deliverNow: true, promptForWorkspace: false });
      }
    },
  });

  // Codex onboarding control plane (cut §2(g)): discovery ladder +
  // bounded doctor + native login, behind four invoke channels + one push.
  // `writeCodexSettings` routes through settings-ipc's own `handleSet` (same
  // zod validation / deep-partial merge / read_only guard as every other
  // settings-set patch) rather than a second ad-hoc settings.json writer.
  // Last-resort reap for the quit paths that never let us await anything (a
  // crash, an uncaught exception, app.exit()): one synchronous group SIGKILL
  // per live Codex child, from `process.on("exit")`. The graceful path is
  // before-quit's awaited `shutdown()` below; this is the floor under it.
  installCodexChildExitGuard();

  // W4-F0 (findings S1-2): the codex profiles-root home lever — the
  // module-scope `codexProfilesHome` const (W4-F0d eager fail-fast) —
  // threaded into every consumer below (registerCodexIpc /
  // registerCodexInstallIpc / refreshCodexManifest's cache file / the
  // rollout-import resolver / resolveCodexProfileForTab's record
  // resolution). `undefined` — the production case and any gate-refused
  // override — leaves every consumer on its own real `homedir()` default,
  // byte-identical to before this lever existed; a malformed value under
  // automation never reaches here (module-top boot refusal).
  const codexManifestCacheFile = join(codexProfilesRoot(codexProfilesHome), "manifest.json");
  // self-check profiles get NO new automatic networking — not the
  // periodic schedule, not the refusal-path forced refresh.
  const codexRefusalRefresh = selfCheckProfile === undefined && !isolatedSmoke ? createCodexManifestRefusalRefresh({ cacheFile: codexManifestCacheFile }) : null;
  codexOnboarding = registerCodexIpc({
    bootEnv,
    ...(selfCheckProfile !== undefined || isolatedSmoke ? { fs: nativeFixtureFs ?? selfCheckBinaryFs } : {}),
    onDeviceCode: (progress) => sendToMainWindow(win, CODEX_LOGIN_PROGRESS_CHANNEL, progress),
    // the doctor and `codex login` are children main spawns itself, so
    // they get the engine proxy through the same carrier the tab children use.
    engineProxyUrl: codexEngineProxyUrl,
    // rework: the same children get a credentialed shell proxy
    // swapped for THAT value's relay (`doctorRelayUrl` — B2: never a relay
    // fronting a different upstream); fail-closed drop without one.
    relayUrl: doctorRelayUrl,
    ...(codexProfilesHome !== undefined ? { home: codexProfilesHome } : {}),
    readBinaryPathSetting: async () => settings?.codex?.binaryPath,
    // fresh read of settings.security.trustedBinaries per gate
    // check — mirror of readBinaryPathSetting's dep shape.
    readTrustedBinaries: () => readTrustedBinaryConsentsSync(settingsPath),
    // The profile registry's settings slice (codex-profiles cut §2.3), read
    // fresh off the same in-memory settings the onMutation reload maintains.
    readCodexSettings: async () => settings?.codex,
    writeCodexSettings: (patch) => handleSet(settingsIpcDeps, { codex: patch }),
    dialog,
    openExternal: (url) => shell.openExternal(url),
    onSnapshot: (snapshot) => {
      codexBinaryPath = snapshot.binaryPath;
      // Per-tab session pushes are gated on ui_ready (durable rule); this is
      // a window-shell-level signal, the same unconditional-send shape as
      // WINDOW_STATE_CHANNEL/UPDATE_STATUS_CHANNEL — the renderer's listener
      // is registered at bundle load, well before this can ever fire.
      sendToMainWindow(win, ENGINES_CHANGED_CHANNEL);
    },
    // Profile CRUD (create/delete/set-active/repair) changes what the Agent
    // selector / Settings pane should show — same re-fetch push as above.
    onProfilesChanged: () => {
      sendToMainWindow(win, ENGINES_CHANGED_CHANNEL);
    },
    // (refresh-before-refuse): one rate-limited forced manifest
    // refresh before an update_required refusal is cached. Absent (self-check)
    // = legacy behavior.
    ...(codexRefusalRefresh !== null ? { refreshPolicyBeforeRefusal: () => codexRefusalRefresh.refreshBeforeRefusal() } : {}),
  });

  // Session account line (context popover): "which Codex account is this tab
  // running on?" Read-only and presentation-only — the answer is the tab's own
  // resolved profile id (`system` when it never pinned one) plus its registry
  // label, never a credential or a path.
  guardedIpcHandle(CODEX_TAB_ACCOUNT_CHANNEL, (_event, tabId: unknown) => {
    const id = typeof tabId === "string" && tabId !== "" ? tabId : undefined;
    if (id === undefined) return { ok: false, reason: "unknown_tab" };
    return handleCodexTabAccount(
      {
        tab: (tabId) => manager?.getTab(tabId),
        accounts: async () => ({ activeProfileId: settings?.codex?.activeProfileId, profiles: settings?.codex?.profiles }),
      },
      id,
    );
  });

  // Kick off the first discovery+doctor pass in the background (item 1:
  // a compatible CLI on PATH must be found with no env var and no user
  // action). Never awaited here — a slow or hung Codex CLI must not delay
  // the window from appearing; `engineReady("codex")` simply stays false
  // (its safe default) until this resolves.
  // prime EVERY profile's readiness at boot, not just the active one
  // (item 1: a compatible CLI must be found with no env var and no user
  // action), so a Codex tab — or a resume pinned to a non-active profile —
  // opens without a trip to Settings: the tab gate then reads a warm verdict
  // instead of the fail-closed UNKNOWN default. SEQUENTIAL ("not N parallel
  // app-servers"): each `ensureChecked` awaits the previous, so at most one
  // doctor child runs at a time. The active profile is always one of
  // `[SYSTEM, ...profiles]`, so this single chain SUBSUMES the old standalone
  // active-only recheck (its top-level lastCheck still lands via
  // `ensureChecked(activeId)`) — one fire-and-forget instead of two racing
  // ones. Never awaited here — a slow/hung CLI must not delay the window from
  // appearing; `readyFor(...)` simply stays its safe default until each lands.
  void (async () => {
    const active = codexOnboarding;
    let profileIds: string[] = [];
    try {
      const { profiles } = await active.listProfiles();
      profileIds = profiles.map((row) => row.profile.id);
    } catch (error) {
      console.warn("[main] initial Codex profile enumeration failed", error);
    }
    for (const id of [SYSTEM_PROFILE_ID, ...profileIds]) {
      await active.ensureChecked(id).catch(() => {});
    }
  })().catch((error: unknown) => {
    console.warn("[main] initial Codex check failed", error);
  });

  // SLICE-CC A3 + SLICE-CC-LOGIN (cut §1.2/§4): Claude onboarding wiring —
  // mirrors the codex block immediately above, minus everything still out of
  // scope for this track (profile CRUD, quotas, install/manifest — CC-E).
  claudeOnboarding = registerClaudeIpc({
    bootEnv,
    ...(selfCheckProfile !== undefined || isolatedSmoke ? { fs: nativeFixtureFs ?? selfCheckBinaryFs } : {}),
    // mirror of the codex dep above. The claude doctor makes no network
    // call of its own, so this buys parity rather than function — but the doctor
    // env builder declares itself a mirror of the session child's builder, and
    // that declaration has to stay true.
    engineProxyUrl: claudeEngineProxyUrl,
    // rework: mirror of the codex dep above — the doctor
    // child's env builder swaps a credentialed shell proxy for THAT value's
    // relay (`doctorRelayUrl`).
    relayUrl: doctorRelayUrl,
    readBinaryPathSetting: async () => settings?.claude?.binaryPath,
    // fresh read of settings.security.trustedBinaries per gate
    // check — mirror of readBinaryPathSetting's dep shape.
    readTrustedBinaries: () => readTrustedBinaryConsentsSync(settingsPath),
    catalogCacheDir: dirname(settingsPath),
    readModelCatalog: () => settings?.claude?.modelCatalog,
    writeClaudeSettings: (patch) => handleSet(settingsIpcDeps, { claude: patch }),
    dialog,
    // SLICE-CC-LOGIN (cut §4): the same `shell.openPath` pattern `openExternal`
    // already uses for codex above — the login script's terminal window is
    // opened, never spawned as our own child.
    openPath: (p) => shell.openPath(p),
    onSnapshot: (snapshot) => {
      claudeBinaryPath = snapshot.binaryPath;
      // Doctor-spawn-loop fix: the snapshot payload itself always goes out on
      // its own dedicated channel — the Settings pane applies it directly,
      // with zero recheck (root-cause fix). `ENGINES_CHANGED_CHANNEL` (the
      // shared push every onboarding surface subscribes to) only fires when
      // this snapshot MATERIALLY differs from the last one (belt fix) — an
      // identical routine recheck must not re-trigger every OTHER
      // subscriber's own refresh.
      sendToMainWindow(win, CLAUDE_SNAPSHOT_CHANGED_CHANNEL, snapshot);
      const changed = isClaudeSnapshotChangeMaterial(lastClaudeSnapshot, snapshot);
      lastClaudeSnapshot = snapshot;
      if (changed) {
        sendToMainWindow(win, ENGINES_CHANGED_CHANNEL);
      }
    },
  });

  // Kick off the first discovery+doctor pass in the background, mirroring the
  // codex boot-time recheck above (`engineReady("claude")` simply stays false
  // until this resolves, and canSpawn("claude") refuses regardless of it
  // until CC-C).
  void claudeOnboarding.recheck().catch((error: unknown) => {
    console.warn("[main] initial Claude check failed", error);
  });

  // Codex install/version control plane (cut §7): download-with-
  // integrity + risk acceptance behind IPC; the version policy is seeded from
  // settings, then advisorily refreshed from the git manifest — fail-closed
  // on the bundled manifest for ANY refresh failure (404 until the file
  // lands on master, network down, garbage — none of them can WIDEN the
  // supported range).
  registerCodexInstallIpc({
    ...(codexProfilesHome !== undefined ? { home: codexProfilesHome } : {}),
    // F4: the post-install gate doctor is a main-spawned codex probe
    // like every other one, so it reads through the SAME source env — the shared
    // `codexDoctorSourceEnv`, not a second composition. Without it that one
    // probe would fall back to main's live `process.env`, where a carrier never
    // lives, and would ignore `settings.codex.proxyUrl` while the onboarding
    // recheck and `codex login` honour it.
    doctorSourceEnv: () => codexDoctorSourceEnv(bootEnv, codexEngineProxyUrl),
    relayUrl: doctorRelayUrl,
    readRiskAcceptedVersions: async () => settings?.codex?.riskAcceptedVersions ?? [],
    writeCodexSettings: (patch) => handleSet(settingsIpcDeps, { codex: patch }),
    onChanged: () => {
      sendToMainWindow(win, ENGINES_CHANGED_CHANNEL);
      // an install / risk-acceptance changed the binary or its support
      // verdict, so the cached doctor result is stale — force past the TTL.
      void codexOnboarding?.recheck(undefined, { force: true }).catch(() => {});
    },
  });
  setActiveCodexVersionPolicy({ riskAcceptedVersions: settings?.codex?.riskAcceptedVersions ?? [] });
  const recheckOnPolicyChange = (): void => {
    // the supported-version policy moved, so a cached verdict may now
    // be wrong — force. (Active profile only, same shape as onChanged above.)
    void codexOnboarding?.recheck(undefined, { force: true }).catch(() => {});
  };
  if (selfCheckProfile === undefined && !(resolveSkillsProfileHome(process.env, app.isPackaged) && process.env.ANYCODE_ISOLATED_SMOKE === "1")) {
    void refreshCodexManifest({ cacheFile: codexManifestCacheFile })
      .then((result) => {
        // BM4: only an ACTUAL policy change re-spawns the doctor — an
        // identical manifest (the common case: cache hit, no-op refresh)
        // leaves whatever readiness the boot-time recheck already established.
        if (setActiveCodexVersionPolicy({ manifest: result.manifest })) recheckOnPolicyChange();
        // with the freshest policy in hand (the awaited initial refresh above), move a previously MANAGED
        // install (settings.codex.binaryPath inside ~/.anycode/codex/bin/) up
        // to the manifest's recommended version — the app-upgrade path the
        // 0.144.3 incident showed was missing. Runs only when a managed binary
        // path is persisted; an explicit external binary is never touched, and
        // any failure leaves the old install in place (next boot retries).
        // Fire-and-forget like everything around it: a slow download must not
        // block boot, and `onChanged` pushes ENGINES_CHANGED + a forced
        // recheck once an upgrade lands.
        void runCodexManagedUpgrade({
          ...(codexProfilesHome !== undefined ? { home: codexProfilesHome } : {}),
          doctorSourceEnv: () => codexDoctorSourceEnv(bootEnv, codexEngineProxyUrl),
          relayUrl: doctorRelayUrl,
          readBinaryPathSetting: async () => settings?.codex?.binaryPath,
          swapBinaryPath: (expected, next) => handleSwapCodexBinaryPath(settingsIpcDeps, expected, next),
          onChanged: () => {
            sendToMainWindow(win, ENGINES_CHANGED_CHANNEL);
            void codexOnboarding?.recheck(undefined, { force: true }).catch(() => {});
          },
        })
          .then((result) => {
            if (result.ok && result.upgraded) {
              console.log(`[main] managed Codex upgraded ${result.fromVersion} -> ${result.toVersion} (${result.binaryPath})`);
            } else if (!result.ok) {
              // Honest, bounded diagnostics: the app still works on the old
              // binary; the next boot retries. Never a boot failure.
              console.warn(`[main] managed Codex upgrade did not complete: ${result.error}`);
            }
          })
          .catch((error: unknown) => {
            console.warn("[main] managed Codex upgrade crashed:", error instanceof Error ? error : undefined);
          });
      })
      .catch(() => {});
    // periodic advisory refresh on the cache-TTL interval.
    // The schedule applies the policy ONCE itself; `changed` arrives here —
    // index only decides whether to re-trigger the doctor recheck.
    codexManifestRefreshSchedule = startCodexManifestRefreshSchedule({
      cacheFile: codexManifestCacheFile,
      onResult: (_result, changed) => { if (changed) recheckOnPolicyChange(); },
    });
  }

  // Rollout import control plane (cut §8): list/preview/import a
  // profile's Codex rollouts into OUR history format. Sessions live inside
  // that profile's CODEX_HOME (§1.3); the system pseudo-profile reads the
  // ambient home (env override or ~/.codex), matching what a codex spawned
  // with no injection would write to. Read-only with respect to the rollout
  // files themselves — the importer never writes into any CODEX_HOME.
  if (persistence !== null) {
    const rolloutIpc = registerCodexRolloutIpc({
      persistence,
      // S4-1 arm 1 (W4-F1): pin an imported session to the connection active at
      // apply time (same source as registerTabIpc's `activeConnectionId` above).
      activeConnectionId: () => settings?.provider.activeConnectionId,
      // The W4-F0 lever (`codexProfilesHome`) reaches this resolver through the
      // one shared helper, so an isolated smoke's import dialog neither lists
      // nor copies rollouts from the user's REAL profile tree.
      resolveProfileSessionsDir: async (profileId) => codexSessionsDirForAccount(profileId),
    });
    // S4-1 arm 2: hand the import model plane's consume-once reader to tab-ipc's
    // resume path (captured in the holder wired above registerTabIpc).
    consumeImportModel = rolloutIpc.consumePendingImportModel;
    peekImportModel = rolloutIpc.peekPendingImportModel;
  }

  // MCP config management control plane (design/slice-P7.19-cut.md §3/§4 W2):
  // `home` resolves via `ANYCODE_MCP_IMPORT_HOME` ONLY under the dev/automation
  // double gate (W5-FIX, finding 5 — `resolveMcpImportHome` refuses it in a
  // packaged production build), else the real homedir; `workspaceForTab` reads

  // the Settings scope dropdown's workspace list + the resolver
  // behind the `ws_…` scope references the four config panes accept. The
  // renderer never supplies a path: the registry lists open tabs and recent
  // root sessions main-side, and `resolve` honours only ids from its own cache.
  const scopeRegistry = createScopeWorkspaceRegistry({
    listRootSessions: async (opts) => (persistence === null ? [] : persistence.listRootSessions(opts)),
    openTabs: () => manager?.listTabs() ?? [],
    realpathSync,
    stat: (path) => fsStat(path),
    statSync,
    homedir,
    now: () => Date.now(),
  });
  registerScopeWorkspacesIpc({ registry: scopeRegistry, resolve: (ref) => scopeRegistry.resolve(ref, (tabId) => manager?.getTab(tabId)?.projectRoot ?? manager?.getTab(tabId)?.workspace) });
  // The filesystem-root entry names the slash guard needs to tell an absolute
  // path (`/tmp`, `/Users`) from a mistyped command (`/foo`). No argument
  // crosses this channel and only names come back (shared/path-roots.ts).
  registerPathRootsIpc();

  registerMcpConfigIpc({
    isWorkspaceTrusted: (workspace) => isWorkspaceTrustedFor(
      new NodePluginsFs(),
      (selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? resolveMcpImportHome(process.env, app.isPackaged)) ?? homedir(),
      workspace,
      workspaceTrustOnceFor(workspaceTrustOnceApprovals, workspace, realpathSync),
    ),
    openPath: (path) => shell.openPath(path),
    reveal: (path) => shell.showItemInFolder(path),
    home: () => (selfCheckProfile ?? resolveMcpImportHome(process.env, app.isPackaged)) ?? homedir(),
    pluginHome: () => (selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? resolveMcpImportHome(process.env, app.isPackaged)) ?? homedir(),
    workspaceForTab: (ref) => scopeRegistry.resolve(ref, (tabId) => manager?.getTab(tabId)?.workspace),
    fs: new NodeMcpConfigFs(),
    // xfix H1: the plugin-server rows consent state from the
    // SAME settings.json cell the host runtime + Plugins pane read/write.
    readMcpConsent: async () => {
      try {
        const current = await loadSettings(settingsPath, fileLogger);
        return current.settings.plugins?.mcpConsent;
      } catch {
        return undefined;
      }
    },
  });

  // part C: the write-only MCP secret store. The weak-storage consent
  // is read from the same settings flag provider keys use, at call time.
  registerMcpSecretsIpc({
    vault: {
      setSecret: (key, value, opts) => {
        if (vault === null) throw new Error("vault not ready");
        return vault.setSecret(key, value, opts);
      },
      clearSecret: (key) => {
        if (vault === null) throw new Error("vault not ready");
        return vault.clearSecret(key);
      },
      listMcpSecretNames: () => (vault === null ? Promise.resolve([]) : vault.listMcpSecretNames()),
    },
    allowWeak: async () => (await loadSettings(settingsPath, fileLogger)).settings.security.allowWeakSecretStorage,
    // part 0: a saved or deleted secret may unblock or block a plugin service.
    onMutation: async () => {
      await mcpSecretCache.refreshAll();
      reconcileServices();
    },
  });

  registerAgentMessageLinks({
    enabled: () => peerEnabled,
    record: async messageId => (await communicationController?.broker())?.ledger.messages.get(messageId),
    tabs: () => manager?.listTabs() ?? [],
    title: async sessionId => agentSessionTitles.get(sessionId) ?? (await persistence?.getRootSession(sessionId))?.title,
  });

  registerSessionPeerIpc({
    policy: peerPolicy,
    enabled: () => nativeSessionsOn(),
    tabs: () => manager?.listTabs() ?? [],
    realpath: realpathSync,
    isDirectory: path => statSync(path).isDirectory(),
    isTrusted: peerTrusted,
  });

  // Language-server config management control plane: same
  // home/workspace wiring as the MCP registration above. `projectTrusted`
  // rides the SAME once-approval map workspace-trust-ipc uses (never a second
  // store); detection reads the live PATH over node:fs — existence only, the
  // app never installs or executes a server binary.
  // the Sessions API control plane. Folders come only from the native
  // dialog below; the renderer never sends a path. The stdio adapter is copied to
  // userData so an external client config survives app updates.
  // Refreshed on every start, unconditionally: an MCP client config copied before
  // an update points at this copy, so it must stop being an outdated adapter even
  // when nobody opens the Sessions API settings again.
  stdioAdapterForHost(app.getPath("userData"), sharedUserDataProfile);
  if (communicationController !== null && communicationSessions !== null && communicationApprovals !== null && communicationAgentProjects !== null) {
    const commController = communicationController;
    registerCommunicationIpc({
      settingsPath,
      logger: { warn: (message) => console.warn(message), error: (message) => console.error(message) },
      // a Sessions-API start/stop/token change moves
      // ANYCODE_SESSIONS_DISCOVERY for running services, so reconcile after each.
      controller: {
        apply: async (input) => {
          const status = await commController.apply(input);
          reconcileServices();
          return status;
        },
        regenerateToken: async () => {
          const result = await commController.regenerateToken();
          reconcileServices();
          return result;
        },
        status: () => commController.status(),
        discoveryFile: () => commController.discoveryFile(),
      },
      sessions: communicationSessions,
      approvals: communicationApprovals,
      agentProjects: communicationAgentProjects,
      offerEmptyFolderTrust: (workspace) => offerEmptyFolderTrust(
        new NodeLspConfigFs(), nodeTrustStoreFs, workspace,
        selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir(),
        realpathSync,
        (folder) => confirmEmptyFolderTrust(folder, (options) => dialog.showMessageBox(win!, options)),
      ),
      realpathSync,
      homedir: () => homedir(),
      tabs: () => (manager?.listTabs() ?? []).map((tab) => ({ tabId: tab.tabId, sessionId: tab.sessionId, workspace: tab.workspace, ...(tab.projectRoot !== undefined ? { projectRoot: tab.projectRoot } : {}) })),
      env: () => process.env.ANYCODE_COMMUNICATION_CONFIG,
      stdioScriptPath: () => stdioAdapterForHost(app.getPath("userData"), sharedUserDataProfile),
      realpath: (path) => fsRealpath(path),
    });
  }

  // the per-session "Full browser access" switch. Only the main window's
  // webContents may call it (the handler checks the sender).
  if (browserAccessStore !== null) {
    registerBrowserAccessIpc({
      ...browserAccessIpcDeps()!,
      onChanged: (tabId) => browserAccessNotifier?.refresh(tabId),
    });
  }

  registerLspConfigIpc({
    home: () => (selfCheckProfile ?? resolveMcpImportHome(process.env, app.isPackaged)) ?? homedir(),
    workspaceForTab: (ref) => scopeRegistry.resolve(ref, (tabId) => manager?.getTab(tabId)?.workspace),
    fs: new NodeLspConfigFs(),
    pathEnv: () => process.env.PATH,
    platform: () => process.platform,
    trust: {
      onceHash: (workspace) => workspaceTrustOnceFor(workspaceTrustOnceApprovals, workspace, realpathSync),
    },
  });

  // Skills and plugin discovery share the automation profile home with the host.
  // `reveal` injects the one Electron primitive (`shell.showItemInFolder`) the
  // handlers need, so `main/skills-ipc.ts` itself stays Electron-free and unit-
  // testable off a plain deps bag.

  // Settings panes that render a plugin-contributed catalog (Skills,
  // Subagents) discover plugins through THIS wiring, so a pane sees the same
  // plugin world as the host runtime: the managed store the user installed
  // from, the app version that gates compatibility, the builtin names a
  // non-official plugin may not shadow — and, load-bearing here, the
  // user-global disabled set from the store's state.json. Without that state
  // path a pane scanned a state-less plugin world and a plugin the user turned
  // OFF kept reporting its problems (MCP had already wired the same options).
  const paneBuiltinSkillNames = (workspace: string) =>
    buildHostBuiltinSkills({ worktreeAvailable: existsSync(join(workspace, ".git")), previewAvailable: true, anycodeSetupDocs: { kind: "remote", ref: "latest" } }).map((skill) => skill.name);

  const pluginPaneDiscoveryOptions = (home: string, workspace: string) => ({
    ...pluginsDiscoveryWiring({
      home,
      pluginsSettings: settings?.plugins,
      builtinSkillNames: paneBuiltinSkillNames(workspace),
      builtinPersonaNames: listPersonaNames(),
    }),
    appVersion: app.getVersion(),
  });

  registerSkillsIpc({
    home: () => (selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged)) ?? homedir(),
    workspaceForTab: (ref) => scopeRegistry.resolve(ref, (tabId) => manager?.getTab(tabId)?.workspace),
    fs: new NodeSkillsFs(),
    // The pane's plugin world comes from the exported, unit-tested wiring
    // (`skillsPaneDiscoveryOptions`), not from an inline copy — the managed
    // state path there is load-bearing (a plugin the user turned OFF must stay
    // out of the pane), and `mcpConsent` is deliberately NOT forwarded: an
    // un-granted plugin MCP server is the MCP pane's problem, and passing the
    // consent gate here would turn "needs approval" into a Skills-pane warning.
    pluginDiscoveryOptions: (home, workspace) =>
      skillsPaneDiscoveryOptions({
        home,
        pluginsSettings: settings?.plugins,
        builtinSkillNames: paneBuiltinSkillNames(workspace),
        builtinPersonaNames: listPersonaNames(),
        appVersion: app.getVersion(),
      }),
    reveal: (path) => shell.showItemInFolder(path),
  });

  // The subagents pane uses the same profile as plugin and skill discovery.
  registerSubagentsIpc({
    home: () => (selfCheckProfile ?? resolveSkillsProfileHome(process.env, app.isPackaged)) ?? homedir(),
    workspaceForTab: (ref) => scopeRegistry.resolve(ref, (tabId) => manager?.getTab(tabId)?.workspace),
    fs: new NodeSubagentsFs(),
    pluginDiscoveryOptions: (home, workspace) => pluginPaneDiscoveryOptions(home, workspace),
    reveal: (path) => shell.showItemInFolder(path),
  });

  // Chat-artifact control plane: inline image previews + open/
  // reveal actions for the file links the transcript renders. `home` uses
  // the same dev/automation double-gated lever as the subagents editor
  // (its allowed root `<home>/.anycode` IS the codex profile tree the
  // harness redirects); `workspaceForTab` reads main's own tab-meta fact —
  // the renderer supplies only tabId + the model-authored path, and every
  // handler re-checks containment + the image-extension allowlist before
  // touching disk or the shell. `openPath`/`reveal` inject the two Electron
  // primitives so main/artifacts-ipc.ts stays Electron-free and unit-
  // testable off a plain deps bag.
  registerArtifactsIpc(artifactsIpcDeps);

  // S1-B (design §5/§7): the plugins control plane. IPC
  // registers synchronously; the maintenance passes — staging wipe (crash
  // residue), store GC (versions outside {active, previous}), legacy MCP
  // grandfathering (one-shot consent for pre-S1 user-dir MCP plugins) — run
  // fire-and-forget exactly like the Codex doctor chain above: a slow disk
  // must not delay the window or the updater registration. Order among the
  // three is still sequential (wipe → GC → grandfather → scheduler arm);
  // installs cannot race them because install IPC is registered but the
  // renderer only reaches it after load.
  if (selfCheckProfile === undefined) {
    const pluginsHome = resolveSkillsProfileHome(process.env, app.isPackaged) ?? homedir();
    const pluginsFs = new NodePluginsFs();
    accountSources = registerAccountSourcesIpc({
      home: pluginsHome, fs: pluginsFs, appVersion: app.getVersion(), settingsPath,
      allowLoopback: __ANYCODE_DEV_AUTOMATION__ && !app.isPackaged && process.env.ANYCODE_AUTOMATION === "1",
      getSecret, fetchFor: connectionProxyFetch,
      publish: (channel, value) => {
        try {
          for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, value);
        } catch { /* The window surface may not be available during startup. */ }
      },
      settingsChanged: async () => { settings = await withSettingsFileLock(settingsPath, async () => (await loadSettings(settingsPath, fileLogger)).settings); },
    });
    app.on("before-quit", () => accountSources?.dispose());
    let localPluginsIpc: PluginsIpc | undefined;
    pluginsIpc = registerPluginsIpc({
      home: pluginsHome,
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      fs: pluginsFs,
      // xfix M6: the pane scans the live tab workspace (a project
      // plugin in `<repo>/.anycode/plugins/` is runtime-loaded and must show
      // here), resolved per scan; home when no tab exists.
      workspace: pluginsHome,
      activeWorkspace: () => activePluginsWorkspace(manager?.listTabs() ?? [], pluginsHome),
      workspaceForTab: (tabId) => manager?.getTab(tabId)?.workspace,
      settings: {
        getPlugins: async () => {
          const current = settings ?? (await loadSettings(settingsPath, fileLogger)).settings;
          return {
            autoUpdateOfficial: current.plugins?.autoUpdateOfficial ?? false,
            ...(current.plugins?.officialIndexUrl !== undefined ? { officialIndexUrl: current.plugins?.officialIndexUrl } : {}),
            ...(current.plugins?.mcpConsent !== undefined ? { mcpConsent: current.plugins.mcpConsent } : {}),
            ...(current.plugins?.serviceConsent !== undefined ? { serviceConsent: current.plugins.serviceConsent } : {}),
          };
        },
        setAutoUpdateOfficial: async (value) => {
          await withSettingsFileLock(settingsPath, async () => {
            const current = await loadSettings(settingsPath, fileLogger);
            await saveSettings(settingsPath, {
              ...current.settings,
              plugins: { ...(current.settings.plugins ?? {}), autoUpdateOfficial: value },
            });
          });
          settings = (await loadSettings(settingsPath, fileLogger)).settings;
        },
        setMcpConsent: async (entries) => {
          // xfix H1(c): the user-facing consent writer (install
          // "allow", Approve MCP, re-approval) — never a no-op once an array
          // exists. See main/plugins/consent-settings.ts.
          await setPluginsMcpConsent(settingsPath, entries, fileLogger);
          settings = (await loadSettings(settingsPath, fileLogger)).settings;
        },
        setServiceConsent: async (entry) => {
          // per-plugin service grant (read-modify-write under the settings lock).
          await upsertPluginServiceConsent(settingsPath, entry, fileLogger);
          settings = (await loadSettings(settingsPath, fileLogger)).settings;
        },
      },
      // Every plugin mutation re-reconciles services and account sources.
      onChanged: () => { reconcileServices(); void accountSources?.reconcile(); },
      onRemoved: async (name) => { await accountSources?.removePlugin(name); },
      services: {
        snapshot: () => serviceSupervisor?.snapshot() ?? [],
        logs: (plugin, name) => serviceSupervisor?.logs(plugin, name) ?? [],
        restart: async (plugin, name) => {
          await serviceSupervisor?.restart(plugin, name);
        },
      },
      pickTgzFile: async () => {
        const result = await dialog.showOpenDialog(win!, {
          properties: ["openFile"],
          filters: [{ name: "AnyCode plugin archive (.tgz)", extensions: ["tgz", "tar.gz"] }],
        });
        return result.canceled ? undefined : result.filePaths[0];
      },
      pickPluginFolder: async () => {
        const result = await dialog.showOpenDialog(win!, { properties: ["openDirectory"] });
        return result.canceled ? undefined : result.filePaths[0];
      },
      revealPath: (path) => shell.showItemInFolder(path),
      getWindows: () => BrowserWindow.getAllWindows(),
      logger: fileLogger,
    });
    localPluginsIpc = pluginsIpc;
    // the service supervisor. Candidates come from the same admin scan
    // the pane uses (managed + legacy under home, project-tier per live workspace).
    serviceSupervisor = createServiceSupervisor({
      listCandidates: () =>
        listServiceCandidates({
          fs: pluginsFs,
          home: pluginsHome,
          appVersion: app.getVersion(),
          liveWorkspaces: () =>
            (manager?.listTabs() ?? [])
              .filter((tab) => tab.childOf === undefined)
              .map((tab) => tab.workspace),
          serviceConsent: async () => (await loadSettings(settingsPath, fileLogger)).settings.plugins?.serviceConsent ?? [],
          isWorkspaceTrusted: (workspace) =>
            isWorkspaceTrustedFor(
              pluginsFs,
              pluginsHome,
              workspace,
              workspaceTrustOnceFor(workspaceTrustOnceApprovals, workspace, realpathSync),
            ),
          // part 0: the same vault store MCP `${secret:}` reads; values stay in memory only.
          resolveSecrets: (names) => (vault === null ? Promise.resolve({}) : vault.getMcpSecretValues(names)),
        }),
      spawn: spawnServiceProcess,
      // Only the PATH of the discovery file crosses into the supervisor; the file itself stays unread.
      discoveryFile: () => communicationController?.discoveryFile(),
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      env: process.env,
      logger: { warn: (message, ...args) => fileLogger.warn(message, ...args) },
    });
    void (async () => {
      await wipeStaging(pluginsFs, pluginsHome).catch((error) =>
        fileLogger.warn("[plugins] staging wipe failed (continuing):", error instanceof Error ? error : undefined),
      );
      const gc = await gcStore(pluginsFs, pluginsHome).catch((error) => {
        fileLogger.warn("[plugins] store GC failed (continuing):", error instanceof Error ? error : undefined);
        return { removed: [], problems: [] };
      });
      for (const problem of gc.problems) {
        console.log(`[plugins] ${problem}`);
      }
      await legacyMcpGrandfathering({
        home: pluginsHome,
        appVersion: app.getVersion(),
        fs: pluginsFs,
        now: () => Date.now(),
        readMcpConsent: async () => {
          const current = await loadSettings(settingsPath, fileLogger);
          return current.settings.plugins?.mcpConsent;
        },
        writeMcpConsent: async (entries) => {
          await grandfatherPluginsMcpConsent(settingsPath, entries, fileLogger);
        },
      }).catch((error) =>
        fileLogger.warn("[plugins] legacy MCP grandfathering failed (continuing):", error instanceof Error ? error : undefined),
      );
      if (isOfficialChannelConfigured()) {
        pluginsScheduler = createPluginsScheduler({
          runPass: async () => ({ ...(await localPluginsIpc!.runUpdatePass()), needsApproval: [] }),
          shouldRun: () =>
            BrowserWindow.getAllWindows().length > 0 &&
            (settings?.plugins?.autoUpdateOfficial ?? false),
          logger: { warn: (message, ...args) => fileLogger.warn(message, ...args), info: (message, ...args) => console.log(message, ...args) },
        });
        pluginsScheduler.start();
      } else {
        console.log("[plugins] official channel not configured (test keys only) — periodic checks disabled");
      }
      reconcileServices();
    })();
  }

  // Profile-stats control plane (design/slice-P7.22-cut.md §2-D5 W2): mirrors
  // the skills/subagents registration exactly. `home` resolves via
  // `ANYCODE_PROFILE_HOME` ONLY under the same dev/automation double gate as
  // `ANYCODE_SUBAGENTS_HOME` (`resolveProfileHome` above refuses it in a
  // packaged production build), else the real homedir; there is no
  // `workspaceForTab` lever here — Profile is a user-scope-only page (D2), it
  // never resolves a per-tab project config; `reveal` injects the one
  // Electron primitive (`shell.showItemInFolder`) the handlers need, so
  // `main/profile-ipc.ts` itself stays Electron-free and unit-testable off a
  // plain deps bag.
  registerProfileIpc({
    home: () => (selfCheckProfile ?? resolveProfileHome(process.env, app.isPackaged)) ?? homedir(),
    fs: new NodeProfileFs(),
    reveal: (path) => shell.showItemInFolder(path),
    env: process.env,
  });

  // GitHub #18: Environment menu -> "Export diagnostics…" for the session the
  // person is looking at. Main builds the already-anonymised bundle for that
  // session TREE (telemetry whitelist + wire shapes), the renderer only ever
  // receives its preview, and saving goes through the native dialog as a 0600
  // file. The builder is Electron-free so its privacy properties are
  // unit-tested through the production path.
  registerDiagnosticsIpc({
    build: async (sessionId) => {
      const home = (selfCheckProfile ?? resolveProfileHome(process.env, app.isPackaged)) ?? homedir();
      const fs = new NodeProfileFs();
      const resolved = await resolveProfileDir({ home: () => home, fs, env: process.env, reveal: () => undefined });
      const hostRings = manager !== null ? await collectHostRingEntries(manager) : [];
      return buildDiagnosticsBundle({
        fs,
        telemetryDir: resolved.dir,
        sessionId,
        rings: mainDiagnosticsRing.snapshot(),
        hostRings,
        app: {
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          ...(process.versions.electron !== undefined ? { electron: process.versions.electron } : {}),
          ...(process.versions.node !== undefined ? { node: process.versions.node } : {}),
        },
      });
    },
    save: async ({ defaultFileName, content }) => {
      const options = {
        title: "Export diagnostics",
        defaultPath: join(app.getPath("downloads"), defaultFileName),
        filters: [{ name: "JSON", extensions: ["json"] }],
      };
      const parent = BrowserWindow.getFocusedWindow() ?? win;
      const result = parent !== null ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      if (result.canceled || result.filePath === undefined || result.filePath.length === 0) {
        return { saved: false };
      }
      await writeDiagnosticsFile({ writeFile, chmod }, result.filePath, content);
      return { saved: true, path: result.filePath };
    },
  });

  // (old): retention for the telemetry directory —
  // first sweep 2 min after boot, then daily. It sweeps EXACTLY the directory
  // Profile reads (resolveProfileDir inside), skips self-check runs (an
  // isolated automation profile must not delete anything), protects sessions
  // open in a tab, and never touches anything modified in the last 24 h.
  if (selfCheckProfile === undefined) {
    telemetryRetention = startTelemetryRetention({
      home: () => resolveProfileHome(process.env, app.isPackaged) ?? homedir(),
      fs: new NodeProfileFs(),
      env: process.env,
      protectedSessionIds: () => (manager?.listTabs() ?? []).map((tab) => tab.sessionId),
    });
  }

  // GitHub #19: install the explicit application menu BEFORE the first window,
  // so the renderer never boots under Electron's implicit reload-menu default.
  // Production has no reload/DevTools entries; development routes reloads
  // through the busy-turn confirmation guard.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildApplicationMenuTemplate({
        platform: process.platform,
        development: isDevelopmentBuild(),
        onReload: () => { void requestDevReload(false); },
        onForceReload: () => { void requestDevReload(true); },
        onToggleDevTools: () => { win?.webContents.toggleDevTools(); },
      }),
    ),
  );

  createWindow();
  if (selfCheckProfile !== undefined) {
    win!.webContents.on("did-fail-load", (_event, code) => console.error(`[self-check] renderer load failed (${code})`));
    win!.webContents.on("render-process-gone", (_event, details) => console.error(`[self-check] renderer exited (${details.reason})`));
    try {
      await checkBuiltinPolicyWorker(selfCheckProfile);
      const { runCodeMode } = await import("../../../../packages/core/src/codemode/runtime.js");
      const runtime = await runCodeMode("return 42;", selfCheckProfile);
      if (runtime.endReason !== "ok" || runtime.value !== "42") {
        throw new Error(`Self-check code-mode-runtime failed: ${runtime.error?.message ?? runtime.endReason}`);
      }
      await runSelfCheck(win!, selfCheckProfile, process.platform === "linux" && process.argv.includes("--self-check-allow-unavailable-capture"));
      await checkReloadProtection(win!, Menu.getApplicationMenu(), process.platform);
      console.log(`ANYCODE_SELF_CHECK ${JSON.stringify({ ok: true, packaged: app.isPackaged, profile: selfCheckProfile, checks: ["builtin-policy-worker", "code-mode-runtime", "renderer", "preload", "settings-ipc", "first-run-choices", "engine-panes", "api-required-fields", "settings-escape", "settings-panes", "reload-shortcuts"] })}`);
      await shutdownEverything();
      app.exit(0);
    } catch (error) {
      console.error(`ANYCODE_SELF_CHECK ${JSON.stringify({ ok: false, packaged: app.isPackaged, profile: selfCheckProfile, error: error instanceof Error ? error.message : "Self-check failed" })}`);
      await shutdownEverything();
      app.exit(1);
    }
    return;
  }

  // Auto-updater (design/slice-2.6-cut.md §6; W15 adds the auto-check
  // schedule + darwin honest-manual-path): additive register — gated
  // internally on app.isPackaged, so a dev run never touches autoUpdater.
  // `platform`/`openExternal` drive defect 2 (darwin has no
  // Developer ID yet, so Squirrel.Mac would reject a downloaded update —
  // `openReleasesPage()` opens the fixed GitHub Releases URL instead).
  updaterController = registerUpdater({
    autoUpdater,
    isPackaged: app.isPackaged,
    getWindow: () => win,
    logger: fileLogger,
    platform: process.platform,
    openExternal: (url) => shell.openExternal(url),
    beforeNetwork: updaterBeforeNetwork,
  });
  // app-scope proxy auth for the updater (public API — verified
  // emit at electron-updater/out/AppUpdater.js ~206). Connection credentials
  // NEVER land here: the handler reads the app-scope creds captured by the
  // last updaterBeforeNetwork decision, and answers only challenges for the
  // exact configured proxy host/port.
  // Reads the CURRENT auth state on every challenge — never captured at boot.
  autoUpdater.on("login", (authInfo, callback) => {
    const handler = makeUpdaterLoginHandler(() => updaterProxyCreds);
    handler(authInfo as never as Parameters<typeof handler>[0], (username, password) =>
      username === undefined ? (callback as () => void)() : callback(username, password ?? ""),
    );
  });

  // Boot decision tree: explicit initial targets start a tab; a normal GUI launch
  // opens with zero tabs and no folder dialog. The parked resume id waits for the
  // readiness flip via onMutation when the provider is not configured yet.
  if (providerReady && (parkedResumeId !== undefined || resolveWorkspaceFromEnv() !== undefined)) {
    await startInitialTab({ onNoWorkspace: "stay", deliverNow: false, promptForWorkspace: false });
  } else {
    console.log("[main] opening window with zero tabs");
  }

  // the Sessions API is enabled from Settings (no env var needed).
  // The live controller applies the saved block now; ANYCODE_COMMUNICATION_CONFIG
  // still wins inside it. Changes apply immediately through the IPC; a hand edit of
  // settings.json is picked up at the next launch. A failed start never blocks boot.
  if (communicationController !== null) {
    const controller = communicationController;
    if (communicationAgentProjects !== null) {
      const projects = communicationAgentProjects;
      await migrateAllowedFolders({
        markerFile: join(app.getPath("userData"), "communication-workspaces-migrated.json"),
        workspaces: settings?.communication?.workspaces ?? [],
        settingsLoaded: settings !== null && !settingsLoadFailed,
        exposedSessionIds: () => {
          try {
            const raw = JSON.parse(readFileSync(join(app.getPath("userData"), "communication-sessions.json"), "utf8")) as Record<string, unknown>;
            return Object.entries(raw).filter(([, on]) => on === true).map(([id]) => id);
          } catch { return []; }
        },
        // The same canonical project a tab opens with: the session's projectRoot
        // (else its workspace). A child session resolves through its root session;
        // when the chain is broken the child's own recorded folders are used.
        resolveSession: async (sessionId) => {
          if (persistence === null) return null;
          const first = await persistence.getSessionById(sessionId);
          if (first === null) return null;
          let row = first;
          for (let depth = 0; row.parentSessionId !== undefined && depth < 32; depth += 1) {
            const parent = await persistence.getSessionById(row.parentSessionId);
            if (parent === null) { row = first; break; }
            row = parent;
          }
          return canonicalWorkspace(row.projectRoot ?? row.workspace);
        },
        // A listed folder that is a session's worktree maps to that session's project root.
        resolveFolder: async (folder) => {
          const canonical = canonicalWorkspace(folder);
          const rows = (await persistence?.listSessionsForMaintenance()) ?? [];
          const owner = rows.find((row) => row.worktree !== undefined && row.projectRoot !== undefined &&
            (canonicalWorkspace(row.workspace) === canonical || canonicalWorkspace(row.worktree.path) === canonical));
          return owner?.projectRoot !== undefined ? canonicalWorkspace(owner.projectRoot) : canonical;
        },
        projects,
        warn: (message) => console.warn(`[main] ${message}`),
      }).catch(() => console.warn("[main] Sessions API folder migration skipped"));
    }
    await controller.apply(applyInputFromBlock(settings?.communication));
    // the first Sessions-API state is known now — services may start with it.
    reconcileServices();
  }

  // Dev-only automation channel: the compile-time gate is false in a release
  // build, so Rollup removes this dynamic import and its server chunk. The
  // runtime env/unpackaged checks remain defense in depth for `electron-vite
  // dev`. A bind failure must not take down the GUI, so it is logged, not thrown.
  const automationManager = manager;
  if (__ANYCODE_DEV_AUTOMATION__ && process.env.ANYCODE_AUTOMATION === "1" && !app.isPackaged && automationManager !== null) {
    try {
      const { startAutomationServer } = await import("./automation/server.js");
      await startAutomationServer({
        getWindow: () => win,
        manager: automationManager,
        app,
        // W10 (W13 live-dogfood finding): same source `registerTabIpc`'s
        // `handleCreate` pins a real "new" tab from — without this, every
        // automation-created tab silently spawned unpinned regardless of the
        // active connection.
        activeConnectionId: () => settings?.provider.activeConnectionId,
        // Preview probes/driver (night-track wave-1 cut §2.8, 96-E): the SAME
        // PreviewHost handle constructed above — a model-free smoke of 96-A's
        // open/console/screenshot ops over the automation channel.
        previewHost,
        // M5 (CUT.md M5 scope item 3): the SAME `MdDocDeps` bag
        // `registerMdDocIpc` above uses — the dev-only navigate route drives
        // `navigateMdDoc` directly over it (main-side chain only; the
        // renderer-side MdLink click behavior stays unit-covered).
        mdDocDeps,
        // S2d D1 (CUT-S2 §2.4/§4.1 additive `/child-runs`): the SAME
        // persistence adapter opened at boot — absent, `/child-runs` degrades
        // to `{ok:false, error:"persistence unavailable"}` rather than throwing.
        persistence: persistence ?? undefined,
      });
    } catch (error) {
      console.error("[main] automation server failed to start", error);
    }
  }
});

app.on("window-all-closed", () => {
  // Single-window MVP (design §11): closing the window quits the app on every
  // platform, routing through before-quit so the hosts shut down gracefully.
  app.quit();
});

/**
 * Every child this process owns dies BEFORE Electron exits — tab hosts and
 * Codex onboarding children alike (W2-review Critical: the latter were owned by
 * nothing, and being `detached`, survived quit; a login held its group for up to
 * five minutes). The two teardowns are independent, so they run concurrently and
 * are both awaited; persistence closes last, once every host has drained its
 * write-behind queue.
 */
async function shutdownEverything(): Promise<void> {
  // stop the retention timers first — synchronous, ahead of the
  // awaited teardown below, so no sweep can start mid-shutdown.
  telemetryRetention?.stop();
  telemetryRetention = null;
  // S1-B: cancel the plugins update scheduler's armed check.
  pluginsScheduler?.stop();
  pluginsScheduler = undefined;
  // stop every plugin service (tree kill, 5 s hard deadline) before the hosts go.
  const activeServices = serviceSupervisor;
  serviceSupervisor = undefined;
  await activeServices?.stopAll();
  const activeManager = manager;
  const activePersistence = persistence;
  const activeOnboarding = codexOnboarding;
  // SLICE-CC A3 (cut §1.2): mirrors `activeOnboarding` above.
  const activeClaudeOnboarding = claudeOnboarding;
  // W15: clear the armed auto-check timer, if any — synchronous,
  // ahead of the awaited teardown below (nothing here depends on it).
  updaterController?.stop();
  // stop the periodic manifest-refresh schedule — synchronous,
  // ahead of the awaited teardown below.
  codexManifestRefreshSchedule?.stop();
  codexManifestRefreshSchedule = null;
  // Preview windows (cut §2.5): synchronous destroy, no write-behind queue to
  // drain — closed ahead of the awaited teardown below, same as the updater.
  previewHost?.closeAll();
  // cross-review F3: every relay THIS process minted dies with
  // it. The relays answer on 127.0.0.1 with the upstream credential attached
  // to every hop — a listener that outlived the app (until the OS reaped the
  // process) had no owner and no path to teardown. Idempotent, so the
  // `will-quit` backstop below can repeat it for a quit that never routed
  // through `before-quit`.
  closeProxyRelay();
  // follow-up: flush the quota persister's pending trailing
  // values (a coalesced observation up to 29 s fresher than what is on disk)
  // BEFORE the hosts/persistence finish tearing down — after quit there is
  // no timer left to fire. Bounded to ~200 ms internally
  // (QUOTA_QUIT_FLUSH_BUDGET_MS) and best-effort: a timeout, a read-only
  // file, or a write error just drops the observation and lets the teardown
  // proceed, so quit can never hang on it. Only the flush's own budget
  // bounds it — settings writes are single-digit ms in practice.
  if (settingsPathForQuitFlush !== null) {
    await flushPendingConnectionQuota({ settingsPath: settingsPathForQuitFlush, logger: fileLogger }).catch(
      (error) => {
        console.error("[main] quit flush of pending connection quota failed", error);
      },
    );
  }
  await communicationController?.dispose().catch(() => { console.error("[main] communication shutdown failed"); });
  await Promise.allSettled([
    activeManager !== null && activeManager.count() > 0 ? activeManager.shutdownAllTabHosts() : Promise.resolve(),
    activeOnboarding?.shutdown() ?? Promise.resolve(),
    activeClaudeOnboarding?.shutdown() ?? Promise.resolve(),
  ]);
  await activePersistence?.close();
}

app.on("before-quit", (event) => {
  if (quitting) {
    // Second pass after the teardown resolved: let the quit proceed.
    return;
  }
  quitting = true;
  event.preventDefault();
  void shutdownEverything().finally(() => app.quit());
});

/**
 * Backstop for a quit that never routed through `before-quit` (or one whose
 * teardown was interrupted): `will-quit` is the last event that can still hold
 * the app open. Idempotent — after a completed `before-quit` pass every child is
 * already gone and `closeAllCodexChildren()` finds an empty registry, so this
 * costs a microtask on the normal path.
 */
app.on("will-quit", () => {
  // Backstop alongside the codex-children one below (cut §2.5): idempotent,
  // so a completed `before-quit`/window-closed pass finds nothing to do here.
  previewHost?.closeAll();
  // cross-review F3: same idempotence argument for the proxy
  // relays — the `shutdownEverything` pass already closed them; a quit that
  // skipped that pass still must not leave a credential-forwarding listener
  // to the OS's process reaper.
  closeProxyRelay();
});
app.on("will-quit", (event) => {
  if (liveCodexChildCount() === 0) return;
  event.preventDefault();
  void closeAllCodexChildren().finally(() => app.quit());
});
