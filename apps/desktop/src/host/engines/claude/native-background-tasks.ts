import type { AgentEvent } from "@anycode/core";
import type { ClaudeStreamMessage } from "./protocol.js";

type Task = Extract<AgentEvent, { type: "claude_background_task" }>;

/** The terminal status a CLI status word stands for, or undefined for a word that does not end a task. */
function terminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" ? "completed" : value === "failed" ? "failed" : value === "stopped" || value === "killed" ? "stopped" : undefined;
}

/** Tracks explicit native task lifecycle frames. Unknown task types are ignored. */
export class ClaudeNativeBackgroundTasks {
  private readonly tasks = new Map<string, Task>();
  private readonly runs = new Map<string, string>();
  /**
   * Tasks settled by a terminal `task_updated` patch or by a snapshot that stopped listing them, before their own
   * `task_notification`. The notification is what carries the summary and the output file, so it still enriches the record when
   * it comes; if it never comes, the task is no longer left "running".
   */
  private readonly settledEarly = new Set<string>();
  /**
   * Tasks the CLI tracks for a FOREGROUND tool call (`is_backgrounded:false`),
   * of any task type: a long Bash command or a foreground Agent. CLI 2.1.330
   * emits their terminal notification BEFORE the owner's own tool_result and
   * starts no autonomous turn for it. An id leaves the set only on a
   * `task_updated` patch that backgrounds it, on its own terminal
   * notification, or when observation ends — never on the tool_result, whose
   * position relative to the notification is not part of the contract.
   */
  private readonly foreground = new Map<string, string | undefined>();

  /** A frame naming another run of a reused task id must not touch this run's state. */
  private foregroundRunMatches(id: string, f: Record<string, unknown>): boolean {
    if (!this.foreground.has(id)) return false;
    const run = this.foreground.get(id);
    return run === undefined || typeof f.run_id !== "string" || f.run_id === run;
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
    return typeof id === "string" && this.foregroundRunMatches(id, f) && this.foreground.delete(id);
  }

  /** Transport loss does not establish whether the native command stopped. */
  abandonAll(): Task[] {
    this.foreground.clear();
    const changed: Task[] = [];
    for (const [id, task] of this.tasks) {
      if (task.status !== "running") continue;
      const unknown: Task = { ...task, status: "unknown", summary: "Claude connection ended; task status is unknown." };
      this.tasks.set(id, unknown);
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
    for (const [id, task] of this.tasks) {
      if (task.status !== "running" || task.kind !== "bash" || task.foreground === true || listed.has(id)) continue;
      const unknown: Task = { ...task, status: "unknown" };
      this.tasks.set(id, unknown);
      this.settledEarly.add(id);
      changed.push(unknown);
    }
    return changed;
  }

  knowsNotification(frame: ClaudeStreamMessage): boolean {
    if (frame.type !== "system" || frame.subtype !== "task_notification") return false;
    const f = frame as Record<string, unknown>;
    if (typeof f.task_id !== "string") return false;
    const task = this.tasks.get(f.task_id);
    if (!task || (typeof f.tool_use_id === "string" && f.tool_use_id !== task.toolCallId)) return false;
    const run = this.runs.get(f.task_id);
    return !(run && typeof f.run_id === "string" && run !== f.run_id);
  }

  onFrame(frame: ClaudeStreamMessage): Task | undefined {
    if (frame.type !== "system") return undefined;
    const f = frame as Record<string, unknown>;
    const id = typeof f.task_id === "string" && f.task_id ? f.task_id : undefined;
    if (!id) return undefined;
    if (f.subtype === "task_started") {
      if (f.is_backgrounded === false) this.foreground.set(id, typeof f.run_id === "string" && f.run_id ? f.run_id : undefined);
      else this.foreground.delete(id);
      const kind = f.task_type === "local_bash" ? "bash" : f.task_type === "monitor" || f.task_type === "local_monitor" ? "monitor" : undefined;
      if (!kind || typeof f.tool_use_id !== "string" || !f.tool_use_id) return undefined;
      const task: Task = { type: "claude_background_task", taskId: id, toolCallId: f.tool_use_id, kind,
        description: typeof f.description === "string" ? f.description : "", startedAt: Date.now(), status: "running",
        ...(f.is_backgrounded === false ? { foreground: true as const } : {}) };
      this.tasks.set(id, task);
      this.settledEarly.delete(id);
      if (typeof f.run_id === "string") this.runs.set(id, f.run_id);
      else this.runs.delete(id);
      return task;
    }
    if (f.subtype === "task_updated") {
      const patch = f.patch && typeof f.patch === "object" ? f.patch as Record<string, unknown> : undefined;
      const ended = terminalStatus(patch?.status);
      if (ended !== undefined) {
        const running = this.tasks.get(id);
        const known = this.runs.get(id);
        if (!running || running.status !== "running" || (known && typeof f.run_id === "string" && known !== f.run_id)) return undefined;
        const settled: Task = { ...running, status: ended };
        this.tasks.set(id, settled);
        this.settledEarly.add(id);
        return settled;
      }
      if (patch?.is_backgrounded !== true) return undefined;
      if (this.foregroundRunMatches(id, f)) this.foreground.delete(id);
      const current = this.tasks.get(id);
      const run = this.runs.get(id);
      if (!current?.foreground || current.status !== "running" || (run && typeof f.run_id === "string" && run !== f.run_id)) return undefined;
      // Moved to the background: from now on it is a background task for display.
      const { foreground: _foreground, ...moved } = current;
      this.tasks.set(id, moved);
      return moved;
    }
    const old = this.tasks.get(id);
    // A settled record still takes its own notification (an abandoned task, or one settled early), to learn its outcome and summary.
    const enrichable = f.subtype === "task_notification" && (old?.status === "unknown" || this.settledEarly.has(id));
    if (!old || (old.status !== "running" && !enrichable) || (typeof f.tool_use_id === "string" && f.tool_use_id !== old.toolCallId)) return undefined;
    const run = this.runs.get(id);
    if (run && typeof f.run_id === "string" && run !== f.run_id) return undefined;
    if (f.subtype === "task_progress") {
      if (typeof f.description !== "string" || f.description === old.description) return undefined;
      const task = { ...old, description: f.description };
      this.tasks.set(id, task);
      return task;
    }
    if (f.subtype !== "task_notification") return undefined;
    const status = terminalStatus(f.status);
    if (!status) return undefined;
    this.settledEarly.delete(id);
    const task: Task = { ...old, status,
      ...(typeof f.summary === "string" ? { summary: f.summary } : {}),
      ...(typeof f.output_file === "string" ? { outputFile: f.output_file } : {}) };
    if (old.status === "unknown" && typeof f.summary !== "string") delete task.summary;
    this.tasks.set(id, task);
    return task;
  }
}
