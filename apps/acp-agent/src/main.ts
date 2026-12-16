import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { createAgent } from "./agent.js";
import { defaultDiscoveryPath } from "./discovery.js";
import type { Preferences } from "./options.js";
import { createSessionsClient } from "./sessions-client.js";

const FLAGS = ["engine", "connection", "model", "effort", "mode"] as const;

function parseArgs(argv: string[]): { discovery: string; preferences: Preferences } {
  const preferences: Preferences = {};
  let discovery = defaultDiscoveryPath();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (flag === "--discovery" && value) { discovery = value; i += 1; continue; }
    const name = FLAGS.find((candidate) => flag === `--${candidate}`);
    if (name && value) { preferences[name] = value as never; i += 1; continue; }
    throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  return { discovery, preferences };
}

// stdout carries the protocol; diagnostics go to stderr and never include the Sessions API token.
const log = (message: string) => process.stderr.write(`anycode-acp: ${message}\n`);

try {
  const { discovery, preferences } = parseArgs(process.argv.slice(2));
  const client = createSessionsClient(discovery);
  const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  new AgentSideConnection((conn) => createAgent(conn, { client, preferences, log }), stream);
} catch (error) {
  log(error instanceof Error ? error.message : "failed to start");
  process.exit(2);
}
