import type { AgentEvent } from "@anycode/core";
import type { ClaudeStreamMessage } from "./protocol.js";

type Task = Extract<AgentEvent, { type: "claude_background_task" }>;
type TaskIdentity = { toolCallId?: string; runId?: string };
type TerminalReport = { status: string; summary?: string };
type Run = TaskIdentity & {
  foreground?: true;
  /** A subagent started this task (`owned_by_subagent` on `task_started`), so the subagent's own report covers it. */
  subagentOwned?: true;
  parentTaskId?: string;
  terminal?: true;
  notified?: TerminalReport;
  retiredCommand?: Pick<Task, "kind" | "startedAt">;
  awaitingBash?: Task;
  commandStartedAt?: number;
};

const MAX_RECENT_SETTLEMENTS = 100;

/** The terminal status a CLI status word stands for, or undefined for a word that does not end a task. */
function terminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" ? "completed" : value === "failed" ? "failed" : value === "stopped" || value === "killed" ? "stopped" : undefined;
}

/** Tracks explicit native task lifecycle frames. Unknown task types are ignored. */
export class ClaudeNativeBackgroundTasks {
  private readonly running = new Map<string, Task>();
  private readonly current = new Map<string, Run>();
  /** Earlier runs awaiting a terminal notification have no eviction deadline. */
  private readonly outstanding = new Map<string, Run[]>();
  // Keep only the correlation keys from superseded, classified runs. Evicting
  // one could let its duplicate claim a newer run with no run_id.
  private readonly classifiedRuns = new Set<string>();
  private readonly classifiedReports = new Map<string, Set<string>>();
  /** Only recently settled commands need a payload for enrichment or late backgrounding. */
  private readonly recent = new Map<Run, Task>();
  /** Live foreground tools, including Agent. Their own notifications start no autonomous turn. */
  private readonly foreground = new Set<string>();

  /** A frame naming another run of a reused task id must not touch this run's state. */
  private matches(identity: TaskIdentity, f: Record<string, unknown>): boolean {
    return (identity.runId === undefined || typeof f.run_id !== "string" || f.run_id === identity.runId)
      && (identity.toolCallId === undefined || typeof f.tool_use_id !== "string" || f.tool_use_id === identity.toolCallId);
  }

  private learnIdentity(run: Run, frame: Record<string, unknown>): void {
    if (run.runId === undefined && typeof frame.run_id === "string" && frame.run_id) run.runId = frame.run_id;
    if (run.toolCallId === undefined && typeof frame.tool_use_id === "string" && frame.tool_use_id) run.toolCallId = frame.tool_use_id;
  }

  private rememberSettlement(task: Task, run: Run): void {
    this.running.delete(task.taskId);
    this.foreground.delete(task.taskId);
    if (task.kind === "bash" && !task.foreground) {
      run.awaitingBash = task;
      return;
    }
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

  private matchRun(frame: Record<string, unknown>): Run | "ambiguous" | undefined {
    if (typeof frame.task_id !== "string") return undefined;
    const current = this.current.get(frame.task_id);
    const candidates = [current, ...(this.outstanding.get(frame.task_id) ?? [])]
      .filter((run): run is Run => run !== undefined && this.matches(run, frame));
    return candidates.find(run => run.runId !== undefined && run.runId === frame.run_id)
      ?? (candidates.length > 1 ? "ambiguous" : candidates[0]);
  }

  private notificationRun(fields: Record<string, unknown>): Run | undefined {
    if (typeof fields.task_id !== "string" || this.wasClassified(fields.task_id, fields)) return undefined;
    const run = this.matchRun(fields);
    return run === "ambiguous" ? undefined : run;
  }

  isAmbiguousNotification(frame: ClaudeStreamMessage): boolean {
    return frame.type === "system" && frame.subtype === "task_notification" &&
      this.matchRun(frame as Record<string, unknown>) === "ambiguous";
  }

  isSupersededNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const fields = frame as Record<string, unknown>;
    const run = this.notificationRun(fields);
    return run !== undefined && typeof fields.task_id === "string" && run !== this.current.get(fields.task_id);
  }

  private rememberClassified(id: string, run: Run): void {
    if (run.runId !== undefined) this.classifiedRuns.add(JSON.stringify([id, run.runId]));
    if (!run.notified) return;
    let reports = this.classifiedReports.get(id);
    if (!reports) this.classifiedReports.set(id, reports = new Set());
    const { status, summary } = run.notified;
    reports.add(JSON.stringify([run.toolCallId, status, summary]));
    reports.add(JSON.stringify([undefined, status, summary]));
  }

  private wasClassified(id: string, fields: Record<string, unknown>): boolean {
    if (typeof fields.run_id === "string" && fields.run_id) {
      return this.classifiedRuns.has(JSON.stringify([id, fields.run_id]));
    }
    if (typeof fields.status !== "string" || !terminalStatus(fields.status)) return false;
    const callId = typeof fields.tool_use_id === "string" ? fields.tool_use_id : undefined;
    const summary = typeof fields.summary === "string" ? fields.summary : undefined;
    return this.classifiedReports.get(id)?.has(JSON.stringify([callId, fields.status, summary])) === true;
  }

  /**
   * True for a terminal notification after which the CLI starts NO turn of its own, so nothing may wait for one. Three kinds
   * (CLI 2.1.330 and 2.1.332 captures):
   * - a foreground task: it settles the running tool call itself (w0-20, w0-21);
   * - a task a subagent owns: the subagent's own report covers it, the main session gets no turn (w0-23, w0-24). The ownership
   *   stays with the run through a backgrounding patch;
   * - work that was stopped or killed: a command after an interrupt (w0-24), the agent itself (w0-25), or a main-session command
   *   the model stops with TaskStop (w0-28). Every captured stop gives no turn, so any stop is treated alike. Asked even for a run
   *   this tracker does not know: a stopped agent is a known task to the subagent census, not to this tracker.
   */
  takeTurnlessCompletion(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const fields = frame as Record<string, unknown>;
    const status = terminalStatus(fields.status);
    const stopped = status === "stopped";
    const run = this.notificationRun(fields);
    if (!run) return stopped;
    if (run.subagentOwned && status === undefined) return false;
    const turnless = run.foreground === true || run.subagentOwned === true;
    if (turnless && status !== undefined) {
      if (typeof frame.task_id === "string" && this.current.get(frame.task_id) === run) this.foreground.delete(frame.task_id);
      delete run.foreground;
      delete run.subagentOwned;
    }
    return turnless || stopped;
  }

  /** Transport loss does not establish whether the native command stopped. */
  abandonAll(): Task[] {
    for (const id of this.foreground) delete this.current.get(id)!.foreground;
    this.foreground.clear();
    for (const run of this.current.values()) delete run.subagentOwned;
    for (const runs of this.outstanding.values()) for (const run of runs) delete run.subagentOwned;
    this.outstanding.clear();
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
    if (frame.type !== "system" || frame.subtype !== "background_tasks_changed" || !Array.isArray(frame.tasks)) return [];
    const listed = new Set<string>();
    const changed: Task[] = [];
    for (const item of frame.tasks) {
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
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const fields = frame as Record<string, unknown>;
    const run = this.notificationRun(fields);
    return run !== undefined && !run.notified && (!run.terminal || terminalStatus(fields.status) !== undefined);
  }

  isDuplicateNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification" || typeof frame.task_id !== "string") return false;
    const fields = frame as Record<string, unknown>;
    const run = this.notificationRun(fields);
    return this.wasClassified(frame.task_id, fields) || run?.notified !== undefined ||
      (run?.terminal === true && terminalStatus(fields.status) === undefined);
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
      if (runId !== undefined && (this.wasClassified(id, f) || (previous?.notified && previous.runId === runId))) return undefined;
      if (previous?.notified) {
        this.rememberClassified(id, previous);
      } else if (previous && (previous.runId !== runId || previous.toolCallId !== toolCallId)) {
        delete previous.awaitingBash;
        this.outstanding.set(id, [previous, ...(this.outstanding.get(id) ?? [])]);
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
      const subagentOwned = f.owned_by_subagent === true;
      if (foreground || subagentOwned || (kind && toolCallId) || (agent && (runId || toolCallId))) {
        this.current.set(id, { runId, toolCallId, ...(foreground ? { foreground: true, parentTaskId } : {}), ...(subagentOwned ? { subagentOwned: true as const } : {}) });
      }
      if (!kind || !toolCallId) return undefined;
      // The task ID and start time also identify the command's persisted launch.
      const startedAt = Math.max(Date.now(), (previous?.commandStartedAt ?? -1) + 1);
      this.current.get(id)!.commandStartedAt = startedAt;
      const task: Task = { type: "claude_background_task", taskId: id, toolCallId, kind,
        description: typeof f.description === "string" ? f.description : "", startedAt, status: "running",
        ...(foreground ? { foreground: true as const } : {}) };
      this.running.set(id, task);
      return task;
    }
    const run = this.current.get(id);
    if (f.subtype === "task_notification") {
      const notified = this.notificationRun(f);
      const status = terminalStatus(f.status);
      if (!notified || notified.notified || !status || typeof f.status !== "string") return undefined;
      this.learnIdentity(notified, f);
      notified.notified = { status: f.status, summary: typeof f.summary === "string" ? f.summary : undefined };
      delete notified.retiredCommand;
      if (notified !== run) {
        const remaining = this.outstanding.get(id)?.filter(candidate => candidate !== notified) ?? [];
        if (remaining.length > 0) this.outstanding.set(id, remaining);
        else this.outstanding.delete(id);
        this.rememberClassified(id, notified);
        delete notified.awaitingBash;
        return undefined;
      }
      const old = this.running.get(id) ?? notified.awaitingBash ?? this.recent.get(notified);
      delete notified.awaitingBash;
      if (!old) return undefined;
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
    if (!run || (f.subtype !== "task_updated" && f.subtype !== "task_progress") ||
        this.wasClassified(id, f) || this.matchRun(f) !== run) return undefined;
    this.learnIdentity(run, f);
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
