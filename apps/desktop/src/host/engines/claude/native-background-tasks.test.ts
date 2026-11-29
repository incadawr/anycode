import { describe, expect, it, vi } from "vitest";
import { ClaudeNativeBackgroundTasks } from "./native-background-tasks.js";
import type { ClaudeStreamMessage } from "./protocol.js";
import { readFileSync } from "node:fs";

// Synthetic lifecycle frames: these do not assert the live CLI's Bash/Monitor wire shape.
const frame = (subtype: string, fields: Record<string, unknown>) => ({ type: "system", subtype, ...fields }) as ClaudeStreamMessage;

describe("native background task correlation", () => {
  it("settles only still-running tasks as unknown once observation is lost", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "a", tool_use_id: "ta", task_type: "local_bash" }));
    tasks.onFrame(frame("task_started", { task_id: "b", tool_use_id: "tb", task_type: "monitor" }));
    tasks.onFrame(frame("task_notification", { task_id: "a", tool_use_id: "ta", status: "completed" }));
    expect(tasks.abandonAll()).toMatchObject([{ taskId: "b", status: "unknown", abandoned: true, summary: "Claude connection ended; task status is unknown." }]);
    expect(tasks.abandonAll()).toEqual([]);
    const later = tasks.onFrame(frame("task_notification", { task_id: "b", tool_use_id: "tb", status: "completed" }));
    expect(later).toMatchObject({ taskId: "b", status: "completed" });
    expect(later).not.toHaveProperty("abandoned");
    expect(later?.summary).toBeUndefined();
  });
  it("records the real ordering of notification, distinct result, and the next permission request", () => {
    const lines = readFileSync(new URL("./contract/evidence/claude-2.1.326-notification-permission-summary.jsonl", import.meta.url), "utf8").trim().split("\n");
    const frames = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    const notification = frames.findIndex(frame => frame.subtype === "task_notification");
    const results = frames.map((frame, i) => frame.type === "result" ? i : -1).filter(i => i >= 0);
    const permission = frames.findIndex(frame => frame.type === "control_request" && frame.request === "can_use_tool" && frame.tool_name === "Bash");
    expect(results).toHaveLength(3);
    expect(frames[notification]).toMatchObject({ test_user_sent: true, status: "completed" });
    expect(frames[results[1]!]!.origin).toMatchObject({ kind: "task-notification" });
    expect(frames[results[2]!]!.origin).toBeUndefined();
    expect(results[0]!).toBeLessThan(notification);
    expect(notification).toBeLessThan(results[1]!);
    expect(results[1]!).toBeLessThan(permission);
    expect(permission).toBeLessThan(results[2]!);
    expect(frames.at(-1)).toMatchObject({ exit_code: 0, results: 3 });
  });
  it("projects the task ids and terminal result of a redacted live Bash capture", () => {
    // This is a field-only summary of the actual CLI 2.1.326 stream, not raw
    // assistant messages; use it only for lifecycle and origin assertions.
    const lines = readFileSync(new URL("./contract/evidence/claude-2.1.326-background-bash-summary.jsonl", import.meta.url), "utf8").trim().split("\n");
    const frames = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    const started = frames.find(frame => frame.subtype === "task_started")!;
    const notification = frames.find(frame => frame.subtype === "task_notification")!;
    const results = frames.filter(frame => frame.type === "result");
    expect(started.task_type).toBe("local_bash");
    expect(notification).toMatchObject({ task_id: started.task_id, tool_use_id: started.tool_use_id, status: "completed" });
    expect(results).toHaveLength(2);
    expect(results[0]?.origin).toBeUndefined();
    expect(results[1]?.origin).toMatchObject({ kind: "task-notification", producer: "session-task" });
    expect(frames.indexOf(results[0]!)).toBeLessThan(frames.indexOf(notification));
    expect(frames.indexOf(notification)).toBeLessThan(frames.indexOf(results[1]!));
    const tasks = new ClaudeNativeBackgroundTasks();
    expect(tasks.onFrame(started as ClaudeStreamMessage)).toMatchObject({ taskId: started.task_id, kind: "bash", status: "running" });
    expect(tasks.onFrame(notification as ClaudeStreamMessage)).toMatchObject({ taskId: started.task_id, status: "completed" });
  });
  it("tracks concurrent tasks by id and rejects mismatched or duplicate terminal frames", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    expect(tasks.onFrame(frame("task_started", { task_id: "a", tool_use_id: "ta", task_type: "local_bash", description: "build" }))).toMatchObject({ taskId: "a", kind: "bash", status: "running" });
    expect(tasks.onFrame(frame("task_started", { task_id: "b", tool_use_id: "tb", task_type: "monitor", description: "watch" }))).toMatchObject({ taskId: "b", kind: "monitor" });
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", tool_use_id: "tb", status: "completed" }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_progress", { task_id: "b", description: "waiting" }))).toMatchObject({ taskId: "b", description: "waiting" });
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", status: "completed", summary: "done", output_file: "/tmp/a.output" }))).toMatchObject({ taskId: "a", status: "completed", summary: "done" });
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", status: "failed" }))).toBeUndefined();
    expect(tasks.knowsNotification(frame("task_notification", { task_id: "a", tool_use_id: "ta", status: "completed" }))).toBe(false);
    expect(tasks.knowsNotification(frame("task_notification", { task_id: "a", tool_use_id: "tb", status: "completed" }))).toBe(false);
    expect(tasks.onFrame(frame("task_notification", { task_id: "b", status: "failed" }))).toMatchObject({ taskId: "b", status: "failed" });
  });
  it("tells a foreground task's completion from a backgrounded one, whatever the tool_result order (CLI 2.1.330)", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    // Foreground Bash: notification before its tool_result (live CLI order).
    tasks.onFrame(frame("task_started", { task_id: "fg", tool_use_id: "tfg", task_type: "local_bash", is_backgrounded: false }));
    const fgDone = frame("task_notification", { task_id: "fg", tool_use_id: "tfg", status: "completed" });
    tasks.onFrame(fgDone);
    expect(tasks.takeTurnlessCompletion(fgDone)).toBe(true);
    // Consumed: the same id is never classified twice, so the set cannot leak.
    expect(tasks.takeTurnlessCompletion(fgDone)).toBe(false);
    // Background Bash.
    tasks.onFrame(frame("task_started", { task_id: "bg", tool_use_id: "tbg", task_type: "local_bash", is_backgrounded: true }));
    const bgDone = frame("task_notification", { task_id: "bg", tool_use_id: "tbg", status: "completed" });
    tasks.onFrame(bgDone);
    expect(tasks.takeTurnlessCompletion(bgDone)).toBe(false);
    // Foreground Agent (w0-20): not a tracked task kind, still foreground.
    expect(tasks.onFrame(frame("task_started", { task_id: "agent", tool_use_id: "tagent", task_type: "local_agent", is_backgrounded: false }))).toBeUndefined();
    tasks.onFrame(frame("task_updated", { task_id: "agent", patch: { status: "completed" } }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "agent", tool_use_id: "tagent", status: "completed" }))).toBe(true);
    // Moved to the background by a task_updated patch: its completion starts a turn.
    tasks.onFrame(frame("task_started", { task_id: "moved", tool_use_id: "tmoved", task_type: "local_bash", is_backgrounded: false }));
    tasks.onFrame(frame("task_updated", { task_id: "moved", patch: { is_backgrounded: true } }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "moved", tool_use_id: "tmoved", status: "completed" }))).toBe(false);
    // Observation ending forgets every foreground id.
    tasks.onFrame(frame("task_started", { task_id: "lost", tool_use_id: "tlost", task_type: "local_bash", is_backgrounded: false }));
    tasks.abandonAll();
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "lost", tool_use_id: "tlost", status: "completed" }))).toBe(false);
  });
  it("a task owned by a subagent completes without a turn", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "own", run_id: "r", tool_use_id: "town", task_type: "local_bash", is_backgrounded: true, owned_by_subagent: true }));
    const done = frame("task_notification", { task_id: "own", run_id: "r", tool_use_id: "town", status: "completed" });
    expect(tasks.takeTurnlessCompletion(done)).toBe(true);
    expect(tasks.takeTurnlessCompletion(done)).toBe(false);
    // Any task type, and a restart of the id without the flag is the main session's again.
    tasks.onFrame(frame("task_started", { task_id: "a", tool_use_id: "ta", task_type: "local_agent", is_backgrounded: true, owned_by_subagent: true }));
    tasks.onFrame(frame("task_started", { task_id: "a", tool_use_id: "ta", task_type: "local_agent", is_backgrounded: true }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "a", tool_use_id: "ta", status: "completed" }))).toBe(false);
  });
  it("a stopped or killed task completes without a turn", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    for (const status of ["stopped", "killed"]) {
      tasks.onFrame(frame("task_started", { task_id: status, tool_use_id: `t${status}`, task_type: "local_bash", is_backgrounded: true }));
      expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: status, tool_use_id: `t${status}`, status }))).toBe(true);
    }
  });
  it("a stopped notification for a run this tracker never saw is turnless, a completed one is not", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "unknown", run_id: "r", status: "stopped" }))).toBe(true);
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "unknown", run_id: "r", status: "completed" }))).toBe(false);
  });
  it("ownership belongs to the run: an earlier owned run stays turnless after an unowned restart", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "t", run_id: "r1", tool_use_id: "t1", task_type: "local_agent", is_backgrounded: true, owned_by_subagent: true }));
    tasks.onFrame(frame("task_started", { task_id: "t", run_id: "r2", tool_use_id: "t2", task_type: "local_agent", is_backgrounded: true }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "t", run_id: "r1", tool_use_id: "t1", status: "completed" }))).toBe(true);
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "t", run_id: "r2", tool_use_id: "t2", status: "completed" }))).toBe(false);
  });
  it("a main-session background task that completes is not turnless", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "m", tool_use_id: "tm", task_type: "local_bash", is_backgrounded: true }));
    for (const status of ["completed", "failed"]) expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "m", tool_use_id: "tm", status }))).toBe(false);
  });
  it("ownership survives a backgrounding patch", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "o", run_id: "r", tool_use_id: "to", task_type: "local_bash", is_backgrounded: false, owned_by_subagent: true }));
    tasks.onFrame(frame("task_updated", { task_id: "o", run_id: "r", patch: { is_backgrounded: true } }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "o", run_id: "r", tool_use_id: "to", status: "completed" }))).toBe(true);
  });
  it("abandonAll forgets ownership", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "o", tool_use_id: "to", task_type: "local_bash", is_backgrounded: true, owned_by_subagent: true }));
    tasks.abandonAll();
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "o", tool_use_id: "to", status: "completed" }))).toBe(false);
  });
  it("flags foreground-tracked tasks and clears the flag when the CLI moves them to the background", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    expect(tasks.onFrame(frame("task_started", { task_id: "fg", run_id: "r", tool_use_id: "tfg", task_type: "local_bash", is_backgrounded: false }))).toMatchObject({ taskId: "fg", foreground: true });
    expect(tasks.onFrame(frame("task_updated", { task_id: "fg", run_id: "stale", patch: { is_backgrounded: true } }))).toBeUndefined();
    const moved = tasks.onFrame(frame("task_updated", { task_id: "fg", run_id: "r", patch: { is_backgrounded: true } }));
    expect(moved).toMatchObject({ taskId: "fg", status: "running" });
    expect(moved).not.toHaveProperty("foreground");
    expect(tasks.onFrame(frame("task_notification", { task_id: "fg", status: "completed" }))).not.toHaveProperty("foreground");
    expect(tasks.onFrame(frame("task_started", { task_id: "bg", tool_use_id: "tbg", task_type: "local_bash", is_backgrounded: true }))).not.toHaveProperty("foreground");
    // A late move patch after the task ended must not resurrect it as a background task.
    tasks.onFrame(frame("task_started", { task_id: "done", tool_use_id: "td", task_type: "local_bash", is_backgrounded: false }));
    tasks.onFrame(frame("task_notification", { task_id: "done", status: "completed" }));
    expect(tasks.onFrame(frame("task_updated", { task_id: "done", patch: { is_backgrounded: true } }))).toBeUndefined();
    // A foreground task's own terminal notification stays flagged so it never surfaces.
    tasks.onFrame(frame("task_started", { task_id: "fg2", tool_use_id: "t2", task_type: "local_bash", is_backgrounded: false }));
    expect(tasks.onFrame(frame("task_notification", { task_id: "fg2", status: "completed" }))).toMatchObject({ status: "completed", foreground: true });
  });
  it("keeps foreground ownership for both runs of a reused task ID", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    tasks.onFrame(frame("task_started", { task_id: "x", run_id: "r1", tool_use_id: "t1", task_type: "local_bash", is_backgrounded: false }));
    tasks.onFrame(frame("task_started", { task_id: "x", run_id: "r2", tool_use_id: "t2", task_type: "local_bash", is_backgrounded: false }));
    tasks.onFrame(frame("task_updated", { task_id: "x", run_id: "r1", patch: { is_backgrounded: true } }));
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "x", run_id: "r1", tool_use_id: "t1", status: "completed" }))).toBe(true);
    expect(tasks.takeTurnlessCompletion(frame("task_notification", { task_id: "x", run_id: "r2", tool_use_id: "t2", status: "completed" }))).toBe(true);
  });
  it("does not infer tasks from unrelated or incomplete frames", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    expect(tasks.onFrame(frame("task_started", { task_id: "x", tool_use_id: "t", task_type: "local_agent" }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_started", { task_id: "x", task_type: "local_bash" }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", { task_id: "x", status: "completed" }))).toBeUndefined();
  });
});

describe("native background tasks whose notification is lost", () => {
  const start = (tasks: ClaudeNativeBackgroundTasks, id = "a", extra: Record<string, unknown> = {}) =>
    tasks.onFrame(frame("task_started", { task_id: id, run_id: `run-${id}`, tool_use_id: `tool-${id}`, task_type: "local_bash", description: `job ${id}`, ...extra }));

  it.each(["before", "after"])("tracks a Bash moved to the background %s owner teardown", (timing) => {
    const tasks = new ClaudeNativeBackgroundTasks();
    const original = start(tasks, "a", { is_backgrounded: false })!;
    const move = frame("task_updated", { task_id: "a", run_id: "run-a", patch: { is_backgrounded: true } });
    if (timing === "after") tasks.retireOwnerForeground(() => false);
    const moved = tasks.onFrame(move);
    if (timing === "before") tasks.retireOwnerForeground(() => false);
    expect(moved).toMatchObject({ toolCallId: "tool-a", status: "running", description: original.description, startedAt: original.startedAt });
    expect(moved).not.toHaveProperty("foreground");
    const notification = frame("task_notification", { task_id: "a", run_id: "run-a", status: "completed" });
    expect(tasks.onFrame(notification)).toMatchObject({ status: "completed" });
    expect(tasks.takeTurnlessCompletion(notification)).toBe(false);
  });

  it("restores an owner-retired Bash after its enrichment payload has aged out", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    const original = start(tasks, "a", { is_backgrounded: false })!;
    tasks.retireOwnerForeground(() => false);
    for (let i = 0; i < 100; i += 1) {
      const id = `other-${i}`;
      start(tasks, id);
      tasks.onFrame(frame("task_updated", { task_id: id, patch: { status: "completed" } }));
    }
    expect(tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "run-a", patch: { is_backgrounded: true } })))
      .toMatchObject({ toolCallId: "tool-a", status: "running", startedAt: original.startedAt, kind: "bash" });
  });

  it("rejects a repeated notification for a superseded run", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "same", { run_id: "a", tool_use_id: "tool-a" });
    tasks.onFrame(frame("task_updated", { task_id: "same", run_id: "a", patch: { status: "completed" } }));
    start(tasks, "same", { run_id: "b", tool_use_id: "tool-b" });
    const older = frame("task_notification", { task_id: "same", run_id: "a", tool_use_id: "tool-a", status: "completed" });
    expect(tasks.knowsNotification(older)).toBe(true);
    expect(tasks.onFrame(older)).toBeUndefined();
    expect(tasks.knowsNotification(older)).toBe(false);
    expect(tasks.isDuplicateNotification(older)).toBe(true);
  });

  it("keeps outstanding notifications and classified identities across more than 100 reuses", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    const notify = (i: number) => frame("task_notification", { task_id: "same", run_id: `run-${i}`, tool_use_id: `tool-${i}`, status: "completed" });
    for (let i = 0; i <= 102; i += 1) {
      start(tasks, "same", { run_id: `run-${i}`, tool_use_id: `tool-${i}` });
      tasks.onFrame(frame("task_updated", { task_id: "same", run_id: `run-${i}`, patch: { status: "completed" } }));
    }
    expect(tasks.knowsNotification(notify(0))).toBe(true);
    for (let i = 1; i <= 101; i += 1) tasks.onFrame(notify(i));
    start(tasks, "same", { run_id: undefined, tool_use_id: "tool-1" });
    expect(tasks.isDuplicateNotification(notify(1))).toBe(true);
    expect(tasks.onFrame(notify(1))).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", { task_id: "same", run_id: "fresh", tool_use_id: "tool-1", status: "failed" })))
      .toMatchObject({ status: "failed" });
    expect(tasks.isDuplicateNotification(notify(2))).toBe(true);
    expect(tasks.knowsNotification(notify(102))).toBe(true);
    expect(tasks.knowsNotification(notify(0))).toBe(true);
    tasks.onFrame(notify(0));
    expect(tasks.isDuplicateNotification(notify(0))).toBe(true);
  });

  it.each(["old", undefined])("learns the old run ID from its terminal when the start names %s", startedRunId => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "same", { run_id: startedRunId, tool_use_id: "shared" });
    const old = frame("task_notification", { task_id: "same", run_id: "old", tool_use_id: "shared", status: "completed" });
    tasks.onFrame(old);
    start(tasks, "same", { run_id: undefined, tool_use_id: "shared" });
    expect(tasks.isDuplicateNotification(old)).toBe(true);
    expect(tasks.onFrame(old)).toBeUndefined();
    const current = frame("task_notification", { task_id: "same", run_id: "new", tool_use_id: "shared", status: "failed" });
    expect(tasks.knowsNotification(current)).toBe(true);
    expect(tasks.onFrame(current)).toMatchObject({ status: "failed" });
  });

  it("rejects matching idless replays and accepts different outcomes after call ID reuse", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    const ambiguous = frame("task_notification", { task_id: "same", tool_use_id: "shared", status: "completed" });
    start(tasks, "same", { run_id: undefined, tool_use_id: "shared" });
    expect(tasks.onFrame(ambiguous)).toMatchObject({ status: "completed" });
    start(tasks, "same", { run_id: undefined, tool_use_id: "shared" });
    expect(tasks.isDuplicateNotification(ambiguous)).toBe(true);
    expect(tasks.onFrame(ambiguous)).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", { ...ambiguous, status: "failed" })))
      .toMatchObject({ status: "failed" });
  });

  it("gives reused Bash launches distinct starts even in the same millisecond", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const tasks = new ClaudeNativeBackgroundTasks();
      const a = start(tasks, "same", { run_id: "a", tool_use_id: "shared" });
      const b = start(tasks, "same", { run_id: "b", tool_use_id: "shared" });
      expect(a).toMatchObject({ startedAt: 100 });
      expect(b).toMatchObject({ startedAt: 101 });
    } finally { clock.mockRestore(); }
  });

  it("learns a run ID from its terminal patch before the task and call are reused", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "same", { run_id: undefined, tool_use_id: "shared" });
    tasks.onFrame(frame("task_updated", { task_id: "same", run_id: "old", patch: { status: "completed" } }));
    start(tasks, "same", { run_id: undefined, tool_use_id: "shared" });
    const old = frame("task_notification", { task_id: "same", run_id: "old", tool_use_id: "shared", status: "completed" });
    expect(tasks.isSupersededNotification(old)).toBe(true);
    expect(tasks.onFrame(old)).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", {
      task_id: "same", run_id: "new", tool_use_id: "shared", status: "failed",
    }))).toMatchObject({ status: "failed" });
  });

  it.each([undefined, "old-call"])("keeps a classified terminal's call (%s) distinct from a new call", oldCall => {
    const tasks = new ClaudeNativeBackgroundTasks();
    const agent = frame("task_started", { task_id: "same", task_type: "local_agent", run_id: "old" });
    tasks.onFrame(agent);
    const old = frame("task_notification", { task_id: "same", run_id: "old", tool_use_id: oldCall, status: "completed" });
    tasks.onFrame(old);
    start(tasks, "same", { run_id: undefined, tool_use_id: "new-call" });
    if (oldCall) expect(tasks.isDuplicateNotification(frame("task_notification", { ...old, run_id: undefined }))).toBe(true);
    expect(tasks.onFrame(frame("task_notification", {
      task_id: "same", tool_use_id: "new-call", status: "completed",
    }))).toMatchObject({ toolCallId: "new-call", status: "completed" });
  });

  it("rejects Monitor events after a terminal patch and accepts the terminal notification", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "monitor", { task_type: "monitor" });
    tasks.onFrame(frame("task_updated", { task_id: "monitor", patch: { status: "completed" } }));
    const signal = frame("task_notification", { task_id: "monitor", status: "event" });
    expect(tasks.isDuplicateNotification(signal)).toBe(true);
    expect(tasks.knowsNotification(signal)).toBe(false);
    expect(tasks.onFrame(frame("task_notification", { task_id: "monitor", status: "completed" }))).toMatchObject({ status: "completed" });
  });

  it("leaves a Monitor run open after a per-event notification and accepts its terminal", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "monitor", { task_type: "monitor" });
    const signal = frame("task_notification", { task_id: "monitor", run_id: "run-monitor", status: "event" });
    expect(tasks.knowsNotification(signal)).toBe(true);
    expect(tasks.onFrame(signal)).toBeUndefined();
    expect(tasks.onFrame(frame("task_progress", { task_id: "monitor", description: "still watching" }))).toMatchObject({ status: "running" });
    const terminal = frame("task_notification", { task_id: "monitor", run_id: "run-monitor", status: "completed" });
    expect(tasks.isDuplicateNotification(terminal)).toBe(false);
    expect(tasks.knowsNotification(terminal)).toBe(true);
    expect(tasks.onFrame(terminal)).toMatchObject({ status: "completed" });
    expect(tasks.isDuplicateNotification(terminal)).toBe(true);
    expect(tasks.isDuplicateNotification(signal)).toBe(true);
    expect(tasks.knowsNotification(signal)).toBe(false);
  });

  it("still publishes late Bash outcomes after more than 100 other settlements", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "early-0", { is_backgrounded: false });
    tasks.retireOwnerForeground(() => false);
    tasks.onFrame(frame("task_updated", { task_id: "early-0", patch: { is_backgrounded: true } }));
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [] }))).toMatchObject([{ status: "unknown" }]);
    for (let i = 1; i <= 101; i += 1) {
      start(tasks, `early-${i}`);
      start(tasks, `monitor-${i}`, { task_type: "monitor" });
      tasks.onFrame(frame("task_updated", { task_id: `monitor-${i}`, patch: { status: "completed" } }));
    }
    const late = frame("task_notification", { task_id: "early-0", run_id: "run-early-0", tool_use_id: "tool-early-0", status: "completed" });
    expect(tasks.knowsNotification(late)).toBe(true);
    expect(tasks.onFrame(late)).toMatchObject({ status: "completed", toolCallId: "tool-early-0", kind: "bash" });
    start(tasks, "early-0", { run_id: "reused", tool_use_id: "new-call" });
    expect(tasks.knowsNotification(late)).toBe(false);
    expect(tasks.onFrame(late)).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", { task_id: "early-101", status: "completed", summary: "done" }))).toMatchObject({ summary: "done" });
  });

  it("drops outstanding superseded runs when the connection is abandoned", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "same", { run_id: "old" });
    start(tasks, "same", { run_id: "new" });
    const old = frame("task_notification", { task_id: "same", run_id: "old", status: "completed" });
    expect(tasks.knowsNotification(old)).toBe(true);
    tasks.abandonAll();
    expect(tasks.knowsNotification(old)).toBe(false);
  });

  it.each([{}, { run_id: "new-run" }])("ignores an old call's terminal patch after the task id is reused (%j)", (run) => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks);
    tasks.onFrame(frame("task_started", { task_id: "a", tool_use_id: "new-call", task_type: "local_bash", ...run }));
    expect(tasks.onFrame(frame("task_updated", { task_id: "a", tool_use_id: "tool-a", patch: { status: "completed" } }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", tool_use_id: "new-call", status: "failed" })))
      .toMatchObject({ toolCallId: "new-call", status: "failed" });
  });

  it("a terminal update patch settles the task, whatever status word it carries", () => {
    for (const [word, expected] of [["completed", "completed"], ["failed", "failed"], ["stopped", "stopped"], ["killed", "stopped"]] as const) {
      const tasks = new ClaudeNativeBackgroundTasks();
      start(tasks);
      expect(tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "run-a", patch: { status: word } }))).toMatchObject({ taskId: "a", status: expected });
    }
  });

  it("a patch that does not end the task, or belongs to another run, or names an unknown task, changes nothing", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks);
    expect(tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "run-a", patch: { status: "running" } }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "other-run", patch: { status: "completed" } }))).toBeUndefined();
    expect(tasks.onFrame(frame("task_updated", { task_id: "nope", patch: { status: "completed" } }))).toBeUndefined();
    expect(tasks.abandonAll()).toMatchObject([{ taskId: "a", status: "unknown" }]);
  });

  it("the notification that comes after the patch still carries the summary and the output file", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks);
    tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "run-a", patch: { status: "completed" } }));
    const enriched = tasks.onFrame(frame("task_notification", { task_id: "a", run_id: "run-a", tool_use_id: "tool-a", status: "completed", summary: "done (exit code 0)", output_file: "/tmp/out" }));
    expect(enriched).toMatchObject({ status: "completed", summary: "done (exit code 0)", outputFile: "/tmp/out" });
    // Once enriched it is done: a repeated notification is not taken again.
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", run_id: "run-a", tool_use_id: "tool-a", status: "completed", summary: "again" }))).toBeUndefined();
  });

  it("a restart of the task id forgets that it was settled early", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks);
    tasks.onFrame(frame("task_updated", { task_id: "a", run_id: "run-a", patch: { status: "completed" } }));
    start(tasks, "a", { run_id: "run-2", tool_use_id: "tool-2" });
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", run_id: "run-2", tool_use_id: "tool-2", status: "failed" }))).toMatchObject({ status: "failed" });
  });

  it("a snapshot that stops listing a background command settles it as unknown, and its notification then fills in the outcome", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "a");
    start(tasks, "b");
    const settled = tasks.settleOmitted(frame("background_tasks_changed", { tasks: [{ task_id: "b" }] }));
    expect(settled).toMatchObject([{ taskId: "a", status: "unknown" }]);
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [{ task_id: "b" }] }))).toEqual([]);
    expect(tasks.onFrame(frame("task_notification", { task_id: "a", run_id: "run-a", tool_use_id: "tool-a", status: "completed", summary: "done" }))).toMatchObject({ taskId: "a", status: "completed", summary: "done" });
  });

  it("ignores a snapshot without a tasks array", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks);
    expect(tasks.settleOmitted(frame("background_tasks_changed", {}))).toEqual([]);
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [] }))).toMatchObject([{ taskId: "a", status: "unknown" }]);
  });

  it("a snapshot does not settle a monitor: nothing shows that it lists monitors", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "m", { task_type: "monitor" });
    start(tasks, "b");
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [] }))).toMatchObject([{ taskId: "b", status: "unknown" }]);
    expect(tasks.onFrame(frame("task_progress", { task_id: "m", run_id: "run-m", tool_use_id: "tool-m", description: "still watching" }))).toMatchObject({ taskId: "m", status: "running", description: "still watching" });
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [] }))).toEqual([]);
  });

  it("a snapshot leaves foreground tasks alone, since it never lists them, and ignores other frames", () => {
    const tasks = new ClaudeNativeBackgroundTasks();
    start(tasks, "fg", { is_backgrounded: false });
    expect(tasks.settleOmitted(frame("background_tasks_changed", { tasks: [] }))).toEqual([]);
    expect(tasks.settleOmitted(frame("task_progress", { task_id: "fg" }))).toEqual([]);
    expect(tasks.settleOmitted({ type: "assistant", message: { role: "assistant", content: [] } } as unknown as ClaudeStreamMessage)).toEqual([]);
  });

  it("replaying the w0-23 capture without the command's own notification leaves no command running", () => {
    const lines = readFileSync(new URL("./contract/fixtures/w0-23-agent-restarted-by-own-task.jsonl", import.meta.url), "utf8").trim().split("\n");
    const frames = lines.map(line => JSON.parse(line) as ClaudeStreamMessage & Record<string, unknown>);
    const command = frames.find(item => item.subtype === "task_started" && item.task_type === "local_bash")!;
    const tasks = new ClaudeNativeBackgroundTasks();
    const last = new Map<string, string>();
    for (const item of frames) {
      if (item.subtype === "task_notification" && item.task_id === command.task_id) continue; // the notification that never arrives
      for (const task of [tasks.onFrame(item), ...tasks.settleOmitted(item)]) if (task) last.set(task.taskId, task.status);
    }
    expect(last.get(command.task_id as string)).toBeDefined();
    expect(last.get(command.task_id as string)).not.toBe("running");
  });
});
