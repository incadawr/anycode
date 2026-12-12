/**
 * Server perimeter tests (design/phase-2-smoke-channel.md §5, task S3
 * criterion). Boots the real `node:http` server on an ephemeral loopback port
 * with an injected token/info-path and fakes for window/manager/app, then
 * drives it over `fetch`. Covers the fail-closed auth perimeter (401 with
 * no/wrong token, constant-time compare, loopback gate), the 256 KB body cap,
 * the 0600 discovery file + its unlink on close, JSON/route error mapping, and
 * that a routed request reaches the handler layer (new-tab, facade 503).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  isLoopback,
  startAutomationServer,
  tokenMatches,
  waitBody,
  type AutomationServerDeps,
  type AutomationServerHandle,
} from "./server.js";
import type { AutomationWindow, ManagerLike } from "./handlers.js";
import type { CreateTabResult, TabHost, TabSummary } from "../tabs.js";
import type { PreviewHostHandle } from "../preview/preview-host.js";

const TOKEN = "0".repeat(64); // deterministic 64-hex-char token for the tests

describe("waitBody schema (socket-free)", () => {
  it.each(["idle", "running", "compacting"])("accepts turnStatus %s", (turnStatus) => {
    const parsed = waitBody.safeParse({ tabId: "tab-a", until: { turnStatus } });
    expect(parsed.success).toBe(true);
  });

  it("allows omitted turnStatus", () => {
    const parsed = waitBody.safeParse({ tabId: "tab-a", until: {} });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown turnStatus", () => {
    const parsed = waitBody.safeParse({ tabId: "tab-a", until: { turnStatus: "hmm" } });
    expect(parsed.success).toBe(false);
  });
});

let handle: AutomationServerHandle | null = null;

afterEach(async () => {
  if (handle) {
    await handle.close();
    handle = null;
  }
});

function fakeManager(overrides: Partial<ManagerLike> = {}): ManagerLike {
  return {
    createTab: vi.fn(
      (params): CreateTabResult => ({
        ok: true,
        tab: {
          tabId: "tab-new",
          workspace: params.workspace,
          sessionId: params.sessionId,
          proc: null,
          spawnedAt: 0,
          rapidRespawns: 0,
          state: "running",
          initialResume: params.resume,
        } as TabHost,
      }),
    ),
    deliverTabPort: vi.fn(),
    listTabs: vi.fn((): ReadonlyArray<TabSummary> => []),
    killHost: vi.fn(() => ({ ok: true }) as const),
    ...overrides,
  };
}

function fakeWindow(): AutomationWindow {
  return {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: vi.fn(async () => ({ __facade: "ok", value: { tabs: [], activeTabId: null, states: {} } })),
      capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from("PNG") })),
    },
  };
}

/**
 * A fake window whose `executeJavaScript` (the facade call channel — see
 * `buildFacadeExpr`) always resolves to an ok-envelope wrapping `value`, and
 * records every executed source string so a test can assert which facade
 * method/args were embedded (same substring-assertion idiom as
 * handlers.test.ts's "builds an expression that names the method...").
 */
function fakeWindowCapture(value: unknown = { ok: true }): { window: AutomationWindow; calls: string[] } {
  const calls: string[] = [];
  const window: AutomationWindow = {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: vi.fn(async (code: string) => {
        calls.push(code);
        return { __facade: "ok", value };
      }),
      capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from("PNG") })),
    },
  };
  return { window, calls };
}

async function boot(overrides: Partial<AutomationServerDeps> = {}): Promise<AutomationServerHandle> {
  const infoPath = join(tmpdir(), `automation-test-${randomUUID()}.json`);
  handle = await startAutomationServer({
    getWindow: () => fakeWindow(),
    manager: fakeManager(),
    app: { quit: vi.fn(), getVersion: () => "1.2.3", on: vi.fn() } as AutomationServerDeps["app"],
    token: TOKEN,
    port: 0,
    infoPath,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides,
  });
  return handle;
}

function url(h: AutomationServerHandle, path: string): string {
  return `http://127.0.0.1:${h.port}${path}`;
}

function auth(token = TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

describe("auth perimeter (§5)", () => {
  it("401 with no Authorization header", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/health"));
    expect(res.status).toBe(401);
  });

  it("401 with a wrong token of the same length (exercises the constant-time compare)", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/health"), { headers: auth("1".repeat(64)) });
    expect(res.status).toBe(401);
  });

  it("401 with a malformed (non-Bearer) header", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/health"), { headers: { Authorization: TOKEN } });
    expect(res.status).toBe(401);
  });

  it("200 /health with the correct token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/health"), { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, version: "1.2.3", tabs: 0 });
    expect(typeof body.pid).toBe("number");
  });

  it("tokenMatches is length-safe and correct", () => {
    expect(tokenMatches("abc", "abc")).toBe(true);
    expect(tokenMatches("abc", "abd")).toBe(false);
    expect(tokenMatches("abc", "abcd")).toBe(false); // different length -> false, no throw
    expect(tokenMatches("", "")).toBe(true);
  });

  it("isLoopback accepts only loopback addresses", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopback("10.0.0.5")).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });
});

describe("body limits + error mapping (§4/§5)", () => {
  it("413 when the body exceeds 256 KB", async () => {
    const h = await boot();
    const big = "x".repeat(300 * 1024);
    const res = await fetch(url(h, "/tabs"), { method: "POST", headers: auth(), body: big });
    expect(res.status).toBe(413);
  });

  it("400 on invalid JSON", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs"), { method: "POST", headers: auth(), body: "{not json" });
    expect(res.status).toBe(400);
  });

  it("400 on a well-formed JSON body that fails the schema", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs"), { method: "POST", headers: auth(), body: JSON.stringify({ kind: "bogus" }) });
    expect(res.status).toBe(400);
  });

  it("404 on an unknown route", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/nope"), { headers: auth() });
    expect(res.status).toBe(404);
  });
});

describe("discovery file (§5)", () => {
  it("writes {pid,port,token,startedAt} with mode 0600 and unlinks it on close", async () => {
    const h = await boot();
    const mode = statSync(h.infoPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const info = JSON.parse(readFileSync(h.infoPath, "utf8"));
    expect(info.pid).toBe(process.pid);
    expect(info.port).toBe(h.port);
    expect(info.token).toBe(TOKEN);
    expect(typeof info.startedAt).toBe("number");

    await h.close();
    handle = null;
    expect(existsSync(h.infoPath)).toBe(false);
  });

  it("honors ANYCODE_AUTOMATION_INFO when no explicit infoPath is injected (design slice-P7.H-cut.md §4.3)", async () => {
    const envInfoPath = join(tmpdir(), `automation-test-env-${randomUUID()}.json`);
    const prior = process.env["ANYCODE_AUTOMATION_INFO"];
    process.env["ANYCODE_AUTOMATION_INFO"] = envInfoPath;
    try {
      handle = await startAutomationServer({
        getWindow: () => fakeWindow(),
        manager: fakeManager(),
        app: { quit: vi.fn(), getVersion: () => "1.2.3", on: vi.fn() } as AutomationServerDeps["app"],
        token: TOKEN,
        port: 0,
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      expect(handle.infoPath).toBe(envInfoPath);
      expect(existsSync(envInfoPath)).toBe(true);
    } finally {
      if (prior === undefined) {
        delete process.env["ANYCODE_AUTOMATION_INFO"];
      } else {
        process.env["ANYCODE_AUTOMATION_INFO"] = prior;
      }
    }
  });

  it("an explicit infoPath wins over ANYCODE_AUTOMATION_INFO", async () => {
    const envInfoPath = join(tmpdir(), `automation-test-env-losing-${randomUUID()}.json`);
    const explicitInfoPath = join(tmpdir(), `automation-test-explicit-${randomUUID()}.json`);
    const prior = process.env["ANYCODE_AUTOMATION_INFO"];
    process.env["ANYCODE_AUTOMATION_INFO"] = envInfoPath;
    try {
      handle = await boot({ infoPath: explicitInfoPath });
      expect(handle.infoPath).toBe(explicitInfoPath);
      expect(existsSync(envInfoPath)).toBe(false);
    } finally {
      if (prior === undefined) {
        delete process.env["ANYCODE_AUTOMATION_INFO"];
      } else {
        process.env["ANYCODE_AUTOMATION_INFO"] = prior;
      }
    }
  });
});

describe("discovery-file ownership guard (codex finding P7.H-1)", () => {
  it("close() does NOT unlink a discovery file a second server has since overwritten", async () => {
    const infoPath = join(tmpdir(), `automation-test-shared-${randomUUID()}.json`);
    // Server 1 boots and writes infoPath.
    const h1 = await boot({ infoPath, token: "1".repeat(64) });
    expect(existsSync(infoPath)).toBe(true);

    // Server 2 "shares" the same discovery path (e.g. a stale/duplicated env
    // var pointing two dev launches at the same file) and overwrites it with
    // its own {port,token} — simulated directly since spinning up a second
    // real listener on the SAME infoPath is exactly what would happen in the
    // wild once server 2 calls writeInfoFile.
    const server2Info = { pid: process.pid + 1, port: 65432, token: "2".repeat(64), startedAt: Date.now() };
    writeFileSync(infoPath, JSON.stringify(server2Info, null, 2), { mode: 0o600 });

    // Server 1 closes. Its OWN close() must see the file no longer describes
    // it (port/token mismatch) and leave server 2's file alone.
    await h1.close();
    handle = null;

    expect(existsSync(infoPath)).toBe(true);
    const survivor = JSON.parse(readFileSync(infoPath, "utf8"));
    expect(survivor).toEqual(server2Info);
  });

  it("close() DOES unlink the discovery file when it still describes this server", async () => {
    const infoPath = join(tmpdir(), `automation-test-owned-${randomUUID()}.json`);
    const h = await boot({ infoPath, token: "3".repeat(64) });
    expect(existsSync(infoPath)).toBe(true);
    await h.close();
    handle = null;
    expect(existsSync(infoPath)).toBe(false);
  });

  it("close() tolerates a missing/garbage discovery file (never throws)", async () => {
    const infoPath = join(tmpdir(), `automation-test-garbage-${randomUUID()}.json`);
    const h = await boot({ infoPath });
    writeFileSync(infoPath, "not json at all");
    await expect(h.close()).resolves.toBeUndefined();
    handle = null;
    // The garbage content is left untouched (not confidently "ours").
    expect(readFileSync(infoPath, "utf8")).toBe("not json at all");
  });
});

describe("ANYCODE_AUTOMATION_INFO trimming + absolute-path guard (codex finding P7.H-3)", () => {
  it("trims a leading/trailing-whitespace env value before using it", async () => {
    const target = join(tmpdir(), `automation-test-trim-${randomUUID()}.json`);
    const prior = process.env["ANYCODE_AUTOMATION_INFO"];
    process.env["ANYCODE_AUTOMATION_INFO"] = ` ${target} `;
    try {
      handle = await startAutomationServer({
        getWindow: () => fakeWindow(),
        manager: fakeManager(),
        app: { quit: vi.fn(), getVersion: () => "1.2.3", on: vi.fn() } as AutomationServerDeps["app"],
        token: TOKEN,
        port: 0,
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      expect(handle.infoPath).toBe(target);
      expect(existsSync(target)).toBe(true);
    } finally {
      if (prior === undefined) {
        delete process.env["ANYCODE_AUTOMATION_INFO"];
      } else {
        process.env["ANYCODE_AUTOMATION_INFO"] = prior;
      }
    }
  });

  it("ignores a relative env value (falls back to the default path) and warns once", async () => {
    const prior = process.env["ANYCODE_AUTOMATION_INFO"];
    process.env["ANYCODE_AUTOMATION_INFO"] = " relative/path.json";
    const warn = vi.fn();
    try {
      handle = await startAutomationServer({
        getWindow: () => fakeWindow(),
        manager: fakeManager(),
        app: { quit: vi.fn(), getVersion: () => "1.2.3", on: vi.fn() } as AutomationServerDeps["app"],
        token: TOKEN,
        port: 0,
        logger: { log: vi.fn(), warn, error: vi.fn() },
      });
      expect(handle.infoPath).not.toBe("relative/path.json");
      expect(handle.infoPath.endsWith(join(".anycode", "automation.json"))).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("ANYCODE_AUTOMATION_INFO");
    } finally {
      if (prior === undefined) {
        delete process.env["ANYCODE_AUTOMATION_INFO"];
      } else {
        process.env["ANYCODE_AUTOMATION_INFO"] = prior;
      }
    }
  });
});

describe("routing reaches the handler layer", () => {
  it("POST /tabs {kind:'new'} passes the workspace to manager.createTab and returns tabId/sessionId", async () => {
    const manager = fakeManager();
    const h = await boot({ manager });
    const res = await fetch(url(h, "/tabs"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ kind: "new", workspace: "/tmp/ws-2" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, tabId: "tab-new", sessionId: expect.any(String), workspace: "/tmp/ws-2" });
    expect(manager.createTab).toHaveBeenCalledWith(expect.objectContaining({ workspace: "/tmp/ws-2", resume: false }));
    expect(manager.deliverTabPort).toHaveBeenCalledTimes(1);
  });

  it("503 facade_unavailable when there is no window (GET /state)", async () => {
    const h = await boot({ getWindow: () => null });
    const res = await fetch(url(h, "/state"), { headers: auth() });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("facade_unavailable");
  });

  it("GET /state returns the facade snapshot beside the main-plane tab list", async () => {
    const manager = fakeManager({
      listTabs: () => [{ tabId: "t1", workspace: "/a", sessionId: "s1", state: "running", pid: 4242 }],
    });
    const h = await boot({ manager });
    const res = await fetch(url(h, "/state"), { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.snapshot).toEqual({ tabs: [], activeTabId: null, states: {} });
    expect(body.tabs).toEqual([{ tabId: "t1", workspace: "/a", sessionId: "s1", state: "running", pid: 4242 }]);
  });

  it("GET /state projects manager.listChildRuns() as childRuns (S2d D1), [] when the manager lacks it", async () => {
    const childRuns = [
      // GitHub #17 slice F: forkedAt rides the same projection.
      { requestId: "r1", parentSessionId: "sess-p", childTabId: "tab-c", childSessionId: "sess-c", state: "running" as const, pid: 777, forkedAt: 1_700_001 },
    ];
    const manager = fakeManager({ listChildRuns: () => childRuns });
    const h = await boot({ manager });
    const res = await fetch(url(h, "/state"), { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.childRuns).toEqual(childRuns);

    const h2 = await boot({ manager: fakeManager() });
    const res2 = await fetch(url(h2, "/state"), { headers: auth() });
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.childRuns).toEqual([]);
  });
});

describe("GET /child-runs (S2d D1, dev-only durable maintenance list)", () => {
  it("401s without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/child-runs"));
    expect(res.status).toBe(401);
  });

  it("filters listSessionsForMaintenance to child rows (parentSessionId present)", async () => {
    const root = { id: "sess-root", workspace: "/ws", model: "m1", mode: "build" as const, createdAt: 1, updatedAt: 1 };
    const child = {
      id: "sess-c1",
      workspace: "/ws",
      model: "m1",
      mode: "build" as const,
      createdAt: 1,
      updatedAt: 1,
      parentSessionId: "sess-root",
      spawnToolCallId: "call-1",
    };
    const listSessionsForMaintenance = vi.fn(async () => [root, child]);
    const h = await boot({ persistence: { listSessionsForMaintenance, deleteSessionTree: vi.fn() } });
    const res = await fetch(url(h, "/child-runs"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessions: [child] });
  });

  it("answers unavailable (never throws) when no persistence dep was wired", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/child-runs"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "persistence unavailable", errorKind: "unavailable" });
  });
});

describe("POST /sessions/:id/delete-tree (S2d D3, CUT-S2 §4.2 item 12 dev-only cascade delete)", () => {
  it("calls deleteSessionTree with the path id and returns its result", async () => {
    const deleteSessionTree = vi.fn(async () => ({ deletedSessionIds: ["root-1", "child-1"], externalSessionRefs: [] }));
    const h = await boot({ persistence: { listSessionsForMaintenance: vi.fn(async () => []), deleteSessionTree } });
    const res = await fetch(url(h, "/sessions/root-1/delete-tree"), { method: "POST", headers: auth() });
    expect(res.status).toBe(200);
    expect(deleteSessionTree).toHaveBeenCalledWith("root-1");
    expect(await res.json()).toEqual({ ok: true, deletedSessionIds: ["root-1", "child-1"], externalSessionRefs: [] });
  });

  it("answers unavailable (never throws) when no persistence dep was wired", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/sessions/root-1/delete-tree"), { method: "POST", headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "persistence unavailable", errorKind: "unavailable" });
  });
});

describe("POST /tabs/:tabId/child/open (S2d D1, CUT-S2 §4.2 item 5 'Open click')", () => {
  it("401s without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/child/open"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spawnToolCallId: "call-1" }),
    });
    expect(res.status).toBe(401);
  });

  it("forwards {tabId, spawnToolCallId} to the facade's childOpen", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/open"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ spawnToolCallId: "call-1" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"childOpen"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  describe("zod fail-closed on the body — callFacade never reached", () => {
    const BAD_BODIES: ReadonlyArray<{ label: string; body: unknown }> = [
      { label: "empty object (no spawnToolCallId)", body: {} },
      { label: "empty spawnToolCallId", body: { spawnToolCallId: "" } },
      { label: "an extra field (strict)", body: { spawnToolCallId: "call-1", extra: true } },
    ];

    for (const bad of BAD_BODIES) {
      it(`${bad.label} -> 400`, async () => {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, "/tabs/tab-a/child/open"), {
          method: "POST",
          headers: auth(),
          body: JSON.stringify(bad.body),
        });
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(0);
      });
    }
  });
});

describe("POST /tabs/:tabId/child/close (S8.3)", () => {
  it("401s without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/child/close"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("forwards [tabId] to the facade's childCloseClick", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/close"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"childCloseClick"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("carries no payload: a body field is not forwarded (shared lenient `emptyBody`, as on every no-body route)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/close"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ spawnToolCallId: "call-1" }),
    });
    expect(res.status).toBe(200);
    // Which child is open is the tab's own state, never the caller's to name.
    expect(calls[0]).toContain('["tab-a"]');
    expect(calls[0]).not.toContain("call-1");
  });

  it("decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/child/close`), {
      method: "POST",
      headers: auth(),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });
});

describe("POST /tabs/:tabId/child/split (S9.4)", () => {
  it("401s without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/child/split"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("forwards [tabId] to the facade's childSplitClick", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/split"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"childSplitClick"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("carries no payload: a body field is not forwarded (shared lenient `emptyBody`)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/split"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ spawnToolCallId: "call-1" }),
    });
    expect(res.status).toBe(200);
    // Which child is open is the tab's own state, never the caller's to name.
    expect(calls[0]).toContain('["tab-a"]');
    expect(calls[0]).not.toContain("call-1");
  });

  it("decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/child/split`), {
      method: "POST",
      headers: auth(),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });
});

describe("GET /tabs/:tabId/child/layout (S3c, CUT-S3 §6.2 read-only probe)", () => {
  it("401s without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/child/layout"));
    expect(res.status).toBe(401);
  });

  it("forwards {tabId} to the facade's childLayoutState", async () => {
    const facadeResult = { ok: true, view: { kind: "master" } };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/child/layout"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"childLayoutState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, view: { kind: "master" } });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/child/layout`), { headers: auth() });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });
});

describe("git routes (slice-5.8-R8-cut.md §2.3)", () => {
  const GIT_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/tabs/tab-a/git", body: { command: { op: "refresh" } } },
    { path: "/tabs/tab-a/git/confirm", body: { intent: { op: "stash_pop" } } },
    { path: "/tabs/tab-a/git/confirm/accept", body: {} },
    { path: "/tabs/tab-a/git/confirm/cancel", body: {} },
    { path: "/tabs/tab-a/git/panel", body: { open: true } },
    { path: "/tabs/tab-a/git/view", body: { view: "history" } },
  ];

  it("401s every git route without a token", async () => {
    const h = await boot();
    for (const route of GIT_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  describe("zod fail-closed on git bodies (§6#5) — callFacade never reached", () => {
    it("discard without confirmed -> 400 (reuses the host's own gitCommandSchema)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ command: { op: "discard", paths: ["a"] } }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("reset confirmed:false -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ command: { op: "reset", mode: "hard", confirmed: false } }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("git/confirm intent with an out-of-enum mode -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/confirm"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ intent: { op: "reset", mode: "soft" } }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("git/view with an unknown view -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/view"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ view: "pixels" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("git/panel with a non-boolean open -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/panel"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ open: "yes" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on a git route -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git"), {
        method: "POST",
        headers: auth(),
        body: "{not json",
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /tabs/:tabId/git -> gitCommand", async () => {
      const facadeResult = { ok: true, requestId: "req-1" };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ command: { op: "refresh" } }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitCommand"');
      expect(calls[0]).toContain('["tab-a",{"op":"refresh"}]');
    });

    it("POST /tabs/:tabId/git/confirm -> gitStageConfirm", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/confirm"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ intent: { op: "discard", paths: ["a.txt"] } }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitStageConfirm"');
      expect(calls[0]).toContain('["tab-a",{"op":"discard","paths":["a.txt"]}]');
    });

    it("POST /tabs/:tabId/git/confirm/accept -> gitConfirm", async () => {
      const facadeResult = { ok: true, requestId: "req-2" };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/confirm/accept"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitConfirm"');
      expect(calls[0]).toContain('["tab-a"]');
    });

    it("POST /tabs/:tabId/git/confirm/cancel -> gitCancelConfirm", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/confirm/cancel"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitCancelConfirm"');
      expect(calls[0]).toContain('["tab-a"]');
    });

    it("POST /tabs/:tabId/git/panel -> gitSetPanelOpen", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/panel"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ open: true }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitSetPanelOpen"');
      expect(calls[0]).toContain('["tab-a",true]');
    });

    it("POST /tabs/:tabId/git/view -> gitSetView", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/git/view"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ view: "history" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"gitSetView"');
      expect(calls[0]).toContain('["tab-a","history"]');
    });
  });

  it("destructive bypass probe: confirmed:true through /git parses but is refused BY THE FACADE (server doesn't special-case it)", async () => {

    // just forwards whatever the facade returns for a schema-valid body.
    const facadeResult = { ok: false, reason: "destructive_requires_confirm" };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/git"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ command: { op: "reset", mode: "hard", confirmed: true } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('"gitCommand"');
  });
});

describe("project routes (design/slice-GUI-P1-cut.md §2F.5)", () => {
  const PROJECT_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/projects/new", body: { workspace: "/tmp/proj-b" } },
    { path: "/projects/hide", body: { workspace: "/tmp/proj-b" } },
  ];

  it("401s every project route without a token", async () => {
    const h = await boot();
    for (const route of PROJECT_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("401 with a garbage Bearer token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/projects/new"), {
      method: "POST",
      headers: { Authorization: "Bearer garbage", "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: "/tmp/proj-b" }),
    });
    expect(res.status).toBe(401);
  });

  describe("zod fail-closed on /projects/* bodies (§6#5) — callFacade never reached", () => {
    const BAD_BODIES: ReadonlyArray<{ label: string; body: unknown }> = [
      { label: "empty object", body: {} },
      { label: "empty workspace string", body: { workspace: "" } },
      { label: "non-string workspace", body: { workspace: 123 } },
      { label: "4097-char workspace", body: { workspace: "x".repeat(4097) } },
    ];

    for (const route of PROJECT_ROUTES) {
      for (const bad of BAD_BODIES) {
        it(`${route.path} — ${bad.label} -> 400, facade never invoked`, async () => {
          const { window, calls } = fakeWindowCapture();
          const h = await boot({ getWindow: () => window });
          const res = await fetch(url(h, route.path), {
            method: "POST",
            headers: auth(),
            body: JSON.stringify(bad.body),
          });
          expect(res.status).toBe(400);
          expect(calls).toHaveLength(0);
        });
      }

      it(`${route.path} — junk JSON -> 400, facade never invoked`, async () => {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), {
          method: "POST",
          headers: auth(),
          body: "{not json",
        });
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(0);
      });
    }
  });

  it("unknown action /projects/bogus -> 404", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/projects/bogus"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ workspace: "/tmp/proj-b" }),
    });
    expect(res.status).toBe(404);
  });

  it("unknown deeper path /projects/x/y -> 404", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/projects/x/y"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ workspace: "/tmp/proj-b" }),
    });
    expect(res.status).toBe(404);
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /projects/new -> projectNewSession", async () => {
      const facadeResult = { ok: true, tabId: "t-new", workspace: "/tmp/proj-b" };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/projects/new"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ workspace: "/tmp/proj-b" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"projectNewSession"');
      expect(calls[0]).toContain('["/tmp/proj-b"]');
    });

    it("POST /projects/hide -> projectHide", async () => {
      const facadeResult = { ok: false, reason: "project_has_open_tabs" };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/projects/hide"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ workspace: "/tmp/proj-b" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"projectHide"');
      expect(calls[0]).toContain('["/tmp/proj-b"]');
    });
  });
});

describe("transcript-scroll routes (design/slice-P7.3-cut.md §3.3)", () => {
  it("401s GET /transcript/scroll without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/transcript/scroll?tabId=tab-a"));
    expect(res.status).toBe(401);
  });

  it("401s POST /transcript/scroll without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/transcript/scroll"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabId: "tab-a", to: "top" }),
    });
    expect(res.status).toBe(401);
  });

  it("GET /transcript/scroll -> transcriptScrollState", async () => {
    const facadeResult = {
      ok: true,
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 400,
      atBottom: false,
      jumpVisible: true,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/transcript/scroll?tabId=tab-a"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"transcriptScrollState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /transcript/scroll without a tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/transcript/scroll"), { headers: auth() });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("GET /transcript/scroll with an empty tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/transcript/scroll?tabId="), { headers: auth() });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /transcript/scroll -> transcriptScrollTo", async () => {
    const facadeResult = { ok: true };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/transcript/scroll"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a", to: "bottom" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"transcriptScrollTo"');
    expect(calls[0]).toContain('["tab-a","bottom"]');
  });

  describe("zod fail-closed on POST /transcript/scroll bodies — callFacade never reached", () => {
    const BAD_BODIES: ReadonlyArray<{ label: string; body: unknown }> = [
      { label: "empty object", body: {} },
      { label: "missing tabId", body: { to: "top" } },
      { label: "empty tabId", body: { tabId: "", to: "top" } },
      { label: "junk to value", body: { tabId: "tab-a", to: "sideways" } },
      { label: "non-string to value", body: { tabId: "tab-a", to: 1 } },
    ];

    for (const bad of BAD_BODIES) {
      it(`${bad.label} -> 400`, async () => {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, "/transcript/scroll"), {
          method: "POST",
          headers: auth(),
          body: JSON.stringify(bad.body),
        });
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(0);
      });
    }

    it("junk JSON -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/transcript/scroll"), {
        method: "POST",
        headers: auth(),
        body: "{not json",
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("todo-panel route (design/slice-P7.11-cut.md §3 W2)", () => {
  it("401s GET /tabs/:tabId/todo-panel without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/todo-panel"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/todo-panel -> todoPanelState", async () => {
    const facadeResult = {
      ok: true,
      visible: true,
      header: "Progress 1/3",
      panelCollapsed: false,
      completedRow: null,
      items: [{ glyph: "active", content: "item two" }],
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/todo-panel"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"todoPanelState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /tabs/:tabId/todo-panel decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, visible: false });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/todo-panel`), { headers: auth() });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });
});

describe("agent-card route (design/slice-P7.18-cut.md §4 W4)", () => {
  it("401s GET /tabs/:tabId/agent-card/:toolCallId without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId -> agentCardState", async () => {
    const facadeResult = { ok: true, expanded: true, promptCollapsed: true, feedRowCount: 3, resultRendered: true };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"agentCardState"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, expanded: false, promptCollapsed: true, feedRowCount: 0, resultRendered: false });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}`),
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });
});

describe("agent-card expand route (design/slice-P7.18-cut.md §4 W4)", () => {
  it("401s POST /tabs/:tabId/agent-card/:toolCallId/expand without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/expand"), { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("POST /tabs/:tabId/agent-card/:toolCallId/expand -> agentCardExpand", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/expand"), { method: "POST", headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"agentCardExpand"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("POST /tabs/:tabId/agent-card/:toolCallId/expand decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/expand`),
      { method: "POST", headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });
});

describe("try-again-button route (W8-FIX #2)", () => {
  it("401s GET /tabs/:tabId/try-again-button/:blockId without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/try-again-button/loop_end%3At1"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/try-again-button/:blockId -> tryAgainButtonState", async () => {
    const facadeResult = { ok: true, count: 1, visible: true, enabled: true };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/try-again-button/loop_end%3At1"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"tryAgainButtonState"');
    expect(calls[0]).toContain('["tab-a","loop_end:t1"]');
  });

  it("GET /tabs/:tabId/try-again-button/:blockId decodes URL-encoded tabId AND blockId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, count: 0, visible: false, enabled: false });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/try-again-button/${encodeURIComponent("loop_end:t 1")}`),
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","loop_end:t 1"]');
  });
});

describe("try-again-button click route (W8-FIX #2)", () => {
  it("401s POST /tabs/:tabId/try-again-button/:blockId/click without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/try-again-button/loop_end%3At1/click"), { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("POST /tabs/:tabId/try-again-button/:blockId/click -> tryAgainButtonClick", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/try-again-button/loop_end%3At1/click"), {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"tryAgainButtonClick"');
    expect(calls[0]).toContain('["tab-a","loop_end:t1"]');
  });

  it("POST /tabs/:tabId/try-again-button/:blockId/click decodes URL-encoded tabId AND blockId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/try-again-button/${encodeURIComponent("loop_end:t 1")}/click`),
      { method: "POST", headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","loop_end:t 1"]');
  });
});

describe("workflow-steps route (slice S4)", () => {
  it("401s GET /tabs/:tabId/agent-card/:toolCallId/workflow-steps without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId/workflow-steps -> workflowStepsState", async () => {
    const facadeResult = { ok: true, rows: [{ stepId: "step-1", selected: false }], activityRows: ["did a thing"] };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"workflowStepsState"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId/workflow-steps decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, rows: [], activityRows: [] });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/workflow-steps`),
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });

  // The workflow-steps GET probe sits one segment deeper than the plain
  // agent-card GET probe (`parts.length===5` vs `3`) — proves the router
  // doesn't fold the deeper path into the shallower handler (or vice versa)
  // by firing both against the same recorder and checking each landed on
  // its own facade method.
  it("does not collide with the shallower agent-card GET probe (different depth, same method)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1"), { headers: auth() });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"), { headers: auth() });
    expect(calls[0]).toContain('"agentCardState"');
    expect(calls[1]).toContain('"workflowStepsState"');
  });

  it("POST on the probe's own path does not match (method mismatch) -> 404", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"), {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(404);
  });
});

describe("workflow-step click route (slice S4)", () => {
  it("401s POST /tabs/:tabId/agent-card/:toolCallId/workflow-steps/:stepId/click without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps/step-1/click"), {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  it("POST /tabs/:tabId/agent-card/:toolCallId/workflow-steps/:stepId/click -> workflowStepClick", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps/step-1/click"), {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"workflowStepClick"');
    expect(calls[0]).toContain('["tab-a","call-1","step-1"]');
  });

  it("POST .../workflow-steps/:stepId/click decodes URL-encoded tabId, toolCallId AND stepId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(
        h,
        `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/workflow-steps/${encodeURIComponent("step 1")}/click`,
      ),
      { method: "POST", headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1","step 1"]');
  });

  // The click driver sits two segments deeper than the workflow-steps GET
  // probe (`parts.length===7` vs `5`) — same collision proof as the probe's
  // own test above, one level down.
  it("does not collide with the shallower workflow-steps GET probe (different depth, different method)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"), { headers: auth() });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps/step-1/click"), {
      method: "POST",
      headers: auth(),
    });
    expect(calls[0]).toContain('"workflowStepsState"');
    expect(calls[1]).toContain('"workflowStepClick"');
  });

  it("GET on the driver's own path does not match (method mismatch) -> 404", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps/step-1/click"), { headers: auth() });
    expect(res.status).toBe(404);
  });
});

describe("workflow-map route", () => {
  it("401s GET /tabs/:tabId/agent-card/:toolCallId/workflow-map without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId/workflow-map -> workflowMapState", async () => {
    const facadeResult = {
      ok: true,
      togglePresent: true,
      open: true,
      nodes: [
        { stepId: "fetch", kind: "running", selected: false },
        { stepId: "build", kind: "pending", selected: true },
      ],
      edges: [{ from: "fetch", to: "build" }],
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"workflowMapState"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("GET .../workflow-map decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, togglePresent: false, open: false, nodes: [], edges: [] });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/workflow-map`),
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });

  // The workflow-map GET sits at the SAME depth as the workflow-steps GET
  // (`parts.length===5`, `parts[2]==="agent-card"`) — proves the router
  // separates them on `parts[4]` alone by firing both against the same
  // recorder and checking each landed on its own facade method.
  it("does not collide with the same-depth workflow-steps GET (different parts[4])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map"), { headers: auth() });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-steps"), { headers: auth() });
    expect(calls[0]).toContain('"workflowMapState"');
    expect(calls[1]).toContain('"workflowStepsState"');
  });
});

describe("workflow-ticks route", () => {
  it("401s GET /tabs/:tabId/agent-card/:toolCallId/workflow-ticks without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-ticks"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/agent-card/:toolCallId/workflow-ticks -> workflowTicksState", async () => {
    const facadeResult = {
      ok: true,
      present: true,
      label: "release-flow: 1 of 2 steps done",
      kinds: ["completed", "pending"],
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-ticks"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"workflowTicksState"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("GET .../workflow-ticks decodes URL-encoded segments (tabId AND toolCallId)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, present: false, label: "", kinds: [] });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/workflow-ticks`),
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });
});

describe("workflow-map toggle route", () => {
  it("401s POST /tabs/:tabId/agent-card/:toolCallId/workflow-map/toggle without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map/toggle"), { method: "POST" });
    expect(res.status).toBe(401);
  });

  it('POST .../workflow-map/toggle {"open":false} -> workflowMapToggle called with false', async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: false }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"workflowMapToggle"');
    expect(calls[0]).toContain('["tab-a","call-1",false]');
  });

  it('POST .../workflow-map/toggle {"open":true} threads the true half of the binary', async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: true }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab-a","call-1",true]');
  });

  it("POST .../workflow-map/toggle decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/workflow-map/toggle`),
      { method: "POST", headers: auth(), body: JSON.stringify({ open: true }) },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1",true]');
  });

  it('400 on {"open":"yes"} — a well-formed JSON body that fails the strict boolean schema', async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: "yes" }),
    });
    expect(res.status).toBe(400);
  });

  it("400 on invalid JSON", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/workflow-map/toggle"), {
      method: "POST",
      headers: auth(),
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });
});

describe("agent-card collapse route", () => {
  it("401s POST /tabs/:tabId/agent-card/:toolCallId/collapse without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/collapse"), { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("POST /tabs/:tabId/agent-card/:toolCallId/collapse -> agentCardCollapse", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/agent-card/call-1/collapse"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls[0]).toContain('"agentCardCollapse"');
    expect(calls[0]).toContain('["tab-a","call-1"]');
  });

  it("POST .../collapse decodes URL-encoded tabId AND toolCallId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(
      url(h, `/tabs/${encodeURIComponent("tab a")}/agent-card/${encodeURIComponent("call 1")}/collapse`),
      { method: "POST", headers: auth(), body: JSON.stringify({}) },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a","call 1"]');
  });

  // The collapse POST sits at the SAME depth as the expand POST
  // (`parts.length===5`, `parts[2]==="agent-card"`) — proves the router
  // separates them on `parts[4]` alone by firing both against the same
  // recorder and checking each landed on its own facade method.
  it("does not collide with the same-depth expand POST (different parts[4])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/expand"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
    await fetch(url(h, "/tabs/tab-a/agent-card/call-1/collapse"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
    expect(calls[0]).toContain('"agentCardExpand"');
    expect(calls[1]).toContain('"agentCardCollapse"');
  });
});

describe("host-kill route (FIX-A)", () => {
  it("401s POST /tabs/:tabId/host/kill without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/host/kill"), { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("POST /tabs/:tabId/host/kill -> manager.killHost, never the facade", async () => {
    const killHost = vi.fn(() => ({ ok: true }) as const);
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window, manager: fakeManager({ killHost }) });
    const res = await fetch(url(h, "/tabs/tab-a/host/kill"), { method: "POST", headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(killHost).toHaveBeenCalledWith("tab-a");
    expect(calls).toHaveLength(0);
  });

  it("surfaces manager refusal (unknown_tab)", async () => {
    const killHost = vi.fn(() => ({ ok: false, reason: "unknown_tab" }) as const);
    const h = await boot({ manager: fakeManager({ killHost }) });
    const res = await fetch(url(h, "/tabs/no-such-tab/host/kill"), { method: "POST", headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, reason: "unknown_tab" });
  });

  it("POST /tabs/:tabId/host/kill decodes URL-encoded tabId", async () => {
    const killHost = vi.fn(() => ({ ok: true }) as const);
    const h = await boot({ manager: fakeManager({ killHost }) });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/host/kill`), {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(killHost).toHaveBeenCalledWith("tab a");
  });
});

describe("start-screen routes (design/slice-P7.12-cut.md §5 W2)", () => {
  it("401s GET /start-screen without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/start-screen"));
    expect(res.status).toBe(401);
  });

  it("401s POST /start-screen/open without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/start-screen/open"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
  });

  it("GET /start-screen -> startScreenState", async () => {
    const facadeResult = {
      ok: true,
      active: true,
      rendered: true,
      workspace: null,
      prompt: "",
      model: null,
      sendEnabled: false,
      recentCount: 2,
      projectMenuOpen: false,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"startScreenState"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /start-screen/open with an empty body -> startScreenOpen with no args", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/open"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenOpen"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /start-screen/open with a workspace -> startScreenOpen([workspace])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/open"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ workspace: "/tmp/ws-preset" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenOpen"');
    expect(calls[0]).toContain('["/tmp/ws-preset"]');
  });

  it("POST /start-screen/workspace -> startScreenSetWorkspace([workspace])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/workspace"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ workspace: "/tmp/ws-c" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSetWorkspace"');
    expect(calls[0]).toContain('["/tmp/ws-c"]');
  });

  it("POST /start-screen/workspace with a missing workspace -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/workspace"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/prompt -> startScreenSetPrompt([text])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSetPrompt"');
    expect(calls[0]).toContain('["hello"]');
  });

  it("POST /start-screen/prompt with a missing text -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/submit -> startScreenSubmit", async () => {
    const facadeResult = { ok: true, tabId: "new-tab" };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/submit"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"startScreenSubmit"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /start-screen/model with a model id -> startScreenSetModel([model])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ model: "claude-opus-4" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSetModel"');
    expect(calls[0]).toContain('["claude-opus-4"]');
  });

  it("POST /start-screen/model with null -> startScreenSetModel([null]) (clears back to provider default)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ model: null }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSetModel"');
    expect(calls[0]).toContain("[null]");
  });

  it("POST /start-screen/model with a missing model field -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/model with an unknown extra field -> 400 (strict body)", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ model: "claude-opus-4", extra: true }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/engine with an engine id -> startScreenSetEngine([engineId]) (codex-fixes, cut §3.7)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/engine"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ engineId: "codex" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSetEngine"');
    expect(calls[0]).toContain('["codex"]');
  });

  it("POST /start-screen/engine with a missing engineId field -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/engine"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/engine with an unknown extra field -> 400 (strict body)", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/engine"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ engineId: "codex", extra: true }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/project-menu with {open:true} -> startScreenToggleProjectMenu([true])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/project-menu"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: true }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenToggleProjectMenu"');
    expect(calls[0]).toContain("[true]");
  });

  it("POST /start-screen/project-menu with {open:false} -> startScreenToggleProjectMenu([false])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/project-menu"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: false }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenToggleProjectMenu"');
    expect(calls[0]).toContain("[false]");
  });

  it("POST /start-screen/project-menu with a non-boolean open -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/project-menu"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: "yes" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("GET /start-screen/model-menu -> startScreenModelMenuState (cut-1)", async () => {
    const facadeResult = {
      ok: true,
      open: true,
      groups: [{ connectionId: "conn-main", label: "Main", items: [{ id: "m1", name: "Model One", current: true }] }],
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model-menu"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"startScreenModelMenuState"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /start-screen/model-menu with {open:true} -> startScreenToggleModelMenu([true] cut-1)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model-menu"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: true }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenToggleModelMenu"');
    expect(calls[0]).toContain("[true]");
  });

  it("POST /start-screen/model-menu with a non-boolean open -> 400, facade never invoked (cut-1)", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model-menu"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ open: "yes" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /start-screen/model-menu/select -> startScreenSelectModelRow([connectionId, modelId] cut-1)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model-menu/select"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ connectionId: "conn-second", modelId: "m2" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"startScreenSelectModelRow"');
    expect(calls[0]).toContain('["conn-second","m2"]');
  });

  it("POST /start-screen/model-menu/select with a missing modelId -> 400, facade never invoked (cut-1)", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/model-menu/select"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ connectionId: "conn-second" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("prompt-queue routes (design/slice-P7.14-cut.md §5 W3)", () => {
  it("401s POST /queue/prompt without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/queue/prompt"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabId: "tab-a", text: "hi" }),
    });
    expect(res.status).toBe(401);
  });

  it("POST /queue/prompt -> queuePrompt([tabId, text])", async () => {
    const facadeResult = { ok: true, id: "prompt-1" };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a", text: "hello" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"queuePrompt"');
    expect(calls[0]).toContain('["tab-a","hello"]');
  });

  it("POST /queue/prompt with a missing tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /queue/edit -> queueEdit([tabId, id, text])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/edit"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a", id: "prompt-1", text: "edited" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"queueEdit"');
    expect(calls[0]).toContain('["tab-a","prompt-1","edited"]');
  });

  it("POST /queue/edit with a missing id -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/edit"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a", text: "edited" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /queue/delete -> queueDelete([tabId, id])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/delete"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a", id: "prompt-1" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"queueDelete"');
    expect(calls[0]).toContain('["tab-a","prompt-1"]');
  });

  it("POST /queue/delete with a missing id -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/delete"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /queue/resume -> queueResume([tabId])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/resume"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"queueResume"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /queue/resume with a missing tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/resume"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /queue/clear -> queueClear([tabId])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/clear"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"queueClear"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /queue/clear with a missing tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/queue/clear"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("POST /tabs/:tabId/prompt — image attachments (live-smoke facade)", () => {
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it("without images -> unchanged {text} forward (byte-parity with pre-image behavior)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, requestId: "req-1" });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"sendPrompt"');
    expect(calls[0]).toContain('["tab-a","hello"]');
  });

  it("with an absolute path to a real file -> reads+base64-encodes it and forwards {data, sourcePath}", async () => {
    const path = join(tmpdir(), `automation-server-image-${randomUUID()}.png`);
    writeFileSync(path, PNG_HEADER);
    const { window, calls } = fakeWindowCapture({ ok: true, requestId: "req-1" });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "look", images: [path] }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"sendPrompt"');
    expect(calls[0]).toContain(JSON.stringify(PNG_HEADER.toString("base64")));
    expect(calls[0]).toContain(JSON.stringify(path));
  });

  it("with a path to a nonexistent file -> 200 {ok:false, reason:'image_not_found'}, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const missing = join(tmpdir(), `automation-server-image-missing-${randomUUID()}.png`);
    const res = await fetch(url(h, "/tabs/tab-a/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "look", images: [missing] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, reason: "image_not_found" });
    expect(calls).toHaveLength(0);
  });

  it("with images not an array -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/prompt"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ text: "look", images: "not-an-array" }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("LSP / Hooks panel routes (design/slice-P7.25-cut.md §3 W3)", () => {
  it("401s GET /panels/lsp without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/panels/lsp?tabId=tab-a"));
    expect(res.status).toBe(401);
  });

  it("401s GET /panels/hooks without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/panels/hooks?tabId=tab-a"));
    expect(res.status).toBe(401);
  });

  it("401s POST /panels/lsp/toggle without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/panels/lsp/toggle"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(401);
  });

  it("GET /panels/lsp -> lspPanelState", async () => {
    const facadeResult = { ok: true, open: true, counts: "1 ready", servers: [{ name: "fake", state: "ready" }] };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/lsp?tabId=tab-a"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"lspPanelState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /panels/lsp without a tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/lsp"), { headers: auth() });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("GET /panels/lsp with an empty tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/lsp?tabId="), { headers: auth() });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("GET /panels/hooks -> hooksPanelState", async () => {
    const facadeResult = { ok: true, open: true, configError: null, groups: [{ event: "PostToolUse", count: 1 }] };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/hooks?tabId=tab-a"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"hooksPanelState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /panels/hooks without a tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/hooks"), { headers: auth() });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /panels/lsp/toggle -> lspPanelToggle([tabId])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/lsp/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"lspPanelToggle"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /panels/lsp/toggle with a missing tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/lsp/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /panels/hooks/toggle -> hooksPanelToggle([tabId])", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/hooks/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ tabId: "tab-a" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"hooksPanelToggle"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /panels/hooks/toggle with a missing tabId -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/panels/hooks/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("Checkpoint timeline / rewind routes (design slice-P7.26-R2-ratification.md §1 W3)", () => {
  it("401s GET /tabs/tab-a/checkpoints without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/checkpoints"));
    expect(res.status).toBe(401);
  });

  it("401s POST /tabs/tab-a/rewind without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkpointId: "cp-1", scope: "both" }),
    });
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/checkpoints -> checkpointPanelState", async () => {
    const facadeResult = { ok: true, visible: true, items: [{ label: "Write file A", age: "2m", reason: "Auto" }] };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/checkpoints"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"checkpointPanelState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("401s GET /tabs/tab-a/rewind without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/rewind"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/rewind -> rewindState", async () => {
    const facadeResult = { ok: true, lastResult: null, transcriptBlockCount: 4 };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/rewind"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"rewindState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /tabs/:tabId/rewind with an explicit checkpointId -> checkpointRewind", async () => {
    const facadeResult = { ok: true, lastResult: { conversationRestored: true, restoredPaths: 1, safetyId: "safety-1" }, transcriptBlockCount: 2 };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ checkpointId: "cp-1", scope: "both" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"checkpointRewind"');
    expect(calls[0]).toContain('["tab-a",{"checkpointId":"cp-1","scope":"both"}]');
  });

  it("POST /tabs/:tabId/rewind with an index -> checkpointRewind forwards it unchanged", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, lastResult: null, transcriptBlockCount: 0 });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ index: 0, scope: "files" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"checkpointRewind"');
    expect(calls[0]).toContain('["tab-a",{"index":0,"scope":"files"}]');
  });

  describe("zod fail-closed on the rewind body — callFacade never reached", () => {
    it("missing scope -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "cp-1" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("out-of-enum scope -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "cp-1", scope: "everything" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("negative index -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ index: -1, scope: "both" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("an unknown extra field -> 400 (strict body)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "cp-1", scope: "both", extra: true }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("a 129-char checkpointId -> 400 (W3-FIX codex #2: mirrors the wire rewindRequestSchema's .max(128) so an over-length id can never pass HTTP and hang the host's settle deadline)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "x".repeat(129), scope: "both" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("a 128-char checkpointId is still accepted (boundary)", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true, lastResult: null, transcriptBlockCount: 0 });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "x".repeat(128), scope: "both" }),
      });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    it("both checkpointId and index given -> 400 (W3-FIX codex #3: exactly one selector, fail-closed rather than silently preferring checkpointId)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ checkpointId: "cp-1", index: 0, scope: "both" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("neither checkpointId nor index given -> 400 (W3-FIX codex #3)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ scope: "both" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/rewind"), {
        method: "POST",
        headers: auth(),
        body: "{not json",
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("model-pill routes (design/slice-P7.15-cut.md §2.6 W4)", () => {
  it("401s GET /tabs/:tabId/model-pill without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/model-pill"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/model-pill -> modelPillState", async () => {
    const facadeResult = {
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
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/model-pill"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"modelPillState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /tabs/:tabId/model-pill decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true, present: false });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/model-pill`), { headers: auth() });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });

  it("401s GET /tabs/:tabId/composer-queue without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/composer-queue"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/composer-queue -> composerQueueState", async () => {
    const facadeResult = {
      ok: true,
      running: true,
      connection: "ready",
      inputEnabled: true,
      placeholder: "Queue a message… (Esc to stop)",
      draft: "hello",
      enqueueWouldFire: true,
      queueLength: 1,
      paused: false,
      draining: false,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/composer-queue"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"composerQueueState"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("GET /tabs/:tabId/composer-queue decodes a URL-encoded tabId", async () => {
    const { window, calls } = fakeWindowCapture({
      ok: true,
      running: false,
      connection: "ready",
      inputEnabled: true,
      placeholder: null,
      draft: "",
      enqueueWouldFire: false,
      queueLength: 0,
      paused: false,
      draining: false,
    });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/composer-queue`), { headers: auth() });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });

  it("401s POST /tabs/:tabId/model-pill/pick without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "open" }),
    });
    expect(res.status).toBe(401);
  });

  it('POST /tabs/:tabId/model-pill/pick {kind:"open"} -> modelPillPick(tabId, {kind:"open"})', async () => {
    const facadeResult = { ok: true };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ kind: "open" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"modelPillPick"');
    expect(calls[0]).toContain('["tab-a",{"kind":"open"}]');
  });

  it('POST /tabs/:tabId/model-pill/pick {kind:"model",value} -> modelPillPick(tabId, {kind:"model",value})', async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ kind: "model", value: "glm-4.6" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab-a",{"kind":"model","value":"glm-4.6"}]');
  });

  it('POST /tabs/:tabId/model-pill/pick {kind:"effort",value} -> modelPillPick(tabId, {kind:"effort",value})', async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ kind: "effort", value: "high" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab-a",{"kind":"effort","value":"high"}]');
  });

  // The live hang: a facade call whose page promise never settles must still
  // answer over HTTP within the bounded facade deadline — 504 facade_timeout,
  // never silence. Uses the same injectable short deadline as the
  // makeFacadeCaller unit tests.
  it('POST /tabs/:tabId/model-pill/pick answers 504 facade_timeout when the facade call never settles', async () => {
    const window: AutomationWindow = {
      isDestroyed: () => false,
      webContents: {
        // The page expression's promise never resolves (stuck renderer).
        executeJavaScript: vi.fn(() => new Promise(() => {})),
        capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from("PNG") })),
      },
    };
    const h = await boot({ getWindow: () => window, facadeTimeoutMs: 20 });
    const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ kind: "open" }),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: "facade_timeout" });
  });

  describe("zod fail-closed on POST /tabs/:tabId/model-pill/pick bodies — callFacade never reached", () => {
    const BAD_BODIES: ReadonlyArray<{ label: string; body: unknown }> = [
      { label: "empty object (no kind)", body: {} },
      { label: "unknown kind", body: { kind: "sideways" } },
      { label: "model kind missing value", body: { kind: "model" } },
      { label: "model kind empty value", body: { kind: "model", value: "" } },
      { label: "effort kind missing value", body: { kind: "effort" } },
      { label: "effort kind junk value", body: { kind: "effort", value: "extreme" } },
      { label: "open kind with an extra value field (strict)", body: { kind: "open", value: "glm-4.6" } },
    ];

    for (const bad of BAD_BODIES) {
      it(`${bad.label} -> 400`, async () => {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
          method: "POST",
          headers: auth(),
          body: JSON.stringify(bad.body),
        });
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(0);
      });
    }

    it("junk JSON -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/tabs/tab-a/model-pill/pick"), {
        method: "POST",
        headers: auth(),
        body: "{not json",
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("settings routes (design/slice-P7.16-cut.md §5 W4)", () => {
  const SETTINGS_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/open", body: {} },
    { path: "/settings/close", body: {} },
    { path: "/settings/pane", body: { paneId: "permissions" } },
    { path: "/settings/permissions/add", body: { toolName: "Bash", pattern: "node *" } },
    { path: "/settings/permissions/remove", body: { toolName: "Bash", pattern: "node *" } },
  ];

  it("401s GET /settings without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/* route without a token", async () => {
    const h = await boot();
    for (const route of SETTINGS_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("401 GET /settings with a garbage Bearer token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings"), { headers: { Authorization: "Bearer garbage" } });
    expect(res.status).toBe(401);
  });

  it("GET /settings -> settingsState", async () => {
    const facadeResult = {
      open: true,
      activePane: "permissions",
      panesVisible: ["provider", "permissions", "tools", "mcp", "environment", "appearance", "about"],
      searchQuery: "",
      permissions: { groups: [{ toolName: "Bash", rules: [{ pattern: "git *", display: "git *" }] }] },
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"settingsState"');
    expect(calls[0]).toContain("[]");
  });

  it("401 GET /focus without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/focus"));
    expect(res.status).toBe(401);
  });

  it("GET /focus -> focusState (W12-smoke)", async () => {
    const facadeResult = { present: true, tagName: "select", role: null, ariaLabel: null, className: "settings-field-select", disabled: false };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/focus"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"focusState"');
    expect(calls[0]).toContain("[]");
  });

  it("unknown /settings/bogus -> 404", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/bogus"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
  });

  describe("zod fail-closed on POST /settings/* bodies — callFacade never reached", () => {
    it("POST /settings/pane — empty object -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/pane"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/pane — empty paneId string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/pane"), { method: "POST", headers: auth(), body: JSON.stringify({ paneId: "" }) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/pane — non-string paneId -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/pane"), { method: "POST", headers: auth(), body: JSON.stringify({ paneId: 5 }) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/permissions/add — empty object (missing toolName) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/add"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/permissions/add — empty toolName string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/add"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ toolName: "" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/permissions/add — non-string pattern -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/add"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ toolName: "Bash", pattern: 42 }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/permissions/remove — empty object (missing toolName) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/remove"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/* route -> 400, facade never invoked", async () => {
      for (const route of SETTINGS_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/open -> settingsOpen", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/open"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsOpen"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/close -> settingsClose", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/close"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsClose"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/pane -> settingsSelectPane([paneId])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/pane"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ paneId: "permissions" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsSelectPane"');
      expect(calls[0]).toContain('["permissions"]');
    });

    it("POST /settings/permissions/add with a pattern -> settingsPermissionAdd([{toolName, pattern}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/add"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ toolName: "Bash", pattern: 'OUT="/tmp/o" node *' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsPermissionAdd"');
      expect(calls[0]).toContain('[{"toolName":"Bash","pattern":"OUT=\\"/tmp/o\\" node *"}]');
    });

    it("POST /settings/permissions/add with no pattern -> settingsPermissionAdd([{toolName}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/add"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ toolName: "WebFetch" }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"settingsPermissionAdd"');
      expect(calls[0]).toContain('[{"toolName":"WebFetch"}]');
    });

    it("POST /settings/permissions/remove -> settingsPermissionRemove([{toolName, pattern}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/permissions/remove"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ toolName: "Bash", pattern: "node *" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsPermissionRemove"');
      expect(calls[0]).toContain('[{"toolName":"Bash","pattern":"node *"}]');
    });
  });
});

describe("MCP pane routes (design/slice-P7.19-cut.md §4 W4)", () => {
  const MCP_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/mcp/toggle", body: { name: "my-server" } },
    { path: "/settings/mcp/import/open", body: {} },
    { path: "/settings/mcp/import/apply", body: { consent: false } },
    { path: "/settings/mcp/add", body: { name: "my-server" } },
  ];

  it("401s GET /settings/mcp without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/mcp"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/mcp/* route without a token", async () => {
    const h = await boot();
    for (const route of MCP_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/scope -> scopeState (dedicated read-only route)", async () => {
    const facadeResult = { selection: "ws_0123456789abcdef", label: "app", count: "Skills 18" };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/scope"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"scopeState"');
  });

  it("GET /settings/mcp -> mcpPaneState (dedicated route, distinct from GET /settings)", async () => {
    const facadeResult = {
      rows: [{ name: "srv-a", source: "project", enabled: true, dotKind: "completed", toolsBadge: "3 tools", commandLine: "node fixture.mjs" }],
      problems: 0,
      importOpen: false,
      importCandidates: [],
      consentChecked: false,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/mcp"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"mcpPaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/mcp/* bodies — callFacade never reached", () => {
    it("POST /settings/mcp/toggle — empty object (missing name) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/toggle"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/mcp/toggle — empty name string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/toggle"), { method: "POST", headers: auth(), body: JSON.stringify({ name: "" }) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/mcp/import/apply — missing consent -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/import/apply"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/mcp/import/apply — non-array names -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ consent: true, names: "not-an-array" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/mcp/add — missing name -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/add"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/mcp/* route -> 400, facade never invoked", async () => {
      for (const route of MCP_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/mcp/toggle -> mcpToggle([name])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/toggle"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "my-server" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"mcpToggle"');
      expect(calls[0]).toContain('["my-server"]');
    });

    it("POST /settings/mcp/import/open -> mcpImportOpen()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/import/open"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"mcpImportOpen"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/mcp/import/apply -> mcpImportApply([{consent, names}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ consent: true, names: ["a", "b"] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"mcpImportApply"');
      expect(calls[0]).toContain('[{"consent":true,"names":["a","b"]}]');
    });

    it("POST /settings/mcp/add -> mcpAddServer([args])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/add"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "my-server", command: "node" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"mcpAddServer"');
      expect(calls[0]).toContain('[{"name":"my-server","command":"node"}]');
    });

    it("POST /settings/mcp/import/apply with no names -> mcpImportApply([{consent}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/mcp/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ consent: false }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"mcpImportApply"');
      expect(calls[0]).toContain('[{"consent":false}]');
    });
  });
});

describe("Skills pane routes (design/slice-P7.20-cut.md §5 W4)", () => {
  const SKILLS_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/skills/toggle", body: { name: "alpha" } },
    { path: "/settings/skills/delete", body: { name: "alpha" } },
    { path: "/settings/skills/import/open", body: {} },
    { path: "/settings/skills/import/apply", body: { scope: "user" } },
  ];

  it("401s GET /settings/skills without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/skills"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/skills/* route without a token", async () => {
    const h = await boot();
    for (const route of SKILLS_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/skills -> skillsPaneState (dedicated route, distinct from GET /settings and GET /settings/mcp)", async () => {
    const facadeResult = {
      rows: [{ name: "alpha", sourceKind: "project", enabled: true, hasToggle: true }],
      problems: 1,
      importOpen: false,
      importCandidates: [],
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/skills"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"skillsPaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/skills/* bodies — callFacade never reached", () => {
    it("POST /settings/skills/toggle — empty object (missing name) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/toggle"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/skills/toggle — empty name string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/toggle"), { method: "POST", headers: auth(), body: JSON.stringify({ name: "" }) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/skills/delete — empty object (missing name) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/delete"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/skills/import/apply — missing scope -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/apply"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/skills/import/apply — invalid scope literal -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ scope: "plugin" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/skills/import/apply — non-array ids -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ scope: "user", ids: "not-an-array" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/skills/* route -> 400, facade never invoked", async () => {
      for (const route of SKILLS_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/skills/toggle -> skillsToggle([name])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/toggle"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "alpha" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"skillsToggle"');
      expect(calls[0]).toContain('["alpha"]');
    });

    it("POST /settings/skills/delete -> skillsDelete([name])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/delete"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "alpha" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"skillsDelete"');
      expect(calls[0]).toContain('["alpha"]');
    });

    it("POST /settings/skills/import/open -> skillsImportOpen()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/open"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"skillsImportOpen"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/skills/import/apply -> skillsImportApply([{scope, ids}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ scope: "project", ids: ["a", "b"] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"skillsImportApply"');
      expect(calls[0]).toContain('[{"scope":"project","ids":["a","b"]}]');
    });

    it("POST /settings/skills/import/apply with no ids -> skillsImportApply([{scope}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/skills/import/apply"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ scope: "user" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"skillsImportApply"');
      expect(calls[0]).toContain('[{"scope":"user"}]');
    });
  });
});

describe("Provider connections pane routes (W12)", () => {
  const PROVIDER_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/provider/add", body: {} },
    { path: "/settings/provider/tile", body: { connectionId: "conn-1" } },
    { path: "/settings/provider/menu", body: { connectionId: "conn-1", action: "edit" } },
    { path: "/settings/provider/drawer/set", body: { label: "Work" } },
    { path: "/settings/provider/drawer/submit", body: {} },
    { path: "/settings/provider/drawer/save-key", body: {} },
    { path: "/settings/provider/drawer/clear-key", body: {} },
    { path: "/settings/provider/drawer/close", body: {} },
  ];

  it("401s GET /settings/provider without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/provider"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/provider/* route without a token", async () => {
    const h = await boot();
    for (const route of PROVIDER_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/provider -> settingsProviderPaneState (dedicated route, distinct from GET /settings and every other pane probe)", async () => {
    const facadeResult = {
      mounted: true,
      envOverrideVisible: false,
      rows: [{ connectionId: "conn-1", providerName: "Z.AI", displayName: "Z.AI", model: "glm-5.2", statusText: "Ready", statusTone: "ok", selected: true, menuOpen: false, confirmingDelete: false }],
      drawer: { open: false, embedded: false, stage: null, providerId: null, templateLocked: false, label: null, model: null, transport: null, transportOptions: [], baseUrlVisible: false, baseUrl: null, authKind: null, apiKeyEntered: false, credentialStatusText: null, oauthPending: false, primaryButtonLabel: null, primaryButtonEnabled: false, saveKeyEnabled: false, clearKeyEnabled: false },
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/provider"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"settingsProviderPaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/provider/* bodies — callFacade never reached", () => {
    it("POST /settings/provider/tile — empty object (missing connectionId) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/tile"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/provider/menu — missing action -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/menu"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "conn-1" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/provider/menu — invalid action literal -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/menu"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "conn-1", action: "duplicate" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/provider/drawer/set — unknown field -> 400 (strict schema)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/set"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ bogus: "x" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/provider/* route -> 400, facade never invoked", async () => {
      for (const route of PROVIDER_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/provider/add -> settingsProviderAddOpen()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/add"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderAddOpen"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/provider/tile -> settingsProviderTileClick([{connectionId}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/tile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "conn-1" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderTileClick"');
      expect(calls[0]).toContain('[{"connectionId":"conn-1"}]');
    });

    it("POST /settings/provider/menu -> settingsProviderMenuAction([{connectionId, action}])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/menu"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "conn-1", action: "delete" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderMenuAction"');
      expect(calls[0]).toContain('[{"connectionId":"conn-1","action":"delete"}]');
    });

    it("POST /settings/provider/drawer/set -> settingsProviderDrawerSet([args]), forwarding only the provided fields", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/set"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ label: "Work", model: "glm-5.2" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderDrawerSet"');
      expect(calls[0]).toContain('[{"label":"Work","model":"glm-5.2"}]');
    });

    it("POST /settings/provider/drawer/submit -> settingsProviderDrawerSubmit()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/submit"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderDrawerSubmit"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/provider/drawer/save-key -> settingsProviderDrawerSaveKey()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/save-key"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderDrawerSaveKey"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/provider/drawer/clear-key -> settingsProviderDrawerClearKey()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/clear-key"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderDrawerClearKey"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/provider/drawer/close -> settingsProviderDrawerClose()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/provider/drawer/close"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"settingsProviderDrawerClose"');
      expect(calls[0]).toContain("[]");
    });
  });
});

describe("Subagents pane routes (design/slice-P7.21-cut.md §4 W4)", () => {
  const SUBAGENTS_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/subagents/editor/open", body: {} },
    { path: "/settings/subagents/editor/set", body: { name: "alpha" } },
    { path: "/settings/subagents/editor/preview", body: {} },
    { path: "/settings/subagents/editor/save", body: {} },
    { path: "/settings/subagents/delete", body: { name: "alpha" } },
  ];

  it("401s GET /settings/subagents without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/subagents"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/subagents/* route without a token", async () => {
    const h = await boot();
    for (const route of SUBAGENTS_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/subagents -> subagentsPaneState (dedicated route, distinct from GET /settings, /settings/mcp, /settings/skills)", async () => {
    const facadeResult = {
      rows: [{ name: "alpha", sourceKind: "project", toolsBadge: "3 tools", description: "desc", editable: true }],
      problems: 1,
      editor: {
        open: false,
        mode: null,
        tab: null,
        name: "",
        description: "",
        tools: [],
        body: "",
        canSave: false,
        error: null,
        issues: [],
        previewLoading: false,
        previewSystemPrompt: null,
        previewEffectiveTools: null,
      },
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/subagents"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"subagentsPaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/subagents/* bodies — callFacade never reached", () => {
    it("POST /settings/subagents/editor/open — non-string name -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/open"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: 5 }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/subagents/editor/open — empty name string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/open"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/subagents/editor/set — non-array tools -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/set"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ tools: "Read" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/subagents/delete — empty object (missing name) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/delete"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/subagents/delete — empty name string -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/delete"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/subagents/* route -> 400, facade never invoked", async () => {
      for (const route of SUBAGENTS_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/subagents/editor/open with no name -> subagentsOpenEditor([])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/open"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsOpenEditor"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/subagents/editor/open with a name -> subagentsOpenEditor([name])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/open"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "researcher" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsOpenEditor"');
      expect(calls[0]).toContain('["researcher"]');
    });

    it("POST /settings/subagents/editor/set -> subagentsEditorSet([args])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/set"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "summarizer", description: "Summarizes code.", tools: ["Read", "Grep"], body: "prompt body" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsEditorSet"');
      expect(calls[0]).toContain('[{"name":"summarizer","description":"Summarizes code.","tools":["Read","Grep"],"body":"prompt body"}]');
    });

    it("POST /settings/subagents/editor/preview -> subagentsEditorPreview()", async () => {
      const facadeResult = { ok: true, systemPrompt: "You are...", effectiveTools: ["Read"] };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/preview"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsEditorPreview"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/subagents/editor/save -> subagentsEditorSave()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/editor/save"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsEditorSave"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/subagents/delete -> subagentsDelete([name])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/subagents/delete"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ name: "summarizer" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"subagentsDelete"');
      expect(calls[0]).toContain('["summarizer"]');
    });
  });
});

describe("Profile pane routes (design/slice-P7.22-cut.md §4 W4, period/models/refresh added)", () => {
  const PROFILE_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/profile/telemetry", body: {} },
    { path: "/settings/profile/period", body: { period: "7d" } },
    { path: "/settings/profile/models/toggle", body: {} },
    { path: "/settings/profile/refresh", body: {} },
    { path: "/settings/profile/rebuild", body: {} },
  ];

  it("401s GET /settings/profile without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/profile"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/profile/* route without a token", async () => {
    const h = await boot();
    for (const route of PROFILE_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/profile -> profilePaneState (dedicated route, distinct from GET /settings, /settings/mcp, /settings/skills, /settings/subagents)", async () => {
    const facadeResult = {
      mounted: true,
      tiles: [{ label: "Lifetime tokens", value: "1.1bn" }],
      insights: { tokensInPeriod: "44m", totalSessions: 12, totalRuns: 20, toolCalls: 100, subagentRuns: 3, mostUsedModel: "glm-4.6" },
      topTools: ["Read", "Bash"],
      tools: [{ name: "Read", count: 40 }, { name: "Bash", count: 60 }],
      heatmapNonEmptyCells: 30,
      telemetryEnabled: true,
      killSwitchActive: false,
      truncated: false,
      emptyStateHero: false,
      frozenBanner: false,
      period: "7d",
      periods: [
        { period: "today", label: "Today" },
        { period: "7d", label: "7 days" },
        { period: "30d", label: "30 days" },
        { period: "all", label: "All" },
      ],
      coverageNotice: null,
      models: [{ model: "glm-4.6", tokens: "44m" }],
      modelsTotalCount: 1,
      modelsExpanded: false,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/profile"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"profilePaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/profile/* bodies — callFacade never reached", () => {
    it("POST /settings/profile/period — missing period -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/period"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/profile/period — out-of-enum period -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/period"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ period: "1y" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/profile/* route -> 400, facade never invoked", async () => {
      for (const route of PROFILE_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/profile/telemetry -> profileToggleTelemetry()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/telemetry"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"profileToggleTelemetry"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/profile/period -> profileSelectPeriod([period])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/period"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ period: "30d" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"profileSelectPeriod"');
      expect(calls[0]).toContain('["30d"]');
    });

    it("POST /settings/profile/models/toggle -> profileToggleModelsExpanded()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/models/toggle"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"profileToggleModelsExpanded"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/profile/refresh -> profileRefresh()", async () => {
      const facadeResult = { ok: true, changed: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/refresh"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"profileRefresh"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/profile/rebuild -> profileRebuild(S5)", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/profile/rebuild"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"profileRebuild"');
      expect(calls[0]).toContain("[]");
    });
  });
});

describe("Vision pane routes (slice E2c)", () => {
  const VISION_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/vision/connection", body: { connectionId: "conn-1" } },
    { path: "/settings/vision/model", body: { modelId: "glm-5.3-flash" } },
    { path: "/settings/vision/save", body: {} },
    { path: "/settings/vision/probe", body: {} },
    { path: "/settings/vision/turnoff", body: {} },
  ];

  it("401s GET /settings/vision without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/vision"));
    expect(res.status).toBe(401);
  });

  it("401s every POST /settings/vision/* route without a token", async () => {
    const h = await boot();
    for (const route of VISION_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/vision -> visionPaneState (dedicated route, distinct from every other /settings* probe)", async () => {
    const facadeResult = {
      mounted: true,
      enabled: true,
      currentPairText: "GLM · glm-5.3-flash",
      connectionOptions: [{ id: "conn-1", label: "GLM", selectable: true, proxyWarning: null }],
      selectedConnectionId: "conn-1",
      modelValue: "glm-5.3-flash",
      modelHints: ["glm-5.3-flash"],
      saveDisabled: false,
      probeDisabled: false,
      turnOffDisabled: false,
      errorText: null,
      probeResultText: null,
      probeResultOk: null,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/vision"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"visionPaneState"');
    expect(calls[0]).toContain("[]");
  });

  describe("zod fail-closed on POST /settings/vision/* bodies — callFacade never reached", () => {
    it("POST /settings/vision/connection — missing connectionId -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/connection"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/vision/connection — empty connectionId -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/connection"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/vision/model — missing modelId -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/model"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every POST /settings/vision/* route -> 400, facade never invoked", async () => {
      for (const route of VISION_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/vision/connection -> visionSelectConnection([connectionId])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/connection"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ connectionId: "conn-1" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"visionSelectConnection"');
      expect(calls[0]).toContain('["conn-1"]');
    });

    it("POST /settings/vision/model -> visionSetModel([modelId])", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/model"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ modelId: "glm-5.3-flash" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"visionSetModel"');
      expect(calls[0]).toContain('["glm-5.3-flash"]');
    });

    it("POST /settings/vision/save -> visionSave()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/save"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"visionSave"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/vision/probe -> visionProbe()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/probe"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"visionProbe"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/vision/turnoff -> visionTurnOff()", async () => {
      const facadeResult = { ok: true };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/vision/turnoff"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"visionTurnOff"');
      expect(calls[0]).toContain("[]");
    });
  });
});

describe("Settings geometry probe route (S5, defect 1)", () => {
  it("401s GET /settings/layout without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/settings/layout"));
    expect(res.status).toBe(401);
  });

  it("GET /settings/layout -> settingsLayoutState()", async () => {
    const facadeResult = {
      mounted: true,
      activePane: "profile",
      windowInnerWidth: 1440,
      windowInnerHeight: 900,
      container: { left: 220, right: 1432, width: 1212 },
      pane: { left: 220, right: 1432, width: 1212, scrollHeight: 2400, clientHeight: 820, scrollable: true },
      content: { left: 220, right: 956, width: 736 },
      header: { left: 220, right: 956, width: 736 },
      scrollbarGap: 0,
    };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/layout"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"settingsLayoutState"');
    expect(calls[0]).toContain("[]");
  });
});

describe("Codex pane / profile chip / rollout-import routes (W4-F0, findings S1-1)", () => {
  const CODEX_POST_ROUTES: ReadonlyArray<{ path: string; body: unknown }> = [
    { path: "/settings/codex/install", body: {} },
    { path: "/settings/codex/recheck", body: {} },
    { path: "/settings/codex/manifest-refresh", body: {} },
    // (CUT-S4.md §3.8): joined into the SAME generic 401 sweep as
    // every other route above, not a separate ad hoc check.
    { path: "/settings/codex/trust", body: {} },
    { path: "/settings/binary-trust-dialog", body: { accept: true } },
    { path: "/settings/trusted-binaries/revoke", body: { path: "/opt/codex" } },
    { path: "/start-screen/codex-profile", body: { open: true } },
    { path: "/settings/codex/import/open", body: { open: true } },
    { path: "/settings/codex/import/profile", body: { profileId: "tmp-a" } },
    { path: "/settings/codex/import/rollout", body: { index: 0 } },
    { path: "/settings/codex/import/model", body: { model: "glm-5.2" } },
    { path: "/settings/codex/import/apply", body: {} },
  ];

  it("401s the three GET routes without a token", async () => {
    const h = await boot();
    for (const path of ["/settings/codex", "/settings/codex/import", "/start-screen/codex-profile"]) {
      const res = await fetch(url(h, path));
      expect(res.status, `${path} should 401 without a token`).toBe(401);
    }
  });

  // (CUT-S4.md §3.8): the two NEW GET routes — a separate append,
  // deliberately not folded into the pre-existing "three GET routes" test
  // above (D-S4-12 discipline: every existing test stays byte-identical).
  it("401s the two binary-trust GET routes without a token", async () => {
    const h = await boot();
    for (const path of ["/settings/binary-trust-dialog", "/settings/trusted-binaries"]) {
      const res = await fetch(url(h, path));
      expect(res.status, `${path} should 401 without a token`).toBe(401);
    }
  });

  it("401s every POST route without a token", async () => {
    const h = await boot();
    for (const route of CODEX_POST_ROUTES) {
      const res = await fetch(url(h, route.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      });
      expect(res.status, `${route.path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /settings/codex -> codexPaneState (dedicated route, distinct from GET /settings and GET /settings/codex/import)", async () => {
    const facadeResult = { mounted: true, binary: null, rows: [], notices: [] };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/codex"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"codexPaneState"');
    expect(calls[0]).toContain("[]");
  });

  it("GET /settings/codex/import -> codexImportState", async () => {
    const facadeResult = { paneMounted: false, open: false };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/codex/import"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"codexImportState"');
  });

  it("GET /settings/codex/import forwards the facade's custody-redacted shape VERBATIM — no main-side transform, widening, or re-derivation (W4-F0c finding A: one shape truth, enforced in the facade)", async () => {
    // The full probe (c) state exactly as the renderer facade resolves it:
    // rollout rows carry fileName/cwdRendered/preview{rendered,length,
    // sha256_12} (never raw cwd/first-message text), plus the finding B
    // provenance stamps rolloutsFor/previewFor.
    const facadeResult = {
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
          fileName: "rollout-2026-07-17T03-14-00-aaaa.jsonl",
          timestamp: "2026-07-17 03:14 UTC",
          size: "12.3 KB",
          cwdRendered: true,
          preview: { rendered: true, length: 42, sha256_12: "0123456789ab" },
          selected: true,
        },
      ],
      rolloutsFor: "tmp-a",
      previewLoading: false,
      previewFor: "rollout-2026-07-17T03-14-00-aaaa.jsonl",
      statsLines: ["3 reasoning dropped"],
      notices: [],
      modelValue: "glm-5.2",
      modelOptions: [{ id: "glm-5.2", name: "GLM-5.2" }],
      importDisabled: false,
      importing: false,
    };
    const { window } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/settings/codex/import"), { headers: auth() });
    expect(res.status).toBe(200);
    // Deep-equal against the seam value: the route adds nothing, drops
    // nothing, and reshapes nothing — together with the facade-level
    // sentinel red-proof (automation.test.ts), this pins "no raw session
    // text in the HTTP response" end to end.
    expect(await res.json()).toEqual(facadeResult);
  });

  it("GET /start-screen/codex-profile -> codexProfileChipState (GET /start-screen stays byte-untouched)", async () => {
    const facadeResult = { ok: true, chipVisible: false };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/start-screen/codex-profile"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"codexProfileChipState"');
  });

  describe("zod fail-closed on the codex bodies — callFacade never reached", () => {
    it("POST /start-screen/codex-profile — empty object (neither open nor pick) -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/start-screen/codex-profile"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /start-screen/codex-profile — BOTH open and pick -> 400 (strict union, no ambiguous drive)", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/start-screen/codex-profile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ open: true, pick: 1 }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /start-screen/codex-profile — negative / non-integer pick -> 400", async () => {
      for (const pick of [-1, 1.5]) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, "/start-screen/codex-profile"), { method: "POST", headers: auth(), body: JSON.stringify({ pick }) });
        expect(res.status, `pick=${pick} should 400`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });

    it("POST /settings/codex/import/profile — empty profileId -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/profile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ profileId: "" }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/codex/import/rollout — negative index -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/rollout"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ index: -2 }),
      });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /settings/codex/import/model — missing model -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/model"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("junk JSON on every codex POST route -> 400, facade never invoked", async () => {
      for (const route of CODEX_POST_ROUTES) {
        const { window, calls } = fakeWindowCapture();
        const h = await boot({ getWindow: () => window });
        const res = await fetch(url(h, route.path), { method: "POST", headers: auth(), body: "{not json" });
        expect(res.status, `${route.path} should 400 on junk JSON`).toBe(400);
        expect(calls).toHaveLength(0);
      }
    });
  });

  describe("happy path — each route forwards to its facade method and returns the facade result", () => {
    it("POST /settings/codex/install -> codexPaneInstall()", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/install"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(calls[0]).toContain('"codexPaneInstall"');
    });

    it("POST /settings/codex/recheck -> codexPaneRecheckAll()", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/recheck"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexPaneRecheckAll"');
    });

    it("POST /settings/codex/manifest-refresh -> codexPaneRefreshManifest()", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/manifest-refresh"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexPaneRefreshManifest"');
    });

    // (CUT-S4.md §3.8/D-S4-7).
    it("POST /settings/codex/trust -> codexPaneTrustOpen()", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/trust"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexPaneTrustOpen"');
      expect(calls[0]).toContain("[]");
    });

    it("GET /settings/binary-trust-dialog -> binaryTrustDialogState()", async () => {
      const facadeResult = { open: true, visible: true, binaryPath: "/opt/codex", reason: "world-writable" };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/binary-trust-dialog"), { headers: auth() });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"binaryTrustDialogState"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/binary-trust-dialog {accept} -> binaryTrustDialogResolve([accept])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/binary-trust-dialog"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ accept: true }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"binaryTrustDialogResolve"');
      expect(calls[0]).toContain("[true]");
    });

    it("GET /settings/trusted-binaries -> trustedBinariesState()", async () => {
      const facadeResult = { rows: [{ path: "/opt/codex", visible: true }] };
      const { window, calls } = fakeWindowCapture(facadeResult);
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/trusted-binaries"), { headers: auth() });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(facadeResult);
      expect(calls[0]).toContain('"trustedBinariesState"');
      expect(calls[0]).toContain("[]");
    });

    it("POST /settings/trusted-binaries/revoke {path} -> trustedBinaryRevoke([path])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/trusted-binaries/revoke"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ path: "/opt/codex" }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"trustedBinaryRevoke"');
      expect(calls[0]).toContain('["/opt/codex"]');
    });

    it("POST /start-screen/codex-profile {open} -> codexProfileChipOpen([open])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/start-screen/codex-profile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ open: true }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexProfileChipOpen"');
      expect(calls[0]).toContain("[true]");
    });

    it("POST /start-screen/codex-profile {pick} -> codexProfileChipPick([index])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/start-screen/codex-profile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ pick: 2 }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexProfileChipPick"');
      expect(calls[0]).toContain("[2]");
    });

    it("POST /settings/codex/import/open -> codexImportOpen([open])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/open"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ open: false }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexImportOpen"');
      expect(calls[0]).toContain("[false]");
    });

    it("POST /settings/codex/import/profile -> codexImportSetProfile([profileId])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/profile"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ profileId: "tmp-a" }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexImportSetProfile"');
      expect(calls[0]).toContain('["tmp-a"]');
    });

    it("POST /settings/codex/import/rollout -> codexImportSelectRollout([index])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/rollout"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ index: 1 }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexImportSelectRollout"');
      expect(calls[0]).toContain("[1]");
    });

    it("POST /settings/codex/import/model -> codexImportSetModel([model])", async () => {
      const { window, calls } = fakeWindowCapture({ ok: true });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/model"), {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ model: "glm-5.2" }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain('"codexImportSetModel"');
      expect(calls[0]).toContain('["glm-5.2"]');
    });

    it("POST /settings/codex/import/apply -> codexImportApply()", async () => {
      const { window, calls } = fakeWindowCapture({ ok: false, reason: "import_refused" });
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/settings/codex/import/apply"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: false, reason: "import_refused" });
      expect(calls[0]).toContain('"codexImportApply"');
    });
  });
});

/** A fake PreviewHostHandle (night-track wave-1 cut §2.8, 96-E) — mirrors handlers.test.ts's own fake exactly. */
function fakePreviewHost(overrides: Partial<PreviewHostHandle> = {}): PreviewHostHandle {
  return {
    openForTab: vi.fn(async () => ({ ok: true as const, value: { previewId: "pv-1", url: "file:///tmp/a.html", kind: "file" as const } })),
    // Owner smoke-test defect fix (click-dedup): type-level fake addition
    // only — this suite never drives the click-to-preview path directly.
    openForPathClick: vi.fn(async () => ({ ok: true as const, value: { previewId: "pv-1", url: "file:///tmp/a.html", kind: "file" as const } })),
    // The md popout's by-id reload: type-level fake addition only — this
    // suite never drives the popout preview path directly.
    openForPreviewId: vi.fn(async () => ({ ok: true as const, value: { previewId: "pv-1", url: "file:///tmp/a.html", kind: "file" as const } })),
    handleRequest: vi.fn(async () => {}),
    handleArtifacts: vi.fn(),
    closeForTab: vi.fn(),
    closeAll: vi.fn(),
    listForTab: vi.fn(() => []),
    getConsole: vi.fn(() => ({ entries: [], dropped: 0 })),
    screenshotFor: vi.fn(async () => ({
      ok: true as const,
      value: { previewId: "pv-1", url: "file:///tmp/a.html", mediaType: "image/png" as const, data: "UE5H", width: 10, height: 10 },
    })),
    // panel-track CUT.md §2.2 (96-P1): panel-container additions to
    // PreviewHostHandle — this automation-probe fake never drives the panel
    // container, so plain no-op/empty defaults suffice.
    setPanelState: vi.fn(),
    setPanelBounds: vi.fn(),
    selectPanelPreview: vi.fn(() => ({ ok: true as const })),
    closePreview: vi.fn(() => ({ ok: true as const })),
    listForPanel: vi.fn((tabId: string) => ({ tabId, previews: [], visiblePanelPreviewId: null })),
    setContainer: vi.fn(async () => ({ ok: false as const, error: "transfer lands in 96-P3" })),
    getMdDocRef: vi.fn(() => undefined),
    // M2: type-level fake addition only — this suite exercises the
    // automation server, not md-doc navigate (covered by
    // preview-host.test.ts's own "commitMdNavigate" suite).
    commitMdNavigate: vi.fn(() => undefined),
    ...overrides,
  };
}

describe("preview probes/driver routes (night-track wave-1 cut §2.8, 96-E)", () => {
  it("401s GET /tabs/:tabId/previews without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/previews"));
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/previews -> previewHost.listForTab, never the facade", async () => {
    const listForTab = vi.fn(() => [
      {
        previewId: "pv-1",
        url: "file:///tmp/a.html",
        status: "ready" as const,
        consoleCount: 3,
        dropped: 0,
        container: "window" as const,
        viewKind: "web" as const,
      },
    ]);
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window, previewHost: fakePreviewHost({ listForTab }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      previews: [
        {
          previewId: "pv-1",
          url: "file:///tmp/a.html",
          status: "ready",
          consoleCount: 3,
          dropped: 0,
          container: "window",
          viewKind: "web",
        },
      ],
    });
    expect(listForTab).toHaveBeenCalledWith("tab-a");
    expect(calls).toHaveLength(0); // never touches the renderer facade
  });

  it("GET /tabs/:tabId/previews answers an empty list when no previewHost was wired (fixture/legacy deps)", async () => {
    const h = await boot(); // default AutomationServerDeps carries no previewHost
    const res = await fetch(url(h, "/tabs/tab-a/previews"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ previews: [] });
  });

  it("GET /tabs/:tabId/previews/:previewId/console?tail=N -> previewHost.getConsole with a parsed tail", async () => {
    const getConsole = vi.fn(() => ({ entries: [{ level: "pageerror" as const, message: "boom", at: "2026-01-01T00:00:00.000Z" }], dropped: 1 }));
    const h = await boot({ previewHost: fakePreviewHost({ getConsole }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews/pv-1/console?tail=5"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [{ level: "pageerror", message: "boom", at: "2026-01-01T00:00:00.000Z" }], dropped: 1 });
    expect(getConsole).toHaveBeenCalledWith("tab-a", "pv-1", 5);
  });

  it("GET .../console with no ?tail -> tail is undefined", async () => {
    const getConsole = vi.fn(() => ({ entries: [], dropped: 0 }));
    const h = await boot({ previewHost: fakePreviewHost({ getConsole }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews/pv-1/console"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(getConsole).toHaveBeenCalledWith("tab-a", "pv-1", undefined);
  });

  it("GET .../console?tail=bogus -> 400 invalid_tail (same parseTail guard as GET /state)", async () => {
    const h = await boot({ previewHost: fakePreviewHost() });
    const res = await fetch(url(h, "/tabs/tab-a/previews/pv-1/console?tail=bogus"), { headers: auth() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_tail" });
  });

  it("GET /tabs/:tabId/previews/:previewId/screenshot -> {png} on an ok PreviewResult", async () => {
    const screenshotFor = vi.fn(async () => ({
      ok: true as const,
      value: { previewId: "pv-1", url: "file:///tmp/a.html", mediaType: "image/png" as const, data: "UE5HREATA", width: 3, height: 4 },
    }));
    const h = await boot({ previewHost: fakePreviewHost({ screenshotFor }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews/pv-1/screenshot"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ png: "UE5HREATA" });
    expect(screenshotFor).toHaveBeenCalledWith("tab-a", "pv-1");
  });

  it("GET .../screenshot forwards a failed PreviewResult verbatim", async () => {
    const screenshotFor = vi.fn(async () => ({ ok: false as const, error: "preview is not ready", errorKind: "timeout" as const }));
    const h = await boot({ previewHost: fakePreviewHost({ screenshotFor }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews/pv-1/screenshot"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "preview is not ready", errorKind: "timeout" });
  });

  it("POST /tabs/:tabId/previews {path} -> previewHost.openForTab, never the facade", async () => {
    const openForTab = vi.fn(async () => ({
      ok: true as const,
      value: { previewId: "pv-1", url: "file:///tmp/a.html", kind: "file" as const },
    }));
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window, previewHost: fakePreviewHost({ openForTab }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ path: "/tmp/a.html" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, value: { previewId: "pv-1", url: "file:///tmp/a.html", kind: "file" } });
    expect(openForTab).toHaveBeenCalledWith("tab-a", { path: "/tmp/a.html", url: undefined });
    expect(calls).toHaveLength(0);
  });

  it("POST /tabs/:tabId/previews {url} -> previewHost.openForTab", async () => {
    const openForTab = vi.fn(async () => ({
      ok: true as const,
      value: { previewId: "pv-2", url: "http://localhost:3000", kind: "localhost" as const },
    }));
    const h = await boot({ previewHost: fakePreviewHost({ openForTab }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ url: "http://localhost:3000" }),
    });
    expect(res.status).toBe(200);
    expect(openForTab).toHaveBeenCalledWith("tab-a", { path: undefined, url: "http://localhost:3000" });
  });

  it("POST /tabs/:tabId/previews never forwards an allowRemote field even if the caller sends one (strict zod body)", async () => {
    const openForTab = vi.fn(async () => ({
      ok: false as const,
      error: "remote URL requires explicit approval (allowRemote)",
      errorKind: "invalid_input" as const,
    }));
    const h = await boot({ previewHost: fakePreviewHost({ openForTab }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ url: "https://example.com", allowRemote: true }),
    });
    // `.strict()` on previewOpenBody rejects the unknown `allowRemote` key outright (400) —
    // the caller cannot even TYPE it through the automation body, let alone have it forwarded.
    expect(res.status).toBe(400);
    expect(openForTab).not.toHaveBeenCalled();
  });

  it("POST /tabs/:tabId/previews rejects a body with neither path nor url at the domain level (PreviewHost's own invalid_input)", async () => {
    const openForTab = vi.fn(async () => ({ ok: false as const, error: "exactly one of path or url is required", errorKind: "invalid_input" as const }));
    const h = await boot({ previewHost: fakePreviewHost({ openForTab }) });
    const res = await fetch(url(h, "/tabs/tab-a/previews"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
    expect(res.status).toBe(200); // reaches the handle — it is a DOMAIN result, not a transport error
    expect(await res.json()).toEqual({ ok: false, error: "exactly one of path or url is required", errorKind: "invalid_input" });
  });

  it("POST /tabs/:tabId/previews answers unavailable when no previewHost was wired", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/previews"), { method: "POST", headers: auth(), body: JSON.stringify({ path: "/tmp/a.html" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "preview host unavailable", errorKind: "unavailable" });
  });

  it("401s POST /tabs/:tabId/previews without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/previews"), { method: "POST", body: JSON.stringify({ path: "/tmp/a.html" }) });
    expect(res.status).toBe(401);
  });
});

describe("sidebar row-cut routes", () => {
  it("401s the probe and both drivers without a token", async () => {
    const h = await boot();
    expect((await fetch(url(h, "/sidebar/groups"))).status).toBe(401);
    for (const [path, body] of [
      ["/sidebar/groups/more", { workspace: "/ws/a" }],
      ["/sidebar/filter", { query: "x" }],
    ] as const) {
      const res = await fetch(url(h, path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status, `${path} should 401 without a token`).toBe(401);
    }
  });

  it("GET /sidebar/groups -> sidebarGroups", async () => {
    const facadeResult = [
      { workspace: "/ws/a", label: "a", expanded: true, rowTitles: ["one"], more: null },
    ];
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/sidebar/groups"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"sidebarGroups"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /sidebar/groups/more -> sidebarShowMore with the workspace", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/sidebar/groups/more"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ workspace: "/ws/a" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"sidebarShowMore"');
    expect(calls[0]).toContain("/ws/a");
  });

  it("POST /sidebar/filter accepts the EMPTY query — clearing the filter is the other half of the driver", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/sidebar/filter"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ query: "" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"sidebarFilter"');
  });

  describe("zod fail-closed — callFacade never reached", () => {
    it("POST /sidebar/groups/more without a workspace -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/sidebar/groups/more"), { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("POST /sidebar/filter with a non-string query -> 400", async () => {
      const { window, calls } = fakeWindowCapture();
      const h = await boot({ getWindow: () => window });
      const res = await fetch(url(h, "/sidebar/filter"), { method: "POST", headers: auth(), body: JSON.stringify({ query: 7 }) });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("replay routes (§3.2/§5 S5, for scenario smoke)", () => {
  it("401s GET /tabs/:tabId/replay without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/replay"));
    expect(res.status).toBe(401);
  });

  it("401s POST /tabs/:tabId/replay/arm without a token", async () => {
    const h = await boot();
    const res = await fetch(url(h, "/tabs/tab-a/replay/arm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
  });

  it("GET /tabs/:tabId/replay -> replayState, no args", async () => {
    const facadeResult = { armed: false };
    const { window, calls } = fakeWindowCapture(facadeResult);
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay"), { headers: auth() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(facadeResult);
    expect(calls[0]).toContain('"replayState"');
    expect(calls[0]).toContain("[]");
  });

  it("POST /tabs/:tabId/replay/arm -> replayArm, forwards [tabId]", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/arm"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayArm"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /tabs/:tabId/replay/disarm -> replayDisarm, forwards [tabId] (S8.1)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/disarm"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayDisarm"');
    // Until S8.1 this asserted `[]` — the URL's tabId was dropped and the
    // facade disarmed whatever happened to be armed, so a stale id tore down
    // a LIVE tab's replay (§11 finding B, found in a live smoke). The pin
    // froze exactly that; forwarding the id is the fix.
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /tabs/:tabId/replay/play with no body -> replayPlay, forwards [tabId] (target defaults facade-side)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/play"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayPlay"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /tabs/:tabId/replay/pause with a child target -> replayPause, forwards [tabId, target]", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/pause"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ target: { child: "call-1" } }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayPause"');
    expect(calls[0]).toContain('["tab-a",{"child":"call-1"}]');
  });

  it("POST /tabs/:tabId/replay/toggle with target:\"root\" -> replayToggle, forwards [tabId, \"root\"]", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/toggle"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ target: "root" }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayToggle"');
    expect(calls[0]).toContain('["tab-a","root"]');
  });

  it("POST /tabs/:tabId/replay/step with {} -> replayStep, forwards [tabId] only", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/step"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayStep"');
    expect(calls[0]).toContain('["tab-a"]');
  });

  it("POST /tabs/:tabId/replay/step with {n:2} -> replayStep, forwards [tabId, 2]", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/step"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ n: 2 }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replayStep"');
    expect(calls[0]).toContain('["tab-a",2]');
  });

  it('POST /tabs/:tabId/replay/seek with {index:3} -> replaySeek, forwards [tabId, 3]', async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/seek"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ index: 3 }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replaySeek"');
    expect(calls[0]).toContain('["tab-a",3]');
  });

  it("POST /tabs/:tabId/replay/seek with {index:-1} -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/seek"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ index: -1 }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /tabs/:tabId/replay/seek without an index -> 400, facade never invoked", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/seek"), {
      method: "POST",
      headers: auth(),
      body: "{}",
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("POST /tabs/:tabId/replay/params -> replaySetParams, forwards [tabId, patch] unvalidated (facade owns value checks)", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/params"), {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ speed: 2 }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('"replaySetParams"');
    expect(calls[0]).toContain('["tab-a",{"speed":2}]');
  });

  it("decodes a URL-encoded tabId on the arm route", async () => {
    const { window, calls } = fakeWindowCapture({ ok: true });
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, `/tabs/${encodeURIComponent("tab a")}/replay/arm`), {
      method: "POST",
      headers: auth(),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toContain('["tab a"]');
  });

  it("POST /tabs/:tabId/replay/zzz (unknown action) -> 404", async () => {
    const { window, calls } = fakeWindowCapture();
    const h = await boot({ getWindow: () => window });
    const res = await fetch(url(h, "/tabs/tab-a/replay/zzz"), { method: "POST", headers: auth(), body: "{}" });
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

it("exports performance diagnostics through the authenticated route", async () => {
  const exportPerf = vi.fn(async () => "/downloads/perf.zip");
  const h = await boot({ exportPerf });
  const denied = await fetch(url(h, "/diagnostics/performance"), { method: "POST", body: "{}" });
  expect(denied.status).toBe(401);
  expect(exportPerf).not.toHaveBeenCalled();
  const res = await fetch(url(h, "/diagnostics/performance"), { method: "POST", headers: auth(), body: "{}" });
  expect(await res.json()).toEqual({ ok: true, path: "/downloads/perf.zip" });
  expect(exportPerf).toHaveBeenCalledOnce();
});
