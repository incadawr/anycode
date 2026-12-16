import { loadDiscovery, NotRunningError, type Discovery } from "./discovery.js";

/** A Sessions API tool refusal. `code` is the leading word of the tool error text, when there is one. */
export class ToolError extends Error {
  constructor(
    readonly tool: string,
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SessionsClient {
  call<T>(tool: string, args: Record<string, unknown>, options?: CallOptions): Promise<T>;
}

let nextId = 1;

/** `fetch` + JSON-RPC `tools/call` against the Streamable HTTP endpoint (JSON responses only). */
export function createSessionsClient(discoveryPath: string): SessionsClient {
  const post = async (d: Discovery, body: string, options: CallOptions): Promise<Response> => {
    const signals = [AbortSignal.timeout(options.timeoutMs ?? 30_000)];
    if (options.signal) signals.push(options.signal);
    return fetch(d.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${d.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body,
      signal: AbortSignal.any(signals),
    });
  };

  const exchange = async (body: string, options: CallOptions): Promise<Response> => {
    let d = await loadDiscovery(discoveryPath);
    let response: Response;
    try {
      response = await post(d, body, options);
    } catch (error) {
      // A refused connection cannot have delivered the request: AnyCode may have restarted.
      if ((error as { cause?: { code?: string } })?.cause?.code !== "ECONNREFUSED") throw error;
      d = await loadDiscovery(discoveryPath);
      try {
        response = await post(d, body, options);
      } catch (retryError) {
        if ((retryError as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED") throw new NotRunningError("connection refused");
        throw retryError;
      }
    }
    if (response.status === 401) {
      d = await loadDiscovery(discoveryPath);
      response = await post(d, body, options);
      if (response.status === 401) throw new NotRunningError("token rejected");
    }
    return response;
  };

  return {
    async call<T>(tool: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<T> {
      const body = JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: tool, arguments: args } });
      const response = await exchange(body, options);
      if (!response.ok) throw new Error(`AnyCode endpoint returned HTTP ${response.status}`);
      const message = JSON.parse(await response.text()) as {
        result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
        error?: { message?: string };
      };
      if (message.error) throw new ToolError(tool, message.error.message ?? "Sessions API error", undefined);
      const text = message.result?.content?.find((part) => part.type === "text")?.text ?? "";
      if (message.result?.isError) {
        const match = /^(?:[a-z_]+ )?([a-z]+(?:_[a-z]+)*):/.exec(text);
        throw new ToolError(tool, text, match?.[1]);
      }
      return (text ? JSON.parse(text) : {}) as T;
    },
  };
}
