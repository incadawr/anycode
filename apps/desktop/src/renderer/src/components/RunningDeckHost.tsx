import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useStore, type StoreApi } from "zustand";
import { createStore } from "zustand/vanilla";
import { useShallow } from "zustand/react/shallow";
import { agentDetail, deckRowsFrom, tasksForEngine, type DeckRow } from "../running-deck.js";
import type { DesktopState, ToolCallBlock, TranscriptBlock } from "../store.js";
import { TabContext } from "../tab-context.js";
import type { ClaudeBackgroundTask } from "../claude-background-tasks.js";
import { transcriptToolCalls } from "../transcript-tool-calls.js";
import { useDeckAnchors } from "../use-deck-anchors.js";
import { taskDescriptionFromCall } from "./ClaudeBackgroundTasks.js";
import { RunningDeck } from "./RunningDeck.js";

export interface DeckSpacing {
  /** Space between the todo card's bottom and a lowered deck (--sp-2). */
  readonly gap: number;
  /** Height kept free at the bottom for the jump-to-latest chip. */
  readonly chipZone: number;
  /** Below this many rows of room, the deck shows its chip only. */
  readonly floorRows: number;
  readonly rowHeight: number;
  /** The deck's top when nothing is in the way (--sp-3). */
  readonly defaultTop: number;
  /** Narrowest the rows may get beside the todo card (--deck-min-w); below it the deck shows its chip only. */
  readonly minWidth: number;
}

export interface DeckPlacement {
  readonly top: "default" | number;
  readonly chipOnly: boolean;
  readonly maxHeight: number;
  /** Width kept free at the deck's right edge so its rows end beside the todo card (0 when nothing is in the way). */
  readonly insetRight: number;
}

/**
 * Where the deck sits, all values in the list's coordinates (px from the
 * scrollport's top/left). Only HORIZONTAL overlap between the deck's default
 * box and the todo card is tested: the card is always top-anchored, and the
 * result never feeds back into its own input (the inset narrows the deck's
 * content, not the box measured here), so it cannot oscillate.
 *
 * The deck keeps its default top whenever it can. When the todo card overlaps its box, the rows are narrowed to end beside the card
 * (`insetRight`) instead of being dropped below it, where they used to hang in the middle of the transcript. When the room beside
 * the card is under `minWidth`, or the window is too short for the floor rows, the deck shows its chip only. The chip sits
 * left-aligned at the default top, and `chipBox` (its measured size; absent until it has been laid out) says whether that spot is
 * clear of the card: when the pane is so narrow that the chip would paint over the card's header, the chip drops below the card,
 * unless that leaves no room for it above the jump-to-latest chip: a chip nobody can reach is worse than one beside the card.
 */
export function deckPlacement(
  deckBoxDefault: { readonly left: number; readonly width: number },
  todoCard: Pick<DOMRect, "left" | "right" | "bottom"> | null,
  spacing: DeckSpacing,
  listClientHeight: number,
  chipBox?: { readonly width: number; readonly height: number },
): DeckPlacement {
  const deckRight = deckBoxDefault.left + deckBoxDefault.width;
  const overlaps = todoCard !== null
    && todoCard.left < deckRight
    && deckBoxDefault.left < todoCard.right;
  const besideEnd = todoCard === null ? deckRight : todoCard.left - spacing.gap;
  const insetRight = overlaps ? Math.max(0, deckRight - besideEnd) : 0;
  const fitsBeside = !overlaps || besideEnd - deckBoxDefault.left >= spacing.minWidth;
  const defaultMax = listClientHeight - spacing.defaultTop - spacing.chipZone;
  if (fitsBeside && defaultMax >= spacing.floorRows * spacing.rowHeight) {
    return { top: "default", chipOnly: false, maxHeight: defaultMax, insetRight };
  }
  let chipTop: "default" | number = "default";
  if (todoCard !== null && chipBox !== undefined && todoCard.left < deckBoxDefault.left + chipBox.width && deckBoxDefault.left < todoCard.right) {
    const dropped = todoCard.bottom + spacing.gap;
    if (listClientHeight - dropped - spacing.chipZone >= chipBox.height) {
      chipTop = dropped;
    }
  }
  return {
    top: chipTop,
    chipOnly: true,
    maxHeight: listClientHeight - (chipTop === "default" ? spacing.defaultTop : chipTop) - spacing.chipZone,
    insetRight: chipTop === "default" ? insetRight : 0,
  };
}

/** Nothing to show until the first anchor read: a row for a card that is on screen would otherwise flash on a remount of the list. */
const NO_ROWS: readonly DeckRow[] = [];

const NO_CALLS: ReadonlyMap<string, ToolCallBlock> = new Map();
const taskTitles = { bash: new WeakMap<ToolCallBlock, string>(), monitor: new WeakMap<ToolCallBlock, string>() };

function taskTitle(task: ClaudeBackgroundTask, calls: ReadonlyMap<string, ToolCallBlock>): string | undefined {
  if (task.description.trim()) return undefined;
  const call = calls.get(task.toolCallId);
  if (call === undefined) return undefined;
  const titles = taskTitles[task.kind];
  const cached = titles.get(call);
  if (cached !== undefined) return cached;
  const title = taskDescriptionFromCall(task, call);
  titles.set(call, title);
  return title;
}

type DeckSources = Pick<DesktopState, "claudeBackgroundTasks" | "backgroundTasks" | "backgroundChildren" | "engine" | "liveClaudeAgents" | "engineBackgroundAgents">;
const NO_AGENTS: DesktopState["liveClaudeAgents"] = new Map();
const NO_WAITING: NonNullable<DesktopState["engineBackgroundAgents"]["waiting"]> = [];

/** Stand-in when no tab provides a store (render tests): no rows, no deck. */
const EMPTY_STORE: StoreApi<DeckSources> = createStore<DeckSources>(() => ({ claudeBackgroundTasks: [], backgroundTasks: [], backgroundChildren: [], engine: null, liveClaudeAgents: NO_AGENTS, engineBackgroundAgents: { count: 0, abandoned: false } }));

/**
 * Per-tab "folded" flag, keyed by the tab's store. MessageList is remounted per tab (key={tabId}), so the flag lives at module
 * level; a WeakMap lets a closed tab's entry go with its store. It holds the keys of the rows that were folded: an entry is dropped once
 * the tab has no rows, and a deck that mounts with none of those rows (the batch changed while the tab was away) starts open.
 */
let foldedTabs = new WeakMap<object, ReadonlySet<string>>();
const rowFoldKey = (row: DeckRow): string => JSON.stringify([row.key, row.toolCallId]);

/** Test hook: forget every tab's folded flag. */
export function resetFoldedDecks(): void {
  foldedTabs = new WeakMap();
}

const TICK_MS = 1000;
const FLOOR_ROWS = 3;

/** A length custom property in px. The deck's sizes and the spacing tokens are literal rem/px values. */
function lengthVar(style: CSSStyleDeclaration, rootPx: number, name: string, fallbackRem: number): number {
  const match = /^(-?\d*\.?\d+)(rem|px)$/.exec(style.getPropertyValue(name).trim());
  return match ? Number(match[1]) * (match[2] === "rem" ? rootPx : 1) : fallbackRem * rootPx;
}

function readSpacing(wrap: HTMLElement): DeckSpacing {
  const style = getComputedStyle(wrap);
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return {
    gap: lengthVar(style, rootPx, "--sp-2", 0.5),
    defaultTop: lengthVar(style, rootPx, "--sp-3", 0.75),
    rowHeight: lengthVar(style, rootPx, "--deck-row-h", 2.75),
    chipZone: lengthVar(style, rootPx, "--deck-chip-zone", 3.5),
    minWidth: lengthVar(style, rootPx, "--deck-min-w", 20),
    floorRows: FLOOR_ROWS,
  };
}

/** The todo card, found among the list's direct children only (never a transcript-wide query). */
function findTodoCard(list: HTMLElement): HTMLElement | null {
  const panel = [...list.children].find(child => child.classList.contains("todo-panel"));
  return panel?.querySelector<HTMLElement>(".todo-panel-card") ?? null;
}

export interface RunningDeckHostProps {
  readonly listRef: RefObject<HTMLElement | null>;
  /** The transcript column in the list; its size is a trigger for re-reading where the cards are. */
  readonly columnRef?: RefObject<HTMLElement | null>;
  readonly blocks: readonly TranscriptBlock[];
  readonly onJumpToBlock: (blockId: string) => void;
}

interface DeckMachineryProps extends RunningDeckHostProps {
  readonly rows: readonly DeckRow[];
  readonly toolCalls: ReadonlyMap<string, ToolCallBlock>;
  readonly collapsed: boolean;
  readonly onCollapsedChange: (collapsed: boolean) => void;
}

/**
 * The geometry side of the deck (anchors, placement, observers, elapsed tick).
 * Mounted only while rows exist, so a transcript with no background work pays
 * for none of it.
 */
function DeckMachinery({ listRef, columnRef, blocks, onJumpToBlock, rows, toolCalls, collapsed, onCollapsedChange }: DeckMachineryProps) {
  const blockIdForToolCall = useCallback((id: string) => toolCalls.get(id)?.id, [toolCalls]);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const spacingRef = useRef<DeckSpacing | null>(null);
  const [chipOnly, setChipOnly] = useState(false);
  const written = useRef<{ top: string | null; max: string | null; inset: string | null }>({ top: null, max: null, inset: null });
  const anchorBottom = useRef(Number.NEGATIVE_INFINITY);

  /** Measure, then write --deck-top/--deck-max straight onto the wrapper (never React state). */
  const place = useCallback((): number => {
    const list = listRef.current;
    const wrap = wrapRef.current;
    if (!list || !wrap) {
      return Number.NEGATIVE_INFINITY;
    }
    const spacing = spacingRef.current ?? (spacingRef.current = readSpacing(wrap));
    const listRect = list.getBoundingClientRect();
    const originTop = listRect.top + list.clientTop;
    const originLeft = listRect.left + list.clientLeft;
    const wrapRect = wrap.getBoundingClientRect();
    const card = cardRef.current?.isConnected ? cardRef.current.getBoundingClientRect() : null;
    // The count chip is the chip-only button or the folded chip; only one of them is rendered, and the chip-only button is
    // `display: none` until the deck is in that mode, so it has a size only from the second pass on.
    const chip = wrap.querySelector(".ak-runningstack__chip-only, .ak-runningstack__chip")?.getBoundingClientRect();
    const p = deckPlacement(
      { left: wrapRect.left - originLeft, width: wrapRect.width },
      card === null ? null : { left: card.left - originLeft, right: card.right - originLeft, bottom: card.bottom - originTop },
      spacing,
      list.clientHeight,
      chip !== undefined && chip.width > 0 ? { width: chip.width, height: chip.height } : undefined,
    );
    const top = p.top === "default" ? null : `${p.top}px`;
    const max = `${Math.max(0, p.maxHeight)}px`;
    const inset = p.insetRight > 0 ? `${p.insetRight}px` : null;
    const last = written.current;
    if (inset !== last.inset) {
      if (inset === null) {
        wrap.style.removeProperty("--deck-inset");
      } else {
        wrap.style.setProperty("--deck-inset", inset);
      }
    }
    if (top !== last.top) {
      if (top === null) {
        wrap.style.removeProperty("--deck-top");
      } else {
        wrap.style.setProperty("--deck-top", top);
      }
    }
    if (max !== last.max) {
      wrap.style.setProperty("--deck-max", max);
    }
    written.current = { top, max, inset };
    setChipOnly(p.chipOnly);
    return originTop + (p.top === "default" ? spacing.defaultTop : p.top) + spacing.rowHeight;
  }, [listRef]);

  const { anchors, ready, schedule } = useDeckAnchors({
    listRef,
    columnRef,
    blocks,
    rows,
    toolCalls,
    collapsedDeckBottom: () => {
      anchorBottom.current = place();
      return anchorBottom.current;
    },
  });

  // Re-measure on list resize and todo-card resize; the card mounts and
  // unmounts as a direct child of the list, so re-attach on childList changes.
  // The observers attach in a passive effect: the list is this component's
  // parent, and its ref is not set yet during a same-commit layout effect.
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") {
      return;
    }
    const resize = new ResizeObserver(() => {
      spacingRef.current = null;
      place();
      schedule();
    });
    resize.observe(list);
    let observed: HTMLElement | null = null;
    const attach = () => {
      const next = findTodoCard(list);
      if (next !== observed) {
        if (observed) {
          resize.unobserve(observed);
        }
        observed = next;
        cardRef.current = next;
        if (next) {
          resize.observe(next);
        }
        place();
      }
    };
    attach();
    place();
    const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(attach);
    mutations?.observe(list, { childList: true });
    return () => {
      resize.disconnect();
      mutations?.disconnect();
      cardRef.current = null;
      written.current = { top: null, max: null, inset: null };
    };
  }, [listRef, place, schedule]);

  // First placement before paint. A no-op while the list ref is still unset
  // (same-commit mount); the passive effect above places again.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    cardRef.current = findTodoCard(list);
    place();
  }, [listRef, place]);

  // The chip's size is known only after it renders, and it changes with the count ("5 running" -> "10 running") and with the fold:
  // place again then. The count shown also follows the anchors (a card scrolling out of view lists its row), not only `rows`, so this
  // runs after every commit while a chip shows; `place` writes only what changed.
  useLayoutEffect(() => {
    if ((chipOnly || collapsed) && place() !== anchorBottom.current) {
      schedule();
    }
  });

  const [now, setNow] = useState(() => Date.now());
  // Elapsed text exists only on rows; the folded chip and the chip-only mode show none.
  const ticking = !collapsed && !chipOnly;
  useEffect(() => {
    if (!ticking) {
      return;
    }
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [ticking]);

  const jump = useCallback((blockId: string) => {
    onJumpToBlock(blockId);
    listRef.current?.focus({ preventScroll: true });
  }, [onJumpToBlock, listRef]);

  return (
    <div className="running-deck-wrap" ref={wrapRef}>
      <RunningDeck
        rows={ready ? rows : NO_ROWS}
        anchors={anchors}
        blockIdForToolCall={blockIdForToolCall}
        elapsedNow={now}
        onJumpToBlock={jump}
        collapsed={collapsed}
        onCollapsedChange={onCollapsedChange}
        chipOnly={chipOnly}
      />
    </div>
  );
}

/** Cheap shell: derives the rows from the tab store and mounts the machinery only when there are any. */
export function RunningDeckHost(props: RunningDeckHostProps) {
  const { blocks } = props;
  const ctx = useContext(TabContext);
  // The folded flag is keyed by the tab's store: it lives and dies with the tab, so a closed tab leaves nothing behind.
  const foldKey: object = ctx?.store ?? EMPTY_STORE;
  const { tasks, coreTasks, children, claudeAgents, waitingAgents } = useStore(
    (ctx?.store ?? EMPTY_STORE) as StoreApi<DeckSources>,
    useShallow((state: DeckSources) => {
      const lists = tasksForEngine(state.engine?.id, state.claudeBackgroundTasks, state.backgroundTasks);
      return { tasks: lists.claude, coreTasks: lists.core, children: state.backgroundChildren, claudeAgents: state.engine?.id === "claude" ? state.liveClaudeAgents : NO_AGENTS, waitingAgents: state.engine?.id === "claude" ? state.engineBackgroundAgents.waiting ?? NO_WAITING : NO_WAITING };
    }),
  );
  const hasCalls = tasks.some(task => task.status === "running" && task.foreground !== true)
    || children.some(child => child.spawnToolCallId !== undefined && child.endedAt === undefined && child.failureReason === undefined)
    || claudeAgents.size > 0
    || waitingAgents.length > 0;
  const toolCalls = hasCalls ? transcriptToolCalls(blocks) : NO_CALLS;
  const rows = useMemo(() => {
    const rows = [...deckRowsFrom(tasks, children, task => taskTitle(task, toolCalls), coreTasks)];
    for (const [toolCallId, agent] of claudeAgents) {
      rows.push({ key: `claude-agent:${toolCallId}`, kind: "child", toolCallId, title: agent.description || "Background agent",
        typeLabel: agent.agentType, startedAt: agent.startedAt, detail: agentDetail(toolCalls.get(toolCallId)?.subagent) });
    }
    // An agent between runs, waiting on its own command, is not in `claudeAgents`; its revival replaces this row with the live one.
    for (const agent of waitingAgents) {
      if (claudeAgents.has(agent.toolCallId)) continue;
      rows.push({ key: `claude-agent:${agent.toolCallId}`, kind: "child", toolCallId: agent.toolCallId, title: agent.description || "Background agent",
        typeLabel: agent.agentType, startedAt: agent.startedAt, detail: "Waiting on its background command" });
    }
    return rows;
  }, [tasks, coreTasks, children, claudeAgents, waitingAgents, toolCalls]);
  const hasRows = rows.length > 0;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const foldChecked = useRef(false);
  if (!foldChecked.current) {
    foldChecked.current = true;
    const saved = foldedTabs.get(foldKey);
    if (saved !== undefined && hasRows && !rows.some(row => saved.has(rowFoldKey(row)))) {
      foldedTabs.delete(foldKey);
    }
  }
  const collapsed = foldedTabs.has(foldKey);
  // Keep the saved keys current while the folded tab is mounted. Once it has no rows, the next batch starts open.
  useLayoutEffect(() => {
    if (!hasRows) {
      foldedTabs.delete(foldKey);
    } else if (collapsed) {
      foldedTabs.set(foldKey, new Set(rows.map(rowFoldKey)));
    }
  }, [rows, hasRows, collapsed, foldKey]);

  const [, setVersion] = useState(0);
  const onCollapsedChange = useCallback((collapsed: boolean) => {
    if (collapsed) {
      foldedTabs.set(foldKey, new Set(rowsRef.current.map(rowFoldKey)));
    } else {
      foldedTabs.delete(foldKey);
    }
    setVersion(v => v + 1);
  }, [foldKey]);

  if (!hasRows) {
    return null;
  }
  return <DeckMachinery {...props} rows={rows} toolCalls={toolCalls} collapsed={collapsed} onCollapsedChange={onCollapsedChange} />;
}
