import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AgentRootRegistry } from "./agent-root-registry.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function path() { const dir = mkdtempSync(join(tmpdir(), "agent-roots-")); dirs.push(dir); return join(dir, "roots.json"); }

it("persists open and closed roots across restarts without sharing mutable records", () => {
  const file = path();
  const registry = new AgentRootRegistry(file);
  registry.put({ sessionId: "s", workspace: "/workspace", opener: "principal", open: true });
  const copy = registry.list(); copy[0]!.open = false;
  expect(new AgentRootRegistry(file).list()[0]!.open).toBe(true);
  registry.put({ ...registry.list()[0]!, open: false });
  expect(new AgentRootRegistry(file).list()).toEqual([{ sessionId: "s", workspace: "/workspace", opener: "principal", open: false }]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
});

it.each(["{", "{}", '[{"sessionId":"s","workspace":"/w","opener":"a","open":true},{"sessionId":"s","workspace":"/w","opener":"a","open":true}]'])
  ("fails closed on invalid registry %s", (invalid) => {
    const file = path(); writeFileSync(file, invalid);
    expect(() => new AgentRootRegistry(file)).toThrow();
  });
