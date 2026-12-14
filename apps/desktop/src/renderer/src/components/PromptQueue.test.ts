/**
 * Pure-logic tests for PromptQueue's exported helpers (design
 * slice-P7.14-cut.md §4). Same rationale as GitPill.test.ts/GitDiffPane.test.ts:
 * no jsdom in this package's vitest config, so the component's JSX rendering
 * is exercised only by the (owner) live-Electron smoke — this file covers the
 * pure functions the component's JSX calls into.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deliveryChipTitle, queueImageBadge, shouldShowPromptQueue, systemReportBadge } from "./PromptQueue.js";

describe("queueImageBadge", () => {
  it("returns null when there are no images", () => {
    expect(queueImageBadge(0)).toBeNull();
  });

  it("formats a singular/plural count badge", () => {
    expect(queueImageBadge(1)).toBe("1 img");
    expect(queueImageBadge(2)).toBe("2 img");
    expect(queueImageBadge(8)).toBe("8 img");
  });
});

describe("shouldShowPromptQueue", () => {
  it("hides when the queue is empty and not paused", () => {
    expect(shouldShowPromptQueue(0, false)).toBe(false);
  });

  it("shows when the queue has items", () => {
    expect(shouldShowPromptQueue(1, false)).toBe(true);
  });

  it("shows when paused even with an empty queue (e.g. the head was restored then cleared by the user)", () => {
    expect(shouldShowPromptQueue(0, true)).toBe(true);
  });

  it("shows when both paused and non-empty", () => {
    expect(shouldShowPromptQueue(2, true)).toBe(true);
  });
});

describe("systemReportBadge", () => {
  it("is a short neutral note while pending", () => {
    const text = systemReportBadge("pending");
    expect(text).toBe("System report · delivered after this turn");
    expect(text).not.toContain("will not resend");
  });

  it("keeps the no-auto-resend warning for unknown and rejected", () => {
    for (const status of ["unknown", "rejected"]) {
      expect(systemReportBadge(status)).toContain("will not resend automatically");
    }
  });
});

describe("deliveryChipTitle", () => {
  it("carries the full message text and the full badge text", () => {
    const title = deliveryChipTitle("Background subagent X finished", "Waiting for host response", systemReportBadge("pending"), null);
    expect(title).toBe("Background subagent X finished\nWaiting for host response\nSystem report · delivered after this turn");
  });
});

describe("delivery status layout", () => {
  const tsx = readFileSync(new URL("./PromptQueue.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

  it("gives every delivery action the shared styled class and wraps status text as a badge", () => {
    for (const name of ["system-delivery-retry", "orchestration-delivery-restore", "orchestration-delivery-dismiss", "orchestration-delivery-reviewed"]) {
      expect(tsx).toContain(`className="prompt-queue-delivery-action ${name}"`);
    }
    expect(tsx).toContain('<span className="prompt-queue-badge">Reviewed; delivery remains unconfirmed.</span>');
  });

  it("keeps the delivery actions shrinkable and their labels wrappable inside the card", () => {
    // Chrome (pill shape, type scale) is the kit's; this layout rule is the
    // only prompt-queue rule left for the buttons.
    expect(css).toMatch(/\.prompt-queue-delivery-action\s*\{[^}]*flex:\s*0 1 auto/);
    expect(css).toMatch(/\.prompt-queue-delivery-action\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.prompt-queue-delivery-action\s*\{[^}]*white-space:\s*normal/);
  });

  it("keeps the queue editor's fixed geometry", () => {
    expect(css).toMatch(/\.prompt-queue-edit-textarea\s*\{[^}]*min-height:\s*4\.5rem/);
    expect(css).toMatch(/\.prompt-queue-edit-textarea\s*\{[^}]*max-height:\s*6rem/);
    expect(css).toMatch(/\.prompt-queue-edit-textarea\s*\{[^}]*resize:\s*none/);
  });
});
