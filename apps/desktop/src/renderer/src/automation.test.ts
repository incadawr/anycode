/**
 * automation.ts tests (design/build/design/phase-2-smoke-channel.md §3.2,
 * task S2 criterion). Same isolation discipline as tab-registry.test.ts: a
 * fresh `createTabsStore()`/`createTabRegistry()` pair per test, fake
 * MessagePorts to drive tabs to `ready`, and a stub `AnycodeBridge` in place
 * of `window.anycode` — `createAutomationFacade` takes all three as
 * parameters, so none of this needs a DOM/jsdom or a real Electron preload.
 *
 * Covers: snapshot is an exact JSON-projection of the live stores (all
 * `TabStateSnapshot` fields, tail cap); sendPrompt's busy/not-ready guards and
 * its ready-path appendUserText+send with one shared requestId;
 * respondPermission's no-pending/wrong-requestId fail-closed paths (zero
 * sends); setMode's guards + invalid-mode rejection; stop/selectTab's
 * unknown-tab guards; resumeSession/closeTab/listSessions passthrough to the
 * `AnycodeBridge`, including closeTab's dispose-on-success mirroring of
 * App.tsx's handleCloseTab. Every message the facade actually sends is also

 * a facade guard may drift, but it can never produce a message the host's
 * own fail-closed validation would reject).
 */
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { useDockStore } from "./dock/dock-store.js";
import type { GitBranchInfo, GitCommitInfo } from "@anycode/core";
import { COMPOSER_IMAGE_MAX_BYTES, COMPOSER_IMAGE_MAX_PER_MESSAGE } from "./components/Composer.js";
import {
  createAutomationFacade,
  derivePendingForGitCommand,
  snapshotTranscript,
  type AnycodeBridge,
  type TranscriptDom,
  type TodoPanelDom,
  type StartScreenDom,
  type ModelPillDom,
  type SettingsDom,
  type CtxPopoverDom,
  type AgentCardDom,
  type McpPaneDom,
  type SkillsPaneDom,
  type ScopeDom,
  type SkillsPaneImportCandidateState,
  type SkillsPaneRowState,
  type SubagentsPaneDom,
  type SubagentsPaneRowState,
  type ProfilePaneDom,
  type ProfilePaneTileState,
  type ProfilePaneToolState,
  type ProfilePaneModelRow,
  type ProfilePaneRefreshResult,
  type VisionPaneDom,
  type VisionPaneConnectionOption,
  type SettingsLayoutDom,
  type LspPanelDom,
  type HooksPanelDom,
  type TranscriptBlockDom,
  type TryAgainButtonDom,
  type WorkflowStepsDom,
  type WorkflowStepsDomState,
  type WorkflowMapDom,
  type WorkflowMapDomState,
  type WorkflowTicksDom,
  type ProviderPaneDom,
  type ProviderConnectionRowView,
  type ProviderDrawerDomState,
  type CodexPaneBinaryState,
  type CodexPaneRowState,
  type CodexProfileChipOptionState,
  type CodexImportRolloutRowDomFacts,
  type BinaryTrustDialogDom,
  type BinaryTrustDialogState,
  type TrustedBinariesSectionDom,
  type ComposerSlashDom,
  type ComposerQueueState,
  type SidebarDom,
  type SidebarGroupDomFacts,
  installReplayHotkeys,
  type ReplayHotkeyTarget,
  type ReplayKeyEvent,
  type ChildCloseDom,
  type ChildSplitDom,
  type DockDom,
  realModelPillDom,
} from "./automation.js";
import {
  createReplayStore,
  DEFAULT_REPLAY_PARAMS,
  isReplaySurface,
  type ReplayFocus,
  type ReplayStoreApi,
  type ReplayTimer,
} from "./replay.js";
import { dispatchTryAgain } from "./App.js";
import { ruleRemoveAriaLabel } from "./components/PermissionsEditor.js";
import type { GitDestructiveIntent, RetryOffer, TranscriptBlock } from "./store.js";
import { createTabRegistry, type TabRegistry } from "./tab-registry.js";
import { createTabsStore, type TabsStoreApi } from "./tabs-store.js";
import { childLayoutStore, createChildLayoutStore, type ChildLayoutStoreApi } from "./child-layout.js";
import { createSettingsStore, type SettingsStoreApi } from "./settings-store.js";
import type { GitCommand, HostToUiMessage, WireCheckpointMeta, WireEnvStatus, WireGitStatus, WireHistoryItem } from "../../shared/protocol.js";
import { uiToHostMessageSchema } from "../../shared/protocol.js";
import type { CreateTabResult, CloseTabResult, SessionSummary } from "../../shared/tabs.js";
import type { AlwaysAllowRule, SettingsSnapshot } from "../../shared/settings.js";
import { providerV2 } from "../../shared/provider-v2-fixture.js";

/** Minimal MessagePort double (same shape as tab-registry.test.ts's). */
class FakeMessagePort {
  onmessage: ((event: MessageEvent<HostToUiMessage>) => void) | null = null;
  sent: unknown[] = [];

  addEventListener(): void {}
  removeEventListener(): void {}

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  emit(message: HostToUiMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<HostToUiMessage>);
  }
}

function asPort(fake: FakeMessagePort): MessagePort {
  return fake as unknown as MessagePort;
}

/** Same helper as tab-registry.test.ts: mode is always "build" — tests that need a different starting mode set it via `set_mode` afterward. */
const HOST_READY = (workspace: string, sessionId: string): HostToUiMessage => ({
  type: "host_ready",
  workspace,
  mode: "build",
  model: "m1",
  sessionId,
});

/**
 * a NON-core (`codex`) handshake. The engine projection is what
 * keeps the pill's between-turns gate — the core engine (no `engine` block,
 * see `HOST_READY` above) now accepts a mid-turn model/effort pick instead.
 */
const FOREIGN_READY = (workspace: string, sessionId: string): HostToUiMessage => ({
  type: "host_ready",
  workspace,
  mode: "build",
  model: "m1",
  sessionId,
  engine: {
    id: "codex",
    capabilities: {
      supportsCorePermissions: false,
      supportsRewind: false,
      supportsWorkflow: false,
      supportsGitMutations: false,
      supportsContextUsage: true,
      supportsContextBreakdown: false,
      supportsInteractiveApprovals: true,
      costAccounting: false,
      supportsModelSelection: true,
      supportsReasoningEffort: true,
      supportsImages: false,
      supportsTasks: false,
      supportsFileSnapshots: false,
      supportsManualCompact: false,
    },
    model: { current: "gpt-5.2-codex", available: [{ id: "gpt-5.2-codex" }] },
    permissions: { presets: [{ id: "ask", label: "Ask", description: "" }], activePresetId: "ask" },
  },
});

function stubBridge(overrides: Partial<AnycodeBridge> = {}): AnycodeBridge {
  return {
    createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: true, tabId: "resumed-tab", workspace: "/ws" })),
    closeTab: vi.fn(async (): Promise<CloseTabResult> => ({ ok: true })),
    listSessions: vi.fn(async (): Promise<SessionSummary[]> => []),
    ...overrides,
  };
}

/**
 * A fake `ScopeDom` for the Settings scope bar (ScopeSwitcher): reads as the
 * selection id a real trigger carries (`"user"` or an opaque workspace id),
 * and the pick methods flip it exactly like the real bar's commit — the user
 * option always exists, a workspace pick succeeds only when `workspaces`
 * lists THAT id (mirroring the real menu, which renders only the folder
 * options main reports and refuses an unrendered pick).
 */
function fakeScopeDom(
  overrides: { selection?: string | null; workspaces?: string[] } = {},
): ScopeDom {
  const workspaces = overrides.workspaces ?? [];
  let selection = overrides.selection === undefined ? "user" : overrides.selection;
  return {
    state: () => ({ selection, label: null, count: null }),
    pickUser: vi.fn(async () => {
      selection = "user";
      return true;
    }),
    pickWorkspace: vi.fn(async (workspaceId: string) => {
      if (!workspaces.includes(workspaceId)) {
        return false;
      }
      selection = workspaceId;
      return true;
    }),
  };
}

/**
 * Stubs `window.anycode.scopeWorkspaces.list` — the same list source the real
 * Settings bar renders from, which `scope:"project"` resolves the ACTIVE
 * tab's option against (`entry.tabIds`). Plain-node context: `window` does
 * not exist here unless stubbed. Pair with `try/finally vi.unstubAllGlobals()`.
 */
function stubScopeWorkspaceList(entries: Array<{ id: string; tabIds: string[] }>): void {
  vi.stubGlobal("window", {
    anycode: {
      scopeWorkspaces: {
        list: vi.fn(async () => ({
          ok: true as const,
          workspaces: entries.map((entry) => ({ exists: true, name: "alpha", displayPath: "~/work/alpha", ...entry }) as never),
        })),
      },
    },
  });
}

/** Builds a fresh registry/tabsStore pair and registers+readies one tab. Returns everything a test needs to drive it further. */
function setupReadyTab(tabId = "tab-a", workspace = "/ws/a", sessionId = "sess-a") {
  const tabsStore: TabsStoreApi = createTabsStore();
  const registry: TabRegistry = createTabRegistry(tabsStore);
  const port = new FakeMessagePort();
  registry.registerPort(tabId, workspace, asPort(port));
  port.emit(HOST_READY(workspace, sessionId));
  return { tabsStore, registry, port, tabId };
}

/** A minimal live-repo WireGitStatus so the pill renders and the git surface is reachable. */
function gitStatus(overrides: Partial<WireGitStatus> = {}): WireGitStatus {
  return {
    head: { branch: "main", detached: false, sha: "abc1234", ahead: null, behind: null },
    staged: [],
    unstaged: [{ path: "a.txt", kind: "modified" }],
    untracked: ["u.txt"],
    dirtyCount: 2,
    filesTruncated: false,
    ...overrides,
  };
}

/**
 * setupReadyTab + a first `git_status` (status null => "not a repo"), so the
 * pill is live and the git surface is reachable — exactly the render gate the
 * facade's `git_unavailable` guard mirrors (GitPill `:60-62`).
 */
function setupGitReadyTab(status: WireGitStatus | null = gitStatus()) {
  const fixture = setupReadyTab();
  fixture.port.emit({ type: "git_status", status });
  return fixture;
}

/** Everything the facade posts to the host EXCEPT the `ui_ready` handshake. */
function gitSends(port: FakeMessagePort): unknown[] {
  return port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
}

/** Recursively asserts no value in `git` is a function (JSON-safety, design §6#3). */
function assertNoFunctions(value: unknown, path = "git"): void {
  expect(typeof value, `${path} must not be a function`).not.toBe("function");
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      assertNoFunctions(child, `${path}.${key}`);
    }
  }
}

describe("automation facade — snapshot", () => {
  it("projects tabs/activeTabId + an exact field-for-field TabStateSnapshot per tab", () => {
    const { tabsStore, registry, tabId } = setupReadyTab();
    const bridge = stubBridge();
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    const snap = facade.snapshot();

    expect(snap.tabs).toEqual(tabsStore.getState().tabs);
    expect(snap.activeTabId).toBe(tabsStore.getState().activeTabId);
    expect(snap.hiddenWorkspaces).toEqual(tabsStore.getState().hiddenWorkspaces);
    const state = registry.getStore(tabId)!.getState();
    expect(snap.states[tabId]).toEqual({
      connection: state.connection,
      workspace: state.workspace,
      model: state.model,
      mode: state.mode,
      // §3.7 (part B): the tab-level orchestrate flag.
      orchestrateActive: state.orchestrateActive,
      turn: state.turn,
      transcript: state.transcript,
      permission: state.permission,
      notice: state.notice,
      contextUsage: state.contextUsage,
      lastFatal: state.lastFatal,
      git: state.git,
      envStatus: state.envStatus,
      promptQueue: state.promptQueue.map((item) => ({ id: item.id, text: item.text, imageCount: item.images.length })),
      queuePaused: state.queuePaused,
      retryOffer: null,
    });
  });

  it("engine is undefined for a core session (host_ready carries no engine field)", () => {
    const { tabsStore, registry, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.snapshot().states[tabId]?.engine).toBeUndefined();
  });

  it("projects engine metadata (id/model/activePresetId) for a non-core session (codex-fixes, cut §3.7)", () => {
    const { tabsStore, registry, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    port.emit({
      type: "host_ready",
      workspace: "/ws/a",
      mode: "build",
      model: "m1",
      sessionId: "sess-a",
      engine: {
        id: "codex",
        capabilities: {
          supportsCorePermissions: false,
          supportsRewind: false,
          supportsWorkflow: false,
          supportsGitMutations: false,
          supportsContextUsage: true,
          supportsContextBreakdown: false,
          supportsInteractiveApprovals: true,
          costAccounting: false,
          supportsModelSelection: false,
          supportsReasoningEffort: false,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
        model: { current: "gpt-5.2-codex", available: [{ id: "gpt-5.2-codex" }] },
        permissions: { presets: [{ id: "ask", label: "Ask", description: "" }], activePresetId: "ask" },
      },
    });

    expect(facade.snapshot().states[tabId]?.engine).toEqual({ id: "codex", model: "gpt-5.2-codex", activePresetId: "ask" });
  });

  it("reflects a live env_status push with no mirrored/stale copy", () => {
    const { tabsStore, registry, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.snapshot().states[tabId]?.envStatus).toBeNull();

    const status: WireEnvStatus = {
      telemetry: { filePath: "/tmp/sess.jsonl", written: 3, dropped: 0 },
      repoMap: { fileCount: 10, includedCount: 8, truncated: false, maxTokens: 2000 },
    };
    port.emit({ type: "env_status", status });

    expect(facade.snapshot().states[tabId]?.envStatus).toEqual(status);
  });

  it("projects a live retry offer as {loopEndBlockId, text, imageCount} — same attachment-stripping discipline as promptQueue (W8)", () => {
    const { tabsStore, registry, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const image = { name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png" as const, data: "AA==" } };
    const offer: RetryOffer = { loopEndBlockId: "loop_end:t1", text: "hello", images: [image] };

    registry.getStore(tabId)!.setState({ retry: offer });

    expect(facade.snapshot().states[tabId]?.retryOffer).toEqual({
      loopEndBlockId: "loop_end:t1",
      text: "hello",
      imageCount: 1,
    });
  });

  it("reflects live transcript content (agent_event tool_call) with no mirrored/stale copy", () => {
    const { tabsStore, registry, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });
    port.emit({
      type: "agent_event",
      turnId: "t1",
      event: { type: "tool_call", toolCall: { id: "tc1", name: "Bash", input: { command: "ls" } } },
    });

    const snap = facade.snapshot();
    expect(snap.states[tabId]?.transcript).toEqual([
      {
        kind: "tool_call",
        id: "tc1",
        toolCallId: "tc1",
        toolName: "Bash",
        input: { command: "ls" },
        status: "proposed",
        modelText: null,
        snapshots: { before: null, after: null },
        subagent: null,
        workflow: null,
      },
    ]);
  });

  it("caps transcript to the last N blocks when transcriptTail is given", () => {
    const { tabsStore, registry, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    port.emit({ type: "turn_started", requestId: "r1", turnId: "t1" });
    for (let i = 0; i < 5; i += 1) {
      port.emit({
        type: "agent_event",
        turnId: "t1",
        event: { type: "tool_call", toolCall: { id: `tc${i}`, name: "Bash", input: {} } },
      });
    }

    const full = facade.snapshot();
    expect(full.states[tabId]?.transcript).toHaveLength(5);

    const tailed = facade.snapshot(2);
    const tail = tailed.states[tabId]?.transcript ?? [];
    expect(tail).toHaveLength(2);
    expect(tail.map((b) => (b.kind === "tool_call" ? b.toolCallId : null))).toEqual(["tc3", "tc4"]);
  });
});

describe("automation facade — sendPrompt", () => {
  it("rejects with not_ready when the tab's connection isn't ready, sending nothing", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); // never emits host_ready -> stays awaiting_host_ready
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt("tab-a", "hello");

    expect(result).toEqual({ ok: false, reason: "not_ready" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]); // only the handshake, no user_message
  });

  it("rejects with busy while a turn is running, sending nothing", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt(tabId, "hello");

    expect(result).toEqual({ ok: false, reason: "busy" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("rejects with unknown_tab for a tabId the registry has never seen", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.sendPrompt("ghost", "hi")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("on ready+idle: appends the user_text block AND sends user_message with the SAME requestId, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt(tabId, "hello there");

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    const transcript = registry.getStore(tabId)!.getState().transcript;
    expect(transcript).toEqual([{ kind: "user_text", id: result.requestId, text: "hello there", at: expect.any(Number) }]);

    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "user_message", requestId: result.requestId, text: "hello there" }]);
    for (const message of sentMessages) {
      expect(uiToHostMessageSchema.safeParse(message).success).toBe(true);
    }
  });
});

describe("automation facade — sendPrompt with images (live-smoke facade)", () => {
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const PNG_BASE64 = PNG_HEADER.toString("base64");

  it("on a vision-capable model: sniffs the real bytes and sends the SAME wire shape a real drag-drop would (images[].{mediaType,data,sourcePath}), valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt(tabId, "why?", [{ data: PNG_BASE64, sourcePath: "/tmp/shot.png" }]);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([
      {
        type: "user_message",
        requestId: result.requestId,
        text: "why?",
        images: [{ mediaType: "image/png", data: PNG_BASE64, sourcePath: "/tmp/shot.png" }],
      },
    ]);
    for (const message of sentMessages) {
      expect(uiToHostMessageSchema.safeParse(message).success).toBe(true);
    }

    // the transcript echo carries the attachments on
    // the block (thumbnails render) — raw text, no "[1 image attached]" badge.
    const transcript = registry.getStore(tabId)!.getState().transcript;
    expect(transcript).toEqual([
      {
        kind: "user_text",
        id: result.requestId,
        text: "why?",
        images: [{ mediaType: "image/png", data: PNG_BASE64, sourcePath: "/tmp/shot.png" }],
        at: expect.any(Number),
      },
    ]);
  });

  // The load-bearing test for this whole slice: a blind model with no fallback
  // configured must refuse, through the SAME `isSendBlockedByModelImages` gate
  // Composer's own send button and tab-registry's first-turn dispatch use —
  // never a facade shortcut that could silently defeat the gate.
  it("a blind model with NO configured recognizer fallback -> {ok:false, reason:'images_unsupported'}, nothing sent (the real send-gate, not bypassed)", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });

    const result = facade.sendPrompt(tabId, "why?", [{ data: PNG_BASE64, sourcePath: "/tmp/shot.png" }]);

    expect(result).toEqual({ ok: false, reason: "images_unsupported" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
  });

  it("a blind model WITH a configured recognizer fallback -> unblocked, images still go out (slice D carve-out)", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false, imageFallback: true });

    const result = facade.sendPrompt(tabId, "why?", [{ data: PNG_BASE64, sourcePath: "/tmp/shot.png" }]);

    expect(result.ok).toBe(true);
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(1);
  });

  it("a payload whose bytes don't sniff to any of the four supported formats -> {ok:false, reason:'image_unsupported_type'}, nothing sent", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const notAnImage = Buffer.from("hello, world, not an image", "utf-8").toString("base64");

    const result = facade.sendPrompt(tabId, "why?", [{ data: notAnImage, sourcePath: "/tmp/notimage.txt" }]);

    expect(result).toEqual({ ok: false, reason: "image_unsupported_type" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
  });

  it("a payload over COMPOSER_IMAGE_MAX_BYTES -> {ok:false, reason:'image_too_large'}, nothing sent", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const oversized = Buffer.concat([PNG_HEADER, Buffer.alloc(COMPOSER_IMAGE_MAX_BYTES)]).toString("base64");

    const result = facade.sendPrompt(tabId, "why?", [{ data: oversized, sourcePath: "/tmp/big.png" }]);

    expect(result).toEqual({ ok: false, reason: "image_too_large" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
  });

  it("more than COMPOSER_IMAGE_MAX_PER_MESSAGE images -> {ok:false, reason:'image_too_many'}, nothing sent", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const images = Array.from({ length: COMPOSER_IMAGE_MAX_PER_MESSAGE + 1 }, (_, i) => ({
      data: PNG_BASE64,
      sourcePath: `/tmp/shot-${i}.png`,
    }));

    const result = facade.sendPrompt(tabId, "why?", images);

    expect(result).toEqual({ ok: false, reason: "image_too_many" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
  });

  it("not_ready/busy/unknown_tab checks still run BEFORE any image validation", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt(tabId, "why?", [{ data: "not-even-base64!!", sourcePath: "/tmp/x.png" }]);

    expect(result).toEqual({ ok: false, reason: "busy" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
  });

  // live user_text blocks now carry `images` (base64),
  // but the snapshot invariant — base64 payloads NEVER enter a snapshot — must
  // hold: media type + sourcePath only, nothing else.
  it("snapshot after an image-bearing sendPrompt stays base64-free: images strip to {mediaType, sourcePath}", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.sendPrompt(tabId, "see", [{ data: PNG_BASE64, sourcePath: "/tmp/shot.png" }]);
    expect(result.ok).toBe(true);

    const snap = facade.snapshot();
    const block = snap.states[tabId]?.transcript[0];
    expect(block).toMatchObject({ kind: "user_text", text: "see" });
    expect(block?.kind === "user_text" && block.images).toEqual([{ mediaType: "image/png", sourcePath: "/tmp/shot.png" }]);
    // The whole snapshot serializes without the base64 payload anywhere.
    expect(JSON.stringify(snap)).not.toContain(PNG_BASE64);
    expect(JSON.stringify(snap)).not.toContain("\"data\"");
  });
});

describe("snapshotTranscript (snapshot stays base64-free)", () => {
  it("strips data/ref/cssSize from user_text images, keeps sourcePath when present and omits it when absent", () => {
    const withPath: TranscriptBlock = {
      kind: "user_text",
      id: "r1",
      text: "hi",
      images: [{ mediaType: "image/png", data: "AA==", sourcePath: "/tmp/a.png", ref: 7, cssSize: { width: 10, height: 20 } }],
    };
    const noPath: TranscriptBlock = { kind: "user_text", id: "r2", text: "hi", images: [{ mediaType: "image/png", data: "BB==" }] };
    const stripped = snapshotTranscript([withPath, noPath]);
    expect(stripped[0]).toMatchObject({
      kind: "user_text",
      id: "r1",
      images: [{ mediaType: "image/png", sourcePath: "/tmp/a.png" }],
    });
    expect(stripped[1]).toMatchObject({ kind: "user_text", id: "r2", images: [{ mediaType: "image/png" }] });
    expect(JSON.stringify(stripped)).not.toContain("AA==");
    expect(JSON.stringify(stripped)).not.toContain("BB==");
  });

  it("preserves non-user blocks and image-less user_text blocks by reference identity (no clone)", () => {
    const assistant: TranscriptBlock = { kind: "assistant_text", id: "a1", text: "ok" };
    const plain: TranscriptBlock = { kind: "user_text", id: "u1", text: "no images here" };
    const out = snapshotTranscript([assistant, plain]);
    expect(out[0]).toBe(assistant);
    expect(out[1]).toBe(plain);
  });
});

describe("automation facade — respondPermission", () => {
  function withPendingPermission() {
    const fixture = setupReadyTab();
    fixture.port.emit({
      type: "permission_request",
      requestId: "req-1",
      toolName: "Write",
      input: { file_path: "/tmp/hello.txt" },
      mode: "build",
      metadata: {
        name: "Write",
        description: "",
        readOnly: false,
        destructive: false,
        riskLevel: "medium",
        sideEffectScope: "filesystem",
      },
    });
    return fixture;
  }

  it("no pending request -> {ok:false}, zero sends", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.respondPermission(tabId, "allow");

    expect(result).toEqual({ ok: false, reason: "no_pending_request" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("a requestId that doesn't match the pending ask -> {ok:false}, zero sends (fail-closed)", () => {
    const { registry, tabsStore, port, tabId } = withPendingPermission();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.respondPermission(tabId, "allow", "wrong-id");

    expect(result).toEqual({ ok: false, reason: "requestId_mismatch" });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([]);
  });

  it("unknown tab -> {ok:false}, zero sends", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.respondPermission("ghost", "deny")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("omitted requestId defaults to the current pending ask and sends permission_response, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = withPendingPermission();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.respondPermission(tabId, "allow");

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "permission_response", requestId: "req-1", behavior: "allow" }]);
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
  });

  it("an explicit requestId matching the pending ask sends deny", () => {
    const { registry, tabsStore, port, tabId } = withPendingPermission();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.respondPermission(tabId, "deny", "req-1");

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "permission_response", requestId: "req-1", behavior: "deny" }]);
  });
});

/**
 * a child tab's store lives ONLY in the tab registry (never in
 * tabsStore), so the facade snapshot carries children as `childStates` —
 * per-child state plus the parent relation — while `states` stays root-only.
 */
describe("automation facade — child tabs", () => {
  function withReadyChild() {
    const fixture = setupReadyTab();
    const childPort = new FakeMessagePort();
    fixture.registry.registerPort("child-1", "/ws/child", asPort(childPort), undefined, {
      parentTabId: "tab-a",
      parentSessionId: "sess-a",
      spawnToolCallId: "call-1",
      childSessionId: "sess-c",
    });
    childPort.emit(HOST_READY("/ws/child", "sess-c"));
    childPort.emit({
      type: "permission_request",
      requestId: "req-c1",
      toolName: "CodexApplyPatch",
      input: {
        paths: ["/ws/child/a.ts"],
        changes: [{ path: "/ws/child/a.ts", kind: "add", diff: "+a" }],
      },
      mode: "build",
      metadata: {
        name: "CodexApplyPatch",
        description: "",
        readOnly: false,
        destructive: false,
        riskLevel: "high",
        sideEffectScope: "filesystem",
      },
    });
    return { ...fixture, childPort };
  }

  it("snapshots the child under childStates (with its relation and pending permission); states stays root-only", () => {
    const { tabsStore, registry } = withReadyChild();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const snap = facade.snapshot();

    expect(Object.keys(snap.states)).toEqual(["tab-a"]);
    expect(snap.childStates["child-1"]?.permission).toMatchObject({
      requestId: "req-c1",
      toolName: "CodexApplyPatch",
      input: { paths: ["/ws/child/a.ts"] },
    });
    expect(snap.childStates["child-1"]?.child).toEqual({
      parentTabId: "tab-a",
      parentSessionId: "sess-a",
      spawnToolCallId: "call-1",
      childSessionId: "sess-c",
    });
  });

  it("respondPermission answers the child's pending request on the child's own port", () => {
    const { tabsStore, registry, port, childPort } = withReadyChild();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.respondPermission("child-1", "allow", "req-c1");

    expect(result).toEqual({ ok: true });
    expect(childPort.sent).toContainEqual({ type: "permission_response", requestId: "req-c1", behavior: "allow" });
    // The root port heard nothing but its own ui_ready handshake.
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("childStates is an empty object when no children are registered", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.snapshot().childStates).toEqual({});
  });
});

describe("automation facade — setMode", () => {
  it("rejects an invalid mode string without sending", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.setMode(tabId, "not-a-real-mode");

    expect(result).toEqual({ ok: false, reason: "invalid_mode" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("MA1: sends set_mode while a turn is running (busy no longer refuses), valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.setMode(tabId, "plan");

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "set_mode", mode: "plan" }]);
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
  });

  it("MA2: not-ready still refuses, sending nothing", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); // never emits host_ready -> stays awaiting_host_ready
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.setMode("tab-a", "plan");

    expect(result).toEqual({ ok: false, reason: "not_ready" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]); // only the handshake, no set_mode
  });

  it("sends set_mode when ready+idle+valid, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.setMode(tabId, "plan");

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "set_mode", mode: "plan" }]);
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
  });
});

/**
 * §3.7 (part B): the Orchestrate row's facade pair.
 * `setOrchestrate` sends exactly one wire message — `set_orchestrate` — with
 * the same ready-only guard as setMode (the host applies it between turns);
 * `modeMenuState` is a read-only DOM probe (closed chip -> open:false, no
 * error), structurally refusing only a non-active tab like slashMenuState.
 */
describe("automation facade — setOrchestrate / modeMenuState", () => {
  it("OR1: sends set_orchestrate when ready, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "host_ready", workspace: "/ws/a", sessionId: "sess-a", mode: "build", model: "m1", orchestration: { enabled: false, available: true, posture: "off" }, orchestrationProtocol: { version: 1, hostIncarnation: "host", connectionId: "conn", atomicSubmit: true, correlatedToggle: true } });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.setOrchestrate(tabId, true);

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "set_orchestrate", enabled: true, requestId: expect.any(String), connectionId: "conn" }]);
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
  });

  it("OR2: unknown tab / not ready refuse without sending", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.setOrchestrate("nope", true)).toEqual({ ok: false, reason: "unknown_tab" });

    const tabsStore2 = createTabsStore();
    const registry2 = createTabRegistry(tabsStore2);
    const port2 = new FakeMessagePort();
    registry2.registerPort("tab-b", "/ws/b", asPort(port2)); // never ready
    const facade2 = createAutomationFacade(registry2, tabsStore2, stubBridge());
    expect(facade2.setOrchestrate("tab-b", true)).toEqual({ ok: false, reason: "not_ready" });
    expect(port2.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("OR3: modeMenuState reads open:false (closed chip) for an active tab — a normal reading, not an error", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    // Node env (no jsdom): the fake DOM accessor reports no chip/popover —
    // exactly the closed-chip reading the real accessor returns when the
    // popover is closed.
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.modeMenuState(tabId) as { ok: boolean; open: boolean; rows: unknown[] };
    expect(result.ok).toBe(true);
    expect(result.open).toBe(false);
    expect(result.rows).toEqual([]);
  });

  it("OR4: modeMenuState refuses a non-active tab (slashMenuState posture)", () => {
    const { registry, tabsStore } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.modeMenuState("some-other-tab")).toEqual({ ok: false, reason: "tab_not_active" });
  });
});

describe("automation facade — stop / selectTab", () => {
  it("stop sends cancel_turn for a known tab, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.stop(tabId);

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toEqual([{ type: "cancel_turn" }]);
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
  });

  it("stop on an unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.stop("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("selectTab flips activeTabId for a known tab", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(tabsStore.getState().activeTabId).toBe("tab-a"); // first tab auto-activates
    const result = facade.selectTab("tab-b");

    expect(result).toEqual({ ok: true });
    expect(tabsStore.getState().activeTabId).toBe("tab-b");
  });

  it("selectTab on an unknown tab -> {ok:false}, activeTabId unchanged", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.selectTab("ghost");

    expect(result).toEqual({ ok: false, reason: "unknown_tab" });
    expect(tabsStore.getState().activeTabId).toBe("tab-a");
  });
});

describe("automation facade — childOpen (S2d D1, CUT-S2 §4.2 item 5 'Open click')", () => {
  it("switches the root tab's pane onto the given child — the SAME call ToolCallCard.tsx's Open button makes", () => {
    childLayoutStore.getState().reset();
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(childLayoutStore.getState().view("tab-a")).toEqual({ kind: "master" });
    const result = facade.childOpen("tab-a", "call-1");

    expect(result).toEqual({ ok: true });
    expect(childLayoutStore.getState().view("tab-a")).toEqual({ kind: "child", spawnToolCallId: "call-1" });
  });

  it("retargets to a DIFFERENT child on a second call (child-layout.ts's own 'unconditional retarget' contract)", () => {
    childLayoutStore.getState().reset();
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    facade.childOpen("tab-a", "call-1");
    const result = facade.childOpen("tab-a", "call-2");

    expect(result).toEqual({ ok: true });
    expect(childLayoutStore.getState().view("tab-a")).toEqual({ kind: "child", spawnToolCallId: "call-2" });
  });

  it("childOpen on an unknown root tab -> {ok:false}, view unchanged (a child tabId is never in tabsStore either)", () => {
    childLayoutStore.getState().reset();
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.childOpen("ghost", "call-1");

    expect(result).toEqual({ ok: false, reason: "unknown_tab" });
    expect(childLayoutStore.getState().view("ghost")).toEqual({ kind: "master" });
  });
});

describe("automation facade — childCloseClick (S8.3, CUT-S3 §6.1 'every layout transition is a real click')", () => {
  /**
   * Two tabs (so `not_active` is reachable), an ISOLATED child-layout store
   * and a fake click seam at the very end of the positional DI list.
   */
  function buildCloseFacade(layout: ChildLayoutStoreApi, childCloseDom: ChildCloseDom, tabIds = ["tab-a"]) {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    for (const tabId of tabIds) {
      registry.registerPort(tabId, `/ws/${tabId}`, asPort(new FakeMessagePort()));
    }
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      layout, // 29 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      undefined, // 32 workflowStepsDom
      undefined, // 33 visionPaneDom
      undefined, // 34 replayStore
      undefined, // 35 replayTimer
      childCloseDom, // 37
    );
    return { facade, tabsStore, registry };
  }

  function fakeCloseDom(result = true): ChildCloseDom {
    return { click: vi.fn<() => boolean>(() => result) };
  }

  it("refuses an unknown root tab without clicking anything", () => {
    const dom = fakeCloseDom();
    const { facade } = buildCloseFacade(createChildLayoutStore(), dom);

    expect(facade.childCloseClick("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("refuses a BACKGROUND tab (not_active) — only the active tab is mounted, so the click could only land elsewhere", () => {
    const layout = createChildLayoutStore();
    const dom = fakeCloseDom();
    const { facade } = buildCloseFacade(layout, dom, ["tab-a", "tab-b"]);
    layout.getState().open("tab-b", "call-1");

    expect(facade.childCloseClick("tab-b")).toEqual({ ok: false, reason: "not_active" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("refuses the master view (not_open) — there is no child pane to close", () => {
    const dom = fakeCloseDom();
    const { facade } = buildCloseFacade(createChildLayoutStore(), dom);

    expect(facade.childCloseClick("tab-a")).toEqual({ ok: false, reason: "not_open" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("clicks the real control exactly once with a child open, in layout B and in split alike", () => {
    const layout = createChildLayoutStore();
    const dom = fakeCloseDom();
    const { facade } = buildCloseFacade(layout, dom);

    layout.getState().open("tab-a", "call-1");
    expect(facade.childCloseClick("tab-a")).toEqual({ ok: true });
    expect(dom.click).toHaveBeenCalledTimes(1);

    layout.getState().enterSplit("tab-a");
    expect(facade.childCloseClick("tab-a")).toEqual({ ok: true });
    expect(dom.click).toHaveBeenCalledTimes(2);
  });

  it("reports not_open when the control is not on screen — the DOM's answer is never overridden", () => {
    const layout = createChildLayoutStore();
    const dom = fakeCloseDom(false);
    const { facade } = buildCloseFacade(layout, dom);
    layout.getState().open("tab-a", "call-1");

    expect(facade.childCloseClick("tab-a")).toEqual({ ok: false, reason: "not_open" });
    expect(dom.click).toHaveBeenCalledTimes(1);
  });
});

describe("automation facade — childSplitClick (S9.4, the entry-side twin of childCloseClick)", () => {
  /**
   * Same shape as `buildCloseFacade` above, one slot further along the
   * positional DI list. `ChildSplitDom` is its OWN parameter rather than a
   * second method on `ChildCloseDom`: a required method added there would
   * make every existing close fake structurally invalid, and a wave of red
   * "this object grew a field" hides whatever else the change did.
   */
  function buildSplitFacade(layout: ChildLayoutStoreApi, childSplitDom: ChildSplitDom, tabIds = ["tab-a"]) {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    for (const tabId of tabIds) {
      registry.registerPort(tabId, `/ws/${tabId}`, asPort(new FakeMessagePort()));
    }
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      layout, // 29 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      undefined, // 32 workflowStepsDom
      undefined, // 33 visionPaneDom
      undefined, // 34 replayStore
      undefined, // 35 replayTimer
      undefined, // 36 childCloseDom
      childSplitDom, // 38
    );
    return { facade, tabsStore, registry };
  }

  function fakeSplitDom(result = true): ChildSplitDom {
    return { click: vi.fn<() => boolean>(() => result) };
  }

  it("refuses an unknown root tab without clicking anything", () => {
    const dom = fakeSplitDom();
    const { facade } = buildSplitFacade(createChildLayoutStore(), dom);

    expect(facade.childSplitClick("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("refuses a BACKGROUND tab (not_active) — only the active tab is mounted", () => {
    const layout = createChildLayoutStore();
    const dom = fakeSplitDom();
    const { facade } = buildSplitFacade(layout, dom, ["tab-a", "tab-b"]);
    layout.getState().open("tab-b", "call-1");

    expect(facade.childSplitClick("tab-b")).toEqual({ ok: false, reason: "not_active" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("refuses the master view (not_open) — there is no child pane to split", () => {
    const dom = fakeSplitDom();
    const { facade } = buildSplitFacade(createChildLayoutStore(), dom);

    expect(facade.childSplitClick("tab-a")).toEqual({ ok: false, reason: "not_open" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("clicks the real Split breadcrumb exactly once with a child open in layout B", () => {
    const layout = createChildLayoutStore();
    const dom = fakeSplitDom();
    const { facade } = buildSplitFacade(layout, dom);
    layout.getState().open("tab-a", "call-1");

    expect(facade.childSplitClick("tab-a")).toEqual({ ok: true });
    expect(dom.click).toHaveBeenCalledTimes(1);
  });

  it("reports not_open once already split — the button that enters split is layout B's only", () => {
    const layout = createChildLayoutStore();
    // The DOM's own answer for "that button is not rendered here", not a
    // guard standing in for it: the facade never overrides the DOM.
    const dom = fakeSplitDom(false);
    const { facade } = buildSplitFacade(layout, dom);
    layout.getState().open("tab-a", "call-1");
    layout.getState().enterSplit("tab-a");

    expect(facade.childSplitClick("tab-a")).toEqual({ ok: false, reason: "not_open" });
    expect(dom.click).toHaveBeenCalledTimes(1);
  });
});

describe("automation facade — tryAgain (design W8)", () => {
  it("unknown tab -> {ok:false, reason:'unknown_tab'}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.tryAgain("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("nothing armed -> {ok:false, reason:'no_retry_offer'}, sending nothing", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.tryAgain(tabId)).toEqual({ ok: false, reason: "no_retry_offer" });
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("an armed offer -> {ok:true}, drives the SAME dispatchTryAgain path App.tsx's button uses (user_message on the wire, offer consumed)", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const offer: RetryOffer = { loopEndBlockId: "loop_end:t1", text: "hello again", images: [] };
    registry.getStore(tabId)!.setState({ retry: offer });

    const result = facade.tryAgain(tabId);

    expect(result).toEqual({ ok: true });
    const sentMessages = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({ type: "user_message", text: "hello again" });
    expect(uiToHostMessageSchema.safeParse(sentMessages[0]).success).toBe(true);
    expect(registry.getStore(tabId)!.getState().retry).toBeNull();
  });

  it("one-shot: a second call right after the first finds nothing armed and sends nothing further", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    registry.getStore(tabId)!.setState({ retry: { loopEndBlockId: "loop_end:t1", text: "hello", images: [] } });

    facade.tryAgain(tabId);
    const second = facade.tryAgain(tabId);

    expect(second).toEqual({ ok: false, reason: "no_retry_offer" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(1);
  });

  // W8-FIX #1 (App.tsx's dispatchTryAgain) bails without consuming the offer
  // when `connection !== "ready"`, so a click made while disconnected leaves
  // it armed for when the connection returns. The facade route used to skip
  // that gate entirely: it only checked "does an offer exist" and then
  // unconditionally returned {ok:true}, lying about a send that never
  // happened — a smoke driving this route through a disconnected tab would
  // see false success and mask a real regression.
  it("an offer is armed but connection isn't ready -> {ok:false, reason:'not_ready'}, sending nothing and leaving the offer armed (mirrors dispatchTryAgain's own readiness gate)", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const offer: RetryOffer = { loopEndBlockId: "loop_end:t1", text: "hello again", images: [] };
    registry.getStore(tabId)!.setState({ retry: offer, connection: "host_exited" });

    const result = facade.tryAgain(tabId);

    expect(result).toEqual({ ok: false, reason: "not_ready" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
    expect(registry.getStore(tabId)!.getState().retry).toEqual(offer);
  });

  it("still succeeds when the offer is armed and the tab IS ready — the not_ready gate doesn't regress the happy path", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const offer: RetryOffer = { loopEndBlockId: "loop_end:t1", text: "hello again", images: [] };
    registry.getStore(tabId)!.setState({ retry: offer, connection: "ready" });

    const result = facade.tryAgain(tabId);

    expect(result).toEqual({ ok: true });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(1);
  });

  // T5 (finding 2 §(d)): facade-layer PIN — a
  // rollback of the reason mapping below would have this test assert on a
  // lying {ok:true} (dispatchTryAgain still refuses to send, but the facade
  // wouldn't say so), the exact "lying facade could mask a real regression"
  // failure mode the not_ready check above already guards against.
  it("T5 — an armed offer whose images the live model verdict no longer accepts -> {ok:false, reason:'images_unsupported'}, nothing on the wire, offer stays armed", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const store = registry.getStore(tabId)!;
    const image = { name: "shot.png", sizeBytes: 42, attachment: { mediaType: "image/png" as const, data: "AA==" } };

    // Arm the offer through the real production path (recordSentMessage +
    // a retryable, no-output loop_end), then push the live model verdict
    // through the real model_changed wire message — not a manual store set.
    port.emit({ type: "turn_started", requestId: "req-1", turnId: "t1" });
    store.getState().recordSentMessage("look at this", [image]);
    port.emit({
      type: "agent_event",
      turnId: "t1",
      event: {
        type: "error",
        error: { name: "AI_APICallError", message: "Cannot connect to API: Connect Timeout Error" },
        retry: { attemptsMade: 3, maxAttempts: 3, retryable: true, hadModelOutput: false, code: "connect_timeout" },
      },
    });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "error", turns: 1 } });
    expect(store.getState().retry).not.toBeNull();
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });

    const result = facade.tryAgain(tabId);

    expect(result).toEqual({ ok: false, reason: "images_unsupported" });
    expect(port.sent.filter((m) => (m as { type: string }).type !== "ui_ready")).toHaveLength(0);
    expect(store.getState().retry).not.toBeNull();
  });
});

describe("automation facade — tab-lifecycle passthrough (window.anycode bridge)", () => {
  it("resumeSession calls bridge.createTab({kind:'resume', sessionId}) and returns its result verbatim", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const bridge = stubBridge({
      createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: true, tabId: "t9", workspace: "/ws/resumed" })),
    });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    const result = await facade.resumeSession("sess-9");

    expect(bridge.createTab).toHaveBeenCalledWith({ kind: "resume", sessionId: "sess-9" });
    expect(result).toEqual({ ok: true, tabId: "t9", workspace: "/ws/resumed" });
    expect(tabsStore.getState().activeTabId).toBe("t9");
    expect(tabsStore.getState().draftActive).toBe(false);
  });

  it.each(["port first", "result first"])("activates a resumed tab with %s", async (order) => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("existing", "/ws", asPort(new FakeMessagePort()));
    tabsStore.getState().openDraft();
    let resolve!: (result: CreateTabResult) => void;
    const resultPromise = new Promise<CreateTabResult>((done) => { resolve = done; });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge({ createTab: () => resultPromise }));
    const pending = facade.resumeSession("resume");
    const port = new FakeMessagePort();
    if (order === "port first") registry.registerPort("resumed", "/ws/resumed", asPort(port));
    resolve({ ok: true, tabId: "resumed", workspace: "/ws/resumed" });
    await pending;
    if (order === "result first") registry.registerPort("resumed", "/ws/resumed", asPort(port));
    expect(tabsStore.getState().activeTabId).toBe("resumed");
    expect(tabsStore.getState().draftActive).toBe(false);
    expect(tabsStore.getState().tabs.filter((tab) => tab.tabId === "resumed")).toHaveLength(1);
    expect(registry.getStore("resumed")).toBeDefined();
  });

  it("focuses an already-open session and leaves selection alone on refusal", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("first", "/first", asPort(new FakeMessagePort()));
    registry.registerPort("second", "/second", asPort(new FakeMessagePort()));
    tabsStore.getState().openDraft();
    const bridge = stubBridge({ createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: false, reason: "already_open", focusTabId: "second" })) });
    const facade = createAutomationFacade(registry, tabsStore, bridge);
    await facade.resumeSession("open");
    expect(tabsStore.getState().activeTabId).toBe("second");
    expect(tabsStore.getState().draftActive).toBe(false);
    tabsStore.getState().openDraft();
    vi.mocked(bridge.createTab).mockResolvedValueOnce({ ok: false, reason: "session_not_found" });
    await facade.resumeSession("missing");
    expect(tabsStore.getState().activeTabId).toBe("second");
    expect(tabsStore.getState().draftActive).toBe(true);
  });

  it("closeTab disposes the tab locally on ok:true (mirrors App.tsx's handleCloseTab)", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const bridge = stubBridge({ closeTab: vi.fn(async (): Promise<CloseTabResult> => ({ ok: true })) });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    expect(registry.getStore(tabId)).toBeDefined();
    const result = await facade.closeTab(tabId);

    expect(bridge.closeTab).toHaveBeenCalledWith(tabId);
    expect(result).toEqual({ ok: true });
    expect(registry.getStore(tabId)).toBeUndefined();
    expect(tabsStore.getState().tabs).toHaveLength(0);
  });

  it("closeTab leaves the tab intact when main refuses (ok:false)", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const bridge = stubBridge({
      closeTab: vi.fn(async (): Promise<CloseTabResult> => ({ ok: false, reason: "last_tab" })),
    });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    const result = await facade.closeTab(tabId);

    expect(result).toEqual({ ok: false, reason: "last_tab" });
    expect(registry.getStore(tabId)).toBeDefined();
  });

  it("listSessions passes through the bridge's result", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const sessions: SessionSummary[] = [
      { id: "s1", workspace: "/ws", model: "m1", mode: "build", createdAt: 0, updatedAt: 0 },
    ];
    const bridge = stubBridge({ listSessions: vi.fn(async () => sessions) });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    await expect(facade.listSessions()).resolves.toEqual(sessions);
  });
});

describe("automation facade — projectNewSession / projectHide (design/slice-GUI-P1-cut.md §2F.5)", () => {
  it("projectNewSession calls bridge.createTab({kind:'new', workspace}) and returns its result verbatim", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const bridge = stubBridge({
      createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: true, tabId: "t-new", workspace: "/ws/b" })),
    });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    const result = await facade.projectNewSession("/ws/b");

    expect(bridge.createTab).toHaveBeenCalledWith({ kind: "new", workspace: "/ws/b" });
    expect(result).toEqual({ ok: true, tabId: "t-new", workspace: "/ws/b" });
  });

  it("projectNewSession surfaces a bridge refusal verbatim (no local guard re-implemented)", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const bridge = stubBridge({
      createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: false, reason: "max_tabs" })),
    });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    await expect(facade.projectNewSession("/ws/b")).resolves.toEqual({ ok: false, reason: "max_tabs" });
  });

  it("projectHide refuses (R1: the REAL hideWorkspace action decides) while the project has an open tab", () => {
    const { registry, tabsStore } = setupReadyTab("tab-a", "/ws/a");
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.projectHide("/ws/a");

    expect(result).toEqual({ ok: false, reason: "project_has_open_tabs" });
    expect(tabsStore.getState().hiddenWorkspaces).toEqual([]);
  });

  it("projectHide succeeds for a workspace with no open tab, updating hiddenWorkspaces", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.projectHide("/ws/session-only");

    expect(result).toEqual({ ok: true });
    expect(tabsStore.getState().hiddenWorkspaces).toContain("/ws/session-only");
  });

  it("projectHide is idempotent — hiding an already-hidden workspace still returns ok:true", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.projectHide("/ws/twice")).toEqual({ ok: true });
    expect(facade.projectHide("/ws/twice")).toEqual({ ok: true });
    expect(tabsStore.getState().hiddenWorkspaces.filter((w) => w === "/ws/twice")).toHaveLength(1);
  });
});

describe("derivePendingForGitCommand", () => {
  it("maps every non-destructive op to GitPanel's inline pending pair verbatim", () => {
    expect(derivePendingForGitCommand({ op: "refresh" })).toEqual({ kind: "refresh", label: "refresh" });
    expect(derivePendingForGitCommand({ op: "branches" })).toEqual({ kind: "branches", label: "branches" });
    expect(derivePendingForGitCommand({ op: "log" })).toEqual({ kind: "log", label: "history" });
    expect(derivePendingForGitCommand({ op: "stage", paths: ["a"] })).toEqual({ kind: "mutation", label: "stage" });
    expect(derivePendingForGitCommand({ op: "unstage", paths: ["a"] })).toEqual({ kind: "mutation", label: "unstage" });
    expect(derivePendingForGitCommand({ op: "stage_all" })).toEqual({ kind: "mutation", label: "stage all" });
    expect(derivePendingForGitCommand({ op: "commit", message: "m" })).toEqual({ kind: "mutation", label: "commit" });
    expect(derivePendingForGitCommand({ op: "switch_branch", name: "b" })).toEqual({ kind: "mutation", label: "switch branch" });
    expect(derivePendingForGitCommand({ op: "create_branch", name: "b" })).toEqual({ kind: "mutation", label: "create branch" });
  });

  it("maps a concrete diff to buildDiffRequest's pending (path+target stamped for stale-drop)", () => {
    expect(derivePendingForGitCommand({ op: "diff", target: "worktree", path: "big.txt" })).toEqual({
      kind: "diff",
      diff: { path: "big.txt", target: "worktree" },
      label: "diff",
    });
  });

  it("returns null for a bare diff (no path AND/OR no target) — the UI never dispatches one", () => {
    expect(derivePendingForGitCommand({ op: "diff" })).toBeNull();
    expect(derivePendingForGitCommand({ op: "diff", path: "a.txt" })).toBeNull();
    expect(derivePendingForGitCommand({ op: "diff", target: "worktree" })).toBeNull();
  });

  it("returns null for every destructive op (dispatch refusal — confirm flow only, ruling R2)", () => {
    expect(derivePendingForGitCommand({ op: "discard", paths: ["a"], confirmed: true })).toBeNull();
    expect(derivePendingForGitCommand({ op: "stash_push", confirmed: true })).toBeNull();
    expect(derivePendingForGitCommand({ op: "stash_pop", confirmed: true })).toBeNull();
    expect(derivePendingForGitCommand({ op: "reset", mode: "hard", confirmed: true })).toBeNull();
  });
});

describe("automation facade — snapshot git projection (JSON-safety, §6#3)", () => {
  it("carries the whole git slice and survives a JSON round-trip with no functions", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    // Drive the facade + host results to fill EVERY git field
    // (status/statusKnown/panelOpen/view/branches/log/diff/confirm/pending/lastError).
    expect(facade.gitSetPanelOpen(tabId, true)).toEqual({ ok: true });
    expect(facade.gitSetView(tabId, "history")).toEqual({ ok: true });

    const branchesReq = facade.gitCommand(tabId, { op: "branches" });
    if (!branchesReq.ok) throw new Error("unreachable");
    const branches: GitBranchInfo[] = [
      { name: "main", current: true, sha: "abc1234" },
      { name: "dev", current: false, sha: "def5678" },
    ];
    port.emit({ type: "git_result", requestId: branchesReq.requestId, outcome: { ok: true, kind: "branches", branches } });

    const logReq = facade.gitCommand(tabId, { op: "log" });
    if (!logReq.ok) throw new Error("unreachable");
    const commits: GitCommitInfo[] = [{ sha: "abc1234", authorName: "Ada", authorDate: 1_700_000_000_000, subject: "smoke: R8" }];
    port.emit({ type: "git_result", requestId: logReq.requestId, outcome: { ok: true, kind: "log", commits } });

    const diffReq = facade.gitCommand(tabId, { op: "diff", target: "worktree", path: "big.txt" });
    if (!diffReq.ok) throw new Error("unreachable");
    port.emit({ type: "git_result", requestId: diffReq.requestId, outcome: { ok: true, kind: "diff", diff: "@@ big @@", truncated: true } });

    // A failed result stamps lastError; nothing after it clears the line (the
    // trailing refresh below is left unresolved).
    const failReq = facade.gitCommand(tabId, { op: "stage", paths: ["x"] });
    if (!failReq.ok) throw new Error("unreachable");
    port.emit({ type: "git_result", requestId: failReq.requestId, outcome: { ok: false, reason: "boom" } });

    expect(facade.gitStageConfirm(tabId, { op: "discard", paths: ["a.txt"] })).toEqual({ ok: true });
    // Leave one pending entry unresolved so `pending` is non-empty in the snapshot.
    const lingering = facade.gitCommand(tabId, { op: "refresh" });
    if (!lingering.ok) throw new Error("unreachable");

    const snap = facade.snapshot();
    const git = snap.states[tabId]?.git;
    // Sanity: every field is actually populated (a hollow slice would trivially round-trip).
    expect(git?.status).not.toBeNull();
    expect(git?.statusKnown).toBe(true);
    expect(git?.panelOpen).toBe(true);
    expect(git?.view).toBe("history");
    expect(git?.branches).toEqual(branches);
    expect(git?.log).toEqual(commits);
    expect(git?.diff).toEqual({ path: "big.txt", target: "worktree", text: "@@ big @@", truncated: true });
    expect(git?.confirm).toEqual({ op: "discard", paths: ["a.txt"] });
    expect(git?.pending[lingering.requestId]).toEqual({ kind: "refresh", label: "refresh" });
    expect(git?.lastError).toEqual({ label: "stage", reason: "boom" });

    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    assertNoFunctions(git);

    // GUI-P1 §2F.5: hiddenWorkspaces rides the same JSON round-trip as a
    // top-level (shell-level, not per-tab) field — populate it via the real
    // store action so the round-trip covers a non-empty array too.
    expect(facade.projectHide("/ws/unrelated")).toEqual({ ok: true });
    const snap2 = facade.snapshot();
    expect(snap2.hiddenWorkspaces).toContain("/ws/unrelated");
    expect(JSON.parse(JSON.stringify(snap2))).toEqual(snap2);
    assertNoFunctions(snap2.hiddenWorkspaces);
  });
});

describe("automation facade — gitCommand", () => {
  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand("ghost", { op: "refresh" })).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("not_ready before host_ready, sending nothing", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port)); // never emits host_ready
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand("tab-a", { op: "refresh" })).toEqual({ ok: false, reason: "not_ready" });
    expect(gitSends(port)).toEqual([]);
  });

  it("git_unavailable while status is still unknown (pill not yet live)", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab(); // ready, but no git_status yet
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand(tabId, { op: "refresh" })).toEqual({ ok: false, reason: "git_unavailable" });
    expect(gitSends(port)).toEqual([]);
  });

  it("git_unavailable when git_status is null (not a repo)", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab(null);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand(tabId, { op: "refresh" })).toEqual({ ok: false, reason: "git_unavailable" });
    expect(gitSends(port)).toEqual([]);
  });

  it("a schema-valid destructive command dispatched directly -> destructive_requires_confirm, nothing sent (R7 bypass)", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand(tabId, { op: "reset", mode: "hard", confirmed: true })).toEqual({
      ok: false,
      reason: "destructive_requires_confirm",
    });
    expect(gitSends(port)).toEqual([]);
    expect(registry.getStore(tabId)!.getState().git.pending).toEqual({});
  });

  it("a bare diff (no path/target) -> invalid_command, nothing sent", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCommand(tabId, { op: "diff" })).toEqual({ ok: false, reason: "invalid_command" });
    expect(gitSends(port)).toEqual([]);
  });

  it("ready+live: registers pending and sends git_command with the same requestId, valid against uiToHostMessageSchema", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const command: GitCommand = { op: "stage", paths: ["a.txt"] };

    const result = facade.gitCommand(tabId, command);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(registry.getStore(tabId)!.getState().git.pending[result.requestId]).toEqual({ kind: "mutation", label: "stage" });
    const sent = gitSends(port);
    expect(sent).toEqual([{ type: "git_command", requestId: result.requestId, command }]);
    expect(uiToHostMessageSchema.safeParse(sent[0]).success).toBe(true);
  });

  it("a concrete diff stamps git.diff and is schema-valid", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.gitCommand(tabId, { op: "diff", target: "worktree", path: "big.txt" });

    expect(result.ok).toBe(true);
    expect(registry.getStore(tabId)!.getState().git.diff).toEqual({ path: "big.txt", target: "worktree", text: "", truncated: false });
    expect(uiToHostMessageSchema.safeParse(gitSends(port)[0]).success).toBe(true);
  });
});

describe("automation facade — gitStageConfirm", () => {
  const discardIntent: GitDestructiveIntent = { op: "discard", paths: ["a.txt"] };

  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitStageConfirm("ghost", discardIntent)).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("not_ready before host_ready", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitStageConfirm("tab-a", discardIntent)).toEqual({ ok: false, reason: "not_ready" });
  });

  it("git_unavailable when status is null", () => {
    const { registry, tabsStore, tabId } = setupGitReadyTab(null);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitStageConfirm(tabId, discardIntent)).toEqual({ ok: false, reason: "git_unavailable" });
  });

  it("stages the confirm intent on a ready+live tab (mounts the real dialog), zero sends", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.gitStageConfirm(tabId, discardIntent)).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().git.confirm).toEqual(discardIntent);
    expect(gitSends(port)).toEqual([]);
  });

  it("R10: refuses while a turn is running (confirm stays null, zero sends); passes once the turn ends", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });

    expect(facade.gitStageConfirm(tabId, discardIntent)).toEqual({ ok: false, reason: "turn_running" });
    expect(registry.getStore(tabId)!.getState().git.confirm).toBeNull();
    expect(gitSends(port)).toEqual([]);

    // loop_end returns the turn to idle (store.ts :1080) — the same intent now stages.
    port.emit({ type: "agent_event", turnId: "t0", event: { type: "loop_end", reason: "completed", turns: 1 } });
    expect(facade.gitStageConfirm(tabId, discardIntent)).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().git.confirm).toEqual(discardIntent);
  });
});

describe("automation facade — gitConfirm", () => {
  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitConfirm("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("R2/§6#1: no staged confirm -> no_staged_confirm, ZERO sends (no confirmed command ever built)", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.gitConfirm(tabId)).toEqual({ ok: false, reason: "no_staged_confirm" });
    expect(gitSends(port)).toEqual([]);
  });

  it("stages then confirms: sends the destructive git_command (built ONLY via buildConfirmedGitCommand), clears confirm, schema-valid", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitStageConfirm(tabId, { op: "reset", mode: "hard" })).toEqual({ ok: true });

    const result = facade.gitConfirm(tabId);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    // Confirm cleared; a mutation pending registered with the dialog's own label.
    expect(registry.getStore(tabId)!.getState().git.confirm).toBeNull();
    expect(registry.getStore(tabId)!.getState().git.pending[result.requestId]).toEqual({ kind: "mutation", label: "reset --hard" });
    const sent = gitSends(port);
    expect(sent).toEqual([{ type: "git_command", requestId: result.requestId, command: { op: "reset", mode: "hard", confirmed: true } }]);
    expect(uiToHostMessageSchema.safeParse(sent[0]).success).toBe(true);
  });
});

describe("automation facade — gitCancelConfirm", () => {
  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitCancelConfirm("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("clears a staged confirm unconditionally (fail-safe), zero sends", () => {
    const { registry, tabsStore, port, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitStageConfirm(tabId, { op: "stash_pop" })).toEqual({ ok: true });

    expect(facade.gitCancelConfirm(tabId)).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().git.confirm).toBeNull();
    expect(gitSends(port)).toEqual([]);
  });
});

describe("automation facade — gitSetPanelOpen", () => {
  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen("ghost", true)).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("opening guards on not_ready", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen("tab-a", true)).toEqual({ ok: false, reason: "not_ready" });
  });

  it("opening guards on git_unavailable (no live status)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen(tabId, true)).toEqual({ ok: false, reason: "git_unavailable" });
  });

  it("opens on a ready+live tab", () => {
    const { registry, tabsStore, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen(tabId, true)).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().git.panelOpen).toBe(true);
  });

  it("closing is unconditional (fail-safe) — succeeds even on a not-ready tab", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen("tab-a", false)).toEqual({ ok: true });
    expect(registry.getStore("tab-a")!.getState().git.panelOpen).toBe(false);
  });
});

describe("automation facade — gitSetView", () => {
  it("unknown tab -> {ok:false}", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetView("ghost", "changes")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("invalid_view is checked before panel_closed (an out-of-set string is rejected even with the panel shut)", () => {
    const { registry, tabsStore, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetView(tabId, "pixels")).toEqual({ ok: false, reason: "invalid_view" });
  });

  it("panel_closed for a valid view while the panel is shut", () => {
    const { registry, tabsStore, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetView(tabId, "history")).toEqual({ ok: false, reason: "panel_closed" });
  });

  it("switches the view once the panel is open", () => {
    const { registry, tabsStore, tabId } = setupGitReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    expect(facade.gitSetPanelOpen(tabId, true)).toEqual({ ok: true });

    expect(facade.gitSetView(tabId, "history")).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().git.view).toBe("history");
  });
});

/** A fake `.message-list` scroll container: a plain mutable record, no DOM/jsdom needed. */
function fakeScrollContainer(overrides: Partial<{ scrollTop: number; scrollHeight: number; clientHeight: number }> = {}) {
  return {
    scrollTop: overrides.scrollTop ?? 0,
    scrollHeight: overrides.scrollHeight ?? 900,
    clientHeight: overrides.clientHeight ?? 400,
  };
}

describe("automation facade — transcriptScrollState / transcriptScrollTo (design/slice-P7.3-cut.md §3.3)", () => {
  it("transcriptScrollState refuses a tabId that isn't the active tab (tab_not_active)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    tabsStore.getState().setActiveTab("tab-b");
    const dom: TranscriptDom = { container: () => fakeScrollContainer(), jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("transcriptScrollState refuses when no transcript element is mounted (no_transcript)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const dom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollState(tabId)).toEqual({ ok: false, reason: "no_transcript" });
  });

  it("transcriptScrollState queries dom.container with the EXACT tabId requested, not just any mounted node (codex P7.3-F2 finding 2)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const seen: string[] = [];
    const dom: TranscriptDom = {
      container: (t) => {
        seen.push(t);
        return fakeScrollContainer();
      },
      jumpButtonVisible: () => false,
    };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    facade.transcriptScrollState(tabId);
    expect(seen).toEqual([tabId]);
  });

  it("transcriptScrollState reports no_transcript when the store's activeTabId already flipped but the requested tab's own DOM node isn't mounted yet (the store-update-to-React-commit race the data-tab-id match guards against)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    // Simulates realTranscriptDom(): only a DIFFERENT tab's `.message-list`
    // (still mid-unmount) is actually in the DOM, so a tabId-scoped lookup
    // for THIS tab correctly finds nothing yet — unlike the old unscoped
    // `document.querySelector(".message-list")`, which would have silently
    // returned that stale node.
    const dom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollState(tabId)).toEqual({ ok: false, reason: "no_transcript" });
  });

  it("transcriptScrollState reads geometry + computes atBottom via the SAME isAtBottom predicate the product uses", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    // Exactly at bottom: scrollHeight - scrollTop - clientHeight === 0.
    const container = fakeScrollContainer({ scrollTop: 500, scrollHeight: 900, clientHeight: 400 });
    const dom: TranscriptDom = { container: () => container, jumpButtonVisible: () => true };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollState(tabId)).toEqual({
      ok: true,
      scrollTop: 500,
      scrollHeight: 900,
      clientHeight: 400,
      atBottom: true,
      jumpVisible: true,
    });
  });

  it("transcriptScrollState reports atBottom:false + jumpVisible when scrolled away from the tail", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const container = fakeScrollContainer({ scrollTop: 0, scrollHeight: 900, clientHeight: 400 });
    const dom: TranscriptDom = { container: () => container, jumpButtonVisible: () => true };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollState(tabId)).toEqual({
      ok: true,
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 400,
      atBottom: false,
      jumpVisible: true,
    });
  });

  it("transcriptScrollTo refuses a tabId that isn't the active tab (tab_not_active)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    tabsStore.getState().setActiveTab("tab-b");
    const container = fakeScrollContainer();
    const dom: TranscriptDom = { container: () => container, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollTo(tabId, "top")).toEqual({ ok: false, reason: "tab_not_active" });
    expect(container.scrollTop).toBe(0);
  });

  it("transcriptScrollTo refuses when no transcript element is mounted (no_transcript)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const dom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollTo(tabId, "bottom")).toEqual({ ok: false, reason: "no_transcript" });
  });

  it('transcriptScrollTo("top") assigns scrollTop = 0 on the real container object (a genuine property write, not a re-implementation)', () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const container = fakeScrollContainer({ scrollTop: 500, scrollHeight: 900, clientHeight: 400 });
    const dom: TranscriptDom = { container: () => container, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollTo(tabId, "top")).toEqual({ ok: true });
    expect(container.scrollTop).toBe(0);
  });

  it('transcriptScrollTo("bottom") assigns scrollTop = scrollHeight on the real container object', () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const container = fakeScrollContainer({ scrollTop: 0, scrollHeight: 900, clientHeight: 400 });
    const dom: TranscriptDom = { container: () => container, jumpButtonVisible: () => false };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom);
    expect(facade.transcriptScrollTo(tabId, "bottom")).toEqual({ ok: true });
    expect(container.scrollTop).toBe(900);
  });
});

describe("automation facade — todoPanelState (design/slice-P7.11-cut.md §3 W2)", () => {
  /** A dom stub reporting the transcript container as mounted (so tests below can isolate todoPanelDom behavior). */
  const mountedDom: TranscriptDom = { container: () => fakeScrollContainer(), jumpButtonVisible: () => false };

  it("todoPanelState refuses a tabId that isn't the active tab (tab_not_active)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    tabsStore.getState().setActiveTab("tab-b");
    const todoPanelDom: TodoPanelDom = { panel: () => null };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), mountedDom, todoPanelDom);
    expect(facade.todoPanelState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("todoPanelState refuses when no transcript element is mounted (no_transcript)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const dom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
    const todoPanelDom: TodoPanelDom = { panel: () => null };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), dom, todoPanelDom);
    expect(facade.todoPanelState(tabId)).toEqual({ ok: false, reason: "no_transcript" });
  });

  it("todoPanelState reports visible:false with default fields when the panel card isn't mounted (no completed TodoWrite yet)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const todoPanelDom: TodoPanelDom = { panel: () => null };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), mountedDom, todoPanelDom);
    expect(facade.todoPanelState(tabId)).toEqual({
      ok: true,
      visible: false,
      header: null,
      panelCollapsed: false,
      completedRow: null,
      items: [],
      stale: false,
      staleHint: null,
    });
  });

  it("todoPanelState queries todoPanelDom.panel with the EXACT tabId requested", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const seen: string[] = [];
    const todoPanelDom: TodoPanelDom = {
      panel: (t) => {
        seen.push(t);
        return null;
      },
    };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), mountedDom, todoPanelDom);
    facade.todoPanelState(tabId);
    expect(seen).toEqual([tabId]);
  });

  it("todoPanelState reports visible:true + spreads the panel's header/collapsed/completedRow/items when mounted", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const todoPanelDom: TodoPanelDom = {
      panel: () => ({
        header: "Progress 1/3",
        panelCollapsed: false,
        completedRow: null,
        items: [
          { glyph: "active", content: "item two" },
          { glyph: "pending", content: "item three" },
        ],
      }),
    };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), mountedDom, todoPanelDom);
    expect(facade.todoPanelState(tabId)).toEqual({
      ok: true,
      visible: true,
      header: "Progress 1/3",
      panelCollapsed: false,
      completedRow: null,
      items: [
        { glyph: "active", content: "item two" },
        { glyph: "pending", content: "item three" },
      ],
      stale: false,
      staleHint: null,
    });
  });

  it("todoPanelState reports panelCollapsed:true + completedRow when the panel card carries them", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const todoPanelDom: TodoPanelDom = {
      panel: () => ({
        header: "Progress 3/3",
        panelCollapsed: true,
        completedRow: "↑ 3 completed",
        items: [],
      }),
    };
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), mountedDom, todoPanelDom);
    expect(facade.todoPanelState(tabId)).toEqual({
      ok: true,
      visible: true,
      header: "Progress 3/3",
      panelCollapsed: true,
      completedRow: "↑ 3 completed",
      items: [],
      stale: false,
      staleHint: null,
    });
  });
});

describe("automation facade — snapshot byte-lock with a draft present (design/slice-P7.12-cut.md §5 W2, R-1)", () => {
  it("snapshot() output for an existing fixture is BYTE-UNCHANGED even while a New Session draft is parked in the store", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const before = facade.snapshot();
    const beforeJson = JSON.stringify(before);

    tabsStore.getState().openDraft("/tmp/some-draft-workspace");
    tabsStore.getState().setDraftPrompt("hello from a parked draft");

    const after = facade.snapshot();
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).toBe(beforeJson);
  });
});

/** Minimal `StartScreenDom` fake — every automation.test.ts call site pins projectMenuOpen closed unless a test says otherwise (slice-F5-1b-cut.md §2-D4). */
function fakeStartScreenDom(overrides: Partial<StartScreenDom> = {}): StartScreenDom {
  return {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
    ...overrides,
  };
}

describe("automation facade — startScreenState (design/slice-P7.12-cut.md §5 W2, extended by slice-F5-1b-cut.md §2-D4)", () => {
  it("reports active:false / workspace:null / prompt:'' / model:null / mode:null / sendEnabled:false / projectMenuOpen:false when no draft is open", () => {
    const { tabsStore, registry } = setupReadyTab();
    const startScreenDom = fakeStartScreenDom();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    expect(facade.startScreenState()).toEqual({
      ok: true,
      active: false,
      rendered: false,
      workspace: null,
      prompt: "",
      model: null,
      mode: null,
      sendEnabled: false,
      recentCount: 0,
      projectMenuOpen: false,
      // Codex-fixes (cut §3.7, B5-auto): `engine` is undefined until a
      // draft exists (mirrors workspace/prompt/model's draft-scoped reads);
      // `availableEngines` is the compiled-in catalog regardless of draft state.
      engine: undefined,
      // SLICE-CC A1: the compiled-in catalog now also includes "claude".
      availableEngines: ["core", "codex", "claude", "acp"],
    });
  });

  it("reports active/rendered/workspace/prompt/model off the live draft + recentCount/projectMenuOpen off the DOM probe", () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft();
    tabsStore.getState().setDraftPrompt("hi");
    tabsStore.getState().setDraftModel("gpt-5.2");
    const startScreenDom = fakeStartScreenDom({ rendered: () => true, recentCount: () => 3, projectMenuOpen: () => true });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    expect(facade.startScreenState()).toEqual({
      ok: true,
      active: true,
      rendered: true,
      workspace: null,
      prompt: "hi",
      model: "gpt-5.2",
      mode: "build",
      sendEnabled: false, // §3-D3: no workspace yet -> still disabled
      recentCount: 3,
      projectMenuOpen: true,
      // Codex-fixes (cut §3.7, B5-auto): openDraft() defaults the
      // draft's engine to "core" (tabs-store.ts) — the catalog is unchanged.
      engine: "core",
      // SLICE-CC A1: the compiled-in catalog now also includes "claude".
      availableEngines: ["core", "codex", "claude", "acp"],
    });
  });

  it("sendEnabled is true only once BOTH a workspace is chosen AND the prompt is non-blank (byte-parity with computeSendDisabledReason)", () => {
    const { tabsStore, registry } = setupReadyTab();
    const startScreenDom = fakeStartScreenDom({ rendered: () => true });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    tabsStore.getState().openDraft("/ws/chosen");
    expect(facade.startScreenState().sendEnabled).toBe(false); // prompt still blank

    tabsStore.getState().setDraftPrompt("   ");
    expect(facade.startScreenState().sendEnabled).toBe(false); // whitespace-only prompt

    tabsStore.getState().setDraftPrompt("go");
    expect(facade.startScreenState().sendEnabled).toBe(true);
  });

  it("model defaults to null (provider default) until an explicit pick is made", () => {
    const { tabsStore, registry } = setupReadyTab();
    const startScreenDom = fakeStartScreenDom();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    tabsStore.getState().openDraft("/ws/chosen");
    expect(facade.startScreenState().model).toBeNull();

    tabsStore.getState().setDraftModel("claude-opus-5-5");
    expect(facade.startScreenState().model).toBe("claude-opus-5-5");
  });
});

describe("automation facade — startScreenOpen / startScreenSetWorkspace / startScreenSetPrompt (design/slice-P7.12-cut.md §5 W2)", () => {
  it("startScreenOpen creates a draft (create-or-focus, mirrors the real New Session entry points)", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.startScreenOpen()).toEqual({ ok: true });
    expect(tabsStore.getState().draft).toEqual({ workspace: null, prompt: "", model: null, mode: "build", engine: "core" });
    expect(tabsStore.getState().draftActive).toBe(true);
  });

  it("startScreenOpen with a workspace argument seeds/overwrites the draft's workspace", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.startScreenOpen("/ws/preset")).toEqual({ ok: true });
    expect(tabsStore.getState().draft).toEqual({ workspace: "/ws/preset", prompt: "", model: null, mode: "build", engine: "core" });
  });

  it("startScreenSetWorkspace refuses with no_draft when no draft is open, and touches nothing", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.startScreenSetWorkspace("/ws/x")).toEqual({ ok: false, reason: "no_draft" });
    expect(tabsStore.getState().draft).toBeNull();
  });

  it("startScreenSetWorkspace writes through the same setDraftWorkspace store action a real folder pick uses", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft();

    expect(facade.startScreenSetWorkspace("/ws/y")).toEqual({ ok: true });
    expect(tabsStore.getState().draft?.workspace).toBe("/ws/y");
  });

  it("startScreenSetPrompt refuses with no_draft when no draft is open, and touches nothing", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.startScreenSetPrompt("hello")).toEqual({ ok: false, reason: "no_draft" });
    expect(tabsStore.getState().draft).toBeNull();
  });

  it("startScreenSetPrompt writes through the same setDraftPrompt store action the textarea uses", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft("/ws/z");

    expect(facade.startScreenSetPrompt("hello")).toEqual({ ok: true });
    expect(tabsStore.getState().draft?.prompt).toBe("hello");
  });
});

describe("automation facade — startScreenSetModel (design/slice-F5-1b-cut.md §2-D4)", () => {
  it("refuses with no_draft when no draft is open, and touches nothing", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.startScreenSetModel("gpt-5.2")).toEqual({ ok: false, reason: "no_draft" });
    expect(tabsStore.getState().draft).toBeNull();
  });

  it("writes through the same setDraftModel store action the model chip uses", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft("/ws/z");

    expect(facade.startScreenSetModel("gpt-5.2")).toEqual({ ok: true });
    expect(tabsStore.getState().draft?.model).toBe("gpt-5.2");
  });

  it("accepts null to clear back to the provider default", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft("/ws/z");
    tabsStore.getState().setDraftModel("gpt-5.2");

    expect(facade.startScreenSetModel(null)).toEqual({ ok: true });
    expect(tabsStore.getState().draft?.model).toBeNull();
  });
});

describe("automation facade — startScreenSetEngine (codex-fixes, cut §3.7)", () => {
  it("refuses with no_draft when no draft is open, and touches nothing", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    await expect(facade.startScreenSetEngine?.("codex")).resolves.toEqual({ ok: false, reason: "no_draft" });
    expect(tabsStore.getState().draft).toBeNull();
  });

  it("refuses with invalid_engine for an engine id outside the compiled-in catalog, and touches nothing", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft("/ws/z");

    await expect(facade.startScreenSetEngine?.("not-a-real-engine")).resolves.toEqual({ ok: false, reason: "invalid_engine" });
    expect(tabsStore.getState().draft?.engine).toBe("core");
  });

  it("writes through the SAME setDraftEngine store action a real engine picker would call", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, fakeStartScreenDom());
    tabsStore.getState().openDraft("/ws/z");
    expect(tabsStore.getState().draft?.engine).toBe("core"); // default before any pick

    await expect(facade.startScreenSetEngine?.("codex")).resolves.toEqual({ ok: true });
    expect(tabsStore.getState().draft?.engine).toBe("codex");
    expect(facade.startScreenState().engine).toBe("codex");
  });
});

describe("automation facade — startScreenSetMode", () => {
  it("uses the same draft mode setter as the start-screen menu", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, fakeStartScreenDom());
    tabsStore.getState().openDraft("/ws/z");

    expect(facade.startScreenSetMode("plan")).toEqual({ ok: true });
    expect(tabsStore.getState().draft?.mode).toBe("plan");
    expect(facade.startScreenState().mode).toBe("plan");
  });

  it("rejects an invalid mode without mutating the draft", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    tabsStore.getState().openDraft("/ws/z");

    expect(facade.startScreenSetMode("unsafe")).toEqual({ ok: false, reason: "invalid_mode" });
    expect(tabsStore.getState().draft?.mode).toBe("build");
  });
});

describe("automation facade — startScreenToggleProjectMenu (design/slice-F5-1b-cut.md §2-D4)", () => {
  it("refuses with no_draft when no draft is open, and never clicks the chip", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const clickProjectChip = vi.fn();
    const startScreenDom = fakeStartScreenDom({ clickProjectChip });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleProjectMenu(true)).resolves.toEqual({ ok: false, reason: "no_draft" });
    expect(clickProjectChip).not.toHaveBeenCalled();
  });

  it("is a no-op (no click) when the popover is already in the requested state", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const clickProjectChip = vi.fn();
    const startScreenDom = fakeStartScreenDom({ projectMenuOpen: () => false, clickProjectChip });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleProjectMenu(false)).resolves.toEqual({ ok: true });
    expect(clickProjectChip).not.toHaveBeenCalled();
  });

  it("clicks the chip and awaits the commit when opening", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    let open = false;
    const startScreenDom = fakeStartScreenDom({
      projectMenuOpen: () => open,
      clickProjectChip: () => {
        open = true;
      },
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleProjectMenu(true)).resolves.toEqual({ ok: true });
  });

  it("clicks the chip and awaits the commit when closing", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    let open = true;
    const startScreenDom = fakeStartScreenDom({
      projectMenuOpen: () => open,
      clickProjectChip: () => {
        open = false;
      },
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleProjectMenu(false)).resolves.toEqual({ ok: true });
  });

  it("reports did_not_open when a real click no-ops (button disabled/absent)", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const startScreenDom = fakeStartScreenDom({ projectMenuOpen: () => false, clickProjectChip: () => {} });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(atDeadline(() => facade.startScreenToggleProjectMenu(true), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
  });
});

describe("automation facade — startScreenModelMenuState / startScreenToggleModelMenu / startScreenSelectModelRow (cut-1)", () => {
  it("reads open:false and an empty group list when the popover isn't rendered", () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, fakeStartScreenDom());

    expect(facade.startScreenModelMenuState()).toEqual({ ok: true, open: false, level: null, groups: [] });
  });

  it("reads the level and the grouped rows straight off the DOM probe when the popover is open", () => {
    const { tabsStore, registry } = setupReadyTab();
    const groups = [
      { connectionId: "conn-main", label: "Main", count: 1, items: [{ id: "m1", name: "Model One", current: true }] },
      { connectionId: "conn-second", label: "Second", count: 1, items: [] },
    ];
    const startScreenDom = fakeStartScreenDom({
      modelMenuOpen: () => true,
      modelMenuLevel: () => "group",
      modelMenuGroups: () => groups,
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    expect(facade.startScreenModelMenuState()).toEqual({ ok: true, open: true, level: "group", groups });
  });

  it("startScreenToggleModelMenu refuses with no_draft when no draft is open, and never clicks the chip", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const clickModelChip = vi.fn();
    const startScreenDom = fakeStartScreenDom({ clickModelChip });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleModelMenu(true)).resolves.toEqual({ ok: false, reason: "no_draft" });
    expect(clickModelChip).not.toHaveBeenCalled();
  });

  it("startScreenToggleModelMenu is a no-op (no click) when the popover is already in the requested state", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const clickModelChip = vi.fn();
    const startScreenDom = fakeStartScreenDom({ modelMenuOpen: () => false, clickModelChip });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleModelMenu(false)).resolves.toEqual({ ok: true });
    expect(clickModelChip).not.toHaveBeenCalled();
  });

  it("startScreenToggleModelMenu clicks the chip and awaits the commit when opening", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    let open = false;
    const startScreenDom = fakeStartScreenDom({
      modelMenuOpen: () => open,
      clickModelChip: () => {
        open = true;
      },
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenToggleModelMenu(true)).resolves.toEqual({ ok: true });
  });

  it("startScreenToggleModelMenu reports did_not_open when a real click no-ops", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const startScreenDom = fakeStartScreenDom({ modelMenuOpen: () => false, clickModelChip: () => {} });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(atDeadline(() => facade.startScreenToggleModelMenu(true), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
  });

  it("startScreenSelectModelRow refuses with no_draft when no draft is open, and never clicks anything", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const clickModelChip = vi.fn();
    const clickModelItem = vi.fn(() => true);
    const startScreenDom = fakeStartScreenDom({ clickModelChip, clickModelItem });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenSelectModelRow("conn-second", "m2")).resolves.toEqual({ ok: false, reason: "no_draft" });
    expect(clickModelChip).not.toHaveBeenCalled();
    expect(clickModelItem).not.toHaveBeenCalled();
  });

  it("startScreenSelectModelRow opens the popover first when it is closed, then clicks the matching row", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    let open = false;
    const clickModelItem = vi.fn((connectionId: string, modelId: string) => {
      expect(connectionId).toBe("conn-second");
      expect(modelId).toBe("m2");
      open = false;
      return true;
    });
    const startScreenDom = fakeStartScreenDom({
      modelMenuOpen: () => open,
      clickModelChip: () => {
        open = true;
      },
      clickModelItem,
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenSelectModelRow("conn-second", "m2")).resolves.toEqual({ ok: true });
    expect(clickModelItem).toHaveBeenCalledTimes(1);
  });

  it("startScreenSelectModelRow does not re-open an already-open popover before clicking", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const clickModelChip = vi.fn();
    let open = true;
    const startScreenDom = fakeStartScreenDom({
      modelMenuOpen: () => open,
      clickModelChip,
      clickModelItem: () => {
        open = false;
        return true;
      },
    });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenSelectModelRow("conn-second", "m2")).resolves.toEqual({ ok: true });
    expect(clickModelChip).not.toHaveBeenCalled();
  });

  it("startScreenSelectModelRow reports not_present when no row matches the pair", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const startScreenDom = fakeStartScreenDom({ modelMenuOpen: () => true, clickModelItem: () => false });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(facade.startScreenSelectModelRow("conn-second", "unknown-model")).resolves.toEqual({
      ok: false,
      reason: "not_present",
    });
  });

  it("startScreenSelectModelRow reports did_not_close when the click delivers but the menu never closes", async () => {
    const { tabsStore, registry } = setupReadyTab();
    tabsStore.getState().openDraft("/ws/z");
    const startScreenDom = fakeStartScreenDom({ modelMenuOpen: () => true, clickModelItem: () => true });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), undefined, undefined, startScreenDom);

    await expect(atDeadline(() => facade.startScreenSelectModelRow("conn-second", "m2"), 500)).resolves.toEqual({ ok: false, reason: "did_not_close" });
  });
});

describe("automation facade — startScreenSubmit (design/slice-P7.12-cut.md §5 W2)", () => {
  it("delegates to submitStartDraft's own guards: no draft -> refusal, nothing sent", async () => {
    const { tabsStore, registry } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    await expect(facade.startScreenSubmit()).resolves.toEqual({ ok: false, message: "No draft to submit." });
  });

  it("creates the tab via the facade's OWN injected bridge, discards the draft, focuses the new tab, and queues the prompt for host_ready dispatch", async () => {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const bridge = stubBridge({
      createTab: vi.fn(async (): Promise<CreateTabResult> => ({ ok: true, tabId: "new-tab", workspace: "/ws/new" })),
    });
    const facade = createAutomationFacade(registry, tabsStore, bridge);

    tabsStore.getState().openDraft("/ws/new");
    tabsStore.getState().setDraftPrompt("hello from the facade");

    const result = await facade.startScreenSubmit();

    expect(result).toEqual({ ok: true, tabId: "new-tab" });
    expect(bridge.createTab).toHaveBeenCalledWith({ kind: "new", workspace: "/ws/new" });
    expect(tabsStore.getState().draft).toBeNull();
    expect(tabsStore.getState().draftActive).toBe(false);
    expect(tabsStore.getState().activeTabId).toBe("new-tab");

    // §4.2: the queued prompt dispatches (appendUserText + user_message) the
    // moment the new tab's connection goes ready — same Composer-echo
    // discipline every other send path in this file asserts byte-for-byte.
    const port = new FakeMessagePort();
    registry.registerPort("new-tab", "/ws/new", asPort(port));
    port.emit(HOST_READY("/ws/new", "sess-new"));
    const sends = port.sent.filter((m) => (m as { type: string }).type !== "ui_ready");
    expect(sends).toEqual([{ type: "user_message", requestId: expect.any(String), text: "hello from the facade" }]);
    for (const message of sends) {
      expect(() => uiToHostMessageSchema.parse(message)).not.toThrow();
    }
  });
});

describe("automation facade — prompt queue (design/slice-P7.14-cut.md §5 W3)", () => {
  it("queuePrompt rejects with unknown_tab for a tabId the registry has never seen", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.queuePrompt("ghost", "hi")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("queuePrompt rejects with not_ready when the tab's connection isn't ready", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/a", asPort(new FakeMessagePort())); // never emits host_ready
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    expect(facade.queuePrompt("tab-a", "hi")).toEqual({ ok: false, reason: "not_ready" });
  });

  it("queuePrompt succeeds WHILE a turn is running (busy is deliberately not a rejection), appending to the tail and returning its minted id", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const first = facade.queuePrompt(tabId, "first");
    const second = facade.queuePrompt(tabId, "second");

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(first.id).not.toBe(second.id);

    const queue = registry.getStore(tabId)!.getState().promptQueue;
    expect(queue.map((p) => ({ id: p.id, text: p.text }))).toEqual([
      { id: first.id, text: "first" },
      { id: second.id, text: "second" },
    ]);
    // Never touches the wire (design §1 — a pure renderer-side reducer mutation).
    expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
  });

  it("queuePrompt at TRULY IDLE returns the correct minted id even though the drainer immediately pops the item into queueInFlight (no tail-read crash)", () => {
    // setupReadyTab leaves the tab idle+unpaused with the drainer wired, so the
    // enqueue fires the drainer synchronously and the just-added item is popped
    // off the tail into queueInFlight BEFORE any tail read. The old
    // `queue[queue.length - 1]!.id` read crashed here (undefined tail); the fix
    // returns the id straight from enqueuePrompt.
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());

    const result = facade.queuePrompt(tabId, "hello");

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    const store = registry.getStore(tabId)!.getState();
    // The item was drained (dispatched on the wire, held in flight) — the queue
    // is empty, yet the returned id matches the in-flight item.
    expect(store.promptQueue).toEqual([]);
    expect(store.queueInFlight?.item.id).toBe(result.id);
    expect(store.queueInFlight?.item.text).toBe("hello");
    // The drain went out on the wire (turn was idle → immediate dispatch).
    const drains = port.sent.filter((m) => (m as { type: string }).type === "user_message");
    expect(drains).toHaveLength(1);
  });

  it("queueEdit rejects with unknown_tab / unknown_prompt, and rewrites the text on a known id", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" }); // keep the item queued, not auto-drained
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const queued = facade.queuePrompt(tabId, "original");
    if (!queued.ok) throw new Error("unreachable");

    expect(facade.queueEdit("ghost", queued.id, "x")).toEqual({ ok: false, reason: "unknown_tab" });
    expect(facade.queueEdit(tabId, "not-an-id", "x")).toEqual({ ok: false, reason: "unknown_prompt" });

    const result = facade.queueEdit(tabId, queued.id, "edited");

    expect(result).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().promptQueue).toEqual([{ id: queued.id, text: "edited", images: [] }]);
  });

  it("queueDelete rejects with unknown_tab / unknown_prompt, and removes a known id", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" }); // keep the item queued, not auto-drained
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    const queued = facade.queuePrompt(tabId, "to-delete");
    if (!queued.ok) throw new Error("unreachable");

    expect(facade.queueDelete("ghost", queued.id)).toEqual({ ok: false, reason: "unknown_tab" });
    expect(facade.queueDelete(tabId, "not-an-id")).toEqual({ ok: false, reason: "unknown_prompt" });

    const result = facade.queueDelete(tabId, queued.id);

    expect(result).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().promptQueue).toEqual([]);
  });

  it("queueResume rejects with unknown_tab, and clears queuePaused via the real resumeQueue action", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    registry.getStore(tabId)!.setState({ queuePaused: true });

    expect(facade.queueResume("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
    expect(registry.getStore(tabId)!.getState().queuePaused).toBe(true);

    expect(facade.queueResume(tabId)).toEqual({ ok: true });
    expect(registry.getStore(tabId)!.getState().queuePaused).toBe(false);
  });

  it("queueClear rejects with unknown_tab, and empties the queue + un-pauses via the real clearQueue action", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" }); // keep items queued, not auto-drained
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    facade.queuePrompt(tabId, "a");
    facade.queuePrompt(tabId, "b");
    registry.getStore(tabId)!.setState({ queuePaused: true });

    expect(facade.queueClear("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
    expect(registry.getStore(tabId)!.getState().promptQueue).toHaveLength(2);

    expect(facade.queueClear(tabId)).toEqual({ ok: true });
    const state = registry.getStore(tabId)!.getState();
    expect(state.promptQueue).toEqual([]);
    expect(state.queuePaused).toBe(false);
  });

  it("snapshot projects promptQueue with attachments stripped to imageCount and no base64", () => {
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" }); // keep the item queued, not auto-drained
    const facade = createAutomationFacade(registry, tabsStore, stubBridge());
    registry.getStore(tabId)!.getState().enqueuePrompt({
      text: "with image",
      images: [{ name: "a.png", sizeBytes: 10, attachment: { mediaType: "image/png", data: "QQ==" } }],
    });

    const snap = facade.snapshot();

    expect(snap.states[tabId]?.promptQueue).toEqual([{ id: expect.any(String), text: "with image", imageCount: 1 }]);
    expect(snap.states[tabId]?.queuePaused).toBe(false);
    assertNoFunctions(snap.states[tabId]?.promptQueue, "promptQueue");
  });
});

describe("automation facade — composerQueueState", () => {
  /**
   * A FAKE textarea's placeholder: the probe only relays the node's attribute,
   * so this pins pass-through, not Composer's running/idle copy (that needs
   * the real DOM — the owner live smoke).
   */
  const RUNNING_PLACEHOLDER = "Queue a message… (Esc to stop)";

  /**
   * Minimal `ComposerSlashDom` fake for the queue probe: a textarea double
   * (value/disabled/placeholder are fixed fakes, never Composer's real
   * render — inputEnabled here pins pass-through only). Supplied as
   * positional DI arg 16 (same slot automation.test.ts:732 pins).
   */
  function fakeComposerDom(over: Partial<ComposerSlashDom> = {}): ComposerSlashDom {
    const textarea = (): HTMLTextAreaElement =>
      ({ value: "", disabled: false, placeholder: RUNNING_PLACEHOLDER }) as HTMLTextAreaElement;
    return {
      textarea,
      menuMounted: () => false,
      rows: () => [],
      ...over,
    };
  }

  /** `setupReadyTab` + facade over a fake composer DOM; explicit active-tab set for clarity. */
  function buildQueueFacade(over: Partial<ComposerSlashDom> = {}) {
    const fixture = setupReadyTab();
    fixture.tabsStore.getState().setActiveTab(fixture.tabId);
    const facade = createAutomationFacade(
      fixture.registry,
      fixture.tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      fakeComposerDom(over), // 16 composerSlashDom
    );
    return { ...fixture, facade };
  }

  it("idle+ready tab: queueing is NOT armed, input enabled, all queue facts empty/false", () => {
    const { facade, tabId } = buildQueueFacade();

    expect(facade.composerQueueState(tabId)).toEqual({
      ok: true,
      running: false,
      connection: "ready",
      inputEnabled: true,
      placeholder: RUNNING_PLACEHOLDER,
      draft: "",
      enqueueWouldFire: false,
      queueLength: 0,
      paused: false,
      draining: false,
    });
  });

  it("DoD pin: a running turn arms the enqueue route while the input STAYS enabled (submit would queue, not be lost)", () => {
    const { facade, tabId, port } = buildQueueFacade();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });

    const state = facade.composerQueueState(tabId);

    expect(state).toMatchObject({
      ok: true,
      running: true,
      enqueueWouldFire: true,
      queueLength: 0,
      paused: false,
      draining: false,
      inputEnabled: true,
    });
  });

  it("running with two queued prompts: queueLength 2, enqueue still armed (a third would queue), then FIFO drain a→b through the REAL drainer", () => {
    const { facade, tabId, port } = buildQueueFacade();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    expect(facade.queuePrompt(tabId, "a").ok).toBe(true);
    expect(facade.queuePrompt(tabId, "b").ok).toBe(true);

    const before = facade.composerQueueState(tabId);
    expect(before).toMatchObject({ queueLength: 2, enqueueWouldFire: true, running: true, draining: false });

    // turn ends cleanly -> the drainer pops "a" onto the wire (FIFO) into the
    // in-flight slot; "b" stays queued behind it.
    port.emit({ type: "agent_event", turnId: "t0", event: { type: "loop_end", reason: "completed", turns: 1 } });
    const sentTexts = port.sent
      .filter((m) => (m as { type: string }).type === "user_message")
      .map((m) => (m as { text: string }).text);
    expect(sentTexts).toEqual(["a"]);
    const midDrain = facade.composerQueueState(tabId);
    expect(midDrain).toMatchObject({ queueLength: 1, draining: true, enqueueWouldFire: true });

    // The drain's own turn: started -> running, then loop_end -> "b" drains.
    // The drain's requestId is the most recent user_message on the wire ("a"'s
    // drain) — matching it is what clears queueInFlight on turn_started.
    const drainRequestId = port.sent
      .filter((m) => (m as { type: string }).type === "user_message")
      .map((m) => (m as { requestId: string }).requestId)
      .at(-1)!;
    port.emit({ type: "turn_started", requestId: drainRequestId, turnId: "t1" });
    port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "completed", turns: 1 } });

    const allSentTexts = port.sent
      .filter((m) => (m as { type: string }).type === "user_message")
      .map((m) => (m as { text: string }).text);
    expect(allSentTexts).toEqual(["a", "b"]); // FIFO preserved end-to-end

    // "b"'s drain sits in the in-flight window until ITS turn_started
    // arrives; ack it and end the turn so the tab returns fully quiet.
    const drainRequestIdB = port.sent
      .filter((m) => (m as { type: string }).type === "user_message")
      .map((m) => (m as { requestId: string }).requestId)
      .at(-1)!;
    port.emit({ type: "turn_started", requestId: drainRequestIdB, turnId: "t2" });
    port.emit({ type: "agent_event", turnId: "t2", event: { type: "loop_end", reason: "completed", turns: 1 } });

    const drained = facade.composerQueueState(tabId);
    expect(drained).toMatchObject({ queueLength: 0, draining: false, paused: false, running: false });
  });

  it("in-flight window pin: turn momentarily idle with a drained item unacknowledged — a submit would still enqueue", () => {
    const { facade, tabId, registry } = buildQueueFacade();
    registry.getStore(tabId)!.setState({
      queueInFlight: { requestId: "in-flight", item: { id: "q1", text: "x", images: [] } },
    });

    const state = facade.composerQueueState(tabId);

    expect(state).toMatchObject({ running: false, draining: true, enqueueWouldFire: true });
  });

  it("anomalous loop_end pauses the queue (held item, nothing drains); queueResume clears the pause and the drainer then delivers FIFO", () => {
    const { facade, tabId, port } = buildQueueFacade();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    facade.queuePrompt(tabId, "held");
    port.emit({ type: "agent_event", turnId: "t0", event: { type: "loop_end", reason: "error", turns: 1 } });

    const paused = facade.composerQueueState(tabId);
    // After the errored end the turn is idle with nothing in flight, so a NEW
    // submit would take the DIRECT path (shouldEnqueue("idle", null) ===
    // false, the §3.4 pin) — the pause holds the QUEUED item, it does not
    // re-route fresh sends. The held item stays off the wire.
    expect(paused).toMatchObject({ paused: true, queueLength: 1, enqueueWouldFire: false, running: false });
    expect(port.sent.filter((m) => (m as { type: string }).type === "user_message")).toEqual([]);

    // Resume: pause clears and the drainer immediately dispatches the held
    // item onto the wire ("don't send silently" is over — the user resumed).
    expect(facade.queueResume(tabId)).toEqual({ ok: true });
    const resumed = facade.composerQueueState(tabId);
    expect(resumed).toMatchObject({ paused: false, queueLength: 0, draining: true });
    const sentTexts = port.sent
      .filter((m) => (m as { type: string }).type === "user_message")
      .map((m) => (m as { text: string }).text);
    expect(sentTexts).toEqual(["held"]);
  });

  it("refuses tab_not_active for a registered-but-background tab", () => {
    const { facade, registry, tabsStore, port } = buildQueueFacade();
    registry.registerPort("tab-b", "/ws/b", asPort(port));
    tabsStore.getState().setActiveTab("tab-a");

    expect(facade.composerQueueState("tab-b")).toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("an unknown tabId reports tab_not_active (the active-tab guard runs first, slashMenuState's exact order — unknown_tab is unreachable for this probe)", () => {
    const { facade } = buildQueueFacade();

    // With the active tab being "tab-a", a never-registered id fails the
    // active-tab equality check before any registry lookup — the same
    // structural refusal every composer-scoped probe (slashMenuState,
    // composerType, composerKey) returns for a foreign id.
    expect(facade.composerQueueState("ghost")).toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("unmounted textarea is a valid reading, not an error: inputEnabled/placeholder null, draft empty", () => {
    const { facade, tabId } = buildQueueFacade({
      textarea: () => null,
    });

    const state = facade.composerQueueState(tabId);

    expect(state).toMatchObject({ ok: true, inputEnabled: null, placeholder: null, draft: "" });
  });

  it("relays the real node's disabled flag and draft (inputEnabled false when the connection gate disables it)", () => {
    const { facade, tabId } = buildQueueFacade({
      textarea: () => ({ value: "typed", disabled: true, placeholder: "Message the agent…" }) as HTMLTextAreaElement,
    });

    expect(facade.composerQueueState(tabId)).toMatchObject({ inputEnabled: false, draft: "typed", placeholder: "Message the agent…" });
  });

  it("§10.15.1 pin: a child surface ALWAYS direct-sends — enqueue is never armed there", () => {
    const { facade, tabId, port, registry } = buildQueueFacade();
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    registry.getStore(tabId)!.setState({ childSurface: true });

    const state = facade.composerQueueState(tabId);

    expect(state).toMatchObject({ ok: true, running: true, enqueueWouldFire: false });
  });
});

describe("automation facade — modelPillState / modelPillPick (design/slice-P7.15-cut.md §2.6 W4)", () => {
  const noTranscriptDom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom: TodoPanelDom = { panel: () => null };
  const noStartScreenDom: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };

  function settingsSnapshotWithCatalog(providerId: string, models: { id: string; name?: string }[]): SettingsSnapshot {
    return {
      settings: {
        version: 2,
        provider: providerV2({ id: providerId }),
        tools: {},
        permissions: { alwaysAllow: [] },
        ui: { theme: "system" },
        security: { allowWeakSecretStorage: false },
      },
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
      catalog: [{ id: providerId, name: providerId, authKind: "api_key", models }],
    };
  }

  /** A bare zustand settings store carrying exactly the given snapshot — never the app singleton, same isolation discipline as setupReadyTab's fresh tabsStore/registry. */
  function settingsStoreWith(snapshot: SettingsSnapshot | null) {
    const store = createSettingsStore();
    store.setState({ snapshot });
    return store;
  }

  /** A fully-controllable fake `ModelPillDom` (design §2.6 W4): `mounted`/`popoverOpen`/`page`/`manageDisabled` are frozen at construction (read-only probes); `clickChip`/`clickRootRow`/`clickItemAt` are spies so a test can assert exactly which real click the facade would have fired. */
  function pillDom(
    overrides: Partial<{ mounted: boolean; popoverOpen: boolean; page: "root" | "model" | "effort"; manageDisabled: boolean }> = {},
  ): ModelPillDom {
    return {
      mounted: () => overrides.mounted ?? true,
      popoverOpen: () => overrides.popoverOpen ?? false,
      currentPage: () => overrides.page ?? "root",
      manageDisabled: () => overrides.manageDisabled ?? true,
      clickChip: vi.fn<() => void>(),
      clickRootRow: vi.fn<(row: "model" | "effort") => void>(),
      clickItemAt: vi.fn<(index: number) => void>(),
    };
  }

  describe("modelPillState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(null),
      );
      expect(facade.modelPillState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("reports present:false with conservative defaults when the pill isn't mounted (no active tab's chat UI yet)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom({ mounted: false }),
        settingsStoreWith(null),
      );
      expect(facade.modelPillState(tabId)).toEqual({
        ok: true,
        present: false,
        label: null,
        menuOpen: false,
        page: "root",
        effortRowVisible: false,
        modelItems: [],
        effortItems: [],
        currentModel: null,
        currentEffort: null,
        modelPickDisabled: true,
        manageModelsDisabled: true,
      });
    });

    it("reports label/modelItems/effortItems computed with the SAME pillLabel/modelDisplayName/modelMenuItems helpers ModelPill.tsx renders with", () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "high", availableEffortLevels: ["off", "high", "max"] });
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-5.2", name: "GLM-5.2" }])),
      );
      expect(facade.modelPillState(tabId)).toEqual({
        ok: true,
        present: true,
        label: "GLM-5.2 · High",
        menuOpen: false,
        page: "root",
        effortRowVisible: true,
        modelItems: [{ id: "glm-5.2", name: "GLM-5.2" }],
        effortItems: ["off", "high", "max"],
        currentModel: "glm-5.2",
        currentEffort: "high",
        modelPickDisabled: false,
        manageModelsDisabled: true,
      });
    });

    it("reports menuOpen/page straight off the DOM accessor — the popover's open/page state is local component useState, not store-observable", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom({ popoverOpen: true, page: "effort" }),
        settingsStoreWith(null),
      );
      const state = facade.modelPillState(tabId);
      expect(state.ok).toBe(true);
      if (!state.ok) throw new Error("unreachable");
      expect(state.menuOpen).toBe(true);
      expect(state.page).toBe("effort");
    });

    it("reports effortRowVisible:false + empty effortItems for a non-reasoning model (availableEffortLevels undefined) — the same capability gate that hides the row", () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-4.6", reasoningEffort: "off", availableEffortLevels: undefined });
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-4.6" }])),
      );
      const state = facade.modelPillState(tabId);
      expect(state.ok).toBe(true);
      if (!state.ok) throw new Error("unreachable");
      expect(state.effortRowVisible).toBe(false);
      expect(state.effortItems).toEqual([]);
      expect(state.label).toBe("glm-4.6");
    });

    it("reports modelPickDisabled:false WHILE a CORE turn is running — the pick is queued for the next turn", () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(null),
      );
      const state = facade.modelPillState(tabId);
      expect(state.ok).toBe(true);
      if (!state.ok) throw new Error("unreachable");
      expect(state.modelPickDisabled).toBe(false);
    });

    it("reports modelPickDisabled:true WHILE a turn is running on a FOREIGN engine (codex/claude keep their between-turns rule)", () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit(FOREIGN_READY("/ws/a", "sess-a"));
      port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(null),
      );
      const state = facade.modelPillState(tabId);
      expect(state.ok).toBe(true);
      if (!state.ok) throw new Error("unreachable");
      expect(state.modelPickDisabled).toBe(true);
    });
  });

  describe("modelPillPick", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const dom = pillDom();
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(null),
      );
      await expect(facade.modelPillPick(tabId, { kind: "open" })).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(dom.clickChip).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab) — defensive-only: activeTabId forced past normal setActiveTab validation, mirroring snapshot()'s own defensive registry-miss comment", async () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      // Bypasses the guarded setActiveTab action (which validates the tab
      // exists) to reach the defensive branch — same technique other tests in
      // this file use to poke at a store's raw setState.
      tabsStore.setState({ activeTabId: "ghost" });
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom(),
        settingsStoreWith(null),
      );
      await expect(facade.modelPillPick("ghost", { kind: "open" })).resolves.toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("refuses with not_present when the pill isn't mounted", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom({ mounted: false }),
        settingsStoreWith(null),
      );
      await expect(facade.modelPillPick(tabId, { kind: "open" })).resolves.toEqual({ ok: false, reason: "not_present" });
    });

    it("refuses EVERY pick kind with pick_disabled WHILE a turn is running on a FOREIGN engine (the between-turns-guard negative) — and never touches the DOM", async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit(FOREIGN_READY("/ws/a", "sess-a"));
      port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
      const dom = pillDom();
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-4.6" }])),
      );
      // pick_disabled is checked BEFORE any click — a real disabled button
      // no-ops a real click too, so this stays synchronous in the facade and
      // resolves immediately here (no commit to await).
      await expect(facade.modelPillPick(tabId, { kind: "open" })).resolves.toEqual({ ok: false, reason: "pick_disabled" });
      await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-4.6" })).resolves.toEqual({ ok: false, reason: "pick_disabled" });
      expect(dom.clickChip).not.toHaveBeenCalled();
      expect(dom.clickItemAt).not.toHaveBeenCalled();
    });

    it('kind:"open" clicks the chip and succeeds when the popover reports open only after a tick (the React-commit race a live smoke caught — previously a false did_not_open)', async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let open = false;
      // Models a REAL React commit: the click schedules the state flip onto
      // the NEXT tick rather than applying it synchronously, exactly like
      // `setOpen(true)` not being committed by the very next line.
      const clickChip = vi.fn(() => {
        setTimeout(() => {
          open = true;
        }, 0);
      });
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => open,
        currentPage: () => "root",
        manageDisabled: () => true,
        clickChip,
        clickRootRow: vi.fn(),
        clickItemAt: vi.fn(),
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(null),
      );
      await expect(facade.modelPillPick(tabId, { kind: "open" })).resolves.toEqual({ ok: true });
      expect(clickChip).toHaveBeenCalledTimes(1);
    });

    it('kind:"open" refuses with did_not_open when the popover never opens (a genuine no-open, e.g. a disabled chip DOM node / guard drift) — fails fast, bounded by the commit-poll deadline rather than hanging', async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        pillDom({ popoverOpen: false }),
        settingsStoreWith(null),
      );
      await expect(atDeadline(() => facade.modelPillPick(tabId, { kind: "open" }), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
    });

    it('kind:"model" opens the popover, navigates to the Model page, and clicks the item at the SAME index modelMenuItems/the component\'s own .map() renders — both the chip-click and the row-click commit on a LATER tick, exercising the fix twice in one call', async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "high", availableEffortLevels: ["off", "high", "max"] });
      let open = false;
      let page: "root" | "model" | "effort" = "root";
      const clickChip = vi.fn(() => {
        setTimeout(() => {
          open = true;
        }, 0);
      });
      const clickRootRow = vi.fn((row: "model" | "effort") => {
        setTimeout(() => {
          page = row;
        }, 0);
      });
      const clickItemAt = vi.fn();
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => open,
        currentPage: () => page,
        manageDisabled: () => true,
        clickChip,
        clickRootRow,
        clickItemAt,
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-5.2", name: "GLM-5.2" }, { id: "glm-4.6", name: "GLM-4.6" }])),
      );
      await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-4.6" })).resolves.toEqual({ ok: true });
      expect(clickChip).toHaveBeenCalledTimes(1);
      expect(clickRootRow).toHaveBeenCalledWith("model");
      // glm-4.6 is index 1 in the catalog-ordered modelItems list.
      expect(clickItemAt).toHaveBeenCalledWith(1);
    });

    it('kind:"model" with an already-open popover on the right page skips the chip/row clicks and clicks straight through', async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", availableEffortLevels: undefined });
      const clickChip = vi.fn();
      const clickRootRow = vi.fn();
      const clickItemAt = vi.fn();
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => true,
        currentPage: () => "model",
        manageDisabled: () => true,
        clickChip,
        clickRootRow,
        clickItemAt,
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-5.2" }])),
      );
      await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: true });
      expect(clickChip).not.toHaveBeenCalled();
      expect(clickRootRow).not.toHaveBeenCalled();
      expect(clickItemAt).toHaveBeenCalledWith(0);
    });

    it('kind:"model" refuses with unknown_value for a model id not in the (catalog + current) list, without clicking any item', async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", availableEffortLevels: ["off", "high"] });
      const clickItemAt = vi.fn();
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => true,
        currentPage: () => "model",
        manageDisabled: () => true,
        clickChip: vi.fn(),
        clickRootRow: vi.fn(),
        clickItemAt,
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(settingsSnapshotWithCatalog("z-ai", [{ id: "glm-5.2" }])),
      );
      await expect(facade.modelPillPick(tabId, { kind: "model", value: "not-a-real-model" })).resolves.toEqual({ ok: false, reason: "unknown_value" });
      expect(clickItemAt).not.toHaveBeenCalled();
    });

    it('kind:"effort" refuses with effort_row_hidden for a non-reasoning model (no Effort row to navigate to) — the predicate never gets satisfied, so this too fails fast bounded by the commit-poll deadline rather than hanging', async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-4.6", reasoningEffort: "off", availableEffortLevels: undefined });
      // A real DOM never lands on "effort" here — clickRootRow("effort") is a
      // no-op because the row isn't rendered (design §2.2), so `currentPage`
      // stays "root" no matter how many times it's clicked.
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => true,
        currentPage: () => "root",
        manageDisabled: () => true,
        clickChip: vi.fn(),
        clickRootRow: vi.fn(),
        clickItemAt: vi.fn(),
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(null),
      );
      await expect(atDeadline(() => facade.modelPillPick(tabId, { kind: "effort", value: "high" }), 500)).resolves.toEqual({ ok: false, reason: "effort_row_hidden" });
      expect(dom.clickItemAt).not.toHaveBeenCalled();
    });

    it('kind:"effort" navigates to the Effort page and clicks the item at the matching index — chip-click and row-click both commit on a LATER tick', async () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", availableEffortLevels: ["off", "high", "max"] });
      let open = false;
      let page: "root" | "model" | "effort" = "root";
      const clickChip = vi.fn(() => {
        setTimeout(() => {
          open = true;
        }, 0);
      });
      const clickRootRow = vi.fn((row: "model" | "effort") => {
        setTimeout(() => {
          page = row;
        }, 0);
      });
      const clickItemAt = vi.fn();
      const dom: ModelPillDom = {
        mounted: () => true,
        popoverOpen: () => open,
        currentPage: () => page,
        manageDisabled: () => true,
        clickChip,
        clickRootRow,
        clickItemAt,
      };
      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDom,
        noTodoPanelDom,
        noStartScreenDom,
        dom,
        settingsStoreWith(null),
      );
      await expect(facade.modelPillPick(tabId, { kind: "effort", value: "max" })).resolves.toEqual({ ok: true });
      expect(clickRootRow).toHaveBeenCalledWith("effort");
      expect(clickItemAt).toHaveBeenCalledWith(2);
    });
  });
});

describe("automation facade — ctxPopoverState / ctxPopoverOpen (design/slice-P7.17-cut.md F12 W4)", () => {
  const noTranscriptDom3: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom3: TodoPanelDom = { panel: () => null };
  const noStartScreenDom3: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom3: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom3: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };

  /** A bare zustand settings store with no snapshot — the ctx-popover facade methods never read it, but `createAutomationFacade`'s signature requires one. */
  function emptySettingsStore3() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  /** A fully-controllable fake `CtxPopoverDom` (same discipline as modelPillState's `pillDom`): read probes are frozen at construction via `overrides`; `clickTrigger` is a spy so a test can assert exactly which real click the facade would have fired. */
  function fakeCtxPopoverDom(
    overrides: Partial<{
      mounted: boolean;
      open: boolean;
      percentText: string | null;
      headline: string | null;
      rows: { label: string; percent: number; tokens: number }[];
      contextExpanded: boolean;
      sessionLineVisible: boolean;
    }> = {},
  ): CtxPopoverDom {
    return {
      mounted: () => overrides.mounted ?? true,
      open: () => overrides.open ?? false,
      clickTrigger: vi.fn<() => void>(),
      percentText: () => overrides.percentText ?? "42% ctx",
      headline: () => overrides.headline ?? "1.2K/10K (12%)",
      rows: () => overrides.rows ?? [],
      contextExpanded: () => overrides.contextExpanded ?? false,
      clickContextToggle: vi.fn<() => void>(),
      sessionLineVisible: () => overrides.sessionLineVisible ?? false,
    };
  }

  /** Builds a facade wired ONLY for the ctx-popover methods — the settings plumbing is present (required by `createAutomationFacade`'s signature) but never exercised by these tests. */
  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, dom: CtxPopoverDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom3,
      noTodoPanelDom3,
      noStartScreenDom3,
      noModelPillDom3,
      emptySettingsStore3(),
      inertSettingsDom3,
      dom,
    );
  }

  describe("ctxPopoverState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const facade = buildFacade(registry, tabsStore, fakeCtxPopoverDom());
      expect(facade.ctxPopoverState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("rejects an unknown tabId (unknown_tab) — defensive-only: activeTabId forced past normal setActiveTab validation, mirroring modelPillState's own defensive-branch test", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const facade = buildFacade(registry, tabsStore, fakeCtxPopoverDom());
      expect(facade.ctxPopoverState("ghost")).toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("reports the closed/empty shape (not an error) when the ctx meter isn't mounted yet — pre-context_usage, Composer's own ctxPercent!==null mount gate", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = buildFacade(registry, tabsStore, fakeCtxPopoverDom({ mounted: false }));
      expect(facade.ctxPopoverState(tabId)).toEqual({
        ok: true,
        open: false,
        contextExpanded: false,
        headline: null,
        percentText: null,
        rows: [],
        sessionTokens: null,
      });
    });

    it("reports percentText even while the panel is closed (the trigger chip's own always-visible text) but leaves headline/rows/sessionTokens at their closed defaults", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: false, percentText: "7% ctx" });
      const facade = buildFacade(registry, tabsStore, dom);
      expect(facade.ctxPopoverState(tabId)).toEqual({
        ok: true,
        open: false,
        contextExpanded: false,
        percentText: "7% ctx",
        headline: null,
        rows: [],
        sessionTokens: null,
      });
    });

    it("returns a full reading (percentText/headline/rows/sessionTokens) when the meter is mounted and the panel is open — sessionTokens copied straight off the live store, not re-parsed from rendered text", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      registry.getStore(tabId)?.setState({
        sessionTokens: { input: 100, output: 50, total: 150, latestCacheRead: 75, latestCacheInput: 100 },
      });
      const dom = fakeCtxPopoverDom({
        mounted: true,
        open: true,
        percentText: "42% ctx",
        headline: "1.2K/10K (12%)",
        rows: [
          { label: "Messages", percent: 60, tokens: 600 },
          { label: "System prompt", percent: 40, tokens: 400 },
        ],
        contextExpanded: true,
        sessionLineVisible: true,
      });
      const facade = buildFacade(registry, tabsStore, dom);
      expect(facade.ctxPopoverState(tabId)).toEqual({
        ok: true,
        open: true,
        contextExpanded: true,
        percentText: "42% ctx",
        headline: "1.2K/10K (12%)",
        rows: [
          { label: "Messages", percent: 60, tokens: 600 },
          { label: "System prompt", percent: 40, tokens: 400 },
        ],
        sessionTokens: { input: 100, output: 50, total: 150, latestCacheRead: 75, latestCacheInput: 100 },
      });
    });

    it("reports sessionTokens:null while open if the session line isn't rendered yet (no finish landed this session), even though the store already carries a stale value from a prior tab lifecycle", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      registry.getStore(tabId)?.setState({ sessionTokens: { input: 1, output: 1, total: 2 } });
      const dom = fakeCtxPopoverDom({ mounted: true, open: true, sessionLineVisible: false });
      const facade = buildFacade(registry, tabsStore, dom);
      const state = facade.ctxPopoverState(tabId);
      expect(state.ok).toBe(true);
      if (!state.ok) throw new Error("unreachable");
      expect(state.sessionTokens).toBeNull();
    });
  });

  describe("ctxPopoverOpen", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const dom = fakeCtxPopoverDom();
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverOpen(tabId, true)).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(dom.clickTrigger).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab)", async () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const facade = buildFacade(registry, tabsStore, fakeCtxPopoverDom());
      await expect(facade.ctxPopoverOpen("ghost", true)).resolves.toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("refuses with not_present when the ctx meter isn't mounted", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: false });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverOpen(tabId, true)).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(dom.clickTrigger).not.toHaveBeenCalled();
    });

    it("no-ops (ok:true, no click) when the panel already reports the requested open state", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: true });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverOpen(tabId, true)).resolves.toEqual({ ok: true });
      expect(dom.clickTrigger).not.toHaveBeenCalled();
    });

    it("clicks the trigger and succeeds when the panel reports open only after a tick (the same React-commit race modelPillPick fixes)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let open = false;
      // Models a REAL React commit: the click schedules the state flip onto
      // the NEXT tick rather than applying it synchronously.
      const clickTrigger = vi.fn(() => {
        setTimeout(() => {
          open = true;
        }, 0);
      });
      const dom: CtxPopoverDom = {
        mounted: () => true,
        open: () => open,
        clickTrigger,
        percentText: () => "1% ctx",
        headline: () => null,
        rows: () => [],
        contextExpanded: () => false,
        clickContextToggle: vi.fn<() => void>(),
        sessionLineVisible: () => false,
      };
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverOpen(tabId, true)).resolves.toEqual({ ok: true });
      expect(clickTrigger).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_open when the click never opens the panel (a genuine no-op click) — fails fast, bounded by the commit-poll deadline rather than hanging", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: false });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(atDeadline(() => facade.ctxPopoverOpen(tabId, true), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
      expect(dom.clickTrigger).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_close when the click never closes the panel, bounded by the same commit-poll deadline", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: true });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(atDeadline(() => facade.ctxPopoverOpen(tabId, false), 500)).resolves.toEqual({ ok: false, reason: "did_not_close" });
      expect(dom.clickTrigger).toHaveBeenCalledTimes(1);
    });
  });

  describe("ctxPopoverContext", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const dom = fakeCtxPopoverDom();
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverContext(tabId, true)).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(dom.clickContextToggle).not.toHaveBeenCalled();
    });

    it("refuses with not_present when the ctx meter isn't mounted", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: false });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverContext(tabId, true)).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(dom.clickContextToggle).not.toHaveBeenCalled();
    });

    it("no-ops (ok:true, no click) when the section already reports the requested state", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: true, contextExpanded: true });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverContext(tabId, true)).resolves.toEqual({ ok: true });
      expect(dom.clickContextToggle).not.toHaveBeenCalled();
    });

    it("opens the panel first when it is closed, then clicks the header toggle (the toggle only exists in the dialog)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let open = false;
      let expanded = false;
      const dom: CtxPopoverDom = {
        mounted: () => true,
        open: () => open,
        clickTrigger: vi.fn(() => { setTimeout(() => { open = true; }, 0); }),
        percentText: () => "1% ctx",
        headline: () => null,
        rows: () => [],
        contextExpanded: () => expanded,
        clickContextToggle: vi.fn(() => { setTimeout(() => { expanded = true; }, 0); }),
        sessionLineVisible: () => false,
      };
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(facade.ctxPopoverContext(tabId, true)).resolves.toEqual({ ok: true });
      expect(dom.clickTrigger).toHaveBeenCalledTimes(1);
      expect(dom.clickContextToggle).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_expand when the toggle click never expands the section, bounded by the commit-poll deadline", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const dom = fakeCtxPopoverDom({ mounted: true, open: true, contextExpanded: false });
      const facade = buildFacade(registry, tabsStore, dom);
      await expect(atDeadline(() => facade.ctxPopoverContext(tabId, true), 500)).resolves.toEqual({ ok: false, reason: "did_not_expand" });
      expect(dom.clickContextToggle).toHaveBeenCalledTimes(1);
    });
  });
});

describe("automation facade — settings probe/driver (design/slice-P7.16-cut.md §5 W4)", () => {
  const noTranscriptDom2: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom2: TodoPanelDom = { panel: () => null };
  const noStartScreenDom2: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };

  function baseSnapshot(alwaysAllow: AlwaysAllowRule[]): SettingsSnapshot {
    return {
      settings: {
        version: 2,
        provider: providerV2({ id: "z-ai" }),
        tools: {},
        permissions: { alwaysAllow },
        ui: { theme: "system" },
        security: { allowWeakSecretStorage: false },
      },
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
      catalog: [],
    };
  }

  /** A bare zustand settings store carrying `alwaysAllow`, same isolation discipline as modelPillState's `settingsStoreWith`. */
  function settingsStoreWithRules(alwaysAllow: AlwaysAllowRule[]) {
    const store = createSettingsStore();
    store.setState({ snapshot: baseSnapshot(alwaysAllow) });
    return store;
  }

  /** Builds a facade wired ONLY for the settings methods — the tab/registry plumbing is present (required by `createAutomationFacade`'s signature) but never exercised by these tests. */
  function buildFacade(settingsStore: ReturnType<typeof createSettingsStore>, dom: SettingsDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom2,
      noTodoPanelDom2,
      noStartScreenDom2,
      noModelPillDom,
      settingsStore,
      dom,
    );
  }

  /** A fully-controllable fake `SettingsDom` (same discipline as modelPillState's `pillDom`): read probes are frozen at construction via `overrides`; every drive method is a spy so a test can assert exactly which real DOM action the facade would have fired. */
  function fakeSettingsDom(
    overrides: Partial<{
      mounted: boolean;
      activePane: string | null;
      panesVisible: string[];
      searchQuery: string;
      clickPaneTabResult: boolean;
      fillToolResult: boolean;
      canSubmit: boolean;
      clickRemoveResult: boolean;
      toolInputValue: string;
      removeRowExists: boolean;
    }> = {},
  ): SettingsDom {
    return {
      mounted: () => overrides.mounted ?? true,
      activePane: () => overrides.activePane ?? "provider",
      panesVisible: () => overrides.panesVisible ?? ["provider", "permissions"],
      searchQuery: () => overrides.searchQuery ?? "",
      clickSidebarSettings: vi.fn<() => void>(),
      clickBackToApp: vi.fn<() => void>(),
      clickPaneTab: vi.fn<(paneId: string) => boolean>(() => overrides.clickPaneTabResult ?? true),
      fillPermissionTool: vi.fn<(value: string) => boolean>(() => overrides.fillToolResult ?? true),
      fillPermissionPattern: vi.fn<(value: string) => void>(),
      permissionToolInputValue: () => overrides.toolInputValue ?? "",
      canSubmitPermissionAdd: () => overrides.canSubmit ?? true,
      clickPermissionAdd: vi.fn<() => void>(),
      clickPermissionRemove: vi.fn<(ariaLabel: string) => boolean>(() => overrides.clickRemoveResult ?? true),
      permissionRemoveRowExists: () => overrides.removeRowExists ?? false,
    };
  }

  describe("settingsState", () => {
    it("reports the closed shape (empty defaults) when the dialog isn't mounted — never reads the DOM probes or the store snapshot", () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([{ toolName: "Bash", pattern: "git *" }]), dom);
      expect(facade.settingsState()).toEqual({
        open: false,
        activePane: null,
        panesVisible: [],
        searchQuery: "",
        permissions: { groups: [] },
      });
    });

    it("groups permissions from the settings-store snapshot via the SAME groupAlwaysAllowRules/ruleHasPattern/ruleDisplayPattern helpers PermissionsEditor.tsx renders with — a pattern-less rule reports pattern:null, display:'all uses'", () => {
      const dom = fakeSettingsDom({ mounted: true, activePane: "permissions", panesVisible: ["provider", "permissions"], searchQuery: "" });
      const rules: AlwaysAllowRule[] = [
        { toolName: "Bash", pattern: "git *" },
        { toolName: "Bash", pattern: "node *" },
        { toolName: "Edit" },
      ];
      const facade = buildFacade(settingsStoreWithRules(rules), dom);
      expect(facade.settingsState()).toEqual({
        open: true,
        activePane: "permissions",
        panesVisible: ["provider", "permissions"],
        searchQuery: "",
        permissions: {
          groups: [
            { toolName: "Bash", rules: [{ pattern: "git *", display: "git *" }, { pattern: "node *", display: "node *" }] },
            { toolName: "Edit", rules: [{ pattern: null, display: "all uses" }] },
          ],
        },
      });
    });

    it("reads open/activePane/panesVisible/searchQuery straight off the DOM accessor — local component useState, not store-observable", () => {
      const dom = fakeSettingsDom({ mounted: true, activePane: "tools", panesVisible: ["provider", "tools"], searchQuery: "concurrency" });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      const state = facade.settingsState();
      expect(state.activePane).toBe("tools");
      expect(state.panesVisible).toEqual(["provider", "tools"]);
      expect(state.searchQuery).toBe("concurrency");
    });
  });

  describe("settingsOpen", () => {
    it("no-ops (ok:true) without touching the DOM when the dialog is already mounted", async () => {
      const dom = fakeSettingsDom({ mounted: true });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsOpen()).resolves.toEqual({ ok: true });
      expect(dom.clickSidebarSettings).not.toHaveBeenCalled();
    });

    it("clicks the sidebar gear trigger and succeeds when mounted() reports true only after a tick (the same React-commit race modelPillPick fixes)", async () => {
      let mounted = false;
      const clickSidebarSettings = vi.fn(() => {
        setTimeout(() => {
          mounted = true;
        }, 0);
      });
      const dom: SettingsDom = {
        ...fakeSettingsDom({ mounted: false }),
        mounted: () => mounted,
        clickSidebarSettings,
      };
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsOpen()).resolves.toEqual({ ok: true });
      expect(clickSidebarSettings).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_open when the dialog never mounts, bounded by the commit-poll deadline rather than hanging", async () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(atDeadline(() => facade.settingsOpen(), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
    });
  });

  describe("settingsClose", () => {
    it("no-ops (ok:true) without touching the DOM when the dialog is already closed", async () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsClose()).resolves.toEqual({ ok: true });
      expect(dom.clickBackToApp).not.toHaveBeenCalled();
    });

    it("clicks the Back-to-app row and succeeds when mounted() flips to false only after a tick", async () => {
      let mounted = true;
      const clickBackToApp = vi.fn(() => {
        setTimeout(() => {
          mounted = false;
        }, 0);
      });
      const dom: SettingsDom = {
        ...fakeSettingsDom({ mounted: true }),
        mounted: () => mounted,
        clickBackToApp,
      };
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsClose()).resolves.toEqual({ ok: true });
      expect(clickBackToApp).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_close when the dialog never unmounts, bounded by the commit-poll deadline", async () => {
      const dom = fakeSettingsDom({ mounted: true });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(atDeadline(() => facade.settingsClose(), 500)).resolves.toEqual({ ok: false, reason: "did_not_close" });
    });
  });

  describe("settingsSelectPane", () => {
    it("refuses with not_open when the dialog isn't mounted, without clicking any tab", async () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsSelectPane("permissions")).resolves.toEqual({ ok: false, reason: "not_open" });
      expect(dom.clickPaneTab).not.toHaveBeenCalled();
    });

    it("refuses with pane_not_visible when the tab isn't currently rendered (filtered out by search)", async () => {
      const dom = fakeSettingsDom({ mounted: true, clickPaneTabResult: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsSelectPane("about")).resolves.toEqual({ ok: false, reason: "pane_not_visible" });
    });

    it("clicks the rail tab and succeeds once activePane() reports the target only after a tick", async () => {
      let activePane = "provider";
      const clickPaneTab = vi.fn((paneId: string) => {
        setTimeout(() => {
          activePane = paneId;
        }, 0);
        return true;
      });
      const dom: SettingsDom = {
        ...fakeSettingsDom({ mounted: true }),
        activePane: () => activePane,
        clickPaneTab,
      };
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsSelectPane("permissions")).resolves.toEqual({ ok: true });
      expect(clickPaneTab).toHaveBeenCalledWith("permissions");
    });

    it("refuses with pane_switch_failed when activePane never matches, bounded by the commit-poll deadline", async () => {
      const dom = fakeSettingsDom({ mounted: true, activePane: "provider", clickPaneTabResult: true });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(atDeadline(() => facade.settingsSelectPane("permissions"), 500)).resolves.toEqual({ ok: false, reason: "pane_switch_failed" });
    });
  });

  describe("settingsPermissionAdd", () => {
    it("refuses with not_open when the dialog isn't mounted, touching no form field", async () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionAdd({ toolName: "Bash" })).resolves.toEqual({ ok: false, reason: "not_open" });
      expect(dom.fillPermissionTool).not.toHaveBeenCalled();
    });

    it("refuses with form_not_present when the manual-add form isn't rendered (wrong pane active)", async () => {
      const dom = fakeSettingsDom({ mounted: true, fillToolResult: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionAdd({ toolName: "Bash" })).resolves.toEqual({ ok: false, reason: "form_not_present" });
      expect(dom.clickPermissionAdd).not.toHaveBeenCalled();
    });

    it("fills the pattern field with '' when omitted, and refuses with add_disabled when the Add button stays disabled after fill", async () => {
      const dom = fakeSettingsDom({ mounted: true, fillToolResult: true, canSubmit: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionAdd({ toolName: "   " })).resolves.toEqual({ ok: false, reason: "add_disabled" });
      expect(dom.fillPermissionPattern).toHaveBeenCalledWith("");
      expect(dom.clickPermissionAdd).not.toHaveBeenCalled();
    });

    it("fills both fields, clicks Add, and succeeds once the tool input clears only after a tick (handleAdd's async success signal)", async () => {
      let toolValue = "Bash";
      const clickPermissionAdd = vi.fn(() => {
        setTimeout(() => {
          toolValue = "";
        }, 0);
      });
      const dom: SettingsDom = {
        ...fakeSettingsDom({ mounted: true, canSubmit: true }),
        permissionToolInputValue: () => toolValue,
        clickPermissionAdd,
      };
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionAdd({ toolName: "Bash", pattern: 'OUT="/tmp/o" node *' })).resolves.toEqual({ ok: true });
      expect(dom.fillPermissionTool).toHaveBeenCalledWith("Bash");
      expect(dom.fillPermissionPattern).toHaveBeenCalledWith('OUT="/tmp/o" node *');
      expect(clickPermissionAdd).toHaveBeenCalledTimes(1);
    });

    it("refuses with add_failed when the tool input never clears (the mutation was refused store-side), bounded by the commit-poll deadline", async () => {
      const dom = fakeSettingsDom({ mounted: true, canSubmit: true, toolInputValue: "Bash" });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(atDeadline(() => facade.settingsPermissionAdd({ toolName: "Bash" }), 500)).resolves.toEqual({ ok: false, reason: "add_failed" });
    });
  });

  describe("settingsPermissionRemove", () => {
    it("refuses with not_open when the dialog isn't mounted, touching no row", async () => {
      const dom = fakeSettingsDom({ mounted: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionRemove({ toolName: "Bash", pattern: "git *" })).resolves.toEqual({ ok: false, reason: "not_open" });
      expect(dom.clickPermissionRemove).not.toHaveBeenCalled();
    });

    it("computes the SAME aria-label ruleRemoveAriaLabel produces (byte-parity with PermissionsEditor.tsx's row) and refuses with rule_not_found when no such row is rendered", async () => {
      const dom = fakeSettingsDom({ mounted: true, clickRemoveResult: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionRemove({ toolName: "Bash", pattern: "git *" })).resolves.toEqual({ ok: false, reason: "rule_not_found" });
      expect(dom.clickPermissionRemove).toHaveBeenCalledWith(ruleRemoveAriaLabel({ toolName: "Bash", pattern: "git *" }));
    });

    it('computes the "all uses" aria-label for a pattern-less rule (pattern omitted)', async () => {
      const dom = fakeSettingsDom({ mounted: true, clickRemoveResult: false });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionRemove({ toolName: "WebFetch" })).resolves.toEqual({ ok: false, reason: "rule_not_found" });
      expect(dom.clickPermissionRemove).toHaveBeenCalledWith(ruleRemoveAriaLabel({ toolName: "WebFetch", pattern: undefined }));
    });

    it("clicks the matching row and succeeds once the row disappears only after a tick", async () => {
      let rowExists = true;
      const clickPermissionRemove = vi.fn(() => {
        setTimeout(() => {
          rowExists = false;
        }, 0);
        return true;
      });
      const dom: SettingsDom = {
        ...fakeSettingsDom({ mounted: true }),
        permissionRemoveRowExists: () => rowExists,
        clickPermissionRemove,
      };
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(facade.settingsPermissionRemove({ toolName: "Bash", pattern: "git *" })).resolves.toEqual({ ok: true });
      expect(clickPermissionRemove).toHaveBeenCalledTimes(1);
    });

    it("refuses with remove_failed when the row never disappears, bounded by the commit-poll deadline", async () => {
      const dom = fakeSettingsDom({ mounted: true, clickRemoveResult: true, removeRowExists: true });
      const facade = buildFacade(settingsStoreWithRules([]), dom);
      await expect(atDeadline(() => facade.settingsPermissionRemove({ toolName: "Bash", pattern: "git *" }), 500)).resolves.toEqual({ ok: false, reason: "remove_failed" });
    });
  });
});

describe("automation facade — agentCardState (design/slice-P7.18-cut.md §4 W4)", () => {
  const noTranscriptDom4: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom4: TodoPanelDom = { panel: () => null };
  const noStartScreenDom4: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom4: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom4: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };
  const inertCtxPopoverDom4: CtxPopoverDom = {
    mounted: () => false,
    open: () => false,
    clickTrigger: vi.fn(),
    percentText: () => null,
    headline: () => null,
    rows: () => [],
    contextExpanded: () => false,
    clickContextToggle: () => {},
    sessionLineVisible: () => false,
  };

  /** A bare zustand settings store with no snapshot — `createAutomationFacade`'s signature requires one, but agentCardState never reads it. */
  function emptySettingsStore4() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  /** Builds a facade wired ONLY for `agentCardState` — every other DI slot carries an inert double that agentCardState never touches. */
  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, agentCardDom: AgentCardDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom4,
      noTodoPanelDom4,
      noStartScreenDom4,
      noModelPillDom4,
      emptySettingsStore4(),
      inertSettingsDom4,
      inertCtxPopoverDom4,
      agentCardDom,
    );
  }

  it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
    const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    tabsStore.getState().setActiveTab("tab-b");
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    expect(facade.agentCardState(tabId, "call-1")).toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("rejects an unknown tabId (unknown_tab) — defensive-only, mirroring ctxPopoverState's own defensive-branch test", () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    tabsStore.setState({ activeTabId: "ghost" });
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    expect(facade.agentCardState("ghost", "call-1")).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("reports the empty default shape (not an error) when the card isn't rendered yet — unknown toolCallId, or the block hasn't reached the transcript", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    expect(facade.agentCardState(tabId, "call-1")).toEqual({
      ok: true,
      expanded: false,
      promptCollapsed: true,
      feedRowCount: 0,
      resultRendered: false,
    });
  });

  it("queries agentCardDom.state with the EXACT tabId + toolCallId requested", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const seen: Array<[string, string]> = [];
    const agentCardDom: AgentCardDom = {
      state: (t, id) => {
        seen.push([t, id]);
        return null;
      },
      clickToggle: vi.fn(() => false),
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    facade.agentCardState(tabId, "call-42");
    expect(seen).toEqual([[tabId, "call-42"]]);
  });

  it("spreads a found card's expanded/promptCollapsed/feedRowCount/resultRendered verbatim", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const agentCardDom: AgentCardDom = {
      state: () => ({ expanded: true, promptCollapsed: true, feedRowCount: 5, resultRendered: true }),
      clickToggle: vi.fn(() => false),
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    expect(facade.agentCardState(tabId, "call-1")).toEqual({
      ok: true,
      expanded: true,
      promptCollapsed: true,
      feedRowCount: 5,
      resultRendered: true,
    });
  });

  it("reports promptCollapsed:false once the plaque's own second click has expanded it", () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const agentCardDom: AgentCardDom = {
      state: () => ({ expanded: true, promptCollapsed: false, feedRowCount: 2, resultRendered: true }),
      clickToggle: vi.fn(() => false),
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    const state = facade.agentCardState(tabId, "call-1");
    expect(state).toMatchObject({ ok: true, promptCollapsed: false });
  });
});

describe("automation facade — agentCardExpand (design/slice-P7.18-cut.md §4 W4)", () => {
  const noTranscriptDom5: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom5: TodoPanelDom = { panel: () => null };
  const noStartScreenDom5: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom5: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom5: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };
  const inertCtxPopoverDom5: CtxPopoverDom = {
    mounted: () => false,
    open: () => false,
    clickTrigger: vi.fn(),
    percentText: () => null,
    headline: () => null,
    rows: () => [],
    contextExpanded: () => false,
    clickContextToggle: () => {},
    sessionLineVisible: () => false,
  };

  function emptySettingsStore5() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, agentCardDom: AgentCardDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom5,
      noTodoPanelDom5,
      noStartScreenDom5,
      noModelPillDom5,
      emptySettingsStore5(),
      inertSettingsDom5,
      inertCtxPopoverDom5,
      agentCardDom,
    );
  }

  it("refuses a tabId that isn't the active tab (tab_not_active)", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
    registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
    tabsStore.getState().setActiveTab("tab-b");
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(facade.agentCardExpand(tabId, "call-1")).resolves.toEqual({ ok: false, reason: "tab_not_active" });
  });

  it("rejects an unknown tabId (unknown_tab)", async () => {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    tabsStore.setState({ activeTabId: "ghost" });
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(facade.agentCardExpand("ghost", "call-1")).resolves.toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("refuses with not_present when no card with this toolCallId is rendered", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const clickToggle = vi.fn(() => false);
    const agentCardDom: AgentCardDom = { state: () => null, clickToggle };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(facade.agentCardExpand(tabId, "call-1")).resolves.toEqual({ ok: false, reason: "not_present" });
    expect(clickToggle).not.toHaveBeenCalled();
  });

  it("no-ops (ok:true) without clicking when the card already reads expanded:true", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const clickToggle = vi.fn(() => true);
    const agentCardDom: AgentCardDom = {
      state: () => ({ expanded: true, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
      clickToggle,
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(facade.agentCardExpand(tabId, "call-1")).resolves.toEqual({ ok: true });
    expect(clickToggle).not.toHaveBeenCalled();
  });

  it("clicks the toggle and succeeds once the card reports expanded:true only after a tick (same commit-race guard as ctxPopoverOpen/modelPillPick)", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    let expanded = false;
    const clickToggle = vi.fn(() => {
      setTimeout(() => {
        expanded = true;
      }, 0);
      return true;
    });
    const agentCardDom: AgentCardDom = {
      state: () => (expanded ? { expanded: true, promptCollapsed: true, feedRowCount: 3, resultRendered: true } : { expanded: false, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
      clickToggle,
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(facade.agentCardExpand(tabId, "call-1")).resolves.toEqual({ ok: true });
    expect(clickToggle).toHaveBeenCalledTimes(1);
  });

  it("refuses with did_not_expand when the click never expands the card, bounded by the commit-poll deadline", async () => {
    const { registry, tabsStore, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    const clickToggle = vi.fn(() => true);
    const agentCardDom: AgentCardDom = {
      state: () => ({ expanded: false, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
      clickToggle,
    };
    const facade = buildFacade(registry, tabsStore, agentCardDom);
    await expect(atDeadline(() => facade.agentCardExpand(tabId, "call-1"), 500)).resolves.toEqual({ ok: false, reason: "did_not_expand" });
    expect(clickToggle).toHaveBeenCalledTimes(1);
  });
});

describe("automation facade — Skills pane probe/driver (design/slice-P7.20-cut.md §5 W4)", () => {
  // Skills is a GLOBAL (app-level) probe/driver — no `:tabId` guard family
  // (same posture as the MCP pane block above; unlike ctxPopover/agentCard,
  // which are per-tab). Every non-Skills DI slot below is a minimal inert
  // fake — required only because `createAutomationFacade`'s signature is
  // fixed-arity, never exercised by these tests.
  const noTranscriptDom4: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom4: TodoPanelDom = { panel: () => null };
  const noStartScreenDom4: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom4: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom4: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };
  const inertCtxPopoverDom4: CtxPopoverDom = {
    mounted: () => false,
    open: () => false,
    clickTrigger: vi.fn(),
    percentText: () => null,
    headline: () => null,
    rows: () => [],
    contextExpanded: () => false,
    clickContextToggle: () => {},
    sessionLineVisible: () => false,
  };
  const inertAgentCardDom4: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
  const inertMcpPaneDom4: McpPaneDom = {
    mounted: () => false,
    rows: () => [],
    rowEnabled: () => undefined,
    clickRowToggle: () => false,
    problemCount: () => 0,
    importOpen: () => false,
    importScanLoaded: () => false,
    importCandidates: () => [],
    consentChecked: () => false,
    setCandidateChecked: () => false,
    setConsentChecked: vi.fn(),
    clickImportButton: vi.fn(),
    clickApplyButton: () => false,
    importResultsSignature: () => "",
    formOpen: () => false,
    clickAddServerButton: vi.fn(),
    setFormText: () => false,
    formTextValue: () => null,
    clickFormRadio: () => false,
    formRadioChecked: () => false,
    clickFormSubmit: () => false,
    formErrorText: () => null,
  };

  /** A bare zustand settings store with no snapshot — the Skills facade methods never read it, but `createAutomationFacade`'s signature requires one. */
  function emptySettingsStore4() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  /** Builds a facade wired ONLY for the Skills methods — the fake sits at the `skillsPaneDom` slot, a scope-bar fake at the END (`scopeDom` is the factory's last parameter; the params in between keep their lazy real defaults, never exercised here). `activeTab` registers one tab (first tab ⇒ active) for the project-scope tests. */
  function buildFacade(dom: SkillsPaneDom, scope: ScopeDom = fakeScopeDom(), activeTab: { tabId: string; workspace: string } | null = null) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    if (activeTab) tabsStore.getState().addTab(activeTab);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom4,
      noTodoPanelDom4,
      noStartScreenDom4,
      noModelPillDom4,
      emptySettingsStore4(),
      inertSettingsDom4,
      inertCtxPopoverDom4,
      inertAgentCardDom4,
      inertMcpPaneDom4,
      dom,
      // positions 14-41: subagents/profile/slash/shortcuts/lsp/hooks/block/
      // try-again/provider/codex/chip/import/trust-dialog/trusted-binaries/
      // child-layout/sidebar/settings-layout/dock/workflow-steps/vision/
      // replay-store/replay-timer/child-close/child-split/workflow-map/
      // workflow-ticks/mode-menu/role-picker
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      scope,
    );
  }

  function skillRow(overrides: Partial<SkillsPaneRowState> = {}): SkillsPaneRowState {
    return { name: "alpha", sourceKind: "project", enabled: true, hasToggle: true, ...overrides };
  }

  function skillCandidate(overrides: Partial<SkillsPaneImportCandidateState> = {}): SkillsPaneImportCandidateState {
    return {
      id: "claude /home/x/.claude/skills imported-one",
      harness: "claude",
      name: "imported-one",
      checked: false,
      needsConversion: false,
      alreadyPresent: false,
      ...overrides,
    };
  }

  /** A fully-controllable fake `SkillsPaneDom` (same discipline as `fakeCtxPopoverDom`): read probes are frozen at construction via `overrides`; every drive method is a spy so a test can assert exactly which real DOM action the facade would have fired. `rows`/`rowExists` derive from the SAME `overrides.rows` list a caller mutates in-place, so a test can flip a row's `enabled`/presence between the "before" read and the awaited "after" poll without rebuilding the fake. */
  function fakeSkillsPaneDom(
    overrides: Partial<{
      mounted: boolean;
      rows: SkillsPaneRowState[];
      problems: number;
      importOpen: boolean;
      importScanLoaded: boolean;
      importCandidates: SkillsPaneImportCandidateState[];
      clickRowToggleResult: boolean;
      clickRowDeleteResult: boolean;
      confirmDeleteVisible: boolean;
      clickRowConfirmDeleteResult: boolean;
      setCandidateCheckedResult: boolean;
      clickApplyButtonResult: boolean;
      importResultsSignature: string;
    }> = {},
  ): SkillsPaneDom {
    const rows = overrides.rows ?? [];
    return {
      mounted: () => overrides.mounted ?? true,
      rows: () => rows,
      rowEnabled: (name) => rows.find((r) => r.name === name)?.enabled,
      rowExists: (name) => rows.some((r) => r.name === name),
      clickRowToggle: vi.fn<(name: string) => boolean>(() => overrides.clickRowToggleResult ?? true),
      clickRowDelete: vi.fn<(name: string) => boolean>(() => overrides.clickRowDeleteResult ?? true),
      confirmDeleteVisible: () => overrides.confirmDeleteVisible ?? true,
      clickRowConfirmDelete: vi.fn<(name: string) => boolean>(() => overrides.clickRowConfirmDeleteResult ?? true),
      problemCount: () => overrides.problems ?? 0,
      importOpen: () => overrides.importOpen ?? false,
      importScanLoaded: () => overrides.importScanLoaded ?? true,
      importCandidates: () => overrides.importCandidates ?? [],
      setCandidateChecked: vi.fn<(id: string, checked: boolean) => boolean>(() => overrides.setCandidateCheckedResult ?? true),
      clickImportButton: vi.fn<() => void>(),
      clickApplyButton: vi.fn<() => boolean>(() => overrides.clickApplyButtonResult ?? true),
      importResultsSignature: () => overrides.importResultsSignature ?? "",
    };
  }

  describe("skillsPaneState", () => {
    it("reports the closed shape (empty defaults) when the pane isn't mounted — never reads the other DOM probes", () => {
      const dom = fakeSkillsPaneDom({ mounted: false, rows: [skillRow()], problems: 3 });
      const facade = buildFacade(dom);
      expect(facade.skillsPaneState()).toEqual({ rows: [], problems: 0, importOpen: false, importCandidates: [] });
    });

    it("reads rows/problems straight off the DOM accessor when mounted, with importCandidates empty while the dialog is closed", () => {
      const rows = [skillRow({ name: "alpha" }), skillRow({ name: "broken-plugin", sourceKind: "plugin", hasToggle: false })];
      const dom = fakeSkillsPaneDom({ mounted: true, rows, problems: 1, importOpen: false, importCandidates: [skillCandidate()] });
      const facade = buildFacade(dom);
      expect(facade.skillsPaneState()).toEqual({ rows, problems: 1, importOpen: false, importCandidates: [] });
    });

    it("populates importCandidates only while the dialog is open", () => {
      const candidates = [skillCandidate({ id: "c1" }), skillCandidate({ id: "c2", alreadyPresent: true })];
      const dom = fakeSkillsPaneDom({ mounted: true, rows: [], problems: 0, importOpen: true, importCandidates: candidates });
      const facade = buildFacade(dom);
      expect(facade.skillsPaneState()).toEqual({ rows: [], problems: 0, importOpen: true, importCandidates: candidates });
    });
  });

  describe("skillsToggle", () => {
    it("refuses with pane_not_mounted, touching no DOM click", async () => {
      const dom = fakeSkillsPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsToggle("alpha")).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
      expect(dom.clickRowToggle).not.toHaveBeenCalled();
    });

    it("refuses with row_not_found when no row with this exact name is rendered", async () => {
      const dom = fakeSkillsPaneDom({ mounted: true, rows: [skillRow({ name: "alpha" })] });
      const facade = buildFacade(dom);
      await expect(facade.skillsToggle("missing")).resolves.toEqual({ ok: false, reason: "row_not_found" });
      expect(dom.clickRowToggle).not.toHaveBeenCalled();
    });

    it("refuses with not_toggleable for a read-only plugin row (no switch rendered at all)", async () => {
      const dom = fakeSkillsPaneDom({
        mounted: true,
        rows: [skillRow({ name: "plugin-skill", sourceKind: "plugin", hasToggle: false })],
        clickRowToggleResult: false,
      });
      const facade = buildFacade(dom);
      await expect(facade.skillsToggle("plugin-skill")).resolves.toEqual({ ok: false, reason: "not_toggleable" });
    });

    it("clicks the row's switch and succeeds once the row's enabled reading flips (a real React commit, not a synthetic poke)", async () => {
      const rows = [skillRow({ name: "alpha", enabled: true })];
      const clickRowToggle = vi.fn((name: string) => {
        const row = rows.find((r) => r.name === name);
        if (row) {
          // Models a real async main-IPC round-trip landing one tick later.
          setTimeout(() => {
            row.enabled = !row.enabled;
          }, 0);
        }
        return true;
      });
      const dom: SkillsPaneDom = { ...fakeSkillsPaneDom({ mounted: true, rows }), clickRowToggle };
      const facade = buildFacade(dom);
      await expect(facade.skillsToggle("alpha")).resolves.toEqual({ ok: true });
      expect(clickRowToggle).toHaveBeenCalledTimes(1);
    });
  });

  describe("skillsDelete", () => {
    it("refuses with pane_not_mounted, touching no DOM click", async () => {
      const dom = fakeSkillsPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsDelete("alpha")).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
      expect(dom.clickRowDelete).not.toHaveBeenCalled();
    });

    it("refuses with row_not_found when no row with this exact name is rendered", async () => {
      const dom = fakeSkillsPaneDom({ mounted: true, rows: [] });
      const facade = buildFacade(dom);
      await expect(facade.skillsDelete("ghost")).resolves.toEqual({ ok: false, reason: "row_not_found" });
      expect(dom.clickRowDelete).not.toHaveBeenCalled();
    });

    it("refuses with not_deletable for a read-only plugin row (neither trash icon nor confirm row rendered)", async () => {
      const dom = fakeSkillsPaneDom({
        mounted: true,
        rows: [skillRow({ name: "plugin-skill", sourceKind: "plugin", hasToggle: false })],
        clickRowDeleteResult: false,
      });
      const facade = buildFacade(dom);
      await expect(facade.skillsDelete("plugin-skill")).resolves.toEqual({ ok: false, reason: "not_deletable" });
    });

    it("refuses with confirm_not_shown when the inline confirm row never appears after the trash-icon click, bounded by the commit-poll deadline", async () => {
      const dom = fakeSkillsPaneDom({
        mounted: true,
        rows: [skillRow({ name: "alpha" })],
        clickRowDeleteResult: true,
        confirmDeleteVisible: false,
      });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.skillsDelete("alpha"), 500)).resolves.toEqual({ ok: false, reason: "confirm_not_shown" });
      expect(dom.clickRowConfirmDelete).not.toHaveBeenCalled();
    });

    it("drives BOTH real clicks (trash icon, then the confirm row's own Delete button) and succeeds once the row disappears", async () => {
      const rows = [skillRow({ name: "alpha" })];
      const clickRowConfirmDelete = vi.fn((name: string) => {
        const idx = rows.findIndex((r) => r.name === name);
        if (idx >= 0) {
          setTimeout(() => {
            rows.splice(idx, 1);
          }, 0);
        }
        return true;
      });
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ mounted: true, rows, clickRowDeleteResult: true, confirmDeleteVisible: true }),
        clickRowConfirmDelete,
      };
      const facade = buildFacade(dom);
      await expect(facade.skillsDelete("alpha")).resolves.toEqual({ ok: true });
      expect(dom.clickRowDelete).toHaveBeenCalledTimes(1);
      expect(clickRowConfirmDelete).toHaveBeenCalledTimes(1);
    });
  });

  describe("skillsImportOpen", () => {
    it("refuses with pane_not_mounted, touching no DOM click", async () => {
      const dom = fakeSkillsPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportOpen()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
      expect(dom.clickImportButton).not.toHaveBeenCalled();
    });

    it("no-ops the open-click (dialog already open) and succeeds immediately once the scan already reads loaded", async () => {
      const dom = fakeSkillsPaneDom({ mounted: true, importOpen: true, importScanLoaded: true });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportOpen()).resolves.toEqual({ ok: true });
      expect(dom.clickImportButton).not.toHaveBeenCalled();
    });

    it("clicks the header import button when closed, then waits for the scan to settle before returning ok", async () => {
      let open = false;
      let scanLoaded = false;
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ mounted: true }),
        importOpen: () => open,
        importScanLoaded: () => scanLoaded,
        clickImportButton: vi.fn(() => {
          setTimeout(() => {
            open = true;
            setTimeout(() => {
              scanLoaded = true;
            }, 0);
          }, 0);
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.skillsImportOpen()).resolves.toEqual({ ok: true });
      expect(dom.clickImportButton).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_open when the click never opens the dialog, bounded by the commit-poll deadline", async () => {
      const dom = fakeSkillsPaneDom({ mounted: true, importOpen: false });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.skillsImportOpen(), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
      expect(dom.clickImportButton).toHaveBeenCalledTimes(1);
    });
  });

  describe("skillsImportApply", () => {
    it("refuses with dialog_not_open, touching no candidate/scope/apply state", async () => {
      const dom = fakeSkillsPaneDom({ importOpen: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: false, reason: "dialog_not_open" });
      expect(dom.clickApplyButton).not.toHaveBeenCalled();
    });

    it("refuses with scan_not_loaded when the dialog is open but the scan hasn't resolved yet", async () => {
      const dom = fakeSkillsPaneDom({ importOpen: true, importScanLoaded: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: false, reason: "scan_not_loaded" });
      expect(dom.clickApplyButton).not.toHaveBeenCalled();
    });

    it("refuses with candidate_not_found when a requested id isn't among the currently-listed candidates", async () => {
      const dom = fakeSkillsPaneDom({
        importOpen: true,
        importScanLoaded: true,
        importCandidates: [skillCandidate({ id: "c1" })],
        setCandidateCheckedResult: false,
      });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportApply({ scope: "user", ids: ["c1", "ghost"] })).resolves.toEqual({
        ok: false,
        reason: "candidate_not_found",
      });
    });

    it("selects EXACTLY the requested ids (every other candidate explicitly unchecked), drives the scope bar to the requested scope BEFORE Apply, and succeeds once the results signature changes", async () => {
      const candidates = [skillCandidate({ id: "c1" }), skillCandidate({ id: "c2", alreadyPresent: true })];
      let signature = "";
      const setCandidateChecked = vi.fn((_id: string, _checked: boolean) => true);
      const clickApplyButton = vi.fn(() => {
        setTimeout(() => {
          signature = "c1: imported|c2: imported (renamed to avoid a conflict)";
        }, 0);
        return true;
      });
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true, importCandidates: candidates }),
        setCandidateChecked,
        clickApplyButton,
        importResultsSignature: () => signature,
      };
      const scope = fakeScopeDom({ selection: "user", workspaces: ["ws_1"] });
      const facade = buildFacade(dom, scope, { tabId: "tab-a", workspace: "/ws/a" });
      stubScopeWorkspaceList([{ id: "ws_1", tabIds: ["tab-a"] }]);
      try {
        await expect(facade.skillsImportApply({ scope: "project", ids: ["c1", "c2"] })).resolves.toEqual({ ok: true });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(setCandidateChecked).toHaveBeenCalledWith("c1", true);
      expect(setCandidateChecked).toHaveBeenCalledWith("c2", true);
      expect(scope.pickWorkspace).toHaveBeenCalledTimes(1);
      expect(scope.pickWorkspace).toHaveBeenCalledWith("ws_1");
      expect(scope.state().selection).toBe("ws_1");
      expect(clickApplyButton).toHaveBeenCalledTimes(1);
    });

    it("drives the scope bar to user (pickUser) when the bar currently carries a workspace and the request is user-scope", async () => {
      let signature = "";
      const clickApplyButton = vi.fn(() => {
        setTimeout(() => {
          signature = "c1: imported";
        }, 0);
        return true;
      });
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true }),
        clickApplyButton,
        importResultsSignature: () => signature,
      };
      const scope = fakeScopeDom({ selection: "ws_1", workspaces: ["ws_1"] });
      const facade = buildFacade(dom, scope);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: true });
      expect(scope.pickUser).toHaveBeenCalledTimes(1);
      expect(clickApplyButton).toHaveBeenCalledTimes(1);
    });

    it("leaves the scope bar untouched when it already reads the requested scope (no pick calls)", async () => {
      let signature = "";
      const clickApplyButton = vi.fn(() => {
        setTimeout(() => {
          signature = "c1: imported";
        }, 0);
        return true;
      });
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true }),
        clickApplyButton,
        importResultsSignature: () => signature,
      };
      const scope = fakeScopeDom({ selection: "user", workspaces: ["ws_1"] });
      const facade = buildFacade(dom, scope);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: true });
      expect(scope.pickUser).not.toHaveBeenCalled();
      expect(scope.pickWorkspace).not.toHaveBeenCalled();
    });

    it("refuses with scope_unavailable when the active tab's folder has no option to pick — never clicks Apply", async () => {
      const dom = fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true });
      const scope = fakeScopeDom({ selection: "user", workspaces: [] });
      const facade = buildFacade(dom, scope, { tabId: "tab-a", workspace: "/ws/a" });
      stubScopeWorkspaceList([]);
      try {
        await expect(facade.skillsImportApply({ scope: "project" })).resolves.toEqual({ ok: false, reason: "scope_unavailable" });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(scope.pickWorkspace).not.toHaveBeenCalled();
      expect(dom.clickApplyButton).not.toHaveBeenCalled();
    });

    it("leaves the dialog's own current selection as-is when ids is omitted (no setCandidateChecked calls)", async () => {
      const candidates = [skillCandidate({ id: "c1", checked: true })];
      const setCandidateChecked = vi.fn(() => true);
      let signature = "";
      const clickApplyButton = vi.fn(() => {
        setTimeout(() => {
          signature = "c1: imported";
        }, 0);
        return true;
      });
      const dom: SkillsPaneDom = {
        ...fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true, importCandidates: candidates }),
        setCandidateChecked,
        clickApplyButton,
        importResultsSignature: () => signature,
      };
      const facade = buildFacade(dom);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: true });
      expect(setCandidateChecked).not.toHaveBeenCalled();
    });

    it("refuses with apply_disabled when the Apply button is currently disabled (nothing selected)", async () => {
      const dom = fakeSkillsPaneDom({ importOpen: true, importScanLoaded: true, clickApplyButtonResult: false });
      const facade = buildFacade(dom);
      await expect(facade.skillsImportApply({ scope: "user" })).resolves.toEqual({ ok: false, reason: "apply_disabled" });
    });
  });
});

describe("automation facade — MCP pane add-server driver (item 4)", () => {
  const noTranscriptDom6: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom6: TodoPanelDom = { panel: () => null };
  const noStartScreenDom6: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom6: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom6: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };
  const inertCtxPopoverDom6: CtxPopoverDom = {
    mounted: () => false,
    open: () => false,
    clickTrigger: vi.fn(),
    percentText: () => null,
    headline: () => null,
    rows: () => [],
    contextExpanded: () => false,
    clickContextToggle: () => {},
    sessionLineVisible: () => false,
  };
  const inertAgentCardDom6: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };

  function emptySettingsStore6() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  /** Builds a facade wired ONLY for the MCP add-server method — the fake sits at the `mcpPaneDom` slot, a scope-bar fake at the END (`scopeDom` is the factory's last parameter; the params in between keep their lazy real defaults, never exercised here). `activeTab` registers one tab (first tab ⇒ active) for the project-scope tests. */
  function buildMcpAddFacade(dom: McpPaneDom, scope: ScopeDom = fakeScopeDom(), activeTab: { tabId: string; workspace: string } | null = null) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    if (activeTab) tabsStore.getState().addTab(activeTab);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom6,
      noTodoPanelDom6,
      noStartScreenDom6,
      noModelPillDom6,
      emptySettingsStore6(),
      inertSettingsDom6,
      inertCtxPopoverDom6,
      inertAgentCardDom6,
      dom,
      // positions 13-41: skills/subagents/profile/slash/shortcuts/lsp/hooks/
      // block/try-again/provider/codex/chip/import/trust-dialog/
      // trusted-binaries/child-layout/sidebar/settings-layout/dock/
      // workflow-steps/vision/replay-store/replay-timer/child-close/
      // child-split/workflow-map/workflow-ticks/mode-menu/role-picker
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      scope,
    );
  }

  type FormLabel = "Name" | "Command" | "URL" | "Arguments (one per line)";

  /**
   * A fully-controllable fake `McpPaneDom` for the add-server driver: mutable
   * closure state (`formOpenNow`, `errorText`, committed text/radio values)
   * so a test can model DELAYED React commits (supervisor correction 3) —
   * `setFormText`/`clickFormRadio` commit their readback values only after
   * the configured delay, never synchronously.
   */
  function fakeMcpPaneDom(
    overrides: Partial<{
      mounted: boolean;
      formInitiallyOpen: boolean;
      clickDoesNotOpen: boolean;
      submitDisabled: boolean;
      refuseWithError: string;
      missingField: FormLabel;
      disabledRadios: Array<"mcp-transport:stdio" | "mcp-transport:http">;
      radioCommitDelayMs: number;
      radioNeverCommits: boolean;
      fieldCommitDelayMs: number;
      fieldNeverCommits: boolean;
    }> = {},
  ): McpPaneDom {
    const state = {
      formOpenNow: overrides.formInitiallyOpen ?? false,
      errorText: null as string | null,
      texts: new Map<string, string>(),
      radios: new Map<string, boolean>([
        ["mcp-transport:stdio", true],
      ]),
    };
    const disabled = new Set(overrides.disabledRadios ?? []);
    return {
      mounted: () => overrides.mounted ?? true,
      rows: () => [],
      rowEnabled: () => undefined,
      clickRowToggle: () => false,
      problemCount: () => 0,
      importOpen: () => false,
      importScanLoaded: () => false,
      importCandidates: () => [],
      consentChecked: () => false,
      setCandidateChecked: () => false,
      setConsentChecked: vi.fn(),
      clickImportButton: vi.fn(),
      clickApplyButton: () => false,
      importResultsSignature: () => "",
      formOpen: () => state.formOpenNow,
      clickAddServerButton: vi.fn(() => {
        if (!overrides.clickDoesNotOpen) {
          state.formOpenNow = true;
        }
      }),
      setFormText: vi.fn((label: FormLabel, value: string) => {
        if (overrides.missingField === label) {
          return false;
        }
        if (!overrides.fieldNeverCommits) {
          setTimeout(() => {
            state.texts.set(label, value);
          }, overrides.fieldCommitDelayMs ?? 0);
        }
        return true;
      }),
      formTextValue: (label: FormLabel) => state.texts.get(label) ?? "",
      clickFormRadio: vi.fn((group: "mcp-transport", value: string) => {
        const key = `${group}:${value}`;
        if (disabled.has(key as "mcp-transport:stdio")) {
          return false;
        }
        if (!overrides.radioNeverCommits) {
          setTimeout(() => {
            state.radios.set(key, true);
          }, overrides.radioCommitDelayMs ?? 0);
        }
        return true;
      }),
      formRadioChecked: (group: "mcp-transport", value: string) => state.radios.get(`${group}:${value}`) ?? false,
      clickFormSubmit: vi.fn(() => {
        if (overrides.submitDisabled) {
          return false;
        }
        if (overrides.refuseWithError !== undefined) {
          state.errorText = overrides.refuseWithError;
          return true;
        }
        state.formOpenNow = false;
        return true;
      }),
      formErrorText: () => state.errorText,
    };
  }

  it("refuses pane_not_mounted without any DOM drive calls", async () => {
    const dom = fakeMcpPaneDom({ mounted: false });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv" })).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    expect(dom.clickAddServerButton).not.toHaveBeenCalled();
  });

  it("refuses form_already_open when the form is already in the DOM", async () => {
    const dom = fakeMcpPaneDom({ formInitiallyOpen: true });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv" })).resolves.toEqual({ ok: false, reason: "form_already_open" });
    expect(dom.clickAddServerButton).not.toHaveBeenCalled();
  });

  it("reports did_not_open when the click never opens the form", async () => {
    const dom = fakeMcpPaneDom({ clickDoesNotOpen: true });
    const facade = buildMcpAddFacade(dom);
    await expect(atDeadline(() => facade.mcpAddServer({ name: "srv" }), 500)).resolves.toEqual({ ok: false, reason: "did_not_open" });
    expect(dom.clickAddServerButton).toHaveBeenCalledTimes(1);
  });

  it("happy path: fills Name+Command, clicks submit once, form closes -> ok", async () => {
    const dom = fakeMcpPaneDom();
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", command: "node" })).resolves.toEqual({ ok: true });
    expect(dom.setFormText).toHaveBeenCalledWith("Name", "srv");
    expect(dom.setFormText).toHaveBeenCalledWith("Command", "node");
    expect(dom.clickFormSubmit).toHaveBeenCalledTimes(1);
  });

  it("clicks the transport radio BEFORE any text fill (switching transport swaps which fields render)", async () => {
    const dom = fakeMcpPaneDom();
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", transport: "http", url: "https://x" })).resolves.toEqual({ ok: true });
    const radioOrder = (dom.clickFormRadio as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const firstFillOrder = (dom.setFormText as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(radioOrder).toBeLessThan(firstFillOrder);
    expect(dom.clickFormRadio).toHaveBeenCalledWith("mcp-transport", "http");
  });

  it("refuses submit_disabled when the commit button is disabled", async () => {
    const dom = fakeMcpPaneDom({ submitDisabled: true });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", command: "node" })).resolves.toEqual({ ok: false, reason: "submit_disabled" });
  });

  it("refuses 'refused' when submit surfaces a problem strip and the form stays open", async () => {
    const dom = fakeMcpPaneDom({ refuseWithError: "Name already configured" });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", command: "node" })).resolves.toEqual({ ok: false, reason: "refused" });
  });

  it("refuses field_not_found when a text field is missing", async () => {
    const dom = fakeMcpPaneDom({ missingField: "Command" });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", command: "node" })).resolves.toEqual({ ok: false, reason: "field_not_found" });
    expect(dom.clickFormSubmit).not.toHaveBeenCalled();
  });

  it("drives the scope bar to the ACTIVE tab's workspace BEFORE opening the form (the form seeds its scope at open time)", async () => {
    const dom = fakeMcpPaneDom();
    const scope = fakeScopeDom({ selection: "user", workspaces: ["ws_1"] });
    const facade = buildMcpAddFacade(dom, scope, { tabId: "tab-a", workspace: "/ws/a" });
    stubScopeWorkspaceList([{ id: "ws_1", tabIds: ["tab-a"] }]);
    try {
      await expect(facade.mcpAddServer({ name: "srv", command: "node", scope: "project" })).resolves.toEqual({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
    const pickOrder = (scope.pickWorkspace as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const openOrder = (dom.clickAddServerButton as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(pickOrder).toBeLessThan(openOrder);
    expect(scope.pickWorkspace).toHaveBeenCalledWith("ws_1");
    expect(scope.state().selection).toBe("ws_1");
  });

  it("drives the scope bar back to user (pickUser) when a workspace is selected and the request is user-scope", async () => {
    const dom = fakeMcpPaneDom();
    const scope = fakeScopeDom({ selection: "ws_1", workspaces: ["ws_1"] });
    const facade = buildMcpAddFacade(dom, scope);
    await expect(facade.mcpAddServer({ name: "srv", command: "node", scope: "user" })).resolves.toEqual({ ok: true });
    expect(scope.pickUser).toHaveBeenCalledTimes(1);
    expect(dom.clickAddServerButton).toHaveBeenCalledTimes(1);
  });

  it("leaves the scope bar untouched when it already reads the requested scope", async () => {
    const dom = fakeMcpPaneDom();
    const scope = fakeScopeDom({ selection: "user", workspaces: ["ws_1"] });
    const facade = buildMcpAddFacade(dom, scope);
    await expect(facade.mcpAddServer({ name: "srv", command: "node", scope: "user" })).resolves.toEqual({ ok: true });
    expect(scope.pickUser).not.toHaveBeenCalled();
    expect(scope.pickWorkspace).not.toHaveBeenCalled();
  });

  it("refuses scope_unavailable when the active tab's folder has no option to pick — never opens the form", async () => {
    const dom = fakeMcpPaneDom();
    const scope = fakeScopeDom({ selection: "user", workspaces: [] });
    const facade = buildMcpAddFacade(dom, scope, { tabId: "tab-a", workspace: "/ws/a" });
    stubScopeWorkspaceList([]);
    try {
      await expect(facade.mcpAddServer({ name: "srv", command: "node", scope: "project" })).resolves.toEqual({
        ok: false,
        reason: "scope_unavailable",
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(scope.pickWorkspace).not.toHaveBeenCalled();
    expect(dom.clickAddServerButton).not.toHaveBeenCalled();
    expect(dom.clickFormSubmit).not.toHaveBeenCalled();
  });

  it("awaits a DELAYED radio commit before proceeding to the text fills (supervisor correction 3)", async () => {
    const dom = fakeMcpPaneDom({ radioCommitDelayMs: 30 });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", transport: "http", url: "https://x" })).resolves.toEqual({ ok: true });
  });

  it("awaits a DELAYED field commit before the next write and before submit", async () => {
    const dom = fakeMcpPaneDom({ fieldCommitDelayMs: 30 });
    const facade = buildMcpAddFacade(dom);
    await expect(facade.mcpAddServer({ name: "srv", command: "node" })).resolves.toEqual({ ok: true });
    expect(dom.clickFormSubmit).toHaveBeenCalledTimes(1);
  });

  it("refuses set_failed when a radio click never commits its checked readback — never submits", async () => {
    const dom = fakeMcpPaneDom({ radioNeverCommits: true });
    const facade = buildMcpAddFacade(dom);
    await expect(atDeadline(() => facade.mcpAddServer({ name: "srv", transport: "http", url: "https://x" }), 500)).resolves.toEqual({
      ok: false,
      reason: "set_failed",
    });
    expect(dom.clickFormSubmit).not.toHaveBeenCalled();
  });

  it("refuses set_failed when a field write never commits its value readback — never submits", async () => {
    const dom = fakeMcpPaneDom({ fieldNeverCommits: true });
    const facade = buildMcpAddFacade(dom);
    await expect(atDeadline(() => facade.mcpAddServer({ name: "srv", command: "node" }), 500)).resolves.toEqual({ ok: false, reason: "set_failed" });
    expect(dom.clickFormSubmit).not.toHaveBeenCalled();
  });

  /**
   * A minimal DOM stub faithful to the NATIVE semantics the two defects live
   * in — this is the regression harness for the REAL `realMcpPaneDom` adapter
   * (installed as the facade's default `mcpPaneDom`), not another fake:
   * - `HTMLElement.click()` returns `undefined` (REJECT defect 1: an
   *   `?.click() ?? false` adapter returned `false` for every present
   *   enabled radio, so explicit scope/HTTP transport always died with
   *   `field_not_found` without ever clicking).
   * - A native value setter / radio click changes the DOM `value`/`checked`
   *   SYNCHRONOUSLY, while the React state commit — and, after a transport
   *   click, the render of the transport-dependent fields — lands on the
   *   NEXT MACROTASK (REJECT defect 2: a readback that can pass
   *   synchronously let the facade race through all writes and submit
   *   without yielding a single macrotask, so the submit gate read only
   *   uncommitted state and a transport-following URL write hit a field that
   *   had not rendered yet).
   * `committed` is only ever mutated from `setTimeout(0)` — nothing commits
   * synchronously; the transport-dependent fields (Command/args for stdio,
   * URL for http) render from COMMITTED state, exactly like
   * `McpFormDialog`'s conditional JSX, and the submit gate reads COMMITTED
   * state like the real `canSubmitMcpForm`. Without the facade's
   * unconditional `await nextTick()` after each radio click / field write,
   * this stub makes `mcpAddServer` fail (`submit_disabled` on the stdio
   * form, `field_not_found` on the http URL) — the race made visible.
   */
  function stubFormDocument() {
    const committed = {
      texts: new Map<string, string>(),
      radios: new Map<string, boolean>([
        ["mcp-transport:stdio", true],
        ["mcp-transport:http", false],
      ]),
      /** The committed Settings scope-bar selection ("user" or a workspace id) — the form seeds its scope from this at open time. */
      scope: "ws_1",
    };
    let formMounted = false;
    const scheduleCommit = (fn: () => void) => {
      setTimeout(fn, 0); // React commit lands on the next macrotask
    };
    // The Settings scope bar (ScopeSwitcher): the trigger's data-scope-value
    // reads COMMITTED state; an option's click commits on the next macrotask,
    // same discipline as the form stub — the facade must await the readback.
    let scopeMenuOpen = false;
    const scopeTrigger = {
      textContent: " Folder ",
      getAttribute: (attr: string) =>
        attr === "data-scope-value" ? committed.scope : attr === "aria-expanded" ? (scopeMenuOpen ? "true" : "false") : null,
      click: () => {
        // The real trigger's onClick TOGGLES (open ⇄ close) — a pick that
        // closes the menu again clicks the same node a second time.
        scopeMenuOpen = !scopeMenuOpen;
        return undefined as void;
      },
    };
    const scopeOptions = [
      "user",
      "ws_1",
    ].map((id) => ({
      getAttribute: (attr: string) => (attr === "data-scope-option" ? id : null),
      click: () =>
        scheduleCommit(() => {
          committed.scope = id;
          scopeMenuOpen = false;
        }),
    }));    function makeTextInput(label: string) {
      const node = {
        _value: "",
        disabled: false,
        dispatchEvent: () => true,
        set value(v: string) {
          // Native setter semantics: the DOM reads the new value immediately;
          // the React state commit lands a macrotask later.
          this._value = v;
          scheduleCommit(() => committed.texts.set(label, v));
        },
        get value() {
          return this._value;
        },
      };
      return node;
    }
    const textInputs = new Map<string, ReturnType<typeof makeTextInput>>();
    for (const label of ["Name", "Command", "URL", "Arguments (one per line)"]) {
      textInputs.set(label, makeTextInput(label));
    }
    function makeRadio(group: string, value: string, labelText: string) {
      const node = {
        name: group,
        _checked: committed.radios.get(`${group}:${value}`) ?? false,
        disabled: false,
        _labelText: labelText,
        _value: value,
        closest: (sel: string) => (sel === "label" ? { textContent: ` ${labelText} ` } : null),
        click() {
          // Native HTMLInputElement.click(): `checked` flips SYNCHRONOUSLY,
          // the return value is undefined.
          this._checked = true;
          scheduleCommit(() => committed.radios.set(`${group}:${value}`, true));
          return undefined as void;
        },
        get checked() {
          return this._checked;
        },
      };
      return node;
    }
    const radios = [
      makeRadio("mcp-transport", "stdio", "stdio"),
      makeRadio("mcp-transport", "http", "http"),
    ];
    /** The fields the form currently RENDERS — transport-dependent fields follow COMMITTED state, like McpFormDialog's conditional JSX. */
    const renderedFieldLabels = (): string[] => {
      const http = committed.radios.get("mcp-transport:http") === true;
      return http ? ["Name", "URL"] : ["Name", "Command", "Arguments (one per line)"];
    };
    const formDialogObj: Record<string, unknown> = {
      querySelectorAll: (sel: string) => {
        if (sel === ".settings-field, .ak-field") {
          return renderedFieldLabels().map((label) => ({
            querySelector: (s: string) =>
              s === ".settings-field-label, .ak-field__label"
                ? { textContent: ` ${label} ` }
                : s === "input" || s === "textarea"
                  ? textInputs.get(label)
                  : null,
          }));
        }
        const nameMatch = /input\[name="([^"]+)"\]/.exec(sel);
        if (nameMatch) {
          return radios.filter((r) => r.name === nameMatch[1]);
        }
        return [];
      },
      querySelector: (sel: string) => {
        if (sel === ".mcp-dialog-actions .ak-btn--primary") {
          // canSubmit gates on name + command/url, read from COMMITTED state —
          // exactly the real `canSubmitMcpForm` gate the plan leans on.
          return {
            get disabled() {
              return !(committed.texts.get("Name") && (committed.texts.get("Command") || committed.texts.get("URL")));
            },
            click: () => {
              formMounted = false; // happy-path submit closes the form
              return undefined as void;
            },
          };
        }
        return null;
      },
    };
    const document = {
      querySelector: (sel: string) => {
        if (sel === ".mcp-pane") return { querySelectorAll: () => [] };
        if (sel === "dialog.mcp-form-dialog:not(.mcp-import-dialog)") return formMounted ? formDialogObj : null;
        if (sel === '.mcp-pane .mcp-pane-actions [aria-label="Add MCP server"]') {
          return { click: () => (formMounted = true) };
        }
        if (sel === "[data-scope-trigger]") return scopeTrigger;
        return null;
      },
      // The real ScopeSwitcher renders option nodes ONLY while the menu is
      // open — a pick must open the trigger first, never shortcut off an
      // always-present list.
      querySelectorAll: (sel: string) => (sel === "[data-scope-option]" && scopeMenuOpen ? scopeOptions : []),
    };
    return {
      document,
      committed,
      radios,
      getFormMounted: () => formMounted,
      scopeTrigger,
      /** Browser classes `setNativeInputValue`'s descriptor lookup needs in a node test env — the fallback plain-assign + `input` event path then runs against the stub inputs. */
      browserGlobals: {
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        Event: class {
          constructor(
            public type: string,
            public init?: { bubbles?: boolean },
          ) {}
        },
      },
    };
  }

  /** Builds a facade wired with the REAL `realMcpPaneDom` adapter (deliberately NO explicit mcpPaneDom) against a stubbed `document` global. `activeTab` registers one tab (first tab ⇒ active) for the project-scope tests. */
  function buildRealAdapterFacade(stub: ReturnType<typeof stubFormDocument>, activeTab: { tabId: string; workspace: string } | null = null) {
    vi.stubGlobal("document", stub.document);
    vi.stubGlobal("HTMLInputElement", stub.browserGlobals.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", stub.browserGlobals.HTMLTextAreaElement);
    vi.stubGlobal("Event", stub.browserGlobals.Event);
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    if (activeTab) tabsStore.getState().addTab(activeTab);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom6,
      noTodoPanelDom6,
      noStartScreenDom6,
      noModelPillDom6,
      emptySettingsStore6(),
      inertSettingsDom6,
      inertCtxPopoverDom6,
      inertAgentCardDom6,
    );
  }

  it("REGRESSION (defect 1, real adapter): explicit scope and HTTP transport drive PAST selection — the scope bar picks back to user BEFORE the form opens and the transport radio clicks (click() returns undefined), never field_not_found", async () => {
    const stub = stubFormDocument();
    const facade = buildRealAdapterFacade(stub);
    try {
      // The bar starts on a workspace ("ws_1"); requesting user-scope must drive it back via the real accessor's clicks.
      expect(stub.committed.scope).toBe("ws_1");
      const result = await facade.mcpAddServer({ name: "srv", transport: "http", url: "https://x", scope: "user" });
      expect(result).toEqual({ ok: true }); // NOT { ok: false, reason: "field_not_found" }
      expect(stub.committed.radios.get("mcp-transport:http")).toBe(true);
      expect(stub.committed.scope).toBe("user");
      expect(stub.committed.texts.get("Name")).toBe("srv");
      expect(stub.committed.texts.get("URL")).toBe("https://x");
      expect(stub.getFormMounted()).toBe(false); // submitted
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("REGRESSION (defect 2, real adapter): native DOM readback changes IMMEDIATELY while the React commit lands asynchronously — the exact submitted Name/Command/argsText and HTTP URL arrive intact, writes and submit never race", async () => {
    const stub = stubFormDocument();
    const facade = buildRealAdapterFacade(stub);
    try {
      // stdio form: three consecutive writes whose native readback passes
      // synchronously but whose state commits only 10ms later.
      const a = await facade.mcpAddServer({ name: "srv-a", command: "node", argsText: "one\ntwo" });
      expect(a).toEqual({ ok: true });
      expect(stub.committed.texts.get("Name")).toBe("srv-a");
      expect(stub.committed.texts.get("Command")).toBe("node");
      expect(stub.committed.texts.get("Arguments (one per line)")).toBe("one\ntwo");

      // http form: the URL field only renders once the transport COMMIT
      // lands — the facade must not write it before that render.
      const b = await facade.mcpAddServer({ name: "srv-b", transport: "http", url: "https://x" });
      expect(b).toEqual({ ok: true });
      expect(stub.committed.texts.get("Name")).toBe("srv-b");
      expect(stub.committed.texts.get("URL")).toBe("https://x");
      expect(stub.committed.radios.get("mcp-transport:http")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("REGRESSION (scope target, real adapter): scope:project whose active-tab folder is NOT among the rendered options refuses scope_unavailable and CLOSES the trigger again — never opens the form", async () => {
    const stub = stubFormDocument();
    // The active tab maps to ws_2, but the menu only renders user + ws_1 (the
    // bar's own list source below serves exactly that) — no fallback to the
    // first rendered workspace.
    stubScopeWorkspaceList([{ id: "ws_2", tabIds: ["tab-a"] }]);
    const facade = buildRealAdapterFacade(stub, { tabId: "tab-a", workspace: "/ws/a" });
    try {
      expect(stub.committed.scope).toBe("ws_1"); // the bar carries a DIFFERENT workspace
      await expect(facade.mcpAddServer({ name: "srv", command: "node", scope: "project" })).resolves.toEqual({
        ok: false,
        reason: "scope_unavailable",
      });
      expect(stub.scopeTrigger.getAttribute("aria-expanded")).toBe("false"); // menu closed again
      expect(stub.committed.scope).toBe("ws_1"); // the bar left untouched
      expect(stub.getFormMounted()).toBe(false); // the form never even opened
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("automation facade — Subagents pane probe/driver (design/slice-P7.21-cut.md §4 W4)", () => {
  // Subagents is a GLOBAL (app-level) probe/driver — no `:tabId` guard family
  // (same posture as the Skills pane block above). Every non-Subagents DI slot
  // below is a minimal inert fake — required only because
  // `createAutomationFacade`'s signature is fixed-arity, never exercised by
  // these tests.
  const noTranscriptDom5: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom5: TodoPanelDom = { panel: () => null };
  const noStartScreenDom5: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };
  const noModelPillDom5: ModelPillDom = {
    mounted: () => false,
    popoverOpen: () => false,
    currentPage: () => "root",
    manageDisabled: () => true,
    clickChip: vi.fn(),
    clickRootRow: vi.fn(),
    clickItemAt: vi.fn(),
  };
  const inertSettingsDom5: SettingsDom = {
    mounted: () => false,
    activePane: () => null,
    panesVisible: () => [],
    searchQuery: () => "",
    clickSidebarSettings: vi.fn(),
    clickBackToApp: vi.fn(),
    clickPaneTab: vi.fn(() => false),
    fillPermissionTool: vi.fn(() => false),
    fillPermissionPattern: vi.fn(),
    permissionToolInputValue: () => "",
    canSubmitPermissionAdd: () => false,
    clickPermissionAdd: vi.fn(),
    clickPermissionRemove: vi.fn(() => false),
    permissionRemoveRowExists: () => false,
  };
  const inertCtxPopoverDom5: CtxPopoverDom = {
    mounted: () => false,
    open: () => false,
    clickTrigger: vi.fn(),
    percentText: () => null,
    headline: () => null,
    rows: () => [],
    contextExpanded: () => false,
    clickContextToggle: () => {},
    sessionLineVisible: () => false,
  };
  const inertAgentCardDom5: AgentCardDom = { state: () => null, clickToggle: vi.fn(() => false) };
  const inertMcpPaneDom5: McpPaneDom = {
    mounted: () => false,
    rows: () => [],
    rowEnabled: () => undefined,
    clickRowToggle: () => false,
    problemCount: () => 0,
    importOpen: () => false,
    importScanLoaded: () => false,
    importCandidates: () => [],
    consentChecked: () => false,
    setCandidateChecked: () => false,
    setConsentChecked: vi.fn(),
    clickImportButton: vi.fn(),
    clickApplyButton: () => false,
    importResultsSignature: () => "",
    formOpen: () => false,
    clickAddServerButton: vi.fn(),
    setFormText: () => false,
    formTextValue: () => null,
    clickFormRadio: () => false,
    formRadioChecked: () => false,
    clickFormSubmit: () => false,
    formErrorText: () => null,
  };
  const inertSkillsPaneDom5: SkillsPaneDom = {
    mounted: () => false,
    rows: () => [],
    rowEnabled: () => undefined,
    rowExists: () => false,
    clickRowToggle: () => false,
    clickRowDelete: () => false,
    confirmDeleteVisible: () => false,
    clickRowConfirmDelete: () => false,
    problemCount: () => 0,
    importOpen: () => false,
    importScanLoaded: () => false,
    importCandidates: () => [],
    setCandidateChecked: () => false,
    clickImportButton: vi.fn(),
    clickApplyButton: () => false,
    importResultsSignature: () => "",
  };

  /** A bare zustand settings store with no snapshot — the Subagents facade methods never read it, but `createAutomationFacade`'s signature requires one. */
  function emptySettingsStore5() {
    const store = createSettingsStore();
    store.setState({ snapshot: null });
    return store;
  }

  /** Builds a facade wired ONLY for the Subagents methods — the tab/registry/settings/skills plumbing is present (required by the fixed-arity signature) but never exercised by these tests. */
  function buildFacade(dom: SubagentsPaneDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom5,
      noTodoPanelDom5,
      noStartScreenDom5,
      noModelPillDom5,
      emptySettingsStore5(),
      inertSettingsDom5,
      inertCtxPopoverDom5,
      inertAgentCardDom5,
      inertMcpPaneDom5,
      inertSkillsPaneDom5,
      dom,
    );
  }

  function subagentRow(overrides: Partial<SubagentsPaneRowState> = {}): SubagentsPaneRowState {
    return { name: "researcher", sourceKind: "user", toolsBadge: "3 tools", model: "", description: "Researches things.", editable: true, ...overrides };
  }

  const blankEditor = {
    open: false,
    mode: null as "create" | "edit" | null,
    tab: null as "edit" | "preview" | null,
    name: "",
    description: "",
    tools: [] as string[],
    body: "",
    model: "",
    canSave: false,
    error: null as string | null,
    issues: [] as string[],
    previewLoading: false,
    previewSystemPrompt: null as string | null,
    previewEffectiveTools: null as string[] | null,
  };

  /** A fully-controllable fake `SubagentsPaneDom` (same discipline as `fakeSkillsPaneDom`): read probes are frozen at construction via `overrides`; every drive method is a spy so a test can assert exactly which real DOM action the facade would have fired. */
  function fakeSubagentsPaneDom(
    overrides: Partial<{
      mounted: boolean;
      rows: SubagentsPaneRowState[];
      problems: number;
      editorOpen: boolean;
      editorMode: "create" | "edit" | null;
      editorTab: "edit" | "preview" | null;
      fieldValues: { name: string; description: string; tools: string[]; body: string; model: string } | null;
      canSave: boolean;
      errorText: string | null;
      issues: string[];
      previewLoading: boolean;
      previewPromptText: string | null;
      previewToolsLine: string | null;
      clickRowEditResult: boolean;
      clickRowDeleteResult: boolean;
      confirmDeleteVisible: boolean;
      clickRowConfirmDeleteResult: boolean;
      clickSaveResult: boolean;
      clickEditTabResult: boolean;
      clickPreviewTabResult: boolean;
      setNameResult: boolean;
      setDescriptionResult: boolean;
      setBodyResult: boolean;
      setModelResult: boolean;
      setToolsResult: boolean;
    }> = {},
  ): SubagentsPaneDom {
    const rows = overrides.rows ?? [];
    return {
      mounted: () => overrides.mounted ?? true,
      rows: () => rows,
      rowExists: (name) => rows.some((r) => r.name === name),
      clickCreateButton: vi.fn<() => void>(),
      clickRowEdit: vi.fn<(name: string) => boolean>(() => overrides.clickRowEditResult ?? true),
      clickRowDelete: vi.fn<(name: string) => boolean>(() => overrides.clickRowDeleteResult ?? true),
      confirmDeleteVisible: () => overrides.confirmDeleteVisible ?? true,
      clickRowConfirmDelete: vi.fn<(name: string) => boolean>(() => overrides.clickRowConfirmDeleteResult ?? true),
      problemCount: () => overrides.problems ?? 0,
      editorOpen: () => overrides.editorOpen ?? false,
      editorMode: () => overrides.editorMode ?? null,
      editorTab: () => overrides.editorTab ?? null,
      clickEditTab: vi.fn<() => boolean>(() => overrides.clickEditTabResult ?? true),
      clickPreviewTab: vi.fn<() => boolean>(() => overrides.clickPreviewTabResult ?? true),
      fieldValues: () => overrides.fieldValues ?? null,
      setName: vi.fn<(value: string) => boolean>(() => overrides.setNameResult ?? true),
      setDescription: vi.fn<(value: string) => boolean>(() => overrides.setDescriptionResult ?? true),
      setBody: vi.fn<(value: string) => boolean>(() => overrides.setBodyResult ?? true),
      setModel: vi.fn<(value: string) => boolean>(() => overrides.setModelResult ?? true),
      setTools: vi.fn<(tools: readonly string[]) => boolean>(() => overrides.setToolsResult ?? true),
      previewLoading: () => overrides.previewLoading ?? false,
      previewPromptText: () => overrides.previewPromptText ?? null,
      previewToolsLine: () => overrides.previewToolsLine ?? null,
      canSave: () => overrides.canSave ?? true,
      clickSave: vi.fn<() => boolean>(() => overrides.clickSaveResult ?? true),
      clickCancel: vi.fn<() => void>(),
      errorText: () => overrides.errorText ?? null,
      issues: () => overrides.issues ?? [],
    };
  }

  describe("subagentsPaneState", () => {
    it("reports the closed shape (empty defaults) when the pane isn't mounted — never reads the other DOM probes", () => {
      const dom = fakeSubagentsPaneDom({ mounted: false, rows: [subagentRow()], problems: 3 });
      const facade = buildFacade(dom);
      expect(facade.subagentsPaneState()).toEqual({ rows: [], problems: 0, editor: blankEditor });
    });

    it("reads rows/problems straight off the DOM accessor when mounted, with editor blank while the dialog is closed", () => {
      const rows = [subagentRow({ name: "researcher" }), subagentRow({ name: "general-purpose", sourceKind: "builtin", editable: false })];
      const dom = fakeSubagentsPaneDom({ mounted: true, rows, problems: 1, editorOpen: false });
      const facade = buildFacade(dom);
      expect(facade.subagentsPaneState()).toEqual({ rows, problems: 1, editor: blankEditor });
    });

    it("populates the editor fields/preview only while the dialog is open", () => {
      const dom = fakeSubagentsPaneDom({
        mounted: true,
        editorOpen: true,
        editorMode: "edit",
        editorTab: "preview",
        fieldValues: { name: "researcher", description: "Researches things.", tools: ["Read", "Grep"], body: "prompt body", model: "" },
        canSave: true,
        errorText: null,
        issues: [],
        previewLoading: false,
        previewPromptText: "You are researcher...",
        previewToolsLine: "Effective tools: Read, Grep",
      });
      const facade = buildFacade(dom);
      expect(facade.subagentsPaneState()).toEqual({
        rows: [],
        problems: 0,
        editor: {
          open: true,
          mode: "edit",
          tab: "preview",
          name: "researcher",
          description: "Researches things.",
          tools: ["Read", "Grep"],
          body: "prompt body",
          model: "",
          canSave: true,
          error: null,
          issues: [],
          previewLoading: false,
          previewSystemPrompt: "You are researcher...",
          previewEffectiveTools: ["Read", "Grep"],
        },
      });
    });

    it("parses a 'none' effective-tools caption to an empty array", () => {
      const dom = fakeSubagentsPaneDom({
        mounted: true,
        editorOpen: true,
        fieldValues: { name: "", description: "", tools: [], body: "", model: "" },
        previewPromptText: "prompt",
        previewToolsLine: "Effective tools: none",
      });
      const facade = buildFacade(dom);
      expect(facade.subagentsPaneState().editor.previewEffectiveTools).toEqual([]);
    });
  });

  describe("subagentsOpenEditor", () => {
    it("refuses with pane_not_mounted, touching no DOM click", async () => {
      const dom = fakeSubagentsPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
      expect(dom.clickCreateButton).not.toHaveBeenCalled();
    });

    it("refuses with already_open when the editor dialog is already mounted", async () => {
      const dom = fakeSubagentsPaneDom({ mounted: true, editorOpen: true });
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor()).resolves.toEqual({ ok: false, reason: "already_open" });
    });

    it("refuses with row_not_found when a name is given but no such row is rendered", async () => {
      const dom = fakeSubagentsPaneDom({ mounted: true, rows: [subagentRow({ name: "researcher" })] });
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor("missing")).resolves.toEqual({ ok: false, reason: "row_not_found" });
      expect(dom.clickRowEdit).not.toHaveBeenCalled();
    });

    it("refuses with not_editable for a read-only built-in/plugin row (no Edit button rendered at all)", async () => {
      const dom = fakeSubagentsPaneDom({
        mounted: true,
        rows: [subagentRow({ name: "general-purpose", sourceKind: "builtin", editable: false })],
        clickRowEditResult: false,
      });
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor("general-purpose")).resolves.toEqual({ ok: false, reason: "not_editable" });
    });

    it("clicks the header's Create button (no name given) and succeeds once the dialog mounts", async () => {
      let editorOpen = false;
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ mounted: true }),
        editorOpen: () => editorOpen,
        clickCreateButton: vi.fn(() => {
          editorOpen = true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor()).resolves.toEqual({ ok: true });
      expect(dom.clickCreateButton).toHaveBeenCalledTimes(1);
    });

    it("clicks the row's Edit button (a real async bridge.read() round-trip) and succeeds once the dialog mounts", async () => {
      let editorOpen = false;
      const rows = [subagentRow({ name: "researcher" })];
      const clickRowEdit = vi.fn((name: string) => {
        // Models the real `bridge.read()` IPC round-trip landing one tick later.
        setTimeout(() => {
          editorOpen = true;
        }, 0);
        return rows.some((r) => r.name === name);
      });
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ mounted: true, rows }),
        editorOpen: () => editorOpen,
        clickRowEdit,
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsOpenEditor("researcher")).resolves.toEqual({ ok: true });
      expect(clickRowEdit).toHaveBeenCalledWith("researcher");
    });
  });

  describe("subagentsEditorSet", () => {
    it("refuses with editor_not_open, touching no field setter", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSet({ name: "x" })).resolves.toEqual({ ok: false, reason: "editor_not_open" });
      expect(dom.setName).not.toHaveBeenCalled();
    });

    it("refuses with field_not_found when the name setter reports no such field rendered", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: true, setNameResult: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSet({ name: "summarizer" })).resolves.toEqual({ ok: false, reason: "field_not_found" });
    });

    it("sets name/description/body and only returns ok once each field's live value visibly reflects the request", async () => {
      const fields = { name: "", description: "", tools: [] as string[], body: "", model: "" };
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true }),
        fieldValues: () => ({ ...fields }),
        setName: vi.fn((value: string) => {
          fields.name = value;
          return true;
        }),
        setDescription: vi.fn((value: string) => {
          fields.description = value;
          return true;
        }),
        setBody: vi.fn((value: string) => {
          fields.body = value;
          return true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(
        facade.subagentsEditorSet({ name: "summarizer", description: "Summarizes code.", body: "You summarize code." }),
      ).resolves.toEqual({ ok: true });
      expect(fields).toEqual({ name: "summarizer", description: "Summarizes code.", tools: [], body: "You summarize code.", model: "" });
    });

    it("drives the Model field through the same commit-visible path as the other scalars", async () => {
      const fields = { name: "", description: "", tools: [] as string[], body: "", model: "" };
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true }),
        fieldValues: () => ({ ...fields }),
        setModel: vi.fn((value: string) => {
          fields.model = value;
          return true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSet({ model: "k3" })).resolves.toEqual({ ok: true });
      expect(fields.model).toBe("k3");
    });

    it("refuses set_failed when the Model field never visibly commits", async () => {
      const dom = fakeSubagentsPaneDom({
        editorOpen: true,
        fieldValues: { name: "", description: "", tools: [], body: "", model: "stale" },
      });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSet({ model: "k3" })).resolves.toEqual({ ok: false, reason: "set_failed" });
    });

    it("sets tools and only returns ok once the selected set exactly matches the request (order-insensitive)", async () => {
      const fields = { name: "", description: "", tools: [] as string[], body: "", model: "" };
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true }),
        fieldValues: () => ({ ...fields }),
        setTools: vi.fn((tools: readonly string[]) => {
          fields.tools = [...tools];
          return true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSet({ tools: ["Grep", "Read"] })).resolves.toEqual({ ok: true });
      expect(fields.tools).toEqual(["Grep", "Read"]);
    });

    it("refuses with set_failed when the field never visibly updates within the deadline", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: true, fieldValues: { name: "stale", description: "", tools: [], body: "", model: "" } });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.subagentsEditorSet({ name: "summarizer" }), 500)).resolves.toEqual({ ok: false, reason: "set_failed" });
    });
  });

  describe("subagentsEditorPreview", () => {
    it("refuses with editor_not_open", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorPreview()).resolves.toEqual({ ok: false, reason: "editor_not_open" });
    });

    it("clicks the Preview tab when not already selected, waits for loading to settle, and returns the real builder's output", async () => {
      // `editorTab` flips to "preview" in the SAME commit as `previewLoading`
      // flipping true (both are set synchronously before the real preview()
      // round-trip in the component) -- only the round-trip's completion is
      // delayed, mirroring the real click -> setEditorTab+setPreviewLoading(true)
      // -> await bridge.preview() -> setPreviewLoading(false) sequence.
      let editorTab: "edit" | "preview" = "edit";
      let loading = true;
      const clickPreviewTab = vi.fn(() => {
        editorTab = "preview";
        setTimeout(() => {
          loading = false;
        }, 0);
        return true;
      });
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true, editorTab: "edit" }),
        editorTab: () => editorTab,
        clickPreviewTab,
        previewLoading: () => loading,
        previewPromptText: () => "You are summarizer...",
        previewToolsLine: () => "Effective tools: Read, Grep",
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorPreview()).resolves.toEqual({
        ok: true,
        systemPrompt: "You are summarizer...",
        effectiveTools: ["Read", "Grep"],
      });
      expect(clickPreviewTab).toHaveBeenCalledTimes(1);
    });

    it("regression (P7.21 live smoke step 4): does not settle on the vacuous pre-commit window where the tab hasn't switched yet", async () => {
      // Reproduces the REAL race hit by the live subagents-ui-smoke.mjs step 4:
      // a programmatic `.click()` on the Preview tab does not flush its React
      // commit synchronously, so right after `clickPreviewTab()` returns,
      // `editorTab()` still reads "edit" and the `.subagents-preview-pane`
      // loading marker doesn't exist yet -- `previewLoading()` reads `false`
      // (vacuously, "not loading" is indistinguishable from "hasn't started").
      // The buggy predicate `!previewLoading()` alone reads true on that very
      // first synchronous check and returns `settled` before the preview ever
      // starts, reporting `preview_unavailable` even though the real prompt
      // arrives moments later. Gating on `editorTab() === "preview"` too closes
      // that window: `editorTab` and `previewLoading` only flip together
      // (matching the component's synchronous setEditorTab+setPreviewLoading
      // pair), so "not on preview yet" can never be misread as "settled".
      let editorTab: "edit" | "preview" = "edit";
      let loading = false;
      let prompt: string | null = null;

      const clickPreviewTab = vi.fn(() => {
        setTimeout(() => {
          editorTab = "preview";
          loading = true;
          setTimeout(() => {
            loading = false;
            prompt = "You are a subagent...";
          }, 0);
        }, 0);
        return true;
      });

      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true, editorTab: "edit" }),
        editorTab: () => editorTab,
        clickPreviewTab,
        previewLoading: () => loading,
        previewPromptText: () => prompt,
        previewToolsLine: () => (prompt !== null ? "Effective tools: Read" : null),
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorPreview()).resolves.toEqual({
        ok: true,
        systemPrompt: "You are a subagent...",
        effectiveTools: ["Read"],
      });
    });

    it("does not re-click the tab when already on preview", async () => {
      const dom = fakeSubagentsPaneDom({
        editorOpen: true,
        editorTab: "preview",
        previewLoading: false,
        previewPromptText: "cached prompt",
        previewToolsLine: "Effective tools: none",
      });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorPreview()).resolves.toEqual({ ok: true, systemPrompt: "cached prompt", effectiveTools: [] });
      expect(dom.clickPreviewTab).not.toHaveBeenCalled();
    });

    it("refuses with preview_unavailable when the settled result never rendered a prompt", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: true, editorTab: "preview", previewLoading: false, previewPromptText: null });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorPreview()).resolves.toEqual({ ok: false, reason: "preview_unavailable" });
    });
  });

  describe("subagentsEditorSave", () => {
    it("refuses with editor_not_open", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSave()).resolves.toEqual({ ok: false, reason: "editor_not_open" });
    });

    it("refuses with cannot_save when the Save button is disabled", async () => {
      const dom = fakeSubagentsPaneDom({ editorOpen: true, clickSaveResult: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSave()).resolves.toEqual({ ok: false, reason: "cannot_save" });
    });

    it("clicks Save and succeeds once the dialog closes (a real async bridge.save()/create() round-trip)", async () => {
      let open = true;
      const clickSave = vi.fn(() => {
        setTimeout(() => {
          open = false;
        }, 0);
        return true;
      });
      const dom: SubagentsPaneDom = { ...fakeSubagentsPaneDom({ editorOpen: true }), editorOpen: () => open, clickSave };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSave()).resolves.toEqual({ ok: true });
    });

    it("carries the refusal message + issues when the dialog stays open with a rendered error", async () => {
      let errorText: string | null = null;
      const clickSave = vi.fn(() => {
        setTimeout(() => {
          errorText = "That name is reserved by a built-in subagent — choose another.";
        }, 0);
        return true;
      });
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ editorOpen: true, issues: ["name: reserved"] }),
        clickSave,
        errorText: () => errorText,
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsEditorSave()).resolves.toEqual({
        ok: false,
        reason: "That name is reserved by a built-in subagent — choose another.",
        issues: ["name: reserved"],
      });
    });
  });

  describe("subagentsDelete", () => {
    it("refuses with pane_not_mounted, touching no DOM click", async () => {
      const dom = fakeSubagentsPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.subagentsDelete("summarizer")).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
      expect(dom.clickRowDelete).not.toHaveBeenCalled();
    });

    it("refuses with row_not_found when no row with this exact name is rendered", async () => {
      const dom = fakeSubagentsPaneDom({ mounted: true, rows: [] });
      const facade = buildFacade(dom);
      await expect(facade.subagentsDelete("missing")).resolves.toEqual({ ok: false, reason: "row_not_found" });
      expect(dom.clickRowDelete).not.toHaveBeenCalled();
    });

    it("refuses with not_deletable for a read-only built-in/plugin row (no trash icon rendered at all)", async () => {
      const dom = fakeSubagentsPaneDom({
        mounted: true,
        rows: [subagentRow({ name: "general-purpose", sourceKind: "builtin", editable: false })],
        clickRowDeleteResult: false,
      });
      const facade = buildFacade(dom);
      await expect(facade.subagentsDelete("general-purpose")).resolves.toEqual({ ok: false, reason: "not_deletable" });
    });

    it("clicks trash then confirm and succeeds once the row disappears (a real async bridge.delete() round-trip)", async () => {
      const rows = [subagentRow({ name: "summarizer" })];
      const dom: SubagentsPaneDom = {
        ...fakeSubagentsPaneDom({ mounted: true, rows, confirmDeleteVisible: true }),
        rowExists: (name: string) => rows.some((r) => r.name === name),
        clickRowConfirmDelete: vi.fn((name: string) => {
          setTimeout(() => {
            rows.splice(
              rows.findIndex((r) => r.name === name),
              1,
            );
          }, 0);
          return true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.subagentsDelete("summarizer")).resolves.toEqual({ ok: true });
    });
  });
});

describe("automation facade — Profile pane probe/driver (design/slice-P7.22-cut.md §4 W4, period/models/refresh added)", () => {
  /**
   * Builds a facade wired ONLY for the Profile pane methods. Every other DI
   * slot is left `undefined` (relying on `createAutomationFacade`'s own
   * defaults) rather than the verbose explicit-inert-fake list the sibling
   * blocks above use — safe because every `real*Dom` factory in this file is
   * lazy (it only ever touches `document` inside a returned closure, never at
   * construction time, per `realProfilePaneDom`'s own doc comment), same
   * posture `buildTrustFacade` (further below) relies on for every
   * slot it isn't exercising.
   */
  function buildFacade(dom: ProfilePaneDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // dom
      undefined, // todoPanelDom
      undefined, // startScreenDom
      undefined, // modelPillDom
      createSettingsStore(),
      undefined, // settingsDom
      undefined, // ctxPopoverDom
      undefined, // agentCardDom
      undefined, // mcpPaneDom
      undefined, // skillsPaneDom
      undefined, // subagentsPaneDom
      dom, // profilePaneDom
    );
  }

  const ALL_PERIOD_LABELS = ["Today", "7 days", "30 days", "All"];
  const ALL_PERIODS = [
    { period: "today", label: "Today" },
    { period: "7d", label: "7 days" },
    { period: "30d", label: "30 days" },
    { period: "all", label: "All" },
  ];

  /**
   * A fully-controllable fake `ProfilePaneDom` (same discipline as
   * `fakeSkillsPaneDom`/`fakeSubagentsPaneDom`): most read probes are frozen
   * at construction via `overrides`, but the period-button/models-expander
   * state is genuinely mutable internally, so `clickPeriodButtonAt`/
   * `clickModelsExpand`'s DEFAULT behavior actually commits — a test exercises
   * the facade's real `waitUntil` poll against a moving target, not a frozen
   * snapshot, same posture as `fakeSkillsPaneDom`'s in-place `rows` mutation.
   * `modelsTotal: null` (the default) means no expander at all (<=
   * `PROFILE_MODELS_COLLAPSED_ROWS` rows) — `modelsExpandButtonText()` then
   * reads `null`, matching `ToolsAndModelsColumn` never rendering the button.
   */
  function fakeProfilePaneDom(
    overrides: Partial<{
      mounted: boolean;
      branch: string | null;
      bannerVisible: boolean;
      truncatedVisible: boolean;
      tiles: ProfilePaneTileState[];
      insightRows: { label: string; value: string }[];
      topToolNames: string[];
      toolRows: ProfilePaneToolState[];
      heatmapNonEmptyCellCount: number;
      telemetrySwitch: { checked: boolean; disabled: boolean } | null;
      clickTelemetryToggleResult: boolean;
      activePeriodIndex: number;
      periodLabels: string[];
      clickPeriodButtonAtResult: boolean;
      /** `false` simulates a genuine no-op click: `clickPeriodButtonAt` still returns `true` (the button WAS clicked), but `activePeriodIndex` never actually moves — the `did_not_switch` scenario, distinct from the button not existing at all. */
      clickPeriodButtonAtCommits: boolean;
      modelRows: ProfilePaneModelRow[];
      modelsExpanded: boolean;
      modelsTotal: number | null;
      clickModelsExpandResult: boolean;
      /** Same "delivered but doesn't commit" distinction as `clickPeriodButtonAtCommits`, for the models expander. */
      clickModelsExpandCommits: boolean;
      coverageNoticeText: string | null;
      clickRefreshResult: boolean;
      // ── S5 additions ──
      /** Initial `data-profile-phase`; `null` models a build that stamps no such attribute at all. */
      phase: string | null;
      /** `false` models the button missing from the DOM entirely (`refreshButton()` reads `null`). */
      refreshButtonPresent: boolean;
      /** The pane starts with a pass already outstanding: the button is held and `data-profile-phase` reads `refreshing`. */
      busy: boolean;
      /** The pane starts inside an automatic catch-up pass: button held, `data-profile-catchup` set, phase deliberately still `ready`. */
      catchingUp: boolean;
      /** How many EXTRA automatic catch-up passes chain behind the pass a click starts (0 = the click's own pass is the last one). */
      chainPasses: number;
      /** The chain reads fully IDLE for a few milliseconds between passes instead of handing over inside one commit — what a lapse in React's batching of the settle+start pair would look like from the DOM, and the only thing that makes a busy-flag-only wait answer mid-chain. */
      idleGapBetweenPasses: boolean;
      /** The `[backlog, pendingExact]` pair the pane publishes after each settled pass; entry 0 is the reading before the first one, and the last entry stays published once the chain runs past the list. Overrides the static `backlogAttr`/`pendingExactAttr` defaults. */
      counterPasses: [number, number][];
      /** Whether each settled pass mutates the rendered numbers, so the signature diff moves (`changed:true`). */
      mutateOnPass: boolean;
      /** The pass never settles: the busy window opens on the click and stays open — the `did_not_settle` shape. */
      neverSettles: boolean;
      truncatedNoteText: string | null;
      /** Raw `data-profile-backlog`. Defaults to `"0"` whenever the pane has a view on screen and to `null` otherwise — the real pane stamps both counters only alongside a view, i.e. never in the `skeleton` phase or the `io-error` branch. */
      backlogAttr: string | null;
      /** Raw `data-profile-pending-exact`, same defaulting rule as `backlogAttr`. */
      pendingExactAttr: string | null;
      refiningNoteVisible: boolean;
      collapseNoteText: string | null;
      updateErrorText: string | null;
      /** `null` models the footer row missing entirely. */
      rebuildRow: { armed: boolean; disabled: boolean } | null;
      /** `false` simulates an arming click that is delivered but never commits — the `did_not_arm` scenario. */
      clickRebuildArms: boolean;
      /** `false` simulates a confirm click that is delivered but starts no pass (the loader's own in-flight guard refused it) — the `did_not_start` scenario. */
      clickRebuildConfirmStarts: boolean;
    }> = {},
  ): ProfilePaneDom {
    let activePeriodIndex = overrides.activePeriodIndex ?? 3;
    const periodLabels = overrides.periodLabels ?? ALL_PERIOD_LABELS;
    let modelsExpanded = overrides.modelsExpanded ?? false;
    const modelsTotal = overrides.modelsTotal ?? null;
    // S5: a REAL busy lifecycle, not a frozen reading. The pane the
    // facade now drives holds its Refresh button for the length of every pass
    // and keeps `data-profile-phase` at `ready` while an automatic catch-up
    // pass runs, so a fake that reports a permanently idle pane could not
    // exercise (or falsify) a single one of the route's new gates.
    const tiles = [...(overrides.tiles ?? [])];
    let phase = overrides.phase === undefined ? "ready" : overrides.phase;
    let busy = overrides.busy ?? false;
    let catchingUp = overrides.catchingUp ?? false;
    let passSerial = 0;
    if (busy) {
      phase = "refreshing";
    }
    if (catchingUp) {
      busy = true;
      phase = "ready";
    }
    function mutate(): void {
      if (overrides.mutateOnPass !== true) {
        return;
      }
      passSerial += 1;
      tiles[0] = { label: "Lifetime tokens", value: `1.${passSerial}bn` };
    }
    const counterPasses = overrides.counterPasses ?? null;
    let settledPasses = 0;
    /** The counter pair currently published; the last entry stands once the chain runs past the list. */
    function counters(): [number, number] {
      if (counterPasses === null || counterPasses.length === 0) {
        return [0, 0];
      }
      return counterPasses[Math.min(settledPasses, counterPasses.length - 1)] as [number, number];
    }
    function counterAttr(slot: 0 | 1, override: string | null | undefined): string | null {
      if (override !== undefined) {
        return override;
      }
      if (counterPasses !== null) {
        return String(counters()[slot]);
      }
      return paneHasView ? "0" : null;
    }
    /** Models one settled pass, then either chains an automatic catch-up pass (phase stays `ready`, the flag goes up) or goes idle. */
    function scheduleSettle(remaining: number): void {
      setTimeout(() => {
        if (overrides.neverSettles === true) {
          return;
        }
        mutate();
        settledPasses += 1;
        if (remaining > 0) {
          if (overrides.idleGapBetweenPasses === true) {
            busy = false;
            catchingUp = false;
            phase = "ready";
            // Long enough that the poll loop is certain to see the gap, so
            // the test measures the wait's stop condition rather than its
            // sampling luck.
            setTimeout(() => {
              busy = true;
              catchingUp = true;
              phase = "ready";
              scheduleSettle(remaining - 1);
            }, 5);
            return;
          }
          catchingUp = true;
          phase = "ready";
          scheduleSettle(remaining - 1);
          return;
        }
        busy = false;
        catchingUp = false;
        phase = "ready";
      }, 0);
    }
    function startPass(): void {
      busy = true;
      catchingUp = false;
      phase = "refreshing";
      scheduleSettle(overrides.chainPasses ?? 0);
    }
    // The real pane publishes the two work-left counters only when it has a
    // view to publish them from, and `view === null` is exactly the pair
    // "`skeleton` phase" / "`io-error` branch" (`computeProfilePhase` +
    // `computeProfileBranch`). The fake reproduces that coupling instead of
    // letting a test hand out a counter the real DOM could never carry.
    const paneHasView = (overrides.phase === undefined ? "ready" : overrides.phase) !== "skeleton" && overrides.branch !== "io-error";
    let rebuildRow = overrides.rebuildRow === undefined ? { armed: false, disabled: false } : overrides.rebuildRow;
    return {
      mounted: () => overrides.mounted ?? true,
      branch: () => overrides.branch ?? null,
      bannerVisible: () => overrides.bannerVisible ?? false,
      truncatedVisible: () => overrides.truncatedVisible ?? false,
      tiles: () => [...tiles],
      insightRows: () => overrides.insightRows ?? [],
      topToolNames: () => overrides.topToolNames ?? [],
      toolRows: () => overrides.toolRows ?? [],
      heatmapNonEmptyCellCount: () => overrides.heatmapNonEmptyCellCount ?? 0,
      telemetrySwitch: () => overrides.telemetrySwitch ?? null,
      clickTelemetryToggle: vi.fn(() => overrides.clickTelemetryToggleResult ?? true),
      periodButtons: () => periodLabels.map((label, i) => ({ label, active: i === activePeriodIndex })),
      clickPeriodButtonAt: vi.fn((index: number) => {
        if (overrides.clickPeriodButtonAtResult === false || index < 0 || index >= periodLabels.length) {
          return false;
        }
        if (overrides.clickPeriodButtonAtCommits !== false) {
          activePeriodIndex = index;
        }
        return true;
      }),
      coverageNoticeText: () => overrides.coverageNoticeText ?? null,
      modelRows: () => overrides.modelRows ?? [],
      modelsExpandButtonText: () => {
        if (modelsTotal === null) {
          return null;
        }
        return modelsExpanded ? "Show less" : `Show all (${modelsTotal})`;
      },
      clickModelsExpand: vi.fn(() => {
        if (overrides.clickModelsExpandResult === false || modelsTotal === null) {
          return false;
        }
        if (overrides.clickModelsExpandCommits !== false) {
          modelsExpanded = !modelsExpanded;
        }
        return true;
      }),
      clickRefresh: vi.fn(() => {
        if (overrides.clickRefreshResult === false || overrides.refreshButtonPresent === false) {
          return false;
        }
        // The point of the whole S5 rework: a held button ACCEPTS the click
        // and does nothing with it. The fake reproduces that exactly, so a
        // route that reported success off this `true` would be reporting a
        // gesture that never happened.
        if (!busy) {
          startPass();
        }
        return true;
      }),
      phase: () => phase,
      catchingUp: () => catchingUp,
      refreshButton: () => (overrides.refreshButtonPresent === false ? null : { disabled: busy }),
      truncatedNoteText: () => overrides.truncatedNoteText ?? null,
      backlogAttr: () => counterAttr(0, overrides.backlogAttr),
      pendingExactAttr: () => counterAttr(1, overrides.pendingExactAttr),
      refiningNoteVisible: () => overrides.refiningNoteVisible ?? false,
      collapseNoteText: () => overrides.collapseNoteText ?? null,
      updateErrorText: () => overrides.updateErrorText ?? null,
      rebuildRow: () => (rebuildRow === null ? null : { ...rebuildRow, disabled: rebuildRow.disabled || busy }),
      clickRebuild: vi.fn(() => {
        if (rebuildRow === null || rebuildRow.armed) {
          return false;
        }
        if (overrides.clickRebuildArms !== false) {
          rebuildRow = { ...rebuildRow, armed: true };
        }
        return true;
      }),
      clickRebuildConfirm: vi.fn(() => {
        if (rebuildRow === null || !rebuildRow.armed) {
          return false;
        }
        // Mirrors `ProfileRebuildRow`'s own handler: it disarms and calls
        // `rebuild()` in the same commit, and `rebuild()` can still be
        // refused by the loader's in-flight guard — so a disarmed row is
        // never on its own proof that a pass began.
        rebuildRow = { ...rebuildRow, armed: false };
        if (overrides.clickRebuildConfirmStarts !== false && !busy) {
          startPass();
        }
        return true;
      }),
      clickRebuildCancel: vi.fn(() => {
        if (rebuildRow === null || !rebuildRow.armed) {
          return false;
        }
        rebuildRow = { ...rebuildRow, armed: false };
        return true;
      }),
    };
  }

  describe("profilePaneState", () => {
    it("reports the closed shape (empty defaults) when the pane isn't mounted — `periods` stays the real static catalog even unmounted", () => {
      const dom = fakeProfilePaneDom({ mounted: false });
      const facade = buildFacade(dom);
      expect(facade.profilePaneState()).toEqual({
        mounted: false,
        tiles: [],
        insights: { tokensInPeriod: "", totalSessions: 0, totalRuns: 0, toolCalls: 0, subagentRuns: 0, mostUsedModel: "" },
        topTools: [],
        tools: [],
        heatmapNonEmptyCells: 0,
        telemetryEnabled: false,
        killSwitchActive: false,
        truncated: false,
        emptyStateHero: false,
        frozenBanner: false,
        period: "all",
        periods: ALL_PERIODS,
        coverageNotice: null,
        models: [],
        modelsTotalCount: 0,
        modelsExpanded: false,
        phase: "unknown",
        catchingUp: false,
        backlogRemaining: null,
        pendingExactSessions: null,
        activityRefining: false,
        coverageCollapseNote: null,
        refreshEnabled: false,
        rebuildAvailable: false,
        rebuildArmed: false,
        updateError: null,
      });
    });

    it("reads `period` off the active period button's DOM position, mapped back through PROFILE_PERIODS", () => {
      const dom = fakeProfilePaneDom({ mounted: true, activePeriodIndex: 1 });
      const facade = buildFacade(dom);
      expect(facade.profilePaneState().period).toBe("7d");
    });

    it("defaults `period` to \"all\" when the control isn't rendered at all (hero/io-error branch, or still loading)", () => {
      const dom = fakeProfilePaneDom({ mounted: true, periodLabels: [] });
      const facade = buildFacade(dom);
      expect(facade.profilePaneState().period).toBe("all");
    });

    it("reads `insights.tokensInPeriod` off the 'Tokens in period' row, distinct from the lifetime tiles", () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        insightRows: [
          { label: "Tokens in period", value: "44m" },
          { label: "Total tasks", value: "12" },
        ],
      });
      const facade = buildFacade(dom);
      const state = facade.profilePaneState();
      expect(state.insights.tokensInPeriod).toBe("44m");
      expect(state.insights.totalSessions).toBe(12);
    });

    it("reads `tools` with per-row call counts, alongside the pre-existing name-only `topTools`", () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        topToolNames: ["Read", "Bash"],
        toolRows: [
          { name: "Read", count: 40 },
          { name: "Bash", count: 12 },
        ],
      });
      const facade = buildFacade(dom);
      const state = facade.profilePaneState();
      expect(state.topTools).toEqual(["Read", "Bash"]);
      expect(state.tools).toEqual([
        { name: "Read", count: 40 },
        { name: "Bash", count: 12 },
      ]);
    });

    it("reads the coverage notice text, `null` when it isn't rendered", () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        coverageNoticeText: "History before 2026-01-01 not included — telemetry folder exceeds the scan budget.",
      });
      const facade = buildFacade(dom);
      expect(facade.profilePaneState().coverageNotice).toBe(
        "History before 2026-01-01 not included — telemetry folder exceeds the scan budget.",
      );
    });

    it("models list, no expander rendered (<= PROFILE_MODELS_COLLAPSED_ROWS total): modelsTotalCount equals the rendered row count", () => {
      const dom = fakeProfilePaneDom({ mounted: true, modelRows: [{ model: "glm-4.6", tokens: "44m" }], modelsTotal: null });
      const facade = buildFacade(dom);
      const state = facade.profilePaneState();
      expect(state.models).toEqual([{ model: "glm-4.6", tokens: "44m" }]);
      expect(state.modelsTotalCount).toBe(1);
      expect(state.modelsExpanded).toBe(false);
    });

    it("models list, collapsed: modelsTotalCount is parsed from 'Show all (N)', rows stay the 8-row slice", () => {
      const rows = Array.from({ length: 8 }, (_, i) => ({ model: `m${i}`, tokens: "1k" }));
      const dom = fakeProfilePaneDom({ mounted: true, modelRows: rows, modelsTotal: 12, modelsExpanded: false });
      const facade = buildFacade(dom);
      const state = facade.profilePaneState();
      expect(state.models).toHaveLength(8);
      expect(state.modelsTotalCount).toBe(12);
      expect(state.modelsExpanded).toBe(false);
    });

    it("models list, expanded: modelsTotalCount equals the full rendered row count, modelsExpanded true", () => {
      const rows = Array.from({ length: 12 }, (_, i) => ({ model: `m${i}`, tokens: "1k" }));
      const dom = fakeProfilePaneDom({ mounted: true, modelRows: rows, modelsTotal: 12, modelsExpanded: true });
      const facade = buildFacade(dom);
      const state = facade.profilePaneState();
      expect(state.models).toHaveLength(12);
      expect(state.modelsTotalCount).toBe(12);
      expect(state.modelsExpanded).toBe(true);
    });
  });

  describe("profileSelectPeriod", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeProfilePaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.profileSelectPeriod("7d")).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses an out-of-catalog period value", async () => {
      const dom = fakeProfilePaneDom({ mounted: true });
      const facade = buildFacade(dom);
      await expect(facade.profileSelectPeriod("1y" as unknown as "today")).resolves.toEqual({ ok: false, reason: "invalid_period" });
    });

    it("refuses when the control isn't rendered (hero/io-error branch, or still loading)", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, periodLabels: [] });
      const facade = buildFacade(dom);
      await expect(facade.profileSelectPeriod("7d")).resolves.toEqual({ ok: false, reason: "control_not_present" });
    });

    it("refuses (control_not_present) when the click itself never fires, even though buttons ARE rendered", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, clickPeriodButtonAtResult: false });
      const facade = buildFacade(dom);
      await expect(facade.profileSelectPeriod("7d")).resolves.toEqual({ ok: false, reason: "control_not_present" });
    });

    it("clicks the target period button by DOM position and confirms the commit", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, activePeriodIndex: 3 });
      const facade = buildFacade(dom);
      await expect(facade.profileSelectPeriod("today")).resolves.toEqual({ ok: true });
      expect(dom.clickPeriodButtonAt).toHaveBeenCalledWith(0);
      expect(facade.profilePaneState().period).toBe("today");
    });

    it("reports did_not_switch when the click never commits (a genuine no-op click)", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, activePeriodIndex: 3, clickPeriodButtonAtCommits: false });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.profileSelectPeriod("today"), 500)).resolves.toEqual({ ok: false, reason: "did_not_switch" });
    });
  });

  describe("profileToggleModelsExpanded", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeProfilePaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.profileToggleModelsExpanded()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses when the expander isn't rendered (<= PROFILE_MODELS_COLLAPSED_ROWS total rows, nothing to collapse)", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, modelsTotal: null });
      const facade = buildFacade(dom);
      await expect(facade.profileToggleModelsExpanded()).resolves.toEqual({ ok: false, reason: "expander_not_present" });
    });

    it("refuses (expander_not_present) when the click itself never fires, even though the button IS rendered", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, modelsTotal: 12, clickModelsExpandResult: false });
      const facade = buildFacade(dom);
      await expect(facade.profileToggleModelsExpanded()).resolves.toEqual({ ok: false, reason: "expander_not_present" });
    });

    it("clicks the expander and confirms the text flips from 'Show all (N)' to 'Show less'", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, modelsTotal: 12, modelsExpanded: false });
      const facade = buildFacade(dom);
      await expect(facade.profileToggleModelsExpanded()).resolves.toEqual({ ok: true });
      expect(dom.clickModelsExpand).toHaveBeenCalled();
      expect(facade.profilePaneState().modelsExpanded).toBe(true);
    });

    it("reports did_not_toggle when the click never commits", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, modelsTotal: 12, clickModelsExpandCommits: false });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.profileToggleModelsExpanded(), 500)).resolves.toEqual({ ok: false, reason: "did_not_toggle" });
    });
  });

  describe("profilePaneState — S5 observables", () => {
    it("reads the four real phases straight off `data-profile-phase`", () => {
      for (const phase of ["skeleton", "cached-updating", "refreshing", "ready"] as const) {
        expect(buildFacade(fakeProfilePaneDom({ mounted: true, phase })).profilePaneState().phase).toBe(phase);
      }
    });

    it("reads `unknown` — never a real phase — when the attribute is absent or carries a value outside the contract", () => {
      expect(buildFacade(fakeProfilePaneDom({ mounted: true, phase: null })).profilePaneState().phase).toBe("unknown");
      expect(buildFacade(fakeProfilePaneDom({ mounted: true, phase: "loading" })).profilePaneState().phase).toBe("unknown");
    });

    it("reports `catchingUp` with the phase still at `ready` — the two are separate facts, not one", () => {
      const state = buildFacade(fakeProfilePaneDom({ mounted: true, catchingUp: true })).profilePaneState();
      expect(state).toMatchObject({ phase: "ready", catchingUp: true, refreshEnabled: false });
    });

    it("reads BOTH work-left counters off the pane's `data-*` contract, not out of the rendered copy", () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        backlogAttr: "1873",
        pendingExactAttr: "4",
        // Deliberately contradictory human copy: the counters must come from
        // the attributes, so a reworded note (this one was rewritten three
        // times inside) cannot move the probe's reading.
        truncatedNoteText: "Still aggregating — 7 files left, filling in automatically.",
      });
      expect(buildFacade(dom).profilePaneState()).toMatchObject({ backlogRemaining: 1873, pendingExactSessions: 4 });
    });

    it("reads 0 when the pane publishes a settled view, and `null` where it publishes no view at all", () => {
      expect(buildFacade(fakeProfilePaneDom({ mounted: true })).profilePaneState()).toMatchObject({
        backlogRemaining: 0,
        pendingExactSessions: 0,
      });
      // `skeleton` has nothing on screen yet and the io-error branch failed
      // with nothing to show — the pane stamps no counter in either, so this
      // is "not observable", not "nothing left". Reporting 0 there would be
      // an invented fact.
      const skeleton = buildFacade(fakeProfilePaneDom({ mounted: true, phase: "skeleton" })).profilePaneState();
      expect(skeleton).toMatchObject({ backlogRemaining: null, pendingExactSessions: null });
      const ioError = buildFacade(fakeProfilePaneDom({ mounted: true, branch: "io-error" })).profilePaneState();
      expect(ioError).toMatchObject({ backlogRemaining: null, pendingExactSessions: null });
    });

    it("reads `null`, never 0, for an attribute that is present but not a number", () => {
      const dom = fakeProfilePaneDom({ mounted: true, backlogAttr: "lots", pendingExactAttr: "" });
      expect(buildFacade(dom).profilePaneState()).toMatchObject({ backlogRemaining: null, pendingExactSessions: null });
    });

    it("reports the imprecise-activity footnote and the rebuild row's own availability/armed state", () => {
      const plain = buildFacade(fakeProfilePaneDom({ mounted: true })).profilePaneState();
      expect(plain).toMatchObject({ activityRefining: false, rebuildAvailable: true, rebuildArmed: false, refreshEnabled: true });
      const refining = buildFacade(
        fakeProfilePaneDom({ mounted: true, refiningNoteVisible: true, rebuildRow: { armed: true, disabled: false } }),
      ).profilePaneState();
      expect(refining).toMatchObject({ activityRefining: true, rebuildAvailable: true, rebuildArmed: true });
      const missing = buildFacade(fakeProfilePaneDom({ mounted: true, rebuildRow: null })).profilePaneState();
      expect(missing).toMatchObject({ rebuildAvailable: false, rebuildArmed: false });
    });

    it("reports the coverage-collapse banner — the only outside view of a pass whose empty answer was REFUSED as a replacement", () => {
      const plain = buildFacade(fakeProfilePaneDom({ mounted: true })).profilePaneState();
      expect(plain.coverageCollapseNote).toBeNull();
      // Identical tiles either way: the banner's text is the only thing that
      // says the numbers on screen are older than the last pass.
      const collapsed = buildFacade(
        fakeProfilePaneDom({
          mounted: true,
          collapseNoteText:
            "The last scan came back empty — the newest telemetry file could not be read, and repeated passes made no progress. The numbers below are from the last successful pass; Refresh to try again.",
        }),
      ).profilePaneState();
      expect(collapsed.coverageCollapseNote).toContain("repeated passes made no progress");
      expect(collapsed.coverageNotice).toBeNull();
      expect(collapsed.updateError).toBeNull();
    });

    it("reports `updateError` beside the numbers a failed update did NOT wipe (plan D-4)", () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        tiles: [{ label: "Lifetime tokens", value: "1.0bn" }],
        updateErrorText: "Couldn't refresh the stats — the telemetry folder could not be read. Showing the previously loaded numbers.",
      });
      const state = buildFacade(dom).profilePaneState();
      expect(state.updateError).toContain("Showing the previously loaded numbers.");
      // The point of the field: the tiles are still there, so `tiles` alone
      // cannot tell this apart from a clean read.
      expect(state.tiles).toEqual([{ label: "Lifetime tokens", value: "1.0bn" }]);
    });

    it("reports `refreshEnabled:false` while a pass holds the button — the reading that makes the `busy` refusal honest", () => {
      expect(buildFacade(fakeProfilePaneDom({ mounted: true, busy: true })).profilePaneState().refreshEnabled).toBe(false);
      expect(buildFacade(fakeProfilePaneDom({ mounted: true, refreshButtonPresent: false })).profilePaneState().refreshEnabled).toBe(false);
    });
  });

  describe("profileRefresh", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeProfilePaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("reports refresh_not_present when the toolbar button isn't in the DOM at all", async () => {
      const dom: ProfilePaneDom = { ...fakeProfilePaneDom({ mounted: true }), clickRefresh: vi.fn(() => false) };
      const facade = buildFacade(dom);
      const result: ProfilePaneRefreshResult = await facade.profileRefresh();
      expect(result).toEqual({ ok: false, reason: "refresh_not_present" });
    });

    it("changed:true when the click's real getStats() round trip lands new numbers before the deadline", async () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        tiles: [{ label: "Lifetime tokens", value: "1.0bn" }],
        mutateOnPass: true,
      });
      const facade = buildFacade(dom);
      const result: ProfilePaneRefreshResult = await facade.profileRefresh();
      expect(result).toEqual({ ok: true, changed: true });
    });

    it("changed:false — a genuinely fast re-fetch returning identical data is a normal, honest reading, not a failure", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, tiles: [{ label: "Lifetime tokens", value: "1.0bn" }] });
      const facade = buildFacade(dom);
      const result: ProfilePaneRefreshResult = await facade.profileRefresh();
      expect(result).toEqual({ ok: true, changed: false });
      expect(dom.clickRefresh).toHaveBeenCalled();
    });

    // ── S5: the false-`ok` class the S4 rework opened ──

    it("refuses `busy` WITHOUT clicking when the Refresh button is held — a disabled button swallows the click, so a delivered click is not evidence (S5 / false-ok class)", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, busy: true });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toEqual({ ok: false, reason: "busy" });
      // The pre-S5 route clicked here and answered `ok:true`.
      expect(dom.clickRefresh).not.toHaveBeenCalled();
    });

    it("refuses `busy` during an automatic catch-up pass even though `data-profile-phase` still reads `ready` — the phase alone would have said the pane was idle", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, catchingUp: true });
      const facade = buildFacade(dom);
      expect(dom.phase()).toBe("ready");
      await expect(facade.profileRefresh()).resolves.toEqual({ ok: false, reason: "busy" });
      expect(dom.clickRefresh).not.toHaveBeenCalled();
    });

    it("refuses `busy` while the cold skeleton is still painting (phase `skeleton`)", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, phase: "skeleton" });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toEqual({ ok: false, reason: "busy" });
    });

    it("reports refresh_not_present when the button element itself is absent, before any click is attempted", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, refreshButtonPresent: false });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toEqual({ ok: false, reason: "refresh_not_present" });
      expect(dom.clickRefresh).not.toHaveBeenCalled();
    });

    it("reports did_not_start when the click is delivered but no busy window ever opens", async () => {
      const dom: ProfilePaneDom = {
        ...fakeProfilePaneDom({ mounted: true }),
        clickRefresh: vi.fn(() => true),
      };
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.profileRefresh())).resolves.toEqual({ ok: false, reason: "did_not_start" });
    });

    it("does not call a pass that finished between two polls `did_not_start` — a refusal that left its error banner behind DID run", async () => {
      // Measured live (final pass): a rebuild whose cache-file
      // delete fails with EACCES refuses inside main before any directory
      // work, so the whole request opens and closes inside one commit and the
      // busy window is never sampled. The pass still happened, and the pane
      // says so.
      let errorText: string | null = null;
      const inner = fakeProfilePaneDom({ mounted: true });
      const dom: ProfilePaneDom = {
        ...inner,
        updateErrorText: () => errorText,
        clickRefresh: vi.fn(() => {
          errorText = "Couldn't refresh the stats — the telemetry folder could not be read. Showing the previously loaded numbers.";
          return true;
        }),
      };
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toMatchObject({ ok: true });
    });

    it("does NOT return at the first `ready`: it waits out the whole automatic catch-up chain, so `ok:true` means the backlog pass really finished", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, chainPasses: 2, mutateOnPass: true });
      const facade = buildFacade(dom);
      const result: ProfilePaneRefreshResult = await facade.profileRefresh();
      expect(result).toEqual({ ok: true, changed: true });
      // Both flags clear at the moment the route answers — the reading a
      // `refreshing -> ready`-only wait would have made three passes early.
      expect(dom.catchingUp()).toBe(false);
      expect(dom.refreshButton()).toEqual({ disabled: false });
    });

    it("waits out a chain whose only remaining work is an unconverged exact session — a backlog-only stop condition calls it finished one pass early", async () => {
      const dom = fakeProfilePaneDom({
        mounted: true,
        chainPasses: 1,
        idleGapBetweenPasses: true,
        // After the click's own pass the FILE backlog is already empty and
        // only the exact-activity pass is outstanding. The catch-up chain
        // keeps running on that alone (`shouldAutoContinue` -> both
        // counters), so a wait that watched the backlog would answer here.
        counterPasses: [
          [3, 2],
          [0, 1],
          [0, 0],
        ],
      });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toMatchObject({ ok: true });
      expect([dom.backlogAttr(), dom.pendingExactAttr()]).toEqual(["0", "0"]);
    });

    it("ends the wait on an idle pane that still publishes work — a chain the progress guard stopped is settled, not a timeout", async () => {
      // Identical numbers pass after pass: the newest sink file is
      // unreadable every time, so S4's progress guard gives up and nothing
      // runs by itself any more. Waiting for the counters to reach zero
      // would turn that into a 60-second `did_not_settle`.
      const dom = fakeProfilePaneDom({ mounted: true, counterPasses: [[9, 0]] });
      const facade = buildFacade(dom);
      await expect(facade.profileRefresh()).resolves.toMatchObject({ ok: true });
      expect(dom.backlogAttr()).toBe("9");
    });

    it("reports did_not_settle when the pass never finishes, instead of certifying it", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, neverSettles: true });
      const facade = buildFacade(dom);
      const result = await withElapsedClock(() => facade.profileRefresh());
      expect(result).toEqual({ ok: false, reason: "did_not_settle" });
    });

    it("reports pane_not_mounted when Settings is closed mid-pass rather than diffing a pane that is gone", async () => {
      let mounted = true;
      const inner = fakeProfilePaneDom({ mounted: true, neverSettles: true });
      const dom: ProfilePaneDom = { ...inner, mounted: () => mounted };
      const facade = buildFacade(dom);
      const pending = facade.profileRefresh();
      setTimeout(() => {
        mounted = false;
      }, 0);
      await expect(pending).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });
  });

  describe("profileRebuild (S5 — the footer's two-step cache-rebuild gesture)", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeProfilePaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses rebuild_not_present when the footer row isn't rendered", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, rebuildRow: null });
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: false, reason: "rebuild_not_present" });
    });

    it("refuses busy while a pass is outstanding, without arming anything", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, busy: true });
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: false, reason: "busy" });
      expect(dom.clickRebuild).not.toHaveBeenCalled();
    });

    it("drives BOTH steps (arm, then confirm) and waits for the rebuild pass to settle", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, chainPasses: 1 });
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: true });
      expect(dom.clickRebuild).toHaveBeenCalledTimes(1);
      expect(dom.clickRebuildConfirm).toHaveBeenCalledTimes(1);
      expect(dom.rebuildRow()).toEqual({ armed: false, disabled: false });
    });

    it("confirms directly when a previous gesture left the row already armed", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, rebuildRow: { armed: true, disabled: false } });
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: true });
      expect(dom.clickRebuild).not.toHaveBeenCalled();
      expect(dom.clickRebuildConfirm).toHaveBeenCalledTimes(1);
    });

    it("reports did_not_arm when the arming click is delivered but the row never arms", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, clickRebuildArms: false });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.profileRebuild())).resolves.toEqual({ ok: false, reason: "did_not_arm" });
      expect(dom.clickRebuildConfirm).not.toHaveBeenCalled();
    });

    it("reports did_not_start when the confirm disarms the row but starts no pass — a disarmed row is not proof", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, clickRebuildConfirmStarts: false });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.profileRebuild())).resolves.toEqual({ ok: false, reason: "did_not_start" });
    });

    it("leaves no armed residue behind a refused confirm", async () => {
      const armed = fakeProfilePaneDom({ mounted: true, rebuildRow: { armed: true, disabled: false } });
      const dom: ProfilePaneDom = { ...armed, clickRebuildConfirm: vi.fn(() => false) };
      const facade = buildFacade(dom);
      await expect(facade.profileRebuild()).resolves.toEqual({ ok: false, reason: "rebuild_not_present" });
      expect(dom.clickRebuildCancel).toHaveBeenCalledTimes(1);
      expect(dom.rebuildRow()).toEqual({ armed: false, disabled: false });
    });

    it("reports did_not_settle when the rebuild pass never finishes", async () => {
      const dom = fakeProfilePaneDom({ mounted: true, neverSettles: true });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.profileRebuild())).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
    });
  });
});

/**
 * Runs `fn` with `Date.now` jumped far past every `waitUntil` deadline after
 * the first reading, so a timeout branch is exercised in milliseconds instead
 * of waiting out the real 60 s ceiling. `waitUntil` (automation.ts) samples
 * `Date.now()` once at entry and again per poll, and polls through
 * `setTimeout` — real timers, so no fake-timer clock has to be pumped.
 */
async function withElapsedClock<T>(fn: () => Promise<T>): Promise<T> {
  // Strictly increasing by more than any deadline in the file, so EVERY poll
  // that finds its predicate false times out on its very first check. A
  // constant "far future" would not do: `waitUntil` measures `now - start`
  // with both readings taken from this same clock.
  let t = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => {
    t += 10 * 60 * 1000;
    return t;
  });
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

async function atDeadline<T>(run: () => Promise<T>, deadlineMs: number): Promise<T> {
  vi.useFakeTimers();
  try {
    let settled = false;
    const pending = run().then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

describe("automation facade — Vision pane probe/driver (slice E2c)", () => {
  /** Builds a facade wired ONLY for the Vision pane methods — every other DI slot keeps its own lazy real default, same posture as the Profile block's `buildFacade`. */
  function buildFacade(dom: VisionPaneDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      undefined, // 28 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      undefined, // 32 workflowStepsDom
      dom, // 34 visionPaneDom
    );
  }

  const DEFAULT_OPTIONS: VisionPaneConnectionOption[] = [
    { id: "conn-1", label: "GLM", selectable: true, proxyWarning: null },
    { id: "conn-2", label: "OpenAI", selectable: false, proxyWarning: null },
  ];

  /**
   * A fully-controllable fake `VisionPaneDom`, same discipline as
   * `fakeProfilePaneDom`: most reads are frozen at construction, but
   * `selectedConnectionId`/`modelValue`/the Save+Probe buttons' `disabled`
   * reading/the turn-off gesture's phase are genuinely mutable internally, so
   * a test exercises the facade's real `waitUntil` polling against a moving
   * target rather than a frozen snapshot. `saveBehavior`/`probeBehavior`
   * model the button's real busy round trip (`disabled` goes
   * false -> true -> false via a real `setTimeout(0)`, same idiom
   * `fakeProfilePaneDom`'s `scheduleSettle` uses) — `"never_start"` never
   * flips it at all (a delivered click that does nothing), `"never_settle"`
   * flips it true and leaves it there.
   */
  function fakeVisionPaneDom(
    overrides: Partial<{
      mounted: boolean;
      enabled: boolean;
      currentPairText: string | null;
      connectionOptions: VisionPaneConnectionOption[];
      selectedConnectionId: string;
      modelValue: string;
      modelHints: string[];
      saveDisabled: boolean;
      saveButtonPresent: boolean;
      probeDisabled: boolean;
      probeButtonPresent: boolean;
      /** `"off"` models the fallback disabled — neither turn-off button renders. */
      turnOffPhase: "off" | "unarmed" | "armed";
      turnOffDisabled: boolean;
      errorText: string | null;
      probeResultText: { ok: boolean; text: string } | null;
      selectConnectionResult: boolean;
      /** `false` simulates a delivered pick that never actually commits — the `did_not_select` scenario. */
      selectConnectionCommits: boolean;
      setModelResult: boolean;
      /** `false` simulates a delivered keystroke that never actually commits — the `did_not_commit` scenario. */
      setModelCommits: boolean;
      clickSaveResult: boolean;
      saveBehavior: "settle" | "never_start" | "never_settle";
      clickProbeResult: boolean;
      probeBehavior: "settle" | "never_start" | "never_settle";
      clickTurnOffResult: boolean;
      /** `false` simulates a delivered arming click that never produces the confirm button — the `did_not_arm` scenario. */
      armBehavior: "arms" | "never_arms";
      clickTurnOffConfirmResult: boolean;
      /** `false` simulates a delivered confirm click whose real `recognizerSet` never actually turns the fallback off — the `did_not_settle` scenario. */
      confirmBehavior: "settles" | "never_settles";
    }> = {},
  ): VisionPaneDom {
    const mounted = overrides.mounted ?? true;
    let selectedConnectionId = overrides.selectedConnectionId ?? "";
    let modelValue = overrides.modelValue ?? "";
    let saveDisabled = overrides.saveDisabled ?? false;
    let probeDisabled = overrides.probeDisabled ?? false;
    let turnOffPhase = overrides.turnOffPhase ?? "unarmed";
    const turnOffDisabled = overrides.turnOffDisabled ?? false;
    const connectionOptions = overrides.connectionOptions ?? DEFAULT_OPTIONS;
    return {
      mounted: () => mounted,
      enabled: () => overrides.enabled ?? false,
      currentPairText: () => overrides.currentPairText ?? null,
      connectionOptions: () => connectionOptions,
      selectedConnectionId: () => selectedConnectionId,
      selectConnection: vi.fn((connectionId: string) => {
        if (overrides.selectConnectionResult === false) {
          return false;
        }
        const option = connectionOptions.find((candidate) => candidate.id === connectionId);
        if (!option || !option.selectable) {
          return false;
        }
        if (overrides.selectConnectionCommits !== false) {
          selectedConnectionId = connectionId;
        }
        return true;
      }),
      modelValue: () => modelValue,
      setModel: vi.fn((modelId: string) => {
        if (overrides.setModelResult === false) {
          return false;
        }
        if (overrides.setModelCommits !== false) {
          modelValue = modelId;
        }
        return true;
      }),
      modelHints: () => overrides.modelHints ?? [],
      saveButton: () => (overrides.saveButtonPresent === false ? null : { disabled: saveDisabled }),
      clickSave: vi.fn(() => {
        if (overrides.clickSaveResult === false || overrides.saveButtonPresent === false) {
          return false;
        }
        const behavior = overrides.saveBehavior ?? "settle";
        if (behavior === "never_start") {
          return true;
        }
        saveDisabled = true;
        if (behavior === "settle") {
          setTimeout(() => {
            saveDisabled = false;
          }, 0);
        }
        return true;
      }),
      probeButton: () => (overrides.probeButtonPresent === false ? null : { disabled: probeDisabled }),
      clickProbe: vi.fn(() => {
        if (overrides.clickProbeResult === false || overrides.probeButtonPresent === false) {
          return false;
        }
        const behavior = overrides.probeBehavior ?? "settle";
        if (behavior === "never_start") {
          return true;
        }
        probeDisabled = true;
        if (behavior === "settle") {
          setTimeout(() => {
            probeDisabled = false;
          }, 0);
        }
        return true;
      }),
      turnOffButton: () => (turnOffPhase === "unarmed" ? { disabled: turnOffDisabled } : null),
      clickTurnOff: vi.fn(() => {
        if (overrides.clickTurnOffResult === false || turnOffPhase !== "unarmed") {
          return false;
        }
        if ((overrides.armBehavior ?? "arms") === "arms") {
          turnOffPhase = "armed";
        }
        return true;
      }),
      turnOffConfirmButton: () => (turnOffPhase === "armed" ? { disabled: turnOffDisabled } : null),
      clickTurnOffConfirm: vi.fn(() => {
        if (overrides.clickTurnOffConfirmResult === false || turnOffPhase !== "armed") {
          return false;
        }
        if ((overrides.confirmBehavior ?? "settles") === "settles") {
          turnOffPhase = "off";
        }
        return true;
      }),
      errorText: () => overrides.errorText ?? null,
      probeResultText: () => overrides.probeResultText ?? null,
    };
  }

  describe("visionPaneState", () => {
    it("reads the empty defaults when unmounted, never an error", () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      expect(facade.visionPaneState()).toEqual({
        mounted: false,
        enabled: false,
        currentPairText: null,
        connectionOptions: [],
        selectedConnectionId: "",
        modelValue: "",
        modelHints: [],
        saveDisabled: false,
        probeDisabled: false,
        turnOffDisabled: null,
        errorText: null,
        probeResultText: null,
        probeResultOk: null,
      });
    });

    it("maps every mounted observable straight off the DOM", () => {
      const dom = fakeVisionPaneDom({
        enabled: true,
        currentPairText: "GLM · glm-5.3-flash",
        connectionOptions: DEFAULT_OPTIONS,
        selectedConnectionId: "conn-1",
        modelValue: "glm-5.3-flash",
        modelHints: ["glm-5.3-flash", "glm-5.3"],
        saveDisabled: false,
        probeDisabled: true,
        turnOffDisabled: false,
        errorText: null,
        probeResultText: { ok: true, text: "The two squares are red and blue." },
      });
      const facade = buildFacade(dom);
      expect(facade.visionPaneState()).toEqual({
        mounted: true,
        enabled: true,
        currentPairText: "GLM · glm-5.3-flash",
        connectionOptions: DEFAULT_OPTIONS,
        selectedConnectionId: "conn-1",
        modelValue: "glm-5.3-flash",
        modelHints: ["glm-5.3-flash", "glm-5.3"],
        saveDisabled: false,
        probeDisabled: true,
        turnOffDisabled: false,
        errorText: null,
        probeResultText: "The two squares are red and blue.",
        probeResultOk: true,
      });
    });

    it("reports a failed probe result with probeResultOk:false", () => {
      const dom = fakeVisionPaneDom({ probeResultText: { ok: false, text: "The recognizer timed out." } });
      const facade = buildFacade(dom);
      const state = facade.visionPaneState();
      expect(state.probeResultText).toBe("The recognizer timed out.");
      expect(state.probeResultOk).toBe(false);
    });

    it("reads turnOffDisabled as null when the fallback is off (no turn-off control rendered at all)", () => {
      const dom = fakeVisionPaneDom({ turnOffPhase: "off" });
      const facade = buildFacade(dom);
      expect(facade.visionPaneState().turnOffDisabled).toBeNull();
    });

    it("reads turnOffDisabled off the ARMED confirm button once the gesture is armed", () => {
      const dom = fakeVisionPaneDom({ turnOffPhase: "armed", turnOffDisabled: true });
      const facade = buildFacade(dom);
      expect(facade.visionPaneState().turnOffDisabled).toBe(true);
    });
  });

  describe("visionSelectConnection", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.visionSelectConnection("conn-1")).resolves.toEqual({
        ok: false,
        reason: "pane_not_mounted",
      });
    });

    it("refuses option_not_present for an id naming no option, or a disabled (OAuth) one", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionSelectConnection("no-such-id")).resolves.toEqual({
        ok: false,
        reason: "option_not_present",
      });
      await expect(facade.visionSelectConnection("conn-2")).resolves.toEqual({
        ok: false,
        reason: "option_not_present",
      });
    });

    it("picks a real selectable connection and reports ok:true", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionSelectConnection("conn-1")).resolves.toEqual({ ok: true });
      expect(facade.visionPaneState().selectedConnectionId).toBe("conn-1");
    });

    it("reports did_not_select when the pick is delivered but never commits", async () => {
      const dom = fakeVisionPaneDom({ selectConnectionCommits: false });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.visionSelectConnection("conn-1"), 500)).resolves.toEqual({
        ok: false,
        reason: "did_not_select",
      });
    });
  });

  describe("visionSetModel", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.visionSetModel("glm-5.3-flash")).resolves.toEqual({
        ok: false,
        reason: "pane_not_mounted",
      });
    });

    it("refuses field_not_present when the field is missing/disabled", async () => {
      const dom = fakeVisionPaneDom({ setModelResult: false });
      const facade = buildFacade(dom);
      await expect(facade.visionSetModel("glm-5.3-flash")).resolves.toEqual({
        ok: false,
        reason: "field_not_present",
      });
    });

    it("types a real value and reports ok:true", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionSetModel("glm-5.3-flash")).resolves.toEqual({ ok: true });
      expect(facade.visionPaneState().modelValue).toBe("glm-5.3-flash");
    });

    it("reports did_not_commit when the keystroke is delivered but never commits", async () => {
      const dom = fakeVisionPaneDom({ setModelCommits: false });
      const facade = buildFacade(dom);
      await expect(atDeadline(() => facade.visionSetModel("glm-5.3-flash"), 500)).resolves.toEqual({
        ok: false,
        reason: "did_not_commit",
      });
    });
  });

  describe("visionSave", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.visionSave()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses save_not_present when the button isn't rendered", async () => {
      const dom = fakeVisionPaneDom({ saveButtonPresent: false });
      const facade = buildFacade(dom);
      await expect(facade.visionSave()).resolves.toEqual({ ok: false, reason: "save_not_present" });
    });

    it("refuses save_disabled without ever clicking", async () => {
      const dom = fakeVisionPaneDom({ saveDisabled: true });
      const facade = buildFacade(dom);
      await expect(facade.visionSave()).resolves.toEqual({ ok: false, reason: "save_disabled" });
      expect(dom.clickSave).not.toHaveBeenCalled();
    });

    it("clicks Save and reports ok:true once the round trip settles", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionSave()).resolves.toEqual({ ok: true });
      expect(dom.clickSave).toHaveBeenCalledTimes(1);
    });

    it("reports did_not_start when the click never visibly begins anything", async () => {
      const dom = fakeVisionPaneDom({ saveBehavior: "never_start" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionSave())).resolves.toEqual({
        ok: false,
        reason: "did_not_start",
      });
    });

    it("reports did_not_settle when the round trip never finishes", async () => {
      const dom = fakeVisionPaneDom({ saveBehavior: "never_settle" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionSave())).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
    });
  });

  describe("visionProbe", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.visionProbe()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses probe_not_present when the button isn't rendered", async () => {
      const dom = fakeVisionPaneDom({ probeButtonPresent: false });
      const facade = buildFacade(dom);
      await expect(facade.visionProbe()).resolves.toEqual({ ok: false, reason: "probe_not_present" });
    });

    it("refuses probe_disabled without ever clicking", async () => {
      const dom = fakeVisionPaneDom({ probeDisabled: true });
      const facade = buildFacade(dom);
      await expect(facade.visionProbe()).resolves.toEqual({ ok: false, reason: "probe_disabled" });
      expect(dom.clickProbe).not.toHaveBeenCalled();
    });

    it("clicks Probe and reports ok:true once the real network round trip settles", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionProbe()).resolves.toEqual({ ok: true });
      expect(dom.clickProbe).toHaveBeenCalledTimes(1);
    });

    it("reports did_not_start when the click never visibly begins anything", async () => {
      const dom = fakeVisionPaneDom({ probeBehavior: "never_start" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionProbe())).resolves.toEqual({
        ok: false,
        reason: "did_not_start",
      });
    });

    it("reports did_not_settle when the network round trip never finishes (its own 65s ceiling, not the file's other deadlines)", async () => {
      const dom = fakeVisionPaneDom({ probeBehavior: "never_settle" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionProbe())).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
    });
  });

  describe("visionTurnOff", () => {
    it("refuses when the pane isn't mounted", async () => {
      const dom = fakeVisionPaneDom({ mounted: false });
      const facade = buildFacade(dom);
      await expect(facade.visionTurnOff()).resolves.toEqual({ ok: false, reason: "pane_not_mounted" });
    });

    it("refuses turnoff_not_present when the fallback is already off", async () => {
      const dom = fakeVisionPaneDom({ turnOffPhase: "off" });
      const facade = buildFacade(dom);
      await expect(facade.visionTurnOff()).resolves.toEqual({ ok: false, reason: "turnoff_not_present" });
    });

    it("refuses turnoff_disabled without ever clicking, when the unarmed button is disabled", async () => {
      const dom = fakeVisionPaneDom({ turnOffDisabled: true });
      const facade = buildFacade(dom);
      await expect(facade.visionTurnOff()).resolves.toEqual({ ok: false, reason: "turnoff_disabled" });
      expect(dom.clickTurnOff).not.toHaveBeenCalled();
    });

    it("arms, confirms, and reports ok:true once the real recognizerSet round trip settles", async () => {
      const dom = fakeVisionPaneDom();
      const facade = buildFacade(dom);
      await expect(facade.visionTurnOff()).resolves.toEqual({ ok: true });
      expect(dom.clickTurnOff).toHaveBeenCalledTimes(1);
      expect(dom.clickTurnOffConfirm).toHaveBeenCalledTimes(1);
    });

    it("confirms directly without re-arming when the gesture is already armed", async () => {
      const dom = fakeVisionPaneDom({ turnOffPhase: "armed" });
      const facade = buildFacade(dom);
      await expect(facade.visionTurnOff()).resolves.toEqual({ ok: true });
      expect(dom.clickTurnOff).not.toHaveBeenCalled();
      expect(dom.clickTurnOffConfirm).toHaveBeenCalledTimes(1);
    });

    it("reports did_not_arm when the arming click never produces the confirm button", async () => {
      const dom = fakeVisionPaneDom({ armBehavior: "never_arms" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionTurnOff())).resolves.toEqual({
        ok: false,
        reason: "did_not_arm",
      });
      expect(dom.clickTurnOffConfirm).not.toHaveBeenCalled();
    });

    it("reports did_not_settle when the confirm round trip never actually turns the fallback off", async () => {
      const dom = fakeVisionPaneDom({ turnOffPhase: "armed", confirmBehavior: "never_settles" });
      const facade = buildFacade(dom);
      await expect(withElapsedClock(() => facade.visionTurnOff())).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
    });
  });
});

describe("automation facade — settings geometry probe (S5, defect 1)", () => {
  /** Wires ONLY the geometry slot; positions 4-30 keep their own lazy real defaults, same posture as the Profile block's `buildFacade`. */
  function buildFacade(settingsLayoutDom: SettingsLayoutDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      // positions 4-29: transcript/todo/start/pill/settings-store/settings/
      // ctx/agent-card/mcp/skills/subagents/profile/slash/shortcuts/lsp/hooks/
      // block/try-again/provider/codex/chip/import/trust-dialog/
      // trusted-binaries/child-layout/sidebar
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      undefined, undefined, undefined, undefined,

      settingsLayoutDom,
    );
  }

  /** The post-fix layout: the scroll port spans the settings content column, and only its inner wrapper keeps the 46rem cap. */
  function fixedLayoutDom(overrides: Partial<SettingsLayoutDom> = {}): SettingsLayoutDom {
    return {
      activePane: () => "profile",
      windowInnerWidth: () => 1440,
      windowInnerHeight: () => 900,
      containerRect: () => ({ left: 220, right: 1432, width: 1212 }),
      paneRect: () => ({ left: 220, right: 1432, width: 1212, scrollHeight: 2400, clientHeight: 820 }),
      contentRect: () => ({ left: 220, right: 956, width: 736 }),
      headerRect: () => ({ left: 220, right: 956, width: 736 }),
      ...overrides,
    };
  }

  it("reads the empty shape when Settings is closed — a valid reading, not an error", () => {
    const facade = buildFacade(
      fixedLayoutDom({
        activePane: () => null,
        containerRect: () => null,
        paneRect: () => null,
        contentRect: () => null,
        headerRect: () => null,
      }),
    );
    expect(facade.settingsLayoutState()).toEqual({
      mounted: false,
      activePane: null,
      windowInnerWidth: 1440,
      windowInnerHeight: 900,
      container: null,
      pane: null,
      content: null,
      header: null,
      scrollbarGap: null,
    });
  });

  it("reports scrollbarGap 0 on the fixed layout: the scroll port reaches the container edge while the content column stays capped at 46rem", () => {
    const state = buildFacade(fixedLayoutDom()).settingsLayoutState();
    expect(state.scrollbarGap).toBe(0);
    expect(state.content?.width).toBe(736);
    expect(state.pane).toEqual({ left: 220, right: 1432, width: 1212, scrollHeight: 2400, clientHeight: 820, scrollable: true });
  });

  it("reports the defect as a number: with `max-width` still on the scroll port, the gap is the dead space to its right", () => {
    // The pre-fix shape — `.settings-pane` itself capped at 46rem, no inner
    // wrapper at all — is exactly what defect 1 describes.
    const state = buildFacade(
      fixedLayoutDom({
        paneRect: () => ({ left: 220, right: 956, width: 736, scrollHeight: 2400, clientHeight: 820 }),
        contentRect: () => null,
      }),
    ).settingsLayoutState();
    expect(state.scrollbarGap).toBe(476);
    expect(state.content).toBeNull();
  });

  it("reports `scrollable:false` when the pane does not overflow — a gap reading means nothing without a bar to misplace", () => {
    const state = buildFacade(
      fixedLayoutDom({ paneRect: () => ({ left: 220, right: 1432, width: 1212, scrollHeight: 400, clientHeight: 820 }) }),
    ).settingsLayoutState();
    expect(state.pane?.scrollable).toBe(false);
  });
});

describe("automation facade — LSP / Hooks panel probes/drivers (design/slice-P7.25-cut.md §3 W3)", () => {
  /** Builds a facade wired ONLY for the LSP/Hooks panel methods — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, lspPanelDom?: LspPanelDom, hooksPanelDom?: HooksPanelDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      lspPanelDom,
      hooksPanelDom,
    );
  }

  describe("lspPanelState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const lspPanelDom: LspPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, lspPanelDom);
      expect(facade.lspPanelState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("reports open:false with empty defaults when the panel isn't in the DOM (toggled closed)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const lspPanelDom: LspPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, lspPanelDom);
      expect(facade.lspPanelState(tabId)).toEqual({ ok: true, open: false, counts: null, servers: [] });
    });

    it("reports open:true + spreads counts/servers when the panel is mounted", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const lspPanelDom: LspPanelDom = {
        panel: () => ({ counts: "1 ready · 1 crashed", servers: [{ name: "fake", state: "ready" }, { name: "other", state: "crashed" }] }),
        toggle: vi.fn(),
      };
      const facade = buildFacade(registry, tabsStore, lspPanelDom);
      expect(facade.lspPanelState(tabId)).toEqual({
        ok: true,
        open: true,
        counts: "1 ready · 1 crashed",
        servers: [
          { name: "fake", state: "ready" },
          { name: "other", state: "crashed" },
        ],
      });
    });
  });

  describe("lspPanelToggle", () => {
    it("refuses a tabId that isn't the active tab, touching no DOM click", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const lspPanelDom: LspPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, lspPanelDom);
      expect(facade.lspPanelToggle(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
      expect(lspPanelDom.toggle).not.toHaveBeenCalled();
    });

    it("clicks the real SessionHeader toggle button via lspPanelDom.toggle()", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const lspPanelDom: LspPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, lspPanelDom);
      expect(facade.lspPanelToggle(tabId)).toEqual({ ok: true });
      expect(lspPanelDom.toggle).toHaveBeenCalledTimes(1);
    });
  });

  describe("hooksPanelState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const hooksPanelDom: HooksPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("reports open:false with empty defaults when the panel isn't in the DOM (toggled closed)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const hooksPanelDom: HooksPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelState(tabId)).toEqual({ ok: true, open: false, configError: null, groups: [] });
    });

    it("reports open:true + spreads configError/groups when the panel is mounted", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const hooksPanelDom: HooksPanelDom = {
        panel: () => ({ configError: null, groups: [{ event: "PostToolUse", count: 2 }] }),
        toggle: vi.fn(),
      };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelState(tabId)).toEqual({
        ok: true,
        open: true,
        configError: null,
        groups: [{ event: "PostToolUse", count: 2 }],
      });
    });

    it("reports the configError alert text when the config is malformed", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const hooksPanelDom: HooksPanelDom = {
        panel: () => ({ configError: "Invalid hook config /ws/.anycode/config.json", groups: [] }),
        toggle: vi.fn(),
      };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelState(tabId)).toEqual({
        ok: true,
        open: true,
        configError: "Invalid hook config /ws/.anycode/config.json",
        groups: [],
      });
    });
  });

  describe("hooksPanelToggle", () => {
    it("refuses a tabId that isn't the active tab, touching no DOM click", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const hooksPanelDom: HooksPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelToggle(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
      expect(hooksPanelDom.toggle).not.toHaveBeenCalled();
    });

    it("clicks the real SessionHeader toggle button via hooksPanelDom.toggle()", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const hooksPanelDom: HooksPanelDom = { panel: () => null, toggle: vi.fn() };
      const facade = buildFacade(registry, tabsStore, undefined, hooksPanelDom);
      expect(facade.hooksPanelToggle(tabId)).toEqual({ ok: true });
      expect(hooksPanelDom.toggle).toHaveBeenCalledTimes(1);
    });
  });
});

function checkpointMeta(overrides: Partial<WireCheckpointMeta> = {}): WireCheckpointMeta {
  return { id: "cp-1", label: "Write file A", createdAt: 1000, reason: "auto", ...overrides };
}

describe("automation facade — checkpoint timeline / rewind probes+driver (design slice-P7.26-R2-ratification.md §1 W3)", () => {
  /** Builds a facade wired ONLY for the checkpoint/rewind methods — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(
    registry: TabRegistry,
    tabsStore: TabsStoreApi,
    transcriptBlockDom?: TranscriptBlockDom,
    dom?: TranscriptDom,
  ) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      dom,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      transcriptBlockDom,
    );
  }

  describe("checkpointPanelState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const facade = buildFacade(registry, tabsStore);
      await expect(facade.checkpointPanelState(tabId)).resolves.toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("sends checkpoint_list_request over the tab's port and returns the store's list once it lands (no DOM panel anymore)", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      // The host's checkpoint_list reply replaces the store's array. The fake
      // port records sends; answer the request by emitting the reply.
      const requestSeen = new Promise<void>((resolve) => {
        const check = (): void => {
          if (port.sent.some((m) => (m as { type: string }).type === "checkpoint_list_request")) {
            resolve();
          } else {
            queueMicrotask(check);
          }
        };
        check();
      });
      void requestSeen.then(() =>
        port.emit({
          type: "checkpoint_list",
          checkpoints: [checkpointMeta({ id: "cp-1", label: "Write file A", createdAt: Date.now() - 120_000 })],
        }),
      );
      const facade = buildFacade(registry, tabsStore);
      const result = await facade.checkpointPanelState(tabId);
      expect(result).toEqual({
        ok: true,
        visible: true,
        items: [{ id: "cp-1", label: "Write file A", age: "2m", reason: "Auto" }],
      });
    });

    it("returns the store's newest-first rows with the same human reason text the old panel showed", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const requestSeen2 = new Promise<void>((resolve) => {
        const check = (): void => {
          if (port.sent.some((m) => (m as { type: string }).type === "checkpoint_list_request")) {
            resolve();
          } else {
            queueMicrotask(check);
          }
        };
        check();
      });
      void requestSeen2.then(() =>
        port.emit({
          type: "checkpoint_list",
          checkpoints: [
            checkpointMeta({ id: "cp-old", label: "Write file A", createdAt: Date.now() - 3_600_000 }),
            checkpointMeta({ id: "cp-new", label: "Write file B", createdAt: Date.now() - 60_000, reason: "pre-rewind" }),
          ],
        }),
      );
      const facade = buildFacade(registry, tabsStore);
      const result = await facade.checkpointPanelState(tabId);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.items.map((item) => item.id)).toEqual(["cp-new", "cp-old"]);
      expect(result.items.map((item) => item.reason)).toEqual(["Pre-rewind", "Auto"]);
      expect(result.items.map((item) => item.age)).toEqual(["1m", "1h"]);
    });

    it("an identical-content resend still settles (the store replaces the array wholesale — identity, not content, is the edge)", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const reply = (): void =>
        port.emit({
          type: "checkpoint_list",
          checkpoints: [checkpointMeta({ id: "cp-1", label: "Write file A" })],
        });
      const requestSeen3 = new Promise<void>((resolve) => {
        const check = (): void => {
          if (port.sent.some((m) => (m as { type: string }).type === "checkpoint_list_request")) {
            resolve();
          } else {
            queueMicrotask(check);
          }
        };
        check();
      });
      void requestSeen3.then(reply);
      const facade = buildFacade(registry, tabsStore);
      const first = await facade.checkpointPanelState(tabId);
      expect(first).toEqual({
        ok: true,
        visible: true,
        items: [{ id: "cp-1", label: "Write file A", age: expect.any(String), reason: "Auto" }],
      });
      const second = await facade.checkpointPanelState(tabId);
      expect(second).toEqual({
        ok: true,
        visible: true,
        items: [{ id: "cp-1", label: "Write file A", age: expect.any(String), reason: "Auto" }],
      });
    });
  });

  describe("rewindState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const facade = buildFacade(registry, tabsStore, undefined, { container: () => null, jumpButtonVisible: () => false });
      expect(facade.rewindState(tabId)).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("refuses when no transcript element is mounted (no_transcript)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = buildFacade(registry, tabsStore, undefined, { container: () => null, jumpButtonVisible: () => false });
      expect(facade.rewindState(tabId)).toEqual({ ok: false, reason: "no_transcript" });
    });

    it("reports lastResult:null + the live block count before any rewind_result has landed", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const transcriptDom: TranscriptDom = {
        container: () => ({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
        jumpButtonVisible: () => false,
      };
      const transcriptBlockDom: TranscriptBlockDom = { count: () => 3 };
      const facade = buildFacade(registry, tabsStore, transcriptBlockDom, transcriptDom);
      expect(facade.rewindState(tabId)).toEqual({ ok: true, lastResult: null, transcriptBlockCount: 3 });
    });

    it("reports the last rewind_result's fields + the (now-shrunk) block count once one has landed", () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({
        type: "rewind_result",
        requestId: "r1",
        ok: true,
        conversationRestored: true,
        restoredPaths: 2,
        safetyCheckpointId: "cp-safety-1",
      });
      const transcriptDom: TranscriptDom = {
        container: () => ({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
        jumpButtonVisible: () => false,
      };
      const transcriptBlockDom: TranscriptBlockDom = { count: () => 1 };
      const facade = buildFacade(registry, tabsStore, transcriptBlockDom, transcriptDom);
      expect(facade.rewindState(tabId)).toEqual({
        ok: true,
        lastResult: { ok: true, reason: null, conversationRestored: true, restoredPaths: 2, safetyId: "cp-safety-1" },
        transcriptBlockCount: 1,
      });
    });
  });

  describe("checkpointRewind", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), sending nothing", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const facade = buildFacade(registry, tabsStore);
      await expect(facade.checkpointRewind(tabId, { scope: "both" })).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
    });

    it("refuses with checkpoint_not_specified when neither checkpointId nor index is given", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const facade = buildFacade(registry, tabsStore);
      await expect(facade.checkpointRewind(tabId, { scope: "both" })).resolves.toEqual({ ok: false, reason: "checkpoint_not_specified" });
      expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
    });

    it("refuses with checkpoint_not_found when index is out of range against the current list", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({ type: "checkpoint_list", checkpoints: [checkpointMeta()] });
      const facade = buildFacade(registry, tabsStore);
      await expect(facade.checkpointRewind(tabId, { index: 1, scope: "both" })).resolves.toEqual({
        ok: false,
        reason: "checkpoint_not_found",
      });
      expect(port.sent).toEqual([{ type: "ui_ready", orchestrationProtocol: 1 }]);
    });

    it("resolves index 0 to the NEWEST checkpoint (newest-first order), sends the matching rewind_request, and returns rewindState once the reply lands", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      port.emit({
        type: "checkpoint_list",
        checkpoints: [checkpointMeta({ id: "older", createdAt: 1000 }), checkpointMeta({ id: "newer", createdAt: 2000 })],
      });
      const transcriptDom: TranscriptDom = {
        container: () => ({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
        jumpButtonVisible: () => false,
      };
      const transcriptBlockDom: TranscriptBlockDom = { count: () => 0 };
      const facade = buildFacade(registry, tabsStore, transcriptBlockDom, transcriptDom);

      const resultPromise = facade.checkpointRewind(tabId, { index: 0, scope: "both" });
      // The facade generates+sends its own requestId synchronously before its
      // first `await` (waitUntil) — port.sent already carries it here. The
      // emitted rewind_result MUST carry that exact id (W3-FIX: correlation
      // by requestId, not "any change to the slot") for the settle poll to
      // ever resolve.
      const sentRequestId = (port.sent.at(-1) as { requestId: string }).requestId;
      // Simulate the host's async reply landing (a real round-trip: safety
      // checkpoint write + file restore, design §2.6) before the settle poll
      // exhausts its deadline.
      queueMicrotask(() =>
        port.emit({ type: "rewind_result", requestId: sentRequestId, ok: true, conversationRestored: true, restoredPaths: 0, safetyCheckpointId: "safety-1" }),
      );
      await expect(resultPromise).resolves.toEqual({
        ok: true,
        reason: null,
        lastResult: { ok: true, reason: null, conversationRestored: true, restoredPaths: 0, safetyId: "safety-1" },
        transcriptBlockCount: 0,
      });
      expect(port.sent).toEqual([
        { type: "ui_ready", orchestrationProtocol: 1 },
        { type: "rewind_request", requestId: sentRequestId, checkpointId: "newer", scope: "both" },
      ]);
    });

    it("sends the exact checkpointId when given explicitly, ignoring the current list entirely", async () => {
      const { registry, tabsStore, tabId, port } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const transcriptDom: TranscriptDom = {
        container: () => ({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
        jumpButtonVisible: () => false,
      };
      const transcriptBlockDom: TranscriptBlockDom = { count: () => 0 };
      const facade = buildFacade(registry, tabsStore, transcriptBlockDom, transcriptDom);

      const resultPromise = facade.checkpointRewind(tabId, { checkpointId: "explicit-id", scope: "files" });
      const sentRequestId = (port.sent.at(-1) as { requestId: string }).requestId;
      queueMicrotask(() =>
        port.emit({ type: "rewind_result", requestId: sentRequestId, ok: false, reason: "checkpoint not found", conversationRestored: false, restoredPaths: null }),
      );
      // W3-FIX (codex #1): a rejected rewind must surface the HOST's real
      // ok:false/reason at the top level — the pre-fix facade returned a
      // false ok:true here (it merely proved the probe itself read fine).
      await expect(resultPromise).resolves.toEqual({
        ok: false,
        reason: "checkpoint not found",
        lastResult: { ok: false, reason: "checkpoint not found", conversationRestored: false, restoredPaths: null, safetyId: null },
        transcriptBlockCount: 0,
      });
      expect(port.sent).toEqual([
        { type: "ui_ready", orchestrationProtocol: 1 },
        { type: "rewind_request", requestId: sentRequestId, checkpointId: "explicit-id", scope: "files" },
      ]);
    });
  });
});

describe("automation facade — tryAgainButtonState/tryAgainButtonClick (W8-FIX #2)", () => {
  /** Builds a facade wired ONLY for the try-again-button methods — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, tryAgainButtonDom?: TryAgainButtonDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      tryAgainButtonDom,
    );
  }

  describe("tryAgainButtonState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonState(tabId, "loop_end:t1")).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("rejects an unknown tabId (unknown_tab)", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonState("ghost", "loop_end:t1")).toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("reports the empty default shape (not an error) when the block isn't rendered yet", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonState(tabId, "loop_end:t1")).toEqual({
        ok: true,
        count: 0,
        visible: false,
        enabled: false,
      });
    });

    it("queries tryAgainButtonDom.state with the EXACT tabId + blockId requested", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const seen: Array<[string, string]> = [];
      const tryAgainButtonDom: TryAgainButtonDom = {
        state: (t, id) => {
          seen.push([t, id]);
          return null;
        },
        click: vi.fn(() => false),
      };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      facade.tryAgainButtonState(tabId, "loop_end:t42");
      expect(seen).toEqual([[tabId, "loop_end:t42"]]);
    });

    it("spreads a found button's count/visible/enabled verbatim — count>1 rides through uncollapsed, since more than one button is itself the defect this probe exists to catch", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const tryAgainButtonDom: TryAgainButtonDom = {
        state: () => ({ count: 2, visible: true, enabled: true }),
        click: vi.fn(() => false),
      };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonState(tabId, "loop_end:t1")).toEqual({
        ok: true,
        count: 2,
        visible: true,
        enabled: true,
      });
    });
  });

  describe("tryAgainButtonClick", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM click", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => true) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonClick(tabId, "loop_end:t1")).toEqual({ ok: false, reason: "tab_not_active" });
      expect(tryAgainButtonDom.click).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab), touching no DOM click", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => true) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonClick("ghost", "loop_end:t1")).toEqual({ ok: false, reason: "unknown_tab" });
      expect(tryAgainButtonDom.click).not.toHaveBeenCalled();
    });

    it("fires a REAL click via tryAgainButtonDom.click() with the exact tabId + blockId, returning {ok:true}", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const seen: Array<[string, string]> = [];
      const tryAgainButtonDom: TryAgainButtonDom = {
        state: () => null,
        click: (t, id) => {
          seen.push([t, id]);
          return true;
        },
      };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonClick(tabId, "loop_end:t42")).toEqual({ ok: true });
      expect(seen).toEqual([[tabId, "loop_end:t42"]]);
    });

    it("returns {ok:false, reason:'not_present'} when nothing was there to click (missing or ambiguous button)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const tryAgainButtonDom: TryAgainButtonDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);
      expect(facade.tryAgainButtonClick(tabId, "loop_end:t1")).toEqual({ ok: false, reason: "not_present" });
    });

    // PIN (finding 1 §(b)): a click DELIVERED
    // to the real button (tryAgainButtonDom.click returns true, same as
    // "fires a REAL click..." above) can still be refused by dispatchTryAgain's
    // entry gate (W3-FIX) — the facade still reports {ok:true} because
    // the click itself was delivered; the refusal shows up in the STORE
    // (retryOffer stays armed, a retry_blocked notice is raised), not in this
    // return value. Kill-proof: this {ok:true} assert would flip red against a
    // future "make the driver outcome-aware" change (finding 1's rejected
    // alternative), and the offer/notice asserts flip red against a rollback of
    // the App.tsx entry gate itself.
    it("a click delivered against the W3-FIX entry gate still returns {ok:true} (click delivered, not outcome) — the refusal shows up as an armed offer + retry_blocked notice in the store", () => {
      const { registry, tabsStore, port, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const store = registry.getStore(tabId)!;
      const image = { name: "shot.png", sizeBytes: 42, attachment: { mediaType: "image/png" as const, data: "AA==" } };

      port.emit({ type: "turn_started", requestId: "req-1", turnId: "t1" });
      store.getState().recordSentMessage("look at this", [image]);
      port.emit({
        type: "agent_event",
        turnId: "t1",
        event: {
          type: "error",
          error: { name: "AI_APICallError", message: "Cannot connect to API: Connect Timeout Error" },
          retry: { attemptsMade: 3, maxAttempts: 3, retryable: true, hadModelOutput: false, code: "connect_timeout" },
        },
      });
      port.emit({ type: "agent_event", turnId: "t1", event: { type: "loop_end", reason: "error", turns: 1 } });
      port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", imageInput: false });

      const tryAgainButtonDom: TryAgainButtonDom = {
        state: () => null,
        // As the real onClick handler does (App.tsx's handleTryAgain): fire
        // dispatchTryAgain on the tab's own store through registry.sendToTab.
        click: (t) => {
          dispatchTryAgain(store, (msg) => registry.sendToTab(t, msg));
          return true;
        },
      };
      const facade = buildFacade(registry, tabsStore, tryAgainButtonDom);

      const result = facade.tryAgainButtonClick(tabId, "loop_end:t1");

      expect(result).toEqual({ ok: true });
      expect(store.getState().retry).toMatchObject({ text: "look at this", images: [image] });
      expect(store.getState().notice?.kind).toBe("retry_blocked");
    });
  });
});

describe("automation facade — workflowStepsState/workflowStepClick (slice S4)", () => {
  /** Builds a facade wired ONLY for the workflow-steps methods — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(registry: TabRegistry, tabsStore: TabsStoreApi, workflowStepsDom?: WorkflowStepsDom) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      undefined, // 28 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      workflowStepsDom, // 33
    );
  }

  describe("workflowStepsState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState(tabId, "call-1")).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("rejects an unknown tabId (unknown_tab)", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState("ghost", "call-1")).toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("reports the empty default shape (not an error) when no card with this toolCallId is rendered yet", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState(tabId, "call-1")).toEqual({ ok: true, rows: [], activityRows: [], failure: null });
    });

    it("queries workflowStepsDom.state with the EXACT tabId + toolCallId requested", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const seen: Array<[string, string]> = [];
      const workflowStepsDom: WorkflowStepsDom = {
        state: (t, id) => {
          seen.push([t, id]);
          return null;
        },
        click: vi.fn(() => false),
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      facade.workflowStepsState(tabId, "call-42");
      expect(seen).toEqual([[tabId, "call-42"]]);
    });

    it("spreads a found card's rows/activityRows/failure verbatim, in the rendered order", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const domState: WorkflowStepsDomState = {
        rows: [
          { stepId: "step-1", selected: false, meta: "Not started" },
          { stepId: "step-2", selected: true, meta: "Error · not launched" },
        ],
        activityRows: ["step-2: wrote file.ts"],
        // the selected step's rendered failure block, verbatim.
        failure: { kind: "Error", text: "boom" },
      };
      const workflowStepsDom: WorkflowStepsDom = { state: () => domState, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState(tabId, "call-1")).toEqual({
        ok: true,
        rows: [
          { stepId: "step-1", selected: false, meta: "Not started" },
          { stepId: "step-2", selected: true, meta: "Error · not launched" },
        ],
        activityRows: ["step-2: wrote file.ts"],
        failure: { kind: "Error", text: "boom" },
      });
    });

    it("reports a null failure when the found card has no selected-step failure record", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const domState: WorkflowStepsDomState = { rows: [], activityRows: [], failure: null };
      const workflowStepsDom: WorkflowStepsDom = { state: () => domState, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState(tabId, "call-1")).toEqual({ ok: true, rows: [], activityRows: [], failure: null });
    });

    // §10 finding 2: without `meta` on the row, a live smoke could
    // only tell "0.0s" apart from "not launched" by screenshot. This pins
    // the rendered `.workflow-step-meta` text riding through the probe
    // machine-readably instead.
    it("carries the rendered .workflow-step-meta text on each row", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const domState: WorkflowStepsDomState = {
        rows: [{ stepId: "step-1", selected: false, meta: "Error · not launched" }],
        activityRows: [],
        failure: null,
      };
      const workflowStepsDom: WorkflowStepsDom = { state: () => domState, click: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      expect(facade.workflowStepsState(tabId, "call-1")).toEqual({
        ok: true,
        rows: [{ stepId: "step-1", selected: false, meta: "Error · not launched" }],
        activityRows: [],
        failure: null,
      });
    });
  });

  describe("workflowStepClick", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM click", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click: vi.fn(() => true) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-1")).resolves.toEqual({
        ok: false,
        reason: "tab_not_active",
      });
      expect(workflowStepsDom.click).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab), touching no DOM click", async () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click: vi.fn(() => true) };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick("ghost", "call-1", "step-1")).resolves.toEqual({
        ok: false,
        reason: "unknown_tab",
      });
      expect(workflowStepsDom.click).not.toHaveBeenCalled();
    });

    it("returns {ok:false, reason:'not_present'} without clicking when no card is rendered at all", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const click = vi.fn(() => true);
      const workflowStepsDom: WorkflowStepsDom = { state: () => null, click };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-1")).resolves.toEqual({
        ok: false,
        reason: "not_present",
      });
      expect(click).not.toHaveBeenCalled();
    });

    it("returns {ok:false, reason:'not_present'} without clicking when the requested stepId isn't among the rendered rows", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const click = vi.fn(() => true);
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: [{ stepId: "step-1", selected: false, meta: "Not started" }], activityRows: [], failure: null }),
        click,
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-ghost")).resolves.toEqual({
        ok: false,
        reason: "not_present",
      });
      expect(click).not.toHaveBeenCalled();
    });

    it("returns {ok:false, reason:'not_present'} when the DOM click itself refuses (e.g. an ambiguous match), even though the row read as present", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: [{ stepId: "step-1", selected: false, meta: "Not started" }], activityRows: [], failure: null }),
        click: vi.fn(() => false),
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-1")).resolves.toEqual({
        ok: false,
        reason: "not_present",
      });
    });

    // PIN: with two rows present, the click MUST land on the one whose
    // stepId was requested, not the first row in DOM order — a facade bug
    // that clicked row[0] regardless of the requested stepId would still
    // pass every guard test above (both rows are "present"), so this test
    // exists specifically to catch that class of defect.
    it("clicks the exact button whose stepId was requested, not the first row in DOM order", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const rows = [
        { stepId: "step-1", selected: false, meta: "Not started" },
        { stepId: "step-2", selected: false, meta: "Not started" },
      ];
      const seen: Array<[string, string, string]> = [];
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: rows.map((r) => ({ ...r })), activityRows: [], failure: null }),
        click: (t, id, stepId) => {
          seen.push([t, id, stepId]);
          const row = rows.find((r) => r.stepId === stepId);
          if (!row) return false;
          row.selected = !row.selected;
          return true;
        },
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-2")).resolves.toEqual({ ok: true });
      expect(seen).toEqual([[tabId, "call-1", "step-2"]]);
      expect(rows).toEqual([
        { stepId: "step-1", selected: false, meta: "Not started" },
        { stepId: "step-2", selected: true, meta: "Not started" },
      ]);
    });

    it("clicks the toggle and succeeds once the row reports selected:true only after a tick (same commit-race guard as agentCardExpand)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let selected = false;
      const click = vi.fn(() => {
        setTimeout(() => {
          selected = true;
        }, 0);
        return true;
      });
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: [{ stepId: "step-1", selected, meta: "Not started" }], activityRows: [], failure: null }),
        click,
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-1")).resolves.toEqual({ ok: true });
      expect(click).toHaveBeenCalledTimes(1);
    });

    it("re-clicking an already-selected step also settles to {ok:true} once selected flips back to false (toggleWorkflowStepSelection clears, it doesn't just set)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let selected = true;
      const click = vi.fn(() => {
        setTimeout(() => {
          selected = false;
        }, 0);
        return true;
      });
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: [{ stepId: "step-1", selected, meta: "Not started" }], activityRows: [], failure: null }),
        click,
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(facade.workflowStepClick(tabId, "call-1", "step-1")).resolves.toEqual({ ok: true });
    });

    it("refuses with did_not_settle when the click never flips selected, bounded by the commit-poll deadline", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const click = vi.fn(() => true);
      const workflowStepsDom: WorkflowStepsDom = {
        state: () => ({ rows: [{ stepId: "step-1", selected: false, meta: "Not started" }], activityRows: [], failure: null }),
        click,
      };
      const facade = buildFacade(registry, tabsStore, workflowStepsDom);
      await expect(atDeadline(() => facade.workflowStepClick(tabId, "call-1", "step-1"), 500)).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
      expect(click).toHaveBeenCalledTimes(1);
    });
  });
});

describe("automation facade — workflowMapState/workflowMapToggle/workflowTicksState/agentCardCollapse", () => {
  /** Builds a facade wired for the workflow map/ticks + agent-card-collapse methods (params 38-39, plus agentCardDom at 11 for the collapse twin) — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(
    registry: TabRegistry,
    tabsStore: TabsStoreApi,
    workflowMapDom?: WorkflowMapDom,
    workflowTicksDom?: WorkflowTicksDom,
    agentCardDom?: AgentCardDom,
  ) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      agentCardDom, // 11 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      undefined, // 28 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      undefined, // 32 workflowStepsDom
      undefined, // 33 visionPaneDom
      undefined, // 34 replayStore
      undefined, // 35 replayTimer
      undefined, // 36 childCloseDom
      undefined, // 37 childSplitDom
      workflowMapDom, // 39
      workflowTicksDom, // 40
    );
  }

  describe("workflowMapState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      expect(facade.workflowMapState(tabId, "call-1")).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("rejects an unknown tabId (unknown_tab)", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      expect(facade.workflowMapState("ghost", "call-1")).toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("reports the empty default shape (not an error) when no card with this toolCallId is rendered yet", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      expect(facade.workflowMapState(tabId, "call-1")).toEqual({ ok: true, togglePresent: false, open: false, nodes: [], edges: [] });
    });

    it("queries workflowMapDom.state with the EXACT tabId + toolCallId requested", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const seen: Array<[string, string]> = [];
      const workflowMapDom: WorkflowMapDom = {
        state: (t, id) => {
          seen.push([t, id]);
          return null;
        },
        clickToggle: vi.fn(() => false),
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      facade.workflowMapState(tabId, "call-42");
      expect(seen).toEqual([[tabId, "call-42"]]);
    });

    it("spreads a populated map state verbatim — nodes, edges, toggle, open flag", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const domState: WorkflowMapDomState = {
        togglePresent: true,
        open: true,
        nodes: [
          { stepId: "fetch", kind: "running", selected: false },
          { stepId: "build", kind: "pending", selected: true },
        ],
        edges: [{ from: "fetch", to: "build" }],
      };
      const workflowMapDom: WorkflowMapDom = { state: () => domState, clickToggle: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      expect(facade.workflowMapState(tabId, "call-42")).toEqual({
        ok: true,
        togglePresent: true,
        open: true,
        nodes: [
          { stepId: "fetch", kind: "running", selected: false },
          { stepId: "build", kind: "pending", selected: true },
        ],
        edges: [{ from: "fetch", to: "build" }],
      });
    });

    it("spreads the collapsed card's honest reading verbatim (map/toggle unmount with the expanded body)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const domState: WorkflowMapDomState = { togglePresent: false, open: false, nodes: [], edges: [] };
      const workflowMapDom: WorkflowMapDom = { state: () => domState, clickToggle: vi.fn(() => false) };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      expect(facade.workflowMapState(tabId, "call-42")).toEqual({
        ok: true,
        togglePresent: false,
        open: false,
        nodes: [],
        edges: [],
      });
    });
  });

  describe("workflowMapToggle", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM click", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", true)).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab), touching no DOM click", async () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle("ghost", "call-1", true)).resolves.toEqual({ ok: false, reason: "unknown_tab" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("returns {ok:false, reason:'not_present'} without clicking when no card is rendered at all", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", true)).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("returns {ok:false, reason:'not_present'} without clicking when the toggle is absent (single-step run, or card collapsed)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: false, open: false, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", true)).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("is idempotent: {ok:true} with NO click when the map already reads open:true and target is true", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: true, open: true, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", true)).resolves.toEqual({ ok: true });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("clicks the toggle and succeeds once open flips only after a tick (same commit-race guard as workflowStepClick)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let open = true;
      const clickToggle = vi.fn(() => {
        setTimeout(() => {
          open = false;
        }, 0);
        return true;
      });
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: true, open, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", false)).resolves.toEqual({ ok: true });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });

    it("closes symmetrically: target false from an open map is the same click path", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let open = false;
      const clickToggle = vi.fn(() => {
        setTimeout(() => {
          open = true;
        }, 0);
        return true;
      });
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: true, open, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", true)).resolves.toEqual({ ok: true });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_settle when open never flips, bounded by the commit-poll deadline", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: true, open: true, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(atDeadline(() => facade.workflowMapToggle(tabId, "call-1", false), 500)).resolves.toEqual({
        ok: false,
        reason: "did_not_settle",
      });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });

    it("returns {ok:false, reason:'not_present'} when the DOM click itself refuses (absent or ambiguous toggle)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => false);
      const workflowMapDom: WorkflowMapDom = {
        state: () => ({ togglePresent: true, open: true, nodes: [], edges: [] }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, workflowMapDom);
      await expect(facade.workflowMapToggle(tabId, "call-1", false)).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });
  });

  describe("workflowTicksState", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active)", () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const workflowTicksDom: WorkflowTicksDom = { state: () => null };
      const facade = buildFacade(registry, tabsStore, undefined, workflowTicksDom);
      expect(facade.workflowTicksState(tabId, "call-1")).toEqual({ ok: false, reason: "tab_not_active" });
    });

    it("rejects an unknown tabId (unknown_tab)", () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const workflowTicksDom: WorkflowTicksDom = { state: () => null };
      const facade = buildFacade(registry, tabsStore, undefined, workflowTicksDom);
      expect(facade.workflowTicksState("ghost", "call-1")).toEqual({ ok: false, reason: "unknown_tab" });
    });

    it("reports the empty default shape (not an error) when no card with this toolCallId is rendered yet", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const workflowTicksDom: WorkflowTicksDom = { state: () => null };
      const facade = buildFacade(registry, tabsStore, undefined, workflowTicksDom);
      expect(facade.workflowTicksState(tabId, "call-1")).toEqual({ ok: true, present: false, label: "", kinds: [] });
    });

    it("spreads a populated ticks state verbatim — label + kinds in DOM (dependency) order", () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const workflowTicksDom: WorkflowTicksDom = {
        state: () => ({ present: true, label: "release-flow: 1 of 2 steps done", kinds: ["completed", "pending"] }),
      };
      const facade = buildFacade(registry, tabsStore, undefined, workflowTicksDom);
      expect(facade.workflowTicksState(tabId, "call-42")).toEqual({
        ok: true,
        present: true,
        label: "release-flow: 1 of 2 steps done",
        kinds: ["completed", "pending"],
      });
    });
  });

  describe("agentCardCollapse", () => {
    it("refuses a tabId that isn't the active tab (tab_not_active), touching no DOM click", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab("tab-a");
      registry.registerPort("tab-b", "/ws/b", asPort(new FakeMessagePort()));
      tabsStore.getState().setActiveTab("tab-b");
      const clickToggle = vi.fn(() => true);
      const agentCardDom: AgentCardDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(facade.agentCardCollapse(tabId, "call-1")).resolves.toEqual({ ok: false, reason: "tab_not_active" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("rejects an unknown tabId (unknown_tab), touching no DOM click", async () => {
      const tabsStore = createTabsStore();
      const registry = createTabRegistry(tabsStore);
      tabsStore.setState({ activeTabId: "ghost" });
      const clickToggle = vi.fn(() => true);
      const agentCardDom: AgentCardDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(facade.agentCardCollapse("ghost", "call-1")).resolves.toEqual({ ok: false, reason: "unknown_tab" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("refuses with not_present when no card with this toolCallId is rendered", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => false);
      const agentCardDom: AgentCardDom = { state: () => null, clickToggle };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(facade.agentCardCollapse(tabId, "call-1")).resolves.toEqual({ ok: false, reason: "not_present" });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("no-ops (ok:true) without clicking when the card already reads expanded:false", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const agentCardDom: AgentCardDom = {
        state: () => ({ expanded: false, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(facade.agentCardCollapse(tabId, "call-1")).resolves.toEqual({ ok: true });
      expect(clickToggle).not.toHaveBeenCalled();
    });

    it("clicks the toggle and succeeds once the card reports expanded:false only after a tick (agentCardExpand inverted)", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      let expanded = true;
      const clickToggle = vi.fn(() => {
        setTimeout(() => {
          expanded = false;
        }, 0);
        return true;
      });
      const agentCardDom: AgentCardDom = {
        state: () => ({ expanded, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(facade.agentCardCollapse(tabId, "call-1")).resolves.toEqual({ ok: true });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_collapse when expanded never flips, bounded by the commit-poll deadline", async () => {
      const { registry, tabsStore, tabId } = setupReadyTab();
      tabsStore.getState().setActiveTab(tabId);
      const clickToggle = vi.fn(() => true);
      const agentCardDom: AgentCardDom = {
        state: () => ({ expanded: true, promptCollapsed: true, feedRowCount: 0, resultRendered: false }),
        clickToggle,
      };
      const facade = buildFacade(registry, tabsStore, undefined, undefined, agentCardDom);
      await expect(atDeadline(() => facade.agentCardCollapse(tabId, "call-1"), 500)).resolves.toEqual({
        ok: false,
        reason: "did_not_collapse",
      });
      expect(clickToggle).toHaveBeenCalledTimes(1);
    });
  });
});

describe("automation facade — provider connections grid/drawer probe/driver (W12)", () => {
  /** Builds a facade wired ONLY for the provider-pane methods — registry/tabsStore are a fresh empty pair (the pane is shell-level, not tab-scoped, so neither is ever touched) and every other DOM slot keeps its own real (never-exercised) default. */
  function buildFacade(settingsStore: SettingsStoreApi, providerPaneDom: ProviderPaneDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      settingsStore,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      providerPaneDom,
    );
  }

  function settingsStoreWith(snapshot: SettingsSnapshot | null): SettingsStoreApi {
    const store = createSettingsStore();
    store.setState({ snapshot });
    return store;
  }

  function row(overrides: Partial<ProviderConnectionRowView> = {}): ProviderConnectionRowView {
    return {
      connectionId: "conn-1",
      providerName: "Z.AI",
      displayName: "Z.AI",
      model: "glm-5.2",
      statusText: "Ready",
      statusTone: "ok",
      selected: false,
      menuOpen: false,
      confirmingDelete: false,
      ...overrides,
    };
  }

  function drawerState(overrides: Partial<ProviderDrawerDomState> = {}): ProviderDrawerDomState {
    return {
      embedded: false,
      stage: "template",
      providerId: "",
      templateLocked: false,
      label: "",
      model: "",
      transport: "",
      transportOptions: ["anthropic-messages", "openai-chat-completions", "openai-responses"],
      baseUrlVisible: false,
      baseUrl: "",
      maxOutputTokens: "",
      maxOutputTokensPresets: [
        { label: "Default", selected: true },
        { label: "8192", selected: false },
        { label: "16384", selected: false },
        { label: "32768", selected: false },
        { label: "Custom", selected: false },
      ],
      authKind: "api_key",
      apiKeyEntered: false,
      credentialStatusText: null,
      oauthPending: false,
      primaryButtonLabel: "Create connection",
      primaryButtonEnabled: false,
      saveKeyEnabled: false,
      clearKeyEnabled: false,
      ...overrides,
    };
  }

  /** A fully-controllable fake `ProviderPaneDom` (same discipline as `fakeSettingsDom`): read probes are frozen at construction via `overrides`; every drive method is a spy defaulting to a successful no-op click so a test can assert exactly which real DOM action the facade would have fired. */
  function fakeProviderPaneDom(
    overrides: Partial<{
      gridMounted: boolean;
      envOverrideVisible: boolean;
      rows: ProviderConnectionRowView[];
      drawer: ProviderDrawerDomState | null;
    }> = {},
  ): ProviderPaneDom {
    return {
      gridMounted: () => overrides.gridMounted ?? true,
      envOverrideVisible: () => overrides.envOverrideVisible ?? false,
      rows: () => overrides.rows ?? [],
      clickAddTile: vi.fn<() => boolean>(() => true),
      clickTileSelect: vi.fn<(connectionId: string) => boolean>(() => true),
      clickMenuTrigger: vi.fn<(connectionId: string) => boolean>(() => true),
      clickMenuItem: vi.fn<(connectionId: string, index: number) => boolean>(() => true),
      clickConfirmDelete: vi.fn<(connectionId: string) => boolean>(() => true),
      drawer: () => overrides.drawer ?? null,
      setDrawerProvider: vi.fn<(value: string) => boolean>(() => true),
      setDrawerLabel: vi.fn<(value: string) => boolean>(() => true),
      setDrawerModel: vi.fn<(value: string) => boolean>(() => true),
      setDrawerTransport: vi.fn<(value: string) => boolean>(() => true),
      setDrawerBaseUrl: vi.fn<(value: string) => boolean>(() => true),
      setDrawerMaxOutputTokens: vi.fn<(value: string) => boolean>(() => true),
      clickDrawerMaxOutputPreset: vi.fn<(label: string) => boolean>(() => true),
      setDrawerApiKey: vi.fn<(value: string) => boolean>(() => true),
      clickDrawerPrimary: vi.fn<() => boolean>(() => true),
      clickDrawerSaveKey: vi.fn<() => boolean>(() => true),
      clickDrawerClearKey: vi.fn<() => boolean>(() => true),
      clickDrawerClose: vi.fn<() => boolean>(() => true),
    };
  }

  describe("settingsProviderPaneState", () => {
    it("reports the closed/empty shape when the grid isn't mounted — never reads rows or the drawer", () => {
      const dom = fakeProviderPaneDom({ gridMounted: false });
      const facade = buildFacade(settingsStoreWith(null), dom);
      expect(facade.settingsProviderPaneState()).toEqual({
        mounted: false,
        envOverrideVisible: false,
        rows: [],
        drawer: {
          open: false,
          embedded: false,
          stage: null,
          providerId: null,
          templateLocked: false,
          label: null,
          model: null,
          transport: null,
          transportOptions: [],
          baseUrlVisible: false,
          baseUrl: null,
          maxOutputTokens: null,
          maxOutputTokensPresets: [],
          authKind: null,
          apiKeyEntered: false,
          credentialStatusText: null,
          oauthPending: false,
          primaryButtonLabel: null,
          primaryButtonEnabled: false,
          saveKeyEnabled: false,
          clearKeyEnabled: false,
        },
      });
    });

    it("reports mounted rows + env banner + an open drawer straight off the DOM accessor, never a re-derived guess", () => {
      const r = row({ connectionId: "conn-9", selected: true, statusText: "Key invalid", statusTone: "danger" });
      const d = drawerState({ stage: "credential", providerId: "z-ai", label: "Work", primaryButtonLabel: "Save changes", primaryButtonEnabled: true });
      const dom = fakeProviderPaneDom({ gridMounted: true, envOverrideVisible: true, rows: [r], drawer: d });
      const facade = buildFacade(settingsStoreWith(null), dom);
      expect(facade.settingsProviderPaneState()).toEqual({
        mounted: true,
        envOverrideVisible: true,
        rows: [r],
        drawer: { open: true, ...d },
      });
    });
  });

  describe("settingsProviderAddOpen", () => {
    it("refuses with grid_not_mounted when the Settings provider pane isn't rendered", async () => {
      const dom = fakeProviderPaneDom({ gridMounted: false });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderAddOpen()).resolves.toEqual({ ok: false, reason: "grid_not_mounted" });
      expect(dom.clickAddTile).not.toHaveBeenCalled();
    });

    it("no-ops (ok:true) without clicking when the drawer is already open", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState() });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderAddOpen()).resolves.toEqual({ ok: true });
      expect(dom.clickAddTile).not.toHaveBeenCalled();
    });

    it("clicks the trailing + Add connection tile and succeeds once the drawer commits (mounts only after a tick)", async () => {
      let drawer: ProviderDrawerDomState | null = null;
      const clickAddTile = vi.fn(() => {
        setTimeout(() => {
          drawer = drawerState();
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom(), drawer: () => drawer, clickAddTile };
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderAddOpen()).resolves.toEqual({ ok: true });
      expect(clickAddTile).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_open when the drawer never mounts, bounded by the commit-poll deadline rather than hanging", async () => {
      const dom = fakeProviderPaneDom({ drawer: null });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(atDeadline(() => facade.settingsProviderAddOpen(), 2_000)).resolves.toEqual({ ok: false, reason: "did_not_open" });
    });
  });

  describe("settingsProviderTileClick", () => {
    it("refuses with grid_not_mounted", async () => {
      const dom = fakeProviderPaneDom({ gridMounted: false });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderTileClick({ connectionId: "conn-1" })).resolves.toEqual({ ok: false, reason: "grid_not_mounted" });
    });

    it("refuses with connection_not_found for an id absent from the grid", async () => {
      const dom = fakeProviderPaneDom({ rows: [row({ connectionId: "conn-1" })] });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderTileClick({ connectionId: "conn-ghost" })).resolves.toEqual({
        ok: false,
        reason: "connection_not_found",
      });
    });

    it("no-ops (ok:true) without clicking when the connection is already the default (mirrors ProviderSettings.tsx's own onSelect guard)", async () => {
      const dom = fakeProviderPaneDom({ rows: [row({ selected: true })] });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderTileClick({ connectionId: "conn-1" })).resolves.toEqual({ ok: true });
      expect(dom.clickTileSelect).not.toHaveBeenCalled();
    });

    it("clicks the tile's select button and succeeds once the settings snapshot's object reference changes (a fresh object from connection-set-active)", async () => {
      const store = settingsStoreWith(null);
      const clickTileSelect = vi.fn(() => {
        setTimeout(() => {
          store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ rows: [row({ selected: false })] }), clickTileSelect };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderTileClick({ connectionId: "conn-1" })).resolves.toEqual({ ok: true });
      expect(clickTileSelect).toHaveBeenCalledWith("conn-1");
    });
  });

  describe("settingsProviderMenuAction", () => {
    it("refuses with grid_not_mounted", async () => {
      const dom = fakeProviderPaneDom({ gridMounted: false });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-1", action: "edit" })).resolves.toEqual({
        ok: false,
        reason: "grid_not_mounted",
      });
    });

    it("refuses with connection_not_found for an id absent from the grid", async () => {
      const dom = fakeProviderPaneDom({ rows: [] });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-ghost", action: "edit" })).resolves.toEqual({
        ok: false,
        reason: "connection_not_found",
      });
    });

    it("edit (index 0): opens the closed menu first, then clicks item 0, then waits for the drawer to open", async () => {
      let menuOpen = false;
      let drawer: ProviderDrawerDomState | null = null;
      const clickMenuTrigger = vi.fn(() => {
        menuOpen = true;
        return true;
      });
      const clickMenuItem = vi.fn((_id: string, index: number) => {
        if (index === 0) {
          setTimeout(() => {
            drawer = drawerState({ stage: "credential" });
          }, 0);
        }
        return true;
      });
      const dom: ProviderPaneDom = {
        ...fakeProviderPaneDom(),
        rows: () => [row({ menuOpen })],
        drawer: () => drawer,
        clickMenuTrigger,
        clickMenuItem,
      };
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-1", action: "edit" })).resolves.toEqual({ ok: true });
      expect(clickMenuTrigger).toHaveBeenCalledWith("conn-1");
      expect(clickMenuItem).toHaveBeenCalledWith("conn-1", 0);
    });

    it("does not re-open an already-open menu before clicking the item", async () => {
      const clickMenuTrigger = vi.fn(() => true);
      const dom: ProviderPaneDom = {
        ...fakeProviderPaneDom({ rows: [row({ menuOpen: true })], drawer: drawerState() }),
        clickMenuTrigger,
      };
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-1", action: "check" })).resolves.toEqual({ ok: true });
      expect(clickMenuTrigger).not.toHaveBeenCalled();
    });

    it("check (index 2): settles once the settings snapshot's object reference changes (a fresh object from connection-check)", async () => {
      const store = settingsStoreWith(null);
      const clickMenuItem = vi.fn((_id: string, index: number) => {
        if (index === 2) {
          setTimeout(() => {
            store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
          }, 0);
        }
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ rows: [row({ menuOpen: true })] }), clickMenuItem };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-1", action: "check" })).resolves.toEqual({ ok: true });
      expect(clickMenuItem).toHaveBeenCalledWith("conn-1", 2);
    });

    it("delete (index 3): clicks the item to open the inline confirm view, THEN drives that view's own Delete button — a distinct node from the menu item", async () => {
      let confirmingDelete = false;
      const store = settingsStoreWith(null);
      const clickMenuItem = vi.fn((_id: string, index: number) => {
        if (index === 3) {
          confirmingDelete = true;
        }
        return true;
      });
      const clickConfirmDelete = vi.fn(() => {
        setTimeout(() => {
          store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = {
        ...fakeProviderPaneDom(),
        rows: () => [row({ menuOpen: true, confirmingDelete })],
        clickMenuItem,
        clickConfirmDelete,
      };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderMenuAction({ connectionId: "conn-1", action: "delete" })).resolves.toEqual({ ok: true });
      expect(clickMenuItem).toHaveBeenCalledWith("conn-1", 3);
      expect(clickConfirmDelete).toHaveBeenCalledWith("conn-1");
    });
  });

  describe("settingsProviderDrawerSet", () => {
    it("refuses with drawer_not_open when the drawer isn't mounted", async () => {
      const dom = fakeProviderPaneDom({ drawer: null });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSet({ label: "Work" })).resolves.toEqual({ ok: false, reason: "drawer_not_open" });
    });

    it("refuses with <field>_unavailable when a requested field's control isn't present/enabled", async () => {
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ drawer: drawerState() }), setDrawerLabel: vi.fn(() => false) };
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSet({ label: "Work" })).resolves.toEqual({ ok: false, reason: "label_unavailable" });
    });

    it("sets every provided field via its own native setter, in order, and stops at the first failure", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState() });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(
        facade.settingsProviderDrawerSet({
          providerId: "z-ai",
          label: "Work",
          model: "glm-5.2",
          transport: "anthropic-messages",
          baseUrl: "https://x",
          apiKey: "sk-test",
        }),
      ).resolves.toEqual({ ok: true });
      expect(dom.setDrawerProvider).toHaveBeenCalledWith("z-ai");
      expect(dom.setDrawerLabel).toHaveBeenCalledWith("Work");
      expect(dom.setDrawerModel).toHaveBeenCalledWith("glm-5.2");
      expect(dom.setDrawerTransport).toHaveBeenCalledWith("anthropic-messages");
      expect(dom.setDrawerBaseUrl).toHaveBeenCalledWith("https://x");
      expect(dom.setDrawerApiKey).toHaveBeenCalledWith("sk-test");
    });

    it("never touches a field the caller didn't ask for", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState() });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSet({ label: "Work" })).resolves.toEqual({ ok: true });
      expect(dom.setDrawerProvider).not.toHaveBeenCalled();
      expect(dom.setDrawerModel).not.toHaveBeenCalled();
      expect(dom.setDrawerApiKey).not.toHaveBeenCalled();
    });
  });

  describe("settingsProviderDrawerSubmit", () => {
    it("refuses with drawer_not_open", async () => {
      const dom = fakeProviderPaneDom({ drawer: null });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSubmit()).resolves.toEqual({ ok: false, reason: "drawer_not_open" });
    });

    it("refuses with submit_disabled without clicking when the primary button is disabled", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ primaryButtonEnabled: false }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSubmit()).resolves.toEqual({ ok: false, reason: "submit_disabled" });
      expect(dom.clickDrawerPrimary).not.toHaveBeenCalled();
    });

    it("clicks the primary button and succeeds once the settings snapshot's object reference changes (custody: the SAME settle signal the drawer's own doc comment specifies — the credential input's rendered text can read byte-identical before/after a same-shaped replace)", async () => {
      const store = settingsStoreWith(null);
      const clickDrawerPrimary = vi.fn(() => {
        setTimeout(() => {
          store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ drawer: drawerState({ primaryButtonEnabled: true }) }), clickDrawerPrimary };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderDrawerSubmit()).resolves.toEqual({ ok: true });
      expect(clickDrawerPrimary).toHaveBeenCalledTimes(1);
    });

    it("refuses with did_not_settle when the snapshot never changes, bounded by the commit-poll deadline rather than hanging", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ primaryButtonEnabled: true }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(atDeadline(() => facade.settingsProviderDrawerSubmit(), 2_000)).resolves.toEqual({ ok: false, reason: "did_not_settle" });
    });
  });

  describe("settingsProviderDrawerSaveKey / settingsProviderDrawerClearKey", () => {
    it("SaveKey reports unavailable OAuth sign-in", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ authKind: "oauth", saveKeyEnabled: false, oauthSignInUnavailable: true }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSaveKey()).resolves.toEqual({ ok: false, reason: "oauth_sign_in_unavailable" });
      expect(dom.clickDrawerSaveKey).not.toHaveBeenCalled();
    });

    it("SaveKey refuses with save_key_disabled without clicking when disabled", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ saveKeyEnabled: false }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerSaveKey()).resolves.toEqual({ ok: false, reason: "save_key_disabled" });
      expect(dom.clickDrawerSaveKey).not.toHaveBeenCalled();
    });

    it("SaveKey clicks Save key and succeeds once the snapshot changes (a fresh object from secret-set)", async () => {
      const store = settingsStoreWith(null);
      const clickDrawerSaveKey = vi.fn(() => {
        setTimeout(() => {
          store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ drawer: drawerState({ saveKeyEnabled: true }) }), clickDrawerSaveKey };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderDrawerSaveKey()).resolves.toEqual({ ok: true });
      expect(clickDrawerSaveKey).toHaveBeenCalledTimes(1);
    });

    it("ClearKey refuses with clear_key_disabled without clicking when disabled (no credential set to clear)", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ clearKeyEnabled: false }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerClearKey()).resolves.toEqual({ ok: false, reason: "clear_key_disabled" });
      expect(dom.clickDrawerClearKey).not.toHaveBeenCalled();
    });

    it("ClearKey clicks Clear key and succeeds once the snapshot changes (a fresh object from secret-clear)", async () => {
      const store = settingsStoreWith(null);
      const clickDrawerClearKey = vi.fn(() => {
        setTimeout(() => {
          store.setState({ snapshot: { settings: {} } as unknown as SettingsSnapshot });
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom({ drawer: drawerState({ clearKeyEnabled: true }) }), clickDrawerClearKey };
      const facade = buildFacade(store, dom);
      await expect(facade.settingsProviderDrawerClearKey()).resolves.toEqual({ ok: true });
      expect(clickDrawerClearKey).toHaveBeenCalledTimes(1);
    });
  });

  describe("settingsProviderDrawerClose", () => {
    it("no-ops (ok:true) without clicking when the drawer is already closed", async () => {
      const dom = fakeProviderPaneDom({ drawer: null });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerClose()).resolves.toEqual({ ok: true });
      expect(dom.clickDrawerClose).not.toHaveBeenCalled();
    });

    it("refuses with no_close_affordance for the WelcomeScreen embed (neither an X nor a Done button exists to click)", async () => {
      const dom = fakeProviderPaneDom({ drawer: drawerState({ embedded: true }) });
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerClose()).resolves.toEqual({ ok: false, reason: "no_close_affordance" });
      expect(dom.clickDrawerClose).not.toHaveBeenCalled();
    });

    it("clicks the close control and succeeds once the drawer unmounts (mirrors X-then-Done, then a refusal)", async () => {
      let drawer: ProviderDrawerDomState | null = drawerState({ embedded: false });
      const clickDrawerClose = vi.fn(() => {
        setTimeout(() => {
          drawer = null;
        }, 0);
        return true;
      });
      const dom: ProviderPaneDom = { ...fakeProviderPaneDom(), drawer: () => drawer, clickDrawerClose };
      const facade = buildFacade(settingsStoreWith(null), dom);
      await expect(facade.settingsProviderDrawerClose()).resolves.toEqual({ ok: true });
      expect(clickDrawerClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe("automation facade — modelPillState catalog parity (W4-F0, findings S5-1)", () => {
  const noTranscriptDom: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDom: TodoPanelDom = { panel: () => null };
  const noStartScreenDom: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };

  function pillDom(): ModelPillDom {
    return {
      mounted: () => true,
      popoverOpen: () => false,
      currentPage: () => "root",
      manageDisabled: () => true,
      clickChip: vi.fn<() => void>(),
      clickRootRow: vi.fn<(row: "model" | "effort") => void>(),
      clickItemAt: vi.fn<(index: number) => void>(),
    };
  }

  function settingsStoreWith(snapshot: SettingsSnapshot | null): SettingsStoreApi {
    const store = createSettingsStore();
    store.setState({ snapshot });
    return store;
  }

  it("resolves a custom:* provider's curated models via providerModelsFor — the FXH fallback the pre-fix expression missed", () => {
    // The live S5 discriminant (W4-findings-S5.md): an active `custom:*`
    // connection has NO builtin catalog entry — its models come from the
    // record's own curated list. The pre-fix `catalog.find(id)?.models`
    // yields undefined here, so modelItems collapsed to [currentModel] and
    // the probe lied pessimistically against a correct popover. RED against
    // reverting the pillCatalogModels fix.
    const snapshot: SettingsSnapshot = {
      settings: {
        version: 2,
        provider: {
          ...providerV2({ id: "custom:lmstudio" }),
          custom: [
            {
              id: "custom:lmstudio",
              name: "LM Studio",
              baseUrl: "http://localhost:1234",
              kind: "openai-compatible",
              models: ["google/gemma-4-12b-qat", "openai/gpt-oss-20b"],
            },
          ],
        },
        tools: {},
        permissions: { alwaysAllow: [] },
        ui: { theme: "system" },
        security: { allowWeakSecretStorage: false },
      },
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
      catalog: [],
    };
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    port.emit({ type: "model_changed", model: "openai/gpt-oss-20b", reasoningEffort: "off", availableEffortLevels: undefined });
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom,
      noTodoPanelDom,
      noStartScreenDom,
      pillDom(),
      settingsStoreWith(snapshot),
    );
    const state = facade.modelPillState(tabId);
    expect(state.ok).toBe(true);
    if (!state.ok) throw new Error("unreachable");
    expect(state.modelItems).toEqual([
      { id: "google/gemma-4-12b-qat", name: "google/gemma-4-12b-qat" },
      { id: "openai/gpt-oss-20b", name: "openai/gpt-oss-20b" },
    ]);
  });

  it("uses the automatic Go inventory and honors environment overrides", () => {
    const snapshot: SettingsSnapshot = {
      settings: { version: 2, provider: { activeConnectionId: "go", connections: [{ id: "go", providerId: "opencode" }] }, tools: {}, permissions: { alwaysAllow: [] }, ui: { theme: "system" }, security: { allowWeakSecretStorage: false } },
      secrets: [], providerReady: true, envOverrides: [], readOnly: false,
      catalog: [{ id: "opencode", name: "Go", authKind: "api_key", defaultTransport: "anthropic-messages", models: [{ id: "minimax-m3" }, { id: "hy4" }] }],
    };
    const { registry, tabsStore, port, tabId } = setupReadyTab();
    tabsStore.getState().setActiveTab(tabId);
    port.emit({ type: "model_changed", model: "minimax-m3", reasoningEffort: "off", availableEffortLevels: undefined });
    const store = settingsStoreWith(snapshot);
    const facade = createAutomationFacade(registry, tabsStore, stubBridge(), noTranscriptDom, noTodoPanelDom, noStartScreenDom, pillDom(), store);
    const automatic = facade.modelPillState(tabId);
    expect(automatic.ok && automatic.modelItems.some(item => item.id === "gpt-6-luna")).toBe(true);
    store.setState({ snapshot: { ...snapshot, envOverrides: ["ANYCODE_BASE_URL"] } });
    const manual = facade.modelPillState(tabId);
    expect(manual.ok && manual.modelItems.map(item => item.id)).toEqual(["minimax-m3"]);
  });

  it("resolves a PINNED tab's catalog from the pin's provider, not the active one — resolvePillTarget parity with ModelPill.tsx", () => {
    // Second S5-1 axis: a pinned tab's popover renders the PIN's provider
    // catalog (W10-FIX F2); the pre-fix probe always computed from
    // the ACTIVE provider, so it could lie optimistically too. RED against
    // reverting the pillCatalogModels fix.
    const snapshot: SettingsSnapshot = {
      settings: {
        version: 2,
        provider: {
          activeConnectionId: "conn-openai",
          connections: [
            { id: "conn-openai", providerId: "openai" },
            { id: "conn-zai", providerId: "z-ai" },
          ],
        },
        tools: {},
        permissions: { alwaysAllow: [] },
        ui: { theme: "system" },
        security: { allowWeakSecretStorage: false },
      },
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
      catalog: [
        { id: "openai", name: "OpenAI", authKind: "api_key", models: [{ id: "gpt-x", name: "GPT-X" }] },
        { id: "z-ai", name: "Z.AI", authKind: "api_key", models: [{ id: "glm-5.2", name: "GLM-5.2" }] },
      ],
    };
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-pinned", "/ws/p", asPort(port), { connectionId: "conn-zai", providerId: "z-ai" });
    port.emit(HOST_READY("/ws/p", "sess-p"));
    tabsStore.getState().setActiveTab("tab-pinned");
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "off", availableEffortLevels: undefined });
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDom,
      noTodoPanelDom,
      noStartScreenDom,
      pillDom(),
      settingsStoreWith(snapshot),
    );
    const state = facade.modelPillState("tab-pinned");
    expect(state.ok).toBe(true);
    if (!state.ok) throw new Error("unreachable");
    // The pinned provider's catalog — NOT the active connection's ("gpt-x").
    expect(state.modelItems).toEqual([{ id: "glm-5.2", name: "GLM-5.2" }]);
    expect(state.label).toBe("GLM-5.2");
  });
});

describe("automation facade — codexPaneState / drivers (W4-F0, findings S1-1 probe (a))", () => {
  function binaryState(overrides: Partial<CodexPaneBinaryState> = {}): CodexPaneBinaryState {
    return {
      statusHeadline: "Sign in required",
      statusTone: "warn",
      statusDetail: "Codex 0.144.5 found but not signed in.",
      binaryPath: "/usr/local/bin/codex",
      sourceLabel: "found on PATH",
      supportedRange: ">=0.140.0 <0.150.0",
      recommended: "0.144.5",
      manifestSource: "cache",
      installButton: null,
      riskToggleVisible: false,
      actions: [
        { label: "Recheck all", disabled: false },
        { label: "Choose binary…", disabled: false },
        { label: "Refresh manifest", disabled: false },
      ],
      ...overrides,
    };
  }

  /** A fully-controllable fake `CodexPaneDom` (pillDom discipline): read probes frozen via overrides; every click is a spy. */
  function fakeCodexPaneDom(
    overrides: Partial<{
      mounted: boolean;
      binary: CodexPaneBinaryState;
      rows: CodexPaneRowState[];
      notices: string[];
      // (BU5): the "Trust this binary…" button's structured facts,
      // or null (no button rendered) — mirrors realCodexPaneDom's `trust()`.
      // BU10 (D-S4-17 fix wave): staleConsent gains a THIRD structured fact.
      trust: { binaryPath: string; reason: string; buttonVisible: boolean; staleConsent: boolean } | null;
    }> = {},
  ) {
    const binary = overrides.binary ?? binaryState();
    return {
      mounted: () => overrides.mounted ?? true,
      binary: () => binary,
      rows: () => overrides.rows ?? [],
      notices: () => overrides.notices ?? [],
      actionButton: (label: string) => {
        const action = binary.actions.find((a) => a.label === label);
        return action ? { disabled: action.disabled } : null;
      },
      clickAction: vi.fn((label: string) => binary.actions.some((a) => a.label === label)),
      installButton: () => binary.installButton,
      clickInstall: vi.fn(() => binary.installButton !== null),
      clickImportSession: vi.fn(() => true),
      trust: () => overrides.trust ?? null,
    };
  }

  function buildFacade(codexPaneDom: ReturnType<typeof fakeCodexPaneDom>) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      createSettingsStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      codexPaneDom,
    );
  }

  it("reads mounted:false with empty defaults when the pane isn't mounted (a valid reading, not an error)", () => {
    const facade = buildFacade(fakeCodexPaneDom({ mounted: false }));
    expect(facade.codexPaneState()).toEqual({ mounted: false, binary: null, rows: [], notices: [] });
  });

  it("reads the binary/manifest block AND account rows off the DOM accessor (DoD probe (a) shape)", () => {
    const rows: CodexPaneRowState[] = [
      {
        label: "System (current environment)",
        statusHeadline: "Ready",
        statusTone: "ok",
        statusDetail: "Codex 0.144.5 — signed in (chatgpt · plus)",
        emailRendered: true,
        quotaLines: ["5h · 82% left · resets in 3h", "Weekly · 64% left · resets in 2d"],
        buttons: [{ label: "Delete", disabled: false }],
        signingIn: false,
      },
    ];
    const binary = binaryState({
      installButton: { label: "Install Codex 0.144.5", disabled: false },
      riskToggleVisible: true,
    });
    const facade = buildFacade(fakeCodexPaneDom({ binary, rows, notices: ["Untested Codex version 0.151.0 — running outside the supported range on your own risk acceptance."] }));
    const state = facade.codexPaneState();
    expect(state.mounted).toBe(true);
    expect(state.binary).toEqual(binary);
    expect(state.rows).toEqual(rows);
    expect(state.notices).toHaveLength(1);
  });

  it("codexPaneInstall refuses pane_not_mounted / button_not_present / button_disabled, else fires the real click and returns immediately", () => {
    expect(buildFacade(fakeCodexPaneDom({ mounted: false })).codexPaneInstall()).toEqual({ ok: false, reason: "pane_not_mounted" });
    expect(buildFacade(fakeCodexPaneDom()).codexPaneInstall()).toEqual({ ok: false, reason: "button_not_present" });
    expect(
      buildFacade(fakeCodexPaneDom({ binary: binaryState({ installButton: { label: "Install Codex 0.144.5", disabled: true } }) })).codexPaneInstall(),
    ).toEqual({ ok: false, reason: "button_disabled" });
    const dom = fakeCodexPaneDom({ binary: binaryState({ installButton: { label: "Install Codex 0.144.5", disabled: false } }) });
    expect(buildFacade(dom).codexPaneInstall()).toEqual({ ok: true });
    expect(dom.clickInstall).toHaveBeenCalledTimes(1);
  });

  it("codexPaneRecheckAll / codexPaneRefreshManifest click their EXACT labelled buttons and refuse while busy-disabled", () => {
    const dom = fakeCodexPaneDom();
    const facade = buildFacade(dom);
    expect(facade.codexPaneRecheckAll()).toEqual({ ok: true });
    expect(dom.clickAction).toHaveBeenCalledWith("Recheck all");
    expect(facade.codexPaneRefreshManifest()).toEqual({ ok: true });
    expect(dom.clickAction).toHaveBeenCalledWith("Refresh manifest");

    const busyDom = fakeCodexPaneDom({
      binary: binaryState({
        actions: [
          { label: "Recheck all", disabled: true },
          { label: "Refresh manifest", disabled: true },
        ],
      }),
    });
    const busyFacade = buildFacade(busyDom);
    expect(busyFacade.codexPaneRecheckAll()).toEqual({ ok: false, reason: "button_disabled" });
    expect(busyFacade.codexPaneRefreshManifest()).toEqual({ ok: false, reason: "button_disabled" });
    expect(busyDom.clickAction).not.toHaveBeenCalled();
  });

  // (CUT-S4.md §6c BU5): codexPaneState().trust — present iff the
  // DOM accessor's OWN trust() read returns a value (structured facts, never
  // a re-derivation off `binary`/`rows`); absent when the button isn't
  // rendered. must-fail-naive.
  it("BU5 codexPaneState().trust mirrors the DOM accessor's trust() read — present with the refusal, absent without", () => {
    const withTrust = buildFacade(
      fakeCodexPaneDom({ trust: { binaryPath: "/tmp/s4-trust/bin/codex", reason: "…world-writable", buttonVisible: true, staleConsent: false } }),
    );
    expect(withTrust.codexPaneState().trust).toEqual({ binaryPath: "/tmp/s4-trust/bin/codex", reason: "…world-writable", buttonVisible: true, staleConsent: false });

    const withoutTrust = buildFacade(fakeCodexPaneDom());
    expect(withoutTrust.codexPaneState().trust).toBeUndefined();
  });

  // fix wave (D-S4-17, BU10): staleConsent rides codexPaneState().trust
  // as a THIRD structured fact — read off the DOM accessor's own trust() read,
  // never re-derived. must-fail-naive.
  it("BU10 codexPaneState().trust.staleConsent mirrors the DOM accessor's trust() read", () => {
    const stale = buildFacade(
      fakeCodexPaneDom({ trust: { binaryPath: "/tmp/s4-trust/bin/codex", reason: "…world-writable", buttonVisible: true, staleConsent: true } }),
    );
    expect(stale.codexPaneState().trust?.staleConsent).toBe(true);

    const fresh = buildFacade(
      fakeCodexPaneDom({ trust: { binaryPath: "/tmp/s4-trust/bin/codex", reason: "…world-writable", buttonVisible: true, staleConsent: false } }),
    );
    expect(fresh.codexPaneState().trust?.staleConsent).toBe(false);
  });

  // (BU5, D-S4-8): codexPaneTrustOpen — the SAME
  // codexPaneRecheckAll/codexPaneInstall mechanism (a real click on the
  // pane's OWN "Trust this binary…" action-row button via `clickAction`),
  // not a re-implementation.
  it("BU5 codexPaneTrustOpen refuses pane_not_mounted / button_not_present / button_disabled, else fires the real click", () => {
    expect(buildFacade(fakeCodexPaneDom({ mounted: false })).codexPaneTrustOpen()).toEqual({ ok: false, reason: "pane_not_mounted" });
    expect(buildFacade(fakeCodexPaneDom()).codexPaneTrustOpen()).toEqual({ ok: false, reason: "button_not_present" });

    const disabledDom = fakeCodexPaneDom({ binary: binaryState({ actions: [{ label: "Trust this binary…", disabled: true }] }) });
    expect(buildFacade(disabledDom).codexPaneTrustOpen()).toEqual({ ok: false, reason: "button_disabled" });

    const dom = fakeCodexPaneDom({ binary: binaryState({ actions: [{ label: "Trust this binary…", disabled: false }] }) });
    expect(buildFacade(dom).codexPaneTrustOpen()).toEqual({ ok: true });
    expect(dom.clickAction).toHaveBeenCalledWith("Trust this binary…");
  });
});

describe("automation facade — binaryTrustDialogState / Resolve, trustedBinariesState / Revoke (CUT-S4.md §6c BU6-BU7)", () => {
  /**
   * `createAutomationFacade`'s positional-parameter list is 28 long
   * (registry .. trustedBinariesSectionDom, with two additions
   * appended at the END — see the factory's own comment on why). Every
   * describe block in this file builds its OWN thin wrapper rather than
   * sharing one, same convention as `buildFacade` above and every other
   * describe block in this file (grep confirms a dozen local `buildFacade`
   * variants, none shared) — positions annotated inline since an off-by-one
   * here would silently wire a fake DOM into the wrong seam.
   */
  function buildTrustFacade(
    overrides: {
      binaryTrustDialogDom?: BinaryTrustDialogDom;
      trustedBinariesSectionDom?: TrustedBinariesSectionDom;
    } = {},
  ) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry, // 1
      tabsStore, // 2
      stubBridge(), // 3
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      createSettingsStore(), // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      overrides.binaryTrustDialogDom, // 27
      overrides.trustedBinariesSectionDom, // 28
    );
  }

  /** A fully-controllable fake `BinaryTrustDialogDom` (pillDom discipline): reads frozen via overrides, clicks are spies. */
  function fakeBinaryTrustDialogDom(
    overrides: Partial<BinaryTrustDialogState> & { open?: boolean } = {},
  ): BinaryTrustDialogDom & { clickAccept: ReturnType<typeof vi.fn>; clickDecline: ReturnType<typeof vi.fn> } {
    const state: BinaryTrustDialogState = {
      open: overrides.open ?? false,
      visible: overrides.visible ?? false,
      binaryPath: overrides.binaryPath,
      reason: overrides.reason,
      staleConsent: overrides.staleConsent,
    };
    return {
      state: () => state,
      clickAccept: vi.fn(() => state.open),
      clickDecline: vi.fn(() => state.open),
    };
  }

  it("BU6 binaryTrustDialogState reads the dialog's real state (open+visible+path+reason, or the closed default)", () => {
    const closed = buildTrustFacade({ binaryTrustDialogDom: fakeBinaryTrustDialogDom() });
    expect(closed.binaryTrustDialogState()).toEqual({ open: false, visible: false });

    const open = buildTrustFacade({
      binaryTrustDialogDom: fakeBinaryTrustDialogDom({ open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable", staleConsent: false }),
    });
    expect(open.binaryTrustDialogState()).toEqual({ open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable", staleConsent: false });
  });

  // fix wave (D-S4-17, BU10): staleConsent rides binaryTrustDialogState()
  // as read off the dialog's own DOM accessor. must-fail-naive.
  it("BU10 binaryTrustDialogState().staleConsent mirrors the DOM accessor's state() read", () => {
    const stale = buildTrustFacade({
      binaryTrustDialogDom: fakeBinaryTrustDialogDom({ open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable", staleConsent: true }),
    });
    expect(stale.binaryTrustDialogState().staleConsent).toBe(true);
  });

  it("BU6 binaryTrustDialogResolve(true) invokes clickAccept exactly once and nothing else; (false) invokes clickDecline exactly once and nothing else", () => {
    const acceptDom = fakeBinaryTrustDialogDom({ open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable" });
    const acceptFacade = buildTrustFacade({ binaryTrustDialogDom: acceptDom });
    expect(acceptFacade.binaryTrustDialogResolve(true)).toEqual({ ok: true });
    expect(acceptDom.clickAccept).toHaveBeenCalledTimes(1);
    expect(acceptDom.clickDecline).not.toHaveBeenCalled();

    const declineDom = fakeBinaryTrustDialogDom({ open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable" });
    const declineFacade = buildTrustFacade({ binaryTrustDialogDom: declineDom });
    expect(declineFacade.binaryTrustDialogResolve(false)).toEqual({ ok: true });
    expect(declineDom.clickDecline).toHaveBeenCalledTimes(1);
    expect(declineDom.clickAccept).not.toHaveBeenCalled();
  });

  it("BU6 binaryTrustDialogResolve refuses dialog_not_open without clicking anything", () => {
    const dom = fakeBinaryTrustDialogDom({ open: false });
    const facade = buildTrustFacade({ binaryTrustDialogDom: dom });
    expect(facade.binaryTrustDialogResolve(true)).toEqual({ ok: false, reason: "dialog_not_open" });
    expect(dom.clickAccept).not.toHaveBeenCalled();
    expect(dom.clickDecline).not.toHaveBeenCalled();
  });

  /** A fully-controllable fake `TrustedBinariesSectionDom`. */
  function fakeTrustedBinariesSectionDom(
    overrides: Partial<{ mounted: boolean; rows: Array<{ path: string; visible: boolean }> }> = {},
  ): TrustedBinariesSectionDom & { clickRevoke: ReturnType<typeof vi.fn> } {
    const rows = overrides.rows ?? [];
    return {
      mounted: () => overrides.mounted ?? true,
      rows: () => rows,
      clickRevoke: vi.fn((path: string) => rows.some((row) => row.path === path)),
    };
  }

  it("BU7 trustedBinariesState mirrors the section's rows; reads rows:[] (not an error) when the section isn't mounted", () => {
    const rows = [
      { path: "/opt/codex", visible: true },
      { path: "/opt/claude", visible: true },
    ];
    const mountedFacade = buildTrustFacade({ trustedBinariesSectionDom: fakeTrustedBinariesSectionDom({ rows }) });
    expect(mountedFacade.trustedBinariesState()).toEqual({ rows });

    const unmountedFacade = buildTrustFacade({ trustedBinariesSectionDom: fakeTrustedBinariesSectionDom({ mounted: false, rows }) });
    expect(unmountedFacade.trustedBinariesState()).toEqual({ rows: [] });
  });

  it("BU7 trustedBinaryRevoke clicks the named row's Revoke button, refusing pane_not_mounted / button_not_present", () => {
    expect(buildTrustFacade({ trustedBinariesSectionDom: fakeTrustedBinariesSectionDom({ mounted: false }) }).trustedBinaryRevoke("/opt/codex")).toEqual({
      ok: false,
      reason: "pane_not_mounted",
    });

    const dom = fakeTrustedBinariesSectionDom({ rows: [{ path: "/opt/codex", visible: true }] });
    const facade = buildTrustFacade({ trustedBinariesSectionDom: dom });
    expect(facade.trustedBinaryRevoke("/opt/claude")).toEqual({ ok: false, reason: "button_not_present" });
    expect(facade.trustedBinaryRevoke("/opt/codex")).toEqual({ ok: true });
    expect(dom.clickRevoke).toHaveBeenCalledWith("/opt/codex");
  });
});

describe("automation facade — codexProfileChipState / open / pick (W4-F0, findings S1-1 probe (b))", () => {
  /** A fully-controllable fake `CodexProfileChipDom` (pillDom discipline): reads frozen via a mutable cell so a click spy can flip them. */
  function fakeChipDom(
    overrides: Partial<{
      mounted: boolean;
      label: string;
      menuOpen: boolean;
      options: CodexProfileChipOptionState[];
      addAccountLast: boolean;
    }> = {},
  ) {
    const cell = {
      mounted: overrides.mounted ?? true,
      label: overrides.label ?? "System",
      menuOpen: overrides.menuOpen ?? false,
      options: overrides.options ?? [],
      addAccountLast: overrides.addAccountLast ?? true,
    };
    const dom = {
      cell,
      mounted: () => cell.mounted,
      label: () => cell.label,
      menuOpen: () => cell.menuOpen,
      options: () => cell.options,
      addAccountLast: () => cell.addAccountLast,
      clickChip: vi.fn(() => {
        cell.menuOpen = !cell.menuOpen;
      }),
      clickOptionAt: vi.fn((index: number) => index >= 0 && index < cell.options.length),
    };
    return dom;
  }

  function buildChipFixture(dom: ReturnType<typeof fakeChipDom>) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      createSettingsStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      dom,
    );
    return { facade, tabsStore };
  }

  it("reads chipVisible:false with empty defaults when the chip isn't rendered — the read-only-after-start observability (no draft, no chip)", () => {
    const { facade } = buildChipFixture(fakeChipDom({ mounted: false }));
    expect(facade.codexProfileChipState()).toEqual({
      ok: true,
      chipVisible: false,
      label: null,
      menuOpen: false,
      options: [],
      addAccountLast: false,
      draftActive: false,
      draftCodexProfileId: null,
    });
  });

  it("reads label/menuOpen/options{label,disabled}/addAccountLast off the rendered popover, and the draft's raw codexProfileId off the store", () => {
    const options: CodexProfileChipOptionState[] = [
      { label: "main", disabled: false, current: false },
      { label: "account-b", disabled: true, current: false },
    ];
    const dom = fakeChipDom({ label: "account-b", menuOpen: true, options, addAccountLast: true });
    const { facade, tabsStore } = buildChipFixture(dom);
    tabsStore.getState().openDraft("/ws/x");
    tabsStore.getState().setDraftEngine("codex");
    tabsStore.getState().setDraftCodexProfileId("account-b");
    expect(facade.codexProfileChipState()).toEqual({
      ok: true,
      chipVisible: true,
      label: "account-b",
      menuOpen: true,
      options,
      addAccountLast: true,
      draftActive: true,
      draftCodexProfileId: "account-b",
    });
  });

  it("options are only populated while the popover is open (rows are read off the RENDERED popover, a closed one renders none)", () => {
    const dom = fakeChipDom({ menuOpen: false, options: [{ label: "main", disabled: false, current: true }] });
    const { facade } = buildChipFixture(dom);
    const state = facade.codexProfileChipState();
    expect(state.menuOpen).toBe(false);
    expect(state.options).toEqual([]);
  });

  it("codexProfileChipOpen fires the real chip click and settles on the committed popover state; not_present without a chip", async () => {
    const dom = fakeChipDom();
    const { facade } = buildChipFixture(dom);
    await expect(facade.codexProfileChipOpen(true)).resolves.toEqual({ ok: true });
    expect(dom.clickChip).toHaveBeenCalledTimes(1);
    // Already open -> idempotent no-op, no second click.
    await expect(facade.codexProfileChipOpen(true)).resolves.toEqual({ ok: true });
    expect(dom.clickChip).toHaveBeenCalledTimes(1);
    await expect(facade.codexProfileChipOpen(false)).resolves.toEqual({ ok: true });

    const absent = fakeChipDom({ mounted: false });
    const { facade: absentFacade } = buildChipFixture(absent);
    await expect(absentFacade.codexProfileChipOpen(true)).resolves.toEqual({ ok: false, reason: "not_present" });
  });

  it("codexProfileChipPick auto-opens the popover, FIRES the click even on a disabled row (the product's own gate is what a smoke must observe), refuses out-of-range", async () => {
    const options: CodexProfileChipOptionState[] = [
      { label: "main", disabled: false, current: false },
      { label: "account-b", disabled: true, current: false },
    ];
    const dom = fakeChipDom({ options });
    const { facade } = buildChipFixture(dom);
    await expect(facade.codexProfileChipPick(1)).resolves.toEqual({ ok: true });
    expect(dom.clickChip).toHaveBeenCalledTimes(1);
    // The DISABLED row's click was fired, not pre-refused — a real click on a
    // disabled button no-ops in the browser, which is exactly the product
    // behavior the S1b gate asserts (draft unchanged, popover still open).
    expect(dom.clickOptionAt).toHaveBeenCalledWith(1);
    await expect(facade.codexProfileChipPick(7)).resolves.toEqual({ ok: false, reason: "unknown_option" });
  });
});

describe("automation facade — codexImport* (W4-F0, findings S1-1 probe (c))", () => {
  function importRow(overrides: Partial<CodexImportRolloutRowDomFacts> = {}): CodexImportRolloutRowDomFacts {
    return {
      fileName: "rollout-2026-07-17T03-14-00-aaaa.jsonl",
      timestamp: "2026-07-17 03:14 UTC",
      size: "12.3 KB",
      cwd: "/ws/proj",
      preview: "fix the flaky test…",
      selected: false,
      ...overrides,
    };
  }

  /** A fully-controllable fake `CodexImportDialogDom` over a mutable cell, so the drive spies can flip what the read probes report (waitUntil-visible transitions). The default `setProfile`/`clickRolloutAt` also commit the matching provenance stamp (a fast product whose reply has already landed); the identity-settle discriminant tests below replace them with staged scripts that model the stale windows. */
  function fakeImportDom(
    overrides: Partial<{
      open: boolean;
      profileValue: string;
      profileOptions: { id: string; label: string }[];
      listEmptyText: string | null;
      listSettled: boolean;
      rollouts: CodexImportRolloutRowDomFacts[];
      rolloutsFor: string | null;
      previewSettled: boolean;
      previewFor: string | null;
      statsLines: string[];
      notices: string[];
      modelValue: string | null;
      modelOptions: { id: string; name: string }[];
      importButton: { label: string; disabled: boolean } | null;
    }> = {},
  ) {
    const cell = {
      open: overrides.open ?? true,
      profileValue: overrides.profileValue ?? "",
      profileOptions: overrides.profileOptions ?? [
        { id: "system", label: "System (current environment)" },
        { id: "tmp-a", label: "tmp-a" },
      ],
      listEmptyText: overrides.listEmptyText ?? null,
      listSettled: overrides.listSettled ?? true,
      rollouts: overrides.rollouts ?? [],
      rolloutsFor: overrides.rolloutsFor ?? null,
      previewSettled: overrides.previewSettled ?? true,
      previewFor: overrides.previewFor ?? null,
      statsLines: overrides.statsLines ?? [],
      notices: overrides.notices ?? [],
      modelValue: overrides.modelValue ?? null,
      modelOptions: overrides.modelOptions ?? [],
      importButton: overrides.importButton !== undefined ? overrides.importButton : { label: "Import & open", disabled: false },
    };
    const dom = {
      cell,
      open: () => cell.open,
      clickClose: vi.fn(() => {
        cell.open = false;
        return true;
      }),
      profileValue: () => cell.profileValue,
      profileOptions: () => cell.profileOptions,
      setProfile: vi.fn((id: string) => {
        if (!cell.profileOptions.some((o) => o.id === id)) return false;
        cell.profileValue = id;
        cell.rolloutsFor = id;
        return true;
      }),
      listEmptyText: () => cell.listEmptyText,
      listLoadingVisible: () => cell.listEmptyText === "Loading sessions…",
      listSettled: () => cell.listSettled && cell.listEmptyText !== "Loading sessions…",
      rolloutsFor: () => cell.rolloutsFor,
      rollouts: () => cell.rollouts,
      clickRolloutAt: vi.fn((index: number) => {
        const row = cell.rollouts[index];
        if (row === undefined) return false;
        cell.previewFor = row.fileName;
        return true;
      }),
      previewLoadingVisible: () => false,
      previewSettled: () => cell.previewSettled,
      previewFor: () => cell.previewFor,
      statsLines: () => cell.statsLines,
      notices: () => cell.notices,
      modelValue: () => cell.modelValue,
      modelOptions: () => cell.modelOptions,
      setModel: vi.fn((id: string) => {
        if (!cell.modelOptions.some((o) => o.id === id)) return false;
        cell.modelValue = id;
        return true;
      }),
      importButton: () => cell.importButton,
      clickImport: vi.fn(() => cell.importButton !== null && !cell.importButton.disabled),
    };
    return dom;
  }

  function fakePaneForImport(mounted = true, clickResult = true) {
    return {
      mounted: () => mounted,
      binary: () => {
        throw new Error("unused");
      },
      rows: () => [],
      notices: () => [],
      actionButton: () => null,
      clickAction: () => false,
      installButton: () => null,
      clickInstall: () => false,
      clickImportSession: vi.fn(() => clickResult),
      trust: () => null,
    };
  }

  function buildImportFacade(importDom: ReturnType<typeof fakeImportDom>, paneDom = fakePaneForImport()) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      createSettingsStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      paneDom,
      undefined,
      importDom,
    );
  }

  it("reads open:false with empty defaults when the dialog is closed (a valid reading, not an error)", async () => {
    const facade = buildImportFacade(fakeImportDom({ open: false }));
    await expect(facade.codexImportState()).resolves.toEqual({
      paneMounted: true,
      open: false,
      profileId: null,
      profileOptions: [],
      listLoading: false,
      listEmptyText: null,
      rollouts: [],
      rolloutsFor: null,
      previewLoading: false,
      previewFor: null,
      statsLines: [],
      notices: [],
      modelValue: null,
      modelOptions: [],
      importDisabled: true,
      importing: false,
    });
  });

  it("reads the whole DoD probe (c) shape: profile options, rollout rows (custody-redacted), provenance stamps, loss stats, notices (import-disabled reason rides here), model select, Import button state", async () => {
    const dom = fakeImportDom({
      profileValue: "tmp-a",
      rollouts: [importRow({ selected: true }), importRow({ fileName: "rollout-2026-07-16T22-00-00-bbbb.jsonl", timestamp: "2026-07-16 22:00 UTC", size: "1.0 KB", cwd: null, preview: null })],
      rolloutsFor: "tmp-a",
      previewFor: "rollout-2026-07-17T03-14-00-aaaa.jsonl",
      statsLines: ["3 reasoning dropped", "2 tools collapsed to text"],
      notices: ["Pick a model for the new session first."],
      modelValue: "glm-5.2",
      modelOptions: [{ id: "glm-5.2", name: "GLM-5.2" }],
      importButton: { label: "Import & open", disabled: true },
    });
    const facade = buildImportFacade(dom);
    const state = await facade.codexImportState();
    expect(state.open).toBe(true);
    expect(state.profileId).toBe("tmp-a");
    expect(state.profileOptions.map((o) => o.id)).toEqual(["system", "tmp-a"]);
    expect(state.rollouts).toHaveLength(2);
    expect(state.rollouts[0]?.selected).toBe(true);
    expect(state.rollouts.map((r) => r.fileName)).toEqual(["rollout-2026-07-17T03-14-00-aaaa.jsonl", "rollout-2026-07-16T22-00-00-bbbb.jsonl"]);
    expect(state.rolloutsFor).toBe("tmp-a");
    expect(state.previewFor).toBe("rollout-2026-07-17T03-14-00-aaaa.jsonl");
    expect(state.statsLines).toEqual(["3 reasoning dropped", "2 tools collapsed to text"]);
    expect(state.notices).toEqual(["Pick a model for the new session first."]);
    expect(state.modelValue).toBe("glm-5.2");
    expect(state.importDisabled).toBe(true);
    expect(state.importing).toBe(false);
  });

  it("custody (W4-F0c finding A): sentinel session text NEVER crosses — the serialized state carries presence/length/digest only, and the digest equals an independently computed sha256 prefix of the rendered text", async () => {
    const renderedPreview = "PII_SENTINEL_MSG my api key is sk-0000 do not leak";
    const dom = fakeImportDom({
      profileValue: "tmp-a",
      rollouts: [
        importRow({ fileName: "rollout-2026-07-17T03-14-00-aaaa.jsonl", cwd: "/Users/owner/PII_SENTINEL_CWD", preview: renderedPreview, selected: true }),
        importRow({ fileName: "rollout-2026-07-16T22-00-00-bbbb.jsonl", cwd: null, preview: null }),
      ],
    });
    const state = await buildImportFacade(dom).codexImportState();
    // The whole facade state — the exact value the HTTP channel serializes —
    // must not contain the raw session text anywhere.
    const wire = JSON.stringify(state);
    expect(wire).not.toContain("PII_SENTINEL_CWD");
    expect(wire).not.toContain("PII_SENTINEL_MSG");
    // Independent local digest (node:crypto, not the facade's own helper).
    const expectedDigest = createHash("sha256").update(renderedPreview, "utf8").digest("hex").slice(0, 12);
    expect(state.rollouts[0]).toEqual({
      fileName: "rollout-2026-07-17T03-14-00-aaaa.jsonl",
      timestamp: "2026-07-17 03:14 UTC",
      size: "12.3 KB",
      cwdRendered: true,
      preview: { rendered: true, length: renderedPreview.length, sha256_12: expectedDigest },
      selected: true,
    });
    expect(state.rollouts[1]).toEqual({
      fileName: "rollout-2026-07-16T22-00-00-bbbb.jsonl",
      timestamp: "2026-07-17 03:14 UTC",
      size: "12.3 KB",
      cwdRendered: false,
      preview: { rendered: false, length: 0, sha256_12: null },
      selected: false,
    });
  });

  it("atomic snapshot (W4-F0e finding H1): every DOM fact is captured synchronously before the digest await — a React commit landing mid-read cannot tear the payload (rows of one profile stamped with another)", async () => {
    const renderedPreview = "pre-mutation preview text";
    const preRow = importRow({ fileName: "2026/07/17/rollout-pre.jsonl", cwd: "/ws/pre", preview: renderedPreview, selected: true });
    const dom = fakeImportDom({
      profileValue: "tmp-a",
      profileOptions: [
        { id: "system", label: "System (current environment)" },
        { id: "tmp-a", label: "tmp-a" },
      ],
      listEmptyText: null,
      rollouts: [preRow],
      rolloutsFor: "tmp-a",
      previewFor: "2026/07/17/rollout-pre.jsonl",
      statsLines: ["3 reasoning dropped"],
      notices: ["pre notice"],
      modelValue: "glm-5.2",
      modelOptions: [{ id: "glm-5.2", name: "GLM-5.2" }],
      importButton: { label: "Import & open", disabled: false },
    });
    const facade = buildImportFacade(dom);
    // The async read runs synchronously up to its first await — the snapshot
    // exists by the time the promise is handed back.
    const pending = facade.codexImportState();
    // Synchronous mutation of EVERY cell field models a React commit landing
    // during the digest await (the exact H1 tear: rows of profile A with
    // profile B's stamp). The payload must equal the PRE-mutation values on
    // ALL fields — moving any single field's DOM read past the await turns
    // exactly that field's assert red.
    dom.cell.open = false;
    dom.cell.profileValue = "system";
    dom.cell.profileOptions = [{ id: "system", label: "System (current environment)" }];
    dom.cell.listEmptyText = "Loading sessions…";
    dom.cell.listSettled = false;
    dom.cell.rollouts = [importRow({ fileName: "2026/07/16/rollout-post.jsonl", cwd: null, preview: null, selected: false })];
    // The already-materialized row object is ALSO mutated in place — this
    // discriminates the read MOMENT of every row field (redactRolloutRow
    // captures all six at entry, inside the same synchronous block).
    preRow.fileName = "2026/07/16/rollout-post.jsonl";
    preRow.timestamp = "post";
    preRow.size = "post";
    preRow.cwd = null;
    preRow.preview = "post-mutation preview text";
    preRow.selected = false;
    dom.cell.rolloutsFor = "system";
    dom.cell.previewSettled = false;
    dom.cell.previewFor = "2026/07/16/rollout-post.jsonl";
    dom.cell.statsLines = ["1 images omitted"];
    dom.cell.notices = ["post notice"];
    dom.cell.modelValue = "gpt-x";
    dom.cell.modelOptions = [{ id: "gpt-x", name: "GPT X" }];
    dom.cell.importButton = { label: "Importing…", disabled: true };
    const state = await pending;
    const expectedDigest = createHash("sha256").update(renderedPreview, "utf8").digest("hex").slice(0, 12);
    expect(state).toEqual({
      paneMounted: true,
      open: true,
      profileId: "tmp-a",
      profileOptions: [
        { id: "system", label: "System (current environment)" },
        { id: "tmp-a", label: "tmp-a" },
      ],
      listLoading: false,
      listEmptyText: null,
      rollouts: [
        {
          fileName: "2026/07/17/rollout-pre.jsonl",
          timestamp: "2026-07-17 03:14 UTC",
          size: "12.3 KB",
          cwdRendered: true,
          preview: { rendered: true, length: renderedPreview.length, sha256_12: expectedDigest },
          selected: true,
        },
      ],
      rolloutsFor: "tmp-a",
      previewLoading: false,
      previewFor: "2026/07/17/rollout-pre.jsonl",
      statsLines: ["3 reasoning dropped"],
      notices: ["pre notice"],
      modelValue: "glm-5.2",
      modelOptions: [{ id: "glm-5.2", name: "GLM-5.2" }],
      importDisabled: false,
      importing: false,
    });
  });

  it("classifies the list-loading placeholder honestly (listLoading true, listEmptyText null while loading)", async () => {
    const dom = fakeImportDom({ listEmptyText: "Loading sessions…" });
    const state = await buildImportFacade(dom).codexImportState();
    expect(state.listLoading).toBe(true);
    expect(state.listEmptyText).toBeNull();
  });

  it("codexImportOpen(true) clicks the pane's own entry button and settles on the dialog mounting; pane_not_mounted / button_not_present refusals", async () => {
    const dom = fakeImportDom({ open: false });
    const pane = fakePaneForImport();
    pane.clickImportSession = vi.fn(() => {
      dom.cell.open = true;
      return true;
    });
    await expect(buildImportFacade(dom, pane).codexImportOpen(true)).resolves.toEqual({ ok: true });
    expect(pane.clickImportSession).toHaveBeenCalledTimes(1);

    await expect(buildImportFacade(fakeImportDom({ open: false }), fakePaneForImport(false)).codexImportOpen(true)).resolves.toEqual({
      ok: false,
      reason: "pane_not_mounted",
    });
    await expect(buildImportFacade(fakeImportDom({ open: false }), fakePaneForImport(true, false)).codexImportOpen(true)).resolves.toEqual({
      ok: false,
      reason: "button_not_present",
    });
  });

  it("codexImportOpen(false) clicks the dialog's own Close button; already-closed is an idempotent ok", async () => {
    const dom = fakeImportDom();
    await expect(buildImportFacade(dom).codexImportOpen(false)).resolves.toEqual({ ok: true });
    expect(dom.clickClose).toHaveBeenCalledTimes(1);
    await expect(buildImportFacade(fakeImportDom({ open: false })).codexImportOpen(false)).resolves.toEqual({ ok: true });
  });

  it("codexImportSetProfile drives the REAL select and settles on the list settled AND stamped with this profile; unknown_profile / dialog_not_open refuse", async () => {
    const dom = fakeImportDom();
    await expect(buildImportFacade(dom).codexImportSetProfile("tmp-a")).resolves.toEqual({ ok: true });
    expect(dom.setProfile).toHaveBeenCalledWith("tmp-a");
    await expect(buildImportFacade(dom).codexImportSetProfile("nope")).resolves.toEqual({ ok: false, reason: "unknown_profile" });
    await expect(buildImportFacade(fakeImportDom({ open: false })).codexImportSetProfile("tmp-a")).resolves.toEqual({
      ok: false,
      reason: "dialog_not_open",
    });
  });

  it("codexImportSelectRollout clicks the row's own radio by index and settles on the preview stamped with that row's fileName; unknown_rollout refuses", async () => {
    // The rendered list is stamped with the profile the select names — the
    // W4-F0e list_stale guard is not what this test discriminates.
    const dom = fakeImportDom({ profileValue: "tmp-a", rollouts: [importRow(), importRow()], rolloutsFor: "tmp-a" });
    await expect(buildImportFacade(dom).codexImportSelectRollout(1)).resolves.toEqual({ ok: true });
    expect(dom.clickRolloutAt).toHaveBeenCalledWith(1);
    await expect(buildImportFacade(dom).codexImportSelectRollout(5)).resolves.toEqual({ ok: false, reason: "unknown_rollout" });
  });

  // ── identity-gated settle discriminants (W4-F0c finding B). Each staged
  // fake advances its phase script on the settle predicate's own settled()
  // reads, so a facade that resolves early reads the phase it stopped in —
  // and the post-settle state assertions catch a wrong-selection "ok".
  // Verified discriminating: with the identity condition removed from the
  // settle (listSettled()/previewSettled() alone), all four go red. ──

  it("identity settle (list, stale window): a SETTLED previous-profile list — old rows + old stamp, the passive-effect window after the select commit — does not satisfy codexImportSetProfile", async () => {
    const dom = fakeImportDom({
      profileValue: "system",
      rollouts: [importRow({ fileName: "rollout-old.jsonl" })],
      rolloutsFor: "system",
    });
    // Staged product timeline: polls 1-3 the PREVIOUS profile's settled
    // rows+stamp; 4-5 loading; 6+ the new profile's stamped reply.
    dom.setProfile = vi.fn((id: string) => {
      if (!dom.cell.profileOptions.some((o) => o.id === id)) return false;
      dom.cell.profileValue = id;
      return true;
    });
    let polls = 0;
    dom.listSettled = () => {
      polls += 1;
      if (polls <= 3) return true;
      if (polls <= 5) return false;
      dom.cell.rollouts = [importRow({ fileName: "rollout-new.jsonl" })];
      dom.cell.rolloutsFor = "tmp-a";
      return true;
    };
    const facade = buildImportFacade(dom);
    await expect(facade.codexImportSetProfile("tmp-a")).resolves.toEqual({ ok: true });
    // Resolved only once the NEW profile's stamped result was in the DOM —
    // a timing settle would have returned ok during the stale window.
    const state = await facade.codexImportState();
    expect(state.rolloutsFor).toBe("tmp-a");
    expect(state.rollouts.map((r) => r.fileName)).toEqual(["rollout-new.jsonl"]);
    expect(polls).toBeGreaterThanOrEqual(6);
  });

  it("identity settle (list, stale reply): a reply to the OLD profile landing settled AFTER the new pick — old stamp — does not satisfy; the poll outlasts it until the new stamped reply", async () => {
    const dom = fakeImportDom({
      profileValue: "system",
      rollouts: [importRow({ fileName: "rollout-old.jsonl" })],
      rolloutsFor: "system",
    });
    dom.setProfile = vi.fn((id: string) => {
      if (!dom.cell.profileOptions.some((o) => o.id === id)) return false;
      dom.cell.profileValue = id;
      return true;
    });
    // Staged timeline: polls 1-2 loading (the effect reset ran); 3-5 the OLD
    // profile's in-flight reply lands SETTLED with its old stamp; 6+ the new
    // profile's stamped reply. No timing gate can close this race — the
    // stale reply is a legally settled DOM.
    let polls = 0;
    dom.listSettled = () => {
      polls += 1;
      if (polls <= 2) return false;
      if (polls <= 5) return true;
      dom.cell.rollouts = [importRow({ fileName: "rollout-new.jsonl" })];
      dom.cell.rolloutsFor = "tmp-a";
      return true;
    };
    const facade = buildImportFacade(dom);
    await expect(facade.codexImportSetProfile("tmp-a")).resolves.toEqual({ ok: true });
    const state = await facade.codexImportState();
    expect(state.rolloutsFor).toBe("tmp-a");
    expect(state.rollouts.map((r) => r.fileName)).toEqual(["rollout-new.jsonl"]);
    expect(polls).toBeGreaterThanOrEqual(6);
  });

  it("identity settle (preview, stale window): a SETTLED previous-file preview with its old stamp does not satisfy codexImportSelectRollout — settle keys on the fileName captured BEFORE the click", async () => {
    const dom = fakeImportDom({
      profileValue: "tmp-a",
      rollouts: [importRow({ fileName: "rollout-a.jsonl", selected: true }), importRow({ fileName: "rollout-b.jsonl" })],
      rolloutsFor: "tmp-a",
      previewFor: "rollout-a.jsonl",
      statsLines: ["3 reasoning dropped"],
    });
    // The post-click re-render empties the rendered rows: a facade that
    // captured the row identity AFTER the click would read nothing and
    // refuse — capture must precede the click.
    dom.clickRolloutAt = vi.fn((index: number) => {
      const inRange = index >= 0 && index < dom.cell.rollouts.length;
      dom.cell.rollouts = [];
      return inRange;
    });
    let polls = 0;
    dom.previewSettled = () => {
      polls += 1;
      if (polls <= 3) return true;
      if (polls <= 5) return false;
      dom.cell.previewFor = "rollout-b.jsonl";
      dom.cell.statsLines = ["1 images omitted"];
      return true;
    };
    const facade = buildImportFacade(dom);
    await expect(facade.codexImportSelectRollout(1)).resolves.toEqual({ ok: true });
    const state = await facade.codexImportState();
    expect(state.previewFor).toBe("rollout-b.jsonl");
    expect(state.statsLines).toEqual(["1 images omitted"]);
    expect(polls).toBeGreaterThanOrEqual(6);
  });

  it("identity settle (preview, stale reply): the OLD row's preview landing settled AFTER the new pick — old stamp — does not satisfy; the poll outlasts it", async () => {
    const dom = fakeImportDom({
      profileValue: "tmp-a",
      rollouts: [importRow({ fileName: "rollout-a.jsonl", selected: true }), importRow({ fileName: "rollout-b.jsonl" })],
      rolloutsFor: "tmp-a",
      previewFor: null,
      statsLines: [],
    });
    dom.clickRolloutAt = vi.fn((index: number) => index >= 0 && index < dom.cell.rollouts.length);
    // Staged timeline: polls 1-2 loading; 3-5 the OLD row's reply lands
    // SETTLED stamped rollout-a; 6+ the clicked row's stamped preview.
    let polls = 0;
    dom.previewSettled = () => {
      polls += 1;
      if (polls <= 2) return false;
      if (polls <= 5) {
        dom.cell.previewFor = "rollout-a.jsonl";
        dom.cell.statsLines = ["3 reasoning dropped"];
        return true;
      }
      dom.cell.previewFor = "rollout-b.jsonl";
      dom.cell.statsLines = ["1 images omitted"];
      return true;
    };
    const facade = buildImportFacade(dom);
    await expect(facade.codexImportSelectRollout(1)).resolves.toEqual({ ok: true });
    const state = await facade.codexImportState();
    expect(state.previewFor).toBe("rollout-b.jsonl");
    expect(state.statsLines).toEqual(["1 images omitted"]);
    expect(polls).toBeGreaterThanOrEqual(6);
  });

  it("list-staleness guard (W4-F0e finding H3): a stale window where the OLD and NEW profile carry the SAME relative fileName — selectRollout refuses list_stale BEFORE any click, the old settled preview does not satisfy; after the identity settle the same call succeeds", async () => {
    // fileName is relative to a profile's sessions dir, so a cross-profile
    // name collision is legal. Without the guard, the fileName captured off
    // the OLD profile's rows equals the OLD settled preview's stamp, and the
    // identity settle is satisfied INSTANTLY — a wrong-profile ok.
    const sharedFileName = "2026/07/17/rollout-shared.jsonl";
    const dom = fakeImportDom({
      // The select already names the NEW profile, but the rendered list is
      // still the OLD profile's settled reply (the passive-effect window),
      // with a settled preview for the SAME relative fileName.
      profileValue: "tmp-a",
      rollouts: [importRow({ fileName: sharedFileName })],
      rolloutsFor: "system",
      previewFor: sharedFileName,
    });
    const facade = buildImportFacade(dom);
    await expect(facade.codexImportSelectRollout(0)).resolves.toEqual({ ok: false, reason: "list_stale" });
    expect(dom.clickRolloutAt).not.toHaveBeenCalled();
    // The NEW profile's stamped reply lands (identity settle completed) —
    // legally rendering the same relative fileName — and the same call is ok.
    dom.cell.rolloutsFor = "tmp-a";
    await expect(facade.codexImportSelectRollout(0)).resolves.toEqual({ ok: true });
    expect(dom.clickRolloutAt).toHaveBeenCalledTimes(1);
  });

  it("list-staleness guard: a loading list (no data-rollouts-for stamp yet) refuses list_stale — fail-closed and distinct from unknown_rollout", async () => {
    const dom = fakeImportDom({ profileValue: "tmp-a", rollouts: [importRow()], rolloutsFor: null });
    await expect(buildImportFacade(dom).codexImportSelectRollout(0)).resolves.toEqual({ ok: false, reason: "list_stale" });
    expect(dom.clickRolloutAt).not.toHaveBeenCalled();
  });

  it("codexImportSetModel drives the REAL model select; unknown_model for a value outside the rendered options (or no select yet)", async () => {
    const dom = fakeImportDom({ modelOptions: [{ id: "glm-5.2", name: "GLM-5.2" }] });
    await expect(buildImportFacade(dom).codexImportSetModel("glm-5.2")).resolves.toEqual({ ok: true });
    expect(dom.setModel).toHaveBeenCalledWith("glm-5.2");
    await expect(buildImportFacade(dom).codexImportSetModel("gpt-x")).resolves.toEqual({ ok: false, reason: "unknown_model" });
  });

  it("codexImportApply: success = the dialog closes; a fresh refusal notice = import_refused; a disabled button = import_disabled (no click fired)", async () => {
    const successDom = fakeImportDom();
    successDom.clickImport = vi.fn(() => {
      successDom.cell.open = false;
      return true;
    });
    await expect(buildImportFacade(successDom).codexImportApply()).resolves.toEqual({ ok: true });

    const refusedDom = fakeImportDom();
    refusedDom.clickImport = vi.fn(() => {
      refusedDom.cell.notices = ["That session file is too large to import (32 MiB limit)."];
      return true;
    });
    await expect(buildImportFacade(refusedDom).codexImportApply()).resolves.toEqual({ ok: false, reason: "import_refused" });

    const disabledDom = fakeImportDom({ importButton: { label: "Import & open", disabled: true } });
    await expect(buildImportFacade(disabledDom).codexImportApply()).resolves.toEqual({ ok: false, reason: "import_disabled" });
  });
});

describe("automation facade — sidebar row-cut probe/driver", () => {
  /** Builds a facade wired ONLY for the sidebar methods — every other DOM/store slot keeps its real default (never exercised here). The padding is positional by necessity; `tsc` red-lines a miscount because `SidebarDom` fits no earlier slot. */
  function buildFacade(sidebarDom: SidebarDom) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,

      sidebarDom,
    );
  }

  function group(overrides: Partial<SidebarGroupDomFacts> = {}): SidebarGroupDomFacts {
    return {
      workspace: "/ws/alpha",
      label: "alpha",
      expanded: true,
      rowTitles: ["one", "two", "three", "four", "five"],
      more: { label: "Show 7 more", expanded: false },
      ...overrides,
    };
  }

  /** A fake whose `groups()` reads mutable cell state, so a driver test can make the click actually change the rendered list — the thing the facade waits on. */
  function fakeSidebarDom(initial: SidebarGroupDomFacts[], onClick?: (cell: { groups: SidebarGroupDomFacts[] }) => void): SidebarDom & {
    cell: { groups: SidebarGroupDomFacts[]; query: string };
  } {
    const cell = { groups: initial, query: "" };
    return {
      cell,
      groups: () => cell.groups,
      clickMore: vi.fn<(workspace: string) => boolean>((workspace) => {
        const target = cell.groups.find((g) => g.workspace === workspace);
        if (!target || target.more === null) {
          return false;
        }
        onClick?.(cell);
        return true;
      }),
      filterQuery: () => cell.query,
      setFilter: vi.fn<(query: string) => boolean>((query) => {
        cell.query = query;
        return true;
      }),
    };
  }

  it("sidebarGroups forwards the drawn facts verbatim — the probe adds no interpretation of its own", () => {
    const groups = [group(), group({ workspace: "/ws/beta", label: "beta", rowTitles: ["solo"], more: null })];
    expect(buildFacade(fakeSidebarDom(groups)).sidebarGroups()).toEqual(groups);
  });

  it("refuses a workspace that draws no group (unknown_workspace) without clicking anything", async () => {
    const dom = fakeSidebarDom([group()]);
    await expect(buildFacade(dom).sidebarShowMore("/ws/missing")).resolves.toEqual({
      ok: false,
      reason: "unknown_workspace",
    });
    expect(dom.clickMore).not.toHaveBeenCalled();
  });

  it("refuses a group that takes no cut (no_cut) — never offers what the UI doesn't render", async () => {
    const dom = fakeSidebarDom([group({ more: null })]);
    await expect(buildFacade(dom).sidebarShowMore("/ws/alpha")).resolves.toEqual({ ok: false, reason: "no_cut" });
    expect(dom.clickMore).not.toHaveBeenCalled();
  });

  it("clicks the real toggle and resolves only once the drawn row count actually moves", async () => {
    const dom = fakeSidebarDom([group()], (cell) => {
      cell.groups = [group({ rowTitles: [...group().rowTitles, "six", "seven"], more: { label: "Show less", expanded: true } })];
    });
    await expect(buildFacade(dom).sidebarShowMore("/ws/alpha")).resolves.toEqual({ ok: true });
    expect(dom.clickMore).toHaveBeenCalledWith("/ws/alpha");
  });

  it("reports did_not_commit when the click leaves the drawn list unchanged — a click is not an outcome", async () => {
    const dom = fakeSidebarDom([group()]);
    await expect(atDeadline(() => buildFacade(dom).sidebarShowMore("/ws/alpha"), 500)).resolves.toEqual({
      ok: false,
      reason: "did_not_commit",
    });
  });

  it("sidebarFilter types into the real input (the empty query clears it)", async () => {
    const dom = fakeSidebarDom([group()]);
    const facade = buildFacade(dom);
    await expect(facade.sidebarFilter("borg")).resolves.toEqual({ ok: true });
    expect(dom.cell.query).toBe("borg");
    await expect(facade.sidebarFilter("")).resolves.toEqual({ ok: true });
    expect(dom.cell.query).toBe("");
  });

  it("reports no_search_input when the sidebar isn't on screen", async () => {
    const dom = fakeSidebarDom([]);
    dom.setFilter = vi.fn<(query: string) => boolean>(() => false);
    await expect(buildFacade(dom).sidebarFilter("x")).resolves.toEqual({ ok: false, reason: "no_search_input" });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// S2 — the replay pult on the facade
// ─────────────────────────────────────────────────────────────────────────

describe("automation facade — replay* (S2)", () => {
  /** A recorded session as the host replays it back on attach: user text, assistant text, a tool call + its result, a closing line. */
  function recordedHistory(): WireHistoryItem[] {
    return [
      { id: "h1", createdAt: 1, message: { role: "user", content: "build me a thing" } },
      { id: "h2", createdAt: 2, message: { role: "assistant", content: [{ type: "text", text: "on it" }] } },
      {
        id: "h3",
        createdAt: 3,
        message: {
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "tc1", toolName: "Bash", input: { command: "ls" } }],
        },
      },
      {
        id: "h4",
        createdAt: 4,
        message: {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "tc1", toolName: "Bash", text: "a.txt", status: "success" }],
        },
      },
      { id: "h5", createdAt: 5, message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ];
  }

  /**
   * Deterministic stand-in for `setTimeout` (the `ReplayTimer` DI seam): a
   * frame fires only when the test says so, so nothing here depends on real
   * elapsed time and no stray callback outlives the test.
   */
  function fakeReplayTimer() {
    const pending = new Map<number, { fn: () => void; ms: number }>();
    let nextHandle = 0;
    const timer: ReplayTimer = {
      set(fn, ms) {
        nextHandle += 1;
        pending.set(nextHandle, { fn, ms });
        return nextHandle;
      },
      clear(handle) {
        pending.delete(handle as number);
      },
    };
    return {
      timer,
      armed: () => pending.size,
      delays: () => [...pending.values()].map((entry) => entry.ms),
      /** Fires every timer armed AT CALL TIME; a frame re-armed by the tick waits for the next call. */
      fire(): void {
        for (const [handle, entry] of [...pending]) {
          pending.delete(handle);
          entry.fn();
        }
      },
    };
  }

  /** `keydown` registrar with no DOM: this renderer's vitest runs in `node`, so a real KeyboardEvent is unavailable by construction. */
  function fakeKeyTarget() {
    const listeners: ((event: ReplayKeyEvent) => void)[] = [];
    let prevented = 0;
    const target: ReplayHotkeyTarget = {
      addEventListener(_type: "keydown", listener: (event: ReplayKeyEvent) => void): void {
        listeners.push(listener);
      },
    };
    return {
      target,
      prevented: () => prevented,
      press(key: string, on: { tagName?: string; isContentEditable?: boolean } | null = null): void {
        for (const listener of listeners) {
          listener({
            key,
            target: on,
            preventDefault: () => {
              prevented += 1;
            },
          });
        }
      },
    };
  }

  /** Builds a facade wired ONLY for the replay methods — every other DOM/store slot keeps its own real default (never exercised by these tests). */
  function buildFacade(
    registry: TabRegistry,
    tabsStore: TabsStoreApi,
    replayStore: ReplayStoreApi,
    replayTimer?: ReplayTimer,
    // S8.2/S8.3: an ISOLATED child-layout store (the singleton is shared with
    // the childOpen suites) and the click seam the auto-close presses.
    layoutStore?: ChildLayoutStoreApi,
    childCloseDom?: ChildCloseDom,
  ) {
    return createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      layoutStore, // 29 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      undefined, // 31 dockDom
      undefined, // 32 workflowStepsDom
      undefined, // 33 visionPaneDom
      replayStore, // 35
      replayTimer, // 36
      childCloseDom, // 37
    );
  }

  /**
   * A ready tab hydrated from `recordedHistory()` (4 transcript blocks — the
   * tool-role item pairs into the tool_call card), plus an ISOLATED replay
   * store.
   *
   * The tab's `SessionSurface` is reported MOUNTED (S12) unless
   * `surfaceOnScreen` says otherwise: that mount is what the replay store
   * derives `rootOnScreen` from, and it is a fact of React's tree, not of the
   * replay — the tab being looked at has its surface up whether or not
   * anything is armed. Without it the store is fail-closed and every root
   * command answers `off_screen`.
   */
  function setupRecordedTab(tabId = "tab-a", workspace = "/ws/a", sessionId = "sess-a", surfaceOnScreen = true) {
    const ready = setupReadyTab(tabId, workspace, sessionId);
    ready.port.emit({ type: "session_history", sessionId, items: recordedHistory(), truncated: false });
    const replayStore = createReplayStore();
    if (surfaceOnScreen) {
      replayStore.getState().surfaceMounted(tabId);
    }
    return { ...ready, store: ready.registry.getStore(tabId)!, replayStore };
  }

  it("(a) refuses to arm an unknown tab, an empty transcript, or a tab mid-turn", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(facade.replayArm("no-such-tab")).toEqual({ ok: false, reason: "unknown_tab" });

    // `empty_transcript` is the FACADE's refusal: replay.ts's own `arm` accepts
    // an empty list happily (it has no notion of "worth replaying").
    const blank = setupReadyTab("tab-blank", "/ws/b", "sess-b");
    const blankReplay = createReplayStore();
    const blankFacade = buildFacade(blank.registry, blank.tabsStore, blankReplay);
    expect(blankFacade.replayArm("tab-blank")).toEqual({ ok: false, reason: "empty_transcript" });
    expect(blankReplay.getState().armed).toBeNull();

    store.setState({ turn: { status: "running", turnId: "t1", requestId: "r1" } });
    expect(facade.replayArm(tabId)).toEqual({ ok: false, reason: "busy" });
    expect(replayStore.getState().armed).toBeNull();
    expect(store.getState().transcript).toHaveLength(4);
  });

  it("(b) arming blanks the tab's transcript, reports the timeline length, and refuses a second arm", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);
    const total = store.getState().transcript.length;
    expect(total).toBe(4);

    // No tabId ⇒ the active tab.
    expect(tabsStore.getState().activeTabId).toBe(tabId);
    expect(facade.replayArm()).toEqual({ ok: true });

    expect(store.getState().transcript).toEqual([]);
    expect(facade.replayState().armed).toEqual({ rootTabId: tabId });
    expect(facade.replayState().root).toEqual({ cursor: 0, total, playing: false });

    expect(facade.replayArm()).toEqual({ ok: false, reason: "already_armed" });
    expect(facade.replayArm(tabId)).toEqual({ ok: false, reason: "already_armed" });
  });

  it("(c) step reveals one block at a time — fresh id, byte-identical payload; seek jumps the cursor", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);
    const original = store.getState().transcript;
    expect(facade.replayArm(tabId)).toEqual({ ok: true });

    expect(facade.replayStep(tabId)).toEqual({ ok: true });
    const shown = store.getState().transcript;
    expect(shown).toHaveLength(1);
    // The id is rewritten (MessageList only animates ids it has never seen)…
    expect(shown[0]!.id).not.toBe(original[0]!.id);
    expect(shown[0]!.id.startsWith(`${original[0]!.id}~r`)).toBe(true);
    // …and NOTHING else is.
    expect({ ...shown[0]!, id: original[0]!.id }).toEqual(original[0]);

    expect(facade.replaySeek(tabId, 3)).toEqual({ ok: true });
    expect(store.getState().transcript).toHaveLength(3);
    expect(facade.replayState().root?.cursor).toBe(3);
    // The tool card keeps the toolCallId the Open button and every probe address it by.
    const toolCard = store.getState().transcript[2]!;
    expect(toolCard.kind).toBe("tool_call");
    expect(toolCard).toMatchObject({ toolCallId: "tc1" });

    expect(facade.replayStep(tabId, -2)).toEqual({ ok: true });
    expect(facade.replayState().root?.cursor).toBe(1);
  });

  it("(d) play arms exactly one frame timer; firing it grows the transcript by one and re-arms", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);
    facade.replayArm(tabId);

    expect(clock.armed()).toBe(0);
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
    expect(clock.armed()).toBe(1);

    clock.fire();
    expect(store.getState().transcript).toHaveLength(1);
    expect(facade.replayState().root).toMatchObject({ cursor: 1, playing: true });
    expect(clock.armed()).toBe(1);

    expect(facade.replayPause(tabId)).toEqual({ ok: true });
    expect(clock.armed()).toBe(0);
    expect(store.getState().transcript).toHaveLength(1);

    // Toggle resumes from where the pause left it, never from the start.
    expect(facade.replayToggle(tabId)).toEqual({ ok: true });
    clock.fire();
    expect(store.getState().transcript).toHaveLength(2);
  });

  it("(e) disarm restores the ORIGINAL transcript, ids included, and every driver then refuses", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);
    const original = store.getState().transcript;
    const originalIds = original.map((block) => block.id);

    facade.replayArm(tabId);
    facade.replayStep(tabId, 2);
    expect(store.getState().transcript).toHaveLength(2);

    expect(facade.replayDisarm(tabId)).toEqual({ ok: true });
    expect(store.getState().transcript).toEqual(original);
    expect(store.getState().transcript.map((block) => block.id)).toEqual(originalIds);
    expect(facade.replayState().armed).toBeNull();
    expect(facade.replayState().root).toBeNull();

    expect(facade.replayDisarm(tabId)).toEqual({ ok: false, reason: "not_armed" });
    expect(facade.replayStep(tabId)).toEqual({ ok: false, reason: "not_armed" });
    expect(facade.replayPlay(tabId)).toEqual({ ok: false, reason: "not_armed" });
    expect(facade.replaySeek(tabId, 0)).toEqual({ ok: false, reason: "not_armed" });

    // Re-arming after a disarm works, and starts from the restored originals.
    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    expect(facade.replayState().root?.total).toBe(original.length);
  });

  it("(f) setParams folds usable fields, drops garbage without failing, and reframes without losing the cursor", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);

    // Params are settings, not session state: tunable before anything is armed.
    expect(facade.replaySetParams(tabId, { speed: 2 })).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(2);

    expect(facade.replaySetParams(tabId, { speed: "fast", stepMs: -5, nonsense: true })).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(2);
    expect(facade.replayState().params.stepMs).toBe(DEFAULT_REPLAY_PARAMS.stepMs);
    expect(facade.replaySetParams(tabId, null)).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(2);

    facade.replayArm(tabId);
    facade.replayStep(tabId, 2);
    facade.replayPlay(tabId);
    const before = clock.delays();
    expect(before).toHaveLength(1);

    expect(facade.replaySetParams(tabId, { speed: 4 })).toEqual({ ok: true });
    // Same place in the film, half the wait for the next frame.
    expect(facade.replayState().root?.cursor).toBe(2);
    expect(clock.delays()).toEqual([before[0]! / 2]);
  });

  it("(g) hotkeys drive the facade, but only while armed and never from a text field", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);
    const keys = fakeKeyTarget();
    installReplayHotkeys(keys.target, facade, replayStore);

    // Nothing armed: the key isn't even claimed, so the app keeps it.
    keys.press(" ");
    expect(keys.prevented()).toBe(0);
    expect(facade.replayState().root).toBeNull();

    facade.replayArm(tabId);
    keys.press(" ");
    expect(keys.prevented()).toBe(1);
    expect(facade.replayState().root?.playing).toBe(true);

    // A space typed into the composer stays a space.
    keys.press(" ", { tagName: "TEXTAREA" });
    keys.press(" ", { isContentEditable: true });
    expect(keys.prevented()).toBe(1);
    expect(facade.replayState().root?.playing).toBe(true);

    keys.press("ArrowRight");
    expect(facade.replayState().root?.cursor).toBe(1);
    keys.press("ArrowLeft");
    expect(facade.replayState().root?.cursor).toBe(0);
    keys.press("End");
    expect(facade.replayState().root?.cursor).toBe(4);
    keys.press("Home");
    expect(facade.replayState().root?.cursor).toBe(0);

    keys.press("]");
    expect(facade.replayState().params.speed).toBe(1.5);
    keys.press("[");
    expect(facade.replayState().params.speed).toBe(1);

    keys.press("Backspace");
    expect(facade.replayState().armed).toBeNull();
    expect(store.getState().transcript).toHaveLength(4);
    // An unbound key is never claimed.
    const prevented = keys.prevented();
    facade.replayArm(tabId);
    keys.press("q");
    expect(keys.prevented()).toBe(prevented);
  });

  it("(h) snapshot() reports the replayed prefix — the machine-readable probe a live smoke reads", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    facade.replayArm(tabId);
    expect(facade.snapshot().states[tabId]?.transcript).toEqual([]);

    facade.replayStep(tabId, 2);
    expect(facade.snapshot().states[tabId]?.transcript).toHaveLength(2);

    facade.replayDisarm(tabId);
    expect(facade.snapshot().states[tabId]?.transcript).toHaveLength(4);
  });

  it("(i) target addressing: \"root\" is explicit (an accepted child takes focus), a malformed target and an unknown child are refused", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const facade = buildFacade(registry, tabsStore, replayStore);
    facade.replayArm(tabId);

    expect(facade.replaySeek(tabId, 2, "root")).toEqual({ ok: true });
    expect(facade.replayState().root?.cursor).toBe(2);

    // S13 (§11 finding D7): a `{child}` naming a child the store never
    // accepted is `unknown_child` — the child-level twin of `unknown_tab`.
    // The store answers an unknown key with silence, so the pin that stood
    // here recorded `ok` for a typo that moved nothing, on the grounds that
    // "the facade cannot know which children a mounted view has offered". It
    // can: it holds the replay store and reads `children` on every command.
    expect(facade.replaySeek(tabId, 1, { child: "tc-nope" })).toEqual({ ok: false, reason: "unknown_child" });
    expect(facade.replayPlay(tabId, { child: "tc-nope" })).toEqual({ ok: false, reason: "unknown_child" });
    // `pause` is exempt from the FRAME gate, never from the address check.
    expect(facade.replayPause(tabId, { child: "tc-nope" })).toEqual({ ok: false, reason: "unknown_child" });
    expect(facade.replayState().root?.cursor).toBe(2);

    // The same call naming a child the view HAS offered is honoured.
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));
    expect(facade.replaySeek(tabId, 1, { child: "tc-1" })).toEqual({ ok: true });
    expect(facade.replayState().children).toEqual([
      { spawnToolCallId: "tc-1", cursor: 1, total: 2, playing: true },
    ]);

    expect(facade.replayStep(tabId, 1, 42 as unknown as ReplayFocus)).toEqual({ ok: false, reason: "bad_target" });
    expect(facade.replayPlay(tabId, null as unknown as ReplayFocus)).toEqual({ ok: false, reason: "bad_target" });
    expect(facade.replayState().root?.cursor).toBe(2);
  });

  // ── S8.1 (§11 finding B) ────────────────────────────────────────────────
  //
  // Found live: `arm` on a tab that no longer existed refused honestly, while
  // `disarm` on the SAME dead uuid answered `ok` and tore down the replay
  // running on a real tab. Seven of the eight routes carried a tabId they
  // never looked at.

  it("(j) a command addressed to ANOTHER ready tab is refused — the armed tab's film does not move", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
    expect(facade.replayState().root?.playing).toBe(true);

    expect(facade.replayPause("tab-b")).toEqual({ ok: false, reason: "not_armed_for_tab" });
    expect(facade.replayState().root?.playing).toBe(true);
    expect(facade.replayDisarm("tab-b")).toEqual({ ok: false, reason: "not_armed_for_tab" });
    expect(facade.replayState().armed).toEqual({ rootTabId: tabId });

    // The armed tab's own commands still work.
    expect(facade.replaySeek(tabId, 5)).toEqual({ ok: true });
  });

  it("(k) a stale tabId cannot hijack a live replay: disarm on a dead uuid refuses and leaves the film untouched", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);
    const dead = "00000000-0000-0000-0000-000000000000";

    facade.replayArm(tabId);
    facade.replaySeek(tabId, 2);
    const shown = store.getState().transcript;
    expect(shown).toHaveLength(2);

    // S9.1 moved `disarm`'s guard order: it answers from the pult's own state
    // first (something IS armed, and it is not this id), so the refusal names
    // the real reason rather than the tab's absence. The property this pin
    // exists for is untouched — the film does not move and stays armed.
    expect(facade.replayDisarm(dead)).toEqual({ ok: false, reason: "not_armed_for_tab" });
    expect(facade.replayPause(dead)).toEqual({ ok: false, reason: "unknown_tab" });
    expect(facade.replaySetParams(dead, { speed: 9 })).toEqual({ ok: false, reason: "unknown_tab" });

    expect(facade.replayState().armed).toEqual({ rootTabId: tabId });
    expect(facade.replayState().params.speed).toBe(DEFAULT_REPLAY_PARAMS.speed);
    // The visible prefix is byte-identical to what it was before the refusals.
    expect(store.getState().transcript).toEqual(shown);
  });

  it("(l) a known tab with nothing armed is `not_armed`, never `not_armed_for_tab`", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(facade.replayPause(tabId)).toEqual({ ok: false, reason: "not_armed" });
    expect(facade.replayToggle(tabId)).toEqual({ ok: false, reason: "not_armed" });
    // Params are settings, not session state — still tunable with nothing armed.
    expect(facade.replaySetParams(tabId, { speed: 2 })).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(2);
  });

  // ── S8.2 (§11 finding C) ────────────────────────────────────────────────

  it("(m) the frame flag follows the MOUNTED surface, not the layout — and dies with the arming", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const layout = createChildLayoutStore();
    const facade = buildFacade(registry, tabsStore, replayStore, undefined, layout);

    facade.replayArm(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);

    // S12: the layout write itself no longer answers this question. Layout B
    // renders `ChildHistoryPane` INSTEAD of the master `SessionSurface`
    // (App.tsx's `childView.kind === "child"` branch), and it is React
    // unmounting that surface that the store hears.
    layout.getState().open(tabId, "tc-1");
    replayStore.getState().surfaceUnmounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);

    layout.getState().enterSplit(tabId); // split renders both — the master is mounted again
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);

    // `open` on a split ADDS a row and stays split (child-layout.ts's own
    // reducer) — nothing unmounts, so nothing changes here.
    layout.getState().open(tabId, "tc-2");
    expect(facade.replayState().rootOnScreen).toBe(true);
    layout.getState().exitSplit(tabId);
    replayStore.getState().surfaceUnmounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);

    layout.getState().close(tabId);
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);

    // Disarming ends the frame question along with the film: with nothing
    // armed there is no root to be in frame, and the surface — still mounted,
    // because the tab is still on screen — does not make one.
    facade.replayDisarm(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);
    layout.getState().open(tabId, "tc-3");
    expect(facade.replayState().rootOnScreen).toBe(false);

    // …and the mount that outlived the disarm is what makes the next arming
    // live at once — no second seam, no re-mount (S12 pin (d)).
    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    expect(facade.replayState().rootOnScreen).toBe(true);
  });

  it("(n) childDoneCloseMs closes a finished child's pane by a REAL click, once, and only in layout B", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout, closeDom);

    facade.replayArm(tabId);
    expect(facade.replaySetParams(tabId, { childDoneCloseMs: 500 })).toEqual({ ok: true });
    layout.getState().open(tabId, "tc-1");
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));

    // Two frames of the child, then it is exhausted — and only THEN is the
    // close armed, with the operator's own delay.
    clock.fire();
    expect(clock.delays()).not.toContain(500);
    clock.fire();
    expect(replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(clock.delays()).toEqual([500]);
    expect(closeDom.click).not.toHaveBeenCalled();

    clock.fire();
    expect(closeDom.click).toHaveBeenCalledTimes(1);
    // Nothing re-arms behind it: the click's own withdrawal is what moves on.
    expect(clock.armed()).toBe(0);
  });

  it("(o) no auto-close at an explicit 0, and none in split — there the store releases the root itself", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;

    const off = (() => {
      const layout = createChildLayoutStore();
      const clock = fakeReplayTimer();
      const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
      const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout, closeDom);
      facade.replayArm(tabId);
      // S9.3: the "off" case now says so out loud — 1500 is the default.
      facade.replaySetParams(tabId, { childDoneCloseMs: 0 });
      layout.getState().open(tabId, "tc-1");
      replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));
      clock.fire();
      clock.fire();
      return { clock, closeDom, facade };
    })();
    expect(replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(off.clock.armed()).toBe(0); // childDoneCloseMs set to 0 — nothing armed
    expect(off.closeDom.click).not.toHaveBeenCalled();
    off.facade.replayDisarm(tabId);

    const split = setupRecordedTab("tab-s", "/ws/s", "sess-s");
    const splitOriginal = split.store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
    const facade = buildFacade(split.registry, split.tabsStore, split.replayStore, clock.timer, layout, closeDom);
    facade.replayArm(split.tabId);
    facade.replaySetParams(split.tabId, { childDoneCloseMs: 500 });
    layout.getState().open(split.tabId, "tc-1");
    layout.getState().enterSplit(split.tabId);
    split.replayStore.getState().offerChild(split.tabId, "tc-1", splitOriginal.slice(0, 2));

    clock.fire();
    clock.fire();
    expect(split.replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(clock.armed()).toBe(0);
    expect(closeDom.click).not.toHaveBeenCalled();
  });

  // ── S10 (§11 third live pass, finding D3) ───────────────────────────────
  //
  // Found live: with a replay armed and a child playing, switching tabs
  // unmounted the child pane; its cleanup called `withdrawChild`, which
  // carried no visibility gate, and the root ran 20 → 28 in four seconds
  // behind a tab nobody was looking at — eight blocks off camera, which is
  // the exact jump `rootOnScreen` was introduced to prevent. The predicate
  // was half-blind too: it asked only what the LAYOUT was, so leaving the tab
  // in the plain master view was invisible to it.

  it("(p) switching away from the armed tab parks the root; switching back starts it on the same block", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);

    facade.replayArm(tabId);
    facade.replayPlay(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);
    const cursor = facade.replayState().root?.cursor;

    // The switch, and React's own consequence of it: only the active tab's
    // body is mounted (tab-context.tsx), so the armed tab's `SessionSurface`
    // goes with it. Since S12 that unmount IS the signal — the facade no
    // longer reads `activeTabId` at all.
    tabsStore.getState().setActiveTab("tab-b");
    replayStore.getState().surfaceUnmounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);
    expect(facade.replayState().root?.playing).toBe(false);
    // The parked film owns no clock: firing every timer there is moves nothing.
    clock.fire();
    expect(facade.replayState().root?.cursor).toBe(cursor);

    tabsStore.getState().setActiveTab(tabId);
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayState().root?.playing).toBe(true);
    expect(facade.replayState().root?.cursor).toBe(cursor);
  });

  it("(q) the start screen takes the root off screen as surely as another tab does", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);

    facade.replayArm(tabId);
    facade.replayPlay(tabId);

    // `draftActive` swaps the whole main pane for the start screen
    // (App.tsx's `selectMainPaneView`) — the armed tab is still "active", but
    // its `SessionSurface` is unmounted with the pane, and that unmount is
    // what the store hears (S12).
    tabsStore.getState().openDraft("/ws/a");
    replayStore.getState().surfaceUnmounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);
    expect(facade.replayState().root?.playing).toBe(false);

    tabsStore.getState().setActiveTab(tabId); // leaving the draft mounts the pane again
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayState().root?.playing).toBe(true);
  });

  it("(r) the D3 scenario: a tab switch mid-child leaves the root parked until it is REALLY back in frame", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout);

    facade.replayArm(tabId);
    facade.replayPlay(tabId);
    layout.getState().open(tabId, "tc-1"); // layout B: the pane stands instead of the master
    replayStore.getState().surfaceUnmounted(tabId); // …so React unmounts the master surface
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2)); // the pane mounts
    expect(facade.replayState().rootOnScreen).toBe(false);
    const cursor = facade.replayState().root?.cursor;

    // The switch, then React's unmount of the child pane. The master surface
    // was already down (layout B), so the switch adds no unmount of its own.
    tabsStore.getState().setActiveTab("tab-b");
    replayStore.getState().withdrawChild("tc-1");
    expect(facade.replayState().root?.playing).toBe(false);
    clock.fire();
    expect(facade.replayState().root?.cursor).toBe(cursor);

    // Back on the tab — but the layout still shows the child, so the master
    // surface does not come back with it and the root is still out of frame.
    tabsStore.getState().setActiveTab(tabId);
    expect(facade.replayState().rootOnScreen).toBe(false);
    expect(facade.replayState().root?.playing).toBe(false);

    layout.getState().close(tabId);
    replayStore.getState().surfaceMounted(tabId); // the master pane is rendered again
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayState().root?.playing).toBe(true);
    expect(facade.replayState().root?.cursor).toBe(cursor); // not one block was spent off camera
  });

  it("(s) the close button still resumes the root: the same commit unmounts the pane and mounts the master", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    // The real breadcrumb/split button closes the layout; React commits the
    // swap afterwards. The fake keeps the commit's real order — every cleanup
    // (the child pane's `withdrawChild`) before any mount effect (the master
    // `SessionSurface`'s `surfaceMounted`) — because that order is what the
    // release rule has to survive.
    const closeDom: ChildCloseDom = {
      click: vi.fn<() => boolean>(() => {
        layout.getState().close(tabId);
        replayStore.getState().withdrawChild("tc-1");
        replayStore.getState().surfaceMounted(tabId);
        return true;
      }),
    };
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout, closeDom);

    facade.replayArm(tabId);
    facade.replayPlay(tabId);
    layout.getState().open(tabId, "tc-1");
    replayStore.getState().surfaceUnmounted(tabId); // layout B renders the pane instead
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));
    expect(facade.replayState().rootOnScreen).toBe(false);
    expect(facade.replayState().root?.playing).toBe(false);
    expect(replayStore.getState().rootPausedByChild).toBe(true);

    expect(facade.childCloseClick(tabId)).toEqual({ ok: true });
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayState().root?.playing).toBe(true);
    expect(replayStore.getState().rootPausedByChild).toBe(false);
  });

  // ── S9.1/S9.2/S9.3 (§11 second live pass, findings D1/D2 and the default) ─
  //
  // D1 was a REGRESSION of S8.1: once every command required a tabId, closing
  // the armed tab left `armed` pointing at a tab that no longer existed and no
  // call could clear it — `arm` on any other tab said `already_armed`, `disarm`
  // on the dead id `unknown_tab`, `disarm` on a live one `not_armed_for_tab`,
  // and the hotkeys addressed the dead id too. The pult stayed dead until the
  // app was restarted. Two independent cures, pinned separately below: the tab
  // going away disarms on its own, and disarm itself no longer asks whether the
  // tab exists before answering.

  it("(p) closing the ARMED tab disarms the pult — the armed state cannot outlive the tab it names", async () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    other.emit({ type: "session_history", sessionId: "sess-b", items: recordedHistory(), truncated: false });
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    // The facade's own close path — the same `registry.disposeTab` App.tsx's
    // handleCloseTab reaches, and so the same tabs-store removal.
    expect(await facade.closeTab(tabId)).toEqual({ ok: true });

    expect(facade.replayState().armed).toBeNull();
    expect(facade.replayState().root).toBeNull();
    // And the pult is usable again on a tab that is still open — the symptom
    // the owner actually hit was that this answered `already_armed` forever.
    expect(facade.replayArm("tab-b")).toEqual({ ok: true });
  });

  it("(q) disarm answers from the PULT's state, never from whether the tab still exists", () => {
    const { tabsStore, registry, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    // The stuck state reproduced exactly: `armed` names a tab the registry does
    // not have. Armed through the store directly because the facade (rightly)
    // refuses to arm a tab that does not exist — this is the state a CLOSE
    // leaves behind, not one a caller can ask for.
    replayStore.getState().arm("ghost", store.getState().transcript);
    expect(facade.replayState().armed).toEqual({ rootTabId: "ghost" });

    // The way out works. This pin is what keeps the regression from coming
    // back: putting a `registry.getStore(tabId)` existence check ahead of the
    // armed guard again — which is what `requireArmedFor` does, and what
    // `replayDisarm` used to call — turns this `ok` into `unknown_tab`.
    expect(facade.replayDisarm("ghost")).toEqual({ ok: true });
    expect(facade.replayState().armed).toBeNull();
    expect(facade.replayState().root).toBeNull();
  });

  it("(r) the disarm HOTKEY escapes the same state — it addresses the armed id, dead or not", () => {
    const { tabsStore, registry, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);
    const keys = fakeKeyTarget();
    installReplayHotkeys(keys.target, facade, replayStore);

    replayStore.getState().arm("ghost", store.getState().transcript);
    keys.press("Backspace");

    expect(keys.prevented()).toBe(1);
    expect(facade.replayState().armed).toBeNull();
  });

  it("(s) disarm from a DIFFERENT live tab is still refused — the escape hatch is not a wildcard", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    replayStore.getState().arm("ghost", store.getState().transcript);

    expect(facade.replayDisarm(tabId)).toEqual({ ok: false, reason: "not_armed_for_tab" });
    expect(facade.replayState().armed).toEqual({ rootTabId: "ghost" });
  });

  it("(t) params are the ARMED tab's while a replay runs, anyone's before one is armed (S9.2, finding D2)", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const facade = buildFacade(registry, tabsStore, replayStore);

    // Nothing armed: setting the film up in advance is a real workflow, and
    // there is no film to hijack.
    expect(facade.replaySetParams("tab-b", { speed: 2 })).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(2);

    facade.replayArm(tabId);
    // Found live: one shared params set meant a call from ANOTHER live tab
    // retuned the film running on the armed one.
    expect(facade.replaySetParams("tab-b", { speed: 3 })).toEqual({ ok: false, reason: "not_armed_for_tab" });
    expect(facade.replayState().params.speed).toBe(2);
    // A dead id keeps answering `unknown_tab` — the tab check still runs first
    // for the tabs that never existed.
    expect(facade.replaySetParams("no-such-tab", { speed: 3 })).toEqual({ ok: false, reason: "unknown_tab" });
    expect(facade.replayState().params.speed).toBe(2);

    // The armed tab tunes its own film, as the `]` / `[` hotkeys do.
    expect(facade.replaySetParams(tabId, { speed: 4 })).toEqual({ ok: true });
    expect(facade.replayState().params.speed).toBe(4);
  });

  it("(u) at the DEFAULT params a finished child's pane closes itself after 1500 ms (S9.3)", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout, closeDom);

    // No `replaySetParams` anywhere: this is what the owner gets out of the box.
    facade.replayArm(tabId);
    layout.getState().open(tabId, "tc-1");
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));

    clock.fire();
    clock.fire();
    expect(replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(clock.delays()).toEqual([1500]);

    clock.fire();
    expect(closeDom.click).toHaveBeenCalledTimes(1);
  });

  it("(v) the tabs watch dies with the arming it belongs to — a closed OLD tab cannot tear down a NEW replay", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    other.emit({ type: "session_history", sessionId: "sess-b", items: recordedHistory(), truncated: false });
    const facade = buildFacade(registry, tabsStore, replayStore);

    facade.replayArm(tabId);
    facade.replayDisarm(tabId);
    expect(facade.replayArm("tab-b")).toEqual({ ok: true });

    // Closing the tab the FIRST arming watched. A watch left behind by that
    // arming would fire here and disarm tab-b's replay — the mirror image of
    // the D1 bug, and the leak the S9.1 cure could introduce.
    registry.disposeTab(tabId);
    expect(facade.replayState().armed).toEqual({ rootTabId: "tab-b" });
  });

  // ── S11 (§11 finding D4) ────────────────────────────────────────────────
  //
  // Found live: S10 parked the film that ran by itself, but an EXPLICIT order
  // still ran it out of frame. Space pressed on another tab drove the hidden
  // root 103 → 107 → 120, Space on the start screen drove it 200 → 207, and
  // `POST .../replay/play` on the armed-but-hidden tab did the same. The
  // driver got `ok` every time. The reverse half of the same hole: an
  // explicit pause off screen changed nothing, so the machine's park flag
  // survived and coming back resumed the film against the order (149 → 159).

  it("(w) off screen, play and seek are refused `off_screen`; pause is honoured and survives the return", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);

    facade.replayArm(tabId);
    facade.replayPlay(tabId);
    const cursor = facade.replayState().root?.cursor;

    tabsStore.getState().setActiveTab("tab-b");
    replayStore.getState().surfaceUnmounted(tabId); // React takes the armed tab's body down
    expect(facade.replayState().rootOnScreen).toBe(false);

    // The armed tab is still the right tab — this is a fourth refusal, not
    // `not_armed_for_tab`.
    expect(facade.replayPlay(tabId)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replaySeek(tabId, 0)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayStep(tabId, 3)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayToggle(tabId)).toEqual({ ok: false, reason: "off_screen" });
    clock.fire(); // nothing was started, so nothing is waiting on a frame
    expect(facade.replayState().root?.playing).toBe(false);
    expect(facade.replayState().root?.cursor).toBe(cursor);

    // A stop, however, is honoured from anywhere — and it takes the film out
    // of the machine's hands.
    expect(facade.replayState().rootPausedByChild).toBe(true);
    expect(facade.replayPause(tabId)).toEqual({ ok: true });
    expect(facade.replayState().rootPausedByChild).toBe(false);

    tabsStore.getState().setActiveTab(tabId);
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayState().root?.playing).toBe(false); // the order outlived the return
    expect(facade.replayState().root?.cursor).toBe(cursor);

    // And back in frame the pult works exactly as before.
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
    expect(facade.replayState().root?.playing).toBe(true);
    expect(facade.replaySeek(tabId, 2)).toEqual({ ok: true });
    expect(facade.replayState().root?.cursor).toBe(2);
  });

  it("(x) a hotkey pressed while the armed tab is off screen moves nothing and does not claim the key", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);
    const keys = fakeKeyTarget();
    installReplayHotkeys(keys.target, facade, replayStore);

    facade.replayArm(tabId);
    keys.press(" ");
    expect(keys.prevented()).toBe(1);
    expect(facade.replayState().root?.playing).toBe(true);

    tabsStore.getState().setActiveTab("tab-b");
    replayStore.getState().surfaceUnmounted(tabId);
    const parked = facade.replayState();
    keys.press(" ");
    keys.press("End");
    keys.press("Home");
    keys.press("ArrowRight");
    // A refused command leaves the event alone: the key keeps its ordinary
    // meaning for whatever the operator is actually looking at.
    expect(keys.prevented()).toBe(1);
    expect(facade.replayState().root).toEqual(parked.root);

    // `]`/`[` and the escape hatch are NOT frame-gated — settings and teardown
    // are safe from anywhere — so they still claim their keys.
    keys.press("]");
    expect(keys.prevented()).toBe(2);
    expect(facade.replayState().params.speed).toBe(1.5);
    keys.press("Backspace");
    expect(keys.prevented()).toBe(3);
    expect(facade.replayState().armed).toBeNull();
  });

  it("(y) the start screen refuses the same commands — the armed tab is active but its transcript is not drawn", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    facade.replayArm(tabId);
    tabsStore.getState().openDraft("/ws/a");
    replayStore.getState().surfaceUnmounted(tabId); // the start screen replaces the pane

    expect(facade.replayPlay(tabId)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayState().root?.playing).toBe(false);

    tabsStore.getState().setActiveTab(tabId);
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
  });

  it("(z) arming a tab that is not the active one leaves it un-runnable until it is looked at", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const other = new FakeMessagePort();
    registry.registerPort("tab-b", "/ws/b", asPort(other));
    other.emit(HOST_READY("/ws/b", "sess-b"));
    other.emit({ type: "session_history", sessionId: "sess-b", items: recordedHistory(), truncated: false });
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(tabsStore.getState().activeTabId).toBe(tabId);
    // Only tab-a's surface is mounted, so arming tab-b arms a root nobody is
    // looking at — fail-closed, and visible from outside as `off_screen`.
    expect(facade.replayArm("tab-b")).toEqual({ ok: true });
    expect(facade.replayState().rootOnScreen).toBe(false);
    expect(facade.replayPlay("tab-b")).toEqual({ ok: false, reason: "off_screen" });

    tabsStore.getState().setActiveTab("tab-b");
    replayStore.getState().surfaceUnmounted(tabId);
    replayStore.getState().surfaceMounted("tab-b");
    expect(facade.replayPlay("tab-b")).toEqual({ ok: true });
    expect(facade.replayState().root?.playing).toBe(true);
  });

  it("(aa) in layout B the ROOT is refused and the CHILD on screen is not", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout);

    facade.replayArm(tabId);
    layout.getState().open(tabId, "tc-1"); // the child pane stands INSTEAD of the master
    replayStore.getState().surfaceUnmounted(tabId); // …so React unmounts the master surface
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 3)); // the pane mounts
    expect(facade.replayState().rootOnScreen).toBe(false);

    expect(facade.replayPlay(tabId, "root")).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayState().root?.playing).toBe(false);

    // The child IS the surface on screen, so its own timeline is drivable.
    expect(facade.replayPause(tabId, { child: "tc-1" })).toEqual({ ok: true });
    expect(facade.replayPlay(tabId, { child: "tc-1" })).toEqual({ ok: true });
    expect(facade.replaySeek(tabId, 2, { child: "tc-1" })).toEqual({ ok: true });
    expect(facade.replayState().children).toEqual([
      { spawnToolCallId: "tc-1", cursor: 2, total: 3, playing: true },
    ]);

    // An omitted target follows the focus, which the accepted child holds.
    expect(facade.replaySeek(tabId, 0)).toEqual({ ok: true });
    expect(facade.replayState().children[0]?.cursor).toBe(0);
    expect(facade.replayState().root?.cursor).toBe(0);
  });

  // ── S12 ─────────────────────────────────────────────────────────────────

  it("(ab) fail-closed from outside: an armed tab whose surface never mounted refuses to play", () => {
    // Every other pin here leans on the fixture's mount; this one deliberately
    // does without it. Nothing about the ROUTING is off — the armed tab is the
    // active one, no draft, no child layout — so under the hand-written
    // predicate this root counted as on screen. The frame flag now comes from
    // the surface itself, and until one reports in the answer is "no".
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab("tab-a", "/ws/a", "sess-a", false);
    const facade = buildFacade(registry, tabsStore, replayStore);

    expect(tabsStore.getState().activeTabId).toBe(tabId);
    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    expect(facade.replayState().rootOnScreen).toBe(false);

    expect(facade.replayPlay(tabId)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayStep(tabId)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replaySeek(tabId, 3)).toEqual({ ok: false, reason: "off_screen" });
    expect(facade.replayState().root).toEqual({ cursor: 0, total: 4, playing: false });

    // The mount — and only the mount — opens it.
    replayStore.getState().surfaceMounted(tabId);
    expect(facade.replayState().rootOnScreen).toBe(true);
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
    expect(facade.replayState().root?.playing).toBe(true);
  });

  // ── S13 (§11 fifth live pass, findings D5/D6) ───────────────────────────
  //
  // Found live: `End` on a child in layout B left the recording frozen for
  // good. The child read `44/44 playing:true` — a state the clock cannot
  // leave, because past the last frame it arms no timer and only a tick
  // switches playback off — and this facade's auto-close watch read that
  // `playing` as "still running", so the pane was never closed and the root
  // was never let go. The same `End` on the ROOT left it `382/382
  // playing:true`, and `Home` afterwards restarted the film by itself.

  /** Layout B with a two-frame child accepted and the master surface down — the shape all three routes below share. */
  function setupLayoutBChild(tabId: string, workspace: string, sessionId: string, closeMs = 500) {
    const fixture = setupRecordedTab(tabId, workspace, sessionId);
    const original = fixture.store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
    const facade = buildFacade(
      fixture.registry,
      fixture.tabsStore,
      fixture.replayStore,
      clock.timer,
      layout,
      closeDom,
    );
    facade.replayArm(tabId);
    facade.replaySetParams(tabId, { childDoneCloseMs: closeMs });
    layout.getState().open(tabId, "tc-1");
    fixture.replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));
    return { ...fixture, layout, clock, closeDom, facade };
  }

  it("(ag) S14: the blanking write lands with the replay flag ALREADY up — the opening frame is never an empty session", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const facade = buildFacade(registry, tabsStore, replayStore);

    // What `MessageList` will ask at the instant the tab store hands it the
    // empty list: "am I a replay surface?". Subscribed BEFORE arming, so the
    // sink's own opening write is observed rather than missed.
    const flagAtBlank: boolean[] = [];
    const unsubscribe = store.subscribe((state, prev) => {
      if (state.transcript !== prev.transcript && state.transcript.length === 0) {
        flagAtBlank.push(isReplaySurface(replayStore.getState(), tabId));
      }
    });

    expect(facade.replayArm(tabId)).toEqual({ ok: true });
    unsubscribe();

    // Exactly one emptying write, and the flag was already up when it landed:
    // the sink is attached before `arm`, and `arm` publishes `armed` in the
    // same commit as the empty frame. Attach the sink AFTER `arm` instead and
    // this list is empty — the blanking write is never delivered at all.
    expect(flagAtBlank).toEqual([true]);
    expect(store.getState().transcript).toEqual([]);

    // The flag is answered per tab: no other tab's list is a replay surface.
    expect(isReplaySurface(replayStore.getState(), "tab-other")).toBe(false);

    // And it drops on the way out, alongside the restored transcript.
    expect(facade.replayDisarm(tabId)).toEqual({ ok: true });
    expect(isReplaySurface(replayStore.getState(), tabId)).toBe(false);
    expect(store.getState().transcript).toHaveLength(4);
  });

  it("(ac) D5: a child brought to its end by seek, by step or by the End key arms the auto-close its own clock would", () => {
    const bySeek = setupLayoutBChild("tab-a", "/ws/a", "sess-a");
    expect(bySeek.facade.replaySeek("tab-a", 99, { child: "tc-1" })).toEqual({ ok: true });
    expect(bySeek.replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    // The child's frame timer is gone and the close is armed in its place.
    expect(bySeek.clock.delays()).toEqual([500]);
    bySeek.clock.fire();
    expect(bySeek.closeDom.click).toHaveBeenCalledTimes(1);

    const byStep = setupLayoutBChild("tab-b", "/ws/b", "sess-b");
    expect(byStep.facade.replayStep("tab-b", 2, { child: "tc-1" })).toEqual({ ok: true });
    expect(byStep.replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(byStep.clock.delays()).toEqual([500]);

    // The `End` key addresses whatever holds the focus, and an accepted child
    // takes it — so this is the operator's own route to the same place.
    const byKey = setupLayoutBChild("tab-c", "/ws/c", "sess-c");
    const keys = fakeKeyTarget();
    installReplayHotkeys(keys.target, byKey.facade, byKey.replayStore);
    expect(byKey.replayStore.getState().focus).toEqual({ child: "tc-1" });
    keys.press("End");
    expect(byKey.replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 2, playing: false });
    expect(byKey.clock.delays()).toEqual([500]);
  });

  it("(ad) D5 in split: the same seek gives the film back to the root itself — no timer, no click", () => {
    const { tabsStore, registry, tabId, store, replayStore } = setupRecordedTab();
    const original = store.getState().transcript;
    const layout = createChildLayoutStore();
    const clock = fakeReplayTimer();
    const closeDom: ChildCloseDom = { click: vi.fn<() => boolean>(() => true) };
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer, layout, closeDom);

    facade.replayArm(tabId);
    facade.replaySetParams(tabId, { childDoneCloseMs: 500 });
    layout.getState().open(tabId, "tc-1");
    layout.getState().enterSplit(tabId);
    // Playing BEFORE the child arrives is what parks the root — without that
    // there is nothing for the child's end to release.
    expect(facade.replayPlay(tabId)).toEqual({ ok: true });
    replayStore.getState().offerChild(tabId, "tc-1", original.slice(0, 2));
    expect(facade.replayState().rootPausedByChild).toBe(true);

    expect(facade.replaySeek(tabId, 99, { child: "tc-1" })).toEqual({ ok: true });

    expect(facade.replayState().root?.playing).toBe(true);
    expect(facade.replayState().rootPausedByChild).toBe(false);
    expect(facade.replayState().focus).toBe("root");
    expect(closeDom.click).not.toHaveBeenCalled();
    expect(clock.armed()).toBe(1); // the root's own frame timer, and nothing else
  });

  it("(ae) D6 on the root: End stops the film, Home rewinds a STOPPED one, and only Space starts it again", () => {
    const { tabsStore, registry, tabId, replayStore } = setupRecordedTab();
    const clock = fakeReplayTimer();
    const facade = buildFacade(registry, tabsStore, replayStore, clock.timer);
    const keys = fakeKeyTarget();
    installReplayHotkeys(keys.target, facade, replayStore);

    facade.replayArm(tabId);
    keys.press(" ");
    expect(facade.replayState().root?.playing).toBe(true);

    keys.press("End");
    expect(facade.replayState().root).toEqual({ cursor: 4, total: 4, playing: false });
    expect(clock.armed()).toBe(0); // nothing left to schedule — and nothing to switch it off

    keys.press("Home");
    expect(facade.replayState().root).toEqual({ cursor: 0, total: 4, playing: false });
    expect(clock.armed()).toBe(0); // the rewind does NOT restart the film

    keys.press(" ");
    expect(facade.replayState().root?.playing).toBe(true);
    expect(clock.armed()).toBe(1);
  });

  it("(af) the auto-close is undone by rewinding the child and armed again by finishing it a second time", () => {
    const { replayStore, facade, clock, closeDom } = setupLayoutBChild("tab-a", "/ws/a", "sess-a");

    expect(facade.replaySeek("tab-a", 99, { child: "tc-1" })).toEqual({ ok: true });
    expect(clock.delays()).toEqual([500]);

    // Rewinding before the countdown expires cancels it — the child has frames
    // to play again, so there is nothing finished to close.
    expect(facade.replaySeek("tab-a", 0, { child: "tc-1" })).toEqual({ ok: true });
    expect(replayStore.getState().children.get("tc-1")).toMatchObject({ cursor: 0, playing: false });
    expect(clock.armed()).toBe(0);
    expect(closeDom.click).not.toHaveBeenCalled();

    expect(facade.replaySeek("tab-a", 99, { child: "tc-1" })).toEqual({ ok: true });
    expect(clock.delays()).toEqual([500]);
  });
});

// ── drill-down: modelPillPick over the shared `.start-model-menu` ──
//
// Two complementary layers, per plan §3:
// 1. INJECTABLE — a fake `ModelPillDom` carrying the optional drill members,
//    with deferred React-commit semantics (clicks flip level state on a later
//    tick), covering the navigation semantics (popular hits, cross-group
//    walks, duplicates, backtracking, bounded failures).
// 2. REAL SELECTORS — a lightweight fake `document` stubbed over the global,
//    against which the exported `realModelPillDom()` accessor runs its actual
//    querySelector/querySelectorAll calls, so a stale class name
//    (`.start-model-menu` → something else) fails HERE rather than in a live
//    smoke.
/**
 * NATIVE engine menu. A non-core engine's pill is
 * `EngineControls.tsx`'s own menu: its model/effort vocabulary comes from the
 * host's `EnginePresentation`, its pending choices from `pendingEngineChange`,
 * and its effort row exists whenever the selected model ADVERTISES levels —
 * regardless of whether a current effort value is known. Core's provider
 * catalog and `availableEffortLevels` must not leak into this branch.
 */
describe("automation facade — native engine effort", () => {
  const noTranscriptN: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelN: TodoPanelDom = { panel: () => null };
  const noStartScreenN: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };

  interface NativeModel {
    current: string;
    available: Array<{ id: string; label?: string; efforts?: string[] }>;
    effort?: string;
  }

  const TERRA: NativeModel = {
    current: "gpt-6.1-terra",
    // A synthetic model that exists ONLY in the engine's own catalog.
    available: [
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "plain", label: "Plain" },
    ],
    effort: "medium",
  };

  function nativeReady(model: NativeModel): HostToUiMessage {
    return {
      type: "host_ready",
      workspace: "/ws/a",
      mode: "build",
      model: "m1",
      sessionId: "sess-a",
      engine: {
        id: "codex",
        capabilities: {
          supportsCorePermissions: false,
          supportsRewind: false,
          supportsWorkflow: false,
          supportsGitMutations: false,
          supportsContextUsage: true,
          supportsContextBreakdown: false,
          supportsInteractiveApprovals: true,
          costAccounting: false,
          supportsModelSelection: true,
          supportsReasoningEffort: true,
          supportsImages: false,
          supportsTasks: false,
          supportsFileSnapshots: false,
          supportsManualCompact: false,
        },
        model,
        permissions: { presets: [{ id: "ask", label: "Ask", description: "" }], activePresetId: "ask" },
      },
    } as HostToUiMessage;
  }

  /**
   * A fake native menu with DEFERRED commit semantics: a page-changing click
   * flips the level on a later tick (exactly like a React commit), so the
   * facade's bounded polls are genuinely exercised. Every terminal click is
   * recorded by IDENTITY, which is what "no index mismatch" means here.
   */
  function nativeMenuDom(initial: "root" | "model" | "effort" = "root", effortRow = true) {
    const state = { level: initial, clicks: [] as string[] };
    const flip = (level: "root" | "model" | "effort") => {
      setTimeout(() => {
        state.level = level;
      }, 0);
    };
    const dom: ModelPillDom = {
      mounted: () => true,
      popoverOpen: () => true,
      currentPage: () => state.level,
      manageDisabled: () => true,
      clickChip: () => {},
      clickRootRow: (row) => {
        state.clicks.push(`legacy-root:${row}`);
        flip(row);
      },
      clickItemAt: (index) => {
        state.clicks.push(`legacy-item:${index}`);
      },
      native: {
        visible: () => true,
        page: () => state.level,
        effortRowVisible: () => effortRow,
        models: () => (state.level === "model" ? ["gpt-6.1-terra", "plain"] : []),
        efforts: () => (state.level === "effort" ? ["low", "medium", "high", "xhigh"] : []),
        clickRootRow: (row) => {
          state.clicks.push(`root:${row}`);
          flip(row);
          return true;
        },
        clickBack: () => {
          state.clicks.push("back");
          flip("root");
          return true;
        },
        clickModel: (id) => {
          state.clicks.push(`model:${id}`);
          return true;
        },
        clickEffort: (value) => {
          state.clicks.push(`effort:${value}`);
          return true;
        },
      },
    };
    return { dom, state };
  }

  function nativeFacade(dom: ModelPillDom, model: NativeModel) {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(nativeReady(model));
    tabsStore.getState().setActiveTab("tab-a");
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptN,
      noTodoPanelN,
      noStartScreenN,
      dom,
      createSettingsStore(),
    );
    return { facade, registry, port, tabId: "tab-a" };
  }

  it("reads native effort instead of core effort fields", () => {
    const { dom } = nativeMenuDom();
    const { facade, registry, tabId } = nativeFacade(dom, TERRA);
    const state = registry.getStore(tabId)!.getState();
    // The core effort fields are untouched by a native presentation…
    expect(state.availableEffortLevels).toBeUndefined();
    expect(state.reasoningEffort).not.toBe("xhigh");

    const pill = facade.modelPillState(tabId);
    expect(pill).toMatchObject({
      ok: true,
      present: true,
      // …yet the native vocabulary and applied effort are reported in full.
      effortRowVisible: true,
      effortItems: ["low", "medium", "high", "xhigh"],
      currentModel: "gpt-6.1-terra",
      currentEffort: "medium",
      modelItems: [
        { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
        { id: "plain", name: "Plain" },
      ],
    });
    if (!pill.ok || !("present" in pill)) throw new Error("expected a state reading");
    expect(pill.label).toBe("GPT-6.1 Terra · medium");
    expect(pill.modelPickDisabled).toBe(false);
  });

  it("keeps the effort chosen for a newly selected model in the reported label", () => {
    const models = [
      { id: "model-a", label: "Model A", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "model-b", label: "Model B", efforts: ["low", "medium", "high", "xhigh"] },
    ];
    const { dom } = nativeMenuDom();
    const { facade, port, tabId } = nativeFacade(dom, { current: "model-a", available: models, effort: "xhigh" });

    // The host accepts the switch to B, then `xhigh` FOR B — a different
    // model's choice that merely repeats A's applied level.
    port.emit({ type: "engine_settings_changed", model: "model-b", state: "pending", appliesFrom: "next_turn" });
    port.emit({ type: "engine_settings_changed", model: "model-b", effort: "xhigh", state: "pending", appliesFrom: "next_turn" });

    const pill = facade.modelPillState(tabId);
    if (!pill.ok || !("present" in pill)) throw new Error("expected a state reading");
    // The chosen effort is reported, never silently replaced by Default; the
    // applied effort stays unknown because it belongs to the OLD model.
    expect(pill.label).toBe("Model A → Model B (next turn) · Default → xhigh (next turn)");
    expect(pill.currentEffort).toBeNull();
    expect(pill.effortItems).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("picks native xhigh through the effort page", async () => {
    const { dom, state } = nativeMenuDom();
    const { facade, port, tabId } = nativeFacade(dom, TERRA);

    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "xhigh" })).resolves.toEqual({ ok: true });
    // The REAL menu rows were clicked, by identity: root effort row, then the
    // xhigh item — never a position derived from a catalog.
    expect(state.clicks).toEqual(["root:effort", "effort:xhigh"]);
    // And nothing was sent to the host behind the menu's back.
    expect(port.sent.filter((message) => (message as { type?: string }).type === "set_engine_effort")).toHaveLength(0);
    expect(port.sent.filter((message) => (message as { type?: string }).type === "set_model")).toHaveLength(0);

    // A value the model does not advertise is refused, with nothing clicked.
    state.clicks.length = 0;
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "turbo" })).resolves.toEqual({ ok: false, reason: "unknown_value" });
    expect(state.clicks).toEqual([]);

    // A model pick goes through the model page, again by raw id.
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "plain" })).resolves.toEqual({ ok: true });
    expect(state.clicks).toEqual(["back", "root:model", "model:plain"]);
  });

  it("allows opening and effort selection while running, but blocks native model selection", async () => {
    const { dom, state } = nativeMenuDom();
    const { facade, port, tabId } = nativeFacade(dom, TERRA);
    const ready = nativeReady(TERRA);
    if (ready.type !== "host_ready" || !ready.engine) throw new Error("missing engine");
    ready.engine.capabilities.supportsDeferredEffortChange = true;
    port.emit(ready);
    port.emit({ type: "turn_started", requestId: "r", turnId: "t" });
    await expect(facade.modelPillPick(tabId, { kind: "open" })).resolves.toEqual({ ok: true });
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "plain" })).resolves.toEqual({ ok: false, reason: "pick_disabled" });
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "xhigh" })).resolves.toEqual({ ok: true });
    expect(state.clicks).toEqual(["root:effort", "effort:xhigh"]);
  });

  it("reports effort_row_hidden only when the model advertises no levels", async () => {
    const { dom, state } = nativeMenuDom();
    const { facade, tabId } = nativeFacade(dom, { current: "plain", available: [{ id: "plain", label: "Plain" }] });

    expect(facade.modelPillState(tabId)).toMatchObject({ effortRowVisible: false, effortItems: [] });
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "xhigh" })).resolves.toEqual({
      ok: false,
      reason: "effort_row_hidden",
    });
    expect(state.clicks).toEqual([]);
  });
});

describe("automation facade — modelPillPick drill-down menu (shared picker)", () => {
  const noTranscriptDomD: TranscriptDom = { container: () => null, jumpButtonVisible: () => false };
  const noTodoPanelDomD: TodoPanelDom = { panel: () => null };
  const noStartScreenDomD: StartScreenDom = {
    rendered: () => false,
    recentCount: () => 0,
    projectMenuOpen: () => false,
    clickProjectChip: () => {},
    modelMenuOpen: () => false,
    clickModelChip: () => {},
    modelMenuLevel: () => null,
    modelMenuGroups: () => [],
    clickModelGroup: () => false,
    clickModelItem: () => false,
  };

  function settingsSnapshotWithCatalogD(providerId: string, models: { id: string; name?: string }[]): SettingsSnapshot {
    return {
      settings: {
        version: 2,
        provider: providerV2({ id: providerId }),
        tools: {},
        permissions: { alwaysAllow: [] },
        ui: { theme: "system" },
        security: { allowWeakSecretStorage: false },
      },
      secrets: [],
      providerReady: true,
      envOverrides: [],
      readOnly: false,
      catalog: [{ id: providerId, name: providerId, authKind: "api_key", models }],
    };
  }

  function settingsStoreWithD(snapshot: SettingsSnapshot | null): SettingsStoreApi {
    const store = createSettingsStore();
    store.setState({ snapshot });
    return store;
  }

  /**
   * A lightweight fake DOM node carrying the few facets the real accessor's
   * selectors and code paths touch: class list, attributes, text, children,
   * and a real `.click()` side effect.
   */
  interface FakeEl {
    tag: string;
    classes: Set<string>;
    attrs: Record<string, string>;
    textContent: string;
    children: FakeEl[];
    parent: FakeEl | null;
    click(): void;
    getAttribute(name: string): string | null;
    querySelector(sel: string): FakeEl | null;
    querySelectorAll(sel: string): FakeEl[];
  }

  function el(tag: string, className: string, attrs: Record<string, string> = {}, textContent = ""): FakeEl {
    const node: Partial<FakeEl> = {
      tag,
      classes: new Set(className.split(/\s+/).filter(Boolean)),
      attrs,
      textContent,
      children: [],
      parent: null,
      click: () => {},
    };
    // The REAL accessor chains queries on returned nodes
    // (`root()?.querySelector(...)`), so every fake node carries the scoped
    // query methods itself — hoisted `fakeQuery` makes this safe.
    node.getAttribute = (name: string) => node.attrs?.[name] ?? null;
    node.querySelector = (sel: string) => fakeQuery(node as FakeEl, sel).querySelector(sel);
    node.querySelectorAll = (sel: string) => fakeQuery(node as FakeEl, sel).querySelectorAll(sel);
    return node as FakeEl;
  }

  function append(parent: FakeEl, ...kids: FakeEl[]): FakeEl[] {
    for (const kid of kids) {
      kid.parent = parent;
      parent.children.push(kid);
    }
    return kids;
  }

  function matches(node: FakeEl, selector: string): boolean {
    // Supports exactly the selector grammar the real accessor uses:
    // `.a.b`, `.a[attr="value"]`, `.a[attr]`, and comma-separated groups.
    return selector.split(",").some((part) => matchesSimple(node, part.trim()));
  }

  function matchesSimple(node: FakeEl, simple: string): boolean {
    const attrRe = /\[([a-zA-Z-]+)(?:="((?:[^"\\]|\\.)*)")?\]/g;
    const attrs: Array<{ name: string; value: string | null }> = [];
    let rest = simple.replace(attrRe, (_m, name: string, value?: string) => {
      attrs.push({ name, value: value === undefined ? null : value.replace(/\\"/g, '"') });
      return "";
    });
    rest = rest.trim();
    if (!rest.startsWith(".")) {
      return false;
    }
    for (const cls of rest.slice(1).split(".")) {
      if (!node.classes.has(cls)) {
        return false;
      }
    }
    for (const attr of attrs) {
      const actual = node.attrs[attr.name];
      if (attr.value === null) {
        if (actual === undefined) {
          return false;
        }
      } else if (actual !== attr.value) {
        return false;
      }
    }
    return true;
  }

  function walk(node: FakeEl, out: FakeEl[]): void {
    for (const child of node.children) {
      out.push(child);
      walk(child, out);
    }
  }

  /** Scoped querySelector/querySelectorAll over a FakeEl subtree, mirroring the DOM methods' contracts (descendant combinators match ANY ancestor, as in CSS). */
  function fakeQuery(node: FakeEl, selector: string): { querySelector: (sel: string) => FakeEl | null; querySelectorAll: (sel: string) => FakeEl[] } {
    const all = (sel: string): FakeEl[] => {
      const out: FakeEl[] = [];
      walk(node, out);
      return out.filter((candidate) => {
        const simple = sel.trim().split(/\s+/).pop() ?? "";
        return matches(candidate, simple) && ancestorsMatch(candidate, node, sel.trim());
      });
    };
    return {
      querySelector: (sel: string) => all(sel)[0] ?? null,
      querySelectorAll: (sel: string) => all(sel),
    };
  }

  /** True when `candidate`'s ancestor chain (up to and INCLUDING `scope` — the DOM scopes a query at the element it starts from, so the scope itself may satisfy an ancestor compound) satisfies every compound in a `.a .b .c`-style selector. */
  function ancestorsMatch(candidate: FakeEl, scope: FakeEl, selector: string): boolean {
    const compounds = selector.split(/\s+/).filter(Boolean);
    if (compounds.length <= 1) {
      return true;
    }
    const rest = compounds.slice(0, -1);
    let current: FakeEl | null = candidate.parent;
    for (let i = rest.length - 1; i >= 0; i -= 1) {
      while (current !== null && !matches(current, rest[i]!)) {
        if (current === scope) {
          // Reached the scope without a match — the scope bounds the walk.
          return false;
        }
        current = current.parent;
      }
      if (current === null) {
        return false;
      }
      current = current.parent;
    }
    return true;
  }

  /**
   * Drives clicks: mutates level state one tick later, exactly like a real
   * React commit. `state.openedGroup` tracks WHICH connection's group page a
   * committed group navigation opened (so a test's renderer can show only
   * that group's items); `state.terminal` records the identity of the last
   * model/effort item actually clicked. When given, `rerender` re-renders
   * the menu after the level flip (a committed React update replaces rows).
   */
  function wireDrillClicks(
    doc: FakeEl,
    state: { level: string; openedGroup?: string | null; terminal?: { kind: "model" | "effort"; connectionId?: string; id: string } | null },
    rerender?: () => void,
  ): void {
    const all: FakeEl[] = [];
    walk(doc, all);
    for (const node of all) {
      node.click = () => {
        setTimeout(() => {
          if (node.classes.has("start-model-back")) {
            state.level = "root";
            if (state.openedGroup !== undefined) {
              state.openedGroup = null;
            }
          } else if (node.classes.has("start-model-group")) {
            state.level = "group";
            if (state.openedGroup !== undefined) {
              state.openedGroup = node.attrs["data-connection-id"] ?? null;
            }
          } else if (node.classes.has("start-model-effort-row")) {
            state.level = "effort";
          } else if (node.classes.has("start-model-item")) {
            // A terminal pick: record the exact identity clicked.
            if (state.terminal) {
              state.terminal =
                node.attrs["data-model-id"] !== undefined
                  ? { kind: "model", connectionId: node.attrs["data-connection-id"], id: node.attrs["data-model-id"] }
                  : { kind: "effort", id: node.attrs["data-effort"] ?? "" };
            }
            // The real component closes the popover; no level flip to poll.
            return;
          } else {
            return;
          }
          // A committed React update re-renders the level's rows.
          if (rerender) {
            rerender();
          }
        }, 0);
      };
    }
  }

  /**
   * Builds the REAL `realModelPillDom()` against a stubbed `document` global
   * holding a drill-down tree for the given level. Returns the facade driver
   * pieces the tests use. Restores the global afterwards.
   */
  function buildRealAccessorHarness(
    level: "root" | "group" | "effort",
    tree: { popular: Array<{ connectionId: string; modelId: string }>; groups: Array<{ connectionId: string; count: number; items: Array<{ connectionId: string; modelId: string }> }>; efforts: string[] },
  ) {
    const popover = el("div", "model-pill-popover");
    const menu = el("div", "start-model-menu", { "data-level": level });
    append(popover, menu);
    const state = { level };
    if (level !== "root") {
      append(menu, el("button", "start-model-back", {}, level === "effort" ? "Effort" : "Models"));
    }
    if (level === "root") {
      for (const pop of tree.popular) {
        append(
          menu,
          el("button", "start-model-item", { "data-connection-id": pop.connectionId, "data-model-id": pop.modelId }),
        );
      }
      for (const group of tree.groups) {
        append(
          menu,
          el("button", "start-model-row start-model-group", {
            "data-connection-id": group.connectionId,
            "data-model-count": String(group.count),
          }),
        );
      }
      if (tree.efforts.length > 0) {
        append(menu, el("button", "start-model-row start-model-effort-row", { "data-effort": tree.efforts[0]! }));
      }
    } else if (level === "group") {
      for (const item of tree.groups[0]?.items ?? []) {
        append(menu, el("button", "start-model-item", { "data-connection-id": item.connectionId, "data-model-id": item.modelId }));
      }
    } else {
      for (const value of tree.efforts) {
        append(menu, el("button", "start-model-item", { "data-effort": value }, value));
      }
    }
    const root = el("div", "model-pill");
    append(root, popover);
    const doc = el("html", "", {}, "");
    append(doc, root);
    wireDrillClicks(doc, state);

    const real = realModelPillDom();
    // Re-stub on every accessor CALL: the real accessor's helpers read the
    // global lazily, so stubbing once per test is enough — but the click
    // handlers must see the CURRENT tree, which never mutates here.
    vi.stubGlobal("document", {
      querySelector: (sel: string) => (fakeQuery(doc, sel).querySelector(sel) ?? null) as unknown as HTMLDivElement | null,
      querySelectorAll: (sel: string) => fakeQuery(doc, sel).querySelectorAll(sel) as unknown as NodeListOf<HTMLButtonElement>,
    });
    return { real, doc, root, popover, menu, state, restore: () => vi.unstubAllGlobals() };
  }

  /**
   * NATIVE menu DOM regression: the real accessor must read the
   * explicit `data-model-pill-page` stamp and find effort rows by their raw
   * `data-effort` identity. The JSX gating fix means the effort row exists
   * whenever the model advertises levels — including when no current effort is
   * known — so the DOM itself (not just a pure helper) is checked here.
   */
  describe("native engine menu DOM", () => {
    /** Builds the REAL `realModelPillDom()` over a stubbed document holding `EngineModelMenu`'s native markup. */
    function buildNativeAccessor(
      page: "root" | "model" | "effort",
      opts: { effortRow?: boolean; backLabel?: string; efforts?: string[]; models?: string[] } = {},
    ) {
      function row(name: string): FakeEl {
        const button = el("button", "model-pill-row");
        append(button, el("span", "model-pill-row-name", {}, name));
        return button;
      }
      const popover = el("div", "model-pill-popover", { "data-model-pill-page": page });
      if (page === "root") {
        append(popover, row("Model"));
        if (opts.effortRow !== false) append(popover, row("Effort"));
      } else {
        append(popover, el("button", "model-pill-back", {}, opts.backLabel ?? (page === "effort" ? "Effort" : "Model")));
        if (page === "effort") {
          for (const value of opts.efforts ?? ["low", "xhigh"]) {
            append(popover, el("button", "model-pill-item", { "data-effort": value }, value));
          }
        } else {
          for (const id of opts.models ?? ["gpt-6.1-terra", "plain"]) {
            append(popover, el("button", "model-pill-item", { "data-model-id": id }, id));
          }
        }
      }
      const root = el("div", "model-pill");
      append(root, popover);
      const doc = el("html", "", {}, "");
      append(doc, root);
      vi.stubGlobal("document", {
        querySelector: (sel: string) => (fakeQuery(doc, sel).querySelector(sel) ?? null) as unknown as HTMLDivElement | null,
        querySelectorAll: (sel: string) => fakeQuery(doc, sel).querySelectorAll(sel) as unknown as NodeListOf<HTMLButtonElement>,
      });
      return { real: realModelPillDom(), doc, popover };
    }

    it("reads the page stamp and the effort vocabulary from the native markup", () => {
      try {
        const root = buildNativeAccessor("root");
        expect(root.real.popoverOpen()).toBe(true);
        expect(root.real.currentPage()).toBe("root");
        expect(root.real.native?.visible()).toBe(true);
        expect(root.real.native?.page()).toBe("root");
        // The effort row is present, so capability is reported from the DOM.
        expect(root.real.native?.effortRowVisible()).toBe(true);
        expect(root.real.native?.clickRootRow("effort")).toBe(true);
        vi.unstubAllGlobals();

        const effort = buildNativeAccessor("effort", { efforts: ["low", "xhigh"] });
        expect(effort.real.currentPage()).toBe("effort");
        expect(effort.real.native?.efforts()).toEqual(["low", "xhigh"]);
        // Picked by raw attribute identity; an absent value never clicks.
        expect(effort.real.native?.clickEffort("xhigh")).toBe(true);
        expect(effort.real.native?.clickEffort("turbo")).toBe(false);

        const model = buildNativeAccessor("model", { models: ["gpt-6.1-terra", "plain"] });
        expect(model.real.currentPage()).toBe("model");
        expect(model.real.native?.models()).toEqual(["gpt-6.1-terra", "plain"]);
        expect(model.real.native?.clickModel("plain")).toBe(true);
        expect(model.real.native?.clickModel("nope")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("reports no effort capability when the model's vocabulary is empty", () => {
      try {
        const root = buildNativeAccessor("root", { effortRow: false });
        expect(root.real.native?.effortRowVisible()).toBe(false);
        expect(root.real.native?.clickRootRow("effort")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("prefers the explicit page attribute over the back-button label", () => {
      try {
        // A relabelled back button must not be able to change which page this reads.
        const model = buildNativeAccessor("model", { backLabel: "Effort" });
        expect(model.real.currentPage()).toBe("model");
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  function readyFacade(dom: ModelPillDom, pinned?: { connectionId: string; providerId: string }) {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port), pinned);
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "high", availableEffortLevels: ["off", "high", "max"] });
    tabsStore.getState().setActiveTab("tab-a");
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      noTranscriptDomD,
      noTodoPanelDomD,
      noStartScreenDomD,
      dom,
      settingsStoreWithD(null),
    );
    return { facade, tabsStore, registry, port, tabId: "tab-a" };
  }

  // ── Layer 1: injectable fake with deferred commits ─────────────────────

  interface DrillWorld {
    level: "root" | "group" | "effort";
    groups: Array<{ connectionId: string; count: number }>;
    /** Visible model rows per level — recomputed by the fake on each read. */
    visibleModels: () => Array<{ connectionId: string; modelId: string }>;
    effortRowVisible: boolean;
    efforts: string[];
  }

  /**
   * A fake `ModelPillDom` carrying the optional drill members with DEFERRED
   * React-commit semantics: every level-changing click flips the world's
   * level on a later tick, so the facade's commit polls are genuinely
   * exercised (not just tolerated).
   */
  function fakeDrillDom(world: DrillWorld, clicks?: { back: number[]; groups: string[]; models: string[]; effortRow: number; efforts: string[] }) {
    const spy = clicks ?? { back: [], groups: [], models: [], effortRow: 0, efforts: [] };
    return {
      mounted: () => true,
      popoverOpen: () => true,
      currentPage: () => "root" as const,
      manageDisabled: () => true,
      clickChip: vi.fn(),
      clickRootRow: vi.fn(),
      clickItemAt: vi.fn(),
      drillMenuVisible: () => true,
      drillMenuLevel: () => world.level,
      drillMenuGroups: () => (world.level === "root" ? world.groups : []),
      drillMenuModels: () => world.visibleModels(),
      drillEffortRowVisible: () => world.level === "root" && world.effortRowVisible,
      clickDrillBack: vi.fn(() => {
        spy.back.push(1);
        setTimeout(() => {
          world.level = "root";
        }, 0);
        return true;
      }),
      clickDrillGroup: vi.fn((connectionId: string) => {
        spy.groups.push(connectionId);
        setTimeout(() => {
          world.level = "group";
        }, 0);
        return true;
      }),
      clickDrillModel: vi.fn((connectionId: string, modelId: string) => {
        const hit = world.visibleModels().some((row) => row.connectionId === connectionId && row.modelId === modelId);
        if (!hit) {
          return false;
        }
        spy.models.push(`${connectionId}:${modelId}`);
        return true;
      }),
      clickDrillEffortRow: vi.fn(() => {
        spy.effortRow += 1;
        setTimeout(() => {
          world.level = "effort";
        }, 0);
        return true;
      }),
      clickDrillEffort: vi.fn((value: string) => {
        if (!world.efforts.includes(value)) {
          return false;
        }
        spy.efforts.push(value);
        return true;
      }),
    } satisfies ModelPillDom & { clickDrillModel: ReturnType<typeof vi.fn> };
  }

  // A two-connection world: pinned "conn-a" (glm-5.2, glm-4.6) and foreign
  // "conn-b" (mistral-large ONLY — not in the pinned catalog at all).
  const TWO_GROUPS: Array<{ connectionId: string; count: number }> = [
    { connectionId: "conn-a", count: 2 },
    { connectionId: "conn-b", count: 1 },
  ];

  it("popular direct hit: a model on the root's popular strip is clicked without opening any group", async () => {
    const world: DrillWorld = {
      level: "root",
      groups: TWO_GROUPS,
      visibleModels: () => [{ connectionId: "conn-b", modelId: "mistral-large" }],
      effortRowVisible: true,
      efforts: ["off", "high", "max"],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "mistral-large" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillBack).not.toHaveBeenCalled();
    expect(dom.clickDrillGroup).not.toHaveBeenCalled();
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-b", "mistral-large");
  });

  it("pinned-group hit: a model absent from Popular but present in the pinned connection's group opens THAT group and clicks by id", async () => {
    let level: DrillWorld["level"] = "root";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      // Popular strip shows glm-4.6 only; glm-5.2 lives in its group level.
      visibleModels: () => (level === "root" ? [{ connectionId: "conn-a", modelId: "glm-4.6" }] : [{ connectionId: "conn-a", modelId: "glm-5.2" }]),
      effortRowVisible: true,
      efforts: ["off", "high", "max"],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom, { connectionId: "conn-a", providerId: "z-ai" });
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillGroup).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledWith("conn-a");
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "glm-5.2");
    expect(dom.clickDrillBack).not.toHaveBeenCalled();
  });

  it("cross-connection walk: a model only in ANOTHER connection's group (absent from the pinned catalog) is reached by opening that group", async () => {
    let level: DrillWorld["level"] = "root";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      visibleModels: () => (level === "root" ? [] : level === "group" ? [] : []),
      effortRowVisible: false,
      efforts: [],
    };
    // The group levels render their OWN models once opened: conn-a's models
    // never include mistral-large; conn-b's do.
    world.visibleModels = () => {
      if (world.level === "group" && lastOpened === "conn-b") {
        return [{ connectionId: "conn-b", modelId: "mistral-large" }];
      }
      return [];
    };
    let lastOpened: string | null = null;
    const dom = fakeDrillDom(world);
    // Track which group was opened so visibleModels can answer per group.
    (dom.clickDrillGroup as ReturnType<typeof vi.fn>).mockImplementation((connectionId: string) => {
      lastOpened = connectionId;
      setTimeout(() => {
        world.level = "group";
      }, 0);
      return true;
    });
    const { facade, tabId } = readyFacade(dom, { connectionId: "conn-a", providerId: "z-ai" });
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "mistral-large" })).resolves.toEqual({ ok: true });
    // conn-a (first, pinned) was opened, missed, backed out of; then conn-b hit.
    expect(dom.clickDrillGroup).toHaveBeenNthCalledWith(1, "conn-a");
    expect(dom.clickDrillGroup).toHaveBeenNthCalledWith(2, "conn-b");
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-b", "mistral-large");
  });

  it("duplicate display names and differing render/catalog order select by RENDERED ID — the current pinned connection wins when several groups expose the same id", async () => {
    let level: DrillWorld["level"] = "root";
    let lastOpened: string | null = null;
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      // Render order deliberately differs from any catalog order; the same
      // display name "Big Model" appears under BOTH connections with
      // DIFFERENT ids — only the id disambiguates.
      groups: [
        { connectionId: "conn-b", count: 1 },
        { connectionId: "conn-a", count: 2 },
      ],
      visibleModels: () =>
        level === "group" && lastOpened !== null ? [{ connectionId: lastOpened, modelId: "shared-id" }] : [],
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    (dom.clickDrillGroup as ReturnType<typeof vi.fn>).mockImplementation((connectionId: string) => {
      lastOpened = connectionId;
      setTimeout(() => {
        world.level = "group";
      }, 0);
      return true;
    });
    const { facade, tabId } = readyFacade(dom, { connectionId: "conn-a", providerId: "z-ai" });
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "shared-id" })).resolves.toEqual({ ok: true });
    // BOTH group levels render the same id and conn-b renders first, but the
    // PINNED conn-a must be opened FIRST — the pick lands there without any
    // backtrack, never on the foreign conn-b row.
    expect(dom.clickDrillGroup).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledWith("conn-a");
    expect(dom.clickDrillBack).not.toHaveBeenCalled();
    expect(dom.clickDrillModel).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "shared-id");
  });

  it("rendered-order walk: without a pin (or when the pinned group lacks the id) remaining groups keep rendered order — foreign-first then pinned", async () => {
    // No pin at all: the walk is pure rendered order (conn-b first). conn-b
    // lacks the id; conn-a renders it.
    let level: DrillWorld["level"] = "root";
    let lastOpened: string | null = null;
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: [
        { connectionId: "conn-b", count: 1 },
        { connectionId: "conn-a", count: 1 },
      ],
      visibleModels: () =>
        level === "group" && lastOpened === "conn-a" ? [{ connectionId: "conn-a", modelId: "wanted-id" }] : [],
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    (dom.clickDrillGroup as ReturnType<typeof vi.fn>).mockImplementation((connectionId: string) => {
      lastOpened = connectionId;
      setTimeout(() => {
        world.level = "group";
      }, 0);
      return true;
    });
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "wanted-id" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillGroup).toHaveBeenNthCalledWith(1, "conn-b");
    expect(dom.clickDrillGroup).toHaveBeenNthCalledWith(2, "conn-a");
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "wanted-id");
  });

  it("missing model: every reachable group is opened and none renders the id — unknown_value, and NO item click ever fires", async () => {
    let level: DrillWorld["level"] = "root";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom, { connectionId: "conn-a", providerId: "z-ai" });
    const start = Date.now();
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "no-such-model" })).resolves.toEqual({ ok: false, reason: "unknown_value" });
    // Bounded: two groups × (open-commit + back-commit), each poll capped.
    expect(Date.now() - start).toBeLessThan(5000);
    expect(dom.clickDrillGroup).toHaveBeenCalledTimes(2);
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(2);
    expect(dom.clickDrillModel).not.toHaveBeenCalled();
  });

  it("effort success: from a group level it backs out to root, clicks the effort row, awaits the effort level, and clicks the exact data-effort item", async () => {
    let level: DrillWorld["level"] = "group";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: true,
      efforts: ["off", "high", "max"],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "max" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillEffortRow).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillEffort).toHaveBeenCalledWith("max");
  });

  it("model pick starting in a WRONG group: backs out to root with a deferred commit, then opens the right group and clicks the exact id", async () => {
    let level: DrillWorld["level"] = "group";
    let opened: string | null = "conn-b";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: [
        { connectionId: "conn-a", count: 1 },
        { connectionId: "conn-b", count: 1 },
      ],
      // Only the OPENED group's models exist on a group level — starting in
      // conn-b's page, the target simply is not there.
      visibleModels: () => (level === "group" && opened === "conn-a" ? [{ connectionId: "conn-a", modelId: "glm-5.2" }] : []),
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    (dom.clickDrillGroup as ReturnType<typeof vi.fn>).mockImplementation((connectionId: string) => {
      opened = connectionId;
      setTimeout(() => {
        world.level = "group";
      }, 0);
      return true;
    });
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: true });
    // Exactly one back (out of the wrong group) + exactly one group open.
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledWith("conn-a");
    expect(dom.clickDrillModel).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "glm-5.2");
  });

  it("model pick starting on the EFFORT level: backs out to root with a deferred commit, then opens the group and clicks the exact id", async () => {
    let level: DrillWorld["level"] = "effort";
    let opened: string | null = null;
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: [{ connectionId: "conn-a", count: 1 }],
      visibleModels: () => (level === "group" && opened === "conn-a" ? [{ connectionId: "conn-a", modelId: "glm-5.2" }] : []),
      effortRowVisible: true,
      efforts: ["off", "high"],
    };
    const dom = fakeDrillDom(world);
    (dom.clickDrillGroup as ReturnType<typeof vi.fn>).mockImplementation((connectionId: string) => {
      opened = connectionId;
      setTimeout(() => {
        world.level = "group";
      }, 0);
      return true;
    });
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillBack).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillGroup).toHaveBeenCalledWith("conn-a");
    expect(dom.clickDrillEffortRow).not.toHaveBeenCalled();
    expect(dom.clickDrillEffort).not.toHaveBeenCalled();
    expect(dom.clickDrillModel).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "glm-5.2");
  });

  it("effort from root skips the back navigation", async () => {
    let level: DrillWorld["level"] = "root";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: true,
      efforts: ["off", "high"],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "high" })).resolves.toEqual({ ok: true });
    expect(dom.clickDrillBack).not.toHaveBeenCalled();
    expect(dom.clickDrillEffortRow).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillEffort).toHaveBeenCalledWith("high");
  });

  it("effort row hidden at root: effort_row_hidden without navigating", async () => {
    const world: DrillWorld = {
      level: "root",
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "high" })).resolves.toEqual({ ok: false, reason: "effort_row_hidden" });
    expect(dom.clickDrillBack).not.toHaveBeenCalled();
    expect(dom.clickDrillEffort).not.toHaveBeenCalled();
  });

  it("effort value not in the rendered vocabulary: unknown_value without an item click", async () => {
    let level: DrillWorld["level"] = "root";
    const world: DrillWorld = {
      get level() {
        return level;
      },
      set level(v) {
        level = v;
      },
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: true,
      efforts: ["off", "high"],
    };
    const dom = fakeDrillDom(world);
    // After the effort row opens the effort level, the world's efforts must
    // match what that level renders — `clickDrillEffort` answers off the
    // RENDERED vocabulary, so widen it to include what the effort level
    // would show here (the facade must still refuse "max", which no level
    // carries).
    world.efforts = ["off", "high"];
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "effort", value: "max" })).resolves.toEqual({ ok: false, reason: "unknown_value" });
    expect(dom.clickDrillEffort).toHaveBeenCalledWith("max");
    expect(dom.clickDrillEffort).toHaveBeenCalledTimes(1);
  });

  it("failed navigation stays bounded: a back click that never reaches root reports navigation_failed after the commit deadline, not a hang", async () => {
    const world: DrillWorld = {
      level: "group",
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: false,
      efforts: [],
    };
    const dom = fakeDrillDom(world);
    // The back click reports true but NEVER commits — a genuine failed
    // navigation (row gone / handler drift).
    (dom.clickDrillBack as ReturnType<typeof vi.fn>).mockImplementation(() => true);
    const { facade, tabId } = readyFacade(dom);
    await expect(atDeadline(() => facade.modelPillPick(tabId, { kind: "effort", value: "high" }), 500)).resolves.toEqual({ ok: false, reason: "navigation_failed" });
  });

  it("deferred chip commit still holds on the drill path: a closed popover is opened first and the walk starts only after the open commits", async () => {
    let open = false;
    const world: DrillWorld = {
      level: "root",
      groups: TWO_GROUPS,
      visibleModels: () => [{ connectionId: "conn-a", modelId: "glm-5.2" }],
      effortRowVisible: true,
      efforts: ["off", "high"],
    };
    const dom = fakeDrillDom(world);
    // Start closed; the chip click commits a tick later.
    (dom.popoverOpen as unknown as ReturnType<typeof vi.fn>) = vi.fn(() => open);
    dom.clickChip = vi.fn(() => {
      setTimeout(() => {
        open = true;
      }, 0);
    });
    const { facade, tabId } = readyFacade(dom);
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: true });
    expect(dom.clickChip).toHaveBeenCalledTimes(1);
    expect(dom.clickDrillModel).toHaveBeenCalledWith("conn-a", "glm-5.2");
  });

  // ── Layer 2: the REAL accessor selectors against a fake document ───────

  it("real accessor: reads the drill level, groups, models, and effort row through the REAL selectors", () => {
    const harness = buildRealAccessorHarness("root", {
      popular: [{ connectionId: "conn-b", modelId: "mistral-large" }],
      groups: [
        { connectionId: "conn-a", count: 2, items: [] },
        { connectionId: "conn-b", count: 1, items: [] },
      ],
      efforts: ["off", "high"],
    });
    try {
      const real = harness.real;
      expect(real.drillMenuVisible!()).toBe(true);
      expect(real.drillMenuLevel!()).toBe("root");
      expect(real.drillMenuGroups!()).toEqual([
        { connectionId: "conn-a", count: 2 },
        { connectionId: "conn-b", count: 1 },
      ]);
      expect(real.drillMenuModels!()).toEqual([{ connectionId: "conn-b", modelId: "mistral-large" }]);
      expect(real.drillEffortRowVisible!()).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it("real accessor: clicks back/group/model/effort rows by their data attributes and flips the fake level one tick later", async () => {
    const harness = buildRealAccessorHarness("root", {
      popular: [{ connectionId: "conn-b", modelId: "mistral-large" }],
      groups: [{ connectionId: "conn-a", count: 2, items: [{ connectionId: "conn-a", modelId: "glm-5.2" }] }],
      efforts: ["off", "high"],
    });
    const state = harness.state;
    try {
      const real = harness.real;
      // A group level re-renders the menu with ONLY the back row + the
      // group's items — mirror that live, like the real ModelDrillMenu.
      const renderLevel = (): void => {
        harness.menu.children = [];
        harness.menu.attrs["data-level"] = state.level;
        if (state.level === "root") {
          append(
            harness.menu,
            el("button", "start-model-item", { "data-connection-id": "conn-b", "data-model-id": "mistral-large" }),
            el("button", "start-model-row start-model-group", { "data-connection-id": "conn-a", "data-model-count": "2" }),
            el("button", "start-model-row start-model-effort-row", { "data-effort": "off" }),
          );
        } else if (state.level === "group") {
          append(
            harness.menu,
            el("button", "start-model-back", {}, "Models"),
            el("button", "start-model-item", { "data-connection-id": "conn-a", "data-model-id": "glm-5.2" }),
          );
        } else {
          append(
            harness.menu,
            el("button", "start-model-back", {}, "Effort"),
            el("button", "start-model-item", { "data-effort": "off" }, "Off"),
            el("button", "start-model-item", { "data-effort": "high" }, "High"),
          );
        }
        wireDrillClicks(harness.doc, state, renderLevel);
      };
      renderLevel();
      expect(real.clickDrillGroup!("conn-a")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderLevel(); // the group level's commit re-renders the rows
      expect(harness.state.level).toBe("group");
      expect(real.clickDrillModel!("conn-a", "glm-5.2")).toBe(true);
      expect(real.clickDrillModel!("conn-a", "no-such")).toBe(false);
      // From the group level, back returns to root and the effort row opens.
      expect(real.clickDrillBack!()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderLevel();
      expect(harness.state.level).toBe("root");
      expect(real.clickDrillEffortRow!()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderLevel();
      expect(harness.state.level).toBe("effort");
      // The effort level's items carry data-effort; a miss reports false.
      expect(real.clickDrillEffort!("high")).toBe(true);
      expect(real.clickDrillEffort!("max")).toBe(false);
    } finally {
      harness.restore();
    }
  });

  it("real accessor: absent menu inside a mounted popover, absent popover, and absent root all read as no drill menu — and a popover WITHOUT the shared menu (legacy pages) does too", () => {
    const harness = buildRealAccessorHarness("root", { popular: [], groups: [], efforts: [] });
    try {
      const real = harness.real;
      // (a) popover mounted but the drill menu gone (popover closed while
      // the wrapper stays, or a legacy-pages popover rendering no menu).
      harness.popover.children = [];
      expect(real.drillMenuVisible!()).toBe(false);
      expect(real.drillMenuLevel!()).toBeNull();
      expect(real.drillMenuGroups!()).toEqual([]);
      expect(real.drillMenuModels!()).toEqual([]);
      expect(real.drillEffortRowVisible!()).toBe(false);
      expect(real.clickDrillBack!()).toBe(false);
      expect(real.clickDrillGroup!("conn-a")).toBe(false);
      expect(real.clickDrillModel!("conn-a", "glm-5.2")).toBe(false);
      expect(real.clickDrillEffortRow!()).toBe(false);
      expect(real.clickDrillEffort!("high")).toBe(false);

      // (b) the whole popover absent — the popover() chain now yields
      // undefined (not null), which a bare `!== null` probe misread as TRUE.
      harness.root.children = [];
      expect(real.drillMenuVisible!()).toBe(false);
      expect(real.drillMenuLevel!()).toBeNull();
      expect(real.drillMenuGroups!()).toEqual([]);
      expect(real.drillMenuModels!()).toEqual([]);
      expect(real.drillEffortRowVisible!()).toBe(false);
      expect(real.clickDrillBack!()).toBe(false);
      expect(real.clickDrillGroup!("conn-a")).toBe(false);
      expect(real.clickDrillModel!("conn-a", "glm-5.2")).toBe(false);
      expect(real.clickDrillEffortRow!()).toBe(false);
      expect(real.clickDrillEffort!("high")).toBe(false);

      // (c) the whole .model-pill root absent — same undefined-chain shape.
      harness.doc.children = [];
      expect(real.drillMenuVisible!()).toBe(false);
      expect(real.drillMenuLevel!()).toBeNull();
      expect(real.drillEffortRowVisible!()).toBe(false);
      expect(real.clickDrillBack!()).toBe(false);
      expect(real.clickDrillEffort!("high")).toBe(false);
    } finally {
      harness.restore();
    }
  });

  it("real accessor: currentPage maps data-level group/effort to the public model/effort shape, with the legacy .model-pill-back fallback intact", () => {
    // Drill menu present: the level comes off data-level.
    const drill = buildRealAccessorHarness("root", { popular: [], groups: [], efforts: [] });
    try {
      const real = drill.real;
      expect(real.currentPage()).toBe("root");
      drill.menu.attrs["data-level"] = "group";
      expect(real.currentPage()).toBe("model");
      drill.menu.attrs["data-level"] = "effort";
      expect(real.currentPage()).toBe("effort");
      drill.menu.attrs["data-level"] = "root";
      expect(real.currentPage()).toBe("root");
    } finally {
      drill.restore();
    }
    // Legacy pages: NO drill menu — the old .model-pill-back text decides.
    const legacy = buildRealAccessorHarness("root", { popular: [], groups: [], efforts: [] });
    try {
      const real = legacy.real;
      legacy.popover.children = []; // drop the menu
      append(legacy.popover, el("button", "model-pill-back", {}, "Model"));
      expect(real.currentPage()).toBe("model");
      legacy.popover.children = [];
      append(legacy.popover, el("button", "model-pill-back", {}, "Effort"));
      expect(real.currentPage()).toBe("effort");
      legacy.popover.children = [];
      expect(real.currentPage()).toBe("root");
    } finally {
      legacy.restore();
    }
  });

  it("real accessor: facade end-to-end over the REAL selectors — a foreign-group model is picked through actual querySelector calls", async () => {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port), { connectionId: "conn-a", providerId: "z-ai" });
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "high", availableEffortLevels: ["off", "high"] });
    tabsStore.getState().setActiveTab("tab-a");

    // The world starts at the root level with NO popular hits for the target;
    // group levels are simulated by REPLACING the menu subtree on each level
    // flip (the fake document is live — accessor helpers re-query it lazily).
    const harness = buildRealAccessorHarness("root", {
      popular: [{ connectionId: "conn-a", modelId: "glm-4.6" }],
      groups: [
        { connectionId: "conn-a", count: 1, items: [{ connectionId: "conn-a", modelId: "glm-5.2" }] },
        { connectionId: "conn-b", count: 1, items: [{ connectionId: "conn-b", modelId: "mistral-large" }] },
      ],
      efforts: ["off", "high"],
    });
    const state = harness.state;
    // ONE persistent live-state object: the click handlers mutate it in
    // place (level, which group page is open, the exact terminal item
    // clicked), so `renderLevel` and the assertions all see the latest.
    const live = { level: state.level as string, openedGroup: null as string | null, terminal: null as { kind: "model" | "effort"; connectionId?: string; id: string } | null };
    try {
      const real = harness.real;
      // Re-render the menu subtree whenever the level flips: a group level
      // shows the back button + ONLY the OPENED connection's items, exactly
      // like the real `ModelDrillMenu` (`page.kind !== "root"` renders the
      // back row; a group page renders that group's models and no others).
      const renderLevel = (): void => {
        state.level = live.level as typeof state.level;
        harness.menu.children = [];
        if (state.level === "root") {
          harness.menu.attrs["data-level"] = "root";
          append(
            harness.menu,
            el("button", "start-model-item", { "data-connection-id": "conn-a", "data-model-id": "glm-4.6" }),
            el("button", "start-model-row start-model-group", { "data-connection-id": "conn-a", "data-model-count": "1" }),
            el("button", "start-model-row start-model-group", { "data-connection-id": "conn-b", "data-model-count": "1" }),
            el("button", "start-model-row start-model-effort-row", { "data-effort": "high" }),
          );
        } else if (state.level === "group") {
          harness.menu.attrs["data-level"] = "group";
          append(harness.menu, el("button", "start-model-back", {}, "Models"));
          // Only the OPENED group's items exist on this level — the whole
          // point of the walk: another group's rows are simply not rendered.
          if (live.openedGroup === "conn-b") {
            append(harness.menu, el("button", "start-model-item", { "data-connection-id": "conn-b", "data-model-id": "mistral-large" }));
          } else {
            append(harness.menu, el("button", "start-model-item", { "data-connection-id": "conn-a", "data-model-id": "glm-5.2" }));
          }
        } else {
          harness.menu.attrs["data-level"] = "effort";
          append(harness.menu, el("button", "start-model-back", {}, "Effort"));
        }
        // A commit re-renders the WHOLE tree the accessor's click registry
        // walks — rewire after every re-render.
        rewireE2E(harness.doc, live, renderLevel);
      };
      rewireE2E(harness.doc, live, renderLevel);
      renderLevel();

      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDomD,
        noTodoPanelDomD,
        noStartScreenDomD,
        real,
        settingsStoreWithD(settingsSnapshotWithCatalogD("z-ai", [{ id: "glm-5.2" }])),
      );
      await expect(facade.modelPillPick("tab-a", { kind: "model", value: "mistral-large" })).resolves.toEqual({ ok: true });
      // The pick is terminal — flush one tick for the click's deferred commit.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The walk really opened the FOREIGN group (conn-a pinned-first missed,
      // backed out, conn-b opened) and clicked THAT group's exact row.
      expect(live.terminal).toEqual({ kind: "model", connectionId: "conn-b", id: "mistral-large" });
      expect(live.openedGroup).toBe("conn-b");
      expect(state.level).toBe("group");
    } finally {
      harness.restore();
    }
  });

  /**
   * Rewires the whole fake document's click handlers to the CURRENT render
   * closure. `live` is ONE persistent object across the whole test — the
   * click handlers mutate `live.level`/`live.openedGroup`/`live.terminal` in
   * place, so `renderLevel` and the assertions all see the latest facts.
   */
  function rewireE2E(
    doc: FakeEl,
    live: { level: string; openedGroup: string | null; terminal: { kind: "model" | "effort"; connectionId?: string; id: string } | null },
    renderLevel: () => void,
  ): void {
    wireTracked(doc, live, renderLevel);
  }

  /** Tracks committed navigation + terminal picks into the given slots, re-rendering via `rerender` on level flips. */
  function wireTracked(
    doc: FakeEl,
    slots: { level: string; openedGroup: string | null; terminal: { kind: "model" | "effort"; connectionId?: string; id: string } | null },
    rerender: () => void,
  ): void {
    const all: FakeEl[] = [];
    walk(doc, all);
    for (const node of all) {
      node.click = () => {
        setTimeout(() => {
          if (node.classes.has("start-model-back")) {
            slots.level = "root";
            slots.openedGroup = null;
          } else if (node.classes.has("start-model-group")) {
            slots.level = "group";
            slots.openedGroup = node.attrs["data-connection-id"] ?? null;
          } else if (node.classes.has("start-model-effort-row")) {
            slots.level = "effort";
          } else if (node.classes.has("start-model-item")) {
            slots.terminal =
              node.attrs["data-model-id"] !== undefined
                ? { kind: "model", connectionId: node.attrs["data-connection-id"], id: node.attrs["data-model-id"] }
                : { kind: "effort", id: node.attrs["data-effort"] ?? "" };
            return; // popover closes; no level flip, no re-render
          } else {
            return;
          }
          rerender();
        }, 0);
      };
    }
  }

  it("real accessor: end-to-end effort pick over the REAL selectors — exact data-effort item clicked, off-vocabulary value refused", async () => {
    const tabsStore: TabsStoreApi = createTabsStore();
    const registry: TabRegistry = createTabRegistry(tabsStore);
    const port = new FakeMessagePort();
    registry.registerPort("tab-a", "/ws/a", asPort(port));
    port.emit(HOST_READY("/ws/a", "sess-a"));
    port.emit({ type: "model_changed", model: "glm-5.2", reasoningEffort: "high", availableEffortLevels: ["off", "high"] });
    tabsStore.getState().setActiveTab("tab-a");

    const harness = buildRealAccessorHarness("root", {
      popular: [],
      groups: [{ connectionId: "conn-a", count: 1, items: [] }],
      efforts: ["off", "high"],
    });
    const state = harness.state;
    const live = { level: state.level as string, openedGroup: null as string | null, terminal: null as { kind: "model" | "effort"; connectionId?: string; id: string } | null };
    try {
      const real = harness.real;
      const renderLevel = (): void => {
        state.level = live.level as typeof state.level;
        harness.menu.children = [];
        if (live.level === "root") {
          harness.menu.attrs["data-level"] = "root";
          append(
            harness.menu,
            el("button", "start-model-row start-model-group", { "data-connection-id": "conn-a", "data-model-count": "1" }),
            el("button", "start-model-row start-model-effort-row", { "data-effort": "high" }),
          );
        } else {
          harness.menu.attrs["data-level"] = "effort";
          append(
            harness.menu,
            el("button", "start-model-back", {}, "Effort"),
            el("button", "start-model-item", { "data-effort": "off" }, "Off"),
            el("button", "start-model-item", { "data-effort": "high" }, "High"),
          );
        }
        rewireE2E(harness.doc, live, renderLevel);
      };
      rewireE2E(harness.doc, live, renderLevel);
      renderLevel();

      const facade = createAutomationFacade(
        registry,
        tabsStore,
        stubBridge(),
        noTranscriptDomD,
        noTodoPanelDomD,
        noStartScreenDomD,
        real,
        settingsStoreWithD(null),
      );
      await expect(facade.modelPillPick("tab-a", { kind: "effort", value: "high" })).resolves.toEqual({ ok: true });
      // The pick is terminal — the facade returns without awaiting the click's
      // deferred commit, so flush one tick before reading the recorded item.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The actual terminal click was the exact "high" data-effort item.
      expect(live.terminal).toEqual({ kind: "effort", id: "high" });
      await expect(facade.modelPillPick("tab-a", { kind: "effort", value: "max" })).resolves.toEqual({ ok: false, reason: "unknown_value" });
      // The refusal fired NO item click — the terminal record is untouched.
      expect(live.terminal).toEqual({ kind: "effort", id: "high" });
    } finally {
      harness.restore();
    }
  });

  // ── Guard/open behavior preserved alongside the drill path ─────────────

  it("legacy guards still fire before any drill interaction (pick_disabled, tab_not_active)", async () => {
    const world: DrillWorld = {
      level: "root",
      groups: TWO_GROUPS,
      visibleModels: () => [],
      effortRowVisible: true,
      efforts: ["off", "high"],
    };
    const dom = fakeDrillDom(world);
    const { facade, tabId, port, tabsStore } = readyFacade(dom);
    port.emit(FOREIGN_READY("/ws/a", "sess-a"));
    port.emit({ type: "turn_started", requestId: "r0", turnId: "t0" });
    await expect(facade.modelPillPick(tabId, { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: false, reason: "pick_disabled" });
    expect(dom.clickChip).not.toHaveBeenCalled();
    expect(dom.clickDrillGroup).not.toHaveBeenCalled();

    registryGuard: {
      void tabsStore;
    }
    await expect(facade.modelPillPick("other", { kind: "model", value: "glm-5.2" })).resolves.toEqual({ ok: false, reason: "tab_not_active" });
  });
});

function fakeDockDom(): DockDom {
  return {
    panelMode: () => null,
    panelWidth: () => null,
    conversationWidth: () => null,
    tabButton: () => null,
    clickTab: () => false,
    clickTabClose: () => false,
    clickTabSplit: () => false,
  };
}

describe("automation facade — dockTabSplit honest refusal (cross-review D6)", () => {
  function buildDockFacade(dockDom: DockDom) {
    const tabsStore = createTabsStore();
    const registry = createTabRegistry(tabsStore);
    registry.registerPort("tab-a", "/ws/tab-a", asPort(new FakeMessagePort()));
    const facade = createAutomationFacade(
      registry,
      tabsStore,
      stubBridge(),
      undefined, // 4  dom
      undefined, // 5  todoPanelDom
      undefined, // 6  startScreenDom
      undefined, // 7  modelPillDom
      undefined, // 8  settingsStore
      undefined, // 9  settingsDom
      undefined, // 9 ctxPopoverDom
      undefined, // 10 agentCardDom
      undefined, // 11 mcpPaneDom
      undefined, // 12 skillsPaneDom
      undefined, // 13 subagentsPaneDom
      undefined, // 14 profilePaneDom
      undefined, // 15 composerSlashDom
      undefined, // 16 shortcutsPaneDom
      undefined, // 17 lspPanelDom
      undefined, // 18 hooksPanelDom
      undefined, // 20 transcriptBlockDom
      undefined, // 21 tryAgainButtonDom
      undefined, // 22 providerPaneDom
      undefined, // 23 codexPaneDom
      undefined, // 24 codexProfileChipDom
      undefined, // 25 codexImportDom
      undefined, // 26 binaryTrustDialogDom
      undefined, // 27 trustedBinariesSectionDom
      undefined, // 28 childLayoutStore
      undefined, // 29 sidebarDom
      undefined, // 30 settingsLayoutDom
      dockDom, // 32 dockDom
      undefined, // 32 workflowStepsDom
      undefined, // 33 visionPaneDom
      undefined, // 34 replayStore
      undefined, // 35 replayTimer
    );
    return facade;
  }

  it("reports split_refused when the click changed nothing (window too narrow / not splittable)", () => {
    useDockStore.setState({ tabs: [{ id: "git", kind: "git", title: "Review" }], activeTabId: "git", splitTabId: null });
    const facade = buildDockFacade({
      ...fakeDockDom(),
      clickTabSplit: () => true, // the affordance was present and clicked, the store refused
    });
    expect(facade.dockTabSplit("git")).toEqual({ ok: false, reason: "split_refused" });
    expect(useDockStore.getState().splitTabId).toBe(null);
  });

  it("reports ok when the click pinned the tab", () => {
    useDockStore.setState({ tabs: [{ id: "git", kind: "git", title: "Review" }], activeTabId: "git", splitTabId: null });
    const facade = buildDockFacade({
      ...fakeDockDom(),
      clickTabSplit: () => {
        useDockStore.setState({ splitTabId: "git" });
        return true;
      },
    });
    expect(facade.dockTabSplit("git")).toEqual({ ok: true });
  });

  it("reports tab_not_present when the split affordance is missing", () => {
    const facade = buildDockFacade({ ...fakeDockDom(), clickTabSplit: () => false });
    expect(facade.dockTabSplit("ghost")).toEqual({ ok: false, reason: "tab_not_present" });
  });
});
