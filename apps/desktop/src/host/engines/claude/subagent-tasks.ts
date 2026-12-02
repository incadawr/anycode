/**
 * The Claude CLI's OWN subagents (its native `Agent` tool, foreground or
 * `run_in_background`), projected onto the existing subagent_* events so the
 * parent's Agent card shows live progress the same way an AnyCode-routed
 * child does. Invents no protocol variant.
 *
 * Wire (captured in contract/fixtures/w0-19 and w0-20): the CLI reports each
 * agent task through `system` frames — `task_started`, `task_progress` (a
 * human-readable `description` such as "Reading src/a.ts", `last_tool_name`,
 * cumulative `usage`), `task_updated`, `task_notification` (terminal status +
 * usage) and `background_tasks_changed` — all keyed to the parent Agent
 * `tool_use_id`. The child's own assistant/user frames carry
 * `parent_tool_use_id`. A foreground agent's frames arrive inside the parent
 * turn; a background agent's arrive AFTER the parent turn's `result`, while
 * the engine is idle — which is why this state lives for the engine's
 * lifetime rather than one turn.
 *
 * The tracker also keeps the agent census (agent-census.ts) over the same
 * frames and reports the count of background agents as it changes. A drop to
 * zero is held for `BACKGROUND_AGENTS_ZERO_HOLD_MS` first: an agent waiting on
 * its own background command reads 0 for the ~15 ms between the command's end
 * and the CLI restarting the agent, and that 0 must not reach the badge.
 *
 * Only `local_agent` tasks are mapped: other task types (a background Bash
 * command) already own a card of their own and must not turn into one.
 */

import { summarizeChildToolCall, type AgentEvent } from "@anycode/core";
import { EMPTY_AGENT_CENSUS, hasLiveBackgroundLineage, reduceAgentCensus, retireOwnerForeground, workingBackgroundAgents, type AgentCensus } from "./agent-census.js";
import type { ClaudeStreamMessage } from "./protocol.js";

/** How long an agent that stopped waiting on its command keeps its row: its restart's start event may still be on its way to the deck. */
export const WAITING_AGENT_REMOVAL_HOLD_MS = 250;

/** How long a drop of the background agent count to 0 waits before it is reported; a rise meanwhile cancels it. */
export const BACKGROUND_AGENTS_ZERO_HOLD_MS = 250;

type SubagentEndStatus = Extract<AgentEvent, { type: "subagent_end" }>["status"];

const TASK_SUBTYPES = new Set(["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"]);

/** Terminal notification statuses in the subagent_end vocabulary. */
const NOTIFICATION_STATUS = new Map<string, SubagentEndStatus>([
  ["completed", "completed"],
  ["failed", "error"],
  ["stopped", "cancelled"],
  ["killed", "cancelled"],
]);

export interface RecoveredClaudeAgentCard {
  toolCallId: string;
  turns: number;
  toolCalls: number;
}

interface TrackedTask {
  /** The call whose card shows this run: the Agent call, or the SendMessage call that resumed the agent. */
  toolCallId: string;
  agentType: string;
  description: string;
  startedAt: number;
  backgroundReported: boolean;
  omitted?: true;
  /**
   * The CLI's `run_id`: one per run of the agent, while the task_id stays the
   * same across SendMessage resumes. A late frame of an earlier run must not
   * land on the current one.
   */
  runId?: string;
  /** The Agent call that first started the agent: the child's own frames name it as their parent on every run. */
  agentCall: string;
  /** The CLI's tool_uses count is cumulative across runs of one agent; this run's card counts only its own. */
  baseToolUses: number;
  /**
   * Host time a resumed run started at. The CLI's duration_ms counts from the
   * agent's first start, idle time included, so a resumed run is timed here.
   */
  resumedAt?: number;
  /**
   * The CLI's `is_backgrounded`: the agent keeps running after its parent
   * turn. Absent counts as backgrounded, so an older CLI keeps the card live.
   * A later `task_updated` patch can move a foreground agent to the background.
   */
  backgrounded: boolean;
  /**
   * No owner turn carries this task's card: it outlived the turn that started
   * it, or it started outside one (between turns, or under a parent no turn
   * carries). Its events go to the detached sink, wherever its frames arrive.
   */
  detached: boolean;
  /** Distinct child `message.id`s seen: one per model response, however many frames it spans. */
  responses: Set<string>;
  /** Child tool_use ids already reported as activity. */
  toolUses: Set<string>;
  toolCalls: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** True for a frame that belongs to a subagent rather than to the parent's own turn. */
export function isClaudeSubagentFrame(frame: ClaudeStreamMessage): boolean {
  if (typeof frame.parent_tool_use_id === "string") return true;
  return frame.type === "system" && TASK_SUBTYPES.has((frame as { subtype?: string }).subtype ?? "");
}

/** An agent whose run ended while its own background command runs on: the fields its deck row needs. */
type WaitingAgent = { toolCallId: string; agentType: string; description: string; startedAt: number };
type BackgroundAgentsUpdate = { count: number; abandoned: boolean; settledAt?: number; waiting?: WaitingAgent[] };

export class ClaudeSubagentTasks {
  /** Live agent tasks keyed by the CLI's `task_id`; removed when the task settles. */
  private readonly tasks = new Map<string, TrackedTask>();
  private readonly recoveredCards = new Map<string, RecoveredClaudeAgentCard>();
  private readonly recoveredSettlements = new Set<string>();
  /** Reopenable cards, bounded by the census entries that remember their runs. */
  private readonly retiredCards = new Map<string, TrackedTask>();
  /**
   * Every agent task seen, kept after it settles: SendMessage can resume a
   * finished agent under the same task_id, and its new run still needs the
   * original Agent call (the child frames' parent) and the cumulative count.
   */
  private readonly history = new Map<string, { agentCall: string; toolUses: number; card: WaitingAgent }>();
  /** Immutable; only ever reassigned. */
  private census: AgentCensus = EMPTY_AGENT_CENSUS;
  /** The census's count after the last frame. */
  private lastCount = 0;
  /** The count last reported to `onBackgroundAgents`. */
  private publishedCount = 0;
  /** The waiting agents last reported to `onBackgroundAgents`. */
  private publishedWaiting: readonly WaitingAgent[] = [];
  /** The census's waiting agents after the last frame; the held removal reports what is left of them. */
  private waitingIds: readonly string[] = [];
  private waitingRemoval: ReturnType<typeof setTimeout> | undefined;
  /** A pending report of 0, started when the count dropped to it. */
  private zeroHold: ReturnType<typeof setTimeout> | undefined;
  /** When the count dropped to the 0 that is held; reported with it, since the report itself is late. */
  private zeroSince = 0;
  private disposed = false;

  /**
   * @param detach receives the events of a task no owner turn carries — one
   * that outlived its turn (`detachLive`) or was born detached — wherever its
   * frames arrive: between turns or inside a later owner turn, which must not
   * adopt a card that is not its own.
   */
  constructor(
    private readonly detach: (event: AgentEvent) => void = () => {},
    /** Receives the number of agents working in the background whenever it changes. */
    private readonly onBackgroundAgents: (update: BackgroundAgentsUpdate) => void = () => {},
  ) {}

  restorePendingAgentCards(cards: readonly RecoveredClaudeAgentCard[]): void {
    for (const card of cards) this.recoveredCards.set(card.toolCallId, card);
  }

  private recoveredRunKey(fields: Record<string, unknown>): string | undefined {
    const task = text(fields.task_id);
    const run = text(fields.run_id);
    return task && run ? JSON.stringify([task, run]) : undefined;
  }

  isRecoveredDuplicate(frame: ClaudeStreamMessage): boolean {
    const key = this.recoveredRunKey(frame as Record<string, unknown>);
    return key !== undefined && this.recoveredSettlements.has(key);
  }

  private recoveredCard(fields: Record<string, unknown>): RecoveredClaudeAgentCard | undefined {
    const call = text(fields.tool_use_id);
    if (!call || this.recoveredRunKey(fields) === undefined || !NOTIFICATION_STATUS.has(text(fields.status) ?? "")) return undefined;
    return this.recoveredCards.get(call);
  }

  /** Check before translating: translation consumes a terminal task. */
  knowsNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const fields = frame as Record<string, unknown>;
    return this.taskFor(fields, true) !== undefined || this.recoveredCard(fields) !== undefined;
  }

  /**
   * Feeds one frame; returns the subagent_* events it implies for the current
   * owner turn (usually none). Events of a detached task go to the detach sink
   * instead. Never throws on an unexpected shape.
   *
   * `detached`: the frame arrived outside an owner turn, so a task it starts
   * is born detached. The owner turn's translator leaves it unset.
   */
  onFrame(frame: ClaudeStreamMessage, options: { detached?: boolean } = {}): AgentEvent[] {
    const next = reduceAgentCensus(this.census, frame);
    const changed = next !== this.census;
    if (changed) {
      this.census = next;
      const agents = workingBackgroundAgents(next);
      this.countChanged(agents);
      // Rows to add go out before the card events (an agent that ended its run keeps a row across its card's end);
      // rows to drop are held, whichever way the card events reach the deck.
      this.publishWaiting(agents.waiting);
    }
    const { task, events } = this.translate(frame, options.detached === true);
    if (task?.detached === true) {
      for (const event of events) this.detach(event);
      events.length = 0;
    }
    if (changed) this.syncBackgroundCards(events);
    if (frame.type === "system" && frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks)) {
      this.settleOmittedCards(events);
    }
    return events;
  }

  private syncBackgroundCards(events: AgentEvent[]): void {
    for (const [id, task] of this.retiredCards) {
      const entry = this.census.get(id);
      if (entry?.kind === "agent" && (entry.retiredByOwner || task.omitted)) continue;
      this.retiredCards.delete(id);
      if (entry?.kind !== "agent" || entry.runId !== task.runId || entry.toolUseId !== task.toolCallId || !this.hasLiveBackgroundLineage(id)) continue;
      this.tasks.set(id, task);
      task.backgrounded = entry.backgrounded;
      task.backgroundReported = true;
      this.detach(this.startEvent(task, true));
    }
    for (const [id, task] of this.tasks) {
      if (task.backgroundReported || !this.hasLiveBackgroundLineage(id)) continue;
      task.backgroundReported = true;
      const start = this.startEvent(task);
      if (task.detached) this.detach(start);
      else events.push(start);
    }
  }

  private settleOmittedCards(events: AgentEvent[]): void {
    for (const [id, task] of this.tasks) {
      if (!task.backgroundReported || this.hasLiveBackgroundLineage(id)) continue;
      task.omitted = true;
      this.settle(id, task);
      if (this.census.has(id)) this.retiredCards.set(id, task);
      const end = this.endEvent(task, "cancelled", -1, "snapshot-omitted");
      if (task.detached) this.detach(end);
      else events.push(end);
    }
  }

  /** The counted agents that ended their run and wait on their own command, in census order, as the deck lists them. */
  private waitingAgents(ids: readonly string[]): WaitingAgent[] {
    const agents: WaitingAgent[] = [];
    for (const id of ids) {
      const task = this.tasks.get(id);
      const card = task === undefined ? this.history.get(id)?.card : { toolCallId: task.toolCallId, agentType: task.agentType, description: task.description, startedAt: task.startedAt };
      if (card !== undefined) agents.push(card);
    }
    return agents;
  }

  /**
   * Reports a non-zero count at once; a 0 only when it outlasts the hold, so
   * an agent restarted right after its command ends never reads as finished.
   * The count goes out with the waiting list last published; `publishWaiting`
   * changes the list afterwards.
   */
  private countChanged({ working, waiting }: { working: readonly string[]; waiting: readonly string[] }): void {
    const count = working.length + waiting.length;
    if (count === this.lastCount) return;
    this.lastCount = count;
    if (count === 0) {
      if (this.publishedCount === 0 || this.zeroHold !== undefined || this.disposed) return;
      this.zeroSince = Date.now();
      this.zeroHold = setTimeout(() => {
        this.zeroHold = undefined;
        this.publish(0, false, this.zeroSince);
      }, BACKGROUND_AGENTS_ZERO_HOLD_MS);
      this.zeroHold.unref?.();
      return;
    }
    this.cancelZeroHold();
    if (count !== this.publishedCount) this.publish(count, false, undefined, this.publishedWaiting);
  }

  /**
   * Reports the agents that wait on their own command: a new one at once, before the frame's card events, so a row is
   * there when its card's run ends; one that stopped waiting after `WAITING_AGENT_REMOVAL_HOLD_MS`, since its restart's
   * start event may still be on its way to the deck by another path. A list under a held 0 is not touched: the row
   * bridges the restart gap.
   */
  private publishWaiting(ids: readonly string[]): void {
    this.waitingIds = ids;
    if (this.lastCount === 0 || this.disposed) return;
    const next = this.waitingAgents(ids);
    const have = new Set(this.publishedWaiting.map((agent) => agent.toolCallId));
    const want = new Set(next.map((agent) => agent.toolCallId));
    const added = next.filter((agent) => !have.has(agent.toolCallId));
    if (added.length > 0) this.publish(this.lastCount, false, undefined, [...this.publishedWaiting, ...added]);
    if (this.publishedWaiting.some((agent) => !want.has(agent.toolCallId))) this.holdWaitingRemoval();
    else this.cancelWaitingRemoval();
  }

  private holdWaitingRemoval(): void {
    if (this.waitingRemoval !== undefined) return;
    this.waitingRemoval = setTimeout(() => {
      this.waitingRemoval = undefined;
      if (this.lastCount === 0 || this.disposed) return;
      const next = this.waitingAgents(this.waitingIds);
      if (JSON.stringify(next) !== JSON.stringify(this.publishedWaiting)) this.publish(this.lastCount, false, undefined, next);
    }, WAITING_AGENT_REMOVAL_HOLD_MS);
    this.waitingRemoval.unref?.();
  }

  private cancelWaitingRemoval(): void {
    if (this.waitingRemoval === undefined) return;
    clearTimeout(this.waitingRemoval);
    this.waitingRemoval = undefined;
  }

  private publish(count: number, abandoned: boolean, settledAt?: number, waiting: readonly WaitingAgent[] = []): void {
    this.publishedCount = count;
    this.publishedWaiting = waiting;
    if (count === 0) this.cancelWaitingRemoval();
    this.onBackgroundAgents({
      count, abandoned,
      ...(settledAt === undefined ? {} : { settledAt }),
      ...(waiting.length === 0 ? {} : { waiting: [...waiting] }),
    });
  }

  private cancelZeroHold(): void {
    if (this.zeroHold === undefined) return;
    clearTimeout(this.zeroHold);
    this.zeroHold = undefined;
  }

  /** The engine is gone: a pending report of 0 is dropped. */
  dispose(): void {
    this.disposed = true;
    this.cancelZeroHold();
    this.cancelWaitingRemoval();
  }

  /**
   * The owner turn ended. A background task still running reports through
   * the detach sink from now on. A foreground task still running was cut off
   * with its turn (a Stop): it settles as cancelled here, since its card
   * would otherwise read as dispatched to the background.
   */
  detachLive(): void {
    this.census = retireOwnerForeground(this.census);
    for (const [taskId, task] of this.tasks) {
      task.detached = true;
      if (task.backgrounded || this.census.get(taskId)?.running) continue;
      const entry = this.census.get(taskId);
      const retired = entry?.kind === "agent" && entry.retiredByOwner;
      if (retired) this.retiredCards.set(taskId, task);
      this.settle(taskId, task);
      this.detach(this.endEvent(task, "cancelled", -1, retired ? "owner-ended" : undefined));
    }
    for (const id of this.retiredCards.keys()) {
      if (!this.census.has(id)) this.retiredCards.delete(id);
    }
  }

  hasLiveBackgroundLineage(taskId: string): boolean {
    return hasLiveBackgroundLineage(this.census, taskId);
  }

  /**
   * Inside an owner turn, a child follows its tracked parent's routing. If
   * there is no parent card, only a settled parent in the census detaches it.
   */
  private bornDetached(fields: Record<string, unknown>, outsideTurn: boolean): boolean {
    if (outsideTurn) return true;
    const parentTaskId = text(fields.parent_task_id);
    if (parentTaskId === undefined) return false;
    const tracked = this.tasks.get(parentTaskId);
    if (tracked !== undefined) return tracked.detached;
    const parent = this.census.get(parentTaskId);
    return parent?.kind === "agent" && !parent.running;
  }

  /** Forgets a live task, keeping what a SendMessage resume of it needs. */
  private settle(taskId: string, task: TrackedTask): void {
    this.tasks.delete(taskId);
    this.history.delete(taskId);
    this.history.set(taskId, {
      agentCall: task.agentCall,
      toolUses: task.baseToolUses + task.toolCalls,
      card: { toolCallId: task.toolCallId, agentType: task.agentType, description: task.description, startedAt: task.startedAt },
    });
  }

  private translate(frame: ClaudeStreamMessage, outsideTurn: boolean): { task?: TrackedTask; events: AgentEvent[] } {
    if (typeof frame.parent_tool_use_id === "string") return this.onChildFrame(frame.parent_tool_use_id, frame);
    if (frame.type !== "system") return { events: [] };
    const fields = frame as Record<string, unknown>;
    switch (fields.subtype) {
      case "task_started":
        return this.onStarted(fields, outsideTurn);
      case "task_progress":
        return this.onProgress(fields);
      case "task_notification":
        return this.onNotification(fields);
      case "task_updated": {
        // A foreground agent moved to the background keeps running past its
        // turn. The rest of the patch restates what the frames around it
        // carry: a terminal one is always followed by the task_notification
        // that carries the final usage.
        const found = this.taskFor(fields);
        if (found !== undefined && record(fields.patch)?.is_backgrounded === true) found.task.backgrounded = true;
        return { events: [] };
      }
      default:
        // background_tasks_changed restates what the frames around it carry.
        return { events: [] };
    }
  }

  /**
   * A child's assistant frame: counts its model response and turns each new
   * tool_use into an activity row. A frame for a task not started yet is
   * dropped: on the wire task_started always precedes the child's frames.
   */
  private onChildFrame(toolCallId: string, frame: ClaudeStreamMessage): { task?: TrackedTask; events: AgentEvent[] } {
    if (frame.type !== "assistant") return { events: [] };
    const task = [...this.tasks.values()].find(candidate => candidate.agentCall === toolCallId);
    if (task === undefined) return { events: [] };
    const message = record(frame.message);
    const id = text(message?.id);
    if (id !== undefined) task.responses.add(id);
    const content = Array.isArray(message?.content) ? message.content : [];
    const events: AgentEvent[] = [];
    for (const block of content.map(record)) {
      const name = text(block?.name);
      const callId = text(block?.id);
      if (block?.type !== "tool_use" || name === undefined || callId === undefined || task.toolUses.has(callId)) continue;
      task.toolUses.add(callId);
      events.push({ type: "subagent_activity", toolCallId: task.toolCallId, toolName: name, summary: summarizeChildToolCall(name, block.input) });
    }
    return { task, events };
  }

  private onStarted(fields: Record<string, unknown>, outsideTurn: boolean): { task?: TrackedTask; events: AgentEvent[] } {
    const taskId = text(fields.task_id);
    const toolCallId = text(fields.tool_use_id);
    const taskType = text(fields.task_type);
    if (taskId === undefined || toolCallId === undefined) return { events: [] };
    this.recoveredCards.delete(toolCallId);
    if (taskType !== undefined && taskType !== "local_agent") return { events: [] };
    // A task_started for a task already running moves it to the new call; the
    // old card settles here, since no notification will ever name it again.
    const events: AgentEvent[] = [];
    const running = this.tasks.get(taskId);
    if (running !== undefined) {
      const end = this.endEvent(running, "completed", -1);
      if (running.detached) this.detach(end);
      else events.push(end);
      // The new run counts from the last cumulative count the old one saw.
      this.settle(taskId, running);
    }
    this.retiredCards.delete(taskId);
    const seen = this.history.get(taskId);
    const runId = text(fields.run_id);
    const agentCall = seen?.agentCall ?? toolCallId;
    const baseToolUses = seen?.toolUses ?? 0;
    this.history.delete(taskId);
    const task: TrackedTask = {
      toolCallId,
      agentType: text(fields.subagent_type) ?? "agent",
      description: text(fields.description) ?? "",
      startedAt: Date.now(),
      backgroundReported: this.hasLiveBackgroundLineage(taskId),
      ...(runId === undefined ? {} : { runId }),
      agentCall,
      baseToolUses,
      ...(seen === undefined ? {} : { resumedAt: Date.now() }),
      backgrounded: fields.is_backgrounded !== false,
      // An in-turn CLI restart intentionally follows the open owner turn's attachment rules.
      detached: this.bornDetached(fields, outsideTurn),
      responses: new Set(),
      toolUses: new Set(),
      toolCalls: 0,
    };
    this.tasks.set(taskId, task);
    return { task, events: [...events, this.startEvent(task)] };
  }

  private startEvent(task: TrackedTask, revived?: true): AgentEvent {
    return {
      type: "subagent_start", toolCallId: task.toolCallId, agentType: task.agentType, description: task.description,
      ...(task.backgroundReported ? { claudeBackground: { startedAt: task.startedAt, ...(revived ? { revived } : {}) } } : {}),
    };
  }

  private onProgress(fields: Record<string, unknown>): { task?: TrackedTask; events: AgentEvent[] } {
    const found = this.taskFor(fields);
    if (found === undefined) return { events: [] };
    const { task } = found;
    task.toolCalls = this.ownToolCalls(task, record(fields.usage)?.tool_uses);
    // `description` ("Reading src/a.ts") is prose that already carries a verb;
    // the activity rows come from the child's own tool_use blocks instead.
    const lastTool = text(fields.last_tool_name);
    return {
      task,
      events: [{
        type: "subagent_progress",
        toolCallId: task.toolCallId,
        turns: this.turns(task),
        toolCalls: task.toolCalls,
        ...(lastTool !== undefined ? { lastTool } : {}),
      }],
    };
  }

  private onNotification(fields: Record<string, unknown>): { task?: TrackedTask; events: AgentEvent[] } {
    const status = NOTIFICATION_STATUS.get(text(fields.status) ?? "");
    if (status === undefined) return { events: [] };
    const found = this.taskFor(fields, true);
    const usage = record(fields.usage);
    if (found === undefined) {
      const card = this.recoveredCard(fields);
      if (!card) return { events: [] };
      this.recoveredCards.delete(card.toolCallId);
      this.recoveredSettlements.add(this.recoveredRunKey(fields)!);
      this.detach({ type: "subagent_end", toolCallId: card.toolCallId, status, turns: card.turns,
        toolCalls: count(usage?.tool_uses) ?? card.toolCalls, durationMs: count(usage?.duration_ms) ?? -1 });
      return { events: [] };
    }
    const { taskId, task } = found;
    this.retiredCards.delete(taskId);
    task.toolCalls = this.ownToolCalls(task, usage?.tool_uses);
    this.settle(taskId, task);
    return {
      task,
      // -1 is the existing "duration unknown" marker (the card hides the time).
      events: [this.endEvent(
        task,
        status,
        task.resumedAt === undefined ? count(usage?.duration_ms) ?? -1 : Date.now() - task.resumedAt,
      )],
    };
  }

  private endEvent(task: TrackedTask, status: SubagentEndStatus, durationMs: number,
    claudeProvisional?: Extract<AgentEvent, { type: "subagent_end" }>["claudeProvisional"]): AgentEvent {
    return { type: "subagent_end", toolCallId: task.toolCallId, status, turns: this.turns(task), toolCalls: task.toolCalls, durationMs,
      ...(claudeProvisional ? { claudeProvisional } : {}) };
  }

  /** This run's own tool calls out of the CLI's cumulative count; an absent count keeps the last one. */
  private ownToolCalls(task: TrackedTask, cumulative: unknown): number {
    const total = count(cumulative);
    return total === undefined ? task.toolCalls : Math.max(0, total - task.baseToolUses);
  }

  /**
   * Settles every live task as cancelled — for when the CLI process that ran
   * them is gone (it exited, the transport was replaced, the engine was
   * disposed), so no task_notification will ever come and the cards would
   * otherwise stay running forever.
   */
  abandonAll(): AgentEvent[] {
    const events: AgentEvent[] = [];
    this.retiredCards.clear();
    for (const [taskId, task] of this.tasks) {
      events.push(this.endEvent(task, "cancelled", -1));
      this.settle(taskId, task);
    }
    // The real count before the reset: a pending zero-hold means the agents already finished and only the 0 is unreported,
    // so that is not an abandon and the tab may still raise its completion dot.
    const hadWork = this.lastCount > 0;
    this.census = EMPTY_AGENT_CENSUS;
    this.lastCount = 0;
    this.waitingIds = [];
    this.cancelZeroHold();
    this.cancelWaitingRemoval();
    if (this.publishedCount > 0) this.publish(0, hadWork);
    return events;
  }

  /**
   * The live run a lifecycle frame belongs to: same task_id, and the same
   * run_id when both carry one, else the same tool_use_id when the frame
   * names one. A frame of an earlier run of the task matches nothing.
   */
  private taskFor(fields: Record<string, unknown>, notification = false): { taskId: string; task: TrackedTask } | undefined {
    const taskId = text(fields.task_id);
    if (taskId === undefined) return undefined;
    const retired = this.retiredCards.get(taskId);
    const task = this.tasks.get(taskId) ?? (notification && retired?.omitted ? retired : undefined);
    if (task === undefined) return undefined;
    const runId = text(fields.run_id);
    if (runId !== undefined && task.runId !== undefined) return runId === task.runId ? { taskId, task } : undefined;
    const toolCallId = text(fields.tool_use_id);
    return toolCallId === undefined || toolCallId === task.toolCallId ? { taskId, task } : undefined;
  }

  /** A tool call implies at least one model response, even when its frame has not arrived yet. */
  private turns(task: TrackedTask): number {
    return Math.max(task.responses.size, task.toolCalls > 0 ? 1 : 0);
  }
}
