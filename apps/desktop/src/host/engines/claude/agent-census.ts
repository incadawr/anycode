/**
 * How many of the Claude CLI's agents are working in the background.
 *
 * A pure fold over the CLI's `task_*` system frames. The census keeps one
 * entry per agent task (`task_id`), and an agent counts when it is running,
 * its lineage is backgrounded (itself or a running ancestor via `parent_task_id`),
 * and it has no running foreground child. That last clause counts a
 * background parent whose work is delegated to foreground children once, as
 * those children, not twice.
 *
 * Evidence, in contract/fixtures: w0-19 (a background agent) and w0-20 (a
 * foreground agent), then the nested runs w0-21 (background parent, two
 * foreground children), w0-22 (background parent, two background children)
 * and w0-23 (a nested agent restarted under the same task_id with a new
 * run_id).
 *
 * An agent that starts a command with `run_in_background` and ends its turn
 * to wait is still working: CLI 2.1.330 reports it settled while its
 * `local_bash` runs, then restarts it under the same task_id (new run_id)
 * once the command ends (w0-23). So the census also keeps one entry per
 * command of a known agent (`local_bash` whose `parent_task_id` names an
 * agent entry; main-session commands, monitors and other task types are
 * ignored). A foreground command keeps its parent run through owner teardown
 * so a later patch can background it. A command's entry is deleted
 * when it ends: a terminal `task_updated` or a `task_notification` of its
 * run, or, once backgrounded, a `background_tasks_changed` that omits it.
 *
 * A settled agent still counts while it waits: it is backgrounded itself and
 * owns at least one running background command. Commands never count, never
 * make their owner "delegating", and lineage skips them; a waiting agent is
 * not running for its children's lineage or its parent's delegating test.
 * "Waiting" is derived from the command entries and never stored on the
 * agent, so its restart `task_started` simply replaces its entry.
 *
 * The census settles an agent on `task_updated` carrying a terminal status,
 * while the Agent-card tracker (subagent-tasks.ts) settles on
 * `task_notification`. The two frames are one apart on the wire, the update
 * first; the badge only needs the status, the card needs the final usage.
 *
 * A foreground child cannot outlive the agent that owns it, so when an agent
 * settles, its running foreground agents and commands are retired with it. Without
 * that, a child a snapshot never omitted would stay running forever and keep its
 * settled parent safe from eviction, and the settled-entry cap would not hold.
 *
 * `background_tasks_changed` lists the backgrounded tasks and nothing else. It
 * also adds a listed `local_agent` (or a `local_bash` of a known agent) the census
 * never saw start (a missed `task_started`), so it is counted for its whole run, and
 * it moves a foreground entry it now lists to the background. An entry without a
 * `task_type` is ignored.
 *
 * Never mutates: every reduction returns a new map, or the very same one when
 * the frame changes nothing.
 */

import type { ClaudeStreamMessage } from "./protocol.js";

export interface AgentCensusAgent {
  readonly kind: "agent";
  /** The CLI's `run_id`; absent on an older CLI. A frame of an earlier run must not settle the current one. */
  readonly runId?: string;
  /**
   * The `tool_use_id` of the call that started this run. Where a run id is missing on either side it tells a late frame of an
   * earlier call from the current run: a task resumed under another call keeps its `task_id`.
   */
  readonly toolUseId?: string;
  readonly parentTaskId?: string;
  readonly parentRun?: { runId?: string; toolUseId?: string };
  /** The CLI's `is_backgrounded`; absent counts as backgrounded. */
  readonly backgrounded: boolean;
  readonly running: boolean;
  readonly retiredByOwner?: true;
}

/** A `local_bash` of a known agent. A retired command can still move to the background. */
export interface AgentCensusCommand {
  readonly kind: "command";
  readonly runId?: string;
  readonly toolUseId?: string;
  /** The agent that started it. */
  readonly parentTaskId: string;
  readonly parentRun: AgentCensusAgent["parentRun"];
  /** False for a foreground command, kept only so a later patch can background it. */
  readonly backgrounded: boolean;
  readonly running: boolean;
}

export type AgentCensusEntry = AgentCensusAgent | AgentCensusCommand;

/** Agent and command entries keyed by the CLI's `task_id`, in the order first seen. */
export type AgentCensus = ReadonlyMap<string, AgentCensusEntry>;

export const EMPTY_AGENT_CENSUS: AgentCensus = new Map();

const TERMINAL_STATUS: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "killed"]);
/** Retired entries kept so a late frame still finds its run; the oldest go first. */
const MAX_SETTLED = 500;
/** Longest parent chain followed; a malformed cycle ends here. */
const MAX_DEPTH = 32;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Whether a frame belongs to the entry's current run: the run ids decide when both carry one, else the `tool_use_id` when both
 * carry one (the card tracker's identity rule, subagent-tasks.ts), else the frame matches.
 */
function sameRun(entry: AgentCensusEntry, fields: Record<string, unknown>): boolean {
  const runId = text(fields.run_id);
  if (runId !== undefined && entry.runId !== undefined) return runId === entry.runId;
  const toolUseId = text(fields.tool_use_id);
  return toolUseId === undefined || entry.toolUseId === undefined || toolUseId === entry.toolUseId;
}

function withEntry(census: AgentCensus, taskId: string, entry: AgentCensusEntry): AgentCensus {
  const next = new Map(census);
  next.set(taskId, entry);
  return evictSettled(next);
}

function withoutEntry(census: AgentCensus, taskId: string): AgentCensus {
  const next = new Map(census);
  next.delete(taskId);
  return next;
}

/**
 * Drops the oldest settled agent entries beyond the cap, keeping any that is
 * an ancestor of a running entry (a running command included, so the agent
 * waiting on it stays).
 */
function evictSettled(census: Map<string, AgentCensusEntry>): Map<string, AgentCensusEntry> {
  let settled = 0;
  for (const entry of census.values()) if (!entry.running) settled += 1;
  if (settled <= MAX_SETTLED) return census;
  const ancestors = new Set<string>();
  for (const entry of census.values()) {
    if (!entry.running) continue;
    let parent = entry.parentTaskId;
    for (let depth = 0; parent !== undefined && depth < MAX_DEPTH && !ancestors.has(parent); depth += 1) {
      ancestors.add(parent);
      parent = census.get(parent)?.parentTaskId;
    }
  }
  for (const [taskId, entry] of census) {
    if (settled <= MAX_SETTLED) break;
    if (entry.running || ancestors.has(taskId)) continue;
    census.delete(taskId);
    settled -= 1;
  }
  return census;
}

/**
 * Retires the running foreground agents and commands whose owning agent has settled: a foreground call ends with its caller, and
 * nothing later would say so. Follows chains (a foreground agent's own foreground children), bounded like the lineage walk.
 */
function retireOrphanedForeground(census: AgentCensus): AgentCensus {
  let current = census;
  for (let pass = 0; pass < MAX_DEPTH; pass += 1) {
    const orphans: string[] = [];
    for (const [id, entry] of current) {
      if (!entry.running || entry.backgrounded || entry.parentTaskId === undefined) continue;
      const parent = current.get(entry.parentTaskId);
      if (parent?.kind === "agent" && !parent.running) orphans.push(id);
    }
    if (orphans.length === 0) break;
    const next = new Map(current);
    for (const id of orphans) {
      const entry = next.get(id)!;
      if (entry.kind === "command") next.delete(id);
      else next.set(id, { ...entry, running: false });
    }
    current = next;
  }
  return current === census ? census : evictSettled(new Map(current));
}

function reviveOwnerRetiredChildren(census: AgentCensus): AgentCensus {
  let next: Map<string, AgentCensusEntry> | undefined;
  for (const [id, entry] of census) {
    if (entry.kind !== "agent" || !entry.retiredByOwner || !lineageBackgrounded(census, entry, true)) continue;
    const { retiredByOwner: _retiredByOwner, ...agent } = entry;
    next ??= new Map(census);
    next.set(id, { ...agent, running: true });
  }
  return next ?? census;
}

function parentRun(census: AgentCensus, parentTaskId: string | undefined): AgentCensusAgent["parentRun"] {
  const parent = parentTaskId === undefined ? undefined : census.get(parentTaskId);
  return parent?.kind === "agent" ? { runId: parent.runId, toolUseId: parent.toolUseId } : undefined;
}

/** The owner turn can cut off its foreground agents without a terminal frame. Background agents keep their own foreground work. */
export function retireOwnerForeground(census: AgentCensus): AgentCensus {
  let next: Map<string, AgentCensusEntry> | undefined;
  for (const [id, entry] of census) {
    if (!entry.running || entry.backgrounded) continue;
    if (entry.kind === "agent" ? lineageBackgrounded(census, entry) : hasLiveBackgroundLineage(census, entry.parentTaskId)) continue;
    next ??= new Map(census);
    next.set(id, entry.kind === "agent" ? { ...entry, running: false, retiredByOwner: true } : { ...entry, running: false });
  }
  return next === undefined ? census : evictSettled(next);
}

function reduceCommand(census: AgentCensus, taskId: string, entry: AgentCensusCommand, fields: Record<string, unknown>): AgentCensus {
  if (!sameRun(entry, fields)) return census;
  if (fields.subtype === "task_notification") {
    const status = text(fields.status);
    return status !== undefined && TERMINAL_STATUS.has(status) ? withoutEntry(census, taskId) : census;
  }
  const patch = record(fields.patch);
  const status = text(patch?.status);
  if (status !== undefined && TERMINAL_STATUS.has(status)) return withoutEntry(census, taskId);
  if (entry.backgrounded || patch?.is_backgrounded !== true) return census;
  if (!entry.running && !sameParentRun(entry, census.get(entry.parentTaskId))) return withoutEntry(census, taskId);
  return withEntry(census, taskId, { ...entry, backgrounded: true, running: true });
}

export function reduceAgentCensus(census: AgentCensus, frame: ClaudeStreamMessage): AgentCensus {
  if (frame.type !== "system") return census;
  const fields = frame as Record<string, unknown>;
  const taskId = text(fields.task_id);
  switch (fields.subtype) {
    case "task_started": {
      const taskType = text(fields.task_type);
      if (taskId === undefined) return census;
      const runId = text(fields.run_id);
      const toolUseId = text(fields.tool_use_id);
      const parentTaskId = text(fields.parent_task_id);
      if (taskType === "local_bash") {
        if (parentTaskId === undefined || census.get(parentTaskId)?.kind !== "agent") return census;
        return withEntry(census, taskId, {
          kind: "command",
          ...(runId === undefined ? {} : { runId }),
          ...(toolUseId === undefined ? {} : { toolUseId }),
          parentTaskId,
          parentRun: parentRun(census, parentTaskId),
          backgrounded: fields.is_backgrounded !== false,
          running: true,
        });
      }
      if (taskType !== undefined && taskType !== "local_agent") return census;
      return withEntry(census, taskId, {
        kind: "agent",
        ...(runId === undefined ? {} : { runId }),
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(parentTaskId === undefined ? {} : { parentTaskId }),
        parentRun: parentRun(census, parentTaskId),
        backgrounded: fields.is_backgrounded !== false,
        running: true,
      });
    }
    case "task_updated": {
      const entry = taskId === undefined ? undefined : census.get(taskId);
      if (taskId === undefined || entry === undefined) return census;
      if (entry.kind === "command") return reduceCommand(census, taskId, entry, fields);
      if (!sameRun(entry, fields)) return census;
      const patch = record(fields.patch);
      const status = text(patch?.status);
      const settles = status !== undefined && TERMINAL_STATUS.has(status);
      const moves = !entry.backgrounded && patch?.is_backgrounded === true;
      if (!moves && !(settles && (entry.running || entry.retiredByOwner))) return census;
      const { retiredByOwner, ...agent } = entry;
      const running = !settles && (entry.running || (moves && retiredByOwner === true));
      const next = withEntry(census, taskId, { ...agent, backgrounded: entry.backgrounded || moves, running });
      if (settles && entry.running) return retireOrphanedForeground(next);
      return moves && running ? reviveOwnerRetiredChildren(next) : next;
    }
    case "task_notification": {
      if (!TERMINAL_STATUS.has(text(fields.status) ?? "")) return census;
      const entry = taskId === undefined ? undefined : census.get(taskId);
      if (taskId === undefined || entry === undefined) return census;
      if (entry.kind === "command") return reduceCommand(census, taskId, entry, fields);
      if ((!entry.running && !entry.retiredByOwner) || !sameRun(entry, fields)) return census;
      const { retiredByOwner: _retiredByOwner, ...agent } = entry;
      return retireOrphanedForeground(withEntry(census, taskId, { ...agent, running: false }));
    }
    case "background_tasks_changed": {
      if (!Array.isArray(fields.tasks)) return census;
      const listed = new Map<string, Record<string, unknown>>();
      for (const item of fields.tasks) {
        const fieldsOfTask = record(item);
        const id = text(fieldsOfTask?.task_id);
        if (fieldsOfTask !== null && id !== undefined) listed.set(id, fieldsOfTask);
      }
      let next: Map<string, AgentCensusEntry> | undefined;
      for (const [id, entry] of census) {
        const item = listed.get(id);
        if (item === undefined) {
          if (!entry.running || !entry.backgrounded) continue;
          next ??= new Map(census);
          if (entry.kind === "command") next.delete(id);
          else next.set(id, { ...entry, running: false });
        } else if (entry.kind === "agent" && entry.retiredByOwner && sameRun(entry, item)) {
          const { retiredByOwner: _retiredByOwner, ...agent } = entry;
          next ??= new Map(census);
          next.set(id, { ...agent, running: true, backgrounded: true });
        } else if (entry.kind === "command" && !entry.running && sameRun(entry, item) && sameParentRun(entry, census.get(entry.parentTaskId))) {
          next ??= new Map(census);
          next.set(id, { ...entry, running: true, backgrounded: true });
        } else if (entry.running && !entry.backgrounded && sameRun(entry, item)) {
          // Listed means backgrounded: a foreground entry that now appears has moved to the background.
          next ??= new Map(census);
          next.set(id, { ...entry, backgrounded: true });
        }
      }
      // What the snapshot lists and the census does not know, or knows only as another run, started without a frame we saw.
      for (const [id, item] of listed) {
        const known = (next ?? census).get(id);
        const runId = text(item.run_id);
        if (known !== undefined && (known.running || runId === undefined || known.runId === undefined || known.runId === runId)) continue;
        const parentTaskId = text(item.parent_task_id);
        const taskType = text(item.task_type);
        let entry: AgentCensusEntry | undefined;
        if (taskType === "local_bash") {
          if (parentTaskId !== undefined && (next ?? census).get(parentTaskId)?.kind === "agent") {
            entry = { kind: "command", ...(runId === undefined ? {} : { runId }), parentTaskId, parentRun: parentRun(next ?? census, parentTaskId), backgrounded: true, running: true };
          }
        } else if (taskType === "local_agent") {
          entry = { kind: "agent", ...(runId === undefined ? {} : { runId }), ...(parentTaskId === undefined ? {} : { parentTaskId }), parentRun: parentRun(next ?? census, parentTaskId), backgrounded: true, running: true };
        }
        if (entry === undefined) continue;
        next ??= new Map(census);
        next.set(id, entry);
      }
      return next === undefined ? census : reviveOwnerRetiredChildren(retireOrphanedForeground(evictSettled(next)));
    }
    default:
      return census;
  }
}

/**
 * True when the agent is backgrounded, or its running ancestor chain is: a
 * settled parent (a waiting one included) no longer carries its children.
 */
function sameParentRun(entry: AgentCensusEntry, parent: AgentCensusEntry | undefined): boolean {
  const run = entry.parentRun;
  return parent?.kind === "agent" && run !== undefined
    && (run.runId !== undefined ? run.runId === parent.runId : run.toolUseId === parent.toolUseId);
}

function lineageBackgrounded(census: AgentCensus, entry: AgentCensusAgent, reviving = false): boolean {
  let current: AgentCensusAgent = entry;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    if (current.backgrounded) return true;
    const parent = current.parentTaskId === undefined ? undefined : census.get(current.parentTaskId);
    if (parent?.kind !== "agent" || (!parent.running && !(reviving && parent.retiredByOwner))) return false;
    if (reviving && !sameParentRun(current, parent)) return false;
    current = parent;
  }
  return false;
}

export function hasLiveBackgroundLineage(census: AgentCensus, taskId: string): boolean {
  const entry = census.get(taskId);
  return entry?.kind === "agent" && entry.running && lineageBackgrounded(census, entry);
}

/** The agents the census counts, as `{ working, waiting }`: waiting ones have ended their run but their own background command still runs. */
export function workingBackgroundAgents(census: AgentCensus): { working: string[]; waiting: string[] } {
  const delegating = new Set<string>();
  const commandOwners = new Set<string>();
  for (const entry of census.values()) {
    if (!entry.running || entry.parentTaskId === undefined) continue;
    if (entry.kind === "command") {
      if (entry.backgrounded) commandOwners.add(entry.parentTaskId);
    } else if (!entry.backgrounded) delegating.add(entry.parentTaskId);
  }
  const working: string[] = [];
  const waiting: string[] = [];
  for (const [taskId, entry] of census) {
    if (entry.kind !== "agent") continue;
    if (entry.running && !delegating.has(taskId) && lineageBackgrounded(census, entry)) working.push(taskId);
    else if (!entry.running && entry.backgrounded && commandOwners.has(taskId)) waiting.push(taskId);
  }
  return { working, waiting };
}

export function countWorkingBackgroundAgents(census: AgentCensus): number {
  const { working, waiting } = workingBackgroundAgents(census);
  return working.length + waiting.length;
}
