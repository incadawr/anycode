/**
 * IpcPermissionBroker fail-closed matrix (design §4), unit-tested in isolation:
 * allow / deny / timeout->deny / disconnect->deny / turn-cancel->deny /
 * unknown requestId ignored / double response (first wins). The timeout case
 * uses vitest fake timers so the 120s deadline is exercised deterministically.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { writeTool, readTool, createBrowserControlTools, NodeFileSystemAdapter, resolveWorkspaceWriteFacts } from "@anycode/core";
import { mkdtemp, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPermissionRules } from "@anycode/core";
import type { PermissionRequest } from "@anycode/core";
import type { HostToUiMessage } from "../shared/protocol.js";
import {
  IpcPermissionBroker,
  PERMISSION_ASK_TIMEOUT_MS,
  PLAN_APPROVAL_ASK_TIMEOUT_MS,
  resolveAskTimeoutMs,
  toWireToolMeta,
} from "./permission-broker.js";

function makeBroker(timeoutMs?: number): {
  broker: IpcPermissionBroker;
  emitted: HostToUiMessage[];
} {
  const emitted: HostToUiMessage[] = [];
  const broker = new IpcPermissionBroker((message) => emitted.push(message), timeoutMs);
  return { broker, emitted };
}

const request: PermissionRequest = {
  toolName: "Write",
  input: { file_path: "/workspace/a.txt", content: "hi" },
  metadata: writeTool.metadata,
  mode: "build",
};

function requestId(emitted: HostToUiMessage[]): string {
  const found = emitted.find((m) => m.type === "permission_request");
  if (!found || found.type !== "permission_request") {
    throw new Error("no permission_request emitted");
  }
  return found.requestId;
}

function settled(emitted: HostToUiMessage[]): Extract<HostToUiMessage, { type: "permission_settled" }>[] {
  return emitted.filter(
    (m): m is Extract<HostToUiMessage, { type: "permission_settled" }> =>
      m.type === "permission_settled",
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("IpcPermissionBroker matrix", () => {
  it("emits permission_request with the UI-safe metadata subset", () => {
    const { broker, emitted } = makeBroker();
    void broker.requestPermission(request);

    const req = emitted.find((m) => m.type === "permission_request");
    expect(req).toBeDefined();
    if (req?.type === "permission_request") {
      expect(req.toolName).toBe("Write");
      expect(req.input).toEqual(request.input);
      expect(req.mode).toBe("build");
      expect(req.metadata).toEqual(toWireToolMeta(writeTool.metadata));
    }
    broker.denyAll("cleanup", "shutdown");
  });

  it("preserves orchestrate context when presenting and restoring an approval", () => {
    const { broker, emitted } = makeBroker();
    void broker.requestPermission({ ...request, mode: "plan", orchestrate: true });
    expect(emitted.find((m) => m.type === "permission_request")).toMatchObject({ orchestrate: true });
    expect(broker.approvalState().pending).toMatchObject({ orchestrate: true });
    broker.denyAll("cleanup", "shutdown");
  });

  it("askKeepsCallIdOnReconnect", async () => {
    const { broker, emitted } = makeBroker();
    const toolCallId = "provider-call.1";
    const decision = broker.requestPermission({ ...request, toolCallId });
    const id = requestId(emitted);
    expect(id).not.toBe(toolCallId);
    expect(emitted.find((message) => message.type === "permission_request")).toMatchObject({ requestId: id, toolCallId });
    expect(broker.approvalState().pending).toMatchObject({ requestId: id, toolCallId });

    broker.handleResponse(toolCallId, "deny");
    expect(broker.approvalState().pending?.requestId).toBe(id);
    broker.handleResponse(id, "allow");
    await expect(decision).resolves.toEqual({ behavior: "allow" });
    expect(broker.approvalState().pending).toBeNull();
  });

  it("sends resolved workspace containment for aliases and restored approvals", async () => {
    const base = await mkdtemp(join(tmpdir(), "permission-alias-"));
    try {
      const root = join(base, "root");
      const alias = join(base, "alias");
      await mkdir(root);
      await symlink(root, alias, "dir");
      const fs = new NodeFileSystemAdapter();
      for (const [target, expected] of [[join(alias, "a.txt"), true], [join(base, "outside.txt"), false]] as const) {
        const workspace = await resolveWorkspaceWriteFacts(fs, root, target);
        expect(workspace).toBeDefined();
        const { broker, emitted } = makeBroker();
        void broker.requestPermission({ ...request, input: { file_path: target }, workspace });
        expect(emitted.find((m) => m.type === "permission_request")).toMatchObject({ workspaceWriteInside: expected });
        expect(broker.approvalState().pending).toMatchObject({ workspaceWriteInside: expected });
        broker.denyAll("cleanup", "shutdown");
      }
      const { broker, emitted } = makeBroker();
      void broker.requestPermission(request);
      expect(emitted.find((m) => m.type === "permission_request")).toHaveProperty("workspaceWriteInside", undefined);
      broker.denyAll("cleanup", "shutdown");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("allow: resolves to allow and settles origin=ui", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    broker.handleResponse(requestId(emitted), "allow");

    await expect(decision).resolves.toEqual({ behavior: "allow" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "allow", origin: "ui" }),
    ]);
  });

  it("allow carries updatedInput through to the dispatcher", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    broker.handleResponse(requestId(emitted), "allow", { file_path: "/workspace/b.txt", content: "x" });

    await expect(decision).resolves.toEqual({
      behavior: "allow",
      updatedInput: { file_path: "/workspace/b.txt", content: "x" },
    });
  });

  it("deny: resolves to deny and settles origin=ui", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    broker.handleResponse(requestId(emitted), "deny");

    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "ui" }),
    ]);
  });

  it("timeout: resolves to deny and settles origin=timeout", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const decision = broker.requestPermission(request);

    await vi.advanceTimersByTimeAsync(120_000);

    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "timeout" }),
    ]);
  });

  it("disconnect: denyAll resolves deny and settles origin=disconnect", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    broker.denyAll("ui disconnected", "disconnect");

    await expect(decision).resolves.toMatchObject({ behavior: "deny", reason: "ui disconnected" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "disconnect" }),
    ]);
  });

  it("turn cancel: denyAll resolves deny and settles origin=turn_cancelled", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    broker.denyAll("turn cancelled", "turn_cancelled");

    await expect(decision).resolves.toMatchObject({ behavior: "deny", reason: "turn cancelled" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "turn_cancelled" }),
    ]);
  });

  it("unknown requestId is ignored; the real response still wins", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);

    broker.handleResponse("not-a-real-id", "allow");
    expect(settled(emitted)).toHaveLength(0);
    expect(broker.pendingCount).toBe(1);

    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toHaveLength(1);
    expect(broker.pendingCount).toBe(0);
  });

  it("double response: the first answer wins, the second is ignored", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);
    const id = requestId(emitted);

    broker.handleResponse(id, "allow");
    broker.handleResponse(id, "deny");

    await expect(decision).resolves.toEqual({ behavior: "allow" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "allow", origin: "ui" }),
    ]);
  });
});

/**
 * slice 1: the "an ask is currently pending" live reader the INLINE
 * subagent stall clock polls (an inline child shares the parent's own broker
 * instance and has no push event for permission wait, unlike a session-tier
 * child). Widens the core PermissionBroker port with an optional
 * `isAwaitingApproval` property; this is its one concrete implementation.
 */
describe("IpcPermissionBroker.isAwaitingApproval (slice 1)", () => {
  it("is false with nothing pending, true while an ask is parked (shown or queued), and false again once every ask settles", async () => {
    const { broker, emitted } = makeBroker();
    expect(broker.isAwaitingApproval).toBe(false);

    const first = broker.requestPermission({ ...request, toolName: "First" });
    const second = broker.requestPermission({ ...request, toolName: "Second" });
    // Second is queued (pendingCount 2), not yet shown — still counts as "awaiting".
    expect(broker.pendingCount).toBe(2);
    expect(broker.isAwaitingApproval).toBe(true);

    broker.handleResponse(requestId(emitted), "allow");
    await first;
    expect(broker.isAwaitingApproval).toBe(true);

    const secondId = emitted.filter((m) => m.type === "permission_request")[1]!.requestId;
    broker.handleResponse(secondId, "allow");
    await second;
    expect(broker.pendingCount).toBe(0);
    expect(broker.isAwaitingApproval).toBe(false);
  });
});

describe("IpcPermissionBroker FIFO presentation queue (design §2.12, R7)", () => {
  function requestsOf(emitted: HostToUiMessage[]): Extract<HostToUiMessage, { type: "permission_request" }>[] {
    return emitted.filter(
      (m): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request",
    );
  }

  it("a second concurrent ask is not sent to the UI until the first settles, then is presented in arrival order", async () => {
    const { broker, emitted } = makeBroker();

    const first = broker.requestPermission({ ...request, toolName: "First" });
    const second = broker.requestPermission({ ...request, toolName: "Second" });

    // Only the first request has been presented; the second is parked (both are "pending").
    expect(requestsOf(emitted)).toHaveLength(1);
    expect(requestsOf(emitted)[0]?.toolName).toBe("First");
    expect(broker.pendingCount).toBe(2);

    broker.handleResponse(requestId(emitted), "allow");
    await expect(first).resolves.toEqual({ behavior: "allow" });

    // Settling the first frees the slot: the second is now presented.
    expect(requestsOf(emitted)).toHaveLength(2);
    expect(requestsOf(emitted)[1]?.toolName).toBe("Second");

    const secondId = requestsOf(emitted)[1]!.requestId;
    broker.handleResponse(secondId, "deny");
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
  });

  it("a third ask queued behind two others is presented only after both prior asks settle", async () => {
    const { broker, emitted } = makeBroker();

    const first = broker.requestPermission({ ...request, toolName: "First" });
    const second = broker.requestPermission({ ...request, toolName: "Second" });
    const third = broker.requestPermission({ ...request, toolName: "Third" });

    expect(requestsOf(emitted).map((r) => r.toolName)).toEqual(["First"]);

    broker.handleResponse(requestsOf(emitted)[0]!.requestId, "deny");
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(requestsOf(emitted).map((r) => r.toolName)).toEqual(["First", "Second"]);

    broker.handleResponse(requestsOf(emitted)[1]!.requestId, "deny");
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
    expect(requestsOf(emitted).map((r) => r.toolName)).toEqual(["First", "Second", "Third"]);

    broker.handleResponse(requestsOf(emitted)[2]!.requestId, "deny");
    await expect(third).resolves.toMatchObject({ behavior: "deny" });
  });

  it("denyAll drains both the queue and the shown request, without ever presenting the queued ones", async () => {
    const { broker, emitted } = makeBroker();

    const first = broker.requestPermission({ ...request, toolName: "First" });
    const second = broker.requestPermission({ ...request, toolName: "Second" });
    const third = broker.requestPermission({ ...request, toolName: "Third" });

    expect(broker.pendingCount).toBe(3);
    expect(requestsOf(emitted)).toHaveLength(1);

    broker.denyAll("shutting down", "shutdown");

    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
    await expect(third).resolves.toMatchObject({ behavior: "deny" });

    // The queued asks (Second, Third) were denied WITHOUT ever being presented.
    expect(requestsOf(emitted)).toHaveLength(1);
    expect(settled(emitted)).toHaveLength(3);
    expect(settled(emitted).every((s) => s.origin === "shutdown" && s.behavior === "deny")).toBe(true);
    expect(broker.pendingCount).toBe(0);
  });

  it("denyAll on an empty broker (no pending asks) is a safe no-op", () => {
    const { broker, emitted } = makeBroker();
    expect(() => broker.denyAll("noop", "disconnect")).not.toThrow();
    expect(emitted).toHaveLength(0);
    expect(broker.pendingCount).toBe(0);
  });

  it("the 120s timeout is armed when the request is actually sent to the UI, not when it is queued", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);

    const first = broker.requestPermission({ ...request, toolName: "First" });
    const second = broker.requestPermission({ ...request, toolName: "Second" });

    // 100s pass while "Second" is still queued (never shown) — it must NOT time out yet,
    // because its own 120s clock has not started (it only starts once presented).
    await vi.advanceTimersByTimeAsync(100_000);
    expect(settled(emitted)).toHaveLength(0);

    // "First" (shown at t=0) times out at 120s while "Second" is still waiting in the queue.
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toEqual([expect.objectContaining({ behavior: "deny", origin: "timeout" })]);

    // Settling "First" presents "Second" now, at t=120_000 — its own 120s clock starts here.
    expect(requestsOf(emitted).map((r) => r.toolName)).toEqual(["First", "Second"]);

    // 119s after being shown: still not timed out.
    await vi.advanceTimersByTimeAsync(119_000);
    expect(settled(emitted)).toHaveLength(1);

    // 1s later (120s after being shown): now it times out too.
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "timeout" }),
      expect.objectContaining({ behavior: "deny", origin: "timeout" }),
    ]);
  });
});

describe("IpcPermissionBroker.pendingToolName (slice 2.2.3, design §5)", () => {
  it("returns the toolName of a still-pending ask (shown or queued)", () => {
    const { broker, emitted } = makeBroker();
    void broker.requestPermission({ ...request, toolName: "Bash" });
    void broker.requestPermission({ ...request, toolName: "Second" });

    const shownId = requestId(emitted);
    expect(broker.pendingToolName(shownId)).toBe("Bash");
    // the second ask is queued (not yet presented) but still resolvable by id.
    expect(broker.pendingCount).toBe(2);

    broker.denyAll("cleanup", "shutdown");
  });

  it("returns undefined for an unknown requestId", () => {
    const { broker } = makeBroker();
    expect(broker.pendingToolName("not-a-real-id")).toBeUndefined();
  });

  it("returns undefined once the ask has settled (handleResponse removes it)", () => {
    const { broker, emitted } = makeBroker();
    void broker.requestPermission(request);
    const id = requestId(emitted);

    broker.handleResponse(id, "allow");

    expect(broker.pendingToolName(id)).toBeUndefined();
  });
});

/**
 * an ExitPlanMode ask is a human reading a whole implementation plan,
 * not a one-glance "allow this command?" — the generic 120 s deadline would
 * fail-closed-deny a plan the user is still reading, and the model would be
 * told the plan was rejected. The plan ask therefore gets its own, longer
 * deadline; it is a floor, never a shortening, so it can only ever be safer
 * than the generic one.
 */
describe("plan-approval ask deadline", () => {
  const planRequest: PermissionRequest = {
    toolName: "ExitPlanMode",
    input: { plan: "## Plan\n\n1. do the thing" },
    metadata: { ...writeTool.metadata, name: "ExitPlanMode", needsApproval: true },
    mode: "plan",
  };

  it("resolves a longer deadline for ExitPlanMode than for any other tool", () => {
    expect(resolveAskTimeoutMs("ExitPlanMode", PERMISSION_ASK_TIMEOUT_MS)).toBe(PLAN_APPROVAL_ASK_TIMEOUT_MS);
    expect(PLAN_APPROVAL_ASK_TIMEOUT_MS).toBeGreaterThan(PERMISSION_ASK_TIMEOUT_MS);
    expect(resolveAskTimeoutMs("Write", PERMISSION_ASK_TIMEOUT_MS)).toBe(PERMISSION_ASK_TIMEOUT_MS);
    expect(resolveAskTimeoutMs("Bash", 5_000)).toBe(5_000);
  });

  it("is a floor, never a shortening — a host configured with an even longer deadline keeps it", () => {
    const longer = PLAN_APPROVAL_ASK_TIMEOUT_MS * 2;
    expect(resolveAskTimeoutMs("ExitPlanMode", longer)).toBe(longer);
  });

  it("does not deny a pending plan while the generic deadline elapses", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const decision = broker.requestPermission(planRequest);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled(emitted)).toEqual([]);
    expect(broker.pendingCount).toBe(1);

    // Still fail-closed, just later: its own deadline eventually denies it.
    await vi.advanceTimersByTimeAsync(PLAN_APPROVAL_ASK_TIMEOUT_MS);
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(settled(emitted)).toEqual([
      expect.objectContaining({ behavior: "deny", origin: "timeout" }),
    ]);
  });
});

/**
 * an unanswered ask means nobody is at the screen, and every later ask
 * in that session is denied outright instead of burning its own full deadline.
 * The live failure this prevents: four serial asks × 120 s of dead wall clock,
 * plus a subagent losing its entire time budget to asks no one could answer.
 */
describe("unattended latch", () => {
  it("denies later asks immediately, without presenting them, once one expired", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.isUnattended).toBe(true);

    const presentedBefore = emitted.filter((m) => m.type === "permission_request").length;
    // No timer advanced between here and the assertions: the wall clock spent by
    // these five asks is zero, so total wait stays bounded by ONE deadline
    // regardless of how many tools the model tries.
    const later = await Promise.all([
      broker.requestPermission(request),
      broker.requestPermission(request),
      broker.requestPermission(request),
      broker.requestPermission(request),
      broker.requestPermission(request),
    ]);

    expect(later.every((d) => d.behavior === "deny")).toBe(true);
    expect(emitted.filter((m) => m.type === "permission_request").length).toBe(presentedBefore);
    expect(broker.pendingCount).toBe(0);
  });

  it("tells the model the refusal is not on the merits and that retrying will not help", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);

    const expired = await first;
    expect(expired.behavior).toBe("deny");
    const expiredReason = expired.behavior === "deny" ? expired.reason : "";
    expect(expiredReason).toContain("expired unanswered after 2 minutes");
    expect(expiredReason).not.toMatch(/\d+ms/);
    expect(expiredReason).toContain("NOT a refusal on the merits");
    expect(expiredReason).toContain("rephrased equivalent");

    const latched = await broker.requestPermission(request);
    expect(latched.behavior).toBe("deny");
    const latchedReason = latched.behavior === "deny" ? latched.reason : "";
    expect(latchedReason).toContain("unattended");
    expect(latchedReason).toContain("NOT a refusal on the merits");
  });

  it("a permission answer disarms the latch — asking resumes", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await first;
    expect(broker.isUnattended).toBe(true);

    // The click lands on an ask that already expired: unknown requestId, ignored
    // as a decision — but it is still proof that a human came back.
    broker.handleResponse(requestId(emitted), "allow");
    expect(broker.isUnattended).toBe(false);

    const presentedBefore = emitted.filter((m) => m.type === "permission_request").length;
    void broker.requestPermission(request);
    expect(emitted.filter((m) => m.type === "permission_request").length).toBe(presentedBefore + 1);
  });

  it("noteHumanPresent disarms the latch and is idempotent when it was never armed", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    broker.noteHumanPresent();
    expect(broker.isUnattended).toBe(false);

    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await first;
    expect(broker.isUnattended).toBe(true);

    broker.noteHumanPresent();
    broker.noteHumanPresent();
    expect(broker.isUnattended).toBe(false);
  });

  it("the latch never turns an ask into an allow", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await first;

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const decision = await broker.requestPermission(request);
      expect(decision.behavior).toBe("deny");
    }
  });
});

/**
 * cross-review finding 1: the latch's owner-recovery contract.
 * The scenario that made 4078's posture safe was "a build-mode codex child
 * now asks through the broker, the owner opens the child's tab and answers".
 * That contract has TWO halves, and only the first was wired:
 *
 *  1. before expiry — the owner clicks: `handleResponse` disarms (proven
 *     above, "a permission answer disarms the latch").
 *  2. AFTER expiry (the detached-child case): the ask expired unseen in the
 *     hidden child tab (a detached run has no live card), the latch
 *     armed, and the owner then opens the tab and answers the EXPIRED ask.
 *     The click still routes through `handleResponse` — the latch's rule is
 *     "a click is proof of a human — even for an unknown/already-settled
 *     requestId, since the click happened either way" — so the latch MUST
 *     disarm there too, and asking must resume.
 *
 * It does (handleResponse calls noteHumanPresent before settle, and settle
 * ignores the unknown id): these tests pin it so the recovery path can never
 * be "fixed" away. Without it, an unattended detached build child that armed
 * the latch once would keep fast-denying its whole run even while its owner
 * is actively reading the tab.
 */
describe("unattended latch — owner recovery after expiry (finding 1)", () => {
  it("a click on the EXPIRED ask disarms the latch and asking resumes", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.isUnattended).toBe(true);

    // The owner opened the child's tab late and answered the expired ask.
    broker.handleResponse(requestId(emitted), "allow");
    expect(broker.isUnattended).toBe(false);

    // Asking resumes: the next ask is PRESENTED again, not fast-denied.
    const presentedBefore = emitted.filter((m) => m.type === "permission_request").length;
    void broker.requestPermission(request);
    expect(emitted.filter((m) => m.type === "permission_request").length).toBe(presentedBefore + 1);

    broker.denyAll("cleanup", "shutdown");
  });

  it("the expired-ask click's decision itself is still ignored (first response wins) — only the latch moves", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    const settledBefore = settled(emitted).length;
    await first;

    broker.handleResponse(requestId(emitted), "allow");
    // No second permission_settled for the already-expired ask...
    expect(settled(emitted).length).toBe(settledBefore);
    // ...and the re-armed asking path still fail-closes on a second expiry.
    const second = broker.requestPermission(request);
    const presented = emitted.filter((m) => m.type === "permission_request").length;
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
    expect(emitted.filter((m) => m.type === "permission_request").length).toBe(presented);
  });
});

/**
 * the always-allow seam the two ENGINE boots pass and the core boot
 * deliberately does not (see PermissionRuleMatcher's header). These assert both
 * halves: a matching rule is answered without ever reaching the UI, and a
 * broker constructed without the seam is byte-identical to every
 * one — which is what makes the core path's hook-can-still-ask invariant safe.
 */
describe("IpcPermissionBroker always-allow rules", () => {
  function makeRuledBroker(matches: (toolName: string, input: unknown) => boolean): {
    broker: IpcPermissionBroker;
    emitted: HostToUiMessage[];
    seen: { toolName: string; input: unknown }[];
  } {
    const emitted: HostToUiMessage[] = [];
    const seen: { toolName: string; input: unknown }[] = [];
    const broker = new IpcPermissionBroker((message) => emitted.push(message), undefined, {
      matches(toolName, input) {
        seen.push({ toolName, input });
        return matches(toolName, input);
      },
    });
    return { broker, emitted, seen };
  }

  it("answers a matching ask with allow, without a permission_request and without parking it", async () => {
    // the shared `request` fixture is a Write WITHOUT workspace
    // facts, which the rule seam now correctly refuses to auto-allow — so this
    // suite's own Write asks carry facts proving an inside-workspace target
    // (the shape every real Write approval now arrives with via the dispatcher
    // / approval-bridge fact minting).
    const inside: PermissionRequest = {
      ...request,
      workspace: { root: "/workspace", resolvedPath: "/workspace/a.txt" },
    };
    const { broker, emitted, seen } = makeRuledBroker(() => true);

    await expect(broker.requestPermission(inside)).resolves.toEqual({ behavior: "allow" });
    // Nothing reached the UI at all — neither the ask nor a settle it would
    // have to reconcile against an ask it never saw.
    expect(emitted).toEqual([]);
    expect(broker.pendingCount).toBe(0);
    // The store is consulted with the ask's own toolName and raw input FIRST,
    // so a rule literally stored against the ask's own toolName always wins
    // untranslated. (later added ONE scoped exception: an unmatched
    // CodexExec command approval retries as Bash/{command} — see the
    // suite below. This Write-tool case remains untranslated.)
    expect(seen).toEqual([{ toolName: "Write", input: inside.input }]);
  });

  it("arms no deadline for a rule-allowed ask", async () => {
    vi.useFakeTimers();
    const inside: PermissionRequest = {
      ...request,
      workspace: { root: "/workspace", resolvedPath: "/workspace/a.txt" },
    };
    const { broker, emitted } = makeRuledBroker(() => true);

    await expect(broker.requestPermission(inside)).resolves.toEqual({ behavior: "allow" });
    await vi.advanceTimersByTimeAsync(PERMISSION_ASK_TIMEOUT_MS * 2);
    expect(settled(emitted)).toEqual([]);
  });

  it("presents a non-matching ask exactly as before", async () => {
    const { broker, emitted } = makeRuledBroker(() => false);
    const decision = broker.requestPermission(request);

    expect(broker.pendingCount).toBe(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("does not queue behind a shown ask: a rule-allowed call resolves while another is in front of the UI", async () => {
    const { broker, emitted } = makeRuledBroker((toolName) => toolName === "Read");
    const shown = broker.requestPermission(request);
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);

    // The FIFO queue exists because the renderer has one modal slot. A rule
    // match never needs that slot, so it must not inherit the queue's latency —
    // otherwise an always-allowed read would still wait out the human.
    const readRequest: PermissionRequest = { ...request, toolName: "Read", input: { file_path: "/workspace/a.txt" } };
    await expect(broker.requestPermission(readRequest)).resolves.toEqual({ behavior: "allow" });
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
    expect(broker.pendingCount).toBe(1);

    broker.handleResponse(requestId(emitted), "allow");
    await expect(shown).resolves.toMatchObject({ behavior: "allow" });
  });

  it("without the seam (the core boot's broker) every ask is still parked and presented", async () => {
    const { broker, emitted } = makeBroker();
    const decision = broker.requestPermission(request);

    expect(broker.pendingCount).toBe(1);
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
    broker.handleResponse(requestId(emitted), "allow");
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
  });
});

/**
 * mandatoryApproval ("always asks" means ALWAYS): a broker seeded with
 * persisted rules — exactly what both engine boots do at startup — must not
 * answer a BrowserEval ask from a stored rule. Red on the old code: a bare
 * `{toolName:"BrowserEval"}` rule was auto-allowed here before any UI, so an
 * "Always allow" saved once in the past silently silenced every later ask.
 */
describe("IpcPermissionBroker — a mandatory-approval ask ignores the rule seam", () => {
  const evalRequest = (): PermissionRequest => ({
    toolName: "BrowserEval",
    input: { expression: "document.cookie" },
    metadata: createBrowserControlTools().eval.metadata,
    mode: "build",
  });

  function makeSeededBroker(rule: { toolName: string; pattern?: string }): {
    broker: IpcPermissionBroker;
    emitted: HostToUiMessage[];
  } {
    const emitted: HostToUiMessage[] = [];
    const rules = new SessionPermissionRules();
    rules.add(rule);
    const broker = new IpcPermissionBroker((message) => emitted.push(message), undefined, rules);
    return { broker, emitted };
  }

  it("a seeded bare BrowserEval rule does not auto-allow: the ask is presented, and only a UI answer settles it", async () => {
    const { broker, emitted } = makeSeededBroker({ toolName: "BrowserEval" });
    const decision = broker.requestPermission(evalRequest());

    const req = emitted.find((m) => m.type === "permission_request");
    expect(req).toBeDefined();
    expect(broker.pendingCount).toBe(1);
    broker.handleResponse(requestId(emitted), "allow");
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
  });

  it("control: the same seam still auto-allows an ordinary rule-matched ask without any UI event", async () => {
    const { broker, emitted } = makeSeededBroker({ toolName: "Read" });
    const readRequest: PermissionRequest = {
      toolName: "Read",
      input: { file_path: "/workspace/a.txt" },
      metadata: readTool.metadata,
      mode: "build",
    };
    await expect(broker.requestPermission(readRequest)).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
  });
});

/**
 * Where the latch and the rule seam meet — a case neither branch
 * could see alone, since each shipped without the other. The rule wins: it is a
 * standing human answer given in advance, so the "nobody is at the screen"
 * premise the latch reasons from simply does not apply to it. The opposite
 * order would switch every always-allow rule off the moment the latch armed,
 * defeating exactly the unattended runs the rules exist to serve.
 */
describe("always-allow rules vs the unattended latch", () => {
  function makeLatchedRuledBroker(matches: (toolName: string) => boolean): {
    broker: IpcPermissionBroker;
    emitted: HostToUiMessage[];
  } {
    const emitted: HostToUiMessage[] = [];
    const broker = new IpcPermissionBroker((message) => emitted.push(message), 120_000, {
      matches: (toolName) => matches(toolName),
    });
    return { broker, emitted };
  }

  it("still allows a rule-matched call after the latch has armed", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeLatchedRuledBroker((toolName) => toolName === "Read");

    // Arm the latch on a call no rule covers.
    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.isUnattended).toBe(true);

    const readRequest: PermissionRequest = {
      ...request,
      toolName: "Read",
      input: { file_path: "/workspace/a.txt" },
    };
    await expect(broker.requestPermission(readRequest)).resolves.toEqual({ behavior: "allow" });
    expect(broker.pendingCount).toBe(0);
    // Allowed without ever going in front of a UI nobody is watching.
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
  });

  it("keeps denying an unmatched call while the latch is armed", async () => {
    vi.useFakeTimers();
    const { broker } = makeLatchedRuledBroker((toolName) => toolName === "Read");

    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await first;

    const decision = await broker.requestPermission(request);
    expect(decision.behavior).toBe("deny");
    const reason = decision.behavior === "deny" ? decision.reason : "";
    expect(reason).toContain("unattended");
  });

  it("a rule-allowed call is not proof of a human — the latch stays armed", async () => {
    vi.useFakeTimers();
    const { broker } = makeLatchedRuledBroker((toolName) => toolName === "Read");

    const first = broker.requestPermission(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await first;

    await broker.requestPermission({
      ...request,
      toolName: "Read",
      input: { file_path: "/workspace/a.txt" },
    });
    expect(broker.isUnattended).toBe(true);
  });
});

/**
 * scoped broker-only translation. The rule seam deliberately forbade any
 * Bash/CodexExec translation; this change carves out exactly one exception — a
 * CodexExec request that missed every rule under its own name and carries a
 * string `command` (and is not a stdin write) is retried against the matcher
 * as ("Bash", {command}). Core matching semantics, upstream hooks, and the
 * core boot path are untouched: this seam only exists on engine-boot brokers.
 * Real SessionPermissionRules are used so the per-segment fail-closed pattern
 * semantics are the live ones, not a stub.
 */
describe("IpcPermissionBroker CodexExec->Bash rule translation", () => {
  const execMetadata = { ...writeTool.metadata, name: "CodexExec" };

  function codexExec(command: string, input: Record<string, unknown> = {}): PermissionRequest {
    return {
      toolName: "CodexExec",
      input: { command, ...input },
      metadata: execMetadata,
      mode: "build",
    };
  }

  function makeRulesBroker(rules: { toolName: string; pattern?: string }[]) {
    const emitted: HostToUiMessage[] = [];
    const store = new SessionPermissionRules();
    for (const rule of rules) store.add(rule);
    const broker = new IpcPermissionBroker((message) => emitted.push(message), undefined, store);
    return { broker, emitted };
  }

  it("a Bash `git *` rule auto-allows a CodexExec git status, silently", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "Bash", pattern: "git *" }]);
    await expect(broker.requestPermission(codexExec("git status"))).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
    expect(broker.pendingCount).toBe(0);
  });

  it("a Bash `git *` rule does not match npm install; the ask is presented", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "Bash", pattern: "git *" }]);
    const decision = broker.requestPermission(codexExec("npm install"));
    expect(broker.pendingCount).toBe(1);
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("per-segment fail-closed: rm -rf x and compound git status && npm install stay asks", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "Bash", pattern: "git *" }]);
    const rmDecision = broker.requestPermission(codexExec("rm -rf x"));
    broker.handleResponse(requestId(emitted), "deny");
    await expect(rmDecision).resolves.toMatchObject({ behavior: "deny" });

    const compoundDecision = broker.requestPermission(codexExec("git status && npm install"));
    const presented = emitted.filter((m) => m.type === "permission_request");
    const compoundId = presented.at(-1);
    if (!compoundId || compoundId.type !== "permission_request") throw new Error("missing second ask");
    broker.handleResponse(compoundId.requestId, "deny");
    await expect(compoundDecision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("a stdin write is never translated: kind writeStdin stays an ask even for git status", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "Bash", pattern: "git *" }]);
    const decision = broker.requestPermission(codexExec("git status", { kind: "writeStdin" }));
    expect(broker.pendingCount).toBe(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("a CodexExec-specific rule still matches first, without needing the Bash retry", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "CodexExec", pattern: "ls *" }]);
    await expect(broker.requestPermission(codexExec("ls -la"))).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
    expect(broker.pendingCount).toBe(0);
  });

  it("a CodexExec request with no command never falls back to the Bash retry", async () => {
    const { broker, emitted } = makeRulesBroker([{ toolName: "Bash", pattern: "git *" }]);
    const request: PermissionRequest = {
      toolName: "CodexExec",
      input: { cwd: "/workspace" },
      metadata: execMetadata,
      mode: "build",
    };
    const decision = broker.requestPermission(request);
    expect(broker.pendingCount).toBe(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });
});

/**
 * (cross-review F1): the ENGINE-boot rule seam must honour the
 * same workspace confinement the core boot enforces. A persisted
 * `{toolName:"Write"}` rule (global settings.json, seeding) may not
 * silently allow a Write whose target cannot be PROVEN inside the session
 * workspace — on a claude/codex boot the broker is the only gate, so an
 * unconfined matcher here reproduces the 4294 incident verbatim (child
 * worktree session writes into the main checkout, no modal, no supervisor
 * visibility).
 */
describe("IpcPermissionBroker rules vs workspace confinement", () => {
  function makeConfinedBroker(rules: { toolName: string; pattern?: string }[]): {
    broker: IpcPermissionBroker;
    emitted: HostToUiMessage[];
  } {
    const emitted: HostToUiMessage[] = [];
    const store = new SessionPermissionRules();
    for (const rule of rules) store.add(rule);
    const broker = new IpcPermissionBroker((message) => emitted.push(message), undefined, store);
    return { broker, emitted };
  }

  const inside: PermissionRequest = {
    toolName: "Write",
    input: { file_path: "/ws/a.txt", content: "hi" },
    metadata: writeTool.metadata,
    mode: "build",
    workspace: { root: "/ws", resolvedPath: "/ws/a.txt" },
  };
  const outside: PermissionRequest = {
    toolName: "Write",
    input: { file_path: "/main-checkout/a.txt", content: "hi" },
    metadata: writeTool.metadata,
    mode: "build",
    workspace: { root: "/repo/.anycode/worktrees/x", resolvedPath: "/main-checkout/a.txt" },
  };

  it("a blanket Write rule still allows a target PROVEN inside the workspace (no modal)", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Write" }]);
    await expect(broker.requestPermission(inside)).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
  });

  it("F1 reproduce: a blanket Write rule does NOT silently allow a target outside the workspace — the ask is presented", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Write" }]);
    const decision = broker.requestPermission(outside);
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
    expect(broker.pendingCount).toBe(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("F1 reproduce: absent facts (unprovable) never ride a Write/Edit/MultiEdit rule — the ask is presented", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Write" }]);
    const noFacts: PermissionRequest = {
      toolName: "Write",
      input: { file_path: "/main-checkout/a.txt", content: "hi" },
      metadata: writeTool.metadata,
      mode: "build",
    };
    const decision = broker.requestPermission(noFacts);
    expect(emitted.filter((m) => m.type === "permission_request")).toHaveLength(1);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("a PATTERNED Write rule (`/ws/**`) stays silent-allow for a proven-inside match", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Write", pattern: "/ws/**" }]);
    await expect(broker.requestPermission(inside)).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
  });

  it("Edit and MultiEdit are confined like Write; a non-write tool (Read) is untouched by the confinement", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Edit" }, { toolName: "Read" }]);
    const editOutside: PermissionRequest = {
      toolName: "Edit",
      input: { file_path: "/elsewhere/a.txt", old_string: "a", new_string: "b" },
      metadata: writeTool.metadata,
      mode: "build",
      workspace: { root: "/ws", resolvedPath: "/elsewhere/a.txt" },
    };
    const editDecision = broker.requestPermission(editOutside);
    broker.handleResponse(requestId(emitted), "deny");
    await expect(editDecision).resolves.toMatchObject({ behavior: "deny" });

    const readAnywhere: PermissionRequest = {
      toolName: "Read",
      input: { file_path: "/elsewhere/a.txt" },
      metadata: writeTool.metadata,
      mode: "build",
    };
    await expect(broker.requestPermission(readAnywhere)).resolves.toEqual({ behavior: "allow" });
  });

  it("the CodexExec->Bash retry is unaffected — command-line tools carry no workspace facts", async () => {
    const { broker, emitted } = makeConfinedBroker([{ toolName: "Bash", pattern: "git *" }]);
    const codexExec: PermissionRequest = {
      toolName: "CodexExec",
      input: { command: "git status" },
      metadata: { ...writeTool.metadata, name: "CodexExec" },
      mode: "build",
    };
    await expect(broker.requestPermission(codexExec)).resolves.toEqual({ behavior: "allow" });
    expect(emitted).toEqual([]);
  });
});

describe("external answers and the pending snapshot", () => {
  afterEach(() => { vi.useRealTimers(); });
  const asks = (emitted: HostToUiMessage[]) => emitted.filter((m): m is Extract<HostToUiMessage, { type: "permission_request" }> => m.type === "permission_request");

  it("T8 pendingSnapshot lists the shown ask first, then the queue in arrival order; expiresInMs counts down and is null for queued; copies only", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(60_000);
    void broker.requestPermission(request);
    void broker.requestPermission({ ...request, input: { file_path: "/workspace/b.txt", content: "b" } });
    void broker.requestPermission({ ...request, input: { file_path: "/workspace/c.txt", content: "c" } });
    const shown = requestId(emitted);
    let snap = broker.pendingSnapshot();
    expect(snap.map((s) => s.presented)).toEqual([true, false, false]);
    expect(snap[0]!.requestId).toBe(shown);
    expect(snap[1]!.input).toEqual({ file_path: "/workspace/b.txt", content: "b" });
    expect(snap[2]!.input).toEqual({ file_path: "/workspace/c.txt", content: "c" });
    expect(snap[0]!.expiresInMs).toBe(60_000);
    expect(snap[1]!.expiresInMs).toBeNull();
    vi.advanceTimersByTime(10_000);
    snap = broker.pendingSnapshot();
    expect(snap[0]!.expiresInMs).toBe(50_000);
    expect(snap[2]!.expiresInMs).toBeNull();
    // Copies: mutating what the caller got never changes the broker.
    snap[0]!.toolName = "Evil";
    (snap[0]!.input as { file_path: string }).file_path = "/etc/passwd";
    const fresh = broker.pendingSnapshot();
    expect(fresh[0]!.toolName).toBe("Write");
    expect(fresh[0]!.input).toEqual({ file_path: "/workspace/a.txt", content: "hi" });
    broker.denyAll("done", "shutdown");
    expect(broker.pendingSnapshot()).toEqual([]);
  });

  it("T9 respondExternal allow settles the ask with origin external, presents the next queued ask and disarms the unattended latch", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(1_000);
    const first = broker.requestPermission(request);
    const second = broker.requestPermission({ ...request, input: { file_path: "/workspace/b.txt", content: "b" } });
    const firstId = requestId(emitted);
    vi.advanceTimersByTime(1_000);
    await expect(first).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.isUnattended).toBe(true);
    expect(asks(emitted)).toHaveLength(2);
    const secondId = asks(emitted)[1]!.requestId;
    expect(secondId).not.toBe(firstId);
    expect(broker.respondExternal(secondId, "allow")).toEqual({ result: "answered" });
    await expect(second).resolves.toEqual({ behavior: "allow" });
    expect(settled(emitted).find((m) => m.requestId === secondId)).toMatchObject({ behavior: "allow", origin: "external" });
    expect(broker.isUnattended).toBe(false);
    const third = broker.requestPermission({ ...request, input: { file_path: "/workspace/c.txt", content: "c" } });
    expect(asks(emitted)).toHaveLength(3);
    broker.denyAll("done", "shutdown");
    await third;
  });

  it("T10 race: the first answer wins and the second is reported, never acted on, one permission_settled either way", async () => {
    const uiFirst = makeBroker();
    const askA = uiFirst.broker.requestPermission(request);
    const idA = requestId(uiFirst.emitted);
    uiFirst.broker.handleResponse(idA, "allow");
    expect(uiFirst.broker.respondExternal(idA, "deny")).toEqual({ result: "already_answered", settledBy: "ui" });
    await expect(askA).resolves.toEqual({ behavior: "allow" });
    expect(settled(uiFirst.emitted)).toHaveLength(1);
    expect(settled(uiFirst.emitted)[0]).toMatchObject({ behavior: "allow", origin: "ui" });

    const externalFirst = makeBroker();
    const askB = externalFirst.broker.requestPermission(request);
    const idB = requestId(externalFirst.emitted);
    expect(externalFirst.broker.respondExternal(idB, "deny")).toEqual({ result: "answered" });
    externalFirst.broker.handleResponse(idB, "allow");
    const decision = await askB;
    expect(decision).toEqual({ behavior: "deny", reason: "denied from the Sessions API" });
    expect(settled(externalFirst.emitted)).toHaveLength(1);
    expect(settled(externalFirst.emitted)[0]).toMatchObject({ behavior: "deny", origin: "external" });
  });

  it("T11 respondExternal: unknown id, timed-out, denied-by-turn-cancel, eviction past 64, reason text, and never the rules matcher", async () => {
    vi.useFakeTimers();
    const emittedA: HostToUiMessage[] = [];
    const brokerA = new IpcPermissionBroker((m) => emittedA.push(m), 1_000);
    expect(brokerA.respondExternal("no-such-id", "allow")).toEqual({ result: "not_found" });
    const timed = brokerA.requestPermission(request);
    vi.advanceTimersByTime(1_000);
    await timed;
    expect(brokerA.respondExternal(settled(emittedA)[0]!.requestId, "allow")).toEqual({ result: "already_answered", settledBy: "timeout" });

    const emittedB: HostToUiMessage[] = [];
    const brokerB = new IpcPermissionBroker((m) => emittedB.push(m));
    const cancelled = brokerB.requestPermission(request);
    const cancelledId = requestId(emittedB);
    brokerB.denyAll("turn cancelled", "turn_cancelled");
    await expect(cancelled).resolves.toEqual({ behavior: "deny", reason: "turn cancelled" });
    expect(brokerB.respondExternal(cancelledId, "allow")).toEqual({ result: "already_answered", settledBy: "turn_cancelled" });
    const denied = brokerB.requestPermission({ ...request, input: { file_path: "/workspace/x.txt", content: "x" } });
    const deniedId = requestId(emittedB.slice(emittedB.findIndex((m) => m.type === "permission_settled") + 1));
    expect(brokerB.respondExternal(deniedId, "deny")).toEqual({ result: "answered" });
    await expect(denied).resolves.toEqual({ behavior: "deny", reason: "denied from the Sessions API" });

    // 65 asks settled by one sweep: the oldest record is evicted, the 64 newest stay.
    const emittedC: HostToUiMessage[] = [];
    const brokerC = new IpcPermissionBroker((m) => emittedC.push(m));
    for (let i = 0; i < 65; i++) void brokerC.requestPermission({ ...request, input: { file_path: `/workspace/${i}.txt`, content: "x" } });
    const ids = brokerC.pendingSnapshot().map((s) => s.requestId);
    expect(ids).toHaveLength(65);
    // denyAll settles the queue first (ids[1..64]) and the shown ask (ids[0]) last,
    // so ids[1] is the oldest settled record and the one that gets evicted.
    brokerC.denyAll("sweep", "shutdown");
    expect(brokerC.respondExternal(ids[1]!, "allow")).toEqual({ result: "not_found" });
    expect(brokerC.respondExternal(ids[2]!, "allow")).toEqual({ result: "already_answered", settledBy: "shutdown" });
    expect(brokerC.respondExternal(ids[0]!, "allow")).toEqual({ result: "already_answered", settledBy: "shutdown" });

    // respondExternal never consults the always-allow rules, only requestPermission does.
    const ruleSpy = vi.fn(() => false);
    const ruled = new IpcPermissionBroker(() => {}, 1_000, { matches: ruleSpy });
    const parked = ruled.requestPermission({ ...request, toolName: "Bash", input: { command: "ls" } });
    expect(ruleSpy).toHaveBeenCalledTimes(1);
    ruleSpy.mockClear();
    const parkedId = ruled.pendingSnapshot()[0]!.requestId;
    expect(ruled.respondExternal(parkedId, "allow")).toEqual({ result: "answered" });
    await expect(parked).resolves.toEqual({ behavior: "allow" });
    expect(ruleSpy).not.toHaveBeenCalled();
  });
});


describe("expired-ask deny reasons forbid a tool bypass", () => {
  it("the expiry reason and the later unattended reason both tell the model not to redo the effect via Bash", async () => {
    vi.useFakeTimers();
    try {
      const { broker } = makeBroker(50);
      const first = broker.requestPermission(request);
      await vi.advanceTimersByTimeAsync(60);
      const expired = await first;
      const later = await broker.requestPermission(request);
      for (const d of [expired, later]) {
        expect(d.behavior).toBe("deny");
        const reason = d.behavior === "deny" ? d.reason : "";
        expect(reason).toContain("Do NOT achieve the same effect through another tool");
        expect(reason).toContain("Bash/shell redirect");
      }
    } finally {
      vi.useRealTimers();
    }
  });
});


it("publishes the original deadline and unattended recovery without granting an ask", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { broker, emitted } = makeBroker();
  const first = broker.requestPermission(request);
  const shown = broker.approvalState().pending!;
  expect(shown.deadline).toBe(1_120_000);
  const queued = broker.requestPermission({ ...request, toolName: "ExitPlanMode" });
  expect(broker.pendingSnapshot()[1]?.expiresInMs).toBeNull();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(broker.approvalState().pending).toEqual(shown);
  expect(broker.pendingSnapshot()[0]?.expiresInMs).toBe(90_000);
  await vi.advanceTimersByTimeAsync(90_000);
  expect((await first).behavior).toBe("deny");
  expect(emitted).toContainEqual(expect.objectContaining({ type: "approval_state", unattended: true }));
  const plan = broker.approvalState().pending!;
  expect(plan.deadline).toBe(Date.now() + PLAN_APPROVAL_ASK_TIMEOUT_MS);
  broker.denyAll("cancelled", "turn_cancelled");
  await queued;
  expect(broker.approvalState().pending).toBeNull();
  expect((await broker.requestPermission(request)).behavior).toBe("deny");
  broker.noteHumanPresent();
  expect(broker.approvalState().unattended).toBe(false);
  const next = broker.requestPermission(request);
  expect(broker.approvalState().pending).not.toBeNull();
  broker.denyAll("cancelled", "turn_cancelled");
  expect((await next).behavior).toBe("deny");
});


describe("child approval presentation", () => {
  it("pauses the remaining deadline while the request is not presented", async () => {
    vi.useFakeTimers();
    const messages: HostToUiMessage[] = [];
    const broker = new IpcPermissionBroker((message) => messages.push(message), 1000, null, true);
    const decision = broker.requestPermission(request);
    const id = requestId(messages);
    await vi.advanceTimersByTimeAsync(5000);
    expect(broker.pendingCount).toBe(1);
    expect(broker.approvalState().pending?.deadline).toBeUndefined();
    broker.setApprovalVisibility(id, true);
    const firstDeadline = broker.approvalState().pending?.deadline;
    expect(firstDeadline).toBe(Date.now() + 1000);
    await vi.advanceTimersByTimeAsync(800);
    broker.setApprovalVisibility(id, false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(broker.pendingCount).toBe(1);
    broker.setApprovalVisibility(id, true);
    expect(broker.approvalState().pending?.deadline).toBe(Date.now() + 200);
    await vi.advanceTimersByTimeAsync(199);
    expect(broker.pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.isUnattended).toBe(true);
  });
});


it("applies the same resolved write mask as the core engine", async () => {
  const { SessionPermissionRules, RuleAwarePermissionEngine, ModePermissionEngine } = await import("@anycode/core");
  const rules = new SessionPermissionRules();
  rules.add({ toolName: "Write", pattern: "/private/tmp/project/**" });
  const engine = new RuleAwarePermissionEngine(new ModePermissionEngine(), rules);
  for (const [target, allowed] of [["/private/tmp/project/file", true], ["/private/tmp/project-sibling/file", false]] as const) {
    const req = { ...request, input: { file_path: target }, workspace: { root: "/workspace", resolvedPath: target } };
    const emitted: HostToUiMessage[] = [];
    const broker = new IpcPermissionBroker((message) => emitted.push(message), undefined, rules);
    const result = broker.requestPermission(req);
    expect(engine.check(req).decision).toBe(allowed ? "allow" : "ask");
    expect(emitted.some((message) => message.type === "permission_request")).toBe(!allowed);
    if (!allowed) broker.handleResponse(requestId(emitted), "deny");
    expect((await result).behavior).toBe(allowed ? "allow" : "deny");
  }
});

describe("expired ask: what the UI is told, and the retry approval", () => {
  const PROMPT = "retry prompt";
  async function expire(broker: IpcPermissionBroker, req: PermissionRequest = request): Promise<void> {
    const ask = broker.requestPermission(req);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(ask).resolves.toMatchObject({ behavior: "deny" });
  }
  const lastState = (emitted: HostToUiMessage[]) => [...emitted].reverse().find((m) => m.type === "approval_state") as Extract<HostToUiMessage, { type: "approval_state" }>;
  const askedCount = (emitted: HostToUiMessage[]) => emitted.filter((m) => m.type === "permission_request").length;
  /** Approves the expired ask and starts the retry turn with the prompt it was given for. */
  const approveAndStart = (broker: IpcPermissionBroker): void => {
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(true);
    broker.beginTurn(PROMPT);
  };
  const declineAsk = async (broker: IpcPermissionBroker, emitted: HostToUiMessage[], ask: Promise<unknown>) => {
    broker.handleResponse(requestId(emitted.slice(-1)), "deny");
    await ask;
  };

  it("keeps the request that expired and reports it with the latch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker, { ...request, toolCallId: "call-1" });
    const state = broker.approvalState();
    expect(state.unattended).toBe(true);
    expect(state.expired).toMatchObject({
      toolName: "Write", toolCallId: "call-1", input: request.input, mode: "build", canApproveOnce: true, expiredAt: 1_120_000,
    });
    expect(state.expired?.requestId).toEqual(expect.any(String));
    expect(lastState(emitted).expired?.toolName).toBe("Write");
  });

  it("counts the asks denied while unattended without the expired ask, and drops all of it once a human is back", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    await broker.requestPermission(request);
    await broker.requestPermission({ ...request, toolName: "Edit" });
    expect(broker.approvalState().deniedWhileUnattended).toBe(2);
    const states = () => emitted.filter((m) => m.type === "approval_state").length;
    const sent = states();
    for (let i = 0; i < 50; i += 1) await broker.requestPermission(request);
    expect(states()).toBe(sent);
    await vi.advanceTimersByTimeAsync(1000);
    expect(states()).toBe(sent + 1);
    // The count-only update does not carry the expired ask (its input) again.
    expect(lastState(emitted)).toMatchObject({ unattended: true, deniedWhileUnattended: 52 });
    expect(lastState(emitted).expired).toBeUndefined();
    broker.noteHumanPresent();
    const after = broker.approvalState();
    expect(after.unattended).toBe(false);
    expect(after.expired).toBeUndefined();
    expect(after.deniedWhileUnattended).toBeUndefined();
  });

  it("cuts a huge string field for the wire, and then offers no one-time approval: the user would approve what they did not see", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const huge = "x".repeat(100_000);
    await expire(broker, { ...request, input: { file_path: "/workspace/a.txt", content: huge } });
    const wire = broker.approvalState().expired!;
    expect((wire.input as { content: string }).content.length).toBeLessThan(21_000);
    expect((wire.input as { content: string }).content).toContain("more characters");
    expect(wire.canApproveOnce).toBe(false);
    expect(broker.approveExpiredOnce(wire.requestId, PROMPT)).toBe(false);
    expect(broker.isUnattended).toBe(true);
  });

  it("offers it for a string field just under the cut", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    await expire(broker, { ...request, input: { file_path: "/workspace/a.txt", content: "x".repeat(20_000) } });
    expect(broker.approvalState().expired!.canApproveOnce).toBe(true);
  });

  it("does not offer a one-time approval for a mandatory-approval tool", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    await expire(broker, { ...request, metadata: { ...request.metadata, mandatoryApproval: true } });
    expect(broker.approvalState().expired?.canApproveOnce).toBe(false);
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(false);
    expect(broker.isUnattended).toBe(true);
  });

  it("allows the identical call once in the retry turn, without asking, and not a changed one", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    const id = broker.approvalState().expired!.requestId;
    expect(broker.approveExpiredOnce("not-the-request", PROMPT)).toBe(false);
    approveAndStart(broker);
    expect(broker.isUnattended).toBe(false);
    void id;
    const presented = askedCount(emitted);
    // Key order does not matter, the content does.
    const same = await broker.requestPermission({ ...request, input: { content: "hi", file_path: "/workspace/a.txt" } });
    expect(same).toEqual({ behavior: "allow" });
    expect(askedCount(emitted)).toBe(presented);
    // Used up: the same call asks again.
    await declineAsk(broker, emitted, broker.requestPermission(request));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("asks for a changed call even in the retry turn", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission({ ...request, input: { file_path: "/workspace/a.txt", content: "different" } }));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("is inert until the turn that starts with its prompt", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    broker.beginTurn("the running turn");
    await expire(broker);
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(true);
    const presented = askedCount(emitted);
    // The turn that was running retries the identical call by itself: it is asked, the approval is not spent.
    await declineAsk(broker, emitted, broker.requestPermission(request));
    broker.endTurn();
    // A turn that is not a user prompt arms nothing.
    broker.beginTurn(undefined);
    await declineAsk(broker, emitted, broker.requestPermission(request));
    broker.endTurn();
    expect(askedCount(emitted)).toBe(presented + 2);
    // The retry prompt starts its turn: now the identical call goes through.
    broker.beginTurn(PROMPT);
    await expect(broker.requestPermission(request)).resolves.toEqual({ behavior: "allow" });
  });

  it("cannot arm an approval after its deadline", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(true);
    await vi.advanceTimersByTimeAsync(PERMISSION_ASK_TIMEOUT_MS);
    broker.beginTurn(PROMPT);
    const presented = askedCount(emitted);
    const ask = broker.requestPermission(request);
    expect(askedCount(emitted)).toBe(presented + 1);
    await declineAsk(broker, emitted, ask);
  });

  it("drops the unarmed approval when another user prompt starts a turn", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(true);
    broker.beginTurn("an unrelated prompt");
    broker.endTurn();
    broker.beginTurn(PROMPT);
    const presented = askedCount(emitted);
    const ask = broker.requestPermission(request);
    expect(askedCount(emitted)).toBe(presented + 1);
    await declineAsk(broker, emitted, ask);
  });

  it("ends the approval with the retry turn, used or not", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    broker.endTurn();
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission(request));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("drops every one-time approval when another ask expires", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    // An ask the grant does not cover expires (nobody is there): the approval is gone.
    const other = broker.requestPermission({ ...request, toolName: "Edit" });
    await vi.advanceTimersByTimeAsync(120_000);
    await other;
    broker.noteHumanPresent();
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission(request));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("names the first ask that expired when a queued one expires after it", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const first = broker.requestPermission({ ...request, toolCallId: "first" });
    const second = broker.requestPermission({ ...request, toolCallId: "second", input: { file_path: "/workspace/b.txt", content: "b" } });
    await vi.advanceTimersByTimeAsync(120_000);
    await first;
    await vi.advanceTimersByTimeAsync(120_000);
    await second;
    const state = broker.approvalState();
    expect(state.expired?.toolCallId).toBe("first");
    expect(state.deniedWhileUnattended).toBe(1);
  });

  it("treats a retry that words a Bash description differently as the identical call", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const bash: PermissionRequest = { ...request, toolName: "Bash", cwd: "/workspace", input: { command: "ls", description: "List files" } };
    await expire(broker, bash);
    approveAndStart(broker);
    await expect(broker.requestPermission({ ...bash, input: { description: "Show the directory", command: "ls" } })).resolves.toEqual({ behavior: "allow" });
  });

  it("keeps a description that is content in the key: another text is another call", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const issue: PermissionRequest = { ...request, toolName: "mcp__tracker__create_issue", input: { title: "a", description: "benign" } };
    await expire(broker, issue);
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission({ ...issue, input: { title: "a", description: "something else" } }));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("lets the first ask of the retry turn decide: another ask first ends the approval", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission({ ...request, toolName: "Edit", input: { file_path: "/workspace/b.txt" } }));
    // The agent did something else first: the approved call is asked about too.
    await declineAsk(broker, emitted, broker.requestPermission(request));
    expect(askedCount(emitted)).toBe(presented + 2);
  });

  it("does not end the approval for a call that a rule already allows", async () => {
    vi.useFakeTimers();
    const rules = new SessionPermissionRules();
    const emitted: HostToUiMessage[] = [];
    const broker = new IpcPermissionBroker((message) => emitted.push(message), 120_000, rules);
    rules.add({ toolName: "Read" });
    await expire(broker);
    approveAndStart(broker);
    await expect(broker.requestPermission({ ...request, toolName: "Read", input: { file_path: "/workspace/a.txt" } })).resolves.toEqual({ behavior: "allow" });
    await expect(broker.requestPermission(request)).resolves.toEqual({ behavior: "allow" });
  });

  it("keeps a Codex reason in the key: it can be a request to leave the sandbox", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const exec: PermissionRequest = { ...request, toolName: "CodexExec", cwd: "/workspace", input: { command: "ls", reason: "list" } };
    await expire(broker, exec);
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission({ ...exec, input: { command: "ls", reason: "needs network, run outside the sandbox" } }));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("allows a Codex call whose description is worded differently", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const exec: PermissionRequest = { ...request, toolName: "CodexExec", cwd: "/workspace", input: { command: "ls", description: "list" } };
    await expire(broker, exec);
    approveAndStart(broker);
    await expect(broker.requestPermission({ ...exec, input: { command: "ls", description: "show files" } })).resolves.toEqual({ behavior: "allow" });
  });

  it("does not apply to the same text in another directory", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const at = (cwd: string, resolvedPath: string): PermissionRequest => ({
      ...request, cwd, workspace: { root: "/workspace", resolvedPath } as unknown as PermissionRequest["workspace"],
    });
    await expire(broker, at("/workspace", "/workspace/link/a.txt"));
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission(at("/elsewhere", "/workspace/link/a.txt")));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it.each([
    ["permission mode", { mode: "edit" }],
    ["orchestrate flag", { orchestrate: true }],
  ] as const)("asks again when the retry changes the %s", async (_field, context) => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    const presented = askedCount(emitted);
    const ask = broker.requestPermission({ ...request, ...context });
    expect(askedCount(emitted)).toBe(presented + 1);
    await declineAsk(broker, emitted, ask);
  });

  it("does not apply to the same text on another resolved path", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    const at = (resolvedPath: string): PermissionRequest => ({
      ...request, cwd: "/workspace", workspace: { root: "/workspace", resolvedPath } as unknown as PermissionRequest["workspace"],
    });
    await expire(broker, at("/workspace/link/a.txt"));
    approveAndStart(broker);
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission(at("/workspace/other/a.txt")));
    expect(askedCount(emitted)).toBe(presented + 1);
  });

  it("allows the same text on the same directory and resolved path", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const at: PermissionRequest = { ...request, cwd: "/workspace", workspace: { root: "/workspace", resolvedPath: "/workspace/a.txt" } as unknown as PermissionRequest["workspace"] };
    await expire(broker, at);
    approveAndStart(broker);
    await expect(broker.requestPermission(at)).resolves.toEqual({ behavior: "allow" });
  });

  it("gives no one-time approval to an input that cannot be keyed", async () => {
    vi.useFakeTimers();
    const { broker } = makeBroker(120_000);
    const circular: Record<string, unknown> = { file_path: "/workspace/a.txt" };
    circular.self = circular;
    await expire(broker, { ...request, input: circular });
    expect(broker.approveExpiredOnce(broker.approvalState().expired!.requestId, PROMPT)).toBe(false);
    expect(broker.isUnattended).toBe(true);
  });

  it("drops the one-time approvals with a turn cancel or a shutdown", async () => {
    vi.useFakeTimers();
    const { broker, emitted } = makeBroker(120_000);
    await expire(broker);
    approveAndStart(broker);
    broker.denyAll("shutting down", "shutdown");
    const presented = askedCount(emitted);
    await declineAsk(broker, emitted, broker.requestPermission(request));
    expect(askedCount(emitted)).toBe(presented + 1);
  });
});
