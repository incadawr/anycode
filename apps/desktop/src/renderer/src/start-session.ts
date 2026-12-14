import { SLASH_COMMANDS, unknownSlashCommandNotice } from "./slash-menu.js";
import { slashPathRootNames } from "./slash-path-roots.js";
import { resolveProfileRoles } from "../../shared/role-profiles.js";
/**
 * New Session draft submission (slice P7.12 §4.3): the single shared
 * implementation behind both the start screen's Send button and the
 * automation facade's `startScreenSubmit` (W2) — no second path.
 *
 * Flow: read the draft off `tabsStore` -> guard (no draft / no workspace /
 * empty prompt) -> `createTab({kind:"new", workspace})` (reuses the existing
 * GUI-P1 dialog-skip branch, tab-ipc.ts) -> on success, seed the tabs-store
 * row + focus it (mirrors App.tsx's `handleTabCreated`, idempotent against the
 * port-delivery race), queue the draft's prompt for dispatch on `host_ready`
 * (tab-registry.ts's `queueInitialPrompt`), then discard the draft. On
 * refusal (`{ok:false}` from `handleCreateTabResult`, including `already_open`
 * focus, or a rejected `createTab` IPC call), the draft is left untouched
 * (§3-D8) so the user can retry.
 */
import { handleCreateTabResult } from "./components/SessionPicker.js";
import { tabRegistry, type TabRegistry } from "./tab-registry.js";
import { useTabsStore, type TabsStoreApi } from "./tabs-store.js";
import { claudeDraftModelChoices, resolveClaudeDraftModel } from "./claude-draft-models.js";
import type { EngineModelChoice } from "../../shared/protocol.js";
import { decideCodexDraftModel } from "./codex-draft-model.js";
import { needsRolePicker, resolveStartOrchestrate } from "./orchestrate-start.js";
import { useSettingsStore } from "./settings-store.js";
import type { CreateTabRequest, CreateTabResult } from "../../shared/tabs.js";
import type { SessionDraft } from "./tabs-store.js";

export type StartSubmitResult = { ok: true; tabId: string } | { ok: false; message: string };

/**
 * How one start-composer send is submitted.
 * - `skipRoleGate` — the first-run dialog's Skip: proceed with the built-in
 *   defaults instead of refusing for unconfigured roles. Every other send
 *   keeps the shared first-run gate.
 */
export interface StartSubmitOptions {
  skipRoleGate?: boolean;
}

export interface StartSubmitDeps {
  /** Default: `window.anycode.createTab`. */
  createTab(req: CreateTabRequest): Promise<CreateTabResult>;
  /** Default: the app's singleton `tabRegistry`. */
  registry: Pick<TabRegistry, "queueInitialPrompt">;
  /** Default: the app's singleton `useTabsStore`. */
  tabsStore: TabsStoreApi;
  /**
   * Default: the settings snapshot's `roles` is present. An orchestrating send
   * refuses while this is false — the RolePickerDialog (StartScreen) is what
   * writes roles, so every caller (the Send button and the automation facade)
   * meets the same first-run gate.
   */
  rolesConfigured?(projectRoot: string): boolean;
}

function defaultStartSubmitDeps(): StartSubmitDeps {
  return {
    createTab: (req) => window.anycode.createTab(req),
    registry: tabRegistry,
    tabsStore: useTabsStore,
  };
}

/** Whether the settings snapshot already carries orchestration roles (the RolePickerDialog's first-run output). */
function settingsHaveRoles(projectRoot: string): boolean {
  return !needsRolePicker(resolveProfileRoles(useSettingsStore.getState().snapshot?.settings ?? {}, projectRoot));
}

/**
 * Keeps the historical Core create payload byte-for-byte additive apart from
 * the cut-1 stage A `connectionId` pick below. For a non-core draft (Claude or
 * Codex), also forwards the draft's own model/preset/profile picks; a Claude
 * model is first resolved against the live `claudeModels` catalog. (W3 join:
 * main/tabs.ts's argv forwarding and the StartScreen pickers both already
 * existed — this is the missing wire between them). All are opaque
 * ids; omitted entirely when never explicitly picked, so the host (or main's
 * registry) applies its own default rather than receiving a stale/invalid id.
 */
export function createStartTabRequest(
  draft: Pick<SessionDraft, "workspace" | "engine" | "model" | "enginePreset" | "codexProfileId" | "connectionId">,
  codexEngineModel: string | null,
  claudeModels: readonly EngineModelChoice[] = [],
): CreateTabRequest {
  if (draft.workspace === null) {
    throw new Error("A workspace is required to create a tab");
  }
  if (draft.engine === "core") {
    return {
      kind: "new",
      workspace: draft.workspace,
      // cut-1 stage A: the New Session model picker's cross-connection
      // pick. Absent ⇒ main falls back to the active connection, unchanged.
      ...(draft.connectionId !== undefined ? { connectionId: draft.connectionId } : {}),
    };
  }
  if (draft.engine === "acp") return { kind: "new", workspace: draft.workspace, engine: "acp", acpProfileId: "opencode" };
  const claudeModel = resolveClaudeDraftModel(draft.model, claudeModels);
  return {
    kind: "new",
    workspace: draft.workspace,
    engine: draft.engine,
    ...(draft.engine === "codex"
      ? (codexEngineModel !== null ? { engineModel: codexEngineModel } : {})
      : claudeModel ? { engineModel: claudeModel } : {}),
    ...(draft.enginePreset !== undefined ? { enginePreset: draft.enginePreset } : {}),
    ...(draft.codexProfileId !== undefined ? { codexProfileId: draft.codexProfileId } : {}),
  };
}

export async function submitStartDraft(
  deps: StartSubmitDeps = defaultStartSubmitDeps(),
  options: StartSubmitOptions = {},
): Promise<StartSubmitResult> {
  const draft = deps.tabsStore.getState().draft;
  if (draft === null) {
    return { ok: false, message: "No draft to submit." };
  }
  const { workspace, prompt, model, mode, engine, images } = draft;
  const { claudeModels, claudeConfiguredModel } = deps.tabsStore.getState();
  let engineEffort = draft.engineEffort;
  if (engine === "claude" && engineEffort !== undefined) {
    const selected = resolveClaudeDraftModel(model, claudeModels);
    const choices = claudeDraftModelChoices(claudeModels, claudeConfiguredModel);
    if (!choices.find(choice => choice.id === selected)?.efforts?.includes(engineEffort)) engineEffort = undefined;
  }
  if (workspace === null) {
    return { ok: false, message: "Choose a project first." };
  }
  if (engine === "acp" && (images?.length ?? 0) > 0) return { ok: false, message: "OpenCode supports text only. Remove attachments before starting." };
  if (SLASH_COMMANDS.some((command) => prompt.trim() === `/${command.id}`) && prompt.trim() !== "/orchestrate") {
    return { ok: false, message: "Wait for this session to connect before running a command." };
  }
  // A slash-shaped draft that names NO command is answered locally, exactly as
  // the live composer does: creating a session and spending a model turn on
  // "I don't recognize /foo" is not a send. Core engine only — Codex and Claude
  // drafts keep their own slash surfaces. Paths (`/tmp`, `/usr/local/bin/node`)
  // are not commands and still go through.
  const unknownSlash = engine === "core"
    ? unknownSlashCommandNotice(prompt, { pathRoots: slashPathRootNames() })
    : null;
  if (unknownSlash !== null) {
    return { ok: false, message: unknownSlash };
  }
  // `/orchestrate <task>` (orchestrate-start.ts) turns orchestrate on for this
  // send and sends only the task as the first message.
  const claudeEnabled = deps.tabsStore.getState().claudeOrchestrateEnabled;
  const plan = resolveStartOrchestrate(engine, draft.orchestrate, prompt, claudeEnabled);
  if (plan.bareSlash || prompt.trim() === "/orchestrate") {
    return { ok: false, message: "Type a task after /orchestrate." };
  }
  if (plan.orchestrate && (images?.length ?? 0) > 0) {
    return { ok: false, message: "Remove attachments before using /orchestrate. Your draft has been kept." };
  }
  if (plan.text.trim() === "") {
    return { ok: false, message: "Type a message to send." };
  }
  const rolesConfigured = deps.rolesConfigured ?? settingsHaveRoles;
  if (options.skipRoleGate !== true && plan.orchestrate && !rolesConfigured(workspace)) {
    return { ok: false, message: "Set up orchestration roles first." };
  }
  // decide the Codex draft model BEFORE creating anything — a
  // stale/unavailable pick refuses visibly through the same {ok:false}
  // channel every other refusal uses (guardedSubmit toasts it; the
  // automation facade returns it), never a silent server-default launch.
  const codexDecision = engine === "codex"
    ? decideCodexDraftModel(model, deps.tabsStore.getState().codexModels)
    : undefined;
  if (codexDecision !== undefined && codexDecision.kind === "refuse") {
    return { ok: false, message: codexDecision.message };
  }

  let result: CreateTabResult;
  try {
    result = await deps.createTab(createStartTabRequest(draft, codexDecision?.kind === "send" ? codexDecision.id : null, claudeModels));
  } catch (error: unknown) {
    console.warn("[start-session] createTab rejected", error);
    return { ok: false, message: "Failed to create the task." };
  }
  let createdTabId: string | null = null;
  const failure = handleCreateTabResult(
    result,
    {
      onTabCreated: ({ tabId, workspace: tabWorkspace }) => {
        createdTabId = tabId;
        deps.tabsStore.getState().addTab({ tabId, workspace: tabWorkspace });
        deps.tabsStore.getState().setActiveTab(tabId);
      },
      onFocusTab: (tabId) => {
        deps.tabsStore.getState().setActiveTab(tabId);
      },
    },
    { engine },
  );

  if (failure !== null || createdTabId === null) {
    return { ok: false, message: failure ?? "Failed to create the task." };
  }

  // Codex/Claude own model and approval policy natively (the model already
  // rode `engineModel` on the CreateTabRequest spawn above) — do not emit
  // AnyCode's first-turn model/mode controls for an external engine. Effort
  // is the opposite split: it has NO spawn-time channel at all, so it rides
  // `queueInitialPrompt` for every engine — but through the message that
  // engine actually speaks. A non-core draft's pick goes out as
  // `set_engine_effort`; host/session.ts fires that case only
  // through the engineSettings seam core never wires), a Core draft's as
  // `set_reasoning_effort` (the New Session picker now offers the
  // effort level of whatever model it is about to start, from that model's
  // own declared vocabulary). Images ride `queueInitialPrompt` for every
  // engine alike — there is no spawn-time attachment channel for any of them.
  if (engine === "core") {
    // The registry sends orchestration intent atomically with the first message.
    deps.registry.queueInitialPrompt(
      createdTabId,
      plan.text,
      model ?? undefined,
      mode,
      undefined,
      images,
      engineEffort,
      plan.orchestrate,
    );
  } else {
    if (plan.orchestrate) {
      deps.registry.queueInitialPrompt(createdTabId, plan.text, undefined, undefined, engineEffort, images, undefined, true);
    } else {
      deps.registry.queueInitialPrompt(createdTabId, plan.text, undefined, undefined, engineEffort, images);
    }
  }
  deps.tabsStore.getState().discardDraft();
  return { ok: true, tabId: createdTabId };
}
