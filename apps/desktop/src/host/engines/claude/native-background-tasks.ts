import type { AgentEvent } from "@anycode/core";
import type { ClaudeStreamMessage } from "./protocol.js";

type Task = Extract<AgentEvent, { type: "claude_background_task" }>;
type TaskIdentity = { toolCallId?: string; runId?: string };

const MAX_RECENT_SETTLEMENTS = 100;

/** The terminal status a CLI status word stands for, or undefined for a word that does not end a task. */
function terminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" ? "completed" : value === "failed" ? "failed" : value === "stopped" || value === "killed" ? "stopped" : undefined;
}

/** Tracks explicit native task lifecycle frames. Unknown task types are ignored. */
export class ClaudeNativeBackgroundTasks {
  private readonly running = new Map<string, { task: Task; runId?: string }>();
  /** Settled run identities remain available to correlate notifications even after their payload is evicted. */
  private readonly settled = new Map<string, TaskIdentity & { foreground?: true }>();
  /** Only tasks awaiting a notification need payloads for enrichment. */
  private readonly recent = new Map<string, Task>();
  /**
   * Tasks the CLI tracks for a FOREGROUND tool call (`is_backgrounded:false`),
   * of any task type: a long Bash command or a foreground Agent. CLI 2.1.330
   * emits their terminal notification BEFORE the owner's own tool_result and
   * starts no autonomous turn for it. An id leaves the live set when it
   * backgrounds, settles, or its owner turn ends — never on the tool_result,
   * whose position relative to the notification is not part of the contract.
   */
  private readonly foreground = new Map<string, TaskIdentity & { parentTaskId?: string }>();

  /** A frame naming another run of a reused task id must not touch this run's state. */
  private matches(identity: TaskIdentity, f: Record<string, unknown>): boolean {
    return (identity.runId === undefined || typeof f.run_id !== "string" || f.run_id === identity.runId)
      && (identity.toolCallId === undefined || typeof f.tool_use_id !== "string" || f.tool_use_id === identity.toolCallId);
  }

  private rememberSettlement(task: Task, runId: string | undefined, awaitingNotification: boolean): void {
    const id = task.taskId;
    this.running.delete(id);
    const foreground = this.foreground.delete(id) || this.settled.get(id)?.foreground;
    this.settled.set(id, { toolCallId: task.toolCallId, runId, ...(foreground ? { foreground: true } : {}) });
    this.recent.delete(id);
    if (awaitingNotification) this.recent.set(id, task);
    if (this.recent.size > MAX_RECENT_SETTLEMENTS) this.recent.delete(this.recent.keys().next().value!);
  }

  private retireForeground(id: string, runId: string | undefined, toolCallId: string | undefined): void {
    this.foreground.delete(id);
    this.settled.set(id, { runId, toolCallId, foreground: true });
  }

  /** The owner ended without terminal task frames; keep only what a late notification needs. */
  retireOwnerForeground(hasLiveBackgroundLineage: (taskId: string) => boolean): void {
    for (const [id, { runId, toolCallId, parentTaskId }] of this.foreground) {
      if (parentTaskId !== undefined && hasLiveBackgroundLineage(parentTaskId)) continue;
      this.retireForeground(id, runId, toolCallId);
      this.running.delete(id);
    }
  }

  private clearForeground(id: string, frame: Record<string, unknown>): boolean {
    const live = this.foreground.get(id);
    if (live !== undefined) return this.matches(live, frame) && this.foreground.delete(id);
    const settled = this.settled.get(id);
    if (!settled?.foreground || !this.matches(settled, frame)) return false;
    const { foreground: _foreground, ...identity } = settled;
    this.settled.set(id, identity);
    return true;
  }

  /**
   * True for the terminal notification of a foreground task: it settles the
   * running tool call itself and no autonomous turn follows it. Consumes the
   * id, so each notification is classified once.
   */
  takeForegroundCompletion(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const f = frame as Record<string, unknown>;
    const id = f.task_id;
    if (typeof id !== "string") return false;
    return this.clearForeground(id, f);
  }

  /** Transport loss does not establish whether the native command stopped. */
  abandonAll(): Task[] {
    this.foreground.clear();
    const changed: Task[] = [];
    for (const { task, runId } of this.running.values()) {
      const unknown: Task = { ...task, status: "unknown", abandoned: true, summary: "Claude connection ended; task status is unknown." };
      this.rememberSettlement(unknown, runId, true);
      changed.push(unknown);
    }
    return changed;
  }

  /**
   * `background_tasks_changed` lists the tasks the CLI still runs in the background. A background command it no longer lists has
   * ended, whether or not its own notification ever arrived: settle it as "unknown" (the outcome is not known), so it does not stay
   * running. Its notification, if it comes later, still fills in the outcome. Foreground tasks are never listed and are left alone,
   * and so are monitors: the captures show the snapshot listing commands and agents, and nothing shows it lists a monitor, so a
   * monitor missing from it proves nothing.
   */
  settleOmitted(frame: ClaudeStreamMessage): Task[] {
    if (frame.type !== "system" || frame.subtype !== "background_tasks_changed") return [];
    const listed = new Set<string>();
    const items = (frame as Record<string, unknown>).tasks;
    for (const item of Array.isArray(items) ? items : []) {
      const id = item && typeof item === "object" ? (item as Record<string, unknown>).task_id : undefined;
      if (typeof id === "string") listed.add(id);
    }
    const changed: Task[] = [];
    for (const [id, { task, runId }] of this.running) {
      if (task.kind !== "bash" || task.foreground === true || listed.has(id)) continue;
      const unknown: Task = { ...task, status: "unknown" };
      this.rememberSettlement(unknown, runId, true);
      changed.push(unknown);
    }
    return changed;
  }

  knowsNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const f = frame as Record<string, unknown>;
    if (typeof f.task_id !== "string") return false;
    const live = this.running.get(f.task_id);
    const identity = live ? { toolCallId: live.task.toolCallId, runId: live.runId } : this.settled.get(f.task_id);
    return identity !== undefined && this.matches(identity, f);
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
      if (f.is_backgrounded === false) this.foreground.set(id, { runId, toolCallId, parentTaskId });
      else this.foreground.delete(id);
      this.running.delete(id);
      this.settled.delete(id);
      this.recent.delete(id);
      const kind = f.task_type === "local_bash" ? "bash" : f.task_type === "monitor" || f.task_type === "local_monitor" ? "monitor" : undefined;
      if (!kind || !toolCallId) return undefined;
      const task: Task = { type: "claude_background_task", taskId: id, toolCallId, kind,
        description: typeof f.description === "string" ? f.description : "", startedAt: Date.now(), status: "running",
        ...(f.is_backgrounded === false ? { foreground: true as const } : {}) };
      this.running.set(id, { task, runId });
      return task;
    }
    const live = this.running.get(id);
    const current = live?.task;
    if (live && !this.matches({ runId: live.runId, toolCallId: live.task.toolCallId }, f)) return undefined;
    if (f.subtype === "task_updated") {
      const patch = f.patch && typeof f.patch === "object" ? f.patch as Record<string, unknown> : undefined;
      const ended = terminalStatus(patch?.status);
      if (ended !== undefined) {
        if (!current) {
          const foreground = this.foreground.get(id);
          if (foreground !== undefined && this.matches(foreground, f)) this.retireForeground(id, foreground.runId, foreground.toolCallId);
          return undefined;
        }
        const settled: Task = { ...current, status: ended };
        this.rememberSettlement(settled, live?.runId, true);
        return settled;
      }
      if (patch?.is_backgrounded !== true) return undefined;
      this.clearForeground(id, f);
      if (!current?.foreground) return undefined;
      // Moved to the background: from now on it is a background task for display.
      const { foreground: _foreground, ...moved } = current;
      this.running.set(id, { task: moved, runId: live?.runId });
      return moved;
    }
    if (f.subtype === "task_progress") {
      if (!current || typeof f.description !== "string" || f.description === current.description) return undefined;
      const task = { ...current, description: f.description };
      this.running.set(id, { task, runId: live?.runId });
      return task;
    }
    if (f.subtype !== "task_notification") return undefined;
    const settled = this.settled.get(id);
    const old = current ?? (settled && this.matches(settled, f) ? this.recent.get(id) : undefined);
    const status = terminalStatus(f.status);
    if (!old || !status) return undefined;
    const { abandoned: _abandoned, ...settling } = old;
    const task: Task = { ...settling, status,
      ...(typeof f.summary === "string" ? { summary: f.summary } : {}),
      ...(typeof f.output_file === "string" ? { outputFile: f.output_file } : {}) };
    if (old.status === "unknown" && typeof f.summary !== "string") delete task.summary;
    this.rememberSettlement(task, live?.runId ?? settled?.runId, false);
    return task;
  }
}
