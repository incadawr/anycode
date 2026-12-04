// @vitest-environment jsdom
import { act, createElement, Fragment, useLayoutEffect, useState, type ReactElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useStore } from "zustand";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@anycode/core";
import { TabContext } from "../tab-context.js";
import { tabRegistry } from "../tab-registry.js";
import type { AnchorState, DeckRow } from "../running-deck.js";
import { createDesktopStore, type TranscriptBlock } from "../store.js";
import { replayStore } from "../replay.js";
import { ClaudeBackgroundTasks } from "./ClaudeBackgroundTasks.js";
import { RunningDeck } from "./RunningDeck.js";
import { RunningDeckHost, deckPlacement, resetFoldedDecks } from "./RunningDeckHost.js";
import { MessageList } from "./MessageList.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// MessageList renders TodoPanel on every render of its own: counting TodoPanel
// renders counts MessageList renders without touching MessageList.
const todoRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./TodoPanel.js", () => ({
  TodoPanel: () => {
    todoRenders.count += 1;
    return null;
  },
}));

const SPACING = { gap: 8, chipZone: 56, floorRows: 3, rowHeight: 44, defaultTop: 12, minWidth: 320 } as const;
const card = (left: number, right: number, bottom: number) => ({ left, right, bottom });

describe("deckPlacement", () => {
  it("keeps the default top and ends the rows beside the todo card when the card overlaps the deck horizontally", () => {
    // Deck 100..700, card from 500: the rows end at 492 (the card's left minus the gap), so 208px stay free on the right.
    const p = deckPlacement({ left: 100, width: 600 }, card(500, 760, 200), SPACING, 900);
    expect(p).toEqual({ top: "default", chipOnly: false, maxHeight: 900 - 12 - 56, insetRight: 208 });
  });

  it("needs minWidth beside the card for rows, and shows the chip only below it", () => {
    // Room beside the card is 500 - 8 - 172 = 320: exactly minWidth keeps the rows.
    expect(deckPlacement({ left: 172, width: 528 }, card(500, 760, 200), SPACING, 900)).toMatchObject({ top: "default", chipOnly: false, insetRight: 208 });
    // One pixel less: the chip only, still at the default top and still clear of the card.
    expect(deckPlacement({ left: 173, width: 527 }, card(500, 760, 200), SPACING, 900, { width: 90, height: 24 })).toEqual({ top: "default", chipOnly: true, maxHeight: 900 - 12 - 56, insetRight: 208 });
  });

  it("stays at the default top with no card, or a card beside the deck", () => {
    expect(deckPlacement({ left: 100, width: 600 }, null, SPACING, 900)).toEqual({ top: "default", chipOnly: false, maxHeight: 900 - 12 - 56, insetRight: 0 });
    expect(deckPlacement({ left: 100, width: 600 }, card(720, 980, 400), SPACING, 900).top).toBe("default");
    expect(deckPlacement({ left: 100, width: 600 }, card(700, 960, 400), SPACING, 900).top).toBe("default");
  });

  it("falls back to the chip alone at the default top in a short window with a tall card", () => {
    const p = deckPlacement({ left: 0, width: 600 }, card(300, 560, 400), SPACING, 520);
    expect(p.chipOnly).toBe(true);
    expect(p.top).toBe("default");
  });

  it("keeps the chip at the default top while it fits beside the todo card", () => {
    // Deck box 0..600, card from 300: a 120px chip ends at 120, clear of the card.
    const p = deckPlacement({ left: 0, width: 600 }, card(300, 560, 400), SPACING, 520, { width: 120, height: 24 });
    expect(p).toMatchObject({ chipOnly: true, top: "default" });
  });

  it("drops the chip below the todo card in a narrow pane where it would paint over the card", () => {
    // The pane is so narrow that the card (from 40) covers the start of the deck's box (from 16): a chip at the default top paints over its header.
    const p = deckPlacement({ left: 16, width: 280 }, card(40, 296, 400), SPACING, 520, { width: 90, height: 24 });
    expect(p).toEqual({ top: 408, chipOnly: true, maxHeight: 520 - 408 - 56, insetRight: 0 });
    // The chip is measured only once it has rendered, so the first pass has no box and keeps the default top.
    expect(deckPlacement({ left: 16, width: 280 }, card(40, 296, 400), SPACING, 520).top).toBe("default");
  });

  it("keeps the chip at the default top when dropping below the card would leave it no room above the jump-to-latest chip", () => {
    // Dropping the chip below the card puts it at 408 and needs its 24px plus the 56px chip zone above the list's bottom: 488.
    const clash = { left: 16, width: 280 } as const;
    expect(deckPlacement(clash, card(40, 296, 400), SPACING, 470, { width: 90, height: 24 })).toMatchObject({ chipOnly: true, top: "default" });
    // Exactly enough room drops it; one pixel less keeps it at the default top.
    expect(deckPlacement(clash, card(40, 296, 400), SPACING, 488, { width: 90, height: 24 }).top).toBe(408);
    expect(deckPlacement(clash, card(40, 296, 400), SPACING, 487, { width: 90, height: 24 }).top).toBe("default");
  });

  it("moves the chip only when its own right edge reaches the card", () => {
    // Chip from 16: a 284px chip ends at 300, exactly where the card starts.
    expect(deckPlacement({ left: 16, width: 340 }, card(300, 560, 400), SPACING, 520, { width: 284, height: 24 }).top).toBe("default");
    expect(deckPlacement({ left: 16, width: 340 }, card(300, 560, 400), SPACING, 520, { width: 285, height: 24 }).top).toBe(408);
  });

  it("computes maxHeight from the list height, the default top and the chip zone", () => {
    // Deck 0..600, card from 400: 392px beside the card.
    expect(deckPlacement({ left: 0, width: 600 }, card(400, 660, 100), SPACING, 700).maxHeight).toBe(700 - 12 - 56);
    // exactly the floor (3 rows) is enough room
    expect(deckPlacement({ left: 0, width: 600 }, card(400, 660, 100), SPACING, 12 + 56 + 132).chipOnly).toBe(false);
    expect(deckPlacement({ left: 0, width: 600 }, card(400, 660, 100), SPACING, 12 + 56 + 131).chipOnly).toBe(true);
  });

  it("is a pure function of its inputs (no oscillation)", () => {
    const args = [{ left: 0, width: 600 }, card(300, 560, 150), SPACING, 800] as const;
    const first = deckPlacement(...args);
    expect(deckPlacement(...args)).toEqual(first);
    expect(deckPlacement(...args)).toEqual(first);
  });
});

let roots: Root[] = [];

beforeEach(() => {
  todoRenders.count = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  resetFoldedDecks();
  roots.forEach(r => act(() => r.unmount()));
  roots = [];
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mountInto(el: ReactElement, host: HTMLElement = document.body) {
  const container = document.createElement("div");
  container.tabIndex = -1;
  host.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(el));
  return { container, root, rerender: (next: ReactElement) => act(() => root.render(next)) };
}

const row = (id: string, over: Partial<DeckRow> = {}): DeckRow => ({
  key: `task:${id}`, kind: "task", toolCallId: id, title: `run ${id}`, typeLabel: "Bash", startedAt: 1_000, detail: undefined, ...over,
});

interface DeckArgs {
  rows: readonly DeckRow[];
  blockIds?: ReadonlyMap<string, string>;
  onJump?: (id: string) => void;
  anchors?: ReadonlyMap<string, AnchorState>;
  chipOnly?: boolean;
}

/** RunningDeck with its collapse flag held in a tiny stateful parent, like the host does. */
function Deck(props: DeckArgs) {
  const [collapsed, setCollapsed] = useState(false);
  return createElement(RunningDeck, {
    rows: props.rows,
    anchors: props.anchors ?? new Map(),
    blockIdForToolCall: id => props.blockIds?.get(id),
    elapsedNow: 61_000,
    onJumpToBlock: props.onJump ?? (() => undefined),
    collapsed,
    onCollapsedChange: setCollapsed,
    chipOnly: props.chipOnly,
  });
}

const deck = (args: DeckArgs) => createElement(Deck, args);
const region = () => document.querySelector<HTMLElement>('[role="region"]');
const rowButtons = () => [...document.querySelectorAll<HTMLButtonElement>(".ak-runningstack__row")];
const labels = () => rowButtons().map(b => b.getAttribute("aria-label"));
const byText = (text: string) => [...document.querySelectorAll<HTMLElement>("button, span")].find(el => el.textContent?.trim() === text);
const keyDown = (target: Element, key: string) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const focus = (el: HTMLElement) => act(() => el.focus());
const outside = () => {
  const b = document.createElement("button");
  document.body.append(b);
  return b;
};

describe("RunningDeck", () => {
  it("renders nothing with zero rows", () => {
    const { container } = mountInto(deck({ rows: [] }));
    expect(container.innerHTML).toBe("");
  });

  it("is a labelled region that can take programmatic focus, without aria-live", () => {
    mountInto(deck({ rows: [row("a")] }));
    expect(region()?.getAttribute("aria-label")).toBe("Running");
    expect(region()?.tabIndex).toBe(-1);
    expect(document.querySelector("[aria-live]")).toBeNull();
  });

  it("names each row by kind, description and state, without meta or elapsed", () => {
    mountInto(deck({ rows: [row("a", { detail: "3 tools" })] }));
    const [button] = rowButtons();
    expect(button!.tagName).toBe("BUTTON");
    expect(button!.getAttribute("aria-label")).toBe("Bash: run a, running");
    expect(button!.textContent).toContain("1m 0s");
  });

  it("shows three rows and a +N running chip when collapsed", () => {
    mountInto(deck({ rows: ["a", "b", "c", "d", "e"].map(id => row(id)) }));
    expect(rowButtons()).toHaveLength(3);
    expect(byText("+2 running")).toBeDefined();
  });

  it("folds into one N running chip and reopens on click", () => {
    mountInto(deck({ rows: ["a", "b", "c", "d"].map(id => row(id)) }));
    const collapse = document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!;
    focus(collapse);
    act(() => collapse.click());
    expect(rowButtons()).toHaveLength(0);
    const chip = document.querySelector<HTMLButtonElement>(".ak-runningstack__chip")!;
    expect(chip.textContent).toContain("4 running");
    expect(document.activeElement).toBe(chip);
    act(() => chip.click());
    expect(rowButtons().length).toBeGreaterThan(0);
  });

  it("opens on focus within and mounts every row", () => {
    mountInto(deck({ rows: ["a", "b", "c", "d", "e"].map(id => row(id)) }));
    focus(rowButtons()[0]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    expect(rowButtons()).toHaveLength(5);
    expect(byText("+2 running")).toBeUndefined();
  });

  it("closes on Escape, consumes it, and stays closed until focus leaves", () => {
    mountInto(deck({ rows: ["a", "b", "c", "d"].map(id => row(id)) }));
    focus(rowButtons()[0]!);
    const first = keyDown(document.activeElement!, "Escape");
    expect(first.defaultPrevented).toBe(true);
    expect(region()!.hasAttribute("data-open")).toBe(false);
    focus(rowButtons()[1]!);
    expect(region()!.hasAttribute("data-open")).toBe(false);
    const second = keyDown(document.activeElement!, "Escape");
    expect(second.defaultPrevented).toBe(false);
    focus(outside());
    focus(rowButtons()[0]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
  });

  it("does not consume Escape while closed", () => {
    mountInto(deck({ rows: [row("a")] }));
    expect(keyDown(region()!, "Escape").defaultPrevented).toBe(false);
  });

  it("jumps to the resolved block on click; a card-less row does nothing", () => {
    const onJump = vi.fn();
    mountInto(deck({ rows: [row("a", { startedAt: 2_000 }), row("b")], blockIds: new Map([["a", "block-a"]]), onJump }));
    const [withCard, cardless] = rowButtons();
    expect(withCard!.textContent).toContain("↑ jump");
    expect(cardless!.textContent).not.toContain("↑ jump");
    act(() => withCard!.click());
    expect(onJump).toHaveBeenCalledWith("block-a");
    act(() => cardless!.click());
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it("freezes the rendered rows while the pointer is on the stack and applies changes when it leaves", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 }), row("c", { startedAt: 1 })];
    const { rerender } = mountInto(deck({ rows }));
    const first = rowButtons()[0]!;
    over(first);
    rerender(deck({ rows: rows.slice(0, 2) }));
    expect(labels()).toContain("Bash: run c, running");
    act(() => { first.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
    expect(labels()).not.toContain("Bash: run c, running");
  });

  it("drops a row whose work ended at once when only keyboard focus has the deck open", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 }), row("c", { startedAt: 1 })];
    const { rerender } = mountInto(deck({ rows }));
    focus(rowButtons()[0]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    rerender(deck({ rows: rows.slice(0, 2) }));
    expect(labels()).not.toContain("Bash: run c, running");
    expect(labels()).toEqual(["Bash: run a, running", "Bash: run b, running"]);
  });

  it("does not bring a finished row back when the pointer arrives while keyboard focus holds the deck open", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 }), row("c", { startedAt: 1 })];
    const { rerender } = mountInto(deck({ rows }));
    focus(rowButtons()[0]!);
    rerender(deck({ rows: rows.slice(0, 2) }));
    over(rowButtons()[0]!);
    expect(labels()).not.toContain("Bash: run c, running");
  });

  it("shows a row added while keyboard focus holds the deck open", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 })];
    const { rerender } = mountInto(deck({ rows }));
    focus(rowButtons()[0]!);
    rerender(deck({ rows: [...rows, row("c", { startedAt: 1 })] }));
    expect(labels()).toContain("Bash: run c, running");
  });

  it("still jumps from a row that finished while the pointer holds the list frozen, because its card is still there", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 }), row("c", { startedAt: 1 })];
    const blockIds = new Map(rows.map(r => [r.toolCallId!, `block-${r.toolCallId}`]));
    const onJump = vi.fn();
    const { rerender } = mountInto(deck({ rows, blockIds, onJump }));
    over(rowButtons()[0]!);
    rerender(deck({ rows: rows.slice(0, 2), blockIds, onJump }));
    expect(labels()).toContain("Bash: run c, running, jump to its card");
    act(() => rowButtons()[2]!.click());
    expect(onJump).toHaveBeenCalledWith("block-c");
  });

  it("moves focus from an unmounting row to the next row, never to body", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 }), row("c", { startedAt: 1 })];
    const { rerender } = mountInto(deck({ rows }));
    focus(rowButtons()[1]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    rerender(deck({ rows: [rows[0]!, rows[2]!] }));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Bash: run c, running");
  });

  it("moves focus to the collapse control when the last row unmounts", () => {
    const rows = [row("a", { startedAt: 3 }), row("b", { startedAt: 2 })];
    const { rerender } = mountInto(deck({ rows }));
    focus(rowButtons()[1]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    rerender(deck({ rows: [rows[0]!] }));
    expect(document.activeElement?.classList.contains("ak-runningstack__fold")).toBe(true);
  });

  it.each(["before", "after"])("keeps Hide focused when a new task arrives %s Escape", (arrival) => {
    const onJump = vi.fn();
    const rows = [row("a"), row("b")];
    const next = [row("c", { startedAt: 2_000 }), ...rows];
    const blockIds = new Map(next.map(r => [r.toolCallId!, `block-${r.toolCallId}`]));
    const { rerender } = mountInto(deck({ rows, blockIds, onJump }));
    const hide = document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!;
    focus(rowButtons()[0]!);
    over(rowButtons()[0]!);
    const addTask = () => rerender(deck({ rows: next, blockIds, onJump }));
    if (arrival === "before") addTask();
    keyDown(document.activeElement!, "Escape");
    if (arrival === "after") addTask();
    expect(region()!.hasAttribute("data-open")).toBe(false);
    expect(rowButtons()[0]?.getAttribute("aria-label")).toContain("run c");
    expect(document.activeElement).toBe(hide);
    expect(hide.tabIndex).toBe(0);
    act(() => (document.activeElement as HTMLButtonElement).click());
    expect(onJump).not.toHaveBeenCalled();
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
  });

  it("hands focus to the focusable ancestor when the whole deck unmounts", () => {
    const { container, rerender } = mountInto(deck({ rows: [row("a")] }));
    focus(rowButtons()[0]!);
    keyDown(document.activeElement!, "Escape");
    rerender(deck({ rows: [] }));
    expect(document.activeElement).toBe(container);
  });

  it("clears a pending expanded-row collapse on unmount", () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { root } = mountInto(deck({ rows: [row("a", { detail: "x" }), row("b")] }));
    const [a] = rowButtons();
    act(() => { a!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body })); });
    act(() => { a!.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: region() })); });
    // Leaving the row armed the delayed collapse; unmounting must disarm it.
    expect(vi.getTimerCount()).toBe(1);
    act(() => root.unmount());
    roots = roots.filter(r => r !== root);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => act(() => { vi.advanceTimersByTime(200); })).not.toThrow();
    expect(errors).not.toHaveBeenCalled();
  });
});

// ── final-wave interaction guards ──

const over = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body })); });
const five = () => ["a", "b", "c", "d", "e"].map(id => row(id));

describe("RunningDeck pointer, focus and a11y guards", () => {
  it("opens from the row stack only: the foot never opens or moves the deck", () => {
    mountInto(deck({ rows: five() }));
    const hide = document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!;
    over(hide);
    expect(region()!.hasAttribute("data-open")).toBe(false);
    over(rowButtons()[0]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    over(hide);
    expect(region()!.hasAttribute("data-open")).toBe(true);
  });

  it("does not open the deck when Hide takes focus (a press would otherwise move it)", () => {
    mountInto(deck({ rows: five() }));
    focus(document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!);
    expect(region()!.hasAttribute("data-open")).toBe(false);
    expect(rowButtons()).toHaveLength(3);
  });

  it("does not focus the region when its background is pressed, but leaves controls alone", () => {
    // Rows with a card to jump to are controls; a row without one is not, and a press on it must not take focus either.
    mountInto(deck({ rows: five(), blockIds: new Map(five().map(r => [r.toolCallId!, `block-${r.toolCallId}`])) }));
    const down = (el: Element) => { const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true }); act(() => { el.dispatchEvent(e); }); return e.defaultPrevented; };
    expect(down(region()!)).toBe(true);
    expect(down(document.querySelector(".ak-runningstack__foot")!)).toBe(true);
    expect(down(rowButtons()[0]!)).toBe(false);
    expect(down(document.querySelector(".ak-runningstack__fold")!)).toBe(false);
  });

  it("leaves focus on a live element when the chip is clicked, even if the browser blurs the removed chip", () => {
    mountInto(deck({ rows: five() }));
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    const chip = document.querySelector<HTMLButtonElement>(".ak-runningstack__chip")!;
    focus(chip);
    const remove = Node.prototype.removeChild;
    vi.spyOn(Node.prototype, "removeChild").mockImplementation(function (this: Node, child: Node) {
      if (child === chip || (child instanceof Element && child.contains(chip))) {
        act(() => { chip.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null })); });
      }
      return remove.call(this, child) as never;
    } as never);
    act(() => chip.click());
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(document.querySelector(".ak-runningstack__fold"));
    expect(region()!.hasAttribute("data-open")).toBe(false);
  });

  it("keeps peek rows out of the tab order while closed, including after Escape", () => {
    mountInto(deck({ rows: five() }));
    expect(rowButtons().map(b => b.tabIndex)).toEqual([0, -1, -1]);
    focus(rowButtons()[0]!);
    expect(rowButtons().every(b => b.tabIndex === 0)).toBe(true);
    keyDown(document.activeElement!, "Escape");
    expect(rowButtons().map(b => b.tabIndex)).toEqual([0, -1, -1]);
  });

  it("names jumpable rows by their affordance and disables rows without a card", () => {
    const ids = new Map([["a", "block-a"]]);
    mountInto(deck({ rows: [row("a", { detail: "turn 2 · 3 tools" }), row("b")], blockIds: ids }));
    const [a, b] = rowButtons();
    expect(a!.getAttribute("aria-label")).toBe("Bash: run a, running, jump to its card");
    expect(a!.hasAttribute("aria-disabled")).toBe(false);
    expect(document.getElementById(a!.getAttribute("aria-describedby")!)!.textContent).toBe("turn 2 · 3 tools");
    expect(b!.getAttribute("aria-label")).toBe("Bash: run b, running");
    expect(b!.getAttribute("aria-disabled")).toBe("true");
  });

  it("contains overscroll only while the open stack overflows", () => {
    const sh = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(500);
    const ch = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    mountInto(deck({ rows: five() }));
    const stack = () => document.querySelector<HTMLElement>(".ak-runningstack__stack")!;
    expect(stack().hasAttribute("data-scrollable")).toBe(false);
    focus(rowButtons()[0]!);
    expect(stack().hasAttribute("data-scrollable")).toBe(true);
    sh.mockReturnValue(100);
    keyDown(document.activeElement!, "Escape");
    focus(rowButtons()[0]!);
    ch.mockReturnValue(100);
    act(() => { rowButtons()[0]!.blur(); });
    focus(rowButtons()[0]!);
    expect(stack().hasAttribute("data-scrollable")).toBe(false);
  });

  it("makes the chip-only chip a real button that jumps to the first card", () => {
    const jumps: string[] = [];
    mountInto(deck({ rows: [row("a")], blockIds: new Map([["a", "block-a"]]), onJump: id => jumps.push(id), chipOnly: true }));
    expect(region()!.hasAttribute("data-chip-only")).toBe(true);
    const chip = document.querySelector<HTMLButtonElement>(".ak-runningstack__chip-only")!;
    expect(chip.tagName).toBe("BUTTON");
    expect(chip.getAttribute("aria-label")).toBe("1 running: run a, jump to its card");
    act(() => chip.click());
    expect(jumps).toEqual(["block-a"]);
  });

  it("keeps focus on the visible chip-only button when the stack is unfolded in chip-only mode", () => {
    const Chipped = () => {
      const [collapsed, setCollapsed] = useState(true);
      return createElement(RunningDeck, {
        rows: five(), anchors: new Map(), blockIdForToolCall: () => undefined, elapsedNow: 61_000, onJumpToBlock: () => undefined,
        collapsed, onCollapsedChange: setCollapsed, chipOnly: true,
      });
    };
    mountInto(createElement(Chipped));
    const folded = document.querySelector<HTMLButtonElement>(".ak-runningstack__chip")!;
    focus(folded);
    act(() => folded.click());
    // The rows and the fold control are not rendered in this mode: the chip-only button is the one control left to hold focus.
    expect(document.activeElement).toBe(document.querySelector(".ak-runningstack__chip-only"));
  });

  it("does not take Escape from a combobox whose popup is open, with only the pointer on the deck", () => {
    mountInto(deck({ rows: five() }));
    over(rowButtons()[0]!);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    const input = document.createElement("textarea");
    input.setAttribute("aria-haspopup", "listbox");
    input.setAttribute("aria-controls", "slash-menu-list");
    const list = document.createElement("div");
    list.id = "slash-menu-list";
    list.setAttribute("role", "listbox");
    document.body.append(input, list);
    focus(input);
    // The slash menu is open: Escape is the menu's, not the deck's.
    expect(keyDown(input, "Escape").defaultPrevented).toBe(false);
    expect(region()!.hasAttribute("data-open")).toBe(true);
    // The menu is gone: the control keeps its attributes but names nothing, so the deck takes the key again.
    list.remove();
    expect(keyDown(input, "Escape").defaultPrevented).toBe(true);
    expect(region()!.hasAttribute("data-open")).toBe(false);
  });

  it("takes Escape from a control whose popup is closed but still mounted, because aria-expanded says so", () => {
    mountInto(deck({ rows: five() }));
    over(rowButtons()[0]!);
    const input = document.createElement("button");
    input.setAttribute("aria-haspopup", "menu");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", "kept-menu");
    const menu = document.createElement("div");
    menu.id = "kept-menu";
    document.body.append(input, menu);
    focus(input);
    expect(keyDown(input, "Escape").defaultPrevented).toBe(true);
    expect(region()!.hasAttribute("data-open")).toBe(false);
  });

  it("orders nearest-above first in the rendered rows", () => {
    const rows = [row("far"), row("near")];
    const anchors = new Map([["task:far", { hasCard: true, live: true, above: true, distance: -900 }], ["task:near", { hasCard: true, live: true, above: true, distance: -30 }]]);
    mountInto(deck({ rows, anchors }));
    expect(labels()).toEqual(["Bash: run near, running", "Bash: run far, running"]);
  });
});

// ── host ──

const task = (id: string, startedAt = 1_000) => ({ type: "claude_background_task" as const, taskId: id, toolCallId: id, kind: "bash" as const, description: `job ${id}`, startedAt, status: "running" as const });

function storeWith(ids: readonly string[]) {
  const store = createDesktopStore();
  store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: ids.map((id, i) => task(id, 1_000 + i)) } as never);
  return store;
}

function hostIn(tabId: string, store: ReturnType<typeof createDesktopStore>, listRef: RefObject<HTMLElement | null>) {
  return createElement(TabContext.Provider, { value: { tabId, store } },
    createElement(RunningDeckHost, { listRef, blocks: [] as TranscriptBlock[], onJumpToBlock: () => undefined }));
}

describe("RunningDeckHost", () => {
  it("keeps the collapse flag per tab", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const listRef = { current: list };
    const a = storeWith(["a1"]);
    const b = storeWith(["b1"]);
    const { rerender } = mountInto(hostIn("A", a, listRef), list);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    rerender(hostIn("B", b, listRef));
    expect(document.querySelector(".ak-runningstack__chip")).toBeNull();
    expect(rowButtons()).toHaveLength(1);
    rerender(hostIn("A", a, listRef));
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
  });

  it("keeps the folded flag when the tab's list is remounted (key={tabId})", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = storeWith(["a1", "a2"]);
    const first = mountInto(hostIn("A", store, { current: list }), list);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    act(() => first.root.unmount());
    roots = roots.filter(r => r !== first.root);
    document.body.replaceChildren(list);
    mountInto(hostIn("A", store, { current: list }), list);
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    expect(rowButtons()).toHaveLength(0);
  });

  it("forgets the folded flag once the tab has no rows, so the next batch of work starts open", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = storeWith(["a1"]);
    mountInto(hostIn("A", store, { current: list }), list);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    act(() => store.setState({ claudeBackgroundTasks: [] } as never));
    expect(region()).toBeNull();
    act(() => store.setState({ claudeBackgroundTasks: [task("b1", 2_000)] } as never));
    expect(document.querySelector(".ak-runningstack__chip")).toBeNull();
    expect(rowButtons()).toHaveLength(1);
  });

  it("stays folded on a tab remount after its tasks changed while it was mounted", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = storeWith(["a"]);
    const listRef = { current: list };
    const host = (id: string, next: typeof store) => createElement(Fragment, { key: id }, hostIn(id, next, listRef));
    const { rerender } = mountInto(host("A", store), list);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    act(() => store.setState({ claudeBackgroundTasks: [task("a"), task("b")] }));
    act(() => store.setState({ claudeBackgroundTasks: [task("b")] }));
    expect(document.querySelector(".ak-runningstack__chip")?.textContent).toBe("1 running");
    rerender(host("B", storeWith(["other"])));
    rerender(host("A", store));
    expect(document.querySelector(".ak-runningstack__chip")?.textContent).toBe("1 running");
    expect(rowButtons()).toHaveLength(0);
  });

  it("does not look the transcript up again on a text flush or a new block while a task has no description", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description: "" }] } as never);
    // `input` is read only by the title lookup, so its read count is the number of times the transcript was searched.
    let inputReads = 0;
    const call = { kind: "tool_call", id: "x", toolCallId: "x", toolName: "Bash", status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as Record<string, unknown>;
    Object.defineProperty(call, "input", { get: () => { inputReads += 1; return { command: "npm test" }; } });
    const text = (n: number) => ({ kind: "assistant_text", id: `t${n}`, text: "x".repeat(n) }) as unknown as TranscriptBlock;
    const host = (blocks: TranscriptBlock[]) => createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined }));
    const { rerender } = mountInto(host([call as unknown as TranscriptBlock]), list);
    expect(labels()).toEqual(["Bash: npm test, running, jump to its card"]);
    const reads = inputReads;
    // Streaming text: the tool call is the same, the blocks array is new each time.
    for (let n = 1; n <= 5; n += 1) {
      rerender(host([call as unknown as TranscriptBlock, text(n)]));
    }
    expect(inputReads).toBe(reads);
    expect(labels()).toEqual(["Bash: npm test, running, jump to its card"]);
    // The title is looked up once per task: a new block does not read it again.
    rerender(host([call as unknown as TranscriptBlock, text(5), { ...(call as object), id: "y", toolCallId: "y" } as unknown as TranscriptBlock]));
    expect(inputReads).toBe(reads);
  });

  it("reads no transcript block on a text flush when the only untitled task has finished", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description: "", status: "completed" }] } as never);
    let kindReads = 0;
    const text = (n: number) => {
      const block = { id: `t${n}`, text: "x" } as Record<string, unknown>;
      Object.defineProperty(block, "kind", { get: () => { kindReads += 1; return "assistant_text"; } });
      return block as unknown as TranscriptBlock;
    };
    const history = Array.from({ length: 2_000 }, (_, i) => text(i));
    const host = (blocks: TranscriptBlock[]) => createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined }));
    const { rerender } = mountInto(host(history), list);
    kindReads = 0;
    for (let n = 0; n < 5; n += 1) {
      rerender(host([...history, text(2_000 + n)]));
    }
    expect(kindReads).toBe(0);
    expect(region()).toBeNull();
  });

  it("does not search the transcript again on each render for a task whose call is missing", () => {
    // A replacement blocks array needs one shared index, regardless of whether a task needs its title from it.
    const flushReads = (description: string) => {
      const list = document.createElement("div");
      document.body.append(list);
      const store = createDesktopStore();
      store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description }] } as never);
      let kindReads = 0;
      const text = (n: number) => {
        const block = { id: `t${n}`, text: "x" } as Record<string, unknown>;
        Object.defineProperty(block, "kind", { get: () => { kindReads += 1; return "assistant_text"; } });
        return block as unknown as TranscriptBlock;
      };
      const history = Array.from({ length: 500 }, (_, i) => text(i));
      const host = (blocks: TranscriptBlock[]) => createElement(TabContext.Provider, { value: { tabId: "t", store } },
        createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined }));
      const { rerender } = mountInto(host(history), list);
      kindReads = 0;
      // Same length and same tail id each time: streaming text grows the last block.
      for (let n = 0; n < 5; n += 1) {
        rerender(host([...history.slice(0, -1), text(history.length - 1)]));
      }
      return kindReads;
    };
    const titled = flushReads("job x");
    expect(flushReads("")).toBe(titled);
  });

  it("still titles a task that appears later from a call already in the transcript, while another task's call is missing", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("y"), description: "" }] } as never);
    const call = { kind: "tool_call", id: "z", toolCallId: "z", toolName: "Bash", input: { command: "npm test" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as unknown as TranscriptBlock;
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [call], onJumpToBlock: () => undefined })), list);
    act(() => store.setState({ claudeBackgroundTasks: [{ ...task("y"), description: "" }, { ...task("z"), description: "" }] } as never));
    expect(labels().some(label => label?.includes("npm test"))).toBe(true);
  });

  it("titles a call that replaces an interior block with the same transcript length and tail id", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description: "" }] } as never);
    const text = (id: string) => ({ kind: "assistant_text", id, text: "x" }) as unknown as TranscriptBlock;
    const call = { kind: "tool_call", id: "x", toolCallId: "x", toolName: "Bash", input: { command: "npm test" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as unknown as TranscriptBlock;
    const host = (blocks: TranscriptBlock[]) => createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined }));
    const head = text("a");
    const tail = text("tail");
    const { rerender } = mountInto(host([head, text("b"), tail]), list);
    expect(labels()).toEqual(["Bash: Background task, running"]);
    rerender(host([head, call, tail]));
    expect(labels()).toEqual(["Bash: npm test, running, jump to its card"]);
  });

  it("uses the new command title when a task id is reused under a different tool call", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    const run = { ...task("t"), toolCallId: "old", description: "" };
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [run] } as never);
    const blocks = ["old", "new"].map(id => ({ kind: "tool_call", id, toolCallId: id, toolName: "Bash", input: { command: `run ${id}` }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null })) as TranscriptBlock[];
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined })), list);
    expect(labels()).toEqual(["Bash: run old, running, jump to its card"]);
    act(() => store.setState({ claudeBackgroundTasks: [{ ...run, toolCallId: "new" }] }));
    expect(labels()).toEqual(["Bash: run new, running, jump to its card"]);
  });

  it("does not revisit history when the store appends text with ten missing tool calls", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    let historyReads = 0;
    const history: TranscriptBlock[] = Array.from({ length: 10_000 }, (_, i) => ({
      get kind() { historyReads += 1; return "assistant_text" as const; }, id: `history-${i}`, text: "x",
    }));
    const listRef = { current: list };
    function Host() {
      const blocks = useStore(store, state => state.transcript);
      return createElement(Fragment, null,
        createElement(RunningDeckHost, { listRef, blocks, onJumpToBlock: () => undefined }),
        createElement(ClaudeBackgroundTasks));
    }
    store.setState({ engine: { id: "claude" }, transcript: history, turn: { status: "running", turnId: "turn", requestId: null },
      claudeBackgroundTasks: Array.from({ length: 10 }, (_, i) => ({ ...task(`missing-${i}`), description: "" })) } as never);
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } }, createElement(Host)), list);
    expect(list.querySelector('button[aria-label="Background tasks: 10 running"]')).not.toBeNull();
    historyReads = 0;
    act(() => store.getState().applyHostMessage({ type: "agent_event", turnId: "turn", event: { type: "text_start", id: "new-text" } }));
    expect(store.getState().transcript).toHaveLength(10_001);
    expect(historyReads).toBe(0);
  });

  it.each(["before", "after"] as const)("shows a Claude agent card and deck row when backgrounding arrives %s teardown", (timing) => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    const call = { kind: "tool_call", id: "agent", toolCallId: "agent", toolName: "Agent", input: {}, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as TranscriptBlock;
    store.setState({ engine: { id: "claude" }, transcript: [call] } as never);
    const deliver = (event: AgentEvent) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event } as never);
    const listRef = { current: list };
    function Host() {
      const blocks = useStore(store, state => state.transcript);
      return createElement(RunningDeckHost, { listRef, blocks, onJumpToBlock: () => undefined });
    }
    const card = () => store.getState().transcript.find(block => block.kind === "tool_call" && block.toolCallId === "agent");
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } }, createElement(Host)), list);
    const start = { type: "subagent_start", toolCallId: "agent", agentType: "agent", description: "Check fixtures" } as const;
    act(() => deliver(start));
    expect(list.querySelector(".ak-runningstack__row")).toBeNull();
    if (timing === "after") {
      act(() => deliver({ type: "subagent_end", toolCallId: "agent", turns: 1, durationMs: -1, status: "cancelled", claudeProvisional: "owner-ended" }));
      expect(card()).toMatchObject({ subagent: { final: { status: "cancelled" } } });
    }
    act(() => {
      deliver({ type: "engine_background_agents", count: 1, abandoned: false });
      deliver({ ...start, claudeBackground: { startedAt: Date.now(), ...(timing === "after" ? { revived: true } : {}) } });
    });
    expect(store.getState().engineBackgroundAgents.count).toBe(1);
    expect(card()).toMatchObject({ subagent: { final: null } });
    expect(list.querySelector(".ak-runningstack__row")?.textContent).toContain("Check fixtures");
    act(() => deliver({ type: "subagent_end", toolCallId: "agent", turns: 1, durationMs: 100, status: "completed" }));
    expect(card()).toMatchObject({ subagent: { final: { status: "completed" } } });
    expect(list.querySelector(".ak-runningstack__row")).toBeNull();
  });

  it("tells what a Claude background agent is doing on its deck row, from its card's live feed", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    const call = { kind: "tool_call", id: "agent", toolCallId: "agent", toolName: "Agent", input: { run_in_background: true }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as TranscriptBlock;
    store.setState({ engine: { id: "claude" }, transcript: [call] } as never);
    const deliver = (event: AgentEvent) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event } as never);
    const listRef = { current: list };
    function Host() {
      const blocks = useStore(store, state => state.transcript);
      return createElement(RunningDeckHost, { listRef, blocks, onJumpToBlock: () => undefined });
    }
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } }, createElement(Host)), list);
    const start = { type: "subagent_start", toolCallId: "agent", agentType: "code-reviewer", description: "Verify fix wave" } as const;
    act(() => deliver({ ...start, claudeBackground: { startedAt: Date.now() } }));
    const detail = () => list.querySelector(".ak-runningstack__detail")?.textContent ?? null;
    expect(list.querySelector(".ak-runningstack__row")?.textContent).toContain("Verify fix wave");
    expect(detail()).toBeNull();
    act(() => {
      deliver({ type: "subagent_activity", toolCallId: "agent", toolName: "Bash", summary: "git diff --stat" });
      deliver({ type: "subagent_progress", toolCallId: "agent", turns: 2, toolCalls: 1, lastTool: "Bash" });
    });
    expect(detail()).toBe("turn 2 · 1 tool\nBash: git diff --stat");
    act(() => deliver({ type: "subagent_end", toolCallId: "agent", turns: 2, durationMs: 100, status: "completed" }));
    expect(list.querySelector(".ak-runningstack__row")).toBeNull();
  });

  it("lists the two w0-22 children without jump targets after their parent finishes", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" } } as never);
    const deliver = (event: AgentEvent) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event } as never);
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [], onJumpToBlock: () => undefined })), list);
    act(() => {
      for (const [toolCallId, description] of [["parent", "Nested parallel sleep-echo task"], ["a", "Run sleep 12 echo A"], ["b", "Run sleep 18 echo B"]] as const) {
        deliver({ type: "subagent_start", toolCallId, description, agentType: "general-purpose", claudeBackground: { startedAt: 1 } });
      }
      deliver({ type: "subagent_end", toolCallId: "parent", status: "completed", turns: 1, durationMs: 1 });
      deliver({ type: "engine_background_agents", count: 2, abandoned: false });
    });
    expect(store.getState().engineBackgroundAgents.count).toBe(2);
    expect(labels().sort()).toEqual(["general-purpose: Run sleep 12 echo A, running", "general-purpose: Run sleep 18 echo B, running"]);
  });

  it("lists an agent waiting on its own command until it restarts, then shows it once", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" } } as never);
    const deliver = (event: AgentEvent) => store.getState().applyHostMessage({ type: "agent_event", turnId: "detached-subagent", event } as never);
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [], onJumpToBlock: () => undefined })), list);
    const waiting = [{ toolCallId: "agent", agentType: "general-purpose", description: "restarter", startedAt: 1 }];
    act(() => {
      deliver({ type: "subagent_start", toolCallId: "agent", description: "restarter", agentType: "general-purpose", claudeBackground: { startedAt: 1 } });
      deliver({ type: "engine_background_agents", count: 1, abandoned: false });
    });
    expect(labels()).toEqual(["general-purpose: restarter, running"]);
    // The run ends while its command runs on: the row stays, now as the waiting one.
    act(() => {
      deliver({ type: "subagent_end", toolCallId: "agent", status: "completed", turns: 1, durationMs: 1 });
      deliver({ type: "engine_background_agents", count: 1, abandoned: false, waiting });
    });
    expect(labels()).toEqual(["general-purpose: restarter, running"]);
    expect(store.getState().liveClaudeAgents.size).toBe(0);
    // It restarts: the live row replaces the waiting one, never both.
    act(() => {
      deliver({ type: "subagent_start", toolCallId: "agent", description: "restarter", agentType: "general-purpose", claudeBackground: { startedAt: 2, revived: true } });
      expect(labels()).toHaveLength(1);
      deliver({ type: "engine_background_agents", count: 1, abandoned: false });
    });
    expect(labels()).toEqual(["general-purpose: restarter, running"]);
    act(() => {
      deliver({ type: "subagent_end", toolCallId: "agent", status: "completed", turns: 2, durationMs: 1 });
      deliver({ type: "engine_background_agents", count: 0, abandoned: false });
    });
    expect(labels()).toEqual([]);
  });

  it("does not list waiting agents of another engine", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "codex" }, engineBackgroundAgents: { count: 1, abandoned: false, waiting: [{ toolCallId: "agent", agentType: "agent", description: "restarter", startedAt: 1 }] } } as never);
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [], onJumpToBlock: () => undefined })), list);
    expect(labels()).toEqual([]);
  });

  it("shows a task's own description once it has one, even if a title was cached for it", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("a"), description: "" }, { ...task("b"), description: "" }] } as never);
    const call = { kind: "tool_call", id: "a", toolCallId: "a", toolName: "Bash", input: { command: "npm test" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as unknown as TranscriptBlock;
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks: [call], onJumpToBlock: () => undefined })), list);
    expect(labels()[0]).toContain("npm test");
    act(() => store.setState({ claudeBackgroundTasks: [{ ...task("a"), description: "progress: 50%" }, { ...task("b"), description: "" }] } as never));
    expect(labels()[0]).toContain("progress: 50%");
  });

  it("titles a running task whose tool call arrives after the task, once the call is in the transcript", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description: "" }] } as never);
    const host = (blocks: TranscriptBlock[]) => createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined }));
    const { rerender } = mountInto(host([]), list);
    expect(labels()).toEqual(["Bash: Background task, running"]);
    const call = { kind: "tool_call", id: "x", toolCallId: "x", toolName: "Bash", input: { command: "npm test" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null } as unknown as TranscriptBlock;
    rerender(host([call]));
    expect(labels()).toEqual(["Bash: npm test, running, jump to its card"]);
  });

  it("stops the elapsed tick in chip-only mode (no room for rows)", () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, "clearInterval");
    const list = document.createElement("div");
    Object.defineProperty(list, "clientHeight", { value: 0 });
    document.body.append(list);
    mountInto(hostIn("A", storeWith(["a1"]), { current: list }), list);
    expect(clear).toHaveBeenCalled();
  });

  it("stops the elapsed tick while folded", () => {
    vi.useFakeTimers();
    const set = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    const list = document.createElement("div");
    Object.defineProperty(list, "clientHeight", { value: 800 });
    document.body.append(list);
    mountInto(hostIn("A", storeWith(["a1"]), { current: list }), list);
    expect(set).toHaveBeenCalledTimes(1);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")!.click());
    expect(clear).toHaveBeenCalledTimes(1);
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__chip")!.click());
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("uses the transcript fallback for a task without a description", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    store.setState({ engine: { id: "claude" }, claudeBackgroundTasks: [{ ...task("x"), description: "" }] } as never);
    const blocks = [{ kind: "tool_call", id: "x", toolCallId: "x", toolName: "Bash", input: { command: "npm test" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null }] as unknown as TranscriptBlock[];
    mountInto(createElement(TabContext.Provider, { value: { tabId: "t", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined })), list);
    expect(labels()).toEqual(["Bash: npm test, running, jump to its card"]);
  });

  it("ticks elapsed time only while rows exist", () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const list = document.createElement("div");
    document.body.append(list);
    const empty = storeWith([]);
    mountInto(hostIn("A", empty, { current: list }), list);
    expect(intervals).not.toHaveBeenCalled();
    act(() => empty.setState({ claudeBackgroundTasks: [task("x")] } as never));
    expect(intervals).toHaveBeenCalledTimes(1);
  });
});

const child = (id: string) => ({ childSessionId: id, agentType: "general", description: `child ${id}`, startedAt: 1 });

describe("RunningDeckHost store wiring", () => {
  it("shows one row per running task and detached child, and drops a completed task", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = storeWith(["bash1"]);
    store.setState({ backgroundChildren: [child("c1")] } as never);
    mountInto(hostIn("A", store, { current: list }), list);
    expect(rowButtons()).toHaveLength(2);
    expect(labels().some(l => l?.includes("job bash1"))).toBe(true);
    expect(labels().some(l => l?.includes("child c1"))).toBe(true);
    act(() => store.setState({ claudeBackgroundTasks: [{ ...task("bash1"), status: "completed" }] } as never));
    expect(rowButtons()).toHaveLength(1);
    expect(labels().some(l => l?.includes("job bash1"))).toBe(false);
  });

  it("shows a core task as a row without a jump, and only while no other engine is live", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = createDesktopStore();
    const coreTask = { taskId: "k1", command: "npm run dev", description: "Dev server", status: "running", startedAt: 1, exitCode: null, outputBytes: 0, outputTruncated: false };
    store.setState({ backgroundTasks: [coreTask] } as never);
    mountInto(hostIn("A", store, { current: list }), list);
    expect(labels()).toEqual(["Bash: Dev server, running"]);
    act(() => store.setState({ engine: { id: "claude" } } as never));
    expect(rowButtons()).toHaveLength(0);
    act(() => store.setState({ engine: null } as never));
    expect(rowButtons()).toHaveLength(1);
    act(() => store.setState({ backgroundTasks: [{ ...coreTask, status: "completed" }] } as never));
    expect(rowButtons()).toHaveLength(0);
  });

  it("drops the Claude rows when a live tab switches from Claude to core, where the engine block goes away", () => {
    const list = document.createElement("div");
    document.body.append(list);
    const store = storeWith(["bash1"]);
    mountInto(hostIn("A", store, { current: list }), list);
    expect(rowButtons()).toHaveLength(1);
    act(() => store.setState({ engine: null } as never));
    expect(rowButtons()).toHaveLength(0);
  });

  describe("task lists", () => {
    const bash = (id: string) =>
      ({ kind: "tool_call", id, toolCallId: id, toolName: "Bash", input: { command: "sleep 9", run_in_background: true }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null }) as unknown as TranscriptBlock;
    const hostWith = (store: ReturnType<typeof createDesktopStore>, blocks: TranscriptBlock[]) =>
      createElement(TabContext.Provider, { value: { tabId: "A", store } },
        createElement(RunningDeckHost, { listRef: { current: document.body }, blocks, onJumpToBlock: () => undefined }));

    it.each([["claude"], ["codex"], [null]] as const)("never asks the host for the list itself on a %s tab: every engine announces its own tasks", engine => {
      const send = vi.spyOn(tabRegistry, "sendToTab").mockImplementation(() => undefined as never);
      const store = createDesktopStore();
      store.setState({ engine: engine === null ? null : { id: engine } } as never);
      const { rerender } = mountInto(hostWith(store, [bash("old")]));
      rerender(hostWith(store, [bash("old"), bash("new")]));
      rerender(hostWith(store, [bash("old"), bash("new"), { kind: "assistant_text", id: "t", text: "x" } as never]));
      expect(send).not.toHaveBeenCalled();
    });
  });

  it("does not leak rows between tab stores", () => {
    const listA = document.createElement("div");
    const listB = document.createElement("div");
    document.body.append(listA, listB);
    const a = storeWith(["a1"]);
    const b = storeWith(["b1", "b2"]);
    mountInto(hostIn("A", a, { current: listA }), listA);
    mountInto(hostIn("B", b, { current: listB }), listB);
    expect(listA.querySelectorAll(".ak-runningstack__row")).toHaveLength(1);
    expect(listB.querySelectorAll(".ak-runningstack__row")).toHaveLength(2);
    act(() => a.setState({ claudeBackgroundTasks: [] } as never));
    expect(listA.querySelectorAll(".ak-runningstack__row")).toHaveLength(0);
    expect(listB.querySelectorAll(".ak-runningstack__row")).toHaveLength(2);
  });
});

const CARD_BOTTOM = 50;
const SPACING_GAP_PX = 8; // --sp-2 fallback (0.5rem at the 16px root) when the token is not defined in jsdom

describe("RunningDeckHost machinery", () => {
  let observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
  let frames: FrameRequestCallback[] = [];
  const raf = vi.fn((cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
  beforeEach(() => {
    observers = [];
    frames = [];
    raf.mockClear();
    vi.stubGlobal("ResizeObserver", class {
      readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: [] }; observers.push(this.entry); }
      observe(target: Element) { this.entry.targets.push(target); }
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  });
  const flush = () => { const run = frames; frames = []; act(() => run.forEach(cb => cb(0))); };

  function listWithCard(height = 800) {
    const list = document.createElement("div");
    Object.defineProperty(list, "clientHeight", { value: height });
    const panel = document.createElement("div");
    panel.className = "todo-panel";
    const todo = document.createElement("div");
    todo.className = "todo-panel-card";
    panel.append(todo);
    list.append(panel);
    document.body.append(list);
    return { list, todo };
  }

  it("builds no observers and asks for no frames while there are no rows", () => {
    const { list } = listWithCard();
    mountInto(hostIn("A", storeWith([]), { current: list }), list);
    expect(observers).toHaveLength(0);
    expect(raf).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });

  it("re-reads the anchors once when the todo card resizes", () => {
    const { list, todo } = listWithCard();
    const anchor = document.createElement("div");
    anchor.setAttribute("data-block-id", "x");
    anchor.getClientRects = () => [{}] as unknown as DOMRectList;
    anchor.getBoundingClientRect = vi.fn(() => ({ top: 90, bottom: 100, left: 0, right: 10, width: 10, height: 10 }) as DOMRect);
    list.append(anchor);
    const blocks = [{ kind: "tool_call", id: "x", toolCallId: "x", toolName: "Bash", input: { command: "ls" }, status: "success", modelText: null, snapshots: { before: null, after: null }, subagent: null }] as unknown as TranscriptBlock[];
    const store = storeWith(["x"]);
    mountInto(createElement(TabContext.Provider, { value: { tabId: "A", store } },
      createElement(RunningDeckHost, { listRef: { current: list }, blocks, onJumpToBlock: () => undefined })), list);
    flush();
    const reads = () => (anchor.getBoundingClientRect as ReturnType<typeof vi.fn>).mock.calls.length;
    const before = reads();
    expect(before).toBeGreaterThan(0);
    const cardObserver = observers.find(o => o.targets.includes(todo));
    expect(cardObserver).toBeDefined();
    act(() => { cardObserver!.callback([], {} as ResizeObserver); });
    flush();
    expect(reads()).toBe(before + 1);
  });

  it("keeps the folded chip clear of the todo card in a narrow pane, like the chip-only button", () => {
    const { list, todo } = listWithCard(250);
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 0, 340, 250);
      if (this === todo) return rect(40, 12, 256, 88); // bottom 100
      if (this.classList.contains("running-deck-wrap")) return rect(16, 12, 280, 0);
      // Only the folded chip has a box here: the chip-only button would be display:none.
      if (this.classList.contains("ak-runningstack__chip")) return rect(16, 12, 90, 24);
      return rect(0, 0, 0, 0);
    });
    mountInto(hostIn("A", storeWith(["a1"]), { current: list }), list);
    const wrap = list.querySelector<HTMLElement>(".running-deck-wrap")!;
    // Not folded: the chip-only button is not laid out on the first pass, so the chip stays where it is.
    expect(wrap.style.getPropertyValue("--deck-top")).toBe("");
    act(() => document.querySelector<HTMLButtonElement>(".ak-runningstack__fold")?.click());
    expect(document.querySelector(".ak-runningstack__chip")).not.toBeNull();
    // Folded: the chip would paint over the card's header (the card starts at 40, the chip ends at 106), so it drops below the card.
    expect(wrap.style.getPropertyValue("--deck-top")).toBe("108px");
  });

  it("attaches observers and places when mounted in the same commit as the list (real MessageList)", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ top: 0, left: 0, right: 100, bottom: CARD_BOTTOM, width: 100, height: CARD_BOTTOM }) as DOMRect);
    mountInto(messageList(storeWith(["x"])));
    const list = document.querySelector<HTMLElement>(".message-list")!;
    expect(observers.some(o => o.targets.includes(list))).toBe(true);
    const wrap = document.querySelector<HTMLElement>(".running-deck-wrap")!;
    expect(wrap.style.getPropertyValue("--deck-max")).not.toBe("");
  });

  it("places the deck in a layout effect, before the first paint", () => {
    const { list, todo } = listWithCard();
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 0, 900, 800);
      if (this === todo) return rect(600, 12, 256, CARD_BOTTOM - 12);
      if (this.classList.contains("running-deck-wrap")) return rect(0, 12, 800, 0);
      return rect(0, 0, 0, 0);
    });
    let placedAtLayout: { top: string; inset: string } | null = null;
    function After() {
      useLayoutEffect(() => {
        const wrap = document.querySelector<HTMLElement>(".running-deck-wrap");
        placedAtLayout = wrap === null ? null : { top: wrap.style.getPropertyValue("--deck-top"), inset: wrap.style.getPropertyValue("--deck-inset") };
      }, []);
      return null;
    }
    mountInto(createElement("div", null,
      hostIn("A", storeWith(["x"]), { current: list }),
      createElement(After)), list);
    // The rows keep the default top and end beside the card: 800 - (600 - gap) px stay free on the right.
    expect(placedAtLayout).toEqual({ top: "", inset: `${800 - (600 - SPACING_GAP_PX)}px` });
  });
});

// ── MessageList wiring ──

function messageList(store: ReturnType<typeof createDesktopStore>, readOnly = false, connection: "awaiting_port" | "awaiting_host_ready" | "ready" | "host_exited" = "ready") {
  return createElement(TabContext.Provider, { value: { tabId: "t", store } },
    createElement(MessageList, {
      blocks: [] as TranscriptBlock[], turn: { status: "idle" } as never, workspace: null, connection, retry: null,
      onTryAgain: () => undefined, continueOffer: null, onContinue: () => undefined, promptQueueLength: 0, readOnly,
    }));
}

/** Animation frames run by hand: the first anchor read of a deck whose list mounts in the same commit waits for one. */
function manualFrames(): () => void {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.push(callback); return queue.length; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  return () => act(() => { queue.splice(0).forEach(callback => callback(0)); });
}

describe("MessageList and the deck", () => {
  it("renders the deck inside the list, and holds its rows until the first anchor read so none flashes on a remount", () => {
    const flush = manualFrames();
    mountInto(messageList(storeWith(["a"])));
    expect(document.querySelector(".message-list > .running-deck-wrap")).not.toBeNull();
    // The list mounts in the same commit as the deck, so its position is not known yet: nothing is painted.
    expect(rowButtons()).toHaveLength(0);
    flush();
    expect(rowButtons()).toHaveLength(1);
  });

  it("renders no deck when read-only", () => {
    mountInto(messageList(storeWith(["a"]), true));
    expect(document.querySelector(".running-deck-wrap")).toBeNull();
    expect(region()).toBeNull();
  });

  it.each(["awaiting_port", "awaiting_host_ready", "host_exited"] as const)("renders no deck while the connection is %s: the lists outlive a host that is no longer running them", connection => {
    manualFrames();
    mountInto(messageList(storeWith(["a"]), false, connection));
    expect(document.querySelector(".running-deck-wrap")).toBeNull();
    expect(region()).toBeNull();
  });

  it("renders no deck in a replay frame, which must not borrow today's task lists", () => {
    const flush = manualFrames();
    replayStore.setState({ armed: { rootTabId: "t", epoch: 1 } });
    try {
      mountInto(messageList(storeWith(["a"])));
      flush();
      expect(document.querySelector(".running-deck-wrap")).toBeNull();
      expect(rowButtons()).toHaveLength(0);
    } finally {
      replayStore.setState({ armed: null });
    }
  });

  it("does not re-render when the deck's stores change", () => {
    const flush = manualFrames();
    const store = storeWith(["a"]);
    mountInto(messageList(store));
    flush();
    const renders = todoRenders.count;
    act(() => store.setState({ claudeBackgroundTasks: [task("a"), task("b")] } as never));
    act(() => store.setState({ backgroundChildren: [{ childSessionId: "c", agentType: "general", description: "d", startedAt: 1 }] } as never));
    expect(rowButtons().length).toBeGreaterThan(1);
    expect(todoRenders.count).toBe(renders);
  });
});
