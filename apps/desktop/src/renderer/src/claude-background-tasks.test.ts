import { describe, expect, it } from "vitest";
import { backgroundCardStatus, backgroundExitCode, badgeTaskCount, runningBackgroundTaskCount, formatTaskElapsed, outputFileFromResult, visibleBackgroundTasks, type ClaudeBackgroundTask } from "./claude-background-tasks.js";

const task = (extra: Partial<ClaudeBackgroundTask> = {}): ClaudeBackgroundTask => ({ type: "claude_background_task", taskId: "t", toolCallId: "call", kind: "bash", description: "", startedAt: 0, status: "running", ...extra });

describe("Claude background task linking", () => {
  it("hides foreground-tracked tasks from the list and the card link", () => {
    const fg = task({ taskId: "fg", toolCallId: "fg-call", foreground: true });
    expect(visibleBackgroundTasks([task(), fg]).map(item => item.taskId)).toEqual(["t"]);
  });
  it("maps task state to the card badge with the exit code", () => {
    expect(backgroundCardStatus(task())).toEqual({ label: "Running in background", tone: "running" });
    expect(backgroundCardStatus(task({ status: "completed", summary: 'Background command "sleep 5" completed (exit code 0)' }))).toEqual({ label: "Completed (exit 0)", tone: "success" });
    expect(backgroundCardStatus(task({ status: "failed", summary: 'Background command "x" failed with exit code 2' }))).toEqual({ label: "Failed (exit 2)", tone: "error" });
    expect(backgroundCardStatus(task({ status: "failed" }))).toEqual({ label: "Failed", tone: "error" });
    expect(backgroundCardStatus(task({ status: "stopped" })).label).toBe("Stopped");
    expect(backgroundCardStatus(task({ status: "unknown" })).tone).toBe("unknown");
    expect(backgroundExitCode("no code here")).toBeUndefined();
    expect(backgroundExitCode('Background command "make exit 3 check" completed (exit code 0)')).toBe(0);
    expect(backgroundExitCode('Background command "run" failed with exit code 144')).toBe(144);
    expect(backgroundExitCode('Background command "exit code 7 demo" was stopped')).toBeUndefined();
  });
  it("reads the output path from the launch result", () => {
    expect(outputFileFromResult("Command running in background with ID: b7c02s81d. Output is being written to: /tmp/claude-501/proj/sess/tasks/b7c02s81d.output")).toBe("/tmp/claude-501/proj/sess/tasks/b7c02s81d.output");
    expect(outputFileFromResult("Command running in background with ID: b7c02s81d. Output is being written to: /private/tmp/claude-501/p/s/tasks/b7c02s81d.output. You will be notified when it completes — do not poll or sleep.")).toBe("/private/tmp/claude-501/p/s/tasks/b7c02s81d.output");
    expect(outputFileFromResult("nothing")).toBeUndefined();
    expect(outputFileFromResult(null)).toBeUndefined();
  });
  it("formats elapsed time", () => {
    expect(formatTaskElapsed(0, 5000)).toBe("5s");
    expect(formatTaskElapsed(0, 125000)).toBe("2m 5s");
  });
});

describe("badgeTaskCount", () => {
  const claude = [task({ taskId: "a" }), task({ taskId: "b", status: "completed" }), task({ taskId: "fg", foreground: true })];
  const core = [{ status: "running" }, { status: "running" }, { status: "completed" }];

  it("counts the running, listed Claude commands on a Claude tab and nothing of core's list", () => {
    expect(runningBackgroundTaskCount(claude)).toBe(1);
    expect(badgeTaskCount("claude", claude, core)).toBe(1);
  });

  it("counts core's running tasks on a core tab and nothing of the Claude list", () => {
    expect(badgeTaskCount("core", claude, core)).toBe(2);
  });

  it("reads a store with no engine as core, so a Claude command left in its list never counts", () => {
    expect(badgeTaskCount(undefined, claude, core)).toBe(2);
    expect(badgeTaskCount(undefined, claude, [])).toBe(0);
  });

  it("counts nothing on an engine that has neither list", () => {
    expect(badgeTaskCount("codex", claude, core)).toBe(0);
  });
});
