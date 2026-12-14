// @vitest-environment jsdom
/**
 * NoticeStack over the kit Toast: one live region per item (the kit's own
 * role + matching aria-live — no second announcer around it), the notice's
 * dismiss name kept, tone → role unchanged, and unmount driven by the exit
 * keyframe's animation name.
 */
import { expect, it, vi } from "vitest";
import { byRole, click, createElement as h, mount } from "../ui/ui.test-utils.js";
import { NoticeStack } from "./NoticeToast.js";
import type { Toast } from "../toasts.js";

const item = (over: Partial<Toast> = {}): Toast => ({
  id: 1, kind: "compaction_end", text: "Compaction not applied", leaving: false, revision: 0, ...over,
});

const stack = (toasts: Toast[], onHide = () => {}, onExited = () => {}) =>
  mount(h(NoticeStack, { toasts, onHide, onExited, autoHideMs: 0 }));

it("renders the message through the kit Toast with a single live region", () => {
  const { container } = stack([item()]);
  const toast = container.querySelector(".notice-toast")!;
  expect(toast.classList.contains("ak-toast")).toBe(true);
  expect(toast.getAttribute("role")).toBe("status");
  expect(toast.getAttribute("aria-live")).toBe("polite");
  expect(container.querySelectorAll("[aria-live]")).toHaveLength(1);
  expect(toast.textContent).toBe("Compaction not applied");
  expect(byRole(container, "button", "Dismiss notice")).not.toBeNull();
});

it("keeps a refusal assertive and dismisses through onHide", () => {
  const onHide = vi.fn();
  const { container } = stack([item({ kind: "shell_error", text: "Could not resume" })], onHide);
  const toast = container.querySelector(".notice-toast")!;
  expect(toast.getAttribute("role")).toBe("alert");
  expect(toast.getAttribute("aria-live")).toBe("assertive");
  click(byRole(container, "button", "Dismiss notice"));
  expect(onHide).toHaveBeenCalledWith(1);
});

it("keeps the tone class and unmounts on the exit keyframe only", () => {
  const onExited = vi.fn();
  const { container } = stack([item({ kind: "turn_rejected", leaving: true })], () => {}, onExited);
  const toast = container.querySelector(".notice-toast")!;
  expect(toast.classList.contains("notice-toast-tone-warning")).toBe(true);
  expect(toast.classList.contains("notice-toast-leaving")).toBe(true);
  const end = (animationName: string) => {
    const event = new Event("animationend", { bubbles: true });
    Object.defineProperty(event, "animationName", { value: animationName });
    toast.dispatchEvent(event);
  };
  end("fade-slide-up");
  expect(onExited).not.toHaveBeenCalled();
  end("fade-out-down");
  expect(onExited).toHaveBeenCalledWith(1);
});
