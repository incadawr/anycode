import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEventsPage, SessionOptionsCatalog, SessionStreamEvent } from "@anycode/core/sessions-api-contract";

type Json = Record<string, unknown>;
type EventInput = SessionStreamEvent extends infer E ? (E extends unknown ? Omit<E, "seq" | "at"> : never) : never;

export interface Call { tool: string; args: Json }

export const CATALOG: SessionOptionsCatalog = {
  workspace: "",
  defaultEngine: "codex",
  engines: [
    {
      id: "core", label: "AnyCode Core", available: true, connectionLabel: "Connection", defaultMode: "default",
      modes: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }],
      connections: [{ id: "conn-a", label: "Provider A", default: true, modelsKnown: true, models: [{ id: "m-a", label: "Model A", efforts: ["low", "high"], default: true }, { id: "m-b", label: "Model B", efforts: ["medium"], default: false }] }, { id: "conn-b", label: "Provider B", default: false, modelsKnown: true, models: [{ id: "m-b", label: "Model B", efforts: ["medium"], default: true }] }],
    },
    {
      id: "codex", label: "Codex", available: true, connectionLabel: "Account", defaultMode: "ask",
      modes: [{ id: "ask", label: "Ask" }, { id: "auto", label: "Auto" }],
      connections: [
        { id: "system", label: "System", default: true, modelsKnown: true, models: [{ id: "gpt-x", label: "GPT X", efforts: ["low", "medium", "high"], default: true }, { id: "gpt-y", label: "GPT Y", efforts: ["low"], default: false }] },
        { id: "work", label: "Work", default: false, modelsKnown: false, models: [] },
      ],
    },
    {
      id: "claude", label: "Claude", available: true, connectionLabel: null, defaultMode: "default",
      modes: [{ id: "default", label: "Default" }],
      connections: [{ id: "default", label: "Default", default: true, modelsKnown: true, models: [{ id: "opus", label: "Opus", efforts: ["high"], default: true }] }],
    },
  ],
};

/** HTTP fake of the Sessions API (JSON-RPC tools/call) following the step-0 contract. */
export class FakeSessionsApi {
  readonly calls: Call[] = [];
  readonly dir: string;
  readonly discoveryPath: string;
  projects: string[] = [];
  token = randomBytes(24).toString("hex");
  /** Scripted answers by tool; return a string to produce an isError tool result. */
  handlers: Record<string, (args: Json) => unknown> = {};
  /** Called after `send_message`; script the turn by calling `emit`. */
  onSend: (sessionId: string, messageId: string) => void = () => {};
  externalApproval = true;
  private server!: Server;
  private events: SessionStreamEvent[] = [];
  private seq = 0;
  private waiters: Array<() => void> = [];
  private epoch = "e1";
  private sessions = 0;
  port = 0;

  private constructor(dir: string) {
    this.dir = dir;
    this.discoveryPath = join(dir, "communication.json");
  }

  static async start(): Promise<FakeSessionsApi> {
    const fake = new FakeSessionsApi(await mkdtemp(join(tmpdir(), "acp-fake-")));
    await fake.listen();
    return fake;
  }

  private async listen(): Promise<void> {
    this.server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) { res.writeHead(401).end(); return; }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => void this.handle(JSON.parse(body) as { id: number; params: { name: string; arguments: Json } }, res));
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.port = (this.server.address() as { port: number }).port;
    await this.writeDiscovery();
  }

  private async writeDiscovery(): Promise<void> {
    await writeFile(this.discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${this.port}/mcp`, token: this.token }), { mode: 0o600 });
    await chmod(this.discoveryPath, 0o600);
  }

  /** A new process: new port, new token, empty event buffer. */
  async restart(): Promise<void> {
    await this.closeServer();
    this.token = randomBytes(24).toString("hex");
    this.epoch = `e${Number(this.epoch.slice(1)) + 1}`;
    this.events = [];
    await this.listen();
  }

  async closeServer(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  async stop(): Promise<void> {
    await this.closeServer().catch(() => {});
    await rm(this.dir, { recursive: true, force: true });
  }

  emit(...inputs: EventInput[]): void {
    for (const input of inputs) this.events.push({ ...input, seq: ++this.seq, at: Date.now() } as SessionStreamEvent);
    for (const wake of this.waiters.splice(0)) wake();
  }

  callsOf(tool: string): Json[] {
    return this.calls.filter((call) => call.tool === tool).map((call) => call.args);
  }

  private async handle(req: { id: number; params: { name: string; arguments: Json } }, res: import("node:http").ServerResponse): Promise<void> {
    const { name, arguments: args } = req.params;
    this.calls.push({ tool: name, args });
    let result: unknown;
    try { result = await this.dispatch(name, args); } catch (error) { result = String(error instanceof Error ? error.message : error); }
    const payload = typeof result === "string"
      ? { isError: true, content: [{ type: "text", text: result }] }
      : { content: [{ type: "text", text: JSON.stringify(result) }] };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: payload }));
  }

  private async dispatch(name: string, args: Json): Promise<unknown> {
    const custom = this.handlers[name];
    if (custom) return custom(args);
    switch (name) {
      case "list_agent_projects": return { projects: this.projects.map((workspace) => ({ workspace })) };
      case "list_session_options": return { ...CATALOG, workspace: args.workspace };
      case "create_session": return { sessionId: `sess-${++this.sessions}`, tabId: "tab" };
      case "send_message": {
        const messageId = `msg-${this.seq + 1}-${Math.random().toString(36).slice(2, 8)}`;
        queueMicrotask(() => this.onSend(String(args.sessionId), messageId));
        return { messageId, envelope: { messageId }, state: "queued" };
      }
      case "set_session_options": return { sessionId: args.sessionId, result: "applied", status: {} };
      case "cancel_turn": return { sessionId: args.sessionId, cancelled: true };
      case "answer_approval": return { status: "answered", decision: args.decision };
      case "read_session_events": return this.readPage(args);
      default: return "not_found: unknown tool";
    }
  }

  async readPage(args: Json): Promise<SessionEventsPage> {
    const sessionId = String(args.sessionId);
    const end = `${this.epoch}:${this.seq}`;
    if (args.tail) return { sessionId, events: [], nextCursor: end, reset: false };
    let after = 0;
    let reset = false;
    if (typeof args.cursor === "string") {
      const [epoch, seq] = args.cursor.split(":");
      if (epoch === this.epoch) after = Number(seq);
      else reset = true;
    }
    const collect = () => this.events.filter((event) => event.seq > after).map((event) =>
      event.type === "approval_pending" ? { ...event, externalApproval: this.externalApproval } : event);
    let events = collect();
    if (events.length === 0 && !reset) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, Number(args.waitMs ?? 0));
        this.waiters.push(() => { clearTimeout(timer); done(); });
      });
      events = collect();
    }
    const last = events.at(-1)?.seq ?? after;
    return { sessionId, events, nextCursor: `${this.epoch}:${last}`, reset };
  }
}
