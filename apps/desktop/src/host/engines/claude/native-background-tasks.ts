import type { AgentEvent } from "@anycode/core";
import type { ClaudeStreamMessage } from "./protocol.js";

type Task = Extract<AgentEvent, { type: "claude_background_task" }>;
type TaskIdentity = { toolCallId?: string; runId?: string };
type Run = TaskIdentity & {
  foreground?: true;
  parentTaskId?: string;
  terminal?: true;
  notified?: true;
  retiredCommand?: Pick<Task, "kind" | "startedAt">;
};

const MAX_RECENT_SETTLEMENTS = 100;

/** The terminal status a CLI status word stands for, or undefined for a word that does not end a task. */
function terminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" ? "completed" : value === "failed" ? "failed" : value === "stopped" || value === "killed" ? "stopped" : undefined;
}

/** Tracks explicit native task lifecycle frames. Unknown task types are ignored. */
export class ClaudeNativeBackgroundTasks {
  private readonly running = new Map<string, Task>();
  /** Latest run per task ID and earlier runs that still need notification correlation. */
  private readonly current = new Map<string, Run>();
  private readonly previous = new Map<string, Run[]>();
  /** Only recently settled commands need a payload for enrichment or late backgrounding. */
  private readonly recent = new Map<Run, Task>();
  /** Live foreground tools, including Agent. Their own notifications start no autonomous turn. */
  private readonly foreground = new Set<string>();

  /** A frame naming another run of a reused task id must not touch this run's state. */
  private matches(identity: TaskIdentity, f: Record<string, unknown>): boolean {
    return (identity.runId === undefined || typeof f.run_id !== "string" || f.run_id === identity.runId)
      && (identity.toolCallId === undefined || typeof f.tool_use_id !== "string" || f.tool_use_id === identity.toolCallId);
  }

  private rememberSettlement(task: Task, run: Run): void {
    this.running.delete(task.taskId);
    this.foreground.delete(task.taskId);
    this.recent.delete(run);
    this.recent.set(run, task);
    if (this.recent.size > MAX_RECENT_SETTLEMENTS) this.recent.delete(this.recent.keys().next().value!);
  }

  /** The owner ended without terminal frames. Keep identities for late notifications and a bounded set of command payloads. */
  retireOwnerForeground(hasLiveBackgroundLineage: (taskId: string) => boolean): Task[] {
    const retired: Task[] = [];
    for (const id of this.foreground) {
      const run = this.current.get(id)!;
      if (run.parentTaskId !== undefined && hasLiveBackgroundLineage(run.parentTaskId)) continue;
      this.foreground.delete(id);
      const task = this.running.get(id);
      if (task !== undefined) {
        run.retiredCommand = { kind: task.kind, startedAt: task.startedAt };
        const stopped: Task = { ...task, status: "stopped" };
        this.rememberSettlement(stopped, run);
        retired.push(stopped);
      }
    }
    return retired;
  }

  private background(id: string, run: Run): Task | undefined {
    if (run.foreground !== true || run.terminal || run.notified) return undefined;
    this.foreground.delete(id);
    delete run.foreground;
    const task = this.running.get(id) ?? (run.retiredCommand ? this.recent.get(run) : undefined);
    const command = task ?? run.retiredCommand;
    if (!command || !run.toolCallId) return undefined;
    const running: Task = { type: "claude_background_task", taskId: id, toolCallId: run.toolCallId, status: "running",
      kind: command.kind, startedAt: command.startedAt, description: task?.description ?? "" };
    delete run.retiredCommand;
    this.recent.delete(run);
    this.running.set(id, running);
    return running;
  }

  private notificationRun(frame: Record<string, unknown>): Run | undefined {
    if (typeof frame.task_id !== "string") return undefined;
    const current = this.current.get(frame.task_id);
    const matchesCurrent = current && this.matches(current, frame) ? current : undefined;
    const named = (run: Run) => (run.runId !== undefined && run.runId === frame.run_id)
      || (run.toolCallId !== undefined && run.toolCallId === frame.tool_use_id);
    if (matchesCurrent && named(matchesCurrent)) return matchesCurrent;
    return this.previous.get(frame.task_id)?.find(run => named(run) && this.matches(run, frame)) ?? matchesCurrent;
  }

  /** A foreground task's notification settles its tool call without starting an autonomous turn. */
  takeForegroundCompletion(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const run = this.notificationRun(frame as Record<string, unknown>);
    if (!run?.foreground) return false;
    if (typeof frame.task_id === "string" && this.current.get(frame.task_id) === run) this.foreground.delete(frame.task_id);
    delete run.foreground;
    return true;
  }

  /** Transport loss does not establish whether the native command stopped. */
  abandonAll(): Task[] {
    for (const id of this.foreground) delete this.current.get(id)!.foreground;
    this.foreground.clear();
    const changed: Task[] = [];
    for (const [id, task] of this.running) {
      const unknown: Task = { ...task, status: "unknown", abandoned: true, summary: "Claude connection ended; task status is unknown." };
      this.rememberSettlement(unknown, this.current.get(id)!);
      changed.push(unknown);
    }
    return changed;
  }

  /**
   * `background_tasks_changed` lists the tasks the CLI still runs in the background. A background command it no longer lists has
   * ended, whether or not its own notification ever arrived: settle it as "unknown" (the outcome is not known), so it does not stay
   * running. Its notification, if it comes later, still fills in the outcome. A listed foreground task has moved to the background.
   * An absent monitor is left alone: the captures only show the snapshot listing commands and agents.
   */
  settleOmitted(frame: ClaudeStreamMessage): Task[] {
    if (frame.type !== "system" || frame.subtype !== "background_tasks_changed") return [];
    const listed = new Set<string>();
    const changed: Task[] = [];
    const items = (frame as Record<string, unknown>).tasks;
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== "object") continue;
      const fields = item as Record<string, unknown>;
      const id = fields.task_id;
      if (typeof id !== "string") continue;
      const run = this.current.get(id);
      listed.add(id);
      if (run && this.matches(run, fields)) {
        const moved = this.background(id, run);
        if (moved) changed.push(moved);
      }
    }
    for (const [id, task] of this.running) {
      if (task.kind !== "bash" || task.foreground === true || listed.has(id)) continue;
      const unknown: Task = { ...task, status: "unknown" };
      this.rememberSettlement(unknown, this.current.get(id)!);
      changed.push(unknown);
    }
    return changed;
  }

  knowsNotification(frame: ClaudeStreamMessage): boolean {
    return frame.type === "system" && frame.subtype === "task_notification"
      && this.notificationRun(frame as Record<string, unknown>) !== undefined;
  }

  onFrame(frame: ClaudeStreamMessage): Task | undefined {
    if (frame.type !== "system") return undefined;
    const f = frame as Record<string, unknown>;
    const id = typeof f.task_id === "string" && f.task_id ? f.task_id : undefined;
    if (!id) return undefined;
    if (f.subtype === "task_started") {
      const runId = typeof f.run_id === "string" && f.run_id ? f.run_id : undefined;
      const toolCallId = typeof f.tool_use_id === "string" && f.tool_use_id ? f.tool_use_id : undefined;
      const parentTaskId = typeof f.parent_task_id === "string" ? f.parent_task_id : undefined;
      const previous = this.current.get(id);
      if (previous && !previous.notified && !this.running.has(id) && !this.foreground.has(id)
        && (previous.runId !== runId || previous.toolCallId !== toolCallId)) {
        this.previous.set(id, [previous, ...(this.previous.get(id) ?? [])]);
      }
      if (previous) {
        this.recent.delete(previous);
        delete previous.retiredCommand;
      }
      this.current.delete(id);
      this.running.delete(id);
      this.foreground.delete(id);
      const kind = f.task_type === "local_bash" ? "bash" : f.task_type === "monitor" || f.task_type === "local_monitor" ? "monitor" : undefined;
      const foreground = f.is_backgrounded === false;
      if (foreground) this.foreground.add(id);
      const agent = f.task_type === "local_agent" || f.task_type === undefined;
      if (foreground || (kind && toolCallId) || (agent && (runId || toolCallId))) {
        this.current.set(id, { runId, toolCallId, ...(foreground ? { foreground: true, parentTaskId } : {}) });
      }
      if (!kind || !toolCallId) return undefined;
      const task: Task = { type: "claude_background_task", taskId: id, toolCallId, kind,
        description: typeof f.description === "string" ? f.description : "", startedAt: Date.now(), status: "running",
        ...(foreground ? { foreground: true as const } : {}) };
      this.running.set(id, task);
      return task;
    }
    const run = this.current.get(id);
    if (f.subtype === "task_notification") {
      const notified = this.notificationRun(f);
      if (!notified) return undefined;
      notified.notified = true;
      delete notified.retiredCommand;
      if (notified !== run) {
        const pending = this.previous.get(id)!.filter(candidate => candidate !== notified);
        if (pending.length > 0) this.previous.set(id, pending);
        else this.previous.delete(id);
        return undefined;
      }
      const old = this.running.get(id) ?? this.recent.get(notified);
      const status = terminalStatus(f.status);
      if (!old || !status) return undefined;
      const { abandoned: _abandoned, ...settling } = old;
      const task: Task = { ...settling, status,
        ...(typeof f.summary === "string" ? { summary: f.summary } : {}),
        ...(typeof f.output_file === "string" ? { outputFile: f.output_file } : {}) };
      if (old.status === "unknown" && typeof f.summary !== "string") delete task.summary;
      this.running.delete(id);
      this.foreground.delete(id);
      this.recent.delete(notified);
      return task;
    }
    if (!run || !this.matches(run, f)) return undefined;
    const current = this.running.get(id);
    if (f.subtype === "task_updated") {
      const patch = f.patch && typeof f.patch === "object" ? f.patch as Record<string, unknown> : undefined;
      const ended = terminalStatus(patch?.status);
      if (ended !== undefined) {
        run.terminal = true;
        const task = current ?? (run.retiredCommand ? this.recent.get(run) : undefined);
        delete run.retiredCommand;
        this.foreground.delete(id);
        if (!task) return undefined;
        const settled: Task = { ...task, status: ended };
        this.rememberSettlement(settled, run);
        return settled;
      }
      return patch?.is_backgrounded === true ? this.background(id, run) : undefined;
    }
    if (f.subtype === "task_progress") {
      if (!current || typeof f.description !== "string" || f.description === current.description) return undefined;
      const task = { ...current, description: f.description };
      this.running.set(id, task);
      return task;
    }
    return undefined;
  }
}
