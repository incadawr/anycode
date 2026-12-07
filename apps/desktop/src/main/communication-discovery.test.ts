/**
 * Two contracts of the Sessions API discovery file:
 *  - self-heal: a running server restores a lost, unusable or dead-foreign
 *    record, never takes over one held by another live server, never
 *    overwrites a record another instance published meanwhile, and never
 *    publishes once close() has begun;
 *  - dev isolation: an unpackaged run that still shares the installed app's
 *    `userData` uses its own discovery file, ledger and adapter copy, and
 *    leaves the production ones byte-identical — including after close().
 */
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@anycode/core/communication-mcp";
import { communicationDiscoveryFile, parseLocalEndpoint, startCommunicationServer, type LocalEndpoint } from "./communication-server.js";
import { createCommunicationController } from "./communication-controller.js";
import { handleCopyConfig, type CommunicationIpcDeps } from "./communication-ipc.js";
import { ensureStdioAdapterCopy, nodeAdapterFs, stdioAdapterTargetDir } from "./communication-adapter.js";
import {
  DEV_ADAPTER_DIR_NAME,
  DEV_DISCOVERY_FILE_NAME,
  PRODUCTION_ADAPTER_DIR_NAME,
  PRODUCTION_DISCOVERY_FILE_NAME,
} from "./dev-profile.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const manager = () => ({ listTabs: () => [], communicationRequest: vi.fn() }) as never;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Poll until a condition holds; generous timeout so a loaded full-suite run cannot starve a tick. */
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

async function dir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "anycode-discovery-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

interface StartOver {
  warn?: (message: string) => void;
  probeDiscoveryEndpoint?: (endpoint: LocalEndpoint, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
  prepareDiscoveryRestore?: (temporary: string, text: string) => Promise<void>;
}

async function start(root: string, over: StartOver = {}) {
  const service = await startCommunicationServer({
    manager: manager(),
    userData: root,
    config: { workspaces: [] },
    discoveryHealIntervalMs: 20,
    ...over,
  });
  cleanups.push(() => service.close());
  return service;
}

const readDiscovery = async (file: string) => JSON.parse(await readFile(file, "utf8")) as { url: string; token: string; workspaces: string[] };
const absent = async (file: string) => { await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" }); };

/** A live HTTP server on 127.0.0.1 that records what the probe sent it. */
async function liveServer(seen: Array<{ url: string; authorization?: string }>) {
  const server = createServer((req: IncomingMessage, res) => {
    seen.push({ url: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    res.writeHead(401);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as { port: number }).port;
}

describe("discovery file self-heal", () => {
  it("restores a file that disappeared while the server keeps running", async () => {
    const root = await dir();
    const service = await start(root);
    const before = await readDiscovery(service.discoveryFile);
    await rm(service.discoveryFile);
    await until(async () => { expect(await readDiscovery(service.discoveryFile)).toEqual(before); });
    expect(await stat(service.discoveryFile).then((s) => s.mode & 0o777)).toBe(0o600);
  });

  it("restores a foreign record whose numeric loopback endpoint answers nothing", async () => {
    const root = await dir();
    const probe = vi.fn(async () => false);
    const service = await start(root, { probeDiscoveryEndpoint: probe });
    const before = await readDiscovery(service.discoveryFile);
    await writeFile(service.discoveryFile, JSON.stringify({ url: "http://127.0.0.1:1/mcp", token: "foreign", workspaces: [] }));
    await until(async () => { expect(await readDiscovery(service.discoveryFile)).toEqual(before); });
    expect(probe).toHaveBeenCalledWith({ host: "127.0.0.1", port: 1 }, expect.any(Number), expect.any(AbortSignal));
  });

  it("restores an unusable record without probing: unparsable content, no url, or a url that is not an AnyCode local endpoint", async () => {
    const unusable = [
      "not json",
      JSON.stringify({ token: "foreign" }),
      JSON.stringify({ url: "", token: "foreign" }),
      JSON.stringify({ url: "http://localhost:1234/mcp", token: "foreign" }),
      JSON.stringify({ url: "https://127.0.0.1:1234/mcp", token: "foreign" }),
      JSON.stringify({ url: "http://127.0.0.1/mcp", token: "foreign" }),
      JSON.stringify({ url: "http://user:pass@127.0.0.1:1234/mcp", token: "foreign" }),
      JSON.stringify({ url: "http://10.0.0.5:1234/mcp", token: "foreign" }),
      JSON.stringify({ url: "http://127.0.0.1:99999/mcp", token: "foreign" }),
      JSON.stringify({ url: 42, token: "foreign" }),
    ];
    for (const content of unusable) {
      const root = await dir();
      const probe = vi.fn(async () => true);
      const service = await start(root, { probeDiscoveryEndpoint: probe });
      const before = await readDiscovery(service.discoveryFile);
      await writeFile(service.discoveryFile, content);
      await until(async () => { expect(await readDiscovery(service.discoveryFile)).toEqual(before); });
      expect(probe, content).not.toHaveBeenCalled();
      await service.close();
    }
  });

  it("restores our own token when the record's path or query is not exactly what we published", async () => {
    for (const variant of ["/other", "/mcp?session=1", "/mcp/"]) {
      const root = await dir();
      const probe = vi.fn(async () => true);
      const service = await start(root, { probeDiscoveryEndpoint: probe });
      const before = await readDiscovery(service.discoveryFile);
      await writeFile(service.discoveryFile, JSON.stringify({ url: `http://127.0.0.1:${new URL(service.url).port}${variant}`, token: before.token, workspaces: [] }));
      await until(async () => { expect(await readDiscovery(service.discoveryFile)).toEqual(before); });
      expect(probe, variant).not.toHaveBeenCalled();
      await service.close();
    }
  });

  it("restores a foreign token published on our own listener", async () => {
    const root = await dir();
    const probe = vi.fn(async () => true);
    const service = await start(root, { probeDiscoveryEndpoint: probe });
    const before = await readDiscovery(service.discoveryFile);
    await writeFile(service.discoveryFile, JSON.stringify({ url: service.url, token: "foreign", workspaces: [] }));
    await until(async () => { expect(await readDiscovery(service.discoveryFile)).toEqual(before); });
    expect(probe).not.toHaveBeenCalled();
  });

  it("leaves a record held by another live server alone: one warning line, no token, no raw url, no credentials in the probe", async () => {
    const root = await dir();
    const seen: Array<{ url: string; authorization?: string }> = [];
    const port = await liveServer(seen);
    const warn = vi.fn();
    const service = await start(root, { warn });
    const mine = await readDiscovery(service.discoveryFile);
    const held = JSON.stringify({ url: `http://127.0.0.1:${port}/mcp?token=secret-query`, token: "foreign-token", workspaces: [] });
    await writeFile(service.discoveryFile, held);
    await until(() => { expect(warn).toHaveBeenCalledTimes(1); });
    await until(() => { expect(seen.length).toBeGreaterThanOrEqual(3); }); // several more ticks: no log stream, no takeover
    expect(await readFile(service.discoveryFile, "utf8")).toBe(held);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain(`127.0.0.1:${port}`);
    expect(line).not.toContain("foreign-token");
    expect(line).not.toContain("secret-query");
    expect(line).not.toContain(mine.token);
    // The probe contacts the verified address only: root path, no query, no Authorization.
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.url).toBe("/");
      expect(request.authorization).toBeUndefined();
    }
  });

  it("reads the effective port 80 from an explicit :80 and still rejects a URL without any port", async () => {
    expect(parseLocalEndpoint("http://127.0.0.1:80/mcp")).toEqual({ host: "127.0.0.1", port: 80 });
    expect(parseLocalEndpoint("http://[::1]:80/mcp")).toEqual({ host: "::1", port: 80 });
    expect(parseLocalEndpoint("http://127.0.0.1/mcp")).toBeUndefined();
    expect(parseLocalEndpoint("http://127.0.0.1:0/mcp")).toBeUndefined();
    expect(parseLocalEndpoint("http://127.0.0.1:70000/mcp")).toBeUndefined();
    expect(parseLocalEndpoint("http://localhost:80/mcp")).toBeUndefined();
    expect(parseLocalEndpoint("https://127.0.0.1:80/mcp")).toBeUndefined();
    expect(parseLocalEndpoint("http://user:pass@127.0.0.1:80/mcp")).toBeUndefined();

    // A foreign record on :80 is probed as port 80 — never restored blindly, never rewritten
    // because the port could not be read. The test process does not bind port 80.
    const root = await dir();
    const probe = vi.fn(async () => true);
    const warn = vi.fn();
    const service = await start(root, { warn, probeDiscoveryEndpoint: probe });
    const held = JSON.stringify({ url: "http://127.0.0.1:80/mcp", token: "foreign", workspaces: [] });
    await writeFile(service.discoveryFile, held);
    await until(() => { expect(probe).toHaveBeenCalledWith({ host: "127.0.0.1", port: 80 }, expect.any(Number), expect.any(AbortSignal)); });
    await until(() => { expect(probe.mock.calls.length).toBeGreaterThanOrEqual(3); }); // more ticks: still probed, still untouched
    expect(await readFile(service.discoveryFile, "utf8")).toBe(held);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never overwrites a record another instance published while the old one was probed", async () => {
    const root = await dir();
    const seen: Array<{ url: string; authorization?: string }> = [];
    const livePort = await liveServer(seen);
    const published = JSON.stringify({ url: `http://127.0.0.1:${livePort}/mcp`, token: "b-token", workspaces: [] });
    const warn = vi.fn();
    let released = () => {};
    const parked = new Promise<void>((resolve) => { released = resolve; });
    let announced = false;
    let probes = 0;
    const service = await start(root, {
      warn,
      // The dead record is judged while B publishes; the probe of the OLD record then reports dead.
      probeDiscoveryEndpoint: async (endpoint) => {
        probes += 1;
        if (endpoint.port !== 1) return endpoint.port === livePort;
        if (!announced) { announced = true; await writeFile(service.discoveryFile, published); await parked; }
        return false;
      },
    });
    const mine = await readDiscovery(service.discoveryFile);
    await writeFile(service.discoveryFile, JSON.stringify({ url: "http://127.0.0.1:1/mcp", token: "a-token", workspaces: [] }));
    await until(() => { expect(announced).toBe(true); });
    released();
    // The restore is skipped (the file changed under it) and the live record is then respected.
    await until(() => { expect(warn).toHaveBeenCalledTimes(1); });
    await until(() => { expect(probes).toBeGreaterThanOrEqual(3); });
    expect(await readFile(service.discoveryFile, "utf8")).toBe(published);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(mine.token);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("b-token");
  });

  it("never overwrites a record another instance published while our temporary file was being prepared", async () => {
    const root = await dir();
    const seen: Array<{ url: string; authorization?: string }> = [];
    const livePort = await liveServer(seen);
    const published = JSON.stringify({ url: `http://127.0.0.1:${livePort}/mcp`, token: "b-token", workspaces: [] });
    const warn = vi.fn();
    let announced = false;
    let probes = 0;
    const service = await start(root, {
      warn,
      probeDiscoveryEndpoint: async (endpoint) => { probes += 1; return endpoint.port === livePort; },
      // B publishes while A is still preparing its temporary file.
      prepareDiscoveryRestore: async (temporary, text) => {
        await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
        if (!announced) { announced = true; await writeFile(service.discoveryFile, published); }
      },
    });
    const mine = await readDiscovery(service.discoveryFile);
    await writeFile(service.discoveryFile, JSON.stringify({ url: "http://127.0.0.1:1/mcp", token: "a-token", workspaces: [] }));
    await until(() => { expect(announced).toBe(true); });
    // A's restore is skipped (the synchronous check saw B's record), and B's live record is then respected.
    await until(() => { expect(warn).toHaveBeenCalledTimes(1); });
    await until(() => { expect(probes).toBeGreaterThanOrEqual(3); });
    expect(await readFile(service.discoveryFile, "utf8")).toBe(published);
    expect(await readFile(service.discoveryFile, "utf8")).not.toContain(mine.token);
  });

  it("never publishes after close(): a parked probe is cancelled, a parked preparation publishes nothing, and close() is one promise", async () => {
    const root = await dir();
    // (a) the probe is parked until close() aborts it
    let aborted = false;
    let probeSeen = () => {};
    const probed = new Promise<void>((resolve) => { probeSeen = resolve; });
    const service = await start(root, {
      probeDiscoveryEndpoint: (_endpoint, _timeoutMs, signal) => new Promise<boolean>((resolve) => {
        probeSeen();
        signal.addEventListener("abort", () => { aborted = true; resolve(false); }, { once: true });
      }),
    });
    const held = JSON.stringify({ url: "http://127.0.0.1:1/mcp", token: "foreign", workspaces: [] });
    await writeFile(service.discoveryFile, held);
    await probed;
    const first = service.close();
    expect(service.close()).toBe(first);
    await first;
    expect(aborted).toBe(true);
    await wait(100);
    expect(await readFile(service.discoveryFile, "utf8")).toBe(held);

    // (b) the tick is stopped between preparing the temporary file and the atomic publish
    const other = await dir();
    let prepared = () => {};
    const preparedOnce = new Promise<void>((resolve) => { prepared = resolve; });
    let release = () => {};
    const parked = new Promise<void>((resolve) => { release = resolve; });
    const service2 = await start(other, {
      probeDiscoveryEndpoint: async () => false,
      prepareDiscoveryRestore: async (temporary, text) => {
        await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
        prepared();
        await parked;
      },
    });
    const held2 = JSON.stringify({ url: "http://127.0.0.1:1/mcp", token: "foreign", workspaces: [] });
    await writeFile(service2.discoveryFile, held2);
    await preparedOnce;
    const closing = service2.close();
    release();
    await closing;
    await wait(100);
    expect(await readFile(service2.discoveryFile, "utf8")).toBe(held2);
    expect((await readdir(other)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // (c) a closed server never recreates the file it deleted
    const idle = await start(other);
    await idle.close();
    await rm(idle.discoveryFile, { force: true });
    await wait(200);
    await absent(idle.discoveryFile);
  });

  it("keeps a healthy record untouched: one read, no probe, no rewrite", async () => {
    const root = await dir();
    const probe = vi.fn(async () => true);
    const warn = vi.fn();
    const service = await start(root, { warn, probeDiscoveryEndpoint: probe });
    const before = await readDiscovery(service.discoveryFile);
    const stamp = await stat(service.discoveryFile);
    await wait(200);
    expect(await readDiscovery(service.discoveryFile)).toEqual(before);
    expect((await stat(service.discoveryFile)).mtimeMs).toBe(stamp.mtimeMs);
    expect(probe).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("dev runs that share the installed userData profile", () => {
  it("keeps the copied stdio adapter out of the installed app's directory", () => {
    expect(stdioAdapterTargetDir("/ud", true)).toBe(join("/ud", DEV_ADAPTER_DIR_NAME));
    expect(stdioAdapterTargetDir("/ud", false)).toBe(join("/ud", PRODUCTION_ADAPTER_DIR_NAME));
  });

  it("uses its own discovery file, ledger and adapter copy end to end, and leaves the production files byte-identical", async () => {
    const root = await dir();
    const productionDiscovery = join(root, PRODUCTION_DISCOVERY_FILE_NAME);
    const productionLedger = `${productionDiscovery}.messages`;
    const productionAdapter = join(root, PRODUCTION_ADAPTER_DIR_NAME, "stdio.mjs");
    await mkdir(join(root, PRODUCTION_ADAPTER_DIR_NAME), { recursive: true });
    const installed = {
      discovery: JSON.stringify({ url: "http://127.0.0.1:5000/mcp", token: "installed-token", workspaces: ["/installed"] }),
      ledger: JSON.stringify([{ envelope: { messageId: "installed-message" } }]),
      adapter: "// installed adapter\n",
    };
    await writeFile(productionDiscovery, installed.discovery, { mode: 0o600 });
    await writeFile(productionLedger, installed.ledger);
    await writeFile(productionAdapter, installed.adapter);

    const request = vi.fn(async (_session: string, operation: string, payload?: unknown) => (operation === "send_message" ? { envelope: payload, state: "queued" } : undefined));
    const controller = createCommunicationController({
      manager: () => ({ listTabs: () => [{ sessionId: "shared", workspace: root, state: "running", pid: 10 }], communicationRequest: request }) as never,
      userData: root,
      discoveryFileName: DEV_DISCOVERY_FILE_NAME,
      logger: { error: () => undefined, warn: () => undefined },
      env: () => undefined,
      isSessionExposed: () => true,
      countExposed: () => 1,
    });
    cleanups.push(() => controller.dispose());
    expect(await controller.apply({ enabled: true, workspaces: [] })).toMatchObject({ state: "listening" });
    const devDiscovery = join(root, DEV_DISCOVERY_FILE_NAME);
    expect(controller.discoveryFile()).toBe(devDiscovery);

    // Real client over the real server and broker: the ledger lands next to the DEV discovery file.
    const discovery = await readDiscovery(devDiscovery);
    const client = new Client({ name: "dev-discovery-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.url), { requestInit: { headers: { Authorization: `Bearer ${discovery.token}` } } }));
    cleanups.push(() => client.close());
    const sent = await client.callTool({ name: "send_message", arguments: { sessionId: "shared", payload: "dev payload", mode: "next_turn" } });
    expect(sent.isError).toBeFalsy();
    const devLedger = `${devDiscovery}.messages`;
    expect(JSON.parse(await readFile(devLedger, "utf8"))).toHaveLength(1);

    // The copied MCP config a user would paste points at the dev adapter and the dev discovery file.
    const source = fileURLToPath(new URL("../../../../examples/agent-communication/stdio.mjs", import.meta.url));
    const devAdapter = ensureStdioAdapterCopy(nodeAdapterFs, source, stdioAdapterTargetDir(root, true));
    expect(devAdapter).toBe(join(root, DEV_ADAPTER_DIR_NAME, "stdio.mjs"));
    const config = await handleCopyConfig(
      { controller, env: () => undefined, stdioScriptPath: () => devAdapter } as unknown as CommunicationIpcDeps,
      { client: "claude-code" },
    );
    expect(config).toMatchObject({ ok: true });
    expect(JSON.parse((config as { json: string }).json).mcpServers["anycode-sessions"].args).toEqual([devAdapter, devDiscovery]);

    await controller.dispose();
    // The installed app's files are exactly as they were — during the run and after close().
    expect(await readFile(productionDiscovery, "utf8")).toBe(installed.discovery);
    expect(await readFile(productionLedger, "utf8")).toBe(installed.ledger);
    expect(await readFile(productionAdapter, "utf8")).toBe(installed.adapter);
    await absent(devDiscovery);
  });

  it("keeps the production name as the default, and the ledger follows the discovery file", async () => {
    const root = await dir();
    const service = await startCommunicationServer({ manager: manager(), userData: root, config: { workspaces: [] } });
    cleanups.push(() => service.close());
    expect(service.discoveryFile).toBe(join(root, PRODUCTION_DISCOVERY_FILE_NAME));
    expect(await communicationDiscoveryFile(root)).toBe(join(root, PRODUCTION_DISCOVERY_FILE_NAME));
    expect(await communicationDiscoveryFile(root, undefined, DEV_DISCOVERY_FILE_NAME)).toBe(join(root, DEV_DISCOVERY_FILE_NAME));
  });

  it("an explicit discoveryFile from the env config still wins over the profile name", async () => {
    const root = await dir();
    const configFile = join(root, "config.json");
    const explicit = join(root, "explicit.json");
    await writeFile(configFile, JSON.stringify({ workspaces: [root], discoveryFile: explicit }));
    expect(await communicationDiscoveryFile(root, configFile, DEV_DISCOVERY_FILE_NAME)).toBe(explicit);
  });
});
