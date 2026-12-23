// @vitest-environment jsdom
/**
 * The pane against a main process that does not answer (GitHub #140), mounted
 * with real React: an error with Retry instead of an endless "Loading…", and a
 * notice instead of silently stale data.
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionsApiPane, type CommunicationBridge } from "./SessionsApiPane.js";
import { SESSIONS_API_DEADLINE_MS, SESSIONS_API_REFRESH_MS } from "./sessions-api-refresh.js";
import { SESSIONS_API_CHANGE_TIMEOUT_TEXT, SESSIONS_API_STALE_TEXT, loadFailureText } from "./sessions-api-model.js";
import type { CommunicationGetResult, CommunicationView } from "../../../shared/communication-config.js";
import { byRole, click, createElement as h, mount } from "../ui/ui.test-utils.js";

const view = (port: number | null): CommunicationView => ({
  enabled: true, workspaces: [], missingWorkspaces: [], port, defaultSessionAccess: "off",
  externalApprovalsForAgentTasks: false, status: { state: "off", workspaces: 0, sessions: 0 }, tabs: [], agentProjects: [],
});
const ok = (port: number | null = 4310): CommunicationGetResult => ({ ok: true, envControlled: false, view: view(port) });
const never = <T>() => new Promise<T>(() => {});
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

let unmount: (() => void) | undefined;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { unmount?.(); unmount = undefined; vi.useRealTimers(); });

function open(get: () => Promise<CommunicationGetResult>, over: Partial<CommunicationBridge> = {}) {
  const getSpy = vi.fn(get);
  const mounted = mount(h(SessionsApiPane, { bridge: {
    get: getSpy, setEnabled: never, setPort: never, regenerateToken: never, copyConfig: never,
    setDefaultAccess: never, setAgentTaskApprovals: never, agentProjectsOff: never, ...over,
  } }));
  unmount = mounted.unmount;
  const text = () => mounted.container.textContent ?? "";
  const retry = () => [...mounted.container.querySelectorAll("button")].find(button => button.textContent === "Retry");
  const port = () => mounted.container.querySelector<HTMLInputElement>("#sessions-api-port")?.value;
  return { container: mounted.container, get: getSpy, text, retry, port };
}

describe("SessionsApiPane without an answer from main", () => {
  it.each([
    ["timeout", () => never<CommunicationGetResult>()],
    ["rejected", () => Promise.reject<CommunicationGetResult>(new Error("EIO /Users/private"))],
    ["refused", () => Promise.resolve<CommunicationGetResult>({ ok: false, reason: "invalid" })],
  ] as const)("says why (%s) and offers Retry instead of Loading…", async (failure, get) => {
    const f = open(get);
    await advance(SESSIONS_API_DEADLINE_MS);
    expect(f.text()).toContain(loadFailureText(failure));
    expect(f.text()).not.toContain("Loading…");
    expect(f.text()).not.toContain("private");
    expect(f.retry()).toBeDefined();
  });

  it("uses three different texts", () => {
    expect(new Set((["timeout", "rejected", "refused"] as const).map(loadFailureText)).size).toBe(3);
  });

  it("recovers on Retry", async () => {
    let stuck = true;
    const f = open(() => stuck ? never() : Promise.resolve(ok()));
    await advance(SESSIONS_API_DEADLINE_MS);
    stuck = false;
    click(f.retry()!);
    await advance(0);
    expect(f.port()).toBe("4310");
    expect(f.retry()).toBeUndefined();
  });

  it("ignores a first answer that arrives after Retry", async () => {
    let answerFirst!: (result: CommunicationGetResult) => void;
    let calls = 0;
    const f = open(() => calls++ === 0 ? new Promise(resolve => { answerFirst = resolve; }) : never());
    await advance(SESSIONS_API_DEADLINE_MS);
    click(f.retry()!);
    await act(async () => { answerFirst(ok()); await vi.advanceTimersByTimeAsync(0); });
    expect(f.text()).toContain("Loading…");
  });

  it("ignores an answer that arrives after unmount", async () => {
    let answer!: (result: CommunicationGetResult) => void;
    const f = open(() => new Promise(resolve => { answer = resolve; }));
    unmount!(); unmount = undefined;
    await act(async () => { answer(ok()); await vi.advanceTimersByTimeAsync(SESSIONS_API_REFRESH_MS * 3); });
    expect(f.get).toHaveBeenCalledTimes(1);
  });

  it("keeps the view and the port draft when a refresh hangs, says it may be out of date, and reads again", async () => {
    let stuck = false;
    const f = open(() => stuck ? never() : Promise.resolve(ok()));
    await advance(0);
    const input = f.container.querySelector<HTMLInputElement>("#sessions-api-port")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "50");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    stuck = true;
    await advance(SESSIONS_API_REFRESH_MS + SESSIONS_API_DEADLINE_MS);
    expect(f.text()).toContain(SESSIONS_API_STALE_TEXT);
    expect(f.port()).toBe("50");
    const reads = f.get.mock.calls.length;
    stuck = false;
    await advance(SESSIONS_API_REFRESH_MS);
    expect(f.get.mock.calls.length).toBeGreaterThan(reads);
    expect(f.text()).not.toContain(SESSIONS_API_STALE_TEXT);
    expect(f.port()).toBe("50");
  });

  it("says so when a change is not confirmed, and a refresh does not erase that", async () => {
    const f = open(() => Promise.resolve(ok()));
    await advance(0);
    click(byRole(f.container, "switch", /./));
    await advance(SESSIONS_API_DEADLINE_MS);
    expect(f.text()).toContain(SESSIONS_API_CHANGE_TIMEOUT_TEXT);
    await advance(SESSIONS_API_REFRESH_MS);
    expect(f.text()).toContain(SESSIONS_API_CHANGE_TIMEOUT_TEXT);
  });
});
